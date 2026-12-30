import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  RemoteEnvironmentAuthFetchError,
  RemoteEnvironmentAuthTimeoutError,
} from "@t3tools/client-runtime/rpc";
import { type AudioGrant, VoiceTranscriptionError } from "@t3tools/client-runtime/voice-input";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentAuthInvalidError,
  EnvironmentInternalError,
  EnvironmentOperationForbiddenError,
  EnvironmentRequestInvalidError,
  EnvironmentResourceNotFoundError,
} from "@t3tools/contracts/environmentHttp";
import { RECORDING_MAX_DURATION_MS, type RecordingBrief } from "@t3tools/contracts/projectHub";
import {
  CLOUD_SPEECH_LABELS,
  CloudSpeechError,
  type CloudSpeechModelId,
  type CloudSpeechProvider,
} from "@t3tools/contracts/speech";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import { m, type MessageResolver } from "../../i18n/messages";

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);
const isCloudSpeechError = Schema.is(CloudSpeechError);
const isEnvironmentRequestInvalidError = Schema.is(EnvironmentRequestInvalidError);
const isEnvironmentInternalError = Schema.is(EnvironmentInternalError);
const isEnvironmentAuthInvalidError = Schema.is(EnvironmentAuthInvalidError);
const isEnvironmentOperationForbiddenError = Schema.is(EnvironmentOperationForbiddenError);
const isEnvironmentResourceNotFoundError = Schema.is(EnvironmentResourceNotFoundError);
const isRemoteAuthFetchError = Schema.is(RemoteEnvironmentAuthFetchError);
const isRemoteAuthTimeoutError = Schema.is(RemoteEnvironmentAuthTimeoutError);

const MAX_TRANSCRIPTION_ERROR_DETAIL_CHARS = 200;

export function scrubTranscriptionErrorDetail(raw: string): string {
  const cleaned = raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/([?&](?:token|key|api_key|apikey|wsTicket)=)[^&\s]+/gi, "$1[redacted]")
    .replace(/\bsk-[a-zA-Z0-9_-]{12,}\b/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= MAX_TRANSCRIPTION_ERROR_DETAIL_CHARS) return cleaned;
  return cleaned.slice(0, MAX_TRANSCRIPTION_ERROR_DETAIL_CHARS - 1).trimEnd() + "…";
}

