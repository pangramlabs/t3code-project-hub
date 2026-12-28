import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { RelayAgentActivityState } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as EnvironmentKeys from "../cloud/environmentKeys.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadNotificationSummaryService from "../projectHub/ThreadNotificationSummaryService.ts";
import * as AgentAwarenessRelay from "./AgentAwarenessRelay.ts";

const THREAD_ID = ThreadId.make("relay-thread");
const PROJECT_ID = ProjectId.make("relay-project");
const NOW = "2026-09-04T12:00:00.000Z";

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "running",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: DateTime.makeUnsafe(NOW),
    updatedAt: DateTime.makeUnsafe(NOW),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

const CHILD_THREAD_ID = ThreadId.make("relay-child-thread");

function waitingChild(
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return shell({
    id: CHILD_THREAD_ID,
    title: "Child",
    lineage: {
      rootThreadId: THREAD_ID,
      parentThreadId: THREAD_ID,
      relationshipToParent: "subagent",
    },
    createdBy: "agent",
    creationSource: "mcp",
    activityRunStatus: "running",
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("child-request"),
      kind: "command",
      createdAt: DateTime.makeUnsafe(NOW),
    },
    ...overrides,
  });
}

const PublishPayload = Schema.Struct({ state: Schema.NullOr(RelayAgentActivityState) });
const decodePublishPayload = Schema.decodeUnknownSync(Schema.fromJsonString(PublishPayload));
const unused = () => Effect.die("Unexpected test dependency call");

