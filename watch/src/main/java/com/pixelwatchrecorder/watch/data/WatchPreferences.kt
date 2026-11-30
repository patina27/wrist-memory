package com.pixelwatchrecorder.watch.data

import android.content.Context
import android.content.SharedPreferences
import java.util.UUID

enum class ConsentMode(val wireValue: String, val label: String) {
    CONVERSATION("conversation", "Conversation"),
    SOLO("solo", "Solo Memo");

    companion object {
        fun fromWire(value: String?): ConsentMode =
            entries.firstOrNull { it.wireValue == value } ?: CONVERSATION
    }
}

class WatchPreferences(context: Context) {
    private val prefs: SharedPreferences =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    var serverBaseUrl: String
        get() = prefs.getString(KEY_SERVER_URL, "") ?: ""
        set(value) = prefs.edit().putString(KEY_SERVER_URL, value.trim().trimEnd('/')).apply()

    var uploadToken: String
        get() = prefs.getString(KEY_UPLOAD_TOKEN, "") ?: ""
        set(value) = prefs.edit().putString(KEY_UPLOAD_TOKEN, value.trim()).apply()

    /**
     * Default OFF for battery efficiency (Wi-Fi / Bluetooth proxy preferred).
     * When ON, worker requests cellular network only when Wi-Fi/BT proxy is unavailable
     * and releases it immediately after upload completes.
     */
    var lteFallbackEnabled: Boolean
        get() = prefs.getBoolean(KEY_LTE_FALLBACK, false)
        set(value) = prefs.edit().putBoolean(KEY_LTE_FALLBACK, value).apply()

    var wristGestureEnabled: Boolean
        get() = prefs.getBoolean(KEY_WRIST_GESTURE, true)
        set(value) = prefs.edit().putBoolean(KEY_WRIST_GESTURE, value).apply()

    /**
     * Smart Ambient VAD mode — strictly OFF by default until the user completes
     * the Washington all-party consent notice and explicitly enables it.
     */
    var ambientModeEnabled: Boolean
        get() = prefs.getBoolean(KEY_AMBIENT_MODE, false)
        set(value) = prefs.edit().putBoolean(KEY_AMBIENT_MODE, value).apply()

    var ambientConsentAcknowledged: Boolean
        get() = prefs.getBoolean(KEY_AMBIENT_CONSENT_ACK, false)
        set(value) = prefs.edit().putBoolean(KEY_AMBIENT_CONSENT_ACK, value).apply()

    var lastBatteryStats: String
        get() = prefs.getString(KEY_LAST_BATTERY_STATS, "") ?: ""
        set(value) = prefs.edit().putString(KEY_LAST_BATTERY_STATS, value).apply()

    var consentAcknowledged: Boolean
        get() = prefs.getBoolean(KEY_CONSENT_ACK, false)
        set(value) = prefs.edit().putBoolean(KEY_CONSENT_ACK, value).apply()

    var selectedConsentMode: ConsentMode
        get() = ConsentMode.fromWire(prefs.getString(KEY_CONSENT_MODE, ConsentMode.CONVERSATION.wireValue))
        set(value) = prefs.edit().putString(KEY_CONSENT_MODE, value.wireValue).apply()

    var wasRecordingBeforeShutdown: Boolean
        get() = prefs.getBoolean(KEY_WAS_RECORDING, false)
        set(value) = prefs.edit().putBoolean(KEY_WAS_RECORDING, value).apply()

    val deviceId: String
        get() {
            val existing = prefs.getString(KEY_DEVICE_ID, null)
            if (!existing.isNullOrBlank()) return existing
            val created = "pw5-${UUID.randomUUID().toString().take(8)}"
            prefs.edit().putString(KEY_DEVICE_ID, created).apply()
            return created
        }

    fun isConfigured(): Boolean = serverBaseUrl.isNotBlank() && uploadToken.isNotBlank()

    companion object {
        private const val PREFS_NAME = "pixel_watch_recorder_prefs"
        private const val KEY_SERVER_URL = "server_base_url"
        private const val KEY_UPLOAD_TOKEN = "upload_token"
        private const val KEY_LTE_FALLBACK = "lte_fallback_enabled"
        private const val KEY_WRIST_GESTURE = "wrist_gesture_enabled"
        private const val KEY_AMBIENT_MODE = "ambient_mode_enabled"
        private const val KEY_AMBIENT_CONSENT_ACK = "ambient_consent_acknowledged"
        private const val KEY_LAST_BATTERY_STATS = "last_battery_stats"
        private const val KEY_CONSENT_ACK = "consent_acknowledged"
        private const val KEY_CONSENT_MODE = "consent_mode"
        private const val KEY_WAS_RECORDING = "was_recording_before_shutdown"
        private const val KEY_DEVICE_ID = "device_id"
    }
}
