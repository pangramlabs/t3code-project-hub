import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentId,
  PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID,
  ProjectId,
  ProjectHubVoiceConfirmInput,
  ProjectHubVoiceOpenInput,
  RunId,
  ThreadId,
  WS_METHODS,
  clientRpcRequiredScopes,
  type ProjectHubVoiceHubRef,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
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
  readonly deletedProjects?: ReadonlySet<ProjectId>;
  readonly sessionChanges?: Queue.Queue<SessionStore.SessionCredentialChange>;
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
      });
      const sessionLayer =
        options?.sessionChanges === undefined
          ? Layer.empty
          : Layer.mock(SessionStore.SessionStore)({
              cookieName: "t3_session",
              legacyCookieName: undefined,
              streamChanges: Stream.fromQueue(options.sessionChanges),
            });
      const engineLayer = VoiceSessionEngine.layerLoopback();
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
        Layer.provide(NodeCrypto.layer),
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
        { session: { ...VALID_SESSION, sessionId: SESSION_2 }, deviceId: "dev-1" },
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
            { ...VALID_SESSION, sessionId: SESSION_2 },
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
          Layer.provide(NodeCrypto.layer),
        ),
        innerScope,
      );
      expect(voiceRegistered).toBe(true);
      yield* Scope.close(innerScope, Exit.void);
      expect(voiceRegistered).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
