import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EnvironmentId, NodeId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpDelegateTaskInput } from "@t3tools/contracts/orchestratorMcp";
import type {
  ProjectHubConfig,
  ProjectHubWorkerModelPreferences,
} from "@t3tools/contracts/projectHub";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { ProjectHubStorageError } from "../projectHub/ProjectHubErrors.ts";
import * as ProjectHubService from "../projectHub/ProjectHubService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ServerSettings from "../serverSettings.ts";
import { ServerConfig } from "../config.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const now = DateTime.makeUnsafe(1_700_000_000_000);
const localEnvironmentId = EnvironmentId.make("env-local");
const remoteEnvironmentId = EnvironmentId.make("env-remote");
const projectId = ProjectId.make("project-hub-prefs");
const parentThreadId = ThreadId.make("thread:project:mcp%3Ahub-prefs:coord");
const parentRunId = RunId.make("run:parent");
const parentNodeId = NodeId.make("node:parent");

const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
const codexInstanceId = ProviderInstanceId.make("codex");
const antigravityInstanceId = ProviderInstanceId.make("antigravity");

const parentSelection: ModelSelection = {
  instanceId: claudeInstanceId,
  model: "claude-opus-4-6",
};

const implPreference: ModelSelection = {
  instanceId: antigravityInstanceId,
  model: "gemini-4-neon",
  options: [
    { id: "thought_level", value: "high" },
    { id: "fastMode", value: false },
  ],
};

const reviewPreference: ModelSelection = {
  instanceId: codexInstanceId,
  model: "gpt-6.2-sol",
  options: [{ id: "reasoningEffort", value: "high" }],
};

const makeProviders = (options?: {
  readonly codexDisabled?: boolean;
  readonly antigravityModels?: ReadonlyArray<{
    readonly slug: string;
    readonly name: string;
    readonly isCustom: boolean;
    readonly capabilities?: unknown;
  }>;
}): ReadonlyArray<ServerProvider> =>
  [
    {
      instanceId: claudeInstanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude Code",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-03T12:00:00.000Z",
      models: [
        { slug: "claude-opus-4-6", name: "Claude Opus 4.6", isCustom: false, capabilities: null },
        {
          slug: "claude-sonnet-4-6",
          name: "Claude Sonnet 4.6",
          isCustom: false,
          capabilities: null,
        },
      ],
    },
    {
      instanceId: antigravityInstanceId,
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Antigravity",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-03T12:00:00.000Z",
      models: options?.antigravityModels ?? [
        {
          slug: "gemini-4-neon",
          name: "Gemini 4 Neon",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "thought_level",
                label: "Thinking",
                type: "select",
                role: "reasoning",
                options: [
                  { id: "low", label: "Low" },
                  { id: "medium", label: "Medium" },
                  { id: "high", label: "High" },
                ],
              },
              {
                id: "fastMode",
                label: "Fast mode",
                type: "boolean",
              },
            ],
          },
        },
      ],
    },
    {
      instanceId: codexInstanceId,
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex",
      enabled: options?.codexDisabled !== true,
      installed: true,
      version: null,
      status: options?.codexDisabled === true ? "disabled" : "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-03T12:00:00.000Z",
      models: [
        {
          slug: "gpt-6.2-sol",
          name: "GPT-6.2 Sol",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning",
                type: "select",
                role: "reasoning",
                options: [
                  { id: "low", label: "Low" },
                  { id: "medium", label: "Medium" },
                  { id: "high", label: "High" },
                ],
              },
            ],
          },
        },
        {
          slug: "gpt-6.1-sol",
          name: "GPT-6.1 Sol",
          isCustom: false,
          capabilities: null,
        },
      ],
    },
  ] as unknown as ReadonlyArray<ServerProvider>;

const makeScope = (overrides?: Partial<McpInvocationScope>): McpInvocationScope => ({
  environmentId: localEnvironmentId,
  requestNamespace: "provider-session-hub-prefs",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session-hub-prefs",
    providerInstanceId: claudeInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
  ...overrides,
});

const makeHubConfig = (
  workerModelPreferences: ProjectHubWorkerModelPreferences,
  enabled = true,
): ProjectHubConfig =>
  ({
    projectId,
    enabled,
    goal: "Ship cleanly",
    coordinatorThreadId: parentThreadId,
    coordinatorModelSelection: parentSelection,
    workerModelPreferences,
  }) as unknown as ProjectHubConfig;

interface HarnessOptions {
  readonly hubConfig?: ProjectHubConfig | null;
  readonly hubGetConfigError?: ProjectHubStorageError;
  readonly omitHubService?: boolean;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly disabledForProject?: ReadonlySet<ProviderInstanceId>;
  readonly parentSelection?: ModelSelection;
  readonly parentRuntimeMode?: RuntimeMode;
}

