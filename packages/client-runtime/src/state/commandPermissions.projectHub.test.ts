import * as EnvironmentServers from "./environmentServers.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Option from "effect/Option";
import type { RpcSession } from "../rpc/session.ts";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { AuthOrchestrationOperateScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubCatchUpBrief } from "@t3tools/contracts/projectHub";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { runAtomCommand } from "./runtime.ts";
import { AVAILABLE_CONNECTION_STATE } from "../connection/model.ts";
import { createServerEnvironmentAtoms } from "./server.ts";
import * as Persistence from "../platform/persistence.ts";
import {
  acknowledgeProjectHubVisit,
  dismissProjectHubCatchUpBrief,
  getProjectHubCatchUpState,
  resetProjectHubCatchUpStoreForTests,
} from "../projectHubCatchUp.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));
const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.initial()),
);
const env = EnvironmentId.make("target");
const grant = (allowed: boolean): AuthSessionState => ({
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes: allowed ? [AuthOrchestrationOperateScope] : [],
  permissions: allowed ? [AuthOrchestrationOperateScope] : [],
});

it.effect(
  "projectHubAcknowledgeVisit does not let a post-dismiss remount join an unsettled pre-dismiss visit RPC",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        resetProjectHubCatchUpStoreForTests();
        const projectId = ProjectId.make("proj-dismiss-remount-no-stale-join");
        const visitKey = `${env}:${projectId}`;
        const staleBrief: ProjectHubCatchUpBrief = {
          since: "2026-11-28T02:00:00.000Z",
          generatedAt: "2026-11-28T14:00:00.000Z",
          triggeredBy: "quiet_hours",
          pausedUntil: "2026-11-28T18:00:00.000Z",
          completedTasks: [],
          completedTasksTotal: 0,
          blockedOrFailedTasks: [],
          blockedOrFailedTasksTotal: 0,
          unreadOutbox: [],
          unreadOutboxTotal: 0,
          recentDecisionsAndReviews: [],
          recentDecisionsAndReviewsTotal: 0,
          mergedPullRequests: [],
          mergedPullRequestsTotal: 0,
        };

        const firstVisitStarted = yield* Deferred.make<void>();
        const firstVisitDeferred = yield* Deferred.make<{
          readonly pausedSuppression: boolean;
          readonly pausedUntil: string | null;
          readonly flushedOutboxCount: number;
          readonly brief: ProjectHubCatchUpBrief | null;
        }>();
        let visitCalls = 0;
        let dismissCalls = 0;

        const rpcSession = {
          client: {
            [WS_METHODS.projectHubAcknowledgeVisit]: (input: {
              readonly projectId: ProjectId;
              readonly dismissBrief?: boolean;
            }) => {
              if (input.dismissBrief === true) {
                dismissCalls += 1;
                return Effect.succeed({
                  pausedSuppression: false,
                  pausedUntil: null,
                  flushedOutboxCount: 0,
                  brief: null,
                });
              }
              visitCalls += 1;
              if (visitCalls === 1) {
                Deferred.doneUnsafe(firstVisitStarted, Effect.void);
                return Deferred.await(firstVisitDeferred);
              }
              return Effect.succeed({
                pausedSuppression: false,
                pausedUntil: null,
                flushedOutboxCount: 0,
                brief: null,
              });
            },
          },
        } as unknown as RpcSession;

        const supervisor = {
          target: { environmentId: env, label: "target" },
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(rpcSession)),
        } as unknown as EnvironmentSupervisor["Service"];

        const serverRuntime = Atom.runtime(
          Layer.mergeAll(
            Layer.mock(EnvironmentServers.EnvironmentServers)({ subscription: {} }),
            Layer.succeed(EnvironmentRegistry, {
              run: (_id: EnvironmentId, effect: Effect.Effect<unknown>) =>
                Effect.provideService(effect, EnvironmentSupervisor, supervisor),
            } as unknown as EnvironmentRegistry["Service"]),
            Layer.succeed(Persistence.EnvironmentCacheStore, {
              loadServerConfig: () => Effect.succeedNone,
            } as unknown as Persistence.EnvironmentCacheStore["Service"]),
          ),
        );
        const serverAtoms = createServerEnvironmentAtoms(serverRuntime, {
          initialConfigValueAtom: () => Atom.make({} as ServerConfig),
        });
        const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (reg) =>
          Effect.sync(() => reg.dispose()),
        );
        registry.set(sessions(env), AsyncResult.success(grant(true)));

        const callAcknowledgeVisit = (dismissBrief?: boolean) =>
          runAtomCommand(
            registry,
            serverAtoms.projectHubAcknowledgeVisit,
            {
              environmentId: env,
              input: dismissBrief === true ? { projectId, dismissBrief: true } : { projectId },
            },
            { reportFailure: false, reportDefect: false },
          ).then((result) =>
            result._tag === "Success"
              ? { ok: true as const, brief: result.value.brief }
              : { ok: false as const },
          );

        // 1. Pre-dismiss visit RPC starts and stays pending across dismissal.
        const preDismissVisitPromise = acknowledgeProjectHubVisit(visitKey, () =>
          callAcknowledgeVisit(),
        );
        yield* Deferred.await(firstVisitStarted);
        expect(visitCalls).toBe(1);

        // 2. User clicks Dismiss; dismiss RPC completes on the server.
        const dismissResult = yield* Effect.promise(() =>
          dismissProjectHubCatchUpBrief(visitKey, () => callAcknowledgeVisit(true)),
        );
        expect(dismissResult.ok).toBe(true);
        expect(dismissCalls).toBe(1);
        expect(getProjectHubCatchUpState(visitKey).brief).toBeNull();

        // 3. Component remounts while pre-dismiss visit #1 is STILL unsettled.
        //    It MUST issue a fresh transport call (visitCalls === 2) rather than joining #1.
        const postDismissOutcome = yield* Effect.promise(() =>
          acknowledgeProjectHubVisit(visitKey, () => callAcknowledgeVisit()),
        );
        expect(visitCalls).toBe(2);
        expect(postDismissOutcome).toEqual({ ok: true, brief: null });
        expect(getProjectHubCatchUpState(visitKey).brief).toBeNull();

        // 4. Stale pre-dismiss visit #1 finally settles with the old brief; card stays dismissed.
        yield* Deferred.succeed(firstVisitDeferred, {
          pausedSuppression: true,
          pausedUntil: staleBrief.pausedUntil,
          flushedOutboxCount: 0,
          brief: staleBrief,
        });
        yield* Effect.promise(() => preDismissVisitPromise);
        expect(getProjectHubCatchUpState(visitKey).brief).toBeNull();

        resetProjectHubCatchUpStoreForTests();
      }),
    ),
);
