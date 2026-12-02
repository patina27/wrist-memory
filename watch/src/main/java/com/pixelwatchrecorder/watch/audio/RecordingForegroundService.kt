package com.pixelwatchrecorder.watch.audio

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.os.VibrationEffect
import android.os.Vibrator
import android.util.Log
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.pixelwatchrecorder.watch.complication.RecorderComplicationService
import com.pixelwatchrecorder.watch.data.ChunkLedger
import com.pixelwatchrecorder.watch.data.ConsentMode
import com.pixelwatchrecorder.watch.data.RecorderStateStore
import com.pixelwatchrecorder.watch.data.WatchPreferences
import com.pixelwatchrecorder.watch.sync.UploadScheduler
import com.pixelwatchrecorder.watch.tile.RecorderTileService
import java.io.File
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Offline-first microphone Foreground Service supporting two mutually exclusive modes:
 * 1. Manual recording: 32 kbps mono AAC-LC (.m4a) @ 16 kHz with 15-min rotating chunks,
 *    event-driven timers (no 1 Hz polling), native chronometer notification, deferred upload
 *    until Stop to avoid mid-recording radio wakeups, and 2h safety ceiling.
 * 2. Smart Ambient VAD (off by default, consent-gated): 16 kHz mono local VAD with 2s pre-roll
 *    ring buffer, lazy AAC-LC encoding only during speech, 45s silence auto-split into sessions,
 *    <=20% / charging battery guard, and empirical battery drain measurement.
 */
class RecordingForegroundService : Service() {

    private val handler = Handler(Looper.getMainLooper())
    private lateinit var ledger: ChunkLedger
    private lateinit var prefs: WatchPreferences

    private var wakeLock: PowerManager.WakeLock? = null
    private var mediaRecorder: MediaRecorder? = null

    // Manual recording state
    private var isRecording = false
    private var sessionId: String? = null
    private var chunkSeq = 0
    private var sessionStartElapsedMs = 0L
    private var sessionStartEpochMs = 0L
    private var chunkStartElapsedMs = 0L
    private var consentMode: ConsentMode = ConsentMode.CONVERSATION
    private var currentChunkFile: File? = null

    // Smart Ambient VAD state
    private val ambientRunning = AtomicBoolean(false)
    private var ambientThread: Thread? = null
    private var ambientStartElapsedMs = 0L
    private var ambientClipsSaved = 0
    @Volatile
    private var ambientSpeaking = false
    @Volatile
    private var ambientSegmentStartElapsedMs = 0L
    @Volatile
    private var ambientActiveSessionId: String? = null

    // Empirical battery measurement state
    private var batteryStartPct = -1
    private var batteryStartElapsedMs = 0L
    private var batteryModeLabel = "Manual"

    private val rotateChunkRunnable = object : Runnable {
        override fun run() {
            if (!isRecording) return
            rotateChunk()
            if (isRecording) {
                handler.postDelayed(this, CHUNK_DURATION_MS)
            }
        }
    }

    private val autoStopRunnable = Runnable {
        if (!isRecording) return@Runnable
        Log.i(TAG, "Reached 2-hour auto-stop limit; stopping recording")
        vibrateBrief(250L)
        stopRecording(notice = "Auto-stopped at 2h limit")
        NotificationHelper.postAutoStopNotification(this@RecordingForegroundService)
    }

    private val batterySampleRunnable = object : Runnable {
        override fun run() {
            if (!isRecording) return
            sampleBatteryStats(persist = true)
            handler.postDelayed(this, MANUAL_BATTERY_SAMPLE_INTERVAL_MS)
        }
    }

