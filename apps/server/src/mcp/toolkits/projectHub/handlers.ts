import { feedbackMarkdown } from "@t3tools/contracts/feedbackBrief";
// oxlint-disable effecttsgo/node-builtin-import -- FileSystem.open lacks O_NONBLOCK to reject FIFOs without blocking.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  formatProvisionalHabitModelKey,
  MAX_CROSS_PROJECT_HOP_COUNT,
  type ProjectArtifactCommentThread,
  type ProjectArtifactContent,
  type ProjectBoardAuthorKind,
  type ProjectHubDirectoryEntry,
  type ProjectMemoryActorKind,
  type ProjectProvisionalHabitSource,
} from "@t3tools/contracts/projectHub";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as Upload from "../../../assets/AttachmentUpload.ts";
import {
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPathById,
} from "../../../attachmentStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as StateOwnership from "../../../environment/StateOwnership.ts";
import type * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectArtifactService from "../../../projectHub/ProjectArtifactService.ts";
import * as ProjectArtifactShareService from "../../../projectHub/ProjectArtifactShareService.ts";
import * as ProjectCanvasService from "../../../projectHub/ProjectCanvasService.ts";
import { DREAM_INPUT_PAGE_SIZE } from "../../../projectHub/ProjectDreamService.ts";
import { type ProjectHubDomainError } from "../../../projectHub/ProjectHubErrors.ts";
import * as ProjectHubService from "../../../projectHub/ProjectHubService.ts";
import { pageMemoryContent } from "../../../projectHub/ProjectMemoryService.ts";
import { outboxOptionsProblem } from "../../../projectHub/ProjectOutboxService.ts";
import {
  extractBoardMentions,
  hasPotentialPeerMentions,
  type PeerCallerLimits,
  type ResolvedPeerTarget,
  resolvePeerMentionTargets,
} from "../../../projectHub/projectHubPeers.ts";
import { nowEpochMs } from "../../../projectHub/projectHubUtils.ts";
import * as ProjectHubSlackService from "../../../projectHub/slack/ProjectHubSlackService.ts";
import * as SlackOutboundMirror from "../../../projectHub/slack/SlackOutboundMirror.ts";
import { runtimeModeRank } from "../../delegatedTaskModes.ts";
import { assertNotLinked, assertSameLink, callerLinkOrigin } from "../../linkOrigin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  assertBroadestAccess,
  assertLiveCaller,
  assertTargetWithinLimits,
  type Caller,
  readCaller,
  resolveProjectId,
} from "../../threadAccess.ts";
import { makeProjectCanvasHandler } from "./canvasHandlers.ts";
import {
  PROJECT_ARTIFACT_READ_ACTIONS,
  PROJECT_BOARD_READ_ACTIONS,
  PROJECT_HUB_READ_ACTIONS,
  PROJECT_MEMORY_READ_ACTIONS,
  ProjectHubControlTool,
  ProjectHubToolkit,
} from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const UNTRUSTED_EXTERNAL_COMMENT_TAG = "untrusted_external_comment";
const UNTRUSTED_EXTERNAL_COMMENT_DELIMITER_RE = /<(\s*\/?\s*untrusted_external_comment)/giu;

export const frameUntrustedExternalCommentBody = (body: string): string => {
  const escaped = body.replace(UNTRUSTED_EXTERNAL_COMMENT_DELIMITER_RE, "&lt;$1");
  return `<${UNTRUSTED_EXTERNAL_COMMENT_TAG} source="shared_artifact_link">\n${escaped}\n</${UNTRUSTED_EXTERNAL_COMMENT_TAG}>`;
};

export const projectBoardPostForAgent = <
  T extends { readonly authorKind: string; readonly body: string },
>(
  post: T,
): T =>
  post.authorKind === "external"
    ? {
        ...post,
        body: frameUntrustedExternalCommentBody(post.body),
      }
    : post;

export const projectCommentThreadForAgent = (
  thread: ProjectArtifactCommentThread,
): ProjectArtifactCommentThread => {
  const commentsByPostId = thread.sharedThread?.commentsByPostId;
  const visibleReplies = thread.replies
    .filter((reply) => {
      const info = commentsByPostId?.[reply.id];
      return info === undefined || (info.hiddenAt === null && info.deletedAt === null);
    })
    .map(projectBoardPostForAgent);
  const visiblePostIds = new Set<string>([
    thread.rootPost.id,
    ...visibleReplies.map((reply) => reply.id),
  ]);
  return {
    ...thread,
    rootPost: projectBoardPostForAgent(thread.rootPost),
    replies: visibleReplies,
    ...(thread.sharedThread === undefined
      ? {}
      : {
          sharedThread: {
            ...thread.sharedThread,
            commentsByPostId: Object.fromEntries(
              Object.entries(thread.sharedThread.commentsByPostId)
                .filter(
                  ([postId, info]) =>
                    visiblePostIds.has(postId) && info.hiddenAt === null && info.deletedAt === null,
                )
                .map(([postId, info]) => [postId, { ...info, authorEmail: null }]),
            ),
          },
        }),
  };
};

const TASK_DISCUSSION_POST_LIMIT = 20;
const BOARD_TASK_SEQ_RE = /^#?([1-9][0-9]*)$/;
const INVALID_BOARD_TASK_REF_RE = /^#?0[0-9]*$|^#/;
const TIMER_SCHEDULE_SHAPE =
  '{ type: "once", runAt } | { type: "interval", everyMs } | { type: "fixed_time", timeOfDay: "HH:MM", weekdays?, timezone? }';

type ParsedTaskRef =
  | { readonly kind: "seq"; readonly seq: number }
  | { readonly kind: "id"; readonly id: string }
  | { readonly kind: "invalid" };

const parseExplicitTaskRef = (raw: string): ParsedTaskRef => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { kind: "invalid" };
  const match = BOARD_TASK_SEQ_RE.exec(trimmed);
  if (match !== null) {
    const seq = Number(match[1]);
    return Number.isSafeInteger(seq) && seq >= 1 ? { kind: "seq", seq } : { kind: "invalid" };
  }
  if (INVALID_BOARD_TASK_REF_RE.test(trimmed)) {
    return { kind: "invalid" };
  }
  return { kind: "id", id: trimmed };
};

const formatInvalidTaskRefMessage = (rawRef: string) =>
  `Invalid task reference '${rawRef}' (pass a task UUID or Board number like '#12' / '12' with no leading zeros; use \`project_board\` \`list_tasks\` to inspect active tasks).`;

const formatTaskNotFoundMessage = (rawRef: string) =>
  `Task '${rawRef}' not found in this Project Hub (pass a task UUID or Board number like '#12' / '12'; use \`project_board\` \`list_tasks\` to inspect active tasks).`;

const required = <A>(
  value: A | undefined,
  name: string,
  context?: { readonly action?: string; readonly detail?: string },
) =>
  value === undefined
    ? Effect.fail(
        invalid(
          `${context?.action ? `\`${context.action}\`` : "This action"} requires \`${name}\`${context?.detail ? ` (${context.detail})` : ""}.`,
        ),
      )
    : Effect.succeed(value);

const mapDomainError = (error: ProjectHubDomainError): OrchestratorMcpFailure => {
  switch (error._tag) {
    case "ProjectHubNotFoundError":
      if (error.entity === "BoardTask") {
        return invalid(formatTaskNotFoundMessage(error.id));
      }
      if (error.entity === "BoardPost") {
        return invalid(
          `BoardPost '${error.id}' was not found in this Project Hub (pass a full post UUID from \`read_channel\` or \`get_task\`, not a truncated prefix).`,
        );
      }
      if (error.entity === "ProjectArtifact") {
        return invalid(
          `ProjectArtifact '${error.id}' was not found in this Project Hub (pass a full artifact UUID or slug; use \`project_artifact list\` to inspect available artifacts).`,
        );
      }
      if (error.entity === "ProjectArtifactVersion") {
        return invalid(
          `ProjectArtifactVersion '${error.id}' was not found in this Project Hub (call \`project_artifact history\` to inspect available version numbers).`,
        );
      }
      if (error.entity === "ProjectHubTimer") {
        return invalid(
          `ProjectHubTimer '${error.id}' was not found in this Project Hub (call \`project_hub list_timers\` to inspect active and paused timer IDs).`,
        );
      }
      if (error.entity === "MemoryFile") {
        return invalid(
          `MemoryFile '${error.id}' was not found in this Project Hub (call \`project_memory list\` to inspect existing memory files, or \`project_memory write\` to create a new file).`,
        );
      }
      if (error.entity === "ProvisionalHabit") {
        return invalid(
          `ProvisionalHabit '${error.id}' was not found in this Project Hub (call \`project_memory list_habits\` with \`includeClosed: true\` to inspect habit IDs).`,
        );
      }
      if (error.entity === "Request") {
        return invalid(
          `Request '${error.id}' was not found in \`MEMORY.md\` or \`archive/\` (call \`project_memory read\` on \`MEMORY.md\` or \`project_memory search\` to inspect request IDs like \`R-12\`).`,
        );
      }
      if (error.entity === "Project") {
        return invalid(
          `Project '${error.id}' was not found (call \`project_hub list_hubs\` for exact \`projectId\` values, including any \`mcp:\` prefix).`,
        );
      }
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    case "ProjectHubNotEnabledError":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `${error.message} Call \`project_hub list_hubs\` for exact \`projectId\` values (including any \`mcp:\` prefix) and enabled Hubs.`,
      });
    case "ProjectHubConflictError":
    case "ProjectHubClaimLostError":
    case "ProjectHubValidationError":
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    case "ProjectHubCrossProjectDeniedError":
      return new OrchestratorMcpFailure({ code: "capability_denied", message: error.message });
    case "ProjectHubReviewRoundCapError":
      return new OrchestratorMcpFailure({
        code: "review_round_cap_exceeded",
        message: error.message,
      });
    case "ProjectHubStorageError":
      return new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
  }
};

const formatBoardChannelNotFound = Effect.fn("ProjectHubMcp.formatBoardChannelNotFound")(function* (
  hub: ProjectHubService.ProjectHubService["Service"],
  projectId: ProjectId,
  rawChannel: string,
) {
  const channels = yield* hub.board
    .listChannels(projectId)
    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly name: string }>));
  const names = channels.map((c) => c.name);
  const available = names.length > 0 ? ` Available channels: ${names.join(", ")}.` : "";
  return invalid(
    `BoardChannel '${rawChannel}' was not found.${available} Pass a matching \`channelName\` (no leading '#') or \`channelId\` from \`channels\`, or create it with \`create_channel\`.`,
  );
});

const mapBoardChannelError =
  (hub: ProjectHubService.ProjectHubService["Service"], projectId: ProjectId) =>
  <A, R>(effect: Effect.Effect<A, ProjectHubDomainError, R>) =>
    effect.pipe(
      Effect.catch((error) =>
        error._tag === "ProjectHubNotFoundError" && error.entity === "BoardChannel"
          ? formatBoardChannelNotFound(hub, projectId, error.id).pipe(Effect.flatMap(Effect.fail))
          : Effect.fail(mapDomainError(error)),
      ),
    );

const resolveBoardChannelFilterId = Effect.fn("ProjectHubMcp.resolveBoardChannelFilterId")(
  function* (
    hub: ProjectHubService.ProjectHubService["Service"],
    projectId: ProjectId,
    channelId: string | undefined,
    channelName: string | undefined,
  ) {
    if (channelId !== undefined) {
      const trimmedId = channelId.trim();
      const channels = yield* hub.board
        .listChannels(projectId)
        .pipe(Effect.mapError(mapDomainError));
      const match = channels.find((c) => c.id === trimmedId);
      if (match === undefined) {
        return yield* yield* formatBoardChannelNotFound(hub, projectId, channelId);
      }
      return match.id;
    }
    if (channelName === undefined) return undefined;
    const normalized = channelName.trim().replace(/^#+/, "").toLowerCase();
    const channels = yield* hub.board.listChannels(projectId).pipe(Effect.mapError(mapDomainError));
    const match = channels.find((c) => c.name.toLowerCase() === normalized);
    if (match === undefined) {
      return yield* yield* formatBoardChannelNotFound(hub, projectId, channelName);
    }
    return match.id;
  },
);

const resolveBoardTaskId = Effect.fn("ProjectHubMcp.resolveBoardTaskId")(function* (
  hub: ProjectHubService.ProjectHubService["Service"],
  projectId: ProjectId,
  rawTaskRef: string,
) {
  const trimmed = rawTaskRef.trim();
  const parsed = parseExplicitTaskRef(trimmed);
  if (parsed.kind === "invalid") {
    return yield* invalid(formatInvalidTaskRefMessage(trimmed));
  }
  if (parsed.kind === "id") return parsed.id;
  const task = yield* hub.board
    .getTaskBySeq(projectId, parsed.seq)
    .pipe(
      Effect.mapError((error) =>
        error._tag === "ProjectHubNotFoundError"
          ? invalid(formatTaskNotFoundMessage(trimmed))
          : mapDomainError(error),
      ),
    );
  return task.id;
});

const resolveBoardTask = Effect.fn("ProjectHubMcp.resolveBoardTask")(function* (
  hub: ProjectHubService.ProjectHubService["Service"],
  projectId: ProjectId,
  rawTaskRef: string,
) {
  const trimmed = rawTaskRef.trim();
  const parsed = parseExplicitTaskRef(trimmed);
  if (parsed.kind === "invalid") {
    return yield* invalid(formatInvalidTaskRefMessage(trimmed));
  }
  const lookup =
    parsed.kind === "seq"
      ? hub.board.getTaskBySeq(projectId, parsed.seq)
      : hub.board.getTask(projectId, parsed.id);
  return yield* lookup.pipe(
    Effect.mapError((error) =>
      error._tag === "ProjectHubNotFoundError"
        ? invalid(formatTaskNotFoundMessage(trimmed))
        : mapDomainError(error),
    ),
  );
});

const isIn = <T extends string>(list: ReadonlyArray<T>, value: string): value is T =>
  (list as ReadonlyArray<string>).includes(value);

const effectiveRuntimeMode = (caller: Caller) =>
  caller.scope.runtimeModeCeiling !== undefined &&
  runtimeModeRank(caller.scope.runtimeModeCeiling) < runtimeModeRank(caller.limits.runtimeMode)
    ? caller.scope.runtimeModeCeiling
    : caller.limits.runtimeMode;

const isUnboundLegacyPeer = (caller: Caller) =>
  caller.scope.client?.linked === true && caller.scope.client.peerEnvironmentId === undefined;

const PROJECT_HUB_WRITE_ACCESS = { what: "change this environment's Project Hub" } as const;

const assertPeerWriteCeiling = (caller: Caller) =>
  caller.scope.client?.linked === true &&
  (caller.limits.runtimeMode !== "full-access" || caller.limits.interactionMode !== "default")
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `Changing this environment's Project Hub over a linked environment requires full-access/default mode, but this forwarded call is limited to ${caller.limits.runtimeMode}/${caller.limits.interactionMode}. Call from a full-access/default caller over a full-access peer link, or use read-only Hub actions.`,
        }),
      )
    : Effect.void;

const ENABLE_HUB_HINT =
  "A person can turn it on from the right-hand project panel, Project Settings, or Command Palette, or a full-access thread (for its own project), Coordinator, or full-access MCP client can create it with `project_hub bootstrap_project`.";

/** Why a project has no Hub to reach, and how to get one. */
const hubNotEnabled = Effect.fn("ProjectHubMcp.hubNotEnabled")(function* (
  caller: Caller,
  projectId: ProjectId,
) {
  const projectServiceOpt = yield* Effect.serviceOption(ProjectService.ProjectService);
  const exists =
    Option.isNone(projectServiceOpt) ||
    (yield* projectServiceOpt.value.getById(projectId).pipe(
      Effect.map(Option.isSome),
      Effect.orElseSucceed(() => true),
    ));
  if (!exists) {
    const linkHint =
      caller.scope.linkedEnvironments !== false && caller.scope.client?.linked !== true
        ? " For a project on a linked environment, pass that environment's `environmentId`."
        : "";
    return yield* invalid(`No project '${projectId}' exists on this environment.${linkHint}`);
  }
  return yield* invalid(
    `Project Hub is not enabled for project '${projectId}'. ${ENABLE_HUB_HINT}`,
  );
});

/**
 * Who may reach which Hub (docs/internals/04_environment-auth.md#project-hub-access): a thread
 * reaches its own project's Hub; a Coordinator at full access also reaches other local Hubs;
 * callers from outside a thread (MCP clients, linked environments) act for the user on any Hub.
 */
