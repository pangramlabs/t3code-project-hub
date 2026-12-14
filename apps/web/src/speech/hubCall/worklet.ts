import { PcmResampler } from "../pcmResampler";

export const HUB_CALL_SAMPLE_RATE = 16_000;
const HUB_CALL_VAD_FRAME_MS = 20;
export const HUB_CALL_VAD_FRAME_SAMPLES = (HUB_CALL_SAMPLE_RATE * HUB_CALL_VAD_FRAME_MS) / 1_000; // 320
const HUB_CALL_PRE_ROLL_MS = 200;
const HUB_CALL_BATCH_FRAMES = 3; // 60ms = 960 samples = 1,920 B (within 40-80ms, <= 2,560 B)
export const HUB_CALL_MAX_BATCH_BYTES = 2_560; // 80ms = 1,280 samples
const HUB_CALL_DEFAULT_ENDPOINT_QUIET_MS = 360;
const HUB_CALL_DEFAULT_MAX_UTTERANCE_MS = 45_000;
const HUB_CALL_DEFAULT_BARGE_IN_CONFIRM_MS = 100; // within 80-120ms window
const HUB_CALL_DEFAULT_VAD_THRESHOLD = 0.015;

export interface HubCallVadOptions {
  readonly vadThreshold?: number | undefined;
  readonly preRollMs?: number | undefined;
  readonly batchFrames?: number | undefined;
  readonly endpointQuietMs?: number | undefined;
  readonly maxUtteranceMs?: number | undefined;
  readonly bargeInConfirmMs?: number | undefined;
}

export type HubCallWorkletCommand =
  | { readonly type: "mute"; readonly muted: boolean }
  | { readonly type: "playout"; readonly active: boolean }
  | { readonly type: "flush" }
  | { readonly type: "stop" };

export type HubCallWorkletEvent =
  | { readonly type: "barge_in_duck" }
  | { readonly type: "barge_in_restore" }
  | { readonly type: "barge_in_confirmed" }
  | { readonly type: "speech_start"; readonly utteranceId: number }
  | { readonly type: "pcm16"; readonly utteranceId: number; readonly bytes: Uint8Array }
  | {
      readonly type: "speech_end";
      readonly utteranceId: number;
      readonly reason: "endpoint" | "max_duration";
    }
  | { readonly type: "utterance_aborted"; readonly utteranceId: number }
  | { readonly type: "stopped" };

/** Converts mono Float32 samples in [-1, 1] to 16 kHz mono Int16LE PCM bytes. */
function float32ToPcm16(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!));
    const int16 = clamped < 0 ? Math.round(clamped * 32_768) : Math.round(clamped * 32_767);
    view.setInt16(i * 2, Math.max(-32_768, Math.min(32_767, int16)), true);
  }
  return bytes;
}

function frameRms(frame: Float32Array): number {
  let energy = 0;
  for (let i = 0; i < frame.length; i += 1) {
    const sample = frame[i]!;
    energy += sample * sample;
  }
  return frame.length > 0 ? Math.sqrt(energy / frame.length) : 0;
}

function concatFloat32(frames: ReadonlyArray<Float32Array>): Float32Array {
  let total = 0;
  for (const frame of frames) total += frame.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const frame of frames) {
    out.set(frame, offset);
    offset += frame.length;
  }
  return out;
}

type VadState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "confirming_barge_in";
      readonly frames: Array<Float32Array>;
      voicedMs: number;
    }
  | {
      readonly kind: "utterance";
      readonly utteranceId: number;
      readonly batch: Array<Float32Array>;
      quietMs: number;
      totalMs: number;
    };

/**
 * Pure 20ms post-echo VAD, 200ms local pre-roll, 40-80ms PCM16 batcher (<=2,560 B),
 * 80-120ms near-end barge-in confirmation, ~350ms quiet endpointing, and 45s cap.
 */
export class HubCallVadProcessor {
  private readonly resampler: PcmResampler;
  private readonly vadThreshold: number;
  private readonly preRollFramesLimit: number;
  private readonly batchFrames: number;
  private readonly endpointQuietMs: number;
  private readonly maxUtteranceMs: number;
  private readonly bargeInConfirmMs: number;

  private pendingSamples = new Float32Array(HUB_CALL_VAD_FRAME_SAMPLES);
  private pendingLength = 0;
  private preRoll: Array<Float32Array> = [];
  private state: VadState = { kind: "idle" };
  private muted = false;
  private playoutActive = false;
  private nextUtteranceId = 1;