function resolveStructuredTranscriptionReason(
  error: unknown,
  context: { readonly cloud: boolean; readonly localVoiceSupported?: boolean | undefined },
  resolve: MessageResolver,
  seen: Set<unknown>,
  depth: number,
): string | null {
  if (error === null || error === undefined || depth > 4 || seen.has(error)) return null;
  if (typeof error === "object") seen.add(error);

  if (isVoiceTranscriptionError(error) || isCloudSpeechError(error)) {
    const detail = scrubTranscriptionErrorDetail(
      errorDisplayMessage(error, resolve) ?? error.message,
    );
    return detail || null;
  }

  if (isEnvironmentRequestInvalidError(error)) {
    switch (error.reason) {
      case "speech_unavailable":
        return resolve(
          msg(
            "Local speech transcription is not available on this environment. Configure a cloud provider in Settings → Voice.",
          ),
        );
      case "invalid_command":
        if (!context.cloud) {
          return resolve(
            msg(
              "No local transcription model is installed on this environment. Download a model or choose a cloud provider in Settings → Voice.",
            ),
          );
        }
        return scrubTranscriptionErrorDetail(error.message) || null;
      case "speech_busy":
        return resolve(
          msg("Speech transcription on this environment is busy. Wait a moment and retry."),
        );
      case "invalid_audio":
        return resolve(msg("Recorded audio could not be decoded for transcription."));
      default:
        return scrubTranscriptionErrorDetail(error.message) || null;
    }
  }

  if (isEnvironmentAuthInvalidError(error) || isEnvironmentOperationForbiddenError(error)) {
    return resolve(
      msg("This environment rejected the transcription request. Reconnect or check permissions."),
    );
  }

  if (isEnvironmentResourceNotFoundError(error)) {
    if (!context.cloud) {
      return resolve(
        msg(
          "This environment does not support speech transcription. Configure a cloud provider in Settings → Voice.",
        ),
      );
    }
    return scrubTranscriptionErrorDetail(error.message) || null;
  }

  if (isRemoteAuthTimeoutError(error)) {
    return resolve(msg("Transcription timed out waiting for the environment."));
  }

  if (isEnvironmentInternalError(error)) {
    const detail = error.detail ? scrubTranscriptionErrorDetail(error.detail) : "";
    if (detail) return detail;
    if (!context.cloud && context.localVoiceSupported === false) {
      return resolve(
        msg(
          "Local speech transcription is not available on this environment. Configure a cloud provider in Settings → Voice.",
        ),
      );
    }
    return resolve(msg("The environment hit an internal error while transcribing."));
  }

  if (isRemoteAuthFetchError(error)) {
    const fromCause = resolveStructuredTranscriptionReason(
      error.cause,
      context,
      resolve,
      seen,
      depth + 1,
    );
    if (fromCause) return fromCause;
    const detail = scrubTranscriptionErrorDetail(
      errorDisplayMessage(error, resolve) ?? error.message,
    );
    return detail || null;
  }

  if (typeof error === "object" && "cause" in error) {
    const fromCause = resolveStructuredTranscriptionReason(
      (error as { cause?: unknown }).cause,
      context,
      resolve,
      seen,
      depth + 1,
    );
    if (fromCause) return fromCause;
  }

  return null;
}

export const APPLE_SPEECH_HOST_LABEL = "Apple Speech";

export type RecordingTranscriptionTarget =
  | { readonly kind: "off"; readonly preferenceKey: "off" }
  | {
      readonly kind: "apple";
      readonly grantId: string | null;
      readonly label: string;
      readonly preferenceKey: string;
    }
  | {
      readonly kind: "cloud";
      readonly grantId: string;
      readonly environmentId: EnvironmentId;
      readonly environmentLabel: string;
      readonly provider: CloudSpeechProvider;
      readonly model?: CloudSpeechModelId | undefined;
      readonly label: string;
      readonly preferenceKey: string;
    }
  | {
      readonly kind: "environment";
      readonly grantId: string | null;
      readonly environmentId: EnvironmentId;
      readonly environmentLabel: string;
      readonly localVoiceSupported?: boolean | undefined;
      readonly label: string;
      readonly preferenceKey: string;
    };

