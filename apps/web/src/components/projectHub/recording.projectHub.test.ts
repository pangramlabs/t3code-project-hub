import { expect, it, vi } from "vite-plus/test";
import {
  RemoteEnvironmentAuthFetchError,
  RemoteEnvironmentAuthTimeoutError,
} from "@t3tools/client-runtime/rpc";
import { VoiceTranscriptionError } from "@t3tools/client-runtime/voice-input";
import {
  EnvironmentAuthInvalidError,
  EnvironmentInternalError,
  EnvironmentRequestInvalidError,
} from "@t3tools/contracts/environmentHttp";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { RECORDING_MAX_DURATION_MS } from "@t3tools/contracts/projectHub";
import { CloudSpeechError, CloudSpeechModelId } from "@t3tools/contracts/speech";
import {
  APPLE_SPEECH_HOST_LABEL,
  PcmBuffer,
  addCandidate,
  advance,
  audioDriftExceeded,
  formatRecordingConnectionNotReadyError,
  formatRecordingTranscriptionError,
  listenDisplay,
  normalized,
  resolveRecordingTranscriptionTarget,
  runWithConcurrency,
  scrubTranscriptionErrorDetail,
  seedReviewPhrases,
  selectFrames,
  stable,
  segments,
  type ClickBridge,
  type Sample,
} from "./recording";
const frame = (at: number, shade = at): Sample => ({
  at,
  width: 1,
  height: 1,
  pixels: new Uint8ClampedArray([shade, shade, shade, 255]),
  file: new File(["a"], "test.jpg"),
});
it("requires a settled scene", () => expect(stable(frame(0), frame(100), 399)).toBe(false));
it("keeps a new stable scene", () => expect(stable(frame(0), frame(100), 400)).toBe(true));
it("deduplicates unchanged scenes", () =>
  expect(selectFrames([frame(0), frame(1)])).toHaveLength(1));
it("spreads six click pairs across a minute while keeping both endpoints", () => {
  const pairs = Array.from({ length: 6 }, (_, i) => [
    { ...frame(5000 + i * 10000), before: i + 1 },
    { ...frame(5500 + i * 10000), after: i + 1 },
  ]).flat();
  expect(selectFrames([frame(0), ...pairs, frame(60000)]).map((f) => f.at)).toEqual([
    0, 5000, 5500, 25000, 25500, 55000, 55500, 60000,
  ]);
});
it("covers two minutes of changing scenes without clicks", () => {
  const pool: Sample[] = [];
  for (let i = 0; i <= 40; i++) {
    const f = frame(i * 3000);
    f.pixels = new Uint8ClampedArray([
      (i % 4) * 80,
      (Math.floor(i / 4) % 4) * 80,
      Math.floor(i / 16) * 80,
      255,
    ]);
    addCandidate(pool, f);
  }
  const times = selectFrames(pool).map((f) => f.at);
  expect(times).toHaveLength(8);
  times.forEach((at, i) => expect(Math.abs(at - (i * 120000) / 7)).toBeLessThan(6000));
});
it("stops at the byte budget", () =>
  expect(selectFrames([frame(0), frame(100)], 8, 1)).toHaveLength(1));
it("maps viewport coordinates", () =>
  expect(normalized(25, 50, 100, 100)).toEqual({ x: 0.25, y: 0.5 }));
it("rejects out of display clicks", () => expect(normalized(-0.1, 0.5, 1, 1)).toBeNull());
it("aligns native display clicks to the recording epoch", async () => {
  const emit = vi.fn(),
    controller = new AbortController();
  const bridge: ClickBridge = {
    status: async () => ({ kind: "available" }),
    requestPermission: async () => ({ kind: "available" }),
    start: async ({ displayId }) => ({ ok: true, sessionId: displayId }),
    stop: async () => {},
    onClick(cb) {
      cb({ sessionId: "42", atEpochMs: 1200, x: 0.25, y: 0.5, button: "left" });
      return () => {};
    },
  };
  await listenDisplay(bridge, "42", 1000, emit, controller.signal);
  controller.abort();
  expect(emit).toHaveBeenCalledWith({ at: 200, x: 0.25, y: 0.5 });
});
it("holds unsafe sends at expiry", () => expect(advance(0, false).phase).toBe("review"));
it("waits the last second", () => expect(advance(1, true).phase).toBe("countdown"));
it("dispatches on safe expiry", () => expect(advance(0, true).phase).toBe("sending"));
it("splits continuous voice at twenty seconds", () =>
  expect(segments(new Int16Array(336000).fill(500), 21000).map((s) => s.start)).toEqual([
    0, 20000,
  ]));
