package com.pixelwatchrecorder.watch.data

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.security.MessageDigest
import java.time.Instant
import java.time.format.DateTimeFormatter

enum class ChunkStatus {
    RECORDING,
    PENDING_UPLOAD,
    UPLOADING,
    UPLOADED,
    FAILED
}

data class ChunkRecord(
    val sessionId: String,
    val seq: Int,
    val filePath: String,
    val sha256: String,
    val byteSize: Long,
    val chunkStartMs: Long = 0L,
    val durationMs: Long,
    val recordedAtIso: String,
    val isFinal: Boolean,
    val consentMode: String,
    val status: ChunkStatus,
    val retryCount: Int = 0,
    val lastError: String? = null
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("sessionId", sessionId)
        put("seq", seq)
        put("filePath", filePath)
        put("sha256", sha256)
        put("byteSize", byteSize)
        put("chunkStartMs", chunkStartMs)
        put("durationMs", durationMs)
        put("recordedAtIso", recordedAtIso)
        put("isFinal", isFinal)
        put("consentMode", consentMode)
        put("status", status.name)
        put("retryCount", retryCount)
        if (lastError != null) put("lastError", lastError)
    }

    companion object {
        fun fromJson(obj: JSONObject): ChunkRecord = ChunkRecord(
            sessionId = obj.getString("sessionId"),
            seq = obj.getInt("seq"),
            filePath = obj.getString("filePath"),
            sha256 = obj.optString("sha256", ""),
            byteSize = obj.optLong("byteSize", 0L),
            chunkStartMs = obj.optLong("chunkStartMs", 0L),
            durationMs = obj.optLong("durationMs", 0L),
            recordedAtIso = obj.optString("recordedAtIso", Instant.now().toString()),
            isFinal = obj.optBoolean("isFinal", false),
            consentMode = obj.optString("consentMode", ConsentMode.CONVERSATION.wireValue),
            status = runCatching { ChunkStatus.valueOf(obj.getString("status")) }
                .getOrDefault(ChunkStatus.PENDING_UPLOAD),
            retryCount = obj.optInt("retryCount", 0),
            lastError = if (obj.has("lastError") && !obj.isNull("lastError")) obj.getString("lastError") else null
        )
    }
}

data class SyncSummary(
    val pendingCount: Int,
    val uploadingCount: Int,
    val failedCount: Int,
    val lastError: String?
) {
    fun displayText(): String = when {
        uploadingCount > 0 -> "Uploading ($pendingCount left)..."
        failedCount > 0 -> "Upload error ($failedCount) - tap retry"
        pendingCount > 0 -> "Pending $pendingCount chunk${if (pendingCount == 1) "" else "s"}"
        else -> "Synced"
    }
}

/**
 * Crash-safe persistent JSON ledger of recorded chunks.
 * Enforces the critical invariant: local audio files are NEVER deleted until
 * the backend confirms HTTP 200/201 with a matching SHA-256 digest.
 */
class ChunkLedger(private val rootDir: File) {
    private val ledgerFile = File(rootDir, "chunk_ledger.json")
    private val lock = Any()

    init {
        if (!rootDir.exists()) {
            rootDir.mkdirs()
        }
    }

    fun chunksDir(): File {
        val dir = File(rootDir, "chunks")
        if (!dir.exists()) dir.mkdirs()
        return dir
    }

    fun allocateChunkFile(sessionId: String, seq: Int): File =
        File(chunksDir(), "${sessionId}_${seq.toString().padStart(4, '0')}.m4a")

    fun registerActiveChunk(
        sessionId: String,
        seq: Int,
        file: File,
        recordedAtMs: Long,
        consentMode: ConsentMode,
        chunkStartMs: Long = 0L
    ): ChunkRecord = synchronized(lock) {
        val records = loadLocked().toMutableList()
        records.removeAll { it.sessionId == sessionId && it.seq == seq }
        val record = ChunkRecord(
            sessionId = sessionId,
            seq = seq,
            filePath = file.absolutePath,
            sha256 = "",
            byteSize = 0L,
            chunkStartMs = chunkStartMs.coerceAtLeast(0L),
            durationMs = 0L,
            recordedAtIso = DateTimeFormatter.ISO_INSTANT.format(Instant.ofEpochMilli(recordedAtMs)),
            isFinal = false,
            consentMode = consentMode.wireValue,
            status = ChunkStatus.RECORDING
        )
        records.add(record)
        saveLocked(records)
        record
    }