export function resolveRecordingTranscriptionTarget(input: {
  readonly choice: AudioGrant | "off" | null;
  readonly targetEnvironmentId: EnvironmentId;
  readonly targetEnvironmentLabel: string;
  readonly targetLocalVoiceSupported?: boolean | undefined;
  readonly resolveEnvironment: (environmentId: EnvironmentId) => {
    readonly label: string;
    readonly localVoiceSupported?: boolean | undefined;
  } | null;
  readonly localDefaultEnvironmentId?: EnvironmentId | null | undefined;
  readonly appleSpeechAvailable: boolean;
  readonly formatCloudLabel: (provider: string, environment: string) => string;
  readonly unavailableEnvironmentLabel: string;
}): RecordingTranscriptionTarget {
  const { choice } = input;
  if (choice === "off") return { kind: "off", preferenceKey: "off" };

  if (choice !== null) {
    if (choice.destination.kind === "device") {
      return {
        kind: "apple",
        grantId: choice.id,
        label: APPLE_SPEECH_HOST_LABEL,
        preferenceKey: choice.id,
      };
    }
    const destEnv = input.resolveEnvironment(choice.destination.environmentId);
    const environmentLabel = destEnv?.label ?? input.unavailableEnvironmentLabel;
    if (choice.destination.kind === "cloud") {
      const providerLabel = CLOUD_SPEECH_LABELS[choice.destination.provider];
      return {
        kind: "cloud",
        grantId: choice.id,
        environmentId: choice.destination.environmentId,
        environmentLabel,
        provider: choice.destination.provider,
        ...(choice.destination.provider === "openrouter"
          ? { model: choice.destination.model }
          : {}),
        label: input.formatCloudLabel(providerLabel, environmentLabel),
        preferenceKey: choice.id,
      };
    }
    return {
      kind: "environment",
      grantId: choice.id,
      environmentId: choice.destination.environmentId,
      environmentLabel,
      localVoiceSupported: destEnv?.localVoiceSupported,
      label: environmentLabel,
      preferenceKey: choice.id,
    };
  }

  // Unset choice: keep audio on this machine when a local client-host server or Apple Speech is available.
  if (input.localDefaultEnvironmentId) {
    const localEnv = input.resolveEnvironment(input.localDefaultEnvironmentId);
    if (localEnv) {
      return {
        kind: "environment",
        grantId: null,
        environmentId: input.localDefaultEnvironmentId,
        environmentLabel: localEnv.label,
        localVoiceSupported: localEnv.localVoiceSupported,
        label: localEnv.label,
        preferenceKey: "local",
      };
    }
  }
  if (input.appleSpeechAvailable) {
    return {
      kind: "apple",
      grantId: null,
      label: APPLE_SPEECH_HOST_LABEL,
      preferenceKey: "apple",
    };
  }
  return {
    kind: "environment",
    grantId: null,
    environmentId: input.targetEnvironmentId,
    environmentLabel: input.targetEnvironmentLabel,
    localVoiceSupported: input.targetLocalVoiceSupported,
    label: input.targetEnvironmentLabel,
    preferenceKey: "local",
  };
}

export function formatRecordingConnectionNotReadyError(
  resolve: MessageResolver = m,
  hostLabel?: string,
): string {
  const reason = hostLabel
    ? resolve(msg`Connection to ${{ host: hostLabel }} is not ready.`)
    : resolve(msg("Connection to this environment is not ready."));
  return resolve(msg`Transcription failed: ${{ reason }}`);
}

export function formatRecordingTranscriptionError(
  error: unknown,
  context: { readonly cloud: boolean; readonly localVoiceSupported?: boolean | undefined },
  resolve: MessageResolver = m,
): string {
  const structured = resolveStructuredTranscriptionReason(error, context, resolve, new Set(), 0);
  const rawFallback =
    structured ??
    scrubTranscriptionErrorDetail(
      errorDisplayMessage(error, resolve) ??
        (error instanceof Error ? error.message : typeof error === "string" ? error : ""),
    );
  const reason =
    rawFallback ||
    (!context.cloud && context.localVoiceSupported === false
      ? resolve(
          msg(
            "Local speech transcription is not available on this environment. Configure a cloud provider in Settings → Voice.",
          ),
        )
      : resolve(msg("Check Settings → Voice or retry.")));
  return resolve(msg`Transcription failed: ${{ reason }}`);
}

export function seedReviewPhrases(
  current: RecordingBrief["phrases"],
  quotes: RecordingBrief["phrases"],
  duration: number,
): RecordingBrief["phrases"] {
  if (quotes.length === 0) {
    if (current.some((p) => p.text.trim())) return current;
    return [{ start: 0, end: duration, text: "" }];
  }

  const singlePlaceholder =
    current.length === 1 && current[0]!.start === 0 && current[0]!.end === duration
      ? current[0]!
      : null;
  if (singlePlaceholder) {
    const note = singlePlaceholder.text.trim();
    if (!note) return quotes;
    const [first, ...rest] = quotes;
    const firstText = first!.text.trim();
    const mergedText =
      !firstText || note.includes(firstText)
        ? singlePlaceholder.text
        : firstText.includes(note)
          ? first!.text
          : `${note}\n${first!.text}`;
    return [{ ...first!, text: mergedText }, ...rest];
  }

  const existingBySpan = new Map<string, string>();
  for (const phrase of current) {
    if (phrase.text.trim()) {
      existingBySpan.set(`${phrase.start}:${phrase.end}`, phrase.text);
    }
  }
  return quotes.map((quote) => {
    const preserved = existingBySpan.get(`${quote.start}:${quote.end}`);
    return preserved !== undefined ? { ...quote, text: preserved } : quote;
  });
}

