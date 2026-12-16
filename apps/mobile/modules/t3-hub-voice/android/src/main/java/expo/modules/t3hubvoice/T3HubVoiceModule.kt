package expo.modules.t3hubvoice

import android.app.ActivityManager
import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaCodec
import android.media.MediaFormat
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.SystemClock
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.Executors
import kotlin.math.log10
import kotlin.math.sqrt
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private data class VoiceConfig(
  val vadThresholdDbfs: Double,
  val bargeInConfirmMs: Int,
  val endpointQuietMs: Int,
  val maxUtteranceMs: Int,
  val duckGain: Float,
  val preferSpeaker: Boolean,
  val allowBluetoothHfp: Boolean
) {
  companion object {
    fun from(map: Map<String, Any?>) = VoiceConfig(
      vadThresholdDbfs = (map["vadThresholdDbfs"] as? Number)?.toDouble() ?: -38.0,
      bargeInConfirmMs = ((map["bargeInConfirmMs"] as? Number)?.toInt() ?: 100).coerceIn(80, 120),
      endpointQuietMs = ((map["endpointQuietMs"] as? Number)?.toInt() ?: 360).coerceAtLeast(20),
      maxUtteranceMs = ((map["maxUtteranceMs"] as? Number)?.toInt() ?: 45_000).coerceIn(20, 45_000),
      duckGain = ((map["duckGain"] as? Number)?.toFloat() ?: 0.15f).coerceIn(0.05f, 0.5f),
      preferSpeaker = (map["preferSpeaker"] as? Boolean) ?: true,
      allowBluetoothHfp = (map["allowBluetoothHfp"] as? Boolean) ?: true
    )
  }
}

private data class RouteInfo(
  val inputName: String,
  val outputName: String,
  val kind: String,
  val isPrivateRoute: Boolean,
  val isPrivateHeadsetRoute: Boolean,
  val voiceProcessingActive: Boolean
) {
  fun toMap(): Map<String, Any> = mapOf(
    "inputName" to inputName,
    "outputName" to outputName,
    "kind" to kind,
    "isPrivateRoute" to isPrivateRoute,
    "voiceProcessingActive" to voiceProcessingActive
  )
}

private enum class SessionPhase { IDLE, STARTING, LIVE, SUSPENDED }

private sealed interface CaptureState {
  data object Muted : CaptureState
  data object Listening : CaptureState
  data class Utterance(val id: String, val durationMs: Int, val quietMs: Int) : CaptureState
}

private sealed interface PlayoutState {
  data object Quiet : PlayoutState
  data class Playing(val gen: Int) : PlayoutState
  data class Ducked(val gen: Int, val candidateMs: Int, val startedMs: Long) : PlayoutState
}

private data class MpegFrame(val bytes: ByteArray, val sampleRate: Int, val channels: Int)

/**
 * Persistent per-generation streaming MP3 decoder: buffers partial trailing bytes across
 * arbitrary chunk boundaries until complete MPEG Layer III frames form, feeding them into
 * a live MediaCodec instance without per-chunk temp files or EOS teardown.
 */
private class StreamingMp3Decoder(private val targetSampleRate: Int) {
  private companion object {
    val MPEG1_L3_BITRATES = intArrayOf(0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0)
    val MPEG2_L3_BITRATES = intArrayOf(0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0)
    val MPEG1_RATES = intArrayOf(44_100, 48_000, 32_000)
    val MPEG2_RATES = intArrayOf(22_050, 24_000, 16_000)
    val MPEG25_RATES = intArrayOf(11_025, 12_000, 8_000)
  }

  private var carry = ByteArray(0)
  private var codec: MediaCodec? = null
  private var outRate = targetSampleRate
  private var outChannels = 1
  private var ptsUs = 0L

  fun reset() {
    carry = ByteArray(0)
    codec?.let { c ->
      runCatching { c.stop() }
      runCatching { c.release() }
    }
    codec = null
    outRate = targetSampleRate
    outChannels = 1
    ptsUs = 0L
  }

  fun decode(chunk: ByteArray): ByteArray {
    val combined = if (carry.isEmpty()) chunk else ByteArray(carry.size + chunk.size).also {
      carry.copyInto(it, 0)
      chunk.copyInto(it, carry.size)
    }
    val frames = extractCompleteFrames(combined)
    if (frames.isEmpty()) return ByteArray(0)

    val out = ByteArrayOutputStream()
    val info = MediaCodec.BufferInfo()
    for (frame in frames) {
      val dec = ensureCodec(frame.sampleRate, frame.channels)
      var queued = false
      for (attempt in 0 until 8) {
        val inIdx = dec.dequeueInputBuffer(5_000)
        if (inIdx >= 0) {
          val buf = dec.getInputBuffer(inIdx)
          if (buf != null) {
            buf.clear()
            buf.put(frame.bytes)
            dec.queueInputBuffer(inIdx, 0, frame.bytes.size, ptsUs, 0)
            ptsUs += 26_122L
            queued = true
            break
          }
        }
        drainOutput(dec, info, out, 2_000)
      }
      if (queued) {
        drainOutput(dec, info, out, 5_000)
      }
    }
    val decoded = out.toByteArray()
    return if (decoded.isEmpty()) ByteArray(0) else resampleMono16k(decoded, outRate, outChannels)
  }

