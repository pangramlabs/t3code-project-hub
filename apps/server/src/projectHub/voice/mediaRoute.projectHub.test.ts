import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PROJECT_HUB_VOICE_MAX_CONTROL_BYTES,
  PROJECT_HUB_VOICE_MAX_UPLINK_AUDIO_BYTES,
  PROJECT_HUB_VOICE_MEDIA_PATH,
  ProjectHubVoiceServerControlFrame,
  decodeProjectHubVoiceBinaryFrame,
  encodeProjectHubVoiceBinaryFrame,
  type ProjectHubVoiceHubRef,
} from "@t3tools/contracts/projectHub";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import { describe, expect } from "vite-plus/test";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ProjectHubConfigService from "../ProjectHubConfigService.ts";
import * as ProjectHubDb from "../ProjectHubDb.ts";
import * as CallService from "./CallService.ts";
import * as FloorController from "./FloorController.ts";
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
    const incoming = yield* Queue.unbounded<string | Uint8Array, Cause.Done>();
    const outgoing = yield* Queue.unbounded<string | Uint8Array | Socket.CloseEvent>();

    const socket = Socket.make({
      reader: Effect.succeed({
        pull: Queue.take(incoming).pipe(
          Effect.map((item) => [item] as const),
          Effect.mapError(
            () =>
              // oxlint-disable-next-line t3code/require-error-cause -- synthetic Queue.Done maps to WebSocket close 1006 in memory socket test
              new Socket.SocketError({
                reason: new Socket.SocketCloseError({ code: 1006 }),
              }),
          ),
        ),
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
    const closeIncomingEof = () => Queue.end(incoming);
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
      closeIncomingEof,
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

  it.effect("returns only a call continuation and never a general media ticket", () =>
    Effect.gen(function* () {
      const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
      const calls = yield* CallService.ProjectHubVoiceCallService;
      const engine = yield* VoiceSessionEngine.VoiceSessionEngine;
      yield* configs.upsert({ projectId: PROJ_A, enabled: true, coordinatorThreadId: THREAD_A });
      const session = { ...VALID_SESSION, proofKeyThumbprint: "phone-key" };
      for (const nativeReconnect of [false, true]) {
        const opened = yield* calls.open(session, { deviceId: "phone", roster: [REF_A] });
        const mem = yield* makeMemorySocket();
        const scope = { callId: opened.callId, epoch: opened.epoch };
        yield* mem.sendText({
          ...scope,
          kind: "auth",
          nativeReconnect,
          deviceId: "phone",
          grantToken: opened.grantToken,
          seq: 1,
        });
        yield* mem.sendText({ ...scope, kind: "end", seq: 2 });
        yield* runVoiceMediaSocket(mem.socket, session, calls, engine, {}).pipe(Effect.scoped);
        const ready = yield* mem.nextControl();
        if (ready.kind !== "ready") throw new Error("Expected ready");
        expect(ready).not.toHaveProperty("mediaTicket");
        expect(Boolean(ready.reconnectGrant)).toBe(nativeReconnect);
      }
    }).pipe(Effect.provide(makeCallDeps())),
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

  it.effect("keeps the next utterance intact when the previous transcription fails", () =>
    Effect.gen(function* () {
      const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
      const calls = yield* CallService.ProjectHubVoiceCallService;
      const engine = yield* VoiceSessionEngine.VoiceSessionEngine;
      const fail = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const cue = yield* Deferred.make<void>();
      const received = yield* Queue.unbounded<number>();
      yield* configs.upsert({ projectId: PROJ_A, enabled: true, coordinatorThreadId: THREAD_A });
      const grant = yield* calls.open(VALID_SESSION, { deviceId: "d1", roster: [REF_A] });
      const mem = yield* makeMemorySocket();
      yield* runVoiceMediaSocket(mem.socket, VALID_SESSION, calls, {
        ...engine,
        open: (input) =>
          engine.open(input).pipe(
            Effect.map((session) => ({
              ...session,
              events: Stream.fromEffect(
                Deferred.await(fail).pipe(
                  Effect.as({
                    type: "capture",
                    state: "listening",
                    fallbackReason: "metering",
                    interruptedUtteranceId: 1,
                  } as const),
                ),
              ),
              feed: (frame) =>
                frame.utteranceId === 1
                  ? Deferred.await(release)
                  : Queue.offer(received, frame.seq).pipe(Effect.asVoid),
              say: () => Deferred.succeed(cue, undefined).pipe(Effect.asVoid),
            })),
          ),
      }).pipe(Effect.scoped, Effect.forkChild);
      const envelope = { callId: grant.callId, epoch: 1 };
      yield* mem.sendText({
        ...envelope,
        kind: "auth",
        grantToken: grant.grantToken,
        deviceId: "d1",
        seq: 1,
      });
      expect((yield* mem.nextControl()).kind).toBe("ready");
      const send = (seq: number) =>
        mem.sendBinary(
          encodeProjectHubVoiceBinaryFrame({
            direction: "uplink_pcm16",
            epoch: 1,
            streamId: seq === 1 ? 1 : 2,
            seq,
            payload: new Uint8Array(640),
          }),
        );
      yield* send(1);
      yield* send(2);
      yield* mem.sendText({ ...envelope, kind: "heartbeat", seq: 2 });
      expect((yield* mem.nextControl()).kind).toBe("heartbeat.ack");
      yield* Deferred.succeed(fail, undefined);
      yield* Deferred.await(cue);
      yield* Deferred.succeed(release, undefined);
      yield* send(3);
      expect(yield* Queue.take(received)).toBe(2);
      expect(yield* Queue.take(received)).toBe(3);
    }).pipe(Effect.provide(makeCallDeps())),
  );

  it.effect("leaves Standup barge-in unpositioned until client feedback", () =>
    Effect.gen(function* () {
      const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
      const calls = yield* CallService.ProjectHubVoiceCallService;
      const engine = yield* VoiceSessionEngine.VoiceSessionEngine;
      const positions = yield* Queue.unbounded<number | undefined>();
      const roster = [
        REF_A,
        {
          ...REF_A,
          projectId: ProjectId.make("proj-b"),
          coordinatorThreadId: ThreadId.make("thread-b"),
        },
      ];
      for (const ref of roster)
        yield* configs.upsert({
          projectId: ref.projectId,
          enabled: true,
          coordinatorThreadId: ref.coordinatorThreadId,
        });
      const grant = yield* calls.open(VALID_SESSION, { deviceId: "d1", roster });
      const mem = yield* makeMemorySocket();
      yield* runVoiceMediaSocket(mem.socket, VALID_SESSION, calls, {
        ...engine,
        open: (input) =>
          engine.open(input).pipe(
            Effect.map((session) => ({
              ...session,
              say: ({ turnId, generation, speaker }) =>
                session.say({ turnId, generation, speaker, textStream: Stream.never }),
              feed: () => Effect.void,
              cancel: (_, playedMs) => Queue.offer(positions, playedMs).pipe(Effect.asVoid),
            })),
          ),
      }).pipe(Effect.scoped, Effect.forkChild);
      const envelope = { callId: grant.callId, epoch: 1 };
      yield* mem.sendText({
        ...envelope,
        kind: "auth",
        grantToken: grant.grantToken,
        deviceId: "d1",
        seq: 1,
      });
      expect((yield* mem.nextControl()).kind).toBe("ready");
      yield* mem.sendText({ ...envelope, kind: "repeat", seq: 2 });
      expect(yield* mem.nextControl()).toMatchObject({
        event: { type: "turn.started", generation: 1 },
      });
      yield* mem.sendBinary(
        encodeProjectHubVoiceBinaryFrame({
          direction: "uplink_pcm16",
          epoch: 1,
          streamId: 1,
          seq: 1,
          payload: new Uint8Array(640),
        }),
      );
      expect(yield* Queue.take(positions)).toBeUndefined();
      yield* mem.sendText({ ...envelope, kind: "cancel", seq: 3, generation: 1, playedMs: 87 });
      expect(yield* Queue.take(positions)).toBe(87);
    }).pipe(Effect.provide(makeCallDeps())),
  );

  it.effect("asks for a repeat in the trusted voice after interrupted capture", () =>
    Effect.gen(function* () {
      const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
      const calls = yield* CallService.ProjectHubVoiceCallService;
      const engine = yield* VoiceSessionEngine.VoiceSessionEngine;
      const cue = yield* Deferred.make<VoiceSessionEngine.VoiceSayRequest>();
      yield* configs.upsert({ projectId: PROJ_A, enabled: true, coordinatorThreadId: THREAD_A });
      const grant = yield* calls.open(VALID_SESSION, { deviceId: "d1", roster: [REF_A] });
      const mem = yield* makeMemorySocket();
      yield* runVoiceMediaSocket(mem.socket, VALID_SESSION, calls, {
        ...engine,
        open: (grantInput) =>
          engine.open(grantInput).pipe(
            Effect.map((session) => ({
              ...session,
              events: Stream.concat(
                Stream.make({
                  type: "capture",
                  state: "listening",
                  fallbackReason: "capture-limit",
                  interruptedUtteranceId: 1,
                } as const),
                session.events,
              ),
              say: (request) => Deferred.succeed(cue, request).pipe(Effect.asVoid),
            })),
          ),
      }).pipe(Effect.scoped, Effect.forkChild);
      yield* mem.sendText({
        kind: "auth",
        grantToken: grant.grantToken,
        callId: grant.callId,
        epoch: 1,
        deviceId: "d1",
        seq: 1,
      });
      const request = yield* Deferred.await(cue);
      expect(request.trusted).toBe(true);
      expect(Array.from(yield* Stream.runCollect(request.textStream))).toEqual([
        "Please repeat that request.",
      ]);
    }).pipe(Effect.provide(makeCallDeps())),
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

  it.live(
    "completes real DPoP RPC-to-media ticket flow when EnvironmentAuth omits jkt on media tickets",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const serverConfigLayer = Layer.effect(
          ServerConfig.ServerConfig,
          Effect.map(ServerConfig.ServerConfig, (config) => ({
            ...config,
            desktopBootstrapToken: "voice-dpop-bootstrap",
          })),
        ).pipe(Layer.provide(ServerConfig.layerTest(dir, { prefix: "voice-dpop-media-" })));

        const authLayer = EnvironmentAuth.layer.pipe(
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provide(ServerSecretStore.layer),
          Layer.provideMerge(ServerEnvironment.layerIdentity),
          Layer.provide(serverConfigLayer),
        );
        const envLayer = Layer.unwrap(
          Effect.gen(function* () {
            const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
            const envId = yield* identity.getEnvironmentId;
            return Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(envId),
              registerProjectHubVoice: Effect.void,
            });
          }),
        );
        const depsLayer = CallService.layer.pipe(
          Layer.provideMerge(
            ProjectHubConfigService.layer.pipe(Layer.provideMerge(ProjectHubDb.layerMemory(dir))),
          ),
          Layer.provideMerge(VoiceSessionEngine.layerLoopback()),
          Layer.provideMerge(envLayer),
          Layer.provideMerge(authLayer),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const env = yield* ServerEnvironment.ServerEnvironment;
          const envId = yield* env.getEnvironmentId;
          const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
          const sessions = yield* SessionStore.SessionStore;
          const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
          const calls = yield* CallService.ProjectHubVoiceCallService;

          const hubRef: ProjectHubVoiceHubRef = {
            environmentId: envId,
            projectId: PROJ_A,
            coordinatorThreadId: THREAD_A,
          };
          yield* configs.upsert({
            projectId: PROJ_A,
            enabled: true,
            coordinatorThreadId: THREAD_A,
          });

          // Real DPoP session (carries proofKeyThumbprint on RPC).
          const exchanged = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
            "voice-dpop-bootstrap",
            [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
            { deviceType: "desktop" },
            { proofKeyThumbprint: "real-dpop-jkt-123" },
          );
          const dpopRpcSession = yield* sessions.verify(exchanged.access_token);
          expect(dpopRpcSession.proofKeyThumbprint).toBe("real-dpop-jkt-123");

          // Open voice call over RPC with the DPoP session.
          const opened = yield* calls.open(dpopRpcSession, {
            deviceId: "dev-dpop",
            roster: [hubRef],
          });

          // Issue real "media" ticket via EnvironmentAuth (which intentionally omits jkt).
          const mediaTicket = yield* serverAuth.issueWebSocketTicket(dpopRpcSession, {
            use: "media",
          });

          yield* Layer.build(
            HttpRouter.serve(projectHubVoiceMediaRouteLayer, {
              disableLogger: true,
              disableListenLog: true,
            }),
          );
          const server = yield* HttpServer.HttpServer;
          const address = server.address as NetAddress.InetAddress;
          const host = address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1";
          const wsUrl = `ws://${host}:${address.port}${PROJECT_HUB_VOICE_MEDIA_PATH}?wsTicket=${encodeURIComponent(Redacted.value(mediaTicket.ticket))}`;

          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                const ws = new WebSocket(wsUrl);
                ws.addEventListener("open", () => {
                  ws.send(
                    JSON.stringify({
                      kind: "auth",
                      grantToken: opened.grantToken,
                      callId: opened.callId,
                      epoch: opened.epoch,
                      deviceId: "dev-dpop",
                      seq: 1,
                    }),
                  );
                });
                ws.addEventListener("message", ({ data }) => {
                  try {
                    if (typeof data !== "string") return;
                    const frame = decodeServerFrame(data);
                    if (frame.kind === "ready") {
                      ws.send(
                        JSON.stringify({
                          kind: "end",
                          callId: opened.callId,
                          epoch: opened.epoch,
                          seq: 2,
                        }),
                      );
                    } else if (frame.kind === "error") {
                      reject(new Error(`Unexpected media error: ${frame.code}: ${frame.message}`));
                    }
                  } catch (err) {
                    reject(err);
                  }
                });
                ws.addEventListener("close", (event) => {
                  try {
                    expect(event.code).toBe(1000);
                    resolve();
                  } catch (err) {
                    reject(err);
                  }
                });
                ws.addEventListener("error", () => reject(new Error("WebSocket error")));
              }),
          );
        }).pipe(
          Effect.provide(
            depsLayer.pipe(
              Layer.provideMerge(Layer.mergeAll(NodeHttpServer.layerTest, FetchHttpClient.layer)),
            ),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("returns 503 on /ws/project-hub/voice when VoiceSessionEngine is not installed", () =>
    Effect.gen(function* () {
      const authLayer = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        authenticateWebSocketUpgrade: () => Effect.succeed(VALID_SESSION),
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
      const http = yield* HttpClient.HttpClient;
      const res = yield* http.get(`http://${host}:${address.port}${PROJECT_HUB_VOICE_MEDIA_PATH}`);
      expect(res.status).toBe(503);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, FetchHttpClient.layer)),
    ),
  );

  it.effect(
    "suspends call for 60s on unexpected transport EOF so client can reconnect, and expires after 60s",
    () =>
      Effect.gen(function* () {
        let disposeCount = 0;
        const engine = VoiceSessionEngine.makeLoopbackVoiceSessionEngine({
          onDispose: () =>
            Effect.sync(() => {
              disposeCount += 1;
            }),
        });

        yield* Effect.gen(function* () {
          const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
          const calls = yield* CallService.ProjectHubVoiceCallService;
          yield* configs.upsert({
            projectId: PROJ_A,
            enabled: true,
            coordinatorThreadId: THREAD_A,
          });

          // Epoch 1 connects and then drops with unexpected transport EOF (no "end" frame).
          const opened1 = yield* calls.open(VALID_SESSION, { deviceId: "d1", roster: [REF_A] });
          const mem1 = yield* makeMemorySocket();
          const fiber1 = yield* runVoiceMediaSocket(mem1.socket, VALID_SESSION, calls, engine).pipe(
            Effect.scoped,
            Effect.forkChild,
          );
          yield* mem1.sendText({
            kind: "auth",
            grantToken: opened1.grantToken,
            callId: opened1.callId,
            epoch: 1,
            deviceId: "d1",
            seq: 1,
          });
          expect((yield* mem1.nextControl()).kind).toBe("ready");

          // Drop transport via EOF without sending "end".
          yield* mem1.closeIncomingEof();
          yield* Fiber.await(fiber1);
          expect(disposeCount).toBe(1);

          // Within the 60s suspension window, client can reopen the same callId at epoch 2.
          yield* TestClock.adjust("30 seconds");
          const opened2 = yield* calls.open(VALID_SESSION, {
            callId: opened1.callId,
            deviceId: "d1",
            roster: [REF_A],
          });
          expect(opened2.epoch).toBe(2);

          const mem2 = yield* makeMemorySocket();
          const fiber2 = yield* runVoiceMediaSocket(mem2.socket, VALID_SESSION, calls, engine).pipe(
            Effect.scoped,
            Effect.forkChild,
          );
          yield* mem2.sendText({
            kind: "auth",
            grantToken: opened2.grantToken,
            callId: opened2.callId,
            epoch: 2,
            deviceId: "d1",
            seq: 1,
          });
          expect((yield* mem2.nextControl()).kind).toBe("ready");

          // Disconnect epoch 2 via EOF and let the 60s window expire.
          yield* mem2.closeIncomingEof();
          yield* Fiber.await(fiber2);
          expect(disposeCount).toBe(2);

          yield* TestClock.adjust("61 seconds");
          const reopenAfterExpiry = yield* calls
            .open(VALID_SESSION, { callId: opened1.callId, deviceId: "d1", roster: [REF_A] })
            .pipe(Effect.result);
          expect(reopenAfterExpiry._tag).toBe("Failure");
          if (reopenAfterExpiry._tag === "Failure") {
            expect(reopenAfterExpiry.failure._tag).toBe("ProjectHubNotFoundError");
          }
          expect(yield* calls.getStats).toEqual({ activeCalls: 0, pendingGrants: 0 });
        }).pipe(Effect.provide(makeCallDeps({ engine })));
      }),
  );

  it.effect(
    "discards queued and in-flight partial speech on overflow and caps 0-byte utterance.end markers",
    () =>
      Effect.gen(function* () {
        const blockFeed = yield* Deferred.make<void>();
        const feedEntered = yield* Deferred.make<void>();
        let feedCalls = 0;
        const slowEngine = VoiceSessionEngine.makeLoopbackVoiceSessionEngine({
          onFeed: () =>
            Effect.sync(() => {
              feedCalls += 1;
            }).pipe(
              Effect.andThen(Deferred.succeed(feedEntered, undefined)),
              Effect.andThen(Deferred.await(blockFeed)),
            ),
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
              maxUnsentInputBytes: 32_000,
              maxUnsentInputFrames: 2,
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

          // Frame 1 enters slow feed; wait until it is actively blocked inside onFeed.
          yield* mem.sendBinary(
            encodeProjectHubVoiceBinaryFrame({
              direction: "uplink_pcm16",
              epoch: 1,
              streamId: 5,
              seq: 1,
              payload: new Uint8Array(640),
            }),
          );
          yield* Deferred.await(feedEntered);

          // Queue 2 frames (hitting maxUnsentInputFrames = 2), then overflow with 0-byte utterance.end!
          yield* mem.sendBinary(
            encodeProjectHubVoiceBinaryFrame({
              direction: "uplink_pcm16",
              epoch: 1,
              streamId: 5,
              seq: 2,
              payload: new Uint8Array(640),
            }),
          );
          yield* mem.sendBinary(
            encodeProjectHubVoiceBinaryFrame({
              direction: "uplink_pcm16",
              epoch: 1,
              streamId: 5,
              seq: 3,
              payload: new Uint8Array(640),
            }),
          );
          yield* mem.sendText({
            kind: "utterance.end",
            callId: opened.callId,
            epoch: 1,
            seq: 2,
            utteranceId: 5,
          });

          const repeat = yield* mem.nextControl();
          expect(repeat).toMatchObject({
            kind: "repeat_requested",
            utteranceId: 5,
            reason: "input_overflow",
          });

          // Release the blocked in-flight feed; queued frames and partial speech must produce ZERO heard events.
          yield* Deferred.succeed(blockFeed, undefined);
          yield* mem.sendText({ kind: "heartbeat", callId: opened.callId, epoch: 1, seq: 3 });

          const postControls: Array<ProjectHubVoiceServerControlFrame> = [];
          while (true) {
            const ctrl = yield* mem.nextControl();
            postControls.push(ctrl);
            if (ctrl.kind === "heartbeat.ack") break;
          }
          expect(postControls.some((c) => c.kind === "event" && c.event.type === "heard")).toBe(
            false,
          );
          expect(feedCalls).toBe(1);

          yield* mem.sendText({ kind: "end", callId: opened.callId, epoch: 1, seq: 4 });
          yield* Fiber.await(socketFiber);
        }).pipe(Effect.provide(makeCallDeps({ engine: slowEngine })));
      }),
  );

  it.effect("gates turn.ended(done) on client playout.drained over media WS", () =>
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

        yield* activeSession!.say({
          turnId: "turn-drain-1",
          speaker: REF_A,
          generation: 1,
          textStream: Stream.succeed("All checks passed."),
        });

        // Receive binary audio frame; verify turn.ended has NOT been emitted yet.
        const seenEvents: Array<ProjectHubVoiceServerControlFrame> = [];
        while (true) {
          const item = yield* mem.nextOutgoing();
          if (item instanceof Uint8Array) break;
          if (typeof item === "string") seenEvents.push(decodeServerFrame(item));
        }
        yield* mem.sendText({ kind: "heartbeat", callId: opened.callId, epoch: 1, seq: 2 });
        while (true) {
          const ctrl = yield* mem.nextControl();
          seenEvents.push(ctrl);
          if (ctrl.kind === "heartbeat.ack") break;
        }
        expect(seenEvents.some((c) => c.kind === "event" && c.event.type === "turn.ended")).toBe(
          false,
        );

        // Sending playout.drained releases turn.ended("done").
        yield* mem.sendText({
          kind: "playout.drained",
          callId: opened.callId,
          epoch: 1,
          seq: 3,
          turnId: "turn-drain-1",
          generation: 1,
        });
        const ended = yield* mem.nextControl();
        expect(ended).toMatchObject({
          kind: "event",
          event: {
            type: "turn.ended",
            turnId: "turn-drain-1",
            generation: 1,
            reason: "done",
          },
        });

        yield* mem.sendText({ kind: "end", callId: opened.callId, epoch: 1, seq: 4 });
        yield* Fiber.await(socketFiber);
      }).pipe(Effect.provide(makeCallDeps({ engine: capturingEngine })));
    }),
  );

  it.effect(
    "advances server cancelledGeneration on engine-originated turn.ended(interrupted) to drop late audio",
    () =>
      Effect.gen(function* () {
        const eventsQueue =
          yield* Queue.unbounded<
            import("@t3tools/contracts/projectHub").ProjectHubVoiceCallEventBody
          >();
        const audioQueue = yield* Queue.unbounded<VoiceSessionEngine.VoiceDownlinkAudioChunk>();
        const customEngine = VoiceSessionEngine.VoiceSessionEngine.of({
          capabilities: { nativeTurnDetection: true, nativeBargeIn: true, voices: "single" },
          open: () =>
            Effect.succeed({
              capabilities: { nativeTurnDetection: true, nativeBargeIn: true, voices: "single" },
              events: Stream.fromQueue(eventsQueue),
              audio: Stream.fromQueue(audioQueue),
              feed: () => Effect.void,
              abortUtterance: () => Effect.void,
              say: () => Effect.void,
              cancel: () => Effect.void,
              playoutDrained: () => Effect.void,
              mute: () => Effect.void,
            }),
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
            customEngine,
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

          // Engine originates turn.started + turn.ended("interrupted") for generation 1.
          yield* Queue.offer(eventsQueue, {
            type: "turn.started",
            turnId: "turn-barge-srv",
            generation: 1,
            speaker: REF_A,
          });
          yield* Queue.offer(eventsQueue, {
            type: "turn.ended",
            turnId: "turn-barge-srv",
            generation: 1,
            reason: "interrupted",
          });
          expect(yield* mem.nextControl()).toMatchObject({
            kind: "event",
            event: { type: "turn.started", generation: 1 },
          });
          expect(yield* mem.nextControl()).toMatchObject({
            kind: "event",
            event: { type: "turn.ended", generation: 1, reason: "interrupted" },
          });

          // Late generation 1 audio chunk must be dropped; generation 2 audio chunk passes through.
          yield* Queue.offer(audioQueue, {
            epoch: 1,
            turnId: "turn-barge-srv",
            generation: 1,
            seq: 1,
            audio: new Uint8Array([1, 2, 3, 4]),
          });
          yield* Queue.offer(audioQueue, {
            epoch: 1,
            turnId: "turn-next",
            generation: 2,
            seq: 2,
            audio: new Uint8Array([5, 6, 7, 8]),
          });

          const firstBinary = yield* mem.nextOutgoing();
          expect(firstBinary).toBeInstanceOf(Uint8Array);
          const decoded = decodeProjectHubVoiceBinaryFrame(
            firstBinary as Uint8Array,
            "downlink_mp3",
          );
          expect(decoded.ok).toBe(true);
          if (decoded.ok) {
            expect(decoded.frame.streamId).toBe(2);
            expect(decoded.frame.seq).toBe(2);
          }

          yield* mem.sendText({ kind: "end", callId: opened.callId, epoch: 1, seq: 2 });
          yield* Fiber.await(socketFiber);
        }).pipe(Effect.provide(makeCallDeps({ engine: customEngine })));
      }),
  );

  it.effect(
    "assigns suspended a strictly higher seq than turn.ended(interrupted) emitted during async heartbeat cancellation",
    () =>
      Effect.gen(function* () {
        const eventsQueue =
          yield* Queue.unbounded<
            import("@t3tools/contracts/projectHub").ProjectHubVoiceCallEventBody
          >();
        const audioQueue = yield* Queue.unbounded<VoiceSessionEngine.VoiceDownlinkAudioChunk>();
        const releaseCancel = yield* Deferred.make<void>();
        const cancelStarted = yield* Deferred.make<void>();

        const customEngine = VoiceSessionEngine.VoiceSessionEngine.of({
          capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
          open: () =>
            Effect.succeed({
              capabilities: {
                nativeTurnDetection: false,
                nativeBargeIn: false,
                voices: "per-speaker",
              },
              events: Stream.fromQueue(eventsQueue),
              audio: Stream.fromQueue(audioQueue),
              feed: () => Effect.void,
              abortUtterance: () => Effect.void,
              say: () => Effect.void,
              cancel: (generation) =>
                Queue.offer(eventsQueue, {
                  type: "turn.ended",
                  turnId: "turn-hb-suspend",
                  generation,
                  reason: "interrupted",
                }).pipe(
                  Effect.andThen(Deferred.succeed(cancelStarted, undefined)),
                  Effect.andThen(Deferred.await(releaseCancel)),
                  Effect.asVoid,
                ),
              playoutDrained: () => Effect.void,
              mute: () => Effect.void,
            }),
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
            customEngine,
          ).pipe(Effect.scoped, Effect.forkChild);

          yield* mem.sendText({
            kind: "auth",
            grantToken: opened.grantToken,
            callId: opened.callId,
            epoch: 1,
            deviceId: "d1",
            seq: 1,
          });
          const ready = yield* mem.nextControl();
          expect(ready.kind).toBe("ready");

          // Enter an active speaking turn so heartbeat suspension cancels output.
          yield* Queue.offer(eventsQueue, {
            type: "turn.started",
            turnId: "turn-hb-suspend",
            generation: 1,
            speaker: REF_A,
          });
          const started = yield* mem.nextControl();
          expect(started).toMatchObject({
            kind: "event",
            event: { type: "turn.started", generation: 1 },
          });

          // Trigger 3 missed heartbeats -> heartbeat loop suspends and invokes async cancel.
          yield* TestClock.adjust("30 seconds");
          yield* Deferred.await(cancelStarted);

          // turn.ended(interrupted) arrives while async cancel is still completing.
          const interrupted = yield* mem.nextControl();
          expect(interrupted).toMatchObject({
            kind: "event",
            event: {
              type: "turn.ended",
              turnId: "turn-hb-suspend",
              generation: 1,
              reason: "interrupted",
            },
          });

          yield* Deferred.succeed(releaseCancel, undefined);

          // suspended MUST arrive AFTER cancellation completes with a strictly higher seq.
          const suspended = yield* mem.nextControl();
          expect(suspended).toMatchObject({
            kind: "event",
            event: { type: "suspended", reason: "network" },
          });
          if (interrupted.kind === "event" && suspended.kind === "event") {
            expect(suspended.event.seq).toBeGreaterThan(interrupted.event.seq);
          }

          yield* mem.sendText({ kind: "end", callId: opened.callId, epoch: 1, seq: 2 });
          yield* Fiber.await(socketFiber);
        }).pipe(Effect.provide(makeCallDeps({ engine: customEngine })));
      }),
  );

  it.effect(
    "advances repeat history strictly on confirmed playout (preserving last heard clause across synth failure and cancel with playedMs=0) and orders turn.audio_end after clause audio",
    () =>
      Effect.gen(function* () {
        let synthAttempt = 0;
        const speechService = {
          status: Effect.succeed({
            supported: true as const,
            state: "ready" as const,
            modelId: "whisper-tiny",
            model: "Whisper Tiny",
            size: 100,
            supportsStreaming: true,
            supportsTranslation: false,
            acceleration: "cpu" as const,
            benchmarkTier: "cpu" as const,
            modelUnloadTimeout: "min_15" as const,
            gpuDevices: [],
          }),
          startStream: () =>
            Effect.succeed({
              feed: () => Effect.succeed({ revision: 1, text: null }),
              finish: Effect.succeed("What is the status?"),
            }),
        } as unknown as import("../../speech/SpeechService.ts").SpeechService["Service"];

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
                install: { state: "installed" as const, size: 100 },
              },
            ],
          }),
          stream: (request: { readonly text: string }) => {
            synthAttempt += 1;
            if (synthAttempt === 1) {
              return Stream.fail(new Error("synth boom"));
            }
            return Stream.succeed(new TextEncoder().encode(`mp3:${request.text}`));
          },
        } as unknown as import("../../speech/LocalSpeechSynthesis.ts").LocalSpeechSynthesis["Service"];

        const { makeServerSpeechEngine } = yield* Effect.promise(
          () => import("./ServerSpeechEngine.ts"),
        );
        const engine = makeServerSpeechEngine({ speechService, localSynthesis });

        let statusCount = 0;
        const readHubStatus = () =>
          Effect.sync(() => {
            statusCount += 1;
            return {
              hubName: `Alpha ${statusCount}`,
              asOfIso: "2026-12-14T02:15:00.000Z",
              inProgressCount: 0,
              inProgressTitles: [],
              readyCount: 0,
              readyTitles: [],
              unreadOutboxCount: 0,
            };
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
            readHubStatus,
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

          // Turn 1: synthesis fails on clause 1 -> repeat MUST NOT replay unheard text!
          yield* mem.sendBinary(
            encodeProjectHubVoiceBinaryFrame({
              direction: "uplink_pcm16",
              epoch: 1,
              streamId: 1,
              seq: 1,
              payload: new Uint8Array(640),
            }),
          );
          yield* mem.sendText({
            kind: "utterance.end",
            callId: opened.callId,
            epoch: 1,
            seq: 2,
            utteranceId: 1,
          });
          while (true) {
            const ctrl = yield* mem.nextControl();
            if (ctrl.kind === "event" && ctrl.event.type === "turn.ended") {
              expect(ctrl.event.reason).toBe("failed");
              break;
            }
          }

          // Ask for repeat -> should say "There is nothing to repeat yet." (NOT Alpha 1!).
          yield* mem.sendText({ kind: "repeat", callId: opened.callId, epoch: 1, seq: 3 });
          const repeatWireOrder: Array<string> = [];
          let repeatText = "";
          while (true) {
            const item = yield* mem.nextOutgoing();
            if (item instanceof Uint8Array) {
              repeatWireOrder.push("binary");
            } else if (typeof item === "string") {
              const ctrl = decodeServerFrame(item);
              if (ctrl.kind === "event" && ctrl.event.type === "turn.text") {
                repeatWireOrder.push("turn.text");
                repeatText = ctrl.event.text;
              } else if (ctrl.kind === "event" && ctrl.event.type === "turn.audio_end") {
                repeatWireOrder.push("turn.audio_end");
                expect(ctrl.event.clauseSeq).toBe(1);
                break;
              }
            }
          }
          expect(repeatText).toBe("There is nothing to repeat yet.");
          // Binary chunk MUST arrive strictly before turn.audio_end!
          expect(repeatWireOrder).toEqual(["turn.text", "binary", "turn.audio_end"]);

          // Confirm playout drained for generation 2 -> now "There is nothing to repeat yet." IS heard.
          yield* mem.sendText({
            kind: "playout.drained",
            callId: opened.callId,
            epoch: 1,
            seq: 4,
            turnId: "turn-2",
            generation: 2,
            clauseSeq: 1,
          });
          while (true) {
            const ctrl = yield* mem.nextControl();
            if (
              ctrl.kind === "event" &&
              ctrl.event.type === "turn.ended" &&
              ctrl.event.generation === 2
            ) {
              expect(ctrl.event.reason).toBe("done");
              break;
            }
          }

          // Turn 3 (Alpha 2): deliver clause 1 audio, then cancel with playedMs = 0 -> must preserve previous heard clause!
          yield* mem.sendBinary(
            encodeProjectHubVoiceBinaryFrame({
              direction: "uplink_pcm16",
              epoch: 1,
              streamId: 2,
              seq: 2,
              payload: new Uint8Array(640),
            }),
          );
          yield* mem.sendText({
            kind: "utterance.end",
            callId: opened.callId,
            epoch: 1,
            seq: 5,
            utteranceId: 2,
          });
          let turn3Gen = 0;
          while (true) {
            const ctrl = yield* mem.nextControl();
            if (ctrl.kind === "event" && ctrl.event.type === "turn.audio_end") {
              turn3Gen = ctrl.event.generation;
              break;
            }
          }
          yield* mem.sendText({
            kind: "cancel",
            callId: opened.callId,
            epoch: 1,
            seq: 6,
            generation: turn3Gen,
            playedMs: 0,
          });
          while (true) {
            const ctrl = yield* mem.nextControl();
            if (
              ctrl.kind === "event" &&
              ctrl.event.type === "turn.ended" &&
              ctrl.event.generation === turn3Gen
            ) {
              expect(ctrl.event.reason).toBe("interrupted");
              break;
            }
          }

          // Repeat after playedMs=0 cancel MUST replay previous heard clause, NOT Alpha 2!
          yield* mem.sendText({ kind: "repeat", callId: opened.callId, epoch: 1, seq: 7 });
          let repeatedAfterZeroMs = "";
          let repeatGen = 0;
          while (true) {
            const ctrl = yield* mem.nextControl();
            if (ctrl.kind === "event" && ctrl.event.type === "turn.text") {
              repeatedAfterZeroMs = ctrl.event.text;
              repeatGen = ctrl.event.generation;
              break;
            }
          }
          expect(repeatedAfterZeroMs).toBe("There is nothing to repeat yet.");
          expect(repeatedAfterZeroMs).not.toContain("Alpha 2");

          // Turn 5 (Alpha 3): cancel with playedMs > 0 after audio_end -> DOES advance repeat history!
          yield* mem.sendText({
            kind: "cancel",
            callId: opened.callId,
            epoch: 1,
            seq: 8,
            generation: repeatGen,
            playedMs: 0,
          });
          yield* mem.sendBinary(
            encodeProjectHubVoiceBinaryFrame({
              direction: "uplink_pcm16",
              epoch: 1,
              streamId: 3,
              seq: 3,
              payload: new Uint8Array(640),
            }),
          );
          yield* mem.sendText({
            kind: "utterance.end",
            callId: opened.callId,
            epoch: 1,
            seq: 9,
            utteranceId: 3,
          });
          let turn5Gen = 0;
          while (true) {
            const ctrl = yield* mem.nextControl();
            if (
              ctrl.kind === "event" &&
              ctrl.event.type === "turn.audio_end" &&
              ctrl.event.generation > repeatGen
            ) {
              turn5Gen = ctrl.event.generation;
              break;
            }
          }
          yield* mem.sendText({
            kind: "cancel",
            callId: opened.callId,
            epoch: 1,
            seq: 10,
            generation: turn5Gen,
            playedMs: 140,
          });
          while (true) {
            const ctrl = yield* mem.nextControl();
            if (
              ctrl.kind === "event" &&
              ctrl.event.type === "turn.ended" &&
              ctrl.event.generation === turn5Gen
            ) {
              break;
            }
          }

          yield* mem.sendText({ kind: "repeat", callId: opened.callId, epoch: 1, seq: 11 });
          let repeatedAfterHeard = "";
          while (true) {
            const ctrl = yield* mem.nextControl();
            if (
              ctrl.kind === "event" &&
              ctrl.event.type === "turn.text" &&
              ctrl.event.generation > turn5Gen
            ) {
              repeatedAfterHeard = ctrl.event.text;
              break;
            }
          }
          expect(repeatedAfterHeard).toContain("Alpha 3");

          yield* mem.sendText({ kind: "end", callId: opened.callId, epoch: 1, seq: 12 });
          yield* Fiber.await(socketFiber);
        }).pipe(Effect.provide(makeCallDeps({ engine })));
      }),
  );

  it.effect(
    "never advances repeat history to an unheard partially-buffered or decode-failed clause on cancel",
    () =>
      Effect.gen(function* () {
        const speechService = {
          status: Effect.succeed({
            supported: true as const,
            state: "ready" as const,
            modelId: "whisper-tiny",
            model: "Whisper Tiny",
            size: 100,
            supportsStreaming: true,
            supportsTranslation: false,
            acceleration: "cpu" as const,
            benchmarkTier: "cpu" as const,
            modelUnloadTimeout: "min_15" as const,
            gpuDevices: [],
          }),
          startStream: () =>
            Effect.succeed({
              feed: () => Effect.succeed({ revision: 1, text: null }),
              finish: Effect.succeed("What is the status?"),
            }),
        } as unknown as import("../../speech/SpeechService.ts").SpeechService["Service"];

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
                install: { state: "installed" as const, size: 100 },
              },
            ],
          }),
          stream: (request: { readonly text: string }) =>
            Stream.succeed(new TextEncoder().encode(`mp3:${request.text}`)),
        } as unknown as import("../../speech/LocalSpeechSynthesis.ts").LocalSpeechSynthesis["Service"];

        const { makeServerSpeechEngine } = yield* Effect.promise(
          () => import("./ServerSpeechEngine.ts"),
        );
        const engine = makeServerSpeechEngine({ speechService, localSynthesis });

        const readHubStatus = () =>
          Effect.succeed({
            hubName: "Alpha Hub",
            asOfIso: "2026-12-14T02:15:00.000Z",
            inProgressCount: 1,
            inProgressTitles: ["Build voice call"],
            readyCount: 1,
            readyTitles: ["Ship mobile client"],
            unreadOutboxCount: 0,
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
            readHubStatus,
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

          // Scenario A: Clause 1 drains, clause 2 audio is delivered (buffered, unstarted), client cancels with playedMs=0 -> repeat replays clause 1.
          yield* mem.sendBinary(
            encodeProjectHubVoiceBinaryFrame({
              direction: "uplink_pcm16",
              epoch: 1,
              streamId: 1,
              seq: 1,
              payload: new Uint8Array(640),
            }),
          );
          yield* mem.sendText({
            kind: "utterance.end",
            callId: opened.callId,
            epoch: 1,
            seq: 2,
            utteranceId: 1,
          });

          let clause1Text = "";
          let clause2Text = "";
          let turn1Id = "";
          while (true) {
            const ctrl = yield* mem.nextControl();
            if (ctrl.kind === "event" && ctrl.event.type === "turn.text") {
              turn1Id = ctrl.event.turnId;
              if (ctrl.event.clauseSeq === 1) clause1Text = ctrl.event.text;
              if (ctrl.event.clauseSeq === 2) clause2Text = ctrl.event.text;
            } else if (
              ctrl.kind === "event" &&
              ctrl.event.type === "turn.audio_end" &&
              ctrl.event.clauseSeq === 2
            ) {
              break;
            }
          }
          expect(clause1Text.length).toBeGreaterThan(0);
          expect(clause2Text.length).toBeGreaterThan(0);

          // Confirm clause 1 drained, then interrupt while clause 2 is only buffered (playedMs=0).
          yield* mem.sendText({
            kind: "playout.drained",
            callId: opened.callId,
            epoch: 1,
            seq: 3,
            turnId: turn1Id,
            generation: 1,
            clauseSeq: 1,
          });
          yield* mem.sendText({
            kind: "cancel",
            callId: opened.callId,
            epoch: 1,
            seq: 4,
            generation: 1,
            playedMs: 0,
          });
          while (true) {
            const ctrl = yield* mem.nextControl();
            if (
              ctrl.kind === "event" &&
              ctrl.event.type === "turn.ended" &&
              ctrl.event.generation === 1
            ) {
              break;
            }
          }

          yield* mem.sendText({ kind: "repeat", callId: opened.callId, epoch: 1, seq: 5 });
          let repeatedA = "";
          let repeatGenA = 0;
          while (true) {
            const ctrl = yield* mem.nextControl();
            if (
              ctrl.kind === "event" &&
              ctrl.event.type === "turn.text" &&
              ctrl.event.generation > 1
            ) {
              repeatedA = ctrl.event.text;
              repeatGenA = ctrl.event.generation;
              break;
            }
          }
          expect(repeatedA).toBe(clause1Text);
          expect(repeatedA).not.toBe(clause2Text);

          yield* mem.sendText({
            kind: "cancel",
            callId: opened.callId,
            epoch: 1,
            seq: 6,
            generation: repeatGenA,
            playedMs: 0,
          });
          while (true) {
            const ctrl = yield* mem.nextControl();
            if (
              ctrl.kind === "event" &&
              ctrl.event.type === "turn.ended" &&
              ctrl.event.generation === repeatGenA
            ) {
              break;
            }
          }

          // Scenario B: Clause 1 drains, clause 2 reports decodeFailed: true, then cancel arrives with playedMs > 0 -> repeat MUST STILL replay clause 1!
          yield* mem.sendBinary(
            encodeProjectHubVoiceBinaryFrame({
              direction: "uplink_pcm16",
              epoch: 1,
              streamId: 2,
              seq: 2,
              payload: new Uint8Array(640),
            }),
          );
          yield* mem.sendText({
            kind: "utterance.end",
            callId: opened.callId,
            epoch: 1,
            seq: 7,
            utteranceId: 2,
          });

          let turnBId = "";
          let turnBGen = 0;
          while (true) {
            const ctrl = yield* mem.nextControl();
            if (
              ctrl.kind === "event" &&
              ctrl.event.type === "turn.audio_end" &&
              ctrl.event.generation > repeatGenA &&
              ctrl.event.clauseSeq === 2
            ) {
              turnBId = ctrl.event.turnId;
              turnBGen = ctrl.event.generation;
              break;
            }
          }

          yield* mem.sendText({
            kind: "playout.drained",
            callId: opened.callId,
            epoch: 1,
            seq: 8,
            turnId: turnBId,
            generation: turnBGen,
            clauseSeq: 1,
          });
          yield* mem.sendText({
            kind: "playout.drained",
            callId: opened.callId,
            epoch: 1,
            seq: 9,
            turnId: turnBId,
            generation: turnBGen,
            clauseSeq: 2,
            decodeFailed: true,
          });
          yield* mem.sendText({
            kind: "cancel",
            callId: opened.callId,
            epoch: 1,
            seq: 10,
            generation: turnBGen,
            playedMs: 120,
            clauseSeq: 2,
          });
          while (true) {
            const ctrl = yield* mem.nextControl();
            if (
              ctrl.kind === "event" &&
              ctrl.event.type === "turn.ended" &&
              ctrl.event.generation === turnBGen
            ) {
              break;
            }
          }

          yield* mem.sendText({ kind: "repeat", callId: opened.callId, epoch: 1, seq: 11 });
          let repeatedB = "";
          while (true) {
            const ctrl = yield* mem.nextControl();
            if (
              ctrl.kind === "event" &&
              ctrl.event.type === "turn.text" &&
              ctrl.event.generation > turnBGen
            ) {
              repeatedB = ctrl.event.text;
              break;
            }
          }
          expect(repeatedB).toBe(clause1Text);
          expect(repeatedB).not.toBe(clause2Text);

          yield* mem.sendText({ kind: "end", callId: opened.callId, epoch: 1, seq: 12 });
          yield* Fiber.await(socketFiber);
        }).pipe(Effect.provide(makeCallDeps({ engine })));
      }),
  );

  it.effect(
    "aborts partial server utterance and frees local STT busy slot without replying when client sends utterance.end(aborted: true)",
    () =>
      Effect.gen(function* () {
        let busySlotHeld = false;
        let finishCalls = 0;
        const speechService = {
          status: Effect.succeed({
            supported: true as const,
            state: "ready" as const,
            modelId: "whisper-tiny",
            model: "Whisper Tiny",
            size: 100,
            supportsStreaming: true,
            supportsTranslation: false,
            acceleration: "cpu" as const,
            benchmarkTier: "cpu" as const,
            modelUnloadTimeout: "min_15" as const,
            gpuDevices: [],
          }),
          startStream: () =>
            Effect.gen(function* () {
              busySlotHeld = true;
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  busySlotHeld = false;
                }),
              );
              return {
                feed: () => Effect.succeed({ revision: 1, text: null }),
                finish: Effect.sync(() => {
                  finishCalls += 1;
                  return "What is the status?";
                }),
              };
            }),
        } as unknown as import("../../speech/SpeechService.ts").SpeechService["Service"];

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
                install: { state: "installed" as const, size: 100 },
              },
            ],
          }),
          stream: (request: { readonly text: string }) =>
            Stream.succeed(new TextEncoder().encode(`mp3:${request.text}`)),
        } as unknown as import("../../speech/LocalSpeechSynthesis.ts").LocalSpeechSynthesis["Service"];

        const { makeServerSpeechEngine } = yield* Effect.promise(
          () => import("./ServerSpeechEngine.ts"),
        );
        const engine = makeServerSpeechEngine({ speechService, localSynthesis });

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
            readHubStatus: () =>
              Effect.succeed({
                hubName: "Alpha Hub",
                asOfIso: "2026-12-14T02:15:00.000Z",
                inProgressCount: 0,
                inProgressTitles: [],
                readyCount: 0,
                readyTitles: [],
                unreadOutboxCount: 0,
              }),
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

          // Upload partial utterance -> server acquires local STT busy slot and emits capture(speaking).
          yield* mem.sendBinary(
            encodeProjectHubVoiceBinaryFrame({
              direction: "uplink_pcm16",
              epoch: 1,
              streamId: 1,
              seq: 1,
              payload: new Uint8Array(640),
            }),
          );
          expect(yield* mem.nextControl()).toMatchObject({
            kind: "event",
            event: { type: "capture", state: "speaking" },
          });
          expect(busySlotHeld).toBe(true);

          // Client overflow aborts utterance via utterance.end(aborted: true) -> frees STT slot immediately with NO transcription or reply.
          yield* mem.sendText({
            kind: "utterance.end",
            callId: opened.callId,
            epoch: 1,
            seq: 2,
            utteranceId: 1,
            aborted: true,
          });
          expect(yield* mem.nextControl()).toMatchObject({
            kind: "event",
            event: { type: "capture", state: "listening" },
          });
          expect(busySlotHeld).toBe(false);
          expect(finishCalls).toBe(0);

          // Heartbeat ack proves no spurious heard/turn.started was emitted for the aborted utterance.
          yield* mem.sendText({ kind: "heartbeat", callId: opened.callId, epoch: 1, seq: 3 });
          expect(yield* mem.nextControl()).toMatchObject({ kind: "heartbeat.ack" });

          yield* mem.sendText({ kind: "end", callId: opened.callId, epoch: 1, seq: 4 });
          yield* Fiber.await(socketFiber);
        }).pipe(Effect.provide(makeCallDeps({ engine })));
      }),
  );

  it.effect(
    "emits actionsSupported: false on ready when actionGate is absent and rejects bare or out-of-range Outbox answers in FloorController",
    () =>
      Effect.gen(function* () {
        const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
        const calls = yield* CallService.ProjectHubVoiceCallService;
        yield* configs.upsert({ projectId: PROJ_A, enabled: true, coordinatorThreadId: THREAD_A });

        const opened = yield* calls.open(VALID_SESSION, { deviceId: "d1", roster: [REF_A] });
        const mem = yield* makeMemorySocket();
        const engine = VoiceSessionEngine.makeLoopbackVoiceSessionEngine();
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
        const ready = yield* mem.nextControl();
        expect(ready.kind).toBe("ready");
        if (ready.kind === "ready") {
          expect(ready.actionsSupported).toBe(false);
        }

        yield* mem.sendText({ kind: "end", callId: opened.callId, epoch: 1, seq: 2 });
        yield* Fiber.await(socketFiber);

        const twoOptionQuestion = {
          id: "q-two-opts",
          title: "Choose deploy window",
          answerRevision: 0,
          options: [
            { id: "now", label: "Deploy now" },
            { id: "tonight", label: "Deploy tonight" },
          ],
        };

        const bare = FloorController.parseSpokenOutboxAnswerDirective("answer the question");
        expect(bare).not.toBeNull();
        expect(FloorController.resolveSpokenOutboxAnswer(bare!, twoOptionQuestion)).toBeNull();

        for (const utterance of [
          "answer the question with option three",
          "answer the question with option C",
          "pick 3",
          "choose option 4",
        ]) {
          const parsed = FloorController.parseSpokenOutboxAnswerDirective(utterance);
          expect(parsed).not.toBeNull();
          expect(FloorController.resolveSpokenOutboxAnswer(parsed!, twoOptionQuestion)).toBeNull();
        }

        const freeform = FloorController.parseSpokenOutboxAnswerDirective(
          "answer the question with deploy after QA",
        );
        expect(freeform).not.toBeNull();
        const resolvedFreeform = FloorController.resolveSpokenOutboxAnswer(
          freeform!,
          twoOptionQuestion,
        );
        expect(resolvedFreeform?.action).toEqual({
          kind: "outbox_answer",
          messageId: "q-two-opts",
          optionId: "__other__",
          expectedRevision: 0,
          customText: "deploy after QA",
        });
        expect(resolvedFreeform?.answerLabel).toBe("deploy after QA");
      }).pipe(Effect.provide(makeCallDeps())),
  );

  it.live(
    "resolves proofKeyThumbprint via SessionStore for media WS tickets, passes it to awaitInvalidation, and revokes calls across rotated DPoP sessionIds",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const envId = ENV_ID;
        const rotatedRpcSessionId = AuthSessionId.make("sess-dpop-rpc-1");
        const rotatedMediaSessionId = AuthSessionId.make("sess-dpop-media-2");
        let triggerInvalidated = () => {};
        const invalidatedPromise = new Promise<void>((resolve) => {
          triggerInvalidated = resolve;
        });
        const awaitInvalidationCalls: Array<{
          readonly sessionId: AuthSessionId;
          readonly proofKeyThumbprint: string | undefined;
        }> = [];

        const rpcSession1: EnvironmentAuth.AuthenticatedSession = {
          sessionId: rotatedRpcSessionId,
          subject: "cloud-connect",
          method: "dpop-access-token",
          scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
          proofKeyThumbprint: "rotated-jkt-1",
        };
        // Media WS tickets intentionally omit proofKeyThumbprint.
        const mediaSession2: EnvironmentAuth.AuthenticatedSession = {
          sessionId: rotatedMediaSessionId,
          subject: "cloud-connect",
          method: "dpop-access-token",
          scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
        };

        const sessionStoreLayer = Layer.mock(SessionStore.SessionStore)({
          cookieName: "t3_session",
          legacyCookieName: undefined,
          streamChanges: Stream.empty,
          proofKeyThumbprintOf: (sessionId) =>
            Effect.succeed(
              sessionId === rotatedRpcSessionId || sessionId === rotatedMediaSessionId
                ? Option.some("rotated-jkt-1")
                : Option.none(),
            ),
          awaitInvalidation: (sessionId, proofKeyThumbprint) => {
            awaitInvalidationCalls.push({ sessionId, proofKeyThumbprint });
            return Effect.promise(() => invalidatedPromise);
          },
        });
        const authLayer = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateWebSocketUpgrade: () => Effect.succeed(mediaSession2),
        });
        const envLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(envId),
          registerProjectHubVoice: Effect.void,
        });
        const depsLayer = CallService.layer.pipe(
          Layer.provideMerge(
            ProjectHubConfigService.layer.pipe(Layer.provideMerge(ProjectHubDb.layerMemory(dir))),
          ),
          Layer.provideMerge(VoiceSessionEngine.layerLoopback()),
          Layer.provideMerge(envLayer),
          Layer.provideMerge(sessionStoreLayer),
          Layer.provideMerge(authLayer),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
          const calls = yield* CallService.ProjectHubVoiceCallService;
          yield* configs.upsert({
            projectId: PROJ_A,
            enabled: true,
            coordinatorThreadId: THREAD_A,
          });

          const opened = yield* calls.open(rpcSession1, {
            deviceId: "dev-dpop-rotated",
            roster: [REF_A],
          });

          yield* Layer.build(
            HttpRouter.serve(projectHubVoiceMediaRouteLayer, {
              disableLogger: true,
              disableListenLog: true,
            }),
          );
          const server = yield* HttpServer.HttpServer;
          const address = server.address as NetAddress.InetAddress;
          const host = address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1";
          const wsUrl = `ws://${host}:${address.port}${PROJECT_HUB_VOICE_MEDIA_PATH}?wsTicket=rotated`;

          const received: Array<ProjectHubVoiceServerControlFrame> = [];
          const closeCode = yield* Effect.promise(
            () =>
              new Promise<number>((resolve, reject) => {
                const ws = new WebSocket(wsUrl);
                ws.addEventListener("open", () => {
                  ws.send(
                    JSON.stringify({
                      kind: "auth",
                      grantToken: opened.grantToken,
                      callId: opened.callId,
                      epoch: opened.epoch,
                      deviceId: "dev-dpop-rotated",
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
                      // Trigger invalidation on rotated media sessionId-2; must revoke call opened on sessionId-1.
                      triggerInvalidated();
                    }
                  } catch (err) {
                    reject(err);
                  }
                });
                ws.addEventListener("close", (event) => resolve(event.code));
                ws.addEventListener("error", () => reject(new Error("WebSocket error")));
              }),
          );

          expect(awaitInvalidationCalls).toEqual([
            { sessionId: rotatedMediaSessionId, proofKeyThumbprint: "rotated-jkt-1" },
          ]);
          expect(received.some((frame) => frame.kind === "ready")).toBe(true);
          expect(
            received.some((frame) => frame.kind === "error" && frame.code === "access_revoked"),
          ).toBe(true);
          expect(closeCode).toBe(1008);
          expect((yield* calls.getStats).activeCalls).toBe(0);
        }).pipe(
          Effect.provide(
            depsLayer.pipe(
              Layer.provideMerge(Layer.mergeAll(NodeHttpServer.layerTest, FetchHttpClient.layer)),
            ),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "revokes only the invalidated media socket call without terminating an independent call on another same-key DPoP session",
    () =>
      Effect.gen(function* () {
        const sessionAId = AuthSessionId.make("sess-dpop-a");
        const sessionBId = AuthSessionId.make("sess-dpop-b");
        const sessionA: CallService.VoiceCallActorSession = {
          sessionId: sessionAId,
          subject: "cloud-connect",
          method: "dpop-access-token",
          scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
          proofKeyThumbprint: "shared-jkt-1",
        };
        const sessionBMedia: CallService.VoiceCallActorSession = {
          sessionId: sessionBId,
          subject: "cloud-connect",
          method: "dpop-access-token",
          scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
        };

        const sessionStoreLayer = Layer.mock(SessionStore.SessionStore)({
          cookieName: "t3_session",
          legacyCookieName: undefined,
          streamChanges: Stream.empty,
          proofKeyThumbprintOf: (sessionId) =>
            Effect.succeed(
              sessionId === sessionAId || sessionId === sessionBId
                ? Option.some("shared-jkt-1")
                : Option.none(),
            ),
        });

        const engine = VoiceSessionEngine.makeLoopbackVoiceSessionEngine();
        const envLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(ENV_ID),
          registerProjectHubVoice: Effect.void,
        });
        const fullLayer = Layer.unwrap(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const dir = yield* fs.makeTempDirectoryScoped();
            return CallService.layer.pipe(
              Layer.provideMerge(
                ProjectHubConfigService.layer.pipe(
                  Layer.provideMerge(ProjectHubDb.layerMemory(dir)),
                ),
              ),
              Layer.provideMerge(Layer.succeed(VoiceSessionEngine.VoiceSessionEngine, engine)),
              Layer.provideMerge(envLayer),
              Layer.provideMerge(sessionStoreLayer),
              Layer.provide(NodeCrypto.layer),
            );
          }),
        );

        yield* Effect.gen(function* () {
          const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
          const calls = yield* CallService.ProjectHubVoiceCallService;
          yield* configs.upsert({
            projectId: PROJ_A,
            enabled: true,
            coordinatorThreadId: THREAD_A,
          });

          // Call 1 opens and redeems on session A; Call 2 opens on session A and redeems on rotated session B.
          const openedA = yield* calls.open(sessionA, { deviceId: "dev-a", roster: [REF_A] });
          const openedB = yield* calls.open(sessionA, { deviceId: "dev-b", roster: [REF_A] });

          const invalidatedA = yield* Deferred.make<void>();
          const invalidatedB = yield* Deferred.make<void>();
          const memA = yield* makeMemorySocket();
          const memB = yield* makeMemorySocket();

          const fiberA = yield* runVoiceMediaSocket(memA.socket, sessionA, calls, engine, {
            sessionInvalidated: Deferred.await(invalidatedA),
          }).pipe(Effect.scoped, Effect.forkChild);
          const fiberB = yield* runVoiceMediaSocket(memB.socket, sessionBMedia, calls, engine, {
            sessionInvalidated: Deferred.await(invalidatedB),
          }).pipe(Effect.scoped, Effect.forkChild);

          yield* memA.sendText({
            kind: "auth",
            grantToken: openedA.grantToken,
            callId: openedA.callId,
            epoch: openedA.epoch,
            deviceId: "dev-a",
            seq: 1,
          });
          expect((yield* memA.nextControl()).kind).toBe("ready");

          yield* memB.sendText({
            kind: "auth",
            grantToken: openedB.grantToken,
            callId: openedB.callId,
            epoch: openedB.epoch,
            deviceId: "dev-b",
            seq: 1,
          });
          expect((yield* memB.nextControl()).kind).toBe("ready");
          expect((yield* calls.getStats).activeCalls).toBe(2);

          // Invalidating media socket A tears down ONLY Call 1; Call 2 on same-key session B remains live.
          yield* Deferred.succeed(invalidatedA, undefined);
          expect(yield* memA.nextControl()).toMatchObject({
            kind: "error",
            code: "access_revoked",
          });
          yield* Fiber.await(fiberA);
          expect((yield* calls.getStats).activeCalls).toBe(1);

          yield* memB.sendText({
            kind: "heartbeat",
            callId: openedB.callId,
            epoch: openedB.epoch,
            seq: 2,
          });
          expect((yield* memB.nextControl()).kind).toBe("heartbeat.ack");

          // Device-wide revocation wakes session B's awaitInvalidation and terminates Call 2 immediately.
          yield* Deferred.succeed(invalidatedB, undefined);
          expect(yield* memB.nextControl()).toMatchObject({
            kind: "error",
            code: "access_revoked",
          });
          yield* Fiber.await(fiberB);
          expect((yield* calls.getStats).activeCalls).toBe(0);
        }).pipe(Effect.scoped, Effect.provide(fullLayer.pipe(Layer.provide(NodeServices.layer))));
      }),
  );
});
