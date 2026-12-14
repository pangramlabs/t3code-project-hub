import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentId,
  PROJECT_HUB_VOICE_MAX_CONTROL_BYTES,
  PROJECT_HUB_VOICE_MAX_UPLINK_AUDIO_BYTES,
  PROJECT_HUB_VOICE_MEDIA_PATH,
  ProjectHubVoiceServerControlFrame,
  ProjectId,
  ThreadId,
  decodeProjectHubVoiceBinaryFrame,
  encodeProjectHubVoiceBinaryFrame,
  type ProjectHubVoiceHubRef,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as NetAddress from "effect/net/NetAddress";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient, HttpRouter, HttpServer } from "effect/http";
import { describe, expect } from "vite-plus/test";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProjectHubConfigService from "../ProjectHubConfigService.ts";
import * as ProjectHubDb from "../ProjectHubDb.ts";
import * as CallService from "./CallService.ts";
import * as VoiceSessionEngine from "./VoiceSessionEngine.ts";
import { projectHubVoiceMediaRouteLayer, runVoiceMediaSocket } from "./mediaRoute.ts";

const ENV_ID = EnvironmentId.make("env-voice-media");
const PROJ_A = ProjectId.make("proj-a");
const THREAD_A = ThreadId.make("thread-a");
const SESSION_ID = AuthSessionId.make("session-media-1");

const REF_A: ProjectHubVoiceHubRef = {
  environmentId: ENV_ID,
  projectId: PROJ_A,
  coordinatorThreadId: THREAD_A,
};

const VALID_SESSION: EnvironmentAuth.AuthenticatedSession = {
  sessionId: SESSION_ID,
  subject: "browser",
  method: "bearer-access-token",
  scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
};

const decodeServerFrame = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProjectHubVoiceServerControlFrame),
);

function makeMemorySocket() {
  return Effect.gen(function* () {
    const incoming = yield* Queue.unbounded<string | Uint8Array>();
    const outgoing = yield* Queue.unbounded<string | Uint8Array | Socket.CloseEvent>();

    const socket = Socket.make({
      reader: Effect.succeed({
        pull: Queue.take(incoming).pipe(Effect.map((item) => [item] as const)),
        upgrade: () => Effect.void,
      }),
      writer: Effect.succeed({
        write: (chunk) => Queue.offer(outgoing, chunk).pipe(Effect.asVoid),
        writeAll: (chunks) =>
          Effect.forEach(chunks, (chunk) => Queue.offer(outgoing, chunk), { discard: true }),
      }),
    });

    const sendText = (value: unknown) => Queue.offer(incoming, JSON.stringify(value));
    const sendRawText = (raw: string) => Queue.offer(incoming, raw);
    const sendBinary = (bytes: Uint8Array) => Queue.offer(incoming, bytes);
    const nextControl = () =>
      Effect.gen(function* () {
        while (true) {
          const item = yield* Queue.take(outgoing);
          if (typeof item === "string") return decodeServerFrame(item);
        }
      });
    const nextOutgoing = () => Queue.take(outgoing);

    return {
      socket,
      incoming,
      outgoing,
      sendText,
      sendRawText,
      sendBinary,
      nextControl,
      nextOutgoing,
    };
  });
}

function makeCallDeps(options?: {
  readonly engine?: VoiceSessionEngine.VoiceSessionEngine["Service"];
}) {
  return Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const dbLayer = ProjectHubDb.layerMemory(dir);
      const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
      const envLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(ENV_ID),
        registerProjectHubVoice: Effect.void,
      });
      const engineLayer = Layer.succeed(
        VoiceSessionEngine.VoiceSessionEngine,
        options?.engine ?? VoiceSessionEngine.makeLoopbackVoiceSessionEngine(),
      );
      return CallService.layer.pipe(
        Layer.provideMerge(configLayer),
        Layer.provideMerge(envLayer),
        Layer.provideMerge(engineLayer),
        Layer.provide(NodeCrypto.layer),
      );
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));
}