    fun discardChunk(sessionId: String, seq: Int) = synchronized(lock) {
        val records = loadLocked().toMutableList()
        val removed = records.filter { it.sessionId == sessionId && it.seq == seq }
        if (removed.isNotEmpty()) {
            removed.forEach { runCatching { File(it.filePath).delete() } }
            records.removeAll { it.sessionId == sessionId && it.seq == seq }
            saveLocked(records)
        }
    }

    fun finalizeChunk(
        sessionId: String,
        seq: Int,
        durationMs: Long,
        isFinal: Boolean
    ): ChunkRecord? = synchronized(lock) {
        val records = loadLocked().toMutableList()
        val idx = records.indexOfFirst { it.sessionId == sessionId && it.seq == seq }
        if (idx < 0) return null

        val existing = records[idx]
        val file = File(existing.filePath)
        if (!file.exists() || file.length() == 0L) {
            records.removeAt(idx)
            saveLocked(records)
            return null
        }

        val hash = computeSha256Hex(file)
        val updated = existing.copy(
            sha256 = hash,
            byteSize = file.length(),
            durationMs = durationMs.coerceAtLeast(1000L),
            isFinal = isFinal,
            status = ChunkStatus.PENDING_UPLOAD,
            lastError = null
        )
        records[idx] = updated
        saveLocked(records)
        updated
    }

    /**
     * Called on boot or startup after an unexpected crash/reboot:
     * any chunk left in RECORDING or UPLOADING state is salvaged and queued for upload.
     * Unclosed files with non-zero bytes are hashed and marked final so the server can transcribe them.
     */
    fun salvageInterruptedSessions(): List<ChunkRecord> = synchronized(lock) {
        val records = loadLocked().toMutableList()
        val salvaged = mutableListOf<ChunkRecord>()
        val iterator = records.listIterator()

        while (iterator.hasNext()) {
            val rec = iterator.next()
            when (rec.status) {
                ChunkStatus.RECORDING -> {
                    val file = File(rec.filePath)
                    if (file.exists() && file.length() > 0L) {
                        val hash = computeSha256Hex(file)
                        val fixed = rec.copy(
                            sha256 = hash,
                            byteSize = file.length(),
                            durationMs = rec.durationMs.coerceAtLeast(1000L),
                            isFinal = true,
                            status = ChunkStatus.PENDING_UPLOAD,
                            lastError = "Salvaged after unexpected shutdown"
                        )
                        iterator.set(fixed)
                        salvaged.add(fixed)
                    } else {
                        iterator.remove()
                    }
                }
                ChunkStatus.UPLOADING -> {
                    val fixed = rec.copy(status = ChunkStatus.PENDING_UPLOAD)
                    iterator.set(fixed)
                    salvaged.add(fixed)
                }
                else -> Unit
            }
        }

        if (salvaged.isNotEmpty()) {
            saveLocked(records)
        }
        salvaged
    }

    fun getPendingUploads(): List<ChunkRecord> = synchronized(lock) {
        loadLocked()
            .filter { it.status == ChunkStatus.PENDING_UPLOAD || it.status == ChunkStatus.FAILED }
            .sortedWith(compareBy<ChunkRecord> { it.recordedAtIso }.thenBy { it.seq })
    }

    fun markUploading(sessionId: String, seq: Int) = synchronized(lock) {
        updateStatusLocked(sessionId, seq) { it.copy(status = ChunkStatus.UPLOADING, lastError = null) }
    }