  private fun ensureCodec(sampleRate: Int, channels: Int): MediaCodec {
    codec?.let { return it }
    val fmt = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_MPEG, sampleRate, channels)
    val dec = MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_AUDIO_MPEG)
    dec.configure(fmt, null, null, 0)
    dec.start()
    codec = dec
    outRate = sampleRate
    outChannels = channels
    return dec
  }

  private fun drainOutput(dec: MediaCodec, info: MediaCodec.BufferInfo, out: ByteArrayOutputStream, timeoutUs: Long) {
    var waitUs = timeoutUs
    while (true) {
      val outIdx = dec.dequeueOutputBuffer(info, waitUs)
      if (outIdx >= 0) {
        val buf = dec.getOutputBuffer(outIdx)
        if (buf != null && info.size > 0) {
          val bytes = ByteArray(info.size)
          buf.position(info.offset)
          buf.get(bytes)
          out.write(bytes)
        }
        dec.releaseOutputBuffer(outIdx, false)
        waitUs = 0L
      } else if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
        val of = dec.outputFormat
        if (of.containsKey(MediaFormat.KEY_SAMPLE_RATE)) outRate = of.getInteger(MediaFormat.KEY_SAMPLE_RATE)
        if (of.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) outChannels = of.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
        waitUs = 0L
      } else {
        break
      }
    }
  }

  private fun extractCompleteFrames(buf: ByteArray): List<MpegFrame> {
    val frames = mutableListOf<MpegFrame>()
    var pos = 0
    while (pos < buf.size) {
      // Skip ID3v2 header if present at stream start or boundary.
      if (pos + 3 <= buf.size && buf[pos] == 0x49.toByte() && buf[pos + 1] == 0x44.toByte() && buf[pos + 2] == 0x33.toByte()) {
        if (pos + 10 > buf.size) break
        val validId3 = (buf[pos + 3].toInt() and 0xFF) < 0xFF &&
          (buf[pos + 4].toInt() and 0xFF) < 0xFF &&
          (buf[pos + 6].toInt() and 0x80) == 0 &&
          (buf[pos + 7].toInt() and 0x80) == 0 &&
          (buf[pos + 8].toInt() and 0x80) == 0 &&
          (buf[pos + 9].toInt() and 0x80) == 0
        if (validId3) {
          val flags = buf[pos + 5].toInt() and 0xFF
          val bodySize = ((buf[pos + 6].toInt() and 0x7F) shl 21) or
            ((buf[pos + 7].toInt() and 0x7F) shl 14) or
            ((buf[pos + 8].toInt() and 0x7F) shl 7) or
            (buf[pos + 9].toInt() and 0x7F)
          val tagSize = 10 + bodySize + if ((flags and 0x10) != 0) 10 else 0
          if (pos + tagSize > buf.size) break
          pos += tagSize
          continue
        }
      }
      if (pos + 4 > buf.size) break
      val b0 = buf[pos].toInt() and 0xFF
      val b1 = buf[pos + 1].toInt() and 0xFF
      if (b0 != 0xFF || (b1 and 0xE0) != 0xE0) {
        pos += 1
        continue
      }
      val versionId = (b1 ushr 3) and 0x03
      val layer = (b1 ushr 1) and 0x03
      val b2 = buf[pos + 2].toInt() and 0xFF
      val b3 = buf[pos + 3].toInt() and 0xFF
      val bitrateIdx = (b2 ushr 4) and 0x0F
      val srIdx = (b2 ushr 2) and 0x03
      val padding = (b2 ushr 1) and 0x01
      val chMode = (b3 ushr 6) and 0x03

      if (versionId == 1 || layer != 1 || bitrateIdx == 0 || bitrateIdx == 15 || srIdx == 3) {
        pos += 1
        continue
      }
      val bitrateKbps = if (versionId == 3) MPEG1_L3_BITRATES[bitrateIdx] else MPEG2_L3_BITRATES[bitrateIdx]
      val sampleRate = when (versionId) {
        3 -> MPEG1_RATES[srIdx]
        2 -> MPEG2_RATES[srIdx]
        else -> MPEG25_RATES[srIdx]
      }
      val frameSize = ((if (versionId == 3) 144_000 else 72_000) * bitrateKbps) / sampleRate + padding
      if (frameSize < 4) {
        pos += 1
        continue
      }
      if (pos + frameSize > buf.size) break
      val channels = if (chMode == 3) 1 else 2
      frames.add(MpegFrame(buf.copyOfRange(pos, pos + frameSize), sampleRate, channels))
      pos += frameSize
    }
    carry = if (pos < buf.size) buf.copyOfRange(pos, buf.size) else ByteArray(0)
    return frames
  }

  private fun resampleMono16k(input: ByteArray, rate: Int, ch: Int): ByteArray {
    if (rate == targetSampleRate && ch == 1) return input
    val channels = maxOf(1, ch)
    val srcN = input.size / (2 * channels)
    if (srcN == 0) return ByteArray(0)
    val dstN = ((srcN.toLong() * targetSampleRate) / maxOf(1, rate)).toInt().coerceAtLeast(1)
    val out = ByteArray(dstN * 2)
    val buf = ByteBuffer.wrap(input).order(ByteOrder.LITTLE_ENDIAN)
    for (i in 0 until dstN) {
      val sIdx = ((i.toLong() * srcN) / dstN).toInt().coerceIn(0, srcN - 1)
      var acc = 0
      for (c in 0 until channels) acc += buf.getShort((sIdx * channels + c) * 2).toInt()
      val mono = (acc / channels).coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt())
      out[i * 2] = (mono and 0xFF).toByte()
      out[i * 2 + 1] = ((mono shr 8) and 0xFF).toByte()
    }
    return out
  }
}

class T3HubVoiceModule : Module() {
  private companion object {
    const val SAMPLE_RATE = 16_000
    const val FRAME_MS = 20
    const val FRAME_BYTES = 640
    const val PRE_ROLL_MAX = 10
    const val MAX_BATCH = 4
  }

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  // Strict lock hierarchy: lock -> playoutLock, decodeLock -> playoutLock (playoutLock is leaf; lock and decodeLock never nest).
  private val lock = Any()
  private val decodeLock = Any()
  private val playoutLock = Any()
  private val playoutExec = Executors.newSingleThreadExecutor()
  private val mp3Decoder = StreamingMp3Decoder(SAMPLE_RATE)
  private var decoderEpoch = -1L

