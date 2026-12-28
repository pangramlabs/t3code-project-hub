import * as ServerEnvironmentIdentity from "./environment/ServerEnvironment.ts";
import * as HomeWidgetService from "./homeWidgets.ts";
import * as CheckpointStore from "./checkpointing/CheckpointStore.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";

import * as AssetSigner from "./assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "./assets/WorkspacePreviewRevisions.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as AgentSessionImporter from "./project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "./project/AgentSessionScanner.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import { makeTestAnalytics } from "../testkit/AnalyticsFixtures.ts";
import * as RefusedUpdates from "./cloud/selfUpdate.ts";
import * as WrappedService from "./wrapped/WrappedService.ts";
import * as AntigravityInstallation from "./provider/AntigravityInstallation.ts";
import * as ProviderInstallation from "./provider/providerInstallation.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as NativeChildWorkQuery from "./orchestration-v2/NativeChildWorkQuery.ts";
import * as CommandOutputHub from "./orchestration-v2/CommandOutputHub.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as BuiltInDrivers from "./sourceControl/builtInDrivers.ts";
import * as CodexInstallation from "./provider/CodexInstallation.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as HostResources from "./resourceTelemetry/HostResources.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as ThreadWorkspaceService from "./project/ThreadWorkspaceService.ts";
import * as McpAppRequests from "./mcpApps/McpAppRequests.ts";
import * as McpSignIn from "./mcpApps/McpSignIn.ts";
import * as AgentMcpServers from "./mcp/AgentMcpServers.ts";
import * as ModelManifest from "./provider/ModelManifest.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as OtlpEndpointCheck from "./observability/OtlpEndpointCheck.ts";
import * as PairingGrantStore from "./auth/PairingGrantStore.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as PeerLinkRequests from "./peer/PeerLinkRequests.ts";
import * as PeerThreadRelay from "./peer/PeerThreadRelay.ts";
import * as PeerClientPairing from "./peer/PeerClientPairing.ts";
import * as ThreadHandoff from "./peer/handoff/ThreadHandoff.ts";
import * as PeerLinks from "./peer/PeerLinks.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as ProjectSetupScriptRunner from "./project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "./provider/ProviderAuthService.ts";
import * as AcpRegistrySessions from "./provider/AcpRegistrySessions.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as PullRequestReviewGuideService from "./pullRequest/PullRequestReviewGuideService.ts";
import * as IssueService from "./issue/IssueService.ts";
import * as ThreadIssueService from "./orchestration-v2/ThreadIssueService.ts";
import * as IssueTrackerConnections from "./issue/IssueTrackerConnections.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as ScheduledTasks from "./scheduledTasks/ScheduledTaskService.ts";
import * as Workflows from "./workflows/Workflows.ts";
import * as ProjectHubService from "./projectHub/ProjectHubService.ts";
import * as WorkflowRuntime from "./workflows/WorkflowRuntime.ts";
import * as SecretRequests from "./secrets/SecretRequests.ts";
import * as FeedbackStore from "./feedback/FeedbackStore.ts";
import * as GuestShareService from "./guest/GuestShareService.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as StateOwnership from "./environment/StateOwnership.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerSelfUpdate from "./cloud/selfUpdate.ts";
import * as NpmRelease from "./cloud/npmRelease.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as SourceControlDiscovery from "./sourceControl/SourceControlDiscovery.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as SourceControlSignIn from "./sourceControl/SourceControlSignIn.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as DatabaseStorage from "./persistence/DatabaseStorage.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as ThreadLaunchService from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as UsageService from "./usage/UsageService.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFolders from "./workspace/WorkspaceFolders.ts";
// oxlint-disable-next-line t3code/no-layout-command-approval-writes -- test mock for ws RPC layer
import * as LayoutCommandApprovalWrites from "./workspace/LayoutCommandApprovalWrites.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import { ThreadWorktreeRestore } from "./workspace/restoreMissingWorktree.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as TriageService from "./triage/TriageService.ts";
import * as TextGenerators from "./textGeneration/TextGenerators.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as SecretCheck from "./secrets/SecretCheck.ts";
import * as ServerConfigModule from "./config.ts";
import * as Keybindings from "./keybindings.ts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as ServerSettings from "./serverSettings.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";

import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ProjectEnrichment from "./project/ProjectEnrichmentService.ts";
import * as ProjectService from "./project/ProjectService.ts";
import { layerWsRpc, readClientAnalyticsProps } from "./ws.ts";

// Shell updates batch through `Stream.groupedWithin`, whose window needs real time to close.

