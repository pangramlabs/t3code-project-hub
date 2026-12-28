import { makeForegroundWorkTracker } from "../orchestration-v2/foregroundWork.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  isLiveSubagentShell,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import {
  MAX_RELAY_CHILD_TITLE_LENGTH,
  MAX_RELAY_CHILD_TITLES,
  MAX_RELAY_CHILD_WAITING_IDS,
  RelayApi,
  sanitizeRelayChildrenSummary,
  truncateRelayText,
  type RelayAgentActivityChildrenSummary,
  RelayAgentActivityPublishRateLimitedError,
  RelayAuthInvalidError,
  type RelayAgentActivityPublishProofPayload,
  type RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import {
  type SubagentRequestAwareness,
  projectThreadAwarenessV2,
  subagentUserWait,
  turnItemCanChangeUserWait,
} from "@t3tools/shared/agentAwareness";
import { turnItemUpdateCanEndBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import { normalizeRelayIssuer, RELAY_ACTIVITY_PUBLISH_TYP } from "@t3tools/shared/relayJwt";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  AGENT_ACTIVITY_PENDING_REMOVALS_SECRET,
  isAgentActivityPublishingEnabledValue,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import { EnvironmentSigningKey } from "../cloud/environmentKeys.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadNotificationSummaryService from "../projectHub/ThreadNotificationSummaryService.ts";
import * as StateOwnership from "../environment/StateOwnership.ts";
import { forkParked } from "../serverActivation.ts";

export class AgentAwarenessRelay extends Context.Service<
  AgentAwarenessRelay,
  {
    readonly publishThread: (threadId: ThreadId) => Effect.Effect<void>;
    /**
     * Claims a thread's row for another service: its state replaces the thread's projection, and
     * null shows nothing while keeping the claim unless tracked child workers remain live.
     * Published by the projection's worker, so the claim lands after any in-flight publish and is
     * replayed after a relink.
     */
    readonly publishState: (
      threadId: ThreadId,
      state: RelayAgentActivityState | null,
      options?: { readonly idleWithChildrenState?: RelayAgentActivityState },
    ) => Effect.Effect<void>;
    /** Hands a claimed row back to the projection. True once the relay's row was replaced or cleared. */
    readonly releaseState: (threadId: ThreadId) => Effect.Effect<boolean>;
    readonly drain: Effect.Effect<void>;
    readonly requestCatchUp: () => Effect.Effect<void>;
    /** Call once the link's credential is gone, before another link is stored. */
    readonly forgetLink: Effect.Effect<void>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/relay/AgentAwarenessRelay") {}

function eventThreadId(event: OrchestrationV2DomainEvent): ThreadId {
  return event.threadId;
}

export function shouldPublishAgentAwarenessEvent(
  event: OrchestrationV2DomainEvent,
  foreground = false,
): boolean {
  if (event.type === "thread.created" && event.payload.historyOrigin === "v1_import") {
    return false;
  }
  switch (event.type) {
    case "thread.created":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.metadata-updated":
    case "thread.pull-request-link-updated":
    case "thread.pull-request-synced":
    case "thread.issue-synced":
    case "thread.settled":
    case "thread.model-selection-updated":
    case "thread.provider-switched":
    case "run.created":
    case "run.updated":
    case "runtime-request.updated":
    case "subagent.updated":
    case "provider-thread.updated":
      return true;
    // Unsettling must not re-alert a dismissed result.
    case "thread.unsettled":
    case "thread.guest-share-updated":
    case "thread.snoozed":
    case "thread.unsnoozed":
    case "thread.auto-settle-set":
    case "thread.pinned":
    case "thread.unpinned":
    case "thread.pin-reordered":
    case "thread.active-reordered":
    case "thread.tags-updated":
    case "thread.tool-overrides-updated":
    case "thread.visited":
    case "thread.visit-recorded":
    case "thread.marked-unread":
    case "thread.runtime-mode-updated":
    case "thread.interaction-mode-updated":
    case "run.background-work-cancelled":
    case "run.output-submitted":
    case "run-attempt.created":
    case "run-attempt.updated":
    case "node.updated":
    case "provider-session.attached":
    case "provider-session.updated":
    case "provider-session.detached":
    case "provider-turn.updated":
      return false;
    case "turn-item.updated":
      return (
        turnItemCanChangeUserWait(event.payload) ||
        (!foreground && turnItemUpdateCanEndBackgroundWork(event.payload))
      );
    case "message.updated":
    case "plan.updated":
    case "checkpoint-scope.created":
    case "checkpoint.captured":
    case "checkpoint.rollback-requested":
    case "context-handoff.updated":
    case "context-transfer.created":
    case "context-transfer.updated":
      return false;
  }
}

export const makeAgentAwarenessPublishWorker = Effect.fnUntraced(function* <R>(
  publish: (threadId: ThreadId) => Effect.Effect<void, never, R>,
) {
  const queued = new Set<ThreadId>();
  const worker = yield* makeDrainableWorker((threadId: ThreadId) =>
    Effect.sync(() => queued.delete(threadId)).pipe(Effect.andThen(publish(threadId))),
  );
  const enqueue = (threadId: ThreadId) =>
    Effect.suspend(() => {
      if (queued.has(threadId)) return Effect.void;
      // Remove queued IDs when processing starts so publication can queue one later update.
      queued.add(threadId);
      return worker.enqueue(threadId);
    }).pipe(Effect.uninterruptible);
  return { enqueue, drain: worker.drain };
});

function agentAwarenessPublishIdentity(
  state: RelayAgentActivityState | null,
  waitRequestId: string | null = null,
  latestRunId: AgentAwarenessThread["latestRunId"] = null,
): string {
  if (state === null) {
    return "null";
  }
  const { updatedAt: _updatedAt, ...meaningfulState } = state;
  // A publish pause can hide the running phase between two results, just as
  // a next request reads the same as the last one but is a new wait.
  const id = state.phase === "completed" || state.phase === "failed" ? latestRunId : waitRequestId;
  return JSON.stringify(id === null ? meaningfulState : [meaningfulState, id]);
}

const CLEARED_PUBLISH_IDENTITY = agentAwarenessPublishIdentity(null);

// A published tombstone stays recorded so repeats are skipped, but it is not live state.
function hasLivePublishedState(
  publishedStateByThread: ReadonlyMap<ThreadId, string>,
  threadId: ThreadId,
): boolean {
  const identity = publishedStateByThread.get(threadId);
  return identity !== undefined && identity !== CLEARED_PUBLISH_IDENTITY;
}

function resolveAgentActivityPublishingStartupState(input: {
  readonly relayConfigured: boolean;
  readonly publishEnabled: boolean;
}): "waiting-for-link" | "disabled" | "enabled" {
  if (!input.relayConfigured) {
    return "waiting-for-link";
  }
  return input.publishEnabled ? "enabled" : "disabled";
}

// The relay marks a Live Activity stale 10 minutes after each push, so a long run with no phase
// change must be re-published sooner or iOS shows "Out of date".
const RELAY_AGENT_ACTIVITY_HEARTBEAT_INTERVAL_MS = 4 * 60 * 1000;

// Waiting phases are left out: Android keys alerts by phase and time, so a fresh time would re-alert.
function isHeartbeatPhase(phase: RelayAgentActivityState["phase"] | undefined): boolean {
  return phase === "starting" || phase === "running";
}

function isWaitingPhase(phase: RelayAgentActivityState["phase"] | undefined): boolean {
  return phase === "waiting_for_approval" || phase === "waiting_for_input";
}

// The same wait reads the same apart from the project title, which a rename changes.
function waitIdentity(state: RelayAgentActivityState, waitRequestId: string | null): string {
  return agentAwarenessPublishIdentity({ ...state, projectTitle: "" }, waitRequestId);
}

const RELAY_AGENT_ACTIVITY_DETAIL_MAX_LENGTH = 160;
const REDACTED_RELAY_AGENT_FAILURE_DETAIL = "The agent run failed.";
const RELAY_AGENT_ACTIVITY_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000] as const;
const isRelayAuthInvalidError = Schema.is(RelayAuthInvalidError);
const isRelayPublishRateLimitedError = Schema.is(RelayAgentActivityPublishRateLimitedError);
const PendingRemovalsJson = Schema.fromJsonString(Schema.Array(ThreadId));
const decodePendingRemovals = Schema.decodeUnknownOption(PendingRemovalsJson);
const encodePendingRemovals = Schema.encodeEffect(PendingRemovalsJson);
// Nothing else re-queues a thread when the network returns, so a lost terminal state is retried until it lands.
const RELAY_AGENT_ACTIVITY_STEADY_RETRY_DELAY_MS = 60_000;

function sanitizeRelayAgentActivityState(
  state: RelayAgentActivityState | null,
  options?: { readonly allowFailedDetail?: boolean },
): RelayAgentActivityState | null {
  if (state === null) {
    return null;
  }
  const { detail: _detail, children: rawChildren, ...rest } = state;
  const detail = (
    state.phase === "failed" && options?.allowFailedDetail !== true
      ? REDACTED_RELAY_AGENT_FAILURE_DETAIL
      : state.detail
  )
    ?.trim()
    .slice(0, RELAY_AGENT_ACTIVITY_DETAIL_MAX_LENGTH)
    .trim();
  const children =
    state.phase === "completed" || state.phase === "failed"
      ? undefined
      : sanitizeRelayChildrenSummary(rawChildren);
  return {
    ...rest,
    ...(detail ? { detail } : {}),
    ...(children === undefined ? {} : { children }),
  };
}

function relayEnvironmentClient(token: string) {
  return HttpClient.mapRequest(HttpClientRequest.setHeader("authorization", `Bearer ${token}`));
}

function deliveryStats(
  deliveries: ReadonlyArray<{
    readonly ok: boolean;
    readonly queued?: boolean | undefined;
    readonly kind: string;
    readonly apnsStatus?: number | null;
    readonly apnsReason?: string | null;
  }>,
) {
  let queued = 0;
  let successful = 0;
  let failed = 0;
  const failedReasons: string[] = [];
  const kinds = new Set<string>();

  for (const delivery of deliveries) {
    kinds.add(delivery.kind);
    if (delivery.queued) {
      queued += 1;
      continue;
    }
    if (delivery.ok) {
      successful += 1;
      continue;
    }
    failed += 1;
    failedReasons.push(`${delivery.apnsStatus ?? "transport"}:${delivery.apnsReason ?? "unknown"}`);
  }

  return {
    total: deliveries.length,
    queued,
    successful,
    failed,
    kinds: [...kinds],
    failedReasons,
  };
}

const makePublishProof = Effect.fn("makePublishProof")(function* (input: {
  readonly relayIssuer: string;
  readonly environmentId: string;
  readonly threadId: ThreadId;
  readonly state: RelayAgentActivityState | null;
  readonly jti: string;
}) {
  const now = yield* DateTime.now;
  const expiresAt = DateTime.add(now, { minutes: 5 });
  const payload = {
    iss: `t3-env:${input.environmentId}`,
    aud: normalizeRelayIssuer(input.relayIssuer),
    sub: input.environmentId,
    jti: input.jti,
    iat: Math.floor(now.epochMilliseconds / 1_000),
    exp: Math.floor(expiresAt.epochMilliseconds / 1_000),
    environmentId: input.environmentId as RelayAgentActivityPublishProofPayload["environmentId"],
    threadId: input.threadId,
    state: input.state,
  } satisfies RelayAgentActivityPublishProofPayload;
  const signingKey = yield* EnvironmentSigningKey;
  return yield* signingKey.sign({ typ: RELAY_ACTIVITY_PUBLISH_TYP, payload });
});

function describeThreadShellForAwareness(
  thread: Option.Option<AgentAwarenessThread>,
): Record<string, unknown> {
  if (Option.isNone(thread)) {
    return { found: false };
  }
  const shell = thread.value;
  return {
    found: true,
    status: shell.status,
    activityRunStatus: shell.activityRunStatus ?? null,
    activeRunId: shell.activeRunId ?? null,
    latestRunId: shell.latestRunId ?? null,
    pendingRuntimeRequestKind: shell.pendingRuntimeRequest?.kind ?? null,
    hasActionableProposedPlan: shell.hasActionableProposedPlan,
  };
}

interface TrackedSubagent {
  // Android keys alerts by phase and time. Each child keeps its alert through sibling waits.
  alert?: SubagentAlert | undefined;
  readonly topLevelThreadId: ThreadId;
  readonly requestId: string | undefined;
  readonly title: string;
  readonly createdAtMs: number;
  readonly startOrder: number;
  readonly updatedAt: DateTime.Utc;
  readonly waitsForInput: boolean;
  readonly stale: boolean;
}

interface SubagentWait extends SubagentRequestAwareness {
  readonly child: TrackedSubagent;
}
interface SubagentAlert {
  readonly requestId: string;
  readonly updatedAt: string;
}

function maxIsoTimestamp(baseIso: string, childUpdatedAt: DateTime.Utc | null): string {
  if (childUpdatedAt === null) return baseIso;
  const baseDate = DateTime.make(baseIso);
  if (Option.isNone(baseDate)) return DateTime.formatIso(childUpdatedAt);
  return DateTime.formatIso(DateTime.max(baseDate.value, childUpdatedAt));
}

function workingTemplateFromOwnedState(state: RelayAgentActivityState): RelayAgentActivityState {
  const {
    actions: _actions,
    actionTarget: _actionTarget,
    detail: _detail,
    children: _children,
    ...rest
  } = state;
  return {
    ...rest,
    phase: "running",
    headline: state.phase === "running" ? state.headline : "Coordinator is working",
  };
}

const waitingUser = (thread: AgentAwarenessThread | null) =>
  thread !== null && thread.archivedAt === null ? subagentUserWait(thread) : null;

function isActiveSubagent(thread: AgentAwarenessThread | null): boolean {
  return (
    thread !== null &&
    thread.archivedAt === null &&
    thread.lineage.relationshipToParent === "subagent" &&
    isLiveSubagentShell(thread)
  );
}

const hasSideChatResult = (environmentId: EnvironmentId, thread: AgentAwarenessThread) =>
  thread.lineage.sideChat === true &&
  thread.archivedAt === null &&
  projectThreadAwarenessV2({ environmentId, project: { title: "" }, thread }) !== null;

function resolveAgentAwarenessRelayPublishSnapshot(input: {
  readonly environmentId: EnvironmentId;
  readonly thread: Option.Option<AgentAwarenessThread>;
  readonly project: Option.Option<Project>;
  readonly pendingSubagentRequest: SubagentWait | null;
  readonly children?: RelayAgentActivityChildrenSummary | undefined;
}): {
  readonly projectId: string | null;
  readonly state: RelayAgentActivityState | null;
  /** The child request behind the state's wait, when the parent isn't waiting itself. */
  readonly subagentWait: SubagentWait | null;
  /** The request the state waits on, the thread's own or its child's. */
  readonly waitRequestId: string | null;
  readonly reason: "snapshot" | "thread-not-found" | "project-not-found";
} {
  if (Option.isNone(input.thread)) {
    return {
      projectId: null,
      state: null,
      subagentWait: null,
      waitRequestId: null,
      reason: "thread-not-found",
    };
  }
  if (Option.isNone(input.project)) {
    return {
      projectId: input.thread.value.projectId,
      state: null,
      subagentWait: null,
      waitRequestId: null,
      reason: "project-not-found",
    };
  }
  const awarenessInput = {
    environmentId: input.environmentId,
    project: input.project.value,
    thread: input.thread.value,
  };
  const state = projectThreadAwarenessV2({
    ...awarenessInput,
    pendingSubagentRequest: input.pendingSubagentRequest,
  });
  const childDrivesWait =
    input.pendingSubagentRequest !== null &&
    state?.phase !== projectThreadAwarenessV2(awarenessInput)?.phase;
  const enrichedState =
    state !== null &&
    state.phase !== "completed" &&
    state.phase !== "failed" &&
    input.children !== undefined
      ? { ...state, children: input.children }
      : state;
  const ownRequest = input.thread.value.pendingRuntimeRequest;
  const subagentWait = childDrivesWait ? input.pendingSubagentRequest : null;
  return {
    projectId: input.thread.value.projectId,
    state: snoozedCompletion(input.thread.value, enrichedState)
      ? null
      : sanitizeRelayAgentActivityState(enrichedState),
    subagentWait,
    waitRequestId:
      subagentWait?.requestId ??
      (ownRequest !== null && ownRequest.kind !== "auth_refresh" ? ownRequest.id : null),
    reason: "snapshot",
  };
}

// Checked at completion time, so a completion processed after the wake stays silent too.
function snoozedCompletion(
  thread: AgentAwarenessThread,
  state: { readonly phase: string } | null,
): boolean {
  if (state?.phase !== "completed" || thread.latestRunCompletedAt == null) return false;
  const completedAt = DateTime.toEpochMillis(thread.latestRunCompletedAt);
  if (thread.snoozedAt != null && completedAt < DateTime.toEpochMillis(thread.snoozedAt)) {
    return false;
  }
  return isSnoozed(thread, completedAt);
}

function terminalWorkSinceStart(thread: AgentAwarenessThread, startedAt: number): boolean {
  return (
    thread.latestRunCompletedAt != null &&
    DateTime.toEpochMillis(thread.latestRunCompletedAt) > startedAt
  );
}

export function resolveAgentAwarenessRelayActiveThreadIds(input: {
  readonly environmentId: EnvironmentId;
  readonly startedAt: number;
  readonly projects: ReadonlyArray<Pick<Project, "id" | "title">>;
  readonly threads: ReadonlyArray<AgentAwarenessThread>;
}): ReadonlyArray<ThreadId> {
  const projectById = new Map(input.projects.map((project) => [project.id, project]));
  const subagentIds: Array<ThreadId> = [];
  const topLevelIds: Array<ThreadId> = [];
  for (const thread of input.threads) {
    // Process live subagents before top-level threads so parents publish once with their children summary.
    if (isActiveSubagent(thread) || subagentUserWait(thread) !== null) {
      subagentIds.push(thread.id);
      continue;
    }
    const project = projectById.get(thread.projectId);
    if (!project) {
      continue;
    }
    const state = projectThreadAwarenessV2({
      environmentId: input.environmentId,
      project,
      thread,
    });
    if (
      state !== null &&
      (state.phase !== "completed" && state.phase !== "failed"
        ? true
        : terminalWorkSinceStart(thread, input.startedAt))
    ) {
      topLevelIds.push(thread.id);
    }
  }
  return [...subagentIds, ...topLevelIds];
}

export interface AgentAwarenessSource {
  readonly threads: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    | "getAgentAwarenessSnapshot"
    | "streamReactorEvents"
    | "listActiveShellIndex"
    | "getThreadRecords"
  >;
  readonly projects: Pick<ProjectService.ProjectService["Service"], "getById" | "snapshot">;
}

/** @public */
export const makeWithSource = Effect.fn("AgentAwarenessRelay.makeWithSource")(function* ({
  threads,
  projects,
}: AgentAwarenessSource) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const random = yield* SecureRandom.SecureRandom;
  const signingKey = yield* EnvironmentSigningKey;
  const notificationSummaries = yield* Effect.serviceOption(
    ThreadNotificationSummaryService.ThreadNotificationSummaryService,
  );
  const scope = yield* Effect.scope;
  const startedAt = (yield* DateTime.now).epochMilliseconds;
  const catchUpRequests = yield* Queue.dropping<void>(1);
  const catchUpIdle = yield* Latch.make(true);
  const publishedStateByThreadRef = yield* Ref.make(new Map<ThreadId, string>());
  // Threads last published as starting or running, the only ones the heartbeat renews. True once
  // the sweep owes one a re-publish, and until that publish succeeds, so a failed one is retried.
  const heartbeatDueByWorkingThread = new Map<ThreadId, boolean>();
  // A project rename emits no thread event, so the sweep re-reads waiting threads. The thread's time
  // can move without a new wait, so a rename keeps the published time and Android does not re-alert.
  const publishedWaitByThread = new Map<
    ThreadId,
    { readonly identity: string; readonly updatedAt: string }
  >();
  const trackedSubagents = new Map<ThreadId, TrackedSubagent>();
  let nextSubagentOrder = 0;
  // Rows another service claimed through publishState; their own projection stays silent.
  const ownedStates = new Map<ThreadId, RelayAgentActivityState | null>();
  // Fallback working row for an owned thread (e.g. a Coordinator whose own turn ended) while workers run.
  const ownedFallbacks = new Map<ThreadId, RelayAgentActivityState>();
  // Handed-back rows whose replacement has not reached the relay yet.
  const releasedThreads = new Set<ThreadId>();
  // Hand-backs the relay took, so a repeated release cannot clear the projection's newer row.
  const acknowledgedReleases = new Set<ThreadId>();
  // Android keys alerts by phase and time. Keep each child's first alert time
  // even when a sibling's newer request temporarily takes over the parent row.

  // Removals and terminal updates the relay has not confirmed. Persisted because a restart loses
  // the hold and retry timers, and nothing else re-sends them; the relay would show a live row
  // as running until its TTL.
  const pendingRemovals = new Set<ThreadId>(
    yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET).pipe(
      Effect.map((bytes) =>
        Option.isSome(bytes)
          ? Option.getOrElse(decodePendingRemovals(new TextDecoder().decode(bytes.value)), () => [])
          : [],
      ),
      Effect.orElseSucceed((): ReadonlyArray<ThreadId> => []),
    ),
  );
  const savePendingRemovals = Effect.suspend(() =>
    encodePendingRemovals([...pendingRemovals]),
  ).pipe(
    Effect.flatMap((json) =>
      secrets.set(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET, new TextEncoder().encode(json)),
    ),
    Effect.catch((error) =>
      Effect.logWarning("failed to save pending agent activity removals", { error }),
    ),
  );
  const setPendingRemoval = (threadId: ThreadId, pending: boolean) =>
    Effect.suspend(() => {
      if (pendingRemovals.has(threadId) === pending) return Effect.void;
      if (pending) pendingRemovals.add(threadId);
      else pendingRemovals.delete(threadId);
      return savePendingRemovals;
    });

  const readSecretString = (name: string) =>
    secrets
      .get(name)
      .pipe(
        Effect.map((bytes) =>
          Option.isSome(bytes) ? new TextDecoder().decode(bytes.value) : null,
        ),
      );

  const readRelayConfig = Effect.gen(function* () {
    const [url, issuer, environmentCredential] = yield* Effect.all(
      [
        readSecretString(RELAY_URL_SECRET),
        readSecretString(RELAY_ISSUER_SECRET),
        readSecretString(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
      ],
      { concurrency: "unbounded" },
    );
    return url && environmentCredential
      ? { url, issuer: issuer ?? url, environmentCredential }
      : null;
  });

  const readPublishAgentActivityEnabled = readSecretString(PUBLISH_AGENT_ACTIVITY_SECRET).pipe(
    Effect.map(isAgentActivityPublishingEnabledValue),
  );

  const makeRelayClient = (relayConfig: {
    readonly url: string;
    readonly environmentCredential: string;
  }) =>
    HttpApiClient.make(RelayApi, {
      baseUrl: relayConfig.url,
      transformClient: relayEnvironmentClient(relayConfig.environmentCredential),
    });

  let cachedRelayClient: Effect.Success<ReturnType<typeof makeRelayClient>> | undefined;
  let publishedRelayConfig: NonNullable<Effect.Success<typeof readRelayConfig>> | undefined;

  // Confirm through the same worker so tombstones cannot race live updates; recovery clears the deadline.
  const publishConfirmDeadlines = new Map<ThreadId, number>();
  // Threads whose confirmation holds a completion, so a thread that settles during the hold still alerts.
  const heldCompletions = new Set<ThreadId>();
  let schedulePublishConfirm: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;
  // Bumped when the link is forgotten, so nothing armed or in flight under it reaches the next.
  let linkGeneration = 0;
  const publishRetries = new Map<
    ThreadId,
    { readonly attempts: number; timer: Fiber.Fiber<void> | undefined }
  >();
  const cancelPublishRetry = Effect.fnUntraced(function* (threadId: ThreadId) {
    const retry = publishRetries.get(threadId);
    publishRetries.delete(threadId);
    if (retry?.timer !== undefined) yield* Fiber.interrupt(retry.timer);
  });
  const cancelPublishRetries = Effect.suspend(() =>
    Effect.forEach([...publishRetries.keys()], cancelPublishRetry, { discard: true }),
  );
  let schedulePublishRetry: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;
  // A not_authorized rejection is permanent for this credential; relinking stores a new one.
  let rejectedEnvironmentCredential: string | undefined;
  let enqueueTopLevelPublish: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;
  // The relay limits publishes per environment, so a 429 pauses every thread. Threads that change
  // during the pause publish their latest state once when it ends.
  let publishPausedUntilMs = 0;
  const pausedThreads = new Set<ThreadId>();
  const pausePublishing = Effect.fnUntraced(function* (
    threadId: ThreadId,
    retryAfterSeconds: number,
  ) {
    pausedThreads.add(threadId);
    yield* cancelPublishRetry(threadId);
    const now = yield* Clock.currentTimeMillis;
    if (now < publishPausedUntilMs) return;
    publishPausedUntilMs = now + retryAfterSeconds * 1_000;
    yield* Effect.logWarning("T3 Connect is rate limiting agent activity; pausing publishes", {
      retryAfterSeconds,
    });
    yield* Effect.sleep(retryAfterSeconds * 1_000).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          const threads = [...pausedThreads];
          pausedThreads.clear();
          return Effect.forEach(threads, (id) => enqueueTopLevelPublish(id), { discard: true });
        }),
      ),
      Effect.forkIn(scope),
    );
  });
  const resetPublishedConnection = Effect.gen(function* () {
    publishedRelayConfig = undefined;
    cachedRelayClient = undefined;
    publishConfirmDeadlines.clear();
    heldCompletions.clear();
    for (const [childId, entry] of trackedSubagents) {
      trackedSubagents.set(childId, { ...entry, stale: true });
    }
    heartbeatDueByWorkingThread.clear();
    publishedWaitByThread.clear();
    yield* Ref.set(publishedStateByThreadRef, new Map());
  });

  // Everything published or owed belongs to the link, so the next link must not replay it. This
  // never waits on a publish: unlink has to answer within the CLI's deadline. The rate limit is
  // the environment's, so its deadline stays.
  const forgetLink = Effect.suspend(() => {
    linkGeneration += 1;
    pendingRemovals.clear();
    pausedThreads.clear();
    return Effect.all(
      [
        cancelPublishRetries,
        resetPublishedConnection,
        secrets
          .remove(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET)
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to clear pending agent activity removals", { error }),
            ),
          ),
      ],
      { discard: true },
    );
  }).pipe(Effect.uninterruptible, Effect.withSpan("AgentAwarenessRelay.forgetLink"));

  const publishThreadUnsafe = Effect.fn("publishThreadUnsafe")(function* (threadId: ThreadId) {
    const publishAgentActivity = yield* readPublishAgentActivityEnabled;
    if (!publishAgentActivity) {
      yield* cancelPublishRetries;
      yield* resetPublishedConnection;
      yield* Effect.logDebug("agent activity publish skipped; publication disabled", {
        threadId,
      });
      return;
    }
    const relayConfig = yield* readRelayConfig;
    if (!relayConfig) {
      yield* cancelPublishRetries;
      yield* resetPublishedConnection;
      yield* Effect.logDebug("agent activity publish skipped; relay link credentials unavailable", {
        threadId,
      });
      return;
    }
    if (relayConfig.environmentCredential === rejectedEnvironmentCredential) {
      yield* cancelPublishRetries;
      yield* Effect.logDebug("agent activity publish skipped; relay rejected this link", {
        threadId,
      });
      return;
    }
    if (
      publishedRelayConfig?.url !== relayConfig.url ||
      publishedRelayConfig.issuer !== relayConfig.issuer ||
      publishedRelayConfig.environmentCredential !== relayConfig.environmentCredential
    ) {
      yield* resetPublishedConnection;
      publishedRelayConfig = relayConfig;
      // No projection event replays a claimed or handed-back row on a new relay connection.
      yield* Effect.forEach(
        [...ownedStates.keys(), ...releasedThreads].filter((id) => id !== threadId),
        enqueueTopLevelPublish,
        { discard: true },
      );
    }
    const environmentId = yield* serverEnvironment.getEnvironmentId;

    const publishState = Effect.fn("relay.agent_activity.publish")(function* (input: {
      readonly projectId: string | null;
      readonly state: RelayAgentActivityState | null;
      readonly reason: string;
    }) {
      if (cachedRelayClient === undefined) {
        cachedRelayClient = yield* makeRelayClient(relayConfig);
      }
      const relayClient = cachedRelayClient;
      const proof = yield* makePublishProof({
        relayIssuer: relayConfig.issuer,
        environmentId,
        threadId,
        state: input.state,
        jti: yield* random.uuidV4(),
      }).pipe(Effect.provideService(EnvironmentSigningKey, signingKey));

      yield* Effect.logInfo("publishing agent activity for thread", {
        environmentId,
        threadId,
        projectId: input.projectId,
        statePhase: input.state?.phase ?? null,
        hasState: input.state !== null,
        reason: input.reason,
      });

      const response = yield* relayClient.server
        .publishAgentActivity({
          params: {
            environmentId,
            threadId,
          },
          payload: {
            state: input.state,
            proof,
          },
        })
        .pipe(Effect.timeout("10 seconds"));

      yield* Effect.logInfo("agent activity publish completed", {
        environmentId,
        threadId,
        ok: response.ok,
        deliveries: deliveryStats(response.deliveries),
      });
    });

    // Read only this thread; full shell reads would make each activity event scale with all threads.
    const threadShell = yield* readAwarenessThread(threadId);
    yield* trackSubagent(threadId, threadShell);
    const publishedStateByThread = yield* Ref.get(publishedStateByThreadRef);
    const relayMayHoldRow =
      hasLivePublishedState(publishedStateByThread, threadId) || pendingRemovals.has(threadId);
    // Ownership is resolved here, in the one worker, so a claim always lands after in-flight work.
    if (ownedStates.has(threadId)) {
      const owned = ownedStates.get(threadId) ?? null;
      const ownedTemplate = ownedFallbacks.get(threadId) ?? null;
      const subagentAwareness =
        threadShell === null || threadShell.archivedAt !== null
          ? { pendingRequest: null, children: undefined, latestUpdatedAt: null }
          : yield* currentSubagentAwarenessFor(threadId);
      // A child waiting on the user still raises its owned parent, as it raises a projected one.
      const pendingChild =
        owned?.phase === "waiting_for_input" ||
        owned?.phase === "waiting_for_approval" ||
        owned?.phase === "failed"
          ? null
          : subagentAwareness.pendingRequest;
      const childWait =
        pendingChild === null || threadShell === null
          ? null
          : resolveAgentAwarenessRelayPublishSnapshot({
              environmentId,
              thread: Option.some(threadShell),
              project: yield* projects.getById(threadShell.projectId),
              pendingSubagentRequest: pendingChild,
              children: subagentAwareness.children,
            });
      const ownedChildren =
        owned !== null && owned.phase !== "completed" && owned.phase !== "failed"
          ? sanitizeRelayChildrenSummary(subagentAwareness.children ?? owned.children)
          : undefined;
      let baseOwned: RelayAgentActivityState | null =
        owned === null
          ? null
          : ownedChildren === undefined
            ? owned
            : { ...owned, children: ownedChildren };
      // Keep an idle owned row (such as a Coordinator between turns) active while workers run.
      if (baseOwned === null && subagentAwareness.children !== undefined) {
        const sanitizedChildren = sanitizeRelayChildrenSummary(subagentAwareness.children);
        if (sanitizedChildren !== undefined) {
          if (ownedTemplate !== null) {
            baseOwned = sanitizeRelayAgentActivityState({
              ...ownedTemplate,
              updatedAt: maxIsoTimestamp(
                ownedTemplate.updatedAt,
                subagentAwareness.latestUpdatedAt,
              ),
              children: sanitizedChildren,
            });
          } else if (threadShell !== null) {
            const project = yield* projects.getById(threadShell.projectId);
            if (Option.isSome(project)) {
              baseOwned = sanitizeRelayAgentActivityState({
                environmentId,
                threadId,
                projectTitle: project.value.title,
                threadTitle: threadShell.title,
                phase: "running",
                headline: "Agent is working",
                modelTitle: threadShell.modelSelection.model,
                updatedAt: maxIsoTimestamp(
                  DateTime.formatIso(threadShell.updatedAt),
                  subagentAwareness.latestUpdatedAt,
                ),
                deepLink: `/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`,
                children: sanitizedChildren,
              });
            }
          }
        }
      }
      const ownedChildWaitState =
        childWait?.state != null && childWait.subagentWait !== null
          ? ownedTemplate === null
            ? childWait.state
            : {
                ...childWait.state,
                threadTitle: ownedTemplate.threadTitle,
                deepLink: ownedTemplate.deepLink,
              }
          : null;
      const childRequestId =
        ownedChildWaitState !== null ? childWait?.subagentWait?.requestId : undefined;
      const childAlert = childWait?.subagentWait?.child.alert;
      const stabilizedChildWait =
        ownedChildWaitState !== null &&
        childRequestId !== undefined &&
        childAlert?.requestId === childRequestId
          ? { ...ownedChildWaitState, updatedAt: childAlert.updatedAt }
          : ownedChildWaitState;
      const [state, identity] =
        stabilizedChildWait !== null && childWait?.subagentWait != null
          ? [
              stabilizedChildWait,
              agentAwarenessPublishIdentity(stabilizedChildWait, childWait.subagentWait.requestId),
            ]
          : [baseOwned, agentAwarenessPublishIdentity(baseOwned)];
      if ((yield* Ref.get(publishedStateByThreadRef)).get(threadId) === identity) return;
      yield* publishState({
        projectId: threadShell?.projectId ?? null,
        state,
        reason: "owner",
      }).pipe(withRelayClientTracing);
      if (state !== null && childRequestId !== undefined && childWait?.subagentWait != null) {
        childWait.subagentWait.child.alert = {
          requestId: childRequestId,
          updatedAt: state.updatedAt,
        };
      }
      publishConfirmDeadlines.delete(threadId);
      heldCompletions.delete(threadId);
      yield* Ref.update(publishedStateByThreadRef, (publishedStates) =>
        new Map(publishedStates).set(threadId, identity),
      );
      return;
    }
    const released = releasedThreads.has(threadId);
    if (
      threadShell !== null &&
      !isListedThreadLineage(threadShell.lineage) &&
      !released &&
      !relayMayHoldRow &&
      (!heldCompletions.has(threadId) || threadShell.activeRunId !== null) &&
      !hasSideChatResult(environmentId, threadShell)
    ) {
      // Subagents and unfinished side chats have no relay rows to clear; per-event tombstones would needlessly redeliver user aggregates.
      // A side chat that resumes during the hold drops the result the relay never saw.
      publishConfirmDeadlines.delete(threadId);
      heldCompletions.delete(threadId);
      return;
    }
    const thread =
      threadShell === null || threadShell.archivedAt !== null
        ? Option.none<AgentAwarenessThread>()
        : Option.some(threadShell);
    const project = Option.isSome(thread)
      ? yield* projects.getById(thread.value.projectId)
      : Option.none<Project>();
    const subagentAwareness = yield* currentSubagentAwarenessFor(threadId);
    const readCompletedAssistantSummary = Effect.fnUntraced(function* (
      awarenessThread: AgentAwarenessThread,
    ) {
      const records = yield* threads
        .getThreadRecords(awarenessThread.id, ["messages"], {
          messageRoles: ["assistant"],
          ...(awarenessThread.latestRunId !== null
            ? { messageRunIds: [awarenessThread.latestRunId] }
            : {}),
          recentMessageLimit: 1,
        })
        .pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            () => Effect.succeed(null),
          ),
        );
      const message = records?.messages.at(-1);
      if (message === undefined || message.role !== "assistant") return null;
      return ThreadNotificationSummaryService.extractNotificationSummaryFromText(message.text);
    });

    const enrichWithExplicitSummary = Effect.fnUntraced(function* (
      awarenessThread: Option.Option<AgentAwarenessThread>,
      state: RelayAgentActivityState | null,
    ) {
      if (state === null || Option.isNone(awarenessThread)) {
        return { state, hasExplicitSummary: false };
      }
      const runId =
        state.phase === "completed" || state.phase === "failed"
          ? (awarenessThread.value.latestRunId ?? awarenessThread.value.activeRunId ?? null)
          : (awarenessThread.value.activeRunId ?? awarenessThread.value.latestRunId ?? null);
      const explicitSummary = Option.isSome(notificationSummaries)
        ? yield* notificationSummaries.value.getSummary({
            threadId: awarenessThread.value.id,
            runId,
          })
        : null;
      if (explicitSummary !== null) {
        return {
          state: sanitizeRelayAgentActivityState(
            { ...state, detail: explicitSummary },
            { allowFailedDetail: true },
          ),
          hasExplicitSummary: true,
        };
      }
      return { state, hasExplicitSummary: false };
    });

    const enrichWithFallbackSummary = Effect.fnUntraced(function* (
      awarenessThread: Option.Option<AgentAwarenessThread>,
      state: RelayAgentActivityState | null,
      hasExplicitSummary: boolean,
    ) {
      if (
        state === null ||
        hasExplicitSummary ||
        state.phase !== "completed" ||
        Option.isNone(awarenessThread)
      ) {
        return state;
      }
      const fallbackSummary = yield* readCompletedAssistantSummary(awarenessThread.value);
      if (fallbackSummary !== null) {
        return sanitizeRelayAgentActivityState({ ...state, detail: fallbackSummary });
      }
      return state;
    });

    const rawSnapshot = resolveAgentAwarenessRelayPublishSnapshot({
      environmentId,
      thread,
      project,
      pendingSubagentRequest: subagentAwareness.pendingRequest,
      children: subagentAwareness.children,
    });
    const explicitEnriched = yield* enrichWithExplicitSummary(thread, rawSnapshot.state);
    const snapshot = {
      ...rawSnapshot,
      state: explicitEnriched.state,
    };
    if (released) {
      // The relay still shows the owner's row: live work replaces it, and anything else clears it
      // without alerting a completion the owner already reported.
      const state =
        snapshot.state?.phase === "completed" || snapshot.state?.phase === "failed"
          ? null
          : snapshot.state;
      yield* publishState({ projectId: snapshot.projectId, state, reason: "released" }).pipe(
        withRelayClientTracing,
      );
      releasedThreads.delete(threadId);
      acknowledgedReleases.add(threadId);
      publishConfirmDeadlines.delete(threadId);
      heldCompletions.delete(threadId);
      yield* Ref.update(publishedStateByThreadRef, (publishedStates) =>
        new Map(publishedStates).set(
          threadId,
          agentAwarenessPublishIdentity(
            state,
            state === null ? null : snapshot.waitRequestId,
            threadShell?.latestRunId,
          ),
        ),
      );
      return;
    }
    const publishIdentity = agentAwarenessPublishIdentity(
      snapshot.state,
      snapshot.waitRequestId,
      threadShell?.latestRunId,
    );
    if (
      (snapshot.state?.phase === "completed" || snapshot.state?.phase === "failed") &&
      !relayMayHoldRow
    ) {
      if (Option.isNone(thread) || !terminalWorkSinceStart(thread.value, startedAt)) return;
    }
    const heartbeatDue =
      heartbeatDueByWorkingThread.get(threadId) === true &&
      isHeartbeatPhase(snapshot.state?.phase) &&
      publishedStateByThread.get(threadId) === publishIdentity;
    if (
      publishedStateByThread.get(threadId) === publishIdentity &&
      !heartbeatDue &&
      // After an earlier clear, a held completion still has to alert and a result the relay may
      // hold still has to clear.
      !(snapshot.state === null && (heldCompletions.has(threadId) || pendingRemovals.has(threadId)))
    ) {
      // Clear moot deadlines so later transient nulls cannot skip their deferral window.
      publishConfirmDeadlines.delete(threadId);
      heldCompletions.delete(threadId);
      yield* setPendingRemoval(threadId, false);
      yield* Effect.logDebug("agent activity publish skipped; projected state unchanged", {
        environmentId,
        threadId,
        reason: snapshot.reason,
      });
      return;
    }

    // Confirm tombstones over live state to avoid removing active cards.
    // Confirm completion: a run can end moments before its continuation starts, and the relay
    // alerts on every move into completed.
    const isTerminalOrRemoved =
      snapshot.state === null ||
      snapshot.state.phase === "completed" ||
      snapshot.state.phase === "failed";
    // A running side chat publishes nothing, so its old result clears at once: the relay alerts
    // only on a move into a result, and a quick next run would otherwise stay silent.
    const sideChatResumed =
      Option.isSome(thread) &&
      thread.value.lineage.sideChat === true &&
      thread.value.activeRunId !== null;
    const requiresConfirmation =
      snapshot.state === null ? !sideChatResumed : snapshot.state.phase === "completed";
    if (isTerminalOrRemoved && relayMayHoldRow) yield* setPendingRemoval(threadId, true);
    if (requiresConfirmation) {
      if (snapshot.state?.phase === "completed") heldCompletions.add(threadId);
      const nowMs = (yield* DateTime.now).epochMilliseconds;
      const deadline = publishConfirmDeadlines.get(threadId);
      if (deadline === undefined) {
        publishConfirmDeadlines.set(threadId, nowMs + 5_000);
        yield* Effect.logInfo("agent activity publish deferred pending confirmation", {
          environmentId,
          threadId,
          reason: snapshot.reason,
          statePhase: snapshot.state?.phase ?? null,
          shell: describeThreadShellForAwareness(thread),
        });
        yield* schedulePublishConfirm(threadId);
        return;
      }
      if (nowMs < deadline) {
        return;
      }
      yield* Effect.logInfo("agent activity deferred publish confirmed", {
        environmentId,
        threadId,
        reason: snapshot.reason,
        statePhase: snapshot.state?.phase ?? null,
        shell: describeThreadShellForAwareness(thread),
      });
      // Settled during the hold, not resumed: alert the current completion, then clear the card
      // on a new window. Only settlement may hide it; queued or silent runs also project to null.
      const unsettled =
        snapshot.state === null &&
        heldCompletions.has(threadId) &&
        Option.isSome(thread) &&
        thread.value.settledOverride === "settled"
          ? resolveAgentAwarenessRelayPublishSnapshot({
              environmentId,
              thread: Option.some({ ...thread.value, settledOverride: null }),
              project,
              pendingSubagentRequest: null,
            })
          : null;
      if (unsettled?.state?.phase === "completed") {
        yield* setPendingRemoval(threadId, true);
        const unsettledExplicit = yield* enrichWithExplicitSummary(thread, unsettled.state);
        const unsettledBase = unsettledExplicit.state ?? unsettled.state;
        const completion =
          (yield* enrichWithFallbackSummary(
            thread,
            unsettledBase,
            unsettledExplicit.hasExplicitSummary,
          )) ?? unsettledBase;
        yield* publishState({
          projectId: unsettled.projectId,
          state: completion,
          reason: unsettled.reason,
        }).pipe(withRelayClientTracing);
        heldCompletions.delete(threadId);
        publishedWaitByThread.delete(threadId);
        publishConfirmDeadlines.set(threadId, nowMs + 5_000);
        yield* Ref.update(publishedStateByThreadRef, (publishedStates) =>
          new Map(publishedStates).set(
            threadId,
            agentAwarenessPublishIdentity(unsettledBase, null, threadShell?.latestRunId),
          ),
        );
        yield* schedulePublishConfirm(threadId);
        return;
      }
    } else {
      publishConfirmDeadlines.delete(threadId);
      heldCompletions.delete(threadId);
    }

    if (snapshot.reason === "thread-not-found") {
      yield* Effect.logDebug("publishing agent activity tombstone; thread not found", {
        environmentId,
        threadId,
      });
    } else if (snapshot.reason === "project-not-found") {
      yield* Effect.logDebug("publishing agent activity tombstone; project not found", {
        environmentId,
        threadId,
        projectId: snapshot.projectId,
      });
    }

    const childRequestId = snapshot.subagentWait?.requestId;
    const childAlert = snapshot.subagentWait?.child.alert;
    const enrichedState = yield* enrichWithFallbackSummary(
      thread,
      snapshot.state,
      explicitEnriched.hasExplicitSummary,
    );
    const publishedWait = publishedWaitByThread.get(threadId);
    const projectedState =
      enrichedState !== null &&
      childRequestId !== undefined &&
      childAlert?.requestId === childRequestId
        ? { ...enrichedState, updatedAt: childAlert.updatedAt }
        : enrichedState !== null &&
            publishedWait !== undefined &&
            publishedWait.identity === waitIdentity(enrichedState, snapshot.waitRequestId)
          ? { ...enrichedState, updatedAt: publishedWait.updatedAt }
          : enrichedState;
    // A fresh time makes the relay push again, which renews the activity's stale date.
    const state =
      heartbeatDue && projectedState !== null
        ? { ...projectedState, updatedAt: DateTime.formatIso(yield* DateTime.now) }
        : projectedState;
    // The relay may keep a result even if its answer is lost, so the next run still clears it.
    if (isTerminalOrRemoved && state !== null) yield* setPendingRemoval(threadId, true);
    yield* publishState({
      projectId: snapshot.projectId,
      state,
      reason: snapshot.reason,
    }).pipe(withRelayClientTracing);
    if (state !== null && childRequestId !== undefined && snapshot.subagentWait != null) {
      snapshot.subagentWait.child.alert = { requestId: childRequestId, updatedAt: state.updatedAt };
    }
    publishConfirmDeadlines.delete(threadId);
    heldCompletions.delete(threadId);
    if (isHeartbeatPhase(state?.phase)) {
      heartbeatDueByWorkingThread.set(threadId, false);
    } else {
      heartbeatDueByWorkingThread.delete(threadId);
    }
    if (state !== null && isWaitingPhase(state.phase)) {
      publishedWaitByThread.set(threadId, {
        identity: waitIdentity(state, snapshot.waitRequestId),
        updatedAt: state.updatedAt,
      });
    } else {
      publishedWaitByThread.delete(threadId);
    }
    yield* Ref.update(publishedStateByThreadRef, (publishedStates) =>
      new Map(publishedStates).set(threadId, publishIdentity),
    );
    yield* setPendingRemoval(threadId, false);
  });

  const readAwarenessThread = (threadId: ThreadId) =>
    threads
      .getAgentAwarenessSnapshot(threadId)
      .pipe(Effect.map((snapshot) => snapshot.threads[0] ?? null));

  // The subagent helpers below are untraced: they run per event inside
  // publishThreadUnsafe, whose span already covers them.
  const findTopLevelThreadId = Effect.fnUntraced(function* (child: AgentAwarenessThread) {
    const seen = new Set<ThreadId>([child.id]);
    let current: AgentAwarenessThread | null = child;
    while (
      current?.lineage.relationshipToParent === "subagent" ||
      current?.lineage.sideChat === true
    ) {
      const parentId: ThreadId | null = current.lineage.parentThreadId;
      if (parentId === null || seen.has(parentId)) return null;
      seen.add(parentId);
      current = yield* readAwarenessThread(parentId);
    }
    return current?.id ?? null;
  });

  const trackSubagent = Effect.fnUntraced(function* (
    threadId: ThreadId,
    threadShell: AgentAwarenessThread | null,
  ) {
    const wait = waitingUser(threadShell);
    const requestId = wait?.id;
    const live = isActiveSubagent(threadShell) || requestId !== undefined;
    const previous = trackedSubagents.get(threadId);
    if (threadShell === null || !live) {
      if (previous === undefined) return;
      trackedSubagents.delete(threadId);
      yield* enqueueTopLevelPublish(previous.topLevelThreadId);
      return;
    }
    const topLevelThreadId =
      previous?.topLevelThreadId ?? (yield* findTopLevelThreadId(threadShell));
    if (topLevelThreadId === null) return;
    const waitsForInput = wait?.waitsForInput ?? false;
    const nextEntry: TrackedSubagent = {
      alert: previous?.alert,
      topLevelThreadId,
      requestId,
      title: threadShell.title,
      createdAtMs: DateTime.toEpochMillis(threadShell.createdAt),
      startOrder: previous?.startOrder ?? ++nextSubagentOrder,
      updatedAt: threadShell.updatedAt,
      waitsForInput,
      stale: false,
    };
    trackedSubagents.set(threadId, nextEntry);
    const meaningfulChange =
      previous === undefined ||
      previous.stale ||
      previous.topLevelThreadId !== topLevelThreadId ||
      previous.requestId !== requestId ||
      previous.waitsForInput !== waitsForInput ||
      previous.title !== threadShell.title;
    if (
      meaningfulChange ||
      !hasLivePublishedState(yield* Ref.get(publishedStateByThreadRef), topLevelThreadId)
    ) {
      yield* enqueueTopLevelPublish(topLevelThreadId);
    }
  });

  // Cached per-child entries avoid re-reading every sibling on normal events; only entries marked
  // stale after a relink or disable/re-enable fall back to a fresh read.
  const currentSubagentAwarenessFor = Effect.fnUntraced(function* (topLevelThreadId: ThreadId) {
    let pendingRequest: SubagentWait | null = null;
    let latestUpdatedAt: DateTime.Utc | null = null;
    const waitingRequestIds: Array<string> = [];
    const liveChildren: Array<{
      readonly id: ThreadId;
      readonly title: string;
      readonly createdAtMs: number;
      readonly startOrder: number;
      readonly waiting: boolean;
    }> = [];
    for (const [childId, cachedEntry] of trackedSubagents) {
      if (cachedEntry.topLevelThreadId !== topLevelThreadId) continue;
      let entry = cachedEntry;
      if (entry.stale) {
        const child = yield* readAwarenessThread(childId);
        const wait = waitingUser(child);
        const requestId = wait?.id;
        const live = isActiveSubagent(child) || requestId !== undefined;
        if (child === null || !live) {
          trackedSubagents.delete(childId);
          continue;
        }
        entry = {
          alert: cachedEntry.alert,
          topLevelThreadId,
          requestId,
          title: child.title,
          createdAtMs: DateTime.toEpochMillis(child.createdAt),
          startOrder: cachedEntry.startOrder,
          updatedAt: child.updatedAt,
          waitsForInput: wait?.waitsForInput ?? false,
          stale: false,
        };
        trackedSubagents.set(childId, entry);
      }
      if (latestUpdatedAt === null || DateTime.isGreaterThan(entry.updatedAt, latestUpdatedAt)) {
        latestUpdatedAt = entry.updatedAt;
      }
      // The newest wait is the one to announce.
      if (entry.requestId !== undefined) {
        waitingRequestIds.push(entry.requestId);
        if (
          pendingRequest === null ||
          DateTime.isGreaterThan(entry.updatedAt, pendingRequest.updatedAt)
        ) {
          pendingRequest = {
            child: entry,
            requestId: entry.requestId,
            updatedAt: entry.updatedAt,
            waitsForInput: entry.waitsForInput,
          };
        }
      }
      liveChildren.push({
        id: childId,
        title: entry.title,
        createdAtMs: entry.createdAtMs,
        startOrder: entry.startOrder,
        waiting: entry.requestId !== undefined,
      });
    }
    if (liveChildren.length === 0) {
      return { pendingRequest, children: undefined, latestUpdatedAt: null };
    }
    liveChildren.sort((a, b) => {
      if (a.waiting !== b.waiting) return a.waiting ? -1 : 1;
      if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
      if (a.startOrder !== b.startOrder) return a.startOrder - b.startOrder;
      return a.id.localeCompare(b.id);
    });
    const titles = liveChildren
      .map((child) =>
        truncateRelayText(child.title.replace(/\s+/g, " "), MAX_RELAY_CHILD_TITLE_LENGTH),
      )
      .filter((title) => title.length > 0)
      .slice(0, Math.min(MAX_RELAY_CHILD_TITLES, liveChildren.length));
    const uniqueWaitingIds = [...new Set(waitingRequestIds)]
      .sort()
      .slice(0, MAX_RELAY_CHILD_WAITING_IDS);
    const children: RelayAgentActivityChildrenSummary = {
      activeCount: liveChildren.length,
      titles,
      waitingCount: liveChildren.filter((child) => child.waiting).length,
      ...(uniqueWaitingIds.length > 0 ? { waitingRequestIds: uniqueWaitingIds } : {}),
    };
    return { pendingRequest, children, latestUpdatedAt };
  });

  const processThreadPublish = Effect.fnUntraced(function* (threadId: ThreadId) {
    const generation = linkGeneration;
    const retry = publishRetries.get(threadId);
    if (retry?.timer !== undefined) {
      const timer = retry.timer;
      retry.timer = undefined;
      yield* Fiber.interrupt(timer);
    }
    if ((yield* Clock.currentTimeMillis) < publishPausedUntilMs) {
      pausedThreads.add(threadId);
      return yield* cancelPublishRetry(threadId);
    }
    yield* publishThreadUnsafe(threadId).pipe(
      Effect.tap(() => cancelPublishRetry(threadId)),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause) || generation !== linkGeneration) return Effect.void;
        const error = Cause.findErrorOption(cause);
        const rejectedCredential = publishedRelayConfig?.environmentCredential;
        if (
          rejectedCredential !== undefined &&
          Option.isSome(error) &&
          isRelayAuthInvalidError(error.value) &&
          error.value.reason === "not_authorized"
        ) {
          rejectedEnvironmentCredential = rejectedCredential;
          return Effect.logWarning(
            "T3 Connect rejected this environment's link; agent activity publishing stops until it is linked again",
          ).pipe(Effect.andThen(cancelPublishRetries));
        }
        if (Option.isSome(error) && isRelayPublishRateLimitedError(error.value)) {
          return pausePublishing(threadId, error.value.retryAfterSeconds);
        }
        return Effect.logWarning("agent activity publish failed", {
          threadId,
          cause: Cause.pretty(cause),
        }).pipe(Effect.andThen(schedulePublishRetry(threadId)));
      }),
      Effect.withSpan("AgentAwarenessRelay.publishThread"),
    );
    // The link was forgotten while this publish ran, so what it recorded belongs to no link.
    if (generation !== linkGeneration) yield* forgetLink;
  });

  const worker = yield* makeAgentAwarenessPublishWorker(processThreadPublish);
  const enqueueThreadPublish = (threadId: ThreadId) =>
    cancelPublishRetry(threadId).pipe(Effect.andThen(worker.enqueue(threadId)));
  enqueueTopLevelPublish = enqueueThreadPublish;
  const publishThread: AgentAwarenessRelay["Service"]["publishThread"] = (threadId) =>
    enqueueThreadPublish(threadId).pipe(Effect.andThen(worker.drain));

  schedulePublishRetry = Effect.fnUntraced(function* (threadId: ThreadId) {
    const attempts = publishRetries.get(threadId)?.attempts ?? 0;
    const delayMs =
      RELAY_AGENT_ACTIVITY_RETRY_DELAYS_MS[attempts] ?? RELAY_AGENT_ACTIVITY_STEADY_RETRY_DELAY_MS;
    if (attempts === RELAY_AGENT_ACTIVITY_RETRY_DELAYS_MS.length) {
      yield* Effect.logWarning(
        "agent activity publish retry budget exhausted; retrying every minute",
        {
          threadId,
        },
      );
    }
    const retry = {
      attempts: attempts + 1,
      timer: undefined as Fiber.Fiber<void> | undefined,
    };
    publishRetries.set(threadId, retry);
    const timer = yield* Effect.sleep(delayMs).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (publishRetries.get(threadId) !== retry) return Effect.void;
          retry.timer = undefined;
          return worker.enqueue(threadId);
        }),
      ),
      Effect.forkIn(scope),
    );
    if (publishRetries.get(threadId) !== retry) {
      yield* Fiber.interrupt(timer);
    } else {
      retry.timer = timer;
    }
  });

  // Run through the worker, which drops its delivery cache once it sees publishing off, so a
  // re-enable replays an unchanged claimed row even with no thread event in between.
  const resetClaimedRows = Effect.suspend(() =>
    publishedRelayConfig === undefined
      ? Effect.void
      : Effect.forEach([...ownedStates.keys(), ...releasedThreads], enqueueThreadPublish, {
          discard: true,
        }).pipe(Effect.andThen(worker.drain)),
  );

  const publishActiveThreadsUnsafe = Effect.gen(function* () {
    const relayUrl = yield* readSecretString(RELAY_URL_SECRET).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (!relayUrl) {
      yield* resetClaimedRows;
      yield* Effect.logDebug("agent activity snapshot skipped; relay link credentials unavailable");
      return "unlinked" as const;
    }
    const publishAgentActivity = yield* readPublishAgentActivityEnabled.pipe(
      Effect.orElseSucceed(() => false),
    );
    if (!publishAgentActivity) {
      yield* resetClaimedRows;
      yield* Effect.logDebug("agent activity snapshot skipped; publication disabled");
      return "disabled" as const;
    }
    const relayConfig = yield* readRelayConfig.pipe(Effect.orElseSucceed(() => null));
    if (!relayConfig) {
      yield* resetClaimedRows;
      yield* Effect.logDebug("agent activity snapshot skipped; relay link credentials unavailable");
      return "unlinked" as const;
    }
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    const projectSnapshot = yield* projects.snapshot;
    const activitySnapshot = yield* threads.getAgentAwarenessSnapshot(undefined, {
      completedAfter: DateTime.formatIso(DateTime.makeUnsafe(startedAt)),
    });
    // Live children aren't listed, but a waiting one makes its top-level thread wait.
    const liveChildren = yield* Effect.forEach(
      (yield* threads.listActiveShellIndex()).filter(
        (thread) => thread.lineage.relationshipToParent === "subagent" && thread.mayBeLive,
      ),
      (thread) => readAwarenessThread(thread.id),
    );
    const activeThreadIds = new Set([
      ...resolveAgentAwarenessRelayActiveThreadIds({
        environmentId,
        startedAt,
        projects: projectSnapshot.projects,
        threads: [...activitySnapshot.threads, ...liveChildren.filter((thread) => thread !== null)],
      }),
      // A relink loses their rows, and nothing else republishes an unchanged one.
      ...ownedStates.keys(),
      ...releasedThreads,
      ...pendingRemovals,
    ]);
    if (activeThreadIds.size === 0) {
      yield* Effect.logDebug("agent activity snapshot has no publishable threads");
      return "published" as const;
    }
    yield* Effect.logInfo("publishing active agent activity snapshot", {
      count: activeThreadIds.size,
    });
    yield* Effect.forEach(activeThreadIds, enqueueThreadPublish, { discard: true });
    yield* worker.drain;
    return "published" as const;
  });

  // Many environments never link, so while unlinked the retry backs off from 5
  // s to 60 s. A linked environment keeps the 5 s retry, because `t3 connect
  // publish` can turn publishing on from another process. Keep this untraced:
  // an unlinked environment can retry for the lifetime of the process.
  const publishActiveThreadsWhenConfigured = Effect.fnUntraced(function* (
    logEnabledWhenReady: boolean,
  ) {
    let unlinkedRetryDelayMs = 5_000;
    while (true) {
      const result = yield* catchUpIdle.close.pipe(
        Effect.andThen(publishActiveThreadsUnsafe),
        Effect.orElseSucceed(() => "failed" as const),
        Effect.tap((outcome) => {
          if (outcome !== "published" || !logEnabledWhenReady) return Effect.void;
          return readRelayConfig.pipe(
            Effect.orElseSucceed(() => null),
            Effect.flatMap((relayConfig) =>
              Effect.logInfo("agent activity publishing enabled after link reconciliation", {
                relayUrl: relayConfig?.url,
              }),
            ),
          );
        }),
        Effect.ensuring(catchUpIdle.open),
      );
      if (result === "published") {
        logEnabledWhenReady = false;
        unlinkedRetryDelayMs = 5_000;
        yield* Queue.take(catchUpRequests);
        continue;
      }
      const retryDelayMs = result === "unlinked" ? unlinkedRetryDelayMs : 5_000;
      yield* Effect.race(Effect.sleep(retryDelayMs), Queue.take(catchUpRequests));
      if (result === "unlinked") {
        unlinkedRetryDelayMs = Math.min(unlinkedRetryDelayMs * 2, 60_000);
      }
    }
  });

  schedulePublishConfirm = (threadId) => {
    const generation = linkGeneration;
    return Effect.forkIn(
      Effect.sleep("5 seconds").pipe(
        Effect.andThen(
          Effect.suspend(() =>
            generation === linkGeneration ? worker.enqueue(threadId) : Effect.void,
          ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("deferred agent activity confirmation failed", {
            threadId,
            cause: Cause.pretty(cause),
          }),
        ),
      ),
      scope,
    ).pipe(Effect.asVoid);
  };

  const start: AgentAwarenessRelay["Service"]["start"] = Effect.fn("AgentAwarenessRelay.start")(
    function* () {
      const [relayConfig, publishEnabled] = yield* Effect.all([
        readRelayConfig.pipe(Effect.orElseSucceed(() => null)),
        readPublishAgentActivityEnabled.pipe(Effect.orElseSucceed(() => false)),
      ]);
      const startupState = resolveAgentActivityPublishingStartupState({
        relayConfigured: relayConfig !== null,
        publishEnabled,
      });
      switch (startupState) {
        case "waiting-for-link":
          yield* Effect.logInfo(
            "agent activity publishing standby; waiting for T3 Connect link reconciliation",
          );
          break;
        case "disabled":
          yield* Effect.logInfo("agent activity publishing disabled by T3 Connect configuration");
          break;
        case "enabled":
          yield* Effect.logInfo("agent activity publishing enabled", {
            relayUrl: relayConfig?.url,
          });
          break;
      }
      yield* forkParked(
        Effect.sleep("1 second").pipe(
          Effect.andThen(publishActiveThreadsWhenConfigured(startupState !== "enabled")),
        ),
      );
      yield* forkParked(
        Effect.forever(
          Effect.sleep(RELAY_AGENT_ACTIVITY_HEARTBEAT_INTERVAL_MS).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                // Marked before any enqueue yields, so a thread that finishes meanwhile stays gone.
                const threadIds = [...heartbeatDueByWorkingThread.keys()];
                for (const threadId of threadIds) heartbeatDueByWorkingThread.set(threadId, true);
                return Effect.forEach(
                  [...threadIds, ...publishedWaitByThread.keys()],
                  enqueueThreadPublish,
                  {
                    discard: true,
                  },
                );
              }),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("agent activity heartbeat sweep failed", {
                cause: Cause.pretty(cause),
              }),
            ),
          ),
        ),
      );
      const isForegroundItem = makeForegroundWorkTracker();
      yield* forkParked(
        Stream.runForEach(threads.streamReactorEvents("withTurnItems"), (event) => {
          const threadId = eventThreadId(event);
          if (event.type === "thread.deleted" && Option.isSome(notificationSummaries)) {
            return notificationSummaries.value
              .clearThread(threadId)
              .pipe(Effect.andThen(enqueueThreadPublish(threadId)));
          }
          if (!shouldPublishAgentAwarenessEvent(event, isForegroundItem(event))) {
            return Effect.void;
          }
          return Effect.logDebug("agent activity publishing queued thread publish", {
            eventType: event.type,
            threadId,
          }).pipe(Effect.andThen(enqueueThreadPublish(threadId)));
        }),
      );
      if (Option.isSome(notificationSummaries)) {
        yield* forkParked(
          Stream.runForEach(notificationSummaries.value.changes, (threadId) =>
            enqueueThreadPublish(threadId),
          ),
        );
      }
    },
  );

  const publishState: AgentAwarenessRelay["Service"]["publishState"] = Effect.fn(
    "AgentAwarenessRelay.publishState",
  )(function* (threadId, state, options) {
    ownedStates.set(threadId, state);
    if (options?.idleWithChildrenState !== undefined) {
      ownedFallbacks.set(threadId, options.idleWithChildrenState);
    } else if (state !== null) {
      ownedFallbacks.set(threadId, workingTemplateFromOwnedState(state));
    }
    releasedThreads.delete(threadId);
    acknowledgedReleases.delete(threadId);
    yield* enqueueThreadPublish(threadId);
  });

  const releaseState: AgentAwarenessRelay["Service"]["releaseState"] = Effect.fn(
    "AgentAwarenessRelay.releaseState",
  )(function* (threadId) {
    if (acknowledgedReleases.has(threadId)) return true;
    ownedStates.delete(threadId);
    ownedFallbacks.delete(threadId);
    releasedThreads.add(threadId);
    yield* enqueueThreadPublish(threadId);
    yield* worker.drain;
    return !releasedThreads.has(threadId);
  });

  return AgentAwarenessRelay.of({
    publishThread,
    publishState,
    releaseState,

    drain: catchUpIdle.await.pipe(Effect.andThen(worker.drain)),
    requestCatchUp: Effect.fn("AgentAwarenessRelay.requestCatchUp")(function () {
      return Queue.offer(catchUpRequests, undefined).pipe(Effect.asVoid);
    }),
    forgetLink,
    start,
  });
});

/** @public */
export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  return yield* makeWithSource({ threads, projects });
});

const inert = AgentAwarenessRelay.of({
  publishThread: Effect.fnUntraced(function* () {}),
  publishState: Effect.fnUntraced(function* () {}),
  releaseState: Effect.fnUntraced(function* () {
    return yield* Effect.succeed(true);
  }),
  drain: Effect.void,
  forgetLink: Effect.void,
  requestCatchUp: Effect.fnUntraced(function* () {}),
  start: Effect.fnUntraced(function* () {}),
});

/** A server on copied state publishes nothing: its activity is the original server's. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { copiedFrom } = yield* StateOwnership.StateOwnership;
    return copiedFrom === null
      ? Layer.effect(AgentAwarenessRelay, make)
      : Layer.succeed(AgentAwarenessRelay, inert);
  }),
);