const makeTestRelay = Effect.fnUntraced(function* (
  options: {
    readonly respond?: (attempt: number) => Response;
    /** A promise holds that attempt in flight; it reaches the relay when the promise resolves. */
    readonly hold?: (attempt: number) => Promise<void> | undefined;
    readonly failSecretRead?: (name: string) => boolean;
    readonly linked?: boolean;
    readonly readShell?: (threadId: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell | null>;
    readonly domainEvents?: Stream.Stream<OrchestrationV2DomainEvent>;
    readonly catchUpThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly readMessages?: (
      threadId: ThreadId,
      options?: {
        readonly messageRoles?: ReadonlyArray<string>;
        readonly messageRunIds?: ReadonlyArray<RunId>;
        readonly recentMessageLimit?: number;
      },
    ) => Effect.Effect<ReadonlyArray<OrchestrationV2ConversationMessage>>;
    readonly notificationSummaries?: ThreadNotificationSummaryService.ThreadNotificationSummaryService["Service"];
  } = {},
) {
  const values = new Map<string, Uint8Array>(
    options.linked === false
      ? []
      : [
          [PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true")],
          [RELAY_URL_SECRET, new TextEncoder().encode("https://relay.example.test")],
          [RELAY_ISSUER_SECRET, new TextEncoder().encode("https://relay.example.test")],
          [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, new TextEncoder().encode("credential-1")],
        ],
  );
  const secretReads: string[] = [];
  const secrets = ServerSecretStore.ServerSecretStore.of({
    get: (name) =>
      Effect.suspend(() => {
        secretReads.push(name);
        if (options.failSecretRead?.(name)) {
          return Effect.fail(
            new ServerSecretStore.SecretStoreReadError({
              resource: name,
              cause: "temporary read failure",
            }),
          );
        }
        return Effect.succeed(Option.fromUndefinedOr(values.get(name)));
      }),
    create: (name, value) => Effect.sync(() => void values.set(name, value)),
    set: (name, value) => Effect.sync(() => void values.set(name, value)),
    remove: (name) => Effect.sync(() => void values.delete(name)),
    getOrCreateRandom: unused,
  });
  const currentShell = yield* Ref.make<OrchestrationV2ThreadShell | null>(shell());
  const shellReads: ThreadId[] = [];
  const catchUp = { activitySnapshotReads: 0 };
  const threads = ThreadManagementService.ThreadManagementService.of({
    getThreadShell: unused,
    getShellSnapshot: unused,
    getAgentAwarenessSnapshot: (threadId) =>
      threadId === undefined
        ? Effect.sync(() => {
            catchUp.activitySnapshotReads += 1;
            return { snapshotSequence: 1, threads: options.catchUpThreads ?? [] };
          })
        : Effect.sync(() => shellReads.push(threadId)).pipe(
            Effect.andThen(options.readShell?.(threadId) ?? Ref.get(currentShell)),
            Effect.map((thread) => ({
              snapshotSequence: 1,
              threads: thread === null ? [] : [thread],
            })),
          ),
    listActiveSubagentThreadIds: unused,
    listAppOwnedChildThreadIds: unused,
    findAppOwnedTaskThreadId: unused,
    getWorkspaceMoveBlocker: unused,
    hasUnsettledCheckpointCapture: unused,
    hasUnreadSteer: unused,
    steerQueuedRun: unused,
    awaitActiveSteerDelivery: unused,
    countThreads: unused,
    listActiveShellIndex: () => Effect.succeed([]),
    listOlderSettledThreads: unused,
    readShellSnapshot: unused,
    getThreadTitles: unused,
    getThreadLinkMetadata: unused,
    ensureLegacyTranscript: unused,
    dispatch: unused,
    searchThread: () => Effect.die("unused"),
    searchThreadStream: () => Stream.empty,
    getThreadHistoryPage: () => Effect.die("unused"),
    getTimelinePage: () => Effect.die("Unused timeline read"),
    getMessageCount: () => Effect.die("unused message count"),
    getRunCount: () => Effect.die("unused run count"),
    getMessagesById: () => Effect.die("unused messages by id"),
    getTurnItem: () => Effect.die("unused turn item read"),
    getThreadRecords: ((
      threadId: ThreadId,
      _fields: ReadonlyArray<string>,
      queryOptions?: {
        readonly messageRoles?: ReadonlyArray<string>;
        readonly messageRunIds?: ReadonlyArray<RunId>;
        readonly recentMessageLimit?: number;
      },
    ) =>
      options.readMessages
        ? options
            .readMessages(threadId, queryOptions)
            .pipe(Effect.map((messages) => ({ thread: null, messages })))
        : Effect.die(
            "unused record read",
          )) as ThreadManagementService.ThreadManagementService["Service"]["getThreadRecords"],
    getThreadProjection: unused,
    getCheckpointContext: unused,
    getThreadSnapshot: unused,
    getThreadTranscript: unused,
    getThreadSnapshotWindow: unused,
    getProjectThreadRecords: () => Effect.die("unused project record read"),
    listProjectThreads: unused,
    listActiveThreadPage: unused,
    recoveredQuestionPending: unused,
    sendToThread: unused,
    submitRunOutput: unused,
    assertProviderInstanceEnabled: unused,
    isProviderInstanceEnabledForProject: unused,
    hasReceipt: unused,
    waitForThread: unused,
    closeAfterRun: unused,
    closeThread: unused,
    interruptThread: unused,
    resumeQueuedRunsForThread: unused,
    stopWorkflow: () => Effect.die("unused stopWorkflow"),
    forceStopThread: () => Effect.die("unused forceStopThread"),
    awaitBackgroundTasks: unused,
    stopDelegatedTasks: unused,
    getThreadEventSequence: unused,
    withThreadLock: unused,
    getActiveRunId: unused,
    recoverDelegatedTask: unused,
    cancelDelegatedTask: unused,
    delegatedTaskResultPending: unused,
    streamStoredEvents: Stream.empty,
    streamStoredEventsFrom: () => Stream.empty,
    streamDomainEvents: options.domainEvents ?? Stream.empty,
    hasAcceptedReceipt: unused,
    streamReactorEvents: () => Stream.empty,
    streamDomainEventsFrom: () => Stream.empty,
  });
  const publications: Array<{
    readonly url: string;
    readonly authorization: string | null;
    readonly state: RelayAgentActivityState | null;
  }> = [];
  let attempts = 0;
  const fetch: typeof globalThis.fetch = Object.assign(
    (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ) => {
      const body = init?.body;
      if (typeof body !== "string" && !(body instanceof Uint8Array)) {
        return Promise.reject(new Error("Expected a serialized activity publish payload"));
      }
      const payload = decodePublishPayload(
        typeof body === "string" ? body : new TextDecoder().decode(body),
      );
      const attempt = ++attempts;
      const arrive = () => {
        publications.push({
          url: String(input),
          authorization: new Headers(init?.headers).get("authorization"),
          state: payload.state,
        });
        try {
          return Promise.resolve(
            options.respond?.(attempt) ?? Response.json({ ok: true, deliveries: [] }),
          );
        } catch (error) {
          return Promise.reject(error);
        }
      };
      return options.hold?.(attempt)?.then(arrive) ?? arrive();
    },
    { preconnect: () => {} },
  );
  const project = {
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace",
    defaultModelSelection: null,
    scripts: [],
    createdAt: NOW,
    updatedAt: NOW,
    deletedAt: null,
  };
  const baseRelay = AgentAwarenessRelay.make.pipe(
    Effect.provide(EnvironmentKeys.layer),
    Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
    Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("relay-environment")),
    }),
    Effect.provideService(ProjectService.ProjectService, {
      create: unused,
      bootstrap: unused,
      update: unused,
      finishClone: unused,
      delete: unused,
      getByWorkspaceRoot: unused,
      workspaceScanDirectory: unused,
      snapshot: Effect.succeed({ projects: [project], updatedAt: NOW }),
      listPage: unused,
      getShell: unused,
      listShells: unused,
      topologyRevision: Effect.succeed(0),
      getById: () => Effect.succeedSome(project),
    }),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provide(NodeCrypto.layer),
  );
  const relay = yield* options.notificationSummaries !== undefined
    ? baseRelay.pipe(
        Effect.provideService(
          ThreadNotificationSummaryService.ThreadNotificationSummaryService,
          options.notificationSummaries,
        ),
      )
    : baseRelay;
  return { relay, secrets, secretReads, currentShell, shellReads, publications, catchUp };
});

