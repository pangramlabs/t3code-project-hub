// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect Crypto has no ECDSA signing.
import * as NodeCrypto from "node:crypto";
import { computeDpopJwkThumbprint } from "@t3tools/shared/dpop";
import * as Duration from "effect/Duration";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as PlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { clientRpcRequiredScopes } from "@t3tools/contracts/clientRpcPermissions";
import {
  PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID,
  ProjectHubVoiceConfirmInput,
  ProjectHubVoiceOpenInput,
  type ProjectHubVoiceHubRef,
} from "@t3tools/contracts/projectHub";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import * as ProjectHubConfigService from "../ProjectHubConfigService.ts";
import * as ProjectHubDb from "../ProjectHubDb.ts";
import * as CallService from "./CallService.ts";
import * as VoiceSessionEngine from "./VoiceSessionEngine.ts";

const ENV_ID = EnvironmentId.make("env-voice-calls");
const decodeVoiceOpen = Schema.decodeUnknownSync(ProjectHubVoiceOpenInput);
const decodeVoiceConfirm = Schema.decodeUnknownSync(ProjectHubVoiceConfirmInput);
const OTHER_ENV_ID = EnvironmentId.make("env-other");
const PROJ_A = ProjectId.make("proj-a");
const PROJ_B = ProjectId.make("proj-b");
const THREAD_A = ThreadId.make("thread-coord-a");
const THREAD_B = ThreadId.make("thread-coord-b");
const SESSION_1 = AuthSessionId.make("session-1");
const SESSION_2 = AuthSessionId.make("session-2");

const REF_A: ProjectHubVoiceHubRef = {
  environmentId: ENV_ID,
  projectId: PROJ_A,
  coordinatorThreadId: THREAD_A,
};
const REF_B: ProjectHubVoiceHubRef = {
  environmentId: ENV_ID,
  projectId: PROJ_B,
  coordinatorThreadId: THREAD_B,
};

const VALID_SESSION: CallService.VoiceCallActorSession = {
  sessionId: SESSION_1,
  subject: "browser",
  method: "dpop-access-token",
  scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
  proofKeyThumbprint: "thumb-1",
};

function makeHarness(options?: {
  readonly callOptions?: CallService.CallServiceOptions;
  readonly deletedProjects?: Set<ProjectId>;
  readonly sessionChanges?: Queue.Queue<SessionStore.SessionCredentialChange>;
  readonly proofKeysBySession?: ReadonlyMap<AuthSessionId, string | undefined>;
  readonly installVoiceEngine?: boolean;
  readonly realtimeAvailable?: boolean;
  readonly onProjectLookup?: (id: ProjectId) => Effect.Effect<void>;
}) {
  return Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const dbLayer = ProjectHubDb.layerMemory(dir);
      const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
      let voiceRegistered = false;
      const envLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(ENV_ID),
        registerProjectHubVoice: Effect.acquireRelease(
          Effect.sync(() => {
            voiceRegistered = true;
          }),
          () =>
            Effect.sync(() => {
              voiceRegistered = false;
            }),
        ),
        getDescriptor: Effect.sync(() => ({
          environmentId: ENV_ID,
          label: "Test Host",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-test",
          capabilities: {
            repositoryIdentity: false,
            projectHub: true,
            ...(voiceRegistered ? { projectHubVoiceV1: true } : {}),
          },
        })),
      });
      const deleted = options?.deletedProjects ?? new Set<ProjectId>();
      const projectStoreLayer = Layer.mock(ProjectStore.ProjectStoreV2)({
        get: (id) =>
          (options?.onProjectLookup?.(id) ?? Effect.void).pipe(
            Effect.andThen(
              Effect.succeed(
                deleted.has(id)
                  ? Option.none()
                  : Option.some({
                      id,
                      title: String(id),
                      workspaceRoot: "/tmp",
                      repositoryIdentity: null,
                      defaultModelSelection: null,
                      scripts: [],
                      createdAt: "2026-12-14T00:00:00.000Z",
                      updatedAt: "2026-12-14T00:00:00.000Z",
                      deletedAt: null,
                    } as never),
              ),
            ),
          ),
      });
      const sessionLayer =
        options?.sessionChanges === undefined && options?.proofKeysBySession === undefined
          ? Layer.empty
          : Layer.mock(SessionStore.SessionStore)({
              cookieName: "t3_session",
              legacyCookieName: undefined,
              streamChanges:
                options?.sessionChanges === undefined
                  ? Stream.empty
                  : Stream.fromQueue(options.sessionChanges),
              ...(options?.proofKeysBySession === undefined
                ? {}
                : {
                    proofKeyThumbprintOf: (sessionId) =>
                      Effect.succeed(
                        Option.fromUndefinedOr(options.proofKeysBySession?.get(sessionId)),
                      ),
                  }),
            });
      const engineLayer =
        options?.installVoiceEngine === false
          ? Layer.empty
          : options?.realtimeAvailable === undefined
            ? VoiceSessionEngine.layerLoopback()
            : Layer.succeed(VoiceSessionEngine.VoiceSessionEngine, {
                ...VoiceSessionEngine.makeLoopbackVoiceSessionEngine(),
                realtimeAvailable: Effect.succeed(options.realtimeAvailable),
              });
      const callLayer = (
        options?.callOptions === undefined
          ? CallService.layer
          : CallService.layerWithOptions(options.callOptions)
      ).pipe(
        Layer.provideMerge(configLayer),
        Layer.provideMerge(envLayer),
        Layer.provideMerge(projectStoreLayer),
        Layer.provideMerge(sessionLayer),
        Layer.provideMerge(engineLayer),
        Layer.provide(PlatformCrypto.layer),
      );
      return callLayer;
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));
}

const seedHubs = Effect.gen(function* () {
  const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
  yield* configs.upsert({ projectId: PROJ_A, enabled: true, coordinatorThreadId: THREAD_A });
  yield* configs.upsert({ projectId: PROJ_B, enabled: true, coordinatorThreadId: THREAD_B });
});

