import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as PullRequestWatchService from "./PullRequestWatchService.ts";

const PROJECT_ID = ProjectId.make("project-multi");
const THREAD_ID = ThreadId.make("thread-multi");
const NOW = DateTime.makeUnsafe("2026-12-29T00:00:00.000Z");

const identityOf = (
  repository: string,
  host = "github.com",
  provider: "github" | "gitlab" = "github",
): RepositoryIdentity => {
  const [owner = "", name = ""] = repository.split("/");
  return {
    canonicalKey: `${host}/${repository.toLowerCase()}`,
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: `https://${host}/${repository}.git`,
    },
    provider: SourceControlProviderKind.make(provider),
    displayName: repository,
    owner,
    name,
  };
};

const makeMultiRepoProject = (): OrchestrationProjectShell => ({
  id: PROJECT_ID,
  title: "Multi-Repo Workspace",
  workspaceRoot: "/ws",
  defaultModelSelection: null,
  scripts: [],
  repositoryIdentity: null,
  trackedFolders: [
    { name: "web", path: "/ws/web", discovered: true },
    { name: "api", path: "/ws/api", discovered: true },
  ],
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
});

const makeThread = (
  pullRequests: ReadonlyArray<ThreadPullRequestLink>,
): OrchestrationV2AppThread => ({
  id: THREAD_ID,
  projectId: PROJECT_ID,
  title: "Thread",
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  pullRequests,
  lineage: {
    rootThreadId: THREAD_ID,
    parentThreadId: null,
    relationshipToParent: null,
  },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: NOW,
  updatedAt: NOW,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

describe("multi-repo addressedProject and PullRequestWatchService resolution", () => {
  it.effect(
    "resolves explicit repository via tracked folders while keeping default addressedProject unset, and refuses to guess across mixed hosts",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sameHostIdentities: Record<string, RepositoryIdentity> = {
            "/ws/web": identityOf("acme/web"),
            "/ws/api": identityOf("acme/api"),
          };
          const sameHost = yield* makePullRequestServiceHarness({
            projects: [makeMultiRepoProject()],
            providers: [fakePullRequestProvider("github")],
            resolveRepositoryIdentity: (cwd) => Effect.succeed(sameHostIdentities[cwd] ?? null),
          });

          // Default lookup without repository keeps repositoryIdentity unset.
          expect(
            (yield* sameHost.service.addressedProject(PROJECT_ID))?.repositoryIdentity,
          ).toBeNull();

          // Exact tracked repository resolves to that folder's checkout and identity.
          const apiProject = yield* sameHost.service.addressedProject(PROJECT_ID, {
            repository: "acme/api",
          });
          expect(apiProject?.workspaceRoot).toBe("/ws/api");
          expect(apiProject?.repositoryIdentity?.canonicalKey).toBe("github.com/acme/api");

          // Explicit external repository on a single shared host inherits that host/provider.
          const externalRepo = yield* sameHost.service.addressedProject(PROJECT_ID, {
            repository: "acme/shared-lib",
          });
          expect(externalRepo?.repositoryIdentity?.provider).toBe("github");

          // Mixed hosts never guess a host for an unknown repository.
          const mixedIdentities: Record<string, RepositoryIdentity> = {
            "/ws/web": identityOf("acme/web", "github.com", "github"),
            "/ws/api": identityOf("acme/api", "gitlab.com", "gitlab"),
          };
          const mixedHost = yield* makePullRequestServiceHarness({
            projects: [makeMultiRepoProject()],
            providers: [fakePullRequestProvider("github"), fakePullRequestProvider("gitlab")],
            resolveRepositoryIdentity: (cwd) => Effect.succeed(mixedIdentities[cwd] ?? null),
          });
          const mixedExact = yield* mixedHost.service.addressedProject(PROJECT_ID, {
            repository: "acme/api",
          });
          expect(mixedExact?.repositoryIdentity?.provider).toBe("gitlab");
          const mixedUnknown = yield* mixedHost.service.addressedProject(PROJECT_ID, {
            repository: "acme/other",
          });
          expect(mixedUnknown?.repositoryIdentity).toBeNull();
        }),
      ),
  );

  it.effect(
    "watches an unlinked PR by repository + number and a uniquely linked PR by number alone in a multi-repo workspace",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const identities: Record<string, RepositoryIdentity> = {
            "/ws/web": identityOf("acme/web"),
            "/ws/api": identityOf("acme/api"),
          };
          let draws = 0;
          const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(++draws));
          const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
            { name: "pr-watch-multi-repo" },
            ProviderAdapterRegistry.layerFromAdapters([]),
          ).pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(SqlitePersistence.layerMemory),
          );
          const runtimeContext = yield* Layer.build(runtimeLayer);
          const engine = Context.get(runtimeContext, Orchestrator.OrchestratorV2);
          const eventSink = Context.get(runtimeContext, EventSink.EventSinkV2);

          const linkedPr: ThreadPullRequestLink = {
            host: "github.com",
            repository: "acme/web",
            number: 99,
            url: "https://github.com/acme/web/pull/99",
            source: "agent",
            linkedAt: "2026-12-29T00:00:00.000Z",
            snapshot: null,
            stack: null,
          };
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("event:seed:thread-multi"),
                type: "thread.created",
                threadId: THREAD_ID,
                occurredAt: NOW,
                payload: makeThread([linkedPr]),
              },
            ],
          });

          const prHarness = yield* makePullRequestServiceHarness({
            projects: [makeMultiRepoProject()],
            providers: [
              fakePullRequestProvider("github", {
                getChangeRequestSummary: ({ number, repository }) =>
                  Effect.succeed({
                    number,
                    title: `PR #${number}`,
                    url: `https://github.com/${repository}/pull/${number}`,
                    state: "open",
                    isDraft: false,
                    headBranch: "feat/watch",
                    baseBranch: "main",
                    author: { login: "alice", name: null, avatarUrl: null },
                    createdAt: "2026-12-28T00:00:00.000Z",
                    updatedAt: "2026-12-29T00:00:00.000Z",
                    labels: [],
                  }),
              }),
            ],
            resolveRepositoryIdentity: (cwd) => Effect.succeed(identities[cwd] ?? null),
          });

          const watchService = yield* PullRequestWatchService.PullRequestWatchService.pipe(
            Effect.provide(
              PullRequestWatchService.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    Layer.succeed(Orchestrator.OrchestratorV2, engine),
                    prHarness.layer,
                    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
                  ),
                ),
              ),
            ),
          );

          const unlinked = yield* watchService.setWatching({
            threadId: THREAD_ID,
            target: { repository: "acme/api", number: 42 },
            watching: true,
          });
          expect(unlinked).toMatchObject({
            host: "github.com",
            repository: "acme/api",
            number: 42,
            url: "https://github.com/acme/api/pull/42",
            watching: true,
          });

          const linkedByNumber = yield* watchService.setWatching({
            threadId: THREAD_ID,
            target: { number: 99 },
            watching: true,
          });
          expect(linkedByNumber).toMatchObject({
            host: "github.com",
            repository: "acme/web",
            number: 99,
            url: "https://github.com/acme/web/pull/99",
            watching: true,
          });
        }),
      ),
  );
});
