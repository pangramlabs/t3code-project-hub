import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as WorkflowEngine from "effect/workflow/WorkflowEngine";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as StateOwnership from "../environment/StateOwnership.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as CanvasRelayBridge from "./CanvasRelayBridge.ts";
import * as CanvasRoomService from "./CanvasRoomService.ts";
import * as CoordinatorAwarenessPublisher from "./CoordinatorAwarenessPublisher.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectArtifactShareService from "./ProjectArtifactShareService.ts";
import * as ProjectArtifactShareSyncService from "./ProjectArtifactShareSyncService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectCanvasService from "./ProjectCanvasService.ts";
import * as ProjectCircuitBreakerService from "./ProjectCircuitBreakerService.ts";
import * as ProjectContextBuilder from "./ProjectContextBuilder.ts";
import * as ProjectCoordinatorRotationService from "./ProjectCoordinatorRotationService.ts";
import * as ProjectDreamService from "./ProjectDreamService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubDevOpsLoops from "./ProjectHubDevOpsLoops.ts";
import * as ProjectHubEventFeeders from "./ProjectHubEventFeeders.ts";
import * as ProjectHubPrStacksService from "./ProjectHubPrStacksService.ts";
import * as ProjectHubRemoteThreadService from "./ProjectHubRemoteThreadService.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectHubTransferService from "./ProjectHubTransferService.ts";
import * as ProjectHubWorkflowBridge from "./ProjectHubWorkflowBridge.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import * as ProjectTimerService from "./ProjectTimerService.ts";
import * as ProjectHubSlackService from "./slack/ProjectHubSlackService.ts";
import * as SlackClient from "./slack/SlackClient.ts";
import * as SlackOutboundMirror from "./slack/SlackOutboundMirror.ts";
import * as VoiceCallService from "./voice/CallService.ts";
import * as ScopedActionGate from "./voice/ScopedActionGate.ts";
import * as ServerSpeechEngine from "./voice/ServerSpeechEngine.ts";

const makeFeedersLayer = <E, R>(dbLayer: Layer.Layer<ProjectHubDb.ProjectHubDb, E, R>) => {
  const base = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
  const inbox = ProjectInboxService.layer.pipe(Layer.provideMerge(base));
  return ProjectHubEventFeeders.layer.pipe(
    Layer.provideMerge(inbox),
    Layer.provide(NodeCrypto.layer),
  );
};

const makeBridgeCoreLayer = <E, R>(
  feedersLayer: Layer.Layer<
    | ProjectHubDb.ProjectHubDb
    | ProjectHubConfigService.ProjectHubConfigService
    | ProjectInboxService.ProjectInboxService
    | ProjectHubEventFeeders.ProjectHubEventFeeders,
    E,
    R
  >,
) => {
  const remoteThreadsLayer = ProjectHubRemoteThreadService.layer.pipe(
    Layer.provideMerge(feedersLayer),
  );
  const bridgeDeps = Layer.mergeAll(
    ProjectMemoryService.layer,
    ProjectArtifactService.layer,
    ProjectBoardService.layer,
  ).pipe(Layer.provideMerge(remoteThreadsLayer), Layer.provide(NodeCrypto.layer));

  return Layer.merge(ProjectHubWorkflowBridge.layer, ProjectContextBuilder.layer).pipe(
    Layer.provideMerge(bridgeDeps),
    Layer.provide(NodeCrypto.layer),
  );
};

const makeServicesLayer = <
  E,
  R,
  DE = never,
  DR = never,
  RE = never,
  RR = never,
  ME = never,
  MR = never,
  UE = never,
  UR = never,
  WE = never,
  WR = never,
  SE = never,
  SR = never,
  VE = never,
  VR = never,
