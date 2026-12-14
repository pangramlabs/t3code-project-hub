import { describe, expect, it, vi } from "vite-plus/test";

import { createHubCallCapture, HubCallCaptureError } from "./capture";
import { createHubCallPlayout, type HubCallPlayoutBackend } from "./playout";
import {
  HUB_CALL_MAX_BATCH_BYTES,
  HUB_CALL_SAMPLE_RATE,
  HUB_CALL_VAD_FRAME_SAMPLES,
  HubCallVadProcessor,
} from "./worklet";

function makeFrame(amplitude: number, sampleCount = HUB_CALL_VAD_FRAME_SAMPLES): Float32Array {
  const frame = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    frame[i] = i % 2 === 0 ? amplitude : -amplitude;
  }
  return frame;
}

describe("HubCallVadProcessor", () => {
  it("keeps 200ms local pre-roll, uploads 40-80ms PCM16 batches <=2,560 B, and endpoints after ~350ms quiet", () => {
    const vad = new HubCallVadProcessor(HUB_CALL_SAMPLE_RATE);

    // Feed 15 quiet 20ms frames (300ms) -> only last 10 frames (200ms) retained locally.
    for (let i = 0; i < 15; i += 1) {
      const events = vad.push(makeFrame(0));
      expect(events.some((e) => e.type === "pcm16" || e.type === "speech_start")).toBe(false);
    }
    expect(vad.bufferedPreRollFrames).toBe(10);

    // Feed 6 voiced 20ms frames (120ms) -> emits speech_start + pre-roll + voiced PCM16 batches <= 2,560 B.
    const pcmBatches: Array<Uint8Array> = [];
    let startedId: number | null = null;
    for (let i = 0; i < 6; i += 1) {
      for (const ev of vad.push(makeFrame(0.2))) {
        if (ev.type === "speech_start") startedId = ev.utteranceId;
        if (ev.type === "pcm16") pcmBatches.push(ev.bytes);
      }
    }
    expect(startedId).toBe(1);
    expect(pcmBatches.length).toBeGreaterThanOrEqual(4);
    for (const batch of pcmBatches) {
      expect(batch.byteLength).toBeGreaterThan(0);
      expect(batch.byteLength).toBeLessThanOrEqual(HUB_CALL_MAX_BATCH_BYTES);
      expect(batch.byteLength % 2).toBe(0);
    }

    // Feed 18 quiet 20ms frames (360ms >= ~350ms) -> endpoints cleanly.
    let endedReason: string | null = null;
    for (let i = 0; i < 18; i += 1) {
      for (const ev of vad.push(makeFrame(0))) {
        if (ev.type === "pcm16") {
          expect(ev.bytes.byteLength).toBeLessThanOrEqual(HUB_CALL_MAX_BATCH_BYTES);
          pcmBatches.push(ev.bytes);
        }
        if (ev.type === "speech_end") endedReason = ev.reason;
      }
    }
    expect(endedReason).toBe("endpoint");
  });

  it("caps utterances at 45s max duration including 200ms pre-roll and emits zero level events", () => {
    const vad = new HubCallVadProcessor(HUB_CALL_SAMPLE_RATE, { maxUtteranceMs: 400 });
    // Fill full 200ms pre-roll (10 quiet frames) first.
    for (let i = 0; i < 12; i += 1) {
      const quietEvents = vad.push(makeFrame(0));
      expect(quietEvents.some((e) => (e as { type: string }).type === "level")).toBe(false);
    }
    expect(vad.bufferedPreRollFrames).toBe(10);

    let endedReason: string | null = null;
    let totalPcm16Bytes = 0;
    for (let i = 0; i < 20; i += 1) {
      for (const ev of vad.push(makeFrame(0.2))) {
        expect((ev as { type: string }).type).not.toBe("level");
        if (ev.type === "pcm16") totalPcm16Bytes += ev.bytes.byteLength;
        if (ev.type === "speech_end") endedReason = ev.reason;
      }
      if (endedReason !== null) break;
    }
    expect(endedReason).toBe("max_duration");
    // 400ms @ 16 kHz mono Int16LE = 12,800 B max (strictly counting 200ms pre-roll toward cap).
    expect(totalPcm16Bytes).toBeLessThanOrEqual((400 / 1_000) * HUB_CALL_SAMPLE_RATE * 2);
  });

  it("ducks immediately on near-end speech during playout, restores on false trigger, and confirms over 80-120ms", () => {
    const vad = new HubCallVadProcessor(HUB_CALL_SAMPLE_RATE, { bargeInConfirmMs: 100 });
    vad.setPlayoutActive(true);

    // 40ms transient noise (2 frames < 100ms) followed by quiet -> duck then restore, ZERO upload.
    const transientEvents = [
      ...vad.push(makeFrame(0.2)),
      ...vad.push(makeFrame(0.2)),
      ...vad.push(makeFrame(0)),
    ];
    expect(transientEvents.map((e) => e.type)).toContain("barge_in_duck");
    expect(transientEvents.map((e) => e.type)).toContain("barge_in_restore");
    expect(transientEvents.some((e) => e.type === "barge_in_confirmed")).toBe(false);
    expect(transientEvents.some((e) => e.type === "pcm16")).toBe(false);

    // Sustained 100ms (5 voiced 20ms frames) -> confirms barge-in and starts uploading with pre-roll.
    const confirmedEvents = [];
    for (let i = 0; i < 5; i += 1) {
      confirmedEvents.push(...vad.push(makeFrame(0.25)));
    }
    expect(confirmedEvents.map((e) => e.type)).toContain("barge_in_duck");
    expect(confirmedEvents.map((e) => e.type)).toContain("barge_in_confirmed");
    expect(confirmedEvents.map((e) => e.type)).toContain("speech_start");
    expect(confirmedEvents.some((e) => e.type === "pcm16")).toBe(true);
  });

  it("discards 200ms pre-roll and open capture at source when muted", () => {
    const vad = new HubCallVadProcessor(HUB_CALL_SAMPLE_RATE);
    for (let i = 0; i < 6; i += 1) vad.push(makeFrame(0));
    expect(vad.bufferedPreRollFrames).toBe(6);

    vad.push(makeFrame(0.2));
    const muteEvents = vad.setMuted(true);
    expect(muteEvents).toEqual([{ type: "utterance_aborted", utteranceId: 1 }]);
    expect(vad.bufferedPreRollFrames).toBe(0);
    expect(vad.push(makeFrame(0.3))).toEqual([]);
  });
});

