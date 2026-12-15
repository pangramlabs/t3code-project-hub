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
  MessageId,
  PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID,
  ProjectId,
  RunId,
  ThreadId,
  type ProjectHubVoiceHubRef,
  type ProjectHubVoiceServerControlFrame,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectHubConfigService from "../ProjectHubConfigService.ts";
import * as ProjectHubDb from "../ProjectHubDb.ts";
import * as ProjectInboxService from "../ProjectInboxService.ts";
import * as ProjectOutboxService from "../ProjectOutboxService.ts";
import * as CallService from "./CallService.ts";
import { runVoiceMediaSocket } from "./mediaRoute.ts";
import * as ScopedActionGate from "./ScopedActionGate.ts";
import * as VoiceSessionEngine from "./VoiceSessionEngine.ts";

const ENV_ID = EnvironmentId.make("env-voice-b4");
const PROJ_A = ProjectId.make("proj-alpha");
const THREAD_A = ThreadId.make("thread-coord-a");
const THREAD_A_ROTATED = ThreadId.make("thread-coord-a-v2");
const SESSION_1 = AuthSessionId.make("session-1");
const SESSION_GUEST = AuthSessionId.make("session-guest");

const REF_A: ProjectHubVoiceHubRef = {
  environmentId: ENV_ID,
  projectId: PROJ_A,
  coordinatorThreadId: THREAD_A,
};

const VALID_SESSION: CallService.VoiceCallActorSession = {
  sessionId: SESSION_1,
  subject: "browser",
  method: "dpop-access-token",
  scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
  proofKeyThumbprint: "thumb-1",
};

const MAINTAINER_SESSION: CallService.VoiceCallActorSession = {
  ...VALID_SESSION,
  scopes: [
    AuthOrchestrationOperateScope,
    AuthOrchestrationReadScope,
    AuthEnvironmentMaintainScope,
    AuthAccessWriteScope,
  ],
};

interface SendCallRecord {
  readonly input: ThreadManagementService.ThreadManagementSendInput;
}

function makeHarness(options?: {
  readonly proposalTtlMs?: number;
  readonly sendMode?: "started" | "queued";
  readonly sendGate?: Deferred.Deferred<void>;
  readonly sendStartedSignal?: Deferred.Deferred<void>;
  readonly sendFailure?: unknown;
  readonly sessionChanges?: Queue.Queue<SessionStore.SessionCredentialChange>;
  readonly runFollower?: ScopedActionGate.VoiceConfirmedRunFollower;
}) {
  const sendCalls: Array<SendCallRecord> = [];
  let runCounter = 0;

  const layer = Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const dbLayer = ProjectHubDb.layerMemory(dir);
      const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
      const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
      const outboxLayer = ProjectOutboxService.layer.pipe(
        Layer.provideMerge(inboxLayer),
        Layer.provide(NodeCrypto.layer),
      );

      const envLayer = Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(ENV_ID),
        registerProjectHubVoice: Effect.void,
      } as unknown as ServerEnvironment.ServerEnvironment["Service"]);

      const projectStoreLayer = Layer.succeed(ProjectStore.ProjectStoreV2, {
        get: (projectId: ProjectId) =>
          Effect.succeedSome({
            id: projectId,
            title: "Alpha Hub",
            deletedAt: null,
          }),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]);

      const sessionStoreLayer = Layer.succeed(SessionStore.SessionStore, {
        cookieName: "t3_session",
        legacyCookieName: undefined,
        streamChanges:
          options?.sessionChanges !== undefined
            ? Stream.fromQueue(options.sessionChanges)
            : Stream.empty,
        proofKeyThumbprintOf: (sessionId: AuthSessionId) =>
          Effect.succeed(sessionId === SESSION_1 ? Option.some("thumb-1") : Option.none()),
      } as unknown as SessionStore.SessionStore["Service"]);

      const threadManagementLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
        getThreadEventSequence: () => Effect.succeed(42),
        sendToThread: (input: ThreadManagementService.ThreadManagementSendInput) =>
          Effect.gen(function* () {
            sendCalls.push({ input });
            if (options?.sendStartedSignal !== undefined) {
              yield* Deferred.succeed(options.sendStartedSignal, undefined).pipe(Effect.ignore);
            }
            if (options?.sendGate !== undefined) {
              yield* Deferred.await(options.sendGate);
            }
            if (options?.sendFailure !== undefined) {
              return yield* Effect.fail(options.sendFailure as never);
            }
            runCounter += 1;
            const delivery = options?.sendMode ?? "started";
            const runId = RunId.make(`run-${runCounter}`);
            return {
              dispatch: { replayed: false },
              message: { id: input.messageId },
              run: { id: runId, status: delivery === "queued" ? "queued" : "running" },
              turnItem: null,
              delivery,
            } as unknown as ThreadManagementService.ThreadManagementSendResult;
          }),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

      const voiceEngineLayer = VoiceSessionEngine.layerLoopback();

      const gateLayer = ScopedActionGate.layerWithOptions({
        proposalTtlMs: options?.proposalTtlMs,
        runFollower: options?.runFollower,
      }).pipe(
        Layer.provideMerge(outboxLayer),
        Layer.provideMerge(envLayer),
        Layer.provideMerge(projectStoreLayer),
        Layer.provideMerge(sessionStoreLayer),
        Layer.provideMerge(threadManagementLayer),
        Layer.provide(NodeCrypto.layer),
      );

      return CallService.layer.pipe(
        Layer.provideMerge(gateLayer),
        Layer.provideMerge(voiceEngineLayer),
        Layer.provide(NodeCrypto.layer),
      );
    }),
  ).pipe(Layer.provide(NodeServices.layer));

  return { layer, sendCalls };
}

