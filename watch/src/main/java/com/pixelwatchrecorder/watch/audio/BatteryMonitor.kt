package com.pixelwatchrecorder.watch.audio

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import kotlin.math.roundToInt

data class BatterySnapshot(
    val levelPct: Int,
    val isCharging: Boolean
)

data class BatteryDrainSummary(
    val modeLabel: String,
    val startPct: Int,
    val endPct: Int,
    val elapsedMinutes: Long,
    val drainPctPerHour: Double?
) {
    fun formatCompact(): String {
        val drop = (startPct - endPct).coerceAtLeast(0)
        val rate = drainPctPerHour?.let { " (~${String.format("%.1f", it)}%/hr)" } ?: ""
        return "$modeLabel: -${drop}% in ${elapsedMinutes}m$rate"
    }
}

object BatteryMonitor {
    const val LOW_BATTERY_PAUSE_PCT = 20

    fun readSnapshot(context: Context): BatterySnapshot {
        val bm = context.getSystemService(Context.BATTERY_SERVICE) as? BatteryManager
        val intent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))

        val levelFromBm = bm?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY) ?: -1
        val levelPct = if (levelFromBm in 0..100) {
            levelFromBm
        } else {
            val rawLevel = intent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
            val scale = intent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
            if (rawLevel >= 0 && scale > 0) {
                ((rawLevel * 100f) / scale).roundToInt().coerceIn(0, 100)
            } else {
                100
            }
        }

        val status = intent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val isCharging = status == BatteryManager.BATTERY_STATUS_CHARGING ||
            status == BatteryManager.BATTERY_STATUS_FULL

        return BatterySnapshot(levelPct = levelPct, isCharging = isCharging)
    }

    fun computeDrainSummary(
        modeLabel: String,
        startPct: Int,
        endPct: Int,
        elapsedMs: Long
    ): BatteryDrainSummary {
        val minutes = (elapsedMs / 60_000L).coerceAtLeast(0L)
        val drop = (startPct - endPct).coerceAtLeast(0)
        // Only compute %/hr once at least 5 minutes have elapsed so rate isn't noisy
        val rate = if (elapsedMs >= 5L * 60_000L) {
            drop.toDouble() / (elapsedMs.toDouble() / 3_600_000.0)
        } else {
            null
        }
        return BatteryDrainSummary(
            modeLabel = modeLabel,
            startPct = startPct,
            endPct = endPct,
            elapsedMinutes = minutes,
            drainPctPerHour = rate
        )
    }
}
