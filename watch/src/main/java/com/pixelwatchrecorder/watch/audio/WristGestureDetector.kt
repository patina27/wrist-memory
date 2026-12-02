package com.pixelwatchrecorder.watch.audio

import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.util.Log
import kotlin.math.abs
import kotlin.math.sign

/**
 * Pure state machine detecting a deliberate back-and-forth wrist twist (flip & return)
 * on any gyroscope axis. Designed to ignore gentle arm swings and Tilt-to-Wake while
 * responding reliably to an intentional single-handed flick.
 */
class WristTwistStateMachine(
    private val firstPeakRadPerSec: Float = 4.2f,
    private val returnPeakRadPerSec: Float = 3.8f,
    private val minReturnDelayMs: Long = 110L,
    private val maxReturnWindowMs: Long = 750L,
    private val cooldownMs: Long = 2500L
) {
    private var armedAxis: Int = -1
    private var armedSign: Float = 0f
    private var armedAtMs: Long = 0L
    private var lastTriggerMs: Long = -cooldownMs

    fun reset() {
        armedAxis = -1
        armedSign = 0f
        armedAtMs = 0L
    }

    /**
     * Feeds a 3-axis gyroscope sample (rad/s) at monotonic [timestampMs].
     * Returns true exactly when a full twist-and-return gesture completes.
     */
    fun onGyroSample(gx: Float, gy: Float, gz: Float, timestampMs: Long): Boolean {
        if (timestampMs - lastTriggerMs < cooldownMs) {
            return false
        }

        val values = floatArrayOf(gx, gy, gz)

        if (armedAxis >= 0) {
            val elapsed = timestampMs - armedAtMs
            if (elapsed > maxReturnWindowMs) {
                reset()
            } else if (elapsed >= minReturnDelayMs) {
                val axisVal = values[armedAxis]
                if (abs(axisVal) >= returnPeakRadPerSec && sign(axisVal) == -armedSign) {
                    reset()
                    lastTriggerMs = timestampMs
                    return true
                }
            }
        }

        if (armedAxis < 0) {
            var bestAxis = -1
            var bestMag = firstPeakRadPerSec
            for (i in 0..2) {
                val mag = abs(values[i])
                if (mag >= bestMag) {
                    bestMag = mag
                    bestAxis = i
                }
            }
            if (bestAxis >= 0) {
                armedAxis = bestAxis
                armedSign = sign(values[bestAxis])
                armedAtMs = timestampMs
            }
        }

        return false
    }
}

/**
 * Foreground-only gyroscope listener for hands-free wrist-twist recording toggle.
 * Unregisters cleanly on pause so there is zero background battery draw.
 */
class WristGestureDetector(
    context: Context,
    private val onGestureTriggered: () -> Unit
) : SensorEventListener {

    private val sensorManager =
        context.applicationContext.getSystemService(Context.SENSOR_SERVICE) as? SensorManager
    private val gyroSensor: Sensor? = sensorManager?.getDefaultSensor(Sensor.TYPE_GYROSCOPE)
    private val stateMachine = WristTwistStateMachine()
    private var isRegistered = false

    val isAvailable: Boolean
        get() = gyroSensor != null

    fun start() {
        if (isRegistered || gyroSensor == null || sensorManager == null) return
        stateMachine.reset()
        isRegistered = sensorManager.registerListener(
            this,
            gyroSensor,
            SensorManager.SENSOR_DELAY_UI,
            GYRO_BATCH_LATENCY_US
        )
        Log.d(TAG, "WristGestureDetector started=$isRegistered")
    }

    fun stop() {
        if (!isRegistered || sensorManager == null) return
        sensorManager.unregisterListener(this)
        isRegistered = false
        stateMachine.reset()
        Log.d(TAG, "WristGestureDetector stopped")
    }

    override fun onSensorChanged(event: SensorEvent) {
        if (event.sensor.type != Sensor.TYPE_GYROSCOPE || event.values.size < 3) return
        val timestampMs = event.timestamp / 1_000_000L
        if (stateMachine.onGyroSample(event.values[0], event.values[1], event.values[2], timestampMs)) {
            Log.i(TAG, "Wrist twist gesture detected")
            onGestureTriggered()
        }
    }

    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit

    companion object {
        private const val TAG = "WristGestureDetector"
        private const val GYRO_BATCH_LATENCY_US = 100_000
    }
}
