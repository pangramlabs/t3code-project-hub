import AVFoundation
import AudioToolbox
import ExpoModulesCore
import Foundation
import UIKit

private struct VoiceConfig: Sendable {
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

struct RouteInfo: Sendable {
  let inputName: String
  let outputName: String
  let kind: String
  let isPrivateRoute: Bool
  let voiceProcessingActive: Bool

  func toDictionary() -> [String: Any] {
    [
      "inputName": inputName,
      "outputName": outputName,
      "kind": kind,
      "isPrivateRoute": isPrivateRoute,
      "voiceProcessingActive": voiceProcessingActive,
    ]
  }
}

private enum VoiceEvent: Sendable {
  case captureFrame(utteranceId: String, seq: Int, pcm16: Data, durationMs: Int, rmsDbfs: Double, isPreRoll: Bool)
  case utterance(utteranceId: String, reason: String, durationMs: Int)
  case bargeIn(kind: String, generation: Int, cutoffLatencyMs: Int)
  case playoutDrained(generation: Int, seq: Int, playedMs: Int)
  case routeChange(RouteInfo)
  case suspended(reason: String, detail: String, route: RouteInfo?)
  case error(code: String, message: String)

  func toPayload() -> (String, [String: Any]) {
    switch self {
    case let .captureFrame(utteranceId, seq, pcm16, durationMs, rmsDbfs, isPreRoll):
      return (
        "captureFrame",
        [
          "utteranceId": utteranceId,
          "seq": seq,
          "pcm16": pcm16,
          "durationMs": durationMs,
          "rmsDbfs": rmsDbfs,
          "isPreRoll": isPreRoll,
        ]
      )
    case let .utterance(utteranceId, reason, durationMs):
      return ("utterance", ["utteranceId": utteranceId, "reason": reason, "durationMs": durationMs])
    case let .bargeIn(kind, generation, cutoffLatencyMs):
      return ("bargeIn", ["kind": kind, "generation": generation, "cutoffLatencyMs": cutoffLatencyMs])
    case let .playoutDrained(generation, seq, playedMs):
      return ("playoutDrained", ["generation": generation, "seq": seq, "playedMs": playedMs])
    case let .routeChange(route):
      return ("routeChange", route.toDictionary())
    case let .suspended(reason, detail, route):
      var payload: [String: Any] = ["reason": reason, "detail": detail]
      if let route { payload["route"] = route.toDictionary() }
      return ("suspended", payload)
    case let .error(code, message):
      return ("error", ["code": code, "message": message])
    }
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

private final class EventEmitter: @unchecked Sendable {
  private weak var module: T3HubVoiceModule?

  init(_ module: T3HubVoiceModule) {
    self.module = module
  }

  func emit(_ event: VoiceEvent) {
    DispatchQueue.main.async { [weak self] in
      guard let module = self?.module else { return }
      let (name, payload) = event.toPayload()
      if module.media?.consume(name, payload) != true { module.sendEvent(name, payload) }
    }
  }
}

/// Converts CoreAudio tap buffers into Sendable 16 kHz mono PCM16 Data on the serial tap thread.
private final class TapConverter: @unchecked Sendable {
  private let converter: AVAudioConverter
  private let outputFormat: AVAudioFormat
  private let targetSampleRate: Double

  init(converter: AVAudioConverter, outputFormat: AVAudioFormat, targetSampleRate: Double) {
    self.converter = converter
    self.outputFormat = outputFormat
    self.targetSampleRate = targetSampleRate
  }

  func convertToPcm16(_ input: AVAudioPCMBuffer) -> Data? {
    let ratio = targetSampleRate / max(1.0, input.format.sampleRate)
    let cap = max(320, Int(ceil(Double(input.frameLength) * ratio)) + 32)
    guard let out = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: AVAudioFrameCount(cap)) else {
      return nil
    }
    var fed = false
    var err: NSError?
    converter.convert(to: out, error: &err) { _, status in
      if fed { status.pointee = .noDataNow; return nil }
      fed = true
      status.pointee = .haveData
      return input
    }
    guard err == nil, out.frameLength > 0, let ptr = out.int16ChannelData?[0] else { return nil }
    return Data(bytes: ptr, count: Int(out.frameLength) * MemoryLayout<Int16>.size)
  }
}

/// Streaming MP3 decoder backed by AudioFileStream + AudioConverter so arbitrary chunk
/// boundaries decode cleanly into 16 kHz mono Float32 samples within a single generation.
private final class StreamingMp3Decoder {
  static let inputDrainedStatus: OSStatus = 0x7433_6472

