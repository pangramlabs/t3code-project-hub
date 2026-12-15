import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  clientRpcRequiredScopes,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  PullRequestOperationError,
  PullRequestUnavailableError,
  SourceControlProviderKind,
  TextGenerationError,
  WS_METHODS,
  type PullRequestListEntry,
  type PullRequestListResult,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as StateOwnership from "../environment/StateOwnership.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubPrStacksService from "./ProjectHubPrStacksService.ts";

const projectId = ProjectId.make("hub-pr-stacks");

const sampleEntries: PullRequestListEntry[] = [
  {
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    projectId,
    projectTitle: "t3code-project-hub",
    repository: "pangramlabs/t3code-project-hub",
    number: 415,
    title: "chore(voice): scaffold voice module",
    url: "https://github.com/pangramlabs/t3code-project-hub/pull/415",
    author: { login: "bglick13", name: "Ben", avatarUrl: null },
    headBranch: "feat/voice-scaffold",
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 0,
    deletions: 0,
    createdAt: "2026-12-13T10:00:00.000Z",
    updatedAt: "2026-12-13T11:00:00.000Z",
    viewerReviewRequested: false,
    labels: [],
    reviewDecision: "approved",
    checksState: "passing",
  },
  {
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    projectId,
    projectTitle: "t3code-project-hub",
    repository: "pangramlabs/t3code-project-hub",
    number: 416,
    title: "feat(voice): add duplex audio loop",
    url: "https://github.com/pangramlabs/t3code-project-hub/pull/416",
    author: { login: "bglick13", name: "Ben", avatarUrl: null },
    headBranch: "feat/voice-duplex",
    baseBranch: "feat/voice-scaffold",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 0,
    deletions: 0,
    createdAt: "2026-12-13T11:00:00.000Z",
    updatedAt: "2026-12-13T12:00:00.000Z",
    viewerReviewRequested: false,
    labels: [],
    reviewDecision: "review-required",
    checksState: "passing",
  },
];

const listResult: PullRequestListResult = {
  viewers: { "github.com": "bglick13" },
  providers: [],
  entries: sampleEntries,
  errors: [],
  truncated: false,
  nextCursors: {},
};

function makeHarness(options: {
  readonly runStructured?: TextGeneration.TextGeneration["Service"]["runStructured"];
  readonly copiedFrom?: EnvironmentId | null;
  readonly listPullRequests?: PullRequestService.PullRequestService["Service"]["list"];
  readonly subscribeRefreshes?: Stream.Stream<number>;
}) {
  return Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rootDir = yield* fs.makeTempDirectoryScoped();
      const dbLayer = ProjectHubDb.layerMemory(rootDir);
      const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
      const deps = Layer.mergeAll(
        configLayer,
        StateOwnership.layerCopiedFrom(options.copiedFrom ?? null),
        Layer.mock(PullRequestService.PullRequestService)({
          list: options.listPullRequests ?? (() => Effect.succeed(listResult)),
          ...(options.subscribeRefreshes !== undefined
            ? { subscribeRefreshes: options.subscribeRefreshes }
            : {}),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            textGenerationModelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-haiku-4-5",
            },
          } as never),
        }),
        ...(options.runStructured
          ? [
              Layer.mock(TextGeneration.TextGeneration)({
                runStructured: options.runStructured,
              }),
            ]
          : []),
      );
      return ProjectHubPrStacksService.layer.pipe(Layer.provideMerge(deps));
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));
}

it("enforces read scope on prStacks and operate scope on prStacksRecategorize", () => {
  expect(clientRpcRequiredScopes(WS_METHODS.projectHubPrStacks, { scope: "mine" })).toEqual([
    AuthOrchestrationReadScope,
  ]);
  expect(
    clientRpcRequiredScopes(WS_METHODS.projectHubPrStacksRecategorize, { scope: "mine" }),
  ).toEqual([AuthOrchestrationOperateScope]);
});