>(
  bridgeLayer: Layer.Layer<
    | ProjectHubDb.ProjectHubDb
    | ProjectHubConfigService.ProjectHubConfigService
    | ProjectInboxService.ProjectInboxService
    | ProjectHubEventFeeders.ProjectHubEventFeeders
    | ProjectHubRemoteThreadService.ProjectHubRemoteThreadService
    | ProjectMemoryService.ProjectMemoryService
    | ProjectArtifactService.ProjectArtifactService
    | ProjectBoardService.ProjectBoardService
    | ProjectHubWorkflowBridge.ProjectHubWorkflowBridge
    | ProjectContextBuilder.ProjectContextBuilder,
    E,
    R
  >,
  dispatcherLayer: Layer.Layer<ProjectHubRuntime.ProjectHubCoordinatorDispatcher, DE, DR>,
  rotationPortLayer: Layer.Layer<
    ProjectCoordinatorRotationService.CoordinatorSessionRotationPort,
    RE,
    RR
  >,
  dreamExecutorLayer: Layer.Layer<ProjectDreamService.ProjectDreamExecutor, ME, MR>,
  upstreamSyncExecutorLayer: Layer.Layer<ProjectHubDevOpsLoops.UpstreamSyncDryRunExecutor, UE, UR>,
  devOpsWorkflowRuntimeLayer: Layer.Layer<WorkflowEngine.WorkflowEngine, WE, WR>,
  devOpsStageDispatcherLayer: Layer.Layer<ProjectHubDevOpsLoops.DevOpsStageDispatcher, SE, SR>,
  candidateFixVerifierLayer: Layer.Layer<ProjectHubDevOpsLoops.CandidateFixVerifier, VE, VR>,
  shareTransportLayer: Layer.Layer<
    ProjectArtifactShareService.ArtifactShareRelayTransport,
    never,
    never
  > = ProjectArtifactShareService.layerDefaultRelayTransport,
  canvasRelayTransportLayer: Layer.Layer<
    CanvasRelayBridge.CanvasRelayTransport,
    never,
    never
  > = CanvasRelayBridge.layerDefaultCanvasRelayTransport.pipe(Layer.provide(NodeCrypto.layer)),
) => {
  const outboxLayer = ProjectOutboxService.layer.pipe(Layer.provideMerge(bridgeLayer));
  const canvasRoomsLayer = CanvasRoomService.layer.pipe(
    Layer.provideMerge(outboxLayer),
    Layer.provide(NodeCrypto.layer),
  );
  const canvasRelayBridgeLayer = CanvasRelayBridge.layer.pipe(
    Layer.provide(canvasRelayTransportLayer),
    Layer.provideMerge(canvasRoomsLayer),
    Layer.provide(NodeCrypto.layer),
  );
  const core = Layer.mergeAll(
    ProjectCanvasService.layer,
    ProjectCircuitBreakerService.layer,
    ProjectTimerService.layer,
    ProjectHubTransferService.layer,
    ProjectArtifactShareService.layer.pipe(
      Layer.provide(shareTransportLayer),
      Layer.provide(NodeCrypto.layer),
    ),
    ProjectArtifactShareSyncService.layer.pipe(
      Layer.provide(shareTransportLayer),
      Layer.provide(NodeCrypto.layer),
    ),
  ).pipe(Layer.provideMerge(canvasRelayBridgeLayer));

  const devOpsDeps = Layer.mergeAll(devOpsStageDispatcherLayer, candidateFixVerifierLayer).pipe(
    Layer.provideMerge(core),
  );

  const devOpsWorkflows = devOpsWorkflowRuntimeLayer.pipe(Layer.provideMerge(devOpsDeps));
  const devOpsLoops = ProjectHubDevOpsLoops.layer.pipe(
    Layer.provide(upstreamSyncExecutorLayer),
    Layer.provideMerge(devOpsWorkflows),
    Layer.provide(NodeCrypto.layer),
  );

  const dream = ProjectDreamService.layer.pipe(
    Layer.provide(dreamExecutorLayer),
    Layer.provideMerge(devOpsLoops),
  );
  const rotation = ProjectCoordinatorRotationService.layer.pipe(
    Layer.provide(rotationPortLayer),
    Layer.provideMerge(dream),
  );
  const prStacks = ProjectHubPrStacksService.layer.pipe(Layer.provideMerge(rotation));

  const facade = ProjectHubService.layer.pipe(Layer.provideMerge(prStacks));
  const runtime = ProjectHubRuntime.layer.pipe(
    Layer.provide(dispatcherLayer),
    Layer.provideMerge(facade),
    Layer.provide(NodeCrypto.layer),
  );
  return runtime;
};

const layerFeeders = makeFeedersLayer(ProjectHubDb.layer);

/** Shared by runtime feeders (PR watch, webhooks), WorkflowRuntime, and ProjectHubLayer via Effect layer memoization. */
export const layerWorkflowBridge = makeBridgeCoreLayer(layerFeeders);

const layerSlackMirrorAndOutbox = (() => {
  const outbox = ProjectOutboxService.layer.pipe(Layer.provideMerge(layerWorkflowBridge));
  return SlackOutboundMirror.layer.pipe(
    Layer.provideMerge(SlackClient.layer.pipe(Layer.provide(FetchHttpClient.layer))),
    Layer.provideMerge(outbox),
    Layer.provide(NodeCrypto.layer),
  );
})();

const layerServicesWithSlackMirror = makeServicesLayer(
  layerWorkflowBridge,
  ProjectHubRuntime.layerDefaultCoordinatorDispatcher,
  ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
  ProjectDreamService.layerDefaultDreamExecutor,
  ProjectHubDevOpsLoops.layerDefaultUpstreamSyncDryRunExecutor,
  // Durable runs in a copy would dispatch workers into the original server's worktrees.
  Layer.unwrap(
    Effect.gen(function* () {
      const { copiedFrom } = yield* StateOwnership.StateOwnership;
      return copiedFrom === null
        ? ProjectHubDevOpsLoops.layerPersistentWorkflowRuntime()
        : ProjectHubDevOpsLoops.layerMemoryWorkflowRuntime;
    }),
  ),
  ProjectHubDevOpsLoops.layerDefaultDevOpsStageDispatcher,
  ProjectHubDevOpsLoops.layerDefaultCandidateFixVerifier,
).pipe(Layer.provideMerge(layerSlackMirrorAndOutbox));

