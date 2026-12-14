import {
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES,
  type ProjectHubVoiceCallEventBody,
  type ProjectHubVoiceCapabilities,
  type ProjectHubVoiceSpeechConfig,
  type ProjectHubVoiceSttConfig,
  type ProjectHubVoiceTtsConfig,
  type SpeechSynthesisRequest,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as CloudSpeech from "../../speech/CloudSpeech.ts";
import * as LocalSpeechSynthesis from "../../speech/LocalSpeechSynthesis.ts";
import * as SpeechService from "../../speech/SpeechService.ts";
import * as VoiceSessionEngine from "./VoiceSessionEngine.ts";

const SAMPLE_RATE = 16_000;
const MAX_UTTERANCE_SECONDS = 45;
const MAX_UTTERANCE_FLOAT32_BYTES =
  SAMPLE_RATE * Float32Array.BYTES_PER_ELEMENT * MAX_UTTERANCE_SECONDS;
const MAX_CLAUSE_CHARS = 220;

const CASCADE_CAPABILITIES: ProjectHubVoiceCapabilities = {
  nativeTurnDetection: false,
  nativeBargeIn: false,
  voices: "per-speaker",
};

const DEFAULT_STT_CONFIG: ProjectHubVoiceSttConfig = { kind: "local" };
const DEFAULT_TTS_CONFIG: ProjectHubVoiceTtsConfig = {
  kind: "local",
  model: "",
  voice: "",
  speed: 1,
  language: "auto",
};

// Strips reasoning, tool payloads, fenced code, private keys, credentials, and raw URLs before TTS.
const STRIP_BLOCK_TAG_RE =
  /<(thinking|reasoning|analysis|tool_call|tool_result|tool_use|function_calls?)\b[^>]*>[\s\S]*?<\/\1>/gi;
const STRIP_FENCED_CODE_RE = /```[\s\S]*?```/g;
const STRIP_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const STRIP_INLINE_CODE_RE = /`([^`]{0,120})`/g;
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\((?:https?|wss?|file|mailto):[^)]+\)/gi;
const RAW_URL_RE = /\b(?:https?|wss?|file|ftp):\/\/[^\s<>()]+/gi;
const SECRET_TOKEN_RE =
  /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16}|Bearer\s+[A-Za-z0-9._~+/-]{12,}|(?:api[_-]?key|token|secret|password|passwd|auth[_-]?token)\s*[:=]\s*[^\s,;]+)/gi;
const MARKDOWN_FORMATTING_RE = /(?:^|\s)[#>*_~]+(?=\s|$)|[*_~]{1,3}/g;

/** Converts 16 kHz mono Int16LE PCM bytes to Float32LE bytes for `SpeechService` / `CloudSpeech`. */
function pcm16ToFloat32Bytes(pcm16: Uint8Array): Uint8Array {
  if (pcm16.byteLength === 0) return new Uint8Array(0);
  if (pcm16.byteLength % 2 !== 0) {
    throw new RangeError("PCM16 buffer must have an even byte length.");
  }
  const sampleCount = pcm16.byteLength / 2;
  const view = new DataView(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
  const floats = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = view.getInt16(i * 2, true);
    floats[i] = Math.max(-1, Math.min(1, sample < 0 ? sample / 32_768 : sample / 32_767));
  }
  return new Uint8Array(floats.buffer);
}

/**
 * Sanitizes text before speech synthesis: removes reasoning/tool tags, fenced code blocks,
 * credentials/secrets, raw URLs, and markdown noise so sensitive or unpronounceable payloads
 * are never spoken aloud.
 */
export function sanitizeSpokenText(raw: string): string {
  if (raw.length === 0) return "";
  let cleaned = raw
    .replaceAll(STRIP_BLOCK_TAG_RE, " ")
    .replaceAll(STRIP_FENCED_CODE_RE, " ")
    .replaceAll(STRIP_PRIVATE_KEY_RE, " ")
    .replaceAll(MARKDOWN_LINK_RE, "$1")
    .replaceAll(RAW_URL_RE, " ")
    .replaceAll(SECRET_TOKEN_RE, " ")
    .replaceAll(STRIP_INLINE_CODE_RE, (_match, code: string) => {
      // Omit multi-token or path/symbol-heavy code spans; keep short plain identifiers.
      const trimmed = code.trim();
      if (trimmed.length === 0 || trimmed.length > 36 || /[/{}()[\];=<>\\|]/.test(trimmed)) {
        return " ";
      }
      return trimmed;
    })
    .replaceAll(MARKDOWN_FORMATTING_RE, " ");
  // Strip any unclosed opening/closing reasoning or tool tag remnants.
  cleaned = cleaned.replaceAll(
    /<\/?(?:thinking|reasoning|analysis|tool_call|tool_result|tool_use|function_calls?)\b[^>]*>/gi,
    " ",
  );
  return cleaned.replaceAll(/\s+/g, " ").trim();
}

/**
 * Splits streaming or final-only text into stable spoken clauses.
 * Keeps incomplete trailing fragments buffered until sentence punctuation, a newline,
 * a bounded length split, or `flush = true`.
 */
export function extractStableClauses(
  buffer: string,
  flush: boolean,
): { readonly clauses: ReadonlyArray<string>; readonly remainder: string } {
  const clauses: Array<string> = [];
  let rest = buffer;

  const pushClause = (raw: string) => {
    const sanitized = sanitizeSpokenText(raw);
    if (sanitized.length > 0) {
      clauses.push(sanitized);
    }
  };

  while (rest.length > 0) {
    // Wait while inside an unclosed fenced code block or reasoning/tool tag unless flushing.
    const openFence = rest.indexOf("```");
    if (openFence !== -1) {
      const closeFence = rest.indexOf("```", openFence + 3);
      if (closeFence === -1) {
        if (!flush) {
          if (openFence > 0) {
            pushClause(rest.slice(0, openFence));
            rest = rest.slice(openFence);
          }
          break;
        }
        pushClause(rest.slice(0, openFence));
        rest = "";
        break;
      }
      const before = rest.slice(0, openFence);
      const after = rest.slice(closeFence + 3);
      rest = `${before}\n${after}`;
      continue;
    }

    const openTagMatch =
      /<(thinking|reasoning|analysis|tool_call|tool_result|tool_use|function_calls?)\b[^>]*>/i.exec(
        rest,
      );
    if (openTagMatch !== null) {
      const tagName = openTagMatch[1]!;
      const closeTagRe = new RegExp(`</${tagName}\\s*>`, "i");
      const closeMatch = closeTagRe.exec(rest.slice(openTagMatch.index + openTagMatch[0].length));
      if (closeMatch === null) {
        if (!flush) {
          if (openTagMatch.index > 0) {
            pushClause(rest.slice(0, openTagMatch.index));
            rest = rest.slice(openTagMatch.index);
          }
          break;
        }
        pushClause(rest.slice(0, openTagMatch.index));
        rest = "";
        break;
      }
      const endOffset =
        openTagMatch.index + openTagMatch[0].length + closeMatch.index + closeMatch[0].length;
      rest = `${rest.slice(0, openTagMatch.index)}\n${rest.slice(endOffset)}`;
      continue;
    }

    const boundaryMatch = /([.!?…;:]["'”’)\]]*(?:\s+|$)|\n+)/.exec(rest);
    if (boundaryMatch !== null) {
      const cut = boundaryMatch.index + boundaryMatch[0].length;
      // Avoid splitting a trailing period when more text may still arrive unless followed by space/newline or flush.
      if (!flush && cut === rest.length && !/\s$/.test(boundaryMatch[0])) {
        break;
      }
      pushClause(rest.slice(0, cut));
      rest = rest.slice(cut);
      continue;
    }

    if (rest.length >= MAX_CLAUSE_CHARS) {
      let cut = rest.lastIndexOf(" ", MAX_CLAUSE_CHARS);
      if (cut < Math.floor(MAX_CLAUSE_CHARS / 2)) {
        cut = MAX_CLAUSE_CHARS;
      }
      pushClause(rest.slice(0, cut));
      rest = rest.slice(cut).trimStart();
      continue;
    }

    if (flush) {
      pushClause(rest);
      rest = "";
    }
    break;
  }

  return { clauses, remainder: rest };
}