it.effect(
  "returns fallback immediately on cold miss, caches background model result, and supports recategorize",
  () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const prompts: string[] = [];
      let calls = 0;

      const layer = makeHarness({
        runStructured: (input) =>
          Effect.gen(function* () {
            calls++;
            prompts.push(input.prompt);
            if (calls === 1) {
              yield* Deferred.await(gate);
            }
            return {
              groups: [
                {
                  label: calls === 1 ? "Voice Duplex" : "Voice Refresh",
                  summary: "Audio transport and duplex loop",
                  stackIds: ["s1", "s999"],
                },
              ],
            } as never;
          }),
      });

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const service = yield* ProjectHubPrStacksService.ProjectHubPrStacksService;

        const migration = yield* db.sql<{ readonly version: number; readonly name: string }>`
        SELECT version, name FROM hub_schema_migrations WHERE version = 27
      `;
        expect(migration).toEqual([{ version: 27, name: "027_PrStackCategories" }]);

        yield* config.upsert({ projectId, enabled: true });

        // Cold miss returns deterministic fallback immediately without waiting for the LLM.
        const cold = yield* service.list({ scope: "mine" });
        expect(cold.classificationState).toBe("refreshing");
        expect(cold.classifierKind).toBe("fallback");
        expect(cold.stacks).toHaveLength(1);
        expect(cold.stacks[0]!.prs.map((p) => p.number)).toEqual([416, 415]);

        yield* Deferred.succeed(gate, undefined);
        yield* service.drain;

        // Next read hits the SQLite cache cleanly without invoking the model a second time.
        const warm = yield* service.list({ scope: "mine" });
        expect(warm.classificationState).toBe("ready");
        expect(warm.classifierKind).toBe("model");
        expect(warm.classifierModel).toBe("claude-haiku-4-5");
        expect(warm.groups[0]!.label).toBe("Voice Duplex");
        expect(warm.groups[0]!.stackKeys).toEqual([cold.stacks[0]!.stackKey]);
        expect(prompts[0]).toContain("<untrusted_pr_metadata>");
        expect(calls).toBe(1);

        // Explicit recategorize bypasses the 60s coalesce window and refreshes synchronously.
        const refreshed = yield* service.recategorize({ scope: "mine" });
        expect(refreshed.classificationState).toBe("ready");
        expect(refreshed.groups[0]!.label).toBe("Voice Refresh");
        expect(calls).toBe(2);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("falls back cleanly on model errors and skips model work on copied state", () =>
  Effect.gen(function* () {
    let copiedCalls = 0;
    const copiedLayer = makeHarness({
      copiedFrom: EnvironmentId.make("env:original"),
      runStructured: () =>
        Effect.sync(() => {
          copiedCalls++;
          return { groups: [] } as never;
        }),
    });

    yield* Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const service = yield* ProjectHubPrStacksService.ProjectHubPrStacksService;
      yield* config.upsert({ projectId, enabled: true });

      const result = yield* service.list({ scope: "mine" });
      expect(result.classificationState).toBe("fallback");
      expect(result.canRecategorize).toBe(false);
      expect(copiedCalls).toBe(0);
    }).pipe(Effect.provide(copiedLayer));

    const failingLayer = makeHarness({
      runStructured: () =>
        Effect.fail(
          new TextGenerationError({
            operation: "generateThreadTitle",
            detail: "provider unavailable",
          }),
        ),
    });

    yield* Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const service = yield* ProjectHubPrStacksService.ProjectHubPrStacksService;
      yield* config.upsert({ projectId, enabled: true });

      const result = yield* service.recategorize({ scope: "mine" });
      expect(result.classificationState).toBe("fallback");
      expect(result.classifierKind).toBe("fallback");
      expect(result.groups).toHaveLength(1);
    }).pipe(Effect.provide(failingLayer));
  }),
);

it.effect("returns an empty ready response when the PR CLI is unavailable or unauthenticated", () =>
  Effect.gen(function* () {
    const unavailableLayer = makeHarness({
      listPullRequests: () =>
        Effect.fail(new PullRequestUnavailableError({ reason: "cli-unauthenticated" })),
    });

    yield* Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const service = yield* ProjectHubPrStacksService.ProjectHubPrStacksService;
      yield* config.upsert({ projectId, enabled: true });

      const result = yield* service.list({ scope: "mine" });
      expect(result.topologyState).toBe("ready");
      expect(result.classificationState).toBe("ready");
      expect(result.stacks).toEqual([]);
      expect(result.groups).toEqual([]);
      expect(result.errors).toEqual([]);
    }).pipe(Effect.provide(unavailableLayer));
  }),
);