describe("CallService", () => {
  it("declares operate + read scopes on voiceOpen and voiceConfirm (plus maintainer scopes on review answers)", () => {
    expect(
      clientRpcRequiredScopes(WS_METHODS.projectHubVoiceOpen, {
        deviceId: "dev-1",
        roster: [REF_A],
      }),
    ).toEqual([AuthOrchestrationOperateScope, AuthOrchestrationReadScope]);

    const sendConfirm = {
      callId: "call-1",
      epoch: 1,
      proposalId: "prop-1",
      utteranceId: "u-1",
      target: REF_A,
      action: { kind: "send", text: "Ship it" },
    };
    expect(clientRpcRequiredScopes(WS_METHODS.projectHubVoiceConfirm, sendConfirm)).toEqual([
      AuthOrchestrationOperateScope,
      AuthOrchestrationReadScope,
    ]);

    const reviewConfirm = {
      ...sendConfirm,
      action: {
        kind: "outbox_answer",
        messageId: "msg-1",
        optionId: PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID,
        expectedRevision: 0,
      },
    };
    expect(clientRpcRequiredScopes(WS_METHODS.projectHubVoiceConfirm, reviewConfirm)).toEqual([
      AuthOrchestrationOperateScope,
      AuthOrchestrationReadScope,
      AuthEnvironmentMaintainScope,
      AuthAccessWriteScope,
    ]);

    // Schema bounds: reject >5 hubs, duplicate hubs, cross-env hubs, and >8 KiB payloads.
    expect(() => decodeVoiceOpen({ deviceId: "d", roster: [] })).toThrow();
    expect(() => decodeVoiceOpen({ deviceId: "d", roster: [REF_A, REF_A] })).toThrow();
    expect(() =>
      decodeVoiceOpen({
        deviceId: "d",
        roster: [REF_A, { ...REF_B, environmentId: OTHER_ENV_ID }],
      }),
    ).toThrow();
    expect(() =>
      decodeVoiceOpen({
        deviceId: "d",
        roster: Array.from({ length: 6 }, (_, i) => ({
          environmentId: ENV_ID,
          projectId: ProjectId.make(`p-${i}`),
          coordinatorThreadId: ThreadId.make(`t-${i}`),
        })),
      }),
    ).toThrow();
    expect(() =>
      decodeVoiceConfirm({
        ...sendConfirm,
        padding: "x".repeat(8192),
      }),
    ).toThrow();
  });

  it.effect("rejects guest, mcp-client, and missing-scope sessions on open", () =>
    Effect.gen(function* () {
      yield* seedHubs;
      const calls = yield* CallService.ProjectHubVoiceCallService;
      const badSessions: ReadonlyArray<CallService.VoiceCallActorSession> = [
        { ...VALID_SESSION, subject: "guest" },
        { ...VALID_SESSION, subject: "guest:share-1" },
        { ...VALID_SESSION, subject: "mcp-client" },
        { ...VALID_SESSION, scopes: [AuthOrchestrationOperateScope] },
        { ...VALID_SESSION, scopes: [AuthOrchestrationReadScope] },
      ];
      for (const session of badSessions) {
        const result = yield* calls
          .open(session, { deviceId: "dev-1", roster: [REF_A] })
          .pipe(Effect.result);
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure._tag).toBe("EnvironmentAuthorizationError");
        }
      }
    }).pipe(Effect.provide(makeHarness())),
  );

  it.effect(
    "rejects cross-environment refs, disabled/transferred hubs, deleted projects, and mismatched Coordinator IDs",
    () =>
      Effect.gen(function* () {
        yield* seedHubs;
        const calls = yield* CallService.ProjectHubVoiceCallService;
        const configs = yield* ProjectHubConfigService.ProjectHubConfigService;

        const crossEnv = yield* calls
          .open(VALID_SESSION, {
            deviceId: "dev-1",
            roster: [{ ...REF_A, environmentId: OTHER_ENV_ID }],
          })
          .pipe(Effect.result);
        expect(crossEnv._tag).toBe("Failure");

        const wrongCoord = yield* calls
          .open(VALID_SESSION, {
            deviceId: "dev-1",
            roster: [{ ...REF_A, coordinatorThreadId: ThreadId.make("wrong-thread") }],
          })
          .pipe(Effect.result);
        expect(wrongCoord._tag).toBe("Failure");

        yield* configs.updateExisting({ projectId: PROJ_B, enabled: false });
        const disabledHub = yield* calls
          .open(VALID_SESSION, { deviceId: "dev-1", roster: [REF_B] })
          .pipe(Effect.result);
        expect(disabledHub._tag).toBe("Failure");

        yield* configs.markHandedOff({ projectId: PROJ_A, movedTo: "other-host" });
        const handedOff = yield* calls
          .open(VALID_SESSION, { deviceId: "dev-1", roster: [REF_A] })
          .pipe(Effect.result);
        expect(handedOff._tag).toBe("Failure");
      }).pipe(Effect.provide(makeHarness())),
  );

  const phone = { deviceId: "phone", nativeReconnect: true };
  const key = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const { x, y } = key.publicKey.export({ format: "jwk" });
  const proofKeyThumbprint = computeDpopJwkThumbprint({ kty: "EC", crv: "P-256", x: x!, y: y! });
  const proof = (token: string) =>
    [
      x,
      y,
      NodeCrypto.sign(
        "sha256",
        Buffer.from("t3-voice-reconnect:" + token),
        key.privateKey,
      ).toString("base64url"),
    ].join(".");
  const nativeCall = Effect.fnUntraced(function* (session: CallService.VoiceCallActorSession) {
    yield* seedHubs;
    const calls = yield* CallService.ProjectHubVoiceCallService;
    const opened = yield* calls.open(session, { ...phone, roster: [REF_A] });
    const lease = yield* calls.redeemGrant(session, { ...opened, ...phone });
    const next = { ...phone, callId: opened.callId, epoch: 2, grantToken: lease.reconnectGrant! };
    return { calls, lease, next };
  });

  it.effect("requires the device key to sign this continuation before consuming its epoch", () =>
    Effect.gen(function* () {
      const session = { ...VALID_SESSION, proofKeyThumbprint };
      const { calls, next } = yield* nativeCall(session);
      for (const reconnectProof of [undefined, proof("stale")]) {
        expect(
          (yield* calls.redeemGrant(session, { ...next, reconnectProof }).pipe(Effect.result))._tag,
        ).toBe("Failure");
      }
      expect(
        (yield* calls.redeemGrant(session, { ...next, reconnectProof: proof(next.grantToken) }))
          .epoch,
      ).toBe(2);
    }).pipe(Effect.provide(makeHarness())),
  );

  const sessionsLayer = SessionStore.layer.pipe(
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(ENV_ID),
      }),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "voice-rotation-" })),
    Layer.provide(PlatformCrypto.layer),
    Layer.provide(NodeServices.layer),
  );
  const relay = {
    subject: "managed-relay-bootstrap",
    method: "dpop-access-token",
    proofKeyThumbprint,
    ttl: Duration.hours(1),
    scopes: VALID_SESSION.scopes,
  } as const;
  const realCall = Effect.gen(function* () {
    const sessions = yield* SessionStore.SessionStore;
    const original = yield* sessions.issue(relay);
    return {
      sessions,
      ...(yield* nativeCall({ ...VALID_SESSION, ...relay, sessionId: original.sessionId })),
    };
  });
  it.effect("a continuation upgrades only its own live call and dies on End", () =>
    Effect.gen(function* () {
      const { calls, next, lease } = yield* realCall;
      expect(yield* calls.reconnectSession("other", next.grantToken)).toBeUndefined();
      expect(yield* calls.reconnectSession(next.callId, next.grantToken)).toBeDefined();
      yield* lease.end();
      expect(yield* calls.reconnectSession(next.callId, next.grantToken)).toBeUndefined();
    }).pipe(Effect.provide(makeHarness().pipe(Layer.provideMerge(sessionsLayer)))),
  );
  it.effect("rejects an outstanding continuation after session revocation", () =>
    Effect.gen(function* () {
      const { calls, next, lease, sessions } = yield* realCall;
      yield* sessions.revoke(lease.sessionId);
      expect(yield* calls.reconnectSession(next.callId, next.grantToken)).toBeUndefined();
    }).pipe(Effect.provide(makeHarness().pipe(Layer.provideMerge(sessionsLayer)))),
  );

  it.effect("rejects a continuation once its suspended call expires", () =>
    Effect.gen(function* () {
      const { calls, next, lease } = yield* realCall;
      yield* lease.disconnect();
      yield* TestClock.adjust("61 seconds");
      expect(yield* calls.reconnectSession(next.callId, next.grantToken)).toBeUndefined();
    }).pipe(Effect.provide(makeHarness().pipe(Layer.provideMerge(sessionsLayer)))),
  );

  it.effect("hands off through a Connect successor after the original hour expires", () =>
    Effect.gen(function* () {
      const { calls, next, lease, sessions } = yield* realCall;
      yield* TestClock.adjust("50 minutes");
      const renewed = yield* sessions.issue(relay);
      yield* TestClock.adjust("11 minutes");
      yield* lease.disconnect();
      const session = yield* calls.reconnectSession(next.callId, next.grantToken);
      expect(session?.sessionId).toBe(renewed.sessionId);
      const resumed = yield* calls.redeemGrant(session!, {
        ...next,
        reconnectProof: proof(next.grantToken),
      });
      expect(resumed.epoch).toBe(2);
    }).pipe(Effect.provide(makeHarness().pipe(Layer.provideMerge(sessionsLayer)))),
  );

  it.effect("keyless calls receive no continuation and can resume with a foreground grant", () =>
    Effect.gen(function* () {
      const { proofKeyThumbprint: _key, ...session } = VALID_SESSION;
      const { calls, lease, next } = yield* nativeCall(session);
      expect(lease.reconnectGrant).toBeUndefined();
      yield* lease.disconnect();
      const grant = yield* calls.open(session, { ...phone, callId: next.callId, roster: [REF_A] });
      expect((yield* calls.redeemGrant(session, { ...grant, ...phone })).epoch).toBe(2);
    }).pipe(Effect.provide(makeHarness())),
  );

  it.effect(
    "a native continuation advances exactly one epoch and cannot reclaim another device's call",
    () =>
      Effect.gen(function* () {
        yield* seedHubs;
        const calls = yield* CallService.ProjectHubVoiceCallService;
        const session = { ...VALID_SESSION, proofKeyThumbprint };
        const device = { deviceId: "phone", nativeReconnect: true };
        const opened = yield* calls.open(session, {
          deviceId: device.deviceId,
          supportsVoiceAutoRun: true,
          roster: [REF_A],
        });
        const first = yield* calls.redeemGrant(session, { ...opened, ...device });
        yield* first.disconnect();
        const next = {
          ...device,
          callId: opened.callId,
          epoch: 2,
          grantToken: first.reconnectGrant!,
        };
        expect((yield* calls.redeemGrant(session, next).pipe(Effect.result))._tag).toBe("Failure");
        const signed = { ...next, reconnectProof: proof(next.grantToken) };
        const wrongDevice = yield* calls
          .redeemGrant(session, { ...signed, deviceId: "other" })
          .pipe(Effect.result);
        expect(wrongDevice._tag).toBe("Failure");
        const second = yield* calls.redeemGrant(session, signed);
        expect(second.isLive()).toBe(true);
        expect(second.supportsVoiceAutoRun).toBe(true);
        expect(second.roster).toEqual(first.roster);
        expect((yield* calls.redeemGrant(session, signed).pipe(Effect.result))._tag).toBe(
          "Failure",
        );
        yield* calls.open(session, {
          callId: opened.callId,
          deviceId: "other",
          roster: [REF_A],
        });
        const stale = yield* calls
          .redeemGrant(session, {
            ...next,
            epoch: 3,
            grantToken: second.reconnectGrant!,
            reconnectProof: proof(second.reconnectGrant!),
          })
          .pipe(Effect.result);
        expect(stale._tag).toBe("Failure");
      }).pipe(Effect.provide(makeHarness())),
  );

  it.effect("mints a single-use 30s grant and rejects replay or expiry", () =>
    Effect.gen(function* () {
      yield* seedHubs;
      const calls = yield* CallService.ProjectHubVoiceCallService;

      const opened = yield* calls.open(VALID_SESSION, {
        deviceId: "dev-1",
        roster: [REF_A],
      });
      expect(opened.epoch).toBe(1);
      expect(opened.roster).toEqual([REF_A]);

      const lease = yield* calls.redeemGrant(VALID_SESSION, {
        grantToken: opened.grantToken,
        callId: opened.callId,
        epoch: opened.epoch,
        deviceId: "dev-1",
      });
      expect(lease.isLive()).toBe(true);

      // Replay must fail immediately.
      const replay = yield* calls
        .redeemGrant(VALID_SESSION, {
          grantToken: opened.grantToken,
          callId: opened.callId,
          epoch: opened.epoch,
          deviceId: "dev-1",
        })
        .pipe(Effect.result);
      expect(replay._tag).toBe("Failure");
      if (replay._tag === "Failure") {
        expect(replay.failure.code).toBe("invalid_grant");
      }

      // Expired grant after 30s must fail.
      const expiring = yield* calls.open(VALID_SESSION, {
        deviceId: "dev-1",
        roster: [REF_A],
      });
      yield* TestClock.adjust("31 seconds");
      const expired = yield* calls
        .redeemGrant(VALID_SESSION, {
          grantToken: expiring.grantToken,
          callId: expiring.callId,
          epoch: expiring.epoch,
          deviceId: "dev-1",
        })
        .pipe(Effect.result);
      expect(expired._tag).toBe("Failure");
      if (expired._tag === "Failure") {
        expect(expired.failure.code).toBe("invalid_grant");
      }
    }).pipe(Effect.provide(makeHarness())),
  );

  it.effect("rejects grant redemption from mismatched session, DPoP key, or deviceId", () =>
    Effect.gen(function* () {
      yield* seedHubs;
      const calls = yield* CallService.ProjectHubVoiceCallService;

      const mismatchCases: ReadonlyArray<{
        readonly session: CallService.VoiceCallActorSession;
        readonly deviceId: string;
      }> = [
        {
          session: { ...VALID_SESSION, sessionId: SESSION_2, proofKeyThumbprint: "thumb-2" },
          deviceId: "dev-1",
        },
        { session: { ...VALID_SESSION, proofKeyThumbprint: "thumb-other" }, deviceId: "dev-1" },
        { session: VALID_SESSION, deviceId: "dev-other" },
      ];

      for (const testCase of mismatchCases) {
        const opened = yield* calls.open(VALID_SESSION, {
          deviceId: "dev-1",
          roster: [REF_A],
        });
        const res = yield* calls
          .redeemGrant(testCase.session, {
            grantToken: opened.grantToken,
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: testCase.deviceId,
          })
          .pipe(Effect.result);
        expect(res._tag).toBe("Failure");
        if (res._tag === "Failure") {
          expect(res.failure.code).toBe("unauthorized");
        }
      }
    }).pipe(Effect.provide(makeHarness())),
  );

  it.effect(
    "enforces one active device per call and invalidates prior epoch on reconnect/roster expansion",
    () =>
      Effect.gen(function* () {
        yield* seedHubs;
        const calls = yield* CallService.ProjectHubVoiceCallService;

        const opened1 = yield* calls.open(VALID_SESSION, {
          deviceId: "dev-1",
          roster: [REF_A],
        });
        const lease1 = yield* calls.redeemGrant(VALID_SESSION, {
          grantToken: opened1.grantToken,
          callId: opened1.callId,
          epoch: 1,
          deviceId: "dev-1",
        });

        // Another session cannot hijack the call.
        const hijack = yield* calls
          .open(
            { ...VALID_SESSION, sessionId: SESSION_2, proofKeyThumbprint: "thumb-2" },
            { callId: opened1.callId, deviceId: "dev-2", roster: [REF_A] },
          )
          .pipe(Effect.result);
        expect(hijack._tag).toBe("Failure");

        // Re-opening same call on a second device or expanded roster increments epoch & revokes epoch 1.
        const opened2 = yield* calls.open(VALID_SESSION, {
          callId: opened1.callId,
          deviceId: "dev-2",
          roster: [REF_A, REF_B],
        });
        expect(opened2.epoch).toBe(2);
        expect(yield* Deferred.await(lease1.revocation)).toBe("epoch_superseded");
        expect(lease1.isLive()).toBe(false);

        const lease2 = yield* calls.redeemGrant(VALID_SESSION, {
          grantToken: opened2.grantToken,
          callId: opened2.callId,
          epoch: 2,
          deviceId: "dev-2",
        });
        expect(lease2.isLive()).toBe(true);
        expect(lease2.roster).toEqual([REF_A, REF_B]);
      }).pipe(Effect.provide(makeHarness())),
  );

  it.effect("revokes active call immediately on session removal or Hub disable", () =>
    Effect.gen(function* () {
      const sessionChanges = yield* Queue.unbounded<SessionStore.SessionCredentialChange>();
      yield* Effect.gen(function* () {
        yield* seedHubs;
        const calls = yield* CallService.ProjectHubVoiceCallService;
        const configs = yield* ProjectHubConfigService.ProjectHubConfigService;

        // 1. Session removal revokes call.
        const opened1 = yield* calls.open(VALID_SESSION, { deviceId: "dev-1", roster: [REF_A] });
        const lease1 = yield* calls.redeemGrant(VALID_SESSION, {
          grantToken: opened1.grantToken,
          callId: opened1.callId,
          epoch: 1,
          deviceId: "dev-1",
        });
        yield* Queue.offer(sessionChanges, { type: "clientRemoved", sessionId: SESSION_1 });
        expect(yield* Deferred.await(lease1.revocation)).toBe("access_revoked");

        // 2. Disabling a rostered Hub revokes call.
        const opened2 = yield* calls.open(VALID_SESSION, { deviceId: "dev-1", roster: [REF_A] });
        const lease2 = yield* calls.redeemGrant(VALID_SESSION, {
          grantToken: opened2.grantToken,
          callId: opened2.callId,
          epoch: 1,
          deviceId: "dev-1",
        });
        yield* configs.updateExisting({ projectId: PROJ_A, enabled: false });
        expect(yield* Deferred.await(lease2.revocation)).toBe("access_revoked");
      }).pipe(Effect.provide(makeHarness({ sessionChanges })));
    }),
  );

  it.effect("suspends after 3 missed heartbeats and expires after 60s suspended", () =>
    Effect.gen(function* () {
      yield* seedHubs;
      const calls = yield* CallService.ProjectHubVoiceCallService;
      const opened = yield* calls.open(VALID_SESSION, { deviceId: "dev-1", roster: [REF_A] });
      const lease = yield* calls.redeemGrant(VALID_SESSION, {
        grantToken: opened.grantToken,
        callId: opened.callId,
        epoch: 1,
        deviceId: "dev-1",
      });

      expect(yield* lease.checkHeartbeatTick()).toEqual({ kind: "ok" });
      expect(yield* lease.checkHeartbeatTick()).toEqual({ kind: "ok" });
      // Heartbeat resets missed counter.
      expect(yield* lease.recordHeartbeat()).toBe(true);
      expect(yield* lease.checkHeartbeatTick()).toEqual({ kind: "ok" });
      expect(yield* lease.checkHeartbeatTick()).toEqual({ kind: "ok" });
      // 3rd consecutive miss suspends.
      expect(yield* lease.checkHeartbeatTick()).toEqual({ kind: "suspended", reason: "network" });
      expect(lease.isLive()).toBe(false);

      // Still within 60s window.
      yield* TestClock.adjust("59 seconds");
      expect(yield* lease.checkHeartbeatTick()).toEqual({ kind: "ok" });

      // Crossing 60s suspended expires and revokes.
      yield* TestClock.adjust("2 seconds");
      expect(yield* lease.checkHeartbeatTick()).toEqual({ kind: "expired" });
      expect(yield* Deferred.await(lease.revocation)).toBe("suspended_expired");
    }).pipe(Effect.provide(makeHarness())),
  );

  it.effect(
    "confirm enforces active live call/session/roster checks and fails closed without gate",
    () =>
      Effect.gen(function* () {
        yield* seedHubs;
        const calls = yield* CallService.ProjectHubVoiceCallService;
        const opened = yield* calls.open(VALID_SESSION, { deviceId: "dev-1", roster: [REF_A] });
        const lease = yield* calls.redeemGrant(VALID_SESSION, {
          grantToken: opened.grantToken,
          callId: opened.callId,
          epoch: 1,
          deviceId: "dev-1",
        });

        const baseConfirm = {
          callId: opened.callId,
          epoch: 1,
          proposalId: "prop-1",
          utteranceId: "u-1",
          target: REF_A,
          action: { kind: "send" as const, text: "Check status" },
        };

        // Default fails closed until B4 ScopedActionGate is wired.
        const defaultRes = yield* calls.confirm(VALID_SESSION, baseConfirm).pipe(Effect.result);
        expect(defaultRes._tag).toBe("Failure");
        if (defaultRes._tag === "Failure") {
          expect(defaultRes.failure._tag).toBe("ProjectHubNotEnabledError");
        }

        // Target outside roster is rejected with validation error.
        const outOfRoster = yield* calls
          .confirm(VALID_SESSION, { ...baseConfirm, target: REF_B })
          .pipe(Effect.result);
        expect(outOfRoster._tag).toBe("Failure");
        if (outOfRoster._tag === "Failure") {
          expect(outOfRoster.failure._tag).toBe("ProjectHubValidationError");
        }

        // Suspended call cannot confirm.
        yield* lease.suspend("route");
        const whileSuspended = yield* calls.confirm(VALID_SESSION, baseConfirm).pipe(Effect.result);
        expect(whileSuspended._tag).toBe("Failure");
        if (whileSuspended._tag === "Failure") {
          expect(whileSuspended.failure._tag).toBe("ProjectHubConflictError");
        }
      }).pipe(Effect.provide(makeHarness())),
  );

  it.effect("confirm delegates to confirmExecutor once all invariants pass", () =>
    Effect.gen(function* () {
      yield* seedHubs;
      const calls = yield* CallService.ProjectHubVoiceCallService;
      const opened = yield* calls.open(VALID_SESSION, { deviceId: "dev-1", roster: [REF_A] });
      yield* calls.redeemGrant(VALID_SESSION, {
        grantToken: opened.grantToken,
        callId: opened.callId,
        epoch: 1,
        deviceId: "dev-1",
      });

      const receipt = yield* calls.confirm(VALID_SESSION, {
        callId: opened.callId,
        epoch: 1,
        proposalId: "prop-42",
        utteranceId: "u-9",
        target: REF_A,
        action: { kind: "send", text: "Deploy preview" },
      });
      expect(receipt).toEqual({
        callId: opened.callId,
        epoch: 1,
        proposalId: "prop-42",
        target: REF_A,
        status: "queued",
        deliveryId: "deliv-1",
        runId: RunId.make("run-1"),
      });
    }).pipe(
      Effect.provide(
        makeHarness({
          callOptions: {
            confirmExecutor: ({ callId, epoch, request }) =>
              Effect.succeed({
                callId,
                epoch,
                proposalId: request.proposalId,
                target: request.target,
                status: "queued",
                deliveryId: "deliv-1",
                runId: RunId.make("run-1"),
              }),
          },
        }),
      ),
    ),
  );

  it.effect("registers projectHubVoiceV1 capability only while CallService scope is active", () =>
    Effect.gen(function* () {
      const env = yield* ServerEnvironment.ServerEnvironment;
      const descriptor = yield* env.getDescriptor;
      expect(descriptor.capabilities.projectHubVoiceV1).toBe(true);
    }).pipe(Effect.provide(makeHarness())),
  );

  it.effect("clears projectHubVoiceV1 capability after CallService scope closes", () =>
    Effect.gen(function* () {
      let voiceRegistered = false;
      const envLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(ENV_ID),
        registerProjectHubVoice: Effect.acquireRelease(
          Effect.sync(() => {
            voiceRegistered = true;
          }),
          () =>
            Effect.sync(() => {
              voiceRegistered = false;
            }),
        ),
        getDescriptor: Effect.sync(() => ({
          environmentId: ENV_ID,
          label: "Test Host",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-test",
          capabilities: {
            repositoryIdentity: false,
            projectHub: true,
            ...(voiceRegistered ? { projectHubVoiceV1: true } : {}),
          },
        })),
      });
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const innerScope = yield* Scope.make();
      yield* Layer.buildWithScope(
        CallService.layer.pipe(
          Layer.provide(
            ProjectHubConfigService.layer.pipe(Layer.provide(ProjectHubDb.layerMemory(dir))),
          ),
          Layer.provide(envLayer),
          Layer.provide(VoiceSessionEngine.layerLoopback()),
          Layer.provide(PlatformCrypto.layer),
        ),
        innerScope,
      );
      expect(voiceRegistered).toBe(true);
      yield* Scope.close(innerScope, Exit.void);
      expect(voiceRegistered).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "leaves projectHubVoiceV1 unadvertised and fails open cleanly when VoiceSessionEngine is not installed",
    () =>
      Effect.gen(function* () {
        yield* seedHubs;
        const env = yield* ServerEnvironment.ServerEnvironment;
        const calls = yield* CallService.ProjectHubVoiceCallService;

        const descriptor = yield* env.getDescriptor;
        expect(descriptor.capabilities.projectHubVoiceV1).toBeUndefined();

        const openResult = yield* calls
          .open(VALID_SESSION, { deviceId: "dev-1", roster: [REF_A] })
          .pipe(Effect.result);
        expect(openResult._tag).toBe("Failure");
        if (openResult._tag === "Failure") {
          expect(openResult.failure._tag).toBe("ProjectHubNotEnabledError");
        }
      }).pipe(Effect.provide(makeHarness({ installVoiceEngine: false }))),
  );

  it.effect(
    "allows DPoP media tickets without jkt when SessionStore verifies the session's proof key and rejects unverified/mismatched sessions",
    () =>
      Effect.gen(function* () {
        yield* seedHubs;
        const calls = yield* CallService.ProjectHubVoiceCallService;

        // Open on RPC with DPoP proofKeyThumbprint, redeem on media WS where ticket omits proofKeyThumbprint.
        const opened = yield* calls.open(VALID_SESSION, { deviceId: "dev-1", roster: [REF_A] });
        const { proofKeyThumbprint: _omitted, ...mediaSessionWithoutJkt } = VALID_SESSION;
        const lease = yield* calls.redeemGrant(mediaSessionWithoutJkt, {
          grantToken: opened.grantToken,
          callId: opened.callId,
          epoch: 1,
          deviceId: "dev-1",
        });
        expect(lease.isLive()).toBe(true);
        yield* lease.end();

        // Fail closed when SessionStore reports a different proof key for the session.
        const opened2 = yield* calls.open(
          { ...VALID_SESSION, proofKeyThumbprint: "thumb-mismatch" },
          { deviceId: "dev-1", roster: [REF_A] },
        );
        const rejected = yield* calls
          .redeemGrant(mediaSessionWithoutJkt, {
            grantToken: opened2.grantToken,
            callId: opened2.callId,
            epoch: 1,
            deviceId: "dev-1",
          })
          .pipe(Effect.result);
        expect(rejected._tag).toBe("Failure");
        if (rejected._tag === "Failure") {
          expect(rejected.failure.code).toBe("unauthorized");
        }
      }).pipe(
        Effect.provide(
          makeHarness({
            proofKeysBySession: new Map([[SESSION_1, "thumb-1"]]),
          }),
        ),
      ),
  );

  it.effect(
    "immediately revokes an active voice lease when a rostered project is durably deleted via ProjectService",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const projectLayer = Layer.mergeAll(
          RuntimeLayer.layerProjectService,
          RuntimeLayer.layerEventInfrastructure,
          ProjectStore.layer,
        ).pipe(
          Layer.provideMerge(ProjectEnrichmentService.layer),
          Layer.provideMerge(
            Layer.succeed(WorkspacePaths.WorkspacePaths, {
              normalizeWorkspaceRoot: (workspaceRoot) =>
                Effect.succeed(workspaceRoot.replace(/\/$/, "")),
              resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
                Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
            }),
          ),
          Layer.provideMerge(
            Layer.merge(
              Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
                resolve: () => Effect.succeed(null),
              }),
              Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
                invalidate: () => Effect.void,
                resolvePath: () => Effect.succeed(null),
              }),
            ),
          ),
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provideMerge(ServerSettings.layerTest()),
          Layer.provide(ServerConfig.layerTest(dir, { prefix: "voice-proj-del-" })),
          Layer.provide(Layer.mergeAll(NodeServices.layer, PlatformCrypto.layer)),
        );
        const envLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(ENV_ID),
          registerProjectHubVoice: Effect.void,
        });
        const hubLayer = CallService.layer.pipe(
          Layer.provideMerge(
            ProjectHubConfigService.layer.pipe(Layer.provideMerge(ProjectHubDb.layerMemory(dir))),
          ),
          Layer.provideMerge(envLayer),
          Layer.provideMerge(VoiceSessionEngine.layerLoopback()),
          Layer.provideMerge(projectLayer),
          Layer.provide(PlatformCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const projectService = yield* ProjectService.ProjectService;
          const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
          const calls = yield* CallService.ProjectHubVoiceCallService;

          yield* projectService.create({
            commandId: CommandId.make("cmd:voice-del:create"),
            projectId: PROJ_A,
            title: "Voice Project",
            workspaceRoot: "/tmp/voice-project",
          });
          yield* configs.upsert({
            projectId: PROJ_A,
            enabled: true,
            coordinatorThreadId: THREAD_A,
          });

          const opened = yield* calls.open(VALID_SESSION, { deviceId: "dev-1", roster: [REF_A] });
          const lease = yield* calls.redeemGrant(VALID_SESSION, {
            grantToken: opened.grantToken,
            callId: opened.callId,
            epoch: 1,
            deviceId: "dev-1",
          });
          expect(lease.isLive()).toBe(true);

          yield* projectService.delete({
            commandId: CommandId.make("cmd:voice-del:delete"),
            projectId: PROJ_A,
          });

          expect(yield* Deferred.await(lease.revocation)).toBe("access_revoked");
          expect(lease.isLive()).toBe(false);
        }).pipe(Effect.provide(hubLayer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("re-verifies project existence on heartbeat and revokes if project disappears", () =>
    Effect.gen(function* () {
      const deletedProjects = new Set<ProjectId>();
      yield* Effect.gen(function* () {
        yield* seedHubs;
        const calls = yield* CallService.ProjectHubVoiceCallService;
        const opened = yield* calls.open(VALID_SESSION, { deviceId: "dev-1", roster: [REF_A] });
        const lease = yield* calls.redeemGrant(VALID_SESSION, {
          grantToken: opened.grantToken,
          callId: opened.callId,
          epoch: 1,
          deviceId: "dev-1",
        });

        expect(yield* lease.recordHeartbeat()).toBe(true);
        deletedProjects.add(PROJ_A);
        expect(yield* lease.recordHeartbeat()).toBe(false);
        expect(yield* Deferred.await(lease.revocation)).toBe("access_revoked");
      }).pipe(Effect.provide(makeHarness({ deletedProjects })));
    }),
  );

  it.effect(
    "evicts ended calls, expired abandoned grants, and expired suspended calls from maps",
    () =>
      Effect.gen(function* () {
        yield* seedHubs;
        const calls = yield* CallService.ProjectHubVoiceCallService;

        // 1. Abandoned grant is evicted automatically after 30s TTL without ever calling redeemGrant.
        yield* calls.open(VALID_SESSION, { deviceId: "dev-abandoned", roster: [REF_A] });
        expect(yield* calls.getStats).toEqual({ activeCalls: 1, pendingGrants: 1 });

        // 2. Live call is evicted immediately on lease.end().
        const liveOpen = yield* calls.open(VALID_SESSION, {
          deviceId: "dev-live",
          roster: [REF_A],
        });
        const liveLease = yield* calls.redeemGrant(VALID_SESSION, {
          grantToken: liveOpen.grantToken,
          callId: liveOpen.callId,
          epoch: 1,
          deviceId: "dev-live",
        });
        expect(yield* calls.getStats).toEqual({ activeCalls: 2, pendingGrants: 1 });
        yield* liveLease.end();
        expect(yield* calls.getStats).toEqual({ activeCalls: 1, pendingGrants: 1 });

        // Advance past 30s grant TTL -> abandoned grant & pending call are evicted automatically.
        yield* TestClock.adjust("31 seconds");
        expect(yield* calls.getStats).toEqual({ activeCalls: 0, pendingGrants: 0 });

        // 3. Disconnected/suspended call is evicted automatically after 60s expiry window.
        const discOpen = yield* calls.open(VALID_SESSION, {
          deviceId: "dev-disc",
          roster: [REF_A],
        });
        const discLease = yield* calls.redeemGrant(VALID_SESSION, {
          grantToken: discOpen.grantToken,
          callId: discOpen.callId,
          epoch: 1,
          deviceId: "dev-disc",
        });
        expect(yield* discLease.disconnect()).toBe(true);
        expect(yield* calls.getStats).toEqual({ activeCalls: 1, pendingGrants: 0 });
        yield* TestClock.adjust("61 seconds");
        expect(yield* calls.getStats).toEqual({ activeCalls: 0, pendingGrants: 0 });
      }).pipe(Effect.provide(makeHarness())),
  );

  it.effect(
    "confirm revalidates full roster and rechecks live call epoch immediately before invoking executor",
    () =>
      Effect.gen(function* () {
        let executorCalls = 0;
        let pauseLookupFor: ProjectId | null = null;
        const lookupEntered = yield* Deferred.make<void>();
        const releaseLookup = yield* Deferred.make<void>();

        yield* Effect.gen(function* () {
          yield* seedHubs;
          const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
          const calls = yield* CallService.ProjectHubVoiceCallService;

          // 1. Disabling non-target roster Hub REF_B must reject confirm targeting REF_A.
          const opened1 = yield* calls.open(VALID_SESSION, {
            deviceId: "dev-1",
            roster: [REF_A, REF_B],
          });
          yield* calls.redeemGrant(VALID_SESSION, {
            grantToken: opened1.grantToken,
            callId: opened1.callId,
            epoch: 1,
            deviceId: "dev-1",
          });
          yield* configs.updateExisting({ projectId: PROJ_B, enabled: false });
          const afterDisable = yield* calls
            .confirm(VALID_SESSION, {
              callId: opened1.callId,
              epoch: 1,
              proposalId: "prop-1",
              utteranceId: "u-1",
              target: REF_A,
              action: { kind: "send", text: "Do it" },
            })
            .pipe(Effect.result);
          expect(afterDisable._tag).toBe("Failure");
          expect(executorCalls).toBe(0);

          // 2. Superseding epoch while confirm's async roster verification is in flight must abort before executor.
          yield* configs.updateExisting({ projectId: PROJ_B, enabled: true });
          const opened2 = yield* calls.open(VALID_SESSION, {
            deviceId: "dev-1",
            roster: [REF_A, REF_B],
          });
          yield* calls.redeemGrant(VALID_SESSION, {
            grantToken: opened2.grantToken,
            callId: opened2.callId,
            epoch: 1,
            deviceId: "dev-1",
          });

          pauseLookupFor = PROJ_B;
          const confirmFiber = yield* calls
            .confirm(VALID_SESSION, {
              callId: opened2.callId,
              epoch: 1,
              proposalId: "prop-2",
              utteranceId: "u-2",
              target: REF_A,
              action: { kind: "send", text: "Race check" },
            })
            .pipe(Effect.result, Effect.forkChild);

          yield* Deferred.await(lookupEntered);
          pauseLookupFor = null;

          // Supersede epoch 1 -> epoch 2 while confirm is awaiting async roster lookup.
          const reopened = yield* calls.open(VALID_SESSION, {
            callId: opened2.callId,
            deviceId: "dev-2",
            roster: [REF_A, REF_B],
          });
          expect(reopened.epoch).toBe(2);

          yield* Deferred.succeed(releaseLookup, undefined);
          const raceResult = yield* Fiber.join(confirmFiber);
          expect(raceResult._tag).toBe("Failure");
          if (raceResult._tag === "Failure") {
            expect(raceResult.failure._tag).toBe("ProjectHubConflictError");
          }
          expect(executorCalls).toBe(0);
        }).pipe(
          Effect.provide(
            makeHarness({
              onProjectLookup: (id) =>
                pauseLookupFor === id
                  ? Deferred.succeed(lookupEntered, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseLookup)),
                    )
                  : Effect.void,
              callOptions: {
                confirmExecutor: ({ callId, epoch, request }) => {
                  executorCalls += 1;
                  return Effect.succeed({
                    callId,
                    epoch,
                    proposalId: request.proposalId,
                    target: request.target,
                    status: "queued",
                    deliveryId: "deliv-confirm",
                    runId: RunId.make("run-confirm"),
                  });
                },
              },
            }),
          ),
        );
      }),
  );

  it.effect(
    "allows DPoP grant redemption and resume across rotated sessionIds for the same proofKeyThumbprint and subject",
    () =>
      Effect.gen(function* () {
        yield* seedHubs;
        const calls = yield* CallService.ProjectHubVoiceCallService;

        const session1: CallService.VoiceCallActorSession = {
          sessionId: SESSION_1,
          subject: "cloud-connect",
          method: "dpop-access-token",
          scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
          proofKeyThumbprint: "thumb-rotated",
        };
        const rotatedMediaSession2: CallService.VoiceCallActorSession = {
          sessionId: SESSION_2,
          subject: "cloud-connect",
          method: "dpop-access-token",
          scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
        };
        const session3Id = AuthSessionId.make("session-3");
        const rotatedMediaSession3: CallService.VoiceCallActorSession = {
          sessionId: session3Id,
          subject: "cloud-connect",
          method: "dpop-access-token",
          scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
        };

        const opened = yield* calls.open(session1, { deviceId: "dev-1", roster: [REF_A] });
        const lease = yield* calls.redeemGrant(rotatedMediaSession2, {
          grantToken: opened.grantToken,
          callId: opened.callId,
          epoch: opened.epoch,
          deviceId: "dev-1",
        });
        expect(lease.isLive()).toBe(true);
        expect(lease.sessionId).toBe(SESSION_2);

        expect(yield* lease.suspend("route")).toBe(true);
        expect(lease.isLive()).toBe(false);

        yield* lease.resume(rotatedMediaSession3);
        expect(lease.isLive()).toBe(true);
        yield* lease.end();
      }).pipe(
        Effect.provide(
          makeHarness({
            proofKeysBySession: new Map([
              [SESSION_1, "thumb-rotated"],
              [SESSION_2, "thumb-rotated"],
              [AuthSessionId.make("session-3"), "thumb-rotated"],
            ]),
          }),
        ),
      ),
  );

  it.effect(
    "rejects rotated sessionId when proofKeyThumbprint, subject, deviceId, or non-DPoP sessionId mismatches",
    () =>
      Effect.gen(function* () {
        yield* seedHubs;
        const calls = yield* CallService.ProjectHubVoiceCallService;
        const sessionOtherKey = AuthSessionId.make("session-other-key");
        const sessionNoKey = AuthSessionId.make("session-no-key");

        const dpopSession1: CallService.VoiceCallActorSession = {
          sessionId: SESSION_1,
          subject: "cloud-connect",
          method: "dpop-access-token",
          scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
          proofKeyThumbprint: "thumb-1",
        };
        const dpopMismatchCases: ReadonlyArray<{
          readonly session: CallService.VoiceCallActorSession;
          readonly deviceId: string;
        }> = [
          // Different DPoP key resolved from SessionStore
          {
            session: {
              sessionId: sessionOtherKey,
              subject: "cloud-connect",
              method: "dpop-access-token",
              scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
            },
            deviceId: "dev-1",
          },
          // Same DPoP key, different subject
          {
            session: {
              sessionId: SESSION_2,
              subject: "different-subject",
              method: "dpop-access-token",
              scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
            },
            deviceId: "dev-1",
          },
          // Same DPoP key and subject, different deviceId
          {
            session: {
              sessionId: SESSION_2,
              subject: "cloud-connect",
              method: "dpop-access-token",
              scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
            },
            deviceId: "dev-other",
          },
          // SessionStore confirms no proof key for incoming session (fail closed)
          {
            session: {
              sessionId: sessionNoKey,
              subject: "cloud-connect",
              method: "browser-session-cookie",
              scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
            },
            deviceId: "dev-1",
          },
        ];

        for (const testCase of dpopMismatchCases) {
          const opened = yield* calls.open(dpopSession1, { deviceId: "dev-1", roster: [REF_A] });
          const res = yield* calls
            .redeemGrant(testCase.session, {
              grantToken: opened.grantToken,
              callId: opened.callId,
              epoch: opened.epoch,
              deviceId: testCase.deviceId,
            })
            .pipe(Effect.result);
          expect(res._tag).toBe("Failure");
          if (res._tag === "Failure") {
            expect(res.failure.code).toBe("unauthorized");
          }
        }

        // Non-DPoP cookie session must still require exact sessionId match.
        const cookieSession1: CallService.VoiceCallActorSession = {
          sessionId: sessionNoKey,
          subject: "browser",
          method: "browser-session-cookie",
          scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
        };
        const cookieSession2: CallService.VoiceCallActorSession = {
          sessionId: AuthSessionId.make("session-cookie-2"),
          subject: "browser",
          method: "browser-session-cookie",
          scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
        };
        const openedCookie = yield* calls.open(cookieSession1, {
          deviceId: "dev-1",
          roster: [REF_A],
        });
        const cookieMismatch = yield* calls
          .redeemGrant(cookieSession2, {
            grantToken: openedCookie.grantToken,
            callId: openedCookie.callId,
            epoch: openedCookie.epoch,
            deviceId: "dev-1",
          })
          .pipe(Effect.result);
        expect(cookieMismatch._tag).toBe("Failure");
        if (cookieMismatch._tag === "Failure") {
          expect(cookieMismatch.failure.code).toBe("unauthorized");
        }
      }).pipe(
        Effect.provide(
          makeHarness({
            proofKeysBySession: new Map<AuthSessionId, string | undefined>([
              [SESSION_1, "thumb-1"],
              [SESSION_2, "thumb-1"],
              [AuthSessionId.make("session-other-key"), "thumb-2"],
              [AuthSessionId.make("session-no-key"), undefined],
              [AuthSessionId.make("session-cookie-2"), undefined],
            ]),
          }),
        ),
      ),
  );

  it.effect(
    "scopes session revocation to the affected sessionId without killing independent same-key calls, while device-wide revocation terminates all sessions",
    () =>
      Effect.gen(function* () {
        const sessionChanges = yield* Queue.unbounded<SessionStore.SessionCredentialChange>();
        const session3Id = AuthSessionId.make("session-3");
        const otherSessionId = AuthSessionId.make("session-other-device");
        yield* Effect.gen(function* () {
          yield* seedHubs;
          const calls = yield* CallService.ProjectHubVoiceCallService;

          const dpop1: CallService.VoiceCallActorSession = {
            sessionId: SESSION_1,
            subject: "cloud-connect",
            method: "dpop-access-token",
            scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
            proofKeyThumbprint: "thumb-1",
          };
          const dpop2Media: CallService.VoiceCallActorSession = {
            sessionId: SESSION_2,
            subject: "cloud-connect",
            method: "dpop-access-token",
            scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
          };
          const dpop3Media: CallService.VoiceCallActorSession = {
            sessionId: session3Id,
            subject: "cloud-connect",
            method: "dpop-access-token",
            scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
          };
          const otherDevice: CallService.VoiceCallActorSession = {
            sessionId: otherSessionId,
            subject: "cloud-connect",
            method: "dpop-access-token",
            scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
            proofKeyThumbprint: "thumb-other-device",
          };

          // Call A stays on SESSION_1; Call B is opened on SESSION_1 then redeemed on rotated SESSION_2.
          const openedA = yield* calls.open(dpop1, { deviceId: "dev-a", roster: [REF_A] });
          const leaseA = yield* calls.redeemGrant(dpop1, {
            grantToken: openedA.grantToken,
            callId: openedA.callId,
            epoch: openedA.epoch,
            deviceId: "dev-a",
          });
          const openedB = yield* calls.open(dpop1, { deviceId: "dev-b", roster: [REF_A] });
          const leaseB = yield* calls.redeemGrant(dpop2Media, {
            grantToken: openedB.grantToken,
            callId: openedB.callId,
            epoch: openedB.epoch,
            deviceId: "dev-b",
          });
          expect(leaseB.sessionId).toBe(SESSION_2);

          const openedOther = yield* calls.open(otherDevice, {
            deviceId: "dev-other",
            roster: [REF_B],
          });
          const leaseOther = yield* calls.redeemGrant(otherDevice, {
            grantToken: openedOther.grantToken,
            callId: openedOther.callId,
            epoch: openedOther.epoch,
            deviceId: "dev-other",
          });

          // Closing/revoking expired SESSION_1 revokes ONLY Call A; Call B (running on fresh SESSION_2) survives.
          yield* Queue.offer(sessionChanges, { type: "clientRemoved", sessionId: SESSION_1 });
          expect(yield* Deferred.await(leaseA.revocation)).toBe("access_revoked");
          expect(leaseA.isLive()).toBe(false);
          expect(leaseB.isLive()).toBe(true);
          expect(yield* calls.revokeSession(SESSION_1, "access_revoked")).toBe(0);
          expect(leaseB.isLive()).toBe(true);

          // Suspending Call B and resuming on rotated SESSION_3 re-pins it to SESSION_3 so SESSION_2 removal won't kill it.
          expect(yield* leaseB.suspend("route")).toBe(true);
          yield* leaseB.resume(dpop3Media);
          expect(leaseB.isLive()).toBe(true);

          yield* Queue.offer(sessionChanges, { type: "clientRemoved", sessionId: SESSION_2 });
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(leaseB.isLive()).toBe(true);

          // Device-wide revocation (revokeByProofKey emits clientRemoved for every affected sessionId, including SESSION_3) terminates Call B.
          yield* Queue.offer(sessionChanges, { type: "clientRemoved", sessionId: session3Id });
          expect(yield* Deferred.await(leaseB.revocation)).toBe("access_revoked");
          expect(leaseB.isLive()).toBe(false);

          // Unrelated DPoP device remains unaffected.
          expect(leaseOther.isLive()).toBe(true);
          yield* leaseOther.end();
        }).pipe(
          Effect.provide(
            makeHarness({
              sessionChanges,
              proofKeysBySession: new Map([
                [SESSION_1, "thumb-1"],
                [SESSION_2, "thumb-1"],
                [session3Id, "thumb-1"],
                [otherSessionId, "thumb-other-device"],
              ]),
            }),
          ),
        );
      }),
  );
});

