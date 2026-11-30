package com.pixelwatchrecorder.watch.complication

import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.drawable.Icon
import androidx.wear.watchface.complications.data.ComplicationData
import androidx.wear.watchface.complications.data.ComplicationType
import androidx.wear.watchface.complications.data.CountUpTimeReference
import androidx.wear.watchface.complications.data.LongTextComplicationData
import androidx.wear.watchface.complications.data.MonochromaticImage
import androidx.wear.watchface.complications.data.MonochromaticImageComplicationData
import androidx.wear.watchface.complications.data.PlainComplicationText
import androidx.wear.watchface.complications.data.ShortTextComplicationData
import androidx.wear.watchface.complications.data.SmallImage
import androidx.wear.watchface.complications.data.SmallImageComplicationData
import androidx.wear.watchface.complications.data.SmallImageType
import androidx.wear.watchface.complications.data.TimeDifferenceComplicationText
import androidx.wear.watchface.complications.data.TimeDifferenceStyle
import androidx.wear.watchface.complications.datasource.ComplicationDataSourceUpdateRequester
import androidx.wear.watchface.complications.datasource.ComplicationRequest
import androidx.wear.watchface.complications.datasource.SuspendingComplicationDataSourceService
import com.pixelwatchrecorder.watch.R
import com.pixelwatchrecorder.watch.audio.AmbientState
import com.pixelwatchrecorder.watch.audio.NotificationHelper
import com.pixelwatchrecorder.watch.data.ChunkLedger
import com.pixelwatchrecorder.watch.data.RecorderStateStore
import com.pixelwatchrecorder.watch.data.RecorderUiState
import com.pixelwatchrecorder.watch.data.SyncSummary
import com.pixelwatchrecorder.watch.ui.MainActivity
import java.time.Instant

data class ComplicationPresentation(
    val shortText: String,
    val shortTitle: String,
    val longText: String,
    val longTitle: String,
    val contentDescription: String,
    val isActive: Boolean,
    val isAmbient: Boolean,
    val stopwatchStartEpochMs: Long?
)

/**
 * Discreet watch-face Complication supporting SHORT_TEXT, LONG_TEXT,
 * MONOCHROMATIC_IMAGE, and SMALL_IMAGE slots.
 *
 * Uses native Wear OS TimeDifferenceComplicationText while recording so the
 * elapsed timer ticks directly on the watch face with zero extra battery draw.
 */
class RecorderComplicationService : SuspendingComplicationDataSourceService() {

    override fun getPreviewData(type: ComplicationType): ComplicationData? {
        val idleIcon = Icon.createWithResource(this, R.drawable.ic_mic)
        val monoImage = MonochromaticImage.Builder(idleIcon).build()
        return when (type) {
            ComplicationType.SHORT_TEXT -> ShortTextComplicationData.Builder(
                text = PlainComplicationText.Builder("Note").build(),
                contentDescription = PlainComplicationText.Builder("Voice Notes").build()
            )
                .setTitle(PlainComplicationText.Builder("·").build())
                .setMonochromaticImage(monoImage)
                .build()

            ComplicationType.LONG_TEXT -> LongTextComplicationData.Builder(
                text = PlainComplicationText.Builder("Voice Notes · Ready").build(),
                contentDescription = PlainComplicationText.Builder("Voice Notes").build()
            )
                .setTitle(PlainComplicationText.Builder("Watch Recorder").build())
                .setMonochromaticImage(monoImage)
                .build()

            ComplicationType.MONOCHROMATIC_IMAGE -> MonochromaticImageComplicationData.Builder(
                monochromaticImage = monoImage,
                contentDescription = PlainComplicationText.Builder("Voice Notes").build()
            ).build()

            ComplicationType.SMALL_IMAGE -> SmallImageComplicationData.Builder(
                smallImage = SmallImage.Builder(idleIcon, SmallImageType.ICON).build(),
                contentDescription = PlainComplicationText.Builder("Voice Notes").build()
            ).build()

            else -> null
        }
    }