describe("mediaRoute", () => {
  it.live(
    "enforces upgrade auth (401/403) and runs first-frame grant + PCM16 audio over a real WebSocket",
    () =>
      Effect.gen(function* () {
        const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
        const calls = yield* CallService.ProjectHubVoiceCallService;
        yield* configs.upsert({ projectId: PROJ_A, enabled: true, coordinatorThreadId: THREAD_A });

        const authLayer = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateWebSocketUpgrade: (request, use) => {
            expect(use).toBe("media");
            const url = new URL(request.url, "http://127.0.0.1");
            const ticket = url.searchParams.get("wsTicket");
            if (ticket === "valid") return Effect.succeed(VALID_SESSION);
            if (ticket === "readonly") {
              return Effect.succeed({
                ...VALID_SESSION,
                scopes: [AuthOrchestrationReadScope],
              });
            }
            if (ticket === "guest") {
              return Effect.succeed({
                ...VALID_SESSION,
                subject: "guest",
              });
            }
            return Effect.fail(
              new EnvironmentAuth.ServerAuthInvalidCredentialError({ diagnostic: "missing" }),
            );
          },
        });
        const sessionStoreLayer = Layer.mock(SessionStore.SessionStore)({
          cookieName: "t3_session",
          legacyCookieName: undefined,
          awaitInvalidation: () => Effect.never,
        });

        const routeLayer = projectHubVoiceMediaRouteLayer.pipe(
          Layer.provide(authLayer),
          Layer.provide(sessionStoreLayer),
        );

        yield* Layer.build(
          HttpRouter.serve(routeLayer, { disableLogger: true, disableListenLog: true }),
        );
        const server = yield* HttpServer.HttpServer;
        const address = server.address as NetAddress.InetAddress;
        const host = address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1";
        const httpBase = `http://${host}:${address.port}${PROJECT_HUB_VOICE_MEDIA_PATH}`;
        const wsBase = `ws://${host}:${address.port}${PROJECT_HUB_VOICE_MEDIA_PATH}`;

        // 401 unauthenticated, 403 missing operate scope, 403 guest subject.
        const http = yield* HttpClient.HttpClient;
        expect((yield* http.get(httpBase)).status).toBe(401);
        expect((yield* http.get(`${httpBase}?wsTicket=readonly`)).status).toBe(403);
        expect((yield* http.get(`${httpBase}?wsTicket=guest`)).status).toBe(403);

        const opened = yield* calls.open(VALID_SESSION, {
          deviceId: "dev-live",
          roster: [REF_A],
        });

        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              const ws = new WebSocket(`${wsBase}?wsTicket=valid`);
              const received: Array<ProjectHubVoiceServerControlFrame> = [];

              ws.addEventListener("open", () => {
                ws.send(
                  JSON.stringify({
                    kind: "auth",
                    grantToken: opened.grantToken,
                    callId: opened.callId,
                    epoch: opened.epoch,
                    deviceId: "dev-live",
                    seq: 1,
                  }),
                );
              });

              ws.addEventListener("message", ({ data }) => {
                try {
                  if (typeof data !== "string") return;
                  const frame = decodeServerFrame(data);
                  received.push(frame);
                  if (frame.kind === "ready") {
                    ws.send(
                      encodeProjectHubVoiceBinaryFrame({
                        direction: "uplink_pcm16",
                        epoch: opened.epoch,
                        streamId: 1,
                        seq: 1,
                        payload: new Uint8Array(640),
                      }),
                    );
                    ws.send(
                      JSON.stringify({
                        kind: "utterance.end",
                        callId: opened.callId,
                        epoch: opened.epoch,
                        seq: 2,
                        utteranceId: 1,
                      }),
                    );
                  } else if (
                    frame.kind === "event" &&
                    frame.event.type === "heard" &&
                    frame.event.final
                  ) {
                    ws.send(
                      JSON.stringify({
                        kind: "end",
                        callId: opened.callId,
                        epoch: opened.epoch,
                        seq: 3,
                      }),
                    );
                  }
                } catch (err) {
                  reject(err);
                }
              });

              ws.addEventListener("close", (event) => {
                try {
                  expect(event.code).toBe(1000);
                  expect(received.some((f) => f.kind === "ready")).toBe(true);
                  expect(
                    received.some(
                      (f) => f.kind === "event" && f.event.type === "heard" && f.event.final,
                    ),
                  ).toBe(true);
                  resolve();
                } catch (err) {
                  reject(err);
                }
              });
              ws.addEventListener("error", () => reject(new Error("WebSocket error")));
            }),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(makeCallDeps(), NodeHttpServer.layerTest, FetchHttpClient.layer),
        ),
      ),
  );

  it.effect("rejects >8 KiB control frames, unknown kinds, seq replay, and epoch mismatch", () =>
    Effect.gen(function* () {
      const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
      const calls = yield* CallService.ProjectHubVoiceCallService;
      const engine = yield* VoiceSessionEngine.VoiceSessionEngine;
      yield* configs.upsert({ projectId: PROJ_A, enabled: true, coordinatorThreadId: THREAD_A });

      // 1. Oversize >8 KiB control frame on handshake.
      {
        const mem = yield* makeMemorySocket();
        yield* mem.sendRawText("x".repeat(PROJECT_HUB_VOICE_MAX_CONTROL_BYTES + 1));
        yield* runVoiceMediaSocket(mem.socket, VALID_SESSION, calls, engine).pipe(Effect.scoped);
        expect(yield* mem.nextControl()).toMatchObject({
          kind: "error",
          code: "control_frame_too_large",
          fatal: true,
        });
      }

      // 2. Unknown kind after auth.
      {
        const opened = yield* calls.open(VALID_SESSION, { deviceId: "d1", roster: [REF_A] });
        const mem = yield* makeMemorySocket();
        yield* mem.sendText({
          kind: "auth",
          grantToken: opened.grantToken,
          callId: opened.callId,
          epoch: 1,
          deviceId: "d1",
          seq: 1,
        });
        yield* mem.sendText({ kind: "bogus_kind", callId: opened.callId, epoch: 1, seq: 2 });
        yield* runVoiceMediaSocket(mem.socket, VALID_SESSION, calls, engine).pipe(Effect.scoped);
        expect((yield* mem.nextControl()).kind).toBe("ready");
        expect(yield* mem.nextControl()).toMatchObject({
          kind: "error",
          code: "invalid_control_frame",
          fatal: true,
        });
      }

      // 3. Replayed seq after auth.
      {
        const opened = yield* calls.open(VALID_SESSION, { deviceId: "d1", roster: [REF_A] });
        const mem = yield* makeMemorySocket();
        yield* mem.sendText({
          kind: "auth",
          grantToken: opened.grantToken,
          callId: opened.callId,
          epoch: 1,
          deviceId: "d1",
          seq: 1,
        });
        yield* mem.sendText({ kind: "heartbeat", callId: opened.callId, epoch: 1, seq: 1 });
        yield* runVoiceMediaSocket(mem.socket, VALID_SESSION, calls, engine).pipe(Effect.scoped);
        expect((yield* mem.nextControl()).kind).toBe("ready");
        expect(yield* mem.nextControl()).toMatchObject({
          kind: "error",
          code: "seq_replay",
          fatal: true,
        });
      }

      // 4. Mismatched epoch after auth.
      {
        const opened = yield* calls.open(VALID_SESSION, { deviceId: "d1", roster: [REF_A] });
        const mem = yield* makeMemorySocket();
        yield* mem.sendText({
          kind: "auth",
          grantToken: opened.grantToken,
          callId: opened.callId,
          epoch: 1,
          deviceId: "d1",
          seq: 1,
        });
        yield* mem.sendText({ kind: "heartbeat", callId: opened.callId, epoch: 99, seq: 2 });
        yield* runVoiceMediaSocket(mem.socket, VALID_SESSION, calls, engine).pipe(Effect.scoped);
        expect((yield* mem.nextControl()).kind).toBe("ready");
        expect(yield* mem.nextControl()).toMatchObject({
          kind: "error",
          code: "epoch_mismatch",
          fatal: true,
        });
      }
    }).pipe(Effect.provide(makeCallDeps())),
  );

  it.effect("rejects oversize binary uplink frames and replayed audio sequence numbers", () =>
    Effect.gen(function* () {
      const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
      const calls = yield* CallService.ProjectHubVoiceCallService;
      const engine = yield* VoiceSessionEngine.VoiceSessionEngine;
      yield* configs.upsert({ projectId: PROJ_A, enabled: true, coordinatorThreadId: THREAD_A });

      // Oversize uplink binary frame (> 2,560 B payload).
      {
        const opened = yield* calls.open(VALID_SESSION, { deviceId: "d1", roster: [REF_A] });
        const mem = yield* makeMemorySocket();
        const validHeader = encodeProjectHubVoiceBinaryFrame({
          direction: "uplink_pcm16",
          epoch: 1,
          streamId: 1,
          seq: 1,
          payload: new Uint8Array(640),
        }).subarray(0, 16);
        const oversize = new Uint8Array(16 + PROJECT_HUB_VOICE_MAX_UPLINK_AUDIO_BYTES + 2);
        oversize.set(validHeader, 0);

        yield* mem.sendText({
          kind: "auth",
          grantToken: opened.grantToken,
          callId: opened.callId,
          epoch: 1,
          deviceId: "d1",
          seq: 1,
        });
        yield* mem.sendBinary(oversize);
        yield* runVoiceMediaSocket(mem.socket, VALID_SESSION, calls, engine).pipe(Effect.scoped);
        expect((yield* mem.nextControl()).kind).toBe("ready");
        expect(yield* mem.nextControl()).toMatchObject({
          kind: "error",
          code: "audio_frame_too_large",
          fatal: true,
        });
      }

      // Replayed audio seq.
      {
        const opened = yield* calls.open(VALID_SESSION, { deviceId: "d1", roster: [REF_A] });
        const mem = yield* makeMemorySocket();
        const frame = encodeProjectHubVoiceBinaryFrame({
          direction: "uplink_pcm16",
          epoch: 1,
          streamId: 1,
          seq: 5,
          payload: new Uint8Array(640),
        });
        yield* mem.sendText({
          kind: "auth",
          grantToken: opened.grantToken,
          callId: opened.callId,
          epoch: 1,
          deviceId: "d1",
          seq: 1,
        });
        yield* mem.sendBinary(frame);
        yield* mem.sendBinary(frame);
        yield* runVoiceMediaSocket(mem.socket, VALID_SESSION, calls, engine).pipe(Effect.scoped);
        expect((yield* mem.nextControl()).kind).toBe("ready");
        let sawReplay = false;
        while (!sawReplay) {
          const ctrl = yield* mem.nextControl();
          if (ctrl.kind === "error") {
            expect(ctrl.code).toBe("seq_replay");
            sawReplay = true;
          }
        }
      }
    }).pipe(Effect.provide(makeCallDeps())),
  );

  it.effect(
    "aborts utterance and sends repeat_requested when unsent input exceeds 1s buffer cap",
    () =>
      Effect.gen(function* () {
        const blockFeed = yield* Deferred.make<void>();
        const slowEngine = VoiceSessionEngine.makeLoopbackVoiceSessionEngine({
          onFeed: () => Deferred.await(blockFeed),
        });

        yield* Effect.gen(function* () {
          const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
          const calls = yield* CallService.ProjectHubVoiceCallService;
          yield* configs.upsert({
            projectId: PROJ_A,
            enabled: true,
            coordinatorThreadId: THREAD_A,
          });

          const opened = yield* calls.open(VALID_SESSION, { deviceId: "d1", roster: [REF_A] });
          const mem = yield* makeMemorySocket();
          const socketFiber = yield* runVoiceMediaSocket(
            mem.socket,
            VALID_SESSION,
            calls,
            slowEngine,
            {
              maxUnsentInputBytes: 2_560,
            },
          ).pipe(Effect.scoped, Effect.forkChild);

          yield* mem.sendText({
            kind: "auth",
            grantToken: opened.grantToken,
            callId: opened.callId,
            epoch: 1,
            deviceId: "d1",
            seq: 1,
          });
          expect((yield* mem.nextControl()).kind).toBe("ready");

          // Send 3 frames of 1,280 B while feed is blocked -> exceeds 2,560 B cap -> repeat_requested.
          for (let seq = 1; seq <= 3; seq += 1) {
            yield* mem.sendBinary(
              encodeProjectHubVoiceBinaryFrame({
                direction: "uplink_pcm16",
                epoch: 1,
                streamId: 7,
                seq,
                payload: new Uint8Array(1_280),
              }),
            );
          }

          const repeat = yield* mem.nextControl();
          expect(repeat).toMatchObject({
            kind: "repeat_requested",
            callId: opened.callId,
            epoch: 1,
            utteranceId: 7,
            reason: "input_overflow",
          });

          yield* Deferred.succeed(blockFeed, undefined);
          yield* mem.sendText({ kind: "end", callId: opened.callId, epoch: 1, seq: 2 });
          yield* Fiber.await(socketFiber);
        }).pipe(Effect.provide(makeCallDeps({ engine: slowEngine })));
      }),
  );

  it.effect("suspends after 3 missed 10s heartbeats and terminates after 60s suspended", () =>
    Effect.gen(function* () {
      const disposed = yield* Deferred.make<void>();
      const engine = VoiceSessionEngine.makeLoopbackVoiceSessionEngine({
        onDispose: () => Deferred.succeed(disposed, undefined).pipe(Effect.asVoid),
      });

      yield* Effect.gen(function* () {
        const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
        const calls = yield* CallService.ProjectHubVoiceCallService;
        yield* configs.upsert({ projectId: PROJ_A, enabled: true, coordinatorThreadId: THREAD_A });

        const opened = yield* calls.open(VALID_SESSION, { deviceId: "d1", roster: [REF_A] });
        const mem = yield* makeMemorySocket();
        const socketFiber = yield* runVoiceMediaSocket(
          mem.socket,
          VALID_SESSION,
          calls,
          engine,
        ).pipe(Effect.scoped, Effect.forkChild);

        yield* mem.sendText({
          kind: "auth",
          grantToken: opened.grantToken,
          callId: opened.callId,
          epoch: 1,
          deviceId: "d1",
          seq: 1,
        });
        expect((yield* mem.nextControl()).kind).toBe("ready");

        // 3 misses * 10s = 30s -> suspended(network).
        yield* TestClock.adjust("30 seconds");
        expect(yield* mem.nextControl()).toMatchObject({
          kind: "event",
          event: { type: "suspended", reason: "network" },
        });

        // +60s suspended -> fatal suspended_expired and clean engine disposal.
        yield* TestClock.adjust("60 seconds");
        expect(yield* mem.nextControl()).toMatchObject({
          kind: "error",
          code: "suspended_expired",
          fatal: true,
        });
        yield* Fiber.await(socketFiber);
        expect(yield* Deferred.isDone(disposed)).toBe(true);
      }).pipe(Effect.provide(makeCallDeps({ engine })));
    }),
  );

  it.effect(
    "terminates immediately with access_revoked and disposes engine scope on session invalidation",
    () =>
      Effect.gen(function* () {
        const disposed = yield* Deferred.make<void>();
        const invalidated = yield* Deferred.make<void>();
        const engine = VoiceSessionEngine.makeLoopbackVoiceSessionEngine({
          onDispose: () => Deferred.succeed(disposed, undefined).pipe(Effect.asVoid),
        });

        yield* Effect.gen(function* () {
          const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
          const calls = yield* CallService.ProjectHubVoiceCallService;
          yield* configs.upsert({
            projectId: PROJ_A,
            enabled: true,
            coordinatorThreadId: THREAD_A,
          });

          const opened = yield* calls.open(VALID_SESSION, { deviceId: "d1", roster: [REF_A] });
          const mem = yield* makeMemorySocket();
          const socketFiber = yield* runVoiceMediaSocket(mem.socket, VALID_SESSION, calls, engine, {
            sessionInvalidated: Deferred.await(invalidated),
          }).pipe(Effect.scoped, Effect.forkChild);

          yield* mem.sendText({
            kind: "auth",
            grantToken: opened.grantToken,
            callId: opened.callId,
            epoch: 1,
            deviceId: "d1",
            seq: 1,
          });
          expect((yield* mem.nextControl()).kind).toBe("ready");

          yield* Deferred.succeed(invalidated, undefined);
          expect(yield* mem.nextControl()).toMatchObject({
            kind: "error",
            code: "access_revoked",
            fatal: true,
          });
          yield* Fiber.await(socketFiber);
          expect(yield* Deferred.isDone(disposed)).toBe(true);
        }).pipe(Effect.provide(makeCallDeps({ engine })));
      }),
  );

  it.effect("streams downlink MP3 frames and honors prioritized cancel", () =>
    Effect.gen(function* () {
      let activeSession: VoiceSessionEngine.VoiceSession | undefined;
      const baseEngine = VoiceSessionEngine.makeLoopbackVoiceSessionEngine();
      const capturingEngine = VoiceSessionEngine.VoiceSessionEngine.of({
        capabilities: baseEngine.capabilities,
        open: (grant) =>
          baseEngine.open(grant).pipe(
            Effect.tap((session) =>
              Effect.sync(() => {
                activeSession = session;
              }),
            ),
          ),
      });

      yield* Effect.gen(function* () {
        const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
        const calls = yield* CallService.ProjectHubVoiceCallService;
        yield* configs.upsert({ projectId: PROJ_A, enabled: true, coordinatorThreadId: THREAD_A });

        const opened = yield* calls.open(VALID_SESSION, { deviceId: "d1", roster: [REF_A] });
        const mem = yield* makeMemorySocket();
        const socketFiber = yield* runVoiceMediaSocket(
          mem.socket,
          VALID_SESSION,
          calls,
          capturingEngine,
        ).pipe(Effect.scoped, Effect.forkChild);

        yield* mem.sendText({
          kind: "auth",
          grantToken: opened.grantToken,
          callId: opened.callId,
          epoch: 1,
          deviceId: "d1",
          seq: 1,
        });
        expect((yield* mem.nextControl()).kind).toBe("ready");

        const holdSecondClause = yield* Deferred.make<void>();
        yield* activeSession!.say({
          turnId: "turn-dl-1",
          speaker: REF_A,
          generation: 1,
          textStream: Stream.concat(
            Stream.succeed("Hello team."),
            Stream.fromEffect(Deferred.await(holdSecondClause).pipe(Effect.as("Second clause."))),
          ),
        });

        let sawAudioFrame = false;
        while (!sawAudioFrame) {
          const item = yield* mem.nextOutgoing();
          if (item instanceof Uint8Array) {
            const decoded = decodeProjectHubVoiceBinaryFrame(item, "downlink_mp3");
            expect(decoded.ok).toBe(true);
            if (decoded.ok) {
              expect(decoded.frame.epoch).toBe(1);
              expect(decoded.frame.streamId).toBe(1);
            }
            sawAudioFrame = true;
          }
        }

        // Send prioritized cancel for generation 1 while second clause is still blocked.
        yield* mem.sendText({
          kind: "cancel",
          callId: opened.callId,
          epoch: 1,
          seq: 2,
          generation: 1,
          playedMs: 90,
        });

        let sawInterrupted = false;
        while (!sawInterrupted) {
          const item = yield* mem.nextOutgoing();
          if (typeof item === "string") {
            const ctrl = decodeServerFrame(item);
            if (
              ctrl.kind === "event" &&
              ctrl.event.type === "turn.ended" &&
              ctrl.event.reason === "interrupted"
            ) {
              sawInterrupted = true;
            }
          }
        }
        yield* Deferred.succeed(holdSecondClause, undefined);

        yield* mem.sendText({ kind: "end", callId: opened.callId, epoch: 1, seq: 3 });
        yield* Fiber.await(socketFiber);
      }).pipe(Effect.provide(makeCallDeps({ engine: capturingEngine })));
    }),
  );
});
