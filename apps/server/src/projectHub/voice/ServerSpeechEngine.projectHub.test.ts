import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES,
  type ProjectHubVoiceHubRef,
} from "@t3tools/contracts/projectHub";
import { SpeechSynthesisError } from "@t3tools/contracts/readAloud";
import { CloudSpeechError } from "@t3tools/contracts/speech";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CloudSpeech from "../../speech/CloudSpeech.ts";
import * as LocalSpeechSynthesis from "../../speech/LocalSpeechSynthesis.ts";
import * as SpeechService from "../../speech/SpeechService.ts";
import * as ProjectHubConfigService from "../ProjectHubConfigService.ts";
import * as ProjectHubDb from "../ProjectHubDb.ts";
import * as CallService from "./CallService.ts";
import * as FloorController from "./FloorController.ts";
import * as ServerSpeechEngine from "./ServerSpeechEngine.ts";
import * as VoiceSessionEngine from "./VoiceSessionEngine.ts";
import {
  collectVoiceSessionEvents as collectEvents,
  runVoiceSessionEngineContractSuite,
} from "./voiceSessionEngineContractSuite.ts";

const ENV_ID = EnvironmentId.make("env-server-speech-test");
const HUB_A: ProjectHubVoiceHubRef = {
  environmentId: ENV_ID,
  projectId: ProjectId.make("proj-a"),
  coordinatorThreadId: ThreadId.make("thread-a"),
};
const HUB_B: ProjectHubVoiceHubRef = {
  environmentId: ENV_ID,
  projectId: ProjectId.make("proj-b"),
  coordinatorThreadId: ThreadId.make("thread-b"),
};

const GRANT: VoiceSessionEngine.VoiceSessionGrant = {
  callId: "voice-call-cascade",
  epoch: 1,
  environmentId: ENV_ID,
  roster: [HUB_A, HUB_B],
};

function makePcm16Frame(samples = 320, amplitude = 8_000): Uint8Array {
  const bytes = new Uint8Array(samples * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples; i += 1) {
    view.setInt16(i * 2, i % 2 === 0 ? amplitude : -amplitude, true);
  }
  return bytes;
}

const PCM_FRAME = makePcm16Frame(320);

function makeFakeLocalSpeechPorts(options?: {
  readonly failOnFeed?: boolean;
  readonly failOnFinish?: boolean;
  readonly blockStartStreamOn?: {
    readonly entered: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  };
  readonly blockFeedOn?: {
    readonly entered: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  };
  readonly blockFinishOn?: {
    readonly entered: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  };
  readonly sttState?: "ready" | "missing-model" | "unsupported";
  readonly ttsInstalled?: boolean;
  readonly synthesizeChunks?: (text: string) => ReadonlyArray<Uint8Array>;
  readonly onSynthesize?: (text: string) => void;
}) {
  let busySlotHeld = false;
  let streamOpenCount = 0;
  let streamReleaseCount = 0;
  const fedFloat32Chunks: Array<Uint8Array> = [];
  const synthesizedTexts: Array<string> = [];

  const speechService = {
    status: Effect.succeed(
      options?.sttState === "unsupported"
        ? { supported: false as const, reason: "unsupported" }
        : {
            supported: true as const,
            state: options?.sttState ?? ("ready" as const),
            modelId: "whisper-tiny",
            model: "Whisper Tiny",
            size: 100,
            supportsStreaming: true,
            supportsTranslation: false,
            acceleration: "cpu" as const,
            benchmarkTier: "cpu" as const,
            modelUnloadTimeout: "min_15" as const,
            gpuDevices: [],
          },
    ),
    startStream: () =>
      Effect.gen(function* () {
        if (busySlotHeld) {
          return yield* new SpeechService.SpeechBusyError({ operation: "stream" });
        }
        busySlotHeld = true;
        streamOpenCount += 1;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            busySlotHeld = false;
            streamReleaseCount += 1;
          }),
        );
        if (options?.blockStartStreamOn !== undefined) {
          yield* Deferred.succeed(options.blockStartStreamOn.entered, undefined);
          yield* Deferred.await(options.blockStartStreamOn.release);
        }
        let count = 0;
        return {
          feed: (pcm: Uint8Array) =>
            Effect.gen(function* () {
              if (options?.blockFeedOn !== undefined) {
                yield* Deferred.succeed(options.blockFeedOn.entered, undefined);
                yield* Deferred.await(options.blockFeedOn.release);
              }
              if (options?.failOnFeed) {
                return yield* new SpeechService.SpeechOperationError({
                  operation: "feed",
                  cause: new Error("feed failed"),
                });
              }
              count += 1;
              fedFloat32Chunks.push(pcm);
              return {
                revision: count,
                text: { committed: "", tentative: `tentative-${count}` },
              };
            }),
          finish: Effect.gen(function* () {
            if (options?.blockFinishOn !== undefined) {
              yield* Deferred.succeed(options.blockFinishOn.entered, undefined);
              yield* Deferred.await(options.blockFinishOn.release);
            }
            if (options?.failOnFinish) {
              return yield* new SpeechService.SpeechOperationError({
                operation: "finish",
                cause: new Error("finish failed"),
              });
            }
            return `final status check (${count})`;
          }),
        } satisfies SpeechService.SpeechStream;
      }),
  } as unknown as SpeechService.SpeechService["Service"];

  const localSynthesis = {
    catalog: Effect.succeed({
      defaultModel: "kokoro-82m",
      apiKeyProvider: null,
      supportsModelSelection: true,
      supportsVoiceSelection: true,
      speedAppliedByProvider: true,
      models: [
        {
          id: "kokoro-82m",
          name: "Kokoro",
          voices: ["af_heart"],
          install: {
            state:
              options?.ttsInstalled === false ? ("downloadable" as const) : ("installed" as const),
            size: 100,
          },
        },
      ],
    }),
    stream: (request: { readonly text: string }) => {
      synthesizedTexts.push(request.text);
      options?.onSynthesize?.(request.text);
      const chunks = options?.synthesizeChunks?.(request.text) ?? [
        new TextEncoder().encode(`mp3:${request.text}`),
      ];
      return Stream.fromIterable(chunks);
    },
  } as unknown as LocalSpeechSynthesis.LocalSpeechSynthesis["Service"];

  return {
    speechService,
    localSynthesis,
    isBusy: () => busySlotHeld,
    getCounts: () => ({ streamOpenCount, streamReleaseCount }),
    fedFloat32Chunks,
    synthesizedTexts,
  };
}

// Run B1's shared VoiceSessionEngine contract suite UNCHANGED against ServerSpeechEngine.
runVoiceSessionEngineContractSuite("ServerSpeechEngine local cascade", (hooks) => {
  const ports = makeFakeLocalSpeechPorts();
  return ServerSpeechEngine.makeServerSpeechEngine(ports, hooks);
});

runVoiceSessionEngineContractSuite("ServerSpeechEngine native barge-in mode", (hooks) => {
  const ports = makeFakeLocalSpeechPorts();
  return ServerSpeechEngine.makeServerSpeechEngine(ports, {
    capabilities: { nativeTurnDetection: true, nativeBargeIn: true, voices: "per-speaker" },
    ...hooks,
  });
});

