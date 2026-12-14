package expo.modules.t3hubvoice

import android.app.ActivityManager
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
import android.media.MediaExtractor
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
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID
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

private enum class SessionPhase { IDLE, LIVE, SUSPENDED }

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

class T3HubVoiceModule : Module() {
  private companion object {
    const val SAMPLE_RATE = 16_000
    const val FRAME_MS = 20
    const val FRAME_BYTES = 640
    const val PRE_ROLL_MAX = 10
    const val MAX_BATCH = 4
  }

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val lock = Any()
  private val playoutExec = Executors.newSingleThreadExecutor()

  private var audioRecord: AudioRecord? = null
  private var audioTrack: AudioTrack? = null
  private var aec: AcousticEchoCanceler? = null
  private var ns: NoiseSuppressor? = null
  private var captureJob: Job? = null

  private var focusRequest: AudioFocusRequest? = null
  private var focusListener: AudioManager.OnAudioFocusChangeListener? = null
  private var noisyReceiver: BroadcastReceiver? = null
  private var commListener: Any? = null
  private var previousMode: Int? = null
  private var scoStarted = false

  private var config = VoiceConfig.from(emptyMap())
  private var phase = SessionPhase.IDLE
  private var capture: CaptureState = CaptureState.Listening
  private var playout: PlayoutState = PlayoutState.Quiet
  private var activeGen = 0
  private val cancelledGens = mutableSetOf<Int>()
  private var pendingChunks = 0
  private var playedMs = 0

  private val preRoll = ArrayDeque<ByteArray>()
  private val pendingBatch = mutableListOf<ByteArray>()
  private var utteranceCounter = 0
  private var frameSeq = 0

  override fun definition() = ModuleDefinition {
    Name("T3HubVoice")
    Events("captureFrame", "utterance", "bargeIn", "playoutDrained", "routeChange", "suspended", "error")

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
    AsyncFunction("stop").Coroutine { withContext(Dispatchers.IO) { stopSession() } }
    AsyncFunction("setMuted").Coroutine { muted: Boolean -> synchronized(lock) { applyMuteLocked(muted) } }
    AsyncFunction("enqueuePlayout").Coroutine { gen: Int, seq: Int, format: String, data: ByteArray ->
      withContext(Dispatchers.IO) { enqueuePlayoutChunk(gen, seq, format, data) }
    }
    AsyncFunction("cancelPlayout").Coroutine { gen: Int -> synchronized(lock) { cancelPlayoutLocked(gen) } }
    AsyncFunction("getRouteInfo").Coroutine { currentRouteInfo(audioManager()) }
    OnDestroy { stopSession(); playoutExec.shutdownNow(); scope.cancel() }
  }

  private fun reactContext(): Context = requireNotNull(appContext.reactContext) { "React context unavailable." }
  private fun audioManager(): AudioManager = reactContext().getSystemService(Context.AUDIO_SERVICE) as AudioManager

  private fun isForeground(): Boolean {
    val info = ActivityManager.RunningAppProcessInfo()
    ActivityManager.getMyMemoryState(info)
    return info.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND ||
      info.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_VISIBLE
  }

