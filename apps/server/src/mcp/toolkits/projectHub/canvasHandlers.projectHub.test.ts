import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { parseArtifactLinkHref } from "@t3tools/shared/artifactLinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as NodeOS from "node:os";

import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectCanvasService from "../../../projectHub/ProjectCanvasService.ts";
import * as ProjectHubLayer from "../../../projectHub/ProjectHubLayer.ts";
import * as ProjectHubService from "../../../projectHub/ProjectHubService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import * as ProjectHubHandlers from "./handlers.ts";
import { ProjectHubToolkit } from "./tools.ts";

const testServerConfig = ServerConfig.layerTest(NodeOS.tmpdir(), {
  prefix: "t3-hub-canvas-mcp-config-",
});
const projectHubHandlersLayer = McpToolAccess.HandlersLayer.layer(ProjectHubHandlers.layer).pipe(
  Layer.provide(testServerConfig),
);

const makeTestLayer = (
  projectId: ProjectId,
  threadId: ThreadId,
  suffix: string,
  shellOverrides?: Partial<OrchestrationV2ThreadShell>,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rootDir = yield* fs.makeTempDirectoryScoped({
        prefix: `t3-hub-canvas-mcp-${suffix}-`,
      });
      const mockShell: OrchestrationV2ThreadShell = {
        ...McpToolAccessTestkit.liveThreadShell(threadId),
        projectId,
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        title: "Canvas Worker",
        ...shellOverrides,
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
      providerSessionId: "sess-canvas",
      providerInstanceId: ProviderInstanceId.make("antigravity"),
    },
    client: undefined,
  }) satisfies McpInvocationContext.McpInvocationScope;

const decodeCanvasSuccess = Schema.decodeUnknownSync(
  ProjectHubToolkit.tools.project_canvas.successSchema,
);
const decodeCanvasFailure = Schema.decodeUnknownSync(OrchestratorMcpFailure);

it.effect(
  "project_canvas supports create, inspect, patch, layout, diff, and resolve_proposal end-to-end",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env-canvas-mcp");
      const projectId = ProjectId.make("mcp:proj-canvas-1");
      const threadId = ThreadId.make("thread-canvas-1");

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        const canvas = yield* ProjectCanvasService.ProjectCanvasService;
        const toolkit = yield* ProjectHubToolkit;
        yield* hub.enable({
          projectId,
          goal: "Canvas MCP end-to-end",
          createCoordinatorThread: false,
        });

        const call = (input: Parameters<typeof toolkit.handle<"project_canvas">>[1]) =>
          toolkit.handle("project_canvas", input).pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((items) => Array.from(items)[0]!),
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              makeScope(environmentId, threadId),
            ),
          );

        // 1. Create starter DAG canvas
        const created = yield* call({
          action: "create",
          slug: "verify-dag",
          title: "Verify DAG",
          template: "dag",
        });
        expect(created.isFailure).toBe(false);
        const createdResult = decodeCanvasSuccess(created.result);
        expect(createdResult.artifact?.kind).toBe("canvas");
        expect(createdResult.version?.version).toBe(1);
        expect(createdResult.link).toBeTruthy();
        const linkMatch = /\]\(([^)]+)\)/.exec(createdResult.link ?? "");
        expect(parseArtifactLinkHref(linkMatch?.[1] ?? "")?.artifactId).toBe(
          createdResult.artifact?.id,
        );

        // 2. Patch with a new node + proposal
        const patched = yield* call({
          action: "patch",
          artifactIdOrSlug: "verify-dag",
          expectedVersion: 1,
          changeNote: "Add proposed cache stage",
          ops: [
            {
              op: "upsert_node",
              id: "node-cache",
              title: "DOI Cache",
              frameId: "frame-router",
              proposal: {
                proposalId: "prop-cache-1",
                state: "draft",
                action: "add",
                rationale: "Cache DOI metadata",
                authorLabel: "Ben",
                authorKind: "user",
                createdAt: "2026-12-29T16:00:00.000Z",
              },
            },
          ],
        });
        expect(patched.isFailure).toBe(false);
        const patchedResult = decodeCanvasSuccess(patched.result);
        expect(patchedResult.version?.version).toBe(2);
        expect(patchedResult.createdIds).toContain("node-cache");

        // 3. Submit proposal (human side), then resolve via MCP
        yield* canvas.submitProposals({
          projectId,
          artifactIdOrSlug: "verify-dag",
        });

        const inspected = yield* call({
          action: "inspect",
          artifactIdOrSlug: "verify-dag",
          onlyActionable: true,
        });
        expect(inspected.isFailure).toBe(false);
        const inspectedResult = decodeCanvasSuccess(inspected.result);
        expect(inspectedResult.inspection?.proposals).toHaveLength(1);
        expect(inspectedResult.inspection?.proposals[0]?.state).toBe("submitted");

        const resolved = yield* call({
          action: "resolve_proposal",
          artifactIdOrSlug: "verify-dag",
          proposalId: "prop-cache-1",
          decision: "accept",
          replyBody: "Accepted and wired cache.",
        });
        expect(resolved.isFailure).toBe(false);
        const resolvedResult = decodeCanvasSuccess(resolved.result);
        expect(resolvedResult.resolvedAnchorId).toBeTruthy();
        expect(resolvedResult.version?.version).toBe(4);

        // 4. Diff v1 -> v4
        const diffed = yield* call({
          action: "diff",
          artifactIdOrSlug: "verify-dag",
          fromVersion: 1,
          toVersion: 4,
        });
        expect(diffed.isFailure).toBe(false);
        const diffedResult = decodeCanvasSuccess(diffed.result);
        expect(diffedResult.diff?.counts.added).toBe(1);

        // 5. Layout
        const laidOut = yield* call({
          action: "layout",
          artifactIdOrSlug: "verify-dag",
          algorithm: "dag_tb",
        });
        expect(laidOut.isFailure).toBe(false);
        const laidOutResult = decodeCanvasSuccess(laidOut.result);
        expect(laidOutResult.version?.version).toBe(5);
      }).pipe(Effect.provide(makeTestLayer(projectId, threadId, "e2e")));
    }),
);