describe("ServerSpeechEngine cascade invariants", () => {
  it.effect(
    "releases the single busy STT slot on feed error, abortUtterance, and pending finish interrupted by mute/abort/dispose",
    () =>
      Effect.gen(function* () {
        const portsFailFeed = makeFakeLocalSpeechPorts({ failOnFeed: true });
        const engineFailFeed = ServerSpeechEngine.makeServerSpeechEngine(portsFailFeed);
        const session1 = yield* engineFailFeed.open(GRANT);
        const err1 = yield* session1
          .feed({ epoch: 1, utteranceId: 1, seq: 1, pcm16: PCM_FRAME })
          .pipe(Effect.result);
        expect(err1._tag).toBe("Failure");
        expect(portsFailFeed.isBusy()).toBe(false);

        // Pending finish() must immediately release busy STT slot on mute(true).
        const enteredMute = yield* Deferred.make<void>();
        const releaseMute = yield* Deferred.make<void>();
        const portsMute = makeFakeLocalSpeechPorts({
          blockFinishOn: { entered: enteredMute, release: releaseMute },
        });
        const sessionMute = yield* ServerSpeechEngine.makeServerSpeechEngine(portsMute).open(GRANT);
        const collectorMute = yield* collectEvents(sessionMute, yield* Scope.Scope);
        yield* sessionMute.feed({ epoch: 1, utteranceId: 10, seq: 1, pcm16: PCM_FRAME });
        const finishMuteFiber = yield* sessionMute
          .feed({
            epoch: 1,
            utteranceId: 10,
            seq: 2,
            pcm16: new Uint8Array(0),
            endOfUtterance: true,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(enteredMute);
        expect(portsMute.isBusy()).toBe(true);

        yield* sessionMute.mute(true);
        expect(portsMute.isBusy()).toBe(false);
        yield* Deferred.succeed(releaseMute, undefined);
        yield* Fiber.await(finishMuteFiber);
        yield* Effect.yieldNow;
        expect(collectorMute.events.filter((e) => e.type === "heard" && e.final)).toEqual([]);

        // Pending finish() must immediately release busy STT slot on abortUtterance.
        const enteredAbort = yield* Deferred.make<void>();
        const releaseAbort = yield* Deferred.make<void>();
        const portsAbort = makeFakeLocalSpeechPorts({
          blockFinishOn: { entered: enteredAbort, release: releaseAbort },
        });
        const sessionAbort =
          yield* ServerSpeechEngine.makeServerSpeechEngine(portsAbort).open(GRANT);
        yield* sessionAbort.feed({ epoch: 1, utteranceId: 11, seq: 1, pcm16: PCM_FRAME });
        const finishAbortFiber = yield* sessionAbort
          .feed({
            epoch: 1,
            utteranceId: 11,
            seq: 2,
            pcm16: new Uint8Array(0),
            endOfUtterance: true,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(enteredAbort);
        expect(portsAbort.isBusy()).toBe(true);

        yield* sessionAbort.abortUtterance(11);
        expect(portsAbort.isBusy()).toBe(false);
        yield* Deferred.succeed(releaseAbort, undefined);
        yield* Fiber.await(finishAbortFiber);

        // Next utterance can immediately re-acquire the single busy slot.
        yield* sessionAbort.feed({ epoch: 1, utteranceId: 12, seq: 3, pcm16: PCM_FRAME });
        expect(portsAbort.isBusy()).toBe(true);
        yield* sessionAbort.abortUtterance(12);
        expect(portsAbort.isBusy()).toBe(false);

        // Pending finish() must immediately release busy STT slot on scope dispose.
        const enteredDispose = yield* Deferred.make<void>();
        const releaseDispose = yield* Deferred.make<void>();
        const portsDispose = makeFakeLocalSpeechPorts({
          blockFinishOn: { entered: enteredDispose, release: releaseDispose },
        });
        const innerScope = yield* Scope.make();
        const sessionDispose = yield* ServerSpeechEngine.makeServerSpeechEngine(portsDispose)
          .open(GRANT)
          .pipe(Scope.provide(innerScope));
        yield* sessionDispose.feed({ epoch: 1, utteranceId: 13, seq: 1, pcm16: PCM_FRAME });
        const finishDisposeFiber = yield* sessionDispose
          .feed({
            epoch: 1,
            utteranceId: 13,
            seq: 2,
            pcm16: new Uint8Array(0),
            endOfUtterance: true,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(enteredDispose);
        expect(portsDispose.isBusy()).toBe(true);

        yield* Scope.close(innerScope, Exit.void);
        expect(portsDispose.isBusy()).toBe(false);
        yield* Deferred.succeed(releaseDispose, undefined);
        yield* Fiber.await(finishDisposeFiber);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "releases the single busy STT slot immediately when cancel() interrupts blocked startStream or blocked feed",
    () =>
      Effect.gen(function* () {
        // 1. Blocked startStream -> cancel() releases busy slot immediately.
        const enteredStart = yield* Deferred.make<void>();
        const releaseStart = yield* Deferred.make<void>();
        const portsStart = makeFakeLocalSpeechPorts({
          blockStartStreamOn: { entered: enteredStart, release: releaseStart },
        });
        const sessionStart =
          yield* ServerSpeechEngine.makeServerSpeechEngine(portsStart).open(GRANT);
        const startFeedFiber = yield* sessionStart
          .feed({ epoch: 1, utteranceId: 20, seq: 1, pcm16: PCM_FRAME })
          .pipe(Effect.forkChild);
        yield* Deferred.await(enteredStart);
        expect(portsStart.isBusy()).toBe(true);

        yield* sessionStart.cancel(1, 0);
        expect(portsStart.isBusy()).toBe(false);
        yield* Deferred.succeed(releaseStart, undefined);
        yield* Fiber.await(startFeedFiber);

        // 2. Blocked feed -> cancel() releases busy slot immediately.
        const enteredFeed = yield* Deferred.make<void>();
        const releaseFeed = yield* Deferred.make<void>();
        const portsFeed = makeFakeLocalSpeechPorts({
          blockFeedOn: { entered: enteredFeed, release: releaseFeed },
        });
        const sessionFeed = yield* ServerSpeechEngine.makeServerSpeechEngine(portsFeed).open(GRANT);
        const blockedFeedFiber = yield* sessionFeed
          .feed({ epoch: 1, utteranceId: 21, seq: 1, pcm16: PCM_FRAME })
          .pipe(Effect.forkChild);
        yield* Deferred.await(enteredFeed);
        expect(portsFeed.isBusy()).toBe(true);

        yield* sessionFeed.cancel(2, 0);
        expect(portsFeed.isBusy()).toBe(false);
        yield* Deferred.succeed(releaseFeed, undefined);
        yield* Fiber.await(blockedFeedFiber);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "gates synthesis strictly on client-acknowledged playout (max 1 clause ahead of client ack) and ignores stale clause drains",
    () =>
      Effect.gen(function* () {
        const scope = yield* Scope.Scope;
        const oversizedAudio = new Uint8Array(PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES + 4_096);
        oversizedAudio.fill(0x42);
        const ports = makeFakeLocalSpeechPorts({
          synthesizeChunks: () => [oversizedAudio],
        });
        const engine = ServerSpeechEngine.makeServerSpeechEngine(ports);
        const session = yield* engine.open(GRANT);

        // Eager consumer drains session.audio immediately (just like mediaRoute's WS writer).
        const collector = yield* collectEvents(session, scope);

        yield* session.say({
          turnId: "turn-client-bp",
          speaker: HUB_A,
          generation: 1,
          textStream: Stream.fromIterable([
            "Clause one. ",
            "Clause two. ",
            "Clause three. ",
            "Clause four.",
          ]),
        });

        // Wait until clause 1 (2 chunks) and clause 2 (2 chunks) have been pulled eagerly.
        for (let i = 0; i < 4; i += 1) {
          const chunk = yield* collector.waitForAudio();
          expect(chunk.audio.byteLength).toBeLessThanOrEqual(
            PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES,
          );
        }
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        // Even with an eager consumer, clause 3 MUST NOT synthesize until client acks clause 1.
        expect(ports.synthesizedTexts).toEqual(["Clause one.", "Clause two."]);

        // Ack clause 1 -> unblocks clause 3 ONLY (clause 4 stays blocked).
        yield* session.playoutDrained("turn-client-bp", 1, 1);
        yield* collector.waitForAudio();
        yield* collector.waitForAudio();
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(ports.synthesizedTexts).toEqual(["Clause one.", "Clause two.", "Clause three."]);

        // Delayed duplicate drain for clause 1 MUST NOT ack clause 2 or unblock clause 4.
        yield* session.playoutDrained("turn-client-bp", 1, 1);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(ports.synthesizedTexts).toEqual(["Clause one.", "Clause two.", "Clause three."]);

        // Ack clause 2 -> unblocks clause 4.
        yield* session.playoutDrained("turn-client-bp", 1, 2);
        yield* collector.waitForAudio();
        yield* collector.waitForAudio();
        expect(ports.synthesizedTexts).toEqual([
          "Clause one.",
          "Clause two.",
          "Clause three.",
          "Clause four.",
        ]);

        // Ack clause 3 -> turn.ended(done) still waits for clause 4.
        yield* session.playoutDrained("turn-client-bp", 1, 3);
        yield* Effect.yieldNow;
        expect(collector.events.some((e) => e.type === "turn.ended")).toBe(false);

        // Ack clause 4 -> turn.ended(done) fires.
        yield* session.playoutDrained("turn-client-bp", 1, 4);
        const ended = yield* collector.waitForEvent((e) => e.type === "turn.ended");
        expect(ended).toEqual({
          type: "turn.ended",
          turnId: "turn-client-bp",
          generation: 1,
          reason: "done",
        });
      }).pipe(Effect.scoped),
  );

  it("flushes terminal sentence punctuation immediately without waiting for trailing whitespace or EOF", () => {
    const immediate = ServerSpeechEngine.extractStableClauses("First clause.", false);
    expect(immediate).toEqual({ clauses: ["First clause."], remainder: "" });

    const decimal = ServerSpeechEngine.extractStableClauses("Version 2.", false);
    expect(decimal).toEqual({ clauses: [], remainder: "Version 2." });
    const continued = ServerSpeechEngine.extractStableClauses(
      `${decimal.remainder}5 released.`,
      false,
    );
    expect(continued).toEqual({ clauses: ["Version 2.5 released."], remainder: "" });
  });
});

describe("ServerSpeechEngine cloud batch fallback and sanitizer", () => {
  it.effect(
    "uses explicitly configured CloudSpeech.transcribe in batch mode and CloudSpeech.stream without silent fallback",
    () =>
      Effect.gen(function* () {
        const scope = yield* Scope.Scope;
        let localSttCalls = 0;
        let localTtsCalls = 0;
        const cloudTranscribeCalls: Array<{
          readonly provider: string;
          readonly byteLength: number;
        }> = [];
        const cloudStreamCalls: Array<{ readonly provider: string; readonly text: string }> = [];

        const speechService = {
          startStream: () => {
            localSttCalls += 1;
            return Effect.fail(new SpeechService.SpeechBusyError({ operation: "unexpected" }));
          },
        } as unknown as SpeechService.SpeechService["Service"];

        const localSynthesis = {
          stream: () => {
            localTtsCalls += 1;
            return Stream.fail(
              new SpeechSynthesisError({ provider: "local", reason: "unavailable" }),
            );
          },
        } as unknown as LocalSpeechSynthesis.LocalSpeechSynthesis["Service"];

        const cloudSpeech = {
          transcribe: (provider: string, pcm: Uint8Array) => {
            cloudTranscribeCalls.push({ provider, byteLength: pcm.byteLength });
            return Effect.succeed("What is the current status?");
          },
          stream: (provider: string, request: { readonly text: string }) => {
            cloudStreamCalls.push({ provider, text: request.text });
            return Stream.succeed(new TextEncoder().encode(`cloud-mp3:${request.text}`));
          },
        } as unknown as CloudSpeech.CloudSpeech["Service"];

        const engine = ServerSpeechEngine.makeServerSpeechEngine({
          speechService,
          localSynthesis,
          cloudSpeech,
        });
        const session = yield* engine.open({
          ...GRANT,
          speech: {
            stt: { kind: "cloud", provider: "openai" },
            tts: { kind: "cloud", provider: "xai", voice: "eve" },
          },
        });
        const collector = yield* collectEvents(session, scope);

        yield* session.feed({ epoch: 1, utteranceId: 1, seq: 1, pcm16: PCM_FRAME });
        yield* session.feed({ epoch: 1, utteranceId: 1, seq: 2, pcm16: PCM_FRAME });
        // Batch cloud STT must not transcribe before endOfUtterance.
        expect(cloudTranscribeCalls).toHaveLength(0);

        yield* session.feed({
          epoch: 1,
          utteranceId: 1,
          seq: 3,
          pcm16: new Uint8Array(0),
          endOfUtterance: true,
        });
        const heard = yield* collector.waitForEvent((e) => e.type === "heard" && e.final);
        expect(heard).toEqual({
          type: "heard",
          utteranceId: "1",
          text: "What is the current status?",
          final: true,
        });
        expect(cloudTranscribeCalls).toEqual([
          { provider: "openai", byteLength: PCM_FRAME.byteLength * 4 },
        ]);
        expect(localSttCalls).toBe(0);

        yield* session.say({
          turnId: "turn-cloud",
          speaker: HUB_A,
          generation: 1,
          textStream: Stream.succeed("All systems nominal."),
        });
        const audio = yield* collector.waitForAudio();
        expect(new TextDecoder().decode(audio.audio)).toBe("cloud-mp3:All systems nominal.");
        expect(cloudStreamCalls).toEqual([{ provider: "xai", text: "All systems nominal." }]);
        expect(localTtsCalls).toBe(0);
      }).pipe(Effect.scoped),
  );

  it.effect("never silently falls back to local when configured cloud STT fails", () =>
    Effect.gen(function* () {
      let localCalled = false;
      const speechService = {
        startStream: () => {
          localCalled = true;
          return Effect.fail(new SpeechService.SpeechBusyError({ operation: "unexpected" }));
        },
      } as unknown as SpeechService.SpeechService["Service"];
      const cloudSpeech = {
        transcribe: () =>
          Effect.fail(new CloudSpeechError({ provider: "openai", reason: "missing-key" })),
      } as unknown as CloudSpeech.CloudSpeech["Service"];
      const ports = makeFakeLocalSpeechPorts();

      const engine = ServerSpeechEngine.makeServerSpeechEngine({
        speechService,
        localSynthesis: ports.localSynthesis,
        cloudSpeech,
      });
      const session = yield* engine.open({
        ...GRANT,
        speech: { stt: { kind: "cloud", provider: "openai" } },
      });

      yield* session.feed({ epoch: 1, utteranceId: 1, seq: 1, pcm16: PCM_FRAME });
      const result = yield* session
        .feed({
          epoch: 1,
          utteranceId: 1,
          seq: 2,
          pcm16: new Uint8Array(0),
          endOfUtterance: true,
        })
        .pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      expect(localCalled).toBe(false);
    }).pipe(Effect.scoped),
  );

  it("strips reasoning tags, unterminated blocks, structured JSON credentials, Slack xapp tokens, raw URLs, and code blocks before TTS", () => {
    const raw = [
      "<thinking>internal secret chain</thinking>",
      '<tool_call>{"cmd":"rm -rf"}</tool_call>',
      "Build passed.",
      "```ts\nconst apiKey = 'sk-proj-1234567890abcdef123456';\n```",
      'Credentials {"password": "db_password_999", "apiKey": "camel_key_888", "token": "tok_777", "secret": "sec_666"}.',
      "Tokens xapp-1-A0123456789-0123456789012-abcdef0123456789 xoxb-1234567890-abcdef123456 sk-test1234567890abcd ghp_1234567890abcdef1234567890 Bearer eyJhbGciOiJIUzI1NiJ9.",
      "See [Release notes](https://example.com/releases/1) and https://secret.internal/token=abc.",
      "Safe prefix <thinking>unterminated truncated reasoning secret_leak_42",
    ].join("\n");

    const { clauses } = ServerSpeechEngine.extractStableClauses(raw, true);
    const spoken = clauses.join(" ");
    expect(spoken).toContain("Build passed.");
    expect(spoken).toContain("Release notes");
    expect(spoken).toContain("Safe prefix");
    for (const forbidden of [
      "internal secret chain",
      "rm -rf",
      "db_password_999",
      "camel_key_888",
      "tok_777",
      "sec_666",
      "xapp-",
      "xoxb-",
      "sk-",
      "ghp_",
      "Bearer",
      "https://",
      "secret_leak_42",
    ]) {
      expect(spoken).not.toContain(forbidden);
    }

    // Direct sanitizeSpokenText also drops unterminated <tool_call> and <thinking> from SQL substr truncation.
    expect(
      ServerSpeechEngine.sanitizeSpokenText('Task A <tool_call>{"secret":"truncated_payload'),
    ).toBe("Task A");
    expect(
      ServerSpeechEngine.sanitizeSpokenText(
        'Task B {"password": "pw_secret_123"} xapp-1-A1234567890-abcdef123456',
      ),
    ).not.toMatch(/pw_secret_123|xapp-/);
  });
});

describe("FloorController single-Hub open/answering reducer & read-only status", () => {
  it.effect(
    "reads bounded Board + Outbox counts only without mutations or Outbox title disclosure on any prompt, and handles repeat/cancel",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-floor-" });
        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
          const now = "2026-12-14T02:15:00.000Z";
          const future = "2026-12-14T03:00:00.000Z";

          yield* configs.upsert({
            projectId: HUB_A.projectId,
            enabled: true,
            coordinatorThreadId: HUB_A.coordinatorThreadId,
          });
          yield* db.sql`
            INSERT INTO hub_channels (id, project_id, name, description, created_at)
            VALUES ('chan-tasks', ${HUB_A.projectId}, 'tasks', '', ${now})
          `;
          yield* db.sql`
            INSERT INTO hub_tasks (id, project_id, channel_id, seq, title, description, status, priority, lease_expires_at, created_at, updated_at)
            VALUES
              ('task-1', ${HUB_A.projectId}, 'chan-tasks', 1, 'Ship voice cascade <thinking>unclosed secret tail', '', 'claimed', 1, ${future}, ${now}, ${now}),
              ('task-2', ${HUB_A.projectId}, 'chan-tasks', 2, 'Review mobile audio', '', 'ready', 2, NULL, ${now}, ${now})
          `;
          yield* db.sql`
            INSERT INTO hub_outbox_messages (id, project_id, level, title, body, status, created_at)
            VALUES ('msg-1', ${HUB_A.projectId}, 'attention', 'Approve deploy token sk-secret1234567890', 'Sensitive body text', 'delivered', ${now})
          `;

          for (const prompt of [
            "What is the status?",
            "How many unread inbox items?",
            "I have a question about the build",
            "Do not read my inbox",
            "What is in my inbox?",
          ]) {
            const transition = FloorController.reduceFloorState(
              FloorController.INITIAL_FLOOR_STATE,
              {
                type: "user_utterance",
                utteranceId: `u-${prompt}`,
                text: prompt,
                roster: [HUB_A],
              },
            );
            expect(transition.state.kind).toBe("answering");
            expect(transition.effects).toEqual([
              {
                type: "fetch_hub_status",
                speaker: HUB_A,
                turnId: "turn-1",
                generation: 1,
              },
            ]);
          }

          const status = yield* FloorController.readVoiceHubReadOnlyStatus(db.sql, {
            projectId: HUB_A.projectId,
            hubName: "Alpha Hub",
            asOfIso: now,
          });
          expect(status).not.toBeNull();
          const reply = FloorController.formatReadOnlyHubStatusReply(status!);
          expect(reply).toContain("02:15 UTC");
          expect(reply).toContain("Ship voice cascade");
          expect(reply).not.toContain("unclosed secret tail");
          expect(reply).toContain("1 task is ready: Review mobile audio.");
          expect(reply).toContain(
            "You have 1 unread inbox item. Open the Hub Inbox to review or answer.",
          );
          expect(reply).not.toContain("Approve deploy");
          expect(reply).not.toContain("sk-secret");
          expect(reply).not.toContain("Sensitive body text");

          // Record confirmed spoken clause, complete turn, then verify "repeat" replays last heard clause.
          const t1 = FloorController.reduceFloorState(FloorController.INITIAL_FLOOR_STATE, {
            type: "user_utterance",
            utteranceId: "u-1",
            text: "What is the status?",
            roster: [HUB_A],
          });
          const fetchEffect = t1.effects[0] as Extract<
            FloorController.FloorEffect,
            { readonly type: "fetch_hub_status" }
          >;
          const t2 = FloorController.reduceFloorState(t1.state, {
            type: "clause_spoken",
            generation: fetchEffect.generation,
            speaker: HUB_A,
            text: reply,
          });
          const t3 = FloorController.reduceFloorState(t2.state, {
            type: "turn_ended",
            turnId: fetchEffect.turnId,
            generation: fetchEffect.generation,
            reason: "done",
          });
          expect(t3.state.kind).toBe("open");

          const tRepeat = FloorController.reduceFloorState(t3.state, {
            type: "user_utterance",
            utteranceId: "u-2",
            text: "Repeat that",
            roster: [HUB_A],
          });
          expect(tRepeat.state.kind).toBe("answering");
          expect(tRepeat.effects[0]).toMatchObject({
            type: "speak_text",
            speaker: HUB_A,
            text: reply,
          });
        }).pipe(
          Effect.provide(
            ProjectHubConfigService.layer.pipe(Layer.provideMerge(ProjectHubDb.layerMemory(dir))),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("ServerSpeechEngine capability gating and readiness validation", () => {
  it.effect(
    "rejects CallService.open with actionable validation error when local models or cloud keys are unconfigured",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-readiness-" });
        const session: CallService.VoiceCallActorSession = {
          sessionId: AuthSessionId.make("sess-readiness"),
          subject: "browser",
          method: "bearer-access-token",
          scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
        };
        const envLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(ENV_ID),
          registerProjectHubVoice: Effect.void,
        });
        const configLayer = ProjectHubConfigService.layer.pipe(
          Layer.provide(ProjectHubDb.layerMemory(dir)),
        );

        const missingLocalPorts = makeFakeLocalSpeechPorts({
          sttState: "missing-model",
          ttsInstalled: false,
        });
        const missingCloud = {
          configured: () =>
            Effect.succeed({
              openai: false,
              xai: false,
              openrouter: false,
              elevenlabs: false,
            }),
        } as unknown as CloudSpeech.CloudSpeech["Service"];

        const unconfiguredEngine = ServerSpeechEngine.makeServerSpeechEngine({
          speechService: missingLocalPorts.speechService,
          localSynthesis: missingLocalPorts.localSynthesis,
          cloudSpeech: missingCloud,
        });

        yield* Effect.gen(function* () {
          const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
          const calls = yield* CallService.ProjectHubVoiceCallService;
          yield* configs.upsert({
            projectId: HUB_A.projectId,
            enabled: true,
            coordinatorThreadId: HUB_A.coordinatorThreadId,
          });

          const localFail = yield* calls
            .open(session, {
              deviceId: "web-1",
              roster: [HUB_A],
              speech: { stt: { kind: "local" }, tts: { kind: "local" } },
            })
            .pipe(Effect.result);
          expect(localFail._tag).toBe("Failure");
          if (localFail._tag === "Failure") {
            expect(localFail.failure._tag).toBe("ProjectHubValidationError");
            expect(localFail.failure.message).toContain("Settings → Voice");
          }

          const cloudFail = yield* calls
            .open(session, {
              deviceId: "web-1",
              roster: [HUB_A],
              speech: {
                stt: { kind: "cloud", provider: "openai" },
                tts: { kind: "cloud", provider: "xai" },
              },
            })
            .pipe(Effect.result);
          expect(cloudFail._tag).toBe("Failure");
          if (cloudFail._tag === "Failure") {
            expect(cloudFail.failure._tag).toBe("ProjectHubValidationError");
            expect(cloudFail.failure.message).toContain("Settings → Voice");
          }
          expect(yield* calls.getStats).toEqual({ activeCalls: 0, pendingGrants: 0 });
        }).pipe(
          Effect.provide(
            CallService.layer.pipe(
              Layer.provideMerge(
                Layer.succeed(VoiceSessionEngine.VoiceSessionEngine, unconfiguredEngine),
              ),
              Layer.provideMerge(envLayer),
              Layer.provideMerge(configLayer),
              Layer.provide(NodeCrypto.layer),
            ),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.effect(
    "advertises projectHubVoiceV1 ONLY when real speech services are wired in layerIfAvailable",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-cap-gate-" });
        const envLayer = ServerEnvironment.layer.pipe(
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(ServerConfig.layerTest(process.cwd(), dir)),
        );
        const configLayer = ProjectHubConfigService.layer.pipe(
          Layer.provide(ProjectHubDb.layerMemory(dir)),
        );

        // Without speech services -> VoiceSessionEngine is absent, projectHubVoiceV1 stays undefined.
        const withoutSpeech = yield* Effect.gen(function* () {
          const env = yield* ServerEnvironment.ServerEnvironment;
          const engineOpt = yield* Effect.serviceOption(VoiceSessionEngine.VoiceSessionEngine);
          return { descriptor: yield* env.getDescriptor, hasEngine: Option.isSome(engineOpt) };
        }).pipe(
          Effect.provide(
            CallService.layer.pipe(
              Layer.provideMerge(ServerSpeechEngine.layerIfAvailable),
              Layer.provideMerge(envLayer),
              Layer.provideMerge(configLayer),
              Layer.provide(NodeCrypto.layer),
            ),
          ),
        );
        expect(withoutSpeech.hasEngine).toBe(false);
        expect(withoutSpeech.descriptor.capabilities.projectHubVoiceV1).toBeUndefined();

        // With real speech services -> ServerSpeechEngine is installed and projectHubVoiceV1 is true.
        const ports = makeFakeLocalSpeechPorts();
        const speechLayer = Layer.mergeAll(
          Layer.succeed(SpeechService.SpeechService, ports.speechService),
          Layer.succeed(LocalSpeechSynthesis.LocalSpeechSynthesis, ports.localSynthesis),
        );
        const withSpeech = yield* Effect.gen(function* () {
          const env = yield* ServerEnvironment.ServerEnvironment;
          const engineOpt = yield* Effect.serviceOption(VoiceSessionEngine.VoiceSessionEngine);
          return { descriptor: yield* env.getDescriptor, hasEngine: Option.isSome(engineOpt) };
        }).pipe(
          Effect.provide(
            CallService.layer.pipe(
              Layer.provideMerge(ServerSpeechEngine.layerIfAvailable),
              Layer.provideMerge(speechLayer),
              Layer.provideMerge(envLayer),
              Layer.provideMerge(configLayer),
              Layer.provide(NodeCrypto.layer),
            ),
          ),
        );
        expect(withSpeech.hasEngine).toBe(true);
        expect(withSpeech.descriptor.capabilities.projectHubVoiceV1).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // P1-2: Chunked password across newline/colon boundary & multiline PEM private key leak zero bytes to captions or TTS.
  it.effect(
    "redacts chunked password across newline/clause boundaries and multiline PEM private keys before captions and TTS",
    () =>
      Effect.gen(function* () {
        const ports = makeFakeLocalSpeechPorts();
        const engine = ServerSpeechEngine.makeServerSpeechEngine({
          speechService: ports.speechService,
          localSynthesis: ports.localSynthesis,
        });
        const session = yield* engine.open(GRANT);

        const captionTexts: Array<string> = [];
        const done = yield* Deferred.make<void>();
        const eventsFiber = yield* session.events.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              if (event.type === "turn.text") {
                captionTexts.push(event.text);
              }
              if (event.type === "turn.ended") {
                yield* Deferred.succeed(done, undefined).pipe(Effect.ignore);
              }
            }),
          ),
          Effect.forkChild,
        );
        const audioFiber = yield* session.audio.pipe(
          Stream.runForEach((chunk) =>
            chunk.isClauseEnd === true && chunk.clauseSeq !== undefined
              ? session.playoutDrained(chunk.turnId, chunk.generation, chunk.clauseSeq)
              : Effect.void,
          ),
          Effect.forkChild,
        );

        yield* session.say({
          turnId: "turn-secret-chunks",
          generation: 1,
          speaker: HUB_A,
          textStream: Stream.fromIterable([
            "Status check complete.\npassword:\n",
            "s3cr3t-value\n",
            "-----BEGIN PRIVATE KEY-----\n",
            "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n",
            "-----END PRIVATE KEY-----\n",
            "secret=",
            "top-s3cr3t-val\n",
            "Safe summary ready.",
          ]),
        });
        yield* Deferred.await(done);
        yield* Fiber.interrupt(eventsFiber);
        yield* Fiber.interrupt(audioFiber);

        const allCaptions = captionTexts.join(" ");
        const allTts = ports.synthesizedTexts.join(" ");
        expect(allCaptions).toContain("Status check complete.");
        expect(allCaptions).toContain("Safe summary ready.");
        expect(allTts).toContain("Status check complete.");
        expect(allTts).toContain("Safe summary ready.");
        for (const forbidden of [
          "s3cr3t-value",
          "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC",
          "BEGIN PRIVATE KEY",
          "END PRIVATE KEY",
          "top-s3cr3t-val",
        ]) {
          expect(allCaptions).not.toContain(forbidden);
          expect(allTts).not.toContain(forbidden);
        }
      }).pipe(Effect.scoped),
  );

  // R2 P1-2: Authorization: Bearer/Basic headers (single-line, multiline, chunked) and URLs split after https:/http: leak zero bytes.
  it.effect(
    "redacts Authorization Bearer/Basic headers and holds back incomplete URL schemes split after https:",
    () =>
      Effect.gen(function* () {
        const ports = makeFakeLocalSpeechPorts();
        const engine = ServerSpeechEngine.makeServerSpeechEngine({
          speechService: ports.speechService,
          localSynthesis: ports.localSynthesis,
        });
        const session = yield* engine.open(GRANT);

        const captionTexts: Array<string> = [];
        const done = yield* Deferred.make<void>();
        const eventsFiber = yield* session.events.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              if (event.type === "turn.text") {
                captionTexts.push(event.text);
              }
              if (event.type === "turn.ended") {
                yield* Deferred.succeed(done, undefined).pipe(Effect.ignore);
              }
            }),
          ),
          Effect.forkChild,
        );
        const audioFiber = yield* session.audio.pipe(
          Stream.runForEach((chunk) =>
            chunk.isClauseEnd === true && chunk.clauseSeq !== undefined
              ? session.playoutDrained(chunk.turnId, chunk.generation, chunk.clauseSeq)
              : Effect.void,
          ),
          Effect.forkChild,
        );

        yield* session.say({
          turnId: "turn-auth-url-redaction",
          generation: 1,
          speaker: HUB_A,
          textStream: Stream.fromIterable([
            "Auth check ready. Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.synthetic-payload.synthetic-sig\n",
            "Authorization: Basic dXNlcjpwYXNz==\n",
            "Authorization: Basic\r\n  bXVsdGlsaW5lOnNlY3JldA==\n",
            "Authorization: Bearer ",
            "opaque-streamed-token-999\n",
            "Inspect https:",
            "//example.com/secret/path?token=xyz and also http:/",
            "/internal.local/private/admin done.",
          ]),
        });
        yield* Deferred.await(done);
        yield* Fiber.interrupt(eventsFiber);
        yield* Fiber.interrupt(audioFiber);

        const allCaptions = captionTexts.join(" ");
        const allTts = ports.synthesizedTexts.join(" ");
        expect(allCaptions).toContain("Auth check ready.");
        expect(allCaptions).toContain("done.");
        expect(allTts).toContain("Auth check ready.");
        expect(allTts).toContain("done.");
        for (const forbidden of [
          "eyJhbGciOiJIUzI1NiJ9",
          "synthetic-payload",
          "synthetic-sig",
          "dXNlcjpwYXNz",
          "bXVsdGlsaW5lOnNlY3JldA",
          "opaque-streamed-token-999",
          "example.com/secret/path",
          "internal.local/private/admin",
        ]) {
          expect(allCaptions).not.toContain(forbidden);
          expect(allTts).not.toContain(forbidden);
        }
      }).pipe(Effect.scoped),
  );

  // R3 P1-2a: Splitting Authorization: Basic\r + \n  <base64> and Bearer\r + \n  <token> across chunks leaks zero bytes to captions, local TTS, or cloud TTS.
  it.effect(
    "holds back CR/LF-split Authorization Basic and Bearer headers so zero credential bytes leak to captions, local TTS, or cloud TTS",
    () =>
      Effect.gen(function* () {
        const chunks = [
          "Header check started. Authorization: Basic\r",
          "\n  c3BsaXQtY3JsZi1iYXNpYzpzZWNyZXQ==\n",
          "Authorization: Bearer\r",
          "\n  split-crlf-bearer-token-987654\n",
          "Bare Bearer\r",
          "\n  split-crlf-bare-token-123456\n",
          "Header check done.",
        ];
        const forbidden = [
          "c3BsaXQtY3JsZi1iYXNpYzpzZWNyZXQ",
          "split-crlf-bearer-token-987654",
          "split-crlf-bare-token-123456",
        ];

        // 1. Local TTS + captions
        const localPorts = makeFakeLocalSpeechPorts();
        const localEngine = ServerSpeechEngine.makeServerSpeechEngine({
          speechService: localPorts.speechService,
          localSynthesis: localPorts.localSynthesis,
        });
        const localSession = yield* localEngine.open(GRANT);
        const localCaptions: Array<string> = [];
        const localDone = yield* Deferred.make<void>();
        const localEventsFiber = yield* localSession.events.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              if (event.type === "turn.text") localCaptions.push(event.text);
              if (event.type === "turn.ended") {
                yield* Deferred.succeed(localDone, undefined).pipe(Effect.ignore);
              }
            }),
          ),
          Effect.forkChild,
        );
        const localAudioFiber = yield* localSession.audio.pipe(
          Stream.runForEach((chunk) =>
            chunk.isClauseEnd === true && chunk.clauseSeq !== undefined
              ? localSession.playoutDrained(chunk.turnId, chunk.generation, chunk.clauseSeq)
              : Effect.void,
          ),
          Effect.forkChild,
        );
        yield* localSession.say({
          turnId: "turn-crlf-local",
          generation: 1,
          speaker: HUB_A,
          textStream: Stream.fromIterable(chunks),
        });
        yield* Deferred.await(localDone);
        yield* Fiber.interrupt(localEventsFiber);
        yield* Fiber.interrupt(localAudioFiber);

        const localCaptionsText = localCaptions.join(" ");
        const localTtsText = localPorts.synthesizedTexts.join(" ");
        expect(localCaptionsText).toContain("Header check started.");
        expect(localCaptionsText).toContain("Header check done.");
        expect(localTtsText).toContain("Header check started.");
        expect(localTtsText).toContain("Header check done.");
        for (const secret of forbidden) {
          expect(localCaptionsText).not.toContain(secret);
          expect(localTtsText).not.toContain(secret);
        }

        // 2. Cloud TTS + captions
        const cloudSynthesizedTexts: Array<string> = [];
        const cloudSpeech = {
          configured: () =>
            Effect.succeed({
              openai: false,
              xai: true,
              openrouter: false,
              elevenlabs: false,
            }),
          stream: (_provider: string, request: { readonly text: string }) => {
            cloudSynthesizedTexts.push(request.text);
            return Stream.succeed(new TextEncoder().encode(`cloud-mp3:${request.text}`));
          },
        } as unknown as CloudSpeech.CloudSpeech["Service"];
        const cloudEngine = ServerSpeechEngine.makeServerSpeechEngine({
          speechService: localPorts.speechService,
          localSynthesis: localPorts.localSynthesis,
          cloudSpeech,
        });
        const cloudSession = yield* cloudEngine.open({
          ...GRANT,
          speech: {
            stt: { kind: "local" },
            tts: { kind: "cloud", provider: "xai", voice: "eve" },
          },
        });
        const cloudCaptions: Array<string> = [];
        const cloudDone = yield* Deferred.make<void>();
        const cloudEventsFiber = yield* cloudSession.events.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              if (event.type === "turn.text") cloudCaptions.push(event.text);
              if (event.type === "turn.ended") {
                yield* Deferred.succeed(cloudDone, undefined).pipe(Effect.ignore);
              }
            }),
          ),
          Effect.forkChild,
        );
        const cloudAudioFiber = yield* cloudSession.audio.pipe(
          Stream.runForEach((chunk) =>
            chunk.isClauseEnd === true && chunk.clauseSeq !== undefined
              ? cloudSession.playoutDrained(chunk.turnId, chunk.generation, chunk.clauseSeq)
              : Effect.void,
          ),
          Effect.forkChild,
        );
        yield* cloudSession.say({
          turnId: "turn-crlf-cloud",
          generation: 1,
          speaker: HUB_A,
          textStream: Stream.fromIterable(chunks),
        });
        yield* Deferred.await(cloudDone);
        yield* Fiber.interrupt(cloudEventsFiber);
        yield* Fiber.interrupt(cloudAudioFiber);

        const cloudCaptionsText = cloudCaptions.join(" ");
        const cloudTtsText = cloudSynthesizedTexts.join(" ");
        expect(cloudCaptionsText).toContain("Header check started.");
        expect(cloudCaptionsText).toContain("Header check done.");
        expect(cloudTtsText).toContain("Header check started.");
        expect(cloudTtsText).toContain("Header check done.");
        for (const secret of forbidden) {
          expect(cloudCaptionsText).not.toContain(secret);
          expect(cloudTtsText).not.toContain(secret);
        }
      }).pipe(Effect.scoped),
  );

  // R3 P1-2b: URLs with parentheses (single-chunk, markdown links, and streamed split across `(`) leak zero URL/path/query bytes while preserving outer prose parens.
  it("strips URLs containing parentheses (single-chunk and split across '(') while preserving surrounding prose and enclosing parentheses", () => {
    const single = ServerSpeechEngine.sanitizeSpokenText(
      "Review https://example.com/report(1).pdf?sig=DEMO999 and [Q4 report](https://example.com/q4(final).pdf?sig=TOK777) (see https://example.com/a) now.",
    );
    expect(single).toContain("Review");
    expect(single).toContain("Q4 report");
    expect(single).toContain("(see )");
    expect(single).toContain("now.");
    for (const forbidden of [
      "example.com",
      "report(1)",
      "(1).pdf",
      "DEMO999",
      "q4(final)",
      "TOK777",
    ]) {
      expect(single).not.toContain(forbidden);
    }

    // Stream split right across `(` inside URL
    let buffer = "";
    const emitted: Array<string> = [];
    for (const chunk of [
      "Opening report. See https://example.com/report(",
      "1).pdf?sig=DEMO999 and (see https://example.com/ref(",
      "2)) done.",
    ]) {
      buffer += chunk;
      const res = ServerSpeechEngine.extractStableClauses(buffer, false);
      emitted.push(...res.clauses);
      buffer = res.remainder;
    }
    const flushed = ServerSpeechEngine.extractStableClauses(buffer, true);
    emitted.push(...flushed.clauses);

    const spoken = emitted.join(" ");
    expect(spoken).toContain("Opening report.");
    expect(spoken).toContain("(see )");
    expect(spoken).toContain("done.");
    for (const forbidden of ["example.com", "report(", "1).pdf", "DEMO999", "ref(", "2)"]) {
      expect(spoken).not.toContain(forbidden);
    }
  });

  // R3 P1-2c: Plain absolute POSIX and Windows paths (including split chunks) are redacted while normal prose ratios and bare slash commands stay intact.
  it("redacts plain absolute POSIX and Windows paths while preserving prose ratios and bare slash commands", () => {
    const sanitized = ServerSpeechEngine.sanitizeSpokenText(
      "Checked /Users/alice/.ssh/id_rsa, /home/ben/secrets/key.pem, /report(1).pdf?sig=DEMO999, and C:\\Users\\alice\\secret.txt. Keep read/operate, CI/CD, A/B, 24/7, /plan, and /help intact.",
    );
    for (const forbidden of [
      "/Users/alice",
      "id_rsa",
      "/home/ben",
      "key.pem",
      "report(1)",
      "DEMO999",
      "C:\\Users",
      "secret.txt",
    ]) {
      expect(sanitized).not.toContain(forbidden);
    }
    for (const preserved of ["read/operate", "CI/CD", "A/B", "24/7", "/plan", "/help"]) {
      expect(sanitized).toContain(preserved);
    }

    // Streaming split across POSIX and Windows absolute path boundaries leaks zero path segments.
    let buffer = "";
    const emitted: Array<string> = [];
    for (const chunk of [
      "Audit ready. Inspect /Users/alice",
      "/.ssh/id_rsa and /report(",
      "1).pdf?sig=DEMO999 plus C:\\Users\\",
      "alice\\secret.txt then run /plan for A/B 24/7 read/operate.",
    ]) {
      buffer += chunk;
      const res = ServerSpeechEngine.extractStableClauses(buffer, false);
      emitted.push(...res.clauses);
      buffer = res.remainder;
    }
    const flushed = ServerSpeechEngine.extractStableClauses(buffer, true);
    emitted.push(...flushed.clauses);

    const spoken = emitted.join(" ");
    for (const forbidden of [
      "/Users/alice",
      ".ssh",
      "id_rsa",
      "report(",
      "1).pdf",
      "DEMO999",
      "C:\\Users",
      "secret.txt",
    ]) {
      expect(spoken).not.toContain(forbidden);
    }
    for (const preserved of ["Audit ready.", "/plan", "A/B", "24/7", "read/operate."]) {
      expect(spoken).toContain(preserved);
    }
  });

  // R4 P1-2 regression: URLs and paths containing internal apostrophes leak zero path/query bytes.
  it("strips URLs and absolute paths containing internal apostrophes (single-chunk and split)", () => {
    const single = ServerSpeechEngine.sanitizeSpokenText(
      "Open https://example.com/O'Brien.pdf?sig=DEMO999 and /Users/O'Brien/report.pdf now.",
    );
    expect(single).toContain("Open");
    expect(single).toContain("now.");
    for (const forbidden of [
      "example.com",
      "O'Brien",
      "'Brien.pdf",
      "DEMO999",
      "/Users/",
      "report.pdf",
    ]) {
      expect(single).not.toContain(forbidden);
    }

    let buffer = "";
    const emitted: Array<string> = [];
    for (const chunk of [
      "Check ready. Link https://example.com/O'",
      "Brien.pdf?sig=DEMO999 and /Users/O'",
      "Brien/secret.pdf done.",
    ]) {
      buffer += chunk;
      const res = ServerSpeechEngine.extractStableClauses(buffer, false);
      emitted.push(...res.clauses);
      buffer = res.remainder;
    }
    emitted.push(...ServerSpeechEngine.extractStableClauses(buffer, true).clauses);

    const spoken = emitted.join(" ");
    expect(spoken).toContain("Check ready.");
    expect(spoken).toContain("done.");
    for (const forbidden of [
      "example.com",
      "O'Brien",
      "Brien.pdf",
      "DEMO999",
      "/Users/",
      "secret.pdf",
    ]) {
      expect(spoken).not.toContain(forbidden);
    }
  });

  it("strips t3-thread:// Markdown links cleanly in both sanitizeSpokenText and streaming extractStableClauses split across ':' and ']('", () => {
    const threadLink =
      "[Implement #292: Fix Coordinator voice DPoP session rotation binding (...](t3-thread://v2/a994418a-1016-4daa-b4b4-ff1596b4371e/thread:delegated-task:command%3Amcp%3A3ec8d803-687a-4d55-87f9-7005bb70275c%3Adelegate-task%3At292-voice-dpop-session-rotation-impl)";
    const expectedLabel =
      "Implement #292: Fix Coordinator voice DPoP session rotation binding (...";
    const forbidden = [
      "t3-thread://",
      "a994418a-1016-4daa-b4b4-ff1596b4371e",
      "3ec8d803-687a-4d55-87f9-7005bb70275c",
      "%3A",
      "delegated-task",
      "](",
    ];

    const single = ServerSpeechEngine.sanitizeSpokenText(
      `${threadLink} has finished.\n- Next step: run tests.`,
    );
    expect(single).toContain(expectedLabel);
    expect(single).toContain("has finished.");
    expect(single).toContain("Next step: run tests.");
    expect(single).not.toContain("- Next step");
    for (const bad of forbidden) {
      expect(single).not.toContain(bad);
    }

    // Stream split right across `:`, `]`, `](t3-thread://`, and `- Next step:` heading.
    let buffer = "";
    const emitted: Array<string> = [];
    for (const chunk of [
      "[Implement #292: ",
      "Fix Coordinator voice DPoP session rotation binding (...]",
      "(t3-thread://v2/",
      "a994418a-1016-4daa-b4b4-ff1596b4371e/thread:delegated-task:",
      "command%3Amcp%3A3ec8d803-687a-4d55-87f9-7005bb70275c%3Adelegate-task%3At292-voice-dpop-session-rotation-impl) has finished.\n",
      "- Next step:\n",
      "- Run tests.",
    ]) {
      buffer += chunk;
      const res = ServerSpeechEngine.extractStableClauses(buffer, false);
      emitted.push(...res.clauses);
      buffer = res.remainder;
    }
    emitted.push(...ServerSpeechEngine.extractStableClauses(buffer, true).clauses);

    const spoken = emitted.join(" ");
    expect(spoken).toContain(expectedLabel);
    expect(spoken).toContain("has finished.");
    expect(spoken).toContain("Next step: Run tests.");
    // Bare bullet heading must merge with its body rather than emitting a standalone `- Next step:` clause.
    expect(emitted).not.toContain("- Next step:");
    expect(emitted).not.toContain("Next step:");
    for (const bad of forbidden) {
      expect(spoken).not.toContain(bad);
    }
  });

  it("strips Markdown file links, relative links, images, and oversized orphaned link tails while keeping labels", () => {
    const sanitized = ServerSpeechEngine.sanitizeSpokenText(
      [
        "Inspect [CallService.ts:266](/home/ben/t3code/apps/server/src/projectHub/voice/CallService.ts:266)",
        "and [MEMORY.md](MEMORY.md) plus [guide](topics/foo.md#bar).",
        "Also [[P1] Fix \\[voice\\]](t3code://thread/123), ![Architecture chart](t3-context://img/99),",
        "![](t3-context://img/empty), and ![/home/ben/secret.png](/home/ben/secret.png).",
      ].join(" "),
    );
    expect(sanitized).toContain("CallService.ts:266");
    expect(sanitized).toContain("MEMORY.md");
    expect(sanitized).toContain("guide");
    expect(sanitized).toContain("[P1] Fix [voice]");
    expect(sanitized).toContain("Architecture chart");
    for (const forbidden of [
      "/home/ben/t3code",
      "topics/foo.md",
      "#bar",
      "t3code://",
      "t3-context://",
      "secret.png",
      "](",
      "![",
    ]) {
      expect(sanitized).not.toContain(forbidden);
    }

    // Streaming split across `](` on an absolute file link and relative link.
    let buffer = "";
    const emitted: Array<string> = [];
    for (const chunk of [
      "Open [CallService.ts:266]",
      "(/home/ben/t3code/apps/server/src/projectHub/voice/CallService.ts:266) and [MEMORY.md](MEM",
      "ORY.md) next.",
    ]) {
      buffer += chunk;
      const res = ServerSpeechEngine.extractStableClauses(buffer, false);
      emitted.push(...res.clauses);
      buffer = res.remainder;
    }
    emitted.push(...ServerSpeechEngine.extractStableClauses(buffer, true).clauses);

    const spoken = emitted.join(" ");
    expect(spoken).toBe("Open CallService.ts:266 and MEMORY.md next.");

    // Oversized (>512 chars) open `[` does not stall forever and still strips the orphaned `](...)` target when it arrives.
    const longLabel = `Start ${"word ".repeat(110)}end`;
    let longBuf = `[${longLabel}`;
    const longEmitted: Array<string> = [];
    const mid = ServerSpeechEngine.extractStableClauses(longBuf, false);
    expect(mid.clauses.length).toBeGreaterThan(0);
    longEmitted.push(...mid.clauses);
    longBuf = `${mid.remainder}](t3-thread://v2/oversized-uuid-12345) done.`;
    const after = ServerSpeechEngine.extractStableClauses(longBuf, true);
    longEmitted.push(...after.clauses);
    const longSpoken = longEmitted.join(" ");
    expect(longSpoken).toContain("done.");
    expect(longSpoken).not.toContain("t3-thread://");
    expect(longSpoken).not.toContain("oversized-uuid-12345");
    expect(longSpoken).not.toContain("](");
  });

  it("redacts raw custom-scheme URIs across streaming splits while preserving normal colon prose and stripping list bullets", () => {
    const single = ServerSpeechEngine.sanitizeSpokenText(
      [
        "- Status: green.",
        "* See t3-thread://v2/abc/thread:123 and t3-context://artifact/456.",
        "• Open projecthub://task/293 and t3code://open/panel?id=7 and custom+app-1.0://host/path.",
        "- Next step: run tests.",
      ].join("\n"),
    );
    expect(single).toContain("Status: green.");
    expect(single).toContain("Next step: run tests.");
    expect(single).not.toMatch(/(?:^|\s)[-*•]\s/);
    for (const forbidden of [
      "t3-thread://",
      "thread:123",
      "t3-context://",
      "artifact/456",
      "projecthub://",
      "task/293",
      "t3code://",
      "open/panel",
      "custom+app-1.0://",
      "host/path",
    ]) {
      expect(single).not.toContain(forbidden);
    }

    // Streaming split across `:` and `:/` for known and custom schemes, plus prose with `:` and bullets.
    let buffer = "";
    const emitted: Array<string> = [];
    for (const chunk of [
      "- Summary: check t3-thread:",
      "//v2/secret-uuid/thread:abc and t3-context:/",
      "/artifact/999 plus projecthub:",
      "//task/293 and custom-app:/",
      "/private/route.\n- Next step: ",
      "run tests.",
    ]) {
      buffer += chunk;
      const res = ServerSpeechEngine.extractStableClauses(buffer, false);
      emitted.push(...res.clauses);
      buffer = res.remainder;
    }
    emitted.push(...ServerSpeechEngine.extractStableClauses(buffer, true).clauses);

    const spoken = emitted.join(" ");
    expect(spoken).toContain("Summary: check");
    expect(spoken).toContain("Next step: run tests.");
    expect(spoken).not.toContain("- Summary");
    expect(spoken).not.toContain("- Next step");
    for (const forbidden of [
      "t3-thread",
      "secret-uuid",
      "t3-context",
      "artifact/999",
      "projecthub",
      "task/293",
      "custom-app",
      "private/route",
    ]) {
      expect(spoken).not.toContain(forbidden);
    }

    // Normal prose ending in `:` is NOT held back by TRAILING_PARTIAL_URL_RE.
    const proseColon = ServerSpeechEngine.extractStableClauses("Next step: run tests.", false);
    expect(proseColon).toEqual({ clauses: ["Next step: run tests."], remainder: "" });
  });

  it("never splits streaming credential redaction on '[' inside a secret while still holding open Markdown links before credentials", () => {
    // Repro: '[' inside a quoted secret must not trigger open-link holdback that splits safePart from DEMO999.
    const step1 = ServerSpeechEngine.extractStableClauses('password="abc[', false);
    expect(step1.clauses).toEqual([]);
    const step2 = ServerSpeechEngine.extractStableClauses(
      `${step1.remainder}DEMO999" done.`,
      false,
    );
    expect(step2).toEqual({ clauses: ["done."], remainder: "" });
    const flushed = ServerSpeechEngine.extractStableClauses(step2.remainder, true);
    expect(flushed).toEqual({ clauses: [], remainder: "" });

    // Open Markdown link starting before a credential still holds at '[' and redacts the credential once closed.
    const linkStep1 = ServerSpeechEngine.extractStableClauses("See [password=DEMO", false);
    expect(linkStep1.clauses).toEqual([]);
    expect(linkStep1.remainder).toBe("See [password=DEMO");
    const linkStep2 = ServerSpeechEngine.extractStableClauses(
      `${linkStep1.remainder}999](MEMORY.md) now.`,
      false,
    );
    expect(linkStep2).toEqual({ clauses: ["See now."], remainder: "" });
  });

  it("preserves word boundaries around stripped Markdown links and images so adjacent credentials redact cleanly without adding stray spaces", () => {
    for (const input of [
      "See[password=DEMO999](MEMORY.md) now.",
      "[See](MEMORY.md)password=DEMO999 now.",
      "See![password=DEMO999](img.png) now.",
    ]) {
      const sanitized = ServerSpeechEngine.sanitizeSpokenText(input);
      expect(sanitized).toBe("See now.");
      expect(sanitized).not.toContain("DEMO999");
      expect(sanitized).not.toContain("password");
    }

    // Streamed equivalents also redact completely and emit "See now.".
    const streamedCases: ReadonlyArray<ReadonlyArray<string>> = [
      ["See[password=DEMO", "999](MEMORY.md) now."],
      ["[See](MEMORY.", "md)password=DEMO999 now."],
      ["[See](MEMORY.md)pass", "word=DEMO999 now."],
      ["See![password=DEMO", "999](img.png) now."],
    ];
    for (const chunks of streamedCases) {
      let buffer = "";
      const emitted: Array<string> = [];
      for (const chunk of chunks) {
        buffer += chunk;
        const res = ServerSpeechEngine.extractStableClauses(buffer, false);
        emitted.push(...res.clauses);
        buffer = res.remainder;
      }
      emitted.push(...ServerSpeechEngine.extractStableClauses(buffer, true).clauses);
      expect(emitted.join(" ")).toBe("See now.");
    }

    // Punctuation and enclosing parentheses stay free of stray spaces; empty links/images still separate words.
    expect(ServerSpeechEngine.sanitizeSpokenText("Check [foo.ts](foo.ts).")).toBe("Check foo.ts.");
    expect(ServerSpeechEngine.sanitizeSpokenText("([foo.ts](foo.ts))")).toBe("(foo.ts)");
    expect(ServerSpeechEngine.sanitizeSpokenText("See![](img.png)password=DEMO999 now.")).toBe(
      "See now.",
    );
    expect(ServerSpeechEngine.sanitizeSpokenText("See[](MEMORY.md)password=DEMO999 now.")).toBe(
      "See now.",
    );
  });

  it("strips Markdown link targets with nested balanced parentheses in both single-chunk and streamed modes", () => {
    const single = ServerSpeechEngine.sanitizeSpokenText("[report](docs/file(1(2)).md)");
    expect(single).toBe("report");
    expect(single).not.toContain("docs/");
    expect(single).not.toContain("file(");

    let buffer = "";
    const emitted: Array<string> = [];
    for (const chunk of ["[report](docs/file(1(", "2)).md)"]) {
      buffer += chunk;
      const res = ServerSpeechEngine.extractStableClauses(buffer, false);
      emitted.push(...res.clauses);
      buffer = res.remainder;
    }
    emitted.push(...ServerSpeechEngine.extractStableClauses(buffer, true).clauses);
    expect(emitted).toEqual(["report"]);
  });

  it("holds back incomplete line-start list markers split before their space and flushes standalone markers on EOF", () => {
    const step1 = ServerSpeechEngine.extractStableClauses("- Next step:\n-", false);
    expect(step1.clauses).toEqual([]);
    const step2 = ServerSpeechEngine.extractStableClauses(`${step1.remainder} Run tests.`, false);
    expect(step2).toEqual({ clauses: ["Next step: Run tests."], remainder: "" });

    // Standalone incomplete marker flushed with flush=true must flush normally and never stall.
    let buffer = "";
    const emitted: Array<string> = [];
    for (const chunk of ["- Next step:", "\n", "-"]) {
      buffer += chunk;
      const res = ServerSpeechEngine.extractStableClauses(buffer, false);
      emitted.push(...res.clauses);
      buffer = res.remainder;
    }
    const flushed = ServerSpeechEngine.extractStableClauses(buffer, true);
    emitted.push(...flushed.clauses);
    expect(flushed.remainder).toBe("");
    expect(emitted.join(" ")).toContain("Next step:");
  });

  it("never leaks adjacent credentials across any two-chunk split after a closed Markdown link", () => {
    const input = "[See](MEMORY.md)password=DEMO999 now.";
    for (let split = 1; split < input.length; split += 1) {
      const part1 = input.slice(0, split);
      const part2 = input.slice(split);

      const step1 = ServerSpeechEngine.extractStableClauses(part1, false);
      const step2 = ServerSpeechEngine.extractStableClauses(`${step1.remainder}${part2}`, false);
      const flushed = ServerSpeechEngine.extractStableClauses(step2.remainder, true);

      const allClauses = [...step1.clauses, ...step2.clauses, ...flushed.clauses];
      for (const clause of allClauses) {
        expect(clause).not.toContain("DEMO999");
        expect(clause).not.toContain("password");
      }
      expect(allClauses.join(" ")).toBe("See now.");
    }
  });

  it("skips Markdown link rewriting inside sensitive spans while still stripping links before sensitive spans", () => {
    for (const input of [
      "See password=abc[DEMO999](MEMORY.md) now.",
      "See https://example.com/a[0](1)?sig=DEMO999 now.",
    ]) {
      const single = ServerSpeechEngine.sanitizeSpokenText(input);
      expect(single).toBe("See now.");
      expect(single).not.toContain("DEMO999");
      expect(single).not.toContain("0?sig=");

      for (let split = 1; split < input.length; split += 1) {
        const step1 = ServerSpeechEngine.extractStableClauses(input.slice(0, split), false);
        const step2 = ServerSpeechEngine.extractStableClauses(
          `${step1.remainder}${input.slice(split)}`,
          false,
        );
        const flushed = ServerSpeechEngine.extractStableClauses(step2.remainder, true);
        const spoken = [...step1.clauses, ...step2.clauses, ...flushed.clauses].join(" ");
        expect(spoken).toBe("See now.");
        expect(spoken).not.toContain("DEMO999");
        expect(spoken).not.toContain("0?sig=");
      }
    }

    expect(ServerSpeechEngine.sanitizeSpokenText("See [password=DEMO999](MEMORY.md) now.")).toBe(
      "See now.",
    );
    expect(
      ServerSpeechEngine.sanitizeSpokenText("See [file.ts](https://example.com/a(1)) now."),
    ).toBe("See file.ts now.");
    expect(ServerSpeechEngine.sanitizeSpokenText('password="abc"[See](MEMORY.md)')).toBe("See");
  });

  it("never bisects a closed Markdown link target containing a secret-like query parameter during streaming holdback", () => {
    const step1 = ServerSpeechEngine.extractStableClauses(
      "See [report](docs/report?token=DEMO999)",
      false,
    );
    expect(step1.clauses).toEqual([]);
    expect(step1.clauses.join(" ")).not.toContain("[report](docs/report?");
    expect(step1.clauses.join(" ")).not.toContain("DEMO999");

    const flushed = ServerSpeechEngine.extractStableClauses(step1.remainder, true);
    expect(flushed).toEqual({ clauses: ["See report"], remainder: "" });

    const withPeriod1 = ServerSpeechEngine.extractStableClauses(
      "See [report](docs/report?token=DEMO999).",
      false,
    );
    expect(withPeriod1.clauses).toEqual([]);
    const withPeriodFlushed = ServerSpeechEngine.extractStableClauses(withPeriod1.remainder, true);
    expect(withPeriodFlushed).toEqual({ clauses: ["See report."], remainder: "" });
  });
});