  private fun startSession(nextConfig: VoiceConfig): Map<String, Any> {
    check(isForeground()) { "Cannot start duplex microphone from the background." }
    stopSession()
    val context = reactContext()
    val manager = audioManager()
    try {
      requestFocus(manager)
      previousMode = manager.mode
      manager.mode = AudioManager.MODE_IN_COMMUNICATION
      configureRoute(manager, nextConfig)
      registerRouteObservers(context, manager)

      val recBuf = maxOf(FRAME_BYTES * 8, AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT))
      val record = AudioRecord.Builder()
        .setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION)
        .setAudioFormat(AudioFormat.Builder().setSampleRate(SAMPLE_RATE).setChannelMask(AudioFormat.CHANNEL_IN_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
        .setBufferSizeInBytes(recBuf)
        .build()
      check(record.state == AudioRecord.STATE_INITIALIZED) { "AudioRecord failed to initialize." }

      val nextAec = if (AcousticEchoCanceler.isAvailable()) AcousticEchoCanceler.create(record.audioSessionId)?.apply { enabled = true } else null
      val nextNs = if (NoiseSuppressor.isAvailable()) NoiseSuppressor.create(record.audioSessionId)?.apply { enabled = true } else null

      val playBuf = maxOf(FRAME_BYTES * 8, AudioTrack.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT))
      val track = AudioTrack.Builder()
        .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
        .setAudioFormat(AudioFormat.Builder().setSampleRate(SAMPLE_RATE).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
        .setTransferMode(AudioTrack.MODE_STREAM)
        .setBufferSizeInBytes(playBuf)
        .setSessionId(record.audioSessionId)
        .build()
      check(track.state == AudioTrack.STATE_INITIALIZED) { "AudioTrack failed to initialize." }

      synchronized(lock) {
        config = nextConfig; audioRecord = record; audioTrack = track; aec = nextAec; ns = nextNs
        phase = SessionPhase.LIVE; capture = CaptureState.Listening; playout = PlayoutState.Quiet
        activeGen = 0; cancelledGens.clear(); pendingChunks = 0; playedMs = 0
        preRoll.clear(); pendingBatch.clear(); frameSeq = 0
      }

      track.setVolume(1.0f); track.play(); record.startRecording()
      captureJob = scope.launch { captureLoop(record) }
    } catch (error: Throwable) {
      stopSession()
      throw error
    }
    return currentRouteInfo(manager)
  }

  private fun stopSession() {
    val context = appContext.reactContext
    val manager = context?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
    val rec: AudioRecord?; val trk: AudioTrack?; val aecRef: AcousticEchoCanceler?; val nsRef: NoiseSuppressor?; val job: Job?
    synchronized(lock) {
      (capture as? CaptureState.Utterance)?.let { u ->
        sendEvent("utterance", mapOf("utteranceId" to u.id, "reason" to "stopped", "durationMs" to u.durationMs))
      }
      phase = SessionPhase.IDLE; capture = CaptureState.Listening; playout = PlayoutState.Quiet; pendingChunks = 0
      preRoll.clear(); pendingBatch.clear()
      job = captureJob; captureJob = null
      rec = audioRecord; audioRecord = null; trk = audioTrack; audioTrack = null
      aecRef = aec; aec = null; nsRef = ns; ns = null
    }
    job?.cancel()
    runCatching { rec?.stop() }; runCatching { rec?.release() }
    runCatching { aecRef?.release() }; runCatching { nsRef?.release() }
    runCatching { trk?.pause(); trk?.flush(); trk?.stop(); trk?.release() }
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
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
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
  }