it("accepts native display clicks past five minutes and past one hour", async () => {
  const emit = vi.fn(),
    controller = new AbortController();
  const bridge: ClickBridge = {
    status: async () => ({ kind: "available" }),
    requestPermission: async () => ({ kind: "available" }),
    start: async ({ displayId }) => ({ ok: true, sessionId: displayId }),
    stop: async () => {},
    onClick(cb) {
      cb({ sessionId: "42", atEpochMs: 1000 + 360_000, x: 0.2, y: 0.3, button: "left" });
      cb({ sessionId: "42", atEpochMs: 1000 + 3_700_000, x: 0.8, y: 0.7, button: "left" });
      cb({
        sessionId: "42",
        atEpochMs: 1000 + RECORDING_MAX_DURATION_MS + 1,
        x: 0.5,
        y: 0.5,
        button: "left",
      });
      return () => {};
    },
  };
  await listenDisplay(bridge, "42", 1000, emit, controller.signal);
  controller.abort();
  expect(emit).toHaveBeenCalledTimes(2);
  expect(emit).toHaveBeenNthCalledWith(1, { at: 360_000, x: 0.2, y: 0.3 });
  expect(emit).toHaveBeenNthCalledWith(2, { at: 3_700_000, x: 0.8, y: 0.7 });
});
it("buffers and segments growable PCM past five minutes without truncation", () => {
  const pcm = new PcmBuffer(16_000 * 60);
  const silentMinute = new Int16Array(16_000 * 60);
  const voiceSecond = new Int16Array(16_000).fill(500);
  // 5 minutes of silence + 1 second of voice at 5:00 + 1 minute of silence + 1 second of voice at 6:01
  for (let m = 0; m < 5; m++) expect(pcm.append(silentMinute)).toBe(true);
  expect(pcm.append(voiceSecond)).toBe(true);
  expect(pcm.append(silentMinute)).toBe(true);
  expect(pcm.append(voiceSecond)).toBe(true);
  const duration = Math.round((pcm.length / 16_000) * 1000);
  const out = segments(pcm, duration);
  expect(out).toHaveLength(2);
  expect(out[0]!.start).toBeGreaterThanOrEqual(299_500);
  expect(out[1]!.start).toBeGreaterThanOrEqual(360_500);
  expect(out[1]!.end).toBeLessThanOrEqual(duration);
});
it("enforces the PcmBuffer safety ceiling without throwing", () => {
  const pcm = new PcmBuffer(100, 250);
  expect(pcm.append(new Int16Array(150))).toBe(true);
  expect(pcm.append(new Int16Array(100))).toBe(true);
  expect(pcm.append(new Int16Array(1))).toBe(false);
  expect(pcm.length).toBe(250);
});
it("clamps segment bounds monotonically when sample clock runs slightly ahead of duration", () => {
  const pcm = new PcmBuffer(16_000);
  pcm.append(new Int16Array(352_000).fill(500)); // 22s of audio vs 21s duration
  const out = segments(pcm, 21_000);
  expect(out.length).toBeGreaterThanOrEqual(2);
  for (let i = 0; i < out.length; i++) {
    expect(out[i]!.start).toBeGreaterThanOrEqual(i > 0 ? out[i - 1]!.end : 0);
    expect(out[i]!.end).toBeGreaterThanOrEqual(out[i]!.start);
    expect(out[i]!.end).toBeLessThanOrEqual(21_000);
  }
});
it("tolerates slight clock drift on hour-long recordings while flagging stalled audio", () => {
  // 60 minutes with 2 seconds of clock drift (~555 ppm): healthy
  expect(audioDriftExceeded(3_598_000 * 16, 3_600_000)).toBe(false);
  // 60 minutes where audio stopped at 45 minutes: failed
  expect(audioDriftExceeded(2_700_000 * 16, 3_600_000)).toBe(true);
  // Short 10-second clip with stalled audio (0 samples): failed
  expect(audioDriftExceeded(0, 10_000)).toBe(true);
  // Short 10-second clip with 500ms jitter: healthy
  expect(audioDriftExceeded(9_500 * 16, 10_000)).toBe(false);
});
it("distributes frames evenly across an hour-long recording", () => {
  const pool: Sample[] = [];
  for (let i = 0; i <= 120; i++) {
    const f = frame(i * 30_000);
    f.pixels = new Uint8ClampedArray([
      (i % 4) * 80,
      (Math.floor(i / 4) % 4) * 80,
      Math.floor(i / 16) * 80,
      255,
    ]);
    addCandidate(pool, f);
  }
  const times = selectFrames(pool).map((f) => f.at);
  expect(times).toHaveLength(8);
  expect(times[0]).toBe(0);
  expect(times.at(-1)).toBe(3_600_000);
});
it("bounds concurrent segment transcription and stops launching work on error", async () => {
  let active = 0,
    peak = 0,
    started = 0;
  const gates = Array.from({ length: 7 }, () => Promise.withResolvers<void>());
  const run = runWithConcurrency([0, 1, 2, 3, 4, 5, 6], 3, async (index) => {
    active++;
    peak = Math.max(peak, active);
    started++;
    await gates[index]!.promise;
    active--;
  });
  await Promise.resolve();
  expect(peak).toBe(3);
  expect(started).toBe(3);
  for (const gate of gates) gate.resolve();
  await run;
  expect(peak).toBe(3);
  expect(started).toBe(7);

  let afterError = 0;
  const errorGate = Promise.withResolvers<void>();
  const failing = runWithConcurrency([0, 1, 2, 3, 4, 5], 2, async (item) => {
    afterError++;
    if (item === 0) throw new Error("boom");
    await errorGate.promise;
  });
  await Promise.resolve();
  errorGate.resolve();
  await expect(failing).rejects.toThrow("boom");
  expect(afterError).toBeLessThan(6);
});

