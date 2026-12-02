package com.pixelwatchrecorder.watch

import com.pixelwatchrecorder.watch.audio.AmbientState
import com.pixelwatchrecorder.watch.audio.AmbientVadEngine
import com.pixelwatchrecorder.watch.audio.BatteryMonitor
import com.pixelwatchrecorder.watch.audio.RecordingForegroundService
import com.pixelwatchrecorder.watch.audio.VadAction
import com.pixelwatchrecorder.watch.audio.WristTwistStateMachine
import com.pixelwatchrecorder.watch.complication.RecorderComplicationService
import kotlin.math.PI
import kotlin.math.sin
import com.pixelwatchrecorder.watch.data.ChunkLedger
import com.pixelwatchrecorder.watch.data.ChunkStatus
import com.pixelwatchrecorder.watch.data.ConsentMode
import com.pixelwatchrecorder.watch.data.RecorderUiState
import com.pixelwatchrecorder.watch.data.SyncSummary
import com.pixelwatchrecorder.watch.sync.ChunkUploader
import com.pixelwatchrecorder.watch.sync.UploadOutcome
import com.pixelwatchrecorder.watch.tile.RecorderTileService
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ChunkLedgerAndUploaderTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private lateinit var server: MockWebServer

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun ledgerFinalizesHashesAndSalvagesInterruptedChunksOnReboot() {
        val root = tempFolder.newFolder("ledger-salvage")
        val ledger = ChunkLedger(root)

        val file = ledger.allocateChunkFile("sess-reboot-1", 0)
        file.writeBytes("partial-aac-bytes-before-reboot".toByteArray())

        ledger.registerActiveChunk(
            sessionId = "sess-reboot-1",
            seq = 0,
            file = file,
            recordedAtMs = 1_750_000_000_000L,
            consentMode = ConsentMode.CONVERSATION
        )

        // Simulate process restart / reboot with a fresh ChunkLedger instance
        val restartedLedger = ChunkLedger(root)
        val salvaged = restartedLedger.salvageInterruptedSessions()

        assertEquals(1, salvaged.size)
        val rec = salvaged[0]
        assertEquals(ChunkStatus.PENDING_UPLOAD, rec.status)
        assertTrue(rec.isFinal)
        assertEquals(ChunkLedger.computeSha256Hex(file), rec.sha256)
        assertEquals(file.length(), rec.byteSize)
    }

    @Test
    fun uploaderSendsExactProtocolHeadersAndDeletesLocalFileOnlyAfterSha256Ack() {
        val root = tempFolder.newFolder("uploader-ok")
        val ledger = ChunkLedger(root)

        val file = ledger.allocateChunkFile("sess-sync-1", 2)
        file.writeBytes("chunk-2-aac-payload".toByteArray())
        ledger.registerActiveChunk("sess-sync-1", 2, file, 1_750_000_123_000L, ConsentMode.SOLO, chunkStartMs = 1_800_000L)
        val record = ledger.finalizeChunk("sess-sync-1", 2, durationMs = 900_000L, isFinal = true)
        assertNotNull(record)

        server.enqueue(
            MockResponse()
                .setResponseCode(201)
                .setBody("""{"ok":true,"sha256":"${record!!.sha256}"}""")
        )

        val uploader = ChunkUploader(
            httpClient = OkHttpClient(),
            baseUrl = server.url("/").toString().trimEnd('/'),
            uploadToken = "pwr_test_token_123",
            deviceId = "pw5-unit-test"
        )

        val outcome = uploader.uploadChunk(record, ledger)
        assertEquals(UploadOutcome.Success, outcome)

        // Verify local audio file was deleted after matching SHA-256 ACK
        assertFalse("Local file should be deleted after verified ACK", file.exists())
        assertEquals(0, ledger.getPendingUploads().size)
        assertEquals("Synced", ledger.getSyncSummary().displayText())

        // Verify exact wire protocol
        val req = server.takeRequest()
        assertEquals("PUT", req.method)
        assertEquals("/v1/sessions/sess-sync-1/chunks/2", req.path)
        assertEquals("Bearer pwr_test_token_123", req.getHeader("Authorization"))
        assertTrue(req.getHeader("Content-Type")!!.startsWith("audio/mp4"))
        assertEquals(record.sha256, req.getHeader("X-Chunk-Sha256"))
        assertEquals("1800000", req.getHeader("X-Chunk-Start-Ms"))
        assertEquals("900000", req.getHeader("X-Chunk-Duration-Ms"))
        assertEquals("true", req.getHeader("X-Session-Final"))
        assertEquals("solo", req.getHeader("X-Consent-Mode"))
        assertEquals("pw5-unit-test", req.getHeader("X-Device-Id"))
        assertNotNull(req.getHeader("X-Recorded-At"))
    }

    @Test
    fun uploaderNeverDeletesLocalFileOnServerErrorOrShaMismatch() {
        val root = tempFolder.newFolder("uploader-fail")
        val ledger = ChunkLedger(root)

        val file = ledger.allocateChunkFile("sess-fail-1", 0)
        file.writeBytes("do-not-lose-me".toByteArray())
        ledger.registerActiveChunk("sess-fail-1", 0, file, 1_750_000_000_000L, ConsentMode.CONVERSATION)
        val record = ledger.finalizeChunk("sess-fail-1", 0, durationMs = 60_000L, isFinal = true)!!

        val uploader = ChunkUploader(
            httpClient = OkHttpClient(),
            baseUrl = server.url("/").toString().trimEnd('/'),
            uploadToken = "pwr_test_token_123",
            deviceId = "pw5-unit-test"
        )

        // Case 1: Server returns 201 with WRONG sha256 -> MUST keep local file
        server.enqueue(
            MockResponse()
                .setResponseCode(201)
                .setBody("""{"ok":true,"sha256":"0000000000000000000000000000000000000000000000000000000000000000"}""")
        )
        val mismatchOutcome = uploader.uploadChunk(record, ledger)
        assertTrue(mismatchOutcome is UploadOutcome.RetryableError)
        assertTrue("Local file MUST NOT be deleted on SHA mismatch", file.exists())
        assertEquals(1, ledger.getSyncSummary().failedCount)

        // Case 2: Server returns 503 -> MUST keep local file and retry
        server.enqueue(MockResponse().setResponseCode(503).setBody("unavailable"))
        val retryOutcome = uploader.uploadChunk(record, ledger)
        assertTrue(retryOutcome is UploadOutcome.RetryableError)
        assertTrue("Local file MUST NOT be deleted on 503", file.exists())

        // Case 3: Server returns 401 -> FatalError (stop spin-retrying), MUST keep local file
        server.enqueue(MockResponse().setResponseCode(401).setBody("unauthorized"))
        val authOutcome = uploader.uploadChunk(record, ledger)
        assertTrue(authOutcome is UploadOutcome.FatalError)
        assertTrue("Local file MUST NOT be deleted on 401", file.exists())
    }

    @Test
    fun wristTwistStateMachineDetectsDeliberateFlickAndRespectsCooldown() {
        val detector = WristTwistStateMachine()

        // Gentle normal arm movement should not trigger
        assertFalse(detector.onGyroSample(1.5f, 0.2f, 0.1f, 100L))
        assertFalse(detector.onGyroSample(-1.8f, 0.1f, 0.0f, 300L))

        // Deliberate flip (+5.0 rad/s) and quick return (-4.5 rad/s) 240ms later -> triggers
        assertFalse(detector.onGyroSample(5.0f, 0.1f, 0.0f, 1000L))
        assertTrue(detector.onGyroSample(-4.5f, 0.0f, 0.0f, 1240L))

        // Immediate repeat inside 2.5s cooldown must NOT double-trigger
        assertFalse(detector.onGyroSample(5.2f, 0.0f, 0.0f, 1600L))
        assertFalse(detector.onGyroSample(-5.0f, 0.0f, 0.0f, 1850L))

        // After cooldown expires, a fresh twist triggers again
        assertFalse(detector.onGyroSample(0.0f, -4.8f, 0.0f, 4000L))
        assertTrue(detector.onGyroSample(0.0f, 4.3f, 0.0f, 4300L))
    }

    @Test
    fun ambientVadStaysIdleOnSilenceCapturesWithPreRollAndSplitsAfterSilence() {
        val engine = AmbientVadEngine(
            silenceSplitMs = 600L, // fast split for unit test
            minSpeechDurationMs = 300L
        )
        val silence = ShortArray(engine.frameSamples) { 0 }
        // 400 Hz speech-band sine wave at ~ -18 dBFS (amplitude ~4000)
        val speech = ShortArray(engine.frameSamples) { i ->
            (4000.0 * sin(2.0 * PI * 400.0 * i / engine.sampleRateHz)).toInt().toShort()
        }

        // 2 seconds of silence -> zero capture actions
        repeat(60) {
            assertTrue(engine.processFrame(silence).isEmpty())
        }
        assertFalse(engine.isCapturing)

        // Sustained speech triggers StartCapture with pre-roll buffered frames
        var startAction: VadAction.StartCapture? = null
        repeat(15) {
            val actions = engine.processFrame(speech)
            actions.filterIsInstance<VadAction.StartCapture>().firstOrNull()?.let {
                startAction = it
            }
        }
        assertNotNull("Expected VAD to trigger StartCapture on sustained voice", startAction)
        assertTrue("Expected pre-roll frames in StartCapture", startAction!!.preRollFrames.size >= 10)
        assertTrue(engine.isCapturing)

        // Continue speaking so speech duration exceeds minSpeechDurationMs
        repeat(15) { engine.processFrame(speech) }

        // Feed silence past silenceSplitMs (600ms = 30 frames @ 20ms) -> should emit FinishCapture(discardTooShort=false)
        var finishAction: VadAction.FinishCapture? = null
        repeat(35) {
            val actions = engine.processFrame(silence)
            actions.filterIsInstance<VadAction.FinishCapture>().firstOrNull()?.let {
                finishAction = it
            }
        }
        assertNotNull("Expected VAD to auto-split after silence", finishAction)
        assertFalse("Sustained speech should NOT be discarded", finishAction!!.discardTooShort)
        assertFalse(engine.isCapturing)
    }

    @Test
    fun ambientVadDiscardsShortFalseTriggerAndLedgerDiscardCleansUp() {
        val engine = AmbientVadEngine(
            silenceSplitMs = 300L,
            minSpeechDurationMs = 1_500L
        )
        val silence = ShortArray(engine.frameSamples) { 0 }
        val speech = ShortArray(engine.frameSamples) { i ->
            (4500.0 * sin(2.0 * PI * 500.0 * i / engine.sampleRateHz)).toInt().toShort()
        }

        // Brief burst (15 frames = 300ms) triggers capture (>=14 frames) but stays well under 1500ms
        repeat(15) { engine.processFrame(speech) }
        assertTrue(engine.isCapturing)

        var finishAction: VadAction.FinishCapture? = null
        repeat(20) {
            engine.processFrame(silence).filterIsInstance<VadAction.FinishCapture>().firstOrNull()?.let {
                finishAction = it
            }
        }
        assertNotNull(finishAction)
        assertTrue("Short false trigger must be marked discardTooShort=true", finishAction!!.discardTooShort)

        // Verify ChunkLedger.discardChunk removes file and ledger entry cleanly
        val root = tempFolder.newFolder("ledger-discard")
        val ledger = ChunkLedger(root)
        val f = ledger.allocateChunkFile("sess-false-trigger", 0)
        f.writeBytes("noise".toByteArray())
        ledger.registerActiveChunk("sess-false-trigger", 0, f, 1_750_000_000_000L, ConsentMode.CONVERSATION)
        ledger.discardChunk("sess-false-trigger", 0)
        assertFalse(f.exists())
        assertEquals(0, ledger.getPendingUploads().size)
    }

    @Test
    fun batteryMonitorComputesDrainRateAfterFiveMinutes() {
        val shortRun = BatteryMonitor.computeDrainSummary("Ambient", startPct = 90, endPct = 89, elapsedMs = 2 * 60_000L)
        assertEquals("Ambient: -1% in 2m", shortRun.formatCompact())

        val longRun = BatteryMonitor.computeDrainSummary("Ambient", startPct = 90, endPct = 85, elapsedMs = 30 * 60_000L)
        assertEquals(10.0, longRun.drainPctPerHour!!, 0.01)
        assertEquals("Ambient: -5% in 30m (~10.0%/hr)", longRun.formatCompact())
    }

    @Test
    fun tileAndComplicationReflectManualAmbientAndSyncStates() {
        val synced = SyncSummary(pendingCount = 0, uploadingCount = 0, failedCount = 0, lastError = null)
        val pending = SyncSummary(pendingCount = 2, uploadingCount = 0, failedCount = 0, lastError = null)

        // Idle + pending sync
        val idleTile = RecorderTileService.resolveTilePresentation(RecorderUiState(), pending, 82)
        assertEquals("Voice Notes", idleTile.primaryLabel)
        assertEquals("2 pending · 82%", idleTile.chipLabel)
        assertFalse(idleTile.recordActive)
        assertFalse(idleTile.ambientActive)

        val idleComp = RecorderComplicationService.resolveComplicationPresentation(RecorderUiState(), pending)
        assertEquals("↑2", idleComp.shortText)
        assertFalse(idleComp.isActive)

        // Manual recording uses stopwatch epoch
        val recState = RecorderUiState(
            isRecording = true,
            elapsedMs = 75_000L,
            recordingStartedAtEpochMs = 1_750_000_000_000L,
            consentMode = ConsentMode.SOLO,
            activeChunkSeq = 0
        )
        val recTile = RecorderTileService.resolveTilePresentation(recState, synced, 80)
        assertEquals("Recording", recTile.primaryLabel)
        assertTrue(recTile.recordActive)
        assertFalse(recTile.ambientActive)
        assertTrue(recTile.secondaryLabel.startsWith("Solo"))
        assertEquals(16_000, RecordingForegroundService.AUDIO_SAMPLE_RATE_HZ)
        assertEquals(32_000, RecordingForegroundService.AUDIO_BITRATE_BPS)

        val recComp = RecorderComplicationService.resolveComplicationPresentation(recState, synced)
        assertTrue(recComp.isActive)
        assertEquals(1_750_000_000_000L, recComp.stopwatchStartEpochMs)

        // Ambient listening & speaking
        val ambListen = RecorderUiState(ambientState = AmbientState.LISTENING, ambientClipsSaved = 3)
        val ambListenTile = RecorderTileService.resolveTilePresentation(ambListen, synced, 76)
        assertEquals("Ambient", ambListenTile.primaryLabel)
        assertTrue(ambListenTile.ambientActive)
        assertFalse(ambListenTile.recordActive)
        assertTrue(ambListenTile.secondaryLabel.contains("3 saved"))

        val ambListenComp = RecorderComplicationService.resolveComplicationPresentation(ambListen, synced)
        assertEquals("A·3", ambListenComp.shortText)
        assertTrue(ambListenComp.isAmbient)
        assertFalse(ambListenComp.isActive)

        val ambSpeak = RecorderUiState(
            isRecording = true,
            ambientState = AmbientState.SPEAKING,
            ambientClipsSaved = 3,
            elapsedMs = 12_000L,
            recordingStartedAtEpochMs = 1_750_000_010_000L
        )
        val ambSpeakComp = RecorderComplicationService.resolveComplicationPresentation(ambSpeak, synced)
        assertTrue(ambSpeakComp.isActive)
        assertTrue(ambSpeakComp.isAmbient)
        assertEquals(1_750_000_010_000L, ambSpeakComp.stopwatchStartEpochMs)
    }
}
