import AVFoundation
import AudioToolbox
import ExpoModulesCore
import Foundation
import UIKit

private struct VoiceConfig {
  let vadThresholdDbfs: Double
  let bargeInConfirmMs: Int
  let endpointQuietMs: Int
  let maxUtteranceMs: Int
  let duckGain: Float
  let preferSpeaker: Bool
  let allowBluetoothHfp: Bool

  init(_ map: [String: Any] = [:]) {
    vadThresholdDbfs = (map["vadThresholdDbfs"] as? Double) ?? -38.0
    bargeInConfirmMs = min(120, max(80, (map["bargeInConfirmMs"] as? Int) ?? 100))
    endpointQuietMs = max(20, (map["endpointQuietMs"] as? Int) ?? 360)
    maxUtteranceMs = min(45_000, max(20, (map["maxUtteranceMs"] as? Int) ?? 45_000))
    duckGain = min(0.5, max(0.05, Float((map["duckGain"] as? Double) ?? 0.15)))
    preferSpeaker = (map["preferSpeaker"] as? Bool) ?? true
    allowBluetoothHfp = (map["allowBluetoothHfp"] as? Bool) ?? true
  }
}

private enum SessionPhase { case idle, live, suspended }
private enum CaptureState { case muted, listening, utterance(id: String, durationMs: Int, quietMs: Int) }
private enum PlayoutState { case quiet, playing(gen: Int), ducked(gen: Int, candidateMs: Int, startedNs: UInt64) }

private struct SavedSession {
  let category: AVAudioSession.Category
  let mode: AVAudioSession.Mode
  let options: AVAudioSession.CategoryOptions
}

public final class T3HubVoiceModule: Module {
  private static let sampleRate: Double = 16_000
  private static let frameMs = 20
  private static let frameBytes = 640
  private static let preRollMaxFrames = 10
  private static let maxBatchFrames = 4

  private let queue = DispatchQueue(label: "com.t3tools.hubvoice.state")
  private var engine: AVAudioEngine?
  private var playerNode: AVAudioPlayerNode?
  private var converter: AVAudioConverter?
  private var pcm16Format: AVAudioFormat?
  private var playoutFormat: AVAudioFormat?
  private var observers: [NSObjectProtocol] = []
  private var savedSession: SavedSession?
  private var config = VoiceConfig()
  private var voiceProcessingActive = false

  private var phase: SessionPhase = .idle
  private var capture: CaptureState = .listening
  private var playout: PlayoutState = .quiet
  private var activeGeneration = 0
  private var cancelledGenerations = Set<Int>()
  private var scheduledCount = 0
  private var playedMs = 0

  private var carryPcm = Data()
  private var preRoll: [Data] = []
  private var pendingBatch: [Data] = []
  private var utteranceCounter = 0
  private var frameSeq = 0

  public func definition() -> ModuleDefinition {
    Name("T3HubVoice")
    Events("captureFrame", "utterance", "bargeIn", "playoutDrained", "routeChange", "suspended", "error")

    Function("getCapabilities") { () -> [String: Any] in
      ["available": true, "platform": "ios", "voiceProcessing": true, "hardwareAec": true, "hardwareNs": true, "bluetoothHfp": true, "bluetoothBle": false]
    }
    AsyncFunction("start") { (raw: [String: Any]) throws -> [String: Any] in try self.startSession(VoiceConfig(raw)) }
    AsyncFunction("stop") { self.stopSession() }
    AsyncFunction("setMuted") { (muted: Bool) in self.queue.sync { self.applyMuteLocked(muted) } }
    AsyncFunction("enqueuePlayout") { (gen: Int, seq: Int, format: String, bytes: Uint8Array) throws -> Bool in
      try self.enqueuePlayoutChunk(gen: gen, seq: seq, format: format, data: Data(bytes: bytes.rawPointer, count: bytes.byteLength))
    }
    AsyncFunction("cancelPlayout") { (gen: Int) -> Int in self.queue.sync { self.cancelPlayoutLocked(gen) } }
    AsyncFunction("getRouteInfo") { () -> [String: Any] in self.currentRouteInfo() }
    OnDestroy { self.stopSession() }
  }

  private func isBackground() -> Bool {
    Thread.isMainThread ? UIApplication.shared.applicationState == .background : DispatchQueue.main.sync { UIApplication.shared.applicationState == .background }
  }