  private var audioRecord: AudioRecord? = null
  private var audioTrack: AudioTrack? = null
  private var aec: AcousticEchoCanceler? = null
  private var ns: NoiseSuppressor? = null
  private var captureJob: Job? = null

  // Guarded exclusively by playoutLock so AudioTrack.write and pause/flush never race.
  private var activeTrack: AudioTrack? = null
  private var playoutEpoch = 0L
  private var trackGen = 0
  private var writtenFrames = 0L
  private var headBaseFrames = 0L

  private var focusRequest: AudioFocusRequest? = null
  private var focusListener: AudioManager.OnAudioFocusChangeListener? = null
  private var routeReceiver: BroadcastReceiver? = null
  private var commListener: Any? = null
  private var previousMode: Int? = null
  private var scoStarted = false

  private var config = VoiceConfig.from(emptyMap())
  private var phase = SessionPhase.IDLE
  private var capture: CaptureState = CaptureState.Listening
  private var playout: PlayoutState = PlayoutState.Quiet
  private var lastRouteWasPrivate = false
  private var lastRouteWasHeadset = false
  private var activeGen = 0
  private val cancelledGens = mutableSetOf<Int>()
  private var pendingChunks = 0
  private var playedMs = 0

  private val preRoll = ArrayDeque<ByteArray>()
  private val pendingBatch = mutableListOf<ByteArray>()
  private var utteranceCounter = 0
  private var frameSeq = 0

  @Volatile private var media: HubMedia? = null

  private fun routeEvent(name: String, payload: Map<String, Any>) {
    val transport = media
    if (transport != null && name != "routeChange") transport.consume(name, payload)
    else sendEvent(name, payload)
  }

  override fun definition() = ModuleDefinition {
    Name("T3HubVoice")
    Events("media", "captureFrame", "utterance", "bargeIn", "playoutDrained", "routeChange", "suspended", "error")

    Function("canLock") { isForeground() && HubCallService.available(reactContext()) }
    Function("openMedia") { id: String, url: String, labels: Map<String, String>, _: String, proofKey: Map<String, String> ->
      media?.command("close")
      val transport = HubMedia(id, url, labels, reactContext().applicationContext,
        audioIO = HubAudioIO(
          signContinuation = { token -> reconnectProof(proofKey, token) },
          foreground = ::isForeground,
          mute = { value -> synchronized(lock) { applyMuteLocked(value) } },
          cancel = { gen -> synchronized(lock) { cancelPlayoutLocked(gen) } },
          play = { gen, seq, data -> enqueuePlayoutChunk(gen, seq, "mp3", data) },
          stop = { if (media?.id == id) stopSession() },
        ),
        report = { type, data -> sendEvent("media", mapOf("id" to id, "type" to type, "data" to data)) })
      media = transport
      transport.start()
    }
    Function("mediaCommand") { id: String, command: String ->
      media?.takeIf { it.id == id }?.let {
        it.command(command)
        if (command == "close") media = null
      }
    }
    OnActivityEntersForeground { media?.visibility(true) }
    OnActivityEntersBackground { media?.visibility(false) }

    Function("getCapabilities") {
      mapOf(
        "available" to true,
        "platform" to "android",
        "voiceProcessing" to (AcousticEchoCanceler.isAvailable() || NoiseSuppressor.isAvailable()),
        "hardwareAec" to AcousticEchoCanceler.isAvailable(),
        "hardwareNs" to NoiseSuppressor.isAvailable(),
        "bluetoothHfp" to true,
        "bluetoothBle" to (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S)
      )
    }
    AsyncFunction("start").Coroutine { raw: Map<String, Any?> ->
      withContext(Dispatchers.IO) { startSession(VoiceConfig.from(raw)) }
    }
    AsyncFunction("stop").Coroutine { -> withContext(Dispatchers.IO) { stopSession() } }
    AsyncFunction("setMuted").Coroutine { muted: Boolean -> synchronized(lock) { applyMuteLocked(muted) } }
    AsyncFunction("enqueuePlayout").Coroutine { gen: Int, seq: Int, format: String, data: ByteArray ->
      withContext(Dispatchers.IO) { enqueuePlayoutChunk(gen, seq, format, data) }
    }
    AsyncFunction("cancelPlayout").Coroutine { gen: Int -> synchronized(lock) { cancelPlayoutLocked(gen) } }
    AsyncFunction("getRouteInfo").Coroutine { -> currentRouteInfo(audioManager()).toMap() }
    OnDestroy { media?.command("close"); stopSession(); playoutExec.shutdownNow(); scope.cancel() }
  }

  private fun reactContext(): Context = requireNotNull(appContext.reactContext) { "React context unavailable." }
  private fun audioManager(): AudioManager = reactContext().getSystemService(Context.AUDIO_SERVICE) as AudioManager

  private fun isForeground(): Boolean {
    val info = ActivityManager.RunningAppProcessInfo()
    ActivityManager.getMyMemoryState(info)
    if (info.importance != ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND) return false
    val activity = appContext.currentActivity ?: return false
    return activity.hasWindowFocus() && activity.getSystemService(KeyguardManager::class.java)?.isDeviceLocked == false
  }

