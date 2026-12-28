import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { artifactLinkHref, parseArtifactLinkHref } from "@t3tools/shared/artifactLinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as NodeOS from "node:os";

import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectHubLayer from "../../../projectHub/ProjectHubLayer.ts";
import * as ProjectHubService from "../../../projectHub/ProjectHubService.ts";
import {
  extractStableClauses,
  sanitizeSpokenText,
} from "../../../projectHub/voice/ServerSpeechEngine.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as ProjectHubHandlers from "./handlers.ts";
import { ProjectHubToolkit } from "./tools.ts";

const testServerConfig = ServerConfig.layerTest(NodeOS.tmpdir(), {
  prefix: "t3-hub-t353-config-",
});
const projectHubHandlersLayer = McpToolAccess.HandlersLayer.layer(ProjectHubHandlers.layer).pipe(
  Layer.provide(testServerConfig),
);

const makeTestLayer = (projectId: ProjectId, threadId: ThreadId, suffix: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rootDir = yield* fs.makeTempDirectoryScoped({
        prefix: `t3-hub-t353-${suffix}-`,
      });
      const mockShell: OrchestrationV2ThreadShell = {
        ...McpToolAccessTestkit.liveThreadShell(threadId),
        projectId,
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        title: "Worker Thread",
      };
      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- MCP ProjectHub handler tests require ThreadManagementService.getThreadShell to resolve the calling thread's projectId without booting the full orchestration engine.
      const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(mockShell),
      });
      const base = Layer.mergeAll(
        ProjectHubLayer.layerTest(rootDir),
        mockThreads,
        NodeCrypto.layer,
      );
      return projectHubHandlersLayer.pipe(Layer.provideMerge(base));
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

const makeScope = (environmentId: EnvironmentId, threadId: ThreadId) =>
  ({
    environmentId,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1_700_000_000_000,
    requestNamespace: "test",
    projectHubEnabled: true,
    thread: {
      threadId,
      providerSessionId: "sess-t353",
      providerInstanceId: ProviderInstanceId.make("antigravity"),
    },
    client: undefined,
  }) satisfies McpInvocationContext.McpInvocationScope;