    private val ambientTickerRunnable = object : Runnable {
        override fun run() {
            if (!ambientRunning.get()) return
            val now = SystemClock.elapsedRealtime()
            val totalAmbientElapsed = now - ambientStartElapsedMs
            val segElapsed = if (ambientSpeaking) {
                (now - ambientSegmentStartElapsedMs).coerceAtLeast(0L)
            } else {
                0L
            }

            val batt = BatteryMonitor.readSnapshot(this@RecordingForegroundService)
            RecorderStateStore.updateBattery(batt.levelPct)

            // Guard: auto-pause Ambient on low battery (<=20%) or while charging
            if (batt.isCharging) {
                Log.i(TAG, "Ambient paused: device is charging (${batt.levelPct}%)")
                stopAmbient(
                    finalState = AmbientState.PAUSED_CHARGING,
                    notice = "Ambient paused (charging)",
                    notifyReason = "Paused while charging (${batt.levelPct}%)."
                )
                return
            }
            if (batt.levelPct <= BatteryMonitor.LOW_BATTERY_PAUSE_PCT) {
                Log.i(TAG, "Ambient paused: low battery (${batt.levelPct}%)")
                stopAmbient(
                    finalState = AmbientState.PAUSED_BATTERY,
                    notice = "Ambient paused (${batt.levelPct}%)",
                    notifyReason = "Paused at ${batt.levelPct}% battery to protect watch."
                )
                return
            }

            // Update empirical battery telemetry every 60s
            if ((totalAmbientElapsed / 1000L) % 60L == 0L && totalAmbientElapsed >= 60_000L) {
                sampleBatteryStats(persist = true)
            }

            RecorderStateStore.updateAmbient(
                ambientState = if (ambientSpeaking) AmbientState.SPEAKING else AmbientState.LISTENING,
                sessionId = ambientActiveSessionId,
                elapsedMs = segElapsed,
                clipsSaved = ambientClipsSaved
            )

            // Refresh ongoing notification every 5s while speaking or every 30s while listening
            val sec = totalAmbientElapsed / 1000L
            if ((ambientSpeaking && sec % 5L == 0L) || (!ambientSpeaking && sec % 30L == 0L)) {
                val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                nm.notify(
                    NotificationHelper.NOTIFICATION_ID_RECORDING,
                    NotificationHelper.buildAmbientNotification(
                        context = this@RecordingForegroundService,
                        isSpeaking = ambientSpeaking,
                        elapsedText = NotificationHelper.formatElapsed(segElapsed),
                        clipsSaved = ambientClipsSaved,
                        batteryPct = batt.levelPct
                    )
                )
            }

            handler.postDelayed(this, 1000L)
        }
    }

    override fun onCreate() {
        super.onCreate()
        ledger = ChunkLedger(filesDir)
        prefs = WatchPreferences(this)
        NotificationHelper.ensureChannels(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> {
                val mode = ConsentMode.fromWire(
                    intent.getStringExtra(EXTRA_CONSENT_MODE) ?: prefs.selectedConsentMode.wireValue
                )
                if (ambientRunning.get()) {
                    stopAmbientInternal(finalState = AmbientState.OFF, stopService = false)
                }
                if (!isRecording) {
                    startRecording(mode)
                }
            }
            ACTION_STOP -> {
                if (isRecording) {
                    stopRecording(notice = "Saved — syncing chunks")
                } else if (ambientRunning.get()) {
                    stopAmbient(finalState = AmbientState.OFF, notice = "Ambient stopped", notifyReason = null)
                }
            }
            ACTION_START_AMBIENT -> {
                if (isRecording) {
                    stopRecordingInternal(notice = null, stopService = false)
                }
                if (!ambientRunning.get()) {
                    startAmbient()
                }
            }
            ACTION_STOP_AMBIENT -> {
                if (ambientRunning.get()) {
                    stopAmbient(finalState = AmbientState.OFF, notice = "Ambient paused", notifyReason = null)
                } else {
                    RecorderStateStore.updateAmbient(AmbientState.OFF)
                    stopSelf()
                }
            }
        }
        return START_NOT_STICKY
    }

