import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  clipRelayHeadline,
  coordinatorRelayThreadTitle,
  RelayAgentActivityAction,
  RelayAgentActivityActionTarget,
  type RelayAgentActivityState,
  relayChoiceNotificationBody,
} from "@t3tools/contracts/relay";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as AgentAwarenessRelay from "../relay/AgentAwarenessRelay.ts";
import { forkParked } from "../serverActivation.ts";
import { COORDINATOR_FAILURE_ALERT } from "./ProjectCoordinatorRotationService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import * as ThreadNotificationSummaryService from "./ThreadNotificationSummaryService.ts";
import { nowIso } from "./projectHubUtils.ts";

/** Coalesces a burst of Hub writes and run events into one reconcile. */
const DEBOUNCE = "2 seconds";
/** While a hand-back or a read is pending; matches the relay's own unlinked retry ceiling. */
const RETRY = "60 seconds";
const ALERTING_PHASES = new Set<RelayAgentActivityState["phase"]>([
  "waiting_for_input",
  "waiting_for_approval",
  "failed",
]);

export class CoordinatorAwarenessPublisher extends Context.Service<
  CoordinatorAwarenessPublisher,
  {
    /** Restates every Hub project's Coordinator row to the relay. True when nothing is left to retry. */
    readonly reconcile: Effect.Effect<boolean>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/projectHub/CoordinatorAwarenessPublisher") {}

const isEncodableActions = Schema.is(
  Schema.Struct({
    actions: Schema.Array(RelayAgentActivityAction),
    actionTarget: RelayAgentActivityActionTarget,
  }),
);

/**
 * A question the push can answer in one tap: lettered buttons run out after four, and the options
 * must still read apart once shortened. An imported item's id can outgrow the relay's limit.
 */
function leadActions(
  projectId: ProjectId,
  headline: string,
  lead: ProjectOutboxService.UnreadAttentionLead | null,
): Pick<RelayAgentActivityState, "actions" | "actionTarget"> {
  const question = lead?.failure === false ? lead.question : null;
  if (lead == null || question == null) return {};
  if (clipRelayHeadline(lead.title, "Coordinator needs you") !== headline) return {};
  const encoded = {
    actions: question.options.map((option) => ({ id: option.id, label: option.label })),
    actionTarget: { projectId, outboxId: lead.id, revision: question.revision },
  };
  return isEncodableActions(encoded) &&
    relayChoiceNotificationBody(
      headline,
      question.options.map((option) => option.label),
    ) !== null
    ? encoded
    : {};
}

function buildCoordinatorWorkingState(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly thread: AgentAwarenessThread;
}): RelayAgentActivityState {
  const { environmentId, projectId, projectTitle, thread } = input;
  return {
    environmentId,
    threadId: thread.id,
    projectTitle,
    threadTitle: coordinatorRelayThreadTitle(projectTitle),
    phase: "running",
    headline: "Coordinator is working",
    modelTitle: thread.modelSelection.model,
    updatedAt: DateTime.formatIso(thread.updatedAt),
    deepLink: `/project-hub/${encodeURIComponent(environmentId)}/${encodeURIComponent(projectId)}/overview`,
  };
}

/**
 * The Coordinator's relay row, or null to show nothing while idle so no completion alerts. An
 * unread failure alert outranks unread attention and urgent items, which outrank the run state.
 */
