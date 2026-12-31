import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as NodeOS from "node:os";

import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectHubConfigService from "../../../projectHub/ProjectHubConfigService.ts";
import * as ProjectHubLayer from "../../../projectHub/ProjectHubLayer.ts";
import * as ProjectHubService from "../../../projectHub/ProjectHubService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as ProjectHubHandlers from "./handlers.ts";
import { ProjectHubToolkit } from "./tools.ts";

const testServerConfig = ServerConfig.layerTest(NodeOS.tmpdir(), {
  prefix: "t3-hub-t391-config-",
});
const decodeProjectHubParams = Schema.decodeEffect(
  ProjectHubToolkit.tools.project_hub.parametersSchema,
);
const projectHubHandlersLayer = McpToolAccess.HandlersLayer.layer(ProjectHubHandlers.layer).pipe(
  Layer.provide(testServerConfig),
);

const makeTestLayer = (
  projectId: ProjectId,
  shellsByThread: Readonly<Record<string, OrchestrationV2ThreadShell>>,
  suffix: string,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rootDir = yield* fs.makeTempDirectoryScoped({
        prefix: `t3-hub-t391-${suffix}-`,
      });
      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- MCP ProjectHub handler tests require ThreadManagementService.getThreadShell to resolve caller projectId without booting the full orchestration engine.
      const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (id) => {
          const found = shellsByThread[id];
          if (found !== undefined) return Effect.succeed(found);
          return Effect.succeed({
            ...McpToolAccessTestkit.liveThreadShell(id),
            projectId,
            providerInstanceId: ProviderInstanceId.make("antigravity"),
            title: "Worker Thread",
          });
        },
      });
      const base = Layer.mergeAll(
        ProjectHubLayer.layerTest(rootDir),
        mockThreads,
        NodeCrypto.layer,
      );
      return projectHubHandlersLayer.pipe(Layer.provideMerge(base));
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

const makeScope = (
  environmentId: EnvironmentId,
  threadId: ThreadId,
  overrides?: Partial<McpInvocationContext.McpInvocationScope>,
) =>
  ({
    environmentId,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1_700_000_000_000,
    requestNamespace: "test",
    projectHubEnabled: true,
    thread: {
      threadId,
      providerSessionId: `sess-${threadId}`,
      providerInstanceId: ProviderInstanceId.make("antigravity"),
    },
    client: undefined,
    ...overrides,
  }) satisfies McpInvocationContext.McpInvocationScope;

const callTool = <
  Name extends "project_board" | "project_artifact" | "project_memory" | "project_hub",
>(
  toolkit: Effect.Success<typeof ProjectHubToolkit>,
  scope: McpInvocationContext.McpInvocationScope,
  name: Name,
  params: Parameters<typeof toolkit.handle<Name>>[1],
) =>
  toolkit.handle(name, params).pipe(
    Stream.unwrap,
    Stream.runCollect,
    Effect.map(([first]) => first!),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
  );

const failureMessage = (res: { readonly isFailure: boolean; readonly result: unknown }): string => {
  expect(res.isFailure).toBe(true);
  return (res.result as { readonly message: string }).message;
};

