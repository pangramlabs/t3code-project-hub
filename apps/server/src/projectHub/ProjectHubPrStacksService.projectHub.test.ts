import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  clientRpcRequiredScopes,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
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
      expect(result.classificationState).toBe("ready");
      expect(result.stacks).toEqual([]);
      expect(result.groups).toEqual([]);
      expect(result.errors).toEqual([]);
    }).pipe(Effect.provide(unavailableLayer));
  }),
);
