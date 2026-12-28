import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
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
  EnvironmentId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  PROJECT_HUB_DEVOPS_OUTBOX_PRODUCER,
  PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID,
  PROJECT_HUB_MAINTAINER_REVIEW_REJECT_OPTION_ID,
  type ProjectHubVoiceHubRef,
  type ProjectHubVoiceServerControlFrame,
} from "@t3tools/contracts/projectHub";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as OrchestrationCommandReceipts from "../../persistence/OrchestrationCommandReceipts.ts";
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
  readonly receiptStatus?: "accepted" | "rejected" | "none";
  readonly getThreadEventSequence?: () => Effect.Effect<number, Error>;
  readonly streamStoredEventsFrom?: ThreadManagementService.ThreadManagementService["Service"]["streamStoredEventsFrom"];
  readonly streamDomainEventsFrom?: ThreadManagementService.ThreadManagementService["Service"]["streamDomainEventsFrom"];
  readonly waitForThread?: ThreadManagementService.ThreadManagementService["Service"]["waitForThread"];
  readonly getThreadProjection?: ThreadManagementService.ThreadManagementService["Service"]["getThreadProjection"];
  readonly sessionChanges?: PubSub.PubSub<SessionStore.SessionCredentialChange>;
  readonly proofKeysBySession?: ReadonlyMap<AuthSessionId, string | undefined>;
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
        get streamChanges() {
          return options?.sessionChanges !== undefined
            ? Stream.fromPubSub(options.sessionChanges)
            : Stream.empty;
        },
        proofKeyThumbprintOf: (sessionId: AuthSessionId) =>
          Effect.succeed(
            options?.proofKeysBySession !== undefined
              ? Option.fromUndefinedOr(options.proofKeysBySession.get(sessionId))
              : sessionId === SESSION_1
                ? Option.some("thumb-1")
                : Option.none(),
          ),
      } as unknown as SessionStore.SessionStore["Service"]);

      const receiptStatus = options?.receiptStatus ?? "none";
      const commandReceiptRepoLayer = Layer.succeed(
        OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository,
        {
          insertIfAbsent: () => Effect.succeed(true),
          upsert: () => Effect.void,
          getByCommandId: ({ commandId }) =>
            Effect.succeed(
              receiptStatus === "none"
                ? Option.none()
                : Option.some({
                    commandId,
                    aggregateKind: "thread" as const,
                    aggregateId: THREAD_A,
                    commandType: "thread.send",
                    acceptedAt: IsoDateTime.make("2026-12-15T00:00:00.000Z"),
                    resultSequence: NonNegativeInt.make(43),
                    status: receiptStatus,
                    error: receiptStatus === "rejected" ? "provider lookup failed" : null,
                  }),
            ),
        },
      );

      const threadManagementLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
        getThreadEventSequence: options?.getThreadEventSequence ?? (() => Effect.succeed(42)),
        // Mirrors real ThreadManagementService.hasReceipt returning true for both accepted & rejected receipts.
        hasReceipt: () => Effect.succeed(receiptStatus !== "none"),
        ...(options?.streamStoredEventsFrom !== undefined
          ? { streamStoredEventsFrom: options.streamStoredEventsFrom }
          : {}),
        ...(options?.streamDomainEventsFrom !== undefined
          ? { streamDomainEventsFrom: options.streamDomainEventsFrom }
          : {}),
        ...(options?.waitForThread !== undefined ? { waitForThread: options.waitForThread } : {}),
        ...(options?.getThreadProjection !== undefined
          ? { getThreadProjection: options.getThreadProjection }
          : {}),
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
        Layer.provideMerge(commandReceiptRepoLayer),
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
  visibility: "foreground" | "none" = "foreground",
  capabilities: { supportsVoiceAutoRun?: boolean } = {},
) =>
  Effect.gen(function* () {
    const calls = yield* CallService.ProjectHubVoiceCallService;
    const gate = yield* ScopedActionGate.ScopedActionGate;
    const opened = yield* calls.open(session, { deviceId, roster: [REF_A], ...capabilities });
    const lease = yield* calls.redeemGrant(session, {
      grantToken: opened.grantToken,
      callId: opened.callId,
      epoch: opened.epoch,
      deviceId,
    });
    if (visibility === "foreground") {
      yield* gate.setVisibility({
        callId: opened.callId,
        epoch: opened.epoch,
        state: "foreground",
      });
    }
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
        const sessionChanges = yield* PubSub.unbounded<SessionStore.SessionCredentialChange>();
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
          yield* Effect.yieldNow;
          yield* PubSub.publish(sessionChanges, { type: "clientRemoved", sessionId: SESSION_1 });
          yield* Effect.yieldNow;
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
            yield* Queue.unbounded<
              import("@t3tools/contracts/projectHub").ProjectHubVoiceCallEventBody
            >();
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

          // Client sends explicit foreground visibility frame on call ready (P1-3).
          yield* Queue.offer(
            inbound,
            JSON.stringify({
              kind: "visibility",
              callId: opened.callId,
              epoch: opened.epoch,
              state: "foreground",
              seq: 2,
            }),
          );
          yield* Effect.yieldNow;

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
              seq: 3,
            }),
          );
          yield* Fiber.interrupt(socketFiber);
          yield* Scope.close(socketScope, { _tag: "Success", value: undefined } as never);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  // P0-1: Reject native provider sign-out commands at both stageProposal and confirm.
  it.effect(
    "rejects native provider sign-out commands (/logout) at both stageProposal and confirm",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness();
        yield* Effect.gen(function* () {
          yield* seedHub;
          const { opened } = yield* openLiveCall();
          const gate = yield* ScopedActionGate.ScopedActionGate;
          const calls = yield* CallService.ProjectHubVoiceCallService;

          for (const text of ["/logout", "  /LOGOUT  "]) {
            const staged = yield* gate
              .stageProposal({
                session: VALID_SESSION,
                callId: opened.callId,
                epoch: opened.epoch,
                deviceId: "web-dev-1",
                roster: [REF_A],
                utteranceId: "u-logout-stage",
                target: REF_A,
                action: { kind: "send", text },
              })
              .pipe(Effect.result);
            expect(staged._tag).toBe("Failure");
            if (staged._tag === "Failure") {
              expect(staged.failure._tag).toBe("ProjectHubValidationError");
            }

            const confirmed = yield* calls
              .confirm(VALID_SESSION, {
                callId: opened.callId,
                epoch: opened.epoch,
                deviceId: "web-dev-1",
                proposalId: "prop-fake-logout",
                utteranceId: "u-logout-confirm",
                target: REF_A,
                action: { kind: "send", text },
              })
              .pipe(Effect.result);
            expect(confirmed._tag).toBe("Failure");
            if (confirmed._tag === "Failure") {
              expect(confirmed.failure._tag).toBe("ProjectHubValidationError");
            }
          }
          expect(harness.sendCalls).toHaveLength(0);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  // P1-2 & P2-9: Chunked secrets & multiline PEM redaction + rewritten settled corrections.
  it.effect(
    "buildSpokenTextStreamFromRunEvents redacts chunked secrets and multiline PEM blocks and speaks rewritten settled answers",
    () =>
      Effect.gen(function* () {
        // 1. Chunked password across newline boundary + multiline PEM private key
        const secretChunks = yield* ScopedActionGate.buildSpokenTextStreamFromRunEvents(
          Stream.fromIterable([
            {
              kind: "delta",
              messageId: "m-sec",
              text: "Checking credentials.\npassword:\n",
            },
            {
              kind: "delta",
              messageId: "m-sec",
              text: "Checking credentials.\npassword:\ns3cr3t-value\n-----BEGIN PRIVATE KEY-----\n",
            },
            {
              kind: "delta",
              messageId: "m-sec",
              text: "Checking credentials.\npassword:\ns3cr3t-value\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEF\n",
            },
            {
              kind: "final",
              messageId: "m-sec",
              text: "Checking credentials.\npassword:\ns3cr3t-value\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEF\n-----END PRIVATE KEY-----\nRotation finished.",
            },
            { kind: "terminal", runStatus: "completed" },
          ]),
        ).pipe(Stream.runCollect);
        const secretSpoken = secretChunks.join("");
        expect(secretSpoken).toContain("Checking credentials.");
        expect(secretSpoken).toContain("Rotation finished.");
        expect(secretSpoken).not.toContain("s3cr3t-value");
        expect(secretSpoken).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEF");
        expect(secretSpoken).not.toContain("BEGIN PRIVATE KEY");

        // 2. P2-9: Rewritten settled final answer speaks correction instead of dropping
        const rewrittenChunks = yield* ScopedActionGate.buildSpokenTextStreamFromRunEvents(
          Stream.fromIterable([
            { kind: "delta", messageId: "m-rewrite", text: "The checks passed." },
            { kind: "final", messageId: "m-rewrite", text: "The checks failed." },
            { kind: "terminal", runStatus: "completed" },
          ]),
        ).pipe(Stream.runCollect);
        expect(rewrittenChunks.join("")).toContain("The checks failed.");
      }),
  );

  // P1-3: Explicit foreground visibility required by default and rechecked inside project lock.
  it.effect(
    "requires explicit foreground visibility by default and rechecks visibility inside withProjectLock",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness();
        yield* Effect.gen(function* () {
          yield* seedHub;
          const { opened } = yield* openLiveCall(VALID_SESSION, "web-dev-1", "none");
          const gate = yield* ScopedActionGate.ScopedActionGate;
          const calls = yield* CallService.ProjectHubVoiceCallService;
          const configs = yield* ProjectHubConfigService.ProjectHubConfigService;

          // Without explicit visibility frame, proposal starts locked and confirm fails closed.
          const lockedProposal = yield* gate.stageProposal({
            session: VALID_SESSION,
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            roster: [REF_A],
            utteranceId: "u-vis-1",
            target: REF_A,
            action: { kind: "send", text: "Deploy to prod" },
          });
          expect(lockedProposal.locked).toBe(true);

          const withoutForeground = yield* calls
            .confirm(VALID_SESSION, {
              callId: opened.callId,
              epoch: opened.epoch,
              deviceId: "web-dev-1",
              proposalId: lockedProposal.proposalId,
              utteranceId: lockedProposal.utteranceId,
              target: REF_A,
              action: lockedProposal.action,
            })
            .pipe(Effect.result);
          expect(withoutForeground._tag).toBe("Failure");
          expect(harness.sendCalls).toHaveLength(0);

          // Set foreground, then hold project lock and flip visibility to background before lock releases.
          yield* gate.setVisibility({
            callId: opened.callId,
            epoch: opened.epoch,
            state: "foreground",
          });
          const lockHeld = yield* Deferred.make<void>();
          const releaseLock = yield* Deferred.make<void>();
          const lockHolder = yield* configs
            .withProjectLock(
              PROJ_A,
              Deferred.succeed(lockHeld, undefined).pipe(
                Effect.andThen(Deferred.await(releaseLock)),
              ),
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(lockHeld);

          const confirmFiber = yield* calls
            .confirm(VALID_SESSION, {
              callId: opened.callId,
              epoch: opened.epoch,
              deviceId: "web-dev-1",
              proposalId: lockedProposal.proposalId,
              utteranceId: lockedProposal.utteranceId,
              target: REF_A,
              action: lockedProposal.action,
            })
            .pipe(Effect.result, Effect.forkChild);
          yield* Effect.yieldNow;

          // Flip to background while confirm is queued on withProjectLock.
          yield* gate.setVisibility({
            callId: opened.callId,
            epoch: opened.epoch,
            state: "background",
          });
          yield* Deferred.succeed(releaseLock, undefined);
          yield* Fiber.join(lockHolder);

          const bgResult = yield* Fiber.join(confirmFiber);
          expect(bgResult._tag).toBe("Failure");
          expect(harness.sendCalls).toHaveLength(0);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  // P1-5: Interrupting confirmation while waiting on withProjectLock releases the confirming slot without wedging the call.
  it.effect(
    "releases confirming slot cleanly when interrupted waiting on withProjectLock and prevents replay if interrupted after dispatchStarted",
    () =>
      Effect.gen(function* () {
        // 1. Interruption BEFORE dispatchStarted (while waiting on project lock)
        const harness1 = makeHarness();
        yield* Effect.gen(function* () {
          yield* seedHub;
          const { opened } = yield* openLiveCall();
          const gate = yield* ScopedActionGate.ScopedActionGate;
          const calls = yield* CallService.ProjectHubVoiceCallService;
          const configs = yield* ProjectHubConfigService.ProjectHubConfigService;

          const first = yield* gate.stageProposal({
            session: VALID_SESSION,
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            roster: [REF_A],
            utteranceId: "u-int-1",
            target: REF_A,
            action: { kind: "send", text: "First action" },
          });

          const lockHeld = yield* Deferred.make<void>();
          const releaseLock = yield* Deferred.make<void>();
          const lockHolder = yield* configs
            .withProjectLock(
              PROJ_A,
              Deferred.succeed(lockHeld, undefined).pipe(
                Effect.andThen(Deferred.await(releaseLock)),
              ),
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(lockHeld);

          const confirmFiber = yield* calls
            .confirm(VALID_SESSION, {
              callId: opened.callId,
              epoch: opened.epoch,
              deviceId: "web-dev-1",
              proposalId: first.proposalId,
              utteranceId: first.utteranceId,
              target: REF_A,
              action: first.action,
            })
            .pipe(Effect.forkChild);
          yield* Effect.yieldNow;

          // Interrupt confirm while waiting on withProjectLock.
          yield* Fiber.interrupt(confirmFiber);
          yield* Deferred.succeed(releaseLock, undefined);
          yield* Fiber.join(lockHolder);
          expect(harness1.sendCalls).toHaveLength(0);

          // Call must NOT be wedged: staging & confirming a fresh proposal succeeds immediately.
          const second = yield* gate.stageProposal({
            session: VALID_SESSION,
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            roster: [REF_A],
            utteranceId: "u-int-2",
            target: REF_A,
            action: { kind: "send", text: "Second action after interrupt" },
          });
          const receipt = yield* calls.confirm(VALID_SESSION, {
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            proposalId: second.proposalId,
            utteranceId: second.utteranceId,
            target: REF_A,
            action: second.action,
          });
          expect(receipt.status).toBe("started");
          expect(harness1.sendCalls).toHaveLength(1);
        }).pipe(Effect.provide(harness1.layer));

        // 2. Interruption AFTER dispatchStarted releases call slot for new proposals but blocks replay of interrupted proposalId.
        const sendStarted = yield* Deferred.make<void>();
        const sendGate = yield* Deferred.make<void>();
        const harness2 = makeHarness({ sendStartedSignal: sendStarted, sendGate });
        yield* Effect.gen(function* () {
          yield* seedHub;
          const { opened } = yield* openLiveCall();
          const gate = yield* ScopedActionGate.ScopedActionGate;
          const calls = yield* CallService.ProjectHubVoiceCallService;

          const first = yield* gate.stageProposal({
            session: VALID_SESSION,
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            roster: [REF_A],
            utteranceId: "u-int-post-1",
            target: REF_A,
            action: { kind: "send", text: "In-flight dispatch" },
          });
          const req = {
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            proposalId: first.proposalId,
            utteranceId: first.utteranceId,
            target: REF_A,
            action: first.action,
          };

          const confirmFiber = yield* calls.confirm(VALID_SESSION, req).pipe(Effect.forkChild);
          yield* Deferred.await(sendStarted);
          yield* Fiber.interrupt(confirmFiber);

          // Replaying the interrupted proposal MUST fail closed.
          const replay = yield* calls.confirm(VALID_SESSION, req).pipe(Effect.result);
          expect(replay._tag).toBe("Failure");

          // Staging a brand-new proposal MUST succeed (active slot was freed).
          const next = yield* gate.stageProposal({
            session: VALID_SESSION,
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            roster: [REF_A],
            utteranceId: "u-int-post-2",
            target: REF_A,
            action: { kind: "send", text: "Fresh proposal" },
          });
          expect(next.proposalId).not.toBe(first.proposalId);
        }).pipe(Effect.provide(harness2.layer));
      }),
  );

  // P1-6: Post-dispatch projection lookup failure after orchestrator commit stays confirmed (never emits superseded).
  it.effect(
    "treats committed sendToThread receipt as confirmed with queued fallback instead of emitting superseded",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          sendFailure: new Error("post-dispatch projection read timed out"),
          receiptStatus: "accepted",
        });
        yield* Effect.gen(function* () {
          yield* seedHub;
          const { opened } = yield* openLiveCall();
          const gate = yield* ScopedActionGate.ScopedActionGate;
          const calls = yield* CallService.ProjectHubVoiceCallService;

          const eventsScope = yield* Scope.make();
          const eventsStream = yield* gate.subscribeEvents.pipe(Scope.provide(eventsScope));
          const collected: Array<ScopedActionGate.ScopedActionProposalEvent> = [];
          const collectFiber = yield* eventsStream.pipe(
            Stream.runForEach((ev) =>
              Effect.sync(() => {
                collected.push(ev);
              }),
            ),
            Effect.forkChild,
          );
          yield* Effect.yieldNow;

          const proposal = yield* gate.stageProposal({
            session: VALID_SESSION,
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            roster: [REF_A],
            utteranceId: "u-commit",
            target: REF_A,
            action: { kind: "send", text: "Check deployment health" },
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
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(collectFiber);
          yield* Scope.close(eventsScope, { _tag: "Success", value: undefined } as never);

          expect(receipt.status).toBe("queued");
          expect(receipt.deliveryId).toMatch(/^voice-msg-/);
          const clearEvents = collected.filter(
            (ev) =>
              ev.event.type === "action.cleared" && ev.event.proposalId === proposal.proposalId,
          );
          expect(clearEvents).toHaveLength(1);
          expect(
            clearEvents[0]!.event.type === "action.cleared" ? clearEvents[0]!.event.reason : null,
          ).toBe("confirmed");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  // P1-7: Conservative, unambiguous Outbox answers end-to-end through the media socket + ScopedActionGate.
  it.effect(
    "wires Outbox answers end-to-end through mediaRoute: speaks clear cues for 0 or >1 waiting items and stages/confirms revision-checked answer for exactly 1",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness();
        yield* Effect.gen(function* () {
          yield* seedHub;
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;
          const calls = yield* CallService.ProjectHubVoiceCallService;
          const gate = yield* ScopedActionGate.ScopedActionGate;

          const opened = yield* calls.open(VALID_SESSION, {
            deviceId: "web-dev-1",
            roster: [REF_A],
          });

          const inbound = yield* Queue.unbounded<string | Uint8Array>();
          const outbound = yield* Queue.unbounded<string | Uint8Array>();
          const socketScope = yield* Scope.make();
          const engineEvents =
            yield* Queue.unbounded<
              import("@t3tools/contracts/projectHub").ProjectHubVoiceCallEventBody
            >();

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
            { actionGate: gate, outbox },
          ).pipe(Scope.provide(socketScope), Effect.forkChild);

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
          expect((yield* takeControl).kind).toBe("ready");
          yield* Queue.offer(
            inbound,
            JSON.stringify({
              kind: "visibility",
              callId: opened.callId,
              epoch: opened.epoch,
              state: "foreground",
              seq: 2,
            }),
          );
          yield* Effect.yieldNow;

          const waitForTurnText = (substring: string) =>
            Effect.gen(function* () {
              for (let i = 0; i < 12; i += 1) {
                const frame = yield* takeControl;
                if (
                  frame.kind === "event" &&
                  frame.event.type === "turn.text" &&
                  frame.event.text.includes(substring)
                ) {
                  return frame.event.text;
                }
              }
              return null;
            });

          // 1. Zero waiting Outbox questions -> clear spoken cue, nothing staged.
          yield* Queue.offer(engineEvents, {
            type: "heard",
            utteranceId: "u-ob-0",
            text: "Pick option A",
            final: true,
          });
          expect(yield* waitForTurnText("no waiting questions")).not.toBeNull();
          expect(yield* gate.getPendingProposal(opened.callId, opened.epoch)).toBeNull();

          // 2. Two waiting Outbox questions -> refuses to guess.
          const q1 = yield* outbox.publish({
            projectId: PROJ_A,
            level: "attention",
            title: "Choose deployment window",
            body: "Deploy now or tonight?",
            options: [
              { id: "now", label: "Deploy now" },
              { id: "tonight", label: "Deploy tonight" },
            ],
          });
          const q2 = yield* outbox.publish({
            projectId: PROJ_A,
            level: "attention",
            title: "Choose release channel",
            body: "Canary or stable?",
            options: [
              { id: "canary", label: "Canary" },
              { id: "stable", label: "Stable" },
            ],
          });
          yield* Queue.offer(engineEvents, {
            type: "heard",
            utteranceId: "u-ob-2",
            text: "Pick option A",
            final: true,
          });
          expect(yield* waitForTurnText("multiple waiting questions")).not.toBeNull();
          expect(yield* gate.getPendingProposal(opened.callId, opened.epoch)).toBeNull();

          // 3. Dismiss q2 so exactly 1 waiting question remains -> stages outbox_answer bound to q1's id & revision!
          yield* outbox.dismiss(PROJ_A, q2.id);
          yield* Queue.offer(engineEvents, {
            type: "heard",
            utteranceId: "u-ob-1",
            text: "Pick option B",
            final: true,
          });

          let proposed: Extract<
            Extract<ProjectHubVoiceServerControlFrame, { readonly kind: "event" }>["event"],
            { readonly type: "action.proposed" }
          > | null = null;
          for (let i = 0; i < 10; i += 1) {
            const frame = yield* takeControl;
            if (frame.kind === "event" && frame.event.type === "action.proposed") {
              proposed = frame.event;
              break;
            }
          }
          expect(proposed).not.toBeNull();
          expect(proposed!.proposal.action).toEqual({
            kind: "outbox_answer",
            messageId: q1.id,
            optionId: "tonight",
            expectedRevision: q1.answerRevision ?? 0,
          });
          expect(proposed!.proposal.summary).toContain("Choose deployment window");
          expect(proposed!.proposal.summary).toContain("Deploy tonight");

          // Confirm executes revision-checked outbox.answer!
          const receipt = yield* calls.confirm(VALID_SESSION, {
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            proposalId: proposed!.proposal.proposalId,
            utteranceId: proposed!.proposal.utteranceId,
            target: REF_A,
            action: proposed!.proposal.action,
          });
          expect(receipt.status).toBe("queued");
          expect(receipt.deliveryId).toBe(q1.id);

          const updated = yield* outbox.list(PROJ_A, 10);
          const answeredQ1 = updated.find((m) => m.id === q1.id);
          expect(answeredQ1?.answer?.optionId).toBe("tonight");

          yield* Queue.offer(
            inbound,
            JSON.stringify({
              kind: "end",
              callId: opened.callId,
              epoch: opened.epoch,
              seq: 3,
            }),
          );
          yield* Fiber.interrupt(socketFiber);
          yield* Scope.close(socketScope, { _tag: "Success", value: undefined } as never);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  // P2-8: Terminal teardown deletes ALL proposal records and late confirm completion never recreates records.
  it.effect(
    "deletes all proposal records on terminal teardown and prevents late confirm completion from recreating records",
    () =>
      Effect.gen(function* () {
        const sendStarted = yield* Deferred.make<void>();
        const sendGate = yield* Deferred.make<void>();
        const harness = makeHarness({ sendStartedSignal: sendStarted, sendGate });
        yield* Effect.gen(function* () {
          yield* seedHub;
          const gate = yield* ScopedActionGate.ScopedActionGate;
          const calls = yield* CallService.ProjectHubVoiceCallService;

          const { opened, lease } = yield* openLiveCall();
          const proposal = yield* gate.stageProposal({
            session: VALID_SESSION,
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            roster: [REF_A],
            utteranceId: "u-teardown",
            target: REF_A,
            action: { kind: "send", text: "Sensitive transcript that must not linger" },
          });

          const confirmFiber = yield* calls
            .confirm(VALID_SESSION, {
              callId: opened.callId,
              epoch: opened.epoch,
              deviceId: "web-dev-1",
              proposalId: proposal.proposalId,
              utteranceId: proposal.utteranceId,
              target: REF_A,
              action: proposal.action,
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(sendStarted);

          // Terminal teardown while confirm is in flight must clear all records immediately.
          yield* lease.end();
          expect(yield* gate.getStats).toEqual({ totalRecords: 0, activeSlots: 0 });

          // Late confirm completion after teardown MUST NOT recreate any retained record!
          yield* Deferred.succeed(sendGate, undefined);
          yield* Fiber.join(confirmFiber);
          expect(yield* gate.getStats).toEqual({ totalRecords: 0, activeSlots: 0 });
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  // P2-11: Thread-scoped follower uses streamStoredEventsFrom and never replays global stream from cursor 0.
  it.effect(
    "follows confirmed runs via thread-scoped streamStoredEventsFrom and fails closed when cursor lookup fails",
    () =>
      Effect.gen(function* () {
        let globalStreamCalled = false;
        let storedStreamArgs: Array<unknown> = [];
        const harness1 = makeHarness({
          getThreadEventSequence: () => Effect.succeed(99),
          streamDomainEventsFrom: () => {
            globalStreamCalled = true;
            return Stream.empty;
          },
          streamStoredEventsFrom: (input) => {
            storedStreamArgs.push(input);
            return Stream.fromIterable([
              {
                sequence: 100,
                event: {
                  type: "message.updated",
                  threadId: THREAD_A,
                  payload: {
                    id: MessageId.make("m-scoped"),
                    role: "assistant",
                    runId: RunId.make("run-1"),
                    streaming: false,
                    text: "Thread-scoped reply.",
                  },
                },
              },
              {
                sequence: 101,
                event: {
                  type: "run.updated",
                  threadId: THREAD_A,
                  payload: {
                    id: RunId.make("run-1"),
                    status: "completed",
                  },
                },
              },
            ] as unknown as Array<
              import("@t3tools/contracts/orchestrationV2").OrchestrationV2StoredEvent
            >);
          },
        });

        yield* Effect.gen(function* () {
          const gate = yield* ScopedActionGate.ScopedActionGate;
          const chunks = yield* gate
            .followConfirmedRun({
              callId: "c-1",
              epoch: 1,
              proposalId: "p-1",
              target: REF_A,
              status: "started",
              deliveryId: "m-1",
              runId: RunId.make("run-1"),
              afterSequence: 99,
            })
            .pipe(Stream.runCollect);
          expect(chunks.join("")).toBe("Thread-scoped reply.");
          expect(globalStreamCalled).toBe(false);
          expect(storedStreamArgs).toEqual([{ threadId: THREAD_A, afterSequence: 99 }]);
        }).pipe(Effect.provide(harness1.layer));

        // Cursor lookup failure (afterSequence === null) MUST NOT open stream from cursor 0; uses thread-scoped fallback.
        let cursor0Called = false;
        const harness2 = makeHarness({
          streamStoredEventsFrom: () => {
            cursor0Called = true;
            return Stream.empty;
          },
          streamDomainEventsFrom: () => {
            cursor0Called = true;
            return Stream.empty;
          },
          waitForThread: () =>
            Effect.succeed({
              threadId: THREAD_A,
              run: { id: RunId.make("run-1"), status: "completed" },
              timedOut: false,
            } as unknown as ThreadManagementService.ThreadManagementWaitResult),
          getThreadProjection: () =>
            Effect.succeed({
              messages: [
                {
                  id: MessageId.make("m-fallback"),
                  role: "assistant",
                  runId: RunId.make("run-1"),
                  text: "Fallback projection reply.",
                },
              ],
            } as unknown as import("@t3tools/contracts/orchestrationV2").OrchestrationV2ThreadProjection),
        });

        yield* Effect.gen(function* () {
          const gate = yield* ScopedActionGate.ScopedActionGate;
          const chunks = yield* gate
            .followConfirmedRun({
              callId: "c-2",
              epoch: 1,
              proposalId: "p-2",
              target: REF_A,
              status: "started",
              deliveryId: "m-2",
              runId: RunId.make("run-1"),
              afterSequence: null,
            })
            .pipe(Stream.runCollect);
          expect(cursor0Called).toBe(false);
          expect(chunks.join("")).toBe("Fallback projection reply.");
        }).pipe(Effect.provide(harness2.layer));
      }),
  );

  // R2 P1-1: Zero async yield* between final live/visibility/TTL check and sendToThread.
  it.effect(
    "aborts before sendToThread if call is backgrounded, suspended, ended, revoked, or expired while cursor lookup is paused",
    () =>
      Effect.gen(function* () {
        const scenarios = ["background", "suspend", "end", "revoke", "expire"] as const;
        for (const mode of scenarios) {
          const cursorEntered = yield* Deferred.make<void>();
          const cursorRelease = yield* Deferred.make<void>();
          const harness = makeHarness({
            proposalTtlMs: 30_000,
            getThreadEventSequence: () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(cursorEntered, undefined).pipe(Effect.ignore);
                yield* Deferred.await(cursorRelease);
                return 77;
              }),
          });

          yield* Effect.gen(function* () {
            yield* seedHub;
            const gate = yield* ScopedActionGate.ScopedActionGate;
            const calls = yield* CallService.ProjectHubVoiceCallService;
            const { opened, lease } = yield* openLiveCall();

            const proposal = yield* gate.stageProposal({
              session: VALID_SESSION,
              callId: opened.callId,
              epoch: opened.epoch,
              deviceId: "web-dev-1",
              roster: [REF_A],
              utteranceId: `u-p1-1-${mode}`,
              target: REF_A,
              action: { kind: "send", text: `Should not dispatch on ${mode}` },
            });

            const confirmFiber = yield* calls
              .confirm(VALID_SESSION, {
                callId: opened.callId,
                epoch: opened.epoch,
                deviceId: "web-dev-1",
                proposalId: proposal.proposalId,
                utteranceId: proposal.utteranceId,
                target: REF_A,
                action: proposal.action,
              })
              .pipe(Effect.result, Effect.forkChild);

            // Wait until confirm is paused inside the async getThreadEventSequence cursor lookup.
            yield* Deferred.await(cursorEntered);

            if (mode === "background") {
              yield* gate.setVisibility({
                callId: opened.callId,
                epoch: opened.epoch,
                state: "background",
              });
            } else if (mode === "suspend") {
              yield* lease.suspend("interruption");
            } else if (mode === "end") {
              yield* lease.end();
            } else if (mode === "revoke") {
              yield* calls.revoke(opened.callId, "access_revoked", opened.epoch);
            } else if (mode === "expire") {
              yield* TestClock.adjust("31 seconds");
            }

            yield* Deferred.succeed(cursorRelease, undefined);
            const result = yield* Fiber.join(confirmFiber);
            expect(result._tag).toBe("Failure");
            expect(harness.sendCalls).toHaveLength(0);
          }).pipe(Effect.provide(harness.layer));
        }
      }),
  );

  // R2 P1-2: Streaming Coordinator reply redacts Authorization Bearer/Basic and URLs split right after https:.
  it.effect(
    "buildSpokenTextStreamFromRunEvents redacts Authorization Bearer/Basic headers and URLs split after https:",
    () =>
      Effect.gen(function* () {
        const chunks = yield* ScopedActionGate.buildSpokenTextStreamFromRunEvents(
          Stream.fromIterable([
            {
              kind: "delta",
              messageId: "m-auth-url",
              text: "Checking headers. Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.synthetic.sig\n",
            },
            {
              kind: "delta",
              messageId: "m-auth-url",
              text: "Checking headers. Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.synthetic.sig\nAuthorization: Basic dXNlcjpwYXNz==\nSee https:",
            },
            {
              kind: "delta",
              messageId: "m-auth-url",
              text: "Checking headers. Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.synthetic.sig\nAuthorization: Basic dXNlcjpwYXNz==\nSee https://example.com/secret/path done.",
            },
            {
              kind: "final",
              messageId: "m-auth-url",
              text: "Checking headers. Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.synthetic.sig\nAuthorization: Basic dXNlcjpwYXNz==\nSee https://example.com/secret/path done.",
            },
            { kind: "terminal", runStatus: "completed" },
          ]),
        ).pipe(Stream.runCollect);

        const spoken = chunks.join("");
        expect(spoken).toContain("Checking headers.");
        expect(spoken).toContain("done.");
        for (const forbidden of [
          "eyJhbGciOiJIUzI1NiJ9",
          "synthetic.sig",
          "dXNlcjpwYXNz",
          "example.com/secret/path",
        ]) {
          expect(spoken).not.toContain(forbidden);
        }
      }),
  );

  // R2 P1-3: Interrupted post-dispatch send reconciles committed receipt to `confirmed` and NEVER emits `superseded`.
  it.effect(
    "reconciles committed sendToThread receipt on interruption in onExit and never emits superseded when commit status is unknown",
    () =>
      Effect.gen(function* () {
        // 1. Committed receipt (status="accepted") interrupted during post-dispatch lookup -> emits `confirmed`, never `superseded`.
        const sendStarted1 = yield* Deferred.make<void>();
        const sendGate1 = yield* Deferred.make<void>();
        const harness1 = makeHarness({
          sendStartedSignal: sendStarted1,
          sendGate: sendGate1,
          receiptStatus: "accepted",
        });
        yield* Effect.gen(function* () {
          yield* seedHub;
          const gate = yield* ScopedActionGate.ScopedActionGate;
          const calls = yield* CallService.ProjectHubVoiceCallService;
          const { opened } = yield* openLiveCall();

          const eventsScope = yield* Scope.make();
          const eventsStream = yield* gate.subscribeEvents.pipe(Scope.provide(eventsScope));
          const collected: Array<ScopedActionGate.ScopedActionProposalEvent> = [];
          const collectFiber = yield* eventsStream.pipe(
            Stream.runForEach((ev) =>
              Effect.sync(() => {
                collected.push(ev);
              }),
            ),
            Effect.forkChild,
          );
          yield* Effect.yieldNow;

          const proposal = yield* gate.stageProposal({
            session: VALID_SESSION,
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            roster: [REF_A],
            utteranceId: "u-r2-p1-3-committed",
            target: REF_A,
            action: { kind: "send", text: "Deploy after tests pass" },
          });

          const confirmFiber = yield* calls
            .confirm(VALID_SESSION, {
              callId: opened.callId,
              epoch: opened.epoch,
              deviceId: "web-dev-1",
              proposalId: proposal.proposalId,
              utteranceId: proposal.utteranceId,
              target: REF_A,
              action: proposal.action,
            })
            .pipe(Effect.forkChild);

          yield* Deferred.await(sendStarted1);
          yield* Fiber.interrupt(confirmFiber);
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(collectFiber);
          yield* Scope.close(eventsScope, { _tag: "Success", value: undefined } as never);

          const clearEvents = collected.filter(
            (ev) =>
              ev.event.type === "action.cleared" && ev.event.proposalId === proposal.proposalId,
          );
          expect(clearEvents).toHaveLength(1);
          const clearEvent = clearEvents[0]!.event;
          expect(clearEvent.type).toBe("action.cleared");
          if (clearEvent.type === "action.cleared") {
            expect(clearEvent.reason).toBe("confirmed");
            expect(clearEvent.receipt?.status).toBe("queued");
            expect(clearEvent.receipt?.deliveryId).toMatch(/^voice-msg-/);
          }
        }).pipe(Effect.provide(harness1.layer));

        // 2. Unknown commit (receiptStatus="none") interrupted after dispatchStarted -> NEVER emits `superseded` so client stays uncertain.
        const sendStarted2 = yield* Deferred.make<void>();
        const sendGate2 = yield* Deferred.make<void>();
        const harness2 = makeHarness({
          sendStartedSignal: sendStarted2,
          sendGate: sendGate2,
          receiptStatus: "none",
        });
        yield* Effect.gen(function* () {
          yield* seedHub;
          const gate = yield* ScopedActionGate.ScopedActionGate;
          const calls = yield* CallService.ProjectHubVoiceCallService;
          const { opened } = yield* openLiveCall();

          const eventsScope = yield* Scope.make();
          const eventsStream = yield* gate.subscribeEvents.pipe(Scope.provide(eventsScope));
          const collected: Array<ScopedActionGate.ScopedActionProposalEvent> = [];
          const collectFiber = yield* eventsStream.pipe(
            Stream.runForEach((ev) =>
              Effect.sync(() => {
                collected.push(ev);
              }),
            ),
            Effect.forkChild,
          );
          yield* Effect.yieldNow;

          const proposal = yield* gate.stageProposal({
            session: VALID_SESSION,
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            roster: [REF_A],
            utteranceId: "u-r2-p1-3-unknown",
            target: REF_A,
            action: { kind: "send", text: "Ambiguous interrupted send" },
          });

          const confirmFiber = yield* calls
            .confirm(VALID_SESSION, {
              callId: opened.callId,
              epoch: opened.epoch,
              deviceId: "web-dev-1",
              proposalId: proposal.proposalId,
              utteranceId: proposal.utteranceId,
              target: REF_A,
              action: proposal.action,
            })
            .pipe(Effect.forkChild);

          yield* Deferred.await(sendStarted2);
          yield* Fiber.interrupt(confirmFiber);
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(collectFiber);
          yield* Scope.close(eventsScope, { _tag: "Success", value: undefined } as never);

          const clearEvents = collected.filter(
            (ev) =>
              ev.event.type === "action.cleared" && ev.event.proposalId === proposal.proposalId,
          );
          expect(clearEvents).toHaveLength(0);
        }).pipe(Effect.provide(harness2.layer));
      }),
  );

  // R2 P1-4, P1-5, P2-7, P2-8: Maintainer-review rejection, full answerLabel, read-but-unanswered Outbox detection, and invalid option rejection.
  it.effect(
    "rejects maintainer-review Outbox items even for maintainers, counts read-but-unanswered questions, rejects bare/out-of-range answers, and preserves full answerLabel",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness();
        yield* Effect.gen(function* () {
          yield* seedHub;
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;
          const calls = yield* CallService.ProjectHubVoiceCallService;
          const gate = yield* ScopedActionGate.ScopedActionGate;

          // Maintainer-review Outbox item cannot be staged or confirmed by voice even by a maintainer.
          const reviewMsg = yield* outbox.publish({
            projectId: PROJ_A,
            level: "urgent",
            title: "Approve production release",
            body: "Maintainer sign-off required before publishing.",
            dedupeKey: "pr-42:maintainer-review:r1",
            permanentDedupe: { producer: PROJECT_HUB_DEVOPS_OUTBOX_PRODUCER },
            options: [
              { id: PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID, label: "Approve release" },
              { id: PROJECT_HUB_MAINTAINER_REVIEW_REJECT_OPTION_ID, label: "Reject release" },
            ],
          });

          const opened = yield* calls.open(MAINTAINER_SESSION, {
            deviceId: "web-dev-1",
            roster: [REF_A],
          });

          const inbound = yield* Queue.unbounded<string | Uint8Array>();
          const outbound = yield* Queue.unbounded<string | Uint8Array>();
          const socketScope = yield* Scope.make();
          const engineEvents =
            yield* Queue.unbounded<
              import("@t3tools/contracts/projectHub").ProjectHubVoiceCallEventBody
            >();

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
                    yield* Queue.offer(engineEvents, {
                      type: "turn.text",
                      turnId,
                      generation,
                      text: chunks.join(""),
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
            MAINTAINER_SESSION,
            calls,
            fakeEngine,
            { actionGate: gate, outbox },
          ).pipe(Scope.provide(socketScope), Effect.forkChild);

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
          if (readyFrame.kind === "ready") {
            expect(readyFrame.actionsSupported).toBe(true);
          }
          yield* Queue.offer(
            inbound,
            JSON.stringify({
              kind: "visibility",
              callId: opened.callId,
              epoch: opened.epoch,
              state: "foreground",
              seq: 2,
            }),
          );
          yield* Effect.yieldNow;

          const waitForTurnText = (substring: string) =>
            Effect.gen(function* () {
              for (let i = 0; i < 12; i += 1) {
                const frame = yield* takeControl;
                if (
                  frame.kind === "event" &&
                  frame.event.type === "turn.text" &&
                  frame.event.text.includes(substring)
                ) {
                  return frame.event.text;
                }
              }
              return null;
            });

          // P1-4a: Spoken answer on a maintainer-review item rejects inline voice staging.
          yield* Queue.offer(engineEvents, {
            type: "heard",
            utteranceId: "u-maint-spoken",
            text: "Pick option A",
            final: true,
          });
          expect(yield* waitForTurnText("needs to be approved in the Hub")).not.toBeNull();
          expect(yield* gate.getPendingProposal(opened.callId, opened.epoch)).toBeNull();

          // P1-4b: Direct stageProposal & confirm by MAINTAINER_SESSION on a maintainer-review ID fail closed.
          const directStageApprove = yield* gate
            .stageProposal({
              session: MAINTAINER_SESSION,
              callId: opened.callId,
              epoch: opened.epoch,
              deviceId: "web-dev-1",
              roster: [REF_A],
              utteranceId: "u-maint-direct",
              target: REF_A,
              action: {
                kind: "outbox_answer",
                messageId: reviewMsg.id,
                optionId: PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID,
                expectedRevision: 0,
              },
            })
            .pipe(Effect.result);
          expect(directStageApprove._tag).toBe("Failure");
          if (directStageApprove._tag === "Failure") {
            expect(directStageApprove.failure._tag).toBe("ProjectHubConflictError");
          }

          const directStageCustom = yield* gate
            .stageProposal({
              session: MAINTAINER_SESSION,
              callId: opened.callId,
              epoch: opened.epoch,
              deviceId: "web-dev-1",
              roster: [REF_A],
              utteranceId: "u-maint-custom",
              target: REF_A,
              action: {
                kind: "outbox_answer",
                messageId: reviewMsg.id,
                optionId: "__other__",
                expectedRevision: 0,
                customText: "Approve anyway",
              },
            })
            .pipe(Effect.result);
          expect(directStageCustom._tag).toBe("Failure");

          const directConfirm = yield* calls
            .confirm(MAINTAINER_SESSION, {
              callId: opened.callId,
              epoch: opened.epoch,
              deviceId: "web-dev-1",
              proposalId: "prop-forged-review",
              utteranceId: "u-forged-review",
              target: REF_A,
              action: {
                kind: "outbox_answer",
                messageId: reviewMsg.id,
                optionId: PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID,
                expectedRevision: 0,
              },
            })
            .pipe(Effect.result);
          expect(directConfirm._tag).toBe("Failure");

          yield* outbox.dismiss(PROJ_A, reviewMsg.id);

          // P2-7: 1 older read-but-unanswered question + 1 recent pending/delivered question => ambiguous (>1).
          const longTitle =
            "Select the exact rollout strategy for the multi-region PostgreSQL connection pooler upgrade across staging and production clusters";
          const optionALabel =
            "Roll out gradually starting with eu-west-1 canary traffic and pause for 30 minutes before promoting to us-east-1 primary";
          const optionBLabel =
            "Roll out gradually starting with eu-west-1 canary traffic and pause for 30 minutes before promoting to ap-northeast-1 primary";

          const readUnanswered = yield* outbox.publish({
            projectId: PROJ_A,
            level: "attention",
            title: longTitle,
            body: "Pick one region target.",
            options: [
              { id: "opt-us", label: optionALabel },
              { id: "opt-ap", label: optionBLabel },
            ],
          });
          yield* outbox.markRead(PROJ_A, readUnanswered.id);

          // Publish 55 ordinary notifications in between to prove older read unanswered questions aren't missed.
          for (let i = 0; i < 55; i += 1) {
            yield* outbox.publish({
              projectId: PROJ_A,
              level: "digest",
              title: `Background notice ${i}`,
              body: "Informational notice.",
            });
          }

          const recentPending = yield* outbox.publish({
            projectId: PROJ_A,
            level: "digest",
            title: "Recent pending question",
            body: "Yes or no?",
            options: [
              { id: "yes", label: "Yes" },
              { id: "no", label: "No" },
            ],
          });

          yield* Queue.offer(engineEvents, {
            type: "heard",
            utteranceId: "u-ambiguous-read",
            text: "Pick option A",
            final: true,
          });
          expect(yield* waitForTurnText("multiple waiting questions")).not.toBeNull();
          expect(yield* gate.getPendingProposal(opened.callId, opened.epoch)).toBeNull();

          // Dismiss the recent pending question; now only the older read-but-unanswered 2-option question remains.
          yield* outbox.dismiss(PROJ_A, recentPending.id);

          // P2-8a: Bare "answer the question" MUST NOT stage "the question" as free-form or send.
          yield* Queue.offer(engineEvents, {
            type: "heard",
            utteranceId: "u-bare-answer",
            text: "answer the question",
            final: true,
          });
          expect(yield* waitForTurnText("didn't match that choice")).not.toBeNull();
          expect(yield* gate.getPendingProposal(opened.callId, opened.epoch)).toBeNull();

          // P2-8b: Out-of-range explicit option ("option three" / "option C" / "pick 3") MUST NOT fall back to __other__.
          for (const utterance of [
            "answer the question with option three",
            "answer the question with option C",
            "pick 3",
          ]) {
            yield* Queue.offer(engineEvents, {
              type: "heard",
              utteranceId: `u-oor-${utterance}`,
              text: utterance,
              final: true,
            });
            expect(yield* waitForTurnText("didn't match that choice")).not.toBeNull();
            expect(yield* gate.getPendingProposal(opened.callId, opened.epoch)).toBeNull();
          }

          // P1-5 & P2-7: Valid option B on the older read-but-unanswered question stages with full untruncated answerLabel!
          yield* Queue.offer(engineEvents, {
            type: "heard",
            utteranceId: "u-valid-opt-b",
            text: "answer the question with option B",
            final: true,
          });
          let proposed: Extract<
            Extract<ProjectHubVoiceServerControlFrame, { readonly kind: "event" }>["event"],
            { readonly type: "action.proposed" }
          > | null = null;
          for (let i = 0; i < 12; i += 1) {
            const frame = yield* takeControl;
            if (frame.kind === "event" && frame.event.type === "action.proposed") {
              proposed = frame.event;
              break;
            }
          }
          expect(proposed).not.toBeNull();
          expect(proposed!.proposal.action).toEqual({
            kind: "outbox_answer",
            messageId: readUnanswered.id,
            optionId: "opt-ap",
            expectedRevision: 0,
          });
          expect(proposed!.proposal.answerLabel).toBe(optionBLabel);

          yield* Queue.offer(
            inbound,
            JSON.stringify({
              kind: "end",
              callId: opened.callId,
              epoch: opened.epoch,
              seq: 3,
            }),
          );
          yield* Fiber.interrupt(socketFiber);
          yield* Scope.close(socketScope, { _tag: "Success", value: undefined } as never);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  // R3 P1-3a: Rejected OrchestrationCommandReceipt on sendToThread failure MUST fail (NOT return queued) and never emit confirmed.
  it.effect(
    "returns ProjectHubStorageError and never emits confirmed when sendToThread fails with a rejected command receipt",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          sendFailure: new Error("provider lookup failed"),
          receiptStatus: "rejected",
        });
        yield* Effect.gen(function* () {
          yield* seedHub;
          const { opened } = yield* openLiveCall();
          const gate = yield* ScopedActionGate.ScopedActionGate;
          const calls = yield* CallService.ProjectHubVoiceCallService;

          const eventsScope = yield* Scope.make();
          const eventsStream = yield* gate.subscribeEvents.pipe(Scope.provide(eventsScope));
          const collected: Array<ScopedActionGate.ScopedActionProposalEvent> = [];
          const collectFiber = yield* eventsStream.pipe(
            Stream.runForEach((ev) =>
              Effect.sync(() => {
                collected.push(ev);
              }),
            ),
            Effect.forkChild,
          );
          yield* Effect.yieldNow;

          const proposal = yield* gate.stageProposal({
            session: VALID_SESSION,
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            roster: [REF_A],
            utteranceId: "u-r3-rejected-fail",
            target: REF_A,
            action: { kind: "send", text: "Deploy with missing provider" },
          });

          const result = yield* calls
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
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(collectFiber);
          yield* Scope.close(eventsScope, { _tag: "Success", value: undefined } as never);

          expect(result._tag).toBe("Failure");
          if (result._tag === "Failure") {
            expect(result.failure._tag).toBe("ProjectHubStorageError");
          }
          const clearEvents = collected.filter(
            (ev) =>
              ev.event.type === "action.cleared" && ev.event.proposalId === proposal.proposalId,
          );
          expect(clearEvents).toHaveLength(0);
          expect(yield* gate.getPendingProposal(opened.callId, opened.epoch)).toBeNull();
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  // R3 P1-3b: Interrupted confirm after dispatch with a rejected receipt never emits confirmed, releases active slot, and blocks replay.
  it.effect(
    "marks interrupted post-dispatch confirm with rejected command receipt as consumed_failed, releasing active slot and blocking replay without emitting confirmed",
    () =>
      Effect.gen(function* () {
        const sendStarted = yield* Deferred.make<void>();
        const sendGate = yield* Deferred.make<void>();
        const harness = makeHarness({
          sendStartedSignal: sendStarted,
          sendGate,
          receiptStatus: "rejected",
        });
        yield* Effect.gen(function* () {
          yield* seedHub;
          const { opened } = yield* openLiveCall();
          const gate = yield* ScopedActionGate.ScopedActionGate;
          const calls = yield* CallService.ProjectHubVoiceCallService;

          const eventsScope = yield* Scope.make();
          const eventsStream = yield* gate.subscribeEvents.pipe(Scope.provide(eventsScope));
          const collected: Array<ScopedActionGate.ScopedActionProposalEvent> = [];
          const collectFiber = yield* eventsStream.pipe(
            Stream.runForEach((ev) =>
              Effect.sync(() => {
                collected.push(ev);
              }),
            ),
            Effect.forkChild,
          );
          yield* Effect.yieldNow;

          const proposal = yield* gate.stageProposal({
            session: VALID_SESSION,
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            roster: [REF_A],
            utteranceId: "u-r3-rejected-interrupt",
            target: REF_A,
            action: { kind: "send", text: "Run rejected interrupted send" },
          });

          const confirmFiber = yield* calls
            .confirm(VALID_SESSION, {
              callId: opened.callId,
              epoch: opened.epoch,
              deviceId: "web-dev-1",
              proposalId: proposal.proposalId,
              utteranceId: proposal.utteranceId,
              target: REF_A,
              action: proposal.action,
            })
            .pipe(Effect.forkChild);

          yield* Deferred.await(sendStarted);
          yield* Fiber.interrupt(confirmFiber);
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(collectFiber);
          yield* Scope.close(eventsScope, { _tag: "Success", value: undefined } as never);

          const clearEvents = collected.filter(
            (ev) =>
              ev.event.type === "action.cleared" && ev.event.proposalId === proposal.proposalId,
          );
          expect(clearEvents).toHaveLength(0);
          expect(yield* gate.getPendingProposal(opened.callId, opened.epoch)).toBeNull();

          // Replay of the failed proposal is permanently blocked.
          const replay = yield* calls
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
          expect(replay._tag).toBe("Failure");
          if (replay._tag === "Failure") {
            expect(replay.failure._tag).toBe("ProjectHubConflictError");
          }

          // Active slot was released, so a fresh proposal can be staged cleanly.
          const nextProposal = yield* gate.stageProposal({
            session: VALID_SESSION,
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            roster: [REF_A],
            utteranceId: "u-r3-next-after-reject",
            target: REF_A,
            action: { kind: "send", text: "Fresh follow-up action" },
          });
          expect(nextProposal.proposalId).not.toBe(proposal.proposalId);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "allows confirming a proposal staged on rotated media sessionId-2 via RPC sessionId-1 with matching DPoP proofKeyThumbprint and deviceId",
    () =>
      Effect.gen(function* () {
        const session2 = AuthSessionId.make("session-2");
        const harness = makeHarness({
          proofKeysBySession: new Map([
            [SESSION_1, "thumb-1"],
            [session2, "thumb-1"],
          ]),
        });
        yield* Effect.gen(function* () {
          yield* seedHub;
          const calls = yield* CallService.ProjectHubVoiceCallService;
          const gate = yield* ScopedActionGate.ScopedActionGate;

          const rpcSession1: CallService.VoiceCallActorSession = {
            sessionId: SESSION_1,
            subject: "cloud-connect",
            method: "dpop-access-token",
            scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
            proofKeyThumbprint: "thumb-1",
          };
          const mediaSession2: CallService.VoiceCallActorSession = {
            sessionId: session2,
            subject: "cloud-connect",
            method: "dpop-access-token",
            scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
          };

          const opened = yield* calls.open(rpcSession1, {
            deviceId: "web-dev-1",
            roster: [REF_A],
          });
          yield* calls.redeemGrant(mediaSession2, {
            grantToken: opened.grantToken,
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
          });
          yield* gate.setVisibility({
            callId: opened.callId,
            epoch: opened.epoch,
            state: "foreground",
          });

          const proposal = yield* gate.stageProposal({
            session: mediaSession2,
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            roster: [REF_A],
            utteranceId: "u-dpop-rotated",
            target: REF_A,
            action: { kind: "send", text: "Deploy rotated DPoP build" },
          });

          const receipt = yield* calls.confirm(rpcSession1, {
            callId: opened.callId,
            epoch: opened.epoch,
            deviceId: "web-dev-1",
            proposalId: proposal.proposalId,
            utteranceId: proposal.utteranceId,
            target: REF_A,
            action: proposal.action,
          });
          expect(receipt.status).toBe("started");
          expect(harness.sendCalls).toHaveLength(1);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "rejects confirming a rotated proposal when proofKeyThumbprint, subject, deviceId, or non-DPoP sessionId mismatches",
    () =>
      Effect.gen(function* () {
        const session2 = AuthSessionId.make("session-2");
        const sessionOtherKey = AuthSessionId.make("session-other-key");
        const cookieSession1 = AuthSessionId.make("session-cookie-1");
        const cookieSession2 = AuthSessionId.make("session-cookie-2");
        const harness = makeHarness({
          proofKeysBySession: new Map<AuthSessionId, string | undefined>([
            [SESSION_1, "thumb-1"],
            [session2, "thumb-1"],
            [sessionOtherKey, "thumb-2"],
            [cookieSession1, undefined],
            [cookieSession2, undefined],
          ]),
        });
        yield* Effect.gen(function* () {
          yield* seedHub;
          const gate = yield* ScopedActionGate.ScopedActionGate;

          const mediaSession2: CallService.VoiceCallActorSession = {
            sessionId: session2,
            subject: "cloud-connect",
            method: "dpop-access-token",
            scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
          };

          yield* gate.setVisibility({
            callId: "call-dpop-neg",
            epoch: 1,
            state: "foreground",
          });
          const proposal = yield* gate.stageProposal({
            session: mediaSession2,
            callId: "call-dpop-neg",
            epoch: 1,
            deviceId: "web-dev-1",
            roster: [REF_A],
            utteranceId: "u-dpop-neg",
            target: REF_A,
            action: { kind: "send", text: "Sensitive directive" },
          });

          const baseReq = {
            callId: "call-dpop-neg",
            epoch: 1,
            deviceId: "web-dev-1",
            proposalId: proposal.proposalId,
            utteranceId: proposal.utteranceId,
            target: REF_A,
            action: proposal.action,
          };

          // Different DPoP key
          const wrongKey = yield* gate
            .confirm({
              session: {
                sessionId: sessionOtherKey,
                subject: "cloud-connect",
                method: "dpop-access-token",
                scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
                proofKeyThumbprint: "thumb-2",
              },
              callId: "call-dpop-neg",
              epoch: 1,
              deviceId: "web-dev-1",
              roster: [REF_A],
              request: baseReq,
            })
            .pipe(Effect.result);
          expect(wrongKey._tag).toBe("Failure");
          if (wrongKey._tag === "Failure") {
            expect(wrongKey.failure._tag).toBe("EnvironmentAuthorizationError");
          }

          // Same DPoP key, different subject
          const wrongSubject = yield* gate
            .confirm({
              session: {
                sessionId: SESSION_1,
                subject: "different-subject",
                method: "dpop-access-token",
                scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
                proofKeyThumbprint: "thumb-1",
              },
              callId: "call-dpop-neg",
              epoch: 1,
              deviceId: "web-dev-1",
              roster: [REF_A],
              request: baseReq,
            })
            .pipe(Effect.result);
          expect(wrongSubject._tag).toBe("Failure");
          if (wrongSubject._tag === "Failure") {
            expect(wrongSubject.failure._tag).toBe("EnvironmentAuthorizationError");
          }

          // Same DPoP key and subject, different deviceId
          const wrongDevice = yield* gate
            .confirm({
              session: {
                sessionId: SESSION_1,
                subject: "cloud-connect",
                method: "dpop-access-token",
                scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
                proofKeyThumbprint: "thumb-1",
              },
              callId: "call-dpop-neg",
              epoch: 1,
              deviceId: "web-dev-other",
              roster: [REF_A],
              request: { ...baseReq, deviceId: "web-dev-other" },
            })
            .pipe(Effect.result);
          expect(wrongDevice._tag).toBe("Failure");
          if (wrongDevice._tag === "Failure") {
            expect(wrongDevice.failure._tag).toBe("EnvironmentAuthorizationError");
          }

          // Non-DPoP cookie session must still require exact sessionId match.
          yield* gate.setVisibility({
            callId: "call-cookie-neg",
            epoch: 1,
            state: "foreground",
          });
          const cookieProposal = yield* gate.stageProposal({
            session: {
              sessionId: cookieSession1,
              subject: "browser",
              method: "browser-session-cookie",
              scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
            },
            callId: "call-cookie-neg",
            epoch: 1,
            deviceId: "web-dev-1",
            roster: [REF_A],
            utteranceId: "u-cookie-neg",
            target: REF_A,
            action: { kind: "send", text: "Cookie directive" },
          });
          const cookieMismatch = yield* gate
            .confirm({
              session: {
                sessionId: cookieSession2,
                subject: "browser",
                method: "browser-session-cookie",
                scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
              },
              callId: "call-cookie-neg",
              epoch: 1,
              deviceId: "web-dev-1",
              roster: [REF_A],
              request: {
                callId: "call-cookie-neg",
                epoch: 1,
                deviceId: "web-dev-1",
                proposalId: cookieProposal.proposalId,
                utteranceId: cookieProposal.utteranceId,
                target: REF_A,
                action: cookieProposal.action,
              },
            })
            .pipe(Effect.result);
          expect(cookieMismatch._tag).toBe("Failure");
          if (cookieMismatch._tag === "Failure") {
            expect(cookieMismatch.failure._tag).toBe("EnvironmentAuthorizationError");
          }
          expect(harness.sendCalls).toHaveLength(0);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "preserves proposals on an untouched same-key DPoP session when another sessionId is removed, and clears them on device-wide revocation",
    () =>
      Effect.gen(function* () {
        const sessionChanges = yield* PubSub.unbounded<SessionStore.SessionCredentialChange>();
        const session2 = AuthSessionId.make("session-2");
        const otherSession = AuthSessionId.make("session-other");
        const harness = makeHarness({
          sessionChanges,
          proofKeysBySession: new Map([
            [SESSION_1, "thumb-1"],
            [session2, "thumb-1"],
            [otherSession, "thumb-other"],
          ]),
        });
        yield* Effect.gen(function* () {
          yield* seedHub;
          const calls = yield* CallService.ProjectHubVoiceCallService;
          const gate = yield* ScopedActionGate.ScopedActionGate;

          const rpcSession1: CallService.VoiceCallActorSession = {
            sessionId: SESSION_1,
            subject: "cloud-connect",
            method: "dpop-access-token",
            scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
            proofKeyThumbprint: "thumb-1",
          };
          const rotatedMediaSession2: CallService.VoiceCallActorSession = {
            sessionId: session2,
            subject: "cloud-connect",
            method: "dpop-access-token",
            scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
          };
          const otherDeviceSession: CallService.VoiceCallActorSession = {
            sessionId: otherSession,
            subject: "cloud-connect",
            method: "dpop-access-token",
            scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
            proofKeyThumbprint: "thumb-other",
          };

          // Open on SESSION_1, redeem on fresh SESSION_2, and stage a proposal on SESSION_2.
          const openedB = yield* calls.open(rpcSession1, {
            deviceId: "web-dev-1",
            roster: [REF_A],
          });
          const leaseB = yield* calls.redeemGrant(rotatedMediaSession2, {
            grantToken: openedB.grantToken,
            callId: openedB.callId,
            epoch: openedB.epoch,
            deviceId: "web-dev-1",
          });

          yield* gate.stageProposal({
            session: rpcSession1,
            callId: "call-dpop-a",
            epoch: 1,
            deviceId: "web-dev-a",
            roster: [REF_A],
            utteranceId: "u-rev-a",
            target: REF_A,
            action: { kind: "send", text: "Session A proposal" },
          });
          yield* gate.stageProposal({
            session: rotatedMediaSession2,
            callId: openedB.callId,
            epoch: openedB.epoch,
            deviceId: "web-dev-1",
            roster: [REF_A],
            utteranceId: "u-rev-b",
            target: REF_A,
            action: { kind: "send", text: "Rotated session B proposal" },
          });
          yield* gate.stageProposal({
            session: otherDeviceSession,
            callId: "call-dpop-other",
            epoch: 1,
            deviceId: "web-dev-2",
            roster: [REF_A],
            utteranceId: "u-rev-other",
            target: REF_A,
            action: { kind: "send", text: "Unrelated device proposal" },
          });

          expect(yield* gate.getPendingProposal("call-dpop-a", 1)).not.toBeNull();
          expect(yield* gate.getPendingProposal(openedB.callId, openedB.epoch)).not.toBeNull();
          expect(yield* gate.getPendingProposal("call-dpop-other", 1)).not.toBeNull();

          // Removing SESSION_1 clears ONLY proposals on SESSION_1; the live call and proposal on same-key SESSION_2 survive.
          yield* Effect.yieldNow;
          yield* PubSub.publish(sessionChanges, { type: "clientRemoved", sessionId: SESSION_1 });
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          expect(yield* gate.getPendingProposal("call-dpop-a", 1)).toBeNull();
          expect(leaseB.isLive()).toBe(true);
          expect(yield* gate.getPendingProposal(openedB.callId, openedB.epoch)).not.toBeNull();
          expect(yield* gate.getPendingProposal("call-dpop-other", 1)).not.toBeNull();

          // Device-wide revocation (revokeByProofKey emits clientRemoved for every affected sessionId, including SESSION_2) clears SESSION_2 too.
          yield* PubSub.publish(sessionChanges, { type: "clientRemoved", sessionId: session2 });
          expect(yield* Deferred.await(leaseB.revocation)).toBe("access_revoked");
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          expect(leaseB.isLive()).toBe(false);
          expect(yield* gate.getPendingProposal(openedB.callId, openedB.epoch)).toBeNull();
          expect(yield* gate.getPendingProposal("call-dpop-other", 1)).not.toBeNull();
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});

const autoRunFixture = (
  capabilities: { supportsVoiceAutoRun?: boolean } = { supportsVoiceAutoRun: true },
) =>
  Effect.gen(function* () {
    yield* seedHub;
    const { lease } = yield* openLiveCall(VALID_SESSION, "web-dev-1", "none", capabilities);
    const gate = yield* ScopedActionGate.ScopedActionGate;
    const configs = yield* ProjectHubConfigService.ProjectHubConfigService;
    const set = (voiceAutoRun: boolean) =>
      configs.updateExisting({ projectId: PROJ_A, voiceAutoRun });
    const stage = (utteranceId: string, session = VALID_SESSION) =>
      gate.stageProposal({
        session,
        supportsVoiceAutoRun: lease.supportsVoiceAutoRun,
        callId: lease.callId,
        epoch: lease.epoch,
        deviceId: lease.deviceId,
        roster: lease.roster,
        isCallLive: lease.isLive,
        utteranceId,
        target: REF_A,
        action: { kind: "send", text: "Check logs" },
      });
    return { set, stage };
  });

it.effect("defaults to staging while locked", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const { stage } = yield* autoRunFixture();
    expect((yield* stage("one")).receipt).toBeUndefined();
    expect(harness.sendCalls).toHaveLength(0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each(["started", "queued"] as const)(
  "auto-runs once for a capable locked caller with a %s receipt",
  (sendMode) => {
    const harness = makeHarness({ sendMode });
    return Effect.gen(function* () {
      const { set, stage } = yield* autoRunFixture();
      yield* set(true);
      expect((yield* stage("one")).receipt?.status).toBe(sendMode);
      expect(harness.sendCalls).toHaveLength(1);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("never replays a delivered utterance", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const { set, stage } = yield* autoRunFixture();
    yield* set(true);
    yield* stage("one");
    expect((yield* Effect.flip(stage("one")))._tag).toBe("ProjectHubConflictError");
    expect(harness.sendCalls).toHaveLength(1);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("turning auto-run off mid-call stages the next proposal", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const { set, stage } = yield* autoRunFixture();
    yield* set(true);
    yield* stage("one");
    yield* set(false);
    expect((yield* stage("two")).receipt).toBeUndefined();
    expect(harness.sendCalls).toHaveLength(1);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("auto-run refuses guest credentials even with operate scope", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const { set, stage } = yield* autoRunFixture();
    yield* set(true);
    expect(
      (yield* Effect.flip(stage("one", { ...VALID_SESSION, subject: "guest:viewer" })))._tag,
    ).toBe("EnvironmentAuthorizationError");
    expect(harness.sendCalls).toHaveLength(0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("stages for a caller that omitted auto-run support even when enabled", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const { set, stage } = yield* autoRunFixture({});
    yield* set(true);
    expect((yield* stage("one")).trigger).toBeUndefined();
    expect(harness.sendCalls).toHaveLength(0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("speaks the queued receipt before a silent Coordinator reply", () => {
  const harness = makeHarness({ sendMode: "queued", runFollower: () => Stream.never });
  return Effect.gen(function* () {
    const { set, stage } = yield* autoRunFixture();
    const gate = yield* ScopedActionGate.ScopedActionGate;
    const runs = yield* gate.subscribeConfirmedRuns;
    yield* set(true);
    yield* stage("one");
    const first = yield* runs.pipe(Stream.flatMap(gate.followConfirmedRun), Stream.runHead);
    expect(first).toEqual(Option.some("Action queued."));
  }).pipe(Effect.provide(harness.layer));
});