it.effect(
  "project_hub bootstrap_project persists prStackCli, attentionPolicy, and nightlyDreamTime, and rejects invalid nightlyDreamTime before creating the Hub",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env-t391-bootstrap");
      const projectId = ProjectId.make("mcp:proj-t391-bootstrap");
      const threadId = ThreadId.make("thread-t391-bootstrap");
      const scope = makeScope(environmentId, threadId, {
        projectHubEnabled: false,
        projectHubBootstrapOnly: true,
      });

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        const toolkit = yield* ProjectHubToolkit;

        const invalidTime = yield* callTool(toolkit, scope, "project_hub", {
          action: "bootstrap_project",
          goal: "Should fail validation",
          prStackCli: "graphite",
          nightlyDreamTime: "25:99",
          createCoordinatorThread: false,
        });
        expect(failureMessage(invalidTime)).toContain("HH:MM");
        expect(yield* hub.getConfig(projectId)).toBeNull();

        const bootstrapped = yield* callTool(toolkit, scope, "project_hub", {
          action: "bootstrap_project",
          goal: "Ship Hub v1",
          prStackCli: "graphite",
          attentionPolicy: { mode: "quiet", digestIntervalMinutes: 30 },
          dreamConfig: { enabled: true },
          nightlyDreamTime: "04:15",
          createCoordinatorThread: false,
        });
        expect(bootstrapped.isFailure).toBe(false);

        const result = bootstrapped.result as {
          readonly bootstrap: {
            readonly config: {
              readonly prStackCli: string;
              readonly attentionPolicy: {
                readonly mode: string;
                readonly digestIntervalMinutes: number;
              };
            };
          };
        };
        expect(result.bootstrap.config.prStackCli).toBe("graphite");
        expect(result.bootstrap.config.attentionPolicy.mode).toBe("quiet");
        expect(result.bootstrap.config.attentionPolicy.digestIntervalMinutes).toBe(30);

        const persisted = yield* hub.getConfig(projectId);
        expect(persisted?.prStackCli).toBe("graphite");
        expect(persisted?.attentionPolicy.mode).toBe("quiet");

        const timers = yield* hub.timers.list(projectId);
        const nightlyTimerId = yield* hub.timers.nightlyDreamTimerId(projectId);
        const nightlyTimer = timers.find((t) => t.id === nightlyTimerId);
        expect(nightlyTimer?.schedule).toMatchObject({ type: "fixed_time", timeOfDay: "04:15" });
      }).pipe(Effect.provide(makeTestLayer(projectId, {}, "bootstrap")));
    }),
);

it.effect(
  "project_hub update_config schema and handler accept coordinatorModelSelection: null",
  () =>
    Effect.gen(function* () {
      const decoded = yield* decodeProjectHubParams({
        action: "update_config",
        coordinatorModelSelection: null,
      });
      expect(decoded.coordinatorModelSelection).toBeNull();

      const environmentId = EnvironmentId.make("env-t391-null-model");
      const projectId = ProjectId.make("mcp:proj-t391-null-model");
      const coordId = ThreadId.make("thread-t391-coord");
      const scope = makeScope(environmentId, coordId);

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
        const toolkit = yield* ProjectHubToolkit;
        yield* hub.enable({
          projectId,
          coordinatorModelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
          },
          createCoordinatorThread: false,
        });
        yield* configService.updateExisting({ projectId, coordinatorThreadId: coordId });

        const cleared = yield* callTool(toolkit, scope, "project_hub", {
          action: "update_config",
          coordinatorModelSelection: null,
        });
        expect(cleared.isFailure).toBe(false);
        expect(
          (cleared.result as { readonly config: { readonly coordinatorModelSelection: unknown } })
            .config.coordinatorModelSelection,
        ).toBeNull();
      }).pipe(Effect.provide(makeTestLayer(projectId, {}, "null-model")));
    }),
);

it.effect("project_hub notify_user resolves relatedArtifactId slug to artifact UUID", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("env-t391-outbox-art");
    const projectId = ProjectId.make("mcp:proj-t391-outbox-art");
    const coordId = ThreadId.make("thread-t391-outbox-coord");
    const scope = makeScope(environmentId, coordId);

    yield* Effect.gen(function* () {
      const hub = yield* ProjectHubService.ProjectHubService;
      const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
      const toolkit = yield* ProjectHubToolkit;
      yield* hub.enable({ projectId, createCoordinatorThread: false });
      yield* configService.updateExisting({ projectId, coordinatorThreadId: coordId });

      const pub = yield* callTool(toolkit, scope, "project_artifact", {
        action: "publish",
        slug: "launch-summary",
        title: "Launch Summary",
        kind: "markdown",
        content: "# Ready",
      });
      expect(pub.isFailure).toBe(false);
      const artifactId = (pub.result as { readonly artifact: { readonly id: string } }).artifact.id;

      const notified = yield* callTool(toolkit, scope, "project_hub", {
        action: "notify_user",
        title: "Review summary",
        body: "Published launch summary.",
        relatedArtifactId: "launch-summary",
      });
      expect(notified.isFailure).toBe(false);
      expect(
        (notified.result as { readonly outboxMessage: { readonly relatedArtifactId: string } })
          .outboxMessage.relatedArtifactId,
      ).toBe(artifactId);

      const unknownArtifactErr = failureMessage(
        yield* callTool(toolkit, scope, "project_hub", {
          action: "notify_user",
          title: "Broken link",
          body: "Should reject unknown artifact slug.",
          relatedArtifactId: "no-such-slug",
        }),
      );
      expect(unknownArtifactErr).toContain("was not found in this Project Hub");
    }).pipe(Effect.provide(makeTestLayer(projectId, {}, "outbox-art")));
  }),
);

