package com.pixelwatchrecorder.watch.data

import android.content.Context
import com.pixelwatchrecorder.watch.audio.AmbientState
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

data class RecorderUiState(
    val isRecording: Boolean = false,
    val ambientState: AmbientState = AmbientState.OFF,
    val ambientModeEnabled: Boolean = false,
    val ambientConsentAcknowledged: Boolean = false,
    val ambientClipsSaved: Int = 0,
    val activeSessionId: String? = null,
    val activeChunkSeq: Int = 0,
    val elapsedMs: Long = 0L,
    val recordingStartedAtEpochMs: Long? = null,
    val consentMode: ConsentMode = ConsentMode.CONVERSATION,
    val consentAcknowledged: Boolean = false,
    val isConfigured: Boolean = false,
    val serverBaseUrl: String = "",
    val lteFallbackEnabled: Boolean = false,
    val wristGestureEnabled: Boolean = true,
    val batteryLevelPct: Int? = null,
    val lastBatteryStats: String = "",
    val syncSummary: SyncSummary = SyncSummary(0, 0, 0, null),
    val lastNotice: String? = null
)

object RecorderStateStore {
    private val _state = MutableStateFlow(RecorderUiState())
    val state: StateFlow<RecorderUiState> = _state.asStateFlow()

    fun refreshFromDisk(context: Context) {
        val prefs = WatchPreferences(context)
        val ledger = ChunkLedger(context.filesDir)
        val summary = ledger.getSyncSummary()
        _state.update { current ->
            current.copy(
                consentMode = if (current.isRecording) current.consentMode else prefs.selectedConsentMode,
                consentAcknowledged = prefs.consentAcknowledged,
                ambientModeEnabled = prefs.ambientModeEnabled,
                ambientConsentAcknowledged = prefs.ambientConsentAcknowledged,
                lastBatteryStats = prefs.lastBatteryStats,
                isConfigured = prefs.isConfigured(),
                serverBaseUrl = prefs.serverBaseUrl,
                lteFallbackEnabled = prefs.lteFallbackEnabled,
                wristGestureEnabled = prefs.wristGestureEnabled,
                syncSummary = summary
            )
        }
    }

    fun updateRecording(
        isRecording: Boolean,
        sessionId: String?,
        chunkSeq: Int,
        elapsedMs: Long,
        consentMode: ConsentMode,
        notice: String? = null
    ) {
        _state.update {
            val startedEpoch = if (isRecording) {
                if (it.isRecording && it.activeSessionId == sessionId && it.recordingStartedAtEpochMs != null) {
                    it.recordingStartedAtEpochMs
                } else {
                    System.currentTimeMillis() - elapsedMs.coerceAtLeast(0L)
                }
            } else {
                null
            }
            it.copy(
                isRecording = isRecording,
                activeSessionId = sessionId,
                activeChunkSeq = chunkSeq,
                elapsedMs = elapsedMs,
                recordingStartedAtEpochMs = startedEpoch,
                consentMode = consentMode,
                lastNotice = notice ?: it.lastNotice
            )
        }
    }

    fun updateAmbient(
        ambientState: AmbientState,
        sessionId: String? = null,
        elapsedMs: Long = 0L,
        clipsSaved: Int? = null,
        notice: String? = null
    ) {
        _state.update {
            val speaking = ambientState == AmbientState.SPEAKING
            val startedEpoch = if (speaking) {
                if (it.ambientState == AmbientState.SPEAKING && it.activeSessionId == sessionId && it.recordingStartedAtEpochMs != null) {
                    it.recordingStartedAtEpochMs
                } else {
                    System.currentTimeMillis() - elapsedMs.coerceAtLeast(0L)
                }
            } else {
                null
            }
            it.copy(
                ambientState = ambientState,
                isRecording = speaking,
                activeSessionId = sessionId,
                elapsedMs = elapsedMs,
                recordingStartedAtEpochMs = startedEpoch,
                ambientClipsSaved = clipsSaved ?: it.ambientClipsSaved,
                lastNotice = notice ?: it.lastNotice
            )
        }
    }

    fun updateBattery(levelPct: Int, statsText: String? = null) {
        _state.update {
            it.copy(
                batteryLevelPct = levelPct,
                lastBatteryStats = statsText ?: it.lastBatteryStats
            )
        }
    }

    fun setNotice(notice: String?) {
        _state.update { it.copy(lastNotice = notice) }
    }
}