  struct PacketSlice {
    let offset: Int
    let size: UInt32
    let variableFrames: UInt32
  }

  struct FeedContext {
    let basePtr: UnsafeRawPointer
    let packets: [PacketSlice]
    let sourceChannels: UInt32
    let packetDescPtr: UnsafeMutablePointer<AudioStreamPacketDescription>
    var index: Int = 0
  }

  private let targetSampleRate: Double
  private var streamID: AudioFileStreamID?
  private var converter: AudioConverterRef?
  private var sourceASBD = AudioStreamBasicDescription()
  private var decodedFloats: [Float] = []
  private var lastError: OSStatus = noErr
  private let packetDescPtr = UnsafeMutablePointer<AudioStreamPacketDescription>.allocate(capacity: 1)

  init(targetSampleRate: Double) {
    self.targetSampleRate = targetSampleRate
    packetDescPtr.initialize(to: AudioStreamPacketDescription())
  }

  deinit {
    reset()
    packetDescPtr.deinitialize(count: 1)
    packetDescPtr.deallocate()
  }

  func reset() {
    if let conv = converter {
      AudioConverterDispose(conv)
      converter = nil
    }
    if let sid = streamID {
      AudioFileStreamClose(sid)
      streamID = nil
    }
    sourceASBD = AudioStreamBasicDescription()
    decodedFloats.removeAll(keepingCapacity: false)
    lastError = noErr
  }

  func decode(chunk: Data) throws -> [Float] {
    if streamID == nil {
      var sid: AudioFileStreamID?
      let status = AudioFileStreamOpen(
        Unmanaged.passUnretained(self).toOpaque(),
        mp3PropertyListenerProc,
        mp3PacketsProc,
        kAudioFileMP3Type,
        &sid
      )
      guard status == noErr, let opened = sid else {
        throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
      }
      streamID = opened
    }
    guard let sid = streamID else {
      throw NSError(domain: "T3HubVoice", code: 5, userInfo: [NSLocalizedDescriptionKey: "MP3 stream failed to open."])
    }
    decodedFloats.removeAll(keepingCapacity: true)
    lastError = noErr
    let parseStatus: OSStatus = chunk.withUnsafeBytes { raw in
      guard let base = raw.baseAddress else { return noErr }
      return AudioFileStreamParseBytes(sid, UInt32(chunk.count), base, [])
    }
    if parseStatus != noErr {
      throw NSError(domain: NSOSStatusErrorDomain, code: Int(parseStatus))
    }
    if lastError != noErr {
      throw NSError(domain: NSOSStatusErrorDomain, code: Int(lastError))
    }
    return decodedFloats
  }

  fileprivate func handleProperty(_ stream: AudioFileStreamID, propertyID: AudioFileStreamPropertyID) {
    guard propertyID == kAudioFileStreamProperty_DataFormat else { return }
    var asbd = AudioStreamBasicDescription()
    var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
    let status = AudioFileStreamGetProperty(stream, kAudioFileStreamProperty_DataFormat, &size, &asbd)
    guard status == noErr else {
      lastError = status
      return
    }
    sourceASBD = asbd
    if let existing = converter {
      AudioConverterDispose(existing)
      converter = nil
    }
    var dst = AudioStreamBasicDescription(
      mSampleRate: targetSampleRate,
      mFormatID: kAudioFormatLinearPCM,
      mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
      mBytesPerPacket: 4,
      mFramesPerPacket: 1,
      mBytesPerFrame: 4,
      mChannelsPerFrame: 1,
      mBitsPerChannel: 32,
      mReserved: 0
    )
    var nextConv: AudioConverterRef?
    let convStatus = AudioConverterNew(&sourceASBD, &dst, &nextConv)
    guard convStatus == noErr, let created = nextConv else {
      lastError = convStatus
      return
    }
    converter = created
  }

