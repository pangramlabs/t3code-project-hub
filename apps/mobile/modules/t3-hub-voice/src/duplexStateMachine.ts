import {
  HUB_VOICE_AUDIO,
  type HubVoiceBargeInEvent,
  type HubVoiceCaptureFrameEvent,
  type HubVoiceCaptureState,
  type HubVoiceConfig,
  type HubVoicePlayoutChunk,
  type HubVoicePlayoutState,
  type HubVoiceSessionState,
  type HubVoiceSuspendReason,
  type HubVoiceUtteranceEvent,
} from "./T3HubVoice.types.ts";

export type ResolvedHubVoiceConfig = Required<HubVoiceConfig>;

export function resolveHubVoiceConfig(config: HubVoiceConfig = {}): ResolvedHubVoiceConfig {
  const rawConfirm = config.bargeInConfirmMs ?? HUB_VOICE_AUDIO.defaultBargeInConfirmMs;
  const clampedConfirm = Math.min(
    HUB_VOICE_AUDIO.maxBargeInConfirmMs,
    Math.max(HUB_VOICE_AUDIO.minBargeInConfirmMs, Math.round(rawConfirm / 20) * 20),
  );
  return {
    vadThresholdDbfs: config.vadThresholdDbfs ?? HUB_VOICE_AUDIO.defaultVadThresholdDbfs,
    bargeInConfirmMs: clampedConfirm,
    endpointQuietMs: Math.max(
      HUB_VOICE_AUDIO.frameMs,
      config.endpointQuietMs ?? HUB_VOICE_AUDIO.defaultEndpointQuietMs,
    ),
    maxUtteranceMs: Math.min(
      HUB_VOICE_AUDIO.maxUtteranceMs,
      Math.max(HUB_VOICE_AUDIO.frameMs, config.maxUtteranceMs ?? HUB_VOICE_AUDIO.maxUtteranceMs),
    ),
    duckGain: Math.min(0.5, Math.max(0.05, config.duckGain ?? HUB_VOICE_AUDIO.defaultDuckGain)),
    preferSpeaker: config.preferSpeaker ?? true,
    allowBluetoothHfp: config.allowBluetoothHfp ?? true,
  };
}

/** RMS loudness in dBFS for signed 16-bit little-endian mono PCM. */
export function pcm16RmsDbfs(pcm16: Uint8Array): number {
  const count = Math.floor(pcm16.byteLength / 2);
  if (count === 0) return -160;
  const view = new DataView(pcm16.buffer, pcm16.byteOffset, count * 2);
  let sumSq = 0;
  for (let i = 0; i < count; i++) {
    const s = view.getInt16(i * 2, true) / 32_768;
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / count);
  return rms <= 1e-8 ? -160 : 20 * Math.log10(rms);
}

/** Slices PCM16 bytes into exact 20ms (640 B) frames plus any trailing remainder. */
export function slicePcm16Frames(
  pcm16: Uint8Array,
  carry: Uint8Array = new Uint8Array(0),
): { readonly frames: ReadonlyArray<Uint8Array>; readonly remainder: Uint8Array } {
  const combined = new Uint8Array(carry.byteLength + pcm16.byteLength);
  combined.set(carry, 0);
  combined.set(pcm16, carry.byteLength);
  const count = Math.floor(combined.byteLength / HUB_VOICE_AUDIO.frameBytes);
  const frames: Array<Uint8Array> = [];
  for (let i = 0; i < count; i++) {
    const start = i * HUB_VOICE_AUDIO.frameBytes;
    frames.push(combined.slice(start, start + HUB_VOICE_AUDIO.frameBytes));
  }
  return { frames, remainder: combined.slice(count * HUB_VOICE_AUDIO.frameBytes) };
}

export type DuplexMachineAction =
  | { readonly type: "capture.frame"; readonly event: HubVoiceCaptureFrameEvent }
  | { readonly type: "capture.utterance"; readonly event: HubVoiceUtteranceEvent }
  | { readonly type: "playout.enqueue"; readonly chunk: HubVoicePlayoutChunk }
  | { readonly type: "playout.duck"; readonly generation: number; readonly gain: number }
  | { readonly type: "playout.restore"; readonly generation: number; readonly gain: number }
  | { readonly type: "playout.flush"; readonly generation: number }
  | { readonly type: "bargeIn"; readonly event: HubVoiceBargeInEvent }
  | { readonly type: "suspended"; readonly reason: HubVoiceSuspendReason; readonly detail: string };

