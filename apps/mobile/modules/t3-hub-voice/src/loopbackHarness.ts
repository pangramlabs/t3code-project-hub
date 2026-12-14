import { DuplexAudioStateMachine } from "./duplexStateMachine.ts";
import {
  HUB_VOICE_AUDIO,
  type HubVoiceConfig,
  type HubVoiceRouteInfo,
  type HubVoiceSuspendedEvent,
} from "./T3HubVoice.types.ts";
import type { HubVoiceController } from "./T3HubVoiceModule.ts";

/** Maximum p95 barge-in cutoff latency budget in milliseconds. */
export const BARGE_IN_CUTOFF_P95_TARGET_MS = 150;

export interface DuplexLoopbackReport {
  readonly capturedBatches: number;
  readonly capturedBytes: number;
  readonly playoutEnqueued: number;
  readonly confirmedBargeIns: number;
  readonly falseTriggerRestores: number;
  readonly bargeInCutoffLatenciesMs: ReadonlyArray<number>;
  readonly bargeInCutoffP50Ms: number | null;
  readonly bargeInCutoffP95Ms: number | null;
  readonly meetsBargeInTarget: boolean;
  readonly suspendedEvents: ReadonlyArray<HubVoiceSuspendedEvent>;
  readonly routeTransitions: ReadonlyArray<HubVoiceRouteInfo>;
  readonly leakedFramesWhileMuted: number;
}

export function percentile(values: ReadonlyArray<number>, p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return (
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))] ??
    null
  );
}

/** Generates a deterministic 20ms (640 B) 16 kHz mono PCM16 sine frame for loopback tests. */
export function makeTestPcm16Frame(amplitude: number, frequencyHz = 440): Uint8Array {
  const bytes = new Uint8Array(HUB_VOICE_AUDIO.frameBytes);
  const view = new DataView(bytes.buffer);
  const clamped = Math.max(0, Math.min(1, amplitude));
  for (let i = 0; i < HUB_VOICE_AUDIO.frameSamples; i++) {
    const sample = Math.round(
      Math.sin((2 * Math.PI * frequencyHz * i) / HUB_VOICE_AUDIO.sampleRateHz) * clamped * 32_767,
    );
    view.setInt16(i * 2, sample, true);
  }
  return bytes;
}

/**
 * Dev-only loopback harness for validating echo cancellation, barge-in cutoff
 * latency (p95 <= 150ms), headset removal, OS interruptions, and mute isolation.
 * Not wired into any production UI entry point (Program B2 invariant).
 */