const resolveCallerProject = Effect.fn("ProjectHubMcp.resolveCallerProject")(function* (
  projectId: ProjectId | undefined,
  mode: "read" | "write" | "memory-write",
  options?: { readonly otherHubs?: "refused" },
) {
  const caller = yield* readCaller();
  // T3-Mode-Limit narrows a full-access peer link downward; block narrowed peer writes.
  if (mode !== "read") yield* assertPeerWriteCeiling(caller);
  const hub = yield* ProjectHubService.ProjectHubService;
  let targetProjectId: ProjectId;
  let config;
  let reachedFromOtherHub = false;
  if (caller.caller !== undefined) {
    const ownProjectId = caller.caller.projectId;
    const ownConfig = yield* hub.getConfig(ownProjectId).pipe(Effect.mapError(mapDomainError));
    const ownHubOn =
      caller.scope.projectHubRemoteOnly !== true && ownConfig !== null && ownConfig.enabled;
    const isOwnCoordinator =
      ownHubOn &&
      caller.caller.linkOrigin === undefined &&
      ownConfig.coordinatorThreadId === caller.caller.id;
    if (projectId === undefined || projectId === ownProjectId) {
      if (!ownHubOn) {
        const remoteHint =
          caller.scope.projectHubRemoteOnly === true
            ? " To use a Project Hub on a linked environment, pass its `environmentId` and `projectId`."
            : "";
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `Project Hub is not enabled for this thread's project '${ownProjectId}'. ${ENABLE_HUB_HINT}${remoteHint}`,
        });
      }
      targetProjectId = ownProjectId;
      config = ownConfig;
    } else {
      if (!isOwnCoordinator) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `This thread is not a Coordinator and may use only its own project's Hub ('${ownProjectId}'), not '${projectId}' (cross-project Hub access requires a full-access/default Coordinator). Omit \`projectId\` to target your own Hub. Ask your Coordinator for cross-project access.`,
        });
      }
      if (options?.otherHubs === "refused") {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `Board mutations on another project's Hub ('${projectId}') are not allowed directly; changes go through its Coordinator. Omit \`projectId\` to write to your own Board ('${ownProjectId}'), or use \`project_hub message_project\` with targetProjectId '${projectId}'.`,
        });
      }
      yield* assertBroadestAccess(caller, `reach another project's Hub ('${projectId}')`);
      const otherConfig = yield* hub.getConfig(projectId).pipe(Effect.mapError(mapDomainError));
      if (otherConfig === null || !otherConfig.enabled) {
        return yield* hubNotEnabled(caller, projectId);
      }
      targetProjectId = projectId;
      config = otherConfig;
      reachedFromOtherHub = true;
    }
  } else {
    targetProjectId = yield* resolveProjectId(caller, projectId);
    const resolvedConfig = yield* hub
      .getConfig(targetProjectId)
      .pipe(Effect.mapError(mapDomainError));
    if (resolvedConfig === null || !resolvedConfig.enabled) {
      return yield* hubNotEnabled(caller, targetProjectId);
    }
    config = resolvedConfig;
  }
  const threadId = caller.scope.thread?.threadId ?? null;
  // Fail closed on dream identity lookup errors so a dream worker never downgrades to a normal worker.
  const isDreamThread =
    mode !== "read" &&
    threadId !== null &&
    (yield* hub.dreams.isDreamThread(threadId).pipe(Effect.mapError(mapDomainError)));
  // A dream worker may only change memory while its dream is active; every other Hub write is refused.
  if (mode === "write" && isDreamThread) {
    const runningDreamId =
      threadId === null
        ? null
        : yield* hub.dreams
            .runningDreamForThread(targetProjectId, threadId)
            .pipe(Effect.mapError(mapDomainError));
    if (runningDreamId !== null) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "A dream worker may only use project_memory for writes (board, artifact, and hub control writes are disabled during dreams; read-only Hub actions remain available). Use `project_memory` (including `dream_finish` with `proposedTasks` or `proposedHabits`) instead.",
      });
    }
    const partialDreamId =
      threadId === null
        ? null
        : yield* hub.dreams
            .runningDreamForThread(targetProjectId, threadId, { allowPartial: true })
            .pipe(Effect.mapError(mapDomainError));
    if (partialDreamId !== null) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "Board, artifact, and hub control writes are disabled for dream workers (read-only Hub actions remain available). This dream run is settled as partial; call `project_memory dream_finish` to finalize it.",
      });
    }
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "Board, artifact, and hub control writes are disabled for dream workers, and this dream run is no longer active (only read-only Hub actions remain available).",
    });
  }
  const isPeerLinked =
    caller.scope.client?.linked === true || caller.caller?.linkOrigin !== undefined;
  const linkedSender =
    caller.scope.client?.linked === true ? caller.scope.client.senderThread : undefined;
  const boundLinkedEnvId =
    caller.scope.client?.linked === true ? caller.scope.client.peerEnvironmentId : undefined;
  if (
    caller.scope.client?.linked === true &&
    linkedSender !== undefined &&
    (linkedSender.environmentId === caller.scope.environmentId ||
      boundLinkedEnvId === undefined ||
      linkedSender.environmentId !== boundLinkedEnvId)
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        linkedSender.environmentId === caller.scope.environmentId
          ? "Linked sender header cannot claim this environment's local identity."
          : boundLinkedEnvId === undefined
            ? "Linked sender identity cannot be verified without a bound peer link environmentId."
            : "Linked sender environmentId does not match the authenticated peer link.",
    });
  }
  const effectiveLimits: PeerCallerLimits = {
    runtimeMode: effectiveRuntimeMode(caller),
    interactionMode: caller.limits.interactionMode,
  };
  const isCoordinator =
    !isPeerLinked && threadId !== null && config.coordinatorThreadId === threadId;
  const memoryActor: ProjectMemoryActorKind = isCoordinator
    ? "coordinator"
    : threadId !== null || linkedSender !== undefined
      ? "worker"
      : "user";
  const boardAuthor: ProjectBoardAuthorKind = isCoordinator
    ? "coordinator"
    : threadId !== null || linkedSender !== undefined
      ? "worker"
      : "user";
  const linkedLabel =
    linkedSender === undefined
      ? caller.scope.client?.label
      : linkedSender.title.trim().length > 0
        ? caller.scope.client?.label
          ? `${linkedSender.title} (${caller.scope.client.label})`
          : linkedSender.title
        : (caller.scope.client?.label ?? `Remote ${linkedSender.threadId.slice(0, 8)}`);
  const authorLabel = isCoordinator
    ? "Coordinator"
    : caller.caller?.title ||
      linkedLabel ||
      (threadId !== null ? `Thread ${threadId.slice(0, 8)}` : "Client");
  const effectiveThreadId = threadId ?? linkedSender?.threadId ?? null;
  const authorEnvironmentId =
    threadId !== null
      ? caller.scope.environmentId
      : (boundLinkedEnvId ?? linkedSender?.environmentId ?? null);
  return {
    caller,
    hub,
    projectId: targetProjectId,
    config,
    threadId,
    isDreamThread,
    effectiveThreadId,
    authorEnvironmentId,
    effectiveLimits,
    isCoordinator,
    reachedFromOtherHub,
    memoryActor,
    boardAuthor,
    authorLabel,
  };
});

const resolveRemotePeerProbe = Effect.gen(function* () {
  const peerLinksOpt = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const peerMcpClientOpt = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
  return Option.isSome(peerLinksOpt) && Option.isSome(peerMcpClientOpt)
    ? { peerLinks: peerLinksOpt.value, peerMcpClient: peerMcpClientOpt.value }
    : null;
});

const assertPeerTargetsAuthorized = Effect.fn("ProjectHubMcp.assertPeerTargetsAuthorized")(
  function* (input: {
    readonly caller: Caller;
    readonly effectiveLimits: PeerCallerLimits;
    readonly targets: ReadonlyArray<ResolvedPeerTarget>;
  }) {
    for (const target of input.targets) {
      if (target.shell !== null) {
        yield* assertTargetWithinLimits(input.effectiveLimits, target.shell);
        yield* assertSameLink(input.caller, target.shell);
      } else if (target.remoteThread !== null) {
        yield* assertNotLinked(input.caller, "notify a worker on another linked environment");
        if (target.remoteThread.linkAccess === "read-only") {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `Linked environment '${target.remoteThread.environmentId}' was linked with read-only access and cannot receive peer worker notifications.`,
          });
        }
        const remoteTargetModes = {
          id: target.remoteThread.threadId,
          runtimeMode: target.remoteThread.runtimeMode,
          interactionMode: target.remoteThread.interactionMode,
        };
        yield* assertTargetWithinLimits(input.effectiveLimits, remoteTargetModes);
        yield* assertTargetWithinLimits(
          { runtimeMode: target.remoteThread.linkAccess, interactionMode: "default" },
          remoteTargetModes,
        );
      } else if (
        target.peer.targetEnvironmentId !== null &&
        target.peer.targetEnvironmentId !== input.caller.scope.environmentId
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `Remote peer '${target.peer.threadId}' on environment '${target.peer.targetEnvironmentId}' could not be authoritatively verified.`,
        });
      }
    }
  },
);

const resolveProjectTitle = Effect.fn("ProjectHubMcp.resolveProjectTitle")(function* (
  projectId: ProjectId,
) {
  const projectServiceOpt = yield* Effect.serviceOption(ProjectService.ProjectService);
  if (Option.isNone(projectServiceOpt)) {
    return projectId as string;
  }
  const projectOpt = yield* projectServiceOpt.value
    .getById(projectId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  return Option.isSome(projectOpt) ? projectOpt.value.title : (projectId as string);
});

/**
 * A caller with no thread behind it: an MCP client, or a verified linked environment's own request
 * (`T3-Sender-Thread` names a thread when a linked environment calls for one; legacy unbound peer
 * links cannot verify forwarded identities so they never qualify as threadless owner control).
 */
const actsForUser = (caller: Caller) =>
  caller.caller === undefined &&
  caller.scope.client?.senderThread === undefined &&
  !isUnboundLegacyPeer(caller);

const hasHubControl = (access: {
  readonly caller: Caller;
  readonly isCoordinator: boolean;
  readonly reachedFromOtherHub: boolean;
}) => {
  if (access.isCoordinator || access.reachedFromOtherHub) return true;
  if (!actsForUser(access.caller)) return false;
  const broadest = access.caller.scope.runtimeModeCeiling ?? "full-access";
  return (
    runtimeModeRank(access.caller.limits.runtimeMode) >= runtimeModeRank(broadest) &&
    access.caller.limits.interactionMode === "default"
  );
};

/** Who may change a Hub's settings or schedule its Coordinator's work. */
const assertHubControl = Effect.fn("ProjectHubMcp.assertHubControl")(function* (
  access: {
    readonly caller: Caller;
    readonly isCoordinator: boolean;
    readonly reachedFromOtherHub: boolean;
  },
  action: string,
  toolName: "project_hub" | "project_memory" = "project_hub",
) {
  if (access.isCoordinator || access.reachedFromOtherHub) return;
  if (isUnboundLegacyPeer(access.caller)) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `This legacy peer link is not bound to a verified environmentId; re-pair the link before calling \`${toolName} ${action}\`.`,
    });
  }
  if (actsForUser(access.caller)) {
    return yield* assertBroadestAccess(access.caller, `call \`${toolName} ${action}\``);
  }
  return yield* new OrchestratorMcpFailure({
    code: "capability_denied",
    message: `Only this Hub's Coordinator, another Hub's Coordinator at full access, or an MCP client at full access may call \`${toolName} ${action}\`. This thread is not this Hub's Coordinator; ask it with \`project_board\` \`post\` and \`@coordinator\`.`,
  });
});

const coordinatorOnly = (action: string, detail = "") =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: `Only a Project Hub Coordinator thread may call \`project_hub ${action}\`${detail}.`,
  });

const assertSelfBootstrapModes = (caller: Caller) => {
  const runtimeMode = effectiveRuntimeMode(caller);
  if (
    runtimeMode !== "full-access" ||
    caller.limits.runtimeMode !== "full-access" ||
    caller.limits.interactionMode !== "default"
  ) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `\`project_hub bootstrap_project\` requires full-access/default mode, but this thread is limited to ${runtimeMode}/${caller.limits.interactionMode}. Switch this thread to full-access/default mode, or run \`bootstrap_project\` from a full-access Coordinator or MCP client.`,
      }),
    );
  }
  return Effect.void;
};

const authorizeCrossProjectCaller = Effect.fn("ProjectHubMcp.authorizeCrossProjectCaller")(
  function* (
    action: "bootstrap_project" | "message_project",
    options?: {
      readonly bootstrapKey?: string | undefined;
      readonly verifyLiveCaller?: boolean | undefined;
    },
  ) {
    const caller = yield* readCaller();
    if (options?.verifyLiveCaller === true) {
      yield* assertLiveCaller(caller);
    }
    const hub = yield* ProjectHubService.ProjectHubService;
    if (caller.caller !== undefined) {
      const isPeerLinked =
        caller.scope.client?.linked === true || caller.caller.linkOrigin !== undefined;
      const ownProjectId = caller.caller.projectId;
      const ownConfig = yield* hub.getConfig(ownProjectId).pipe(Effect.mapError(mapDomainError));
      const ownHubEnabled =
        caller.scope.projectHubRemoteOnly !== true &&
        ownConfig !== null &&
        ownConfig.enabled &&
        ownConfig.handoffTombstone == null;
      const isOwnCoordinator =
        ownHubEnabled && !isPeerLinked && ownConfig.coordinatorThreadId === caller.caller.id;
      if (!isOwnCoordinator) {
        if (
          action === "bootstrap_project" &&
          !isPeerLinked &&
          caller.scope.projectHubRemoteOnly !== true
        ) {
          // A local full-access/default thread on an unconfigured project (no Hub config row) may self-bootstrap.
          if (ownConfig === null) {
            yield* assertSelfBootstrapModes(caller);
            return {
              kind: "self-bootstrap" as const,
              caller,
              hub,
              isPeerLinked: false as const,
              sourceProjectId: ownProjectId,
              sourceThreadId: caller.caller.id,
              activeRunId: caller.caller.activeRunId,
            };
          }
          // A disabled or handed-off Hub must never allow self-bootstrap creation or receipt replay.
          if (!ownConfig.enabled || ownConfig.handoffTombstone != null) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message:
                ownConfig.handoffTombstone != null
                  ? `Project Hub for '${ownProjectId}' has been handed off to '${ownConfig.handoffTombstone.movedTo}' and cannot be self-bootstrapped.`
                  : `Project Hub for '${ownProjectId}' is disabled and cannot be self-bootstrapped; re-enable it from T3 Code or via a full-access MCP client.`,
            });
          }
          // On an already-enabled Hub, allow only dedupe-key receipt replay for the initiating thread.
          if (options?.bootstrapKey !== undefined) {
            yield* assertSelfBootstrapModes(caller);
            return {
              kind: "self-bootstrap-replay" as const,
              caller,
              hub,
              isPeerLinked: false as const,
              sourceProjectId: ownProjectId,
              sourceThreadId: caller.caller.id,
              activeRunId: caller.caller.activeRunId,
            };
          }
        }
        return yield* coordinatorOnly(
          action,
          action === "bootstrap_project"
            ? " (or an MCP client at full access, or a full-access thread bootstrapping its own unconfigured project); this thread is not its project's local Coordinator"
            : "; this thread is not its project's local Coordinator",
        );
      }
      if (caller.limits.interactionMode !== "default") {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `\`project_hub ${action}\` requires default interaction mode, but this Coordinator is limited to ${caller.limits.runtimeMode}/${caller.limits.interactionMode}. Switch out of plan mode to run \`project_hub ${action}\`.`,
        });
      }
      if (action === "bootstrap_project") {
        const runtimeMode = effectiveRuntimeMode(caller);
        if (runtimeMode !== "full-access" || caller.limits.runtimeMode !== "full-access") {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `\`project_hub bootstrap_project\` requires full-access/default mode, but this Coordinator is limited to ${runtimeMode}/${caller.limits.interactionMode}. Switch this Coordinator to full-access/default mode or use a full-access MCP client.`,
          });
        }
      }
      return {
        kind: "local" as const,
        caller,
        hub,
        isPeerLinked: false as const,
        sourceProjectId: ownProjectId,
        sourceThreadId: caller.caller.id,
        activeRunId: caller.caller.activeRunId,
      };
    }

    const linkedClient = caller.scope.client?.linked === true ? caller.scope.client : undefined;
    const boundPeerEnvironmentId = linkedClient?.peerEnvironmentId;
    const federationSource = linkedClient?.federationSource;
    if (
      boundPeerEnvironmentId !== undefined &&
      federationSource !== undefined &&
      federationSource.environmentId === boundPeerEnvironmentId
    ) {
      yield* assertPeerWriteCeiling(caller);
      return {
        kind: "peer" as const,
        caller,
        hub,
        isPeerLinked: true as const,
        federationSource,
        sourceProjectId: federationSource.projectId,
        sourceThreadId: federationSource.coordinatorThreadId,
        activeRunId: null,
      };
    }
    if (action === "message_project") {
      return yield* coordinatorOnly(
        action,
        " (or a verified Coordinator on a linked environment), because the message names its source project",
      );
    }
    if (isUnboundLegacyPeer(caller)) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `This legacy peer link is not bound to a verified environmentId; re-pair the link before calling \`project_hub ${action}\`.`,
      });
    }
    if (!actsForUser(caller)) {
      return yield* coordinatorOnly(
        action,
        " (or an MCP client at full access); this thread on a linked environment is neither",
      );
    }
    // An MCP client acts for the user, who may create a Hub; it launches a full-access Coordinator.
    yield* assertPeerWriteCeiling(caller);
    yield* assertBroadestAccess(caller, "call `project_hub bootstrap_project`");
    return {
      kind: "client" as const,
      caller,
      hub,
      isPeerLinked: linkedClient !== undefined,
      sourceProjectId: undefined,
      sourceThreadId: null,
      activeRunId: null,
    };
  },
);

const extractHopCountFromPayload = (payload: unknown): number => {
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    const candidate = (payload as { readonly hopCount?: unknown }).hopCount;
    if (typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 1) {
      return candidate;
    }
  }
  return 1;
};

const assertCrossProjectHopLimit = (hopCount: number) => {
  if (!Number.isInteger(hopCount) || hopCount < 1) {
    return Effect.fail(invalid("`hopCount` must be a positive integer."));
  }
  if (hopCount > MAX_CROSS_PROJECT_HOP_COUNT) {
    return Effect.fail(
      invalid(
        `Cross-project message hopCount (${hopCount}) exceeds the maximum hop depth of ${MAX_CROSS_PROJECT_HOP_COUNT}.`,
      ),
    );
  }
  return Effect.succeed(hopCount);
};

const resolveCrossProjectHopCountResult = Effect.fn(
  "ProjectHubMcp.resolveCrossProjectHopCountResult",
)(function* (input: {
  readonly auth:
    | {
        readonly kind: "local";
        readonly hub: ProjectHubService.ProjectHubService["Service"];
        readonly sourceProjectId: ProjectId;
        readonly activeRunId: import("@t3tools/contracts/baseSchemas").RunId | null;
      }
    | { readonly kind: "peer" | "client" };
  readonly requestedHopCount: number | undefined;
  readonly replyToEventId: string | undefined;
}) {
  if (
    input.requestedHopCount !== undefined &&
    (!Number.isInteger(input.requestedHopCount) || input.requestedHopCount < 1)
  ) {
    return yield* invalid("`hopCount` must be a positive integer.");
  }

  let parentHopCount: number | null = null;
  if (input.auth.kind === "peer" && input.replyToEventId !== undefined) {
    return yield* invalid(
      `Unknown \`replyToEventId\` '${input.replyToEventId}': cannot resolve a source inbox event on a linked environment without a committed bootstrap receipt.`,
    );
  }
  if (input.auth.kind === "local") {
    if (input.replyToEventId !== undefined) {
      const referenced = yield* input.auth.hub.inbox
        .getEventById(input.auth.sourceProjectId, input.replyToEventId)
        .pipe(Effect.mapError(mapDomainError));
      if (referenced === null) {
        return {
          ok: false as const,
          missingReplyTo: true as const,
          error: invalid(
            `Unknown \`replyToEventId\` '${input.replyToEventId}' for this project's inbox.`,
          ),
        };
      }
      if (referenced.kind === "cross_project_message") {
        parentHopCount = extractHopCountFromPayload(referenced.payload);
      }
    }
    const activeTurnMaxHop = yield* input.auth.hub.inbox
      .getMaxActiveCrossProjectHopCount(input.auth.sourceProjectId, input.auth.activeRunId)
      .pipe(Effect.mapError(mapDomainError));
    if (activeTurnMaxHop !== null) {
      parentHopCount =
        parentHopCount === null ? activeTurnMaxHop : Math.max(parentHopCount, activeTurnMaxHop);
    }
  }

  const derivedMinHop = parentHopCount === null ? 1 : parentHopCount + 1;
  const effectiveHop = Math.max(input.requestedHopCount ?? 1, derivedMinHop);
  return {
    ok: true as const,
    hopCount: yield* assertCrossProjectHopLimit(effectiveHop),
  };
});

const resolveCrossProjectHopCount = Effect.fn("ProjectHubMcp.resolveCrossProjectHopCount")(
  function* (input: {
    readonly auth:
      | {
          readonly kind: "local";
          readonly hub: ProjectHubService.ProjectHubService["Service"];
          readonly sourceProjectId: ProjectId;
          readonly activeRunId: import("@t3tools/contracts/baseSchemas").RunId | null;
        }
      | { readonly kind: "peer" | "client" };
    readonly requestedHopCount: number | undefined;
    readonly replyToEventId: string | undefined;
  }) {
    const result = yield* resolveCrossProjectHopCountResult(input);
    if (!result.ok) {
      return yield* result.error;
    }
    return result.hopCount;
  },
);

const buildLocalFederationSource = Effect.fn("ProjectHubMcp.buildLocalFederationSource")(
  function* (auth: {
    readonly caller: Caller;
    readonly sourceProjectId: ProjectId;
    readonly sourceThreadId: import("@t3tools/contracts/baseSchemas").ThreadId;
  }) {
    const projectTitle = yield* resolveProjectTitle(auth.sourceProjectId);
    return {
      environmentId: auth.caller.scope.environmentId,
      projectId: auth.sourceProjectId,
      coordinatorThreadId: auth.sourceThreadId,
      projectTitle,
    } satisfies McpInvocationContext.McpLinkedFederationSource;
  },
);

/** The calling thread as a verified Coordinator source, when it is its local Hub's Coordinator. */
const localCoordinatorSource = Effect.fn("ProjectHubMcp.localCoordinatorSource")(function* (
  caller: Caller,
) {
  if (caller.caller === undefined || caller.caller.linkOrigin !== undefined) return undefined;
  const hub = yield* ProjectHubService.ProjectHubService;
  const config = yield* hub
    .getConfig(caller.caller.projectId)
    .pipe(Effect.orElseSucceed(() => null));
  if (config === null || !config.enabled || config.coordinatorThreadId !== caller.caller.id) {
    return undefined;
  }
  return yield* buildLocalFederationSource({
    caller,
    sourceProjectId: caller.caller.projectId,
    sourceThreadId: caller.caller.id,
  });
});