  fileprivate func handlePackets(
    numberBytes: UInt32,
    numberPackets: UInt32,
    inputData: UnsafeRawPointer,
    packetDescriptions: UnsafeMutablePointer<AudioStreamPacketDescription>?
  ) {
    guard numberPackets > 0, let conv = converter else { return }
    var packets: [PacketSlice] = []
    packets.reserveCapacity(Int(numberPackets))
    if let descs = packetDescriptions {
      for i in 0..<Int(numberPackets) {
        let d = descs[i]
        if d.mDataByteSize > 0 {
          packets.append(PacketSlice(offset: Int(d.mStartOffset), size: d.mDataByteSize, variableFrames: d.mVariableFramesInPacket))
        }
      }
    } else if sourceASBD.mBytesPerPacket > 0 {
      let step = Int(sourceASBD.mBytesPerPacket)
      for i in 0..<Int(numberPackets) where (i + 1) * step <= Int(numberBytes) {
        packets.append(PacketSlice(offset: i * step, size: sourceASBD.mBytesPerPacket, variableFrames: 0))
      }
    }
    guard !packets.isEmpty else { return }

    var feed = FeedContext(
      basePtr: inputData,
      packets: packets,
      sourceChannels: max(1, sourceASBD.mChannelsPerFrame),
      packetDescPtr: packetDescPtr
    )
    var scratch = [Float](repeating: 0, count: 2048)
    withUnsafeMutablePointer(to: &feed) { feedPtr in
      while true {
        var outPackets = UInt32(scratch.count)
        let status: OSStatus = scratch.withUnsafeMutableBytes { outBytes in
          var outList = AudioBufferList(
            mNumberBuffers: 1,
            mBuffers: AudioBuffer(
              mNumberChannels: 1,
              mDataByteSize: UInt32(outBytes.count),
              mData: outBytes.baseAddress
            )
          )
          return AudioConverterFillComplexBuffer(conv, mp3InputDataProc, feedPtr, &outPackets, &outList, nil)
        }
        if outPackets > 0 {
          decodedFloats.append(contentsOf: scratch.prefix(Int(outPackets)))
        }
        if status == Self.inputDrainedStatus || outPackets == 0 {
          break
        }
        if status != noErr {
          lastError = status
          break
        }
      }
    }
  }
}

private func mp3PropertyListenerProc(
  _ clientData: UnsafeMutableRawPointer,
  _ audioFileStream: AudioFileStreamID,
  _ propertyID: AudioFileStreamPropertyID,
  _ ioFlags: UnsafeMutablePointer<AudioFileStreamPropertyFlags>
) {
  let decoder = Unmanaged<StreamingMp3Decoder>.fromOpaque(clientData).takeUnretainedValue()
  decoder.handleProperty(audioFileStream, propertyID: propertyID)
}

private func mp3PacketsProc(
  _ clientData: UnsafeMutableRawPointer,
  _ numberBytes: UInt32,
  _ numberPackets: UInt32,
  _ inputData: UnsafeRawPointer,
  _ packetDescriptions: UnsafeMutablePointer<AudioStreamPacketDescription>?
) {
  let decoder = Unmanaged<StreamingMp3Decoder>.fromOpaque(clientData).takeUnretainedValue()
  decoder.handlePackets(
    numberBytes: numberBytes,
    numberPackets: numberPackets,
    inputData: inputData,
    packetDescriptions: packetDescriptions
  )
}

private func mp3InputDataProc(
  _ converter: AudioConverterRef,
  _ ioNumberDataPackets: UnsafeMutablePointer<UInt32>,
  _ ioData: UnsafeMutablePointer<AudioBufferList>,
  _ outDataPacketDescription: UnsafeMutablePointer<UnsafeMutablePointer<AudioStreamPacketDescription>?>?,
  _ inUserData: UnsafeMutableRawPointer?
) -> OSStatus {
  guard let userData = inUserData else {
    ioNumberDataPackets.pointee = 0
    return StreamingMp3Decoder.inputDrainedStatus
  }
  let feedPtr = userData.assumingMemoryBound(to: StreamingMp3Decoder.FeedContext.self)
  guard feedPtr.pointee.index < feedPtr.pointee.packets.count else {
    ioNumberDataPackets.pointee = 0
    return StreamingMp3Decoder.inputDrainedStatus
  }
  let packet = feedPtr.pointee.packets[feedPtr.pointee.index]
  feedPtr.pointee.index += 1
  ioData.pointee.mNumberBuffers = 1
  ioData.pointee.mBuffers.mNumberChannels = feedPtr.pointee.sourceChannels
  ioData.pointee.mBuffers.mData = UnsafeMutableRawPointer(mutating: feedPtr.pointee.basePtr).advanced(by: packet.offset)
  ioData.pointee.mBuffers.mDataByteSize = packet.size
  feedPtr.pointee.packetDescPtr.pointee = AudioStreamPacketDescription(
    mStartOffset: 0,
    mVariableFramesInPacket: packet.variableFrames,
    mDataByteSize: packet.size
  )
  outDataPacketDescription?.pointee = feedPtr.pointee.packetDescPtr
  ioNumberDataPackets.pointee = 1
  return noErr
}

final class HubVoiceCore: @unchecked Sendable {
  private static let sampleRate: Double = 16_000
  private static let frameMs = 20
  private static let frameBytes = 640
  private static let preRollMaxFrames = 10
  private static let maxBatchFrames = 4

