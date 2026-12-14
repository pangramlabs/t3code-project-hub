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

  it("caps utterances at 45s max duration", () => {
    const vad = new HubCallVadProcessor(HUB_CALL_SAMPLE_RATE, { maxUtteranceMs: 400 });
    let endedReason: string | null = null;
    for (let i = 0; i < 20; i += 1) {
      for (const ev of vad.push(makeFrame(0.2))) {
        if (ev.type === "speech_end") endedReason = ev.reason;
      }
    }
    expect(endedReason).toBe("max_duration");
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
    const playedMs = playout.flush(1);
    expect(playedMs).toBe(250);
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

      await capture.resume();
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
});
