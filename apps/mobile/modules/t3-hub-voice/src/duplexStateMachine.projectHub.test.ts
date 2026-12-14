import { describe, expect, it } from "vite-plus/test";

import {
  DuplexAudioStateMachine,
  pcm16RmsDbfs,
  resolveHubVoiceConfig,
  slicePcm16Frames,
} from "./duplexStateMachine.ts";
import { makeTestPcm16Frame, runSyntheticLoopbackCheck } from "./loopbackHarness.ts";
import { HUB_VOICE_AUDIO } from "./T3HubVoice.types.ts";

describe("DuplexAudioStateMachine", () => {
  it("slices arbitrary PCM16 buffers into exact 20ms (640 B) frames and preserves remainder", () => {
    const chunk = new Uint8Array(HUB_VOICE_AUDIO.frameBytes * 2 + 120);
    const first = slicePcm16Frames(chunk);
    expect(first.frames).toHaveLength(2);
    expect(first.frames[0]?.byteLength).toBe(640);
    expect(first.remainder.byteLength).toBe(120);

    const rest = new Uint8Array(HUB_VOICE_AUDIO.frameBytes - 120);
    const second = slicePcm16Frames(rest, first.remainder);
    expect(second.frames).toHaveLength(1);
    expect(second.remainder.byteLength).toBe(0);
  });

  it("buffers 200ms pre-roll and emits <= 80ms (2,560 B) uplink batches with quiet endpointing", () => {
    const machine = new DuplexAudioStateMachine({ endpointQuietMs: 360 });
    machine.start();
    const silence = makeTestPcm16Frame(0);
    const voice = makeTestPcm16Frame(0.35);
    expect(pcm16RmsDbfs(silence)).toBe(-160);
    expect(pcm16RmsDbfs(voice)).toBeGreaterThan(-20);

    // Push 14 silent frames (280ms); ring buffer caps at 10 frames (200ms).
    let now = 0;
    for (let i = 0; i < 14; i++) {
      expect(machine.ingestPcm16Frame(silence, (now += 20))).toEqual([]);
    }
    expect(machine.getSnapshot().preRollFrameCount).toBe(HUB_VOICE_AUDIO.preRollFrames);

    // First voiced frame starts utterance and flushes 200ms pre-roll in <= 2,560 B batches (4+4+2 frames).
    const startActions = machine.ingestPcm16Frame(voice, (now += 20));
    const preRollFrames = startActions.filter((a) => a.type === "capture.frame");
    expect(preRollFrames.map((a) => a.event.pcm16.byteLength)).toEqual([2_560, 2_560, 1_280]);
    expect(preRollFrames.every((a) => a.event.isPreRoll)).toBe(true);

    // 3 more voiced frames fill the first 80ms live batch (1 initial + 3 = 4 frames = 2,560 B).
    let liveBatches = 0;
    for (let i = 0; i < 3; i++) {
      for (const action of machine.ingestPcm16Frame(voice, (now += 20))) {
        if (action.type === "capture.frame") {
          expect(action.event.pcm16.byteLength).toBe(HUB_VOICE_AUDIO.maxUplinkBatchBytes);
          expect(action.event.isPreRoll).toBe(false);
          liveBatches += 1;
        }
      }
    }
    expect(liveBatches).toBe(1);

    // 18 quiet frames (360ms) trigger endpointing and return to listening.
    let endpointReason: string | null = null;
    for (let i = 0; i < 18; i++) {
      for (const action of machine.ingestPcm16Frame(silence, (now += 20))) {
        if (action.type === "capture.utterance") endpointReason = action.event.reason;
        if (action.type === "capture.frame") {
          expect(action.event.pcm16.byteLength).toBeLessThanOrEqual(
            HUB_VOICE_AUDIO.maxUplinkBatchBytes,
          );
        }
      }
    }
    expect(endpointReason).toBe("endpoint");
    expect(machine.getSnapshot().capture).toEqual({ kind: "listening" });
  });

  it("ducks immediately on near-end speech and restores volume on false trigger before 80–120ms", () => {
    const machine = new DuplexAudioStateMachine({ bargeInConfirmMs: 100, duckGain: 0.15 });
    machine.start();
    const silence = makeTestPcm16Frame(0);
    const voice = makeTestPcm16Frame(0.35);

    const enqueued = machine.enqueuePlayout({
      generation: 1,
      seq: 1,
      format: "pcm16",
      data: voice,
    });
    expect(enqueued.accepted).toBe(true);

    // Frame 1 (20ms): immediate duck.
    const a1 = machine.ingestPcm16Frame(voice, 20);
    expect(a1).toContainEqual({ type: "playout.duck", generation: 1, gain: 0.15 });
    expect(machine.getSnapshot().playout.kind).toBe("ducked");

    // Frame 2 (40ms): still ducked candidate.
    expect(machine.ingestPcm16Frame(voice, 40)).toEqual([]);

    // Frame 3 (60ms) drops silent: false trigger restores volume and keeps generation 1 playing.
    const a3 = machine.ingestPcm16Frame(silence, 60);
    expect(a3).toContainEqual({ type: "playout.restore", generation: 1, gain: 1 });
    expect(a3).toContainEqual({
      type: "bargeIn",
      event: { kind: "restored", generation: 1, cutoffLatencyMs: 40 },
    });
    expect(machine.getSnapshot().playout).toEqual({ kind: "playing", generation: 1 });
  });

  it("confirms near-end barge-in at 100ms, flushes local playout, rejects late chunks, and starts utterance", () => {
    const machine = new DuplexAudioStateMachine({ bargeInConfirmMs: 100 });
    machine.start();
    const voice = makeTestPcm16Frame(0.35);
    machine.enqueuePlayout({ generation: 2, seq: 1, format: "pcm16", data: voice });

    let now = 0;
    const collected = [];
    for (let i = 0; i < 5; i++) {
      collected.push(...machine.ingestPcm16Frame(voice, (now += 20)));
    }

    expect(collected).toContainEqual({ type: "playout.flush", generation: 2 });
    expect(collected).toContainEqual({
      type: "bargeIn",
      event: { kind: "confirmed", generation: 2, cutoffLatencyMs: 80 },
    });
    expect(machine.getSnapshot().playout).toEqual({ kind: "quiet" });
    expect(machine.getSnapshot().capture.kind).toBe("utterance");

    // Late chunks for cancelled generation 2 are dropped; generation 3 is accepted.
    expect(
      machine.enqueuePlayout({ generation: 2, seq: 2, format: "pcm16", data: voice }).accepted,
    ).toBe(false);
    expect(
      machine.enqueuePlayout({ generation: 3, seq: 1, format: "pcm16", data: voice }).accepted,
    ).toBe(true);
  });

  it("discards pre-roll and open capture at source on mute without leaking pre-mute audio", () => {
    const machine = new DuplexAudioStateMachine();
    machine.start();
    const voice = makeTestPcm16Frame(0.35);
    const silence = makeTestPcm16Frame(0);

    // Build pre-roll then start an active utterance.
    machine.ingestPcm16Frame(silence, 20);
    machine.ingestPcm16Frame(voice, 40);
    expect(machine.getSnapshot().capture.kind).toBe("utterance");

    // Mute closes open utterance and discards pending batch + pre-roll.
    const muteActions = machine.setMuted(true);
    expect(muteActions).toContainEqual({
      type: "capture.utterance",
      event: expect.objectContaining({ reason: "muted" }),
    });
    expect(muteActions.some((a) => a.type === "capture.frame")).toBe(false);
    expect(machine.getSnapshot().preRollFrameCount).toBe(0);

    // Speech while muted emits nothing and does not populate pre-roll.
    for (let i = 0; i < 6; i++) {
      expect(machine.ingestPcm16Frame(voice, 60 + i * 20)).toEqual([]);
    }
    expect(machine.getSnapshot().preRollFrameCount).toBe(0);

    // Unmuting emits zero leftover pre-mute frames.
    expect(machine.setMuted(false)).toEqual([]);
    expect(machine.getSnapshot().capture).toEqual({ kind: "listening" });
  });

  it("suspends and flushes playout + capture on route loss and OS interruption, requiring a safe route to resume", () => {
    const machine = new DuplexAudioStateMachine();
    machine.start();
    const voice = makeTestPcm16Frame(0.35);
    machine.enqueuePlayout({ generation: 4, seq: 1, format: "pcm16", data: voice });

    const actions = machine.suspend("route", "oldDeviceUnavailable");
    expect(actions).toContainEqual({ type: "playout.flush", generation: 4 });
    expect(actions).toContainEqual({
      type: "suspended",
      reason: "route",
      detail: "oldDeviceUnavailable",
    });
    expect(machine.getSnapshot().session).toEqual({ phase: "suspended", reason: "route" });
    expect(machine.ingestPcm16Frame(voice, 100)).toEqual([]);
    expect(machine.resume(false)).toBe(false);
    expect(machine.resume(true)).toBe(true);
    expect(machine.getSnapshot().session).toEqual({ phase: "live" });
  });

  it("caps utterances at 45s and clamps barge-in config into [80, 120] ms", () => {
    expect(resolveHubVoiceConfig({ bargeInConfirmMs: 40 }).bargeInConfirmMs).toBe(80);
    expect(resolveHubVoiceConfig({ bargeInConfirmMs: 250 }).bargeInConfirmMs).toBe(120);

    const machine = new DuplexAudioStateMachine({ maxUtteranceMs: 100 });
    machine.start();
    const voice = makeTestPcm16Frame(0.35);
    const reasons: Array<string> = [];
    for (let i = 0; i < 5; i++) {
      for (const action of machine.ingestPcm16Frame(voice, (i + 1) * 20)) {
        if (action.type === "capture.utterance") reasons.push(action.event.reason);
      }
    }
    expect(reasons).toEqual(["started", "cap"]);
  });

  it("flushes prior generation cleanly when a newer playout generation arrives", () => {
    const machine = new DuplexAudioStateMachine();
    machine.start();
    const voice = makeTestPcm16Frame(0.35);

    expect(
      machine.enqueuePlayout({ generation: 1, seq: 1, format: "pcm16", data: voice }).accepted,
    ).toBe(true);
    const next = machine.enqueuePlayout({ generation: 2, seq: 1, format: "pcm16", data: voice });
    expect(next.accepted).toBe(true);
    expect(next.actions).toEqual([
      { type: "playout.flush", generation: 1 },
      { type: "playout.enqueue", chunk: { generation: 2, seq: 1, format: "pcm16", data: voice } },
    ]);
    expect(machine.getSnapshot().playout).toEqual({ kind: "playing", generation: 2 });
    // Late chunk for superseded generation 1 is rejected; draining gen 2 returns cleanly to quiet.
    expect(
      machine.enqueuePlayout({ generation: 1, seq: 2, format: "pcm16", data: voice }).accepted,
    ).toBe(false);
    machine.markPlayoutDrained(1);
    expect(machine.getSnapshot().playout).toEqual({ kind: "playing", generation: 2 });
    machine.markPlayoutDrained(2);
    expect(machine.getSnapshot().playout).toEqual({ kind: "quiet" });
  });

  it("passes the synthetic loopback check within the <= 150ms barge-in cutoff budget", () => {
    const report = runSyntheticLoopbackCheck();
    expect(report.falseTriggerRestores).toBe(1);
    expect(report.confirmedBargeIns).toBe(1);
    expect(report.meetsBargeInTarget).toBe(true);
    expect(report.bargeInCutoffP95Ms).toBeLessThanOrEqual(150);
  });
});