    private fun startRecording(mode: ConsentMode) {
        consentMode = mode
        sessionId = UUID.randomUUID().toString()
        chunkSeq = 0
        sessionStartElapsedMs = SystemClock.elapsedRealtime()
        sessionStartEpochMs = System.currentTimeMillis()

        // Start foreground immediately with microphone FGS type and native chronometer
        val notification = NotificationHelper.buildRecordingNotification(
            context = this,
            startedAtEpochMs = sessionStartEpochMs,
            consentMode = mode,
            chunkSeq = 0
        )
        ServiceCompat.startForeground(
            this,
            NotificationHelper.NOTIFICATION_ID_RECORDING,
            notification,
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        )

        acquireWakeLock()

        if (!startNextChunkRecorder()) {
            releaseWakeLock()
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return
        }

        isRecording = true
        prefs.wasRecordingBeforeShutdown = true
        beginBatteryTracking("Manual")
        vibrateBrief(80L)

        RecorderStateStore.updateRecording(
            isRecording = true,
            sessionId = sessionId,
            chunkSeq = chunkSeq,
            elapsedMs = 0L,
            consentMode = mode,
            notice = null
        )
        RecorderTileService.requestUpdate(this)
        RecorderComplicationService.requestUpdate(this)

        cancelManualTimers()
        handler.postDelayed(rotateChunkRunnable, CHUNK_DURATION_MS)
        handler.postDelayed(autoStopRunnable, MAX_SESSION_DURATION_MS)
        handler.postDelayed(batterySampleRunnable, MANUAL_BATTERY_SAMPLE_INTERVAL_MS)
    }

