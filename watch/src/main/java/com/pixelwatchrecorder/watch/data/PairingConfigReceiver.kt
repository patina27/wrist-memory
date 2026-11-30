package com.pixelwatchrecorder.watch.data

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import com.pixelwatchrecorder.watch.BuildConfig
import com.pixelwatchrecorder.watch.sync.UploadScheduler

/**
 * Debug-only ADB helper so developers can configure server URL + upload-only token
 * without typing on the Pixel Watch keyboard:
 *
 * adb shell am broadcast -a com.pixelwatchrecorder.watch.CONFIGURE \
 *   --es base_url "https://your-worker.workers.dev" \
 *   --es token "pwr_..." \
 *   --ez lte_fallback false
 */
class PairingConfigReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (!BuildConfig.DEBUG) {
            Log.w(TAG, "Ignoring CONFIGURE broadcast in release build")
            return
        }
        if (intent.action != ACTION_CONFIGURE) return

        val prefs = WatchPreferences(context)
        intent.getStringExtra(EXTRA_BASE_URL)?.let { prefs.serverBaseUrl = it }
        intent.getStringExtra(EXTRA_TOKEN)?.let { prefs.uploadToken = it }
        if (intent.hasExtra(EXTRA_LTE_FALLBACK)) {
            prefs.lteFallbackEnabled = intent.getBooleanExtra(EXTRA_LTE_FALLBACK, false)
        }
        if (intent.hasExtra(EXTRA_CONSENT_ACK)) {
            prefs.consentAcknowledged = intent.getBooleanExtra(EXTRA_CONSENT_ACK, false)
        }

        RecorderStateStore.refreshFromDisk(context)
        if (prefs.isConfigured()) {
            UploadScheduler.enqueueImmediate(context)
        }
        Log.i(TAG, "Configured serverBaseUrl=${prefs.serverBaseUrl}, tokenSet=${prefs.uploadToken.isNotBlank()}")
    }

    companion object {
        private const val TAG = "PairingConfigReceiver"
        const val ACTION_CONFIGURE = "com.pixelwatchrecorder.watch.CONFIGURE"
        const val EXTRA_BASE_URL = "base_url"
        const val EXTRA_TOKEN = "token"
        const val EXTRA_LTE_FALLBACK = "lte_fallback"
        const val EXTRA_CONSENT_ACK = "consent_ack"
    }
}