function findMp3FrameSplit(bytes: Uint8Array, start: number, maxEnd: number): number {
  const minSplit = start + Math.floor((maxEnd - start) / 2);
  for (let i = maxEnd - 2; i >= minSplit; i -= 1) {
    if (bytes[i] === 0xff && (bytes[i + 1]! & 0xe0) === 0xe0) {
      return i;
    }
  }
  return maxEnd;
}

/** Slices downlink audio buffers into bounded chunks (`<= 32 KiB`), aligning on MP3 sync headers when present. */
function sliceDownlinkAudio(bytes: Uint8Array): ReadonlyArray<Uint8Array> {
  if (bytes.byteLength === 0) return [];
  if (bytes.byteLength <= PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES) {
    return [bytes];
  }
  const chunks: Array<Uint8Array> = [];
  let offset = 0;
  while (offset < bytes.byteLength) {
    const remaining = bytes.byteLength - offset;
    if (remaining <= PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES) {
      chunks.push(bytes.subarray(offset));
      break;
    }
    const end = findMp3FrameSplit(
      bytes,
      offset,
      offset + PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES,
    );
    chunks.push(bytes.subarray(offset, end));
    offset = end;
  }
  return chunks;
}

export interface ServerSpeechEngineDeps {
  readonly speechService?: SpeechService.SpeechService["Service"] | undefined;
  readonly localSynthesis?: LocalSpeechSynthesis.LocalSpeechSynthesis["Service"] | undefined;
  readonly cloudSpeech?: CloudSpeech.CloudSpeech["Service"] | undefined;
}