// Build the production RPC layer; unrelated capabilities fail if this test calls them.
const layerUnusedConfigRpcServices = Layer.mergeAll(
  Layer.mock(CheckpointStore.CheckpointStore)({}),
  Layer.mock(HomeWidgetService.HomeWidgetService)({}),
  Layer.mock(ServerEnvironmentIdentity.ServerEnvironmentIdentity)({}),

  Layer.mock(BuiltInDrivers.SourceControlDrivers)({ kinds: [], loaded: () => [] }),
  StateOwnership.layerOwned,
  Layer.mock(DocumentText.DocumentText)({}),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.mock(SecretCheck.SecretCheck)({}),
  Layer.mock(WorkspacePaths.WorkspacePaths)({}),
  Layer.mock(TraceDiagnostics.TraceDiagnostics)({}),
  Layer.mock(TriageService.TriageService)({}),
  Layer.mock(TextGenerators.TextGenerators)({}),
  Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({}),
  Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
  Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({}),
  Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({}),
  Layer.mock(AcpRegistrySessions.AcpRegistrySessions)({}),
  Layer.mock(AgentSessionImporter.AgentSessionImporter)({}),
  Layer.mock(AgentSessionScanner.AgentSessionScanner)({}),
  Layer.mock(AnalyticsService.AnalyticsService)({}),
  Layer.mock(AntigravityInstallation.AntigravityInstallation)({
    managedDirectory: "/unused",
    supported: true,
  }),
  Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
  Layer.mock(CheckpointDiffQuery.CheckpointDiffQuery)({}),
  Layer.mock(NativeChildWorkQuery.NativeChildWorkQuery)({}),
  Layer.mock(CommandOutputHub.CommandOutputHub)({}),
  ThreadViewers.layer,
  Layer.mock(CodexInstallation.CodexInstallation)({ managedDirectory: "/unused" }),
  Layer.mock(DeviceService.DeviceService)({}),
  Layer.mock(EnvironmentTheme.EnvironmentThemeService)({}),
  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
  Layer.mock(HostResources.HostResources)({}),
  Layer.mock(McpAppRequests.McpAppRequests)({}),
  Layer.mock(McpSignIn.McpSignIn)({}),
  Layer.mock(ModelManifest.ModelManifest)({}),
  Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({
    eventLogId: "test-event-log",
    holdsCursor: () => true,
  }),
  Layer.mock(Orchestrator.OrchestratorV2)({}),
  Layer.mock(OtlpEndpointCheck.OtlpEndpointCheck)({}),
  Layer.mock(PairingGrantStore.PairingGrantStore)({}),
  Layer.mock(PeerLinks.PeerLinks)({}),
  Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
  Layer.mock(PeerThreadRelay.PeerThreadRelay)({}),
  Layer.mock(PeerClientPairing.PeerClientPairing)({}),
  Layer.mock(ThreadHandoff.ThreadHandoff)({}),
  Layer.mock(PortScanner.PortDiscovery)({ trackAgent: () => () => undefined }),
  Layer.mock(PreviewManager.PreviewManager)({}),
  Layer.mock(ProcessDiagnostics.ProcessDiagnostics)({}),
  Layer.mock(ProcessResourceMonitor.ProcessResourceMonitor)({}),
  Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
  Layer.mock(ProjectService.ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
  Layer.mock(ProjectStore.ProjectStoreV2)({}),
  Layer.mock(ProviderAuthService.ProviderAuthService)({}),
  Layer.mock(ProviderInstallation.ProviderInstallation)({}),
  Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
  Layer.mock(ProviderLatestVersions.ProviderLatestVersions)({}),
  Layer.mock(ProviderMaintenanceRunner.ProviderMaintenanceRunner)({}),
  Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
  Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService.PullRequestService)({ pollsChecks: () => false }),
  Layer.mock(IssueService.IssueService)({}),
  Layer.mock(ThreadIssueService.ThreadIssueService)({}),
  Layer.mock(IssueTrackerConnections.IssueTrackerConnections)({}),
  Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
  Layer.mock(RelayClient.RelayClient)({}),
  Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
  Layer.mock(ResourceTelemetry.ResourceTelemetry)({}),
  Layer.mock(ReviewService.ReviewService)({}),
  Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
  Layer.mock(Workflows.Workflows)({}),
  ProjectHubService.layerDisabled,
  Layer.mock(WorkflowRuntime.WorkflowDefinitions)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(FeedbackStore.FeedbackStore)({}),
  Layer.mock(SecretResolver.SecretResolver)({}),
  Layer.mock(GuestShareService.GuestShareService)({}),
  Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({}),
  Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
  Layer.mock(ServerSelfUpdate.ServerSelfUpdate)({}),
  Layer.mock(NpmRelease.NpmRelease)({}),
  Layer.mock(SessionStore.SessionStore)({ cookieName: "config-test", legacyCookieName: undefined }),
  Layer.mock(SourceControlDiscovery.SourceControlDiscovery)({}),
  Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
  Layer.mock(SourceControlSignIn.SourceControlSignIn)({}),
  Layer.mock(StorageCleanup.StorageCleanup)({}),
  Layer.mock(DatabaseStorage.DatabaseStorage)({}),
  Layer.mock(TerminalManager.TerminalManager)({}),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
  Layer.mock(ThreadManagement.ThreadManagementService)({}),
  Layer.mock(ThreadSearch.ThreadSearch)({}),
  Layer.mock(UsageService.UsageService)({}),
  Layer.mock(VcsProvisioningService.VcsProvisioningService)({}),
  Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
  Layer.mock(WorkspaceEntries.WorkspaceEntries)({}),
  Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
  Layer.mock(TaskFolders.TaskFolders)({}),
  Layer.mock(LayoutCommandApprovalWrites.LayoutCommandApprovalWrites)({}),
  Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({}),
  Layer.mock(WorktreeSetupTracker.WorktreeSetupTracker)({}),
  FeatureFlags.layerTest(),
);