const PCM_SAMPLE_RATE = 16_000;
const PCM_BLOCK_SAMPLES = PCM_SAMPLE_RATE * 60;
// Generous multi-hour ceiling (~8 hours = ~921 MB of 16 kHz mono Int16 PCM) to guard against tab OOM.
const MAX_PCM_SAMPLES = PCM_SAMPLE_RATE * 60 * 60 * 8;

export class PcmBuffer {
  private readonly blockSamples: number;
  private readonly maxSamples: number;
  private readonly blocks: Int16Array[] = [];
  private count = 0;

  constructor(blockSamples = PCM_BLOCK_SAMPLES, maxSamples = MAX_PCM_SAMPLES) {
    this.blockSamples = blockSamples;
    this.maxSamples = maxSamples;
  }

  get length() {
    return this.count;
  }

  append(samples: Int16Array): boolean {
    if (this.count + samples.length > this.maxSamples) return false;
    let offset = 0;
    while (offset < samples.length) {
      const blockIndex = Math.floor(this.count / this.blockSamples);
      const blockOffset = this.count % this.blockSamples;
      let block = this.blocks[blockIndex];
      if (!block) {
        block = new Int16Array(this.blockSamples);
        this.blocks[blockIndex] = block;
      }
      const take = Math.min(samples.length - offset, this.blockSamples - blockOffset);
      block.set(samples.subarray(offset, offset + take), blockOffset);
      this.count += take;
      offset += take;
    }
    return true;
  }

  appendFloat32(samples: Float32Array): boolean {
    if (this.count + samples.length > this.maxSamples) return false;
    let offset = 0;
    while (offset < samples.length) {
      const blockIndex = Math.floor(this.count / this.blockSamples);
      const blockOffset = this.count % this.blockSamples;
      let block = this.blocks[blockIndex];
      if (!block) {
        block = new Int16Array(this.blockSamples);
        this.blocks[blockIndex] = block;
      }
      const take = Math.min(samples.length - offset, this.blockSamples - blockOffset);
      for (let i = 0; i < take; i++) {
        const sample = Math.max(-1, Math.min(1, samples[offset + i]!));
        block[blockOffset + i] = Math.round(sample < 0 ? sample * 32768 : sample * 32767);
      }
      this.count += take;
      offset += take;
    }
    return true;
  }

  windowPower(start: number, end: number): number {
    let power = 0;
    let pos = start;
    while (pos < end) {
      const blockIndex = Math.floor(pos / this.blockSamples);
      const blockOffset = pos - blockIndex * this.blockSamples;
      const block = this.blocks[blockIndex]!;
      const stop = Math.min(this.blockSamples, blockOffset + (end - pos));
      for (let i = blockOffset; i < stop; i++) {
        const s = block[i]!;
        power += s * s;
      }
      pos += stop - blockOffset;
    }
    return power;
  }

  slice(start: number, end: number): Int16Array<ArrayBuffer> {
    const clampedStart = Math.max(0, Math.min(start, this.count));
    const clampedEnd = Math.max(clampedStart, Math.min(end, this.count));
    const out = new Int16Array(clampedEnd - clampedStart);
    let pos = clampedStart;
    let outOffset = 0;
    while (pos < clampedEnd) {
      const blockIndex = Math.floor(pos / this.blockSamples);
      const blockOffset = pos - blockIndex * this.blockSamples;
      const take = Math.min(clampedEnd - pos, this.blockSamples - blockOffset);
      out.set(this.blocks[blockIndex]!.subarray(blockOffset, blockOffset + take), outOffset);
      pos += take;
      outOffset += take;
    }
    return out;
  }

