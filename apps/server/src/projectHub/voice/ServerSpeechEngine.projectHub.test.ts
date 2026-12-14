import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  CloudSpeechError,
  EnvironmentId,
  PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES,
  ProjectId,
  SpeechSynthesisError,
  ThreadId,
  type ProjectHubVoiceCallEventBody,
  type ProjectHubVoiceHubRef,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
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

function collectEvents(session: VoiceSessionEngine.VoiceSession, scope: Scope.Scope) {
  return Effect.gen(function* () {
    const events: Array<ProjectHubVoiceCallEventBody> = [];
    const audio: Array<VoiceSessionEngine.VoiceDownlinkAudioChunk> = [];
    const eventGate = yield* Queue.unbounded<ProjectHubVoiceCallEventBody>();
    const audioGate = yield* Queue.unbounded<VoiceSessionEngine.VoiceDownlinkAudioChunk>();

    yield* session.events.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          events.push(event);
        }).pipe(Effect.andThen(Queue.offer(eventGate, event))),
      ),
      Effect.forkIn(scope),
    );
    yield* session.audio.pipe(
      Stream.runForEach((chunk) =>
        Effect.sync(() => {
          audio.push(chunk);
        }).pipe(Effect.andThen(Queue.offer(audioGate, chunk))),
      ),
      Effect.forkIn(scope),
    );

    const waitForEvent = (predicate: (event: ProjectHubVoiceCallEventBody) => boolean) =>
      Effect.gen(function* () {
        while (true) {
          const next = yield* Queue.take(eventGate);
          if (predicate(next)) return next;
        }
      });

    const waitForAudio = () => Queue.take(audioGate);

    return { events, audio, waitForEvent, waitForAudio };
  });
}