export interface DuplexMachineSnapshot {
  readonly session: HubVoiceSessionState;
  readonly capture: HubVoiceCaptureState;
  readonly playout: HubVoicePlayoutState;
  readonly activeGeneration: number;
  readonly preRollFrameCount: number;
}

function concatFrames(frames: ReadonlyArray<Uint8Array>): Uint8Array {
  const out = new Uint8Array(frames.reduce((sum, f) => sum + f.byteLength, 0));
  let offset = 0;
  for (const frame of frames) {
    out.set(frame, offset);
    offset += frame.byteLength;
  }
  return out;
}

/**
 * Pure explicit state machine for 20ms PCM16 framing, 200ms circular pre-roll,
 * 80ms / 2,560 B batching, near-end barge-in ducking/restore/flush, mute
 * pre-roll discard, and route/interruption suspension.
 */
export class DuplexAudioStateMachine {
  readonly config: ResolvedHubVoiceConfig;
  #session: HubVoiceSessionState = { phase: "idle" };
  #capture: HubVoiceCaptureState = { kind: "listening" };
  #playout: HubVoicePlayoutState = { kind: "quiet" };
  #activeGeneration = 0;
  readonly #cancelled = new Set<number>();
  readonly #preRoll: Array<Uint8Array> = [];
  #pendingBatch: Array<Uint8Array> = [];
  #utteranceCounter = 0;
  #frameSeq = 0;

  constructor(config: HubVoiceConfig = {}) {
    this.config = resolveHubVoiceConfig(config);
  }

  getSnapshot(): DuplexMachineSnapshot {
    return {
      session: this.#session,
      capture: this.#capture,
      playout: this.#playout,
      activeGeneration: this.#activeGeneration,
      preRollFrameCount: this.#preRoll.length,
    };
  }

  start(options?: { readonly muted?: boolean }): void {
    this.#preRoll.length = 0;
    this.#pendingBatch = [];
    this.#cancelled.clear();
    this.#activeGeneration = 0;
    this.#session = { phase: "live" };
    this.#capture = options?.muted ? { kind: "muted" } : { kind: "listening" };
    this.#playout = { kind: "quiet" };
  }

  setMuted(muted: boolean): ReadonlyArray<DuplexMachineAction> {
    const actions: Array<DuplexMachineAction> = [];
    this.#preRoll.length = 0;
    this.#pendingBatch = [];
    if (muted) {
      if (this.#capture.kind === "utterance") {
        actions.push({
          type: "capture.utterance",
          event: {
            utteranceId: this.#capture.utteranceId,
            reason: "muted",
            durationMs: this.#capture.durationMs,
          },
        });
      }
      if (this.#playout.kind === "ducked") {
        const generation = this.#playout.generation;
        this.#playout = { kind: "playing", generation };
        actions.push(
          { type: "playout.restore", generation, gain: 1 },
          { type: "bargeIn", event: { kind: "restored", generation, cutoffLatencyMs: 0 } },
        );
      }
      this.#capture = { kind: "muted" };
    } else if (this.#capture.kind === "muted") {
      this.#capture = { kind: "listening" };
    }
    return actions;
  }

  enqueuePlayout(chunk: HubVoicePlayoutChunk): {
    readonly accepted: boolean;
    readonly actions: ReadonlyArray<DuplexMachineAction>;
  } {
    if (
      this.#session.phase !== "live" ||
      chunk.generation <= 0 ||
      chunk.generation < this.#activeGeneration ||
      this.#cancelled.has(chunk.generation)
    ) {
      return { accepted: false, actions: [] };
    }
    const actions: Array<DuplexMachineAction> = [];
    if (chunk.generation > this.#activeGeneration) {
      if (this.#playout.kind !== "quiet") {
        const prior = this.#playout.generation;
        this.#cancelled.add(prior);
        actions.push({ type: "playout.flush", generation: prior });
      }
      this.#activeGeneration = chunk.generation;
      this.#playout = { kind: "playing", generation: chunk.generation };
    } else if (this.#playout.kind === "quiet") {
      this.#playout = { kind: "playing", generation: chunk.generation };
    }
    actions.push({ type: "playout.enqueue", chunk });
    return { accepted: true, actions };
  }