export interface ServerSpeechEngineOptions {
  readonly capabilities?: ProjectHubVoiceCapabilities | undefined;
  readonly defaultSpeech?: ProjectHubVoiceSpeechConfig | undefined;
  readonly transcriptionOptions?: Partial<SpeechTranscriptionOptions> | undefined;
  readonly onFeed?:
    | ((frame: VoiceSessionEngine.VoiceUplinkAudioFrame) => Effect.Effect<void>)
    | undefined;
  readonly onDispose?:
    | ((grant: VoiceSessionEngine.VoiceSessionGrant) => Effect.Effect<void>)
    | undefined;
}

type CascadeCaptureState =
  | { readonly kind: "muted" }
  | { readonly kind: "listening" }
  | {
      readonly kind: "speaking_local";
      readonly utteranceId: number;
      readonly utteranceScope: Scope.Closeable;
      readonly stream: SpeechService.SpeechStream;
      totalFloat32Bytes: number;
    }
  | {
      readonly kind: "speaking_cloud";
      readonly utteranceId: number;
      readonly chunks: Array<Uint8Array>;
      totalFloat32Bytes: number;
    };

type CascadeSpeakingState =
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
  readonly chunk: VoiceSessionEngine.VoiceDownlinkAudioChunk;
  readonly onConsumed?: Effect.Effect<void> | undefined;
}

