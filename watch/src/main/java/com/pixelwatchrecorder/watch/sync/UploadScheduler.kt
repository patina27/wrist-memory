package com.pixelwatchrecorder.watch.sync

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import com.pixelwatchrecorder.watch.data.WatchPreferences
import java.util.concurrent.TimeUnit

object UploadScheduler {
    private const val UNIQUE_WORK_NAME = "pixel_watch_chunk_upload"

    fun enqueue(context: Context, replaceExisting: Boolean = false) {
        val prefs = WatchPreferences(context)
        val networkType = if (prefs.lteFallbackEnabled) {
            NetworkType.CONNECTED
        } else {
            // Avoid waking the worker on cellular-only links when LTE fallback is disabled
            NetworkType.UNMETERED
        }

        val constraints = Constraints.Builder()
            .setRequiredNetworkType(networkType)
            .build()

        val request = OneTimeWorkRequestBuilder<ChunkUploadWorker>()
            .setConstraints(constraints)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()

        WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
            UNIQUE_WORK_NAME,
            if (replaceExisting) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.APPEND_OR_REPLACE,
            request
        )
    }

    fun enqueueImmediate(context: Context) {
        enqueue(context, replaceExisting = true)
    }
}