type ProjectHubToolInput = import("effect/ai").Tool.Parameters<typeof ProjectHubControlTool>;

interface ArtifactFiles {
  readonly attachmentsDir: string;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
}

interface ArtifactSource {
  readonly content?: string | undefined;
  readonly attachmentId?: string | undefined;
  readonly sourcePath?: string | undefined;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

interface SourcePathDenial {
  readonly reason: string;
  readonly allowUploadAlternative: boolean;
}

const sourcePathDenial = Effect.fn("ProjectHubMcp.sourcePathDenial")(function* (caller: Caller) {
  if (
    callerLinkOrigin(caller) !== undefined ||
    caller.scope.client?.linked === true ||
    caller.scope.projectHubRemoteOnly === true
  ) {
    return {
      reason:
        "this call comes from a linked/remote session rather than a local thread on this machine",
      allowUploadAlternative: false,
    } satisfies SourcePathDenial;
  }
  if (caller.caller === undefined) {
    return {
      reason:
        "this caller is an outside MCP client rather than a local Project Hub Coordinator thread",
      allowUploadAlternative: true,
    } satisfies SourcePathDenial;
  }
  const runtimeMode = effectiveRuntimeMode(caller);
  const interactionMode = caller.limits.interactionMode;
  const hub = yield* ProjectHubService.ProjectHubService;
  const ownConfig = yield* hub
    .getConfig(caller.caller.projectId)
    .pipe(Effect.mapError(mapDomainError));
  const isOwnCoordinator =
    ownConfig !== null && ownConfig.enabled && ownConfig.coordinatorThreadId === caller.caller.id;
  if (!isOwnCoordinator) {
    return {
      reason: "this thread is not its project's Project Hub Coordinator",
      allowUploadAlternative: true,
    } satisfies SourcePathDenial;
  }
  if (runtimeMode !== "full-access" || interactionMode !== "default") {
    return {
      reason: `this Coordinator is limited to ${runtimeMode}/${interactionMode} instead of full-access/default mode`,
      allowUploadAlternative: true,
    } satisfies SourcePathDenial;
  }
  return null;
});

const sourcePathDenied = (field: string, denial: SourcePathDenial) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: denial.allowUploadAlternative
      ? `${field}: \`sourcePath\` reads a local file on this machine and is restricted to a local Project Hub Coordinator at full-access/default mode (${denial.reason}). Pass inline \`content\` instead, or upload the file with \`t3_attachment_prepare_upload\` and pass \`attachmentId\`.`
      : `${field}: \`sourcePath\` reads a local file on this machine and is restricted to a local Project Hub Coordinator at full-access/default mode (${denial.reason}). Pass inline \`content\` instead.`,
  });

const NONBLOCK_READ_FLAGS = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NONBLOCK ?? 0);

const isMissingFileError = (cause: unknown): boolean =>
  cause instanceof Error &&
  "code" in cause &&
  (cause.code === "ENOENT" || cause.code === "ENOTDIR");

type ReadBoundedFileResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly missing: boolean; readonly error: OrchestratorMcpFailure };

export const readBoundedFile = Effect.fn("ProjectHubMcp.readBoundedFile")(function* (
  filePath: string,
  field: string,
  label: string,
  openFile: (path: string, flags: number) => Promise<NodeFSP.FileHandle> = (p, f) =>
    NodeFSP.open(p, f),
) {
  const maxBytes = ProjectArtifactService.MAX_ARTIFACT_BYTES;
  return yield* Effect.tryPromise({
    try: async (): Promise<ReadBoundedFileResult> => {
      let handle: NodeFSP.FileHandle;
      try {
        handle = await openFile(filePath, NONBLOCK_READ_FLAGS);
      } catch (cause) {
        return {
          ok: false,
          missing: isMissingFileError(cause),
          error: invalid(`${field}: cannot read ${label}.`),
        };
      }
      try {
        const info = await handle.stat();
        if (!info.isFile()) {
          return {
            ok: false,
            missing: false,
            error: invalid(`${field}: ${label} is not a file.`),
          };
        }
        if (info.size > maxBytes) {
          return {
            ok: false,
            missing: false,
            error: invalid(
              `${field}: ${label} is ${info.size} bytes; an artifact holds at most ${maxBytes} bytes.`,
            ),
          };
        }
        const chunks: Array<Uint8Array> = [];
        let total = 0;
        while (total <= maxBytes) {
          const remaining = maxBytes + 1 - total;
          const buf = Buffer.allocUnsafe(Math.min(remaining, 65_536));
          const { bytesRead } = await handle.read(buf, 0, buf.byteLength, null);
          if (bytesRead === 0) break;
          total += bytesRead;
          if (total > maxBytes) {
            return {
              ok: false,
              missing: false,
              error: invalid(
                `${field}: ${label} exceeds ${maxBytes} bytes; an artifact holds at most ${maxBytes} bytes.`,
              ),
            };
          }
          chunks.push(buf.subarray(0, bytesRead));
        }
        const combined = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          combined.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return { ok: true, bytes: combined };
      } catch {
        return {
          ok: false,
          missing: false,
          error: invalid(`${field}: cannot read ${label}.`),
        };
      } finally {
        await handle.close().catch(() => {});
      }
    },
    catch: () => invalid(`${field}: cannot read ${label}.`),
  });
});

const consumePendingUploads = (files: ArtifactFiles, attachmentIds: ReadonlyArray<string>) => {
  const unique = Array.from(new Set(attachmentIds));
  return Effect.forEach(
    unique,
    (attachmentId) =>
      Upload.consumePendingUpload({
        attachmentsDir: files.attachmentsDir,
        attachmentId,
        fs: files.fs,
      }),
    { discard: true },
  );
};

const releasePendingUploads = (
  files: ArtifactFiles,
  attachmentIds: ReadonlyArray<string>,
): void => {
  for (const attachmentId of new Set(attachmentIds)) {
    Upload.releasePendingUpload({
      attachmentsDir: files.attachmentsDir,
      attachmentId,
    });
  }
};

type ArtifactContentResult =
  | {
      readonly ok: true;
      readonly content: string;
      readonly verifiedAttachmentId: string | undefined;
    }
  | { readonly ok: false; readonly missing: boolean; readonly error: OrchestratorMcpFailure };

const decodeArtifactUtf8 = (
  bytes: Uint8Array,
  field: string,
  label: string,
):
  | { readonly ok: true; readonly content: string }
  | { readonly ok: false; readonly missing: false; readonly error: OrchestratorMcpFailure } => {
  try {
    return { ok: true, content: utf8.decode(bytes) };
  } catch {
    return {
      ok: false,
      missing: false,
      error: invalid(
        `${field}: ${label} is not UTF-8 text. Artifacts hold text such as Markdown, HTML, JSON or code.`,
      ),
    };
  }
};

const pendingUploadOwnershipDenied = (field: string, attachmentId: string) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: `${field}: pending upload '${attachmentId}' is not owned by this caller (each upload is bound to the thread or client that called \`t3_attachment_prepare_upload\`). Prepare a new upload from this caller or pass inline \`content\` instead.`,
  });

const pendingUploadInUse = (field: string, attachmentId: string) =>
  invalid(
    `${field}: pending upload '${attachmentId}' is already being imported by another request.`,
  );

const pendingUploadMissing = (field: string, attachmentId: string) =>
  invalid(
    `${field}: no pending upload owned by this caller for attachmentId '${attachmentId}'. Get one from \`t3_attachment_prepare_upload\` and POST the file's bytes to its uploadUrl first; uploads expire after 24 hours and are consumed on import.`,
  );

/** Artifact text from inline `content`, an uploaded attachment, or a file on this machine. */
const resolveArtifactContentResult = Effect.fn("ProjectHubMcp.resolveArtifactContentResult")(
  function* (
    files: ArtifactFiles,
    caller: Caller,
    source: ArtifactSource,
    field: string,
  ): Effect.fn.Return<
    ArtifactContentResult,
    OrchestratorMcpFailure,
    ProjectHubService.ProjectHubService
  > {
    const given = [source.content, source.attachmentId, source.sourcePath].filter(
      (value) => value !== undefined,
    ).length;
    if (given !== 1) {
      return {
        ok: false,
        missing: false,
        error: invalid(
          `${field} needs exactly one of \`content\`, \`attachmentId\` (a finished \`t3_attachment_prepare_upload\` upload), or \`sourcePath\`.`,
        ),
      };
    }
    if (source.content !== undefined) {
      return { ok: true, content: source.content, verifiedAttachmentId: undefined };
    }
    if (source.attachmentId !== undefined) {
      const attachmentId = source.attachmentId;
      const nowMs = yield* Clock.currentTimeMillis;
      const owner = McpInvocationContext.pendingUploadOwner(caller.scope);
      const claim = Upload.claimPendingUpload({
        attachmentsDir: files.attachmentsDir,
        attachmentId,
        owner,
        nowMs,
      });
      if (!claim.ok) {
        if (claim.reason === "not_owner") {
          return {
            ok: false,
            missing: false,
            error: pendingUploadOwnershipDenied(field, attachmentId),
          };
        }
        if (claim.reason === "in_use") {
          return {
            ok: false,
            missing: false,
            error: pendingUploadInUse(field, attachmentId),
          };
        }
        return {
          ok: false,
          missing: true,
          error: pendingUploadMissing(field, attachmentId),
        };
      }
      let keepClaim = false;
      return yield* Effect.gen(function* () {
        const attachmentPath =
          parseThreadSegmentFromAttachmentId(attachmentId) === PENDING_ATTACHMENT_THREAD_SEGMENT
            ? resolveAttachmentPathById({
                attachmentsDir: files.attachmentsDir,
                attachmentId,
              })
            : null;
        if (attachmentPath === null) {
          return {
            ok: false as const,
            missing: true,
            error: invalid(
              `${field}: no uploaded file for attachmentId '${attachmentId}'. Get one from \`t3_attachment_prepare_upload\` and POST the file's bytes to its uploadUrl first; uploads expire after 24 hours.`,
            ),
          };
        }
        const label = `attachment '${attachmentId}'`;
        const readResult = yield* readBoundedFile(attachmentPath, field, label);
        if (!readResult.ok) return readResult;
        const decoded = decodeArtifactUtf8(readResult.bytes, field, label);
        if (!decoded.ok) return decoded;
        keepClaim = true;
        return {
          ok: true as const,
          content: decoded.content,
          verifiedAttachmentId: attachmentId,
        };
      }).pipe(
        Effect.onExit(() => {
          if (!keepClaim) {
            Upload.releasePendingUpload({
              attachmentsDir: files.attachmentsDir,
              attachmentId,
            });
          }
          return Effect.void;
        }),
      );
    }

    const sourcePath = source.sourcePath!;
    const denial = yield* sourcePathDenial(caller);
    if (denial !== null) {
      return {
        ok: false,
        missing: false,
        error: sourcePathDenied(field, denial),
      };
    }
    if (!files.path.isAbsolute(sourcePath)) {
      return {
        ok: false,
        missing: false,
        error: invalid(`${field}: \`sourcePath\` must be an absolute path on this machine.`),
      };
    }
    const label = `'${sourcePath}'`;
    const readResult = yield* readBoundedFile(sourcePath, field, label);
    if (!readResult.ok) return readResult;
    const decoded = decodeArtifactUtf8(readResult.bytes, field, label);
    if (!decoded.ok) return decoded;
    return { ok: true, content: decoded.content, verifiedAttachmentId: undefined };
  },
);

const resolveArtifactContent = Effect.fn("ProjectHubMcp.resolveArtifactContent")(function* (
  files: ArtifactFiles,
  caller: Caller,
  source: ArtifactSource,
  field: string,
) {
  const result = yield* resolveArtifactContentResult(files, caller, source, field);
  if (!result.ok) {
    return yield* result.error;
  }
  return {
    content: result.content,
    verifiedAttachmentId: result.verifiedAttachmentId,
  };
});

type BootstrapArtifactInputItem = NonNullable<ProjectHubToolInput["artifacts"]>[number];
type StrippedBootstrapArtifact = Omit<
  BootstrapArtifactInputItem,
  "attachmentId" | "sourcePath" | "content"
>;

const stripArtifactSources = (
  artifacts: ReadonlyArray<BootstrapArtifactInputItem>,
): ReadonlyArray<StrippedBootstrapArtifact> =>
  artifacts.map(({ attachmentId: _a, sourcePath: _s, content: _c, ...artifact }) => artifact);

const prevalidateBootstrapArtifacts = Effect.fn("ProjectHubMcp.prevalidateBootstrapArtifacts")(
  function* (
    files: ArtifactFiles,
    caller: Caller,
    artifacts: ReadonlyArray<BootstrapArtifactInputItem>,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const owner = McpInvocationContext.pendingUploadOwner(caller.scope);
    const seenAttachmentIds = new Set<string>();
    for (const [index, artifact] of artifacts.entries()) {
      const field = `artifacts[${index}]`;
      const given = [artifact.content, artifact.attachmentId, artifact.sourcePath].filter(
        (value) => value !== undefined,
      ).length;
      if (given !== 1) {
        return yield* invalid(
          `${field} needs exactly one of \`content\`, \`attachmentId\` (a finished \`t3_attachment_prepare_upload\` upload), or \`sourcePath\`.`,
        );
      }
      if (artifact.attachmentId !== undefined) {
        if (seenAttachmentIds.has(artifact.attachmentId)) {
          return yield* invalid(
            `${field}: duplicate attachmentId '${artifact.attachmentId}'; prepare a separate upload for each artifact.`,
          );
        }
        seenAttachmentIds.add(artifact.attachmentId);
        const access = Upload.inspectPendingUploadAccess({
          attachmentsDir: files.attachmentsDir,
          attachmentId: artifact.attachmentId,
          owner,
          nowMs,
        });
        if (!access.ok && access.reason === "not_owner") {
          return yield* pendingUploadOwnershipDenied(field, artifact.attachmentId);
        }
        if (!access.ok && access.reason === "in_use") {
          return yield* pendingUploadInUse(field, artifact.attachmentId);
        }
      } else if (artifact.sourcePath !== undefined) {
        const denial = yield* sourcePathDenial(caller);
        if (denial !== null) {
          return yield* sourcePathDenied(field, denial);
        }
        if (!files.path.isAbsolute(artifact.sourcePath)) {
          return yield* invalid(
            `${field}: \`sourcePath\` must be an absolute path on this machine.`,
          );
        }
      }
    }
  },
);

const resolveBootstrapArtifacts = Effect.fn("ProjectHubMcp.resolveBootstrapArtifacts")(function* (
  files: ArtifactFiles,
  caller: Caller,
  artifacts: ProjectHubToolInput["artifacts"],
) {
  if (artifacts === undefined) {
    return {
      artifacts: undefined,
      verifiedAttachmentIds: [] as ReadonlyArray<string>,
    };
  }
  yield* prevalidateBootstrapArtifacts(files, caller, artifacts);
  const verifiedAttachmentIds: Array<string> = [];
  let keepClaims = false;
  return yield* Effect.gen(function* () {
    const resolved: Array<StrippedBootstrapArtifact & { readonly content: string }> = [];
    for (const [index, { attachmentId, sourcePath, content, ...artifact }] of artifacts.entries()) {
      const item = yield* resolveArtifactContent(
        files,
        caller,
        { content, attachmentId, sourcePath },
        `artifacts[${index}]`,
      );
      if (item.verifiedAttachmentId !== undefined) {
        verifiedAttachmentIds.push(item.verifiedAttachmentId);
      }
      resolved.push({ ...artifact, content: item.content });
    }
    keepClaims = true;
    return {
      artifacts: resolved,
      verifiedAttachmentIds: [...verifiedAttachmentIds],
    };
  }).pipe(
    Effect.onExit(() => {
      if (!keepClaims) {
        releasePendingUploads(files, verifiedAttachmentIds);
      }
      return Effect.void;
    }),
  );
});

const resolveRemoteBootstrapArtifacts = Effect.fn("ProjectHubMcp.resolveRemoteBootstrapArtifacts")(
  function* (
    files: ArtifactFiles,
    caller: Caller,
    artifacts: ProjectHubToolInput["artifacts"],
    options: { readonly allowMissingForReplay: boolean; readonly replayOnly: boolean },
  ) {
    if (artifacts === undefined) {
      return {
        artifacts: undefined,
        verifiedAttachmentIds: [] as ReadonlyArray<string>,
      };
    }
    yield* prevalidateBootstrapArtifacts(files, caller, artifacts);
    if (options.replayOnly) {
      return {
        artifacts: stripArtifactSources(artifacts),
        verifiedAttachmentIds: [] as ReadonlyArray<string>,
      };
    }
    const verifiedAttachmentIds: Array<string> = [];
    let keepClaims = false;
    return yield* Effect.gen(function* () {
      const resolved: Array<StrippedBootstrapArtifact & { readonly content?: string | undefined }> =
        [];
      for (const [
        index,
        { attachmentId, sourcePath, content, ...artifact },
      ] of artifacts.entries()) {
        const item = yield* resolveArtifactContentResult(
          files,
          caller,
          { content, attachmentId, sourcePath },
          `artifacts[${index}]`,
        );
        if (!item.ok) {
          if (item.missing && options.allowMissingForReplay) {
            releasePendingUploads(files, verifiedAttachmentIds);
            verifiedAttachmentIds.length = 0;
            keepClaims = true;
            return {
              artifacts: stripArtifactSources(artifacts),
              verifiedAttachmentIds: [] as ReadonlyArray<string>,
            };
          }
          return yield* item.error;
        }
        if (item.verifiedAttachmentId !== undefined) {
          verifiedAttachmentIds.push(item.verifiedAttachmentId);
        }
        resolved.push({ ...artifact, content: item.content });
      }
      keepClaims = true;
      return {
        artifacts: resolved,
        verifiedAttachmentIds: [...verifiedAttachmentIds],
      };
    }).pipe(
      Effect.onExit(() => {
        if (!keepClaims) {
          releasePendingUploads(files, verifiedAttachmentIds);
        }
        return Effect.void;
      }),
    );
  },
);

