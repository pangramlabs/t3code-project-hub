// oxlint-disable effecttsgo/node-builtin-import -- mkfifo and O_NONBLOCK assertions test POSIX nonblocking open behavior.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import type * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Upload from "../../../assets/AttachmentUpload.ts";
import {
  attachmentFileExtension,
  createPendingAttachmentId,
  resolveAttachmentPathById,
} from "../../../attachmentStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as RuntimeLayer from "../../../orchestration-v2/runtimeLayer.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ProjectEnrichmentService from "../../../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../../../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../../../project/T3ProjectFileLoader.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import * as ProjectHandlers from "../project/handlers.ts";
import { ProjectToolkit } from "../project/tools.ts";
import * as ProjectArtifactService from "../../../projectHub/ProjectArtifactService.ts";
import { MAX_ARTIFACT_BYTES } from "../../../projectHub/ProjectArtifactService.ts";
import * as ProjectHubConfigService from "../../../projectHub/ProjectHubConfigService.ts";
import * as ProjectHubDb from "../../../projectHub/ProjectHubDb.ts";
import { ProjectHubStorageError } from "../../../projectHub/ProjectHubErrors.ts";
import * as ProjectHubLayer from "../../../projectHub/ProjectHubLayer.ts";
import * as ProjectHubService from "../../../projectHub/ProjectHubService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as ProjectHubHandlers from "./handlers.ts";
import { ProjectHubToolkit } from "./tools.ts";

const isFailure = Schema.is(OrchestratorMcpFailure);

const ENV = EnvironmentId.make("env-hub-access");
const projA = ProjectId.make("proj-access-a");
const projB = ProjectId.make("proj-access-b");
const projC = ProjectId.make("proj-access-c");
const projNoHub = ProjectId.make("proj-access-no-hub");
const knownProjects = new Set<string>([projA, projB, projC, projNoHub]);

const coordA = ThreadId.make("thread:access-coord-a");
const coordAAuto = ThreadId.make("thread:access-coord-a-auto");
const coordAPlan = ThreadId.make("thread:access-coord-a-plan");
const workerA = ThreadId.make("thread:access-worker-a");

const shell = (
  id: ThreadId,
  modes: Partial<Pick<OrchestrationV2ThreadShell, "runtimeMode" | "interactionMode">> = {},
): OrchestrationV2ThreadShell => ({
  ...McpToolAccessTestkit.liveThreadShell(id, modes),
  projectId: projA,
  providerInstanceId: ProviderInstanceId.make("antigravity"),
  title: id,
});

const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
  [coordA, shell(coordA)],
  [coordAAuto, shell(coordAAuto, { runtimeMode: "auto", interactionMode: "default" })],
  [coordAPlan, shell(coordAPlan, { runtimeMode: "full-access", interactionMode: "plan" })],
  [workerA, shell(workerA)],
]);

