import CryptoKit
import Foundation
import UIKit

// All protocol transitions run on the main queue. The engine owns its own serial
// audio queue, and never waits for the transport or the React Native runtime.
final class HubMedia: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  enum Phase { case opening, ready, foreground, live, recovering, closed }
  static var available: Bool {
    guard let group = Bundle.main.object(forInfoDictionaryKey: "ExpoWidgetsAppGroupIdentifier") as? String,
          FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) != nil,
          let plugins = Bundle.main.builtInPlugInsURL,
          FileManager.default.fileExists(atPath: plugins.appendingPathComponent("ExpoWidgetsTarget.appex").path)
    else { return false }
    return adapter != nil
  }

  static var adapter: NSObject.Type? {
    guard let type = NSClassFromString("T3HubActivityBridge") as? NSObject.Type else { return nil }
    guard type.responds(to: NSSelectorFromString("publish:")),
          type.responds(to: NSSelectorFromString("active:")) else { return nil }
    return type
  }

  private var foreground: Bool {
    MainActor.assumeIsolated { UIApplication.shared.applicationState == .active }
  }

  let id: String
  private let activity: String
  private let labels: [String: String]
  private let report: (String, String) -> Void
  private var proofKey: [String: String]
  private let core: HubVoiceCore
  private var phase = Phase.opening
  private var socket: URLSessionWebSocketTask?
  private var session: URLSession?
  private var endpoint: URLComponents?
  private var timer: Timer?
  private var observers = [NSObjectProtocol]()
  private var call = ""
  private var device = ""
  private var epoch = 0
  private var continuation: String?
  private var controlSeq = 0
  private var audioSeq = 0
  private var pending = 0
  private var missed = 0
  private var muted = false
  private var waiting = 0
  private var utterance = 0
  private var capturing: String?
  private var generation = 0
  private var localGeneration = 0
  private var lastAudio = 0
  private var drainedThrough = 0
  private var clauses = [(last: Int, turn: String, seq: Int)]()
  private var speaking = false
  private var actions = false

  init(id: String, url: String, labels: [String: String], activity: String,
       proofKey: [String: String], core: HubVoiceCore, report: @escaping (String, String) -> Void) {
    self.id = id
    self.labels = labels
    self.activity = activity
    self.proofKey = proofKey
    self.core = core
    self.report = report
    self.endpoint = URLComponents(string: url)
    super.init()
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.waitsForConnectivity = true
    config.timeoutIntervalForRequest = 15
    session = URLSession(configuration: config, delegate: self, delegateQueue: .main)
    let nc = NotificationCenter.default
    observers.append(nc.addObserver(forName: Notification.Name("onExpoWidgetsUserInteraction"),
                                    object: nil, queue: .main) { [weak self] notice in
      guard let self, let event = notice.userInfo?["eventData"] as? [String: Any],
            event["source"] as? String == self.activity else { return }
      switch event["target"] as? String {
      case "end": self.end()
      case "mute": self.setMute(true)
      case "unmute": self.setMute(false)
      case "skip": self.skip()
      default: break
      }
    })
    for name in [UIApplication.willResignActiveNotification, UIApplication.didBecomeActiveNotification] {
      observers.append(nc.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
        guard let self else { return }
        let active = note.name == UIApplication.didBecomeActiveNotification
        if !active && ((self.phase != .live && self.phase != .recovering) || !self.controlsActive) {
          self.finish("interruption")
        } else if self.actions && self.phase != .recovering {
          self.send("visibility", ["state": active ? "foreground" : "background"])
        }
      })
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask,
                  willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                  completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
  }

  func connect() {
    guard let url = endpoint?.url, let ws = session?.webSocketTask(with: url) else { finish(); return }
    socket = ws
    ws.maximumMessageSize = 32784
    ws.resume()
    receive(ws)
    if phase == .opening { report("open", "") }
    else if let token = continuation {
      epoch += 1
      controlSeq = 0
      continuation = nil
      var auth: [String: Any] = ["deviceId": device, "grantToken": token, "nativeReconnect": true]
      if let d = proofKey["d"], let x = proofKey["x"], let y = proofKey["y"] {
        let scalar = d.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        guard let data = Data(base64Encoded: scalar + "="),
              let key = try? P256.Signing.PrivateKey(rawRepresentation: data),
              let signature = try? key.signature(for: Data("t3-voice-reconnect:\(token)".utf8))
        else { finish("network"); return }
        let encoded = signature.derRepresentation.base64EncodedString()
          .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
          .replacingOccurrences(of: "=", with: "")
        auth["reconnectProof"] = "\(x).\(y).\(encoded)"
      }
      send("auth", auth)
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self, weak ws] in
      guard let self, let ws, self.socket === ws else { return }
      if self.phase == .opening || self.phase == .recovering { self.finish("network") }
    }
  }

  private func receive(_ ws: URLSessionWebSocketTask) {
    ws.receive { [weak self, weak ws] result in
      DispatchQueue.main.async {
        guard let self, let ws, self.socket === ws else { return }
        switch result {
        case .success(.string(let text)): self.control(text)
        case .success(.data(let bytes)): self.audio(bytes)
        default: self.lost(); return
        }
        if self.socket === ws { self.receive(ws) }
      }
    }
  }

  private func lost() {
    guard phase == .live, continuation != nil else { finish("network"); return }
    phase = .recovering
    socket?.cancel()
    socket = nil
    timer?.invalidate()
    core.setMuted(true)
    capturing = nil
    if generation > 0 { _ = core.cancelPlayout(localGeneration) }
    speaking = false
    generation = 0
    waiting = 0
    pending = 0
    clauses.removeAll()
    publish()
    connect()
  }

  func command(_ raw: String) {
    guard phase != .closed else { return }
    if raw == "close" { finish(); return }
    if raw == "arm" {
      guard phase == .ready, foreground else { return }
      core.setMuted(muted)
      phase = .foreground
      if continuation != nil && core.currentRouteInfo().voiceProcessingActive && controlsActive {
        phase = .live
        report("armed", "")
      }
      publish()
      return
    }
    guard let frame = Self.parse(raw), let kind = frame["kind"] as? String else { return }
    if kind == "auth", phase == .opening, call.isEmpty {
      guard let cid = frame["callId"] as? String, let ep = frame["epoch"] as? Int,
            let dev = frame["deviceId"] as? String, let token = frame["grantToken"] as? String else { finish(); return }
      call = cid
      device = dev
      epoch = ep
      send(kind, ["deviceId": dev, "grantToken": token, "nativeReconnect": true])
      return
    }
    if kind == "end" { end(); return }
    if kind == "mute", let value = frame["muted"] as? Bool { setMute(value); return }
    guard frame["epoch"] as? Int == epoch, frame["callId"] as? String == call else { return }
    switch kind {
    case "suspend": finish("interruption")
    case "cancel": if frame["generation"] as? Int == generation { skip() }
    case "repeat", "action.dismiss", "action.restore": send(kind, frame)
    default: break
    }
  }

  private func send(_ kind: String, _ fields: [String: Any] = [:]) {
    guard let ws = socket, !call.isEmpty else { return }
    controlSeq += 1
    var body = fields
    body["kind"] = kind
    body["seq"] = controlSeq
    body["callId"] = call
    body["epoch"] = epoch
    guard let text = Self.json(body) else { return }
    if kind == "end" {
      // Release audio immediately but let URLSession finish the terminal frame first.
      socket = nil
      ws.send(.string(text)) { _ in ws.cancel(with: .normalClosure, reason: nil) }
      DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak ws] in ws?.cancel() }
      return
    }
    ws.send(.string(text)) { [weak self, weak ws] error in
      guard error != nil else { return }
      DispatchQueue.main.async {
        guard let self, let ws, self.socket === ws else { return }
        self.lost()
      }
    }
  }

  private func setMute(_ value: Bool) {
    muted = value
    if phase != .recovering {
      core.setMuted(value)
      if value { capturing = nil }
      send("mute", ["muted": value])
    }
    report("muted", String(value))
    publish()
  }

  private func skip() {
    guard generation > 0, speaking else { return }
    let played = core.cancelPlayout(localGeneration)
    send("cancel", ["generation": generation, "playedMs": played])
    clauses.removeAll()
    speaking = false
    publish()
  }

  func consume(_ name: String, _ payload: [String: Any]) -> Bool {
    if name == "suspended" { finish(payload["reason"] as? String ?? "interruption"); return true }
    if name == "error" { finish("interruption"); return false }
    if name == "routeChange" { return false }
    guard phase == .live || phase == .foreground else { return true }
    switch name {
    case "utterance":
      guard !muted, let uid = payload["utteranceId"] as? String else { break }
      let reason = payload["reason"] as? String
      if reason == "started" {
        utterance += 1
        capturing = uid
        report("capture", String(utterance))
      } else if uid == capturing {
        capturing = nil
        report("captureEnd", String(utterance))
        send("utterance.end", ["utteranceId": utterance, "aborted": reason != "cap" && reason != "endpoint"])
      }
    case "captureFrame":
      guard !muted, let uid = capturing, uid == payload["utteranceId"] as? String,
            let pcm = payload["pcm16"] as? Data, let ws = socket else { break }
      guard pending + pcm.count <= 32000 else {
        capturing = nil
        report("captureEnd", String(utterance))
        send("utterance.end", ["utteranceId": utterance, "aborted": true])
        break
      }
      audioSeq += 1
      var bytes = Data([1, 1, 0, 0])
      for n in [epoch, utterance, audioSeq] {
        withUnsafeBytes(of: UInt32(truncatingIfNeeded: n).bigEndian) { bytes.append(contentsOf: $0) }
      }
      bytes.append(pcm)
      pending += pcm.count
      ws.send(.data(bytes)) { [weak self, weak ws] error in
        DispatchQueue.main.async {
          guard let self, let ws, self.socket === ws else { return }
          self.pending -= pcm.count
          if error != nil { self.lost() }
        }
      }
    case "bargeIn":
      if payload["kind"] as? String == "confirmed" && payload["generation"] as? Int == localGeneration { skip() }
    case "playoutDrained":
      if payload["generation"] as? Int == localGeneration {
        guard let seq = payload["seq"] as? Int else { break }
        drainedThrough = max(drainedThrough, seq)
        drain()
      }
    default: break
    }
    return true
  }

  private func control(_ text: String) {
    guard var frame = Self.parse(text), let kind = frame["kind"] as? String else { finish(); return }
    if kind == "error" {
      report("message", text)
      if frame["fatal"] as? Bool == true { finish() }
      return
    }
    let event = frame["event"] as? [String: Any] ?? frame
    guard event["epoch"] as? Int == epoch, event["callId"] as? String == call else { return }
    if kind == "heartbeat.ack" { missed = 0; return }
    if kind == "ready" {
      let recovering = phase == .recovering
      guard phase == .opening || recovering else { return }
      continuation = frame.removeValue(forKey: "reconnectGrant") as? String
      if let token = continuation {
        var items = endpoint?.queryItems?.filter { $0.name != "wsTicket" } ?? []
        items.append(URLQueryItem(name: "wsTicket", value: "voice.\(call).\(token)"))
        endpoint?.queryItems = items
      }
      actions = frame["actionsSupported"] as? Bool == true
      missed = 0
      timer = Timer.scheduledTimer(withTimeInterval: 10, repeats: true) { [weak self] _ in
        guard let self else { return }
        if self.phase == .live && !self.controlsActive {
          guard self.foreground else { self.finish("interruption"); return }
          self.phase = .foreground
          self.report("disarmed", "")
        }
        if self.missed >= 2 { self.lost(); return }
        self.missed += 1
        self.send("heartbeat")
      }
      if actions { send("visibility", ["state": foreground ? "foreground" : "background"]) }
      if recovering {
        guard continuation != nil else { finish("network"); return }
        phase = .live
        send("mute", ["muted": muted])
        core.setMuted(muted)
        publish()
      } else { phase = .ready }
    }
    switch event["type"] as? String {
    case "suspended": finish(event["reason"] as? String ?? "network"); return
    case "turn.started":
      guard let gen = event["generation"] as? Int, gen > generation else { return }
      generation = gen
      localGeneration += 1
      lastAudio = 0
      drainedThrough = 0
      speaking = true
      clauses.removeAll()
      publish()
    case "turn.audio_end":
      if speaking, event["generation"] as? Int == generation,
         let last = event["lastAudioSeq"] as? Int, let turn = event["turnId"] as? String,
         let seq = event["clauseSeq"] as? Int {
        clauses.append((last, turn, seq))
        drain()
      }
    case "turn.ended":
      if event["generation"] as? Int == generation {
        if event["reason"] as? String == "interrupted" { _ = core.cancelPlayout(localGeneration) }
        speaking = false
        publish()
      }
    case "action.proposed": waiting = 1; publish()
    case "action.cleared": waiting = 0; publish()
    default: break
    }
    if let safe = Self.json(frame) { report("message", safe) }
  }

  private func audio(_ bytes: Data) {
    guard speaking, bytes.count > 16, bytes.prefix(4) == Data([1, 2, 0, 0]) else { return }
    func number(_ offset: Int) -> Int {
      bytes[offset..<(offset+4)].reduce(0) { ($0 << 8) | Int($1) }
    }
    guard number(4) == epoch, number(8) == generation, number(12) > lastAudio else { return }
    lastAudio = number(12)
    do {
      if try !core.enqueuePlayoutChunk(gen: localGeneration, seq: lastAudio, format: "mp3", data: Data(bytes.dropFirst(16))) { skip() }
    } catch { skip() }
  }

  private func drain() {
    while let first = clauses.first, first.last <= drainedThrough {
      send("playout.drained", ["generation": generation, "turnId": first.turn, "clauseSeq": first.seq])
      clauses.removeFirst()
      report("drained", "")
    }
  }

  private var controlsActive: Bool {
    let state = Self.adapter?.perform(NSSelectorFromString("active:"), with: activity as NSString)
    return (state?.takeUnretainedValue() as? NSNumber)?.boolValue == true
  }

  private func publish() {
    let status = phase == .recovering ? "reconnecting" : speaking ? "speaking" : muted ? "muted" : "listening"
    let props: [String: Any] = ["title": labels["title"] ?? "", "status": labels[status] ?? "",
      "count": waiting, "waiting": labels["waiting"] ?? "", "muted": muted,
      "mute": labels[muted ? "unmute" : "mute"] ?? "", "skip": labels["skip"] ?? "", "end": labels["end"] ?? ""]
    if let text = Self.json(props) {
      _ = Self.adapter?.perform(NSSelectorFromString("publish:"), with: ["id": activity, "props": text] as NSDictionary)
    }
  }

  private func end() {
    send("end")
    report("ended", "")
    finish()
  }

  func finish(_ reason: String? = nil) {
    guard phase != .closed else { return }
    phase = .closed
    timer?.invalidate()
    for token in observers { NotificationCenter.default.removeObserver(token) }
    observers.removeAll()
    core.stopSession()
    socket?.cancel(with: .normalClosure, reason: nil)
    socket = nil
    session?.finishTasksAndInvalidate()
    session = nil
    continuation = nil
    proofKey.removeAll()
    endpoint = nil
    _ = Self.adapter?.perform(NSSelectorFromString("publish:"), with: ["id": activity] as NSDictionary)
    if let reason { report("suspended", reason) }
    report("closed", "")
  }

  private static func parse(_ text: String) -> [String: Any]? {
    guard text.utf8.count <= 8192 else { return nil }
    return (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any]
  }

  private static func json(_ fields: [String: Any]) -> String? {
    guard let data = try? JSONSerialization.data(withJSONObject: fields) else { return nil }
    return String(data: data, encoding: .utf8)
  }
}