// Install ServerSpeechEngine only when real speech services are wired in context;
// otherwise CallService stays disabled and ServerEnvironment does not advertise projectHubVoiceV1.
const layerVoice = VoiceCallService.layer.pipe(
  Layer.provideMerge(ServerSpeechEngine.layerIfAvailable),
  Layer.provideMerge(ScopedActionGate.layer),
);

export const layer = Layer.mergeAll(ProjectHubSlackService.layer, layerVoice).pipe(
  Layer.provideMerge(layerServicesWithSlackMirror),
  Layer.provide(NodeCrypto.layer),
);

/** Starts every Hub. On copied state none start: their Coordinators belong to the original server. */
export const startRuntime = Effect.gen(function* () {
  // Attach runtime deps that sit above layerWorkflowBridge (ThreadManagementService, PeerLinks,
  // PeerMcpClient) onto the shared ProjectContextBuilder instance built below orchestration.
  const contextBuilderOpt = yield* Effect.serviceOption(
    ProjectContextBuilder.ProjectContextBuilder,
  );
  if (Option.isSome(contextBuilderOpt)) {
    const [serverEnvironmentOpt, threadManagementOpt, peerLinksOpt, peerMcpClientOpt] =
      yield* Effect.all([
        Effect.serviceOption(ServerEnvironment.ServerEnvironment),
        Effect.serviceOption(ThreadManagementService.ThreadManagementService),
        Effect.serviceOption(PeerLinks.PeerLinks),
        Effect.serviceOption(PeerMcpClient.PeerMcpClient),
      ]);
    yield* contextBuilderOpt.value.attachRuntimeDeps({
      serverEnvironment: Option.getOrUndefined(serverEnvironmentOpt),
      threadManagement: Option.getOrUndefined(threadManagementOpt),
      peerLinks: Option.getOrUndefined(peerLinksOpt),
      peerMcpClient: Option.getOrUndefined(peerMcpClientOpt),
    });
  }
  if ((yield* StateOwnership.StateOwnership).copiedFrom !== null) return;
  yield* (yield* ProjectHubRuntime.ProjectHubRuntime).start();
  yield* (yield* CoordinatorAwarenessPublisher.CoordinatorAwarenessPublisher).start();
  const shareSyncOpt = yield* Effect.serviceOption(
    ProjectArtifactShareSyncService.ProjectArtifactShareSyncService,
  );
  if (Option.isSome(shareSyncOpt)) {
    yield* shareSyncOpt.value.start();
  }
  const canvasRelayBridgeOpt = yield* Effect.serviceOption(CanvasRelayBridge.CanvasRelayBridge);
  if (Option.isSome(canvasRelayBridgeOpt)) {
    yield* canvasRelayBridgeOpt.value.start();
  }
  const slackMirrorOpt = yield* Effect.serviceOption(SlackOutboundMirror.SlackOutboundMirror);
  if (Option.isSome(slackMirrorOpt)) {
    yield* slackMirrorOpt.value.start();
  }
  const slackServiceOpt = yield* Effect.serviceOption(
    ProjectHubSlackService.ProjectHubSlackService,
  );
  if (Option.isSome(slackServiceOpt)) {
    yield* slackServiceOpt.value.start();
  }
});

export const layerTest = (
  rootDir: string,
  dispatcherLayer?: Layer.Layer<ProjectHubRuntime.ProjectHubCoordinatorDispatcher>,
  rotationPortLayer?: Layer.Layer<ProjectCoordinatorRotationService.CoordinatorSessionRotationPort>,
  dreamExecutorLayer?: Layer.Layer<ProjectDreamService.ProjectDreamExecutor>,
  upstreamSyncExecutorLayer?: Layer.Layer<ProjectHubDevOpsLoops.UpstreamSyncDryRunExecutor>,
  devOpsStageDispatcherLayer?: Layer.Layer<ProjectHubDevOpsLoops.DevOpsStageDispatcher>,
  candidateFixVerifierLayer?: Layer.Layer<ProjectHubDevOpsLoops.CandidateFixVerifier>,
  shareTransportLayer?: Layer.Layer<ProjectArtifactShareService.ArtifactShareRelayTransport>,
  canvasRelayTransportLayer?: Layer.Layer<CanvasRelayBridge.CanvasRelayTransport>,
) =>
  makeServicesLayer(
    makeBridgeCoreLayer(makeFeedersLayer(ProjectHubDb.layerMemory(rootDir))),
    dispatcherLayer ?? ProjectHubRuntime.layerDefaultCoordinatorDispatcher,
    rotationPortLayer ??
      ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
    dreamExecutorLayer ?? ProjectDreamService.layerDefaultDreamExecutor,
    upstreamSyncExecutorLayer ?? ProjectHubDevOpsLoops.layerDefaultUpstreamSyncDryRunExecutor,
    ProjectHubDevOpsLoops.layerMemoryWorkflowRuntime,
    devOpsStageDispatcherLayer ?? ProjectHubDevOpsLoops.layerDefaultDevOpsStageDispatcher,
    candidateFixVerifierLayer ?? ProjectHubDevOpsLoops.layerDefaultCandidateFixVerifier,
    shareTransportLayer,
    canvasRelayTransportLayer,
  );