const prepareRemoteFederationCall = Effect.fn("ProjectHubMcp.prepareRemoteFederationCall")(
  function* (files: ArtifactFiles, input: ProjectHubToolInput, targetEnvironmentId: EnvironmentId) {
    if (input.action !== "bootstrap_project" && input.action !== "message_project") {
      return undefined;
    }
    if (
      input.targetEnvironmentId !== undefined &&
      input.targetEnvironmentId !== targetEnvironmentId
    ) {
      return yield* invalid(
        "Conflicting `environmentId` and `targetEnvironmentId` targets; specify one linked environment.",
      );
    }
    const auth = yield* authorizeCrossProjectCaller(input.action);
    if (auth.kind === "self-bootstrap" || auth.kind === "self-bootstrap-replay") {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "A non-Coordinator thread may only bootstrap its own local project's Hub, not a remote environment.",
      });
    }
    if (auth.isPeerLinked) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `Linked callers cannot forward \`${input.action}\` to another linked environment.`,
      });
    }
    if (auth.caller.scope.linkedEnvironments === false) {
      return yield* PeerForwarding.linkedEnvironmentsOff;
    }
    if (
      auth.caller.limits.runtimeMode !== "full-access" ||
      auth.caller.limits.interactionMode !== "default"
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `Forwarding \`project_hub ${input.action}\` requires full-access/default mode, but this caller is limited to ${auth.caller.limits.runtimeMode}/${auth.caller.limits.interactionMode}.`,
      });
    }

    // An MCP client's bootstrap carries no source project; the remote Hub records it as the user's.
    const federationSource =
      auth.kind === "local" ? yield* buildLocalFederationSource(auth) : undefined;

    if (input.action === "bootstrap_project") {
      const targetProjectId = yield* required(
        input.targetProjectId ?? input.projectId,
        "projectId",
        {
          action: "project_hub bootstrap_project",
          detail: "or `targetProjectId` naming the unconfigured project to initialize",
        },
      );
      const hasDedupeKey =
        input.dedupeKey !== undefined &&
        input.dedupeKey !== null &&
        input.dedupeKey.trim().length > 0;
      const hasHandoffPrompt = (input.handoffPrompt?.trim().length ?? 0) > 0;
      let hopCount: number | undefined;
      let replayOnlyDueToReplyTo = false;
      if (hasHandoffPrompt && auth.kind === "local") {
        const hopResult = yield* resolveCrossProjectHopCountResult({
          auth,
          requestedHopCount: input.hopCount,
          replyToEventId: input.replyToEventId,
        });
        if (!hopResult.ok) {
          if (hasDedupeKey && hopResult.missingReplyTo) {
            replayOnlyDueToReplyTo = true;
          } else {
            return yield* hopResult.error;
          }
        } else {
          hopCount = hopResult.hopCount;
        }
      }
      // Uploads and local files live here, so they travel as content. On a dedupeKey retry after
      // the local upload/file is gone or replyToEventId was pruned, forward uncreatable metadata so
      // the remote replays a committed receipt (even if disabled) or fails closed if none exists.
      const resolvedArtifacts = yield* resolveRemoteBootstrapArtifacts(
        files,
        auth.caller,
        input.artifacts,
        { allowMissingForReplay: hasDedupeKey, replayOnly: replayOnlyDueToReplyTo },
      );
      // Recheck live caller authorization after async artifact preparation for both targetEnvironmentId and generic environmentId forwarding.
      const liveAuth = yield* authorizeCrossProjectCaller("bootstrap_project", {
        verifyLiveCaller: true,
      }).pipe(
        Effect.flatMap((nextAuth) => {
          if (nextAuth.kind === "self-bootstrap" || nextAuth.kind === "self-bootstrap-replay") {
            return Effect.fail(
              new OrchestratorMcpFailure({
                code: "capability_denied",
                message:
                  "A non-Coordinator thread may only bootstrap its own local project's Hub, not a remote environment.",
              }),
            );
          }
          if (nextAuth.isPeerLinked) {
            return Effect.fail(
              new OrchestratorMcpFailure({
                code: "capability_denied",
                message: `Linked callers cannot forward \`${input.action}\` to another linked environment.`,
              }),
            );
          }
          if (nextAuth.caller.scope.linkedEnvironments === false) {
            return Effect.fail(PeerForwarding.linkedEnvironmentsOff);
          }
          if (
            nextAuth.caller.limits.runtimeMode !== "full-access" ||
            nextAuth.caller.limits.interactionMode !== "default"
          ) {
            return Effect.fail(
              new OrchestratorMcpFailure({
                code: "capability_denied",
                message: `Forwarding \`project_hub ${input.action}\` requires full-access/default mode, but this caller is limited to ${nextAuth.caller.limits.runtimeMode}/${nextAuth.caller.limits.interactionMode}.`,
              }),
            );
          }
          if (
            auth.kind === "local" &&
            (nextAuth.kind !== "local" ||
              nextAuth.sourceProjectId !== auth.sourceProjectId ||
              nextAuth.sourceThreadId !== auth.sourceThreadId)
          ) {
            return Effect.fail(
              coordinatorOnly(
                "bootstrap_project",
                " (or an MCP client at full access); this thread is no longer its project's live Coordinator",
              ),
            );
          }
          return Effect.succeed(nextAuth);
        }),
        Effect.tapError(() =>
          Effect.sync(() => releasePendingUploads(files, resolvedArtifacts.verifiedAttachmentIds)),
        ),
      );
      return {
        auth: liveAuth,
        federationSource,
        verifiedAttachmentIds: resolvedArtifacts.verifiedAttachmentIds,
        params: {
          action: "bootstrap_project" as const,
          targetProjectId,
          ...(input.goal === undefined ? {} : { goal: input.goal }),
          ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
          ...(input.memory === undefined ? {} : { memory: input.memory }),
          ...(input.allowCrossProjectMessages === undefined
            ? {}
            : { allowCrossProjectMessages: input.allowCrossProjectMessages }),
          ...(input.channels === undefined ? {} : { channels: input.channels }),
          ...(resolvedArtifacts.artifacts === undefined
            ? {}
            : { artifacts: resolvedArtifacts.artifacts }),
          ...(input.tasks === undefined ? {} : { tasks: input.tasks }),
          ...(input.coordinatorModelSelection === undefined
            ? {}
            : { coordinatorModelSelection: input.coordinatorModelSelection }),
          ...(input.workerModelPreferences === undefined
            ? {}
            : { workerModelPreferences: input.workerModelPreferences }),
          ...(input.attentionPolicy === undefined
            ? {}
            : { attentionPolicy: input.attentionPolicy }),
          ...(input.dreamConfig === undefined ? {} : { dreamConfig: input.dreamConfig }),
          ...(input.nightlyDreamTime === undefined
            ? {}
            : { nightlyDreamTime: input.nightlyDreamTime }),
          ...(input.prStackCli === undefined ? {} : { prStackCli: input.prStackCli }),
          ...(input.createCoordinatorThread === undefined
            ? {}
            : { createCoordinatorThread: input.createCoordinatorThread }),
          ...(input.handoffPrompt === undefined ? {} : { handoffPrompt: input.handoffPrompt }),
          ...(hopCount === undefined ? {} : { hopCount }),
          ...(replayOnlyDueToReplyTo && input.replyToEventId !== undefined
            ? { replyToEventId: input.replyToEventId }
            : {}),
          ...(input.dedupeKey === undefined ? {} : { dedupeKey: input.dedupeKey }),
        } satisfies ProjectHubToolInput,
      };
    }

    const targetProjectId = yield* required(
      input.targetProjectId ?? input.projectId,
      "targetProjectId",
      { action: "project_hub message_project" },
    );
    const body = yield* required(input.body, "body", { action: "project_hub message_project" });
    const hopCount = yield* resolveCrossProjectHopCount({
      auth,
      requestedHopCount: input.hopCount,
      replyToEventId: input.replyToEventId,
    });
    return {
      auth,
      federationSource,
      verifiedAttachmentIds: [] as ReadonlyArray<string>,
      params: {
        action: "message_project" as const,
        targetProjectId,
        body,
        ...(input.channelName === undefined ? {} : { channelName: input.channelName }),
        ...(input.subject === undefined ? {} : { subject: input.subject }),
        ...(input.postKind === undefined ? {} : { postKind: input.postKind }),
        hopCount,
        ...(input.dedupeKey === undefined ? {} : { dedupeKey: input.dedupeKey }),
      } satisfies ProjectHubToolInput,
    };
  },
);