const threadScope = (
  threadId: ThreadId,
  extra: Partial<McpInvocationContext.McpInvocationScope> = {},
): McpInvocationContext.McpInvocationScope => ({
  environmentId: ENV,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1_700_000_000_000,
  requestNamespace: `access:${threadId}`,
  projectHubEnabled: true,
  thread: {
    threadId,
    providerSessionId: `sess:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("antigravity"),
  },
  client: undefined,
  ...extra,
});

/** An outside MCP client such as a claude.ai connector, approved at `access`. */
const clientScope = (
  access: AuthMcpClientAccess,
  sessionSuffix: string = access,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: ENV,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1_700_000_000_000,
  requestNamespace: `access:client:${sessionSuffix}`,
  projectHubEnabled: true,
  thread: undefined,
  client: { sessionId: `oauth-${sessionSuffix}`, label: "Cloud agent", access, linked: false },
});

const fullClient = clientScope("full-access");
const otherFullClient = clientScope("full-access", "full-access-other");

const launched: Array<ProjectId> = [];
const launchedCoordinator = ThreadId.make("thread:access-launched-coordinator");

const makeEnv = (
  rootDir: string,
  options?: {
    readonly handlersFs?: FileSystem.FileSystem;
    readonly extraShells?: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
    readonly resolveShell?: (id: ThreadId) => OrchestrationV2ThreadShell | null;
    readonly forwardingLayer?: Layer.Layer<PeerForwarding.PeerForwarding>;
  },
) => {
  const projectServiceMock = Layer.mock(ProjectService.ProjectService)({
    getById: (id) =>
      Effect.succeed(
        knownProjects.has(id)
          ? Option.some({
              id,
              title: `Project ${id}`,
              workspaceRoot: `/repos/${id}`,
              deletedAt: null,
              defaultModelSelection: {
                instanceId: ProviderInstanceId.make("antigravity"),
                model: "gemini-4-neon",
              },
            } as never)
          : Option.none(),
      ),
    listShells: () => Effect.succeed([] as never),
  });
  const threadLaunchMock = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
    launch: (input) => {
      launched.push(input.projectId);
      return Effect.succeed({
        threadId: launchedCoordinator,
        projectId: input.projectId,
        modelSelection: input.modelSelection,
        runId: null,
        status: null,
      } as never);
    },
  });
  const shellLookup =
    options?.extraShells === undefined ? shells : new Map([...shells, ...options.extraShells]);
  const baseHandlersLayer =
    options?.handlersFs === undefined
      ? McpToolAccess.HandlersLayer.layer(ProjectHubHandlers.layer)
      : McpToolAccess.HandlersLayer.layer(ProjectHubHandlers.layer).pipe(
          Layer.provide(Layer.succeed(FileSystem.FileSystem, options.handlersFs)),
        );
  const handlersLayer =
    options?.forwardingLayer === undefined
      ? baseHandlersLayer
      : baseHandlersLayer.pipe(Layer.provide(options.forwardingLayer));
  return handlersLayer.pipe(
    Layer.provideMerge(
      ProjectHubLayer.layerTest(rootDir).pipe(
        Layer.provide(Layer.mergeAll(projectServiceMock, threadLaunchMock)),
      ),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        projectServiceMock,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.succeed(
              options?.resolveShell !== undefined
                ? options.resolveShell(id)
                : (options?.extraShells?.get(id) ?? shellLookup.get(id) ?? null),
            ),
        }),
        ServerConfig.layerTest(rootDir, { prefix: "t3-hub-access-config-" }),
        NodeCrypto.layer,
      ),
    ),
  );
};

const call = (
  scope: McpInvocationContext.McpInvocationScope,
  tool: "project_hub" | "project_memory" | "project_artifact" | "project_board",
  params: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const toolkit = yield* ProjectHubToolkit;
    return yield* toolkit.handle(tool, params as never).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((chunk) => chunk[0]!),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    );
  });

const ok = <A>(result: { readonly isFailure: boolean; readonly result: unknown }): A => {
  expect(result.isFailure, JSON.stringify(result.result)).toBe(false);
  return result.result as A;
};

const denied = (
  result: { readonly isFailure: boolean; readonly result: unknown },
  code: string,
  messagePart?: string,
) => {
  expect(result.isFailure, JSON.stringify(result.result)).toBe(true);
  expect(isFailure(result.result), JSON.stringify(result.result)).toBe(true);
  if (!isFailure(result.result)) return;
  expect(result.result.code).toBe(code);
  if (messagePart !== undefined) expect(result.result.message).toContain(messagePart);
};

/** Stores bytes the way a finished `t3_attachment_prepare_upload` upload does, bound to `ownerScope`. */
const storeUpload = (
  ownerScope: McpInvocationContext.McpInvocationScope,
  name: string,
  bytes: Uint8Array,
) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const nowMs = yield* Clock.currentTimeMillis;
    const extension = attachmentFileExtension(name);
    const attachmentId = createPendingAttachmentId(extension);
    yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
    yield* fs.writeFile(path.join(config.attachmentsDir, `${attachmentId}${extension}`), bytes);
    Upload.recordPendingUploadOwner({
      attachmentsDir: config.attachmentsDir,
      attachmentId,
      owner: McpInvocationContext.pendingUploadOwner(ownerScope),
      nowMs,
    });
    return attachmentId;
  });

it.effect(
  "an MCP client creates, reads and configures a Hub; a Coordinator reaches the Hub it bootstrapped; workers and narrowed callers stay out",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-access-" });

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          yield* hub.enable({ projectId: projA, goal: "Alpha", createCoordinatorThread: false });
          yield* hub.updateConfig({ projectId: projA, coordinatorThreadId: coordA });

          // The directory is readable by anyone.
          for (const scope of [fullClient, clientScope("read-only"), threadScope(workerA)]) {
            ok(yield* call(scope, "project_hub", { action: "list_hubs" }));
          }

          // A large handoff document arrives as an upload and lands byte for byte.
          const handoff = `# Handoff\n${"Decisions and context. ".repeat(12_000)}\nEnd — ünïcødé.\n`;
          const handoffId = yield* storeUpload(
            fullClient,
            "handoff.md",
            new TextEncoder().encode(handoff),
          );

          // A narrowed client cannot create a Hub: its Coordinator runs at full access.
          denied(
            yield* call(clientScope("auto"), "project_hub", {
              action: "bootstrap_project",
              projectId: projC,
            }),
            "capability_denied",
            "full-access",
          );

          const bootstrap = ok<{
            readonly bootstrap: {
              readonly config: {
                readonly coordinatorThreadId: string | null;
                readonly allowCrossProjectMessages: boolean;
              };
              readonly publishedArtifacts: ReadonlyArray<{ readonly slug: string }>;
              readonly handoffEvent: { readonly kind: string } | null;
              readonly channels?: ReadonlyArray<{ readonly name: string }>;
            };
          }>(
            yield* call(fullClient, "project_hub", {
              action: "bootstrap_project",
              projectId: projC,
              goal: "Gamma",
              channels: ["friction"],
              artifacts: [{ slug: "handoff", title: "Handoff", attachmentId: handoffId }],
              createCoordinatorThread: false,
              handoffPrompt: "Read the handoff artifact and plan the first week.",
            }),
          ).bootstrap;
          expect(bootstrap.config.coordinatorThreadId).toBeNull();
          expect(bootstrap.config.allowCrossProjectMessages).toBe(true);
          expect(bootstrap.publishedArtifacts.map((a) => a.slug)).toEqual(["handoff"]);
          // The client is the user, not another project: its handoff is a plain wake.
          expect(bootstrap.handoffEvent?.kind).toBe("manual_wake");
          expect(bootstrap.channels?.map((c) => c.name)).toEqual(
            expect.arrayContaining(["general", "tasks", "friction"]),
          );
          expect(launched).toEqual([]);

          // The client reads back what it seeded before anything runs.
          const read = ok<{ readonly content: { readonly content: string } }>(
            yield* call(fullClient, "project_artifact", {
              action: "read",
              projectId: projC,
              artifactIdOrSlug: "handoff",
            }),
          );
          expect(read.content.content).toBe(handoff);
          const status = ok<{ readonly pendingInboxCount: number }>(
            yield* call(fullClient, "project_hub", { action: "status", projectId: projC }),
          );
          expect(status.pendingInboxCount).toBe(1);

          // It configures the Hub, then starts the Coordinator.
          ok(
            yield* call(fullClient, "project_hub", {
              action: "update_config",
              projectId: projC,
              nightlyDreamTime: "04:30",
            }),
          );
          ok(
            yield* call(fullClient, "project_hub", {
              action: "schedule_timer",
              projectId: projC,
              title: "Check in",
              promptHint: "Review progress",
              schedule: { type: "once", runAt: "2099-01-01T00:00:00.000Z" },
            }),
          );
          const started = ok<{ readonly config: { readonly coordinatorThreadId: string | null } }>(
            yield* call(fullClient, "project_hub", {
              action: "start_coordinator",
              projectId: projC,
            }),
          );
          expect(started.config.coordinatorThreadId).toBe(launchedCoordinator);
          ok(
            yield* call(fullClient, "project_hub", {
              action: "start_coordinator",
              projectId: projC,
            }),
          );
          expect(launched).toEqual([projC]);

          // A narrowed or read-only client reads but cannot change the Hub's schedule.
          ok(
            yield* call(clientScope("auto"), "project_hub", {
              action: "list_timers",
              projectId: projC,
            }),
          );
          denied(
            yield* call(clientScope("auto"), "project_hub", {
              action: "trigger_dream",
              projectId: projC,
            }),
            "capability_denied",
          );
          denied(
            yield* call(clientScope("read-only"), "project_hub", {
              action: "update_config",
              projectId: projC,
              nightlyDreamTime: "05:00",
            }),
            "capability_denied",
          );

          // Re-bootstrapping an existing Hub stays refused, and says what to use instead.
          denied(
            yield* call(fullClient, "project_hub", {
              action: "bootstrap_project",
              projectId: projC,
            }),
            "invalid_request",
            "update_config",
          );

          // A Coordinator bootstraps another project and can then read and configure it.
          ok(
            yield* call(threadScope(coordA), "project_hub", {
              action: "bootstrap_project",
              projectId: projB,
              goal: "Beta",
              createCoordinatorThread: false,
            }),
          );
          for (const [tool, params] of [
            ["project_hub", { action: "status" }],
            ["project_hub", { action: "list_timers" }],
            ["project_hub", { action: "update_config", dreamConfig: { enabled: false } }],
            ["project_memory", { action: "read" }],
            ["project_memory", { action: "append", relPath: "MEMORY.md", text: "Seeded." }],
            ["project_artifact", { action: "list" }],
            ["project_board", { action: "channels" }],
          ] as const) {
            ok(yield* call(threadScope(coordA), tool, { ...params, projectId: projB }));
          }
          expect((yield* hub.getConfig(projB))?.dreamConfig.enabled).toBe(false);
          // Board changes there go through its Coordinator.
          denied(
            yield* call(threadScope(coordA), "project_board", {
              action: "post",
              projectId: projB,
              body: "Hello",
            }),
            "capability_denied",
            "message_project",
          );

          // A Coordinator below full access, and any worker, keep to their own Hub.
          yield* hub.updateConfig({ projectId: projA, coordinatorThreadId: coordAAuto });
          denied(
            yield* call(threadScope(coordAAuto), "project_hub", {
              action: "status",
              projectId: projB,
            }),
            "capability_denied",
            "full-access",
          );
          yield* hub.updateConfig({ projectId: projA, coordinatorThreadId: coordA });
          denied(
            yield* call(threadScope(workerA), "project_memory", {
              action: "read",
              projectId: projB,
            }),
            "capability_denied",
            "Ask your Coordinator",
          );
          denied(
            yield* call(threadScope(workerA), "project_hub", {
              action: "schedule_timer",
              title: "Nope",
              promptHint: "Nope",
              schedule: { type: "once", runAt: "2099-01-01T00:00:00.000Z" },
            }),
            "capability_denied",
            "@coordinator",
          );

          // A project with no Hub says how to get one; an unknown one points at linked environments.
          denied(
            yield* call(fullClient, "project_hub", { action: "status", projectId: projNoHub }),
            "invalid_request",
            "bootstrap_project",
          );
          denied(
            yield* call(fullClient, "project_hub", {
              action: "status",
              projectId: ProjectId.make("proj-elsewhere"),
            }),
            "invalid_request",
            "environmentId",
          );
        }).pipe(Effect.provide(makeEnv(rootDir)));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "artifact content restricts sourcePath to a local full-access Coordinator, preserves UTF-8 BOM, enforces upload ownership/consumption, and rejects growing files",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-artifact-files-" });
        const localFile = path.join(rootDir, "spec.md");
        const bomBytes = new Uint8Array([
          0xef,
          0xbb,
          0xbf,
          ...new TextEncoder().encode("# Spec from disk\n"),
        ]);
        yield* fs.writeFile(localFile, bomBytes);

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          yield* hub.enable({ projectId: projA, goal: "Alpha", createCoordinatorThread: false });
          yield* hub.updateConfig({ projectId: projA, coordinatorThreadId: coordA });
          const publish = (scope: McpInvocationContext.McpInvocationScope, extra: object) =>
            call(scope, "project_artifact", {
              action: "publish",
              projectId: projA,
              slug: "doc",
              title: "Doc",
              kind: "markdown",
              ...extra,
            });

          // Full-access local Coordinator can pass sourcePath, and UTF-8 BOM is preserved byte-for-byte.
          const fromDisk = ok<{
            readonly artifact: { readonly id: string };
            readonly version: { readonly byteSize: number; readonly sha256: string };
            readonly link: string;
          }>(yield* publish(threadScope(coordA), { sourcePath: localFile }));
          const expectedBomSha256 = Array.from(
            new Uint8Array(yield* Effect.promise(() => crypto.subtle.digest("SHA-256", bomBytes))),
            (b) => b.toString(16).padStart(2, "0"),
          ).join("");
          expect(fromDisk.version.byteSize).toBe(bomBytes.byteLength);
          expect(fromDisk.version.sha256).toBe(expectedBomSha256);
          expect(fromDisk.link).toContain("t3-artifact://v1/");
          const readFromDisk = yield* hub.artifacts.read(projA, fromDisk.artifact.id);
          expect(readFromDisk.content).toBe("# Spec from disk\n");

          // Workers, narrowed Coordinators, policy-capped Coordinators, and outside clients cannot use sourcePath.
          denied(
            yield* publish(threadScope(workerA), { sourcePath: localFile }),
            "capability_denied",
            "Coordinator",
          );
          yield* hub.updateConfig({ projectId: projA, coordinatorThreadId: coordAAuto });
          denied(
            yield* publish(threadScope(coordAAuto), { sourcePath: localFile }),
            "capability_denied",
            "full-access",
          );
          yield* hub.updateConfig({ projectId: projA, coordinatorThreadId: coordAPlan });
          denied(
            yield* publish(threadScope(coordAPlan), { sourcePath: localFile }),
            "capability_denied",
            "full-access",
          );
          yield* hub.updateConfig({ projectId: projA, coordinatorThreadId: coordA });
          denied(
            yield* publish(threadScope(coordA, { runtimeModeCeiling: "auto" }), {
              sourcePath: localFile,
            }),
            "capability_denied",
            "full-access",
          );
          denied(
            yield* publish(fullClient, { sourcePath: localFile }),
            "capability_denied",
            "attachmentId",
          );
          denied(
            yield* publish(threadScope(coordA), { sourcePath: "relative/spec.md" }),
            "invalid_request",
            "absolute",
          );
          denied(
            yield* publish(threadScope(coordA), { sourcePath: rootDir }),
            "invalid_request",
            "not a file",
          );
          denied(
            yield* publish(fullClient, { content: "# Inline", attachmentId: "pending-x" }),
            "invalid_request",
            "exactly one",
          );
          denied(yield* publish(fullClient, {}), "invalid_request", "exactly one");
          denied(
            yield* publish(fullClient, {
              attachmentId: createPendingAttachmentId(".md"),
            }),
            "invalid_request",
            "t3_attachment_prepare_upload",
          );

          const binaryId = yield* storeUpload(
            fullClient,
            "logo.png",
            new Uint8Array([0x89, 0x50, 0xff, 0xfe]),
          );
          denied(
            yield* publish(fullClient, { attachmentId: binaryId }),
            "invalid_request",
            "UTF-8",
          );
          const hugeId = yield* storeUpload(
            fullClient,
            "huge.md",
            new Uint8Array(MAX_ARTIFACT_BYTES + 1).fill(0x61),
          );
          denied(
            yield* publish(fullClient, { attachmentId: hugeId }),
            "invalid_request",
            `${MAX_ARTIFACT_BYTES}`,
          );

          // Pending upload ownership: another caller fails with capability_denied (not invalid_request).
          const uploadId = yield* storeUpload(fullClient, "notes.md", bomBytes);
          denied(
            yield* publish(otherFullClient, { attachmentId: uploadId }),
            "capability_denied",
            "owned by this caller",
          );
          denied(
            yield* publish(threadScope(coordA), { attachmentId: uploadId }),
            "capability_denied",
            "owned by this caller",
          );

          // Owner succeeds with BOM preserved, and the pending upload is consumed so replay fails.
          const fromUpload = ok<{
            readonly version: { readonly byteSize: number; readonly sha256: string };
          }>(yield* publish(fullClient, { attachmentId: uploadId }));
          expect(fromUpload.version.byteSize).toBe(bomBytes.byteLength);
          expect(fromUpload.version.sha256).toBe(expectedBomSha256);
          denied(
            yield* publish(fullClient, { attachmentId: uploadId }),
            "invalid_request",
            "owned by this caller",
          );
        }).pipe(Effect.provide(makeEnv(rootDir)));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "nonblocking bounded fd read rejects files growing beyond MAX_ARTIFACT_BYTES after fstat and rejects POSIX FIFOs without hanging",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-nonblock-fd-" });

        // 1. Single-descriptor bounded read stops at MAX_ARTIFACT_BYTES + 1, passes O_NONBLOCK, and closes in finally.
        let closed = false;
        let receivedFlags = 0;
        let emitted = 0;
        const growingResult = yield* ProjectHubHandlers.readBoundedFile(
          path.join(rootDir, "growing.md"),
          "publish",
          "'growing.md'",
          async (_filePath, flags) => {
            receivedFlags = flags;
            return {
              stat: async () => ({ isFile: () => true, size: 5 }),
              read: async (buffer: Uint8Array, offset: number, length: number) => {
                if (emitted > MAX_ARTIFACT_BYTES) return { bytesRead: 0, buffer };
                buffer.fill(0x61, offset, offset + length);
                emitted += length;
                return { bytesRead: length, buffer };
              },
              close: async () => {
                closed = true;
              },
            } as unknown as NodeFSP.FileHandle;
          },
        );
        expect(growingResult.ok).toBe(false);
        if (!growingResult.ok) {
          expect(growingResult.missing).toBe(false);
          expect(growingResult.error.code).toBe("invalid_request");
          expect(growingResult.error.message).toContain(`${MAX_ARTIFACT_BYTES}`);
        }
        expect(closed).toBe(true);
        if (NodeFS.constants.O_NONBLOCK !== undefined) {
          expect(receivedFlags & NodeFS.constants.O_NONBLOCK).toBe(NodeFS.constants.O_NONBLOCK);
        }

        // 2. Real POSIX FIFO (named pipe) with no writer is rejected immediately instead of blocking.
        if (NodeFS.constants.O_NONBLOCK !== undefined) {
          const fifoPath = path.join(rootDir, "hang.fifo");
          NodeChildProcess.execFileSync("mkfifo", [fifoPath]);
          yield* Effect.gen(function* () {
            const hub = yield* ProjectHubService.ProjectHubService;
            yield* hub.enable({ projectId: projA, goal: "Alpha", createCoordinatorThread: false });
            yield* hub.updateConfig({ projectId: projA, coordinatorThreadId: coordA });
            denied(
              yield* call(threadScope(coordA), "project_artifact", {
                action: "publish",
                projectId: projA,
                slug: "fifo",
                title: "FIFO",
                kind: "markdown",
                sourcePath: fifoPath,
              }),
              "invalid_request",
              "not a file",
            );
          }).pipe(Effect.provide(makeEnv(rootDir)));
        }
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "bootstrap_project replays committed dedupeKey receipts after uploads are consumed or source files are deleted, while still enforcing authorization first",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-bootstrap-replay-" });
        const sourceFile = path.join(rootDir, "handoff.md");
        yield* fs.writeFileString(sourceFile, "# Coordinator Handoff\n");

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          yield* hub.enable({ projectId: projA, goal: "Alpha", createCoordinatorThread: false });
          yield* hub.updateConfig({ projectId: projA, coordinatorThreadId: coordA });

          // 1. Client bootstraps projC with attachmentId + dedupeKey; upload is consumed on commit.
          const uploadId = yield* storeUpload(
            fullClient,
            "handoff.md",
            new TextEncoder().encode("# Client Handoff\n"),
          );
          const first = ok<{
            readonly bootstrap: { readonly config: { readonly projectId: string } };
          }>(
            yield* call(fullClient, "project_hub", {
              action: "bootstrap_project",
              projectId: projC,
              goal: "Gamma",
              dedupeKey: "replay-client-1",
              createCoordinatorThread: false,
              artifacts: [{ slug: "handoff", title: "Handoff", attachmentId: uploadId }],
            }),
          );
          expect(first.bootstrap.config.projectId).toBe(projC);

          // Retry with the same dedupeKey succeeds even though uploadId is already consumed/gone.
          const replayed = ok<{
            readonly bootstrap: { readonly config: { readonly projectId: string } };
          }>(
            yield* call(fullClient, "project_hub", {
              action: "bootstrap_project",
              projectId: projC,
              goal: "Gamma",
              dedupeKey: "replay-client-1",
              createCoordinatorThread: false,
              artifacts: [{ slug: "handoff", title: "Handoff", attachmentId: uploadId }],
            }),
          );
          expect(replayed.bootstrap.config.projectId).toBe(projC);

          // Unauthorized callers are still denied before any receipt lookup.
          denied(
            yield* call(clientScope("auto"), "project_hub", {
              action: "bootstrap_project",
              projectId: projC,
              dedupeKey: "replay-client-1",
            }),
            "capability_denied",
          );
          denied(
            yield* call(threadScope(workerA), "project_hub", {
              action: "bootstrap_project",
              projectId: projC,
              dedupeKey: "replay-client-1",
            }),
            "capability_denied",
          );

          // 2. Coordinator bootstraps projB with sourcePath + dedupeKey, then deletes local file.
          ok(
            yield* call(threadScope(coordA), "project_hub", {
              action: "bootstrap_project",
              projectId: projB,
              goal: "Beta",
              dedupeKey: "replay-coord-1",
              createCoordinatorThread: false,
              artifacts: [{ slug: "handoff", title: "Handoff", sourcePath: sourceFile }],
            }),
          );
          yield* fs.remove(sourceFile);
          const coordReplayed = ok<{
            readonly bootstrap: { readonly config: { readonly projectId: string } };
          }>(
            yield* call(threadScope(coordA), "project_hub", {
              action: "bootstrap_project",
              projectId: projB,
              goal: "Beta",
              dedupeKey: "replay-coord-1",
              createCoordinatorThread: false,
              artifacts: [{ slug: "handoff", title: "Handoff", sourcePath: sourceFile }],
            }),
          );
          expect(coordReplayed.bootstrap.config.projectId).toBe(projB);
        }).pipe(Effect.provide(makeEnv(rootDir)));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("legacy unbound peer links fail closed for privileged Hub control and bootstrap", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-legacy-peer-" });
      const legacyPeerScope: McpInvocationContext.McpInvocationScope = {
        environmentId: ENV,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1_700_000_000_000,
        requestNamespace: "access:legacy-peer",
        projectHubEnabled: true,
        thread: undefined,
        client: {
          sessionId: "legacy-peer-session",
          label: "Legacy Peer",
          access: "full-access",
          linked: true,
        },
      };

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        yield* hub.enable({ projectId: projA, goal: "Alpha", createCoordinatorThread: false });

        denied(
          yield* call(legacyPeerScope, "project_hub", {
            action: "update_config",
            projectId: projA,
            nightlyDreamTime: "04:00",
          }),
          "capability_denied",
          "verified environmentId",
        );
        denied(
          yield* call(legacyPeerScope, "project_hub", {
            action: "start_coordinator",
            projectId: projA,
          }),
          "capability_denied",
          "verified environmentId",
        );
        denied(
          yield* call(legacyPeerScope, "project_hub", {
            action: "bootstrap_project",
            projectId: projB,
            goal: "Beta",
          }),
          "capability_denied",
          "verified environmentId",
        );
      }).pipe(Effect.provide(makeEnv(rootDir)));
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "startCoordinator serializes against concurrent disable and adopts a launched thread after config-save failure",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-start-race-" });
        const launchStarted = yield* Deferred.make<void>();
        const releaseLaunch = yield* Deferred.make<void>();
        let launchCount = 0;
        let failNextUpdateExisting = false;

        const projectServiceMock = Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            Effect.succeed(
              knownProjects.has(id)
                ? Option.some({
                    id,
                    title: `Project ${id}`,
                    workspaceRoot: `/repos/${id}`,
                    deletedAt: null,
                    defaultModelSelection: {
                      instanceId: ProviderInstanceId.make("antigravity"),
                      model: "gemini-4-neon",
                    },
                  } as never)
                : Option.none(),
            ),
          listShells: () => Effect.succeed([] as never),
        });
        const controlledLaunchMock = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) =>
            Effect.gen(function* () {
              launchCount += 1;
              const num = launchCount;
              if (num === 1) {
                yield* Deferred.succeed(launchStarted, undefined);
                yield* Deferred.await(releaseLaunch);
              }
              return {
                threadId: ThreadId.make(`thread:coord-launch-${num}`),
                projectId: input.projectId,
                modelSelection: input.modelSelection,
                runId: null,
                status: null,
              } as never;
            }),
        });

        const baseHubLayer = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provide(Layer.mergeAll(projectServiceMock, controlledLaunchMock)),
        );
        const flakyConfigLayer = Layer.effect(
          ProjectHubConfigService.ProjectHubConfigService,
          Effect.gen(function* () {
            const real = yield* ProjectHubConfigService.ProjectHubConfigService;
            return ProjectHubConfigService.ProjectHubConfigService.of({
              ...real,
              updateExisting: (input) =>
                failNextUpdateExisting
                  ? Effect.suspend(() => {
                      failNextUpdateExisting = false;
                      return Effect.fail(
                        new ProjectHubStorageError({
                          operation: "config.updateExisting.simulated",
                          cause: new Error("transient sqlite busy"),
                        }),
                      );
                    })
                  : real.updateExisting(input),
            });
          }),
        );
        const overriddenConfigLayer = flakyConfigLayer.pipe(Layer.provide(baseHubLayer));
        const testLayer = Layer.fresh(ProjectHubService.layer).pipe(
          Layer.provide(
            Layer.mergeAll(
              baseHubLayer,
              overriddenConfigLayer,
              projectServiceMock,
              controlledLaunchMock,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          yield* hub.enable({ projectId: projA, goal: "Alpha", createCoordinatorThread: false });

          // 1. Concurrent disable while startCoordinator holds the project lock:
          // startCoordinator fails config-save once, disable wins the lock next, and a retry sees disabled.
          failNextUpdateExisting = true;
          const startFiber = yield* Effect.forkChild(
            hub.startCoordinator({ projectId: projA }).pipe(Effect.result),
          );
          yield* Deferred.await(launchStarted);
          const disableFiber = yield* Effect.forkChild(
            hub.updateConfig({ projectId: projA, enabled: false }),
          );
          yield* Deferred.succeed(releaseLaunch, undefined);

          const startOutcome = yield* Fiber.join(startFiber);
          expect(startOutcome._tag, JSON.stringify(startOutcome)).toBe("Failure");
          yield* Fiber.join(disableFiber);

          const afterDisable = yield* hub.getConfig(projA);
          expect(afterDisable?.enabled).toBe(false);
          expect(afterDisable?.coordinatorThreadId).toBeNull();

          // Calling startCoordinator while disabled fails with ProjectHubNotEnabledError and does NOT re-enable!
          const whileDisabled = yield* hub.startCoordinator({ projectId: projA }).pipe(Effect.flip);
          expect(whileDisabled._tag).toBe("ProjectHubNotEnabledError");
          expect((yield* hub.getConfig(projA))?.enabled).toBe(false);
          expect(launchCount).toBe(1);

          // 2. Re-enable without launching a second thread via enable(createCoordinatorThread: false):
          // pendingLaunchedCoordinators must be preserved until a Coordinator is actually assigned.
          yield* hub.enable({ projectId: projA, goal: "Alpha", createCoordinatorThread: false });
          expect((yield* hub.getConfig(projA))?.coordinatorThreadId).toBeNull();
          const recovered = yield* hub.startCoordinator({ projectId: projA });
          expect(recovered.coordinatorThreadId).toBe(ThreadId.make("thread:coord-launch-1"));
          expect(launchCount).toBe(1);
        }).pipe(Effect.provide(testLayer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "startCoordinator serializes against concurrent updateConfig(coordinatorModelSelection) and never clobbers a newer saved model",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-model-race-" });
        const launchStarted = yield* Deferred.make<void>();
        const releaseLaunch = yield* Deferred.make<void>();
        const initialModel = {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-neon",
        };
        const newerModel = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-5-5",
        };

        const projectServiceMock = Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            Effect.succeed(
              knownProjects.has(id)
                ? Option.some({
                    id,
                    title: `Project ${id}`,
                    workspaceRoot: `/repos/${id}`,
                    deletedAt: null,
                    defaultModelSelection: initialModel,
                  } as never)
                : Option.none(),
            ),
          listShells: () => Effect.succeed([] as never),
        });
        const controlledLaunchMock = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(launchStarted, undefined);
              yield* Deferred.await(releaseLaunch);
              return {
                threadId: ThreadId.make("thread:coord-model-race-1"),
                projectId: input.projectId,
                modelSelection: input.modelSelection,
                runId: null,
                status: null,
              } as never;
            }),
        });
        const testLayer = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provide(Layer.mergeAll(projectServiceMock, controlledLaunchMock)),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          yield* hub.enable({ projectId: projA, goal: "Alpha", createCoordinatorThread: false });

          const startFiber = yield* Effect.forkChild(hub.startCoordinator({ projectId: projA }));
          yield* Deferred.await(launchStarted);
          const updateFiber = yield* Effect.forkChild(
            hub.updateConfig({
              projectId: projA,
              coordinatorModelSelection: newerModel,
            }),
          );
          yield* Deferred.succeed(releaseLaunch, undefined);

          const started = yield* Fiber.join(startFiber);
          const updated = yield* Fiber.join(updateFiber);
          expect(started.coordinatorThreadId).toBe(ThreadId.make("thread:coord-model-race-1"));
          expect(updated.coordinatorModelSelection).toEqual(newerModel);
          expect((yield* hub.getConfig(projA))?.coordinatorModelSelection).toEqual(newerModel);
        }).pipe(Effect.provide(testLayer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "concurrent pending upload imports fail closed for the second caller and release the claim on commit failure",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-upload-claim-" });
        const publishEntered = yield* Deferred.make<void>();
        const releasePublish = yield* Deferred.make<void>();
        let gateFirstPublish = true;

        const baseEnv = makeEnv(rootDir);
        const gatedArtifactsLayer = Layer.effect(
          ProjectArtifactService.ProjectArtifactService,
          Effect.gen(function* () {
            const real = yield* ProjectArtifactService.ProjectArtifactService;
            return ProjectArtifactService.ProjectArtifactService.of({
              ...real,
              publish: (input) =>
                gateFirstPublish
                  ? Effect.gen(function* () {
                      gateFirstPublish = false;
                      yield* Deferred.succeed(publishEntered, undefined);
                      yield* Deferred.await(releasePublish);
                      return yield* new ProjectHubStorageError({
                        operation: "artifact.publish.simulated",
                        cause: new Error("simulated commit failure"),
                      });
                    })
                  : real.publish(input),
            });
          }),
        );
        const gatedHubLayer = Layer.fresh(ProjectHubService.layer).pipe(
          Layer.provide(Layer.mergeAll(baseEnv, gatedArtifactsLayer.pipe(Layer.provide(baseEnv)))),
        );
        const testEnv = McpToolAccess.HandlersLayer.layer(ProjectHubHandlers.layer).pipe(
          Layer.provideMerge(gatedHubLayer),
          Layer.provideMerge(baseEnv),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ServerConfig.ServerConfig;
          yield* hub.enable({ projectId: projA, goal: "Alpha", createCoordinatorThread: false });
          const uploadId = yield* storeUpload(
            fullClient,
            "concurrent.md",
            new TextEncoder().encode("# Concurrent Upload\n"),
          );

          const firstFiber = yield* Effect.forkChild(
            call(fullClient, "project_artifact", {
              action: "publish",
              projectId: projA,
              slug: "concurrent-1",
              title: "Concurrent 1",
              kind: "markdown",
              attachmentId: uploadId,
            }),
          );
          yield* Deferred.await(publishEntered);

          // Concurrent second import referencing the same upload fails closed immediately.
          denied(
            yield* call(fullClient, "project_artifact", {
              action: "publish",
              projectId: projA,
              slug: "concurrent-2",
              title: "Concurrent 2",
              kind: "markdown",
              attachmentId: uploadId,
            }),
            "invalid_request",
            "already being imported",
          );

          // First import fails before commit: claim is released and upload remains on disk for retry.
          yield* Deferred.succeed(releasePublish, undefined);
          denied(
            yield* Fiber.join(firstFiber),
            "orchestration_error",
            "artifact.publish.simulated",
          );
          expect(
            resolveAttachmentPathById({
              attachmentsDir: config.attachmentsDir,
              attachmentId: uploadId,
            }),
          ).not.toBeNull();

          // Owner retry now succeeds and consumes the upload.
          const retried = ok<{ readonly artifact: { readonly id: string } }>(
            yield* call(fullClient, "project_artifact", {
              action: "publish",
              projectId: projA,
              slug: "concurrent-1",
              title: "Concurrent 1",
              kind: "markdown",
              attachmentId: uploadId,
            }),
          );
          const retriedRead = yield* hub.artifacts.read(projA, retried.artifact.id);
          expect(retriedRead.content).toBe("# Concurrent Upload\n");
          expect(
            resolveAttachmentPathById({
              attachmentsDir: config.attachmentsDir,
              attachmentId: uploadId,
            }),
          ).toBeNull();
        }).pipe(Effect.provide(testEnv));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "remote bootstrap_project replay protects other callers' uploads, replays when target Hub is disabled or replyToEventId pruned, and never creates an artifact-less Hub",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-remote-replay-" });
        const localDir = path.join(rootDir, "local");
        const remoteDir = path.join(rootDir, "remote");
        yield* fs.makeDirectory(localDir, { recursive: true });
        yield* fs.makeDirectory(remoteDir, { recursive: true });

        const REMOTE_ENV = EnvironmentId.make("env-hub-remote");
        const remoteProjCommitted = ProjectId.make("proj-remote-committed");
        const remoteProjFresh = ProjectId.make("proj-remote-fresh");
        const remoteProjects = new Set<string>([remoteProjCommitted, remoteProjFresh]);

        const remoteProjectService = Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            Effect.succeed(
              remoteProjects.has(id)
                ? Option.some({
                    id,
                    title: `Remote ${id}`,
                    workspaceRoot: `/remote/${id}`,
                    deletedAt: null,
                    defaultModelSelection: {
                      instanceId: ProviderInstanceId.make("antigravity"),
                      model: "gemini-4-neon",
                    },
                  } as never)
                : Option.none(),
            ),
          listShells: () => Effect.succeed([] as never),
        });
        const remoteEnv = McpToolAccess.HandlersLayer.layer(ProjectHubHandlers.layer).pipe(
          Layer.provideMerge(
            ProjectHubLayer.layerTest(remoteDir).pipe(Layer.provide(remoteProjectService)),
          ),
          Layer.provideMerge(
            Layer.mergeAll(
              remoteProjectService,
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: () => Effect.succeed(null),
              }),
              ServerConfig.layerTest(remoteDir, { prefix: "t3-hub-remote-cfg-" }),
              NodeCrypto.layer,
            ),
          ),
        );

        let failNextForward = false;
        const remoteRuntime = yield* Layer.build(remoteEnv);
        const remoteCall = (
          params: Record<string, unknown>,
          federationSource: McpInvocationContext.McpLinkedFederationSource | undefined,
        ) =>
          Effect.gen(function* () {
            if (failNextForward) {
              failNextForward = false;
              return yield* new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "simulated network drop",
              });
            }
            const peerScope: McpInvocationContext.McpInvocationScope = {
              environmentId: REMOTE_ENV,
              capabilities: new Set(["orchestration"]),
              issuedAt: 1_700_000_000_000,
              requestNamespace: `peer:${ENV}`,
              projectHubEnabled: true,
              thread: undefined,
              client: {
                sessionId: `peer-session-${ENV}`,
                label: "Local Peer",
                access: "full-access",
                linked: true,
                peerEnvironmentId: ENV,
                ...(federationSource === undefined ? {} : { federationSource }),
              },
            };
            const { environmentId: _envId, ...stripped } = params;
            const res = yield* call(peerScope, "project_hub", stripped);
            if (res.isFailure) {
              return yield* res.result as OrchestratorMcpFailure;
            }
            return res.result;
          }).pipe(Effect.provide(remoteRuntime));

        const forwardingMock = Layer.mock(PeerForwarding.PeerForwarding)({
          call: (_scope, _tool, target, params, options) => {
            if (target !== REMOTE_ENV) {
              return Effect.fail(
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: `Unexpected target ${target}`,
                }),
              );
            }
            return remoteCall(
              params as Record<string, unknown>,
              options?.federationSource,
            ) as never;
          },
          links: () => Effect.succeed({ links: [] } as never),
        });

        const localEnv = McpToolAccess.HandlersLayer.layer(ProjectHubHandlers.layer).pipe(
          Layer.provide(forwardingMock),
          Layer.provideMerge(makeEnv(localDir)),
          Layer.provideMerge(forwardingMock),
        );

        yield* Effect.gen(function* () {
          const localHub = yield* ProjectHubService.ProjectHubService;
          const localDb = yield* ProjectHubDb.ProjectHubDb;
          const localConfig = yield* ServerConfig.ServerConfig;
          const remoteHub = yield* Effect.service(ProjectHubService.ProjectHubService).pipe(
            Effect.provide(remoteRuntime),
          );

          yield* localHub.enable({
            projectId: projA,
            goal: "Alpha",
            createCoordinatorThread: false,
          });
          yield* localHub.updateConfig({ projectId: projA, coordinatorThreadId: coordA });

          // Seed a local inbox event that the Coordinator references via replyToEventId.
          const inboundEvent = yield* localHub.inbox.enqueue({
            projectId: projA,
            kind: "cross_project_message",
            sourceType: "thread",
            priority: 1,
            payload: { hopCount: 1, body: "Trigger bootstrap" },
          });

          // 1. First remote bootstrap commits with upload + replyToEventId; a simulated network
          //    failure releases the upload claim without deleting it so retry commits cleanly.
          const coordUploadId = yield* storeUpload(
            threadScope(coordA),
            "handoff.md",
            new TextEncoder().encode("# Remote Handoff\n"),
          );
          failNextForward = true;
          denied(
            yield* call(threadScope(coordA), "project_hub", {
              action: "bootstrap_project",
              environmentId: REMOTE_ENV,
              projectId: remoteProjCommitted,
              goal: "Remote Committed",
              dedupeKey: "remote-dedupe-1",
              handoffPrompt: "Start remote work",
              replyToEventId: inboundEvent.id,
              createCoordinatorThread: false,
              artifacts: [{ slug: "handoff", title: "Handoff", attachmentId: coordUploadId }],
            }),
            "orchestration_error",
            "simulated network drop",
          );
          expect(
            resolveAttachmentPathById({
              attachmentsDir: localConfig.attachmentsDir,
              attachmentId: coordUploadId,
            }),
          ).not.toBeNull();

          const committed = ok<{
            readonly bootstrap: { readonly config: { readonly projectId: string } };
          }>(
            yield* call(threadScope(coordA), "project_hub", {
              action: "bootstrap_project",
              targetEnvironmentId: REMOTE_ENV,
              targetProjectId: remoteProjCommitted,
              goal: "Remote Committed",
              dedupeKey: "remote-dedupe-1",
              handoffPrompt: "Start remote work",
              replyToEventId: inboundEvent.id,
              createCoordinatorThread: false,
              artifacts: [{ slug: "handoff", title: "Handoff", attachmentId: coordUploadId }],
            }),
          );
          expect(committed.bootstrap.config.projectId).toBe(remoteProjCommitted);
          expect(
            resolveAttachmentPathById({
              attachmentsDir: localConfig.attachmentsDir,
              attachmentId: coordUploadId,
            }),
          ).toBeNull();

          // 2. P1 regression: cross-caller remote replay naming another caller's pending upload
          //    must fail with capability_denied and NEVER delete the victim's upload.
          const victimUploadId = yield* storeUpload(
            otherFullClient,
            "victim-secret.md",
            new TextEncoder().encode("# Victim Upload\n"),
          );
          for (const routing of [
            { targetEnvironmentId: REMOTE_ENV, targetProjectId: remoteProjCommitted },
            { environmentId: REMOTE_ENV, projectId: remoteProjCommitted },
          ]) {
            denied(
              yield* call(threadScope(coordA), "project_hub", {
                action: "bootstrap_project",
                ...routing,
                goal: "Remote Committed",
                dedupeKey: "remote-dedupe-1",
                createCoordinatorThread: false,
                artifacts: [{ slug: "stolen", title: "Stolen", attachmentId: victimUploadId }],
              }),
              "capability_denied",
              "owned by this caller",
            );
          }
          expect(
            resolveAttachmentPathById({
              attachmentsDir: localConfig.attachmentsDir,
              attachmentId: victimUploadId,
            }),
          ).not.toBeNull();
          const victimPublished = ok<{ readonly artifact: { readonly id: string } }>(
            yield* call(otherFullClient, "project_artifact", {
              action: "publish",
              projectId: projA,
              slug: "victim-still-intact",
              title: "Victim Intact",
              kind: "markdown",
              attachmentId: victimUploadId,
            }),
          );
          const victimRead = yield* localHub.artifacts.read(projA, victimPublished.artifact.id);
          expect(victimRead.content).toBe("# Victim Upload\n");

          // 3. P2 regression: disable remote Hub AND prune local replyToEventId; committed receipt
          //    still replays cleanly via both targetEnvironmentId and environmentId without re-enabling.
          yield* remoteHub.updateConfig({ projectId: remoteProjCommitted, enabled: false });
          yield* localDb.sql`DELETE FROM hub_inbox_events WHERE id = ${inboundEvent.id}`;

          for (const routing of [
            { targetEnvironmentId: REMOTE_ENV, targetProjectId: remoteProjCommitted },
            { environmentId: REMOTE_ENV, projectId: remoteProjCommitted },
          ]) {
            const replayed = ok<{
              readonly bootstrap: {
                readonly config: { readonly projectId: string; readonly enabled: boolean };
              };
            }>(
              yield* call(threadScope(coordA), "project_hub", {
                action: "bootstrap_project",
                ...routing,
                goal: "Remote Committed",
                dedupeKey: "remote-dedupe-1",
                handoffPrompt: "Start remote work",
                replyToEventId: inboundEvent.id,
                createCoordinatorThread: false,
                artifacts: [{ slug: "handoff", title: "Handoff", attachmentId: coordUploadId }],
              }),
            );
            expect(replayed.bootstrap.config.projectId).toBe(remoteProjCommitted);
            expect(replayed.bootstrap.config.enabled).toBe(false);
          }

          // 4. Fail-closed: on an unconfigured remote project with no matching receipt, missing
          //    artifacts or pruned replyToEventId must NEVER create a new Hub.
          denied(
            yield* call(threadScope(coordA), "project_hub", {
              action: "bootstrap_project",
              environmentId: REMOTE_ENV,
              projectId: remoteProjFresh,
              goal: "Must Not Create Without Artifacts",
              dedupeKey: "no-receipt-missing-artifact",
              createCoordinatorThread: false,
              artifacts: [
                {
                  slug: "missing",
                  title: "Missing",
                  attachmentId: createPendingAttachmentId(".md"),
                },
              ],
            }),
            "invalid_request",
          );
          expect(yield* remoteHub.getConfig(remoteProjFresh)).toBeNull();

          denied(
            yield* call(threadScope(coordA), "project_hub", {
              action: "bootstrap_project",
              targetEnvironmentId: REMOTE_ENV,
              targetProjectId: remoteProjFresh,
              goal: "Must Not Create With Pruned ReplyTo",
              dedupeKey: "no-receipt-pruned-reply",
              handoffPrompt: "Handoff with unknown replyTo",
              replyToEventId: inboundEvent.id,
              createCoordinatorThread: false,
            }),
            "invalid_request",
          );
          expect(yield* remoteHub.getConfig(remoteProjFresh)).toBeNull();
        }).pipe(Effect.provide(localEnv));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "an external MCP client can create two projects from the same repository and bootstrap independent Project Hubs",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-multi-project-" });
        const sharedRepo = path.join(rootDir, "pangram");
        yield* fs.makeDirectory(sharedRepo, { recursive: true });

        const configLayer = ServerConfig.layerTest(rootDir, {
          prefix: "t3-mcp-multi-project-config-",
        });
        const settingsLayer = ServerSettings.layerTest();
        const projectServiceLayer = RuntimeLayer.layerProjectService.pipe(
          Layer.provideMerge(ProjectEnrichmentService.layer),
          Layer.provideMerge(RepositoryIdentityResolver.layer),
          Layer.provideMerge(ProjectFaviconResolver.layer),
          Layer.provideMerge(T3ProjectFileLoader.layer),
          Layer.provideMerge(WorkspacePaths.layer),
          Layer.provideMerge(settingsLayer),
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provide(configLayer),
        );
        const threadLaunchMock = Layer.mock(ThreadLaunchService.ThreadLaunchService)({});
        const threadMgmtMock = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(null),
        });
        const hubLayer = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provide(Layer.mergeAll(projectServiceLayer, threadLaunchMock)),
        );
        const env = Layer.mergeAll(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer),
          McpToolAccess.HandlersLayer.layer(ProjectHubHandlers.layer),
        ).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              projectServiceLayer,
              hubLayer,
              threadMgmtMock,
              threadLaunchMock,
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: rootDir,
              }),
              configLayer,
              settingsLayer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const projectToolkit = yield* ProjectToolkit;
          const createProject = (title: string) =>
            projectToolkit.handle("t3_project_create", { title, workspaceRoot: sharedRepo }).pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.map((chunk) =>
                ok<{
                  readonly id: ProjectId;
                  readonly title: string;
                  readonly workspaceRoot: string;
                }>(chunk[0]!),
              ),
              Effect.provideService(McpInvocationContext.McpInvocationContext, fullClient),
            );

          const first = yield* createProject("Pangram Internal");
          const second = yield* createProject("Pangram Verify");

          expect(first.id).not.toBe(second.id);
          expect(first.title).toBe("Pangram Internal");
          expect(second.title).toBe("Pangram Verify");
          expect(first.workspaceRoot).toBe(second.workspaceRoot);

          const firstHub = ok<{
            readonly bootstrap: {
              readonly config: { readonly projectId: string; readonly goal: string };
            };
          }>(
            yield* call(fullClient, "project_hub", {
              action: "bootstrap_project",
              projectId: first.id,
              goal: "Internal roadmap",
              createCoordinatorThread: false,
            }),
          );
          const secondHub = ok<{
            readonly bootstrap: {
              readonly config: { readonly projectId: string; readonly goal: string };
            };
          }>(
            yield* call(fullClient, "project_hub", {
              action: "bootstrap_project",
              projectId: second.id,
              goal: "Independent verification",
              createCoordinatorThread: false,
            }),
          );

          expect(firstHub.bootstrap.config.projectId).toBe(first.id);
          expect(firstHub.bootstrap.config.goal).toBe("Internal roadmap");
          expect(secondHub.bootstrap.config.projectId).toBe(second.id);
          expect(secondHub.bootstrap.config.goal).toBe("Independent verification");

          const listed = ok<{
            readonly hubs: ReadonlyArray<{
              readonly projectId: string;
              readonly title: string;
              readonly workspaceRoot: string | null;
              readonly goal: string;
            }>;
          }>(yield* call(fullClient, "project_hub", { action: "list_hubs" }));
          expect(
            listed.hubs.map((entry) => ({
              projectId: entry.projectId,
              title: entry.title,
              workspaceRoot: entry.workspaceRoot,
              goal: entry.goal,
            })),
          ).toEqual(
            expect.arrayContaining([
              {
                projectId: first.id,
                title: "Pangram Internal",
                workspaceRoot: first.workspaceRoot,
                goal: "Internal roadmap",
              },
              {
                projectId: second.id,
                title: "Pangram Verify",
                workspaceRoot: second.workspaceRoot,
                goal: "Independent verification",
              },
            ]),
          );
        }).pipe(Effect.provide(env));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "project_hub disable denies worker threads and narrowed clients, and allows authorized Hub-control callers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-access-disable-" });
        const env = makeEnv(rootDir);

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;

          yield* hub.enable({ projectId: projA, createCoordinatorThread: false, goal: "Alpha" });
          yield* config.updateExisting({ projectId: projA, coordinatorThreadId: coordA });
          yield* hub.enable({ projectId: projB, createCoordinatorThread: false, goal: "Beta" });

          // Regular worker thread MUST be denied.
          denied(
            yield* call(threadScope(workerA), "project_hub", { action: "disable" }),
            "capability_denied",
          );
          expect((yield* hub.getConfig(projA))?.enabled).toBe(true);

          // Non-full-access MCP client MUST be denied.
          denied(
            yield* call(clientScope("auto"), "project_hub", {
              action: "disable",
              projectId: projA,
            }),
            "capability_denied",
          );
          expect((yield* hub.getConfig(projA))?.enabled).toBe(true);

          // Authorized full-access MCP client can disable a Hub cleanly without handoff tombstone.
          const clientDisabled = ok<{ config: { enabled: boolean; handoffTombstone: unknown } }>(
            yield* call(fullClient, "project_hub", {
              action: "disable",
              projectId: projB,
            }),
          );
          expect(clientDisabled.config.enabled).toBe(false);
          expect(clientDisabled.config.handoffTombstone).toBeNull();
          expect((yield* hub.getConfig(projB))?.enabled).toBe(false);

          // Authorized Hub Coordinator can disable its own Hub cleanly.
          const coordDisabled = ok<{ config: { enabled: boolean; handoffTombstone: unknown } }>(
            yield* call(threadScope(coordA), "project_hub", { action: "disable" }),
          );
          expect(coordDisabled.config.enabled).toBe(false);
          expect(coordDisabled.config.handoffTombstone).toBeNull();
          expect((yield* hub.getConfig(projA))?.enabled).toBe(false);
        }).pipe(Effect.provide(env));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "a full-access/default thread on a non-Hub project may self-bootstrap only its own local project and fails closed on every other action or target",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-access-self-bootstrap-",
        });
        const noHubFull = ThreadId.make("thread:access-no-hub-full");
        const noHubAuto = ThreadId.make("thread:access-no-hub-auto");
        const noHubPlan = ThreadId.make("thread:access-no-hub-plan");
        const remoteEnv = EnvironmentId.make("env-remote-peer");
        let forwardedCalls = 0;

        const localShells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          ...shells,
          [
            noHubFull,
            {
              ...shell(noHubFull, { runtimeMode: "full-access", interactionMode: "default" }),
              projectId: projNoHub,
            },
          ],
          [
            noHubAuto,
            {
              ...shell(noHubAuto, { runtimeMode: "auto", interactionMode: "default" }),
              projectId: projNoHub,
            },
          ],
          [
            noHubPlan,
            {
              ...shell(noHubPlan, { runtimeMode: "full-access", interactionMode: "plan" }),
              projectId: projNoHub,
            },
          ],
        ]);

        const forwardingMock = Layer.mock(PeerForwarding.PeerForwarding)({
          call: () => {
            forwardedCalls += 1;
            return Effect.succeed({ hubs: [] } as never);
          },
          links: () => Effect.succeed({ links: [] } as never),
        });
        const env = makeEnv(rootDir, {
          extraShells: localShells,
          forwardingLayer: forwardingMock,
        });

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;

          // Enable projA so workerA is a non-Coordinator worker on an enabled Hub.
          yield* hub.enable({ projectId: projA, createCoordinatorThread: false, goal: "Alpha" });
          yield* config.updateExisting({ projectId: projA, coordinatorThreadId: coordA });

          const selfScope = (threadId: ThreadId) =>
            threadScope(threadId, {
              projectHubEnabled: false,
              projectHubBootstrapOnly: threadId === noHubFull,
            });

          // Non-full-access and plan-mode threads on a non-Hub project cannot bootstrap.
          denied(
            yield* call(selfScope(noHubAuto), "project_hub", {
              action: "bootstrap_project",
              goal: "Denied auto",
              createCoordinatorThread: false,
            }),
            "capability_denied",
          );
          denied(
            yield* call(selfScope(noHubPlan), "project_hub", {
              action: "bootstrap_project",
              goal: "Denied plan",
              createCoordinatorThread: false,
            }),
            "capability_denied",
          );
          // Managed runtimeModeCeiling below full-access also denies self-bootstrap.
          denied(
            yield* call(
              threadScope(noHubFull, {
                projectHubEnabled: false,
                projectHubBootstrapOnly: false,
                runtimeModeCeiling: "auto",
              }),
              "project_hub",
              {
                action: "bootstrap_project",
                goal: "Denied by ceiling",
                createCoordinatorThread: false,
              },
            ),
            "capability_denied",
          );

          // A regular worker on an already-enabled Hub still cannot bootstrap another project.
          denied(
            yield* call(threadScope(workerA), "project_hub", {
              action: "bootstrap_project",
              projectId: projNoHub,
              goal: "Worker cannot bootstrap",
              createCoordinatorThread: false,
            }),
            "capability_denied",
          );

          // Non-bootstrap actions fail closed on non-Hub project even for full-access thread.
          for (const actionInput of [
            { action: "list_hubs" as const },
            { action: "status" as const },
            { action: "list_timers" as const },
            { action: "list_outbox" as const },
            { action: "list_dreams" as const },
            { action: "update_config" as const, nightlyDreamTime: "04:00" },
            { action: "notify_user" as const, title: "Hi", body: "Nope" },
            { action: "message_project" as const, targetProjectId: projA, body: "Nope" },
          ]) {
            denied(
              yield* call(selfScope(noHubFull), "project_hub", actionInput),
              "capability_denied",
            );
          }

          // Cross-project and remote-environment targets fail closed (with zero forwarding).
          denied(
            yield* call(selfScope(noHubFull), "project_hub", {
              action: "bootstrap_project",
              projectId: projB,
              goal: "Other project via projectId",
              createCoordinatorThread: false,
            }),
            "capability_denied",
          );
          denied(
            yield* call(selfScope(noHubFull), "project_hub", {
              action: "bootstrap_project",
              projectId: projNoHub,
              targetProjectId: projB,
              goal: "Other project via mismatched targetProjectId",
              createCoordinatorThread: false,
            }),
            "capability_denied",
          );
          denied(
            yield* call(selfScope(noHubFull), "project_hub", {
              action: "bootstrap_project",
              targetEnvironmentId: remoteEnv,
              goal: "Remote env via targetEnvironmentId",
              createCoordinatorThread: false,
            }),
            "capability_denied",
          );
          denied(
            yield* call(selfScope(noHubFull), "project_hub", {
              environmentId: remoteEnv,
              action: "list_hubs",
            }),
            "capability_denied",
          );
          denied(
            yield* call(selfScope(noHubFull), "project_hub", {
              environmentId: remoteEnv,
              action: "bootstrap_project",
              projectId: projNoHub,
              goal: "Remote env via environmentId",
              createCoordinatorThread: false,
            }),
            "capability_denied",
          );
          expect(forwardedCalls).toBe(0);

          // Self-bootstrap with explicit matching projectId + allowCrossProjectMessages: false + handoffPrompt succeeds.
          const booted = ok<{
            readonly bootstrap: {
              readonly config: { readonly projectId: ProjectId; readonly enabled: boolean };
            };
          }>(
            yield* call(selfScope(noHubFull), "project_hub", {
              action: "bootstrap_project",
              projectId: projNoHub,
              goal: "Own Hub goal",
              allowCrossProjectMessages: false,
              handoffPrompt: "Start working on own Hub",
              createCoordinatorThread: false,
            }),
          );
          expect(booted.bootstrap.config.projectId).toBe(projNoHub);
          expect(booted.bootstrap.config.enabled).toBe(true);
        }).pipe(Effect.provide(env));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "self-bootstrap denies disabled/handed-off Hubs and binds dedupeKey receipt replay strictly to the initiating thread on an enabled Hub",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-access-self-receipts-",
        });
        const threadInitiator = ThreadId.make("thread:self-receipt-initiator");
        const threadPeer = ThreadId.make("thread:self-receipt-peer");
        const threadClientTarget = ThreadId.make("thread:self-receipt-client-target");
        const threadDisabled = ThreadId.make("thread:self-receipt-disabled");
        const threadHandedOff = ThreadId.make("thread:self-receipt-handed-off");

        const dynamicShells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [
            threadInitiator,
            {
              ...shell(threadInitiator, { runtimeMode: "full-access", interactionMode: "default" }),
              projectId: projNoHub,
            },
          ],
          [
            threadPeer,
            {
              ...shell(threadPeer, { runtimeMode: "full-access", interactionMode: "default" }),
              projectId: projNoHub,
            },
          ],
          [
            threadClientTarget,
            {
              ...shell(threadClientTarget, {
                runtimeMode: "full-access",
                interactionMode: "default",
              }),
              projectId: projB,
            },
          ],
          [
            threadDisabled,
            {
              ...shell(threadDisabled, { runtimeMode: "full-access", interactionMode: "default" }),
              projectId: projA,
            },
          ],
          [
            threadHandedOff,
            {
              ...shell(threadHandedOff, { runtimeMode: "full-access", interactionMode: "default" }),
              projectId: projC,
            },
          ],
        ]);

        const env = makeEnv(rootDir, { extraShells: dynamicShells });

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;

          // 1. Disabled Hub (projA): self-bootstrap and receipt replay must be refused.
          yield* hub.bootstrapProject({
            projectId: projA,
            goal: "Alpha",
            bootstrapKey: "disabled-key",
            createCoordinatorThread: false,
            sourceThreadId: threadDisabled,
          });
          yield* hub.disable({ projectId: projA });
          denied(
            yield* call(threadScope(threadDisabled), "project_hub", {
              action: "bootstrap_project",
              goal: "Should not re-enable disabled Hub",
              createCoordinatorThread: false,
            }),
            "capability_denied",
            "disabled",
          );
          denied(
            yield* call(threadScope(threadDisabled), "project_hub", {
              action: "bootstrap_project",
              dedupeKey: "disabled-key",
              goal: "Should not replay receipt on disabled Hub",
              createCoordinatorThread: false,
            }),
            "capability_denied",
            "disabled",
          );
          expect((yield* hub.getConfig(projA))?.enabled).toBe(false);

          // 2. Handed-off Hub (projC): self-bootstrap and receipt replay must be refused (thread & external client).
          ok(
            yield* call(fullClient, "project_hub", {
              action: "bootstrap_project",
              projectId: projC,
              dedupeKey: "handed-off-client-key",
              goal: "Gamma",
              createCoordinatorThread: false,
            }),
          );
          yield* config.markHandedOff({ projectId: projC, movedTo: "vps-west" });
          denied(
            yield* call(threadScope(threadHandedOff), "project_hub", {
              action: "bootstrap_project",
              goal: "Should not bootstrap handed-off Hub",
              createCoordinatorThread: false,
            }),
            "capability_denied",
            "handed off",
          );
          denied(
            yield* call(threadScope(threadHandedOff), "project_hub", {
              action: "bootstrap_project",
              dedupeKey: "handed-off-client-key",
              goal: "Should not replay handed-off Hub",
              createCoordinatorThread: false,
            }),
            "capability_denied",
            "handed off",
          );
          denied(
            yield* call(fullClient, "project_hub", {
              action: "bootstrap_project",
              projectId: projC,
              dedupeKey: "handed-off-client-key",
              goal: "Client should not replay handed-off Hub",
              createCoordinatorThread: false,
            }),
            "invalid_request",
            "handed-off",
          );
          expect((yield* hub.getConfig(projC))?.handoffTombstone?.movedTo).toBe("vps-west");

          // 3. Initiating thread self-bootstraps projNoHub with dedupeKey.
          const first = ok<{
            readonly bootstrap: {
              readonly config: { readonly projectId: ProjectId; readonly enabled: boolean };
              readonly createdTasks: ReadonlyArray<{ readonly id: string }>;
            };
          }>(
            yield* call(
              threadScope(threadInitiator, {
                projectHubEnabled: false,
                projectHubBootstrapOnly: true,
              }),
              "project_hub",
              {
                action: "bootstrap_project",
                dedupeKey: "self-k1",
                goal: "Initiator Hub",
                tasks: [{ title: "Initial task" }],
                createCoordinatorThread: false,
              },
            ),
          );
          expect(first.bootstrap.config.projectId).toBe(projNoHub);
          expect(first.bootstrap.config.enabled).toBe(true);
          expect(first.bootstrap.createdTasks).toHaveLength(1);

          // (a) Initiating thread retries with same dedupeKey on now-enabled Hub -> succeeds via receipt replay.
          const replayed = ok<{
            readonly bootstrap: {
              readonly config: { readonly projectId: ProjectId; readonly enabled: boolean };
              readonly createdTasks: ReadonlyArray<{ readonly id: string }>;
            };
          }>(
            yield* call(threadScope(threadInitiator), "project_hub", {
              action: "bootstrap_project",
              dedupeKey: "self-k1",
              goal: "Initiator Hub",
              createCoordinatorThread: false,
            }),
          );
          expect(replayed.bootstrap.config.projectId).toBe(projNoHub);
          expect(replayed.bootstrap.createdTasks.map((t) => t.id)).toEqual(
            first.bootstrap.createdTasks.map((t) => t.id),
          );

          // (b) Another full-access thread in the same project tries the same dedupeKey -> refused.
          denied(
            yield* call(threadScope(threadPeer), "project_hub", {
              action: "bootstrap_project",
              dedupeKey: "self-k1",
              goal: "Hijack replay",
              createCoordinatorThread: false,
            }),
            "capability_denied",
          );

          // (c) Initiating thread tries a different dedupeKey or omits dedupeKey after Hub is enabled -> refused.
          denied(
            yield* call(threadScope(threadInitiator), "project_hub", {
              action: "bootstrap_project",
              dedupeKey: "self-k-other",
              goal: "Different key",
              createCoordinatorThread: false,
            }),
            "capability_denied",
          );
          denied(
            yield* call(threadScope(threadInitiator), "project_hub", {
              action: "bootstrap_project",
              goal: "Omitted key",
              createCoordinatorThread: false,
            }),
            "capability_denied",
          );

          // External MCP client cannot replay an in-app thread's self-bootstrap receipt.
          denied(
            yield* call(fullClient, "project_hub", {
              action: "bootstrap_project",
              projectId: projNoHub,
              dedupeKey: "self-k1",
              goal: "Client hijack",
              createCoordinatorThread: false,
            }),
            "invalid_request",
            "different caller thread or client",
          );

          // External MCP client bootstraps projB -> in-app thread in projB cannot replay client's receipt.
          ok(
            yield* call(fullClient, "project_hub", {
              action: "bootstrap_project",
              projectId: projB,
              dedupeKey: "client-k1",
              goal: "Client Hub B",
              createCoordinatorThread: false,
            }),
          );
          denied(
            yield* call(threadScope(threadClientTarget), "project_hub", {
              action: "bootstrap_project",
              dedupeKey: "client-k1",
              goal: "Thread hijack client receipt",
              createCoordinatorThread: false,
            }),
            "capability_denied",
          );

          // (d) Tightening initiating thread's mode to auto prevents receipt replay.
          dynamicShells.set(threadInitiator, {
            ...shell(threadInitiator, { runtimeMode: "auto", interactionMode: "default" }),
            projectId: projNoHub,
          });
          denied(
            yield* call(threadScope(threadInitiator), "project_hub", {
              action: "bootstrap_project",
              dedupeKey: "self-k1",
              goal: "Auto mode replay denied",
              createCoordinatorThread: false,
            }),
            "capability_denied",
          );

          // Restore full-access, then disable projNoHub -> matching dedupeKey is refused on disabled Hub.
          dynamicShells.set(threadInitiator, {
            ...shell(threadInitiator, { runtimeMode: "full-access", interactionMode: "default" }),
            projectId: projNoHub,
          });
          yield* hub.disable({ projectId: projNoHub });
          denied(
            yield* call(threadScope(threadInitiator), "project_hub", {
              action: "bootstrap_project",
              dedupeKey: "self-k1",
              goal: "Disabled Hub replay denied",
              createCoordinatorThread: false,
            }),
            "capability_denied",
            "disabled",
          );
        }).pipe(Effect.provide(env));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "self-bootstrap TOCTOU: tightening caller mode to auto or plan while artifact preparation is in flight refuses cleanly with zero Hub mutations",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-access-self-toctou-",
        });
        const toctouThread = ThreadId.make("thread:self-toctou");
        const dynamicShells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [
            toctouThread,
            {
              ...shell(toctouThread, { runtimeMode: "full-access", interactionMode: "default" }),
              projectId: projNoHub,
            },
          ],
        ]);

        const env = makeEnv(rootDir, { extraShells: dynamicShells });

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const serverConfig = yield* ServerConfig.ServerConfig;
          const baseScope = threadScope(toctouThread, {
            projectHubEnabled: false,
            projectHubBootstrapOnly: true,
          });

          const runToctouCase = (
            nextModes: Partial<Pick<OrchestrationV2ThreadShell, "runtimeMode" | "interactionMode">>,
            expectedMessage: string,
          ) =>
            Effect.gen(function* () {
              // Reset thread to full-access/default before starting.
              dynamicShells.set(toctouThread, {
                ...shell(toctouThread, { runtimeMode: "full-access", interactionMode: "default" }),
                projectId: projNoHub,
              });
              const uploadId = yield* storeUpload(
                baseScope,
                "bootstrap-spec.md",
                new TextEncoder().encode("# Bootstrap Spec\n"),
              );
              // Pause inside resolveBootstrapArtifacts when Clock.currentTimeMillis runs during
              // artifact content resolution (after initial authorization, before hub.bootstrapProject).
              const artifactPrepStarted = yield* Deferred.make<void>();
              const releaseArtifactPrep = yield* Deferred.make<void>();
              const baseClock = yield* Clock.Clock;
              let clockCalls = 0;
              const gatedClock: Clock.Clock = {
                ...baseClock,
                currentTimeMillis: Effect.gen(function* () {
                  clockCalls += 1;
                  // Call 1 is prevalidateBootstrapArtifacts, call 2 is resolveArtifactContentResult.
                  if (clockCalls === 2) {
                    yield* Deferred.succeed(artifactPrepStarted, undefined);
                    yield* Deferred.await(releaseArtifactPrep);
                  }
                  return yield* baseClock.currentTimeMillis;
                }),
              };

              const fiber = yield* Effect.forkChild(
                call(baseScope, "project_hub", {
                  action: "bootstrap_project",
                  goal: "Should be refused on mode tighten",
                  artifacts: [
                    {
                      slug: "spec",
                      title: "Spec",
                      kind: "markdown",
                      attachmentId: uploadId,
                    },
                  ],
                  createCoordinatorThread: false,
                }).pipe(Effect.provideService(Clock.Clock, gatedClock)),
              );

              yield* Deferred.await(artifactPrepStarted);
              // Tighten the thread's live mode while artifact preparation is in flight.
              dynamicShells.set(toctouThread, {
                ...shell(toctouThread, nextModes),
                projectId: projNoHub,
              });
              yield* Deferred.succeed(releaseArtifactPrep, undefined);

              denied(yield* Fiber.join(fiber), "capability_denied", expectedMessage);
              // Zero Hub mutations occurred and the pending upload was released back to disk.
              expect(yield* hub.getConfig(projNoHub)).toBeNull();
              expect(
                resolveAttachmentPathById({
                  attachmentsDir: serverConfig.attachmentsDir,
                  attachmentId: uploadId,
                }),
              ).not.toBeNull();
            });

          yield* runToctouCase({ runtimeMode: "auto", interactionMode: "default" }, "auto/default");
          yield* runToctouCase(
            { runtimeMode: "full-access", interactionMode: "plan" },
            "full-access/plan",
          );

          // Concurrent receipt commit during artifact prep returns the replay without consuming this call's upload.
          dynamicShells.set(toctouThread, {
            ...shell(toctouThread, { runtimeMode: "full-access", interactionMode: "default" }),
            projectId: projNoHub,
          });
          const replayUploadId = yield* storeUpload(
            baseScope,
            "concurrent-replay-spec.md",
            new TextEncoder().encode("# Concurrent Replay Spec\n"),
          );
          const replayPrepStarted = yield* Deferred.make<void>();
          const releaseReplayPrep = yield* Deferred.make<void>();
          const baseClockForReplay = yield* Clock.Clock;
          let replayClockCalls = 0;
          const replayGatedClock: Clock.Clock = {
            ...baseClockForReplay,
            currentTimeMillis: Effect.gen(function* () {
              replayClockCalls += 1;
              if (replayClockCalls === 2) {
                yield* Deferred.succeed(replayPrepStarted, undefined);
                yield* Deferred.await(releaseReplayPrep);
              }
              return yield* baseClockForReplay.currentTimeMillis;
            }),
          };
          const replayFiber = yield* Effect.forkChild(
            call(baseScope, "project_hub", {
              action: "bootstrap_project",
              goal: "Concurrent replay should release upload",
              dedupeKey: "concurrent-replay-key",
              artifacts: [
                {
                  slug: "concurrent-spec",
                  title: "Concurrent Spec",
                  kind: "markdown",
                  attachmentId: replayUploadId,
                },
              ],
              createCoordinatorThread: false,
            }).pipe(Effect.provideService(Clock.Clock, replayGatedClock)),
          );
          yield* Deferred.await(replayPrepStarted);
          // Commit the matching receipt from the same initiating thread while the first call is preparing artifacts.
          const committedFirst = yield* call(baseScope, "project_hub", {
            action: "bootstrap_project",
            goal: "Committed before paused call",
            dedupeKey: "concurrent-replay-key",
            createCoordinatorThread: false,
          });
          expect(committedFirst.isFailure).toBe(false);
          yield* Deferred.succeed(releaseReplayPrep, undefined);
          const replayedResult = yield* Fiber.join(replayFiber);
          expect(replayedResult.isFailure).toBe(false);
          expect(
            resolveAttachmentPathById({
              attachmentsDir: serverConfig.attachmentsDir,
              attachmentId: replayUploadId,
            }),
          ).not.toBeNull();
        }).pipe(Effect.provide(env));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "project_artifact and sibling Hub capability_denied errors explain caller reason and working alternatives",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-denied-clarity-" });
        const localFile = path.join(rootDir, "report.md");
        yield* fs.writeFileString(localFile, "# Local Report\n");

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          yield* hub.enable({
            projectId: projA,
            goal: "Hub A",
            createCoordinatorThread: false,
          });
          yield* hub.updateConfig({ projectId: projA, coordinatorThreadId: coordA });
          yield* hub.enable({
            projectId: projB,
            goal: "Hub B",
            createCoordinatorThread: false,
          });

          const publish = (scope: McpInvocationContext.McpInvocationScope, extra: object) =>
            call(scope, "project_artifact", {
              action: "publish",
              slug: "clarity-doc",
              title: "Clarity Doc",
              kind: "markdown",
              ...extra,
            });

          // 1. sourcePath from worker thread names non-Coordinator reason + inline content + attachmentId.
          const workerSourcePath = yield* publish(threadScope(workerA), { sourcePath: localFile });
          denied(
            workerSourcePath,
            "capability_denied",
            "not its project's Project Hub Coordinator",
          );
          denied(workerSourcePath, "capability_denied", "Pass inline `content`");
          denied(workerSourcePath, "capability_denied", "attachmentId");

          // 2. sourcePath from auto-mode Coordinator names auto/default + full-access/default + alternatives.
          yield* hub.updateConfig({ projectId: projA, coordinatorThreadId: coordAAuto });
          const autoCoordSourcePath = yield* publish(threadScope(coordAAuto), {
            sourcePath: localFile,
          });
          denied(autoCoordSourcePath, "capability_denied", "auto/default");
          denied(autoCoordSourcePath, "capability_denied", "Pass inline `content`");

          // 3. sourcePath from plan-mode Coordinator names full-access/plan + full-access/default + alternatives.
          yield* hub.updateConfig({ projectId: projA, coordinatorThreadId: coordAPlan });
          const planCoordSourcePath = yield* publish(threadScope(coordAPlan), {
            sourcePath: localFile,
          });
          denied(planCoordSourcePath, "capability_denied", "full-access/plan");
          denied(planCoordSourcePath, "capability_denied", "Pass inline `content`");

          // 4. sourcePath from outside MCP client names outside MCP client + inline content + attachmentId.
          yield* hub.updateConfig({ projectId: projA, coordinatorThreadId: coordA });
          const clientSourcePath = yield* publish(fullClient, {
            projectId: projA,
            sourcePath: localFile,
          });
          denied(clientSourcePath, "capability_denied", "outside MCP client");
          denied(clientSourcePath, "capability_denied", "Pass inline `content`");
          denied(clientSourcePath, "capability_denied", "attachmentId");

          // 5. sourcePath from linked/remote session recommends inline content ONLY (no local upload hint).
          const linkedFullClient: McpInvocationContext.McpInvocationScope = {
            ...fullClient,
            client: {
              ...fullClient.client!,
              linked: true,
              peerEnvironmentId: EnvironmentId.make("env-remote-peer"),
            },
          };
          const linkedSourcePath = yield* publish(linkedFullClient, {
            projectId: projA,
            sourcePath: localFile,
          });
          denied(linkedSourcePath, "capability_denied", "linked/remote session");
          denied(linkedSourcePath, "capability_denied", "Pass inline `content`");
          expect(JSON.stringify(linkedSourcePath.result)).not.toContain(
            "t3_attachment_prepare_upload",
          );
          expect(JSON.stringify(linkedSourcePath.result)).not.toContain("attachmentId");

          // 5b. Local outside MCP client bootstrapping with sourcePath still recommends inline content or upload.
          const unconfiguredProj = ProjectId.make("proj-unconfigured-bootstrap");
          const clientBootstrapSourcePath = yield* call(fullClient, "project_hub", {
            action: "bootstrap_project",
            projectId: unconfiguredProj,
            artifacts: [
              {
                slug: "boot-doc",
                title: "Boot Doc",
                kind: "markdown",
                sourcePath: localFile,
              },
            ],
          });
          denied(clientBootstrapSourcePath, "capability_denied", "outside MCP client");
          denied(clientBootstrapSourcePath, "capability_denied", "t3_attachment_prepare_upload");

          // 6. Pending upload owned by another caller explains ownership and alternatives.
          const uploadId = yield* storeUpload(
            fullClient,
            "owned.md",
            new TextEncoder().encode("# Owned\n"),
          );
          const foreignUpload = yield* publish(threadScope(workerA), { attachmentId: uploadId });
          denied(foreignUpload, "capability_denied", "not owned by this caller");
          denied(foreignUpload, "capability_denied", "t3_attachment_prepare_upload");
          denied(foreignUpload, "capability_denied", "inline `content`");

          // 7. Cross-project projectId from worker explains omitting projectId.
          const workerCrossProject = yield* publish(threadScope(workerA), {
            projectId: projB,
            content: "# Cross",
          });
          denied(workerCrossProject, "capability_denied", "not a Coordinator");
          denied(workerCrossProject, "capability_denied", "Omit `projectId`");

          // 8. Cross-project Board mutation from Coordinator explains omitting projectId or using message_project.
          const coordCrossBoard = yield* call(threadScope(coordA), "project_board", {
            action: "post",
            projectId: projB,
            body: "Direct cross-board write",
          });
          denied(coordCrossBoard, "capability_denied", "Omit `projectId`");
          denied(coordCrossBoard, "capability_denied", "project_hub message_project");

          // 9. Ordinary worker calling dream_inputs is NOT pointed at trigger_dream (lacks Hub control).
          const nonDreamInputs = yield* call(threadScope(workerA), "project_memory", {
            action: "dream_inputs",
          });
          denied(nonDreamInputs, "capability_denied", "Only a running dream");
          denied(nonDreamInputs, "capability_denied", "regular `project_memory`");
          expect(JSON.stringify(nonDreamInputs.result)).not.toContain("trigger_dream");

          // 9b. Hub Coordinator calling dream_inputs may be told about triggering a separate dream run.
          const coordDreamInputs = yield* call(threadScope(coordA), "project_memory", {
            action: "dream_inputs",
          });
          denied(coordDreamInputs, "capability_denied", "Only a running dream");
          denied(coordDreamInputs, "capability_denied", "separate dream worker run");
          denied(coordDreamInputs, "capability_denied", "project_hub trigger_dream");

          // 10. Tool descriptions accurately document sourcePath & optional resolve_comment resolved.
          expect(ProjectHubToolkit.tools.project_artifact.description).toContain(
            "local full-access/default Coordinator only",
          );
          expect(ProjectHubToolkit.tools.project_artifact.description).toContain(
            "resolve_comment (anchorId, resolved?)",
          );
          expect(ProjectHubToolkit.tools.project_board.description).toContain('"#12" / "12"');
        }).pipe(Effect.provide(makeEnv(rootDir)));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