  constructor(sampleRate: number, options: HubCallVadOptions = {}) {
    this.resampler = new PcmResampler(sampleRate);
    this.vadThreshold = options.vadThreshold ?? HUB_CALL_DEFAULT_VAD_THRESHOLD;
    this.preRollFramesLimit = Math.max(
      1,
      Math.round((options.preRollMs ?? HUB_CALL_PRE_ROLL_MS) / HUB_CALL_VAD_FRAME_MS),
    );
    // Clamp batch to 2..4 frames (40..80ms, 1,280..2,560 B).
    this.batchFrames = Math.max(2, Math.min(4, options.batchFrames ?? HUB_CALL_BATCH_FRAMES));
    this.endpointQuietMs = options.endpointQuietMs ?? HUB_CALL_DEFAULT_ENDPOINT_QUIET_MS;
    this.maxUtteranceMs = options.maxUtteranceMs ?? HUB_CALL_DEFAULT_MAX_UTTERANCE_MS;
    this.bargeInConfirmMs = options.bargeInConfirmMs ?? HUB_CALL_DEFAULT_BARGE_IN_CONFIRM_MS;
  }

  get isMuted(): boolean {
    return this.muted;
  }

  get bufferedPreRollFrames(): number {
    return this.preRoll.length;
  }

  setPlayoutActive(active: boolean): ReadonlyArray<HubCallWorkletEvent> {
    this.playoutActive = active;
    if (!active && this.state.kind === "confirming_barge_in") {
      // Playout already stopped while confirming; promote buffered frames to a live utterance.
      const frames = this.state.frames;
      this.state = { kind: "idle" };
      const events: Array<HubCallWorkletEvent> = [];
      this.beginUtterance(frames, events);
      return events;
    }
    return [];
  }

  setMuted(muted: boolean): ReadonlyArray<HubCallWorkletEvent> {
    this.muted = muted;
    if (!muted) return [];
    return this.discardBuffers();
  }

  flush(): ReadonlyArray<HubCallWorkletEvent> {
    return this.discardBuffers();
  }

  private discardBuffers(): ReadonlyArray<HubCallWorkletEvent> {
    const events: Array<HubCallWorkletEvent> = [];
    this.pendingLength = 0;
    this.preRoll = [];
    if (this.state.kind === "confirming_barge_in") {
      this.state = { kind: "idle" };
      events.push({ type: "barge_in_restore" });
    } else if (this.state.kind === "utterance") {
      const abortedId = this.state.utteranceId;
      this.state = { kind: "idle" };
      events.push({ type: "utterance_aborted", utteranceId: abortedId });
    }
    return events;
  }

  private pushPreRoll(frame: Float32Array) {
    this.preRoll.push(frame);
    while (this.preRoll.length > this.preRollFramesLimit) {
      this.preRoll.shift();
    }
  }

  private emitBatches(
    utteranceId: number,
    frames: ReadonlyArray<Float32Array>,
    events: Array<HubCallWorkletEvent>,
  ) {
    let offset = 0;
    while (offset < frames.length) {
      const slice = frames.slice(offset, offset + this.batchFrames);
      const bytes = float32ToPcm16(concatFloat32(slice));
      if (bytes.byteLength > 0 && bytes.byteLength <= HUB_CALL_MAX_BATCH_BYTES) {
        events.push({ type: "pcm16", utteranceId, bytes });
      }
      offset += slice.length;
    }
  }

  private beginUtterance(
    initialFrames: ReadonlyArray<Float32Array>,
    events: Array<HubCallWorkletEvent>,
  ) {
    const utteranceId = this.nextUtteranceId;
    this.nextUtteranceId += 1;
    const maxFrames = Math.max(1, Math.floor(this.maxUtteranceMs / HUB_CALL_VAD_FRAME_MS));
    const combined = [...this.preRoll, ...initialFrames];
    // Count pre-roll toward the 45s utterance cap so max-length utterances never exceed 1,440,000 PCM16 bytes.
    const allInitial = combined.length > maxFrames ? combined.slice(-maxFrames) : combined;
    this.preRoll = [];

    events.push({ type: "speech_start", utteranceId });

    const totalMs = allInitial.length * HUB_CALL_VAD_FRAME_MS;
    if (totalMs >= this.maxUtteranceMs) {
      this.emitBatches(utteranceId, allInitial, events);
      this.state = { kind: "idle" };
      events.push({ type: "speech_end", utteranceId, reason: "max_duration" });
      return;
    }

    // Emit full batches immediately; carry any tail frames into the active batch buffer.
    const remainderCount = allInitial.length % this.batchFrames;
    const fullCount = allInitial.length - remainderCount;
    if (fullCount > 0) {
      this.emitBatches(utteranceId, allInitial.slice(0, fullCount), events);
    }
    this.state = {
      kind: "utterance",
      utteranceId,
      batch: remainderCount > 0 ? allInitial.slice(fullCount) : [],
      quietMs: 0,
      totalMs,
    };
  }