describe("createHubCallPlayout", () => {
  it("ducks, restores, flushes cancelled generations, drops late chunks, and emits playout.drained", async () => {
    let nowSec = 0;
    let currentGain = 1;
    const endedCallbacks: Array<() => void> = [];
    const stoppedCount = { value: 0 };

    const backend: HubCallPlayoutBackend = {
      currentTimeSeconds: () => nowSec,
      setGain: (gain) => {
        currentGain = gain;
      },
      decodeAndSchedule: async (_audio, startTimeSeconds, onEnded) => {
        endedCallbacks.push(onEnded);
        return {
          durationSeconds: 0.5,
          startTimeSeconds,
          stop: () => {
            stoppedCount.value += 1;
          },
        };
      },
      suspend: async () => {},
      resume: async () => {},
      close: async () => {},
    };

    const drained: Array<{ turnId: string; generation: number }> = [];
    const playout = createHubCallPlayout({
      backend,
      onPlayoutDrained: (turnId, generation) => drained.push({ turnId, generation }),
    });

    await playout.enqueue({
      turnId: "turn-1",
      generation: 1,
      seq: 1,
      audio: new Uint8Array([1, 2, 3]),
    });
    expect(playout.isPlaying()).toBe(true);

    playout.duck();
    expect(currentGain).toBeLessThan(0.5);
    playout.restore();
    expect(currentGain).toBe(1);

    nowSec = 0.25;
    const flushed = playout.flush(1);
    expect(flushed).toEqual({ playedMs: 250, clauseSeq: undefined });
    expect(stoppedCount.value).toBe(1);
    expect(playout.isPlaying()).toBe(false);

    // Late chunk for cancelled generation 1 must be dropped without scheduling.
    const beforeCallbacks = endedCallbacks.length;
    await playout.enqueue({
      turnId: "turn-1",
      generation: 1,
      seq: 2,
      audio: new Uint8Array([4, 5, 6]),
    });
    expect(endedCallbacks.length).toBe(beforeCallbacks);

    // Generation 2 plays and emits playout.drained once finished.
    await playout.enqueue({
      turnId: "turn-2",
      generation: 2,
      seq: 3,
      audio: new Uint8Array([7, 8, 9]),
    });
    endedCallbacks.at(-1)?.();
    expect(drained).toEqual([{ turnId: "turn-2", generation: 2 }]);
    await playout.close();
  });

  it("decodes complete per-clause segments and clears playing state cleanly when decodeAudioData rejects", async () => {
    const decodedBuffers: Array<Uint8Array> = [];
    let failDecode = false;
    const endedCallbacks: Array<() => void> = [];
    const stateChanges: Array<boolean> = [];
    const drained: Array<{
      readonly turnId: string;
      readonly generation: number;
      readonly clauseSeq?: number | undefined;
      readonly decodeFailed?: boolean | undefined;
    }> = [];

    const playout = createHubCallPlayout({
      backend: {
        currentTimeSeconds: () => 0,
        setGain: () => {},
        decodeAndSchedule: async (audio, startTimeSeconds, onEnded) => {
          decodedBuffers.push(audio);
          if (failDecode) {
            throw new Error("corrupt mp3");
          }
          endedCallbacks.push(onEnded);
          return { durationSeconds: 0.4, startTimeSeconds, stop: () => {} };
        },
        suspend: async () => {},
        resume: async () => {},
        close: async () => {},
      },
      onPlayoutStateChange: (playing) => stateChanges.push(playing),
      onPlayoutDrained: (turnId, generation, clauseSeq, meta) =>
        drained.push({ turnId, generation, clauseSeq, decodeFailed: meta?.decodeFailed }),
    });

    // Multi-chunk clause 1 buffers until commitClause decodes the complete concatenated segment.
    playout.appendChunk?.({
      turnId: "turn-1",
      generation: 1,
      seq: 1,
      audio: new Uint8Array([1, 2]),
    });
    playout.appendChunk?.({
      turnId: "turn-1",
      generation: 1,
      seq: 2,
      audio: new Uint8Array([3, 4]),
    });
    expect(decodedBuffers).toHaveLength(0);

    await playout.commitClause?.({ turnId: "turn-1", generation: 1, clauseSeq: 1 });
    expect(decodedBuffers).toHaveLength(1);
    expect(Array.from(decodedBuffers[0]!)).toEqual([1, 2, 3, 4]);
    expect(playout.isPlaying()).toBe(true);

    // Clause 2 decode failure while clause 1 is active settles cleanly once clause 1 ends without wedging playing=true.
    failDecode = true;
    playout.appendChunk?.({
      turnId: "turn-1",
      generation: 1,
      seq: 3,
      audio: new Uint8Array([9, 9]),
    });
    await playout.commitClause?.({ turnId: "turn-1", generation: 1, clauseSeq: 2 });
    endedCallbacks[0]?.();
    expect(playout.isPlaying()).toBe(false);
    expect(drained).toEqual([
      { turnId: "turn-1", generation: 1, clauseSeq: 1, decodeFailed: undefined },
      { turnId: "turn-1", generation: 1, clauseSeq: 2, decodeFailed: true },
    ]);

    // Standalone decode failure when idle never wedges playing=true and notifies drain immediately.
    playout.appendChunk?.({
      turnId: "turn-2",
      generation: 2,
      seq: 4,
      audio: new Uint8Array([8, 8]),
    });
    await playout.commitClause?.({ turnId: "turn-2", generation: 2, clauseSeq: 1 });
    expect(playout.isPlaying()).toBe(false);
    expect(drained.at(-1)).toEqual({
      turnId: "turn-2",
      generation: 2,
      clauseSeq: 1,
      decodeFailed: true,
    });
    expect(stateChanges).toEqual([true, false]);
    await playout.close();
  });

  it("reports per-clause playedMs and clauseSeq from flush() only when a clause has started audible playback", async () => {
    let nowSec = 0;
    let failDecode = false;
    let forceFutureStart: number | null = null;
    const endedCallbacks: Array<() => void> = [];

    const playout = createHubCallPlayout({
      backend: {
        currentTimeSeconds: () => nowSec,
        setGain: () => {},
        decodeAndSchedule: async (_audio, startTimeSeconds, onEnded) => {
          if (failDecode) {
            throw new Error("corrupt audio");
          }
          endedCallbacks.push(onEnded);
          return {
            durationSeconds: 0.5,
            startTimeSeconds: forceFutureStart ?? startTimeSeconds,
            stop: () => {},
          };
        },
        suspend: async () => {},
        resume: async () => {},
        close: async () => {},
      },
    });

    // Clause 1 plays from 0..0.5s and finishes cleanly.
    playout.appendChunk?.({ turnId: "turn-1", generation: 1, seq: 1, audio: new Uint8Array([1]) });
    await playout.commitClause?.({ turnId: "turn-1", generation: 1, clauseSeq: 1 });
    nowSec = 0.5;
    endedCallbacks[0]?.();

    // Clause 2 is only partially buffered (not yet committed/started): flush must NOT report turn-wide elapsed time.
    playout.appendChunk?.({ turnId: "turn-1", generation: 1, seq: 2, audio: new Uint8Array([2]) });
    expect(playout.flush(1)).toEqual({ playedMs: 0, clauseSeq: undefined });

    // Generation 2: clause 1 finishes; clause 2 is scheduled in the future (start = 2.0 while now = 1.0) -> 0ms.
    nowSec = 0.5;
    playout.appendChunk?.({ turnId: "turn-2", generation: 2, seq: 3, audio: new Uint8Array([3]) });
    await playout.commitClause?.({ turnId: "turn-2", generation: 2, clauseSeq: 1 });
    nowSec = 1.0;
    endedCallbacks[1]?.();
    forceFutureStart = 2.0;
    playout.appendChunk?.({ turnId: "turn-2", generation: 2, seq: 4, audio: new Uint8Array([4]) });
    await playout.commitClause?.({ turnId: "turn-2", generation: 2, clauseSeq: 2 });
    expect(playout.flush(2)).toEqual({ playedMs: 0, clauseSeq: undefined });
    forceFutureStart = null;

    // Generation 3: clause 1 finishes; clause 2 fails decode -> 0ms.
    nowSec = 2.0;
    playout.appendChunk?.({ turnId: "turn-3", generation: 3, seq: 5, audio: new Uint8Array([5]) });
    await playout.commitClause?.({ turnId: "turn-3", generation: 3, clauseSeq: 1 });
    nowSec = 2.5;
    endedCallbacks[3]?.();
    failDecode = true;
    playout.appendChunk?.({ turnId: "turn-3", generation: 3, seq: 6, audio: new Uint8Array([6]) });
    await playout.commitClause?.({ turnId: "turn-3", generation: 3, clauseSeq: 2 });
    expect(playout.flush(3)).toEqual({ playedMs: 0, clauseSeq: undefined });
    failDecode = false;

    // Generation 4: clause 1 finishes; clause 2 starts audible playback -> flush reports clause 2 playedMs & clauseSeq.
    nowSec = 3.0;
    playout.appendChunk?.({ turnId: "turn-4", generation: 4, seq: 7, audio: new Uint8Array([7]) });
    await playout.commitClause?.({ turnId: "turn-4", generation: 4, clauseSeq: 1 });
    nowSec = 3.5;
    endedCallbacks[4]?.();
    playout.appendChunk?.({ turnId: "turn-4", generation: 4, seq: 8, audio: new Uint8Array([8]) });
    await playout.commitClause?.({ turnId: "turn-4", generation: 4, clauseSeq: 2 });
    nowSec = 3.68;
    expect(playout.flush(4)).toEqual({ playedMs: 180, clauseSeq: 2 });

    await playout.close();
  });
});

