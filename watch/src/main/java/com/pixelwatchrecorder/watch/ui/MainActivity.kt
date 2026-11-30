package com.pixelwatchrecorder.watch.ui

import android.Manifest
import android.app.RemoteInput
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.view.inputmethod.EditorInfo
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.wear.compose.foundation.lazy.ScalingLazyColumn
import androidx.wear.compose.foundation.lazy.rememberScalingLazyListState
import androidx.wear.compose.material.Chip
import androidx.wear.compose.material.ChipDefaults
import androidx.wear.compose.material.CompactChip
import androidx.wear.compose.material.MaterialTheme
import androidx.wear.compose.material.PositionIndicator
import androidx.wear.compose.material.Scaffold
import androidx.wear.compose.material.Text
import androidx.wear.compose.material.TimeText
import androidx.wear.compose.material.ToggleChip
import androidx.wear.compose.material.ToggleChipDefaults
import com.pixelwatchrecorder.watch.audio.AmbientState
import com.pixelwatchrecorder.watch.audio.BatteryMonitor
import com.pixelwatchrecorder.watch.audio.NotificationHelper
import com.pixelwatchrecorder.watch.audio.RecordingForegroundService
import com.pixelwatchrecorder.watch.audio.WristGestureDetector
import com.pixelwatchrecorder.watch.data.ChunkLedger
import com.pixelwatchrecorder.watch.data.ConsentMode
import com.pixelwatchrecorder.watch.data.RecorderStateStore
import com.pixelwatchrecorder.watch.data.RecorderUiState
import com.pixelwatchrecorder.watch.data.WatchPreferences
import com.pixelwatchrecorder.watch.sync.UploadScheduler
import kotlinx.coroutines.delay
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin

class MainActivity : ComponentActivity() {