it.effect(
  "project_board in-review tasks report review ownership instead of misleading leaseToken errors",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env-t391-in-review");
      const projectId = ProjectId.make("mcp:proj-t391-in-review");
      const workerId = ThreadId.make("thread-t391-author");
      const scope = makeScope(environmentId, workerId);

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        const toolkit = yield* ProjectHubToolkit;
        yield* hub.enable({ projectId, createCoordinatorThread: false });

        const created = yield* callTool(toolkit, scope, "project_board", {
          action: "create_task",
          title: "Review state messaging",
        });
        const taskId = (created.result as { readonly task: { readonly id: string } }).task.id;
        yield* callTool(toolkit, scope, "project_board", { action: "claim_task", taskId });
        const delivered = yield* callTool(toolkit, scope, "project_board", {
          action: "complete_task",
          taskId,
          linkedBranch: "feat/in-review-msg",
          headSha: "abcdef1",
          resultSummary: "Delivered for review",
        });
        expect(delivered.isFailure).toBe(false);
        const deliveryId = (
          delivered.result as {
            readonly task: { readonly review: { readonly deliveryId: string } };
          }
        ).task.review.deliveryId;

        const updateErr = failureMessage(
          yield* callTool(toolkit, scope, "project_board", {
            action: "update_task",
            taskId,
            priority: 2,
          }),
        );
        expect(updateErr).toContain("in review");
        expect(updateErr).not.toContain("pass the matching leaseToken");

        const renewErr = failureMessage(
          yield* callTool(toolkit, scope, "project_board", {
            action: "renew_lease",
            taskId,
          }),
        );
        expect(renewErr).toContain("in review");
        expect(renewErr).toContain("no active lease to renew");

        const failErr = failureMessage(
          yield* callTool(toolkit, scope, "project_board", {
            action: "fail_task",
            taskId,
            resultSummary: "Failed during review",
          }),
        );
        expect(failErr).toContain("in review");
        expect(failErr).not.toContain("pass the matching leaseToken");

        const landErr = failureMessage(
          yield* callTool(toolkit, scope, "project_board", {
            action: "complete_task",
            taskId,
            land: true,
            deliveryId,
            leaseToken: "stale-token",
          }),
        );
        expect(landErr).toContain("only the local Coordinator (omit `leaseToken`) can land");
        expect(landErr).not.toContain("pass the matching leaseToken");
      }).pipe(Effect.provide(makeTestLayer(projectId, {}, "in-review")));
    }),
);

it.effect(
  "project_board list_tasks honors labels (including pagination) and claim_task honors singular label",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env-t391-labels");
      const projectId = ProjectId.make("mcp:proj-t391-labels");
      const workerId = ThreadId.make("thread-t391-labels");
      const scope = makeScope(environmentId, workerId);

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        const toolkit = yield* ProjectHubToolkit;
        yield* hub.enable({ projectId, createCoordinatorThread: false });

        yield* callTool(toolkit, scope, "project_board", {
          action: "create_task",
          title: "Bug only",
          labels: ["bug"],
        });
        yield* callTool(toolkit, scope, "project_board", {
          action: "create_task",
          title: "Bug and MCP 1",
          labels: ["bug", "mcp"],
        });
        yield* callTool(toolkit, scope, "project_board", {
          action: "create_task",
          title: "Bug and MCP 2",
          labels: ["bug", "mcp"],
        });

        const page1 = yield* callTool(toolkit, scope, "project_board", {
          action: "list_tasks",
          labels: ["bug", "mcp"],
          limit: 1,
        });
        expect(page1.isFailure).toBe(false);
        const page1Data = page1.result as {
          readonly tasks: ReadonlyArray<{ readonly title: string }>;
          readonly nextCursor: string | null;
          readonly totalCount: number;
        };
        expect(page1Data.totalCount).toBe(2);
        expect(page1Data.tasks.map((t) => t.title)).toEqual(["Bug and MCP 1"]);
        expect(page1Data.nextCursor).not.toBeNull();

        const page2 = yield* callTool(toolkit, scope, "project_board", {
          action: "list_tasks",
          labels: ["mcp", "bug"],
          cursor: page1Data.nextCursor!,
          limit: 1,
        });
        expect(page2.isFailure).toBe(false);
        expect(
          (page2.result as { readonly tasks: ReadonlyArray<{ readonly title: string }> }).tasks.map(
            (t) => t.title,
          ),
        ).toEqual(["Bug and MCP 2"]);

        const claimed = yield* callTool(toolkit, scope, "project_board", {
          action: "claim_task",
          label: "mcp",
        });
        expect(claimed.isFailure).toBe(false);
        expect(
          (claimed.result as { readonly claim: { readonly task: { readonly title: string } } })
            .claim.task.title,
        ).toBe("Bug and MCP 1");
      }).pipe(Effect.provide(makeTestLayer(projectId, {}, "labels")));
    }),
);