  private fun abandonFocus(manager: AudioManager) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      focusRequest?.let { manager.abandonAudioFocusRequest(it) }; focusRequest = null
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
        manager.startBluetoothSco(); manager.isBluetoothScoOn = true; scoStarted = true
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
        if (intent?.action != AudioManager.ACTION_AUDIO_BECOMING_NOISY) return
        val route = currentRouteInfo(manager)
        synchronized(lock) {
          if (phase != SessionPhase.IDLE) { sendEvent("routeChange", route); suspendLocked("route", "audioBecomingNoisy", route) }
        }
      }
    }
    noisyReceiver = receiver
    context.registerReceiver(receiver, IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY))
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      val listener = AudioManager.OnCommunicationDeviceChangedListener { device ->
        val route = currentRouteInfo(manager)
        synchronized(lock) {
          if (phase == SessionPhase.IDLE) return@OnCommunicationDeviceChangedListener
          sendEvent("routeChange", route)
          if (device == null) suspendLocked("route", "communicationDeviceLost", route)
        }
      }
      commListener = listener
      manager.addOnCommunicationDeviceChangedListener(context.mainExecutor, listener)
    }
  }

  private fun unregisterRouteObservers(context: Context, manager: AudioManager) {
    noisyReceiver?.let { runCatching { context.unregisterReceiver(it) } }; noisyReceiver = null
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      (commListener as? AudioManager.OnCommunicationDeviceChangedListener)?.let { runCatching { manager.removeOnCommunicationDeviceChangedListener(it) } }
      commListener = null
    }
  }

  private fun suspendLocked(reason: String, detail: String, route: Map<String, Any>?) {
    phase = SessionPhase.SUSPENDED
    flushPlayoutLocked()
    preRoll.clear(); pendingBatch.clear()
    (capture as? CaptureState.Utterance)?.let { u ->
      sendEvent("utterance", mapOf("utteranceId" to u.id, "reason" to "suspended", "durationMs" to u.durationMs))
      capture = CaptureState.Listening
    }
    val payload = mutableMapOf<String, Any>("reason" to reason, "detail" to detail)
    if (route != null) payload["route"] = route
    sendEvent("suspended", payload)
  }

  private fun applyMuteLocked(nextMuted: Boolean) {
    preRoll.clear(); pendingBatch.clear()
    if (nextMuted) {
      (capture as? CaptureState.Utterance)?.let { u ->
        sendEvent("utterance", mapOf("utteranceId" to u.id, "reason" to "muted", "durationMs" to u.durationMs))
      }
      (playout as? PlayoutState.Ducked)?.let { d ->
        playout = PlayoutState.Playing(d.gen); audioTrack?.setVolume(1.0f)
        sendEvent("bargeIn", mapOf("kind" to "restored", "generation" to d.gen, "cutoffLatencyMs" to 0))
      }
      capture = CaptureState.Muted
    } else if (capture is CaptureState.Muted) {
      capture = CaptureState.Listening
    }
  }

  private fun enqueuePlayoutChunk(gen: Int, seq: Int, format: String, data: ByteArray): Boolean {
    if (seq < 0 || data.isEmpty()) return false
    val pcm16 = if (format == "mp3") decodeMp3ToPcm16(data) else data
    val chunkMs = (pcm16.size / 2) * 1000 / SAMPLE_RATE
    val track = synchronized(lock) {
      if (phase != SessionPhase.LIVE || gen <= 0 || gen < activeGen || cancelledGens.contains(gen)) return false
      val t = audioTrack ?: return false
      if (gen > activeGen) { activeGen = gen; playedMs = 0 }
      if (playout is PlayoutState.Quiet) { playout = PlayoutState.Playing(gen); t.setVolume(1.0f) }
      pendingChunks += 1
      t
    }
    playoutExec.execute {
      if (synchronized(lock) { phase != SessionPhase.LIVE || activeGen != gen || cancelledGens.contains(gen) }) return@execute
      runCatching { track.write(pcm16, 0, pcm16.size, AudioTrack.WRITE_BLOCKING) }
      synchronized(lock) {
        if (activeGen == gen && !cancelledGens.contains(gen)) {
          playedMs += chunkMs
          pendingChunks = (pendingChunks - 1).coerceAtLeast(0)
          if (pendingChunks == 0) {
            playout = PlayoutState.Quiet
            sendEvent("playoutDrained", mapOf("generation" to gen, "playedMs" to playedMs))
          }
        }
      }
    }
    return true
  }

  private fun cancelPlayoutLocked(gen: Int): Int {
    cancelledGens.add(gen)
    val heard = if (activeGen <= gen) playedMs else 0
    if (activeGen <= gen) flushPlayoutLocked()
    return heard
  }

  private fun flushPlayoutLocked() {
    if (activeGen > 0) cancelledGens.add(activeGen)
    playout = PlayoutState.Quiet; pendingChunks = 0
    audioTrack?.let { t -> runCatching { t.pause(); t.flush(); t.setVolume(1.0f); if (phase == SessionPhase.LIVE) t.play() } }
  }

  private fun captureLoop(record: AudioRecord) {
    val frame = ByteArray(FRAME_BYTES)
    while (scope.isActive && synchronized(lock) { phase != SessionPhase.IDLE }) {
      val read = record.read(frame, 0, FRAME_BYTES, AudioRecord.READ_BLOCKING)
      if (read < 0) { sendEvent("error", mapOf("code" to "CAPTURE_READ_ERROR", "message" to "AudioRecord.read: $read")); break }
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
          audioTrack?.setVolume(config.duckGain)
          sendEvent("bargeIn", mapOf("kind" to "ducked", "generation" to p.gen, "cutoffLatencyMs" to 0))
        }
        return
      }
      is PlayoutState.Ducked -> {
        val elapsed = (SystemClock.elapsedRealtime() - p.startedMs).toInt().coerceAtLeast(0)
        if (!voiced) {
          pushPreRoll(frame); playout = PlayoutState.Playing(p.gen); audioTrack?.setVolume(1.0f)
          sendEvent("bargeIn", mapOf("kind" to "restored", "generation" to p.gen, "cutoffLatencyMs" to elapsed))
          return
        }
        if (p.candidateMs + FRAME_MS < config.bargeInConfirmMs) {
          pushPreRoll(frame); playout = p.copy(candidateMs = p.candidateMs + FRAME_MS)
          return
        }
        flushPlayoutLocked()
        sendEvent("bargeIn", mapOf("kind" to "confirmed", "generation" to p.gen, "cutoffLatencyMs" to elapsed))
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
          sendEvent("utterance", mapOf("utteranceId" to c.id, "reason" to if (nextDur >= config.maxUtteranceMs) "cap" else "endpoint", "durationMs" to nextDur))
          capture = CaptureState.Listening; preRoll.clear()
        }
      }
    }
  }

  private fun pushPreRoll(frame: ByteArray) {
    preRoll.addLast(frame); while (preRoll.size > PRE_ROLL_MAX) preRoll.removeFirst()
  }

  private fun startUtteranceLocked(first: ByteArray) {
    utteranceCounter += 1; frameSeq = 0
    val id = "utt-$utteranceCounter"
    val drained = preRoll.toList(); preRoll.clear()
    val dur = (drained.size + 1) * FRAME_MS
    capture = CaptureState.Utterance(id, dur, 0)
    sendEvent("utterance", mapOf("utteranceId" to id, "reason" to "started", "durationMs" to dur))
    for (i in drained.indices step MAX_BATCH) {
      val slice = drained.subList(i, minOf(drained.size, i + MAX_BATCH))
      val combined = concatBytes(slice); frameSeq += 1
      sendEvent("captureFrame", mapOf("utteranceId" to id, "seq" to frameSeq, "pcm16" to combined, "durationMs" to slice.size * FRAME_MS, "rmsDbfs" to rmsDbfs(combined), "isPreRoll" to true))
    }
    pendingBatch.clear(); pendingBatch.add(first)
  }

  private fun flushBatchLocked(id: String, rms: Double, isPreRoll: Boolean) {
    if (pendingBatch.isEmpty()) return
    val combined = concatBytes(pendingBatch); val dur = pendingBatch.size * FRAME_MS
    pendingBatch.clear(); frameSeq += 1
    sendEvent("captureFrame", mapOf("utteranceId" to id, "seq" to frameSeq, "pcm16" to combined, "durationMs" to dur, "rmsDbfs" to rms, "isPreRoll" to isPreRoll))
  }

  private fun currentRouteInfo(manager: AudioManager): Map<String, Any> {
    val dev = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) manager.communicationDevice else null
    val (kind, priv, name) = when (dev?.type) {
      AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> Triple("bluetoothHfp", true, dev.productName.toString())
      AudioDeviceInfo.TYPE_BLE_HEADSET -> Triple("bluetoothBle", true, dev.productName.toString())
      AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_USB_HEADSET -> Triple("wiredHeadset", true, dev.productName.toString())
      AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> Triple("earpiece", true, "Earpiece")
      AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> Triple("speaker", false, "Speaker")
      else -> {
        @Suppress("DEPRECATION")
        if (manager.isBluetoothScoOn) Triple("bluetoothHfp", true, "Bluetooth SCO")
        else if (manager.isSpeakerphoneOn) Triple("speaker", false, "Speaker")
        else Triple("earpiece", true, "Earpiece")
      }
    }
    return mapOf("inputName" to name, "outputName" to name, "kind" to kind, "isPrivateRoute" to priv, "voiceProcessingActive" to (aec?.enabled == true))
  }

  private fun decodeMp3ToPcm16(mp3: ByteArray): ByteArray {
    val file = File.createTempFile("t3-hub-voice-${UUID.randomUUID()}", ".mp3", reactContext().cacheDir)
    try {
      file.writeBytes(mp3)
      val ex = MediaExtractor().apply { setDataSource(file.absolutePath) }
      try {
        val track = (0 until ex.trackCount).firstOrNull { ex.getTrackFormat(it).getString(MediaFormat.KEY_MIME)?.startsWith("audio/") == true }
          ?: error("MP3 payload has no audio track.")
        ex.selectTrack(track)
        val fmt = ex.getTrackFormat(track)
        val codec = MediaCodec.createDecoderByType(requireNotNull(fmt.getString(MediaFormat.KEY_MIME)))
        val out = ByteArrayOutputStream()
        var rate = fmt.getInteger(MediaFormat.KEY_SAMPLE_RATE); var ch = fmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
        try {
          codec.configure(fmt, null, null, 0); codec.start()
          val info = MediaCodec.BufferInfo(); var inDone = false; var outDone = false
          while (!outDone) {
            if (!inDone) {
              val i = codec.dequeueInputBuffer(10_000)
              if (i >= 0) {
                val buf = codec.getInputBuffer(i) ?: continue
                val n = ex.readSampleData(buf, 0)
                if (n < 0) { codec.queueInputBuffer(i, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM); inDone = true }
                else { codec.queueInputBuffer(i, 0, n, ex.sampleTime, 0); ex.advance() }
              }
            }
            val o = codec.dequeueOutputBuffer(info, 10_000)
            if (o >= 0) {
              val buf = codec.getOutputBuffer(o)
              if (buf != null && info.size > 0) { val b = ByteArray(info.size); buf.position(info.offset); buf.get(b); out.write(b) }
              codec.releaseOutputBuffer(o, false)
              if ((info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) outDone = true
            } else if (o == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
              val of = codec.outputFormat
              if (of.containsKey(MediaFormat.KEY_SAMPLE_RATE)) rate = of.getInteger(MediaFormat.KEY_SAMPLE_RATE)
              if (of.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) ch = of.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
            }
          }
        } finally { runCatching { codec.stop() }; runCatching { codec.release() } }
        return resampleMono16k(out.toByteArray(), rate, ch)
      } finally { ex.release() }
    } finally { file.delete() }
  }

  private fun resampleMono16k(input: ByteArray, rate: Int, ch: Int): ByteArray {
    if (rate == SAMPLE_RATE && ch == 1) return input
    val channels = maxOf(1, ch); val srcN = input.size / (2 * channels)
    if (srcN == 0) return ByteArray(0)
    val dstN = ((srcN.toLong() * SAMPLE_RATE) / maxOf(1, rate)).toInt().coerceAtLeast(1)
    val out = ByteArray(dstN * 2); val buf = ByteBuffer.wrap(input).order(ByteOrder.LITTLE_ENDIAN)
    for (i in 0 until dstN) {
      val sIdx = ((i.toLong() * srcN) / dstN).toInt().coerceIn(0, srcN - 1)
      var acc = 0; for (c in 0 until channels) acc += buf.getShort((sIdx * channels + c) * 2).toInt()
      val mono = (acc / channels).coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt())
      out[i * 2] = (mono and 0xFF).toByte(); out[i * 2 + 1] = ((mono shr 8) and 0xFF).toByte()
    }
    return out
  }

  private fun concatBytes(chunks: List<ByteArray>): ByteArray {
    val out = ByteArray(chunks.sumOf { it.size }); var off = 0
    for (c in chunks) { c.copyInto(out, off); off += c.size }
    return out
  }

  private fun rmsDbfs(frame: ByteArray): Double {
    val n = frame.size / 2; if (n == 0) return -160.0
    var sumSq = 0.0
    for (i in 0 until n) {
      val s = ((frame[i * 2].toInt() and 0xFF) or (frame[i * 2 + 1].toInt() shl 8)).toShort().toDouble() / 32_768.0
      sumSq += s * s
    }
    val rms = sqrt(sumSq / n)
    return if (rms <= 1e-8) -160.0 else 20.0 * log10(rms)
  }
}