    private fun startNextChunkRecorder(): Boolean {
        val sid = sessionId ?: return false
        val outFile = ledger.allocateChunkFile(sid, chunkSeq)
        currentChunkFile = outFile
        chunkStartElapsedMs = SystemClock.elapsedRealtime()
        val offsetFromSessionStartMs = (chunkStartElapsedMs - sessionStartElapsedMs).coerceAtLeast(0L)

        ledger.registerActiveChunk(
            sessionId = sid,
            seq = chunkSeq,
            file = outFile,
            recordedAtMs = System.currentTimeMillis(),
            consentMode = consentMode,
            chunkStartMs = offsetFromSessionStartMs
        )

        return try {
            val recorder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                MediaRecorder(this)
            } else {
                @Suppress("DEPRECATION")
                MediaRecorder()
            }

            recorder.apply {
                setAudioSource(MediaRecorder.AudioSource.MIC)
                setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
                setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
                setAudioChannels(1)
                setAudioSamplingRate(AUDIO_SAMPLE_RATE_HZ)
                setAudioEncodingBitRate(AUDIO_BITRATE_BPS)
                setOutputFile(outFile.absolutePath)
                prepare()
                start()
            }
            mediaRecorder = recorder
            Log.i(TAG, "Started chunk $sid#$chunkSeq -> ${outFile.name}")
            true
        } catch (e: Exception) {
            Log.e(TAG, "Failed to start MediaRecorder: ${e.message}", e)
            RecorderStateStore.setNotice("Mic error: ${e.message?.take(48) ?: "failed"}")
            releaseRecorderOnly()
            false
        }
    }

    private fun rotateChunk() {
        val sid = sessionId ?: return
        val completedSeq = chunkSeq
        val chunkElapsed = (SystemClock.elapsedRealtime() - chunkStartElapsedMs).coerceAtLeast(1000L)

        stopAndReleaseRecorder()
        // Persist finalized chunk locally; defer network upload until Stop to keep radio off while recording.
        ledger.finalizeChunk(
            sessionId = sid,
            seq = completedSeq,
            durationMs = chunkElapsed,
            isFinal = false
        )

        chunkSeq += 1
        if (!startNextChunkRecorder()) {
            stopRecording(notice = "Stopped on rotation error")
        } else {
            val sessionElapsed = (SystemClock.elapsedRealtime() - sessionStartElapsedMs).coerceAtLeast(0L)
            RecorderStateStore.updateRecording(
                isRecording = true,
                sessionId = sid,
                chunkSeq = chunkSeq,
                elapsedMs = sessionElapsed,
                consentMode = consentMode
            )
            updateRecordingChunkNotification()
            RecorderStateStore.refreshFromDisk(this)
            RecorderTileService.requestUpdate(this)
        }
    }

    private fun stopRecording(notice: String?) {
        stopRecordingInternal(notice = notice, stopService = true)
    }

    private fun stopRecordingInternal(notice: String?, stopService: Boolean) {
        cancelManualTimers()

        val sid = sessionId
        val wasActive = isRecording
        val finalSeq = chunkSeq
        val chunkElapsed = (SystemClock.elapsedRealtime() - chunkStartElapsedMs).coerceAtLeast(1000L)

        isRecording = false
        prefs.wasRecordingBeforeShutdown = false

        stopAndReleaseRecorder()
        if (wasActive) {
            sampleBatteryStats(persist = true)
        }

        if (wasActive && sid != null) {
            ledger.finalizeChunk(
                sessionId = sid,
                seq = finalSeq,
                durationMs = chunkElapsed,
                isFinal = true
            )
            vibrateDoublePulse()
            UploadScheduler.enqueue(this)
        }

        RecorderStateStore.updateRecording(
            isRecording = false,
            sessionId = null,
            chunkSeq = 0,
            elapsedMs = 0L,
            consentMode = prefs.selectedConsentMode,
            notice = notice
        )
        RecorderStateStore.refreshFromDisk(this)
        RecorderTileService.requestUpdate(this)
        RecorderComplicationService.requestUpdate(this)

        if (stopService) {
            releaseWakeLock()
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
        }
    }

    @SuppressLint("MissingPermission")
    private fun startAmbient() {
        if (!prefs.ambientConsentAcknowledged) {
            RecorderStateStore.setNotice("Review Ambient consent")
            stopSelf()
            return
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            RecorderStateStore.setNotice("Mic permission needed")
            stopSelf()
            return
        }

        val batt = BatteryMonitor.readSnapshot(this)
        RecorderStateStore.updateBattery(batt.levelPct)
        if (batt.isCharging) {
            RecorderStateStore.updateAmbient(AmbientState.PAUSED_CHARGING, notice = "Unplug to start Ambient")
            stopSelf()
            return
        }
        if (batt.levelPct <= BatteryMonitor.LOW_BATTERY_PAUSE_PCT) {
            RecorderStateStore.updateAmbient(
                AmbientState.PAUSED_BATTERY,
                notice = "Battery ${batt.levelPct}% (needs >20%)"
            )
            stopSelf()
            return
        }

        ambientStartElapsedMs = SystemClock.elapsedRealtime()
        ambientClipsSaved = 0
        ambientSpeaking = false
        ambientActiveSessionId = null
        beginBatteryTracking("Ambient")

        val notification = NotificationHelper.buildAmbientNotification(
            context = this,
            isSpeaking = false,
            elapsedText = "00:00",
            clipsSaved = 0,
            batteryPct = batt.levelPct
        )
        ServiceCompat.startForeground(
            this,
            NotificationHelper.NOTIFICATION_ID_RECORDING,
            notification,
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        )

        acquireWakeLock(AMBIENT_MAX_WAKELOCK_MS)
        ambientRunning.set(true)
        prefs.ambientModeEnabled = true

        RecorderStateStore.updateAmbient(
            ambientState = AmbientState.LISTENING,
            sessionId = null,
            elapsedMs = 0L,
            clipsSaved = 0,
            notice = "Ambient VAD active"
        )
        RecorderTileService.requestUpdate(this)
        RecorderComplicationService.requestUpdate(this)
        vibrateBrief(60L)

        ambientThread = Thread({ runAmbientLoop() }, "ambient-vad-thread").apply {
            priority = Thread.NORM_PRIORITY
            start()
        }

        handler.removeCallbacks(ambientTickerRunnable)
        handler.postDelayed(ambientTickerRunnable, 1000L)
    }

    @SuppressLint("MissingPermission")
    private fun runAmbientLoop() {
        val engine = AmbientVadEngine()
        val sampleRate = engine.sampleRateHz
        val frameSamples = engine.frameSamples
        val minBufBytes = AudioRecord.getMinBufferSize(
            sampleRate,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT
        ).coerceAtLeast(frameSamples * 2 * 4)

        val audioRecord = try {
            AudioRecord(
                MediaRecorder.AudioSource.VOICE_RECOGNITION,
                sampleRate,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                minBufBytes * 2
            )
        } catch (e: Exception) {
            Log.e(TAG, "Failed to create AudioRecord for Ambient VAD: ${e.message}", e)
            handler.post {
                stopAmbient(AmbientState.OFF, "Ambient mic error", null)
            }
            return
        }

        if (audioRecord.state != AudioRecord.STATE_INITIALIZED) {
            Log.e(TAG, "AudioRecord not initialized")
            runCatching { audioRecord.release() }
            handler.post {
                stopAmbient(AmbientState.OFF, "Ambient mic init failed", null)
            }
            return
        }

        var encoder: PcmToM4aEncoder? = null
        var curSessionId: String? = null
        var curChunkSeq = 0
        var curSessionStartElapsedMs = 0L
        var curChunkStartElapsedMs = 0L
        var curFile: File? = null

        fun startNewAmbientChunk(sid: String, seq: Int, offsetMs: Long): Boolean {
            val file = ledger.allocateChunkFile(sid, seq)
            val enc = PcmToM4aEncoder(outputFile = file, sampleRateHz = sampleRate, bitRateBps = 32_000)
            return try {
                enc.start()
                ledger.registerActiveChunk(
                    sessionId = sid,
                    seq = seq,
                    file = file,
                    recordedAtMs = System.currentTimeMillis(),
                    consentMode = prefs.selectedConsentMode,
                    chunkStartMs = offsetMs
                )
                encoder = enc
                curFile = file
                curChunkStartElapsedMs = SystemClock.elapsedRealtime()
                true
            } catch (e: Exception) {
                Log.e(TAG, "Failed to start PcmToM4aEncoder: ${e.message}", e)
                enc.abortAndDelete()
                false
            }
        }

        fun finishCurrentAmbientCapture(discardTooShort: Boolean, speechMs: Long) {
            val enc = encoder
            val sid = curSessionId
            val seq = curChunkSeq
            encoder = null
            curSessionId = null
            ambientSpeaking = false
            ambientActiveSessionId = null

            if (enc != null && sid != null) {
                if (discardTooShort && seq == 0) {
                    enc.abortAndDelete()
                    curFile?.let { runCatching { it.delete() } }
                    ledger.discardChunk(sid, seq)
                    Log.d(TAG, "Ambient discarded short trigger (${speechMs}ms speech)")
                } else {
                    val encodedMs = enc.finish().coerceAtLeast(1000L)
                    ledger.finalizeChunk(
                        sessionId = sid,
                        seq = seq,
                        durationMs = encodedMs,
                        isFinal = true
                    )
                    ambientClipsSaved += 1
                    Log.i(TAG, "Ambient saved clip $sid#$seq (${encodedMs}ms, speech=${speechMs}ms)")
                    UploadScheduler.enqueue(this@RecordingForegroundService)
                    handler.post { RecorderStateStore.refreshFromDisk(this@RecordingForegroundService) }
                }
            }
            curFile = null
        }

        val frameBuffer = ShortArray(frameSamples)
        try {
            audioRecord.startRecording()
            Log.i(TAG, "Ambient VAD AudioRecord loop started (${sampleRate}Hz mono)")

            while (ambientRunning.get()) {
                val read = audioRecord.read(frameBuffer, 0, frameSamples)
                if (read <= 0) continue

                val frame = if (read == frameSamples) frameBuffer else frameBuffer.copyOf(read)
                val actions = engine.processFrame(frame)
                for (action in actions) {
                    when (action) {
                        is VadAction.StartCapture -> {
                            val sid = UUID.randomUUID().toString()
                            curSessionId = sid
                            curChunkSeq = 0
                            curSessionStartElapsedMs = SystemClock.elapsedRealtime()
                            if (startNewAmbientChunk(sid, 0, 0L)) {
                                ambientSpeaking = true
                                ambientSegmentStartElapsedMs = curSessionStartElapsedMs
                                ambientActiveSessionId = sid
                                for (preFrame in action.preRollFrames) {
                                    encoder?.writePcm(preFrame)
                                }
                                Log.i(TAG, "Ambient speech detected -> started $sid (preRoll=${action.preRollFrames.size} frames)")
                            }
                        }
                        is VadAction.AppendFrame -> {
                            encoder?.writePcm(action.samples)
                        }
                        VadAction.RotateChunk -> {
                            val enc = encoder
                            val sid = curSessionId
                            if (enc != null && sid != null) {
                                val encodedMs = enc.finish().coerceAtLeast(1000L)
                                ledger.finalizeChunk(
                                    sessionId = sid,
                                    seq = curChunkSeq,
                                    durationMs = encodedMs,
                                    isFinal = false
                                )
                                UploadScheduler.enqueue(this@RecordingForegroundService)
                                curChunkSeq += 1
                                val nextOffsetMs = (SystemClock.elapsedRealtime() - curSessionStartElapsedMs).coerceAtLeast(0L)
                                if (!startNewAmbientChunk(sid, curChunkSeq, nextOffsetMs)) {
                                    encoder = null
                                    curSessionId = null
                                    ambientSpeaking = false
                                    ambientActiveSessionId = null
                                }
                            }
                        }
                        is VadAction.FinishCapture -> {
                            finishCurrentAmbientCapture(action.discardTooShort, action.speechDurationMs)
                        }
                    }
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Ambient VAD loop error: ${e.message}", e)
        } finally {
            val pendingFinish = engine.flushActiveCapture()
            if (pendingFinish != null) {
                finishCurrentAmbientCapture(pendingFinish.discardTooShort, pendingFinish.speechDurationMs)
            } else if (encoder != null) {
                finishCurrentAmbientCapture(discardTooShort = false, speechMs = 2000L)
            }
            runCatching { audioRecord.stop() }
            runCatching { audioRecord.release() }
            Log.i(TAG, "Ambient VAD loop exited cleanly")
        }
    }

    private fun stopAmbient(
        finalState: AmbientState,
        notice: String?,
        notifyReason: String?
    ) {
        stopAmbientInternal(finalState = finalState, stopService = true)
        if (notice != null) {
            RecorderStateStore.setNotice(notice)
        }
        if (notifyReason != null) {
            NotificationHelper.postAmbientPausedNotification(this, notifyReason)
        }
    }

    private fun stopAmbientInternal(finalState: AmbientState, stopService: Boolean) {
        handler.removeCallbacks(ambientTickerRunnable)
        val wasRunning = ambientRunning.getAndSet(false)
        val thread = ambientThread
        ambientThread = null
        if (thread != null && thread != Thread.currentThread()) {
            runCatching { thread.join(2500L) }
        }
        if (wasRunning) {
            sampleBatteryStats(persist = true)
            vibrateDoublePulse()
        }
        prefs.ambientModeEnabled = false
        ambientSpeaking = false
        ambientActiveSessionId = null

        RecorderStateStore.updateAmbient(
            ambientState = finalState,
            sessionId = null,
            elapsedMs = 0L,
            clipsSaved = ambientClipsSaved
        )
        RecorderStateStore.refreshFromDisk(this)
        RecorderTileService.requestUpdate(this)
        RecorderComplicationService.requestUpdate(this)

        if (stopService) {
            releaseWakeLock()
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
        }
    }

    private fun beginBatteryTracking(modeLabel: String) {
        val snap = BatteryMonitor.readSnapshot(this)
        batteryModeLabel = modeLabel
        batteryStartPct = snap.levelPct
        batteryStartElapsedMs = SystemClock.elapsedRealtime()
        RecorderStateStore.updateBattery(snap.levelPct)
        Log.i(TAG, "[BatteryStats] Started $modeLabel at ${snap.levelPct}%")
    }

    private fun sampleBatteryStats(persist: Boolean) {
        if (batteryStartPct < 0) return
        val snap = BatteryMonitor.readSnapshot(this)
        val elapsedMs = (SystemClock.elapsedRealtime() - batteryStartElapsedMs).coerceAtLeast(0L)
        val summary = BatteryMonitor.computeDrainSummary(
            modeLabel = batteryModeLabel,
            startPct = batteryStartPct,
            endPct = snap.levelPct,
            elapsedMs = elapsedMs
        )
        val formatted = summary.formatCompact()
        Log.i(TAG, "[BatteryStats] $formatted (now=${snap.levelPct}%, charging=${snap.isCharging})")
        if (persist && elapsedMs >= 60_000L) {
            prefs.lastBatteryStats = formatted
            RecorderStateStore.updateBattery(snap.levelPct, formatted)
        } else {
            RecorderStateStore.updateBattery(snap.levelPct)
        }
    }

    private fun stopAndReleaseRecorder() {
        val recorder = mediaRecorder ?: return
        mediaRecorder = null
        try {
            recorder.stop()
        } catch (e: RuntimeException) {
            // MediaRecorder.stop() can throw if stopped < ~300ms after start
            Log.w(TAG, "MediaRecorder stop warning: ${e.message}")
        } finally {
            runCatching { recorder.reset() }
            runCatching { recorder.release() }
        }
    }

    private fun releaseRecorderOnly() {
        val recorder = mediaRecorder ?: return
        mediaRecorder = null
        runCatching { recorder.reset() }
        runCatching { recorder.release() }
    }

    private fun cancelManualTimers() {
        handler.removeCallbacks(rotateChunkRunnable)
        handler.removeCallbacks(autoStopRunnable)
        handler.removeCallbacks(batterySampleRunnable)
    }

    private fun updateRecordingChunkNotification() {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(
            NotificationHelper.NOTIFICATION_ID_RECORDING,
            NotificationHelper.buildRecordingNotification(
                context = this,
                startedAtEpochMs = sessionStartEpochMs,
                consentMode = consentMode,
                chunkSeq = chunkSeq
            )
        )
    }

    private fun acquireWakeLock(timeoutMs: Long = MAX_SESSION_DURATION_MS + 5 * 60 * 1000L) {
        releaseWakeLock()
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            "PixelWatchRecorder::RecordingWakeLock"
        ).apply {
            setReferenceCounted(false)
            acquire(timeoutMs)
        }
    }

    private fun releaseWakeLock() {
        wakeLock?.let {
            if (it.isHeld) {
                runCatching { it.release() }
            }
        }
        wakeLock = null
    }

    @Suppress("DEPRECATION")
    private fun vibrateBrief(durationMs: Long) {
        runCatching {
            val vibrator = getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator ?: return
            vibrator.vibrate(VibrationEffect.createOneShot(durationMs, VibrationEffect.DEFAULT_AMPLITUDE))
        }
    }

    @Suppress("DEPRECATION")
    private fun vibrateDoublePulse() {
        runCatching {
            val vibrator = getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator ?: return
            vibrator.vibrate(
                VibrationEffect.createWaveform(longArrayOf(0L, 45L, 75L, 45L), -1)
            )
        }
    }

    override fun onDestroy() {
        cancelManualTimers()
        handler.removeCallbacks(ambientTickerRunnable)
        if (isRecording) {
            stopRecordingInternal(notice = "Recording ended", stopService = false)
        }
        if (ambientRunning.get()) {
            stopAmbientInternal(finalState = AmbientState.OFF, stopService = false)
        }
        releaseRecorderOnly()
        releaseWakeLock()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        private const val TAG = "RecordingFGS"

        const val ACTION_START = "com.pixelwatchrecorder.watch.action.START"
        const val ACTION_STOP = "com.pixelwatchrecorder.watch.action.STOP"
        const val ACTION_START_AMBIENT = "com.pixelwatchrecorder.watch.action.START_AMBIENT"
        const val ACTION_STOP_AMBIENT = "com.pixelwatchrecorder.watch.action.STOP_AMBIENT"
        const val EXTRA_CONSENT_MODE = "consent_mode"

        // 32 kbps mono AAC-LC @ 16 kHz (~14.4 MB/hr — crisp speech ASR, lower CPU & radio cost)
        const val AUDIO_BITRATE_BPS = 32_000
        const val AUDIO_SAMPLE_RATE_HZ = 16_000

        // 15-minute rotating chunks, 2-hour auto-stop safety ceiling for manual mode
        const val CHUNK_DURATION_MS = 15L * 60L * 1000L
        const val MAX_SESSION_DURATION_MS = 2L * 60L * 60L * 1000L
        const val MANUAL_BATTERY_SAMPLE_INTERVAL_MS = 5L * 60L * 1000L
        // 10-hour safety ceiling for Ambient VAD (battery guard <=20% stops earlier if needed)
        const val AMBIENT_MAX_WAKELOCK_MS = 10L * 60L * 60L * 1000L

        fun startIntent(context: Context, mode: ConsentMode): Intent =
            Intent(context, RecordingForegroundService::class.java).apply {
                action = ACTION_START
                putExtra(EXTRA_CONSENT_MODE, mode.wireValue)
            }

        fun stopIntent(context: Context): Intent =
            Intent(context, RecordingForegroundService::class.java).apply {
                action = ACTION_STOP
            }

        fun startAmbientIntent(context: Context): Intent =
            Intent(context, RecordingForegroundService::class.java).apply {
                action = ACTION_START_AMBIENT
            }

        fun stopAmbientIntent(context: Context): Intent =
            Intent(context, RecordingForegroundService::class.java).apply {
                action = ACTION_STOP_AMBIENT
            }
    }
}
