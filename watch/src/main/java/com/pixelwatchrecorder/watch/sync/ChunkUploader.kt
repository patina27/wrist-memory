package com.pixelwatchrecorder.watch.sync

import com.pixelwatchrecorder.watch.data.ChunkLedger
import com.pixelwatchrecorder.watch.data.ChunkRecord
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.asRequestBody
import org.json.JSONObject
import java.io.File
import java.io.IOException

sealed class UploadOutcome {
    data object Success : UploadOutcome()
    data class RetryableError(val message: String) : UploadOutcome()
    data class FatalError(val message: String) : UploadOutcome()
}

class ChunkUploader(
    private val httpClient: OkHttpClient,
    private val baseUrl: String,
    private val uploadToken: String,
    private val deviceId: String
) {
    fun uploadChunk(record: ChunkRecord, ledger: ChunkLedger): UploadOutcome {
        val file = File(record.filePath)
        if (!file.exists() || file.length() == 0L) {
            ledger.markFailed(record.sessionId, record.seq, "Local audio file missing")
            return UploadOutcome.FatalError("Local audio file missing")
        }

        val effectiveSha = record.sha256.ifBlank { ChunkLedger.computeSha256Hex(file) }
        val url = "${baseUrl.trimEnd('/')}/v1/sessions/${record.sessionId}/chunks/${record.seq}"

        ledger.markUploading(record.sessionId, record.seq)

        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $uploadToken")
            .header("X-Chunk-Sha256", effectiveSha)
            .header("X-Chunk-Start-Ms", record.chunkStartMs.toString())
            .header("X-Chunk-Duration-Ms", record.durationMs.toString())
            .header("X-Session-Final", record.isFinal.toString())
            .header("X-Recorded-At", record.recordedAtIso)
            .header("X-Consent-Mode", record.consentMode)
            .header("X-Device-Id", deviceId)
            .put(file.asRequestBody(AUDIO_MP4))
            .build()

        return try {
            httpClient.newCall(request).execute().use { response ->
                val bodyStr = response.body?.string().orEmpty()
                when (response.code) {
                    200, 201 -> {
                        val ackSha = runCatching { JSONObject(bodyStr).optString("sha256", "") }
                            .getOrDefault("")
                        if (ackSha.isBlank()) {
                            val msg = "Server 2xx missing sha256 ACK; keeping local file"
                            ledger.markFailed(record.sessionId, record.seq, msg)
                            return UploadOutcome.RetryableError(msg)
                        }
                        val verified = ledger.confirmUploadedAndDeleteLocal(
                            sessionId = record.sessionId,
                            seq = record.seq,
                            serverAckSha256 = ackSha
                        )
                        if (verified) {
                            UploadOutcome.Success
                        } else {
                            UploadOutcome.RetryableError("Server SHA-256 mismatch; local file retained")
                        }
                    }
                    401, 403 -> {
                        val msg = "Auth failed (${response.code}) — check Watch token"
                        ledger.markFailed(record.sessionId, record.seq, msg)
                        UploadOutcome.FatalError(msg)
                    }
                    400, 422 -> {
                        val msg = "Rejected (${response.code}): ${bodyStr.take(120)}"
                        ledger.markFailed(record.sessionId, record.seq, msg)
                        UploadOutcome.RetryableError(msg)
                    }
                    429, in 500..599 -> {
                        val msg = "Server error (${response.code}); will retry"
                        ledger.markFailed(record.sessionId, record.seq, msg)
                        UploadOutcome.RetryableError(msg)
                    }
                    else -> {
                        val msg = "Unexpected HTTP ${response.code}"
                        ledger.markFailed(record.sessionId, record.seq, msg)
                        UploadOutcome.RetryableError(msg)
                    }
                }
            }
        } catch (e: IOException) {
            val msg = "Network error: ${e.message ?: e.javaClass.simpleName}"
            ledger.markFailed(record.sessionId, record.seq, msg)
            UploadOutcome.RetryableError(msg)
        }
    }

    companion object {
        private val AUDIO_MP4 = "audio/mp4".toMediaType()
    }
}
