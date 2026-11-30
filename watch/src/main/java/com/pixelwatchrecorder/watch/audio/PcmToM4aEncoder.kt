package com.pixelwatchrecorder.watch.audio

import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.MediaMuxer
import android.util.Log
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Streaming PCM16 -> AAC-LC (.m4a) encoder backed by MediaCodec + MediaMuxer.
 * Instantiated lazily only when Ambient VAD detects real speech so silence incurs
 * zero AAC encoding or disk I/O overhead.
 */
class PcmToM4aEncoder(
    private val outputFile: File,
    private val sampleRateHz: Int = AmbientVadEngine.SAMPLE_RATE_HZ,
    private val bitRateBps: Int = 32_000
) {
    private var codec: MediaCodec? = null
    private var muxer: MediaMuxer? = null
    private var trackIndex: Int = -1
    private var muxerStarted: Boolean = false
    private var totalSamplesWritten: Long = 0L
    private val bufferInfo = MediaCodec.BufferInfo()

    fun start() {
        val format = MediaFormat.createAudioFormat(
            MediaFormat.MIMETYPE_AUDIO_AAC,
            sampleRateHz,
            1
        ).apply {
            setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
            setInteger(MediaFormat.KEY_BIT_RATE, bitRateBps)
            setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16_384)
        }

        val encoder = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC)
        encoder.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        encoder.start()
        codec = encoder
        muxer = MediaMuxer(outputFile.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
    }

    fun writePcm(samples: ShortArray) {
        val encoder = codec ?: return
        val byteLen = samples.size * 2
        val pcmBytes = ByteArray(byteLen)
        ByteBuffer.wrap(pcmBytes).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer().put(samples)

        var offset = 0
        while (offset < pcmBytes.size) {
            val inputIdx = encoder.dequeueInputBuffer(TIMEOUT_US)
            if (inputIdx >= 0) {
                val inputBuffer = encoder.getInputBuffer(inputIdx) ?: break
                inputBuffer.clear()
                val chunk = minOf(inputBuffer.remaining(), pcmBytes.size - offset)
                inputBuffer.put(pcmBytes, offset, chunk)
                val ptsUs = (totalSamplesWritten * 1_000_000L) / sampleRateHz
                encoder.queueInputBuffer(inputIdx, 0, chunk, ptsUs, 0)
                totalSamplesWritten += (chunk / 2).toLong()
                offset += chunk
            }
            drainOutput(encoder, endOfStream = false)
        }
    }

    fun finish(): Long {
        val encoder = codec
        val durationMs = (totalSamplesWritten * 1000L) / sampleRateHz
        try {
            if (encoder != null) {
                val inputIdx = encoder.dequeueInputBuffer(TIMEOUT_US * 4)
                if (inputIdx >= 0) {
                    val ptsUs = (totalSamplesWritten * 1_000_000L) / sampleRateHz
                    encoder.queueInputBuffer(
                        inputIdx,
                        0,
                        0,
                        ptsUs,
                        MediaCodec.BUFFER_FLAG_END_OF_STREAM
                    )
                }
                drainOutput(encoder, endOfStream = true)
            }
        } catch (e: Exception) {
            Log.w(TAG, "Encoder finish warning: ${e.message}")
        } finally {
            release()
        }
        return durationMs
    }

    fun abortAndDelete() {
        release()
        runCatching { outputFile.delete() }
    }

    private fun drainOutput(encoder: MediaCodec, endOfStream: Boolean) {
        var safetySpins = 0
        while (safetySpins < 200) {
            safetySpins++
            val outputIdx = encoder.dequeueOutputBuffer(
                bufferInfo,
                if (endOfStream) TIMEOUT_US else 0L
            )
            when {
                outputIdx == MediaCodec.INFO_TRY_AGAIN_LATER -> {
                    if (!endOfStream) return
                    if (safetySpins > 25) return
                }
                outputIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                    val m = muxer ?: return
                    if (!muxerStarted) {
                        trackIndex = m.addTrack(encoder.outputFormat)
                        m.start()
                        muxerStarted = true
                    }
                }
                outputIdx >= 0 -> {
                    val encodedData = encoder.getOutputBuffer(outputIdx)
                    if (encodedData != null && bufferInfo.size > 0) {
                        val isConfig = (bufferInfo.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0
                        if (!isConfig && muxerStarted && trackIndex >= 0) {
                            encodedData.position(bufferInfo.offset)
                            encodedData.limit(bufferInfo.offset + bufferInfo.size)
                            muxer?.writeSampleData(trackIndex, encodedData, bufferInfo)
                        }
                    }
                    val sawEos = (bufferInfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0
                    encoder.releaseOutputBuffer(outputIdx, false)
                    if (sawEos) return
                }
            }
        }
    }

    private fun release() {
        codec?.let {
            runCatching { it.stop() }
            runCatching { it.release() }
        }
        codec = null
        muxer?.let {
            if (muxerStarted) {
                runCatching { it.stop() }
            }
            runCatching { it.release() }
        }
        muxer = null
        muxerStarted = false
        trackIndex = -1
    }

    companion object {
        private const val TAG = "PcmToM4aEncoder"
        private const val TIMEOUT_US = 10_000L
    }
}
