package com.pixelwatchrecorder.watch.tile

import android.content.Context
import androidx.wear.protolayout.ActionBuilders
import androidx.wear.protolayout.ColorBuilders
import androidx.wear.protolayout.ModifiersBuilders
import androidx.wear.protolayout.ResourceBuilders
import androidx.wear.protolayout.TimelineBuilders
import androidx.wear.protolayout.material.Button
import androidx.wear.protolayout.material.ButtonColors
import androidx.wear.protolayout.material.ChipColors
import androidx.wear.protolayout.material.CompactChip
import androidx.wear.protolayout.material.Text
import androidx.wear.protolayout.material.Typography
import androidx.wear.protolayout.material.layouts.MultiButtonLayout
import androidx.wear.protolayout.material.layouts.PrimaryLayout
import androidx.wear.tiles.RequestBuilders
import androidx.wear.tiles.TileBuilders
import androidx.wear.tiles.TileService
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.pixelwatchrecorder.watch.R
import com.pixelwatchrecorder.watch.audio.AmbientState
import com.pixelwatchrecorder.watch.audio.BatteryMonitor
import com.pixelwatchrecorder.watch.audio.NotificationHelper
import com.pixelwatchrecorder.watch.data.ChunkLedger
import com.pixelwatchrecorder.watch.data.RecorderStateStore
import com.pixelwatchrecorder.watch.data.RecorderUiState
import com.pixelwatchrecorder.watch.data.SyncSummary
import com.pixelwatchrecorder.watch.ui.MainActivity

data class TilePresentation(
    val primaryLabel: String,
    val secondaryLabel: String,
    val chipLabel: String,
    val recordActive: Boolean,
    val ambientActive: Boolean
)

/**
 * Low-key monochrome Wear OS Tile with one-tap Manual Record & Ambient VAD controls
 * plus live sync and battery status.
 */
class RecorderTileService : TileService() {

    override fun onTileRequest(
        requestParams: RequestBuilders.TileRequest
    ): ListenableFuture<TileBuilders.Tile> {
        val state = RecorderStateStore.state.value
        val syncSummary = ChunkLedger(filesDir).getSyncSummary()
        val battPct = state.batteryLevelPct ?: runCatching {
            BatteryMonitor.readSnapshot(this).levelPct
        }.getOrNull()

        val ui = resolveTilePresentation(state, syncSummary, battPct)
        val deviceParams = requestParams.deviceConfiguration

        val recordClickable = buildLaunchClickable("toggle_recording", MainActivity.ACTION_TOGGLE_RECORDING)
        val ambientClickable = buildLaunchClickable("toggle_ambient", MainActivity.ACTION_TOGGLE_AMBIENT)
        val openAppClickable = buildLaunchClickable("open_app", MainActivity.ACTION_OPEN_APP)

        val recordButton = Button.Builder(this, recordClickable)
            .setIconContent(if (ui.recordActive) RES_ICON_STOP else RES_ICON_MIC)
            .setContentDescription(if (ui.recordActive) "Stop recording" else "Start recording")
            .setButtonColors(
                ButtonColors(
                    if (ui.recordActive) COLOR_ACTIVE_BG else COLOR_IDLE_BG,
                    if (ui.recordActive) COLOR_ACTIVE_FG else COLOR_IDLE_FG
                )
            )
            .build()

        val ambientButton = Button.Builder(this, ambientClickable)
            .setIconContent(RES_ICON_AMBIENT)
            .setContentDescription(if (ui.ambientActive) "Stop ambient VAD" else "Start ambient VAD")
            .setButtonColors(
                ButtonColors(
                    if (ui.ambientActive) COLOR_ACTIVE_BG else COLOR_IDLE_BG,
                    if (ui.ambientActive) COLOR_ACTIVE_FG else COLOR_SUBTLE_FG
                )
            )
            .build()

        val buttonRow = MultiButtonLayout.Builder()
            .addButtonContent(recordButton)
            .addButtonContent(ambientButton)
            .build()

        val primaryText = Text.Builder(this, ui.primaryLabel)
            .setTypography(Typography.TYPOGRAPHY_TITLE3)
            .setColor(
                ColorBuilders.argb(
                    if (ui.recordActive || ui.ambientActive) COLOR_ACTIVE_FG else COLOR_IDLE_FG
                )
            )
            .build()

        val secondaryText = Text.Builder(this, ui.secondaryLabel)
            .setTypography(Typography.TYPOGRAPHY_CAPTION2)
            .setColor(ColorBuilders.argb(COLOR_SUBTLE_FG))
            .build()

        val statusChip = CompactChip.Builder(this, ui.chipLabel, openAppClickable, deviceParams)
            .setChipColors(ChipColors(COLOR_CHIP_BG, COLOR_IDLE_FG))
            .build()

        val root = PrimaryLayout.Builder(deviceParams)
            .setResponsiveContentInsetEnabled(true)
            .setPrimaryLabelTextContent(primaryText)
            .setSecondaryLabelTextContent(secondaryText)
            .setContent(buttonRow)
            .setPrimaryChipContent(statusChip)
            .build()

        val tile = TileBuilders.Tile.Builder()
            .setResourcesVersion(RESOURCES_VERSION)
            .setFreshnessIntervalMillis(
                if (ui.recordActive || ui.ambientActive) 15_000L else 300_000L
            )
            .setTileTimeline(TimelineBuilders.Timeline.fromLayoutElement(root))
            .build()

        return Futures.immediateFuture(tile)
    }