export function createDuplexLoopbackHarness(
  controller: HubVoiceController,
  options: { readonly echoCapturedFramesToPlayout?: boolean } = {},
) {
  const echoToPlayout = options.echoCapturedFramesToPlayout ?? true;
  let muted = false;
  let generation = 0;
  let seq = 0;
  let capturedBatches = 0;
  let capturedBytes = 0;
  let playoutEnqueued = 0;
  let confirmedBargeIns = 0;
  let falseTriggerRestores = 0;
  let leakedFramesWhileMuted = 0;
  const bargeInLatencies: Array<number> = [];
  const suspendedEvents: Array<HubVoiceSuspendedEvent> = [];
  const routeTransitions: Array<HubVoiceRouteInfo> = [];
  const subs: Array<{ remove(): void }> = [];

  const clearSubs = () => {
    while (subs.length > 0) subs.pop()?.remove();
  };

  const getReport = (): DuplexLoopbackReport => {
    const p50 = percentile(bargeInLatencies, 50);
    const p95 = percentile(bargeInLatencies, 95);
    return {
      capturedBatches,
      capturedBytes,
      playoutEnqueued,
      confirmedBargeIns,
      falseTriggerRestores,
      bargeInCutoffLatenciesMs: [...bargeInLatencies],
      bargeInCutoffP50Ms: p50,
      bargeInCutoffP95Ms: p95,
      meetsBargeInTarget:
        confirmedBargeIns > 0 && p95 !== null && p95 <= BARGE_IN_CUTOFF_P95_TARGET_MS,
      suspendedEvents: [...suspendedEvents],
      routeTransitions: [...routeTransitions],
      leakedFramesWhileMuted,
    };
  };

  return {
    async start(config?: HubVoiceConfig) {
      clearSubs();
      muted = false;
      generation = 0;
      seq = 0;
      capturedBatches = 0;
      capturedBytes = 0;
      playoutEnqueued = 0;
      confirmedBargeIns = 0;
      falseTriggerRestores = 0;
      leakedFramesWhileMuted = 0;
      bargeInLatencies.length = 0;
      suspendedEvents.length = 0;
      routeTransitions.length = 0;
      subs.push(
        controller.addListener("captureFrame", (event) => {
          if (muted) {
            leakedFramesWhileMuted += 1;
            return;
          }
          capturedBatches += 1;
          capturedBytes += event.pcm16.byteLength;
          if (echoToPlayout) {
            const gen = generation || (generation = 1);
            void controller
              .enqueuePlayout({ generation: gen, seq: ++seq, format: "pcm16", data: event.pcm16 })
              .then((ok) => {
                if (ok) playoutEnqueued += 1;
              });
          }
        }),
        controller.addListener("bargeIn", (event) => {
          if (event.kind === "confirmed") {
            confirmedBargeIns += 1;
            bargeInLatencies.push(event.cutoffLatencyMs);
            if (event.generation >= generation) {
              generation = event.generation + 1;
              seq = 0;
            }
          } else if (event.kind === "restored") {
            falseTriggerRestores += 1;
          }
        }),
        controller.addListener("routeChange", (route) => routeTransitions.push(route)),
        controller.addListener("suspended", (event) => suspendedEvents.push(event)),
      );
      try {
        const route = await controller.start(config);
        routeTransitions.push(route);
        return route;
      } catch (error) {
        clearSubs();
        throw error;
      }
    },
    async setMuted(nextMuted: boolean) {
      muted = nextMuted;
      await controller.setMuted(nextMuted);
    },
    async injectTestPlayoutTone(durationMs: number, amplitude = 0.25) {
      const frame = makeTestPcm16Frame(amplitude);
      const gen = ++generation;
      seq = 0;
      for (let i = 0; i < Math.max(1, Math.ceil(durationMs / HUB_VOICE_AUDIO.frameMs)); i++) {
        if (
          await controller.enqueuePlayout({
            generation: gen,
            seq: ++seq,
            format: "pcm16",
            data: frame,
          })
        ) {
          playoutEnqueued += 1;
        }
      }
      return gen;
    },
    async stop() {
      clearSubs();
      await controller.stop();
      return getReport();
    },
    getReport,
  };
}

/** Deterministic in-process barge-in & false-trigger check for CI. */
export function runSyntheticLoopbackCheck(config?: HubVoiceConfig): DuplexLoopbackReport {
  const machine = new DuplexAudioStateMachine(config);
  machine.start();
  const silence = makeTestPcm16Frame(0);
  const voice = makeTestPcm16Frame(0.3);
  const latencies: Array<number> = [];
  let confirmed = 0;
  let restores = 0;
  let batches = 0;
  let bytes = 0;
  let now = 0;

  machine.enqueuePlayout({ generation: 1, seq: 1, format: "pcm16", data: voice });
  for (const frame of [voice, voice, silence]) {
    for (const a of machine.ingestPcm16Frame(frame, (now += 20))) {
      if (a.type === "bargeIn" && a.event.kind === "restored") restores += 1;
    }
  }
  for (let i = 0; i < 6; i++) {
    for (const a of machine.ingestPcm16Frame(voice, (now += 20))) {
      if (a.type === "bargeIn" && a.event.kind === "confirmed") {
        confirmed += 1;
        latencies.push(a.event.cutoffLatencyMs);
      } else if (a.type === "capture.frame") {
        batches += 1;
        bytes += a.event.pcm16.byteLength;
      }
    }
  }
  machine.stop();
  const p50 = percentile(latencies, 50);
  const p95 = percentile(latencies, 95);
  return {
    capturedBatches: batches,
    capturedBytes: bytes,
    playoutEnqueued: 1,
    confirmedBargeIns: confirmed,
    falseTriggerRestores: restores,
    bargeInCutoffLatenciesMs: latencies,
    bargeInCutoffP50Ms: p50,
    bargeInCutoffP95Ms: p95,
    meetsBargeInTarget: confirmed > 0 && p95 !== null && p95 <= BARGE_IN_CUTOFF_P95_TARGET_MS,
    suspendedEvents: [],
    routeTransitions: [],
    leakedFramesWhileMuted: 0,
  };
}