it.effect("project_canvas returns clear guidance when required parameters are missing", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("env-canvas-err");
    const projectId = ProjectId.make("mcp:proj-canvas-err");
    const threadId = ThreadId.make("thread-canvas-err");

    yield* Effect.gen(function* () {
      const hub = yield* ProjectHubService.ProjectHubService;
      const toolkit = yield* ProjectHubToolkit;
      yield* hub.enable({
        projectId,
        goal: "Canvas MCP validation errors",
        createCoordinatorThread: false,
      });

      const [missingOps] = yield* toolkit
        .handle("project_canvas", {
          action: "patch",
          artifactIdOrSlug: "any-board",
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((items) => Array.from(items)),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            makeScope(environmentId, threadId),
          ),
        );
      expect(missingOps?.isFailure).toBe(true);
      const missingOpsFailure = decodeCanvasFailure(missingOps?.result);
      expect(missingOpsFailure.code).toBe("invalid_request");
      expect(missingOpsFailure.message).toContain("ops");

      // Invalid canonical CanvasOp shape is rejected cleanly with invalid_request.
      const [invalidOp] = yield* toolkit
        .handle("project_canvas", {
          action: "patch",
          artifactIdOrSlug: "any-board",
          ops: [{ op: "upsert_node" }],
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((items) => Array.from(items)),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            makeScope(environmentId, threadId),
          ),
        );
      expect(invalidOp?.isFailure).toBe(true);
      const invalidOpFailure = decodeCanvasFailure(invalidOp?.result);
      expect(invalidOpFailure.code).toBe("invalid_request");
      expect(invalidOpFailure.message).toContain("ops");
    }).pipe(Effect.provide(makeTestLayer(projectId, threadId, "err")));
  }),
);

it.effect("project_canvas fits within deferred-proxy tool_search schema budget", () =>
  Effect.gen(function* () {
    const canvasTool = ProjectHubToolkit.tools.project_canvas;
    const inputSchema = Schema.toJsonSchemaDocument(canvasTool.parametersSchema).schema;
    const exposure = McpToolExposure.make(
      () => [
        {
          name: canvasTool.name,
          description: canvasTool.description ?? "",
          inputSchema,
        },
      ],
      () => Effect.void,
    );
    const result = yield* exposure.search("sess-proxy", "canvas", { mode: "deferred-proxy" });
    expect(result.tools[0]?.name).toBe("project_canvas");
    expect(result.tools[0]?.inputSchema).toBeDefined();
    expect(Buffer.byteLength(JSON.stringify({ tools: result.tools }), "utf8")).toBeLessThanOrEqual(
      8_000,
    );
  }),
);

it.effect(
  "project_canvas create fails closed when slug already exists instead of overwriting",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env-canvas-dup");
      const projectId = ProjectId.make("mcp:proj-canvas-dup");
      const threadId = ThreadId.make("thread-canvas-dup");

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        const toolkit = yield* ProjectHubToolkit;
        yield* hub.enable({
          projectId,
          goal: "Create-only slug collision test",
          createCoordinatorThread: false,
        });

        yield* hub.publishArtifact({
          projectId,
          slug: "existing-spec",
          title: "Existing Markdown Spec",
          kind: "markdown",
          content: "# Do not overwrite",
        });

        const [res] = yield* toolkit
          .handle("project_canvas", {
            action: "create",
            slug: "existing-spec",
            title: "Accidental Canvas",
            template: "blank",
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((items) => Array.from(items)),
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              makeScope(environmentId, threadId),
            ),
          );

        expect(res?.isFailure).toBe(true);
        const failure = decodeCanvasFailure(res?.result);
        expect(failure.code).toBe("invalid_request");
        expect(failure.message).toContain("already exists");

        const preserved = yield* hub.artifacts.read(projectId, "existing-spec");
        expect(preserved.artifact.kind).toBe("markdown");
        expect(preserved.content).toBe("# Do not overwrite");
      }).pipe(Effect.provide(makeTestLayer(projectId, threadId, "dup")));
    }),
);
