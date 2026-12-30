import * as Schema from "effect/Schema";
import { GitPreparePullRequestThreadInput, GitRunStackedActionInput } from "./git.ts";
import {
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  mcpClientScopes,
} from "./auth.ts";
import { PeerLinkLinkPairingInput } from "./peerLink.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import {
  isProjectHubMaintainerReviewOutboxMessageId,
  PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID,
  PROJECT_HUB_MAINTAINER_REVIEW_REJECT_OPTION_ID,
  ProjectHubOutboxAnswerInput,
  ProjectHubVoiceConfirmInput,
} from "./projectHub.ts";
import { WS_METHODS } from "./rpc.ts";

/** Incremental client enforcement; the server still authorizes every request. */
export const CLIENT_GUARDED_RPC_SCOPES = {
  [WS_METHODS.providerAuthRemoveMethod]: AuthProvidersManageScope,
  // An MCP sign-in stores a credential for the agent, as an account sign-in does.
  [WS_METHODS.providerMcpSignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignOut]: AuthProvidersManageScope,
  [WS_METHODS.providerMcpSignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.previewClose]: AuthPreviewOperateScope,
  // Stopping a server signals its processes, as closing a terminal does.
  [WS_METHODS.previewStopLocalServer]: AuthTerminalOperateScope,
  [WS_METHODS.serverRunStorageCleanup]: AuthSettingsWriteScope,
  // Restarts the server, as an update does.
  [WS_METHODS.serverReclaimDatabaseSpace]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverCheckOtlpEndpoint]: AuthSettingsWriteScope,
  [WS_METHODS.serverSetTelemetryTier]: AuthSettingsWriteScope,
  [WS_METHODS.serverCheckSecretSource]: AuthSettingsWriteScope,
  // The agent's commands can read the stored key, as they can read what a sent message names.
  [WS_METHODS.secretsStorePasted]: AuthOrchestrationOperateScope,
  // Listing models spends the stored API key, so only those who can choose a model may.
  [WS_METHODS.serverListTextGeneratorModels]: AuthSettingsWriteScope,
  [WS_METHODS.serverRefreshProviders]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsRunAction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdateComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSubmitReview]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsReplyToThread]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetThreadResolution]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetReaction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetFilesViewed]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsRequestReviewers]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetLabels]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesCreate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesComment]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesSetState]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesReact]: AuthSourceControlWriteScope,
  // A tracker credential and a project's binding are settings, saved under the same grant.
  [WS_METHODS.issueTrackersConnect]: AuthSettingsWriteScope,
  [WS_METHODS.issueTrackersBindProject]: AuthSettingsWriteScope,
  // Writing a guide runs a model on this environment's providers, which reading one does not.
  [WS_METHODS.pullRequestsGenerateReviewGuide]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectsCreateFromThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadsMoveWorkspace]: AuthOrchestrationOperateScope,
  [WS_METHODS.sourceControlCloneRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlPublishRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlStar]: AuthSourceControlWriteScope,
  // Signing in replaces the server's GitHub credential, as saving a token in Settings does.
  [WS_METHODS.sourceControlSignInStart]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInWait]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInCancel]: AuthSettingsWriteScope,
  [WS_METHODS.projectCloneStart]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneCancel]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneRetry]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsPull]: AuthSourceControlWriteScope,
  [WS_METHODS.gitRunStackedAction]: AuthSourceControlWriteScope,
  [WS_METHODS.gitPreparePullRequestThread]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsCreateWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsRemoveWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.workspaceAddTaskFolderRepository]: AuthSourceControlWriteScope,
  // The server runs an approved layout command: approving one is running code there, as a terminal does.
  [WS_METHODS.workspaceApproveLayoutCommands]: AuthTerminalOperateScope,
  [WS_METHODS.vcsCreateRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsSwitchRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsInit]: AuthSourceControlWriteScope,

  // Starts an agent session on this environment that can read its logs and database.
  [WS_METHODS.serverPrepareTriage]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverRecordClientAnalytics]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.homeWidgetsDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.homeWidgetsApplyEdits]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRunNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRotateWebhookToken]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: AuthOrchestrationOperateScope,
  // An answer, a resume and a cancel each decide what a run's agents do next.
  [WS_METHODS.workflowsAnswer]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsResume]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsCancel]: AuthOrchestrationOperateScope,
  // The server runs this file: saving it is running code there, as a terminal does.
  [WS_METHODS.workflowsSaveDefinition]: AuthTerminalOperateScope,
  [WS_METHODS.workflowsDeleteDefinition]: AuthTerminalOperateScope,
  // Force stop kills agent processes, as Stop on a terminal does.
  [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: AuthOrchestrationOperateScope,
  // A guest link hands thread access to someone outside, like a pairing link.
  [WS_METHODS.guestShareCreate]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksLink]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksUnlink]: AuthAccessWriteScope,
  // Runs an authenticated probe against the peer and updates stored link health.
  [WS_METHODS.peerLinksTest]: AuthAccessWriteScope,
  // A link lets every agent here reach the other environment: Settings' bar.
  [WS_METHODS.peerLinksAnswerRequest]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairClient]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairLink]: AuthAccessWriteScope,
  // Moving a thread ends its work here and starts it on the linked environment.
  [WS_METHODS.threadHandoffStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffAdopt]: AuthOrchestrationOperateScope,
  // Send stores and sends a report from a thread's turn: the bar of running that thread.
  [WS_METHODS.agentFeedbackAnswerRequest]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubHomePage]: AuthOrchestrationReadScope,
  [WS_METHODS.projectHubPrStacks]: AuthOrchestrationReadScope,
  [WS_METHODS.projectHubPrStacksRecategorize]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubPrStacksConfigGet]: AuthOrchestrationReadScope,
  [WS_METHODS.projectHubPrStacksConfigUpdate]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubEnable]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubDisable]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubUpdateConfig]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubAcknowledgeVisit]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubWake]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubResetCircuitBreaker]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubGrantReviewRound]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubRotateCoordinator]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubRegisterRemoteThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubSettleRemoteThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubMemoryWrite]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubMemoryRevert]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubHabitPromote]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubHabitKeep]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubHabitDismiss]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubHabitRestore]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubHabitPruneStale]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubFeedback]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubArtifactPublish]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubArtifactPin]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubArtifactArchive]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubArtifactBrowserPreviewUrl]: AuthOrchestrationReadScope,
  [WS_METHODS.projectHubArtifactCreateComment]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubArtifactReplyComment]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubArtifactResolveComment]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubArtifactShareGet]: AuthOrchestrationReadScope,
  [WS_METHODS.projectHubArtifactShareList]: AuthOrchestrationReadScope,
  [WS_METHODS.projectHubArtifactSharePublish]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubArtifactShareUpdate]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubArtifactShareRotate]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubArtifactShareRevoke]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubArtifactShareSyncComments]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubArtifactShareModerateComment]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubCanvasDiff]: AuthOrchestrationReadScope,
  [WS_METHODS.projectHubCanvasPatch]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubCanvasLayout]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubCanvasSubmitProposals]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubCanvasResolveProposal]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubBoardCreateChannel]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubBoardPost]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubBoardCreateTask]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubBoardUpdateTask]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubBoardCompleteTask]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubBoardFailTask]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubBoardReleaseLease]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubBoardGroomPreview]: AuthOrchestrationReadScope,
  [WS_METHODS.projectHubBoardGroomApply]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubTimerCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubTimerCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubTimerResume]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubTimerUpdate]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubOutboxMarkRead]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubOutboxMarkAllRead]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubOutboxDismiss]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubOutboxAnswer]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubDreamTrigger]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubDreamRevert]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubUpdateDevOpsPolicy]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubScheduleUpstreamWatchdog]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubSlackGetStatus]: AuthOrchestrationReadScope,
  [WS_METHODS.projectHubSlackListDirectory]: AuthAccessWriteScope,
  [WS_METHODS.projectHubSlackStartOAuth]: AuthAccessWriteScope,
  [WS_METHODS.projectHubSlackConnect]: AuthAccessWriteScope,
  [WS_METHODS.projectHubSlackDisconnect]: AuthAccessWriteScope,
  [WS_METHODS.projectHubSlackCreateLinkCode]: AuthAccessWriteScope,
  [WS_METHODS.projectHubSlackUpdateUsers]: AuthAccessWriteScope,
  [WS_METHODS.projectHubSlackUpdateHub]: AuthAccessWriteScope,
  [WS_METHODS.projectHubSlackCreateUserGroup]: AuthAccessWriteScope,
  [WS_METHODS.projectHubVoiceOpen]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectHubVoiceConfirm]: AuthOrchestrationOperateScope,
} as const;
export type ClientGuardedRpcTag = keyof typeof CLIENT_GUARDED_RPC_SCOPES;