  private let queue = DispatchQueue(label: "com.t3tools.hubvoice.state")
  private var emitter: EventEmitter?
  private var engine: AVAudioEngine?
  private var playerNode: AVAudioPlayerNode?
  private var playoutFormat: AVAudioFormat?
  private var observers: [NSObjectProtocol] = []
  private var savedSession: SavedSession?
  private var config = VoiceConfig()
  private var voiceProcessingActive = false
  private var lastRouteWasPrivate = false
  private let mp3Decoder = StreamingMp3Decoder(targetSampleRate: sampleRate)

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

  fileprivate func setEmitter(_ emitter: EventEmitter?) {
    queue.sync { self.emitter = emitter }
  }

  func setMuted(_ muted: Bool) {
    queue.sync { applyMuteLocked(muted) }
  }

  func cancelPlayout(_ gen: Int) -> Int {
    queue.sync { cancelPlayoutLocked(gen) }
  }

  func currentRouteInfo() -> RouteInfo {
    let vpActive = queue.sync { voiceProcessingActive }
    return Self.readCurrentRoute(voiceProcessingActive: vpActive)
  }

  fileprivate func startSession(_ nextConfig: VoiceConfig) throws -> RouteInfo {
    stopSession()

    let session = AVAudioSession.sharedInstance()
    let prev = SavedSession(category: session.category, mode: session.mode, options: session.categoryOptions)
    // Capture prior session settings before any AVAudioSession mutation so mid-start failures restore cleanly.
    queue.sync { savedSession = prev }

    do {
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
      do {
        try audioEngine.inputNode.setVoiceProcessingEnabled(true)
        vpEnabled = true
      } catch {
        vpEnabled = false
      }

      guard
        let playFmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Self.sampleRate, channels: 1, interleaved: false),
        let capFmt = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Self.sampleRate, channels: 1, interleaved: true)
      else {
        throw NSError(domain: "T3HubVoice", code: 2, userInfo: [NSLocalizedDescriptionKey: "Failed to create 16 kHz formats."])
      }
      audioEngine.attach(player)
      audioEngine.connect(player, to: audioEngine.mainMixerNode, format: playFmt)
      audioEngine.connect(audioEngine.mainMixerNode, to: audioEngine.outputNode, format: nil)

      let inFmt = audioEngine.inputNode.outputFormat(forBus: 0)
      guard inFmt.sampleRate > 0, inFmt.channelCount > 0, let conv = AVAudioConverter(from: inFmt, to: capFmt) else {
        throw NSError(domain: "T3HubVoice", code: 3, userInfo: [NSLocalizedDescriptionKey: "Failed to create input resampler."])
      }
      let tapConverter = TapConverter(converter: conv, outputFormat: capFmt, targetSampleRate: Self.sampleRate)
      let initialRoute = Self.readCurrentRoute(voiceProcessingActive: vpEnabled)

