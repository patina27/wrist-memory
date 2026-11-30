package com.pixelwatchrecorder.watch.audio

import kotlin.math.log10
import kotlin.math.sqrt

enum class AmbientState {
    OFF,
    LISTENING,
    SPEAKING,
    PAUSED_BATTERY,
    PAUSED_CHARGING
}

sealed class VadAction {
    data class StartCapture(val preRollFrames: List<ShortArray>) : VadAction()
    data class AppendFrame(val samples: ShortArray) : VadAction()
    object RotateChunk : VadAction()
    data class FinishCapture(val discardTooShort: Boolean, val speechDurationMs: Long) : VadAction()
}

/**
 * Lightweight 16 kHz mono PCM16 Voice Activity Detection & session-splitting engine.
 *
 * - Runs completely in-memory during LISTENING (2.0s circular pre-roll ring buffer, zero encoding/disk I/O).
 * - Adapts noise floor slowly to room ambiance so quiet rooms and coffee shops both trigger reliably.
 * - Triggers capture only on sustained speech (rejecting brief clicks/bumps).
 * - Automatically splits into a finished session after [silenceSplitMs] of continuous silence,
 *   and discards false triggers shorter than [minSpeechDurationMs].
 */
class AmbientVadEngine(
    val sampleRateHz: Int = SAMPLE_RATE_HZ,
    val frameMs: Int = FRAME_MS,
    val preRollMs: Int = PRE_ROLL_MS,
    val silenceSplitMs: Long = SILENCE_SPLIT_MS,
    val chunkRotateMs: Long = CHUNK_ROTATE_MS,
    val minSpeechDurationMs: Long = MIN_SPEECH_DURATION_MS
) {
    val frameSamples: Int = (sampleRateHz * frameMs) / 1000
    private val preRollCapacity: Int = (preRollMs / frameMs).coerceAtLeast(1)

    private val preRollRing = ArrayDeque<ShortArray>(preRollCapacity + 1)
    private val onsetWindow = ArrayDeque<Boolean>(ONSET_WINDOW_FRAMES + 1)

    private var noiseFloorDb: Double = INITIAL_NOISE_FLOOR_DB
    private var capturing: Boolean = false
    private var continuousSilenceMs: Long = 0L
    private var chunkElapsedMs: Long = 0L
    private var speechDurationMs: Long = 0L

    val isCapturing: Boolean
        get() = capturing

    val currentNoiseFloorDb: Double
        get() = noiseFloorDb

    fun reset() {
        preRollRing.clear()
        onsetWindow.clear()
        noiseFloorDb = INITIAL_NOISE_FLOOR_DB
        capturing = false
        continuousSilenceMs = 0L
        chunkElapsedMs = 0L
        speechDurationMs = 0L
    }

    /**
     * Feeds one PCM16 frame (expected [frameSamples] samples) and returns the ordered
     * encoder actions to perform.
     */
    fun processFrame(samples: ShortArray): List<VadAction> {
        if (samples.isEmpty()) return emptyList()

        val db = computeRmsDbfs(samples)
        val zcr = computeZeroCrossingRate(samples)
        val thresholdDb = maxOf(MIN_SPEECH_DB, noiseFloorDb + SPEECH_SNR_DB)
        val isVoiceFrame = db >= thresholdDb && zcr in VOICE_ZCR_MIN..VOICE_ZCR_MAX

        if (!capturing) {
            // Update adaptive noise floor only on non-speech frames so speech never drags it up
            if (!isVoiceFrame) {
                noiseFloorDb = (noiseFloorDb * (1.0 - NOISE_FLOOR_ALPHA) + db * NOISE_FLOOR_ALPHA)
                    .coerceIn(MIN_NOISE_FLOOR_DB, MAX_NOISE_FLOOR_DB)
            }

            // Copy into circular pre-roll ring buffer
            if (preRollRing.size >= preRollCapacity) {
                preRollRing.removeFirst()
            }
            preRollRing.addLast(samples.copyOf())

            // Track sustained voice onset window
            if (onsetWindow.size >= ONSET_WINDOW_FRAMES) {
                onsetWindow.removeFirst()
            }
            onsetWindow.addLast(isVoiceFrame)

            val voiceCount = onsetWindow.count { it }
            if (onsetWindow.size >= ONSET_MIN_FRAMES && voiceCount >= ONSET_REQUIRED_VOICE_FRAMES) {
                capturing = true
                continuousSilenceMs = 0L
                chunkElapsedMs = (preRollRing.size * frameMs).toLong()
                speechDurationMs = (voiceCount * frameMs).toLong()

                val snapshot = preRollRing.toList()
                preRollRing.clear()
                onsetWindow.clear()
                return listOf(VadAction.StartCapture(snapshot))
            }
            return emptyList()
        }

        // Actively capturing speech
        val actions = mutableListOf<VadAction>()
        actions.add(VadAction.AppendFrame(samples.copyOf()))
        chunkElapsedMs += frameMs

        if (isVoiceFrame) {
            continuousSilenceMs = 0L
            speechDurationMs += frameMs
        } else {
            continuousSilenceMs += frameMs
            // Very gently adapt floor during long pauses
            if (db < thresholdDb - 4.0) {
                noiseFloorDb = (noiseFloorDb * 0.995 + db * 0.005)
                    .coerceIn(MIN_NOISE_FLOOR_DB, MAX_NOISE_FLOOR_DB)
            }
        }

        if (continuousSilenceMs >= silenceSplitMs) {
            val totalSpeech = speechDurationMs
            val discard = totalSpeech < minSpeechDurationMs
            capturing = false
            continuousSilenceMs = 0L
            chunkElapsedMs = 0L
            speechDurationMs = 0L
            actions.add(VadAction.FinishCapture(discardTooShort = discard, speechDurationMs = totalSpeech))
        } else if (chunkElapsedMs >= chunkRotateMs) {
            chunkElapsedMs = 0L
            actions.add(VadAction.RotateChunk)
        }

        return actions
    }

    /**
     * Forces graceful completion of an active capture (e.g. user toggles off or low battery).
     */
    fun flushActiveCapture(): VadAction.FinishCapture? {
        if (!capturing) return null
        val totalSpeech = speechDurationMs
        val discard = totalSpeech < minSpeechDurationMs
        capturing = false
        continuousSilenceMs = 0L
        chunkElapsedMs = 0L
        speechDurationMs = 0L
        return VadAction.FinishCapture(discardTooShort = discard, speechDurationMs = totalSpeech)
    }

    companion object {
        const val SAMPLE_RATE_HZ = 16_000
        const val FRAME_MS = 20
        const val PRE_ROLL_MS = 2_000
        const val SILENCE_SPLIT_MS = 45_000L
        const val CHUNK_ROTATE_MS = 15L * 60L * 1000L
        const val MIN_SPEECH_DURATION_MS = 1_500L

        private const val INITIAL_NOISE_FLOOR_DB = -52.0
        private const val MIN_NOISE_FLOOR_DB = -66.0
        private const val MAX_NOISE_FLOOR_DB = -30.0
        private const val NOISE_FLOOR_ALPHA = 0.04

        private const val MIN_SPEECH_DB = -40.0
        private const val SPEECH_SNR_DB = 10.0
        private const val VOICE_ZCR_MIN = 0.015
        private const val VOICE_ZCR_MAX = 0.42

        // Require >= 14 voice frames (280ms) within a 22-frame (440ms) window to trigger
        private const val ONSET_WINDOW_FRAMES = 22
        private const val ONSET_MIN_FRAMES = 14
        private const val ONSET_REQUIRED_VOICE_FRAMES = 14

        fun computeRmsDbfs(samples: ShortArray): Double {
            if (samples.isEmpty()) return -90.0
            var sumSq = 0.0
            for (s in samples) {
                val normalized = s.toDouble() / 32768.0
                sumSq += normalized * normalized
            }
            val rms = sqrt(sumSq / samples.size)
            if (rms <= 1e-6) return -90.0
            return 20.0 * log10(rms)
        }

        fun computeZeroCrossingRate(samples: ShortArray): Double {
            if (samples.size < 2) return 0.0
            var crossings = 0
            for (i in 1 until samples.size) {
                val prev = samples[i - 1]
                val curr = samples[i]
                if ((prev >= 0 && curr < 0) || (prev < 0 && curr >= 0)) {
                    crossings++
                }
            }
            return crossings.toDouble() / (samples.size - 1).toDouble()
        }
    }
}