it.effect(
  "project_artifact publish returns concise metadata + clickable deep link without echoing content (HTML and feedback), while read still returns full content",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env-t353-local");
      const projectId = ProjectId.make("mcp:proj-t353-1");
      const threadId = ThreadId.make("thread-t353-1");

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        const toolkit = yield* ProjectHubToolkit;
        yield* hub.enable({
          projectId,
          goal: "Verify publish response size and links",
          createCoordinatorThread: false,
        });

        // 1. Large HTML payload (~300 KB): publish must NOT echo content back.
        const largeHtml = `<!doctype html><html><body><h1>Big Report</h1>${"<p>row</p>".repeat(30_000)}</body></html>`;
        expect(largeHtml.length).toBeGreaterThan(250_000);

        const [htmlRes] = yield* toolkit
          .handle("project_artifact", {
            action: "publish",
            slug: "big-html-report",
            title: "Big [HTML] Report",
            kind: "html",
            content: largeHtml,
            summary: "Quarterly numbers",
            tags: ["report", "q4"],
            pinned: true,
          })
          .pipe(Stream.unwrap, Stream.runCollect);

        expect(htmlRes?.isFailure).toBe(false);
        const htmlPayload = htmlRes!.result as Record<string, unknown>;
        expect("content" in htmlPayload).toBe(false);
        expect(JSON.stringify(htmlPayload).length).toBeLessThan(2_000);

        const artifact = htmlPayload.artifact as {
          readonly id: string;
          readonly projectId: string;
          readonly slug: string;
          readonly title: string;
          readonly kind: string;
          readonly currentVersion: number;
          readonly pinned: boolean;
        };
        const version = htmlPayload.version as {
          readonly version: number;
          readonly byteSize: number;
          readonly sha256: string;
        };
        const link = htmlPayload.link as string;

        expect(artifact).toMatchObject({
          projectId,
          slug: "big-html-report",
          title: "Big [HTML] Report",
          kind: "html",
          currentVersion: 1,
          pinned: true,
        });
        expect(version.version).toBe(1);
        expect(version.byteSize).toBe(new TextEncoder().encode(largeHtml).byteLength);
        expect(version.sha256).toHaveLength(64);

        const expectedHref = artifactLinkHref({
          environmentId,
          projectId,
          artifactId: artifact.id,
        });
        expect(link).toBe(`[Big \\[HTML\\] Report](${expectedHref})`);
        expect(parseArtifactLinkHref(expectedHref)).toEqual({
          environmentId,
          projectId,
          artifactId: artifact.id,
        });

        // `project_artifact read` still returns the full stored content verbatim.
        const [readRes] = yield* toolkit
          .handle("project_artifact", {
            action: "read",
            artifactIdOrSlug: artifact.id,
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(readRes?.isFailure).toBe(false);
        expect(
          (readRes!.result as { readonly content: { readonly content: string } }).content.content,
        ).toBe(largeHtml);

        // 2. Feedback publish branch also returns concise metadata + link without echoing content.
        const [feedbackRes] = yield* toolkit
          .handle("project_artifact", {
            action: "publish",
            slug: "design-feedback",
            title: "Design Feedback",
            kind: "markdown",
            feedback: {
              change: "Tighten spacing on the header.",
              notes: "Controls wrap on narrow viewports.",
              expected: "Single row alignment.",
              caption: "Header layout",
              width: 1280,
              height: 720,
              marks: [{ kind: "pin", x: 0.25, y: 0.5, width: 0.1, height: 0.1 }],
            },
          })
          .pipe(Stream.unwrap, Stream.runCollect);

        expect(feedbackRes?.isFailure).toBe(false);
        const feedbackPayload = feedbackRes!.result as Record<string, unknown>;
        expect("content" in feedbackPayload).toBe(false);
        const feedbackArtifact = feedbackPayload.artifact as {
          readonly id: string;
          readonly title: string;
        };
        const feedbackLink = feedbackPayload.link as string;
        expect(feedbackLink).toBe(
          `[Design Feedback](${artifactLinkHref({ environmentId, projectId, artifactId: feedbackArtifact.id })})`,
        );
      }).pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          makeScope(environmentId, threadId),
        ),
        Effect.provide(makeTestLayer(projectId, threadId, "publish")),
      );
    }),
);