  clear() {
    this.blocks.length = 0;
    this.count = 0;
  }
}

export function audioDriftExceeded(sampleCount: number, durationMs: number) {
  const audioMs = sampleCount / (PCM_SAMPLE_RATE / 1000);
  // Allow modest crystal/resampling clock drift over long recordings while still flagging stalled audio.
  const toleranceMs = Math.max(1500, durationMs * 0.02);
  return Math.abs(audioMs - durationMs) > toleranceMs;
}

export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<void>,
) {
  let cursor = 0;
  let failed = false;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (!failed && cursor < items.length) {
        const index = cursor++;
        try {
          await fn(items[index]!, index);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    }),
  );
}

export type Click = RecordingBrief["clicks"][number];
export type Sample = {
  at: number;
  pixels: Uint8ClampedArray;
  file: File;
  width: number;
  height: number;
  before?: number;
  after?: number;
};
export function changed(a: Uint8ClampedArray, b: Uint8ClampedArray) {
  let n = 0;
  for (let i = 0; i < a.length; i += 4)
    if (
      Math.abs(a[i]! - b[i]!) + Math.abs(a[i + 1]! - b[i + 1]!) + Math.abs(a[i + 2]! - b[i + 2]!) >
      65
    )
      n++;
  return n > a.length / 400;
}
export function stable(previous: Sample | undefined, current: Sample, at: number) {
  return at - current.at >= 300 && (!previous || changed(previous.pixels, current.pixels));
}
export function addCandidate(candidates: Sample[], frame: Sample) {
  const index = candidates.findIndex((f) => f.at === frame.at);
  if (index >= 0) {
    if (frame.before) candidates[index] = frame;
    return;
  }
  candidates.push(frame);
  if (candidates.length <= 24) return;
  let closest = 1;
  const span = (i: number) => candidates[i + 1]!.at - candidates[i - 1]!.at;
  for (let i = 2; i < candidates.length - 1; i++) {
    if (span(i) < span(closest)) closest = i;
  }
  candidates.splice(closest, 1);
}

export function selectFrames(candidates: Sample[], limit = 8, bytes = 2097152) {
  const picked: Sample[] = [];
  function take(f: Sample) {
    if (picked.includes(f) || picked.length >= limit || f.file.size > bytes) return;
    picked.push(f);
    bytes -= f.file.size;
  }
  const first = candidates[0],
    last = candidates.at(-1);
  if (!first || !last) return picked;
  take(first);
  if (candidates.length > 2 || last.before || last.after || changed(first.pixels, last.pixels))
    take(last);

  const pairs = candidates.filter((f) => f.before && candidates.some((r) => r.after === f.before));
  function nearest(pool: Sample[], at: number) {
    return pool.reduce((a, b) => (Math.abs(a.at - at) <= Math.abs(b.at - at) ? a : b));
  }
  const count = Math.min(pairs.length, Math.floor((limit - picked.length) / 2));
  const start = pairs[0]?.at ?? 0,
    end = pairs.at(-1)?.at ?? 0;
  for (let i = 0; i < count; i++) {
    const before = nearest(pairs, start + (end - start) * (count === 1 ? 0.5 : i / (count - 1)));
    pairs.splice(pairs.indexOf(before), 1);
    take(before);
    take(candidates.find((f) => f.after === before.before)!);
  }
  const slots = limit - picked.length;
  for (let i = 1; i <= slots; i++) {
    const available = candidates.filter(
      (f) =>
        !picked.includes(f) &&
        f.file.size <= bytes &&
        (f.before || f.after || picked.every((p) => changed(f.pixels, p.pixels))),
    );
    if (!available.length) break;
    take(nearest(available, first.at + ((last.at - first.at) * i) / (slots + 1)));
  }
  return picked.sort((a, b) => a.at - b.at);
}
export function normalized(x: number, y: number, width: number, height: number) {
  const point = { x: x / width, y: y / height };
  return point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1 ? point : null;
}
type Status =
  | { kind: "available" }
  | { kind: "needs-permission"; hint: string }
  | { kind: "unsupported"; reason: string };