function resolveCoordinatorAwarenessState(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly thread: AgentAwarenessThread;
  readonly lead: ProjectOutboxService.UnreadAttentionLead | null;
  readonly explicitSummary: string | null;
}): RelayAgentActivityState | null {
  const { environmentId, projectId, projectTitle, thread, lead, explicitSummary } = input;
  const run = projectThreadAwarenessV2({ environmentId, project: { title: projectTitle }, thread });
  let phase: RelayAgentActivityState["phase"] | null = null;
  let headline = "";
  let detail: string | undefined;
  if (lead?.failure === true) {
    phase = "failed";
    headline = clipRelayHeadline(
      ThreadNotificationSummaryService.scrubNotificationSecrets(lead.title),
      "Coordinator failed",
    );
  } else if (lead != null) {
    phase = "waiting_for_input";
    headline = clipRelayHeadline(
      ThreadNotificationSummaryService.scrubNotificationSecrets(lead.title),
      "Coordinator needs you",
    );
    const bodySummary = ThreadNotificationSummaryService.extractNotificationSummaryFromText(
      lead.body,
    );
    if (bodySummary !== null && bodySummary.toLowerCase() !== headline.toLowerCase()) {
      detail = bodySummary;
    }
  } else if (run?.phase === "waiting_for_input" || run?.phase === "waiting_for_approval") {
    phase = run.phase;
    headline = run.headline;
    detail = explicitSummary ?? undefined;
  } else if (run?.phase === "starting" || run?.phase === "running") {
    phase = "running";
    headline = "Coordinator is working";
    detail = explicitSummary ?? undefined;
  } else if (run?.phase === "completed" && explicitSummary !== null) {
    phase = "completed";
    headline = "Agent finished";
    detail = explicitSummary;
  }
  if (phase === null) return null;
  return {
    ...buildCoordinatorWorkingState({ environmentId, projectId, projectTitle, thread }),
    phase,
    headline,
    ...(detail === undefined ? {} : { detail }),
    updatedAt: lead?.sentAt ?? DateTime.formatIso(thread.updatedAt),
    ...(phase === "waiting_for_input" ? leadActions(projectId, headline, lead) : {}),
  };
}