  markPlayoutDrained(generation: number): void {
    if (this.#playout.kind !== "quiet" && this.#playout.generation === generation) {
      this.#playout = { kind: "quiet" };
    }
  }

  cancelPlayout(generation: number): ReadonlyArray<DuplexMachineAction> {
    this.#cancelled.add(generation);
    if (this.#playout.kind !== "quiet" && this.#playout.generation <= generation) {
      const target = this.#playout.generation;
      this.#playout = { kind: "quiet" };
      return [{ type: "playout.flush", generation: target }];
    }
    return [];
  }

  suspend(reason: HubVoiceSuspendReason, detail: string): ReadonlyArray<DuplexMachineAction> {
    if (this.#session.phase === "idle") return [];
    const actions = this.#teardownActive("suspended");
    this.#session = { phase: "suspended", reason };
    actions.push({ type: "suspended", reason, detail });
    return actions;
  }

  resume(safeRoute: boolean): boolean {
    if (this.#session.phase !== "suspended" || !safeRoute) return false;
    this.#preRoll.length = 0;
    this.#pendingBatch = [];
    this.#session = { phase: "live" };
    return true;
  }

  stop(): ReadonlyArray<DuplexMachineAction> {
    const actions = this.#teardownActive("stopped");
    this.#session = { phase: "idle" };
    this.#capture = { kind: "listening" };
    return actions;
  }

  ingestPcm16Frame(frame: Uint8Array, nowMs: number): ReadonlyArray<DuplexMachineAction> {
    if (frame.byteLength !== HUB_VOICE_AUDIO.frameBytes) {
      throw new RangeError(
        `Expected ${HUB_VOICE_AUDIO.frameBytes}-byte PCM16 frame, got ${frame.byteLength}.`,
      );
    }
    if (this.#session.phase !== "live" || this.#capture.kind === "muted") return [];

    const rmsDbfs = pcm16RmsDbfs(frame);
    const voiced = rmsDbfs >= this.config.vadThresholdDbfs;
    const actions: Array<DuplexMachineAction> = [];

    if (this.#playout.kind === "playing") {
      this.#pushPreRoll(frame);
      if (voiced) {
        const generation = this.#playout.generation;
        this.#playout = {
          kind: "ducked",
          generation,
          candidateMs: HUB_VOICE_AUDIO.frameMs,
          startedAtMs: nowMs,
        };
        actions.push(
          { type: "playout.duck", generation, gain: this.config.duckGain },
          { type: "bargeIn", event: { kind: "ducked", generation, cutoffLatencyMs: 0 } },
        );
      }
      return actions;
    }

    if (this.#playout.kind === "ducked") {
      const { generation, candidateMs, startedAtMs } = this.#playout;
      const elapsed = Math.max(0, nowMs - startedAtMs);
      if (!voiced) {
        this.#pushPreRoll(frame);
        this.#playout = { kind: "playing", generation };
        actions.push(
          { type: "playout.restore", generation, gain: 1 },
          { type: "bargeIn", event: { kind: "restored", generation, cutoffLatencyMs: elapsed } },
        );
        return actions;
      }
      if (candidateMs + HUB_VOICE_AUDIO.frameMs < this.config.bargeInConfirmMs) {
        this.#pushPreRoll(frame);
        this.#playout = {
          kind: "ducked",
          generation,
          candidateMs: candidateMs + HUB_VOICE_AUDIO.frameMs,
          startedAtMs,
        };
        return actions;
      }
      this.#cancelled.add(generation);
      this.#playout = { kind: "quiet" };
      actions.push(
        { type: "playout.flush", generation },
        { type: "bargeIn", event: { kind: "confirmed", generation, cutoffLatencyMs: elapsed } },
      );
      this.#startUtterance(frame, actions);
      return actions;
    }

    if (this.#capture.kind === "listening") {
      if (!voiced) {
        this.#pushPreRoll(frame);
      } else {
        this.#startUtterance(frame, actions);
      }
      return actions;
    }

    const utterance = this.#capture;
    const durationMs = utterance.durationMs + HUB_VOICE_AUDIO.frameMs;
    const quietMs = voiced ? 0 : utterance.quietMs + HUB_VOICE_AUDIO.frameMs;
    this.#capture = { ...utterance, durationMs, quietMs };
    this.#pendingBatch.push(frame.slice());

    if (this.#pendingBatch.length >= HUB_VOICE_AUDIO.maxUplinkBatchFrames) {
      this.#flushBatch(utterance.utteranceId, rmsDbfs, actions);
    }
    const endReason =
      durationMs >= this.config.maxUtteranceMs
        ? "cap"
        : quietMs >= this.config.endpointQuietMs
          ? "endpoint"
          : null;
    if (endReason) {
      this.#flushBatch(utterance.utteranceId, rmsDbfs, actions);
      this.#capture = { kind: "listening" };
      this.#preRoll.length = 0;
      actions.push({
        type: "capture.utterance",
        event: { utteranceId: utterance.utteranceId, reason: endReason, durationMs },
      });
    }
    return actions;
  }

  #teardownActive(reason: "suspended" | "stopped"): Array<DuplexMachineAction> {
    const actions: Array<DuplexMachineAction> = [];
    this.#preRoll.length = 0;
    this.#pendingBatch = [];
    if (this.#playout.kind !== "quiet") {
      const generation = this.#playout.generation;
      this.#cancelled.add(generation);
      this.#playout = { kind: "quiet" };
      actions.push({ type: "playout.flush", generation });
    }
    if (this.#capture.kind === "utterance") {
      actions.push({
        type: "capture.utterance",
        event: {
          utteranceId: this.#capture.utteranceId,
          reason,
          durationMs: this.#capture.durationMs,
        },
      });
      this.#capture = { kind: "listening" };
    }
    return actions;
  }

