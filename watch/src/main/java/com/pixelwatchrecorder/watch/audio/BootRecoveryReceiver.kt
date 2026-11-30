package com.pixelwatchrecorder.watch.audio

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import com.pixelwatchrecorder.watch.data.ChunkLedger
import com.pixelwatchrecorder.watch.data.WatchPreferences
import com.pixelwatchrecorder.watch.sync.UploadScheduler

/**
 * Android 14+ compliant reboot recovery:
 * - NEVER attempts to silently launch a microphone foreground service from BOOT_COMPLETED
 *   (Android 14+ throws ForegroundServiceStartNotAllowedException).
 * - Salvages any unclosed chunk left on disk, computes its SHA-256, and enqueues upload.
 * - Posts a high-priority notification with a one-tap "Resume recording" action that opens
 *   MainActivity in the foreground.
 */
class BootRecoveryReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        if (action != Intent.ACTION_BOOT_COMPLETED && action != Intent.ACTION_MY_PACKAGE_REPLACED) {
            return
        }

        val prefs = WatchPreferences(context)
        val ledger = ChunkLedger(context.filesDir)
        val salvaged = ledger.salvageInterruptedSessions()
        val pending = ledger.getPendingUploads()

        if (pending.isNotEmpty()) {
            Log.i(TAG, "Re-enqueueing ${pending.size} pending/salvaged chunks after $action")
            UploadScheduler.enqueue(context)
        }

        if (prefs.wasRecordingBeforeShutdown || salvaged.isNotEmpty()) {
            prefs.wasRecordingBeforeShutdown = false
            NotificationHelper.postRebootRecoveryNotification(context, salvaged.size)
        }
    }

    companion object {
        private const val TAG = "BootRecoveryReceiver"
    }
}