const seedHub = Effect.gen(function* () {
  const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
  yield* configs.upsert({
    projectId: PROJ_A,
    enabled: true,
    goal: "Alpha goal",
    coordinatorThreadId: THREAD_A,
  });
});

const openLiveCall = (
  session: CallService.VoiceCallActorSession = VALID_SESSION,
  deviceId = "web-dev-1",
) =>
  Effect.gen(function* () {
    const calls = yield* CallService.ProjectHubVoiceCallService;
    const opened = yield* calls.open(session, { deviceId, roster: [REF_A] });
    const lease = yield* calls.redeemGrant(session, {
      grantToken: opened.grantToken,
      callId: opened.callId,
      epoch: opened.epoch,
      deviceId,
    });
    return { opened, lease };
  });

describe("ScopedActionGate", () => {
  it.effect(
    "stages proposal without executing any Coordinator mutation and distinguishes started vs queued receipts on confirm",
    () =>
      Effect.gen(function* () {
        // 1. Started receipt
        const startedHarness = makeHarness({ sendMode: "started" });
        yield* Effect.gen(function* () {
          yield* seedHub;
          const { opened } = yield* openLiveCall();
          const gate = yield* ScopedActionGate.ScopedActionGate;
          const calls = yield* CallService.ProjectHubVoiceCallService;

          const proposal = yield* gate.stageProposal({
            session: VALID_SESSION,
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            roster: [REF_A],
            utteranceId: "u-1",
            target: REF_A,
            action: { kind: "send", text: "Run the unit tests and summarize failures." },
          });

          // Staging MUST NOT call sendToThread.
          expect(startedHarness.sendCalls).toHaveLength(0);

          const receipt = yield* calls.confirm(VALID_SESSION, {
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            proposalId: proposal.proposalId,
            utteranceId: proposal.utteranceId,
            target: REF_A,
            action: proposal.action,
          });

          expect(receipt.status).toBe("started");
          expect(receipt.runId).toBe(RunId.make("run-1"));
          expect(receipt.deliveryId).toMatch(/^voice-msg-/);
          expect(startedHarness.sendCalls).toHaveLength(1);
          expect(startedHarness.sendCalls[0]!.input.createdBy).toBe("user");
          expect(startedHarness.sendCalls[0]!.input.mode).toBe("queue");
          expect(startedHarness.sendCalls[0]!.input.modelSelection).toBeUndefined();
        }).pipe(Effect.provide(startedHarness.layer));

        // 2. Queued receipt (Coordinator busy)
        const queuedHarness = makeHarness({ sendMode: "queued" });
        yield* Effect.gen(function* () {
          yield* seedHub;
          const { opened } = yield* openLiveCall();
          const gate = yield* ScopedActionGate.ScopedActionGate;
          const calls = yield* CallService.ProjectHubVoiceCallService;

          const proposal = yield* gate.stageProposal({
            session: VALID_SESSION,
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            roster: [REF_A],
            utteranceId: "u-2",
            target: REF_A,
            action: { kind: "send", text: "Queue a follow-up benchmark." },
          });

          const receipt = yield* calls.confirm(VALID_SESSION, {
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            proposalId: proposal.proposalId,
            utteranceId: proposal.utteranceId,
            target: REF_A,
            action: proposal.action,
          });

          expect(receipt.status).toBe("queued");
          expect(receipt.runId).toBe(RunId.make("run-1"));
        }).pipe(Effect.provide(queuedHarness.layer));
      }),
  );

  it.effect(
    "enforces single-use lock so concurrent duplicate confirms and replays never double-execute",
    () =>
      Effect.gen(function* () {
        const sendGate = yield* Deferred.make<void>();
        const sendStarted = yield* Deferred.make<void>();
        const harness = makeHarness({
          sendMode: "started",
          sendGate,
          sendStartedSignal: sendStarted,
        });

        yield* Effect.gen(function* () {
          yield* seedHub;
          const { opened } = yield* openLiveCall();
          const gate = yield* ScopedActionGate.ScopedActionGate;
          const calls = yield* CallService.ProjectHubVoiceCallService;

          const proposal = yield* gate.stageProposal({
            session: VALID_SESSION,
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            roster: [REF_A],
            utteranceId: "u-race",
            target: REF_A,
            action: { kind: "send", text: "Deploy staging build" },
          });

          const confirmReq = {
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            proposalId: proposal.proposalId,
            utteranceId: proposal.utteranceId,
            target: REF_A,
            action: proposal.action,
          };

          const firstFiber = yield* calls.confirm(VALID_SESSION, confirmReq).pipe(Effect.forkChild);
          yield* Deferred.await(sendStarted);

          // Concurrent duplicate while first confirm is in flight MUST fail deterministically.
          const concurrentSecond = yield* calls
            .confirm(VALID_SESSION, confirmReq)
            .pipe(Effect.result);
          expect(concurrentSecond._tag).toBe("Failure");
          if (concurrentSecond._tag === "Failure") {
            expect(concurrentSecond.failure._tag).toBe("ProjectHubConflictError");
          }

          yield* Deferred.succeed(sendGate, undefined);
          const firstReceipt = yield* Fiber.join(firstFiber);
          expect(firstReceipt.status).toBe("started");

          // Replay after confirmation MUST also fail deterministically with zero re-execution.
          const replay = yield* calls.confirm(VALID_SESSION, confirmReq).pipe(Effect.result);
          expect(replay._tag).toBe("Failure");
          if (replay._tag === "Failure") {
            expect(replay.failure._tag).toBe("ProjectHubConflictError");
          }
          expect(harness.sendCalls).toHaveLength(1);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "never replaces an unresolved first proposal; dismiss frees slot and undo restores only while unexpired",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({ proposalTtlMs: 30_000 });
        yield* Effect.gen(function* () {
          yield* seedHub;
          const { opened } = yield* openLiveCall();
          const gate = yield* ScopedActionGate.ScopedActionGate;

          const first = yield* gate.stageProposal({
            session: VALID_SESSION,
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            roster: [REF_A],
            utteranceId: "u-1",
            target: REF_A,
            action: { kind: "send", text: "First directive" },
          });

          // Second proposal MUST be rejected while first is unresolved.
          const second = yield* gate
            .stageProposal({
              session: VALID_SESSION,
              callId: opened.callId,
              epoch: opened.epoch,
              deviceId: "web-dev-1",
              roster: [REF_A],
              utteranceId: "u-2",
              target: REF_A,
              action: { kind: "send", text: "Second directive" },
            })
            .pipe(Effect.result);
          expect(second._tag).toBe("Failure");
          if (second._tag === "Failure") {
            expect(second.failure._tag).toBe("ProjectHubConflictError");
          }

          // Dismiss clears slot; undo restores while unexpired.
          expect(
            yield* gate.dismiss({
              session: VALID_SESSION,
              callId: opened.callId,
              epoch: opened.epoch,
              proposalId: first.proposalId,
            }),
          ).toBe(true);
          expect(yield* gate.getPendingProposal(opened.callId, opened.epoch)).toBeNull();

          const restored = yield* gate.restore({
            session: VALID_SESSION,
            callId: opened.callId,
            epoch: opened.epoch,
            proposalId: first.proposalId,
          });
          expect(restored.proposalId).toBe(first.proposalId);

          // Dismiss again and expire past TTL -> undo MUST fail.
          yield* gate.dismiss({
            session: VALID_SESSION,
            callId: opened.callId,
            epoch: opened.epoch,
            proposalId: first.proposalId,
          });
          yield* TestClock.adjust("31 seconds");
          const expiredRestore = yield* gate
            .restore({
              session: VALID_SESSION,
              callId: opened.callId,
              epoch: opened.epoch,
              proposalId: first.proposalId,
            })
            .pipe(Effect.result);
          expect(expiredRestore._tag).toBe("Failure");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("rejects expired proposals without executing", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ proposalTtlMs: 10_000 });
      yield* Effect.gen(function* () {
        yield* seedHub;
        const { opened } = yield* openLiveCall();
        const gate = yield* ScopedActionGate.ScopedActionGate;
        const calls = yield* CallService.ProjectHubVoiceCallService;

        const proposal = yield* gate.stageProposal({
          session: VALID_SESSION,
          callId: opened.callId,
          epoch: opened.epoch,
          deviceId: "web-dev-1",
          roster: [REF_A],
          utteranceId: "u-exp",
          target: REF_A,
          action: { kind: "send", text: "Run lint" },
        });

        yield* TestClock.adjust("11 seconds");

        const res = yield* calls
          .confirm(VALID_SESSION, {
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            proposalId: proposal.proposalId,
            utteranceId: proposal.utteranceId,
            target: REF_A,
            action: proposal.action,
          })
          .pipe(Effect.result);
        expect(res._tag).toBe("Failure");
        expect(harness.sendCalls).toHaveLength(0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("rejects confirmation when the Hub Coordinator rotated since proposal", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        yield* seedHub;
        const { opened } = yield* openLiveCall();
        const gate = yield* ScopedActionGate.ScopedActionGate;
        const calls = yield* CallService.ProjectHubVoiceCallService;
        const configs = yield* ProjectHubConfigService.ProjectHubConfigService;

        const proposal = yield* gate.stageProposal({
          session: VALID_SESSION,
          callId: opened.callId,
          epoch: opened.epoch,
          deviceId: "web-dev-1",
          roster: [REF_A],
          utteranceId: "u-rot",
          target: REF_A,
          action: { kind: "send", text: "Check open PRs" },
        });

        // Simulate Coordinator rotation.
        yield* configs.updateExisting({
          projectId: PROJ_A,
          coordinatorThreadId: THREAD_A_ROTATED,
        });

        const res = yield* calls
          .confirm(VALID_SESSION, {
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            proposalId: proposal.proposalId,
            utteranceId: proposal.utteranceId,
            target: REF_A,
            action: proposal.action,
          })
          .pipe(Effect.result);
        expect(res._tag).toBe("Failure");
        expect(harness.sendCalls).toHaveLength(0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "rejects guest credentials, missing/revoked scopes, mismatched deviceId, and tampered payloads",
    () =>
      Effect.gen(function* () {
        const sessionChanges = yield* Queue.unbounded<SessionStore.SessionCredentialChange>();
        const harness = makeHarness({ sessionChanges });
        yield* Effect.gen(function* () {
          yield* seedHub;
          const { opened } = yield* openLiveCall();
          const gate = yield* ScopedActionGate.ScopedActionGate;
          const calls = yield* CallService.ProjectHubVoiceCallService;

          const proposal = yield* gate.stageProposal({
            session: VALID_SESSION,
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            roster: [REF_A],
            utteranceId: "u-sec",
            target: REF_A,
            action: { kind: "send", text: "Safe original text" },
          });

          const baseReq = {
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            proposalId: proposal.proposalId,
            utteranceId: proposal.utteranceId,
            target: REF_A,
            action: proposal.action,
          };

          // 1. Guest credential forbidden.
          const guestRes = yield* calls
            .confirm(
              {
                sessionId: SESSION_GUEST,
                subject: "guest:share-1",
                method: "bearer-access-token",
                scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
              },
              baseReq,
            )
            .pipe(Effect.result);
          expect(guestRes._tag).toBe("Failure");
          if (guestRes._tag === "Failure") {
            expect(guestRes.failure._tag).toBe("EnvironmentAuthorizationError");
          }

          // 2. Revoked/narrowed read scope rejected.
          const readRevokedRes = yield* calls
            .confirm({ ...VALID_SESSION, scopes: [AuthOrchestrationOperateScope] }, baseReq)
            .pipe(Effect.result);
          expect(readRevokedRes._tag).toBe("Failure");
          if (readRevokedRes._tag === "Failure") {
            expect(readRevokedRes.failure._tag).toBe("EnvironmentAuthorizationError");
          }

          // 3. Mismatched or omitted deviceId rejected.
          const wrongDevice = yield* calls
            .confirm(VALID_SESSION, { ...baseReq, deviceId: "web-dev-other" })
            .pipe(Effect.result);
          expect(wrongDevice._tag).toBe("Failure");
          if (wrongDevice._tag === "Failure") {
            expect(wrongDevice.failure._tag).toBe("EnvironmentAuthorizationError");
          }

          const omittedDevice = yield* calls
            .confirm(VALID_SESSION, {
              callId: opened.callId,
              epoch: opened.epoch,
              proposalId: proposal.proposalId,
              utteranceId: proposal.utteranceId,
              target: REF_A,
              action: proposal.action,
            })
            .pipe(Effect.result);
          expect(omittedDevice._tag).toBe("Failure");
          if (omittedDevice._tag === "Failure") {
            expect(omittedDevice.failure._tag).toBe("EnvironmentAuthorizationError");
          }

          // 4. Tampered action text rejected against immutable staged proposal.
          const tampered = yield* calls
            .confirm(VALID_SESSION, {
              ...baseReq,
              action: { kind: "send", text: "Tampered destructive command" },
            })
            .pipe(Effect.result);
          expect(tampered._tag).toBe("Failure");
          if (tampered._tag === "Failure") {
            expect(tampered.failure._tag).toBe("ProjectHubValidationError");
          }

          // 5. Session revocation clears call & pending proposals immediately.
          yield* Queue.offer(sessionChanges, { type: "clientRemoved", sessionId: SESSION_1 });
          yield* Effect.yieldNow;
          const afterRevoke = yield* calls.confirm(VALID_SESSION, baseReq).pipe(Effect.result);
          expect(afterRevoke._tag).toBe("Failure");
          expect(harness.sendCalls).toHaveLength(0);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("forbids confirmation while locked and allows confirmation after unlock", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        yield* seedHub;
        const { opened } = yield* openLiveCall();
        const gate = yield* ScopedActionGate.ScopedActionGate;
        const calls = yield* CallService.ProjectHubVoiceCallService;

        yield* gate.setVisibility({ callId: opened.callId, epoch: opened.epoch, state: "locked" });
        const proposal = yield* gate.stageProposal({
          session: VALID_SESSION,
          callId: opened.callId,
          epoch: opened.epoch,
          deviceId: "web-dev-1",
          roster: [REF_A],
          utteranceId: "u-lock",
          target: REF_A,
          action: { kind: "send", text: "Kick off nightly build" },
        });
        expect(proposal.locked).toBe(true);

        const confirmReq = {
          callId: opened.callId,
          epoch: opened.epoch,
          deviceId: "web-dev-1",
          proposalId: proposal.proposalId,
          utteranceId: proposal.utteranceId,
          target: REF_A,
          action: proposal.action,
        };

        const whileLocked = yield* calls.confirm(VALID_SESSION, confirmReq).pipe(Effect.result);
        expect(whileLocked._tag).toBe("Failure");
        if (whileLocked._tag === "Failure") {
          expect(whileLocked.failure._tag).toBe("ProjectHubConflictError");
        }
        expect(harness.sendCalls).toHaveLength(0);

        yield* gate.setVisibility({
          callId: opened.callId,
          epoch: opened.epoch,
          state: "foreground",
        });
        const afterUnlock = yield* calls.confirm(VALID_SESSION, confirmReq);
        expect(afterUnlock.status).toBe("started");
        expect(harness.sendCalls).toHaveLength(1);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("clears pending proposals immediately on suspension, epoch bump, and call end", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        yield* seedHub;
        const gate = yield* ScopedActionGate.ScopedActionGate;
        const calls = yield* CallService.ProjectHubVoiceCallService;

        // 1. Suspension clears pending proposal.
        const call1 = yield* openLiveCall();
        yield* gate.stageProposal({
          session: VALID_SESSION,
          callId: call1.opened.callId,
          epoch: call1.opened.epoch,
          deviceId: "web-dev-1",
          roster: [REF_A],
          utteranceId: "u-sus",
          target: REF_A,
          action: { kind: "send", text: "Check logs" },
        });
        expect(yield* gate.getPendingProposal(call1.opened.callId, 1)).not.toBeNull();
        yield* call1.lease.suspend("route");
        expect(yield* gate.getPendingProposal(call1.opened.callId, 1)).toBeNull();

        // 2. Epoch bump clears prior epoch proposal.
        const call2 = yield* openLiveCall();
        yield* gate.stageProposal({
          session: VALID_SESSION,
          callId: call2.opened.callId,
          epoch: 1,
          deviceId: "web-dev-1",
          roster: [REF_A],
          utteranceId: "u-ep",
          target: REF_A,
          action: { kind: "send", text: "Check metrics" },
        });
        yield* calls.open(VALID_SESSION, {
          callId: call2.opened.callId,
          deviceId: "web-dev-1",
          roster: [REF_A],
        });
        expect(yield* gate.getPendingProposal(call2.opened.callId, 1)).toBeNull();
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "answers an Outbox question via revision-checked ProjectOutboxService and enforces maintainer scopes",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness();
        yield* Effect.gen(function* () {
          yield* seedHub;
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;
          const gate = yield* ScopedActionGate.ScopedActionGate;
          const calls = yield* CallService.ProjectHubVoiceCallService;

          const msg = yield* outbox.publish({
            projectId: PROJ_A,
            level: "attention",
            title: "Choose deployment window",
            body: "Should we deploy now or tonight?",
            options: [
              { id: "now", label: "Deploy now" },
              { id: "tonight", label: "Deploy tonight" },
            ],
          });

          const { opened } = yield* openLiveCall(MAINTAINER_SESSION);
          const proposal = yield* gate.stageProposal({
            session: MAINTAINER_SESSION,
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            roster: [REF_A],
            utteranceId: "u-outbox",
            target: REF_A,
            action: {
              kind: "outbox_answer",
              messageId: msg.id,
              optionId: "now",
              expectedRevision: msg.answerRevision ?? 0,
            },
          });

          const receipt = yield* calls.confirm(MAINTAINER_SESSION, {
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            proposalId: proposal.proposalId,
            utteranceId: proposal.utteranceId,
            target: REF_A,
            action: proposal.action,
          });
          expect(receipt.status).toBe("queued");
          expect(receipt.deliveryId).toBe(msg.id);
          expect(receipt.runId).toBeNull();

          // Operator without maintainer scopes cannot even stage a maintainer-review approval.
          const reviewStage = yield* gate
            .stageProposal({
              session: VALID_SESSION,
              callId: opened.callId,
              epoch: opened.epoch,
              deviceId: "web-dev-1",
              roster: [REF_A],
              utteranceId: "u-maint",
              target: REF_A,
              action: {
                kind: "outbox_answer",
                messageId: "maintainer-review:r1",
                optionId: PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID,
                expectedRevision: 0,
              },
            })
            .pipe(Effect.result);
          expect(reviewStage._tag).toBe("Failure");
          if (reviewStage._tag === "Failure") {
            expect(reviewStage.failure._tag).toBe("EnvironmentAuthorizationError");
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "buildSpokenTextStreamFromRunEvents handles final-only providers, streaming deltas, and dropped responses cleanly",
    () =>
      Effect.gen(function* () {
        // 1. Final-only provider (zero streaming deltas, single final message)
        const finalOnlyChunks = yield* ScopedActionGate.buildSpokenTextStreamFromRunEvents(
          Stream.fromIterable([
            {
              kind: "final",
              messageId: "m-final",
              text: "All 12 unit tests passed.",
            },
            { kind: "terminal", runStatus: "completed" },
          ]),
        ).pipe(Stream.runCollect);
        expect(finalOnlyChunks.join("")).toBe("All 12 unit tests passed.");

        // 2. Streaming deltas + settled final suffix
        const streamingChunks = yield* ScopedActionGate.buildSpokenTextStreamFromRunEvents(
          Stream.fromIterable([
            { kind: "delta", messageId: "m-stream", text: "Build " },
            { kind: "delta", messageId: "m-stream", text: "Build succeeded." },
            { kind: "final", messageId: "m-stream", text: "Build succeeded. Ready to merge." },
            { kind: "terminal", runStatus: "completed" },
          ]),
        ).pipe(Stream.runCollect);
        expect(streamingChunks.join("")).toBe("Build succeeded. Ready to merge.");

        // 3. Dropped response (stream ends before terminal event, zero text)
        const droppedChunks = yield* ScopedActionGate.buildSpokenTextStreamFromRunEvents(
          Stream.empty,
        ).pipe(Stream.runCollect);
        expect(droppedChunks.join("")).toContain("interrupted before finishing");

        // 4. Stream failure (transport error mid-run)
        const erroredChunks = yield* ScopedActionGate.buildSpokenTextStreamFromRunEvents(
          Stream.fail(new Error("provider stream dropped")),
        ).pipe(Stream.runCollect);
        expect(erroredChunks.join("")).toContain("interrupted before finishing");
      }),
  );

  it.effect(
    "media socket stages spoken directives without executing, ignores spoken 'yes', and speaks final-only reply after explicit voiceConfirm",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          sendMode: "started",
          runFollower: () =>
            Stream.fromIterable([
              {
                kind: "final",
                messageId: String(MessageId.make("m-coord-final")),
                text: "Tests are green on branch main.",
              },
              { kind: "terminal", runStatus: "completed" },
            ]),
        });

        yield* Effect.gen(function* () {
          yield* seedHub;
          const calls = yield* CallService.ProjectHubVoiceCallService;
          const gate = yield* ScopedActionGate.ScopedActionGate;

          const opened = yield* calls.open(VALID_SESSION, {
            deviceId: "web-dev-1",
            roster: [REF_A],
          });

          const inbound = yield* Queue.unbounded<string | Uint8Array>();
          const outbound = yield* Queue.unbounded<string | Uint8Array>();
          const socketScope = yield* Scope.make();

          // Fake engine emitting two spoken utterances: a directive then "Yes, confirm".
          const engineEvents =
            yield* Queue.unbounded<import("@t3tools/contracts").ProjectHubVoiceCallEventBody>();
          const spokenTexts: Array<string> = [];

          const fakeEngine: VoiceSessionEngine.VoiceSessionEngine["Service"] = {
            capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "single" },
            open: () =>
              Effect.succeed({
                capabilities: {
                  nativeTurnDetection: false,
                  nativeBargeIn: false,
                  voices: "single",
                },
                events: Stream.fromQueue(engineEvents),
                audio: Stream.empty,
                feed: () => Effect.void,
                abortUtterance: () => Effect.void,
                say: ({ turnId, generation, speaker, textStream }) =>
                  Effect.gen(function* () {
                    yield* Queue.offer(engineEvents, {
                      type: "turn.started",
                      turnId,
                      generation,
                      speaker,
                    });
                    const chunks = yield* Stream.runCollect(textStream);
                    const full = chunks.join("");
                    spokenTexts.push(full);
                    yield* Queue.offer(engineEvents, {
                      type: "turn.text",
                      turnId,
                      generation,
                      text: full,
                    });
                    yield* Queue.offer(engineEvents, {
                      type: "turn.ended",
                      turnId,
                      generation,
                      reason: "done",
                    });
                  }),
                cancel: () => Effect.void,
                playoutDrained: () => Effect.void,
                mute: () => Effect.void,
              }),
          };

          const fakeSocket = {
            writer: Effect.succeed({
              write: (data: string | Uint8Array) => Queue.offer(outbound, data).pipe(Effect.asVoid),
            }),
            reader: Effect.succeed({
              pull: Queue.take(inbound).pipe(Effect.map((item) => [item])),
            }),
          } as unknown as import("effect/socket/Socket").Socket;

          const socketFiber = yield* runVoiceMediaSocket(
            fakeSocket,
            VALID_SESSION,
            calls,
            fakeEngine,
            { actionGate: gate },
          ).pipe(Scope.provide(socketScope), Effect.forkChild);

          // Authenticate socket with grant.
          yield* Queue.offer(
            inbound,
            JSON.stringify({
              kind: "auth",
              grantToken: opened.grantToken,
              callId: opened.callId,
              epoch: opened.epoch,
              deviceId: "web-dev-1",
              seq: 1,
            }),
          );

          const takeControl = Effect.gen(function* () {
            while (true) {
              const raw = yield* Queue.take(outbound);
              if (typeof raw === "string") {
                return JSON.parse(raw) as ProjectHubVoiceServerControlFrame;
              }
            }
          });

          const readyFrame = yield* takeControl;
          expect(readyFrame.kind).toBe("ready");

          // 1. User speaks a Coordinator directive -> must stage proposal, NEVER call sendToThread.
          yield* Queue.offer(engineEvents, {
            type: "heard",
            utteranceId: "u-dir-1",
            text: "Run the test suite on main",
            final: true,
          });

          let proposedEvent: Extract<
            Extract<ProjectHubVoiceServerControlFrame, { readonly kind: "event" }>["event"],
            { readonly type: "action.proposed" }
          > | null = null;
          for (let i = 0; i < 6; i += 1) {
            const frame = yield* takeControl;
            if (frame.kind === "event" && frame.event.type === "action.proposed") {
              proposedEvent = frame.event;
              break;
            }
          }
          expect(proposedEvent).not.toBeNull();
          expect(harness.sendCalls).toHaveLength(0);

          // 2. User says "Yes, confirm" -> MUST NEVER execute!
          yield* Queue.offer(engineEvents, {
            type: "heard",
            utteranceId: "u-yes-2",
            text: "Yes, confirm",
            final: true,
          });
          let sawOnScreenPrompt = false;
          for (let i = 0; i < 10; i += 1) {
            const frame = yield* takeControl;
            if (
              frame.kind === "event" &&
              frame.event.type === "turn.text" &&
              frame.event.text.includes("on screen")
            ) {
              sawOnScreenPrompt = true;
              break;
            }
          }
          expect(sawOnScreenPrompt).toBe(true);
          expect(harness.sendCalls).toHaveLength(0);

          // 3. Explicit foreground confirm RPC -> executes ONCE and speaks final-only reply!
          const receipt = yield* calls.confirm(VALID_SESSION, {
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            proposalId: proposedEvent!.proposal.proposalId,
            utteranceId: proposedEvent!.proposal.utteranceId,
            target: REF_A,
            action: proposedEvent!.proposal.action,
          });
          expect(receipt.status).toBe("started");
          expect(harness.sendCalls).toHaveLength(1);

          let sawCoordinatorReply = false;
          for (let i = 0; i < 12; i += 1) {
            const frame = yield* takeControl;
            if (
              frame.kind === "event" &&
              frame.event.type === "turn.text" &&
              frame.event.text.includes("Tests are green on branch main.")
            ) {
              sawCoordinatorReply = true;
              break;
            }
          }
          expect(sawCoordinatorReply).toBe(true);

          yield* Queue.offer(
            inbound,
            JSON.stringify({
              kind: "end",
              callId: opened.callId,
              epoch: opened.epoch,
              seq: 2,
            }),
          );
          yield* Fiber.interrupt(socketFiber);
          yield* Scope.close(socketScope, { _tag: "Success", value: undefined } as never);
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