  private fun startSession(nextConfig: VoiceConfig): Map<String, Any> {
    check(isForeground()) { "Cannot start duplex microphone unless app is active in the foreground." }
    stopSession()
    val context = reactContext()
    val manager = audioManager()
    try {
      synchronized(lock) {
        config = nextConfig
        phase = SessionPhase.STARTING
        capture = CaptureState.Listening
        playout = PlayoutState.Quiet
        lastRouteWasPrivate = false
        lastRouteWasHeadset = false
        activeGen = 0
        cancelledGens.clear()
        pendingChunks = 0
        playedMs = 0
        preRoll.clear()
        pendingBatch.clear()
        frameSeq = 0
      }
      requestFocus(manager)
      previousMode = manager.mode
      manager.mode = AudioManager.MODE_IN_COMMUNICATION
      configureRoute(manager, nextConfig)
      val configuredRoute = currentRouteInfo(manager)
      synchronized(lock) {
        if (phase == SessionPhase.STARTING) {
          lastRouteWasPrivate = configuredRoute.isPrivateRoute
          lastRouteWasHeadset = configuredRoute.isPrivateHeadsetRoute
        }
      }
      registerRouteObservers(context, manager)

      // Assign every native resource immediately upon creation so stopSession() cleans up on any failure.
      val recBuf = maxOf(FRAME_BYTES * 8, AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT))
      val record = AudioRecord.Builder()
        .setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION)
        .setAudioFormat(AudioFormat.Builder().setSampleRate(SAMPLE_RATE).setChannelMask(AudioFormat.CHANNEL_IN_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
        .setBufferSizeInBytes(recBuf)
        .build()
      synchronized(lock) { audioRecord = record }
      check(record.state == AudioRecord.STATE_INITIALIZED) { "AudioRecord failed to initialize." }

      val nextAec = if (AcousticEchoCanceler.isAvailable()) AcousticEchoCanceler.create(record.audioSessionId)?.apply { enabled = true } else null
      synchronized(lock) { aec = nextAec }
      val nextNs = if (NoiseSuppressor.isAvailable()) NoiseSuppressor.create(record.audioSessionId)?.apply { enabled = true } else null
      synchronized(lock) { ns = nextNs }

      val playBuf = maxOf(FRAME_BYTES * 8, AudioTrack.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT))
      val track = AudioTrack.Builder()
        .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
        .setAudioFormat(AudioFormat.Builder().setSampleRate(SAMPLE_RATE).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
        .setTransferMode(AudioTrack.MODE_STREAM)
        .setBufferSizeInBytes(playBuf)
        .setSessionId(record.audioSessionId)
        .build()
      synchronized(lock) {
        audioTrack = track
        synchronized(playoutLock) {
          activeTrack = track
          playoutEpoch += 1
          trackGen = 0
          writtenFrames = 0L
          headBaseFrames = 0L
        }
      }
      check(track.state == AudioTrack.STATE_INITIALIZED) { "AudioTrack failed to initialize." }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        runCatching { track.setStartThresholdInFrames(1) }
      }

      val initialRoute = currentRouteInfo(manager)
      synchronized(lock) {
        check(audioRecord === record && audioTrack === track) { "Session was stopped during startup." }
        if (phase == SessionPhase.STARTING) {
          phase = SessionPhase.LIVE
          lastRouteWasPrivate = initialRoute.isPrivateRoute
          lastRouteWasHeadset = initialRoute.isPrivateHeadsetRoute
          synchronized(playoutLock) {
            track.setVolume(1.0f)
            track.play()
            headBaseFrames = readHeadFramesLocked(track)
          }
          check(isForeground()) { "Foreground lost during audio setup." }
          record.startRecording()
          captureJob = scope.launch { captureLoop(record) }
        }
      }
    } catch (error: Throwable) {
      stopSession()
      throw error
    }
    return currentRouteInfo(manager).toMap()
  }

  private fun stopSession() {
    val context = appContext.reactContext
    val manager = context?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
    val rec: AudioRecord?
    val trk: AudioTrack?
    val aecRef: AcousticEchoCanceler?
    val nsRef: NoiseSuppressor?
    val job: Job?
    val stoppedEpoch: Long
    synchronized(lock) {
      (capture as? CaptureState.Utterance)?.let { u ->
        routeEvent("utterance", mapOf("utteranceId" to u.id, "reason" to "stopped", "durationMs" to u.durationMs))
      }
      phase = SessionPhase.IDLE
      capture = CaptureState.Listening
      playout = PlayoutState.Quiet
      lastRouteWasPrivate = false
      lastRouteWasHeadset = false
      pendingChunks = 0
      playedMs = 0
      preRoll.clear()
      pendingBatch.clear()
      job = captureJob
      captureJob = null
      rec = audioRecord
      audioRecord = null
      trk = audioTrack
      audioTrack = null
      aecRef = aec
      aec = null
      nsRef = ns
      ns = null
      stoppedEpoch = synchronized(playoutLock) {
        playoutEpoch += 1
        trackGen = 0
        writtenFrames = 0L
        headBaseFrames = 0L
        activeTrack = null
        playoutEpoch
      }
    }
    job?.cancel()
    runCatching { rec?.stop() }
    runCatching { rec?.release() }
    runCatching { aecRef?.release() }
    runCatching { nsRef?.release() }
    synchronized(playoutLock) {
      runCatching { trk?.pause(); trk?.flush(); trk?.stop(); trk?.release() }
    }
    synchronized(decodeLock) {
      if (decoderEpoch < stoppedEpoch) {
        mp3Decoder.reset()
        decoderEpoch = -1L
      }
    }
    if (context != null && manager != null) {
      unregisterRouteObservers(context, manager)
      teardownRoute(manager)
      abandonFocus(manager)
    }
  }

  private fun requestFocus(manager: AudioManager) {
    val listener = AudioManager.OnAudioFocusChangeListener { change ->
      if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK) {
        synchronized(lock) { if (phase != SessionPhase.IDLE) suspendLocked("interruption", "audioFocusLoss:$change", null) }
      }
    }
    focusListener = listener
    val result = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
        .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
        .setOnAudioFocusChangeListener(listener)
        .build()
      focusRequest = req
      manager.requestAudioFocus(req)
    } else {
      @Suppress("DEPRECATION")
      manager.requestAudioFocus(listener, AudioManager.STREAM_VOICE_CALL, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
    }
    if (result != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
      abandonFocus(manager)
      error("Audio focus request denied ($result).")
    }
  }

  private fun abandonFocus(manager: AudioManager) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      focusRequest?.let { manager.abandonAudioFocusRequest(it) }
      focusRequest = null
    } else {
      @Suppress("DEPRECATION")
      focusListener?.let { manager.abandonAudioFocus(it) }
    }
    focusListener = null
  }

  private fun configureRoute(manager: AudioManager, cfg: VoiceConfig) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      val devices = manager.availableCommunicationDevices
      val target = devices.firstOrNull { cfg.allowBluetoothHfp && (it.type == AudioDeviceInfo.TYPE_BLE_HEADSET || it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) }
        ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET || it.type == AudioDeviceInfo.TYPE_USB_HEADSET }
        ?: devices.firstOrNull { it.type == if (cfg.preferSpeaker) AudioDeviceInfo.TYPE_BUILTIN_SPEAKER else AudioDeviceInfo.TYPE_BUILTIN_EARPIECE }
      if (target != null) manager.setCommunicationDevice(target)
    } else {
      @Suppress("DEPRECATION")
      if (cfg.allowBluetoothHfp && manager.isBluetoothScoAvailableOffCall) {
        manager.startBluetoothSco()
        manager.isBluetoothScoOn = true
        scoStarted = true
      } else {
        manager.isSpeakerphoneOn = cfg.preferSpeaker
      }
    }
  }

  private fun teardownRoute(manager: AudioManager) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      runCatching { manager.clearCommunicationDevice() }
    } else if (scoStarted) {
      @Suppress("DEPRECATION")
      runCatching { manager.isBluetoothScoOn = false; manager.stopBluetoothSco() }
      scoStarted = false
    }
    previousMode?.let { if (manager.mode == AudioManager.MODE_IN_COMMUNICATION) manager.mode = it }
    previousMode = null
  }

  private fun registerRouteObservers(context: Context, manager: AudioManager) {
    val receiver = object : BroadcastReceiver() {
      override fun onReceive(ctx: Context?, intent: Intent?) {
        val action = intent?.action ?: return
        val route = currentRouteInfo(manager)
        synchronized(lock) {
          if (phase == SessionPhase.IDLE) return
          if (action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) {
            lastRouteWasPrivate = route.isPrivateRoute
            lastRouteWasHeadset = route.isPrivateHeadsetRoute
            routeEvent("routeChange", route.toMap())
            suspendLocked("route", "audioBecomingNoisy", route.toMap())
            return
          }
          val scoLost = action == AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED &&
            intent.getIntExtra(AudioManager.EXTRA_SCO_AUDIO_STATE, -1) == AudioManager.SCO_AUDIO_STATE_DISCONNECTED
          val headsetUnplugged = action == Intent.ACTION_HEADSET_PLUG && intent.getIntExtra("state", -1) == 0
          if (scoLost || headsetUnplugged) {
            handleRouteTransitionLocked(route, deviceLost = false)
          }
        }
      }
    }
    routeReceiver = receiver
    val filter = IntentFilter().apply {
      addAction(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
      addAction(AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED)
      addAction(Intent.ACTION_HEADSET_PLUG)
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      context.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
    } else {
      context.registerReceiver(receiver, filter)
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      val listener = AudioManager.OnCommunicationDeviceChangedListener { device ->
        val route = currentRouteInfo(manager, device)
        synchronized(lock) {
          if (phase == SessionPhase.IDLE) return@OnCommunicationDeviceChangedListener
          handleRouteTransitionLocked(route, deviceLost = device == null)
        }
      }
      commListener = listener
      manager.addOnCommunicationDeviceChangedListener(context.mainExecutor, listener)
    }
  }

  private fun handleRouteTransitionLocked(route: RouteInfo, deviceLost: Boolean) {
    routeEvent("routeChange", route.toMap())
    val lostHeadset = lastRouteWasHeadset && !route.isPrivateHeadsetRoute
    val lostPrivate = lastRouteWasPrivate && !route.isPrivateRoute
    lastRouteWasHeadset = route.isPrivateHeadsetRoute
    lastRouteWasPrivate = route.isPrivateRoute
    // Suspend immediately on headset -> speaker/earpiece or private -> non-private transition so speech never leaks.
    if (deviceLost || lostHeadset || lostPrivate) {
      val detail = when {
        deviceLost -> "communicationDeviceLost"
        lostHeadset -> "headsetRemoved"
        else -> "privateRouteLost"
      }
      suspendLocked("route", detail, route.toMap())
    }
  }

  private fun unregisterRouteObservers(context: Context, manager: AudioManager) {
    routeReceiver?.let { runCatching { context.unregisterReceiver(it) } }
    routeReceiver = null
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      (commListener as? AudioManager.OnCommunicationDeviceChangedListener)?.let { runCatching { manager.removeOnCommunicationDeviceChangedListener(it) } }
      commListener = null
    }
  }

  private fun suspendLocked(reason: String, detail: String, route: Map<String, Any>?) {
    phase = SessionPhase.SUSPENDED
    flushPlayoutLocked()
    // Stop microphone capture immediately while suspended so zero audio is recorded.
    runCatching { audioRecord?.stop() }
    captureJob?.cancel()
    captureJob = null
    preRoll.clear()
    pendingBatch.clear()
    (capture as? CaptureState.Utterance)?.let { u ->
      routeEvent("utterance", mapOf("utteranceId" to u.id, "reason" to "suspended", "durationMs" to u.durationMs))
      capture = CaptureState.Listening
    }
    val payload = mutableMapOf<String, Any>("reason" to reason, "detail" to detail)
    if (route != null) payload["route"] = route
    routeEvent("suspended", payload)
  }

  private fun applyMuteLocked(nextMuted: Boolean) {
    preRoll.clear()
    pendingBatch.clear()
    if (nextMuted) {
      (capture as? CaptureState.Utterance)?.let { u ->
        routeEvent("utterance", mapOf("utteranceId" to u.id, "reason" to "muted", "durationMs" to u.durationMs))
      }
      (playout as? PlayoutState.Ducked)?.let { d ->
        playout = PlayoutState.Playing(d.gen)
        synchronized(playoutLock) { activeTrack?.setVolume(1.0f) }
        routeEvent("bargeIn", mapOf("kind" to "restored", "generation" to d.gen, "cutoffLatencyMs" to 0))
      }
      capture = CaptureState.Muted
    } else if (capture is CaptureState.Muted) {
      capture = CaptureState.Listening
    }
  }

  private fun enqueuePlayoutChunk(gen: Int, seq: Int, format: String, data: ByteArray): Boolean {
    if (seq < 0 || data.isEmpty()) return false
    // Validate & reset prior generation before decoding so rejected chunks never corrupt streaming MP3 state.
    val epoch = synchronized(lock) {
      if (phase != SessionPhase.LIVE || gen <= 0 || gen < activeGen || cancelledGens.contains(gen)) return false
      val t = audioTrack ?: return false
      if (gen > activeGen) {
        flushPlayoutLocked()
        activeGen = gen
        playedMs = 0
      }
      synchronized(playoutLock) {
        if (trackGen != gen) {
          trackGen = gen
          writtenFrames = 0L
          headBaseFrames = readHeadFramesLocked(t)
        }
        playoutEpoch
      }
    }

    val pcm16 = if (format == "mp3") {
      synchronized(decodeLock) {
        val stillValid = synchronized(playoutLock) { playoutEpoch == epoch && trackGen == gen }
        if (!stillValid) return false
        if (decoderEpoch != epoch) {
          mp3Decoder.reset()
          decoderEpoch = epoch
        }
        mp3Decoder.decode(data)
      }
    } else {
      data
    }
    if (pcm16.size < 2) {
      // Streaming MP3 chunk buffered partial MPEG frame bytes; accepted without scheduling an empty write.
      return true
    }

    val committed = synchronized(lock) {
      if (phase != SessionPhase.LIVE || activeGen != gen || cancelledGens.contains(gen)) return false
      val stillSameEpoch = synchronized(playoutLock) { playoutEpoch == epoch && trackGen == gen }
      if (!stillSameEpoch) return false
      if (playout is PlayoutState.Quiet) {
        playout = PlayoutState.Playing(gen)
        synchronized(playoutLock) {
          activeTrack?.let { t ->
            runCatching {
              t.setVolume(1.0f)
              if (t.playState != AudioTrack.PLAYSTATE_PLAYING) t.play()
            }
          }
        }
      }
      pendingChunks += 1
      true
    }
    if (!committed) return false

    playoutExec.execute {
      writeAndDrainPlayoutChunk(gen, seq, epoch, pcm16)
    }
    return true
  }

  private fun writeAndDrainPlayoutChunk(gen: Int, seq: Int, epoch: Long, pcm16: ByteArray) {
    var offset = 0
    val totalBytes = pcm16.size and 1.inv()
    var writeFailed = false

    while (offset < totalBytes) {
      val written = synchronized(playoutLock) {
        val t = activeTrack ?: return@synchronized Int.MIN_VALUE
        if (playoutEpoch != epoch || trackGen != gen) return@synchronized Int.MIN_VALUE
        val n = runCatching {
          t.write(pcm16, offset, totalBytes - offset, AudioTrack.WRITE_NON_BLOCKING)
        }.getOrDefault(-1)
        if (n > 0) {
          writtenFrames += (n / 2).toLong()
        }
        n
      }
      if (written == Int.MIN_VALUE) return
      if (written > 0) {
        offset += written
      } else if (written == 0) {
        try {
          Thread.sleep(5)
        } catch (_: InterruptedException) {
          return
        }
      } else {
        writeFailed = true
        break
      }
    }

    if (writeFailed) {
      synchronized(lock) {
        if (activeGen != gen || cancelledGens.contains(gen)) return
        val stillSameEpoch = synchronized(playoutLock) { playoutEpoch == epoch && trackGen == gen }
        if (!stillSameEpoch) return
        val heardMs = synchronized(playoutLock) { heardMsUnderPlayoutLock() }
        flushPlayoutLocked()
        playedMs = heardMs
        routeEvent("error", mapOf("code" to "PLAYOUT_WRITE_ERROR", "message" to "AudioTrack.write failed for generation $gen."))
      }
      return
    }

    val shouldDrain = synchronized(lock) {
      if (activeGen != gen || cancelledGens.contains(gen)) return
      val stillSameEpoch = synchronized(playoutLock) { playoutEpoch == epoch && trackGen == gen }
      if (!stillSameEpoch) return
      pendingChunks = (pendingChunks - 1).coerceAtLeast(0)
      pendingChunks == 0
    }
    if (!shouldDrain) return

    // Wait for playbackHeadPosition to reflect heard audio before declaring playout drained.
    val drainStart = SystemClock.elapsedRealtime()
    val initialRemainingMs = synchronized(playoutLock) {
      val t = activeTrack ?: return@synchronized -1L
      if (playoutEpoch != epoch || trackGen != gen) return@synchronized -1L
      val heard = (readHeadFramesLocked(t) - headBaseFrames).coerceIn(0L, writtenFrames)
      ((writtenFrames - heard) * 1000L) / SAMPLE_RATE
    }
    if (initialRemainingMs < 0L) return
    val maxWaitMs = (initialRemainingMs + 500L).coerceIn(500L, 60_000L)

    while (true) {
      val remainingFrames = synchronized(lock) {
        if (activeGen != gen || cancelledGens.contains(gen) || pendingChunks > 0) return
        synchronized(playoutLock) {
          val t = activeTrack ?: return@synchronized -1L
          if (playoutEpoch != epoch || trackGen != gen) return@synchronized -1L
          val heard = (readHeadFramesLocked(t) - headBaseFrames).coerceIn(0L, writtenFrames)
          writtenFrames - heard
        }
      }
      if (remainingFrames < 0L) return
      if (remainingFrames == 0L || SystemClock.elapsedRealtime() - drainStart >= maxWaitMs) break
      try {
        Thread.sleep(10)
      } catch (_: InterruptedException) {
        return
      }
    }

    synchronized(lock) {
      if (activeGen != gen || cancelledGens.contains(gen) || pendingChunks > 0) return
      val result = synchronized(playoutLock) {
        val t = activeTrack ?: return@synchronized null
        if (playoutEpoch != epoch || trackGen != gen) return@synchronized null
        val heardFrames = (readHeadFramesLocked(t) - headBaseFrames).coerceIn(0L, writtenFrames)
        val remaining = writtenFrames - heardFrames
        val heardMs = ((heardFrames * 1000L) / SAMPLE_RATE).toInt()
        Pair(remaining, heardMs)
      } ?: return
      val (remaining, heardMs) = result
      if (remaining == 0L) {
        playedMs = heardMs
        playout = PlayoutState.Quiet
        routeEvent("playoutDrained", mapOf("generation" to gen, "seq" to seq, "playedMs" to heardMs))
      } else {
        flushPlayoutLocked()
        playedMs = heardMs
        routeEvent(
          "error",
          mapOf(
            "code" to "PLAYOUT_DRAIN_TIMEOUT",
            "message" to "AudioTrack drain timed out for generation $gen ($remaining frames remaining)."
          )
        )
      }
    }
  }

  private fun readHeadFramesLocked(track: AudioTrack): Long = track.playbackHeadPosition.toLong() and 0xFFFFFFFFL

  private fun heardMsUnderPlayoutLock(): Int {
    val t = activeTrack ?: return 0
    val heardFrames = (readHeadFramesLocked(t) - headBaseFrames).coerceIn(0L, writtenFrames)
    return ((heardFrames * 1000L) / SAMPLE_RATE).toInt()
  }

  private fun cancelPlayoutLocked(gen: Int): Int {
    cancelledGens.add(gen)
    val heard = if (activeGen <= gen) {
      synchronized(playoutLock) { if (trackGen == activeGen) heardMsUnderPlayoutLock() else playedMs }
    } else {
      0
    }
    if (activeGen <= gen) flushPlayoutLocked()
    return heard
  }

  private fun flushPlayoutLocked() {
    if (activeGen > 0) cancelledGens.add(activeGen)
    playout = PlayoutState.Quiet
    pendingChunks = 0
    playedMs = 0
    // Bump playoutEpoch & pause/flush AudioTrack immediately without waiting on decodeLock.
    // The streaming MP3 decoder lazily resets on next decode when decoderEpoch != playoutEpoch.
    synchronized(playoutLock) {
      playoutEpoch += 1
      trackGen = 0
      writtenFrames = 0L
      activeTrack?.let { t ->
        runCatching {
          t.pause()
          t.flush()
          t.setVolume(1.0f)
          if (phase == SessionPhase.LIVE) t.play()
          headBaseFrames = readHeadFramesLocked(t)
        }
      }
    }
  }

  private fun captureLoop(record: AudioRecord) {
    val frame = ByteArray(FRAME_BYTES)
    while (scope.isActive && synchronized(lock) { phase == SessionPhase.LIVE && audioRecord === record }) {
      val read = record.read(frame, 0, FRAME_BYTES, AudioRecord.READ_BLOCKING)
      if (synchronized(lock) { phase != SessionPhase.LIVE || audioRecord !== record }) break
      if (read < 0) {
        routeEvent("error", mapOf("code" to "CAPTURE_READ_ERROR", "message" to "AudioRecord.read: $read"))
        stopSession()
        break
      }
      if (read < FRAME_BYTES) continue
      val copy = frame.copyOf()
      synchronized(lock) { if (phase == SessionPhase.LIVE && capture !is CaptureState.Muted) processFrameLocked(copy) }
    }
  }

  private fun processFrameLocked(frame: ByteArray) {
    val rms = rmsDbfs(frame)
    val voiced = rms >= config.vadThresholdDbfs
    when (val p = playout) {
      is PlayoutState.Playing -> {
        pushPreRoll(frame)
        if (voiced) {
          playout = PlayoutState.Ducked(p.gen, FRAME_MS, SystemClock.elapsedRealtime())
          synchronized(playoutLock) { activeTrack?.setVolume(config.duckGain) }
          routeEvent("bargeIn", mapOf("kind" to "ducked", "generation" to p.gen, "cutoffLatencyMs" to 0))
        }
        return
      }
      is PlayoutState.Ducked -> {
        val elapsed = (SystemClock.elapsedRealtime() - p.startedMs).toInt().coerceAtLeast(0)
        if (!voiced) {
          pushPreRoll(frame)
          playout = PlayoutState.Playing(p.gen)
          synchronized(playoutLock) { activeTrack?.setVolume(1.0f) }
          routeEvent("bargeIn", mapOf("kind" to "restored", "generation" to p.gen, "cutoffLatencyMs" to elapsed))
          return
        }
        if (p.candidateMs + FRAME_MS < config.bargeInConfirmMs) {
          pushPreRoll(frame)
          playout = p.copy(candidateMs = p.candidateMs + FRAME_MS)
          return
        }
        flushPlayoutLocked()
        routeEvent("bargeIn", mapOf("kind" to "confirmed", "generation" to p.gen, "cutoffLatencyMs" to elapsed))
        startUtteranceLocked(frame)
        return
      }
      PlayoutState.Quiet -> Unit
    }

    when (val c = capture) {
      CaptureState.Muted -> return
      CaptureState.Listening -> if (voiced) startUtteranceLocked(frame) else pushPreRoll(frame)
      is CaptureState.Utterance -> {
        val nextDur = c.durationMs + FRAME_MS
        val nextQuiet = if (voiced) 0 else c.quietMs + FRAME_MS
        capture = c.copy(durationMs = nextDur, quietMs = nextQuiet)
        pendingBatch.add(frame)
        if (pendingBatch.size >= MAX_BATCH) flushBatchLocked(c.id, rms, false)
        if (nextDur >= config.maxUtteranceMs || nextQuiet >= config.endpointQuietMs) {
          flushBatchLocked(c.id, rms, false)
          routeEvent("utterance", mapOf("utteranceId" to c.id, "reason" to if (nextDur >= config.maxUtteranceMs) "cap" else "endpoint", "durationMs" to nextDur))
          capture = CaptureState.Listening
          preRoll.clear()
        }
      }
    }
  }

  private fun pushPreRoll(frame: ByteArray) {
    preRoll.addLast(frame)
    while (preRoll.size > PRE_ROLL_MAX) preRoll.removeFirst()
  }

  private fun startUtteranceLocked(first: ByteArray) {
    utteranceCounter += 1
    frameSeq = 0
    val id = "utt-$utteranceCounter"
    val drained = preRoll.toList()
    preRoll.clear()
    val dur = (drained.size + 1) * FRAME_MS
    capture = CaptureState.Utterance(id, dur, 0)
    routeEvent("utterance", mapOf("utteranceId" to id, "reason" to "started", "durationMs" to dur))
    for (i in drained.indices step MAX_BATCH) {
      val slice = drained.subList(i, minOf(drained.size, i + MAX_BATCH))
      val combined = concatBytes(slice)
      frameSeq += 1
      routeEvent("captureFrame", mapOf("utteranceId" to id, "seq" to frameSeq, "pcm16" to combined, "durationMs" to slice.size * FRAME_MS, "rmsDbfs" to rmsDbfs(combined), "isPreRoll" to true))
    }
    pendingBatch.clear()
    pendingBatch.add(first)
  }

  private fun flushBatchLocked(id: String, rms: Double, isPreRoll: Boolean) {
    if (pendingBatch.isEmpty()) return
    val combined = concatBytes(pendingBatch)
    val dur = pendingBatch.size * FRAME_MS
    pendingBatch.clear()
    frameSeq += 1
    routeEvent("captureFrame", mapOf("utteranceId" to id, "seq" to frameSeq, "pcm16" to combined, "durationMs" to dur, "rmsDbfs" to rms, "isPreRoll" to isPreRoll))
  }

  private fun currentRouteInfo(manager: AudioManager, deviceOverride: AudioDeviceInfo? = null): RouteInfo {
    val dev = deviceOverride ?: if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) manager.communicationDevice else null
    val vpActive = aec?.enabled == true
    return when (dev?.type) {
      AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> RouteInfo(
        dev.productName.toString(), dev.productName.toString(), "bluetoothHfp",
        isPrivateRoute = true, isPrivateHeadsetRoute = true, voiceProcessingActive = vpActive
      )
      AudioDeviceInfo.TYPE_BLE_HEADSET -> RouteInfo(
        dev.productName.toString(), dev.productName.toString(), "bluetoothBle",
        isPrivateRoute = true, isPrivateHeadsetRoute = true, voiceProcessingActive = vpActive
      )
      AudioDeviceInfo.TYPE_WIRED_HEADSET,
      AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
      AudioDeviceInfo.TYPE_USB_HEADSET,
      AudioDeviceInfo.TYPE_USB_DEVICE -> RouteInfo(
        dev.productName.toString(), dev.productName.toString(), "wiredHeadset",
        isPrivateRoute = true, isPrivateHeadsetRoute = true, voiceProcessingActive = vpActive
      )
      AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> RouteInfo(
        "Earpiece", "Earpiece", "earpiece",
        isPrivateRoute = true, isPrivateHeadsetRoute = false, voiceProcessingActive = vpActive
      )
      AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> RouteInfo(
        "Speaker", "Speaker", "speaker",
        isPrivateRoute = false, isPrivateHeadsetRoute = false, voiceProcessingActive = vpActive
      )
      else -> {
        @Suppress("DEPRECATION")
        when {
          manager.isBluetoothScoOn -> RouteInfo("Bluetooth SCO", "Bluetooth SCO", "bluetoothHfp", isPrivateRoute = true, isPrivateHeadsetRoute = true, voiceProcessingActive = vpActive)
          manager.isWiredHeadsetOn -> RouteInfo("Wired Headset", "Wired Headset", "wiredHeadset", isPrivateRoute = true, isPrivateHeadsetRoute = true, voiceProcessingActive = vpActive)
          manager.isSpeakerphoneOn -> RouteInfo("Speaker", "Speaker", "speaker", isPrivateRoute = false, isPrivateHeadsetRoute = false, voiceProcessingActive = vpActive)
          else -> RouteInfo("Earpiece", "Earpiece", "earpiece", isPrivateRoute = true, isPrivateHeadsetRoute = false, voiceProcessingActive = vpActive)
        }
      }
    }
  }

  private fun concatBytes(chunks: List<ByteArray>): ByteArray {
    val out = ByteArray(chunks.sumOf { it.size })
    var off = 0
    for (c in chunks) {
      c.copyInto(out, off)
      off += c.size
    }
    return out
  }

  private fun rmsDbfs(frame: ByteArray): Double {
    val n = frame.size / 2
    if (n == 0) return -160.0
    var sumSq = 0.0
    for (i in 0 until n) {
      val s = ((frame[i * 2].toInt() and 0xFF) or (frame[i * 2 + 1].toInt() shl 8)).toShort().toDouble() / 32_768.0
      sumSq += s * s
    }
    val rms = sqrt(sumSq / n)
    return if (rms <= 1e-8) -160.0 else 20.0 * log10(rms)
  }
}