export interface ClickBridge {
  status(): Promise<Status>;
  requestPermission(): Promise<Status>;
  start(input: {
    displayId: string;
  }): Promise<{ ok: true; sessionId: string } | { ok: false; reason: string }>;
  stop(sessionId: string): Promise<void>;
  onClick(
    cb: (e: {
      sessionId: string;
      atEpochMs: number;
      x: number;
      y: number;
      button: "left" | "right" | "middle";
    }) => void,
  ): () => void;
}
export const clickBridge = () =>
  (window.desktopBridge as { recordingClicks?: ClickBridge } | undefined)?.recordingClicks;
export async function listenDisplay(
  bridge: ClickBridge,
  displayId: string,
  epoch: number,
  emit: (click: Click) => void,
  signal: AbortSignal,
) {
  const session = await bridge.start({ displayId });
  if (!session.ok) return false;
  const stop = () => void bridge.stop(session.sessionId).catch(() => {});
  if (signal.aborted) {
    stop();
    return false;
  }
  signal.addEventListener("abort", stop, { once: true });
  const remove = bridge.onClick((e) => {
    const point = normalized(e.x, e.y, 1, 1);
    const at = Math.round(e.atEpochMs - epoch);
    if (point && e.sessionId === session.sessionId && at >= 0 && at <= RECORDING_MAX_DURATION_MS)
      emit({ ...point, at });
  });
  signal.addEventListener("abort", remove, { once: true });
  return true;
}
export type DeliveryState =
  | { phase: "review" }
  | { phase: "countdown"; seconds: number }
  | { phase: "sending"; fromReview?: boolean };
export function advance(seconds: number, safe: boolean): DeliveryState {
  return !safe
    ? { phase: "review" }
    : seconds <= 0
      ? { phase: "sending" }
      : { phase: "countdown", seconds };
}
export type Segment = { start: number; end: number; s16le: Uint8Array<ArrayBuffer> };
export function segments(samples: Int16Array | PcmBuffer, duration: number) {
  const chunks: Segment[] = [];
  const totalSamples = samples.length;
  const isBuffer = samples instanceof PcmBuffer;
  let start = -1,
    last = 0;
  for (let i = 0; i < totalSamples; i += 1600) {
    const end = Math.min(i + 1600, totalSamples);
    let power = 0;
    if (isBuffer) {
      power = samples.windowPower(i, end);
    } else {
      for (let j = i; j < end; j++) power += samples[j]! ** 2;
    }
    if (power / (end - i) > 120 ** 2) {
      if (start < 0) start = Math.max(0, i - 3200, (chunks.at(-1)?.end ?? 0) * 16);
      last = end;
    }
    if (
      start >= 0 &&
      (end - start >= 320000 ||
        end === totalSamples ||
        (end - start >= 80000 && end - last >= 6400))
    ) {
      const until = Math.min(end, last + 3200);
      if (until > start) {
        const prevEnd = chunks.at(-1)?.end ?? 0;
        const chunkStart = Math.min(duration, Math.max(prevEnd, Math.floor(start / 16)));
        const chunkEnd = Math.max(chunkStart, Math.min(duration, Math.floor(until / 16)));
        chunks.push({
          start: chunkStart,
          end: chunkEnd,
          s16le: new Uint8Array(samples.slice(start, until).buffer),
        });
      }
      start = -1;
    }
  }
  return chunks;
}