it.effect(
  "project_board read_channel and list_tasks report available channels on invalid channelId and create_task validates initial status",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env-t391-board-validate");
      const projectId = ProjectId.make("mcp:proj-t391-board-validate");
      const workerId = ThreadId.make("thread-t391-board-validate");
      const scope = makeScope(environmentId, workerId);

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        const toolkit = yield* ProjectHubToolkit;
        yield* hub.enable({ projectId, createCoordinatorThread: false });

        const badRead = failureMessage(
          yield* callTool(toolkit, scope, "project_board", {
            action: "read_channel",
            channelId: "reviews",
          }),
        );
        expect(badRead).toContain("Available channels:");
        expect(badRead).toContain("channelName");

        const badList = failureMessage(
          yield* callTool(toolkit, scope, "project_board", {
            action: "list_tasks",
            channelId: "nonexistent-channel-id",
          }),
        );
        expect(badList).toContain("Available channels:");

        const waitingTask = yield* callTool(toolkit, scope, "project_board", {
          action: "create_task",
          title: "Explicit waiting task",
          status: "waiting",
        });
        expect(waitingTask.isFailure).toBe(false);
        expect(
          (waitingTask.result as { readonly task: { readonly status: string } }).task.status,
        ).toBe("waiting");

        const badStatus = failureMessage(
          yield* callTool(toolkit, scope, "project_board", {
            action: "create_task",
            title: "Cannot create completed",
            status: "completed",
          }),
        );
        expect(badStatus).toContain('only supports initial `status` of `"ready"` or `"waiting"`');
      }).pipe(Effect.provide(makeTestLayer(projectId, {}, "board-validate")));
    }),
);

it.effect(
  "project_artifact list honors tags array and feedback publish defaults kind, rejects conflicts, and forwards metadata",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env-t391-artifacts");
      const projectId = ProjectId.make("mcp:proj-t391-artifacts");
      const workerId = ThreadId.make("thread-t391-artifacts");
      const scope = makeScope(environmentId, workerId);

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        const toolkit = yield* ProjectHubToolkit;
        yield* hub.enable({ projectId, createCoordinatorThread: false });

        yield* callTool(toolkit, scope, "project_artifact", {
          action: "publish",
          slug: "spec-doc",
          title: "Spec",
          kind: "markdown",
          tags: ["spec", "mcp"],
          content: "# Spec",
        });
        yield* callTool(toolkit, scope, "project_artifact", {
          action: "publish",
          slug: "report-doc",
          title: "Report",
          kind: "markdown",
          tags: ["report"],
          content: "# Report",
        });

        const byTags = yield* callTool(toolkit, scope, "project_artifact", {
          action: "list",
          tags: ["spec", "mcp"],
        });
        expect(byTags.isFailure).toBe(false);
        expect(
          (
            byTags.result as { readonly artifacts: ReadonlyArray<{ readonly slug: string }> }
          ).artifacts.map((a) => a.slug),
        ).toEqual(["spec-doc"]);

        const feedbackBrief = {
          change: "Align header",
          notes: "Wraps on mobile",
          expected: "Single line",
          caption: "Header",
          width: 1280,
          height: 720,
          marks: [],
        };

        const conflict = failureMessage(
          yield* callTool(toolkit, scope, "project_artifact", {
            action: "publish",
            slug: "bad-feedback",
            title: "Bad Feedback",
            feedback: feedbackBrief,
            content: "Conflicting inline content",
          }),
        );
        expect(conflict).toContain("only one of");

        const wrongKind = failureMessage(
          yield* callTool(toolkit, scope, "project_artifact", {
            action: "publish",
            slug: "wrong-kind-feedback",
            title: "Wrong Kind Feedback",
            kind: "html",
            feedback: feedbackBrief,
          }),
        );
        expect(wrongKind).toContain('"markdown"');

        const publishedFeedback = yield* callTool(toolkit, scope, "project_artifact", {
          action: "publish",
          slug: "good-feedback",
          title: "Good Feedback",
          summary: "Header polish",
          tags: ["ui", "feedback"],
          pinned: true,
          feedback: feedbackBrief,
        });
        expect(publishedFeedback.isFailure).toBe(false);
        expect(
          (
            publishedFeedback.result as {
              readonly artifact: {
                readonly kind: string;
                readonly summary: string;
                readonly tags: ReadonlyArray<string>;
                readonly pinned: boolean;
              };
            }
          ).artifact,
        ).toMatchObject({
          kind: "markdown",
          summary: "Header polish",
          tags: ["ui", "feedback"],
          pinned: true,
        });
      }).pipe(Effect.provide(makeTestLayer(projectId, {}, "artifacts")));
    }),
);