it("formats actionable transcription errors instead of swallowing underlying causes", () => {
  expect(formatRecordingConnectionNotReadyError()).toBe(
    "Transcription failed: Connection to this environment is not ready.",
  );

  const missingKey = new VoiceTranscriptionError({
    code: "transcription-failed",
    message: new CloudSpeechError({ provider: "openai", reason: "missing-key" }).message,
  });
  expect(formatRecordingTranscriptionError(missingKey, { cloud: true })).toBe(
    "Transcription failed: Add your OpenAI API key in Settings → Voice.",
  );

  const wrappedCloud = new RemoteEnvironmentAuthFetchError({
    message: "fetch failed",
    cause: new CloudSpeechError({ provider: "elevenlabs", reason: "rejected-key" }),
  });
  expect(formatRecordingTranscriptionError(wrappedCloud, { cloud: true })).toBe(
    "Transcription failed: ElevenLabs rejected this API key. Check its permissions and billing in Settings → Voice.",
  );

  const unavailable = new EnvironmentRequestInvalidError({
    code: "invalid_request",
    reason: "speech_unavailable",
    traceId: "trace-1",
  });
  expect(formatRecordingTranscriptionError(unavailable, { cloud: false })).toBe(
    "Transcription failed: Local speech transcription is not available on this environment. Configure a cloud provider in Settings → Voice.",
  );

  const missingLocalModel = new EnvironmentRequestInvalidError({
    code: "invalid_request",
    reason: "invalid_command",
    traceId: "trace-2",
  });
  expect(formatRecordingTranscriptionError(missingLocalModel, { cloud: false })).toBe(
    "Transcription failed: No local transcription model is installed on this environment. Download a model or choose a cloud provider in Settings → Voice.",
  );

  const busy = new EnvironmentRequestInvalidError({
    code: "invalid_request",
    reason: "speech_busy",
    traceId: "trace-3",
  });
  expect(formatRecordingTranscriptionError(busy, { cloud: false })).toBe(
    "Transcription failed: Speech transcription on this environment is busy. Wait a moment and retry.",
  );

  const timeout = new RemoteEnvironmentAuthTimeoutError({
    requestUrl: "https://example.test/api/voice/transcribe",
    timeoutMs: 30_000,
  });
  expect(formatRecordingTranscriptionError(timeout, { cloud: false })).toBe(
    "Transcription failed: Transcription timed out waiting for the environment.",
  );

  const authRejected = new EnvironmentAuthInvalidError({
    code: "auth_invalid",
    reason: "invalid_credential",
    traceId: "trace-4",
  });
  expect(formatRecordingTranscriptionError(authRejected, { cloud: false })).toBe(
    "Transcription failed: This environment rejected the transcription request. Reconnect or check permissions.",
  );

  const internalWithDetail = new EnvironmentInternalError({
    code: "internal_error",
    reason: "internal_error",
    detail: "Whisper process exited with code 137",
    traceId: "trace-5",
  });
  expect(formatRecordingTranscriptionError(internalWithDetail, { cloud: false })).toBe(
    "Transcription failed: Whisper process exited with code 137",
  );

  const internalUnsupported = new EnvironmentInternalError({
    code: "internal_error",
    reason: "internal_error",
    traceId: "trace-6",
  });
  expect(
    formatRecordingTranscriptionError(internalUnsupported, {
      cloud: false,
      localVoiceSupported: false,
    }),
  ).toBe(
    "Transcription failed: Local speech transcription is not available on this environment. Configure a cloud provider in Settings → Voice.",
  );
});

