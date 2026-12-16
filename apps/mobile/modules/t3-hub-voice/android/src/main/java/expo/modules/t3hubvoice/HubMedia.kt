package expo.modules.t3hubvoice

import android.content.Context
import android.content.Intent
import android.os.Build
import java.nio.ByteBuffer
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject

internal class HubAudioIO(
  var signContinuation: (String) -> String?,
  val foreground: () -> Boolean,
  val mute: (Boolean) -> Unit,
  val cancel: (Int) -> Int,
  val play: (Int, Int, ByteArray) -> Boolean,
  val stop: () -> Unit
)

internal class HubMedia(
  val id: String,
  url: String,
  val labels: Map<String, String>,
  private val context: Context,
  private val audioIO: HubAudioIO,
  private val report: (String, String) -> Unit
) {
  private enum class Phase { OPENING, READY, FOREGROUND, LIVE, RECOVERING, CLOSED }
  private var phase = Phase.OPENING
  private val queue = Executors.newSingleThreadScheduledExecutor()
  private val client = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
    .retryOnConnectionFailure(false).connectTimeout(12, TimeUnit.SECONDS).build()
  private var request = Request.Builder().url(url).build()
  private var socket: WebSocket? = null
  private var timer: ScheduledFuture<*>? = null
  private var service: HubCallService? = null
  private var call = ""
  private var device = ""
  private var epoch = 0
  private var continuation: String? = null
  private var connectAttempt = 0
  private var controlSeq = 0
  private var audioSeq = 0
  private var missed = 0
  private var utterance = 0
  private var capturing: String? = null
  private var generation = 0
  private var localGeneration = 0
  private var lastAudio = 0
  private var drainedThrough = 0
  private data class Clause(val last: Int, val turn: String, val seq: Int)
  private val clauses = ArrayDeque<Clause>()
  private var speaking = false
  private var actions = false

  @Volatile var muted = false
    private set

  @Volatile var status = "listening"
    private set

  private fun dispatch(block: () -> Unit) {
    try {
      queue.execute {
        if (phase != Phase.CLOSED) {
          try {
            block()
          } catch (_: Exception) {
            finish("network")
          }
        }
      }
    } catch (_: java.util.concurrent.RejectedExecutionException) {
      // Late socket/audio callbacks after teardown.
    }
  }

  fun start() = dispatch { connect() }

  private fun connect() {
    val ws = client.newWebSocket(
      request,
      object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) = dispatch {
          if (socket !== webSocket) return@dispatch
          if (phase == Phase.OPENING) {
            report("open", "")
          } else {
            val token = continuation ?: return@dispatch finish("network")
            continuation = null
            epoch++
            controlSeq = 0
            send(
              "auth",
              JSONObject().put(
                "grantToken",
                token
              ).put("deviceId", device).put("nativeReconnect", true)
                .put("reconnectProof", audioIO.signContinuation(token))
            )
          }
        }
        override fun onMessage(webSocket: WebSocket, text: String) = dispatch {
          if (socket === webSocket) control(text)
        }
        override fun onMessage(webSocket: WebSocket, bytes: ByteString) = dispatch {
          if (socket === webSocket) audio(bytes)
        }
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = dispatch {
          if (socket !== webSocket) return@dispatch
          // Retry only before the HTTP upgrade. Once auth has been sent its grant is spent.
          val beforeAuth = phase == Phase.RECOVERING && continuation != null
          if (beforeAuth && response == null && connectAttempt < 3) {
            socket = null
            val delay = 1L shl connectAttempt
            connectAttempt++
            queue.schedule({ dispatch { connect() } }, delay, TimeUnit.SECONDS)
          } else {
            lost()
          }
        }
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) = dispatch {
          if (socket === webSocket) lost()
        }
      }
    )
    socket = ws
    queue.schedule({
      dispatch {
        if (socket === ws &&
          (phase == Phase.OPENING || phase == Phase.RECOVERING)
        ) {
          finish("network")
        }
      }
    }, 15, TimeUnit.SECONDS)
  }

  private fun lost() {
    if (phase != Phase.LIVE || continuation == null) return finish("network")
    phase = Phase.RECOVERING
    connectAttempt = 0
    timer?.cancel(false)
    socket?.cancel()
    socket = null
    audioIO.mute(true)
    capturing = null
    if (generation > 0) audioIO.cancel(localGeneration)
    speaking = false
    generation = 0
    clauses.clear()
    publish()
    connect()
  }

  fun visibility(active: Boolean) = dispatch {
    val armed = phase == Phase.LIVE || phase == Phase.RECOVERING
    if (!active && (!armed || !HubCallService.available(context))) {
      finish("interruption")
    } else if (actions && phase != Phase.RECOVERING) {
      send("visibility", JSONObject().put("state", if (active) "foreground" else "background"))
    }
  }

  fun command(raw: String) = dispatch {
    when (raw) {
      "close" -> finish()
      "suspend" -> finish("interruption")
      "end" -> end()
      "mute", "unmute" -> setMute(raw == "mute")
      "arm" -> arm()
      else -> clientControl(raw)
    }
  }

  private fun arm() {
    if (phase != Phase.READY || !audioIO.foreground()) return
    phase = Phase.FOREGROUND
    audioIO.mute(muted)
    if (continuation == null || !HubCallService.available(context)) return
    HubCallService.owner = this
    val intent = Intent(
      context,
      HubCallService::class.java
    ).setAction("start").putExtra("id", id)
    runCatching {
      if (Build.VERSION.SDK_INT >= 26) {
        context.startForegroundService(intent)
      } else {
        context.startService(intent)
      }
    }.onFailure { HubCallService.owner = null }
  }

  private fun clientControl(raw: String) {
    val frame = JSONObject(raw)
    val kind = frame.getString("kind")
    when (kind) {
      "auth" -> if (phase == Phase.OPENING && call.isEmpty()) {
        call = frame.getString("callId")
        epoch = frame.getInt("epoch")
        device = frame.getString("deviceId")
        send(kind, frame.put("nativeReconnect", true))
      }
      "end" -> end()
      "mute" -> setMute(frame.getBoolean("muted"))
      "suspend" -> finish("interruption")
      "cancel" -> if (frame.getInt("epoch") == epoch &&
        frame.getInt("generation") == generation
      ) {
        skip()
      }
      "repeat", "action.dismiss", "action.restore" -> {
        if (frame.getInt("epoch") == epoch) send(kind, frame)
      }
    }
  }

  fun serviceReady(instance: HubCallService) = dispatch {
    if (phase != Phase.FOREGROUND || !audioIO.foreground()) return@dispatch finish("interruption")
    service = instance
    phase = Phase.LIVE
    report("armed", "")
    publish()
  }

  private fun publish() {
    status = when {
      phase == Phase.RECOVERING -> "reconnecting"
      speaking -> "speaking"
      muted -> "muted"
      else -> "listening"
    }
    service?.update(this)
  }

  private fun send(kind: String, fields: JSONObject = JSONObject()) {
    val ws = socket ?: return
    if (call.isEmpty()) return
    val text = fields.put(
      "kind",
      kind
    ).put("callId", call).put("epoch", epoch).put("seq", ++controlSeq).toString()
    if (!ws.send(text)) lost()
  }

  private fun setMute(value: Boolean) {
    muted = value
    if (phase != Phase.RECOVERING) {
      audioIO.mute(value)
      if (value) capturing = null
      send("mute", JSONObject().put("muted", value))
    }
    report("muted", value.toString())
    publish()
  }

  private fun skip() {
    if (generation <= 0 || !speaking) return
    val played = audioIO.cancel(localGeneration)
    send("cancel", JSONObject().put("generation", generation).put("playedMs", played))
    clauses.clear()
    speaking = false
    publish()
  }

  fun consume(name: String, payload: Map<String, Any>) = dispatch {
    if (name == "suspended") return@dispatch finish(payload["reason"] as? String ?: "interruption")
    if (name == "error") return@dispatch finish("interruption")
    if (phase != Phase.LIVE && phase != Phase.FOREGROUND) return@dispatch
    when (name) {
      "utterance" -> if (!muted) utteranceChanged(payload)
      "captureFrame" -> sendAudio(payload)
      "bargeIn" -> if (payload["kind"] == "confirmed" &&
        payload["generation"] == localGeneration
      ) {
        skip()
      }
      "playoutDrained" -> if (payload["generation"] == localGeneration) {
        drainedThrough = maxOf(drainedThrough, payload["seq"] as Int)
        drain()
      }
    }
  }

  private fun utteranceChanged(payload: Map<String, Any>) {
    val uid = payload["utteranceId"] as String
    val reason = payload["reason"]
    if (reason == "started") {
      utterance++
      capturing = uid
      report("capture", utterance.toString())
    } else if (capturing == uid) {
      capturing = null
      report("captureEnd", utterance.toString())
      send(
        "utterance.end",
        JSONObject().put("utteranceId", utterance)
          .put("aborted", reason != "cap" && reason != "endpoint")
      )
    }
  }

  private fun sendAudio(payload: Map<String, Any>) {
    val ws = socket ?: return
    if (muted || capturing == null || capturing != payload["utteranceId"]) return
    val pcm = payload["pcm16"] as ByteArray
    if (ws.queueSize() + pcm.size > 32000) {
      capturing = null
      report("captureEnd", utterance.toString())
      send("utterance.end", JSONObject().put("utteranceId", utterance).put("aborted", true))
    } else {
      val bytes = ByteBuffer.allocate(16 + pcm.size).putInt(0x01010000).putInt(epoch)
        .putInt(utterance).putInt(++audioSeq).put(pcm).array()
      if (!ws.send(bytes.toByteString())) lost()
    }
  }

  private fun control(text: String) {
    require(text.toByteArray().size <= 8192)
    val frame = JSONObject(text)
    val kind = frame.getString("kind")
    if (kind == "error") {
      report("message", text)
      if (frame.optBoolean("fatal")) finish()
      return
    }
    val event = frame.optJSONObject("event") ?: frame
    if (event.optInt("epoch") != epoch || event.optString("callId") != call) return
    when (kind) {
      "heartbeat.ack" -> missed = 0
      "ready" -> ready(frame)
      else -> {
        handleEvent(event)
        if (phase != Phase.CLOSED) report("message", frame.toString())
      }
    }
  }

  private fun ready(frame: JSONObject) {
    val recovering = phase == Phase.RECOVERING
    if (phase != Phase.OPENING && !recovering) return
    continuation = frame.remove("reconnectGrant") as? String
    continuation?.let { token ->
      val url = request.url.newBuilder().setQueryParameter("wsTicket", "voice.$call.$token").build()
      request = request.newBuilder().url(url).build()
    }
    actions = frame.optBoolean("actionsSupported")
    missed = 0
    timer = queue.scheduleAtFixedRate({
      dispatch {
        if (phase == Phase.LIVE && !HubCallService.available(context)) {
          finish("interruption")
        } else if (missed++ >= 2) {
          lost()
        } else {
          send("heartbeat")
        }
      }
    }, 10, 10, TimeUnit.SECONDS)
    if (actions) {
      send(
        "visibility",
        JSONObject().put("state", if (audioIO.foreground()) "foreground" else "background")
      )
    }
    if (recovering) {
      if (continuation == null) return finish("network")
      phase = Phase.LIVE
      send("mute", JSONObject().put("muted", muted))
      audioIO.mute(muted)
      publish()
    } else {
      phase = Phase.READY
    }
    report("message", frame.toString())
  }

  private fun handleEvent(event: JSONObject) {
    when (event.optString("type")) {
      "suspended" -> return finish(event.optString("reason", "network"))
      "turn.started" -> {
        val gen = event.getInt("generation")
        if (gen <= generation) return
        generation = gen
        localGeneration++
        lastAudio = 0
        drainedThrough = 0
        speaking = true
        clauses.clear()
        publish()
      }
      "turn.audio_end" -> if (speaking && event.getInt("generation") == generation) {
        clauses.addLast(
          Clause(event.getInt("lastAudioSeq"), event.getString("turnId"), event.getInt("clauseSeq"))
        )
        drain()
      }
      "turn.ended" -> if (event.getInt("generation") == generation) {
        if (event.optString("reason") == "interrupted") audioIO.cancel(localGeneration)
        speaking = false
        publish()
      }
    }
  }

  private fun audio(bytes: ByteString) {
    if (!speaking || bytes.size !in 17..32784) return
    val buf = bytes.asByteBuffer()
    if (buf.int != 0x01020000 || buf.int != epoch || buf.int != generation) return
    val seq = buf.int
    if (seq > lastAudio) {
      lastAudio = seq
      val payload = ByteArray(buf.remaining())
      buf.get(payload)
      if (!runCatching { audioIO.play(localGeneration, seq, payload) }.getOrDefault(false)) skip()
    }
  }

  private fun drain() {
    while (clauses.isNotEmpty() && clauses.first().last <= drainedThrough) {
      val clause = clauses.removeFirst()
      report("drained", "")
      send(
        "playout.drained",
        JSONObject().put("generation", generation)
          .put("turnId", clause.turn).put("clauseSeq", clause.seq)
      )
    }
  }

  private fun end() {
    send("end")
    report("ended", "")
    finish()
  }

  private fun finish(reason: String? = null) {
    if (phase == Phase.CLOSED) return
    phase = Phase.CLOSED
    timer?.cancel(false)
    audioIO.signContinuation = { null }
    audioIO.stop()
    if (HubCallService.owner === this) {
      HubCallService.owner = null
      context.stopService(Intent(context, HubCallService::class.java))
    }
    service = null
    socket?.close(1000, "")
    socket = null
    continuation = null
    client.connectionPool.evictAll()
    if (reason != null) report("suspended", reason)
    report("closed", "")
    queue.shutdownNow()
  }
}