it.effect(
  "Hub MCP not-found and field-name errors include actionable recovery hints across project_hub, project_memory, and project_artifact",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env-t391-hints");
      const projectId = ProjectId.make("mcp:proj-t391-hints");
      const coordId = ThreadId.make("thread-t391-hints-coord");
      const scope = makeScope(environmentId, coordId);

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
        const toolkit = yield* ProjectHubToolkit;
        yield* hub.enable({ projectId, createCoordinatorThread: false });
        yield* configService.updateExisting({ projectId, coordinatorThreadId: coordId });

        const missingTimer = failureMessage(
          yield* callTool(toolkit, scope, "project_hub", {
            action: "cancel_timer",
            timerId: "missing-timer-id",
          }),
        );
        expect(missingTimer).toContain("project_hub list_timers");

        const missingInbox = failureMessage(
          yield* callTool(toolkit, scope, "project_hub", {
            action: "status",
            inboxEventId: "missing-inbox-id",
          }),
        );
        expect(missingInbox).toContain("project_hub status");

        const missingMemory = failureMessage(
          yield* callTool(toolkit, scope, "project_memory", {
            action: "read",
            relPath: "facts/does-not-exist.md",
          }),
        );
        expect(missingMemory).toContain("project_memory list");

        const missingHabit = failureMessage(
          yield* callTool(toolkit, scope, "project_memory", {
            action: "keep_habit",
            habitId: "missing-habit-id",
          }),
        );
        expect(missingHabit).toContain("project_memory list_habits");

        const missingRequest = failureMessage(
          yield* callTool(toolkit, scope, "project_memory", {
            action: "reopen_request",
            requestId: "R-999",
          }),
        );
        expect(missingRequest).toContain("MEMORY.md");

        const appendWithContent = failureMessage(
          yield* callTool(toolkit, scope, "project_memory", {
            action: "append",
            relPath: "MEMORY.md",
            content: "wrong field name",
          }),
        );
        expect(appendWithContent).toContain("pass `text`, not `content`");

        const writeWithText = failureMessage(
          yield* callTool(toolkit, scope, "project_memory", {
            action: "write",
            relPath: "facts/new.md",
            text: "wrong field name",
          }),
        );
        expect(writeWithText).toContain("pass `content`, not `text`");

        yield* callTool(toolkit, scope, "project_artifact", {
          action: "publish",
          slug: "v1-only",
          title: "V1 Only",
          kind: "markdown",
          content: "# V1",
        });
        const missingVersion = failureMessage(
          yield* callTool(toolkit, scope, "project_artifact", {
            action: "read",
            artifactIdOrSlug: "v1-only",
            version: 99,
          }),
        );
        expect(missingVersion).toContain("project_artifact history");
      }).pipe(Effect.provide(makeTestLayer(projectId, {}, "hints")));
    }),
);