      queue.sync {
        config = nextConfig
        engine = audioEngine
        playerNode = player
        playoutFormat = playFmt
        voiceProcessingActive = vpEnabled
        lastRouteWasPrivate = initialRoute.isPrivateRoute
        mp3Decoder.reset()
        phase = .live
        capture = .listening
        playout = .quiet
        activeGeneration = 0
        cancelledGenerations.removeAll()
        scheduledCount = 0
        playedMs = 0
        carryPcm.removeAll()
        preRoll.removeAll()
        pendingBatch.removeAll()
        frameSeq = 0
      }

      audioEngine.inputNode.installTap(onBus: 0, bufferSize: 1024, format: inFmt) { [weak self] buf, _ in
        guard let pcm = tapConverter.convertToPcm16(buf) else { return }
        self?.enqueueCapturedPcm(pcm)
      }
      registerObservers()
      audioEngine.prepare()
      let start = { @MainActor in
        guard UIApplication.shared.applicationState == .active,
              self.queue.sync(execute: { self.engine === audioEngine && self.phase == .live })
        else { throw NSError(domain: "T3HubVoice", code: 1) }
        try audioEngine.start()
      }
      if Thread.isMainThread {
        try MainActor.assumeIsolated { try start() }
      } else {
        try DispatchQueue.main.sync { try start() }
      }
      player.volume = 1.0
      player.play()
      return Self.readCurrentRoute(voiceProcessingActive: vpEnabled)
    } catch {
      stopSession()
      throw error
    }
  }

  func stopSession() {
    let prev: SavedSession? = queue.sync {
      let saved = savedSession
      savedSession = nil
      if case let .utterance(id, durationMs, _) = capture {
        emitLocked(.utterance(utteranceId: id, reason: "stopped", durationMs: durationMs))
      }
      phase = .idle
      capture = .listening
      playout = .quiet
      scheduledCount = 0
      voiceProcessingActive = false
      lastRouteWasPrivate = false
      mp3Decoder.reset()
      preRoll.removeAll()
      pendingBatch.removeAll()
      carryPcm.removeAll()
      observers.forEach { NotificationCenter.default.removeObserver($0) }
      observers.removeAll()
      playerNode?.stop()
      playerNode?.reset()
      playerNode = nil
      if let eng = engine {
        eng.inputNode.removeTap(onBus: 0)
        eng.stop()
        engine = nil
      }
      playoutFormat = nil
      return saved
    }
    if let prev {
      let session = AVAudioSession.sharedInstance()
      try? session.setCategory(prev.category, mode: prev.mode, options: prev.options)
      try? session.setActive(false, options: [.notifyOthersOnDeactivation])
    }
  }