  private func startSession(_ nextConfig: VoiceConfig) throws -> [String: Any] {
    guard !isBackground() else {
      throw NSError(domain: "T3HubVoice", code: 1, userInfo: [NSLocalizedDescriptionKey: "Cannot start duplex microphone from the background."])
    }
    stopSession()

    let session = AVAudioSession.sharedInstance()
    let prev = SavedSession(category: session.category, mode: session.mode, options: session.categoryOptions)
    var opts: AVAudioSession.CategoryOptions = [.allowBluetoothA2DP]
    if nextConfig.preferSpeaker { opts.insert(.defaultToSpeaker) }
    if nextConfig.allowBluetoothHfp {
      #if compiler(>=6.2)
      opts.insert(.allowBluetoothHFP)
      #else
      opts.insert(.allowBluetooth)
      #endif
    }
    try session.setCategory(.playAndRecord, mode: .voiceChat, options: opts)
    try? session.setPreferredSampleRate(Self.sampleRate)
    try? session.setPreferredIOBufferDuration(0.02)
    try session.setActive(true)

    let audioEngine = AVAudioEngine()
    let player = AVAudioPlayerNode()
    let vpEnabled: Bool
    do { try audioEngine.inputNode.setVoiceProcessingEnabled(true); vpEnabled = true } catch { vpEnabled = false }

    guard
      let playFmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Self.sampleRate, channels: 1, interleaved: false),
      let capFmt = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Self.sampleRate, channels: 1, interleaved: true)
    else {
      stopSession()
      throw NSError(domain: "T3HubVoice", code: 2, userInfo: [NSLocalizedDescriptionKey: "Failed to create 16 kHz formats."])
    }
    audioEngine.attach(player)
    audioEngine.connect(player, to: audioEngine.mainMixerNode, format: playFmt)
    audioEngine.connect(audioEngine.mainMixerNode, to: audioEngine.outputNode, format: nil)

    let inFmt = audioEngine.inputNode.outputFormat(forBus: 0)
    guard inFmt.sampleRate > 0, inFmt.channelCount > 0, let conv = AVAudioConverter(from: inFmt, to: capFmt) else {
      stopSession()
      throw NSError(domain: "T3HubVoice", code: 3, userInfo: [NSLocalizedDescriptionKey: "Failed to create input resampler."])
    }

    queue.sync {
      config = nextConfig; savedSession = prev; engine = audioEngine; playerNode = player
      converter = conv; pcm16Format = capFmt; playoutFormat = playFmt; voiceProcessingActive = vpEnabled
      phase = .live; capture = .listening; playout = .quiet
      activeGeneration = 0; cancelledGenerations.removeAll(); scheduledCount = 0; playedMs = 0
      carryPcm.removeAll(); preRoll.removeAll(); pendingBatch.removeAll(); frameSeq = 0
    }

    audioEngine.inputNode.installTap(onBus: 0, bufferSize: 1024, format: inFmt) { [weak self] buf, _ in self?.handleInput(buf) }
    registerObservers()
    do {
      audioEngine.prepare()
      try audioEngine.start()
      player.volume = 1.0
      player.play()
    } catch {
      stopSession()
      throw error
    }
    return currentRouteInfo()
  }

  private func stopSession() {
    let prev: SavedSession? = queue.sync {
      let saved = savedSession; savedSession = nil
      if case let .utterance(id, durationMs, _) = capture {
        sendEvent("utterance", ["utteranceId": id, "reason": "stopped", "durationMs": durationMs])
      }
      phase = .idle; capture = .listening; playout = .quiet; scheduledCount = 0; voiceProcessingActive = false
      preRoll.removeAll(); pendingBatch.removeAll(); carryPcm.removeAll()
      observers.forEach { NotificationCenter.default.removeObserver($0) }; observers.removeAll()
      playerNode?.stop(); playerNode?.reset(); playerNode = nil
      if let eng = engine { eng.inputNode.removeTap(onBus: 0); eng.stop(); engine = nil }
      converter = nil
      return saved
    }
    let session = AVAudioSession.sharedInstance()
    if let prev, session.category == .playAndRecord, session.mode == .voiceChat {
      try? session.setCategory(prev.category, mode: prev.mode, options: prev.options)
    }
    try? session.setActive(false, options: [.notifyOthersOnDeactivation])
  }

  private func registerObservers() {
    let nc = NotificationCenter.default
    observers = [
      nc.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: nil) { [weak self] n in
        guard let self else { return }
        let raw = (n.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt) ?? 0
        let route = self.currentRouteInfo()
        self.queue.async {
          guard self.phase != .idle else { return }
          self.sendEvent("routeChange", route)
          // Flush immediately before private playback can leak onto speakerphone.
          if AVAudioSession.RouteChangeReason(rawValue: raw) == .oldDeviceUnavailable {
            self.suspendLocked(reason: "route", detail: "oldDeviceUnavailable", route: route)
          }
        }
      },
      nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: nil) { [weak self] n in
        guard let self, let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
          let type = AVAudioSession.InterruptionType(rawValue: raw)
        else { return }
        self.queue.async {
          guard self.phase != .idle else { return }
          if type == .began { self.suspendLocked(reason: "interruption", detail: "began", route: nil) }
          else if type == .ended { self.sendEvent("routeChange", self.currentRouteInfo()) }
        }
      },
    ]
  }

  private func suspendLocked(reason: String, detail: String, route: [String: Any]?) {
    phase = .suspended
    flushPlayoutLocked()
    preRoll.removeAll(); pendingBatch.removeAll(); carryPcm.removeAll()
    if case let .utterance(id, durationMs, _) = capture {
      sendEvent("utterance", ["utteranceId": id, "reason": "suspended", "durationMs": durationMs])
      capture = .listening
    }
    engine?.pause()
    var payload: [String: Any] = ["reason": reason, "detail": detail]
    if let route { payload["route"] = route }
    sendEvent("suspended", payload)
  }

  private func applyMuteLocked(_ nextMuted: Bool) {
    preRoll.removeAll(); pendingBatch.removeAll(); carryPcm.removeAll()
    if nextMuted {
      if case let .utterance(id, durationMs, _) = capture {
        sendEvent("utterance", ["utteranceId": id, "reason": "muted", "durationMs": durationMs])
      }
      if case let .ducked(gen, _, _) = playout {
        playout = .playing(gen: gen); playerNode?.volume = 1.0
        sendEvent("bargeIn", ["kind": "restored", "generation": gen, "cutoffLatencyMs": 0])
      }
      capture = .muted
    } else if case .muted = capture {
      capture = .listening
    }
  }

  private func enqueuePlayoutChunk(gen: Int, seq: Int, format: String, data: Data) throws -> Bool {
    guard seq >= 0, !data.isEmpty else { return false }
    let buf = format == "mp3" ? try decodeMp3(data) : try pcm16ToFloat(data)
    let chunkMs = Int((Double(buf.frameLength) / Self.sampleRate) * 1000.0)
    return queue.sync {
      guard phase == .live, gen > 0, gen >= activeGeneration, !cancelledGenerations.contains(gen), let player = playerNode else { return false }
      if gen > activeGeneration { activeGeneration = gen; playedMs = 0 }
      if case .quiet = playout { playout = .playing(gen: gen); player.volume = 1.0 }
      if !player.isPlaying { player.play() }
      scheduledCount += 1
      player.scheduleBuffer(buf) { [weak self] in
        self?.queue.async {
          guard let self, self.activeGeneration == gen, !self.cancelledGenerations.contains(gen) else { return }
          self.playedMs += chunkMs
          self.scheduledCount = max(0, self.scheduledCount - 1)
          if self.scheduledCount == 0 {
            self.playout = .quiet
            self.sendEvent("playoutDrained", ["generation": gen, "playedMs": self.playedMs])
          }
        }
      }
      return true
    }
  }

  private func cancelPlayoutLocked(_ gen: Int) -> Int {
    cancelledGenerations.insert(gen)
    let heard = activeGeneration <= gen ? playedMs : 0
    if activeGeneration <= gen { flushPlayoutLocked() }
    return heard
  }

  private func flushPlayoutLocked() {
    if activeGeneration > 0 { cancelledGenerations.insert(activeGeneration) }
    playout = .quiet; scheduledCount = 0
    if let player = playerNode {
      player.stop(); player.reset(); player.volume = 1.0
      if phase == .live { player.play() }
    }
  }

  private func handleInput(_ input: AVAudioPCMBuffer) {
    queue.async {
      guard self.phase == .live else { return }
      if case .muted = self.capture { return }
      guard let conv = self.converter, let fmt = self.pcm16Format else { return }
      let cap = max(320, Int(ceil(Double(input.frameLength) * (Self.sampleRate / max(1.0, input.format.sampleRate)))) + 32)
      guard let out = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(cap)) else { return }
      var fed = false
      var err: NSError?
      conv.convert(to: out, error: &err) { _, status in
        if fed { status.pointee = .noDataNow; return nil }
        fed = true; status.pointee = .haveData; return input
      }
      guard err == nil, out.frameLength > 0, let ptr = out.int16ChannelData?[0] else { return }
      self.carryPcm.append(UnsafeBufferPointer(start: ptr, count: Int(out.frameLength)))
      while self.carryPcm.count >= Self.frameBytes {
        let frame = Data(self.carryPcm.prefix(Self.frameBytes))
        self.carryPcm.removeFirst(Self.frameBytes)
        self.processFrameLocked(frame)
      }
    }
  }

  private func processFrameLocked(_ frame: Data) {
    let rms = Self.rmsDbfs(frame)
    let voiced = rms >= config.vadThresholdDbfs

    switch playout {
    case let .playing(gen):
      pushPreRoll(frame)
      if voiced {
        playout = .ducked(gen: gen, candidateMs: Self.frameMs, startedNs: DispatchTime.now().uptimeNanoseconds)
        playerNode?.volume = config.duckGain
        sendEvent("bargeIn", ["kind": "ducked", "generation": gen, "cutoffLatencyMs": 0])
      }
      return
    case let .ducked(gen, candidateMs, startedNs):
      let elapsedMs = Int((DispatchTime.now().uptimeNanoseconds - startedNs) / 1_000_000)
      if !voiced {
        pushPreRoll(frame)
        playout = .playing(gen: gen); playerNode?.volume = 1.0
        sendEvent("bargeIn", ["kind": "restored", "generation": gen, "cutoffLatencyMs": elapsedMs])
        return
      }
      if candidateMs + Self.frameMs < config.bargeInConfirmMs {
        pushPreRoll(frame)
        playout = .ducked(gen: gen, candidateMs: candidateMs + Self.frameMs, startedNs: startedNs)
        return
      }
      flushPlayoutLocked()
      sendEvent("bargeIn", ["kind": "confirmed", "generation": gen, "cutoffLatencyMs": elapsedMs])
      startUtteranceLocked(frame)
      return
    case .quiet:
      break
    }

    switch capture {
    case .muted:
      return
    case .listening:
      if voiced { startUtteranceLocked(frame) } else { pushPreRoll(frame) }
    case let .utterance(id, durationMs, quietMs):
      let nextDur = durationMs + Self.frameMs
      let nextQuiet = voiced ? 0 : quietMs + Self.frameMs
      capture = .utterance(id: id, durationMs: nextDur, quietMs: nextQuiet)
      pendingBatch.append(frame)
      if pendingBatch.count >= Self.maxBatchFrames { flushBatchLocked(id: id, rms: rms, isPreRoll: false) }
      if nextDur >= config.maxUtteranceMs || nextQuiet >= config.endpointQuietMs {
        flushBatchLocked(id: id, rms: rms, isPreRoll: false)
        sendEvent("utterance", ["utteranceId": id, "reason": nextDur >= config.maxUtteranceMs ? "cap" : "endpoint", "durationMs": nextDur])
        capture = .listening; preRoll.removeAll()
      }
    }
  }

  private func pushPreRoll(_ frame: Data) {
    preRoll.append(frame)
    if preRoll.count > Self.preRollMaxFrames { preRoll.removeFirst(preRoll.count - Self.preRollMaxFrames) }
  }

  private func startUtteranceLocked(_ first: Data) {
    utteranceCounter += 1; frameSeq = 0
    let id = "utt-\(utteranceCounter)"
    let drained = preRoll; preRoll.removeAll()
    let dur = (drained.count + 1) * Self.frameMs
    capture = .utterance(id: id, durationMs: dur, quietMs: 0)
    sendEvent("utterance", ["utteranceId": id, "reason": "started", "durationMs": dur])
    for i in stride(from: 0, to: drained.count, by: Self.maxBatchFrames) {
      let slice = drained[i..<min(drained.count, i + Self.maxBatchFrames)]
      var combined = Data(); slice.forEach { combined.append($0) }
      frameSeq += 1
      sendEvent("captureFrame", ["utteranceId": id, "seq": frameSeq, "pcm16": combined, "durationMs": slice.count * Self.frameMs, "rmsDbfs": Self.rmsDbfs(combined), "isPreRoll": true])
    }
    pendingBatch = [first]
  }

  private func flushBatchLocked(id: String, rms: Double, isPreRoll: Bool) {
    guard !pendingBatch.isEmpty else { return }
    var combined = Data(); pendingBatch.forEach { combined.append($0) }
    let dur = pendingBatch.count * Self.frameMs
    pendingBatch.removeAll(); frameSeq += 1
    sendEvent("captureFrame", ["utteranceId": id, "seq": frameSeq, "pcm16": combined, "durationMs": dur, "rmsDbfs": rms, "isPreRoll": isPreRoll])
  }

  private func currentRouteInfo() -> [String: Any] {
    let route = AVAudioSession.sharedInstance().currentRoute
    let out = route.outputs.first
    let (kind, priv): (String, Bool) = switch out?.portType {
    case .bluetoothHFP: ("bluetoothHfp", true)
    case .bluetoothLE: ("bluetoothBle", true)
    case .headphones, .headsetMic, .usbAudio: ("wiredHeadset", true)
    case .builtInReceiver: ("earpiece", true)
    case .builtInSpeaker: ("speaker", false)
    default: ("unknown", false)
    }
    return ["inputName": route.inputs.first?.portName ?? "unknown", "outputName": out?.portName ?? "unknown", "kind": kind, "isPrivateRoute": priv, "voiceProcessingActive": voiceProcessingActive]
  }

  private func pcm16ToFloat(_ data: Data) throws -> AVAudioPCMBuffer {
    let count = data.count / 2
    guard count > 0, let fmt = playoutFormat, let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(count)), let dst = buf.floatChannelData?[0] else {
      throw NSError(domain: "T3HubVoice", code: 4, userInfo: [NSLocalizedDescriptionKey: "Invalid PCM16 playout buffer."])
    }
    buf.frameLength = AVAudioFrameCount(count)
    data.withUnsafeBytes { raw in
      let src = raw.bindMemory(to: Int16.self)
      for i in 0..<count { dst[i] = Float(Int16(littleEndian: src[i])) / 32_768.0 }
    }
    return buf
  }

  private func decodeMp3(_ data: Data) throws -> AVAudioPCMBuffer {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("t3-hub-voice-\(UUID().uuidString).mp3")
    try data.write(to: url, options: .atomic)
    defer { try? FileManager.default.removeItem(at: url) }
    var ref: ExtAudioFileRef?
    let s1 = ExtAudioFileOpenURL(url as CFURL, &ref)
    guard s1 == noErr, let file = ref else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(s1)) }
    defer { ExtAudioFileDispose(file) }
    var asbd = AudioStreamBasicDescription(mSampleRate: Self.sampleRate, mFormatID: kAudioFormatLinearPCM, mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked, mBytesPerPacket: 2, mFramesPerPacket: 1, mBytesPerFrame: 2, mChannelsPerFrame: 1, mBitsPerChannel: 16, mReserved: 0)
    let s2 = ExtAudioFileSetProperty(file, kExtAudioFileProperty_ClientDataFormat, UInt32(MemoryLayout<AudioStreamBasicDescription>.size), &asbd)
    guard s2 == noErr else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(s2)) }
    var pcm = Data(); var chunk = [Int16](repeating: 0, count: 4096)
    try chunk.withUnsafeMutableBytes { bytes in
      while true {
        var frames = UInt32(bytes.count / 2)
        var list = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32(bytes.count), mData: bytes.baseAddress))
        let st = ExtAudioFileRead(file, &frames, &list)
        guard st == noErr else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(st)) }
        if frames == 0 { break }
        pcm.append(contentsOf: bytes.prefix(Int(frames) * 2))
      }
    }
    return try pcm16ToFloat(pcm)
  }

  private static func rmsDbfs(_ data: Data) -> Double {
    let count = data.count / 2
    guard count > 0 else { return -160.0 }
    var sumSq = 0.0
    data.withUnsafeBytes { raw in
      let samples = raw.bindMemory(to: Int16.self)
      for i in 0..<count { let s = Double(Int16(littleEndian: samples[i])) / 32_768.0; sumSq += s * s }
    }
    let rms = sqrt(sumSq / Double(count))
    return rms <= 1e-8 ? -160.0 : 20.0 * log10(rms)
  }
}