    /**
     * Only deletes the local file and marks UPLOADED if the server acknowledged the exact SHA-256.
     * Returns true if verified and deleted, false if the server ACK did not match.
     */
    fun confirmUploadedAndDeleteLocal(
        sessionId: String,
        seq: Int,
        serverAckSha256: String
    ): Boolean = synchronized(lock) {
        val records = loadLocked().toMutableList()
        val idx = records.indexOfFirst { it.sessionId == sessionId && it.seq == seq }
        if (idx < 0) return false
        val rec = records[idx]
        if (!rec.sha256.equals(serverAckSha256.trim(), ignoreCase = true)) {
            records[idx] = rec.copy(
                status = ChunkStatus.FAILED,
                retryCount = rec.retryCount + 1,
                lastError = "Server SHA-256 mismatch; keeping local file"
            )
            saveLocked(records)
            return false
        }

        // Safe to delete local audio file now that server verified SHA-256
        val file = File(rec.filePath)
        if (file.exists()) {
            file.delete()
        }

        records[idx] = rec.copy(status = ChunkStatus.UPLOADED, lastError = null)
        // Prune old uploaded entries beyond last 30 to keep ledger tiny
        val uploaded = records.filter { it.status == ChunkStatus.UPLOADED }
        if (uploaded.size > 30) {
            val toDrop = uploaded.take(uploaded.size - 30).toSet()
            records.removeAll(toDrop)
        }
        saveLocked(records)
        true
    }

    fun markFailed(sessionId: String, seq: Int, error: String) = synchronized(lock) {
        updateStatusLocked(sessionId, seq) {
            it.copy(
                status = ChunkStatus.FAILED,
                retryCount = it.retryCount + 1,
                lastError = error.take(200)
            )
        }
    }

    fun getAllRecords(): List<ChunkRecord> = synchronized(lock) { loadLocked() }

    fun getSyncSummary(): SyncSummary = synchronized(lock) {
        val records = loadLocked()
        val pending = records.count { it.status == ChunkStatus.PENDING_UPLOAD || it.status == ChunkStatus.FAILED }
        val uploading = records.count { it.status == ChunkStatus.UPLOADING }
        val failed = records.count { it.status == ChunkStatus.FAILED }
        val lastErr = records.lastOrNull { it.status == ChunkStatus.FAILED }?.lastError
        SyncSummary(
            pendingCount = pending,
            uploadingCount = uploading,
            failedCount = failed,
            lastError = lastErr
        )
    }

    private fun updateStatusLocked(
        sessionId: String,
        seq: Int,
        transform: (ChunkRecord) -> ChunkRecord
    ) {
        val records = loadLocked().toMutableList()
        val idx = records.indexOfFirst { it.sessionId == sessionId && it.seq == seq }
        if (idx >= 0) {
            records[idx] = transform(records[idx])
            saveLocked(records)
        }
    }

    private fun loadLocked(): List<ChunkRecord> {
        if (!ledgerFile.exists()) return emptyList()
        return runCatching {
            val text = ledgerFile.readText(Charsets.UTF_8)
            val arr = JSONArray(text)
            (0 until arr.length()).map { ChunkRecord.fromJson(arr.getJSONObject(it)) }
        }.getOrDefault(emptyList())
    }

    private fun saveLocked(records: List<ChunkRecord>) {
        val arr = JSONArray()
        records.forEach { arr.put(it.toJson()) }
        val tmp = File(rootDir, "chunk_ledger.json.tmp")
        tmp.writeText(arr.toString(2), Charsets.UTF_8)
        if (!tmp.renameTo(ledgerFile)) {
            ledgerFile.writeText(arr.toString(2), Charsets.UTF_8)
            tmp.delete()
        }
    }

    companion object {
        fun computeSha256Hex(file: File): String {
            val digest = MessageDigest.getInstance("SHA-256")
            FileInputStream(file).use { input ->
                val buffer = ByteArray(16 * 1024)
                var read = input.read(buffer)
                while (read > 0) {
                    digest.update(buffer, 0, read)
                    read = input.read(buffer)
                }
            }
            return digest.digest().joinToString("") { "%02x".format(it) }
        }
    }
}