it.effect(
  "serves fresh topology from cache, triggers single-flight SWR refresh when stale, and respects forceRefresh",
  () =>
    Effect.gen(function* () {
      let listCalls = 0;
      let classifyCalls = 0;
      const staleRefreshGate = yield* Deferred.make<void>();
      let currentEntries: PullRequestListEntry[] = sampleEntries;

      const updatedEntry: PullRequestListEntry = {
        ...sampleEntries[0]!,
        number: 420,
        title: "feat(cache): new PR after stale refresh",
        url: "https://github.com/pangramlabs/t3code-project-hub/pull/420",
        headBranch: "feat/pr-stacks-swr",
        baseBranch: "main",
        updatedAt: "2026-12-13T13:00:00.000Z",
      };

      const layer = makeHarness({
        listPullRequests: () =>
          Effect.gen(function* () {
            listCalls++;
            if (listCalls === 2) {
              yield* Deferred.await(staleRefreshGate);
            }
            return {
              ...listResult,
              entries: currentEntries,
            };
          }),
        runStructured: () =>
          Effect.sync(() => {
            classifyCalls++;
            return {
              groups: [
                {
                  label: classifyCalls === 1 ? "Voice Duplex" : "Voice & Cache",
                  summary: "Semantic workstream",
                  stackIds: classifyCalls === 1 ? ["s1"] : ["s1", "s2"],
                },
              ],
            } as never;
          }),
      });

      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const service = yield* ProjectHubPrStacksService.ProjectHubPrStacksService;
        yield* config.upsert({ projectId, enabled: true });

        // Cold miss fetches synchronously and populates topology cache.
        const cold = yield* service.list({ scope: "mine", projectIds: [projectId] });
        expect(cold.topologyState).toBe("ready");
        expect(cold.stacks).toHaveLength(1);
        expect(listCalls).toBe(1);
        yield* service.drain;
        expect(classifyCalls).toBe(1);

        // Fresh cache hit (< 60s) skips pullRequests.list completely.
        yield* TestClock.adjust("30 seconds");
        const fresh = yield* service.list({ scope: "mine", projectIds: [projectId] });
        expect(fresh.topologyState).toBe("ready");
        expect(fresh.classificationState).toBe("ready");
        expect(fresh.groups[0]?.label).toBe("Voice Duplex");
        expect(fresh.stacks).toHaveLength(1);
        expect(listCalls).toBe(1);

        // Stale cache hit (>= 60s, < 30m) returns cached stacks immediately with
        // topologyState: "refreshing" and forks a single-flight background refresh.
        currentEntries = [...sampleEntries, updatedEntry];
        yield* TestClock.adjust("40 seconds");
        const staleFirst = yield* service.list({ scope: "mine", projectIds: [projectId] });
        expect(staleFirst.topologyState).toBe("refreshing");
        expect(staleFirst.stacks).toHaveLength(1);

        // A second read while the background refresh is still in flight coalesces (no extra gh call).
        const staleSecond = yield* service.list({ scope: "mine", projectIds: [projectId] });
        expect(staleSecond.topologyState).toBe("refreshing");
        expect(staleSecond.stacks).toHaveLength(1);

        yield* Deferred.succeed(staleRefreshGate, undefined);
        // drain() awaits both the background topology refresh AND the chained classification fiber.
        yield* service.drain;
        expect(listCalls).toBe(2);
        expect(classifyCalls).toBe(2);

        // Subsequent read hits the freshly updated cache and model groups immediately.
        const refreshed = yield* service.list({ scope: "mine", projectIds: [projectId] });
        expect(refreshed.topologyState).toBe("ready");
        expect(refreshed.classificationState).toBe("ready");
        expect(refreshed.groups[0]?.label).toBe("Voice & Cache");
        expect(refreshed.stacks).toHaveLength(2);
        expect(listCalls).toBe(2);

        // Explicit forceRefresh: true bypasses the fresh cache.
        const forced = yield* service.list({
          scope: "mine",
          projectIds: [projectId],
          forceRefresh: true,
        });
        expect(forced.topologyState).toBe("ready");
        expect(listCalls).toBe(3);

        // Expired cache (>= 30m) blocks synchronously to fetch fresh topology.
        yield* TestClock.adjust("31 minutes");
        const expired = yield* service.list({ scope: "mine", projectIds: [projectId] });
        expect(expired.topologyState).toBe("ready");
        expect(listCalls).toBe(4);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("invalidates topologyCache on PullRequestService refresh events within 60s", () =>
  Effect.gen(function* () {
    const refreshPubSub = yield* PubSub.unbounded<number>();
    const refreshObserved = yield* Deferred.make<void>();
    let listCalls = 0;
    let currentEntries: PullRequestListEntry[] = sampleEntries;

    const mergedAfterEvent: PullRequestListEntry = {
      ...sampleEntries[0]!,
      number: 421,
      title: "feat(pr): landed right after refresh event",
      url: "https://github.com/pangramlabs/t3code-project-hub/pull/421",
      headBranch: "feat/post-refresh-event",
      baseBranch: "main",
      updatedAt: "2026-12-13T14:00:00.000Z",
    };

    const subscribeRefreshes = Stream.unwrap(
      PubSub.subscribe(refreshPubSub).pipe(
        Effect.map((sub) =>
          Stream.fromSubscription(sub).pipe(
            Stream.tap(() => Deferred.succeed(refreshObserved, undefined)),
          ),
        ),
      ),
    );

    const layer = makeHarness({
      subscribeRefreshes,
      listPullRequests: () =>
        Effect.sync(() => {
          listCalls++;
          return { ...listResult, entries: currentEntries };
        }),
    });

    yield* Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const service = yield* ProjectHubPrStacksService.ProjectHubPrStacksService;
      yield* config.upsert({ projectId, enabled: true });

      const initial = yield* service.list({ scope: "mine", projectIds: [projectId] });
      expect(initial.stacks).toHaveLength(1);
      expect(listCalls).toBe(1);

      // Within 60s, a normal read hits the fresh cache.
      yield* TestClock.adjust("10 seconds");
      const cached = yield* service.list({ scope: "mine", projectIds: [projectId] });
      expect(cached.stacks).toHaveLength(1);
      expect(listCalls).toBe(1);

      // A PR refresh event invalidates topologyCache immediately so the next read fetches live.
      currentEntries = [...sampleEntries, mergedAfterEvent];
      yield* PubSub.publish(refreshPubSub, 1);
      yield* Deferred.await(refreshObserved);
      yield* Effect.yieldNow;

      const afterRefreshEvent = yield* service.list({ scope: "mine", projectIds: [projectId] });
      expect(afterRefreshEvent.topologyState).toBe("ready");
      expect(afterRefreshEvent.stacks).toHaveLength(2);
      expect(listCalls).toBe(2);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "records background topology refresh failures, stops returning refreshing during cooldown, and recovers on forceRefresh",
  () =>
    Effect.gen(function* () {
      let listCalls = 0;
      let mode: "ok" | "throw" | "empty-error" = "ok";

      const layer = makeHarness({
        listPullRequests: () => {
          listCalls++;
          if (mode === "throw") {
            return Effect.fail(
              new PullRequestOperationError({
                operation: "list",
                detail: "GitHub API rate limit exceeded",
              }),
            );
          }
          if (mode === "empty-error") {
            return Effect.succeed({
              ...listResult,
              entries: [],
              errors: [
                {
                  projectId,
                  projectTitle: "t3code-project-hub",
                  message: "gh auth expired",
                },
              ],
            });
          }
          return Effect.succeed(listResult);
        },
      });

      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const service = yield* ProjectHubPrStacksService.ProjectHubPrStacksService;
        yield* config.upsert({ projectId, enabled: true });

        // Warm cache.
        const cold = yield* service.list({ scope: "mine", projectIds: [projectId] });
        expect(cold.stacks).toHaveLength(1);
        expect(listCalls).toBe(1);

        // Move past fresh window and make background refresh throw.
        mode = "throw";
        yield* TestClock.adjust("70 seconds");
        const stale = yield* service.list({ scope: "mine", projectIds: [projectId] });
        expect(stale.topologyState).toBe("refreshing");
        expect(stale.stacks).toHaveLength(1);
        yield* service.drain;
        expect(listCalls).toBe(2);

        // Subsequent poll during cooldown stops returning "refreshing" and surfaces the error alongside cached stacks.
        const afterThrow = yield* service.list({ scope: "mine", projectIds: [projectId] });
        expect(afterThrow.topologyState).toBe("ready");
        expect(afterThrow.stacks).toHaveLength(1);
        expect(afterThrow.errors).toContain("GitHub API rate limit exceeded");
        expect(listCalls).toBe(2);

        // After cooldown expires, a background refresh that returns empty + errors also preserves stale stacks and surfaces the error.
        mode = "empty-error";
        yield* TestClock.adjust("65 seconds");
        const retryAfterCooldown = yield* service.list({ scope: "mine", projectIds: [projectId] });
        expect(retryAfterCooldown.topologyState).toBe("refreshing");
        expect(retryAfterCooldown.stacks).toHaveLength(1);
        yield* service.drain;
        expect(listCalls).toBe(3);

        const afterEmptyError = yield* service.list({ scope: "mine", projectIds: [projectId] });
        expect(afterEmptyError.topologyState).toBe("ready");
        expect(afterEmptyError.stacks).toHaveLength(1);
        expect(afterEmptyError.errors).toContain("t3code-project-hub: gh auth expired");
        expect(listCalls).toBe(3);

        // Explicit forceRefresh bypasses cooldown and recovers cleanly.
        mode = "ok";
        const recovered = yield* service.list({
          scope: "mine",
          projectIds: [projectId],
          forceRefresh: true,
        });
        expect(recovered.topologyState).toBe("ready");
        expect(recovered.errors).toEqual([]);
        expect(recovered.stacks).toHaveLength(1);
        expect(listCalls).toBe(4);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "skips wasted LLM classification on stale stacks when already forking a background topology refresh",
  () =>
    Effect.gen(function* () {
      let listCalls = 0;
      const classifiedPrompts: string[] = [];
      const refreshGate = yield* Deferred.make<void>();
      let currentEntries: PullRequestListEntry[] = sampleEntries;

      const freshEntry: PullRequestListEntry = {
        ...sampleEntries[0]!,
        number: 430,
        title: "feat(fresh): only classify after refresh",
        url: "https://github.com/pangramlabs/t3code-project-hub/pull/430",
        headBranch: "feat/fresh-only",
        baseBranch: "main",
        updatedAt: "2026-12-13T15:00:00.000Z",
      };

      const layer = makeHarness({
        listPullRequests: () =>
          Effect.gen(function* () {
            listCalls++;
            if (listCalls === 2) {
              yield* Deferred.await(refreshGate);
            }
            return { ...listResult, entries: currentEntries };
          }),
        runStructured: (input) =>
          Effect.sync(() => {
            classifiedPrompts.push(input.prompt);
            return {
              groups: [
                {
                  label: "Fresh Workstream",
                  summary: "Classified once on fresh stacks",
                  stackIds: classifiedPrompts.length === 1 ? ["s1"] : ["s1", "s2"],
                },
              ],
            } as never;
          }),
      });

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const service = yield* ProjectHubPrStacksService.ProjectHubPrStacksService;
        yield* config.upsert({ projectId, enabled: true });

        // Cold miss populates topology cache and classifies initial stack.
        yield* service.list({ scope: "mine", projectIds: [projectId] });
        yield* service.drain;
        expect(classifiedPrompts).toHaveLength(1);

        // Clear SQLite category cache so stale stacks have no cached model groups.
        yield* db.sql`DELETE FROM hub_pr_stack_categories`;

        // Advance past fresh window: stale hit forks topology refresh and must NOT classify stale stacks.
        currentEntries = [...sampleEntries, freshEntry];
        yield* TestClock.adjust("70 seconds");
        const stale = yield* service.list({ scope: "mine", projectIds: [projectId] });
        expect(stale.topologyState).toBe("refreshing");
        expect(stale.classificationState).toBe("fallback");
        expect(classifiedPrompts).toHaveLength(1);

        // Release topology refresh: now classification runs once on the fresh stacks.
        yield* Deferred.succeed(refreshGate, undefined);
        yield* service.drain;
        expect(classifiedPrompts).toHaveLength(2);
        expect(classifiedPrompts[1]).toContain("feat(fresh): only classify after refresh");
      }).pipe(Effect.provide(layer));
    }),
);