  private func registerObservers() {
    let nc = NotificationCenter.default
    let routeObs = nc.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: nil) { [weak self] n in
      let raw = (n.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt) ?? 0
      self?.queue.async { [weak self] in
        guard let self, self.phase != .idle else { return }
        let route = Self.readCurrentRoute(voiceProcessingActive: self.voiceProcessingActive)
        self.emitLocked(.routeChange(route))
        let reason = AVAudioSession.RouteChangeReason(rawValue: raw)
        let leftPrivateRoute = self.lastRouteWasPrivate && !route.isPrivateRoute
        self.lastRouteWasPrivate = route.isPrivateRoute
        // Flush immediately before private playback can leak onto speakerphone.
        if reason == .oldDeviceUnavailable || leftPrivateRoute {
          let detail = reason == .oldDeviceUnavailable ? "oldDeviceUnavailable" : "privateRouteLost"
          self.suspendLocked(reason: "route", detail: detail, route: route)
        }
      }
    }
    let interruptObs = nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: nil) { [weak self] n in
      guard let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt else { return }
      self?.queue.async { [weak self] in
        guard let self, self.phase != .idle, let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        if type == .began {
          self.suspendLocked(reason: "interruption", detail: "began", route: nil)
        } else if type == .ended {
          let route = Self.readCurrentRoute(voiceProcessingActive: self.voiceProcessingActive)
          self.lastRouteWasPrivate = route.isPrivateRoute
          self.emitLocked(.routeChange(route))
        }
      }
    }
    queue.sync { observers = [routeObs, interruptObs] }
  }

  private func suspendLocked(reason: String, detail: String, route: RouteInfo?) {
    phase = .suspended
    flushPlayoutLocked()
    preRoll.removeAll()
    pendingBatch.removeAll()
    carryPcm.removeAll()
    if case let .utterance(id, durationMs, _) = capture {
      emitLocked(.utterance(utteranceId: id, reason: "suspended", durationMs: durationMs))
      capture = .listening
    }
    engine?.pause()
    emitLocked(.suspended(reason: reason, detail: detail, route: route))
  }

  private func applyMuteLocked(_ nextMuted: Bool) {
    preRoll.removeAll()
    pendingBatch.removeAll()
    carryPcm.removeAll()
    if nextMuted {
      if case let .utterance(id, durationMs, _) = capture {
        emitLocked(.utterance(utteranceId: id, reason: "muted", durationMs: durationMs))
      }
      if case let .ducked(gen, _, _) = playout {
        playout = .playing(gen: gen)
        playerNode?.volume = 1.0
        emitLocked(.bargeIn(kind: "restored", generation: gen, cutoffLatencyMs: 0))
      }
      capture = .muted
    } else if case .muted = capture {
      capture = .listening
    }
  }

  func enqueuePlayoutChunk(gen: Int, seq: Int, format: String, data: Data) throws -> Bool {
    guard seq >= 0, !data.isEmpty else { return false }
    return try queue.sync {
      guard phase == .live, gen > 0, gen >= activeGeneration, !cancelledGenerations.contains(gen), let player = playerNode else {
        return false
      }
      if gen > activeGeneration {
        // Flush prior generation cleanly so old callbacks cannot strand playing state or corrupt streaming decode.
        if activeGeneration > 0 {
          cancelledGenerations.insert(activeGeneration)
        }
        scheduledCount = 0
        playedMs = 0
        mp3Decoder.reset()
        player.stop()
        player.reset()
        player.volume = 1.0
        activeGeneration = gen
        playout = .quiet
      }

      let buf: AVAudioPCMBuffer?
      if format == "mp3" {
        let floats = try mp3Decoder.decode(chunk: data)
        if floats.isEmpty {
          // Valid streaming chunk that buffered a partial MPEG frame or header.
          return true
        }
        buf = try floatsToBuffer(floats)
      } else {
        buf = try pcm16ToFloat(data)
      }
      guard let readyBuf = buf else { return true }

      if case .quiet = playout {
        playout = .playing(gen: gen)
        player.volume = 1.0
      }
      if !player.isPlaying { player.play() }
      let chunkMs = Int((Double(readyBuf.frameLength) / Self.sampleRate) * 1000.0)
      scheduledCount += 1
      player.scheduleBuffer(readyBuf, completionCallbackType: .dataPlayedBack) { [weak self] _ in
        self?.queue.async { [weak self] in
          guard let self, self.activeGeneration == gen, !self.cancelledGenerations.contains(gen) else { return }
          self.playedMs += chunkMs
          self.scheduledCount = max(0, self.scheduledCount - 1)
          if self.scheduledCount == 0 {
            self.playout = .quiet
            self.emitLocked(.playoutDrained(generation: gen, seq: seq, playedMs: self.playedMs))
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
    playout = .quiet
    scheduledCount = 0
    mp3Decoder.reset()
    if let player = playerNode {
      player.stop()
      player.reset()
      player.volume = 1.0
      if phase == .live { player.play() }
    }
  }

  private func enqueueCapturedPcm(_ pcm: Data) {
    queue.async { [weak self] in
      guard let self, self.phase == .live else { return }
      if case .muted = self.capture { return }
      self.carryPcm.append(pcm)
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
        emitLocked(.bargeIn(kind: "ducked", generation: gen, cutoffLatencyMs: 0))
      }
      return
    case let .ducked(gen, candidateMs, startedNs):
      let elapsedMs = Int((DispatchTime.now().uptimeNanoseconds - startedNs) / 1_000_000)
      if !voiced {
        pushPreRoll(frame)
        playout = .playing(gen: gen)
        playerNode?.volume = 1.0
        emitLocked(.bargeIn(kind: "restored", generation: gen, cutoffLatencyMs: elapsedMs))
        return
      }
      if candidateMs + Self.frameMs < config.bargeInConfirmMs {
        pushPreRoll(frame)
        playout = .ducked(gen: gen, candidateMs: candidateMs + Self.frameMs, startedNs: startedNs)
        return
      }
      flushPlayoutLocked()
      emitLocked(.bargeIn(kind: "confirmed", generation: gen, cutoffLatencyMs: elapsedMs))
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
        emitLocked(.utterance(utteranceId: id, reason: nextDur >= config.maxUtteranceMs ? "cap" : "endpoint", durationMs: nextDur))
        capture = .listening
        preRoll.removeAll()
      }
    }
  }

  private func pushPreRoll(_ frame: Data) {
    preRoll.append(frame)
    if preRoll.count > Self.preRollMaxFrames {
      preRoll.removeFirst(preRoll.count - Self.preRollMaxFrames)
    }
  }

  private func startUtteranceLocked(_ first: Data) {
    utteranceCounter += 1
    frameSeq = 0
    let id = "utt-\(utteranceCounter)"
    let drained = preRoll
    preRoll.removeAll()
    let dur = (drained.count + 1) * Self.frameMs
    capture = .utterance(id: id, durationMs: dur, quietMs: 0)
    emitLocked(.utterance(utteranceId: id, reason: "started", durationMs: dur))
    for i in stride(from: 0, to: drained.count, by: Self.maxBatchFrames) {
      let slice = drained[i..<min(drained.count, i + Self.maxBatchFrames)]
      var combined = Data()
      slice.forEach { combined.append($0) }
      frameSeq += 1
      emitLocked(
        .captureFrame(
          utteranceId: id,
          seq: frameSeq,
          pcm16: combined,
          durationMs: slice.count * Self.frameMs,
          rmsDbfs: Self.rmsDbfs(combined),
          isPreRoll: true
        )
      )
    }
    pendingBatch = [first]
  }

  private func flushBatchLocked(id: String, rms: Double, isPreRoll: Bool) {
    guard !pendingBatch.isEmpty else { return }
    var combined = Data()
    pendingBatch.forEach { combined.append($0) }
    let dur = pendingBatch.count * Self.frameMs
    pendingBatch.removeAll()
    frameSeq += 1
    emitLocked(.captureFrame(utteranceId: id, seq: frameSeq, pcm16: combined, durationMs: dur, rmsDbfs: rms, isPreRoll: isPreRoll))
  }

  private func emitLocked(_ event: VoiceEvent) {
    emitter?.emit(event)
  }

  private static func readCurrentRoute(voiceProcessingActive: Bool) -> RouteInfo {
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
    return RouteInfo(
      inputName: route.inputs.first?.portName ?? "unknown",
      outputName: out?.portName ?? "unknown",
      kind: kind,
      isPrivateRoute: priv,
      voiceProcessingActive: voiceProcessingActive
    )
  }

  private func pcm16ToFloat(_ data: Data) throws -> AVAudioPCMBuffer {
    let count = data.count / 2
    guard
      count > 0,
      let fmt = playoutFormat,
      let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(count)),
      let dst = buf.floatChannelData?[0]
    else {
      throw NSError(domain: "T3HubVoice", code: 4, userInfo: [NSLocalizedDescriptionKey: "Invalid PCM16 playout buffer."])
    }
    buf.frameLength = AVAudioFrameCount(count)
    data.withUnsafeBytes { raw in
      let src = raw.bindMemory(to: Int16.self)
      for i in 0..<count { dst[i] = Float(Int16(littleEndian: src[i])) / 32_768.0 }
    }
    return buf
  }

  private func floatsToBuffer(_ floats: [Float]) throws -> AVAudioPCMBuffer {
    guard
      !floats.isEmpty,
      let fmt = playoutFormat,
      let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(floats.count)),
      let dst = buf.floatChannelData?[0]
    else {
      throw NSError(domain: "T3HubVoice", code: 6, userInfo: [NSLocalizedDescriptionKey: "Invalid decoded MP3 playout buffer."])
    }
    buf.frameLength = AVAudioFrameCount(floats.count)
    floats.withUnsafeBufferPointer { src in
      guard let base = src.baseAddress else { return }
      dst.update(from: base, count: floats.count)
    }
    return buf
  }

  private static func rmsDbfs(_ data: Data) -> Double {
    let count = data.count / 2
    guard count > 0 else { return -160.0 }
    var sumSq = 0.0
    data.withUnsafeBytes { raw in
      let samples = raw.bindMemory(to: Int16.self)
      for i in 0..<count {
        let s = Double(Int16(littleEndian: samples[i])) / 32_768.0
        sumSq += s * s
      }
    }
    let rms = sqrt(sumSq / Double(count))
    return rms <= 1e-8 ? -160.0 : 20.0 * log10(rms)
  }
}