  #pushPreRoll(frame: Uint8Array): void {
    this.#preRoll.push(frame.slice());
    if (this.#preRoll.length > HUB_VOICE_AUDIO.preRollFrames) {
      this.#preRoll.splice(0, this.#preRoll.length - HUB_VOICE_AUDIO.preRollFrames);
    }
  }

  #startUtterance(frame: Uint8Array, actions: Array<DuplexMachineAction>): void {
    const utteranceId = `utt-${++this.#utteranceCounter}`;
    this.#frameSeq = 0;
    const preRoll = this.#preRoll.splice(0, this.#preRoll.length);
    const durationMs = (preRoll.length + 1) * HUB_VOICE_AUDIO.frameMs;
    this.#capture = { kind: "utterance", utteranceId, durationMs, quietMs: 0 };
    actions.push({
      type: "capture.utterance",
      event: { utteranceId, reason: "started", durationMs },
    });
    for (let i = 0; i < preRoll.length; i += HUB_VOICE_AUDIO.maxUplinkBatchFrames) {
      const slice = preRoll.slice(i, i + HUB_VOICE_AUDIO.maxUplinkBatchFrames);
      const pcm16 = concatFrames(slice);
      actions.push({
        type: "capture.frame",
        event: {
          utteranceId,
          seq: ++this.#frameSeq,
          pcm16,
          durationMs: slice.length * HUB_VOICE_AUDIO.frameMs,
          rmsDbfs: pcm16RmsDbfs(pcm16),
          isPreRoll: true,
        },
      });
    }
    this.#pendingBatch = [frame.slice()];
  }

  #flushBatch(utteranceId: string, rmsDbfs: number, actions: Array<DuplexMachineAction>): void {
    if (this.#pendingBatch.length === 0) return;
    const pcm16 = concatFrames(this.#pendingBatch);
    const durationMs = this.#pendingBatch.length * HUB_VOICE_AUDIO.frameMs;
    this.#pendingBatch = [];
    actions.push({
      type: "capture.frame",
      event: { utteranceId, seq: ++this.#frameSeq, pcm16, durationMs, rmsDbfs, isPreRoll: false },
    });
  }
}

// A lock transition can retain an already running duplex owner, never acquire one.
export type DuplexContinuity = "foreground" | "arming" | "armed" | "locked" | "suspended";
export function transitionDuplexContinuity(
  state: DuplexContinuity,
  event: "attach" | "controlsReady" | "controlsLost" | "background" | "foreground" | "suspend",
): DuplexContinuity {
  if (state === "suspended" || event === "suspend") return "suspended";
  switch (event) {
    case "attach":
      return state === "foreground" ? "arming" : state;
    case "controlsLost":
      return state === "locked" ? "suspended" : "foreground";
    case "controlsReady":
      return state === "arming" ? "armed" : state;
    case "background":
      return state === "armed" || state === "locked" ? "locked" : "suspended";
    case "foreground":
      return state === "locked" ? "armed" : state;
  }
}