it.effect(
  "project_board update_task persists and deduplicates resultArtifactIds and preserves them when omitted",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env-t353-board");
      const projectId = ProjectId.make("proj-t353-board");
      const threadId = ThreadId.make("thread-t353-board");

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        const toolkit = yield* ProjectHubToolkit;
        yield* hub.enable({
          projectId,
          goal: "Verify update_task resultArtifactIds",
          createCoordinatorThread: false,
        });

        const [created] = yield* toolkit
          .handle("project_board", {
            action: "create_task",
            title: "Attach artifacts via update_task",
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(created?.isFailure).toBe(false);
        const taskId = (created!.result as { readonly task: { readonly id: string } }).task.id;

        // 1. Unlocked update_task sets and deduplicates resultArtifactIds.
        const [updated] = yield* toolkit
          .handle("project_board", {
            action: "update_task",
            taskId,
            resultArtifactIds: ["art-1", "art-2", "art-1"],
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(updated?.isFailure).toBe(false);
        expect(
          (
            updated!.result as {
              readonly task: { readonly resultArtifactIds: ReadonlyArray<string> };
            }
          ).task.resultArtifactIds,
        ).toEqual(["art-1", "art-2"]);

        // 2. Omitting resultArtifactIds on a subsequent update_task preserves existing IDs.
        const [titleOnly] = yield* toolkit
          .handle("project_board", {
            action: "update_task",
            taskId,
            title: "Attach artifacts via update_task (renamed)",
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(titleOnly?.isFailure).toBe(false);
        expect(
          (
            titleOnly!.result as {
              readonly task: { readonly resultArtifactIds: ReadonlyArray<string> };
            }
          ).task.resultArtifactIds,
        ).toEqual(["art-1", "art-2"]);

        // 3. Claimed task updated with leaseToken updates resultArtifactIds and persists to get_task/list_tasks.
        const [claimed] = yield* toolkit
          .handle("project_board", {
            action: "claim_task",
            taskId,
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(claimed?.isFailure).toBe(false);
        const leaseToken = (claimed!.result as { readonly claim: { readonly leaseToken: string } })
          .claim.leaseToken;

        const [leasedUpdate] = yield* toolkit
          .handle("project_board", {
            action: "update_task",
            taskId,
            leaseToken,
            resultArtifactIds: ["art-3", "art-2", "art-3"],
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(leasedUpdate?.isFailure).toBe(false);
        expect(
          (
            leasedUpdate!.result as {
              readonly task: { readonly resultArtifactIds: ReadonlyArray<string> };
            }
          ).task.resultArtifactIds,
        ).toEqual(["art-3", "art-2"]);

        const [fetched] = yield* toolkit
          .handle("project_board", {
            action: "get_task",
            taskId,
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(
          (
            fetched!.result as {
              readonly task: { readonly resultArtifactIds: ReadonlyArray<string> };
            }
          ).task.resultArtifactIds,
        ).toEqual(["art-3", "art-2"]);

        const [listed] = yield* toolkit
          .handle("project_board", {
            action: "list_tasks",
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        const listedTask = (
          listed!.result as {
            readonly tasks: ReadonlyArray<{
              readonly id: string;
              readonly resultArtifactIds: ReadonlyArray<string>;
            }>;
          }
        ).tasks.find((t) => t.id === taskId);
        expect(listedTask?.resultArtifactIds).toEqual(["art-3", "art-2"]);

        // 4. Explicit empty array clears resultArtifactIds.
        const [cleared] = yield* toolkit
          .handle("project_board", {
            action: "update_task",
            taskId,
            leaseToken,
            resultArtifactIds: [],
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(cleared?.isFailure).toBe(false);
        expect(
          (
            cleared!.result as {
              readonly task: { readonly resultArtifactIds: ReadonlyArray<string> };
            }
          ).task.resultArtifactIds,
        ).toEqual([]);
      }).pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          makeScope(environmentId, threadId),
        ),
        Effect.provide(makeTestLayer(projectId, threadId, "board-update")),
      );
    }),
);

it("ServerSpeechEngine strips t3-artifact URLs from spoken text and holds back partial streaming schemes", () => {
  const link = `[Q4 Report](t3-artifact://v1/env-1/mcp%3Aproj-1/art-42)`;
  expect(sanitizeSpokenText(`Published ${link} for review.`)).toBe(
    "Published Q4 Report for review.",
  );
  expect(sanitizeSpokenText("Open t3-artifact://v1/env-1/mcp%3Aproj-1/art-42 now.")).toBe(
    "Open now.",
  );

  const streaming = extractStableClauses("See t3-artifact:", false);
  expect(streaming.clauses).toEqual([]);
  expect(streaming.remainder).toContain("t3-artifact:");
});

it.effect(
  "project_artifact publish returns a hosted https link when scope.client.hostedAppUrl is set",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env-t353-hosted");
      const projectId = ProjectId.make("mcp:proj-t353-hosted");
      const threadId = ThreadId.make("thread-t353-hosted");

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        const toolkit = yield* ProjectHubToolkit;
        yield* hub.enable({
          projectId,
          goal: "Verify hosted artifact link for external MCP clients",
          createCoordinatorThread: false,
        });

        const [res] = yield* toolkit
          .handle("project_artifact", {
            action: "publish",
            projectId,
            slug: "hosted-link-test",
            title: "Hosted Report",
            kind: "markdown",
            content: "# Hello",
          })
          .pipe(Stream.unwrap, Stream.runCollect);

        expect(res?.isFailure).toBe(false);
        const payload = res!.result as {
          readonly artifact: { readonly id: string };
          readonly link: string;
        };
        expect(payload.link).toBe(
          `https://app.b3hub.dev/project-hub/${encodeURIComponent(environmentId)}/${encodeURIComponent(projectId)}?tab=artifacts&artifact=${encodeURIComponent(payload.artifact.id)}`,
        );
      }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...makeScope(environmentId, threadId),
          thread: undefined,
          client: {
            sessionId: "sess-hosted",
            label: "Claude connector",
            access: "full-access",
            linked: false,
            hostedAppUrl: "https://app.b3hub.dev",
          },
        } satisfies McpInvocationContext.McpInvocationScope),
        Effect.provide(makeTestLayer(projectId, threadId, "hosted-link")),
      );
    }),
);