const layerConfigSources = Layer.mergeAll(
  Keybindings.layer,
  AssetSigner.layer.pipe(Layer.provide(ServerSecretStore.layer)),
  WorkspacePreviewRevisions.layer,
  ServerSettings.layer.pipe(
    Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
  ),
).pipe(
  Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
  Layer.provideMerge(
    Layer.fresh(
      ServerConfigModule.layerTest(process.cwd(), { prefix: "t3-config-subscription-test-" }),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

// Pruned history cannot be replayed: a cursor below the boundary must resync from a snapshot,
// or, for a shell client that loads it over HTTP, be told to without the server building one.

// A prune pass can delete replayed rows after the boundary check; the read must not be trusted.

// A cursor at the high-water missed nothing, even below the boundary; resuming must not resend
// a snapshot. The shell cases are a client that just loaded the HTTP snapshot of a pruned
// database: it gets the marker, and the project identities only when it does not name them.

/** A client for the workflow RPCs whose session holds `scopes`; `calls` records what reached the service. */
const layerWorkflowRpcTest = Layer.mergeAll(
  Layer.fresh(layerConfigSources),
  FetchHttpClient.layer,
  McpProviderSessions.layer,
  Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
  Layer.mock(ServerBrowser.ServerBrowser)({}),
);

/** A client for the ACP Registry RPCs; `calls` records what reached the agent or the catalog. */

it("readClientAnalyticsProps strips free-form client metadata and normalizes browser families to closed enums", () => {
  const dirtyRequest = {
    url: "/ws?clientSurface=web&clientOs=macOS&clientDeviceType=desktop&clientWebDeployment=hosted&clientAppVersion=alice%40example.com&clientBrowser=%2FUsers%2Falice%2Fsecret&clientDeviceModel=prod-host.internal&connectionMethod=relay",
    headers: { host: "127.0.0.1:3773" },
  } as never;
  const parsed = readClientAnalyticsProps(dirtyRequest);
  assert.deepEqual(parsed, {
    surface: "web",
    clientOs: "macOS",
    clientDeviceType: "desktop",
    webDeployment: "hosted",
    connectionMethod: "relay",
  });
  const serialized = JSON.stringify(parsed);
  assert.isFalse(serialized.includes("alice@example.com"));
  assert.isFalse(serialized.includes("/Users/alice/secret"));
  assert.isFalse(serialized.includes("prod-host.internal"));

  const chromeRequest = {
    url: "/ws?clientSurface=web&clientBrowser=Chrome&clientOs=Linux&clientDeviceType=desktop",
    headers: { host: "127.0.0.1:3773" },
  } as never;
  assert.deepEqual(readClientAnalyticsProps(chromeRequest), {
    surface: "web",
    clientOs: "Linux",
    clientDeviceType: "desktop",
    clientBrowser: "chrome",
  });
});

it.effect(
  "server.recordClientAnalytics requires operate scope, sanitizes origin props, deduplicates session start, and enforces per-connection cap",
  () =>
    Effect.gen(function* () {
      const clientAnalyticsRpcs = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (
            tag,
          ): tag is Exclude<
            keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
            typeof WS_METHODS.serverRecordClientAnalytics
          > => tag !== WS_METHODS.serverRecordClientAnalytics,
        ),
      );
      const makeAnalyticsClient = (
        scopes: ReadonlyArray<AuthEnvironmentScope>,
        recorded: Array<{ readonly event: string; readonly properties: unknown }>,
        dirtyOriginProps: Readonly<Record<string, unknown>>,
      ) =>
        Effect.gen(function* () {
          const services = Layer.mergeAll(
            layerUnusedConfigRpcServices,
            Layer.mock(ExternalLauncher.ExternalLauncher)({}),
            Layer.mock(ProviderRegistry.ProviderRegistry)({}),
            Layer.mock(UsageLimitSources.UsageLimitSources)({}),
            Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
            Layer.mock(DirectEndpoints.DirectEndpoints)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/unused",
            }),
            Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
            Layer.mock(AgentMcpServers.AgentMcpServers)({}),
            Layer.mock(ThreadWorktreeRestore)({}),
            Layer.mock(ServerEnvironment.ServerEnvironment)({}),
            Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
            Layer.mock(Workflows.Workflows)({}),
            RefusedUpdates.layerRefusedUpdates,
            Layer.mock(WrappedService.WrappedService)({}),
            Layer.succeed(
              AnalyticsService.AnalyticsService,
              makeTestAnalytics((event, properties) =>
                Effect.sync(() => {
                  recorded.push({ event, properties });
                  return true;
                }),
              ),
            ),
          );
          return yield* RpcTest.makeClient(clientAnalyticsRpcs).pipe(
            Effect.provide(
              layerWsRpc(
                {
                  sessionId: AuthSessionId.make("analytics-test"),
                  subject: "analytics-test",
                  method: "browser-session-cookie",
                  scopes: [...scopes],
                },
                dirtyOriginProps,
                yield* ServerBrowser.ServerBrowser,
                () => Effect.void,
                { secretReferences: true },
              ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
            ),
          );
        });

      // 1. Read-only scope is denied (requires AuthOrchestrationOperateScope).
      const readOnlyRecorded: Array<{ readonly event: string; readonly properties: unknown }> = [];
      const readOnlyClient = yield* makeAnalyticsClient(
        [AuthOrchestrationReadScope],
        readOnlyRecorded,
        {},
      );
      const denied = yield* readOnlyClient[WS_METHODS.serverRecordClientAnalytics]({
        event: "client.session.started",
        connectionMethod: "direct",
        environmentKind: "local",
      }).pipe(Effect.flip);
      assert.strictEqual(denied._tag, "EnvironmentAuthorizationError");
      assert.deepEqual(readOnlyRecorded, []);

      // 2. Operate scope: dirty origin props stripped, session.started deduped, 16-event cap enforced.
      const recorded: Array<{ readonly event: string; readonly properties: unknown }> = [];
      const client = yield* makeAnalyticsClient(
        [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        recorded,
        {
          surface: "web",
          clientOs: "macOS",
          clientDeviceType: "desktop",
          webDeployment: "hosted",
          clientBrowser: "alice@example.com",
          clientAppVersion: "/Users/alice/app",
          clientDeviceModel: "host.internal",
        },
      );

      assert.deepEqual(
        yield* client[WS_METHODS.serverRecordClientAnalytics]({
          event: "client.session.started",
          connectionMethod: "relay",
          environmentKind: "relay",
        }),
        { recorded: true },
      );
      // Duplicate client.session.started on the same connection is rejected.
      assert.deepEqual(
        yield* client[WS_METHODS.serverRecordClientAnalytics]({
          event: "client.session.started",
          connectionMethod: "relay",
          environmentKind: "relay",
        }),
        { recorded: false },
      );
      assert.deepEqual(recorded[0], {
        event: "client.session.started",
        properties: {
          surface: "web",
          clientOs: "macOS",
          clientDeviceType: "desktop",
          webDeployment: "hosted",
          connectionMethod: "relay",
          environmentKind: "relay",
        },
      });
      const serializedFirst = JSON.stringify(recorded[0]);
      assert.isFalse(serializedFirst.includes("alice@example.com"));
      assert.isFalse(serializedFirst.includes("/Users/alice/app"));
      assert.isFalse(serializedFirst.includes("host.internal"));

      // 15 more events hit the 16-event per-connection cap; 17th+ are rejected without recording.
      for (let index = 0; index < 15; index += 1) {
        assert.deepEqual(
          yield* client[WS_METHODS.serverRecordClientAnalytics]({
            event: "onboarding.environment.added",
            kind: "ssh",
          }),
          { recorded: true },
        );
      }
      assert.deepEqual(
        yield* client[WS_METHODS.serverRecordClientAnalytics]({
          event: "onboarding.environment.added",
          kind: "ssh",
        }),
        { recorded: false },
      );
      assert.strictEqual(recorded.length, 16);
    }).pipe(Effect.provide(layerWorkflowRpcTest), Effect.scoped),
);