it("scrubs secrets and bounds length in raw transcription error details", () => {
  const scrubbed = scrubTranscriptionErrorDetail(
    "Upstream failed with Bearer secret-token-123 and ?api_key=abc123\nkey sk-1234567890abcdef",
  );
  expect(scrubbed).not.toContain("secret-token-123");
  expect(scrubbed).not.toContain("abc123");
  expect(scrubbed).not.toContain("sk-1234567890abcdef");
  expect(scrubbed).toContain("Bearer [redacted]");
  expect(scrubbed).toContain("?api_key=[redacted]");
  expect(scrubTranscriptionErrorDetail("x".repeat(300)).length).toBe(200);
});

it("seeds an editable note phrase on empty transcription and preserves user notes on retry", () => {
  expect(seedReviewPhrases([], [], 4200)).toEqual([{ start: 0, end: 4200, text: "" }]);
  expect(seedReviewPhrases([{ start: 0, end: 4200, text: "Typed note" }], [], 4200)).toEqual([
    { start: 0, end: 4200, text: "Typed note" },
  ]);
  expect(
    seedReviewPhrases(
      [{ start: 0, end: 4200, text: "   " }],
      [{ start: 0, end: 1500, text: "Transcribed speech" }],
      4200,
    ),
  ).toEqual([{ start: 0, end: 1500, text: "Transcribed speech" }]);
  expect(
    seedReviewPhrases(
      [{ start: 0, end: 4200, text: "Typed note" }],
      [
        { start: 0, end: 1500, text: "First spoken clip" },
        { start: 1500, end: 3000, text: "Second spoken clip" },
      ],
      4200,
    ),
  ).toEqual([
    { start: 0, end: 1500, text: "Typed note\nFirst spoken clip" },
    { start: 1500, end: 3000, text: "Second spoken clip" },
  ]);
  expect(
    seedReviewPhrases(
      [{ start: 0, end: 4200, text: "Typed note\nTranscribed speech" }],
      [{ start: 0, end: 4200, text: "Transcribed speech" }],
      4200,
    ),
  ).toEqual([{ start: 0, end: 4200, text: "Typed note\nTranscribed speech" }]);
  expect(
    seedReviewPhrases(
      [{ start: 0, end: 1500, text: "Edited first clip" }],
      [
        { start: 0, end: 1500, text: "Raw first clip" },
        { start: 1500, end: 3000, text: "Second spoken clip" },
      ],
      4200,
    ),
  ).toEqual([
    { start: 0, end: 1500, text: "Edited first clip" },
    { start: 1500, end: 3000, text: "Second spoken clip" },
  ]);
});

it("appends Float32 PCM cleanly into Int16 blocks and clamps out-of-range samples", () => {
  const pcm = new PcmBuffer(3, 5);
  expect(pcm.appendFloat32(new Float32Array([-1.5, -1, 0, 0.5, 1.5]))).toBe(true);
  expect(pcm.appendFloat32(new Float32Array([0.1]))).toBe(false);
  expect(pcm.length).toBe(5);
  expect(Array.from(pcm.slice(0, 5))).toEqual([-32768, -32768, 0, 16384, 32767]);
});

it("detects quieter speech segments while ignoring silence", () => {
  const pcm = new PcmBuffer(16_000);
  pcm.append(new Int16Array(16_000).fill(20)); // silence floor
  pcm.append(new Int16Array(16_000).fill(140)); // quiet speech (~ -47 dBFS)
  const out = segments(pcm, 2_000);
  expect(out).toHaveLength(1);
  expect(out[0]!.start).toBeGreaterThanOrEqual(800);
  expect(out[0]!.end).toBeLessThanOrEqual(2_000);
});