it.effect("selects before grant and keeps paid spend across epochs", () =>
  Effect.gen(function* () {
    yield* seedHubs;
    const calls = yield* CallService.ProjectHubVoiceCallService;
    const input = {
      deviceId: "dev",
      roster: [REF_A],
      speech: { consentOpenAIRealtimeAndCascade: true },
    };
    const grant = yield* calls.open(VALID_SESSION, input);
    expect(grant.capabilities.engine).toBe("openai-realtime");
    const first = yield* calls.redeemGrant(VALID_SESSION, { ...grant, deviceId: "dev" });
    const plan = first.realtime!;
    expect(yield* plan.limits).toEqual({ minutes: 10, usd: 1 });
    plan.budget.reserve(yield* plan.limits, 0.6, 1000, 0)!(0.55);
    const next = yield* calls.open(VALID_SESSION, { ...input, callId: grant.callId });
    const second = yield* calls.redeemGrant(VALID_SESSION, { ...next, deviceId: "dev" });
    expect(
      second.realtime!.budget.reserve(yield* second.realtime!.limits, 0.5, 1000, 1000),
    ).toBeUndefined();
  }).pipe(Effect.provide(makeHarness({ realtimeAvailable: true }))),
);
it.effect.each(["spend", "elapsed"])(
  "retains %s through a cascade epoch without occupying the slot",
  (limit) =>
    Effect.gen(function* () {
      yield* seedHubs;
      const calls = yield* CallService.ProjectHubVoiceCallService;
      const open = Effect.fnUntraced(function* (deviceId: string, callId?: string, paid = true) {
        const grant = yield* calls.open(VALID_SESSION, {
          deviceId,
          roster: [REF_A],
          ...(callId ? { callId } : {}),
          ...(paid ? { speech: { consentOpenAIRealtimeAndCascade: true } } : {}),
        });
        return yield* calls.redeemGrant(VALID_SESSION, { ...grant, deviceId });
      });
      const first = yield* open("dev");
      const plan = first.realtime!;
      plan.budget.reserve(yield* plan.limits, 0.6, 1000, 0)!(0.55);
      expect((yield* open("dev", first.callId, false)).realtime).toBeUndefined();
      const other = yield* open("other");
      expect(other.realtime!.budget.reason).toBeUndefined();
      yield* other.end();
      yield* TestClock.adjust("2 seconds");
      const next = (yield* open("dev", first.callId)).realtime!;
      expect(
        next.budget.reserve(
          yield* next.limits,
          limit === "spend" ? 0.5 : 0.1,
          1000,
          limit === "elapsed" ? 600000 : 2000,
        ),
      ).toBeUndefined();
      expect(next.budget.reason).toBe("budget");
    }).pipe(Effect.provide(makeHarness({ realtimeAvailable: true }))),
);
it.effect("keeps older clients on cascade even with a key", () =>
  Effect.gen(function* () {
    yield* seedHubs;
    const calls = yield* CallService.ProjectHubVoiceCallService;
    const grant = yield* calls.open(VALID_SESSION, { deviceId: "dev", roster: [REF_A] });
    expect(grant.capabilities.voices).toBe("per-speaker");
  }).pipe(Effect.provide(makeHarness({ realtimeAvailable: true }))),
);
it.effect("reserves every Standup Hub until disconnect or End", () =>
  Effect.gen(function* () {
    yield* seedHubs;
    const calls = yield* CallService.ProjectHubVoiceCallService;
    const open = Effect.fnUntraced(function* (deviceId: string, roster: ProjectHubVoiceHubRef[]) {
      const grant = yield* calls.open(VALID_SESSION, {
        deviceId,
        roster,
        speech: { consentOpenAIRealtimeAndCascade: true },
      });
      return yield* calls.redeemGrant(VALID_SESSION, { ...grant, deviceId });
    });
    const first = yield* open("one", [REF_A, REF_B]);
    expect((yield* open("two", [REF_B])).realtime?.budget.reason).toBe("paid-call-active");
    yield* first.disconnect();
    const second = yield* open("three", [REF_B]);
    expect(second.realtime!.budget.reason).toBeUndefined();
    yield* first.resume(VALID_SESSION);
    expect(first.realtime!.budget.reason).toBe("paid-call-active");
    yield* second.end();
    expect((yield* open("four", [REF_B])).realtime!.budget.reason).toBeUndefined();
  }).pipe(Effect.provide(makeHarness({ realtimeAvailable: true }))),
);
it.effect("does not report a missing key when cascade is configured", () =>
  Effect.gen(function* () {
    yield* seedHubs;
    const calls = yield* CallService.ProjectHubVoiceCallService;
    const grant = yield* calls.open(VALID_SESSION, {
      deviceId: "dev",
      roster: [REF_A],
      speech: { consentOpenAIRealtimeAndCascade: true },
    });
    const lease = yield* calls.redeemGrant(VALID_SESSION, { ...grant, deviceId: "dev" });
    expect(lease.realtime).toBeUndefined();
  }).pipe(Effect.provide(makeHarness())),
);

it.effect("explains a missing key only for a consented realtime grant", () =>
  Effect.gen(function* () {
    yield* seedHubs;
    const calls = yield* CallService.ProjectHubVoiceCallService;
    const input = { deviceId: "dev", roster: [REF_A] };
    const plain = yield* calls.open(VALID_SESSION, input);
    expect(plain.capabilities.fallbackReason).toBeUndefined();
    const consented = yield* calls.open(VALID_SESSION, {
      ...input,
      callId: plain.callId,
      speech: { consentOpenAIRealtimeAndCascade: true },
    });
    expect(consented.capabilities.fallbackReason).toBe("missing-key");
  }).pipe(Effect.provide(makeHarness({ realtimeAvailable: false }))),
);