    override suspend fun onComplicationRequest(request: ComplicationRequest): ComplicationData? {
        val state = RecorderStateStore.state.value
        val syncSummary = ChunkLedger(filesDir).getSyncSummary()
        val ui = resolveComplicationPresentation(state, syncSummary)

        val iconRes = when {
            ui.isActive -> R.drawable.ic_complication_active
            ui.isAmbient -> R.drawable.ic_ambient
            else -> R.drawable.ic_mic
        }
        val icon = Icon.createWithResource(this, iconRes)
        val monoImage = MonochromaticImage.Builder(icon).build()

        val tapIntent = PendingIntent.getActivity(
            this,
            30,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
                putExtra(MainActivity.EXTRA_ACTION, MainActivity.ACTION_TOGGLE_RECORDING)
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val desc = PlainComplicationText.Builder(ui.contentDescription).build()

        return when (request.complicationType) {
            ComplicationType.SHORT_TEXT -> {
                val mainText = ui.stopwatchStartEpochMs?.let { startEpoch ->
                    TimeDifferenceComplicationText.Builder(
                        style = TimeDifferenceStyle.STOPWATCH,
                        countUpTimeReference = CountUpTimeReference(Instant.ofEpochMilli(startEpoch))
                    ).build()
                } ?: PlainComplicationText.Builder(ui.shortText).build()

                ShortTextComplicationData.Builder(text = mainText, contentDescription = desc)
                    .setTitle(PlainComplicationText.Builder(ui.shortTitle).build())
                    .setMonochromaticImage(monoImage)
                    .setTapAction(tapIntent)
                    .build()
            }

            ComplicationType.LONG_TEXT -> {
                val mainText = ui.stopwatchStartEpochMs?.let { startEpoch ->
                    TimeDifferenceComplicationText.Builder(
                        style = TimeDifferenceStyle.STOPWATCH,
                        countUpTimeReference = CountUpTimeReference(Instant.ofEpochMilli(startEpoch))
                    ).build()
                } ?: PlainComplicationText.Builder(ui.longText).build()

                LongTextComplicationData.Builder(text = mainText, contentDescription = desc)
                    .setTitle(PlainComplicationText.Builder(ui.longTitle).build())
                    .setMonochromaticImage(monoImage)
                    .setTapAction(tapIntent)
                    .build()
            }

            ComplicationType.MONOCHROMATIC_IMAGE -> {
                MonochromaticImageComplicationData.Builder(
                    monochromaticImage = monoImage,
                    contentDescription = desc
                )
                    .setTapAction(tapIntent)
                    .build()
            }

            ComplicationType.SMALL_IMAGE -> {
                SmallImageComplicationData.Builder(
                    smallImage = SmallImage.Builder(icon, SmallImageType.ICON).build(),
                    contentDescription = desc
                )
                    .setTapAction(tapIntent)
                    .build()
            }

            else -> null
        }
    }

    companion object {
        fun resolveComplicationPresentation(
            state: RecorderUiState,
            syncSummary: SyncSummary
        ): ComplicationPresentation {
            return when {
                state.ambientState == AmbientState.SPEAKING -> ComplicationPresentation(
                    shortText = NotificationHelper.formatElapsed(state.elapsedMs),
                    shortTitle = "Amb",
                    longText = "Ambient · ${NotificationHelper.formatElapsed(state.elapsedMs)}",
                    longTitle = "Ambient Speech",
                    contentDescription = "Ambient capturing speech. Tap to stop.",
                    isActive = true,
                    isAmbient = true,
                    stopwatchStartEpochMs = state.recordingStartedAtEpochMs
                )
                state.ambientState == AmbientState.LISTENING -> ComplicationPresentation(
                    shortText = if (state.ambientClipsSaved > 0) "A·${state.ambientClipsSaved}" else "Amb",
                    shortTitle = "·",
                    longText = if (state.ambientClipsSaved > 0) {
                        "Ambient · ${state.ambientClipsSaved} clips"
                    } else {
                        "Ambient listening"
                    },
                    longTitle = "Voice Notes",
                    contentDescription = "Ambient listening. Tap to stop.",
                    isActive = false,
                    isAmbient = true,
                    stopwatchStartEpochMs = null
                )
                state.isRecording -> ComplicationPresentation(
                    shortText = NotificationHelper.formatElapsed(state.elapsedMs),
                    shortTitle = "·",
                    longText = "Recording · ${NotificationHelper.formatElapsed(state.elapsedMs)}",
                    longTitle = "Voice Notes",
                    contentDescription = "Recording in progress. Tap to stop.",
                    isActive = true,
                    isAmbient = false,
                    stopwatchStartEpochMs = state.recordingStartedAtEpochMs
                )
                state.ambientState == AmbientState.PAUSED_BATTERY -> ComplicationPresentation(
                    shortText = "LowB",
                    shortTitle = "Amb",
                    longText = "Ambient paused · <=20%",
                    longTitle = "Voice Notes",
                    contentDescription = "Ambient paused due to low battery. Tap to record.",
                    isActive = false,
                    isAmbient = false,
                    stopwatchStartEpochMs = null
                )
                state.ambientState == AmbientState.PAUSED_CHARGING -> ComplicationPresentation(
                    shortText = "Chrg",
                    shortTitle = "Amb",
                    longText = "Ambient paused · Charging",
                    longTitle = "Voice Notes",
                    contentDescription = "Ambient paused while charging. Tap to record.",
                    isActive = false,
                    isAmbient = false,
                    stopwatchStartEpochMs = null
                )
                syncSummary.pendingCount > 0 -> ComplicationPresentation(
                    shortText = "↑${syncSummary.pendingCount}",
                    shortTitle = "Sync",
                    longText = "${syncSummary.pendingCount} pending sync",
                    longTitle = "Voice Notes",
                    contentDescription = "Pending audio chunks. Tap to record.",
                    isActive = false,
                    isAmbient = false,
                    stopwatchStartEpochMs = null
                )
                else -> ComplicationPresentation(
                    shortText = "Note",
                    shortTitle = "·",
                    longText = "Voice Notes · Synced",
                    longTitle = "Voice Notes",
                    contentDescription = "Tap to start voice recording",
                    isActive = false,
                    isAmbient = false,
                    stopwatchStartEpochMs = null
                )
            }
        }

        fun requestUpdate(context: Context) {
            runCatching {
                val component = ComponentName(
                    context.applicationContext,
                    RecorderComplicationService::class.java
                )
                ComplicationDataSourceUpdateRequester.create(context.applicationContext, component)
                    .requestUpdateAll()
            }
        }
    }
}