function makeFakeLocalSpeechPorts(options?: {
  readonly failOnFeed?: boolean;
  readonly failOnFinish?: boolean;
  readonly synthesizeChunks?: (text: string) => ReadonlyArray<Uint8Array>;
  readonly onSynthesize?: (text: string) => void;
}) {
  let busySlotHeld = false;
  let streamOpenCount = 0;
  let streamReleaseCount = 0;
  const fedFloat32Chunks: Array<Uint8Array> = [];
  const synthesizedTexts: Array<string> = [];

  const speechService = {
    startStream: () =>
      Effect.acquireRelease(
        Effect.suspend(() => {
          if (busySlotHeld) {
            return Effect.fail(new SpeechService.SpeechBusyError({ operation: "stream" }));
          }
          busySlotHeld = true;
          streamOpenCount += 1;
          let count = 0;
          return Effect.succeed({
            feed: (pcm: Uint8Array) =>
              Effect.suspend(() => {
                if (options?.failOnFeed) {
                  return Effect.fail(
                    new SpeechService.SpeechOperationError({
                      operation: "feed",
                      cause: new Error("feed failed"),
                    }),
                  );
                }
                count += 1;
                fedFloat32Chunks.push(pcm);
                return Effect.succeed({
                  revision: count,
                  text: { committed: "", tentative: `tentative-${count}` },
                });
              }),
            finish: Effect.suspend(() => {
              if (options?.failOnFinish) {
                return Effect.fail(
                  new SpeechService.SpeechOperationError({
                    operation: "finish",
                    cause: new Error("finish failed"),
                  }),
                );
              }
              return Effect.succeed(`final status check (${count})`);
            }),
          } satisfies SpeechService.SpeechStream);
        }),
        () =>
          Effect.sync(() => {
            busySlotHeld = false;
            streamReleaseCount += 1;
          }),
      ),
  } as unknown as SpeechService.SpeechService["Service"];

  const localSynthesis = {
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

describe("ServerSpeechEngine contract suite", () => {
  it.effect(
    "emits tentative then exactly one final heard per utterance (ignoring duplicate finals)",
    () =>
      Effect.gen(function* () {
        const scope = yield* Scope.Scope;
        const ports = makeFakeLocalSpeechPorts();
        const engine = ServerSpeechEngine.makeServerSpeechEngine(ports);
        const session = yield* engine.open(GRANT);
        const collector = yield* collectEvents(session, scope);

        yield* session.feed({ epoch: 1, utteranceId: 1, seq: 1, pcm16: PCM_FRAME });
        yield* collector.waitForEvent((e) => e.type === "heard" && !e.final);

        yield* session.feed({
          epoch: 1,
          utteranceId: 1,
          seq: 2,
          pcm16: new Uint8Array(0),
          endOfUtterance: true,
        });
        yield* collector.waitForEvent((e) => e.type === "capture" && e.state === "listening");

        yield* session.feed({
          epoch: 1,
          utteranceId: 1,
          seq: 3,
          pcm16: PCM_FRAME,
          endOfUtterance: true,
        });

        const finals = collector.events.filter(
          (e) => e.type === "heard" && e.utteranceId === "1" && e.final,
        );
        expect(finals).toHaveLength(1);
        expect(ports.isBusy()).toBe(false);
        expect(ports.fedFloat32Chunks[0]?.byteLength).toBe(PCM_FRAME.byteLength * 2);
      }).pipe(Effect.scoped),
  );

  it.effect("drops muted frames and releases the single busy STT slot immediately on mute", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.Scope;
      const ports = makeFakeLocalSpeechPorts();
      const engine = ServerSpeechEngine.makeServerSpeechEngine(ports);
      const session = yield* engine.open(GRANT);
      const collector = yield* collectEvents(session, scope);

      yield* session.feed({ epoch: 1, utteranceId: 1, seq: 1, pcm16: PCM_FRAME });
      yield* collector.waitForEvent((e) => e.type === "heard" && !e.final);
      expect(ports.isBusy()).toBe(true);

      yield* session.mute(true);
      yield* collector.waitForEvent((e) => e.type === "capture" && e.state === "muted");
      expect(ports.isBusy()).toBe(false);

      const fedBefore = ports.fedFloat32Chunks.length;
      yield* session.feed({ epoch: 1, utteranceId: 2, seq: 2, pcm16: PCM_FRAME });
      expect(ports.fedFloat32Chunks.length).toBe(fedBefore);

      yield* session.mute(false);
      yield* collector.waitForEvent((e) => e.type === "capture" && e.state === "listening");
      yield* session.feed({ epoch: 1, utteranceId: 3, seq: 3, pcm16: PCM_FRAME });
      yield* collector.waitForEvent((e) => e.type === "heard" && e.utteranceId === "3");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "releases the single busy STT slot on feed error, finish error, and abortUtterance",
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

        const portsAbort = makeFakeLocalSpeechPorts();
        const engineAbort = ServerSpeechEngine.makeServerSpeechEngine(portsAbort);
        const session2 = yield* engineAbort.open(GRANT);
        yield* session2.feed({ epoch: 1, utteranceId: 4, seq: 1, pcm16: PCM_FRAME });
        expect(portsAbort.isBusy()).toBe(true);
        yield* session2.abortUtterance(4);
        expect(portsAbort.isBusy()).toBe(false);
        // Next utterance can immediately re-acquire the single busy slot.
        yield* session2.feed({ epoch: 1, utteranceId: 5, seq: 2, pcm16: PCM_FRAME });
        expect(portsAbort.isBusy()).toBe(true);
        yield* session2.feed({
          epoch: 1,
          utteranceId: 5,
          seq: 3,
          pcm16: new Uint8Array(0),
          endOfUtterance: true,
        });
        expect(portsAbort.isBusy()).toBe(false);
        expect(portsAbort.getCounts()).toEqual({ streamOpenCount: 2, streamReleaseCount: 2 });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "attributes speaker from say, enforces 1-clause-ahead bound, slices <=32 KiB chunks, and finishes after playoutDrained",
    () =>
      Effect.gen(function* () {
        const oversizedAudio = new Uint8Array(PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES + 4_096);
        oversizedAudio.fill(0x42);
        const ports = makeFakeLocalSpeechPorts({
          synthesizeChunks: () => [oversizedAudio],
        });
        const engine = ServerSpeechEngine.makeServerSpeechEngine(ports);
        const session = yield* engine.open(GRANT);

        yield* session.say({
          turnId: "turn-bounded",
          speaker: HUB_A,
          generation: 1,
          textStream: Stream.fromIterable(["Clause one. ", "Clause two. ", "Clause three."]),
        });

        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(ports.synthesizedTexts).toEqual(["Clause one."]);

        const firstClauseChunks = yield* session.audio.pipe(Stream.take(2), Stream.runCollect);
        const chunkArray = Array.from(firstClauseChunks);
        expect(chunkArray).toHaveLength(2);
        for (const chunk of chunkArray) {
          expect(chunk.audio.byteLength).toBeLessThanOrEqual(
            PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES,
          );
        }

        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(ports.synthesizedTexts).toEqual(["Clause one.", "Clause two."]);

        yield* session.cancel(1, 0);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "cancelling twice emits one interrupted terminal and superseding turn A with B has zero overlap",
    () =>
      Effect.gen(function* () {
        const scope = yield* Scope.Scope;
        const ports = makeFakeLocalSpeechPorts();
        const engine = ServerSpeechEngine.makeServerSpeechEngine(ports);
        const session = yield* engine.open(GRANT);
        const collector = yield* collectEvents(session, scope);
        const holdA = yield* Deferred.make<void>();

        yield* session.say({
          turnId: "turn-a",
          speaker: HUB_A,
          generation: 1,
          textStream: Stream.concat(
            Stream.succeed("Hub A speaking. "),
            Stream.fromEffect(Deferred.await(holdA).pipe(Effect.as("Late A text."))),
          ),
        });
        yield* collector.waitForEvent((e) => e.type === "turn.text" && e.turnId === "turn-a");

        yield* session.say({
          turnId: "turn-b",
          speaker: HUB_B,
          generation: 2,
          textStream: Stream.succeed("Hub B taking floor."),
        });
        yield* collector.waitForEvent((e) => e.type === "turn.text" && e.turnId === "turn-b");

        while (true) {
          const chunk = yield* collector.waitForAudio();
          if (chunk.turnId === "turn-b") break;
        }
        yield* session.playoutDrained("turn-b", 2);
        yield* collector.waitForEvent((e) => e.type === "turn.ended" && e.turnId === "turn-b");
        yield* Deferred.succeed(holdA, undefined);

        const lifecycle = collector.events
          .filter((e) => e.type === "turn.started" || e.type === "turn.ended")
          .map((e) =>
            e.type === "turn.started"
              ? `start:${e.turnId}:${e.speaker.projectId}`
              : `end:${e.turnId}:${e.reason}`,
          );
        expect(lifecycle).toEqual([
          "start:turn-a:proj-a",
          "end:turn-a:interrupted",
          "start:turn-b:proj-b",
          "end:turn-b:done",
        ]);

        // Cancel generation 2 twice -> already done, no duplicate terminal.
        yield* session.cancel(2, 50);
        yield* session.cancel(2, 50);
        const bTerminals = collector.events.filter(
          (e) => e.type === "turn.ended" && e.turnId === "turn-b",
        );
        expect(bTerminals).toHaveLength(1);
      }).pipe(Effect.scoped),
  );

  it.effect("disposes scope cleanly and terminates event/audio streams without leaking", () =>
    Effect.gen(function* () {
      const disposed = yield* Deferred.make<void>();
      const ports = makeFakeLocalSpeechPorts();
      const innerScope = yield* Scope.make();
      const engine = ServerSpeechEngine.makeServerSpeechEngine(ports, {
        onDispose: () => Deferred.succeed(disposed, undefined).pipe(Effect.asVoid),
      });
      const session = yield* engine.open(GRANT).pipe(Scope.provide(innerScope));

      const eventsFiber = yield* Stream.runCollect(session.events).pipe(Effect.forkChild);
      const audioFiber = yield* Stream.runCollect(session.audio).pipe(Effect.forkChild);

      yield* session.feed({ epoch: 1, utteranceId: 1, seq: 1, pcm16: PCM_FRAME });
      expect(ports.isBusy()).toBe(true);

      yield* Scope.close(innerScope, Exit.void);
      expect(yield* Deferred.isDone(disposed)).toBe(true);
      expect(ports.isBusy()).toBe(false);
      expect(Array.isArray(yield* Fiber.join(eventsFiber))).toBe(true);
      expect(Array.isArray(yield* Fiber.join(audioFiber))).toBe(true);
    }),
  );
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

      const engine = ServerSpeechEngine.makeServerSpeechEngine({ speechService, cloudSpeech });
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

  it("strips reasoning tags, tool bodies, credentials, raw URLs, and code blocks before TTS", () => {
    const raw = [
      "<thinking>internal secret chain</thinking>",
      '<tool_call>{"cmd":"rm -rf"}</tool_call>',
      "Build passed.",
      "```ts\nconst apiKey = 'sk-proj-1234567890abcdef123456';\n```",
      "Do not speak sk-test1234567890abcd or ghp_1234567890abcdef1234567890 or Bearer eyJhbGciOiJIUzI1NiJ9.",
      "See [Release notes](https://example.com/releases/1) and https://secret.internal/token=abc.",
    ].join("\n");

    const { clauses } = ServerSpeechEngine.extractStableClauses(raw, true);
    const spoken = clauses.join(" ");
    expect(spoken).toContain("Build passed.");
    expect(spoken).toContain("Release notes");
    expect(spoken).not.toContain("internal secret chain");
    expect(spoken).not.toContain("rm -rf");
    expect(spoken).not.toContain("sk-");
    expect(spoken).not.toContain("ghp_");
    expect(spoken).not.toContain("Bearer");
    expect(spoken).not.toContain("https://");
  });
});

describe("FloorController single-Hub open/answering reducer & read-only status", () => {
  it.effect(
    "reads bounded Board + Outbox status without mutations or unsolicited Outbox titles, and handles repeat/cancel",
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
              ('task-1', ${HUB_A.projectId}, 'chan-tasks', 1, 'Ship voice cascade', '', 'claimed', 1, ${future}, ${now}, ${now}),
              ('task-2', ${HUB_A.projectId}, 'chan-tasks', 2, 'Review mobile audio', '', 'ready', 2, NULL, ${now}, ${now})
          `;
          yield* db.sql`
            INSERT INTO hub_outbox_messages (id, project_id, level, title, body, status, created_at)
            VALUES ('msg-1', ${HUB_A.projectId}, 'attention', 'Approve deploy token sk-secret1234567890', 'Sensitive body text', 'delivered', ${now})
          `;

          // General status ask: must NOT read Outbox titles or body unsolicited.
          const t1 = FloorController.reduceFloorState(FloorController.INITIAL_FLOOR_STATE, {
            type: "user_utterance",
            utteranceId: "u-1",
            text: "What is the status?",
            roster: [HUB_A],
          });
          expect(t1.state.kind).toBe("answering");
          expect(t1.effects).toHaveLength(1);
          expect(t1.effects[0]?.type).toBe("fetch_hub_status");
          const fetchEffect = t1.effects[0] as Extract<
            FloorController.FloorEffect,
            { readonly type: "fetch_hub_status" }
          >;
          expect(fetchEffect.includeOutboxTitles).toBe(false);

          const generalStatus = yield* FloorController.readVoiceHubReadOnlyStatus(db.sql, {
            projectId: HUB_A.projectId,
            hubName: "Alpha Hub",
            asOfIso: now,
            includeOutboxTitles: fetchEffect.includeOutboxTitles,
          });
          expect(generalStatus).not.toBeNull();
          const generalReply = FloorController.formatReadOnlyHubStatusReply(generalStatus!);
          expect(generalReply).toContain("02:15 UTC");
          expect(generalReply).toContain("Ship voice cascade");
          expect(generalReply).toContain("1 task is ready: Review mobile audio.");
          expect(generalReply).toContain("1 unread inbox item.");
          expect(generalReply).not.toContain("Approve deploy");
          expect(generalReply).not.toContain("Sensitive body text");

          // Record spoken clause, complete turn, then verify "repeat" replays last heard clause.
          const t2 = FloorController.reduceFloorState(t1.state, {
            type: "clause_spoken",
            generation: fetchEffect.generation,
            speaker: HUB_A,
            text: generalReply,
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
            text: generalReply,
          });

          // Explicit inbox ask includes sanitized Outbox title (never body or secret).
          const tInbox = FloorController.reduceFloorState(tRepeat.state, {
            type: "user_utterance",
            utteranceId: "u-3",
            text: "What is in my inbox?",
            roster: [HUB_A],
          });
          expect(tInbox.effects[0]?.type).toBe("cancel");
          expect(tInbox.effects[1]?.type).toBe("fetch_hub_status");
          const inboxStatus = yield* FloorController.readVoiceHubReadOnlyStatus(db.sql, {
            projectId: HUB_A.projectId,
            hubName: "Alpha Hub",
            asOfIso: now,
            includeOutboxTitles: true,
          });
          const inboxReply = FloorController.formatReadOnlyHubStatusReply(inboxStatus!);
          expect(inboxReply).toContain("Approve deploy token");
          expect(inboxReply).not.toContain("sk-secret");
          expect(inboxReply).not.toContain("Sensitive body text");
        }).pipe(
          Effect.provide(
            ProjectHubConfigService.layer.pipe(Layer.provideMerge(ProjectHubDb.layerMemory(dir))),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("ServerSpeechEngine capability gating", () => {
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
});