describe("createHubCallCapture", () => {
  it("classifies denied mic permission cleanly and enforces echoCancellation: true", async () => {
    const playout = createHubCallPlayout({
      backend: {
        currentTimeSeconds: () => 0,
        setGain: () => {},
        decodeAndSchedule: async () => ({
          durationSeconds: 0,
          startTimeSeconds: 0,
          stop: () => {},
        }),
        suspend: async () => {},
        resume: async () => {},
        close: async () => {},
      },
    });
    const receivedConstraints: Array<MediaStreamConstraints> = [];
    const capture = createHubCallCapture({
      playout,
      getMicrophoneId: async () => "",
      getUserMedia: async (constraints) => {
        receivedConstraints.push(constraints);
        throw new DOMException("Permission denied", "NotAllowedError");
      },
      callbacks: {
        onUtteranceStart: vi.fn(),
        onPcm16Frame: vi.fn(),
        onUtteranceEnd: vi.fn(),
        onBargeInConfirmed: vi.fn(),
        onSuspend: vi.fn(),
        onError: vi.fn(),
      },
    });

    await expect(capture.start(false)).rejects.toThrow(HubCallCaptureError);
    try {
      await capture.start(false);
    } catch (err) {
      expect(err).toBeInstanceOf(HubCallCaptureError);
      expect((err as HubCallCaptureError).code).toBe("mic_permission_denied");
    }
    expect(receivedConstraints[0]?.audio).toMatchObject({ echoCancellation: true });
    await capture.dispose();
  });

  it("suspends and disables mic tracks when window hides (minimized Electron) or route ends", async () => {
    const trackListeners = new Map<string, () => void>();
    const fakeTrack = {
      enabled: true,
      stop: vi.fn(),
      addEventListener: (event: string, listener: () => void) => {
        trackListeners.set(event, listener);
      },
      removeEventListener: (event: string) => {
        trackListeners.delete(event);
      },
    };
    const fakeStream = {
      getTracks: () => [fakeTrack],
    } as unknown as MediaStream;

    const postedCommands: Array<unknown> = [];
    const fakeWorkletPort = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      postMessage: (data: unknown) => postedCommands.push(data),
      close: vi.fn(),
    };
    const origWorkletNode = globalThis.AudioWorkletNode;
    class FakeAudioWorkletNode {
      readonly port = fakeWorkletPort;
      onprocessorerror: (() => void) | null = null;
      connect = vi.fn();
      disconnect = vi.fn();
    }
    Object.defineProperty(globalThis, "AudioWorkletNode", {
      value: FakeAudioWorkletNode,
      configurable: true,
      writable: true,
    });

    const suspendAudioCtx = vi.fn(async () => {});
    const closeAudioCtx = vi.fn(async () => {});
    const fakeCtx = {
      state: "running",
      destination: {},
      audioWorklet: { addModule: vi.fn(async () => {}) },
      createMediaStreamSource: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
      suspend: suspendAudioCtx,
      resume: vi.fn(async () => {}),
      close: closeAudioCtx,
    } as unknown as AudioContext;

    const suspendedReasons: Array<string> = [];
    const playout = createHubCallPlayout({
      backend: {
        currentTimeSeconds: () => 0,
        setGain: () => {},
        decodeAndSchedule: async () => ({
          durationSeconds: 0,
          startTimeSeconds: 0,
          stop: () => {},
        }),
        suspend: async () => {},
        resume: async () => {},
        close: async () => {},
      },
    });

    try {
      const capture = createHubCallCapture({
        playout,
        getMicrophoneId: async () => "",
        getUserMedia: async () => fakeStream,
        createAudioContext: () => fakeCtx,
        workletModuleUrl: "mock://worklet",
        callbacks: {
          onUtteranceStart: vi.fn(),
          onPcm16Frame: vi.fn(),
          onUtteranceEnd: vi.fn(),
          onBargeInConfirmed: vi.fn(),
          onSuspend: (reason) => suspendedReasons.push(reason),
          onError: vi.fn(),
        },
      });

      await capture.start(false);
      expect(fakeTrack.enabled).toBe(true);

      // Simulate audio route end (e.g. headset unplugged).
      trackListeners.get("ended")?.();
      await vi.waitFor(() => expect(suspendedReasons).toEqual(["route"]));
      expect(fakeTrack.enabled).toBe(false);
      expect(postedCommands).toContainEqual({ type: "flush" });

      await expect(capture.resume()).resolves.toBe(true);
      expect(fakeTrack.enabled).toBe(true);

      // Simulate minimized Electron / hidden window.
      await capture.suspend("interruption");
      expect(fakeTrack.enabled).toBe(false);
      expect(suspendedReasons).toEqual(["route", "interruption"]);

      await capture.dispose();
      expect(fakeTrack.stop).toHaveBeenCalledTimes(1);
      expect(closeAudioCtx).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(globalThis, "AudioWorkletNode", {
        value: origWorkletNode,
        configurable: true,
        writable: true,
      });
    }
  });

  it("reacquires a fresh mic stream on resume after track readyState becomes ended and stays suspended on failure", async () => {
    const createTrack = () => {
      const listeners = new Map<string, () => void>();
      const track = {
        enabled: true,
        readyState: "live" as "live" | "ended",
        stop: vi.fn(() => {
          track.readyState = "ended";
        }),
        addEventListener: (event: string, listener: () => void) => {
          listeners.set(event, listener);
        },
        removeEventListener: (event: string) => {
          listeners.delete(event);
        },
        fireEnded: () => {
          track.readyState = "ended";
          listeners.get("ended")?.();
        },
      };
      return track;
    };

    const track1 = createTrack();
    const track2 = createTrack();
    let getUserMediaCalls = 0;
    let failNextMic = false;
    const getUserMedia = vi.fn(async () => {
      getUserMediaCalls += 1;
      if (failNextMic) {
        throw new DOMException("No device", "NotFoundError");
      }
      const track = getUserMediaCalls === 1 ? track1 : track2;
      return { getTracks: () => [track] } as unknown as MediaStream;
    });

    const origWorkletNode = globalThis.AudioWorkletNode;
    class FakeAudioWorkletNode {
      readonly port = {
        onmessage: null as ((event: MessageEvent) => void) | null,
        postMessage: vi.fn(),
        close: vi.fn(),
      };
      onprocessorerror: (() => void) | null = null;
      connect = vi.fn();
      disconnect = vi.fn();
    }
    Object.defineProperty(globalThis, "AudioWorkletNode", {
      value: FakeAudioWorkletNode,
      configurable: true,
      writable: true,
    });

    const createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
    const fakeCtx = {
      state: "running",
      destination: {},
      audioWorklet: { addModule: vi.fn(async () => {}) },
      createMediaStreamSource,
      suspend: vi.fn(async () => {}),
      resume: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    } as unknown as AudioContext;

    const playout = createHubCallPlayout({
      backend: {
        currentTimeSeconds: () => 0,
        setGain: () => {},
        decodeAndSchedule: async () => ({
          durationSeconds: 0,
          startTimeSeconds: 0,
          stop: () => {},
        }),
        suspend: async () => {},
        resume: async () => {},
        close: async () => {},
      },
    });

    const suspendedReasons: Array<string> = [];
    try {
      const capture = createHubCallCapture({
        playout,
        getMicrophoneId: async () => "",
        getUserMedia,
        createAudioContext: () => fakeCtx,
        workletModuleUrl: "mock://worklet",
        callbacks: {
          onUtteranceStart: vi.fn(),
          onPcm16Frame: vi.fn(),
          onUtteranceEnd: vi.fn(),
          onBargeInConfirmed: vi.fn(),
          onSuspend: (reason) => suspendedReasons.push(reason),
          onError: vi.fn(),
        },
      });

      await capture.start(false);
      expect(getUserMediaCalls).toBe(1);
      expect(createMediaStreamSource).toHaveBeenCalledTimes(1);

      track1.fireEnded();
      await vi.waitFor(() => expect(suspendedReasons).toEqual(["route"]));

      failNextMic = true;
      await expect(capture.resume()).rejects.toThrow(HubCallCaptureError);
      failNextMic = false;

      await expect(capture.resume()).resolves.toBe(true);
      expect(track2.enabled).toBe(true);
      expect(createMediaStreamSource).toHaveBeenCalledTimes(2);
      await capture.dispose();
    } finally {
      Object.defineProperty(globalThis, "AudioWorkletNode", {
        value: origWorkletNode,
        configurable: true,
        writable: true,
      });
    }
  });

  it("suspends cleanly and never starts recording if window hides during getUserMedia startup", async () => {
    const docListeners = new Map<string, () => void>();
    let hidden = false;
    const origDoc = globalThis.document;
    Object.defineProperty(globalThis, "document", {
      value: {
        get hidden() {
          return hidden;
        },
        get visibilityState() {
          return hidden ? "hidden" : "visible";
        },
        addEventListener: (event: string, listener: () => void) => {
          docListeners.set(event, listener);
        },
        removeEventListener: (event: string) => {
          docListeners.delete(event);
        },
      },
      configurable: true,
      writable: true,
    });

    const micTrack = {
      enabled: true,
      readyState: "live",
      stop: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const enteredGetUserMedia = Promise.withResolvers<void>();
    const releaseMic = Promise.withResolvers<MediaStream>();
    const createAudioContext = vi.fn();
    const suspendedReasons: Array<string> = [];

    const playout = createHubCallPlayout({
      backend: {
        currentTimeSeconds: () => 0,
        setGain: () => {},
        decodeAndSchedule: async () => ({
          durationSeconds: 0,
          startTimeSeconds: 0,
          stop: () => {},
        }),
        suspend: async () => {},
        resume: async () => {},
        close: async () => {},
      },
    });

    try {
      const capture = createHubCallCapture({
        playout,
        getMicrophoneId: async () => "",
        getUserMedia: () => {
          enteredGetUserMedia.resolve();
          return releaseMic.promise;
        },
        createAudioContext: createAudioContext as unknown as () => AudioContext,
        workletModuleUrl: "mock://worklet",
        callbacks: {
          onUtteranceStart: vi.fn(),
          onPcm16Frame: vi.fn(),
          onUtteranceEnd: vi.fn(),
          onBargeInConfirmed: vi.fn(),
          onSuspend: (reason) => suspendedReasons.push(reason),
          onError: vi.fn(),
        },
      });

      const startPromise = capture.start(false);
      await enteredGetUserMedia.promise;
      expect(docListeners.has("visibilitychange")).toBe(true);

      hidden = true;
      docListeners.get("visibilitychange")?.();
      releaseMic.resolve({ getTracks: () => [micTrack] } as unknown as MediaStream);
      await startPromise;

      expect(suspendedReasons).toEqual(["interruption"]);
      expect(micTrack.stop).toHaveBeenCalledTimes(1);
      expect(createAudioContext).not.toHaveBeenCalled();
      await capture.dispose();
    } finally {
      Object.defineProperty(globalThis, "document", {
        value: origDoc,
        configurable: true,
        writable: true,
      });
    }
  });

  it("stops every acquired microphone track when audioWorklet.addModule rejects on start() and on resume()", async () => {
    const playout = createHubCallPlayout({
      backend: {
        currentTimeSeconds: () => 0,
        setGain: () => {},
        decodeAndSchedule: async () => ({
          durationSeconds: 0,
          startTimeSeconds: 0,
          stop: () => {},
        }),
        suspend: async () => {},
        resume: async () => {},
        close: async () => {},
      },
    });

    // 1. start(): getUserMedia succeeds, then audioWorklet.addModule rejects -> every acquired track is stopped.
    const startTrackA = {
      enabled: true,
      readyState: "live",
      stop: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const startTrackB = {
      enabled: true,
      readyState: "live",
      stop: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const failingStartCtx = {
      state: "running",
      destination: {},
      audioWorklet: {
        addModule: vi.fn(async () => {
          throw new Error("worklet bundle load failed");
        }),
      },
      createMediaStreamSource: vi.fn(),
      suspend: vi.fn(async () => {}),
      resume: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    } as unknown as AudioContext;

    const startCapture = createHubCallCapture({
      playout,
      getMicrophoneId: async () => "",
      getUserMedia: async () =>
        ({ getTracks: () => [startTrackA, startTrackB] }) as unknown as MediaStream,
      createAudioContext: () => failingStartCtx,
      workletModuleUrl: "mock://worklet",
      callbacks: {
        onUtteranceStart: vi.fn(),
        onPcm16Frame: vi.fn(),
        onUtteranceEnd: vi.fn(),
        onBargeInConfirmed: vi.fn(),
        onSuspend: vi.fn(),
        onError: vi.fn(),
      },
    });

    await expect(startCapture.start(false)).rejects.toThrow(HubCallCaptureError);
    expect(startTrackA.stop).toHaveBeenCalledTimes(1);
    expect(startTrackB.stop).toHaveBeenCalledTimes(1);
    await startCapture.dispose();

    // 2. resume(): start suspended while hidden (so worklet is not yet initialized); later resume() acquires fresh mic
    //    and audioWorklet.addModule rejects -> newly acquired track is stopped immediately.
    let hidden = true;
    const origDoc = globalThis.document;
    Object.defineProperty(globalThis, "document", {
      value: {
        get hidden() {
          return hidden;
        },
        get visibilityState() {
          return hidden ? "hidden" : "visible";
        },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
      writable: true,
    });

    const resumeTrack = {
      enabled: true,
      readyState: "live",
      stop: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const failingResumeCtx = {
      state: "running",
      destination: {},
      audioWorklet: {
        addModule: vi.fn(async () => {
          throw new Error("resume worklet init failed");
        }),
      },
      createMediaStreamSource: vi.fn(),
      suspend: vi.fn(async () => {}),
      resume: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    } as unknown as AudioContext;

    try {
      const resumeCapture = createHubCallCapture({
        playout,
        getMicrophoneId: async () => "",
        getUserMedia: async () => ({ getTracks: () => [resumeTrack] }) as unknown as MediaStream,
        createAudioContext: () => failingResumeCtx,
        workletModuleUrl: "mock://worklet",
        callbacks: {
          onUtteranceStart: vi.fn(),
          onPcm16Frame: vi.fn(),
          onUtteranceEnd: vi.fn(),
          onBargeInConfirmed: vi.fn(),
          onSuspend: vi.fn(),
          onError: vi.fn(),
        },
      });

      await resumeCapture.start(false);
      hidden = false;
      await expect(resumeCapture.resume()).rejects.toThrow(HubCallCaptureError);
      expect(resumeTrack.stop).toHaveBeenCalledTimes(1);
      await resumeCapture.dispose();
    } finally {
      Object.defineProperty(globalThis, "document", {
        value: origDoc,
        configurable: true,
        writable: true,
      });
    }
  });
});