    private fun buildLaunchClickable(id: String, actionExtra: String): ModifiersBuilders.Clickable {
        val launchActivity = ActionBuilders.AndroidActivity.Builder()
            .setPackageName(packageName)
            .setClassName(MainActivity::class.java.name)
            .addKeyToExtraMapping(
                MainActivity.EXTRA_ACTION,
                ActionBuilders.AndroidStringExtra.Builder()
                    .setValue(actionExtra)
                    .build()
            )
            .build()

        return ModifiersBuilders.Clickable.Builder()
            .setId(id)
            .setOnClick(
                ActionBuilders.LaunchAction.Builder()
                    .setAndroidActivity(launchActivity)
                    .build()
            )
            .build()
    }

    override fun onTileResourcesRequest(
        requestParams: RequestBuilders.ResourcesRequest
    ): ListenableFuture<ResourceBuilders.Resources> {
        return Futures.immediateFuture(
            ResourceBuilders.Resources.Builder()
                .setVersion(RESOURCES_VERSION)
                .addIdToImageMapping(RES_ICON_MIC, drawableResource(R.drawable.ic_mic))
                .addIdToImageMapping(RES_ICON_STOP, drawableResource(R.drawable.ic_stop))
                .addIdToImageMapping(RES_ICON_AMBIENT, drawableResource(R.drawable.ic_ambient))
                .build()
        )
    }

    private fun drawableResource(resId: Int): ResourceBuilders.ImageResource {
        return ResourceBuilders.ImageResource.Builder()
            .setAndroidResourceByResId(
                ResourceBuilders.AndroidImageResourceByResId.Builder()
                    .setResourceId(resId)
                    .build()
            )
            .build()
    }

    companion object {
        private const val RESOURCES_VERSION = "2"
        private const val RES_ICON_MIC = "icon_mic"
        private const val RES_ICON_STOP = "icon_stop"
        private const val RES_ICON_AMBIENT = "icon_ambient"

        private val COLOR_IDLE_BG = 0xFF1E293B.toInt()
        private val COLOR_ACTIVE_BG = 0xFF334155.toInt()
        private val COLOR_CHIP_BG = 0xFF111827.toInt()
        private val COLOR_ACTIVE_FG = 0xFFF8FAFC.toInt()
        private val COLOR_IDLE_FG = 0xFFCBD5E1.toInt()
        private val COLOR_SUBTLE_FG = 0xFF94A3B8.toInt()

        fun resolveTilePresentation(
            state: RecorderUiState,
            syncSummary: SyncSummary,
            batteryPct: Int?
        ): TilePresentation {
            val battSuffix = batteryPct?.let { " · $it%" } ?: ""
            return when {
                state.ambientState == AmbientState.SPEAKING -> TilePresentation(
                    primaryLabel = "· ${NotificationHelper.formatElapsed(state.elapsedMs)}",
                    secondaryLabel = "Ambient · ${state.ambientClipsSaved} saved",
                    chipLabel = "Open$battSuffix",
                    recordActive = true,
                    ambientActive = true
                )
                state.ambientState == AmbientState.LISTENING -> TilePresentation(
                    primaryLabel = "Ambient",
                    secondaryLabel = if (state.ambientClipsSaved > 0) {
                        "Listening · ${state.ambientClipsSaved} saved"
                    } else {
                        "Listening (VAD)"
                    },
                    chipLabel = "Open$battSuffix",
                    recordActive = false,
                    ambientActive = true
                )
                state.isRecording -> TilePresentation(
                    primaryLabel = "· ${NotificationHelper.formatElapsed(state.elapsedMs)}",
                    secondaryLabel = "${state.consentMode.label} · #${state.activeChunkSeq + 1}",
                    chipLabel = "Open$battSuffix",
                    recordActive = true,
                    ambientActive = false
                )
                state.ambientState == AmbientState.PAUSED_BATTERY -> TilePresentation(
                    primaryLabel = "Voice Notes",
                    secondaryLabel = "Ambient paused (<=20%)",
                    chipLabel = compactSyncLabel(syncSummary, battSuffix),
                    recordActive = false,
                    ambientActive = false
                )
                state.ambientState == AmbientState.PAUSED_CHARGING -> TilePresentation(
                    primaryLabel = "Voice Notes",
                    secondaryLabel = "Ambient paused (charging)",
                    chipLabel = compactSyncLabel(syncSummary, battSuffix),
                    recordActive = false,
                    ambientActive = false
                )
                else -> TilePresentation(
                    primaryLabel = "Voice Notes",
                    secondaryLabel = "Rec · Ambient",
                    chipLabel = compactSyncLabel(syncSummary, battSuffix),
                    recordActive = false,
                    ambientActive = false
                )
            }
        }

        private fun compactSyncLabel(syncSummary: SyncSummary, battSuffix: String): String {
            val base = when {
                syncSummary.uploadingCount > 0 -> "Syncing..."
                syncSummary.failedCount > 0 -> "Retry (${syncSummary.failedCount})"
                syncSummary.pendingCount > 0 -> "${syncSummary.pendingCount} pending"
                else -> "Synced"
            }
            return "$base$battSuffix"
        }

        fun requestUpdate(context: Context) {
            runCatching {
                getUpdater(context.applicationContext)
                    .requestUpdate(RecorderTileService::class.java)
            }
        }
    }
}