    private lateinit var prefs: WatchPreferences
    private lateinit var wristGestureDetector: WristGestureDetector
    private var pendingAction by mutableStateOf<String?>(null)
    private var ambientConsentRequestNonce by mutableStateOf(0)

    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { grants ->
        val micGranted = grants[Manifest.permission.RECORD_AUDIO] == true || hasMicPermission()
        if (micGranted) {
            val act = pendingAction
            pendingAction = null
            if (act == ACTION_START_RECORDING || act == ACTION_TOGGLE_RECORDING) {
                toggleOrStartFromIntent(act)
            } else if (act == ACTION_START_AMBIENT) {
                startAmbientService()
            }
        } else {
            RecorderStateStore.setNotice("Mic permission needed")
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = WatchPreferences(this)
        wristGestureDetector = WristGestureDetector(this) {
            runOnUiThread {
                if (prefs.wristGestureEnabled && prefs.consentAcknowledged) {
                    toggleRecording()
                }
            }
        }

        // Salvage any interrupted chunks if process was killed while recording
        val ledger = ChunkLedger(filesDir)
        if (!RecorderStateStore.state.value.isRecording) {
            val salvaged = ledger.salvageInterruptedSessions()
            if (salvaged.isNotEmpty() || ledger.getPendingUploads().isNotEmpty()) {
                UploadScheduler.enqueue(this)
            }
        }
        RecorderStateStore.refreshFromDisk(this)

        handleLaunchIntent(intent)

        setContent {
            MaterialTheme {
                WatchRecorderApp(
                    ambientConsentRequestNonce = ambientConsentRequestNonce,
                    onToggleRecording = { toggleRecording() },
                    onToggleAmbient = { enabled ->
                        if (enabled) {
                            requestPermissionsAndStartAmbient()
                        } else {
                            stopAmbientService()
                        }
                    },
                    onAcknowledgeAmbientConsentAndStart = {
                        prefs.ambientConsentAcknowledged = true
                        RecorderStateStore.refreshFromDisk(this)
                        requestPermissionsAndStartAmbient()
                    },
                    onToggleConsentMode = { next ->
                        prefs.selectedConsentMode = next
                        RecorderStateStore.refreshFromDisk(this)
                    },
                    onAcknowledgeConsent = {
                        prefs.consentAcknowledged = true
                        RecorderStateStore.refreshFromDisk(this)
                        syncWristGestureListener()
                    },
                    onToggleWristGesture = { enabled ->
                        prefs.wristGestureEnabled = enabled
                        RecorderStateStore.refreshFromDisk(this)
                        syncWristGestureListener()
                    },
                    onToggleLte = { enabled ->
                        prefs.lteFallbackEnabled = enabled
                        RecorderStateStore.refreshFromDisk(this)
                        if (enabled) UploadScheduler.enqueueImmediate(this)
                    },
                    onSaveServerUrl = { url ->
                        prefs.serverBaseUrl = url
                        RecorderStateStore.refreshFromDisk(this)
                    },
                    onSaveToken = { token ->
                        prefs.uploadToken = token
                        RecorderStateStore.refreshFromDisk(this)
                        if (prefs.isConfigured()) UploadScheduler.enqueueImmediate(this)
                    },
                    onRetryUploads = {
                        RecorderStateStore.setNotice("Syncing...")
                        UploadScheduler.enqueueImmediate(this)
                    }
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleLaunchIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        RecorderStateStore.refreshFromDisk(this)
        val batt = BatteryMonitor.readSnapshot(this)
        RecorderStateStore.updateBattery(batt.levelPct)
        syncWristGestureListener()
    }

    override fun onPause() {
        wristGestureDetector.stop()
        super.onPause()
    }

    private fun syncWristGestureListener() {
        if (prefs.wristGestureEnabled && prefs.consentAcknowledged) {
            wristGestureDetector.start()
        } else {
            wristGestureDetector.stop()
        }
    }

    private fun handleLaunchIntent(intent: Intent?) {
        val action = intent?.getStringExtra(EXTRA_ACTION) ?: return
        intent.removeExtra(EXTRA_ACTION)
        toggleOrStartFromIntent(action)
    }

    private fun toggleRecording() {
        val state = RecorderStateStore.state.value
        when {
            state.ambientState == AmbientState.LISTENING || state.ambientState == AmbientState.SPEAKING -> {
                stopAmbientService()
            }
            state.isRecording -> {
                stopRecordingService()
            }
            else -> {
                requestPermissionsAndStart(prefs.selectedConsentMode)
            }
        }
    }

    private fun toggleOrStartFromIntent(action: String) {
        val state = RecorderStateStore.state.value
        val ambientActive = state.ambientState == AmbientState.LISTENING ||
            state.ambientState == AmbientState.SPEAKING
        when (action) {
            ACTION_TOGGLE_RECORDING -> {
                toggleRecording()
            }
            ACTION_START_RECORDING -> {
                if (!state.isRecording && !ambientActive) {
                    requestPermissionsAndStart(prefs.selectedConsentMode)
                }
            }
            ACTION_TOGGLE_AMBIENT -> {
                if (ambientActive) {
                    stopAmbientService()
                } else if (!prefs.ambientConsentAcknowledged) {
                    ambientConsentRequestNonce++
                } else {
                    requestPermissionsAndStartAmbient()
                }
            }
            ACTION_START_AMBIENT -> {
                if (!ambientActive) {
                    if (!prefs.ambientConsentAcknowledged) {
                        ambientConsentRequestNonce++
                    } else {
                        requestPermissionsAndStartAmbient()
                    }
                }
            }
            ACTION_OPEN_APP -> {
                // Simply bring the watch-face recorder screen to foreground.
            }
        }
    }

    private fun hasMicPermission(): Boolean =
        ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED

    private fun requestPermissionsAndStart(mode: ConsentMode) {
        if (mode == ConsentMode.CONVERSATION && !prefs.consentAcknowledged) {
            RecorderStateStore.setNotice("Review consent notice")
            return
        }
        val missing = mutableListOf<String>()
        if (!hasMicPermission()) {
            missing.add(Manifest.permission.RECORD_AUDIO)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            missing.add(Manifest.permission.POST_NOTIFICATIONS)
        }

        if (missing.isNotEmpty()) {
            pendingAction = ACTION_START_RECORDING
            permissionLauncher.launch(missing.toTypedArray())
            return
        }

        ContextCompat.startForegroundService(
            this,
            RecordingForegroundService.startIntent(this, mode)
        )
    }

    private fun stopRecordingService() {
        startService(RecordingForegroundService.stopIntent(this))
    }

    private fun requestPermissionsAndStartAmbient() {
        val missing = mutableListOf<String>()
        if (!hasMicPermission()) {
            missing.add(Manifest.permission.RECORD_AUDIO)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            missing.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        if (missing.isNotEmpty()) {
            pendingAction = ACTION_START_AMBIENT
            permissionLauncher.launch(missing.toTypedArray())
            return
        }
        startAmbientService()
    }

    private fun startAmbientService() {
        ContextCompat.startForegroundService(
            this,
            RecordingForegroundService.startAmbientIntent(this)
        )
    }

    private fun stopAmbientService() {
        prefs.ambientModeEnabled = false
        startService(RecordingForegroundService.stopAmbientIntent(this))
    }

    companion object {
        const val EXTRA_ACTION = "extra_recorder_action"
        const val ACTION_TOGGLE_RECORDING = "toggle_recording"
        const val ACTION_START_RECORDING = "start_recording"
        const val ACTION_START_AMBIENT = "start_ambient"
        const val ACTION_TOGGLE_AMBIENT = "toggle_ambient"
        const val ACTION_OPEN_APP = "open_app"
    }
}

private enum class WatchScreen {
    HOME,
    CONSENT,
    AMBIENT_CONSENT,
    SETTINGS
}

@Composable
private fun WatchRecorderApp(
    ambientConsentRequestNonce: Int,
    onToggleRecording: () -> Unit,
    onToggleAmbient: (Boolean) -> Unit,
    onAcknowledgeAmbientConsentAndStart: () -> Unit,
    onToggleConsentMode: (ConsentMode) -> Unit,
    onAcknowledgeConsent: () -> Unit,
    onToggleWristGesture: (Boolean) -> Unit,
    onToggleLte: (Boolean) -> Unit,
    onSaveServerUrl: (String) -> Unit,
    onSaveToken: (String) -> Unit,
    onRetryUploads: () -> Unit
) {
    val state by RecorderStateStore.state.collectAsState()
    var screen by remember {
        mutableStateOf(if (!state.consentAcknowledged) WatchScreen.CONSENT else WatchScreen.HOME)
    }

    LaunchedEffect(state.consentAcknowledged) {
        if (state.consentAcknowledged && screen == WatchScreen.CONSENT) {
            screen = WatchScreen.HOME
        }
    }

    LaunchedEffect(ambientConsentRequestNonce) {
        if (ambientConsentRequestNonce > 0 && !state.ambientConsentAcknowledged) {
            screen = WatchScreen.AMBIENT_CONSENT
        }
    }

    when (screen) {
        WatchScreen.CONSENT -> ConsentNoticeScreen(
            onAcknowledge = {
                onAcknowledgeConsent()
                screen = WatchScreen.HOME
            }
        )
        WatchScreen.AMBIENT_CONSENT -> AmbientConsentScreen(
            onAccept = {
                onAcknowledgeAmbientConsentAndStart()
                screen = WatchScreen.HOME
            },
            onCancel = { screen = WatchScreen.SETTINGS }
        )
        WatchScreen.SETTINGS -> SettingsScreen(
            state = state,
            onToggleAmbient = { enabled ->
                if (enabled && !state.ambientConsentAcknowledged) {
                    screen = WatchScreen.AMBIENT_CONSENT
                } else {
                    onToggleAmbient(enabled)
                }
            },
            onToggleConsentMode = onToggleConsentMode,
            onToggleWristGesture = onToggleWristGesture,
            onToggleLte = onToggleLte,
            onSaveServerUrl = onSaveServerUrl,
            onSaveToken = onSaveToken,
            onRetryUploads = onRetryUploads,
            onShowConsent = { screen = WatchScreen.CONSENT },
            onBack = { screen = WatchScreen.HOME }
        )
        WatchScreen.HOME -> MinimalWatchFaceScreen(
            state = state,
            onToggleRecording = onToggleRecording,
            onRetryUploads = onRetryUploads,
            onOpenSettings = { screen = WatchScreen.SETTINGS }
        )
    }
}

@Composable
private fun AmbientConsentScreen(
    onAccept: () -> Unit,
    onCancel: () -> Unit
) {
    val listState = rememberScalingLazyListState()
    Scaffold(
        timeText = { TimeText() },
        positionIndicator = { PositionIndicator(scalingLazyListState = listState) }
    ) {
        ScalingLazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .background(Color.Black),
            state = listState,
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            item {
                Text(
                    text = "Ambient VAD (WA)",
                    color = Color(0xFFE2E8F0),
                    fontWeight = FontWeight.SemiBold,
                    fontSize = 14.sp,
                    textAlign = TextAlign.Center
                )
            }
            item {
                Text(
                    text = "WA is an all-party consent state (RCW 9.73.030). Inform people before ambient capture. Silence is discarded locally; only speech is saved & auto-split after 45s quiet. Auto-pauses at <=20% battery or charging.",
                    color = Color(0xFF94A3B8),
                    fontSize = 10.sp,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp)
                )
            }
            item {
                CompactChip(
                    onClick = onAccept,
                    label = { Text("I Understand & Enable", fontSize = 11.sp) },
                    colors = ChipDefaults.primaryChipColors(
                        backgroundColor = Color(0xFF334155),
                        contentColor = Color(0xFFF8FAFC)
                    )
                )
            }
            item {
                CompactChip(
                    onClick = onCancel,
                    label = { Text("Cancel", fontSize = 11.sp) },
                    colors = ChipDefaults.secondaryChipColors()
                )
            }
        }
    }
}

@Composable
private fun ConsentNoticeScreen(onAcknowledge: () -> Unit) {
    val listState = rememberScalingLazyListState()
    Scaffold(
        timeText = { TimeText() },
        positionIndicator = { PositionIndicator(scalingLazyListState = listState) }
    ) {
        ScalingLazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .background(Color.Black),
            state = listState,
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            item {
                Text(
                    text = "Recording Notice (WA)",
                    color = Color(0xFFE2E8F0),
                    fontWeight = FontWeight.SemiBold,
                    fontSize = 14.sp,
                    textAlign = TextAlign.Center
                )
            }
            item {
                Text(
                    text = "WA RCW 9.73.030 generally requires all-party consent for private conversations (not legal advice). Use Solo mode for personal voice notes.",
                    color = Color(0xFF94A3B8),
                    fontSize = 11.sp,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp)
                )
            }
            item {
                CompactChip(
                    onClick = onAcknowledge,
                    label = { Text("Continue", fontSize = 12.sp) },
                    colors = ChipDefaults.primaryChipColors(
                        backgroundColor = Color(0xFF334155),
                        contentColor = Color(0xFFF8FAFC)
                    )
                )
            }
        }
    }
}

/**
 * Minimalist OLED watch-face UI:
 * - Pure black dial with subtle 60-minute bezel ticks and crisp digital time
 * - No red buttons or loud banners; active recording uses a quiet cool-silver
 *   seconds bezel arc and muted elapsed counter below the time
 * - Double-tap anywhere OR flick/twist wrist to toggle recording
 * - Long-press anywhere (or tap subtle bottom dots) to open Settings
 */
@Composable
private fun MinimalWatchFaceScreen(
    state: RecorderUiState,
    onToggleRecording: () -> Unit,
    onRetryUploads: () -> Unit,
    onOpenSettings: () -> Unit
) {
    var nowMillis by remember { mutableLongStateOf(System.currentTimeMillis()) }

    LaunchedEffect(Unit) {
        while (true) {
            nowMillis = System.currentTimeMillis()
            val sleepMs = 1000L - (nowMillis % 1000L)
            delay(sleepMs.coerceIn(100L, 1000L))
        }
    }

    val zone = remember { ZoneId.systemDefault() }
    val timeFormatter = remember { DateTimeFormatter.ofPattern("HH:mm", Locale.US) }
    val dateFormatter = remember { DateTimeFormatter.ofPattern("EEE d", Locale.US) }
    val zonedNow = Instant.ofEpochMilli(nowMillis).atZone(zone)
    val clockText = timeFormatter.format(zonedNow)
    val dateText = dateFormatter.format(zonedNow).uppercase(Locale.US)
    val currentSecond = zonedNow.second

    val breatheTransition = rememberInfiniteTransition(label = "subtle_ring")
    val ringAlpha by breatheTransition.animateFloat(
        initialValue = 0.78f,
        targetValue = 0.35f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 1600),
            repeatMode = RepeatMode.Reverse
        ),
        label = "ring_alpha"
    )

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Color.Black)
            .pointerInput(Unit) {
                detectTapGestures(
                    onDoubleTap = { onToggleRecording() },
                    onLongPress = { onOpenSettings() }
                )
            },
        contentAlignment = Alignment.Center
    ) {
        // Minimal watch-face bezel ticks + quiet silver active arc when recording
        Canvas(modifier = Modifier.fillMaxSize()) {
            val cx = size.width / 2f
            val cy = size.height / 2f
            val outerRadius = (size.minDimension / 2f) - 4.dp.toPx()

            for (i in 0 until 60) {
                val angleRad = ((i * 6.0) - 90.0) * (PI / 180.0)
                val isMajor = i % 5 == 0
                val tickLen = if (isMajor) 7.dp.toPx() else 3.5.dp.toPx()
                val innerRadius = outerRadius - tickLen
                val start = Offset(
                    x = cx + (innerRadius * cos(angleRad)).toFloat(),
                    y = cy + (innerRadius * sin(angleRad)).toFloat()
                )
                val end = Offset(
                    x = cx + (outerRadius * cos(angleRad)).toFloat(),
                    y = cy + (outerRadius * sin(angleRad)).toFloat()
                )
                val isSecondTick = i == currentSecond
                val tickColor = when {
                    isSecondTick && !state.isRecording -> Color(0xFF475569)
                    isMajor -> Color(0xFF262D38)
                    else -> Color(0xFF151921)
                }
                drawLine(
                    color = tickColor,
                    start = start,
                    end = end,
                    strokeWidth = if (isMajor) 1.5.dp.toPx() else 1.dp.toPx(),
                    cap = StrokeCap.Round
                )
            }

            if (state.isRecording) {
                // Calm cool-silver seconds sweep arc (resembles a minimalist watch second hand)
                val sweepSeconds = ((state.elapsedMs / 1000L) % 60L).toFloat()
                val sweepAngle = (sweepSeconds / 60f) * 360f
                val inset = 3.dp.toPx()
                val arcSize = Size(size.width - inset * 2f, size.height - inset * 2f)

                drawArc(
                    color = Color(0xFF334155).copy(alpha = 0.45f),
                    startAngle = -90f,
                    sweepAngle = 360f,
                    useCenter = false,
                    topLeft = Offset(inset, inset),
                    size = arcSize,
                    style = Stroke(width = 1.5.dp.toPx())
                )
                drawArc(
                    color = Color(0xFFCBD5E1).copy(alpha = ringAlpha),
                    startAngle = -90f,
                    sweepAngle = if (sweepAngle < 6f) 6f else sweepAngle,
                    useCenter = false,
                    topLeft = Offset(inset, inset),
                    size = arcSize,
                    style = Stroke(width = 2.dp.toPx(), cap = StrokeCap.Round)
                )
            }
        }

        // Center clock typography (pure watch-face composition)
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(vertical = 22.dp, horizontal = 18.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.SpaceBetween
        ) {
            // Top: clean date (looks like any stock Wear OS digital face)
            Text(
                text = dateText,
                color = Color(0xFF64748B),
                fontSize = 11.sp,
                fontWeight = FontWeight.Medium,
                letterSpacing = 1.6.sp
            )

            // Center: large minimalist time + understated status/timer line
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Text(
                    text = clockText,
                    color = Color(0xFFF1F5F9),
                    fontSize = 48.sp,
                    fontWeight = FontWeight.Light,
                    letterSpacing = (-1).sp,
                    style = TextStyle(fontFeatureSettings = "tnum")
                )

                Spacer(modifier = Modifier.height(2.dp))

                if (state.isRecording) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.Center
                    ) {
                        Box(
                            modifier = Modifier
                                .size(5.dp)
                                .alpha(ringAlpha)
                                .clip(CircleShape)
                                .background(Color(0xFF94A3B8))
                        )
                        Spacer(modifier = Modifier.width(5.dp))
                        Text(
                            text = NotificationHelper.formatElapsed(state.elapsedMs),
                            color = Color(0xFF94A3B8),
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Normal,
                            style = TextStyle(fontFeatureSettings = "tnum")
                        )
                    }
                } else if (state.ambientState == AmbientState.LISTENING) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.Center
                    ) {
                        Box(
                            modifier = Modifier
                                .size(4.dp)
                                .clip(CircleShape)
                                .background(Color(0xFF475569))
                        )
                        Spacer(modifier = Modifier.width(5.dp))
                        Text(
                            text = if (state.ambientClipsSaved > 0) {
                                "AMBIENT · ${state.ambientClipsSaved}"
                            } else {
                                "AMBIENT"
                            },
                            color = Color(0xFF64748B),
                            fontSize = 10.sp,
                            letterSpacing = 1.2.sp
                        )
                    }
                } else {
                    val statusText = when {
                        !state.isConfigured -> "Pair in settings"
                        state.ambientState == AmbientState.PAUSED_BATTERY -> "Low batt paused"
                        state.ambientState == AmbientState.PAUSED_CHARGING -> "Charging paused"
                        state.syncSummary.failedCount > 0 -> "Retry sync (${state.syncSummary.failedCount})"
                        state.syncSummary.uploadingCount > 0 -> "Syncing…"
                        state.syncSummary.pendingCount > 0 -> "${state.syncSummary.pendingCount} pending"
                        else -> if (state.consentMode == ConsentMode.SOLO) "SOLO" else "AUTO"
                    }
                    val statusColor = when {
                        !state.isConfigured -> Color(0xFF94A3B8)
                        state.syncSummary.failedCount > 0 -> Color(0xFFCBD5E1)
                        state.syncSummary.pendingCount > 0 || state.syncSummary.uploadingCount > 0 -> Color(0xFF64748B)
                        else -> Color(0xFF334155)
                    }
                    Text(
                        text = statusText,
                        color = statusColor,
                        fontSize = 10.sp,
                        letterSpacing = 1.2.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.clickable(
                            enabled = !state.isConfigured ||
                                state.syncSummary.pendingCount > 0 ||
                                state.syncSummary.failedCount > 0
                        ) {
                            if (!state.isConfigured) {
                                onOpenSettings()
                            } else {
                                onRetryUploads()
                            }
                        }
                    )
                }
            }

            // Bottom: ultra-subtle settings trigger (long-press anywhere also opens Settings)
            Box(
                modifier = Modifier
                    .clickable { onOpenSettings() }
                    .padding(horizontal = 16.dp, vertical = 4.dp),
                contentAlignment = Alignment.Center
            ) {
                Text(
                    text = "· · ·",
                    color = Color(0xFF334155),
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Bold
                )
            }
        }
    }
}