const makeHandlers = (
  files: ArtifactFiles,
  deps: {
    readonly shareServiceOpt: Option.Option<
      ProjectArtifactShareService.ProjectArtifactShareService["Service"]
    >;
    readonly canvasServiceOpt: Option.Option<ProjectCanvasService.ProjectCanvasService["Service"]>;
    readonly stateOwnershipOpt: Option.Option<StateOwnership.StateOwnership["Service"]>;
  },
): McpToolAccess.Handlers<typeof ProjectHubToolkit.tools> => {
  const resolveShareService = Effect.fn("ProjectHubMcp.resolveShareService")(function* () {
    const runtimeOpt = yield* Effect.serviceOption(
      ProjectArtifactShareService.ProjectArtifactShareService,
    );
    const serviceOpt = Option.isSome(runtimeOpt) ? runtimeOpt : deps.shareServiceOpt;
    if (Option.isNone(serviceOpt)) {
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "Artifact share service is unavailable on this server.",
      });
    }
    return serviceOpt.value;
  });

  const assertNonCopiedStateForShare = Effect.fn("ProjectHubMcp.assertNonCopiedStateForShare")(
    function* (action: string) {
      const runtimeOpt = yield* Effect.serviceOption(StateOwnership.StateOwnership);
      const ownershipOpt = Option.isSome(runtimeOpt) ? runtimeOpt : deps.stateOwnershipOpt;
      if (Option.isSome(ownershipOpt) && ownershipOpt.value.copiedFrom !== null) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `\`project_artifact ${action}\` is disabled while running against a copied state database.`,
        });
      }
    },
  );

  const assertShareWriteAuthorized = Effect.fn("ProjectHubMcp.assertShareWriteAuthorized")(
    function* (
      access: {
        readonly caller: Caller;
        readonly isCoordinator: boolean;
        readonly reachedFromOtherHub: boolean;
      },
      action: "share_publish" | "share_update" | "share_revoke",
    ) {
      if (
        callerLinkOrigin(access.caller) !== undefined ||
        access.caller.scope.client?.linked === true ||
        access.caller.scope.projectHubRemoteOnly === true
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `\`project_artifact ${action}\` is restricted to a local full-access/default Coordinator or local MCP client on the hosting machine.`,
        });
      }
      if (access.isCoordinator || access.reachedFromOtherHub) {
        const runtimeMode = effectiveRuntimeMode(access.caller);
        if (runtimeMode !== "full-access" || access.caller.limits.interactionMode !== "default") {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `\`project_artifact ${action}\` requires full-access/default mode, but this Coordinator is limited to ${runtimeMode}/${access.caller.limits.interactionMode}.`,
          });
        }
        return;
      }
      if (actsForUser(access.caller)) {
        const runtimeMode = effectiveRuntimeMode(access.caller);
        if (runtimeMode !== "full-access" || access.caller.limits.interactionMode !== "default") {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `\`project_artifact ${action}\` requires full-access/default mode, but this MCP client is limited to ${runtimeMode}/${access.caller.limits.interactionMode}.`,
          });
        }
        return;
      }
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `Only a local full-access/default Project Hub Coordinator or MCP client may call \`project_artifact ${action}\`.`,
      });
    },
  );

  const resolveArtifactIdForShare = Effect.fn("ProjectHubMcp.resolveArtifactIdForShare")(function* (
    hub: ProjectHubService.ProjectHubService["Service"],
    projectId: ProjectId,
    rawKey: string,
  ) {
    const trimmed = rawKey.trim();
    const list = yield* hub.artifacts
      .list(projectId, { includeArchived: true })
      .pipe(Effect.mapError(mapDomainError));
    const match = list.find((item) => item.id === trimmed || item.slug === trimmed);
    if (!match) {
      return yield* invalid(
        `ProjectArtifact '${trimmed}' was not found in this Project Hub (pass a full artifact UUID or slug; use \`project_artifact list\` to inspect available artifacts).`,
      );
    }
    return match.id;
  });

  return {
    project_memory: McpToolAccess.either(
      (input) => isIn(PROJECT_MEMORY_READ_ACTIONS, input.action),
      McpToolAccess.reads((input) =>
        Effect.gen(function* () {
          const { hub, projectId } = yield* resolveCallerProject(input.projectId, "read");
          if (input.action === "list") {
            return {
              files: yield* hub.memory.list(projectId).pipe(Effect.mapError(mapDomainError)),
            };
          }
          if (input.action === "list_habits") {
            return {
              habits: yield* hub
                .listProvisionalHabits(projectId, { includeClosed: input.includeClosed ?? false })
                .pipe(Effect.mapError(mapDomainError)),
            };
          }
          if (input.action === "search") {
            const query = yield* required(input.query, "query", {
              action: "project_memory search",
            });
            return {
              hits: yield* hub.memory
                .search(projectId, query, input.limit)
                .pipe(Effect.mapError(mapDomainError)),
            };
          }
          const relPath = input.relPath ?? "MEMORY.md";
          if (input.action === "history") {
            return {
              revisions: yield* hub.memory
                .history(projectId, relPath, input.limit)
                .pipe(Effect.mapError(mapDomainError)),
            };
          }
          const file = yield* hub.memory
            .read(projectId, relPath)
            .pipe(Effect.mapError(mapDomainError));
          const paged = pageMemoryContent(file.content, {
            offset: input.offset,
            limit: input.limit,
            section: input.section,
          });
          if (!paged.ok) return yield* invalid(paged.reason);
          return {
            file: { ...file, content: paged.content },
            ...(paged.page === null ? {} : { page: paged.page }),
          };
        }),
      ),
      McpToolAccess.writes(
        (input) =>
          Effect.gen(function* () {
            const {
              caller,
              hub,
              projectId,
              config,
              threadId,
              isDreamThread,
              isCoordinator,
              reachedFromOtherHub,
              memoryActor,
            } = yield* resolveCallerProject(input.projectId, "memory-write");
            // A dream worker's writes are tied to its live running dream (only dream_finish may
            // complete a settled partial run); a dream thread without an active run fails closed.
            const dreamRunId =
              threadId === null
                ? null
                : yield* hub.dreams
                    .runningDreamForThread(
                      projectId,
                      threadId,
                      input.action === "dream_finish" ? { allowPartial: true } : undefined,
                    )
                    .pipe(Effect.mapError(mapDomainError));
            if (input.action === "dream_inputs" || input.action === "dream_finish") {
              if (dreamRunId === null) {
                if (isDreamThread) {
                  const partialDreamId =
                    input.action === "dream_inputs" && threadId !== null
                      ? yield* hub.dreams
                          .runningDreamForThread(projectId, threadId, { allowPartial: true })
                          .pipe(Effect.mapError(mapDomainError))
                      : null;
                  return yield* new OrchestratorMcpFailure({
                    code: "capability_denied",
                    message:
                      partialDreamId !== null
                        ? "Only a running dream's worker thread can call `project_memory dream_inputs`. This dream run is settled as partial; call `project_memory dream_finish` to finalize it."
                        : `This dream run is no longer active; \`project_memory ${input.action}\` is closed for this dream worker (only read-only Hub actions remain available).`,
                  });
                }
                const alternative = hasHubControl({ caller, isCoordinator, reachedFromOtherHub })
                  ? "Use regular `project_memory` actions here, or start a separate dream worker run with `project_hub trigger_dream`."
                  : "Use regular `project_memory` actions instead.";
                return yield* new OrchestratorMcpFailure({
                  code: "capability_denied",
                  message: `Only a running dream's worker thread can call \`project_memory ${input.action}\` (this caller is not a dream worker). ${alternative}`,
                });
              }
              if (input.action === "dream_inputs") {
                const result = yield* hub.dreams
                  .dreamInputs({
                    projectId,
                    dreamRunId,
                    limit: input.limit,
                    offset: input.offset,
                  })
                  .pipe(Effect.mapError(mapDomainError));
                return {
                  inputs: result.inputs,
                  remaining: result.remaining,
                  capReached: result.capReached,
                  page: {
                    offset: result.offset,
                    limit: input.limit ?? DREAM_INPUT_PAGE_SIZE,
                    totalLines: result.inputs.length,
                    nextOffset:
                      result.remaining > 0 && !result.capReached ? result.nextOffset : null,
                  },
                };
              }
              return {
                dreamRun: yield* hub.dreams
                  .finishDream({
                    projectId,
                    dreamRunId,
                    summary: yield* required(input.summary, "summary", {
                      action: "project_memory dream_finish",
                    }),
                    proposedTasks: input.proposedTasks,
                    proposedHabits: input.proposedHabits,
                    proposedInstructionCleanups: input.proposedInstructionCleanups,
                  })
                  .pipe(Effect.mapError(mapDomainError)),
              };
            }
            if (isDreamThread && dreamRunId === null) {
              const partialDreamId =
                threadId !== null
                  ? yield* hub.dreams
                      .runningDreamForThread(projectId, threadId, { allowPartial: true })
                      .pipe(Effect.mapError(mapDomainError))
                  : null;
              return yield* new OrchestratorMcpFailure({
                code: "capability_denied",
                message:
                  partialDreamId !== null
                    ? "This dream run is settled as partial; ordinary memory writes from this dream worker are closed. Call `project_memory dream_finish` to finalize it (read-only Hub actions remain available)."
                    : "This dream run is no longer active; memory writes from this dream worker are closed (read-only Hub actions remain available).",
              });
            }
            const isDreamCaller = isDreamThread || dreamRunId !== null;
            if (input.action === "propose_habit") {
              const source: ProjectProvisionalHabitSource = isDreamCaller
                ? "dream"
                : isCoordinator
                  ? "coordinator"
                  : memoryActor === "worker"
                    ? "worker"
                    : "coordinator";
              const sourceModelKey =
                source === "worker"
                  ? (formatProvisionalHabitModelKey(caller.caller?.modelSelection) ??
                    formatProvisionalHabitModelKey(config.coordinatorModelSelection))
                  : (formatProvisionalHabitModelKey(config.coordinatorModelSelection) ??
                    formatProvisionalHabitModelKey(caller.caller?.modelSelection));
              return {
                habit: yield* hub
                  .proposeProvisionalHabit({
                    projectId,
                    title: yield* required(input.title, "title", {
                      action: "project_memory propose_habit",
                    }),
                    ruleText: yield* required(input.ruleText, "ruleText", {
                      action: "project_memory propose_habit",
                    }),
                    rationale: input.rationale,
                    source,
                    sourceModelKey,
                  })
                  .pipe(Effect.mapError(mapDomainError)),
              };
            }
            if (
              input.action === "keep_habit" ||
              input.action === "dismiss_habit" ||
              input.action === "restore_habit" ||
              input.action === "prune_stale_habits"
            ) {
              if (isDreamCaller) {
                return yield* new OrchestratorMcpFailure({
                  code: "capability_denied",
                  message: `Dream workers cannot call \`project_memory ${input.action}\`: reviewing provisional habits requires human or Coordinator control. Propose habits via \`propose_habit\` or \`dream_finish\` \`proposedHabits\` instead.`,
                });
              }
              yield* assertHubControl(
                { caller, isCoordinator, reachedFromOtherHub },
                input.action,
                "project_memory",
              );
              if (input.action === "prune_stale_habits") {
                const result = yield* hub
                  .pruneStaleProvisionalHabits({ projectId })
                  .pipe(Effect.mapError(mapDomainError));
                return {
                  dismissedCount: result.dismissedCount,
                  habits: result.habits,
                };
              }
              const habitId = yield* required(input.habitId, "habitId", {
                action: `project_memory ${input.action}`,
              });
              if (input.action === "keep_habit") {
                return {
                  habit: yield* hub
                    .keepProvisionalHabit({ projectId, habitId })
                    .pipe(Effect.mapError(mapDomainError)),
                };
              }
              if (input.action === "dismiss_habit") {
                return {
                  habit: yield* hub
                    .dismissProvisionalHabit({ projectId, habitId })
                    .pipe(Effect.mapError(mapDomainError)),
                };
              }
              return {
                habit: yield* hub
                  .restoreProvisionalHabit({ projectId, habitId })
                  .pipe(Effect.mapError(mapDomainError)),
              };
            }
            const actor = {
              actorThreadId: threadId,
              actorKind: isDreamCaller ? ("dream" as const) : memoryActor,
              dreamRunId,
            };
            const reason = input.reason === undefined ? {} : { reason: input.reason };
            if (input.action === "close_request") {
              return {
                file: yield* hub.memory
                  .closeRequest({
                    projectId,
                    requestId: yield* required(input.requestId, "requestId", {
                      action: "project_memory close_request",
                    }),
                    evidence: yield* required(input.evidence, "evidence", {
                      action: "project_memory close_request",
                    }),
                    ...actor,
                  })
                  .pipe(Effect.mapError(mapDomainError)),
              };
            }
            if (input.action === "reopen_request") {
              return {
                file: yield* hub.memory
                  .reopenRequest({
                    projectId,
                    requestId: yield* required(input.requestId, "requestId", {
                      action: "project_memory reopen_request",
                    }),
                    ...actor,
                  })
                  .pipe(Effect.mapError(mapDomainError)),
              };
            }
            const relPath = yield* required(input.relPath, "relPath", {
              action: `project_memory ${input.action}`,
            });
            if (input.action === "edit") {
              return {
                file: yield* hub.memory
                  .edit({
                    projectId,
                    relPath,
                    oldStr: yield* required(input.oldStr, "oldStr", {
                      action: "project_memory edit",
                    }),
                    newStr: yield* required(input.newStr, "newStr", {
                      action: "project_memory edit",
                    }),
                    expectedRevision: yield* required(input.expectedRevision, "expectedRevision", {
                      action: "project_memory edit",
                      detail: "current file revision from `project_memory read`",
                    }),
                    ...reason,
                    ...actor,
                  })
                  .pipe(Effect.mapError(mapDomainError)),
              };
            }
            if (input.action === "append") {
              if (input.expectedRevision !== undefined) {
                return yield* invalid(
                  "`expectedRevision` is only supported for `edit` and `write`, not `append`.",
                );
              }
              const text = yield* required(input.text, "text", {
                action: "project_memory append",
                ...(input.content !== undefined ? { detail: "pass `text`, not `content`" } : {}),
              });
              return {
                file: yield* hub.memory
                  .append({ projectId, relPath, text, ...reason, ...actor })
                  .pipe(Effect.mapError(mapDomainError)),
              };
            }
            if (input.action === "revert") {
              if (input.expectedRevision !== undefined) {
                return yield* invalid(
                  "`expectedRevision` is only supported for `edit` and `write`, not `revert`.",
                );
              }
              const targetRevision = yield* required(input.targetRevision, "targetRevision", {
                action: "project_memory revert",
                detail: "positive integer revision from `project_memory history`",
              });
              return {
                file: yield* hub.memory
                  .revert({ projectId, relPath, targetRevision, ...reason, ...actor })
                  .pipe(Effect.mapError(mapDomainError)),
              };
            }
            const content = yield* required(input.content, "content", {
              action: "project_memory write",
              ...(input.text !== undefined ? { detail: "pass `content`, not `text`" } : {}),
            });
            return {
              file: yield* hub.memory
                .write({
                  projectId,
                  relPath,
                  content,
                  ...(input.summary === undefined ? {} : { summary: input.summary }),
                  ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
                  ...(input.expectedRevision === undefined
                    ? {}
                    : { expectedRevision: input.expectedRevision }),
                  ...reason,
                  ...actor,
                })
                .pipe(Effect.mapError(mapDomainError)),
            };
          }),
        PROJECT_HUB_WRITE_ACCESS,
      ),
    ),

    project_artifact: McpToolAccess.either(
      (input) => isIn(PROJECT_ARTIFACT_READ_ACTIONS, input.action),
      McpToolAccess.reads((input) =>
        Effect.gen(function* () {
          const { hub, projectId } = yield* resolveCallerProject(input.projectId, "read");
          if (input.action === "list") {
            const archivedOnly = input.archivedOnly ?? (input.archived === true ? true : undefined);
            const filterTags = Array.from(
              new Set(
                [...(input.tags ?? []), ...(input.tag !== undefined ? [input.tag] : [])]
                  .map((tag) => tag.trim())
                  .filter(Boolean),
              ),
            );
            const allArtifacts = yield* hub.artifacts
              .list(projectId, {
                ...(input.includeArchived === undefined
                  ? {}
                  : { includeArchived: input.includeArchived }),
                ...(archivedOnly === undefined ? {} : { archivedOnly }),
                ...(input.kind === undefined ? {} : { kind: input.kind }),
                ...(filterTags.length === 1 ? { tag: filterTags[0] } : {}),
                ...(input.pinnedOnly === undefined ? {} : { pinnedOnly: input.pinnedOnly }),
              })
              .pipe(Effect.mapError(mapDomainError));
            const matchedArtifacts =
              filterTags.length > 1
                ? allArtifacts.filter((artifact) =>
                    filterTags.every((tag) => artifact.tags.includes(tag)),
                  )
                : allArtifacts;
            return {
              artifacts:
                input.limit === undefined
                  ? matchedArtifacts
                  : matchedArtifacts.slice(0, input.limit),
            };
          }
          if (input.action === "history") {
            const artifactId = yield* required(
              input.artifactId ?? input.artifactIdOrSlug ?? input.slug,
              "artifactId",
              { action: "project_artifact history", detail: "artifact UUID or slug" },
            );
            return {
              versions: yield* hub.artifacts
                .history(projectId, artifactId)
                .pipe(Effect.mapError(mapDomainError)),
            };
          }
          if (input.action === "list_comments") {
            const artifactId = yield* required(
              input.artifactId ?? input.artifactIdOrSlug ?? input.slug,
              "artifactId",
              { action: "project_artifact list_comments" },
            );
            const rawComments = yield* hub
              .listArtifactComments(projectId, artifactId, {
                includeResolved: input.includeResolved === true,
                includeHidden: false,
              })
              .pipe(Effect.mapError(mapDomainError));
            return {
              comments: rawComments.map(projectCommentThreadForAgent),
            };
          }
          if (input.action === "share_status") {
            const shareService = yield* resolveShareService();
            const key = input.artifactId ?? input.artifactIdOrSlug ?? input.slug;
            if (key !== undefined) {
              const artifactId = yield* resolveArtifactIdForShare(hub, projectId, key);
              const result = yield* shareService
                .getShare({ projectId, artifactId })
                .pipe(Effect.mapError(mapDomainError));
              return {
                share: result.share,
                relayConnected: result.relayConnected,
              };
            }
            const result = yield* shareService
              .listShares({ projectId })
              .pipe(Effect.mapError(mapDomainError));
            return {
              shares: result.shares,
              relayConnected: result.relayConnected,
            };
          }
          const key = yield* required(
            input.artifactIdOrSlug ?? input.slug ?? input.artifactId,
            "artifactIdOrSlug",
            { action: "project_artifact read" },
          );
          return {
            content: yield* hub.artifacts
              .read(projectId, key, input.version)
              .pipe(Effect.mapError(mapDomainError)),
          };
        }),
      ),
      McpToolAccess.writes(
        (input) =>
          Effect.gen(function* () {
            const {
              caller,
              hub,
              projectId,
              config,
              threadId,
              effectiveThreadId,
              authorEnvironmentId,
              effectiveLimits,
              isCoordinator,
              reachedFromOtherHub,
              boardAuthor,
              authorLabel,
            } = yield* resolveCallerProject(input.projectId, "write");
            if (input.action === "share_publish") {
              yield* assertShareWriteAuthorized(
                { caller, isCoordinator, reachedFromOtherHub },
                "share_publish",
              );
              yield* assertNonCopiedStateForShare("share_publish");
              if (input.accessMode === "public") {
                return yield* new OrchestratorMcpFailure({
                  code: "capability_denied",
                  message:
                    "Agents cannot publish public artifact share links via MCP. Use accessMode 'email_list' with explicit email or @domain grants, or ask the user to enable public sharing in the B3 Project Hub UI.",
                });
              }
              const key = yield* required(
                input.artifactId ?? input.artifactIdOrSlug ?? input.slug,
                "artifactId",
                { action: "project_artifact share_publish" },
              );
              const artifactId = yield* resolveArtifactIdForShare(hub, projectId, key);
              const shareService = yield* resolveShareService();
              const published = yield* shareService
                .publishShare({
                  projectId,
                  artifactId,
                  accessMode: "email_list",
                  defaultRole: input.defaultRole ?? "viewer",
                  grants: input.grants ?? [],
                  showOwnerName: input.showOwnerName ?? false,
                  ...(input.notifyMode === undefined ? {} : { notifyMode: input.notifyMode }),
                  ...(input.freezeStudioDatasets === undefined
                    ? {}
                    : { freezeStudioDatasets: input.freezeStudioDatasets }),
                  ...(input.acknowledgedSnapshotSha256 === undefined
                    ? {}
                    : { acknowledgedSnapshotSha256: input.acknowledgedSnapshotSha256 }),
                })
                .pipe(Effect.mapError(mapDomainError));
              if (published.status === "secret_warning") {
                return {
                  shareStatus: "secret_warning" as const,
                  snapshotSha256: published.snapshotSha256,
                  secretWarnings: published.warnings,
                };
              }
              return {
                shareStatus: "published" as const,
                share: published.share,
              };
            }
            if (input.action === "share_update") {
              yield* assertShareWriteAuthorized(
                { caller, isCoordinator, reachedFromOtherHub },
                "share_update",
              );
              yield* assertNonCopiedStateForShare("share_update");
              if (input.accessMode === "public") {
                return yield* new OrchestratorMcpFailure({
                  code: "capability_denied",
                  message:
                    "Agents cannot change an artifact share to public via MCP. Public sharing requires the human B3 Project Hub UI.",
                });
              }
              const key = yield* required(
                input.artifactId ?? input.artifactIdOrSlug ?? input.slug,
                "artifactId",
                { action: "project_artifact share_update" },
              );
              const artifactId = yield* resolveArtifactIdForShare(hub, projectId, key);
              const shareService = yield* resolveShareService();
              const current = yield* shareService
                .getShare({ projectId, artifactId })
                .pipe(Effect.mapError(mapDomainError));
              if (
                current.share !== null &&
                current.share.accessMode === "public" &&
                input.accessMode !== "email_list"
              ) {
                return yield* new OrchestratorMcpFailure({
                  code: "capability_denied",
                  message:
                    "This artifact is currently shared publicly. Modifying or republishing a public share requires the human B3 Project Hub UI, or pass accessMode: 'email_list' to restrict it first.",
                });
              }
              const touchesRelay =
                input.republishSnapshot === true ||
                input.accessMode !== undefined ||
                input.defaultRole !== undefined ||
                input.grants !== undefined ||
                input.showOwnerName !== undefined;
              const updated = yield* shareService
                .updateShare({
                  projectId,
                  artifactId,
                  ...(touchesRelay ? { accessMode: "email_list" as const } : {}),
                  ...(input.defaultRole === undefined ? {} : { defaultRole: input.defaultRole }),
                  ...(input.grants === undefined ? {} : { grants: input.grants }),
                  ...(input.showOwnerName === undefined
                    ? {}
                    : { showOwnerName: input.showOwnerName }),
                  ...(input.notifyMode === undefined ? {} : { notifyMode: input.notifyMode }),
                  ...(input.republishSnapshot === undefined
                    ? {}
                    : { republishSnapshot: input.republishSnapshot }),
                  ...(input.freezeStudioDatasets === undefined
                    ? {}
                    : { freezeStudioDatasets: input.freezeStudioDatasets }),
                  ...(input.acknowledgedSnapshotSha256 === undefined
                    ? {}
                    : { acknowledgedSnapshotSha256: input.acknowledgedSnapshotSha256 }),
                })
                .pipe(Effect.mapError(mapDomainError));
              if (updated.status === "secret_warning") {
                return {
                  shareStatus: "secret_warning" as const,
                  snapshotSha256: updated.snapshotSha256,
                  secretWarnings: updated.warnings,
                };
              }
              return {
                shareStatus: "updated" as const,
                share: updated.share,
              };
            }
            if (input.action === "share_revoke") {
              yield* assertShareWriteAuthorized(
                { caller, isCoordinator, reachedFromOtherHub },
                "share_revoke",
              );
              yield* assertNonCopiedStateForShare("share_revoke");
              const key = yield* required(
                input.artifactId ?? input.artifactIdOrSlug ?? input.slug,
                "artifactId",
                { action: "project_artifact share_revoke" },
              );
              const artifactId = yield* resolveArtifactIdForShare(hub, projectId, key);
              const shareService = yield* resolveShareService();
              const revoked = yield* shareService
                .revokeShare({ projectId, artifactId })
                .pipe(Effect.mapError(mapDomainError));
              return {
                shareStatus: "revoked" as const,
                revoked: revoked.revoked,
              };
            }
            if (input.action === "pin") {
              const artifactId = yield* required(
                input.artifactId ?? input.artifactIdOrSlug ?? input.slug,
                "artifactId",
                { action: "project_artifact pin", detail: "artifact UUID or slug" },
              );
              const pinned = yield* required(input.pinned, "pinned", {
                action: "project_artifact pin",
                detail: "boolean",
              });
              return {
                artifact: yield* hub.artifacts
                  .pin(projectId, artifactId, pinned)
                  .pipe(Effect.mapError(mapDomainError)),
              };
            }
            if (input.action === "archive") {
              const artifactId = yield* required(
                input.artifactId ?? input.artifactIdOrSlug ?? input.slug,
                "artifactId",
                { action: "project_artifact archive" },
              );
              const archived = input.archived ?? true;
              return {
                artifact: yield* hub.artifacts
                  .archive(projectId, artifactId, archived, { matchBySlug: true })
                  .pipe(Effect.mapError(mapDomainError)),
              };
            }
            if (input.action === "restore") {
              const artifactId = yield* required(
                input.artifactId ?? input.artifactIdOrSlug ?? input.slug,
                "artifactId",
                { action: "project_artifact restore" },
              );
              return {
                artifact: yield* hub.artifacts
                  .archive(projectId, artifactId, false, { matchBySlug: true })
                  .pipe(Effect.mapError(mapDomainError)),
              };
            }
            if (input.action === "reply_comment") {
              const anchorId = yield* required(input.anchorId, "anchorId", {
                action: "project_artifact reply_comment",
              });
              const body = yield* required(input.body, "body", {
                action: "project_artifact reply_comment",
              });
              const extractedMentions = extractBoardMentions(body, input.mentions);
              if (hasPotentialPeerMentions(extractedMentions)) {
                const [tasks, nowMs, remoteProbe] = yield* Effect.all([
                  hub.board.listTasks(projectId).pipe(Effect.mapError(mapDomainError)),
                  nowEpochMs,
                  resolveRemotePeerProbe,
                ]);
                const resolved = yield* resolvePeerMentionTargets({
                  projectId,
                  config,
                  mentions: extractedMentions,
                  tasks,
                  nowMs,
                  threadManagement: caller.threads,
                  localEnvironmentId: caller.scope.environmentId,
                  remoteProbe,
                  authorThreadId: effectiveThreadId,
                  authorEnvironmentId,
                });
                if (resolved.transientErrors.length > 0) {
                  yield* assertNotLinked(caller, "notify a worker on another linked environment");
                }
                yield* assertPeerTargetsAuthorized({
                  caller,
                  effectiveLimits,
                  targets: resolved.targets,
                });
              }
              const replied = yield* hub
                .replyArtifactComment({
                  projectId,
                  anchorId,
                  body,
                  ...(input.mentions === undefined ? {} : { mentions: input.mentions }),
                  authorKind: boardAuthor,
                  authorThreadId: effectiveThreadId,
                  authorLabel,
                  peerDeliveryContext: {
                    authorEnvironmentId:
                      authorEnvironmentId === caller.scope.environmentId
                        ? null
                        : authorEnvironmentId,
                    callerLimits: effectiveLimits,
                    enforceCallerLimits: true,
                  },
                })
                .pipe(Effect.mapError(mapDomainError));
              return {
                comment: projectCommentThreadForAgent(replied),
              };
            }
            if (input.action === "resolve_comment") {
              const anchorId = yield* required(input.anchorId, "anchorId", {
                action: "project_artifact resolve_comment",
              });
              const resolved = input.resolved ?? true;
              const updated = yield* hub
                .resolveArtifactComment({
                  projectId,
                  anchorId,
                  resolved,
                  resolvedBy: resolved ? authorLabel : null,
                  includeHidden: false,
                })
                .pipe(Effect.mapError(mapDomainError));
              return {
                comment: projectCommentThreadForAgent(updated),
              };
            }
            const slug = yield* required(input.slug, "slug", {
              action: "project_artifact publish",
            });
            const title = yield* required(input.title, "title", {
              action: "project_artifact publish",
            });
            const formatPublishedArtifactResult = (published: ProjectArtifactContent) => ({
              artifact: published.artifact,
              version: published.version,
              link: McpInvocationContext.artifactLinkFor(
                caller.scope,
                projectId,
                published.artifact.id,
                published.artifact.title,
              ),
            });
            if (input.feedback) {
              if (
                input.content !== undefined ||
                input.attachmentId !== undefined ||
                input.sourcePath !== undefined
              ) {
                return yield* invalid(
                  "`project_artifact publish` accepts only one of `feedback`, `content`, `attachmentId`, or `sourcePath`.",
                );
              }
              if (input.kind !== undefined && input.kind !== "markdown") {
                return yield* invalid(
                  '`project_artifact publish` with `feedback` always publishes `kind: "markdown"` (omit `kind` or pass `"markdown"`).',
                );
              }
              const published = yield* hub.artifacts
                .publish({
                  projectId,
                  slug,
                  title,
                  kind: "markdown",
                  ...(input.summary === undefined ? {} : { summary: input.summary }),
                  ...(input.tags === undefined ? {} : { tags: input.tags }),
                  ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
                  ...(input.changeNote === undefined ? {} : { changeNote: input.changeNote }),
                  content: feedbackMarkdown(input.feedback),
                  sourceThreadId: threadId,
                })
                .pipe(Effect.mapError(mapDomainError));
              return formatPublishedArtifactResult(published);
            }
            const kind = yield* required(input.kind, "kind", {
              action: "project_artifact publish",
              detail: "markdown | html | json | code_ref | image | file_ref",
            });
            return yield* Effect.acquireUseRelease(
              resolveArtifactContent(
                files,
                caller,
                {
                  content: input.content,
                  attachmentId: input.attachmentId,
                  sourcePath: input.sourcePath,
                },
                "publish",
              ),
              ({ content }) =>
                hub.artifacts
                  .publish({
                    projectId,
                    slug,
                    title,
                    kind,
                    ...(input.mimeType === undefined ? {} : { mimeType: input.mimeType }),
                    ...(input.summary === undefined ? {} : { summary: input.summary }),
                    ...(input.tags === undefined ? {} : { tags: input.tags }),
                    ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
                    content,
                    ...(input.changeNote === undefined ? {} : { changeNote: input.changeNote }),
                    sourceThreadId: threadId,
                  })
                  .pipe(Effect.mapError(mapDomainError), Effect.map(formatPublishedArtifactResult)),
              ({ verifiedAttachmentId }, exit) => {
                if (verifiedAttachmentId === undefined) return Effect.void;
                if (Exit.isSuccess(exit)) {
                  return consumePendingUploads(files, [verifiedAttachmentId]);
                }
                releasePendingUploads(files, [verifiedAttachmentId]);
                return Effect.void;
              },
            );
          }),
        PROJECT_HUB_WRITE_ACCESS,
      ),
    ),

    project_canvas: makeProjectCanvasHandler({
      canvasServiceOpt: deps.canvasServiceOpt,
      resolveCallerProject,
      mapDomainError,
      writeAccess: PROJECT_HUB_WRITE_ACCESS,
    }),

    project_board: McpToolAccess.either(
      (input) => isIn(PROJECT_BOARD_READ_ACTIONS, input.action),
      McpToolAccess.reads((input) =>
        Effect.gen(function* () {
          const { hub, projectId, effectiveThreadId, authorEnvironmentId } =
            yield* resolveCallerProject(input.projectId, "read");
          if (input.action === "channels") {
            return {
              channels: yield* hub.board
                .listChannels(projectId)
                .pipe(Effect.mapError(mapDomainError)),
            };
          }
          if (input.action === "read_channel") {
            const resolvedChannelId = yield* resolveBoardChannelFilterId(
              hub,
              projectId,
              input.channelId,
              input.channelName,
            );
            const resolvedTaskId =
              input.taskId === undefined
                ? undefined
                : yield* resolveBoardTaskId(hub, projectId, input.taskId);
            const page = yield* hub.board
              .listPostsPage(projectId, {
                ...(input.postId === undefined ? {} : { postId: input.postId }),
                ...(resolvedChannelId === undefined ? {} : { channelId: resolvedChannelId }),
                ...(resolvedTaskId === undefined ? {} : { taskId: resolvedTaskId }),
                ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
                ...(input.limit === undefined ? {} : { limit: input.limit }),
                excludeHiddenExternal: true,
              })
              .pipe(Effect.mapError(mapDomainError));
            return {
              posts: page.posts.map(projectBoardPostForAgent),
              nextCursor: page.nextCursor,
              hasMore: page.hasMore,
              totalCount: page.totalCount,
            };
          }
          if (input.action === "get_post") {
            const postId = yield* required(input.postId, "postId", {
              action: "project_board get_post",
            });
            const post = yield* hub.board
              .getPost(projectId, postId, { excludeHiddenExternal: true })
              .pipe(Effect.mapError(mapDomainError));
            return {
              post: projectBoardPostForAgent(post),
            };
          }
          if (input.action === "list_peers") {
            return {
              peers: yield* hub
                .listPeers(projectId, {
                  excludeThreadId: effectiveThreadId,
                  excludeEnvironmentId: authorEnvironmentId,
                  ...(input.limit === undefined ? {} : { limit: input.limit }),
                })
                .pipe(Effect.mapError(mapDomainError)),
            };
          }
          if (input.action === "get_task") {
            const rawTaskId = yield* required(input.taskId, "taskId", {
              action: "project_board get_task",
              detail: "task UUID or Board number like '#12' / '12'",
            });
            const task = yield* resolveBoardTask(hub, projectId, rawTaskId);
            const postPage = yield* hub.board
              .listPostsPage(projectId, {
                taskId: task.id,
                ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
                limit: input.limit ?? TASK_DISCUSSION_POST_LIMIT,
                excludeHiddenExternal: true,
              })
              .pipe(Effect.mapError(mapDomainError));
            return {
              task,
              posts: postPage.posts.map(projectBoardPostForAgent),
              totalPostCount: postPage.totalCount,
              hasMorePosts: postPage.hasMore,
              nextPostCursor: postPage.nextCursor,
            };
          }
          const resolvedListChannelId = yield* resolveBoardChannelFilterId(
            hub,
            projectId,
            input.channelId,
            input.channelName,
          );
          const taskPage = yield* hub.board
            .listTasksPage(projectId, {
              ...(input.status === undefined ? {} : { status: input.status }),
              ...(input.label === undefined ? {} : { label: input.label }),
              ...(input.labels === undefined ? {} : { labels: input.labels }),
              ...(resolvedListChannelId === undefined ? {} : { channelId: resolvedListChannelId }),
              ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
              ...(input.limit === undefined ? {} : { limit: input.limit }),
            })
            .pipe(Effect.mapError(mapDomainError));
          return {
            tasks: taskPage.tasks,
            nextCursor: taskPage.nextCursor,
            hasMore: taskPage.hasMore,
            totalCount: taskPage.totalCount,
          };
        }),
      ),
      McpToolAccess.writes(
        (input) =>
          Effect.gen(function* () {
            const {
              caller,
              hub,
              projectId,
              config,
              threadId,
              effectiveThreadId,
              authorEnvironmentId,
              effectiveLimits,
              boardAuthor,
              authorLabel,
              isCoordinator,
            } = yield* resolveCallerProject(input.projectId, "write", { otherHubs: "refused" });
            if (input.action === "create_channel") {
              const name = yield* required(input.name, "name", {
                action: "project_board create_channel",
              });
              return {
                channel: yield* hub.board
                  .createChannel({
                    projectId,
                    name,
                    ...(input.description === undefined ? {} : { description: input.description }),
                  })
                  .pipe(Effect.mapError(mapDomainError)),
              };
            }
            if (input.action === "post") {
              const body = yield* required(input.body, "body", { action: "project_board post" });
              const resolvedTaskId =
                input.taskId === undefined
                  ? undefined
                  : yield* resolveBoardTaskId(hub, projectId, input.taskId);
              const extractedMentions = extractBoardMentions(body, input.mentions);
              if (hasPotentialPeerMentions(extractedMentions)) {
                const [tasks, nowMs, remoteProbe] = yield* Effect.all([
                  hub.board.listTasks(projectId).pipe(Effect.mapError(mapDomainError)),
                  nowEpochMs,
                  resolveRemotePeerProbe,
                ]);
                const resolved = yield* resolvePeerMentionTargets({
                  projectId,
                  config,
                  mentions: extractedMentions,
                  tasks,
                  nowMs,
                  threadManagement: caller.threads,
                  localEnvironmentId: caller.scope.environmentId,
                  remoteProbe,
                  authorThreadId: effectiveThreadId,
                  authorEnvironmentId,
                });
                if (resolved.transientErrors.length > 0) {
                  yield* assertNotLinked(caller, "notify a worker on another linked environment");
                }
                yield* assertPeerTargetsAuthorized({
                  caller,
                  effectiveLimits,
                  targets: resolved.targets,
                });
              }
              return {
                post: yield* hub.board
                  .post({
                    projectId,
                    ...(input.channelId === undefined ? {} : { channelId: input.channelId }),
                    ...(input.channelName === undefined ? {} : { channelName: input.channelName }),
                    ...(resolvedTaskId === undefined ? {} : { taskId: resolvedTaskId }),
                    authorKind: boardAuthor,
                    authorThreadId: effectiveThreadId,
                    authorLabel,
                    ...(input.kind === undefined ? {} : { kind: input.kind }),
                    body,
                    ...(input.artifactIds === undefined ? {} : { artifactIds: input.artifactIds }),
                    ...(input.mentions === undefined ? {} : { mentions: input.mentions }),
                    peerDeliveryContext: {
                      authorEnvironmentId:
                        authorEnvironmentId === caller.scope.environmentId
                          ? null
                          : authorEnvironmentId,
                      callerLimits: effectiveLimits,
                      enforceCallerLimits: true,
                    },
                  })
                  .pipe(mapBoardChannelError(hub, projectId)),
              };
            }
            if (input.action === "notify_peer") {
              const body = yield* required(input.body, "body", {
                action: "project_board notify_peer",
              });
              const targetEnvExplicitlyRemote =
                input.targetEnvironmentId != null &&
                input.targetEnvironmentId !== caller.scope.environmentId;
              const targetEnvMatchesAuthor =
                input.targetEnvironmentId !== undefined
                  ? (input.targetEnvironmentId ?? caller.scope.environmentId) ===
                    (authorEnvironmentId ?? caller.scope.environmentId)
                  : authorEnvironmentId === null ||
                    authorEnvironmentId === caller.scope.environmentId;
              if (
                input.targetThreadId !== undefined &&
                effectiveThreadId !== null &&
                input.targetThreadId === effectiveThreadId &&
                targetEnvMatchesAuthor
              ) {
                return yield* invalid("Cannot notify your own thread.");
              }
              if (
                input.targetThreadId !== undefined &&
                !targetEnvExplicitlyRemote &&
                config.coordinatorThreadId !== null &&
                input.targetThreadId === config.coordinatorThreadId
              ) {
                return yield* invalid(
                  "Use `project_board` `post` with `@coordinator` to notify the Coordinator.",
                );
              }
              let targetTaskMention: string | undefined;
              if (input.targetTaskId !== undefined) {
                const parsedTargetTask = parseExplicitTaskRef(input.targetTaskId);
                if (parsedTargetTask.kind === "invalid") {
                  return yield* invalid(formatInvalidTaskRefMessage(input.targetTaskId.trim()));
                }
                targetTaskMention =
                  parsedTargetTask.kind === "seq"
                    ? `task:#${parsedTargetTask.seq}`
                    : `task:${parsedTargetTask.id}`;
              }
              const rawMentions: string[] = [
                ...(input.mentions ?? []),
                ...(input.targetThreadId !== undefined ? [input.targetThreadId] : []),
                ...(input.targetTaskSeq !== undefined ? [`task:#${input.targetTaskSeq}`] : []),
                ...(targetTaskMention !== undefined ? [targetTaskMention] : []),
              ];
              if (!hasPotentialPeerMentions(rawMentions)) {
                return yield* invalid(
                  "`notify_peer` requires `targetThreadId`, `targetTaskId`, `targetTaskSeq`, or peer `mentions`.",
                );
              }

              const [tasks, nowMs, remoteProbe] = yield* Effect.all([
                hub.board.listTasks(projectId).pipe(Effect.mapError(mapDomainError)),
                nowEpochMs,
                resolveRemotePeerProbe,
              ]);
              const resolved = yield* resolvePeerMentionTargets({
                projectId,
                config,
                mentions: rawMentions,
                tasks,
                nowMs,
                threadManagement: caller.threads,
                localEnvironmentId: caller.scope.environmentId,
                remoteProbe,
                authorThreadId: effectiveThreadId,
                authorEnvironmentId,
                ...(input.targetEnvironmentId === undefined
                  ? {}
                  : { targetEnvironmentId: input.targetEnvironmentId }),
              });
              if (resolved.transientErrors.length > 0) {
                return yield* new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: `Remote peer environment could not be verified right now (${resolved.transientErrors[0]!.reason}). Retry shortly.`,
                });
              }
              const resolvedTargets = resolved.targets;
              if (resolvedTargets.length === 0) {
                return yield* invalid(
                  "No active sibling worker matched the target in this project (target may be self, settled, archived, expired, unverifiable remote, or outside this project).",
                );
              }

              yield* assertPeerTargetsAuthorized({
                caller,
                effectiveLimits,
                targets: resolvedTargets,
              });

              const normalizedAuthorEnvId =
                authorEnvironmentId === caller.scope.environmentId ? null : authorEnvironmentId;
              for (let targetIndex = 0; targetIndex < resolvedTargets.length; targetIndex += 1) {
                const target = resolvedTargets[targetIndex]!;
                if (boardAuthor === "worker" && effectiveThreadId !== null) {
                  const guard = yield* hub.inbox
                    .checkPeerDeliveryGuard({
                      projectId,
                      authorThreadId: effectiveThreadId,
                      authorEnvironmentId: normalizedAuthorEnvId,
                      workerThreadId: target.peer.threadId,
                      targetEnvironmentId: target.peer.targetEnvironmentId,
                      additionalOutboundCount: targetIndex,
                      nowMs,
                    })
                    .pipe(Effect.mapError(mapDomainError));
                  if (!guard.allowed) {
                    return yield* invalid(guard.reason);
                  }
                }
              }

              const preserveCoordinatorMention = rawMentions.some(
                (m) => m.trim().replace(/^@/, "").toLowerCase() === "coordinator",
              );
              const postMentions = [
                ...resolvedTargets.map((target) => target.peer.threadId),
                ...(preserveCoordinatorMention ? ["coordinator"] : []),
              ];
              const explicitTargets = resolvedTargets.map((target) => ({
                threadId: target.peer.threadId,
                environmentId: target.peer.targetEnvironmentId,
                ...(target.task !== null ? { taskId: target.task.id } : {}),
              }));
              const resolvedPostTaskId =
                input.taskId === undefined
                  ? undefined
                  : yield* resolveBoardTaskId(hub, projectId, input.taskId);
              const created = yield* hub.board
                .post({
                  projectId,
                  ...(input.channelId === undefined ? {} : { channelId: input.channelId }),
                  ...(input.channelName === undefined ? {} : { channelName: input.channelName }),
                  ...(resolvedPostTaskId === undefined ? {} : { taskId: resolvedPostTaskId }),
                  authorKind: boardAuthor,
                  authorThreadId: effectiveThreadId,
                  authorLabel,
                  kind: input.kind ?? "handoff",
                  body,
                  ...(input.artifactIds === undefined ? {} : { artifactIds: input.artifactIds }),
                  mentions: postMentions,
                  peerDeliveryContext: {
                    authorEnvironmentId: normalizedAuthorEnvId,
                    callerLimits: effectiveLimits,
                    enforceCallerLimits: true,
                    explicitTargets,
                  },
                })
                .pipe(mapBoardChannelError(hub, projectId));
              return {
                post: created,
                peers: resolvedTargets.map((target) => target.peer),
              };
            }
            if (input.action === "create_task") {
              const title = yield* required(input.title, "title", {
                action: "project_board create_task",
              });
              if (
                input.status !== undefined &&
                input.status !== "ready" &&
                input.status !== "waiting"
              ) {
                return yield* invalid(
                  `\`project_board create_task\` only supports initial \`status\` of \`"ready"\` or \`"waiting"\` (got \`"${input.status}"\`). Create the task first, then use \`claim_task\`, \`update_task\`, \`complete_task\`, or \`fail_task\`.`,
                );
              }
              const resolvedDependsOn =
                input.dependsOn === undefined
                  ? undefined
                  : yield* Effect.forEach(input.dependsOn, (depId) =>
                      resolveBoardTaskId(hub, projectId, depId),
                    );
              const createdTask = yield* hub.board
                .createTask({
                  projectId,
                  ...(input.channelId === undefined ? {} : { channelId: input.channelId }),
                  ...(input.channelName === undefined ? {} : { channelName: input.channelName }),
                  title,
                  ...(input.description === undefined ? {} : { description: input.description }),
                  ...(input.priority === undefined ? {} : { priority: input.priority }),
                  ...(input.labels === undefined ? {} : { labels: input.labels }),
                  ...(resolvedDependsOn === undefined ? {} : { dependsOn: resolvedDependsOn }),
                  ...(input.targetEnvironmentId === undefined
                    ? {}
                    : { targetEnvironmentId: input.targetEnvironmentId }),
                  ...(input.status === undefined ? {} : { initialStatus: input.status }),
                  createdByThreadId: threadId,
                })
                .pipe(mapBoardChannelError(hub, projectId));
              const activeRunId = caller.caller?.activeRunId ?? null;
              if (isCoordinator && activeRunId !== null) {
                const slackMirrorOpt = yield* Effect.serviceOption(
                  SlackOutboundMirror.SlackOutboundMirror,
                );
                if (Option.isSome(slackMirrorOpt)) {
                  yield* slackMirrorOpt.value
                    .recordTaskCreatedDuringRun({
                      projectId,
                      runId: activeRunId,
                      taskId: createdTask.id,
                    })
                    .pipe(Effect.ignore);
                }
              }
              return { task: createdTask };
            }
            if (input.action === "claim_task") {
              const resolvedTaskId =
                input.taskId === undefined
                  ? undefined
                  : yield* resolveBoardTaskId(hub, projectId, input.taskId);
              const claimLabels = Array.from(
                new Set(
                  [...(input.labels ?? []), ...(input.label !== undefined ? [input.label] : [])]
                    .map((label) => label.trim())
                    .filter(Boolean),
                ),
              );
              const claim = yield* hub.board
                .claimTask({
                  projectId,
                  ...(resolvedTaskId === undefined ? {} : { taskId: resolvedTaskId }),
                  ...(claimLabels.length === 0 ? {} : { labels: claimLabels }),
                  claimedByThreadId: effectiveThreadId,
                  claimedByEnvironmentId: authorEnvironmentId,
                  localEnvironmentId: caller.scope.environmentId,
                  ...(input.leaseMs === undefined ? {} : { leaseMs: input.leaseMs }),
                })
                .pipe(Effect.mapError(mapDomainError));
              if (claim === null) {
                return { claim: null };
              }
              const postPage = yield* hub.board
                .listPostsPage(projectId, {
                  taskId: claim.task.id,
                  limit: TASK_DISCUSSION_POST_LIMIT,
                  excludeHiddenExternal: true,
                })
                .pipe(
                  Effect.catch((error) =>
                    Effect.logWarning("ProjectHub claim_task discussion read failed", {
                      projectId,
                      taskId: claim.task.id,
                      error: String(error),
                    }).pipe(Effect.as(null)),
                  ),
                );
              if (postPage === null) {
                return { claim, posts: [] };
              }
              return {
                claim,
                posts: postPage.posts.map(projectBoardPostForAgent),
                totalPostCount: postPage.totalCount,
                hasMorePosts: postPage.hasMore,
                nextPostCursor: postPage.nextCursor,
              };
            }
            if (input.action === "renew_lease") {
              const rawTaskId = yield* required(input.taskId, "taskId", {
                action: "project_board renew_lease",
                detail: "task UUID or Board number like '#12' / '12'",
              });
              const taskId = yield* resolveBoardTaskId(hub, projectId, rawTaskId);
              return {
                claim: yield* hub.board
                  .renewLease({
                    projectId,
                    taskId,
                    ...(input.leaseToken === undefined ? {} : { leaseToken: input.leaseToken }),
                    actorThreadId: effectiveThreadId,
                    actorEnvironmentId: authorEnvironmentId,
                    localEnvironmentId: caller.scope.environmentId,
                    ...(input.leaseMs === undefined ? {} : { leaseMs: input.leaseMs }),
                  })
                  .pipe(Effect.mapError(mapDomainError)),
              };
            }
            if (input.action === "release_lease") {
              const rawTaskId = yield* required(input.taskId, "taskId", {
                action: "project_board release_lease",
                detail: "task UUID or Board number like '#12' / '12'",
              });
              const taskId = yield* resolveBoardTaskId(hub, projectId, rawTaskId);
              return {
                task: yield* hub.board
                  .releaseLease({
                    projectId,
                    taskId,
                    ...(input.leaseToken === undefined ? {} : { leaseToken: input.leaseToken }),
                    actorThreadId: effectiveThreadId,
                    actorEnvironmentId: authorEnvironmentId,
                    localEnvironmentId: caller.scope.environmentId,
                    force: isCoordinator && input.leaseToken === undefined,
                  })
                  .pipe(Effect.mapError(mapDomainError)),
              };
            }
            if (input.action === "update_task") {
              const rawTaskId = yield* required(input.taskId, "taskId", {
                action: "project_board update_task",
                detail: "task UUID or Board number like '#12' / '12'",
              });
              if (input.resultSummary !== undefined) {
                return yield* invalid(
                  "`project_board update_task` does not update `resultSummary` (use `complete_task` or `fail_task` to record completion/failure results, or update `description` for interim notes).",
                );
              }
              if (input.dependsOn !== undefined) {
                return yield* invalid(
                  "`project_board update_task` does not modify `dependsOn` (dependencies are set at `create_task`).",
                );
              }
              const taskId = yield* resolveBoardTaskId(hub, projectId, rawTaskId);
              return {
                task: yield* hub.board
                  .updateTask({
                    projectId,
                    taskId,
                    ...(input.title === undefined ? {} : { title: input.title }),
                    ...(input.description === undefined ? {} : { description: input.description }),
                    ...(input.status === undefined ? {} : { status: input.status }),
                    ...(input.priority === undefined ? {} : { priority: input.priority }),
                    ...(input.labels === undefined ? {} : { labels: input.labels }),
                    ...(input.resultArtifactIds === undefined
                      ? {}
                      : { resultArtifactIds: input.resultArtifactIds }),
                    ...(input.linkedPrUrl === undefined ? {} : { linkedPrUrl: input.linkedPrUrl }),
                    ...(input.linkedBranch === undefined
                      ? {}
                      : { linkedBranch: input.linkedBranch }),
                    ...(input.targetEnvironmentId === undefined
                      ? {}
                      : { targetEnvironmentId: input.targetEnvironmentId }),
                    ...(input.reviewRound === undefined ? {} : { reviewRound: input.reviewRound }),
                    ...(input.leaseToken === undefined ? {} : { leaseToken: input.leaseToken }),
                    actorThreadId: effectiveThreadId,
                    actorEnvironmentId: authorEnvironmentId,
                    localEnvironmentId: caller.scope.environmentId,
                    force: isCoordinator && input.leaseToken === undefined,
                  })
                  .pipe(Effect.mapError(mapDomainError)),
              };
            }
            if (input.action === "complete_task") {
              const rawTaskId = yield* required(input.taskId, "taskId", {
                action: "project_board complete_task",
                detail: "task UUID or Board number like '#12' / '12'",
              });
              const taskId = yield* resolveBoardTaskId(hub, projectId, rawTaskId);
              if (input.land === true && input.deliveryId === undefined) {
                return yield* invalid(
                  "Landing needs the delivery you reviewed: `land: true, deliveryId: <task.review.deliveryId>`.",
                );
              }
              const result = yield* hub.board
                .completeTask({
                  projectId,
                  taskId,
                  ...(input.leaseToken === undefined ? {} : { leaseToken: input.leaseToken }),
                  actorThreadId: effectiveThreadId,
                  actorEnvironmentId: authorEnvironmentId,
                  localEnvironmentId: caller.scope.environmentId,
                  force: isCoordinator && input.leaseToken === undefined,
                  ...(input.resultSummary === undefined
                    ? {}
                    : { resultSummary: input.resultSummary }),
                  ...(input.resultArtifactIds === undefined
                    ? {}
                    : { resultArtifactIds: input.resultArtifactIds }),
                  ...(input.linkedPrUrl === undefined ? {} : { linkedPrUrl: input.linkedPrUrl }),
                  ...(input.linkedBranch === undefined ? {} : { linkedBranch: input.linkedBranch }),
                  ...(input.reviewRound === undefined ? {} : { reviewRound: input.reviewRound }),
                  ...(input.land === true && input.deliveryId !== undefined
                    ? {
                        land: {
                          deliveryId: input.deliveryId,
                          ...(input.headSha === undefined ? {} : { headSha: input.headSha }),
                        },
                      }
                    : {
                        ...(input.headSha === undefined ? {} : { headSha: input.headSha }),
                        ...(input.deliveryId === undefined ? {} : { deliveryId: input.deliveryId }),
                      }),
                })
                .pipe(Effect.mapError(mapDomainError));
              return {
                task: result.task,
                unblockedTasks: result.unblockedTasks,
              };
            }
            const rawTaskId = yield* required(input.taskId, "taskId", {
              action: "project_board fail_task",
              detail: "task UUID or Board number like '#12' / '12'",
            });
            const taskId = yield* resolveBoardTaskId(hub, projectId, rawTaskId);
            return {
              task: yield* hub.board
                .failTask({
                  projectId,
                  taskId,
                  ...(input.leaseToken === undefined ? {} : { leaseToken: input.leaseToken }),
                  actorThreadId: effectiveThreadId,
                  actorEnvironmentId: authorEnvironmentId,
                  localEnvironmentId: caller.scope.environmentId,
                  force: isCoordinator && input.leaseToken === undefined,
                  ...(input.resultSummary === undefined
                    ? {}
                    : { resultSummary: input.resultSummary }),
                  ...(input.blocked === undefined ? {} : { blocked: input.blocked }),
                })
                .pipe(Effect.mapError(mapDomainError)),
            };
          }),
        PROJECT_HUB_WRITE_ACCESS,
      ),
    ),

    project_hub: McpToolAccess.beforeForwarding(
      McpToolAccess.either(
        (input) => isIn(PROJECT_HUB_READ_ACTIONS, input.action),
        McpToolAccess.reads((input) =>
          Effect.gen(function* () {
            if (input.action === "list_hubs") {
              const caller = yield* readCaller();
              const hub = yield* ProjectHubService.ProjectHubService;
              if (caller.caller !== undefined) {
                const ownConfig = yield* hub
                  .getConfig(caller.caller.projectId)
                  .pipe(Effect.mapError(mapDomainError));
                const ownHubOn =
                  caller.scope.projectHubRemoteOnly !== true &&
                  ownConfig !== null &&
                  ownConfig.enabled;
                if (!ownHubOn) {
                  return yield* new OrchestratorMcpFailure({
                    code: "capability_denied",
                    message:
                      caller.scope.projectHubRemoteOnly === true
                        ? `Project Hub is not enabled for this thread's local project '${caller.caller.projectId}'. Pass a remote linked \`environmentId\` to call \`project_hub list_hubs\` on another environment.`
                        : `Project Hub is not enabled for this thread's project '${caller.caller.projectId}'. Only \`project_hub bootstrap_project\` for this project is allowed before its Hub is enabled.`,
                  });
                }
              }
              const localHubs = yield* hub
                .listHubs({ environmentId: caller.scope.environmentId })
                .pipe(Effect.mapError(mapDomainError));
              const allHubs: Array<ProjectHubDirectoryEntry> = [...localHubs];
              if (
                input.includeLinkedEnvironments === true &&
                caller.scope.client?.linked !== true &&
                caller.caller?.linkOrigin === undefined &&
                caller.scope.linkedEnvironments !== false
              ) {
                const forwardingOpt = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
                if (Option.isSome(forwardingOpt)) {
                  // Linked environments on older versions list Hubs only for a verified Coordinator.
                  const coordinatorSource = yield* localCoordinatorSource(caller);
                  const linksResult = yield* forwardingOpt.value
                    .links(caller.scope)
                    .pipe(Effect.orElseSucceed(() => null));
                  for (const link of linksResult?.links ?? []) {
                    if (link.status !== "reachable") continue;
                    const remote = yield* forwardingOpt.value
                      .call(
                        caller.scope,
                        ProjectHubControlTool,
                        link.environmentId,
                        { action: "list_hubs" },
                        coordinatorSource === undefined
                          ? {}
                          : { federationSource: coordinatorSource },
                      )
                      .pipe(Effect.orElseSucceed(() => null));
                    for (const entry of remote?.hubs ?? []) {
                      allHubs.push({
                        ...entry,
                        environmentId: link.environmentId,
                        environmentLabel: link.label,
                      });
                    }
                  }
                }
              }
              return { hubs: allHubs };
            }
            const { caller, hub, projectId, config } = yield* resolveCallerProject(
              input.projectId,
              "read",
            );
            if (input.action === "list_timers") {
              const [timers, nightlyDreamTimerId] = yield* Effect.all([
                hub.timers.list(projectId),
                hub.timers.nightlyDreamTimerId(projectId),
              ]).pipe(Effect.mapError(mapDomainError));
              return { timers, nightlyDreamTimerId };
            }
            if (input.action === "list_outbox") {
              const page = yield* hub.outbox
                .listPage(projectId, {
                  ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
                  ...(input.status === undefined ? {} : { status: input.status }),
                  ...(input.level === undefined ? {} : { level: input.level }),
                  ...(input.unreadOnly === undefined ? {} : { unreadOnly: input.unreadOnly }),
                  ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
                  limit: input.limit ?? 30,
                })
                .pipe(Effect.mapError(mapDomainError));
              return {
                outbox: page.messages,
                nextCursor: page.nextCursor,
                hasMore: page.hasMore,
                totalCount: page.totalCount,
                unreadCount: page.unreadCount,
                urgentUnreadCount: page.urgentUnreadCount,
              };
            }
            if (input.action === "list_dreams") {
              return {
                dreamRuns: yield* hub
                  .listDreamRuns(projectId, input.limit)
                  .pipe(Effect.mapError(mapDomainError)),
              };
            }
            const inboxCompatOptions =
              caller.scope.client?.linked === true
                ? { includeAwaitingInputEvents: false }
                : undefined;
            if (input.inboxEventId !== undefined) {
              const inboxEvent = yield* hub.inbox
                .getEventById(projectId, input.inboxEventId)
                .pipe(Effect.mapError(mapDomainError));
              if (inboxEvent === null) {
                return yield* invalid(
                  `Inbox event '${input.inboxEventId}' was not found in this Project Hub (call \`project_hub status\` without \`inboxEventId\` to inspect recent inbox event IDs).`,
                );
              }
              return {
                inboxEvent: ProjectHubService.projectInboxEventForCompatibility(
                  inboxEvent,
                  inboxCompatOptions,
                ),
              };
            }
            const [pendingInboxCount, recentInbox, timers, nightlyDreamTimerId, slackServiceOpt] =
              yield* Effect.all([
                hub.inbox.countPending(projectId),
                hub.inbox.listRecent(projectId, 20),
                hub.timers.list(projectId),
                hub.timers.nightlyDreamTimerId(projectId),
                Effect.serviceOption(ProjectHubSlackService.ProjectHubSlackService),
              ]).pipe(Effect.mapError(mapDomainError));
            const slack = Option.isSome(slackServiceOpt)
              ? yield* slackServiceOpt.value
                  .getHubStatusSummary(projectId)
                  .pipe(Effect.orElseSucceed(() => null))
              : null;
            return {
              config,
              pendingInboxCount,
              recentInbox: ProjectHubService.projectInboxEventsForCompatibility(
                recentInbox,
                inboxCompatOptions,
              ),
              timers,
              nightlyDreamTimerId,
              ...(slack !== null ? { slack } : {}),
            };
          }),
        ),
        McpToolAccess.writes(
          (input) =>
            Effect.gen(function* () {
              if (input.action === "bootstrap_project") {
                const bootstrapKey =
                  input.dedupeKey !== undefined &&
                  input.dedupeKey !== null &&
                  input.dedupeKey.trim().length > 0
                    ? input.dedupeKey.trim()
                    : undefined;
                const auth = yield* authorizeCrossProjectCaller("bootstrap_project", {
                  bootstrapKey,
                  verifyLiveCaller: true,
                });
                const isSelfBootstrap =
                  auth.kind === "self-bootstrap" || auth.kind === "self-bootstrap-replay";
                if (isSelfBootstrap) {
                  if (
                    input.targetEnvironmentId !== undefined &&
                    input.targetEnvironmentId !== auth.caller.scope.environmentId
                  ) {
                    return yield* new OrchestratorMcpFailure({
                      code: "capability_denied",
                      message:
                        "A non-Coordinator thread may only bootstrap its own local project's Hub, not a remote environment. Omit `targetEnvironmentId` to bootstrap this project, or run from a full-access Coordinator or MCP client.",
                    });
                  }
                  if (
                    input.targetProjectId !== undefined &&
                    input.targetProjectId !== auth.sourceProjectId
                  ) {
                    return yield* new OrchestratorMcpFailure({
                      code: "capability_denied",
                      message: `This non-Coordinator thread may only bootstrap its own project's Hub ('${auth.sourceProjectId}'), not '${input.targetProjectId}'. Omit \`targetProjectId\` to bootstrap this project, or run from a full-access Coordinator or MCP client.`,
                    });
                  }
                  if (input.projectId !== undefined && input.projectId !== auth.sourceProjectId) {
                    return yield* new OrchestratorMcpFailure({
                      code: "capability_denied",
                      message: `This non-Coordinator thread may only bootstrap its own project's Hub ('${auth.sourceProjectId}'), not '${input.projectId}'. Omit \`projectId\` to bootstrap this project, or run from a full-access Coordinator or MCP client.`,
                    });
                  }
                }
                const mapBootstrapError = (
                  error: ProjectHubDomainError | OrchestratorMcpFailure,
                ): OrchestratorMcpFailure =>
                  error._tag === "OrchestratorMcpFailure" ? error : mapDomainError(error);
                const assertLiveBootstrapAuth = Effect.fn("ProjectHubMcp.assertLiveBootstrapAuth")(
                  function* (
                    expectedKind:
                      | "self-bootstrap"
                      | "self-bootstrap-replay"
                      | "local"
                      | "peer"
                      | "client",
                    expectedSourceProjectId?: ProjectId,
                    expectedSourceThreadId?:
                      | import("@t3tools/contracts/baseSchemas").ThreadId
                      | null,
                  ) {
                    const liveAuth = yield* authorizeCrossProjectCaller("bootstrap_project", {
                      bootstrapKey,
                      verifyLiveCaller: true,
                    });
                    if (expectedKind === "self-bootstrap-replay") {
                      if (
                        liveAuth.kind !== "self-bootstrap-replay" ||
                        liveAuth.sourceProjectId !== expectedSourceProjectId ||
                        liveAuth.sourceThreadId !== expectedSourceThreadId
                      ) {
                        return yield* coordinatorOnly(
                          "bootstrap_project",
                          " (or an MCP client at full access, or a full-access thread bootstrapping its own unconfigured project); this thread is not its project's local Coordinator",
                        );
                      }
                      return liveAuth;
                    }
                    if (expectedKind === "self-bootstrap") {
                      if (
                        (liveAuth.kind !== "self-bootstrap" &&
                          liveAuth.kind !== "self-bootstrap-replay") ||
                        liveAuth.sourceProjectId !== targetProjectId
                      ) {
                        return yield* coordinatorOnly(
                          "bootstrap_project",
                          " (or an MCP client at full access, or a full-access thread bootstrapping its own unconfigured project); this thread is not its project's local Coordinator",
                        );
                      }
                      return liveAuth;
                    }
                    if (
                      liveAuth.kind === "self-bootstrap" ||
                      liveAuth.kind === "self-bootstrap-replay" ||
                      (expectedKind === "local" &&
                        (liveAuth.kind !== "local" ||
                          liveAuth.sourceProjectId !== expectedSourceProjectId))
                    ) {
                      return yield* coordinatorOnly(
                        "bootstrap_project",
                        " (or an MCP client at full access, or a full-access thread bootstrapping its own unconfigured project); this thread is not its project's local Coordinator",
                      );
                    }
                    return liveAuth;
                  },
                );
                const replaySelfBootstrapReceipt = Effect.fn(
                  "ProjectHubMcp.replaySelfBootstrapReceipt",
                )(function* (
                  replayAuth: Extract<typeof auth, { readonly kind: "self-bootstrap-replay" }>,
                ) {
                  const recheckContext = yield* Effect.context<
                    | McpInvocationContext.McpInvocationContext
                    | ProjectHubService.ProjectHubService
                    | ThreadManagementService.ThreadManagementService
                  >();
                  const replayed = yield* replayAuth.hub
                    .replayBootstrapReceipt({
                      projectId: replayAuth.sourceProjectId,
                      bootstrapKey: bootstrapKey!,
                      sourceThreadId: replayAuth.sourceThreadId,
                      ...(input.coordinatorModelSelection === undefined
                        ? {}
                        : { coordinatorModelSelection: input.coordinatorModelSelection }),
                      ...(input.createCoordinatorThread === undefined
                        ? {}
                        : { createCoordinatorThread: input.createCoordinatorThread }),
                      beforeCommit: assertLiveBootstrapAuth(
                        "self-bootstrap-replay",
                        replayAuth.sourceProjectId,
                        replayAuth.sourceThreadId,
                      ).pipe(Effect.asVoid, Effect.provide(recheckContext)),
                    })
                    .pipe(
                      Effect.catchTags({ ProjectHubConflictError: () => Effect.succeed(null) }),
                      Effect.mapError(mapBootstrapError),
                    );
                  if (replayed === null) {
                    return yield* coordinatorOnly(
                      "bootstrap_project",
                      " (or an MCP client at full access, or a full-access thread bootstrapping its own unconfigured project); this thread is not its project's local Coordinator",
                    );
                  }
                  return { bootstrap: replayed };
                });
                if (auth.kind === "self-bootstrap-replay") {
                  return yield* replaySelfBootstrapReceipt(auth);
                }
                const remoteEnvId =
                  auth.kind === "self-bootstrap"
                    ? undefined
                    : PeerForwarding.remoteTarget(auth.caller.scope, input.targetEnvironmentId);
                if (remoteEnvId !== undefined) {
                  return yield* Effect.acquireUseRelease(
                    prepareRemoteFederationCall(files, input, remoteEnvId),
                    (prepared) =>
                      Effect.gen(function* () {
                        // Recheck live caller authorization after async artifact preparation.
                        const liveAuth = yield* authorizeCrossProjectCaller("bootstrap_project", {
                          bootstrapKey,
                          verifyLiveCaller: true,
                        });
                        if (
                          liveAuth.kind === "self-bootstrap" ||
                          liveAuth.kind === "self-bootstrap-replay"
                        ) {
                          return yield* new OrchestratorMcpFailure({
                            code: "capability_denied",
                            message:
                              "A non-Coordinator thread may only bootstrap its own local project's Hub, not a remote environment.",
                          });
                        }
                        const forwardingOpt = yield* Effect.serviceOption(
                          PeerForwarding.PeerForwarding,
                        );
                        if (Option.isNone(forwardingOpt)) {
                          return yield* new OrchestratorMcpFailure({
                            code: "orchestration_error",
                            message: "This environment cannot reach linked environments.",
                          });
                        }
                        return yield* forwardingOpt.value.call(
                          liveAuth.caller.scope,
                          ProjectHubControlTool,
                          remoteEnvId,
                          prepared!.params,
                          prepared!.federationSource === undefined
                            ? {}
                            : { federationSource: prepared!.federationSource },
                        );
                      }),
                    (prepared, exit) => {
                      if (prepared === undefined || prepared.verifiedAttachmentIds.length === 0) {
                        return Effect.void;
                      }
                      if (Exit.isSuccess(exit)) {
                        return consumePendingUploads(files, prepared.verifiedAttachmentIds);
                      }
                      releasePendingUploads(files, prepared.verifiedAttachmentIds);
                      return Effect.void;
                    },
                  );
                }

                const targetProjectId =
                  auth.kind === "self-bootstrap"
                    ? auth.sourceProjectId
                    : yield* required(input.targetProjectId ?? input.projectId, "projectId", {
                        action: "project_hub bootstrap_project",
                        detail:
                          "or `targetProjectId` naming the unconfigured project to initialize",
                      });
                // An MCP client or self-bootstrapping thread is not a cross-project source Hub.
                const source =
                  auth.kind === "client"
                    ? {}
                    : auth.kind === "self-bootstrap"
                      ? { sourceThreadId: auth.sourceThreadId }
                      : {
                          sourceProjectId: auth.sourceProjectId,
                          sourceProjectTitle:
                            auth.kind === "peer"
                              ? auth.federationSource.projectTitle
                              : yield* resolveProjectTitle(auth.sourceProjectId),
                          sourceEnvironmentId:
                            auth.kind === "peer"
                              ? auth.federationSource.environmentId
                              : auth.caller.scope.environmentId,
                          sourceThreadId: auth.sourceThreadId,
                        };
                if (bootstrapKey !== undefined && auth.kind !== "self-bootstrap") {
                  const replayed = yield* auth.hub
                    .replayBootstrapReceipt({
                      projectId: targetProjectId,
                      bootstrapKey,
                      ...(input.coordinatorModelSelection === undefined
                        ? {}
                        : { coordinatorModelSelection: input.coordinatorModelSelection }),
                      ...(input.createCoordinatorThread === undefined
                        ? {}
                        : { createCoordinatorThread: input.createCoordinatorThread }),
                      ...(source.sourceProjectId === undefined
                        ? {}
                        : { sourceProjectId: source.sourceProjectId }),
                      ...(source.sourceEnvironmentId === undefined
                        ? {}
                        : { sourceEnvironmentId: source.sourceEnvironmentId }),
                      ...(source.sourceThreadId === undefined
                        ? {}
                        : { sourceThreadId: source.sourceThreadId }),
                    })
                    .pipe(Effect.mapError(mapDomainError));
                  if (replayed !== null) {
                    return { bootstrap: replayed };
                  }
                }
                if (auth.kind === "peer" && input.replyToEventId !== undefined) {
                  return yield* invalid(
                    `Unknown \`replyToEventId\` '${input.replyToEventId}': cannot resolve a source inbox event on a linked environment without a committed bootstrap receipt.`,
                  );
                }
                const hasHandoffPrompt = (input.handoffPrompt?.trim().length ?? 0) > 0;
                const hopCount =
                  hasHandoffPrompt && auth.kind !== "client" && auth.kind !== "self-bootstrap"
                    ? yield* resolveCrossProjectHopCount({
                        auth,
                        requestedHopCount: input.hopCount,
                        replyToEventId: input.replyToEventId,
                      })
                    : undefined;
                let replayedReceipt = false;
                return yield* Effect.acquireUseRelease(
                  resolveBootstrapArtifacts(files, auth.caller, input.artifacts),
                  ({ artifacts }) =>
                    Effect.gen(function* () {
                      // Recheck live caller liveness, modes, project ownership, and Hub state after async artifact preparation.
                      const liveAuth = yield* assertLiveBootstrapAuth(
                        auth.kind,
                        auth.sourceProjectId,
                        auth.sourceThreadId,
                      );
                      if (
                        auth.kind === "self-bootstrap" &&
                        liveAuth.kind === "self-bootstrap-replay"
                      ) {
                        replayedReceipt = true;
                        return yield* replaySelfBootstrapReceipt(liveAuth);
                      }
                      const recheckContext = yield* Effect.context<
                        | McpInvocationContext.McpInvocationContext
                        | ProjectHubService.ProjectHubService
                        | ThreadManagementService.ThreadManagementService
                      >();
                      return yield* liveAuth.hub
                        .bootstrapProject({
                          projectId: targetProjectId,
                          ...(input.goal === undefined ? {} : { goal: input.goal }),
                          ...(input.instructions === undefined
                            ? {}
                            : { instructions: input.instructions }),
                          ...(input.memory === undefined ? {} : { memory: input.memory }),
                          ...(input.allowCrossProjectMessages === undefined
                            ? {}
                            : { allowCrossProjectMessages: input.allowCrossProjectMessages }),
                          ...(input.channels === undefined ? {} : { channels: input.channels }),
                          ...(artifacts === undefined ? {} : { artifacts }),
                          ...(input.tasks === undefined ? {} : { tasks: input.tasks }),
                          ...(input.coordinatorModelSelection === undefined
                            ? {}
                            : { coordinatorModelSelection: input.coordinatorModelSelection }),
                          ...(input.workerModelPreferences === undefined
                            ? {}
                            : { workerModelPreferences: input.workerModelPreferences }),
                          ...(input.attentionPolicy === undefined
                            ? {}
                            : { attentionPolicy: input.attentionPolicy }),
                          ...(input.dreamConfig === undefined
                            ? {}
                            : { dreamConfig: input.dreamConfig }),
                          ...(input.nightlyDreamTime === undefined
                            ? {}
                            : { nightlyDreamTime: input.nightlyDreamTime }),
                          ...(input.prStackCli === undefined
                            ? {}
                            : { prStackCli: input.prStackCli }),
                          ...(input.createCoordinatorThread === undefined
                            ? {}
                            : { createCoordinatorThread: input.createCoordinatorThread }),
                          ...(input.handoffPrompt === undefined
                            ? {}
                            : { handoffPrompt: input.handoffPrompt }),
                          ...(hopCount === undefined ? {} : { hopCount }),
                          dispatchModeLimit: {
                            maxRuntimeMode: liveAuth.caller.limits.runtimeMode,
                            maxInteractionMode: liveAuth.caller.limits.interactionMode,
                          },
                          ...(bootstrapKey === undefined ? {} : { bootstrapKey }),
                          ...source,
                          beforeCommit: assertLiveBootstrapAuth(
                            auth.kind,
                            auth.sourceProjectId,
                            auth.sourceThreadId,
                          ).pipe(Effect.asVoid, Effect.provide(recheckContext)),
                          onReplay: () => {
                            replayedReceipt = true;
                          },
                        })
                        .pipe(
                          Effect.mapError(mapBootstrapError),
                          Effect.map((bootstrap) => ({ bootstrap })),
                        );
                    }),
                  ({ verifiedAttachmentIds }, exit) => {
                    if (verifiedAttachmentIds.length === 0) return Effect.void;
                    if (Exit.isSuccess(exit) && !replayedReceipt) {
                      return consumePendingUploads(files, verifiedAttachmentIds);
                    }
                    releasePendingUploads(files, verifiedAttachmentIds);
                    return Effect.void;
                  },
                );
              }

              if (input.action === "message_project") {
                const auth = yield* authorizeCrossProjectCaller("message_project");
                if (auth.kind === "self-bootstrap" || auth.kind === "self-bootstrap-replay") {
                  return yield* coordinatorOnly("message_project");
                }
                const remoteEnvId = PeerForwarding.remoteTarget(
                  auth.caller.scope,
                  input.targetEnvironmentId,
                );
                if (remoteEnvId !== undefined) {
                  const prepared = yield* prepareRemoteFederationCall(files, input, remoteEnvId);
                  const forwardingOpt = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
                  if (Option.isNone(forwardingOpt)) {
                    return yield* new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: "This environment cannot reach linked environments.",
                    });
                  }
                  return yield* forwardingOpt.value.call(
                    auth.caller.scope,
                    ProjectHubControlTool,
                    remoteEnvId,
                    prepared!.params,
                    prepared!.federationSource === undefined
                      ? {}
                      : { federationSource: prepared!.federationSource },
                  );
                }

                const targetProjectId = yield* required(
                  input.targetProjectId ?? input.projectId,
                  "targetProjectId",
                  { action: "project_hub message_project" },
                );
                const body = yield* required(input.body, "body", {
                  action: "project_hub message_project",
                });
                const hopCount = yield* resolveCrossProjectHopCount({
                  auth,
                  requestedHopCount: input.hopCount,
                  replyToEventId: input.replyToEventId,
                });
                if (auth.kind === "client") return yield* coordinatorOnly("message_project");
                const sourceProjectId = auth.sourceProjectId;
                const sourceEnvironmentId =
                  auth.kind === "peer"
                    ? auth.federationSource.environmentId
                    : auth.caller.scope.environmentId;
                if (
                  targetProjectId === sourceProjectId &&
                  sourceEnvironmentId === auth.caller.scope.environmentId
                ) {
                  return yield* invalid(
                    "Cannot send a cross-project message to the same project; use `project_board` directly.",
                  );
                }

                // Prevent a narrowed local Coordinator from waking a broader destination Coordinator.
                if (auth.kind === "local") {
                  const targetConfig = yield* auth.hub
                    .getConfig(targetProjectId)
                    .pipe(Effect.mapError(mapDomainError));
                  if (targetConfig !== null && targetConfig.enabled) {
                    const targetShell =
                      targetConfig.coordinatorThreadId === null
                        ? null
                        : yield* auth.caller.threads
                            .getThreadShell(targetConfig.coordinatorThreadId)
                            .pipe(Effect.orElseSucceed(() => null));
                    if (targetShell !== null && targetShell.deletedAt !== null) {
                      return yield* invalid(
                        `Target project '${targetProjectId}' has no live Coordinator thread.`,
                      );
                    }
                    if (targetShell !== null) {
                      yield* assertTargetWithinLimits(auth.caller.limits, targetShell);
                    } else if (auth.caller.limits.runtimeMode !== "full-access") {
                      return yield* new OrchestratorMcpFailure({
                        code: "capability_denied",
                        message: `\`project_hub message_project\` requires full-access/default mode when the target Coordinator's runtime mode cannot be verified, but this Coordinator is limited to ${auth.caller.limits.runtimeMode}/${auth.caller.limits.interactionMode}.`,
                      });
                    }
                  }
                }

                const sourceProjectTitle =
                  auth.kind === "peer"
                    ? auth.federationSource.projectTitle
                    : yield* resolveProjectTitle(auth.sourceProjectId);
                const crossProjectMessage = yield* auth.hub
                  .sendCrossProjectMessage({
                    targetProjectId,
                    sourceProjectId,
                    sourceProjectTitle,
                    sourceThreadId: auth.sourceThreadId,
                    sourceEnvironmentId,
                    ...(input.channelName === undefined ? {} : { channelName: input.channelName }),
                    ...(input.subject === undefined ? {} : { subject: input.subject }),
                    body,
                    ...(input.postKind === undefined ? {} : { kind: input.postKind }),
                    hopCount,
                    dispatchModeLimit: {
                      maxRuntimeMode: auth.caller.limits.runtimeMode,
                      maxInteractionMode: auth.caller.limits.interactionMode,
                    },
                    ...(input.dedupeKey === undefined || input.dedupeKey === null
                      ? {}
                      : { dedupeKey: input.dedupeKey }),
                  })
                  .pipe(Effect.mapError(mapDomainError));
                return { crossProjectMessage };
              }

              const access = yield* resolveCallerProject(input.projectId, "write");
              yield* assertHubControl(access, input.action);
              const { hub, projectId, threadId } = access;
              if (input.action === "start_coordinator") {
                return {
                  config: yield* hub
                    .startCoordinator({ projectId })
                    .pipe(Effect.mapError(mapDomainError)),
                };
              }
              if (input.action === "disable") {
                return {
                  config: yield* hub
                    .disable({
                      projectId,
                      ...(threadId === null ? {} : { callerThreadId: threadId }),
                      analyticsSource: "mcp",
                    })
                    .pipe(Effect.mapError(mapDomainError)),
                };
              }
              if (input.action === "schedule_timer") {
                const kind = input.kind ?? "followup";
                const title = yield* required(input.title, "title", {
                  action: "project_hub schedule_timer",
                });
                const promptHint = yield* required(input.promptHint, "promptHint", {
                  action: "project_hub schedule_timer",
                });
                const schedule = yield* required(input.schedule, "schedule", {
                  action: "project_hub schedule_timer",
                  detail: TIMER_SCHEDULE_SHAPE,
                });
                return {
                  timer: yield* hub.timers
                    .create({
                      projectId,
                      kind,
                      title,
                      promptHint,
                      schedule,
                      ...(input.cancelOnEventKey === undefined
                        ? {}
                        : { cancelOnEventKey: input.cancelOnEventKey }),
                      createdByThreadId: threadId,
                    })
                    .pipe(Effect.mapError(mapDomainError)),
                };
              }
              if (input.action === "update_timer") {
                const timerId = yield* required(input.timerId, "timerId", {
                  action: "project_hub update_timer",
                });
                if (
                  input.title === undefined &&
                  input.promptHint === undefined &&
                  input.schedule === undefined &&
                  input.cancelOnEventKey === undefined
                ) {
                  return yield* invalid(
                    `\`project_hub update_timer\` requires at least one field to update: \`title\`, \`promptHint\`, \`schedule\` (${TIMER_SCHEDULE_SHAPE}), or \`cancelOnEventKey\`.`,
                  );
                }
                return {
                  timer: yield* hub.timers
                    .update({
                      projectId,
                      timerId,
                      title: input.title,
                      promptHint: input.promptHint,
                      schedule: input.schedule,
                      cancelOnEventKey: input.cancelOnEventKey,
                    })
                    .pipe(
                      Effect.mapError((error) =>
                        error._tag === "ProjectHubNotFoundError"
                          ? invalid(
                              `Active timer '${timerId}' was not found in this Project Hub (\`update_timer\` only edits active timers; inspect timers with \`list_timers\`, call \`resume_timer\` first for a paused recurring timer, or use \`schedule_timer\` for a fired/canceled one-shot timer).`,
                            )
                          : mapDomainError(error),
                      ),
                    ),
                };
              }
              if (input.action === "cancel_timer") {
                const timerId = yield* required(input.timerId, "timerId", {
                  action: "project_hub cancel_timer",
                });
                yield* hub.timers.cancel(projectId, timerId).pipe(Effect.mapError(mapDomainError));
                return {
                  timers: yield* hub.timers.list(projectId).pipe(Effect.mapError(mapDomainError)),
                };
              }
              if (input.action === "resume_timer") {
                const timerId = yield* required(input.timerId, "timerId", {
                  action: "project_hub resume_timer",
                });
                return {
                  timer: yield* hub.timers
                    .resume(projectId, timerId)
                    .pipe(Effect.mapError(mapDomainError)),
                };
              }
              if (input.action === "update_config") {
                const unsupportedFields: Array<string> = [];
                const hints: Array<string> = [];
                if (input.goal !== undefined) unsupportedFields.push("goal");
                if (input.allowCrossProjectMessages !== undefined) {
                  unsupportedFields.push("allowCrossProjectMessages");
                }
                if (input.goal !== undefined || input.allowCrossProjectMessages !== undefined) {
                  hints.push(
                    "change `goal` or `allowCrossProjectMessages` on an existing Hub in Project Hub Overview settings in the UI",
                  );
                }
                if (input.instructions !== undefined) unsupportedFields.push("instructions");
                if (input.memory !== undefined) unsupportedFields.push("memory");
                if (input.instructions !== undefined || input.memory !== undefined) {
                  hints.push("edit memory/instruction files via `project_memory`");
                }
                if (unsupportedFields.length > 0) {
                  const fieldList = unsupportedFields.map((field) => `\`${field}\``).join(", ");
                  return yield* invalid(
                    `\`project_hub update_config\` does not support ${fieldList} (${hints.join("; ")}). Supported fields: \`coordinatorModelSelection\`, \`workerModelPreferences\`, \`dreamConfig\`, \`nightlyDreamTime\` (HH:MM), \`attentionPolicy\`, \`prStackCli\`.`,
                  );
                }
                const patch = {
                  ...(input.coordinatorModelSelection === undefined
                    ? {}
                    : { coordinatorModelSelection: input.coordinatorModelSelection }),
                  ...(input.workerModelPreferences === undefined
                    ? {}
                    : { workerModelPreferences: input.workerModelPreferences }),
                  ...(input.dreamConfig === undefined ? {} : { dreamConfig: input.dreamConfig }),
                  ...(input.nightlyDreamTime === undefined
                    ? {}
                    : { nightlyDreamTime: input.nightlyDreamTime }),
                  ...(input.attentionPolicy === undefined
                    ? {}
                    : { attentionPolicy: input.attentionPolicy }),
                  ...(input.prStackCli === undefined ? {} : { prStackCli: input.prStackCli }),
                };
                if (Object.keys(patch).length === 0) {
                  return yield* invalid(
                    "`project_hub update_config` needs at least one of `coordinatorModelSelection`, `workerModelPreferences`, `dreamConfig`, `nightlyDreamTime` (HH:MM), `attentionPolicy`, or `prStackCli`.",
                  );
                }
                return {
                  config: yield* hub
                    .updateConfig({ projectId, ...patch, analyticsSource: "mcp" })
                    .pipe(Effect.mapError(mapDomainError)),
                };
              }
              if (input.action === "trigger_dream") {
                return {
                  dreamRun: yield* hub
                    .triggerDream({
                      projectId,
                      ...(input.reason === undefined ? {} : { reason: input.reason }),
                    })
                    .pipe(Effect.mapError(mapDomainError)),
                };
              }
              const level = input.level ?? "attention";
              const title = yield* required(input.title, "title", {
                action: "project_hub notify_user",
              });
              const body = yield* required(input.body, "body", {
                action: "project_hub notify_user",
              });
              const options = input.options ?? [];
              if (input.options !== undefined) {
                const problem = outboxOptionsProblem(options);
                if (problem !== null) {
                  return yield* invalid(
                    `\`project_hub notify_user\` invalid \`options\`: ${problem} (expected 2-6 \`{ id, label, recommended? }\` items with unique ids and at most one \`recommended: true\`).`,
                  );
                }
                if (level !== "attention" && level !== "urgent") {
                  return yield* invalid(
                    `\`project_hub notify_user\`: \`options\` require \`level: "attention"\` or \`"urgent"\` (got \`"${level}"\`); digest and silent messages are not shown as questions.`,
                  );
                }
              }
              const resolvedRelatedTaskId =
                input.relatedTaskId === undefined ||
                input.relatedTaskId === null ||
                input.relatedTaskId.trim().length === 0
                  ? input.relatedTaskId
                  : yield* resolveBoardTaskId(hub, projectId, input.relatedTaskId);
              const resolvedRelatedArtifactId =
                input.relatedArtifactId === undefined ||
                input.relatedArtifactId === null ||
                input.relatedArtifactId.trim().length === 0
                  ? input.relatedArtifactId
                  : yield* resolveArtifactIdForShare(hub, projectId, input.relatedArtifactId);
              const isOwnCoordinator = access.isCoordinator && !access.reachedFromOtherHub;
              const replyToInboxEventId = input.replyToInboxEventId;
              if (replyToInboxEventId !== undefined) {
                if (!isOwnCoordinator) {
                  return yield* new OrchestratorMcpFailure({
                    code: "capability_denied",
                    message:
                      "`project_hub notify_user`: `replyToInboxEventId` may only be used by the target Project Hub's own Coordinator.",
                  });
                }
                const targetInboxEvent = yield* hub.inbox
                  .getEventById(projectId, replyToInboxEventId)
                  .pipe(Effect.mapError(mapDomainError));
                if (targetInboxEvent === null) {
                  return yield* invalid(
                    `\`project_hub notify_user\`: \`replyToInboxEventId\` '${replyToInboxEventId}' was not found in this Project Hub (inspect recent inbox IDs with \`project_hub status\`, or omit \`replyToInboxEventId\` to send a standalone notification).`,
                  );
                }
              }
              const sourceRunId = isOwnCoordinator
                ? (access.caller.caller?.activeRunId ?? null)
                : null;
              return {
                outboxMessage: yield* hub.outbox
                  .publish({
                    projectId,
                    level,
                    title,
                    body,
                    ...(sourceRunId === null ? {} : { sourceRunId }),
                    ...(replyToInboxEventId === undefined ? {} : { replyToInboxEventId }),
                    ...(isOwnCoordinator ? { slackReplyEligible: true } : {}),
                    ...(input.dedupeKey === undefined ? {} : { dedupeKey: input.dedupeKey }),
                    ...(resolvedRelatedTaskId === undefined
                      ? {}
                      : { relatedTaskId: resolvedRelatedTaskId }),
                    ...(resolvedRelatedArtifactId === undefined
                      ? {}
                      : { relatedArtifactId: resolvedRelatedArtifactId }),
                    ...(options.length > 0 ? { options } : {}),
                  })
                  .pipe(Effect.mapError(mapDomainError)),
              };
            }),
          PROJECT_HUB_WRITE_ACCESS,
        ),
      ),
      (input, target) =>
        Effect.gen(function* () {
          const caller = yield* readCaller();
          if (
            caller.caller !== undefined &&
            caller.scope.projectHubRemoteOnly !== true &&
            caller.caller.linkOrigin === undefined &&
            caller.caller.delegatedFrom === undefined
          ) {
            const hub = yield* ProjectHubService.ProjectHubService;
            const ownConfig = yield* hub
              .getConfig(caller.caller.projectId)
              .pipe(Effect.mapError(mapDomainError));
            if (ownConfig === null || !ownConfig.enabled) {
              return yield* new OrchestratorMcpFailure({
                code: "capability_denied",
                message: `Project Hub is not enabled for this thread's project '${caller.caller.projectId}'. Only local \`project_hub bootstrap_project\` for this project is allowed before its Hub is enabled.`,
              });
            }
          }
          const prepared = yield* prepareRemoteFederationCall(files, input, target);
          if (prepared === undefined) return;
          return McpToolAccess.forwardWith({
            params: prepared.params,
            ...(prepared.federationSource === undefined
              ? {}
              : { federationSource: prepared.federationSource }),
            ...(prepared.verifiedAttachmentIds.length === 0
              ? {}
              : {
                  onCommit: () => consumePendingUploads(files, prepared.verifiedAttachmentIds),
                  onAbort: () =>
                    Effect.sync(() => releasePendingUploads(files, prepared.verifiedAttachmentIds)),
                }),
          });
        }),
    ),
  };
};

export const layer = McpToolAccess.toLayer(
  ProjectHubToolkit,
  Effect.gen(function* () {
    const shareServiceOpt = yield* Effect.serviceOption(
      ProjectArtifactShareService.ProjectArtifactShareService,
    );
    const canvasServiceOpt = yield* Effect.serviceOption(ProjectCanvasService.ProjectCanvasService);
    const stateOwnershipOpt = yield* Effect.serviceOption(StateOwnership.StateOwnership);
    return makeHandlers(
      {
        attachmentsDir: (yield* ServerConfig.ServerConfig).attachmentsDir,
        fs: yield* FileSystem.FileSystem,
        path: yield* Path.Path,
      },
      {
        shareServiceOpt,
        canvasServiceOpt,
        stateOwnershipOpt,
      },
    );
  }),
);