  private processVadFrame(frame: Float32Array, events: Array<HubCallWorkletEvent>) {
    const rms = frameRms(frame);
    const speech = rms >= this.vadThreshold;

    if (this.state.kind === "idle") {
      if (!speech) {
        this.pushPreRoll(frame);
        return;
      }
      if (this.playoutActive) {
        events.push({ type: "barge_in_duck" });
        this.state = {
          kind: "confirming_barge_in",
          frames: [frame],
          voicedMs: HUB_CALL_VAD_FRAME_MS,
        };
        if (this.state.voicedMs >= this.bargeInConfirmMs) {
          const confirmedFrames = this.state.frames;
          this.state = { kind: "idle" };
          this.playoutActive = false;
          events.push({ type: "barge_in_confirmed" });
          this.beginUtterance(confirmedFrames, events);
        }
        return;
      }
      this.beginUtterance([frame], events);
      return;
    }

    if (this.state.kind === "confirming_barge_in") {
      if (!speech) {
        // False trigger before confirmation window: restore playout volume and drop trigger.
        const rejected = this.state.frames;
        this.state = { kind: "idle" };
        for (const item of rejected) this.pushPreRoll(item);
        this.pushPreRoll(frame);
        events.push({ type: "barge_in_restore" });
        return;
      }
      this.state.frames.push(frame);
      this.state.voicedMs += HUB_CALL_VAD_FRAME_MS;
      if (this.state.voicedMs >= this.bargeInConfirmMs) {
        const confirmedFrames = this.state.frames;
        this.state = { kind: "idle" };
        this.playoutActive = false;
        events.push({ type: "barge_in_confirmed" });
        this.beginUtterance(confirmedFrames, events);
      }
      return;
    }

    // Active utterance: batch voiced frames (40-80ms <= 2,560 B), endpoint on ~350ms quiet or 45s cap.
    const active = this.state;
    active.batch.push(frame);
    active.totalMs += HUB_CALL_VAD_FRAME_MS;
    active.quietMs = speech ? 0 : active.quietMs + HUB_CALL_VAD_FRAME_MS;

    if (active.batch.length >= this.batchFrames) {
      const toSend = active.batch.splice(0, this.batchFrames);
      this.emitBatches(active.utteranceId, toSend, events);
    }

    const reachedCap = active.totalMs >= this.maxUtteranceMs;
    const reachedEndpoint = active.quietMs >= this.endpointQuietMs;
    if (reachedCap || reachedEndpoint) {
      if (active.batch.length > 0) {
        const tail = active.batch.splice(0, active.batch.length);
        this.emitBatches(active.utteranceId, tail, events);
      }
      this.state = { kind: "idle" };
      events.push({
        type: "speech_end",
        utteranceId: active.utteranceId,
        reason: reachedCap ? "max_duration" : "endpoint",
      });
    }
  }

  push(monoSamples: Float32Array): ReadonlyArray<HubCallWorkletEvent> {
    if (this.muted || monoSamples.length === 0) return [];
    const resampled = this.resampler.push(monoSamples);
    if (resampled.length === 0) return [];
    const events: Array<HubCallWorkletEvent> = [];
    for (let i = 0; i < resampled.length; i += 1) {
      this.pendingSamples[this.pendingLength] = resampled[i]!;
      this.pendingLength += 1;
      if (this.pendingLength === HUB_CALL_VAD_FRAME_SAMPLES) {
        const frame = this.pendingSamples.slice();
        this.pendingLength = 0;
        this.processVadFrame(frame, events);
      }
    }
    return events;
  }
}

declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

if (typeof AudioWorkletProcessor === "function" && typeof registerProcessor === "function") {
  class HubCallCaptureWorkletProcessor extends AudioWorkletProcessor {
    private readonly vad: HubCallVadProcessor;
    private stopped = false;

    constructor(options?: { readonly processorOptions?: HubCallVadOptions }) {
      super();
      this.vad = new HubCallVadProcessor(sampleRate, options?.processorOptions);
      this.port.onmessage = ({ data }: MessageEvent<HubCallWorkletCommand>) => {
        if (!data || typeof data !== "object") return;
        switch (data.type) {
          case "mute":
            this.postEvents(this.vad.setMuted(data.muted));
            break;
          case "playout":
            this.postEvents(this.vad.setPlayoutActive(data.active));
            break;
          case "flush":
            this.postEvents(this.vad.flush());
            break;
          case "stop":
            this.stopped = true;
            this.postEvents(this.vad.flush());
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
            this.port.postMessage({ type: "stopped" } satisfies HubCallWorkletEvent);
            break;
        }
      };
    }

    private postEvents(events: ReadonlyArray<HubCallWorkletEvent>) {
      for (const event of events) {
        if (event.type === "pcm16") {
          // Transfer PCM16 buffer ownership to main thread without copying.
          this.port.postMessage(event, [event.bytes.buffer]);
        } else {
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
          this.port.postMessage(event);
        }
      }
    }

    process(inputs: Float32Array[][]): boolean {
      if (this.stopped) return false;
      const channels = inputs[0];
      if (!channels?.[0]) return true;
      const frameLength = channels[0].length;
      const mono = new Float32Array(frameLength);
      for (const channel of channels) {
        for (let i = 0; i < frameLength; i += 1) {
          mono[i] = mono[i]! + channel[i]! / channels.length;
        }
      }
      this.postEvents(this.vad.push(mono));
      return true;
    }
  }

  registerProcessor("t3-hub-call-capture", HubCallCaptureWorkletProcessor);
}
