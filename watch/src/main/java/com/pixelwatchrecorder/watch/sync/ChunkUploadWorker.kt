package com.pixelwatchrecorder.watch.sync

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.util.Log
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import com.pixelwatchrecorder.watch.complication.RecorderComplicationService
import com.pixelwatchrecorder.watch.data.ChunkLedger
import com.pixelwatchrecorder.watch.data.RecorderStateStore
import com.pixelwatchrecorder.watch.data.WatchPreferences
import com.pixelwatchrecorder.watch.tile.RecorderTileService
import okhttp3.OkHttpClient
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class ChunkUploadWorker(
    appContext: Context,
    params: WorkerParameters
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val prefs = WatchPreferences(applicationContext)
        val ledger = ChunkLedger(applicationContext.filesDir)

        if (!prefs.isConfigured()) {
            Log.i(TAG, "Server URL or upload token not configured yet; deferring upload")
            RecorderStateStore.refreshFromDisk(applicationContext)
            return Result.success()
        }

        val pending = ledger.getPendingUploads()
        if (pending.isEmpty()) {
            RecorderStateStore.refreshFromDisk(applicationContext)
            return Result.success()
        }

        val connectivityManager =
            applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager

        // Prefer Wi-Fi or Bluetooth proxy first to avoid waking LTE unnecessarily.
        val hasPreferredNetwork = hasWifiOrBluetoothInternet(connectivityManager)
        var cellularLease: CellularNetworkLease? = null

        return try {
            val clientBuilder = OkHttpClient.Builder()
                .connectTimeout(30, TimeUnit.SECONDS)
                .writeTimeout(120, TimeUnit.SECONDS)
                .readTimeout(60, TimeUnit.SECONDS)

            if (!hasPreferredNetwork) {
                if (!prefs.lteFallbackEnabled) {
                    Log.i(TAG, "No Wi-Fi/BT proxy network and LTE fallback is OFF; retrying later")
                    return Result.retry()
                }
                cellularLease = requestCellularNetwork(connectivityManager)
                val net = cellularLease?.network
                if (net == null) {
                    Log.w(TAG, "Cellular fallback requested but unavailable; retrying")
                    return Result.retry()
                }
                clientBuilder.socketFactory(net.socketFactory)
            }

            val uploader = ChunkUploader(
                httpClient = clientBuilder.build(),
                baseUrl = prefs.serverBaseUrl,
                uploadToken = prefs.uploadToken,
                deviceId = prefs.deviceId
            )

            var needsRetry = false
            for (chunk in pending) {
                if (isStopped) {
                    needsRetry = true
                    break
                }
                when (val outcome = uploader.uploadChunk(chunk, ledger)) {
                    UploadOutcome.Success -> {
                        Log.i(TAG, "Uploaded ${chunk.sessionId}#${chunk.seq} and verified SHA-256")
                    }
                    is UploadOutcome.RetryableError -> {
                        Log.w(TAG, "Retryable upload failure for ${chunk.sessionId}#${chunk.seq}: ${outcome.message}")
                        needsRetry = true
                    }
                    is UploadOutcome.FatalError -> {
                        Log.e(TAG, "Fatal upload error for ${chunk.sessionId}#${chunk.seq}: ${outcome.message}")
                        // Do not spin-retry bad credentials; user sees error status in UI and can tap retry after fixing token.
                        needsRetry = false
                        break
                    }
                }
                RecorderStateStore.refreshFromDisk(applicationContext)
            }

            RecorderStateStore.refreshFromDisk(applicationContext)
            RecorderTileService.requestUpdate(applicationContext)
            RecorderComplicationService.requestUpdate(applicationContext)

            if (needsRetry) Result.retry() else Result.success()
        } finally {
            // Always release cellular request immediately so Pixel Watch LTE radio returns to idle.
            cellularLease?.release(connectivityManager)
        }
    }

    private fun hasWifiOrBluetoothInternet(cm: ConnectivityManager): Boolean {
        val active = cm.activeNetwork ?: return false
        val caps = cm.getNetworkCapabilities(active) ?: return false
        val hasInternet = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        val isPreferredTransport =
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                caps.hasTransport(NetworkCapabilities.TRANSPORT_BLUETOOTH)
        return hasInternet && isPreferredTransport
    }

    private fun requestCellularNetwork(cm: ConnectivityManager): CellularNetworkLease? {
        val latch = CountDownLatch(1)
        var acquired: Network? = null
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                acquired = network
                latch.countDown()
            }

            override fun onUnavailable() {
                latch.countDown()
            }
        }
        val request = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_CELLULAR)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .build()

        return try {
            cm.requestNetwork(request, callback, 15_000)
            latch.await(16, TimeUnit.SECONDS)
            if (acquired != null) {
                CellularNetworkLease(acquired!!, callback)
            } else {
                runCatching { cm.unregisterNetworkCallback(callback) }
                null
            }
        } catch (e: Exception) {
            Log.w(TAG, "Failed to request cellular network: ${e.message}")
            runCatching { cm.unregisterNetworkCallback(callback) }
            null
        }
    }

    private class CellularNetworkLease(
        val network: Network,
        private val callback: ConnectivityManager.NetworkCallback
    ) {
        fun release(cm: ConnectivityManager) {
            runCatching { cm.unregisterNetworkCallback(callback) }
        }
    }

    companion object {
        private const val TAG = "ChunkUploadWorker"
    }
}