const makeHarness = (options: HarnessOptions = {}) =>
  Effect.gen(function* () {
    const dispatchedSelections = yield* Ref.make<ReadonlyArray<ModelSelection>>([]);
    const dispatchedRuntimeModes = yield* Ref.make<ReadonlyArray<RuntimeMode>>([]);
    const remoteCalls = yield* Ref.make<
      ReadonlyArray<
        OrchestratorMcpDelegateTaskInput & {
          readonly target: NonNullable<OrchestratorMcpDelegateTaskInput["target"]> & {
            readonly environmentId: EnvironmentId;
          };
        }
      >
    >([]);
    const subagents = new Map<NodeId, OrchestrationV2Subagent>();
    const childSelections = new Map<ThreadId, ModelSelection>();
    const receipts = new Map<string, unknown>();
    let seq = 0;

    const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(
      options.providers ?? makeProviders(),
    );
    const disabledForProject = options.disabledForProject ?? new Set<ProviderInstanceId>();
    const effectiveParentSelection = options.parentSelection ?? parentSelection;
    const effectiveParentRuntimeMode = options.parentRuntimeMode ?? "full-access";

    const makeParentProjection = (): OrchestrationV2ThreadProjection =>
      ({
        thread: {
          id: parentThreadId,
          projectId,
          title: "Coordinator",
          modelSelection: effectiveParentSelection,
          runtimeMode: effectiveParentRuntimeMode,
          interactionMode: "default",
          branch: "main",
          worktreePath: null,
          activeProviderThreadId: null,
          archivedAt: null,
          deletedAt: null,
          providerInstanceId: effectiveParentSelection.instanceId,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: parentThreadId,
          },
          createdBy: "user",
          creationSource: "web",
          createdAt: now,
          updatedAt: now,
        },
        runs: [
          {
            id: parentRunId,
            threadId: parentThreadId,
            rootNodeId: parentNodeId,
            providerInstanceId: effectiveParentSelection.instanceId,
            runtimeMode: effectiveParentRuntimeMode,
            interactionMode: "default",
            ordinal: 1,
            status: "running",
            modelSelection: effectiveParentSelection,
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            errorMessage: null,
          } as unknown as OrchestrationV2Run,
        ],
        visibleTurnItems: [],
        providerTurns: [],
        runtimeRequests: [],
        messages: [],
        contextTransfers: [],
        subagents: [...subagents.values()],
        providerThreads: [],
        updatedAt: now,
      }) as unknown as OrchestrationV2ThreadProjection;

    const hubLayer =
      options.omitHubService === true
        ? Layer.empty
        : Layer.succeed(ProjectHubService.ProjectHubService, {
            getConfig: () =>
              options.hubGetConfigError !== undefined
                ? Effect.fail(options.hubGetConfigError)
                : Effect.succeed(options.hubConfig ?? null),
            consumeReviewRound: () => Effect.succeed({ enforced: false as const }),
          } as unknown as ProjectHubService.ProjectHubService["Service"]);

    const layer = OrchestratorMcpService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          hubLayer,
          Layer.succeed(ProviderUsageAnalytics.ProviderTurnAnalytics, {
            runStarted: () => Effect.void,
            turnCompleted: () => Effect.void,
            runSettled: () => Effect.void,
            recordDelegateRole: () => Effect.void,
            getDelegateRole: () => Effect.undefined,
          }),
          NodeCrypto.layer,
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-worker-model-prefs-test-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
          NodeSqliteClient.layer({ filename: ":memory:" }),
          Layer.mock(GitVcsDriver.GitVcsDriver)({}),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: (commandId) => Effect.succeed(receipts.has(String(commandId))),
            assertProviderInstanceEnabled: () => Effect.void,
            getThreadShell: () => Effect.succeed(makeParentProjection().thread as never),
            getThreadRecords: (threadId) =>
              Effect.sync(() => {
                if (threadId === parentThreadId) return makeParentProjection();
                const childSelection = childSelections.get(threadId) ?? effectiveParentSelection;
                return {
                  ...makeParentProjection(),
                  thread: {
                    ...makeParentProjection().thread,
                    id: threadId,
                    modelSelection: childSelection,
                    providerInstanceId: childSelection.instanceId,
                    lineage: {
                      parentThreadId,
                      relationshipToParent: "subagent",
                      rootThreadId: parentThreadId,
                    },
                  },
                  runs: [],
                  subagents: [],
                } as unknown as OrchestrationV2ThreadProjection;
              }),
            isProviderInstanceEnabledForProject: ({ instanceId }) =>
              Effect.succeed(!disabledForProject.has(instanceId)),
            dispatch: (command) =>
              Effect.gen(function* () {
                const req = command as {
                  readonly commandId: string;
                  readonly task: string;
                  readonly modelSelection: ModelSelection;
                  readonly runtimeMode: RuntimeMode;
                };
                const existing = receipts.get(String(req.commandId));
                if (existing !== undefined) {
                  return existing as never;
                }
                yield* Ref.update(dispatchedSelections, (list) => [...list, req.modelSelection]);
                yield* Ref.update(dispatchedRuntimeModes, (list) => [...list, req.runtimeMode]);
                const childId = ThreadId.make(`thread:delegated-task:child-${++seq}`);
                const taskId = NodeId.make(`node:subagent-${seq}`);
                childSelections.set(childId, req.modelSelection);
                const subagent: OrchestrationV2Subagent = {
                  id: taskId,
                  threadId: parentThreadId,
                  runId: parentRunId,
                  parentNodeId,
                  origin: "app_owned",
                  childThreadId: childId,
                  driver: ProviderDriverKind.make(String(req.modelSelection.instanceId)),
                  providerInstanceId: req.modelSelection.instanceId,
                  model: req.modelSelection.model,
                  prompt: req.task,
                  title: "Child",
                  status: "running",
                  result: null,
                  completionDelivery: { state: "pending" },
                  createdAt: now,
                  updatedAt: now,
                } as unknown as OrchestrationV2Subagent;
                subagents.set(taskId, subagent);
                const response = {
                  storedEvents: [
                    {
                      sequence: seq,
                      commandId: req.commandId,
                      event: { type: "subagent.updated", payload: subagent },
                    },
                  ],
                };
                receipts.set(String(req.commandId), response);
                return response as never;
              }),
            delegatedTaskResultPending: () => Effect.succeed(false),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Ref.get(providersRef),
            refreshInstance: () => Ref.get(providersRef),
          }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () =>
              Ref.get(providersRef).pipe(
                Effect.map((list) => list.map((provider) => provider.instanceId)),
              ),
          }),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({
            delegate: (_scope, input) =>
              Effect.gen(function* () {
                yield* Ref.update(remoteCalls, (calls) => [...calls, input]);
                const taskId = NodeId.make(`node:remote-${++seq}`);
                const subagent: OrchestrationV2Subagent = {
                  id: taskId,
                  threadId: parentThreadId,
                  runId: parentRunId,
                  parentNodeId,
                  origin: "app_owned",
                  childThreadId: null,
                  remoteChild: {
                    environmentId: input.target.environmentId,
                    threadId: ThreadId.make(`thread:remote-${seq}`),
                    label: "Remote",
                  },
                  driver: ProviderDriverKind.make("claudeAgent"),
                  providerInstanceId: claudeInstanceId,
                  model: input.target.model ?? effectiveParentSelection.model,
                  prompt: input.task,
                  title: "Remote Child",
                  status: "running",
                  result: null,
                  completionDelivery: { state: "pending" },
                  createdAt: now,
                  updatedAt: now,
                } as unknown as OrchestrationV2Subagent;
                subagents.set(taskId, subagent);
                return { taskId };
              }),
            runStatus: () => Effect.succeed("running" as const),
          }),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        ),
      ),
    );

    return { layer, dispatchedSelections, dispatchedRuntimeModes, remoteCalls, providersRef };
  });