public final class T3HubVoiceModule: Module {
  private let core = HubVoiceCore()
  fileprivate var media: HubMedia?

  public func definition() -> ModuleDefinition {
    let core = self.core

    Name("T3HubVoice")
    Events("media", "captureFrame", "utterance", "bargeIn", "playoutDrained", "routeChange", "suspended", "error")

    OnCreate {
      core.setEmitter(EventEmitter(self))
    }

    Function("canLock") { HubMedia.available }
    Function("openMedia") { (id: String, url: String, labels: [String: String], activity: String, proofKey: [String: String]) in
      DispatchQueue.main.async { [weak self] in
        guard let self else { return }
        self.media?.finish()
        let transport = HubMedia(id: id, url: url, labels: labels, activity: activity, proofKey: proofKey, core: core) { [weak self] type, data in
          self?.sendEvent("media", ["id": id, "type": type, "data": data])
        }
        self.media = transport
        transport.connect()
      }
    }
    Function("mediaCommand") { (id: String, command: String) in
      DispatchQueue.main.async { [weak self] in
        guard let self, self.media?.id == id else { return }
        self.media?.command(command)
        if command == "close" { self.media = nil }
      }
    }
    Function("getCapabilities") { () -> [String: Any] in
      [
        "available": true,
        "platform": "ios",
        "voiceProcessing": true,
        "hardwareAec": true,
        "hardwareNs": true,
        "bluetoothHfp": true,
        "bluetoothBle": false,
      ]
    }
    AsyncFunction("start") { (raw: [String: Any]) async throws -> [String: Any] in
      let config = VoiceConfig(raw)
      let isActive = await MainActor.run { UIApplication.shared.applicationState == .active }
      guard isActive else {
        throw NSError(
          domain: "T3HubVoice",
          code: 1,
          userInfo: [NSLocalizedDescriptionKey: "Cannot start duplex microphone unless app is active in the foreground."]
        )
      }
      return try core.startSession(config).toDictionary()
    }
    AsyncFunction("stop") { core.stopSession() }
    AsyncFunction("setMuted") { (muted: Bool) in core.setMuted(muted) }
    AsyncFunction("enqueuePlayout") { (gen: Int, seq: Int, format: String, bytes: Uint8Array) throws -> Bool in
      let data = Data(bytes: bytes.rawPointer, count: bytes.byteLength)
      return try core.enqueuePlayoutChunk(gen: gen, seq: seq, format: format, data: data)
    }
    AsyncFunction("cancelPlayout") { (gen: Int) -> Int in core.cancelPlayout(gen) }
    AsyncFunction("getRouteInfo") { () -> [String: Any] in core.currentRouteInfo().toDictionary() }
    OnDestroy {
      let transport = self.media
      DispatchQueue.main.async { transport?.finish() }
      core.setEmitter(nil)
      core.stopSession()
    }
  }
}
