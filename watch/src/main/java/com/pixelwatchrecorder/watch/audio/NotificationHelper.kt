package com.pixelwatchrecorder.watch.audio

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import com.pixelwatchrecorder.watch.R
import com.pixelwatchrecorder.watch.data.ConsentMode
import com.pixelwatchrecorder.watch.ui.MainActivity

object NotificationHelper {
    const val CHANNEL_RECORDING = "recording_ongoing"
    const val CHANNEL_ALERTS = "recording_alerts"
    const val NOTIFICATION_ID_RECORDING = 1001
    const val NOTIFICATION_ID_RECOVERY = 1002
    const val NOTIFICATION_ID_AUTOSTOP = 1003
    const val NOTIFICATION_ID_AMBIENT_PAUSED = 1004

    fun ensureChannels(context: Context) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        val recordingChannel = NotificationChannel(
            CHANNEL_RECORDING,
            "Active Recording",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Visible ongoing indicator while watch microphone is recording"
            setShowBadge(false)
        }

        val alertsChannel = NotificationChannel(
            CHANNEL_ALERTS,
            "Recording Alerts & Recovery",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "Reboot recovery and 2-hour auto-stop alerts"
        }

        manager.createNotificationChannel(recordingChannel)
        manager.createNotificationChannel(alertsChannel)
    }

    fun buildRecordingNotification(
        context: Context,
        startedAtEpochMs: Long,
        consentMode: ConsentMode,
        chunkSeq: Int
    ): Notification {
        val openAppIntent = PendingIntent.getActivity(
            context,
            10,
            Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val stopIntent = PendingIntent.getService(
            context,
            11,
            Intent(context, RecordingForegroundService::class.java).apply {
                action = RecordingForegroundService.ACTION_STOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val modeLabel = if (consentMode == ConsentMode.SOLO) "Solo" else "Conversation"

        return NotificationCompat.Builder(context, CHANNEL_RECORDING)
            .setSmallIcon(R.drawable.ic_mic)
            .setContentTitle("Recording")
            .setContentText("$modeLabel · chunk #${chunkSeq + 1}")
            .setWhen(startedAtEpochMs)
            .setShowWhen(true)
            .setUsesChronometer(true)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(openAppIntent)
            .addAction(R.drawable.ic_stop, "Stop", stopIntent)
            .build()
    }

    fun buildAmbientNotification(
        context: Context,
        isSpeaking: Boolean,
        elapsedText: String,
        clipsSaved: Int,
        batteryPct: Int?
    ): Notification {
        ensureChannels(context)

        val openAppIntent = PendingIntent.getActivity(
            context,
            12,
            Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val stopIntent = PendingIntent.getService(
            context,
            13,
            Intent(context, RecordingForegroundService::class.java).apply {
                action = RecordingForegroundService.ACTION_STOP_AMBIENT
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val title = if (isSpeaking) "Ambient • Capturing $elapsedText" else "Ambient • Listening (VAD)"
        val battText = batteryPct?.let { " • ${it}%" } ?: ""
        val subtitle = "$clipsSaved clip(s) saved$battText — Silence discarded locally"

        return NotificationCompat.Builder(context, CHANNEL_RECORDING)
            .setSmallIcon(R.drawable.ic_mic)
            .setContentTitle(title)
            .setContentText(subtitle)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(openAppIntent)
            .addAction(R.drawable.ic_stop, "Stop", stopIntent)
            .build()
    }

    fun postAmbientPausedNotification(context: Context, reason: String) {
        ensureChannels(context)
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        val openIntent = PendingIntent.getActivity(
            context,
            22,
            Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val notification = NotificationCompat.Builder(context, CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_mic)
            .setContentTitle("Ambient VAD paused")
            .setContentText(reason)
            .setAutoCancel(true)
            .setContentIntent(openIntent)
            .build()

        manager.notify(NOTIFICATION_ID_AMBIENT_PAUSED, notification)
    }

    fun postRebootRecoveryNotification(context: Context, salvagedCount: Int) {
        ensureChannels(context)
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        val resumeIntent = PendingIntent.getActivity(
            context,
            20,
            Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(MainActivity.EXTRA_ACTION, MainActivity.ACTION_START_RECORDING)
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val body = if (salvagedCount > 0) {
            "Saved $salvagedCount interrupted chunk(s) for upload. Tap to resume recording."
        } else {
            "Recording stopped during reboot. Tap to resume recording."
        }

        val notification = NotificationCompat.Builder(context, CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_mic)
            .setContentTitle("Recording interrupted")
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(resumeIntent)
            .addAction(R.drawable.ic_mic, "Resume recording", resumeIntent)
            .build()

        manager.notify(NOTIFICATION_ID_RECOVERY, notification)
    }

    fun postAutoStopNotification(context: Context) {
        ensureChannels(context)
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        val openIntent = PendingIntent.getActivity(
            context,
            21,
            Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val notification = NotificationCompat.Builder(context, CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_mic)
            .setContentTitle("Recording auto-stopped (2h limit)")
            .setContentText("Saved all chunks and queued upload to protect battery.")
            .setAutoCancel(true)
            .setContentIntent(openIntent)
            .build()

        manager.notify(NOTIFICATION_ID_AUTOSTOP, notification)
    }

    fun formatElapsed(ms: Long): String {
        val totalSec = (ms / 1000L).coerceAtLeast(0L)
        val h = totalSec / 3600
        val m = (totalSec % 3600) / 60
        val s = totalSec % 60
        return if (h > 0) {
            "%d:%02d:%02d".format(h, m, s)
        } else {
            "%02d:%02d".format(m, s)
        }
    }
}