it("resolves recording transcription targets for Apple Speech, cross-environment cloud/local, off, and unset defaults", () => {
  const devboxId = EnvironmentId.make("env-devbox");
  const macId = EnvironmentId.make("env-mac");
  const envs = new Map([
    [devboxId, { label: "Devbox", localVoiceSupported: false }],
    [macId, { label: "MacBook Pro", localVoiceSupported: true }],
  ]);
  const base = {
    targetEnvironmentId: devboxId,
    targetEnvironmentLabel: "Devbox",
    targetLocalVoiceSupported: false,
    resolveEnvironment: (id: EnvironmentId) => envs.get(id) ?? null,
    localDefaultEnvironmentId: null,
    appleSpeechAvailable: false,
    formatCloudLabel: (provider: string, environment: string) => `${provider} via ${environment}`,
    unavailableEnvironmentLabel: "unavailable environment",
  };

  expect(resolveRecordingTranscriptionTarget({ ...base, choice: "off" })).toEqual({
    kind: "off",
    preferenceKey: "off",
  });

  expect(
    resolveRecordingTranscriptionTarget({
      ...base,
      choice: { id: "grant-apple", destination: { kind: "device" } },
    }),
  ).toEqual({
    kind: "apple",
    grantId: "grant-apple",
    label: APPLE_SPEECH_HOST_LABEL,
    preferenceKey: "grant-apple",
  });

  expect(
    resolveRecordingTranscriptionTarget({
      ...base,
      choice: {
        id: "grant-cloud-mac",
        destination: { kind: "cloud", environmentId: macId, provider: "openai" },
      },
    }),
  ).toEqual({
    kind: "cloud",
    grantId: "grant-cloud-mac",
    environmentId: macId,
    environmentLabel: "MacBook Pro",
    provider: "openai",
    label: "OpenAI via MacBook Pro",
    preferenceKey: "grant-cloud-mac",
  });

  expect(
    resolveRecordingTranscriptionTarget({
      ...base,
      choice: {
        id: "grant-or-mac",
        destination: {
          kind: "cloud",
          environmentId: macId,
          provider: "openrouter",
          model: CloudSpeechModelId.make("openai/gpt-audio-mini"),
        },
      },
    }),
  ).toEqual({
    kind: "cloud",
    grantId: "grant-or-mac",
    environmentId: macId,
    environmentLabel: "MacBook Pro",
    provider: "openrouter",
    model: CloudSpeechModelId.make("openai/gpt-audio-mini"),
    label: "OpenRouter via MacBook Pro",
    preferenceKey: "grant-or-mac",
  });

  expect(
    resolveRecordingTranscriptionTarget({
      ...base,
      choice: {
        id: "grant-local-mac",
        destination: { kind: "environment", environmentId: macId },
      },
    }),
  ).toEqual({
    kind: "environment",
    grantId: "grant-local-mac",
    environmentId: macId,
    environmentLabel: "MacBook Pro",
    localVoiceSupported: true,
    label: "MacBook Pro",
    preferenceKey: "grant-local-mac",
  });

  // Unset choice prefers on-device Apple Speech even when a local client-host server is available.
  expect(
    resolveRecordingTranscriptionTarget({
      ...base,
      choice: null,
      appleSpeechAvailable: true,
      localDefaultEnvironmentId: macId,
    }),
  ).toEqual({
    kind: "apple",
    grantId: null,
    label: APPLE_SPEECH_HOST_LABEL,
    preferenceKey: "apple",
  });

  // Unset choice prefers same-machine client-host environment over remote devbox when Apple Speech is unavailable.
  expect(
    resolveRecordingTranscriptionTarget({
      ...base,
      choice: null,
      localDefaultEnvironmentId: macId,
    }),
  ).toEqual({
    kind: "environment",
    grantId: null,
    environmentId: macId,
    environmentLabel: "MacBook Pro",
    localVoiceSupported: true,
    label: "MacBook Pro",
    preferenceKey: "local",
  });

  // Unset choice on web with no local/Apple fallback targets the recording environment.
  expect(resolveRecordingTranscriptionTarget({ ...base, choice: null })).toEqual({
    kind: "environment",
    grantId: null,
    environmentId: devboxId,
    environmentLabel: "Devbox",
    localVoiceSupported: false,
    label: "Devbox",
    preferenceKey: "local",
  });

  expect(formatRecordingConnectionNotReadyError(undefined, "MacBook Pro")).toBe(
    "Transcription failed: Connection to MacBook Pro is not ready.",
  );
});