const decodePrepareThread = Schema.decodeUnknownSync(GitPreparePullRequestThreadInput);
const decodeStackedAction = Schema.decodeUnknownSync(GitRunStackedActionInput);
const decodeLinkPairing = Schema.decodeUnknownSync(PeerLinkLinkPairingInput);
const decodeProjectHubOutboxAnswer = Schema.decodeUnknownSync(ProjectHubOutboxAnswerInput);
const decodeProjectHubVoiceConfirm = Schema.decodeUnknownSync(ProjectHubVoiceConfirmInput);

export function clientRpcRequiredScopes(
  method: string,
  input: unknown,
): readonly AuthEnvironmentScope[] {
  if (method === WS_METHODS.gitPreparePullRequestThread && input !== undefined) {
    const payload = decodePrepareThread(input);
    if (payload.mode === "worktree" && payload.threadId !== undefined)
      return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  }
  if (method === WS_METHODS.gitRunStackedAction && input !== undefined) {
    const payload = decodeStackedAction(input);
    if (
      payload.threadId !== undefined &&
      (payload.action === "create_pr" || payload.action === "commit_push_pr")
    )
      return [AuthSourceControlWriteScope, AuthOrchestrationReadScope];
  }
  // Maintainer-review Outbox cards gate sensitive fork release changes, so scoped operators cannot answer them.
  if (method === WS_METHODS.projectHubOutboxAnswer && input !== undefined) {
    const payload = decodeProjectHubOutboxAnswer(input);
    if (
      isProjectHubMaintainerReviewOutboxMessageId(payload.messageId) ||
      payload.optionId === PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID ||
      payload.optionId === PROJECT_HUB_MAINTAINER_REVIEW_REJECT_OPTION_ID
    ) {
      return [AuthOrchestrationOperateScope, AuthEnvironmentMaintainScope, AuthAccessWriteScope];
    }
  }
  // Handing out access takes holding it: the caller gets back a credential it can spend itself.
  if (method === WS_METHODS.peerLinksPairLink && input !== undefined) {
    const held = mcpClientScopes(decodeLinkPairing(input).access);
    return [AuthAccessWriteScope, ...held];
  }
  if (method === WS_METHODS.guestShareCreate) {
    return [AuthAccessWriteScope, AuthOrchestrationReadScope];
  }
  // Checking a secret source resolves a caller-named reference and applies it to providers.
  if (method === WS_METHODS.serverCheckSecretSource) {
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  // Voice calls read Hub state and drive Coordinator actions, so both operate and read scopes are required.
  if (method === WS_METHODS.projectHubVoiceOpen) {
    return [AuthOrchestrationOperateScope, AuthOrchestrationReadScope];
  }
  if (method === WS_METHODS.projectHubVoiceConfirm) {
    if (input !== undefined) {
      const payload = decodeProjectHubVoiceConfirm(input);
      if (
        payload.action.kind === "outbox_answer" &&
        (isProjectHubMaintainerReviewOutboxMessageId(payload.action.messageId) ||
          payload.action.optionId === PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID ||
          payload.action.optionId === PROJECT_HUB_MAINTAINER_REVIEW_REJECT_OPTION_ID)
      ) {
        return [
          AuthOrchestrationOperateScope,
          AuthOrchestrationReadScope,
          AuthEnvironmentMaintainScope,
          AuthAccessWriteScope,
        ];
      }
    }
    return [AuthOrchestrationOperateScope, AuthOrchestrationReadScope];
  }
  // Slack credentials and operator enrollment authorize external users to drive Project Hub Coordinators.
  if (
    method === WS_METHODS.projectHubSlackStartOAuth ||
    method === WS_METHODS.projectHubSlackConnect ||
    method === WS_METHODS.projectHubSlackDisconnect ||
    method === WS_METHODS.projectHubSlackCreateLinkCode ||
    method === WS_METHODS.projectHubSlackUpdateUsers ||
    method === WS_METHODS.projectHubSlackUpdateHub ||
    method === WS_METHODS.projectHubSlackCreateUserGroup
  ) {
    return [AuthAccessWriteScope, AuthSettingsWriteScope];
  }
  return Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)
    ? [CLIENT_GUARDED_RPC_SCOPES[method as ClientGuardedRpcTag]]
    : [];
}