const make = Effect.gen(function* () {
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const outbox = yield* ProjectOutboxService.ProjectOutboxService;
  const db = yield* ProjectHubDb.ProjectHubDb;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const relay = yield* AgentAwarenessRelay.AgentAwarenessRelay;
  const notificationSummaries = yield* Effect.serviceOption(
    ThreadNotificationSummaryService.ThreadNotificationSummaryService,
  );
  // Every configured Coordinator, archived ones included, so an unarchive wakes the publisher.
  let coordinatorIds = new Set<ThreadId>();
  // Notification-only devices alert on every attention publish, so a row keeps the state that
  // opened its episode until the phase changes, as a Live Activity's aggregate alerts only once.
  // That includes a pinned question's buttons: once it is answered, a tap finds it answered on the
  // host and sends nothing, and a question that takes the lead is answered in the app.
  const episodes = new Map<ThreadId, RelayAgentActivityState>();
  const wake = yield* Queue.dropping<void>(1);

  /** Undefined hands the thread back; null state shows nothing unless child workers are live. */
  const desiredState = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    threadId: ThreadId,
  ) {
    const thread = (yield* threads.getAgentAwarenessSnapshot(threadId)).threads[0];
    if (thread === undefined || thread.archivedAt !== null) return undefined;
    const project = yield* projects.getById(projectId);
    if (Option.isNone(project)) return undefined;
    const projectTitle = project.value.title;
    const explicitSummary = Option.isSome(notificationSummaries)
      ? yield* notificationSummaries.value.getSummary({
          threadId: thread.id,
          runId: thread.activeRunId ?? thread.latestRunId ?? null,
        })
      : null;
    return {
      state: resolveCoordinatorAwarenessState({
        environmentId,
        projectId,
        projectTitle,
        thread,
        lead: yield* outbox.unreadAttentionLead(projectId, COORDINATOR_FAILURE_ALERT),
        explicitSummary,
      }),
      idleWithChildrenState: buildCoordinatorWorkingState({
        environmentId,
        projectId,
        projectTitle,
        thread,
      }),
    };
  });

  // Serialized by the single loop fiber in `start`; tests call it directly. The relay skips
  // unchanged rows and replays claimed ones after a relink, so every pass restates them all.
  const reconcileRows = Effect.fn("CoordinatorAwarenessPublisher.reconcile")(
    function* () {
      const environmentId = yield* serverEnvironment.getEnvironmentId;
      const configs = yield* configService.listEnabledConfigs();
      // Durable, so a restart still hands back a Coordinator replaced before it went down.
      const claims = yield* db.sql<{ readonly thread_id: ThreadId; readonly project_id: string }>`
        SELECT thread_id, project_id FROM hub_relay_claims
      `;
      let settled = true;
      const desired = new Map<
        ThreadId,
        {
          readonly projectId: ProjectId;
          readonly state: RelayAgentActivityState | null;
          readonly idleWithChildrenState: RelayAgentActivityState;
        }
      >();
      // A project whose read failed keeps its claim until a read succeeds.
      const unreadable = new Set<string>();
      // Before any snapshot, so an event that lands mid-pass wakes another one.
      coordinatorIds = new Set(configs.flatMap((config) => config.coordinatorThreadId ?? []));
      for (const config of configs) {
        if (config.coordinatorThreadId === null) continue;
        const threadId = config.coordinatorThreadId;
        const read = yield* desiredState(environmentId, config.projectId, threadId).pipe(
          Effect.map((resolved) => ({ resolved })),
          Effect.catchCause((cause) =>
            Effect.logWarning("coordinator awareness read failed", {
              projectId: config.projectId,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as(null)),
          ),
        );
        if (read === null) {
          settled = false;
          unreadable.add(config.projectId);
        } else if (read.resolved !== undefined) {
          const pinned = episodes.get(threadId);
          const state =
            read.resolved.state !== null && pinned?.phase === read.resolved.state.phase
              ? pinned
              : read.resolved.state;
          if (state !== null && ALERTING_PHASES.has(state.phase)) episodes.set(threadId, state);
          else episodes.delete(threadId);
          desired.set(threadId, {
            projectId: config.projectId,
            state,
            idleWithChildrenState: read.resolved.idleWithChildrenState,
          });
        } else {
          episodes.delete(threadId);
        }
      }
      for (const threadId of episodes.keys()) {
        if (!coordinatorIds.has(threadId)) episodes.delete(threadId);
      }
      for (const claim of claims) {
        if (desired.has(claim.thread_id) || unreadable.has(claim.project_id)) continue;
        if (yield* relay.releaseState(claim.thread_id)) {
          yield* db.sql`DELETE FROM hub_relay_claims WHERE thread_id = ${claim.thread_id}`;
        } else {
          settled = false;
        }
      }
      const claimed = new Set(claims.map((claim) => claim.thread_id));
      for (const [threadId, { projectId, state, idleWithChildrenState }] of desired) {
        if (!claimed.has(threadId)) {
          yield* db.sql`
            INSERT OR IGNORE INTO hub_relay_claims (thread_id, project_id, claimed_at)
            VALUES (${threadId}, ${projectId}, ${yield* nowIso})
          `;
        }
        yield* relay.publishState(threadId, state, { idleWithChildrenState });
      }
      return settled;
    },
    Effect.orElseSucceed(() => false),
  );
  const reconcile = reconcileRows();

  const start: CoordinatorAwarenessPublisher["Service"]["start"] = Effect.fn(
    "CoordinatorAwarenessPublisher.start",
  )(function* () {
    const signal = Queue.offer(wake, undefined).pipe(Effect.asVoid);
    yield* forkParked(
      Stream.runForEach(configService.changes, (change) =>
        change.area === "config" || change.area === "outbox" || change.area === "inbox"
          ? signal
          : Effect.void,
      ),
    );
    yield* forkParked(
      Stream.runForEach(threads.streamDomainEvents, (event) =>
        AgentAwarenessRelay.shouldPublishAgentAwarenessEvent(event) &&
        coordinatorIds.has(event.threadId)
          ? signal
          : Effect.void,
      ),
    );
    if (Option.isSome(notificationSummaries)) {
      yield* forkParked(
        Stream.runForEach(notificationSummaries.value.changes, (threadId) =>
          coordinatorIds.has(threadId) ? signal : Effect.void,
        ),
      );
    }
    yield* forkParked(
      Effect.gen(function* () {
        // The first pass claims each Coordinator before the relay's startup catch-up projects it.
        let settled = yield* reconcile;
        // The event streams subscribe alongside the first pass; re-read once they are live.
        yield* Queue.offer(wake, undefined);
        while (true) {
          if (settled) yield* Queue.take(wake);
          else yield* Effect.race(Queue.take(wake), Effect.sleep(RETRY));
          yield* Effect.sleep(DEBOUNCE);
          yield* Queue.poll(wake);
          settled = yield* reconcile;
        }
      }),
    );
  });

  return CoordinatorAwarenessPublisher.of({ reconcile, start });
});

export const layer = Layer.effect(CoordinatorAwarenessPublisher, make);