@Composable
private fun SettingsScreen(
    state: RecorderUiState,
    onToggleAmbient: (Boolean) -> Unit,
    onToggleConsentMode: (ConsentMode) -> Unit,
    onToggleWristGesture: (Boolean) -> Unit,
    onToggleLte: (Boolean) -> Unit,
    onSaveServerUrl: (String) -> Unit,
    onSaveToken: (String) -> Unit,
    onRetryUploads: () -> Unit,
    onShowConsent: () -> Unit,
    onBack: () -> Unit
) {
    val listState = rememberScalingLazyListState()
    val ambientActive = state.ambientState == AmbientState.LISTENING ||
        state.ambientState == AmbientState.SPEAKING

    val urlLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val input = result.data?.let { RemoteInput.getResultsFromIntent(it) }
            ?.getCharSequence("server_url")?.toString()
        if (!input.isNullOrBlank()) onSaveServerUrl(input)
    }

    val tokenLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val input = result.data?.let { RemoteInput.getResultsFromIntent(it) }
            ?.getCharSequence("upload_token")?.toString()
        if (!input.isNullOrBlank()) onSaveToken(input)
    }

    Scaffold(
        timeText = { TimeText() },
        positionIndicator = { PositionIndicator(scalingLazyListState = listState) }
    ) {
        ScalingLazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .background(Color.Black),
            state = listState,
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            item {
                Text(
                    text = "Settings",
                    color = Color(0xFFE2E8F0),
                    fontWeight = FontWeight.SemiBold,
                    fontSize = 14.sp
                )
            }
            item {
                Text(
                    text = "Double-tap or twist wrist to start/stop",
                    color = Color(0xFF64748B),
                    fontSize = 10.sp,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.padding(bottom = 4.dp)
                )
            }
            item {
                ToggleChip(
                    modifier = Modifier.fillMaxWidth(0.92f),
                    checked = ambientActive,
                    onCheckedChange = onToggleAmbient,
                    label = { Text("Ambient VAD", fontSize = 12.sp) },
                    secondaryLabel = {
                        val sub = when (state.ambientState) {
                            AmbientState.SPEAKING -> "Capturing speech (${state.ambientClipsSaved} saved)"
                            AmbientState.LISTENING -> "Listening (${state.ambientClipsSaved} saved)"
                            AmbientState.PAUSED_BATTERY -> "Paused: battery <=20%"
                            AmbientState.PAUSED_CHARGING -> "Paused: charging"
                            AmbientState.OFF -> "Off (voice-only capture)"
                        }
                        Text(sub, fontSize = 10.sp)
                    },
                    toggleControl = {
                        ToggleChipDefaults.switchIcon(checked = ambientActive)
                    }
                )
            }
            item {
                ToggleChip(
                    modifier = Modifier.fillMaxWidth(0.92f),
                    checked = state.wristGestureEnabled,
                    onCheckedChange = onToggleWristGesture,
                    label = { Text("Wrist Twist Gesture", fontSize = 12.sp) },
                    secondaryLabel = {
                        Text(
                            if (state.wristGestureEnabled) "Flip & return toggles" else "Double-tap only",
                            fontSize = 10.sp
                        )
                    },
                    toggleControl = {
                        ToggleChipDefaults.switchIcon(checked = state.wristGestureEnabled)
                    }
                )
            }
            item {
                Chip(
                    modifier = Modifier.fillMaxWidth(0.92f),
                    onClick = {
                        val next = if (state.consentMode == ConsentMode.SOLO) {
                            ConsentMode.CONVERSATION
                        } else {
                            ConsentMode.SOLO
                        }
                        onToggleConsentMode(next)
                    },
                    label = { Text("Mode", fontSize = 12.sp) },
                    secondaryLabel = {
                        Text(state.consentMode.label, fontSize = 10.sp)
                    },
                    colors = ChipDefaults.secondaryChipColors()
                )
            }
            item {
                ToggleChip(
                    modifier = Modifier.fillMaxWidth(0.92f),
                    checked = state.lteFallbackEnabled,
                    onCheckedChange = onToggleLte,
                    label = { Text("LTE Upload Fallback", fontSize = 12.sp) },
                    secondaryLabel = {
                        Text(
                            if (state.lteFallbackEnabled) "On (battery cost)" else "Off (Wi-Fi/BT only)",
                            fontSize = 10.sp
                        )
                    },
                    toggleControl = {
                        ToggleChipDefaults.switchIcon(checked = state.lteFallbackEnabled)
                    }
                )
            }
            item {
                Chip(
                    modifier = Modifier.fillMaxWidth(0.92f),
                    onClick = {
                        val intent = createRemoteInputIntent("server_url", "Worker HTTPS URL")
                        urlLauncher.launch(intent)
                    },
                    label = { Text("Server URL", fontSize = 12.sp) },
                    secondaryLabel = {
                        Text(
                            state.serverBaseUrl.ifBlank { "Tap to set (or ADB pair)" },
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            fontSize = 10.sp
                        )
                    },
                    colors = ChipDefaults.secondaryChipColors()
                )
            }
            item {
                Chip(
                    modifier = Modifier.fillMaxWidth(0.92f),
                    onClick = {
                        val intent = createRemoteInputIntent("upload_token", "Watch Upload Token")
                        tokenLauncher.launch(intent)
                    },
                    label = { Text("Upload Token", fontSize = 12.sp) },
                    secondaryLabel = {
                        Text(
                            if (state.isConfigured) "Configured (tap to replace)" else "Not set",
                            fontSize = 10.sp
                        )
                    },
                    colors = ChipDefaults.secondaryChipColors()
                )
            }
            item {
                Chip(
                    modifier = Modifier.fillMaxWidth(0.92f),
                    onClick = onRetryUploads,
                    label = { Text("Retry Uploads", fontSize = 12.sp) },
                    secondaryLabel = {
                        Text(state.syncSummary.displayText(), fontSize = 10.sp)
                    },
                    colors = ChipDefaults.secondaryChipColors()
                )
            }
            item {
                Chip(
                    modifier = Modifier.fillMaxWidth(0.92f),
                    onClick = {},
                    enabled = false,
                    label = {
                        Text(
                            "Battery${state.batteryLevelPct?.let { " ($it%)" } ?: ""}",
                            fontSize = 12.sp
                        )
                    },
                    secondaryLabel = {
                        Text(
                            state.lastBatteryStats.ifBlank { "No run measured yet (>=1m)" },
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                            fontSize = 10.sp
                        )
                    },
                    colors = ChipDefaults.secondaryChipColors()
                )
            }
            item {
                Chip(
                    modifier = Modifier.fillMaxWidth(0.92f),
                    onClick = onShowConsent,
                    label = { Text("WA Consent Notice", fontSize = 12.sp) },
                    colors = ChipDefaults.secondaryChipColors()
                )
            }
            item {
                CompactChip(
                    onClick = onBack,
                    label = { Text("Done", fontSize = 12.sp) },
                    colors = ChipDefaults.primaryChipColors(
                        backgroundColor = Color(0xFF334155),
                        contentColor = Color(0xFFF8FAFC)
                    )
                )
            }
        }
    }
}

private fun createRemoteInputIntent(key: String, label: String): Intent {
    val remoteInput = RemoteInput.Builder(key)
        .setLabel(label)
        .build()
    return Intent("android.support.wearable.input.action.REMOTE_INPUT").apply {
        putExtra("android.support.wearable.input.extra.REMOTE_INPUTS", arrayOf(remoteInput))
        putExtra("android.support.wearable.input.extra.IME_OPTIONS", EditorInfo.IME_ACTION_DONE)
    }
}
