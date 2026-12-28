import type { RealtimePlan } from "./RealtimeBudget.ts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectHubVoiceCallEventBody,
  ProjectHubVoiceCapabilities,
  ProjectHubVoiceHubRef,
  ProjectHubVoiceSpeechConfig,
} from "@t3tools/contracts/projectHub";
import { PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES } from "@t3tools/contracts/projectHub";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

export class VoiceSessionEngineError extends Schema.TaggedError<VoiceSessionEngineError>()(
  "VoiceSessionEngineError",
  {
    operation: Schema.Literals([
      "open",
      "feed",
      "abortUtterance",
      "say",
      "cancel",
      "playoutDrained",
      "mute",
    ]),
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Voice session engine ${this.operation} failed: ${this.reason}`;
  }
}

export interface VoiceSessionGrant {
  readonly realtime?: RealtimePlan | undefined;
  readonly callId: string;
  readonly epoch: number;
  readonly environmentId: EnvironmentId;
  readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
  readonly speech?: ProjectHubVoiceSpeechConfig | undefined;
}

export interface VoiceUplinkAudioFrame {
  readonly epoch: number;
  readonly utteranceId: number;
  readonly seq: number;
  readonly pcm16: Uint8Array;
  readonly endOfUtterance?: boolean;
}

export interface VoiceDownlinkAudioChunk {
  readonly epoch: number;
  readonly turnId: string;
  readonly generation: number;
  readonly seq: number;
  readonly audio: Uint8Array;
  readonly clauseSeq?: number | undefined;
  readonly isClauseEnd?: boolean | undefined;
}

export type VoiceSayRequest = {
  readonly trusted?: boolean;
  readonly turnId: string;
  readonly speaker: ProjectHubVoiceHubRef;
  readonly generation: number;
  readonly textStream: Stream.Stream<string, VoiceSessionEngineError>;
} & (
  | { readonly realtimeStatus?: never; readonly advanceStatusGeneration?: never }
  | { readonly realtimeStatus: string; readonly advanceStatusGeneration: () => number | undefined }
);

export interface VoiceSession {
  readonly approveProposal?: (utteranceId: string) => Effect.Effect<boolean>;
  readonly capabilities: ProjectHubVoiceCapabilities;
  readonly events: Stream.Stream<ProjectHubVoiceCallEventBody, VoiceSessionEngineError>;
  readonly audio: Stream.Stream<VoiceDownlinkAudioChunk, VoiceSessionEngineError>;
  readonly feed: (frame: VoiceUplinkAudioFrame) => Effect.Effect<void, VoiceSessionEngineError>;
  readonly abortUtterance: (utteranceId?: number) => Effect.Effect<void, VoiceSessionEngineError>;
  readonly say: (request: VoiceSayRequest) => Effect.Effect<void, VoiceSessionEngineError>;
  readonly cancel: (
    generation: number,
    playedMs?: number,
    clauseSeq?: number | undefined,
  ) => Effect.Effect<void, VoiceSessionEngineError>;
  readonly playoutDrained: (
    turnId: string,
    generation: number,
    clauseSeq?: number,
  ) => Effect.Effect<void, VoiceSessionEngineError>;
  readonly mute: (on: boolean) => Effect.Effect<void, VoiceSessionEngineError>;
}

export class VoiceSessionEngine extends Context.Service<
  VoiceSessionEngine,
  {
    readonly capabilities: ProjectHubVoiceCapabilities;
    readonly realtimeAvailable?: Effect.Effect<boolean | undefined> | undefined;
    readonly validateSpeechConfig?: (
      speech?: ProjectHubVoiceSpeechConfig | undefined,
    ) => Effect.Effect<void, VoiceSessionEngineError>;
    readonly open: (
      grant: VoiceSessionGrant,
    ) => Effect.Effect<VoiceSession, VoiceSessionEngineError, Scope.Scope>;
  }
>()("t3/projectHub/voice/VoiceSessionEngine") {}

export interface LoopbackVoiceSessionEngineOptions {
  readonly capabilities?: ProjectHubVoiceCapabilities;
  readonly decodeUtterance?: (
    utteranceId: number,
    frames: ReadonlyArray<VoiceUplinkAudioFrame>,
    final: boolean,
  ) => string;
  readonly synthesizeClause?: (
    turnId: string,
    generation: number,
    text: string,
  ) => ReadonlyArray<Uint8Array>;
  readonly onFeed?: (frame: VoiceUplinkAudioFrame) => Effect.Effect<void>;
  readonly onDispose?: (grant: VoiceSessionGrant) => Effect.Effect<void>;
}

const DEFAULT_LOOPBACK_CAPABILITIES: ProjectHubVoiceCapabilities = {
  nativeTurnDetection: false,
  nativeBargeIn: false,
  voices: "per-speaker",
};

const textEncoder = new TextEncoder();

function defaultDecodeUtterance(
  utteranceId: number,
  frames: ReadonlyArray<VoiceUplinkAudioFrame>,
  final: boolean,
): string {
  const totalBytes = frames.reduce((sum, frame) => sum + frame.pcm16.byteLength, 0);
  return `${final ? "final" : "tentative"}:u${utteranceId}:${totalBytes}b`;
}

function defaultSynthesizeClause(
  turnId: string,
  generation: number,
  text: string,
): ReadonlyArray<Uint8Array> {
  const bytes = textEncoder.encode(`${turnId}:${generation}:${text}`);
  if (bytes.byteLength <= PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES) {
    return [bytes.byteLength > 0 ? bytes : new Uint8Array([0])];
  }
  const chunks: Array<Uint8Array> = [];
  for (
    let offset = 0;
    offset < bytes.byteLength;
    offset += PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES
  ) {
    chunks.push(bytes.subarray(offset, offset + PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES));
  }
  return chunks;
}

type LoopbackCaptureState =
  | { readonly kind: "muted" }
  | { readonly kind: "listening" }
  | {
      readonly kind: "speaking";
      readonly utteranceId: number;
      readonly frames: Array<VoiceUplinkAudioFrame>;
    };

type LoopbackSpeakingState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "speaking";
      readonly turnId: string;
      readonly generation: number;
      readonly fiber: Fiber.Fiber<void, never>;
      playoutDrained: Deferred.Deferred<void>;
      emittedAudioSeq: number;
      consumedAudioSeq: number;
      drainedAudioSeq: number;
      terminalEmitted: boolean;
    };

interface QueuedAudioEntry {
  readonly chunk: VoiceDownlinkAudioChunk;
  readonly onConsumed?: Effect.Effect<void>;
}

export function makeLoopbackVoiceSessionEngine(
  options: LoopbackVoiceSessionEngineOptions = {},
): VoiceSessionEngine["Service"] {
  const capabilities = options.capabilities ?? DEFAULT_LOOPBACK_CAPABILITIES;
  const decodeUtterance = options.decodeUtterance ?? defaultDecodeUtterance;
  const synthesizeClause = options.synthesizeClause ?? defaultSynthesizeClause;

  const open = Effect.fn("VoiceSessionEngine.loopback.open")(function* (grant: VoiceSessionGrant) {
    const scope = yield* Scope.Scope;
    const eventQueue = yield* Queue.unbounded<ProjectHubVoiceCallEventBody, Cause.Done>();
    const audioQueue = yield* Queue.unbounded<QueuedAudioEntry, Cause.Done>();

    let disposed = false;
    let capture: LoopbackCaptureState = { kind: "listening" };
    let captureEpoch = 0;
    let speaking: LoopbackSpeakingState = { kind: "idle" };
    let highestCancelledGeneration = 0;
    let highestStartedGeneration = 0;
    let audioSeq = 0;
    const finalizedUtterances = new Set<number>();

    const emitEvent = (event: ProjectHubVoiceCallEventBody) =>
      disposed ? Effect.void : Queue.offer(eventQueue, event).pipe(Effect.asVoid);

    const emitAudio = (entry: QueuedAudioEntry) =>
      disposed ? Effect.void : Queue.offer(audioQueue, entry).pipe(Effect.asVoid);

    const finishSpeakingTurn = Effect.fnUntraced(function* (
      turn: Extract<LoopbackSpeakingState, { readonly kind: "speaking" }>,
      reason: "done" | "interrupted" | "failed",
    ) {
      if (turn.terminalEmitted) return;
      turn.terminalEmitted = true;
      if (speaking.kind === "speaking" && speaking.generation === turn.generation) {
        speaking = { kind: "idle" };
      }
      yield* emitEvent({
        type: "turn.ended",
        turnId: turn.turnId,
        generation: turn.generation,
        reason,
      });
    });

    const interruptActiveTurn = Effect.fnUntraced(function* (generationCeiling: number) {
      if (speaking.kind !== "speaking" || speaking.generation > generationCeiling) {
        return;
      }
      const active = speaking;
      speaking = { kind: "idle" };
      yield* Queue.clear(audioQueue).pipe(Effect.ignore);
      yield* finishSpeakingTurn(active, "interrupted");
      yield* Fiber.interrupt(active.fiber);
    });

    yield* Scope.addFinalizer(
      scope,
      Effect.gen(function* () {
        disposed = true;
        captureEpoch += 1;
        if (speaking.kind === "speaking") {
          const active = speaking;
          speaking = { kind: "idle" };
          yield* Fiber.interrupt(active.fiber);
        }
        yield* Queue.end(eventQueue);
        yield* Queue.end(audioQueue);
        if (options.onDispose !== undefined) {
          yield* options.onDispose(grant).pipe(Effect.ignore);
        }
      }),
    );

    // Per-frame hot path stays untraced; open/cancel/mute/abort/playoutDrained carry spans.
    const feed = Effect.fnUntraced(function* (frame: VoiceUplinkAudioFrame) {
      if (disposed) {
        return yield* new VoiceSessionEngineError({
          operation: "feed",
          reason: "Voice session is disposed.",
        });
      }
      if (frame.epoch !== grant.epoch) return;
      if (capture.kind === "muted") return;
      if (finalizedUtterances.has(frame.utteranceId)) return;

      const feedCaptureEpoch = captureEpoch;
      const isFeedStale = () =>
        disposed ||
        capture.kind === "muted" ||
        captureEpoch !== feedCaptureEpoch ||
        finalizedUtterances.has(frame.utteranceId);

      if (options.onFeed !== undefined) {
        yield* options.onFeed(frame);
      }
      if (isFeedStale()) {
        return;
      }

      if (frame.pcm16.byteLength > 0) {
        if (capabilities.nativeBargeIn && speaking.kind === "speaking") {
          highestCancelledGeneration = Math.max(highestCancelledGeneration, speaking.generation);
          yield* interruptActiveTurn(speaking.generation);
          if (isFeedStale()) {
            return;
          }
        }

        if (capture.kind === "listening") {
          capture = { kind: "speaking", utteranceId: frame.utteranceId, frames: [frame] };
          yield* emitEvent({ type: "capture", state: "speaking" });
        } else if (capture.kind === "speaking" && capture.utteranceId !== frame.utteranceId) {
          // Finalize prior unclosed utterance implicitly only if nativeTurnDetection is enabled;
          // otherwise replace cleanly without emitting duplicate finals.
          capture = { kind: "speaking", utteranceId: frame.utteranceId, frames: [frame] };
        } else if (capture.kind === "speaking") {
          capture.frames.push(frame);
        } else {
          return;
        }

        if (!frame.endOfUtterance) {
          yield* emitEvent({
            type: "heard",
            utteranceId: String(frame.utteranceId),
            text: decodeUtterance(frame.utteranceId, capture.frames, false),
            final: false,
          });
        }
      }

      if (frame.endOfUtterance) {
        if (capture.kind !== "speaking" || capture.utteranceId !== frame.utteranceId) {
          return;
        }
        const frames = capture.frames;
        finalizedUtterances.add(frame.utteranceId);
        capture = { kind: "listening" };
        yield* emitEvent({
          type: "heard",
          utteranceId: String(frame.utteranceId),
          text: decodeUtterance(frame.utteranceId, frames, true),
          final: true,
        });
        yield* emitEvent({ type: "capture", state: "listening" });
      }
    });

    const abortUtterance = Effect.fn("VoiceSessionEngine.loopback.abortUtterance")(function* (
      utteranceId?: number,
    ) {
      if (disposed) return;
      captureEpoch += 1;
      if (utteranceId !== undefined) {
        finalizedUtterances.add(utteranceId);
      }
      if (
        capture.kind === "speaking" &&
        (utteranceId === undefined || capture.utteranceId === utteranceId)
      ) {
        capture = { kind: "listening" };
        yield* emitEvent({ type: "capture", state: "listening" });
      }
    });

    const say = Effect.fn("VoiceSessionEngine.loopback.say")(function* (request: VoiceSayRequest) {
      if (disposed) {
        return yield* new VoiceSessionEngineError({
          operation: "say",
          reason: "Voice session is disposed.",
        });
      }
      if (
        request.generation <= highestCancelledGeneration ||
        request.generation <= highestStartedGeneration
      ) {
        return;
      }

      if (speaking.kind === "speaking") {
        highestCancelledGeneration = Math.max(highestCancelledGeneration, speaking.generation);
        yield* interruptActiveTurn(speaking.generation);
      }

      highestStartedGeneration = request.generation;
      const playoutDrainedDeferred = yield* Deferred.make<void>();
      // Enforces a strict 1-clause-ahead synthesis bound: clause N+1 blocks until clause N's
      // audio has been pulled from `session.audio`.
      const turnClauseSlot = yield* Semaphore.make(1);
      let emittedAudioChunks = 0;

      const turnState: Extract<LoopbackSpeakingState, { readonly kind: "speaking" }> = {
        kind: "speaking",
        turnId: request.turnId,
        generation: request.generation,
        fiber: undefined as unknown as Fiber.Fiber<void, never>,
        playoutDrained: playoutDrainedDeferred,
        emittedAudioSeq: 0,
        consumedAudioSeq: 0,
        drainedAudioSeq: 0,
        terminalEmitted: false,
      };

      const isGenerationCurrent = () =>
        !disposed &&
        !turnState.terminalEmitted &&
        request.generation > highestCancelledGeneration &&
        speaking.kind === "speaking" &&
        speaking.generation === request.generation;

      yield* emitEvent({
        type: "turn.started",
        turnId: request.turnId,
        generation: request.generation,
        speaker: request.speaker,
      });

      const runTurn = request.textStream.pipe(
        Stream.runForEach((clause) =>
          Effect.gen(function* () {
            if (!isGenerationCurrent()) return;
            const trimmed = clause.trim();
            if (trimmed.length === 0) return;
            yield* turnClauseSlot.take(1);
            if (!isGenerationCurrent()) {
              yield* turnClauseSlot.release(1);
              return;
            }
            yield* emitEvent({
              type: "turn.text",
              turnId: request.turnId,
              generation: request.generation,
              text: trimmed,
            });
            const chunks = synthesizeClause(request.turnId, request.generation, trimmed);
            if (chunks.length === 0) {
              yield* turnClauseSlot.release(1);
              return;
            }
            for (let index = 0; index < chunks.length; index += 1) {
              if (!isGenerationCurrent()) {
                yield* turnClauseSlot.release(1);
                return;
              }
              const audioBytes = chunks[index]!;
              const isLastChunkOfClause = index === chunks.length - 1;
              audioSeq += 1;
              const chunkSeq = audioSeq;
              emittedAudioChunks += 1;
              turnState.emittedAudioSeq = chunkSeq;
              turnState.playoutDrained = yield* Deferred.make<void>();
              const markConsumed = Effect.sync(() => {
                turnState.consumedAudioSeq = Math.max(turnState.consumedAudioSeq, chunkSeq);
              });
              yield* emitAudio({
                chunk: {
                  epoch: grant.epoch,
                  turnId: request.turnId,
                  generation: request.generation,
                  seq: chunkSeq,
                  audio: audioBytes,
                },
                onConsumed: isLastChunkOfClause
                  ? markConsumed.pipe(Effect.andThen(turnClauseSlot.release(1).pipe(Effect.asVoid)))
                  : markConsumed,
              });
            }
          }),
        ),
        Effect.andThen(
          Effect.gen(function* () {
            if (!isGenerationCurrent()) return;
            if (emittedAudioChunks > 0) {
              // Wait until the final clause has left the engine buffer AND playout drained.
              yield* turnClauseSlot.take(1);
              yield* turnClauseSlot.release(1);
              while (
                isGenerationCurrent() &&
                turnState.drainedAudioSeq < turnState.emittedAudioSeq
              ) {
                yield* Deferred.await(turnState.playoutDrained);
              }
            }
            if (isGenerationCurrent()) {
              yield* finishSpeakingTurn(turnState, "done");
            }
          }),
        ),
        Effect.catch(() =>
          Effect.suspend(() =>
            isGenerationCurrent() ? finishSpeakingTurn(turnState, "failed") : Effect.void,
          ),
        ),
      );

      const fiber = yield* Effect.forkIn(runTurn, scope);
      (turnState as { fiber: Fiber.Fiber<void, never> }).fiber = fiber;
      speaking = turnState;
    });

    const cancel = Effect.fn("VoiceSessionEngine.loopback.cancel")(function* (
      generation: number,
      _playedMs?: number,
    ) {
      if (disposed) return;
      highestCancelledGeneration = Math.max(highestCancelledGeneration, generation);
      yield* interruptActiveTurn(generation);
    });

    const playoutDrained = Effect.fn("VoiceSessionEngine.loopback.playoutDrained")(function* (
      turnId: string,
      generation: number,
    ) {
      if (disposed) return;
      if (
        speaking.kind === "speaking" &&
        speaking.turnId === turnId &&
        speaking.generation === generation &&
        generation > highestCancelledGeneration
      ) {
        if (speaking.consumedAudioSeq > speaking.drainedAudioSeq) {
          speaking.drainedAudioSeq = speaking.consumedAudioSeq;
        }
        if (speaking.emittedAudioSeq > 0 && speaking.drainedAudioSeq >= speaking.emittedAudioSeq) {
          yield* Deferred.succeed(speaking.playoutDrained, undefined).pipe(Effect.ignore);
        }
      }
    });

    const mute = Effect.fn("VoiceSessionEngine.loopback.mute")(function* (on: boolean) {
      if (disposed) return;
      if (on) {
        captureEpoch += 1;
        capture = { kind: "muted" };
        yield* emitEvent({ type: "capture", state: "muted" });
      } else if (capture.kind === "muted") {
        capture = { kind: "listening" };
        yield* emitEvent({ type: "capture", state: "listening" });
      }
    });

    // Pull strictly 1 chunk at a time so clause backpressure & cancellation never batch-prefetch.
    const audioStream: Stream.Stream<VoiceDownlinkAudioChunk, VoiceSessionEngineError> =
      Stream.unfold(undefined, () =>
        Effect.gen(function* () {
          while (true) {
            const entryOpt = yield* Queue.take(audioQueue).pipe(
              Effect.asSome,
              Effect.catchTags({ Done: () => Effect.succeedNone }),
            );
            if (Option.isNone(entryOpt)) return undefined;
            const entry = entryOpt.value;
            if (entry.onConsumed !== undefined) {
              yield* entry.onConsumed;
            }
            if (entry.chunk.generation <= highestCancelledGeneration) {
              continue;
            }
            return [entry.chunk, undefined] as const;
          }
        }),
      );

    return {
      capabilities,
      events: Stream.fromQueue(eventQueue),
      audio: audioStream,
      feed,
      abortUtterance,
      say,
      cancel,
      playoutDrained,
      mute,
    } satisfies VoiceSession;
  });

  return VoiceSessionEngine.of({
    capabilities,
    open,
  });
}

export const layerLoopback = (options: LoopbackVoiceSessionEngineOptions = {}) =>
  Layer.succeed(VoiceSessionEngine, makeLoopbackVoiceSessionEngine(options));