function concatBytes(chunks: ReadonlyArray<Uint8Array>, totalLength: number): Uint8Array {
  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function buildSynthesisRequest(
  text: string,
  tts: ProjectHubVoiceTtsConfig,
): SpeechSynthesisRequest {
  return {
    text,
    model: tts.model ?? "",
    voice: tts.voice ?? "",
    speed: tts.speed ?? 1,
    language: tts.language ?? "auto",
  };
}

export function makeServerSpeechEngine(
  deps: ServerSpeechEngineDeps,
  options: ServerSpeechEngineOptions = {},
): VoiceSessionEngine.VoiceSessionEngine["Service"] {
  const capabilities = options.capabilities ?? CASCADE_CAPABILITIES;
  const sttOptions: SpeechTranscriptionOptions = {
    ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
    ...options.transcriptionOptions,
  };

  const open = Effect.fn("ServerSpeechEngine.open")(function* (
    grant: VoiceSessionEngine.VoiceSessionGrant,
  ) {
    const scope = yield* Scope.Scope;
    const eventQueue = yield* Queue.unbounded<ProjectHubVoiceCallEventBody, Cause.Done>();
    const audioQueue = yield* Queue.unbounded<QueuedAudioEntry, Cause.Done>();
    const captureLock = yield* Semaphore.make(1);

    // Pin the explicitly consented STT & TTS providers for this epoch; never silently switch.
    const sttConfig: ProjectHubVoiceSttConfig =
      grant.speech?.stt ?? options.defaultSpeech?.stt ?? DEFAULT_STT_CONFIG;
    const ttsConfig: ProjectHubVoiceTtsConfig =
      grant.speech?.tts ?? options.defaultSpeech?.tts ?? DEFAULT_TTS_CONFIG;

    let disposed = false;
    let capture: CascadeCaptureState = { kind: "listening" };
    let captureEpoch = 0;
    let speaking: CascadeSpeakingState = { kind: "idle" };
    let highestCancelledGeneration = 0;
    let highestStartedGeneration = 0;
    let audioSeq = 0;
    const finalizedUtterances = new Set<number>();

    const emitEvent = (event: ProjectHubVoiceCallEventBody) =>
      disposed ? Effect.void : Queue.offer(eventQueue, event).pipe(Effect.asVoid);

    const emitAudio = (entry: QueuedAudioEntry) =>
      disposed ? Effect.void : Queue.offer(audioQueue, entry).pipe(Effect.asVoid);

    // Always release SpeechService's single busy STT slot when an utterance ends, fails, aborts, mutes, or disposes.
    const closeActiveLocalStream = Effect.fnUntraced(function* () {
      if (capture.kind === "speaking_local") {
        const activeScope = capture.utteranceScope;
        capture = { kind: "listening" };
        yield* Scope.close(activeScope, Exit.void).pipe(Effect.ignore);
      } else if (capture.kind === "speaking_cloud") {
        capture = { kind: "listening" };
      }
    });

    const finishSpeakingTurn = Effect.fnUntraced(function* (
      turn: Extract<CascadeSpeakingState, { readonly kind: "speaking" }>,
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
        yield* closeActiveLocalStream();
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

    const synthesizeClauseStream = (
      clause: string,
    ): Stream.Stream<
      CloudSpeech.SpeechSynthesisPart,
      VoiceSessionEngine.VoiceSessionEngineError
    > => {
      const request = buildSynthesisRequest(clause, ttsConfig);
      if (ttsConfig.kind === "cloud") {
        if (deps.cloudSpeech === undefined) {
          return Stream.fail(
            new VoiceSessionEngine.VoiceSessionEngineError({
              operation: "say",
              reason: `Cloud speech synthesis provider '${ttsConfig.provider}' is unavailable.`,
            }),
          );
        }
        return deps.cloudSpeech.stream(ttsConfig.provider, request).pipe(
          Stream.mapError(
            (cause) =>
              new VoiceSessionEngine.VoiceSessionEngineError({
                operation: "say",
                reason: `Cloud synthesis (${ttsConfig.provider}) failed.`,
                cause,
              }),
          ),
        );
      }
      if (deps.localSynthesis === undefined) {
        return Stream.fail(
          new VoiceSessionEngine.VoiceSessionEngineError({
            operation: "say",
            reason: "Local speech synthesis is unavailable.",
          }),
        );
      }
      return deps.localSynthesis.stream(request).pipe(
        Stream.mapError(
          (cause) =>
            new VoiceSessionEngine.VoiceSessionEngineError({
              operation: "say",
              reason: "Local speech synthesis failed.",
              cause,
            }),
        ),
      );
    };

    // Per-frame hot path stays untraced; open/cancel/mute/abort/playoutDrained carry spans.
    const feed = Effect.fnUntraced(function* (frame: VoiceSessionEngine.VoiceUplinkAudioFrame) {
      if (disposed) {
        return yield* new VoiceSessionEngine.VoiceSessionEngineError({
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
      if (isFeedStale()) return;

      yield* captureLock.withPermits(1)(
        Effect.gen(function* () {
          if (isFeedStale()) return;

          if (frame.pcm16.byteLength > 0) {
            if (capabilities.nativeBargeIn && speaking.kind === "speaking") {
              highestCancelledGeneration = Math.max(
                highestCancelledGeneration,
                speaking.generation,
              );
              yield* interruptActiveTurn(speaking.generation);
              if (isFeedStale()) return;
            }

            const float32Bytes = yield* Effect.try({
              try: () => pcm16ToFloat32Bytes(frame.pcm16),
              catch: (cause) =>
                new VoiceSessionEngine.VoiceSessionEngineError({
                  operation: "feed",
                  reason: "Invalid PCM16 uplink audio frame.",
                  cause,
                }),
            });

            if (sttConfig.kind === "local") {
              if (deps.speechService === undefined) {
                return yield* new VoiceSessionEngine.VoiceSessionEngineError({
                  operation: "feed",
                  reason: "Local speech transcription service is unavailable.",
                });
              }

              // If a different utterance arrives without an explicit end, close the prior slot first.
              if (capture.kind === "speaking_local" && capture.utteranceId !== frame.utteranceId) {
                yield* closeActiveLocalStream();
                if (isFeedStale()) return;
              }

              if (capture.kind === "listening") {
                const utteranceScope = yield* Scope.make();
                const streamResult = yield* deps.speechService
                  .startStream(sttOptions)
                  .pipe(Scope.provide(utteranceScope), Effect.result);
                if (streamResult._tag === "Failure") {
                  yield* Scope.close(utteranceScope, Exit.void).pipe(Effect.ignore);
                  return yield* new VoiceSessionEngine.VoiceSessionEngineError({
                    operation: "feed",
                    reason: "Failed to start local speech transcription stream.",
                    cause: streamResult.failure,
                  });
                }
                if (isFeedStale()) {
                  yield* Scope.close(utteranceScope, Exit.void).pipe(Effect.ignore);
                  return;
                }
                capture = {
                  kind: "speaking_local",
                  utteranceId: frame.utteranceId,
                  utteranceScope,
                  stream: streamResult.success,
                  totalFloat32Bytes: 0,
                };
                yield* emitEvent({ type: "capture", state: "speaking" });
              }

              if (capture.kind !== "speaking_local" || capture.utteranceId !== frame.utteranceId) {
                return;
              }
              if (
                capture.totalFloat32Bytes + float32Bytes.byteLength >
                MAX_UTTERANCE_FLOAT32_BYTES
              ) {
                yield* closeActiveLocalStream();
                finalizedUtterances.add(frame.utteranceId);
                yield* emitEvent({ type: "capture", state: "listening" });
                return;
              }

              capture.totalFloat32Bytes += float32Bytes.byteLength;
              const feedResult = yield* capture.stream.feed(float32Bytes).pipe(Effect.result);
              if (feedResult._tag === "Failure") {
                yield* closeActiveLocalStream();
                return yield* new VoiceSessionEngine.VoiceSessionEngineError({
                  operation: "feed",
                  reason: "Local speech stream feed failed.",
                  cause: feedResult.failure,
                });
              }
              if (isFeedStale()) return;

              if (!frame.endOfUtterance && feedResult.success.text !== null) {
                const combined = [
                  feedResult.success.text.committed,
                  feedResult.success.text.tentative,
                ]
                  .filter((part) => part.trim().length > 0)
                  .join(" ")
                  .trim();
                if (combined.length > 0) {
                  yield* emitEvent({
                    type: "heard",
                    utteranceId: String(frame.utteranceId),
                    text: combined,
                    final: false,
                  });
                }
              }
            } else {
              // Explicitly configured cloud batch STT (does not stream).
              if (deps.cloudSpeech === undefined) {
                return yield* new VoiceSessionEngine.VoiceSessionEngineError({
                  operation: "feed",
                  reason: `Cloud speech transcription provider '${sttConfig.provider}' is unavailable.`,
                });
              }
              if (capture.kind === "speaking_cloud" && capture.utteranceId !== frame.utteranceId) {
                capture = { kind: "listening" };
              }
              if (capture.kind === "listening") {
                capture = {
                  kind: "speaking_cloud",
                  utteranceId: frame.utteranceId,
                  chunks: [],
                  totalFloat32Bytes: 0,
                };
                yield* emitEvent({ type: "capture", state: "speaking" });
              }
              if (capture.kind !== "speaking_cloud" || capture.utteranceId !== frame.utteranceId) {
                return;
              }
              if (
                capture.totalFloat32Bytes + float32Bytes.byteLength >
                MAX_UTTERANCE_FLOAT32_BYTES
              ) {
                capture = { kind: "listening" };
                finalizedUtterances.add(frame.utteranceId);
                yield* emitEvent({ type: "capture", state: "listening" });
                return;
              }
              capture.chunks.push(float32Bytes);
              capture.totalFloat32Bytes += float32Bytes.byteLength;
            }
          }

          if (frame.endOfUtterance) {
            if (capture.kind === "speaking_local" && capture.utteranceId === frame.utteranceId) {
              const activeStream = capture.stream;
              const activeScope = capture.utteranceScope;
              capture = { kind: "listening" };
              const finishResult = yield* activeStream.finish.pipe(
                Effect.ensuring(Scope.close(activeScope, Exit.void).pipe(Effect.ignore)),
                Effect.result,
              );
              if (finishResult._tag === "Failure") {
                return yield* new VoiceSessionEngine.VoiceSessionEngineError({
                  operation: "feed",
                  reason: "Local speech stream finish failed.",
                  cause: finishResult.failure,
                });
              }
              if (isFeedStale()) return;
              finalizedUtterances.add(frame.utteranceId);
              const text = finishResult.success.trim();
              if (text.length > 0) {
                yield* emitEvent({
                  type: "heard",
                  utteranceId: String(frame.utteranceId),
                  text,
                  final: true,
                });
              }
              yield* emitEvent({ type: "capture", state: "listening" });
            } else if (
              capture.kind === "speaking_cloud" &&
              capture.utteranceId === frame.utteranceId &&
              sttConfig.kind === "cloud" &&
              deps.cloudSpeech !== undefined
            ) {
              const chunks = capture.chunks;
              const totalBytes = capture.totalFloat32Bytes;
              capture = { kind: "listening" };
              if (totalBytes === 0) {
                finalizedUtterances.add(frame.utteranceId);
                yield* emitEvent({ type: "capture", state: "listening" });
                return;
              }
              const combined = concatBytes(chunks, totalBytes);
              const transcribeResult = yield* deps.cloudSpeech
                .transcribe(sttConfig.provider, combined, sttOptions, sttConfig.model)
                .pipe(Effect.result);
              if (transcribeResult._tag === "Failure") {
                return yield* new VoiceSessionEngine.VoiceSessionEngineError({
                  operation: "feed",
                  reason: `Cloud speech transcription (${sttConfig.provider}) failed.`,
                  cause: transcribeResult.failure,
                });
              }
              if (isFeedStale()) return;
              finalizedUtterances.add(frame.utteranceId);
              const text = transcribeResult.success.trim();
              if (text.length > 0) {
                yield* emitEvent({
                  type: "heard",
                  utteranceId: String(frame.utteranceId),
                  text,
                  final: true,
                });
              }
              yield* emitEvent({ type: "capture", state: "listening" });
            }
          }
        }),
      );
    });

    const abortUtterance = Effect.fn("ServerSpeechEngine.abortUtterance")(function* (
      utteranceId?: number,
    ) {
      if (disposed) return;
      captureEpoch += 1;
      if (utteranceId !== undefined) {
        finalizedUtterances.add(utteranceId);
      }
      if (
        (capture.kind === "speaking_local" || capture.kind === "speaking_cloud") &&
        (utteranceId === undefined || capture.utteranceId === utteranceId)
      ) {
        yield* closeActiveLocalStream();
        yield* emitEvent({ type: "capture", state: "listening" });
      }
    });

    const say = Effect.fn("ServerSpeechEngine.say")(function* (
      request: VoiceSessionEngine.VoiceSayRequest,
    ) {
      if (disposed) {
        return yield* new VoiceSessionEngine.VoiceSessionEngineError({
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
      // Strict 1-clause-ahead bound: clause N+1 blocks until clause N's final audio chunk is pulled.
      const turnClauseSlot = yield* Semaphore.make(1);
      let emittedAudioChunks = 0;

      const turnState: Extract<CascadeSpeakingState, { readonly kind: "speaking" }> = {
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

      const speakClause = Effect.fnUntraced(function* (clause: string) {
        if (!isGenerationCurrent()) return;
        const trimmed = clause.trim();
        if (trimmed.length === 0) return;

        yield* turnClauseSlot.take(1);
        let slotReleased = false;
        const releaseSlot = Effect.suspend(() => {
          if (slotReleased) return Effect.void;
          slotReleased = true;
          return turnClauseSlot.release(1).pipe(Effect.asVoid);
        });

        if (!isGenerationCurrent()) {
          yield* releaseSlot;
          return;
        }

        yield* emitEvent({
          type: "turn.text",
          turnId: request.turnId,
          generation: request.generation,
          text: trimmed,
        });

        // Stream audio chunks as synthesis produces them, deferring clause-slot release until
        // the last emitted chunk of this clause has been pulled by the consumer.
        let clauseEmittedAny = false;
        let pendingChunk: Uint8Array | null = null;

        // Per-chunk enqueue shares the enclosing say span without per-chunk tracing overhead.
        const enqueueAudioChunk = Effect.fnUntraced(function* (
          bytes: Uint8Array,
          isLastChunkOfClause: boolean,
        ) {
          if (!isGenerationCurrent()) return;
          audioSeq += 1;
          const chunkSeq = audioSeq;
          emittedAudioChunks += 1;
          clauseEmittedAny = true;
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
              audio: bytes,
            },
            onConsumed: isLastChunkOfClause
              ? markConsumed.pipe(Effect.andThen(releaseSlot))
              : markConsumed,
          });
        });

        const synthResult = yield* synthesizeClauseStream(trimmed).pipe(
          Stream.runForEach((part) =>
            Effect.gen(function* () {
              if (!isGenerationCurrent()) return;
              if (!(part instanceof Uint8Array) || part.byteLength === 0) return;
              const slices = sliceDownlinkAudio(part);
              for (const slice of slices) {
                if (!isGenerationCurrent()) return;
                if (pendingChunk !== null) {
                  yield* enqueueAudioChunk(pendingChunk, false);
                }
                pendingChunk = slice;
              }
            }),
          ),
          Effect.andThen(
            Effect.suspend(() => {
              if (!isGenerationCurrent() || pendingChunk === null) {
                return Effect.void;
              }
              const last = pendingChunk;
              pendingChunk = null;
              return enqueueAudioChunk(last, true);
            }),
          ),
          Effect.result,
        );

        if (synthResult._tag === "Failure") {
          yield* releaseSlot;
          return yield* synthResult.failure;
        }
        if (!clauseEmittedAny || !isGenerationCurrent()) {
          yield* releaseSlot;
        }
      });

      let textBuffer = "";
      const runTurn = request.textStream.pipe(
        Stream.runForEach((chunk) =>
          Effect.gen(function* () {
            if (!isGenerationCurrent()) return;
            textBuffer += chunk;
            const extracted = extractStableClauses(textBuffer, false);
            textBuffer = extracted.remainder;
            for (const clause of extracted.clauses) {
              if (!isGenerationCurrent()) return;
              yield* speakClause(clause);
            }
          }),
        ),
        Effect.andThen(
          Effect.gen(function* () {
            if (!isGenerationCurrent()) return;
            if (textBuffer.length > 0) {
              const extracted = extractStableClauses(textBuffer, true);
              textBuffer = "";
              for (const clause of extracted.clauses) {
                if (!isGenerationCurrent()) return;
                yield* speakClause(clause);
              }
            }
            if (!isGenerationCurrent()) return;
            if (emittedAudioChunks > 0) {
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

    const cancel = Effect.fn("ServerSpeechEngine.cancel")(function* (
      generation: number,
      _playedMs: number,
    ) {
      if (disposed) return;
      highestCancelledGeneration = Math.max(highestCancelledGeneration, generation);
      yield* interruptActiveTurn(generation);
    });

    const playoutDrained = Effect.fn("ServerSpeechEngine.playoutDrained")(function* (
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

    const mute = Effect.fn("ServerSpeechEngine.mute")(function* (on: boolean) {
      if (disposed) return;
      if (on) {
        captureEpoch += 1;
        yield* closeActiveLocalStream();
        capture = { kind: "muted" };
        yield* emitEvent({ type: "capture", state: "muted" });
      } else if (capture.kind === "muted") {
        capture = { kind: "listening" };
        yield* emitEvent({ type: "capture", state: "listening" });
      }
    });

    const audioStream: Stream.Stream<
      VoiceSessionEngine.VoiceDownlinkAudioChunk,
      VoiceSessionEngine.VoiceSessionEngineError
    > = Stream.unfold(undefined, () =>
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
    } satisfies VoiceSessionEngine.VoiceSession;
  });

  return VoiceSessionEngine.VoiceSessionEngine.of({
    capabilities,
    open,
  });
}

/**
 * Installs `ServerSpeechEngine` ONLY when real speech services are present in the layer context.
 * Without at least one STT service (`SpeechService` or `CloudSpeech`) AND at least one TTS service
 * (`LocalSpeechSynthesis` or `CloudSpeech`), produces `Layer.empty` so `projectHubVoiceV1` stays unadvertised.
 */
export const layerIfAvailable = Layer.unwrap(
  Effect.gen(function* () {
    const [speechServiceOpt, localSynthesisOpt, cloudSpeechOpt] = yield* Effect.all([
      Effect.serviceOption(SpeechService.SpeechService),
      Effect.serviceOption(LocalSpeechSynthesis.LocalSpeechSynthesis),
      Effect.serviceOption(CloudSpeech.CloudSpeech),
    ]);
    const hasStt = Option.isSome(speechServiceOpt) || Option.isSome(cloudSpeechOpt);
    const hasTts = Option.isSome(localSynthesisOpt) || Option.isSome(cloudSpeechOpt);
    if (!hasStt || !hasTts) {
      return Layer.empty;
    }
    return Layer.succeed(
      VoiceSessionEngine.VoiceSessionEngine,
      makeServerSpeechEngine({
        speechService: Option.getOrUndefined(speechServiceOpt),
        localSynthesis: Option.getOrUndefined(localSynthesisOpt),
        cloudSpeech: Option.getOrUndefined(cloudSpeechOpt),
      }),
    );
  }),
);