describe("AgentAwarenessRelay", () => {
  const owned = (overrides: Partial<RelayAgentActivityState> = {}): RelayAgentActivityState => ({
    environmentId: EnvironmentId.make("relay-environment"),
    threadId: THREAD_ID,
    projectTitle: "Project",
    threadTitle: "Coordinator · Project",
    phase: "waiting_for_input",
    headline: "Pick a database",
    modelTitle: "test-model",
    updatedAt: NOW,
    deepLink: "/project-hub/relay-environment/relay-project/overview",
    ...overrides,
  });
  const linkRelay = (secrets: ServerSecretStore.ServerSecretStore["Service"], credential: string) =>
    Effect.all([
      secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true")),
      secrets.set(RELAY_URL_SECRET, new TextEncoder().encode("https://relay.example.test")),
      secrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, new TextEncoder().encode(credential)),
    ]);
  const unlinkRelay = (secrets: ServerSecretStore.ServerSecretStore["Service"]) =>
    Effect.all([
      secrets.remove(RELAY_URL_SECRET),
      secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
    ]);

  it.effect("an owned row replaces the thread's projection until it is handed back", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishState(THREAD_ID, owned());
      yield* relay.publishThread(THREAD_ID);
      assert.deepEqual(
        publications.map((publication) => publication.state),
        [owned()],
      );

      // Live work replaces the owner's row on hand-back.
      assert.isTrue(yield* relay.releaseState(THREAD_ID));
      assert.equal(publications[1]?.state?.threadTitle, "Thread");
      assert.equal(publications[1]?.state?.phase, "running");

      // A finished thread clears it instead, without alerting a completion.
      yield* relay.publishState(THREAD_ID, owned());
      yield* relay.drain;
      yield* Ref.set(currentShell, shell({ status: "completed" }));
      assert.isTrue(yield* relay.releaseState(THREAD_ID));
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.slice(2).map((publication) => publication.state),
        [owned(), null],
      );
    }),
  );

  it.effect("a claim lands after a projection publish that was already in flight", () =>
    Effect.gen(function* () {
      let started!: () => void;
      const inFlight = new Promise<void>((resolve) => (started = resolve));
      let arrive!: () => void;
      const held = new Promise<void>((resolve) => (arrive = resolve));
      const { relay, publications } = yield* makeTestRelay({
        hold: (attempt) => {
          if (attempt !== 1) return undefined;
          started();
          return held;
        },
      });
      yield* Effect.forkChild(relay.publishThread(THREAD_ID));
      yield* Effect.promise(() => inFlight);
      yield* relay.publishState(THREAD_ID, owned());
      arrive();
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.threadTitle),
        ["Thread", "Coordinator · Project"],
      );
    }),
  );

  it.effect("replays an unchanged owned row on a relink and when publishing is re-enabled", () =>
    Effect.gen(function* () {
      const { relay, secrets, publications } = yield* makeTestRelay();
      yield* relay.start();
      yield* relay.publishState(THREAD_ID, owned());
      yield* relay.drain;
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.equal(publications.length, 1);

      yield* linkRelay(secrets, "credential-2");
      yield* relay.requestCatchUp();
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.equal(publications.length, 2);
      assert.equal(publications[1]?.authorization, "Bearer credential-2");
      assert.deepEqual(publications[1]?.state, owned());

      // Only the preference catch-ups run; no thread event resets the delivery cache in between.
      yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("false"));
      yield* relay.requestCatchUp();
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
      yield* relay.requestCatchUp();
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.equal(publications.length, 3);
      assert.deepEqual(publications[2]?.state, owned());
    }),
  );

  it.effect("keeps a hand-back made while unlinked until a relay links", () =>
    Effect.gen(function* () {
      const { relay, secrets, currentShell, publications } = yield* makeTestRelay();
      yield* relay.start();
      yield* relay.publishState(THREAD_ID, owned());
      yield* relay.drain;
      yield* Ref.set(
        currentShell,
        shell({
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
        }),
      );

      yield* unlinkRelay(secrets);
      assert.isFalse(yield* relay.releaseState(THREAD_ID));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);

      yield* linkRelay(secrets, "credential-1");
      yield* relay.requestCatchUp();
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      // Adopting the new connection must not replay the hand-back it is publishing as a completion.
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state),
        [owned(), null],
      );
      assert.isTrue(yield* relay.releaseState(THREAD_ID));
      assert.equal(publications.length, 2);
    }),
  );

  it.effect("a repeated hand-back leaves the projection's newer row alone", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishState(THREAD_ID, owned());
      yield* relay.drain;
      assert.isTrue(yield* relay.releaseState(THREAD_ID));
      yield* Ref.set(
        currentShell,
        shell({
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
        }),
      );
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      const projected = publications.length;
      assert.equal(publications.at(-1)?.state?.phase, "completed");

      // A late retry of the acknowledged hand-back must not tombstone that completion.
      assert.isTrue(yield* relay.releaseState(THREAD_ID));
      assert.equal(publications.length, projected);
    }),
  );

  it.effect("a new process clears a row it never claimed when handing it back", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      // The previous process's owner row is still on the relay; this thread finished before startup.
      yield* Ref.set(currentShell, shell({ status: "completed" }));
      assert.isTrue(yield* relay.releaseState(THREAD_ID));
      assert.deepEqual(
        publications.map((publication) => publication.state),
        [null],
      );
    }),
  );

  it.effect("a quiet claim clears the row once and keeps the projection silent", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishState(THREAD_ID, null);
      yield* relay.drain;
      yield* Ref.set(
        currentShell,
        shell({
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
        }),
      );
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      yield* relay.publishState(THREAD_ID, null);
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state),
        [null],
      );
    }),
  );

  it.effect("a waiting subagent still raises its owned parent until the wait clears", () =>
    Effect.gen(function* () {
      const shells = yield* Ref.make(
        new Map<ThreadId, OrchestrationV2ThreadShell>([
          [THREAD_ID, shell({ status: "completed" })],
          [CHILD_THREAD_ID, waitingChild()],
        ]),
      );
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) =>
          Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
      });
      yield* relay.publishState(THREAD_ID, owned({ phase: "running", headline: "Working" }));
      yield* relay.drain;
      yield* relay.publishThread(CHILD_THREAD_ID);
      yield* Ref.update(shells, (current) =>
        new Map(current).set(CHILD_THREAD_ID, waitingChild({ pendingRuntimeRequest: null })),
      );
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running", "waiting_for_approval", "running"],
      );
      assert.isTrue(publications[1]?.url.includes(`/threads/${THREAD_ID}/`) ?? false);
    }),
  );

  it.effect(
    "summarizes live children on an owned coordinator row and republishes on start, wait, and finish",
    () =>
      Effect.gen(function* () {
        const child1 = ThreadId.make("worker-1");
        const child2 = ThreadId.make("worker-2");
        const child3 = ThreadId.make("worker-3");
        const child4 = ThreadId.make("worker-4");
        const worker = (
          id: ThreadId,
          title: string,
          overrides: Partial<OrchestrationV2ThreadShell> = {},
        ) =>
          waitingChild({
            id,
            title,
            pendingRuntimeRequest: null,
            ...overrides,
          });
        const shells = yield* Ref.make(
          new Map<ThreadId, OrchestrationV2ThreadShell>([
            [THREAD_ID, shell({ status: "running", title: "Coordinator" })],
            [
              child1,
              worker(child1, "#72 (desktop self-update)", {
                updatedAt: DateTime.makeUnsafe("2026-09-04T12:01:00.000Z"),
              }),
            ],
            [
              child2,
              worker(child2, "#65 (i18n regen)", {
                updatedAt: DateTime.makeUnsafe("2026-09-04T12:02:00.000Z"),
              }),
            ],
            [
              child3,
              worker(child3, "#80 (branding cleanup)", {
                updatedAt: DateTime.makeUnsafe("2026-09-04T12:03:00.000Z"),
              }),
            ],
            [
              child4,
              worker(child4, `#99 (${"very-long-worker-title-".repeat(4)})`, {
                updatedAt: DateTime.makeUnsafe("2026-09-04T12:04:00.000Z"),
              }),
            ],
          ]),
        );
        const setShell = (next: OrchestrationV2ThreadShell) =>
          Ref.update(shells, (current) => new Map(current).set(next.id, next));
        const { relay, publications } = yield* makeTestRelay({
          readShell: (threadId) =>
            Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
        });
        yield* relay.publishState(
          THREAD_ID,
          owned({ phase: "running", headline: "Coordinator is working" }),
        );
        yield* relay.drain;
        assert.isUndefined(publications[0]?.state?.children);

        // Start 4 workers: capped at 3 truncated titles in stable start order, full activeCount.
        for (const id of [child1, child2, child3, child4]) {
          yield* relay.publishThread(id);
        }
        const withFour = publications.at(-1)?.state?.children;
        assert.equal(withFour?.activeCount, 4);
        assert.equal(withFour?.waitingCount, 0);
        assert.equal(withFour?.titles.length, 3);
        assert.deepEqual(withFour?.titles, [
          "#72 (desktop self-update)",
          "#65 (i18n regen)",
          "#80 (branding cleanup)",
        ]);

        // Child 4 waits on user input: moves to front of titles, truncates long title, and records waitingRequestIds.
        yield* setShell(
          worker(child4, `#99 (${"very-long-worker-title-".repeat(4)})`, {
            updatedAt: DateTime.makeUnsafe("2026-09-04T12:05:00.000Z"),
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("req-worker-4"),
              kind: "user_input",
              createdAt: DateTime.makeUnsafe("2026-09-04T12:05:00.000Z"),
              blocking: true,
              userOnly: true,
            },
          }),
        );
        yield* relay.publishThread(child4);
        assert.equal(publications.at(-1)?.state?.phase, "waiting_for_input");
        const waitingChildren = publications.at(-1)?.state?.children;
        assert.equal(waitingChildren?.activeCount, 4);
        assert.equal(waitingChildren?.waitingCount, 1);
        assert.deepEqual(waitingChildren?.waitingRequestIds, ["req-worker-4"]);
        assert.isTrue((waitingChildren?.titles[0]?.length ?? 999) <= 48);
        assert.equal(waitingChildren?.titles[1], "#72 (desktop self-update)");
        assert.equal(waitingChildren?.titles[2], "#65 (i18n regen)");

        // All 4 workers finish: parent republishes without children summary.
        for (const id of [child1, child2, child3, child4]) {
          yield* setShell(
            worker(id, "done", {
              status: "completed",
              activityRunStatus: null,
              pendingRuntimeRequest: null,
            }),
          );
          yield* relay.publishThread(id);
        }
        assert.equal(publications.at(-1)?.state?.phase, "running");
        assert.isUndefined(publications.at(-1)?.state?.children);
      }),
  );

  it.effect(
    "keeps an idle owned coordinator card live while workers run, wait, and finish, clearing only after the last worker exits",
    () =>
      Effect.gen(function* () {
        const child1 = ThreadId.make("coord-worker-1");
        const child2 = ThreadId.make("coord-worker-2");
        const worker = (
          id: ThreadId,
          title: string,
          overrides: Partial<OrchestrationV2ThreadShell> = {},
        ) =>
          waitingChild({
            id,
            title,
            pendingRuntimeRequest: null,
            ...overrides,
          });
        const shells = yield* Ref.make(
          new Map<ThreadId, OrchestrationV2ThreadShell>([
            [THREAD_ID, shell({ status: "running", title: "Project Coordinator" })],
            [
              child1,
              worker(child1, "#73 (worker summary)", {
                createdAt: DateTime.makeUnsafe("2026-09-04T12:01:00.000Z"),
                updatedAt: DateTime.makeUnsafe("2026-09-04T12:01:00.000Z"),
              }),
            ],
            [
              child2,
              worker(child2, "#74 (relay fix)", {
                createdAt: DateTime.makeUnsafe("2026-09-04T12:02:00.000Z"),
                updatedAt: DateTime.makeUnsafe("2026-09-04T12:02:00.000Z"),
              }),
            ],
          ]),
        );
        const setShell = (next: OrchestrationV2ThreadShell) =>
          Ref.update(shells, (current) => new Map(current).set(next.id, next));
        const { relay, publications } = yield* makeTestRelay({
          readShell: (threadId) =>
            Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
        });
        const coordinatorWorking = owned({
          phase: "running",
          headline: "Coordinator is working",
          deepLink: "/project-hub/relay-env/relay-project/overview",
        });

        // Coordinator starts, launches two workers, then immediately ends its own turn (null owned state).
        yield* relay.publishState(THREAD_ID, coordinatorWorking, {
          idleWithChildrenState: coordinatorWorking,
        });
        yield* relay.drain;
        yield* relay.publishThread(child1);
        yield* relay.publishThread(child2);
        yield* setShell(shell({ status: "completed", title: "Project Coordinator" }));
        yield* relay.publishState(THREAD_ID, null, {
          idleWithChildrenState: coordinatorWorking,
        });
        yield* relay.drain;

        // Card must remain active (running) with both workers, not cleared.
        assert.equal(publications.at(-1)?.state?.phase, "running");
        assert.equal(publications.at(-1)?.state?.threadTitle, "Coordinator · Project");
        assert.equal(
          publications.at(-1)?.state?.deepLink,
          "/project-hub/relay-env/relay-project/overview",
        );
        assert.deepEqual(publications.at(-1)?.state?.children, {
          activeCount: 2,
          titles: ["#73 (worker summary)", "#74 (relay fix)"],
          waitingCount: 0,
        });

        // Worker 2 enters user wait while Coordinator's own turn is still idle.
        yield* setShell(
          worker(child2, "#74 (relay fix)", {
            createdAt: DateTime.makeUnsafe("2026-09-04T12:02:00.000Z"),
            updatedAt: DateTime.makeUnsafe("2026-09-04T12:03:00.000Z"),
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("req-coord-worker-2"),
              kind: "user_input",
              createdAt: DateTime.makeUnsafe("2026-09-04T12:03:00.000Z"),
              blocking: true,
              userOnly: true,
            },
          }),
        );
        yield* relay.publishThread(child2);
        assert.equal(publications.at(-1)?.state?.phase, "waiting_for_input");
        assert.equal(publications.at(-1)?.state?.threadTitle, "Coordinator · Project");
        assert.equal(
          publications.at(-1)?.state?.deepLink,
          "/project-hub/relay-env/relay-project/overview",
        );
        assert.deepEqual(publications.at(-1)?.state?.children, {
          activeCount: 2,
          titles: ["#74 (relay fix)", "#73 (worker summary)"],
          waitingCount: 1,
          waitingRequestIds: ["req-coord-worker-2"],
        });

        // Worker 2 finishes: card stays running with Worker 1.
        yield* setShell(
          worker(child2, "#74 (relay fix)", {
            status: "completed",
            activityRunStatus: null,
            pendingRuntimeRequest: null,
          }),
        );
        yield* relay.publishThread(child2);
        assert.equal(publications.at(-1)?.state?.phase, "running");
        assert.deepEqual(publications.at(-1)?.state?.children, {
          activeCount: 1,
          titles: ["#73 (worker summary)"],
          waitingCount: 0,
        });

        // Worker 1 (the last live worker) finishes: Coordinator card finally clears to null.
        yield* setShell(
          worker(child1, "#73 (worker summary)", {
            status: "completed",
            activityRunStatus: null,
            pendingRuntimeRequest: null,
          }),
        );
        yield* relay.publishThread(child1);
        assert.isNull(publications.at(-1)?.state);
      }),
  );

  it.effect(
    "keeps stable child title order across sibling heartbeats and avoids re-reading unchanged siblings",
    () =>
      Effect.gen(function* () {
        const child1 = ThreadId.make("stable-worker-1");
        const child2 = ThreadId.make("stable-worker-2");
        const child3 = ThreadId.make("stable-worker-3");
        const child4 = ThreadId.make("stable-worker-4");
        const worker = (id: ThreadId, title: string, createdAt: string, updatedAt: string) =>
          waitingChild({
            id,
            title,
            pendingRuntimeRequest: null,
            createdAt: DateTime.makeUnsafe(createdAt),
            updatedAt: DateTime.makeUnsafe(updatedAt),
          });
        const shells = yield* Ref.make(
          new Map<ThreadId, OrchestrationV2ThreadShell>([
            [THREAD_ID, shell({ status: "running", title: "Coordinator" })],
            [
              child1,
              worker(child1, "Worker A", "2026-09-04T12:00:01.000Z", "2026-09-04T12:00:01.000Z"),
            ],
            [
              child2,
              worker(child2, "Worker B", "2026-09-04T12:00:02.000Z", "2026-09-04T12:00:02.000Z"),
            ],
            [
              child3,
              worker(child3, "Worker C", "2026-09-04T12:00:03.000Z", "2026-09-04T12:00:03.000Z"),
            ],
            [
              child4,
              worker(child4, "Worker D", "2026-09-04T12:00:04.000Z", "2026-09-04T12:00:04.000Z"),
            ],
          ]),
        );
        const reads: Array<ThreadId> = [];
        const { relay, publications } = yield* makeTestRelay({
          readShell: (threadId) =>
            Effect.sync(() => {
              reads.push(threadId);
            }).pipe(
              Effect.andThen(Ref.get(shells)),
              Effect.map((current) => current.get(threadId) ?? null),
            ),
        });
        yield* relay.publishState(THREAD_ID, owned({ phase: "running", headline: "Working" }));
        yield* relay.drain;
        for (const id of [child1, child2, child3, child4]) {
          yield* relay.publishThread(id);
        }
        const baselinePublications = publications.length;
        assert.deepEqual(publications.at(-1)?.state?.children, {
          activeCount: 4,
          titles: ["Worker A", "Worker B", "Worker C"],
          waitingCount: 0,
        });

        // Heartbeat on child4 bumps only its updatedAt: must not shuffle titles, republish, or re-read siblings.
        reads.length = 0;
        yield* Ref.update(shells, (current) =>
          new Map(current).set(
            child4,
            worker(child4, "Worker D", "2026-09-04T12:00:04.000Z", "2026-09-04T12:05:00.000Z"),
          ),
        );
        yield* relay.publishThread(child4);
        assert.equal(publications.length, baselinePublications);
        assert.deepEqual(reads, [child4]);

        // Title change on child2 updates only child2 and republishes the parent without re-reading child1/child3/child4.
        reads.length = 0;
        yield* Ref.update(shells, (current) =>
          new Map(current).set(
            child2,
            worker(
              child2,
              "Worker B renamed",
              "2026-09-04T12:00:02.000Z",
              "2026-09-04T12:06:00.000Z",
            ),
          ),
        );
        yield* relay.publishThread(child2);
        assert.equal(publications.length, baselinePublications + 1);
        assert.deepEqual(publications.at(-1)?.state?.children?.titles, [
          "Worker A",
          "Worker B renamed",
          "Worker C",
        ]);
        assert.deepEqual(reads, [child2, THREAD_ID]);
      }),
  );

  it.effect(
    "republishes waitingRequestIds when a child enters a new wait while its owned parent is already waiting",
    () =>
      Effect.gen(function* () {
        const child = ThreadId.make("wait-under-waiting-parent");
        const shells = yield* Ref.make(
          new Map<ThreadId, OrchestrationV2ThreadShell>([
            [THREAD_ID, shell({ status: "running", title: "Coordinator" })],
            [
              child,
              waitingChild({
                id: child,
                title: "Worker 1",
                pendingRuntimeRequest: null,
              }),
            ],
          ]),
        );
        const { relay, publications } = yield* makeTestRelay({
          readShell: (threadId) =>
            Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
        });
        yield* relay.publishState(
          THREAD_ID,
          owned({ phase: "waiting_for_input", headline: "Ship it?" }),
        );
        yield* relay.drain;
        yield* relay.publishThread(child);
        assert.equal(publications.at(-1)?.state?.phase, "waiting_for_input");
        assert.equal(publications.at(-1)?.state?.headline, "Ship it?");
        assert.deepEqual(publications.at(-1)?.state?.children, {
          activeCount: 1,
          titles: ["Worker 1"],
          waitingCount: 0,
        });

        // Worker enters wait req-1 while Coordinator is already waiting on its own Outbox item.
        yield* Ref.update(shells, (current) =>
          new Map(current).set(
            child,
            waitingChild({
              id: child,
              title: "Worker 1",
              pendingRuntimeRequest: {
                id: RuntimeRequestId.make("req-1"),
                kind: "user_input",
                createdAt: DateTime.makeUnsafe("2026-09-04T12:05:00.000Z"),
                blocking: true,
                userOnly: true,
              },
            }),
          ),
        );
        yield* relay.publishThread(child);
        assert.deepEqual(publications.at(-1)?.state?.children, {
          activeCount: 1,
          titles: ["Worker 1"],
          waitingCount: 1,
          waitingRequestIds: ["req-1"],
        });

        // Worker moves straight to a new wait req-2: publish identity changes and republishes.
        yield* Ref.update(shells, (current) =>
          new Map(current).set(
            child,
            waitingChild({
              id: child,
              title: "Worker 1",
              pendingRuntimeRequest: {
                id: RuntimeRequestId.make("req-2"),
                kind: "user_input",
                createdAt: DateTime.makeUnsafe("2026-09-04T12:06:00.000Z"),
                blocking: true,
                userOnly: true,
              },
            }),
          ),
        );
        yield* relay.publishThread(child);
        assert.deepEqual(publications.at(-1)?.state?.children, {
          activeCount: 1,
          titles: ["Worker 1"],
          waitingCount: 1,
          waitingRequestIds: ["req-2"],
        });
      }),
  );

  it.effect("catches up live non-waiting subagent children onto their parent in one publish", () =>
    Effect.gen(function* () {
      const parent = shell({ status: "running" });
      const child = waitingChild({
        title: "#72 (desktop self-update)",
        pendingRuntimeRequest: null,
      });
      const { relay, publications } = yield* makeTestRelay({
        catchUpThreads: [parent, child],
        readShell: (id) => Effect.succeed(id === child.id ? child : parent),
      });
      yield* relay.start();
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.equal(publications.length, 1);
      assert.deepEqual(publications[0]?.state?.children, {
        activeCount: 1,
        titles: ["#72 (desktop self-update)"],
        waitingCount: 0,
      });
    }),
  );

  it.effect(
    "prefers explicit t3_thread_notify summary over assistant message fallback and keeps failed runs redacted unless explicitly set",
    () =>
      Effect.gen(function* () {
        const run1 = RunId.make("run-summary-1");
        const run2 = RunId.make("run-summary-2");
        const run3 = RunId.make("run-summary-3");
        const summaries = yield* ThreadNotificationSummaryService.make();
        let messageReadCount = 0;
        let currentMessages: ReadonlyArray<OrchestrationV2ConversationMessage> = [
          {
            id: MessageId.make("msg-1"),
            threadId: THREAD_ID,
            runId: run1,
            nodeId: null,
            role: "assistant",
            text: "## Summary\n\nRefactored middleware with sk-proj-1234567890abcdef1234567890 scrubbed.",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: DateTime.makeUnsafe(NOW),
            updatedAt: DateTime.makeUnsafe(NOW),
          },
          {
            id: MessageId.make("msg-2"),
            threadId: THREAD_ID,
            runId: run1,
            nodeId: null,
            role: "assistant",
            text: "```ts\nconsole.log('code-only final message');\n```",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: DateTime.makeUnsafe(NOW),
            updatedAt: DateTime.makeUnsafe(NOW),
          },
        ];

        const { relay, currentShell, publications } = yield* makeTestRelay({
          notificationSummaries: summaries,
          readMessages: () =>
            Effect.sync(() => {
              messageReadCount += 1;
              return currentMessages;
            }),
        });

        // Running thread does not read assistant messages.
        yield* Ref.set(
          currentShell,
          shell({
            status: "running",
            activityRunStatus: "running",
            activeRunId: run1,
            latestRunId: run1,
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        assert.equal(messageReadCount, 0);

        // Explicit summary on running updates detail immediately.
        yield* summaries.setSummary({
          threadId: THREAD_ID,
          runId: run1,
          summary: "Running migration step 2/4",
        });
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.at(-1)?.state?.detail, "Running migration step 2/4");
        assert.equal(messageReadCount, 0);

        // Completing run1 prefers explicit summary over assistant fallback.
        yield* summaries.setSummary({
          threadId: THREAD_ID,
          runId: run1,
          summary: "Auth middleware refactored; 14/14 tests pass",
        });
        yield* Ref.set(
          currentShell,
          shell({
            status: "completed",
            activeRunId: null,
            latestRunId: run1,
            latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:01:00.000Z"),
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(publications.at(-1)?.state?.phase, "completed");
        assert.equal(
          publications.at(-1)?.state?.detail,
          "Auth middleware refactored; 14/14 tests pass",
        );
        assert.equal(messageReadCount, 0);

        // Next run (run2) completes WITHOUT t3_thread_notify: run1's note must not leak; falls back to final assistant message.
        currentMessages = [
          {
            id: MessageId.make("msg-3"),
            threadId: THREAD_ID,
            runId: run2,
            nodeId: null,
            role: "assistant",
            text: "## Summary\n\nUpdated **relay** in [fcmPayloads.ts](file:///fcm.ts) with token ghp_abcdefghijklmnopqrstuvwxyz123456.",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: DateTime.makeUnsafe(NOW),
            updatedAt: DateTime.makeUnsafe(NOW),
          },
        ];
        yield* Ref.set(
          currentShell,
          shell({
            status: "running",
            activityRunStatus: "running",
            activeRunId: run2,
            latestRunId: run2,
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        yield* Ref.set(
          currentShell,
          shell({
            status: "completed",
            activeRunId: null,
            latestRunId: run2,
            latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:02:00.000Z"),
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(publications.at(-1)?.state?.phase, "completed");
        assert.equal(
          publications.at(-1)?.state?.detail,
          "Updated relay in fcmPayloads.ts with token [redacted].",
        );
        assert.isAbove(messageReadCount, 0);

        // Failed run without t3_thread_notify stays redacted; with explicit t3_thread_notify surfaces it.
        yield* Ref.set(
          currentShell,
          shell({
            status: "failed",
            activeRunId: null,
            latestRunId: run3,
            latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:03:00.000Z"),
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.at(-1)?.state?.phase, "failed");
        assert.equal(publications.at(-1)?.state?.detail, "The agent run failed.");

        yield* summaries.setSummary({
          threadId: THREAD_ID,
          runId: run3,
          summary: "Build failed on missing DATABASE_URL",
        });
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.at(-1)?.state?.phase, "failed");
        assert.equal(publications.at(-1)?.state?.detail, "Build failed on missing DATABASE_URL");
      }),
  );

  it.effect(
    "auto-fallback inspects only the final assistant message so code-only answers fall back to generic completion",
    () =>
      Effect.gen(function* () {
        const run1 = RunId.make("run-final-only");
        const limitsSeen: Array<number | undefined> = [];
        const messages: ReadonlyArray<OrchestrationV2ConversationMessage> = [
          {
            id: MessageId.make("msg-progress"),
            threadId: THREAD_ID,
            runId: run1,
            nodeId: null,
            role: "assistant",
            text: "Checking tests...",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: DateTime.makeUnsafe(NOW),
            updatedAt: DateTime.makeUnsafe(NOW),
          },
          {
            id: MessageId.make("msg-code-final"),
            threadId: THREAD_ID,
            runId: run1,
            nodeId: null,
            role: "assistant",
            text: "```ts\nexport const ok = true;\n```",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: DateTime.makeUnsafe(NOW),
            updatedAt: DateTime.makeUnsafe(NOW),
          },
        ];
        const { relay, currentShell, publications } = yield* makeTestRelay({
          readMessages: (_threadId, queryOptions) =>
            Effect.sync(() => {
              limitsSeen.push(queryOptions?.recentMessageLimit);
              return queryOptions?.recentMessageLimit !== undefined
                ? messages.slice(-queryOptions.recentMessageLimit)
                : messages;
            }),
        });

        yield* Ref.set(
          currentShell,
          shell({
            status: "running",
            activityRunStatus: "running",
            activeRunId: run1,
            latestRunId: run1,
          }),
        );
        yield* relay.publishThread(THREAD_ID);

        yield* Ref.set(
          currentShell,
          shell({
            status: "completed",
            activeRunId: null,
            latestRunId: run1,
            latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:01:00.000Z"),
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;

        assert.deepEqual(limitsSeen, [1]);
        assert.equal(publications.at(-1)?.state?.phase, "completed");
        assert.equal(publications.at(-1)?.state?.detail, "Review the completed task.");
      }),
  );

  it.effect(
    "defers SQLite fallback transcript reads until completion confirmation and skips duplicate metadata updates",
    () =>
      Effect.gen(function* () {
        const run1 = RunId.make("run-deferred-read");
        let messageReadCount = 0;
        const { relay, currentShell, publications } = yield* makeTestRelay({
          readMessages: () =>
            Effect.sync(() => {
              messageReadCount += 1;
              return [
                {
                  id: MessageId.make("msg-final"),
                  threadId: THREAD_ID,
                  runId: run1,
                  nodeId: null,
                  role: "assistant",
                  text: "All integration tests pass.",
                  attachments: [],
                  streaming: false,
                  createdBy: "agent",
                  creationSource: "provider",
                  createdAt: DateTime.makeUnsafe(NOW),
                  updatedAt: DateTime.makeUnsafe(NOW),
                },
              ];
            }),
        });

        yield* Ref.set(
          currentShell,
          shell({
            status: "running",
            activityRunStatus: "running",
            activeRunId: run1,
            latestRunId: run1,
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        assert.equal(messageReadCount, 0);

        // Entering completed starts the 5s deferral window: must NOT read SQLite yet.
        yield* Ref.set(
          currentShell,
          shell({
            status: "completed",
            activeRunId: null,
            latestRunId: run1,
            latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:01:00.000Z"),
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("2 seconds");
        yield* relay.publishThread(THREAD_ID);
        assert.equal(messageReadCount, 0);

        // Once the 5s window confirms, reads SQLite exactly once and publishes the fallback summary.
        yield* TestClock.adjust("3 seconds");
        yield* relay.drain;
        assert.equal(messageReadCount, 1);
        assert.equal(publications.at(-1)?.state?.phase, "completed");
        assert.equal(publications.at(-1)?.state?.detail, "All integration tests pass.");
        const publishCountAfterConfirm = publications.length;

        // Subsequent duplicate metadata update for the same completed run skips both SQLite read and publish.
        yield* Ref.set(
          currentShell,
          shell({
            status: "completed",
            activeRunId: null,
            latestRunId: run1,
            latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:01:00.000Z"),
            updatedAt: DateTime.makeUnsafe("2026-09-04T12:05:00.000Z"),
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        assert.equal(messageReadCount, 1);
        assert.equal(publications.length, publishCountAfterConfirm);
      }),
  );
});