describe("OrchestratorMcpService Hub workerModelPreferences", () => {
  it.effect(
    "auto-applies workerModelPreferences by role (review -> review; all other/omitted -> implementation) and preserves target.options overrides",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          hubConfig: makeHubConfig({
            implementation: implPreference,
            review: reviewPreference,
          }),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scope = makeScope();

          const reviewResult = yield* service.delegateTask(scope, {
            task: "Review the diff",
            role: "review",
          });
          expect(reviewResult.providerInstanceId).toBe(codexInstanceId);
          expect(reviewResult.model).toBe("gpt-6.2-sol");
          expect(reviewResult.options).toEqual([{ id: "reasoningEffort", value: "high" }]);
          expect(reviewResult.preferenceOverride).toBeUndefined();

          const nonReviewRoles = [
            "implementation",
            "research",
            "design",
            "test",
            "general",
            undefined,
          ] as const;
          for (const role of nonReviewRoles) {
            const res = yield* service.delegateTask(scope, {
              task: `Work for ${role ?? "omitted"}`,
              ...(role === undefined ? {} : { role }),
            });
            expect(res.providerInstanceId).toBe(antigravityInstanceId);
            expect(res.model).toBe("gemini-4-neon");
            expect(res.options).toEqual([
              { id: "thought_level", value: "high" },
              { id: "fastMode", value: false },
            ]);
            expect(res.preferenceOverride).toBeUndefined();
          }

          // Local environmentId matching scope.environmentId still auto-applies Hub preferences.
          const explicitLocalEnv = yield* service.delegateTask(scope, {
            task: "Local env review",
            role: "review",
            target: { environmentId: localEnvironmentId },
          });
          expect(explicitLocalEnv.providerInstanceId).toBe(codexInstanceId);
          expect(explicitLocalEnv.model).toBe("gpt-6.2-sol");
          expect(explicitLocalEnv.preferenceOverride).toBeUndefined();

          // Caller target.options overrides matching option id while keeping other preference options.
          const mergedOptions = yield* service.delegateTask(scope, {
            task: "Override thinking level",
            role: "implementation",
            target: { options: [{ id: "thought_level", value: "medium" }] },
          });
          expect(mergedOptions.providerInstanceId).toBe(antigravityInstanceId);
          expect(mergedOptions.model).toBe("gemini-4-neon");
          expect(mergedOptions.options).toEqual([
            { id: "fastMode", value: false },
            { id: "thought_level", value: "medium" },
          ]);
          expect(mergedOptions.preferenceOverride).toBeUndefined();

          // Explicit empty options clears preference options without overriding model/provider.
          const clearedOptions = yield* service.delegateTask(scope, {
            task: "Clear options",
            role: "review",
            target: { options: [] },
          });
          expect(clearedOptions.providerInstanceId).toBe(codexInstanceId);
          expect(clearedOptions.model).toBe("gpt-6.2-sol");
          expect(clearedOptions.options).toEqual([]);
          expect(clearedOptions.preferenceOverride).toBeUndefined();
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "lets explicit target override workerModelPreferences and attaches preferenceOverride only when resolved provider/model differs",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          hubConfig: makeHubConfig({
            implementation: implPreference,
            review: reviewPreference,
          }),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scope = makeScope();

          // Explicit override to a different provider/model returns preferenceOverride.
          const overridden = yield* service.delegateTask(scope, {
            task: "Review with Claude",
            role: "review",
            target: {
              providerInstanceId: claudeInstanceId,
              model: "claude-sonnet-4-6",
            },
          });
          expect(overridden.providerInstanceId).toBe(claudeInstanceId);
          expect(overridden.model).toBe("claude-sonnet-4-6");
          expect(overridden.preferenceOverride).toEqual({
            role: "review",
            configured: {
              providerInstanceId: codexInstanceId,
              model: "gpt-6.2-sol",
              options: [{ id: "reasoningEffort", value: "high" }],
            },
            requested: {
              providerInstanceId: claudeInstanceId,
              model: "claude-sonnet-4-6",
            },
          });

          // Explicit override with omitted role reports role: "general" against implementation slot.
          const omittedRoleOverride = yield* service.delegateTask(scope, {
            task: "Quick task on Codex",
            target: {
              providerInstanceId: codexInstanceId,
              model: "gpt-6.1-sol",
            },
          });
          expect(omittedRoleOverride.preferenceOverride).toEqual({
            role: "general",
            configured: {
              providerInstanceId: antigravityInstanceId,
              model: "gemini-4-neon",
              options: [
                { id: "thought_level", value: "high" },
                { id: "fastMode", value: false },
              ],
            },
            requested: {
              providerInstanceId: codexInstanceId,
              model: "gpt-6.1-sol",
            },
          });

          // Explicit target matching configured provider/model omits preferenceOverride.
          const matchingExplicit = yield* service.delegateTask(scope, {
            task: "Explicitly pass review preference",
            role: "review",
            target: {
              providerInstanceId: codexInstanceId,
              model: "gpt-6.2-sol",
            },
          });
          expect(matchingExplicit.providerInstanceId).toBe(codexInstanceId);
          expect(matchingExplicit.model).toBe("gpt-6.2-sol");
          expect(matchingExplicit.preferenceOverride).toBeUndefined();

          // Explicit driverKind-only override also wins and reports preferenceOverride when different.
          const driverOverride = yield* service.delegateTask(scope, {
            task: "Use claude driver",
            role: "review",
            target: {
              driverKind: ProviderDriverKind.make("claudeAgent"),
            },
          });
          expect(driverOverride.providerInstanceId).toBe(claudeInstanceId);
          expect(driverOverride.preferenceOverride?.role).toBe("review");
          expect(driverOverride.preferenceOverride?.requested.providerInstanceId).toBe(
            claudeInstanceId,
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "fails open gracefully to inherited defaults when preferred provider/model is unavailable or disabled for the project",
    () =>
      Effect.gen(function* () {
        // 1. Preferred review provider disabled globally; preferred implementation model missing.
        const unavailableHarness = yield* makeHarness({
          hubConfig: makeHubConfig({
            implementation: implPreference,
            review: reviewPreference,
          }),
          providers: makeProviders({
            codexDisabled: true,
            antigravityModels: [
              { slug: "other-model", name: "Other Model", isCustom: false, capabilities: null },
            ],
          }),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scope = makeScope();

          const reviewFallback = yield* service.delegateTask(scope, {
            task: "Review while codex disabled",
            role: "review",
          });
          expect(reviewFallback.providerInstanceId).toBe(claudeInstanceId);
          expect(reviewFallback.model).toBe("claude-opus-4-6");
          expect(reviewFallback.preferenceOverride).toBeUndefined();

          const implFallback = yield* service.delegateTask(scope, {
            task: "Implement while preferred model missing",
            role: "implementation",
          });
          expect(implFallback.providerInstanceId).toBe(claudeInstanceId);
          expect(implFallback.model).toBe("claude-opus-4-6");
          expect(implFallback.preferenceOverride).toBeUndefined();
        }).pipe(Effect.provide(unavailableHarness.layer));

        // 2. Preferred provider disabled for this specific project.
        const projectDisabledHarness = yield* makeHarness({
          hubConfig: makeHubConfig({
            implementation: implPreference,
            review: reviewPreference,
          }),
          disabledForProject: new Set([codexInstanceId]),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scope = makeScope();

          const reviewFallback = yield* service.delegateTask(scope, {
            task: "Review while codex disabled for project",
            role: "review",
          });
          expect(reviewFallback.providerInstanceId).toBe(claudeInstanceId);
          expect(reviewFallback.model).toBe("claude-opus-4-6");
          expect(reviewFallback.preferenceOverride).toBeUndefined();
        }).pipe(Effect.provide(projectDisabledHarness.layer));

        // 3. Hub config storage error fails open without crashing delegate_task.
        const errorHarness = yield* makeHarness({
          hubGetConfigError: new ProjectHubStorageError({
            operation: "getConfig",
            cause: new Error("db locked"),
          }),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(makeScope(), {
            task: "Implement during transient hub read error",
            role: "implementation",
          });
          expect(result.providerInstanceId).toBe(claudeInstanceId);
          expect(result.model).toBe("claude-opus-4-6");
          expect(result.preferenceOverride).toBeUndefined();
        }).pipe(Effect.provide(errorHarness.layer));
      }),
  );

  it.effect(
    "does not leak local Hub workerModelPreferences into remote environment delegations",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          hubConfig: makeHubConfig({
            implementation: implPreference,
            review: reviewPreference,
          }),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(makeScope(), {
            task: "Run on remote environment",
            role: "review",
            target: { environmentId: remoteEnvironmentId },
          });
          expect(result.preferenceOverride).toBeUndefined();
          const calls = yield* Ref.get(harness.remoteCalls);
          expect(calls).toHaveLength(1);
          expect(calls[0]?.target).toEqual({ environmentId: remoteEnvironmentId });
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "surfaces workerModelPreferences in orchestrator_capabilities on enabled Hub threads and omits on non-Hub threads and remote queries",
    () =>
      Effect.gen(function* () {
        // Enabled Hub with both preferences configured.
        const fullHarness = yield* makeHarness({
          hubConfig: makeHubConfig({
            implementation: implPreference,
            review: reviewPreference,
          }),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scope = makeScope();

          const localCaps = yield* service.capabilities(scope);
          expect(localCaps.workerModelPreferences).toEqual({
            implementation: {
              providerInstanceId: antigravityInstanceId,
              model: "gemini-4-neon",
              options: [
                { id: "thought_level", value: "high" },
                { id: "fastMode", value: false },
              ],
            },
            review: {
              providerInstanceId: codexInstanceId,
              model: "gpt-6.2-sol",
              options: [{ id: "reasoningEffort", value: "high" }],
            },
            note: expect.stringContaining("Omit `target` on `delegate_task`"),
          });

          // Explicit local environmentId still surfaces Hub preferences.
          const explicitLocalCaps = yield* service.capabilities(scope, {
            environmentId: localEnvironmentId,
          });
          expect(explicitLocalCaps.workerModelPreferences).toEqual(
            localCaps.workerModelPreferences,
          );

          // Remote environmentId query must NOT leak local Hub preferences.
          const remoteCaps = yield* service.capabilities(scope, {
            environmentId: remoteEnvironmentId,
          });
          expect(remoteCaps.workerModelPreferences).toBeUndefined();

          // Outside/linked client without thread scope must NOT leak project preferences.
          const outsideCaps = yield* service.capabilities(
            makeScope({
              thread: undefined,
              client: {
                sessionId: "linked-1",
                label: "Remote Peer",
                access: "full-access",
                linked: true,
              },
            }),
          );
          expect(outsideCaps.workerModelPreferences).toBeUndefined();
        }).pipe(Effect.provide(fullHarness.layer));

        // Partial configuration (only review set) omits implementation slot.
        const partialHarness = yield* makeHarness({
          hubConfig: makeHubConfig({
            implementation: null,
            review: reviewPreference,
          }),
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const caps = yield* service.capabilities(makeScope());
          expect(caps.workerModelPreferences?.implementation).toBeUndefined();
          expect(caps.workerModelPreferences?.review).toEqual({
            providerInstanceId: codexInstanceId,
            model: "gpt-6.2-sol",
            options: [{ id: "reasoningEffort", value: "high" }],
          });
        }).pipe(Effect.provide(partialHarness.layer));

        // Both slots null -> omit workerModelPreferences entirely.
        const emptyPrefsHarness = yield* makeHarness({
          hubConfig: makeHubConfig({ implementation: null, review: null }),
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const caps = yield* service.capabilities(makeScope());
          expect(caps.workerModelPreferences).toBeUndefined();
        }).pipe(Effect.provide(emptyPrefsHarness.layer));

        // Disabled Hub -> omit workerModelPreferences.
        const disabledHubHarness = yield* makeHarness({
          hubConfig: makeHubConfig(
            { implementation: implPreference, review: reviewPreference },
            false,
          ),
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const caps = yield* service.capabilities(makeScope());
          expect(caps.workerModelPreferences).toBeUndefined();
        }).pipe(Effect.provide(disabledHubHarness.layer));

        // Non-Hub thread (no config) -> omit workerModelPreferences.
        const nonHubHarness = yield* makeHarness({ hubConfig: null });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const caps = yield* service.capabilities(makeScope());
          expect(caps.workerModelPreferences).toBeUndefined();
        }).pipe(Effect.provide(nonHubHarness.layer));
      }),
  );

  it.effect(
    "falls back to inherited target when options-only target is incompatible with implicit Hub provider",
    () =>
      Effect.gen(function* () {
        const codexParent: ModelSelection = {
          instanceId: codexInstanceId,
          model: "gpt-6.2-sol",
          options: [{ id: "reasoningEffort", value: "medium" }],
        };
        const harness = yield* makeHarness({
          parentSelection: codexParent,
          hubConfig: makeHubConfig({
            implementation: implPreference,
            review: null,
          }),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scope = makeScope({
            thread: {
              threadId: parentThreadId,
              providerSessionId: "provider-session-hub-prefs",
              providerInstanceId: codexInstanceId,
            },
          });

          // Codex option `reasoningEffort` is invalid on Hub's Antigravity target -> falls back to inherited Codex.
          const fallback = yield* service.delegateTask(scope, {
            task: "Investigate with high reasoning",
            role: "implementation",
            target: { options: [{ id: "reasoningEffort", value: "high" }] },
          });
          expect(fallback.providerInstanceId).toBe(codexInstanceId);
          expect(fallback.model).toBe("gpt-6.2-sol");
          expect(fallback.options).toEqual([{ id: "reasoningEffort", value: "high" }]);
          expect(fallback.preferenceOverride).toBeUndefined();

          // An option invalid on both the implicit Hub target and the inherited provider still rejects.
          const invalid = yield* service
            .delegateTask(scope, {
              task: "Use bogus option",
              role: "implementation",
              target: { options: [{ id: "nonexistentOption", value: "x" }] },
            })
            .pipe(Effect.flip);
          expect(invalid.code).toBe("invalid_request");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "falls back to inherited provider when implicit Hub provider lacks explicit runtimeMode, while rejecting explicit incompatible targets and mode escalations",
    () =>
      Effect.gen(function* () {
        const opencodeInstanceId = ProviderInstanceId.make("opencode");
        const piInstanceId = ProviderInstanceId.make("pi");
        const modeProviders = [
          {
            instanceId: opencodeInstanceId,
            driver: ProviderDriverKind.make("opencode"),
            displayName: "OpenCode",
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-12-03T12:00:00.000Z",
            supportedRuntimeModes: ["approval-required", "auto", "full-access"],
            models: [
              { slug: "opencode-pro", name: "OpenCode Pro", isCustom: false, capabilities: null },
            ],
          },
          {
            instanceId: piInstanceId,
            driver: ProviderDriverKind.make("pi"),
            displayName: "Pi",
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-12-03T12:00:00.000Z",
            supportedRuntimeModes: ["approval-required", "full-access"],
            models: [{ slug: "pi-fast", name: "Pi Fast", isCustom: false, capabilities: null }],
          },
        ] as unknown as ReadonlyArray<ServerProvider>;

        const harness = yield* makeHarness({
          providers: modeProviders,
          parentSelection: { instanceId: opencodeInstanceId, model: "opencode-pro" },
          parentRuntimeMode: "auto",
          hubConfig: makeHubConfig({
            implementation: { instanceId: piInstanceId, model: "pi-fast" },
            review: null,
          }),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scope = makeScope({
            thread: {
              threadId: parentThreadId,
              providerSessionId: "provider-session-hub-prefs",
              providerInstanceId: opencodeInstanceId,
            },
          });

          // Implicit Hub target (Pi) lacks `auto` -> falls back cleanly to inherited OpenCode in `auto`.
          const fallback = yield* service.delegateTask(scope, {
            task: "Run in auto mode",
            role: "implementation",
            runtimeMode: "auto",
          });
          expect(fallback.providerInstanceId).toBe(opencodeInstanceId);
          expect(fallback.model).toBe("opencode-pro");
          expect(fallback.preferenceOverride).toBeUndefined();
          expect(yield* Ref.get(harness.dispatchedRuntimeModes)).toEqual(["auto"]);

          // Explicitly naming Pi with `runtimeMode: "auto"` still rejects.
          const explicitRejected = yield* service
            .delegateTask(scope, {
              task: "Explicit Pi in auto mode",
              role: "implementation",
              runtimeMode: "auto",
              target: { providerInstanceId: piInstanceId, model: "pi-fast" },
            })
            .pipe(Effect.flip);
          expect(explicitRejected.code).toBe("invalid_request");

          // Escalating above the parent's `auto` ceiling rejects immediately even though Hub prefers Pi (which supports `full-access`).
          const escalated = yield* service
            .delegateTask(scope, {
              task: "Escalate mode",
              role: "implementation",
              runtimeMode: "full-access",
            })
            .pipe(Effect.flip);
          expect(escalated.code).toBe("runtime_mode_escalation_denied");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "merges saved Hub options with caller target.options before validation and preserves explicit empty options",
    () =>
      Effect.gen(function* () {
        // (a) Caller passing options: [] or replacing a stale saved Hub option repairs it without falling back.
        const stalePrefHarness = yield* makeHarness({
          hubConfig: makeHubConfig({
            implementation: {
              instanceId: antigravityInstanceId,
              model: "gemini-4-neon",
              options: [{ id: "removed_legacy_option", value: "old" }],
            },
            review: {
              instanceId: codexInstanceId,
              model: "gpt-6.2-sol",
              options: [{ id: "reasoningEffort", value: "removed_tier" }],
            },
          }),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scope = makeScope();

          const clearedStale = yield* service.delegateTask(scope, {
            task: "Clear stale Hub option",
            role: "implementation",
            target: { options: [] },
          });
          expect(clearedStale.providerInstanceId).toBe(antigravityInstanceId);
          expect(clearedStale.model).toBe("gemini-4-neon");
          expect(clearedStale.options).toEqual([]);

          const replacedStale = yield* service.delegateTask(scope, {
            task: "Replace stale Hub option value",
            role: "review",
            target: { options: [{ id: "reasoningEffort", value: "high" }] },
          });
          expect(replacedStale.providerInstanceId).toBe(codexInstanceId);
          expect(replacedStale.model).toBe("gpt-6.2-sol");
          expect(replacedStale.options).toEqual([{ id: "reasoningEffort", value: "high" }]);
        }).pipe(Effect.provide(stalePrefHarness.layer));

        // (b) Saved Hub options: [] clears inherited parent options when provider/model match.
        const antigravityParent: ModelSelection = {
          instanceId: antigravityInstanceId,
          model: "gemini-4-neon",
          options: [
            { id: "thought_level", value: "high" },
            { id: "fastMode", value: true },
          ],
        };
        const clearParentOptionsHarness = yield* makeHarness({
          parentSelection: antigravityParent,
          hubConfig: makeHubConfig({
            implementation: {
              instanceId: antigravityInstanceId,
              model: "gemini-4-neon",
              options: [],
            },
            review: null,
          }),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scope = makeScope({
            thread: {
              threadId: parentThreadId,
              providerSessionId: "provider-session-hub-prefs",
              providerInstanceId: antigravityInstanceId,
            },
          });

          const cleared = yield* service.delegateTask(scope, {
            task: "Respect Hub explicit empty options",
            role: "implementation",
          });
          expect(cleared.providerInstanceId).toBe(antigravityInstanceId);
          expect(cleared.model).toBe("gemini-4-neon");
          expect(cleared.options).toEqual([]);

          // Caller override on top of Hub's explicit empty options still does not leak parent options.
          const overridden = yield* service.delegateTask(scope, {
            task: "Override one option without inheriting parent fastMode",
            role: "implementation",
            target: { options: [{ id: "thought_level", value: "medium" }] },
          });
          expect(overridden.providerInstanceId).toBe(antigravityInstanceId);
          expect(overridden.model).toBe("gemini-4-neon");
          expect(overridden.options).toEqual([{ id: "thought_level", value: "medium" }]);
        }).pipe(Effect.provide(clearParentOptionsHarness.layer));
      }),
  );

  it.effect(
    "computes preferenceOverride from the accepted child on clientRequestId replays even after provider health changes",
    () =>
      Effect.gen(function* () {
        const codexPrimaryId = ProviderInstanceId.make("codex-primary");
        const codexBackupId = ProviderInstanceId.make("codex-backup");
        const makeReplayProviders = (primaryHealthy: boolean): ReadonlyArray<ServerProvider> =>
          [
            ...makeProviders().filter((provider) => provider.instanceId !== codexInstanceId),
            {
              instanceId: codexPrimaryId,
              driver: ProviderDriverKind.make("codex"),
              displayName: "Codex Primary",
              enabled: true,
              installed: true,
              version: null,
              status: primaryHealthy ? "ready" : "error",
              message: primaryHealthy ? undefined : "temporarily unhealthy",
              auth: { status: "authenticated" },
              checkedAt: "2026-12-03T12:00:00.000Z",
              models: [
                { slug: "gpt-6.2-sol", name: "GPT-6.2 Sol", isCustom: false, capabilities: null },
              ],
            },
            {
              instanceId: codexBackupId,
              driver: ProviderDriverKind.make("codex"),
              displayName: "Codex Backup",
              enabled: true,
              installed: true,
              version: null,
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-12-03T12:00:00.000Z",
              models: [
                { slug: "gpt-6.1-sol", name: "GPT-6.1 Sol", isCustom: false, capabilities: null },
              ],
            },
          ] as unknown as ReadonlyArray<ServerProvider>;

        const harness = yield* makeHarness({
          providers: makeReplayProviders(true),
          hubConfig: makeHubConfig({
            implementation: implPreference,
            review: { instanceId: codexPrimaryId, model: "gpt-6.2-sol" },
          }),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scope = makeScope();

          // Call 1 (review): driverKind "codex" resolves to codex-primary, matching review preference.
          const firstMatch = yield* service.delegateTask(scope, {
            task: "Review via codex driver",
            role: "review",
            clientRequestId: "replay-match",
            target: { driverKind: ProviderDriverKind.make("codex") },
          });
          expect(firstMatch.providerInstanceId).toBe(codexPrimaryId);
          expect(firstMatch.preferenceOverride).toBeUndefined();

          // Call 1 (implementation): driverKind "codex" resolves to codex-primary, overriding antigravity preference.
          const firstOverride = yield* service.delegateTask(scope, {
            task: "Implement via codex driver",
            role: "implementation",
            clientRequestId: "replay-override",
            target: { driverKind: ProviderDriverKind.make("codex") },
          });
          expect(firstOverride.providerInstanceId).toBe(codexPrimaryId);
          expect(firstOverride.preferenceOverride?.requested).toEqual({
            providerInstanceId: codexPrimaryId,
            model: "gpt-6.2-sol",
          });

          // Provider health flips: codex-primary goes unhealthy so fresh driver resolution picks codex-backup.
          yield* Ref.set(harness.providersRef, makeReplayProviders(false));

          // Replay of the matching call must still omit preferenceOverride rather than naming codex-backup.
          const replayedMatch = yield* service.delegateTask(scope, {
            task: "Review via codex driver",
            role: "review",
            clientRequestId: "replay-match",
            target: { driverKind: ProviderDriverKind.make("codex") },
          });
          expect(replayedMatch.taskId).toBe(firstMatch.taskId);
          expect(replayedMatch.providerInstanceId).toBe(codexPrimaryId);
          expect(replayedMatch.preferenceOverride).toBeUndefined();

          // Replay of the overriding call must still report the accepted codex-primary child, not codex-backup.
          const replayedOverride = yield* service.delegateTask(scope, {
            task: "Implement via codex driver",
            role: "implementation",
            clientRequestId: "replay-override",
            target: { driverKind: ProviderDriverKind.make("codex") },
          });
          expect(replayedOverride.taskId).toBe(firstOverride.taskId);
          expect(replayedOverride.providerInstanceId).toBe(codexPrimaryId);
          expect(replayedOverride.preferenceOverride?.requested).toEqual({
            providerInstanceId: codexPrimaryId,
            model: "gpt-6.2-sol",
          });
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "pins Hub-preferred models in large catalogs via canonical slug matching (aliases and legacy Antigravity suffixes)",
    () =>
      Effect.gen(function* () {
        const fillerModels = Array.from({ length: 9 }, (_, index) => ({
          slug: `filler-model-${index + 1}`,
          name: `Filler Model ${index + 1}`,
          isCustom: false,
          capabilities: null,
        }));
        const largeAntigravityModels = [
          ...fillerModels,
          {
            slug: "gemini-4-neon",
            name: "Gemini 4 Neon",
            isCustom: false,
            aliases: ["neon-latest"],
            capabilities: {
              optionDescriptors: [
                {
                  id: "thought_level",
                  label: "Thinking",
                  type: "select",
                  role: "reasoning",
                  options: [{ id: "high", label: "High" }],
                },
              ],
            },
          },
          {
            slug: "gemini-4-review",
            name: "Gemini 4 Review",
            isCustom: false,
            aliases: ["review-alias"],
            capabilities: null,
          },
        ];

        const harness = yield* makeHarness({
          providers: makeProviders({ antigravityModels: largeAntigravityModels }),
          hubConfig: makeHubConfig({
            implementation: {
              instanceId: antigravityInstanceId,
              model: "gemini-4-neon-high",
            },
            review: {
              instanceId: antigravityInstanceId,
              model: "review-alias",
            },
          }),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const caps = yield* service.capabilities(makeScope());
          const ag = caps.providers.find(
            (provider) => provider.providerInstanceId === antigravityInstanceId,
          );
          expect(ag?.omittedModels).toBeGreaterThan(0);
          expect(ag?.models.map((model) => model.id)).toContain("gemini-4-neon");
          expect(ag?.models.map((model) => model.id)).toContain("gemini-4-review");
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
