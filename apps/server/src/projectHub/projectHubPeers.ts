import {
  type EnvironmentId,
  MessageId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpThreadReadResult } from "@t3tools/contracts/orchestratorMcp";
import type { PeerLink } from "@t3tools/contracts/peerLink";
import type {
  ProjectBoardPeer,
  ProjectBoardPeerStatus,
  ProjectBoardTask,
  ProjectHubConfig,
} from "@t3tools/contracts/projectHub";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type * as PeerLinks from "../peer/PeerLinks.ts";
import type * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { parseIsoEpochMs } from "./projectHubUtils.ts";

const MAX_PEER_MENTIONS_PER_POST = 8;
export const MAX_PEER_HOP_DEPTH = 4;
export const MAX_PEER_PAIR_EXCHANGES = 4;
export const MAX_PEER_OUTBOUND_PER_WINDOW = 12;
export const PEER_LOOP_WINDOW_MS = 10 * 60_000;
export const PEER_DELIVERY_COMMAND_PREFIX = "project-hub:peer-mention:";
export const PEER_DELIVERY_MESSAGE_PREFIX = "project-hub:peer-mention-msg:";
export const REMOTE_PEER_DELIVERY_MESSAGE_PREFIX = "project-hub:remote-peer-mention-msg:";

export const remotePeerDeliveryMessageId = (
  sessionId: string,
  threadId: ThreadId,
  postId: string,
): MessageId =>
  MessageId.make(
    `${REMOTE_PEER_DELIVERY_MESSAGE_PREFIX}${encodeURIComponent(sessionId)}:${threadId}:${encodeURIComponent(postId)}`,
  );

const DEFAULT_LIST_PEERS_LIMIT = 25;
const MAX_LIST_PEERS_LIMIT = 50;
const MAX_UNCLAIMED_THREAD_SCAN = 20;

export type ThreadManagementPort = ThreadManagementService.ThreadManagementService["Service"];

export interface PeerCallerLimits {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

export interface PeerDeliveryTarget {
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId | null;
  readonly taskId?: string | null | undefined;
}

export interface RemotePeerProbe {
  readonly peerLinks: PeerLinks.PeerLinks["Service"];
  readonly peerMcpClient: PeerMcpClient.PeerMcpClient["Service"];
}

export interface VerifiedRemotePeerThread {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly branch: string | null;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly status: ProjectBoardPeerStatus;
  readonly delegatedFromEnvironmentId: EnvironmentId | null;
  readonly linkAccess: PeerLink["access"];
}

export type RemotePeerThreadVerificationResult =
  | { readonly status: "eligible"; readonly thread: VerifiedRemotePeerThread }
  | { readonly status: "ineligible"; readonly reason: string }
  | { readonly status: "transient_error"; readonly reason: string };

export interface TransientRemotePeerProbeError {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly reason: string;
}

export interface ResolvePeerMentionTargetsResult {
  readonly targets: ReadonlyArray<ResolvedPeerTarget>;
  readonly transientErrors: ReadonlyArray<TransientRemotePeerProbeError>;
}

export const extractBoardMentions = (
  body: string,
  explicit?: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const found = new Set<string>(
    (explicit ?? []).map((m) => m.trim().replace(/^@/, "")).filter(Boolean),
  );
  const pattern = /(?:^|[\s(])@([a-zA-Z0-9._:#%-]+)/g;
  for (const match of body.matchAll(pattern)) {
    const token = match[1]?.replace(/[.:]+$/, "");
    if (token !== undefined && token.length > 0) found.add(token);
  }
  return Array.from(found);
};

export const peerMemberKey = (
  environmentId: EnvironmentId | null | undefined,
  threadId: ThreadId,
  localEnvironmentId: EnvironmentId | null,
): string => {
  const normalizedEnv =
    environmentId == null || (localEnvironmentId !== null && environmentId === localEnvironmentId)
      ? "local"
      : environmentId;
  return `${normalizedEnv}\0${threadId}`;
};

export const isSamePeerMember = (
  candidateEnvId: EnvironmentId | null | undefined,
  candidateThreadId: ThreadId,
  otherEnvId: EnvironmentId | null | undefined,
  otherThreadId: ThreadId | null | undefined,
  localEnvironmentId: EnvironmentId | null,
): boolean => {
  if (otherThreadId == null || candidateThreadId !== otherThreadId) return false;
  if (otherEnvId == null) {
    return !isRemoteEnvironment(candidateEnvId, localEnvironmentId);
  }
  const normalizedCandidateEnv = candidateEnvId ?? localEnvironmentId;
  return normalizedCandidateEnv === null || normalizedCandidateEnv === otherEnvId;
};

const isActiveLocalThreadShell = (
  shell: Pick<
    OrchestrationV2ThreadShell,
    "projectId" | "deletedAt" | "archivedAt" | "settledOverride" | "settledAt"
  > | null,
  projectId: ProjectId,
): shell is OrchestrationV2ThreadShell =>
  shell !== null &&
  shell.projectId === projectId &&
  shell.deletedAt === null &&
  shell.archivedAt === null &&
  shell.settledOverride !== "settled" &&
  shell.settledAt === null;

const isTaskLeaseActive = (task: ProjectBoardTask, nowMs: number): boolean => {
  if (task.status !== "claimed") return false;
  if (task.leaseExpiresAt === null) return true;
  const expiresMs = parseIsoEpochMs(task.leaseExpiresAt);
  return expiresMs === null || expiresMs > nowMs;
};

export const hasPotentialPeerMentions = (mentions: ReadonlyArray<string>): boolean =>
  mentions.some((token) => {
    const trimmed = token.trim();
    return trimmed.length > 0 && trimmed.toLowerCase() !== "coordinator";
  });

type ParsedTaskMention =
  | { readonly kind: "seq"; readonly seq: number }
  | { readonly kind: "id"; readonly taskId: string };

const parseTaskMentionToken = (rawToken: string): ParsedTaskMention | null => {
  const token = rawToken.trim().replace(/^@/, "");
  if (!token.toLowerCase().startsWith("task:")) return null;
  const rest = token.slice(5).trim();
  if (rest.length === 0) return null;
  const seqMatch = /^#?(\d+)$/.exec(rest);
  if (seqMatch !== null) {
    const seq = Number(seqMatch[1]);
    return Number.isSafeInteger(seq) && seq > 0 ? { kind: "seq", seq } : null;
  }
  return { kind: "id", taskId: rest };
};

const safeGetThreadShell = (
  threadManagement: ThreadManagementPort | null,
  threadId: ThreadId,
): Effect.Effect<OrchestrationV2ThreadShell | null> =>
  threadManagement === null
    ? Effect.succeed(null)
    : Effect.suspend(() => threadManagement.getThreadShell(threadId)).pipe(
        Effect.catchCause(() => Effect.succeed(null)),
      );

const safeListProjectThreads = (
  threadManagement: ThreadManagementPort | null,
  projectId: ProjectId,
) =>
  threadManagement === null
    ? Effect.succeed(
        [] as ReadonlyArray<{
          readonly id: ThreadId;
          readonly projectId: ProjectId;
          readonly title: string;
          readonly settledOverride: "settled" | "unsettled" | null;
          readonly settledAt: unknown;
        }>,
      )
    : Effect.suspend(() =>
        threadManagement.listProjectThreads({ projectId, includeSubagents: true }),
      ).pipe(Effect.catchCause(() => Effect.succeed([])));

const shellPeerStatus = (shell: OrchestrationV2ThreadShell): ProjectBoardPeerStatus =>
  shell.activeRunId !== null ||
  shell.status === "preparing" ||
  shell.status === "starting" ||
  shell.status === "running" ||
  shell.status === "waiting" ||
  shell.status === "queued"
    ? "active"
    : "idle";

const fallbackPeerTitle = (threadId: ThreadId): string => `Worker ${threadId.slice(0, 8)}`;

export const isRemoteEnvironment = (
  targetEnvironmentId: EnvironmentId | null | undefined,
  localEnvironmentId: EnvironmentId | null,
): targetEnvironmentId is EnvironmentId =>
  targetEnvironmentId != null &&
  (localEnvironmentId === null || targetEnvironmentId !== localEnvironmentId);

const isAuthoritativeRemoteReadRefusal = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  const code = (error as { readonly code?: unknown }).code;
  return (
    code === "thread_not_found" ||
    code === "invalid_request" ||
    code === "capability_denied" ||
    code === "runtime_mode_escalation_denied" ||
    code === "interaction_mode_escalation_denied"
  );
};

/**
 * Authoritatively checks remote thread state on its owning environment so an active lease alone
 * never exposes or wakes a settled, archived, missing, or cross-project remote thread.
 * Distinguishes authoritative ineligibility from transient network/peer errors so fanout intents
 * are retained across brief peer outages.
 */
export const verifyRemotePeerThread = Effect.fn("projectHubPeers.verifyRemotePeerThread")(
  function* (input: {
    readonly projectId: ProjectId;
    readonly targetEnvironmentId: EnvironmentId;
    readonly workerThreadId: ThreadId;
    readonly localEnvironmentId: EnvironmentId | null;
    readonly threadManagement?: ThreadManagementPort | null | undefined;
    readonly remoteProbe: RemotePeerProbe | null;
    readonly nowMs: number;
  }): Effect.fn.Return<RemotePeerThreadVerificationResult> {
    if (input.remoteProbe === null) {
      return { status: "ineligible", reason: "remote peer probe unavailable" };
    }
    if (input.remoteProbe.peerLinks.disabled !== undefined) {
      return { status: "ineligible", reason: "linked environments disabled" };
    }
    const linkResult = yield* input.remoteProbe.peerLinks.get(input.targetEnvironmentId).pipe(
      Effect.map((linkOpt) => ({ ok: true as const, linkOpt })),
      Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
      Effect.catchCause((cause) => Effect.succeed({ ok: false as const, error: cause })),
    );
    if (!linkResult.ok) {
      const reason =
        typeof linkResult.error === "object" &&
        linkResult.error !== null &&
        "reason" in linkResult.error
          ? String((linkResult.error as { readonly reason?: unknown }).reason)
          : "storage";
      return reason === "unknown_link" || reason === "expired"
        ? { status: "ineligible", reason: `peer link ${reason}` }
        : { status: "transient_error", reason: `peer link lookup failed (${reason})` };
    }
    if (Option.isNone(linkResult.linkOpt)) {
      return { status: "ineligible", reason: "peer link not found" };
    }
    const link = linkResult.linkOpt.value;
    if (DateTime.toEpochMillis(link.expiresAt) <= input.nowMs) {
      return { status: "ineligible", reason: "peer link expired" };
    }

    const readOutcome = yield* input.remoteProbe.peerMcpClient
      .call({
        environmentId: input.targetEnvironmentId,
        tool: "t3_thread_read",
        arguments: {
          threadId: input.workerThreadId,
          limit: 1,
          runLimit: 1,
        },
        limits: {
          runtimeMode: link.access === "read-only" ? "approval-required" : link.access,
          interactionMode: "default",
        },
        success: OrchestratorMcpThreadReadResult,
      })
      .pipe(
        Effect.map((result) => ({ ok: true as const, result })),
        Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
        Effect.catchCause((cause) => Effect.succeed({ ok: false as const, error: cause })),
      );
    if (!readOutcome.ok) {
      if (isAuthoritativeRemoteReadRefusal(readOutcome.error)) {
        return {
          status: "ineligible",
          reason: `remote thread read refused (${String((readOutcome.error as { readonly code?: unknown }).code)})`,
        };
      }
      return {
        status: "transient_error",
        reason:
          typeof readOutcome.error === "object" &&
          readOutcome.error !== null &&
          "message" in readOutcome.error
            ? String((readOutcome.error as { readonly message?: unknown }).message)
            : "transient remote peer probe failure",
      };
    }

    const readResult = readOutcome.result;
    if (readResult === null || readResult.thread === undefined) {
      return { status: "ineligible", reason: "remote thread missing from response" };
    }

    const thread = readResult.thread;
    if (
      thread.threadId !== input.workerThreadId ||
      thread.archived ||
      thread.settled ||
      thread.settledAt !== null
    ) {
      return { status: "ineligible", reason: "remote thread archived, settled, or mismatched" };
    }

    const delegatedFromEnv = thread.delegatedFrom?.environmentId ?? null;
    let belongsToExpectedProject = thread.projectId === input.projectId;
    if (
      !belongsToExpectedProject &&
      input.localEnvironmentId !== null &&
      thread.delegatedFrom !== undefined &&
      delegatedFromEnv === input.localEnvironmentId
    ) {
      const tm = input.threadManagement ?? null;
      if (tm !== null) {
        const parentOutcome = yield* Effect.suspend(() =>
          tm.getThreadShell(thread.delegatedFrom!.threadId),
        ).pipe(
          Effect.map((shell) => ({ ok: true as const, shell })),
          Effect.catchCause((cause) => Effect.succeed({ ok: false as const, cause })),
        );
        if (!parentOutcome.ok) {
          return {
            status: "transient_error",
            reason: "failed to verify local delegating parent thread project",
          };
        }
        belongsToExpectedProject =
          parentOutcome.shell !== null &&
          parentOutcome.shell.deletedAt === null &&
          parentOutcome.shell.projectId === input.projectId;
      }
    }
    if (!belongsToExpectedProject) {
      return {
        status: "ineligible",
        reason: `remote thread belongs to project '${thread.projectId}', not '${input.projectId}'`,
      };
    }

    return {
      status: "eligible",
      thread: {
        environmentId: input.targetEnvironmentId,
        threadId: thread.threadId,
        projectId: thread.projectId,
        title: thread.title,
        branch: thread.branch,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        status: "remote",
        delegatedFromEnvironmentId: delegatedFromEnv,
        linkAccess: link.access,
      },
    };
  },
);

export interface ResolvedPeerTarget {
  readonly peer: ProjectBoardPeer;
  readonly task: ProjectBoardTask | null;
  readonly shell: OrchestrationV2ThreadShell | null;
  readonly remoteThread: VerifiedRemotePeerThread | null;
}

const buildClaimedTaskIndex = (
  tasks: ReadonlyArray<ProjectBoardTask>,
  coordinatorThreadId: ThreadId | null,
  localEnvironmentId: EnvironmentId | null,
  nowMs: number,
): {
  readonly byMember: Map<string, ProjectBoardTask>;
  readonly byThreadId: Map<ThreadId, Array<ProjectBoardTask>>;
} => {
  const byMember = new Map<string, ProjectBoardTask>();
  const byThreadId = new Map<ThreadId, Array<ProjectBoardTask>>();
  for (const task of tasks) {
    if (!isTaskLeaseActive(task, nowMs)) continue;
    const owner = task.claimedByThreadId;
    if (owner === null) continue;
    const remote = isRemoteEnvironment(task.targetEnvironmentId, localEnvironmentId);
    if (!remote && owner === coordinatorThreadId) continue;
    const memberKey = peerMemberKey(task.targetEnvironmentId, owner, localEnvironmentId);
    if (!byMember.has(memberKey)) {
      byMember.set(memberKey, task);
      const list = byThreadId.get(owner);
      if (list === undefined) {
        byThreadId.set(owner, [task]);
      } else {
        list.push(task);
      }
    }
  }
  return { byMember, byThreadId };
};

export const listActiveProjectPeers = Effect.fn("projectHubPeers.listActiveProjectPeers")(
  function* (input: {
    readonly projectId: ProjectId;
    readonly config: ProjectHubConfig | null;
    readonly tasks: ReadonlyArray<ProjectBoardTask>;
    readonly nowMs: number;
    readonly threadManagement: ThreadManagementPort | null;
    readonly localEnvironmentId: EnvironmentId | null;
    readonly remoteProbe?: RemotePeerProbe | null | undefined;
    readonly remoteProbeTimeoutMs?: number | undefined;
    readonly excludeThreadId?: ThreadId | null | undefined;
    readonly excludeEnvironmentId?: EnvironmentId | null | undefined;
    readonly limit?: number | undefined;
  }): Effect.fn.Return<ReadonlyArray<ProjectBoardPeer>> {
    const coordinatorThreadId = input.config?.coordinatorThreadId ?? null;
    const excludeThreadId = input.excludeThreadId ?? null;
    const excludeEnvironmentId = input.excludeEnvironmentId ?? null;
    const remoteProbe = input.remoteProbe ?? null;
    const limit = Math.max(
      1,
      Math.min(input.limit ?? DEFAULT_LIST_PEERS_LIMIT, MAX_LIST_PEERS_LIMIT),
    );
    const { byMember } = buildClaimedTaskIndex(
      input.tasks,
      coordinatorThreadId,
      input.localEnvironmentId,
      input.nowMs,
    );

    const candidateMembers: Array<{
      readonly memberKey: string;
      readonly task: ProjectBoardTask;
      readonly remote: boolean;
    }> = [];
    for (const [memberKey, task] of byMember) {
      const workerThreadId = task.claimedByThreadId!;
      const targetEnvId = task.targetEnvironmentId ?? null;
      if (
        isSamePeerMember(
          targetEnvId,
          workerThreadId,
          excludeEnvironmentId,
          excludeThreadId,
          input.localEnvironmentId,
        )
      ) {
        continue;
      }
      candidateMembers.push({
        memberKey,
        task,
        remote: isRemoteEnvironment(targetEnvId, input.localEnvironmentId),
      });
    }

    const localResolvedByMember = new Map<string, ProjectBoardPeer>();
    for (const { memberKey, task, remote } of candidateMembers) {
      if (remote) continue;
      const workerThreadId = task.claimedByThreadId!;
      const targetEnvId = task.targetEnvironmentId ?? null;
      const shell = yield* safeGetThreadShell(input.threadManagement, workerThreadId);
      if (input.threadManagement !== null && !isActiveLocalThreadShell(shell, input.projectId)) {
        continue;
      }
      localResolvedByMember.set(memberKey, {
        threadId: workerThreadId,
        title: shell?.title || fallbackPeerTitle(workerThreadId),
        taskId: task.id,
        taskSeq: task.seq,
        taskTitle: task.title,
        linkedBranch: task.linkedBranch ?? shell?.branch ?? null,
        targetEnvironmentId: targetEnvId,
        status: shell !== null ? shellPeerStatus(shell) : "active",
        leaseExpiresAt: task.leaseExpiresAt,
      });
    }

    // Probe remote peers concurrently under a bounded deadline so a slow linked environment
    // degrades gracefully to local siblings (and any faster remote peers) without stalling turns.
    const remoteCandidates = candidateMembers.filter((entry) => entry.remote);
    const remoteResolvedByMember = new Map<string, ProjectBoardPeer>();
    if (remoteCandidates.length > 0) {
      const probeAllRemote = Effect.forEach(
        remoteCandidates,
        ({ memberKey, task }) => {
          const workerThreadId = task.claimedByThreadId!;
          const targetEnvId = task.targetEnvironmentId!;
          return verifyRemotePeerThread({
            projectId: input.projectId,
            targetEnvironmentId: targetEnvId,
            workerThreadId,
            localEnvironmentId: input.localEnvironmentId,
            threadManagement: input.threadManagement,
            remoteProbe,
            nowMs: input.nowMs,
          }).pipe(
            Effect.tap((verified) =>
              Effect.sync(() => {
                if (verified.status === "eligible") {
                  remoteResolvedByMember.set(memberKey, {
                    threadId: workerThreadId,
                    title: verified.thread.title || fallbackPeerTitle(workerThreadId),
                    taskId: task.id,
                    taskSeq: task.seq,
                    taskTitle: task.title,
                    linkedBranch: task.linkedBranch ?? verified.thread.branch ?? null,
                    targetEnvironmentId: targetEnvId,
                    status: "remote",
                    leaseExpiresAt: task.leaseExpiresAt,
                  });
                }
              }),
            ),
            Effect.asVoid,
          );
        },
        { concurrency: "unbounded" },
      );
      if (input.remoteProbeTimeoutMs !== undefined) {
        yield* probeAllRemote.pipe(
          Effect.timeoutOption(Duration.millis(Math.max(1, input.remoteProbeTimeoutMs))),
          Effect.asVoid,
        );
      } else {
        yield* probeAllRemote;
      }
    }

    const peers: Array<ProjectBoardPeer> = [];
    const seen = new Set<string>();
    for (const { memberKey, remote } of candidateMembers) {
      const peer = remote
        ? remoteResolvedByMember.get(memberKey)
        : localResolvedByMember.get(memberKey);
      if (peer === undefined) continue;
      seen.add(memberKey);
      peers.push(peer);
    }

    if (input.threadManagement !== null && peers.length < limit) {
      const listed = yield* safeListProjectThreads(input.threadManagement, input.projectId);
      let scanned = 0;
      for (const entry of listed) {
        if (peers.length >= limit || scanned >= MAX_UNCLAIMED_THREAD_SCAN) break;
        if (entry.projectId !== input.projectId) continue;
        const localMemberKey = peerMemberKey(null, entry.id, input.localEnvironmentId);
        if (
          entry.id === coordinatorThreadId ||
          isSamePeerMember(
            null,
            entry.id,
            excludeEnvironmentId,
            excludeThreadId,
            input.localEnvironmentId,
          ) ||
          seen.has(localMemberKey)
        ) {
          continue;
        }
        if (entry.settledOverride === "settled" || entry.settledAt !== null) {
          continue;
        }
        scanned += 1;
        const shell = yield* safeGetThreadShell(input.threadManagement, entry.id);
        if (!isActiveLocalThreadShell(shell, input.projectId)) {
          continue;
        }
        seen.add(localMemberKey);
        peers.push({
          threadId: entry.id,
          title: shell.title || entry.title || fallbackPeerTitle(entry.id),
          taskId: null,
          taskSeq: null,
          taskTitle: null,
          linkedBranch: shell.branch ?? null,
          targetEnvironmentId: null,
          status: shellPeerStatus(shell),
          leaseExpiresAt: null,
        });
      }
    }

    return peers.slice(0, limit);
  },
);

export const resolvePeerMentionTargets = Effect.fn("projectHubPeers.resolvePeerMentionTargets")(
  function* (input: {
    readonly projectId: ProjectId;
    readonly config: ProjectHubConfig | null;
    readonly mentions: ReadonlyArray<string>;
    readonly tasks: ReadonlyArray<ProjectBoardTask>;
    readonly nowMs: number;
    readonly threadManagement: ThreadManagementPort | null;
    readonly localEnvironmentId: EnvironmentId | null;
    readonly remoteProbe?: RemotePeerProbe | null | undefined;
    readonly authorThreadId?: ThreadId | null | undefined;
    readonly authorEnvironmentId?: EnvironmentId | null | undefined;
    readonly targetEnvironmentId?: EnvironmentId | null | undefined;
    readonly explicitTargets?: ReadonlyArray<PeerDeliveryTarget> | undefined;
    readonly excludeThreadIds?: ReadonlySet<ThreadId> | undefined;
    readonly excludeMembers?: ReadonlySet<string> | undefined;
    readonly maxTargets?: number | undefined;
  }): Effect.fn.Return<ResolvePeerMentionTargetsResult> {
    const coordinatorThreadId = input.config?.coordinatorThreadId ?? null;
    const authorThreadId = input.authorThreadId ?? null;
    const authorEnvironmentId = input.authorEnvironmentId ?? null;
    const remoteProbe = input.remoteProbe ?? null;
    const maxTargets = Math.max(1, input.maxTargets ?? MAX_PEER_MENTIONS_PER_POST);
    const { byMember: claimedByMember, byThreadId: claimedByThreadId } = buildClaimedTaskIndex(
      input.tasks,
      coordinatorThreadId,
      input.localEnvironmentId,
      input.nowMs,
    );
    const taskBySeq = new Map<number, ProjectBoardTask>();
    const taskById = new Map<string, ProjectBoardTask>();
    for (const task of input.tasks) {
      taskBySeq.set(task.seq, task);
      taskById.set(task.id, task);
    }

    const targets: Array<ResolvedPeerTarget> = [];
    const transientErrors: Array<TransientRemotePeerProbeError> = [];
    const seen = new Set<string>();
    const seenTransient = new Set<string>();

    const matchesTargetEnvironmentFilter = (targetEnvId: EnvironmentId | null): boolean => {
      if (input.targetEnvironmentId === undefined) return true;
      const filterRemote = isRemoteEnvironment(input.targetEnvironmentId, input.localEnvironmentId);
      const targetRemote = isRemoteEnvironment(targetEnvId, input.localEnvironmentId);
      if (!filterRemote) return !targetRemote;
      return targetRemote && targetEnvId === input.targetEnvironmentId;
    };

    const isExcluded = (memberKey: string, workerThreadId: ThreadId): boolean =>
      Boolean(input.excludeMembers?.has(memberKey) || input.excludeThreadIds?.has(workerThreadId));

    const tryPushMemberTarget = Effect.fn(
      "projectHubPeers.resolvePeerMentionTargets.tryPushMemberTarget",
    )(function* (
      workerThreadId: ThreadId,
      rawTargetEnvId: EnvironmentId | null,
      task: ProjectBoardTask | null,
      respectEnvFilter: boolean,
    ) {
      const remote = isRemoteEnvironment(rawTargetEnvId, input.localEnvironmentId);
      const targetEnvId = remote ? rawTargetEnvId : null;
      if (respectEnvFilter && !matchesTargetEnvironmentFilter(targetEnvId)) {
        return false;
      }
      const memberKey = peerMemberKey(targetEnvId, workerThreadId, input.localEnvironmentId);
      if (
        (!remote && workerThreadId === coordinatorThreadId) ||
        isSamePeerMember(
          targetEnvId,
          workerThreadId,
          authorEnvironmentId,
          authorThreadId,
          input.localEnvironmentId,
        ) ||
        isExcluded(memberKey, workerThreadId) ||
        seen.has(memberKey)
      ) {
        return false;
      }

      if (remote) {
        const verified = yield* verifyRemotePeerThread({
          projectId: input.projectId,
          targetEnvironmentId: rawTargetEnvId,
          workerThreadId,
          localEnvironmentId: input.localEnvironmentId,
          threadManagement: input.threadManagement,
          remoteProbe,
          nowMs: input.nowMs,
        });
        if (verified.status === "transient_error") {
          if (!seenTransient.has(memberKey)) {
            seenTransient.add(memberKey);
            transientErrors.push({
              environmentId: rawTargetEnvId,
              threadId: workerThreadId,
              reason: verified.reason,
            });
          }
          return false;
        }
        if (verified.status !== "eligible") {
          return false;
        }
        seen.add(memberKey);
        targets.push({
          peer: {
            threadId: workerThreadId,
            title: verified.thread.title || fallbackPeerTitle(workerThreadId),
            taskId: task?.id ?? null,
            taskSeq: task?.seq ?? null,
            taskTitle: task?.title ?? null,
            linkedBranch: task?.linkedBranch ?? verified.thread.branch ?? null,
            targetEnvironmentId: rawTargetEnvId,
            status: "remote",
            leaseExpiresAt: task?.leaseExpiresAt ?? null,
          },
          task,
          shell: null,
          remoteThread: verified.thread,
        });
        return true;
      }

      const shell = yield* safeGetThreadShell(input.threadManagement, workerThreadId);
      if (input.threadManagement !== null && !isActiveLocalThreadShell(shell, input.projectId)) {
        return false;
      }
      seen.add(memberKey);
      targets.push({
        peer: {
          threadId: workerThreadId,
          title: shell?.title || fallbackPeerTitle(workerThreadId),
          taskId: task?.id ?? null,
          taskSeq: task?.seq ?? null,
          taskTitle: task?.title ?? null,
          linkedBranch: task?.linkedBranch ?? shell?.branch ?? null,
          targetEnvironmentId: null,
          status: shell !== null ? shellPeerStatus(shell) : "active",
          leaseExpiresAt: task?.leaseExpiresAt ?? null,
        },
        task,
        shell,
        remoteThread: null,
      });
      return true;
    });

    if (input.explicitTargets !== undefined && input.explicitTargets.length > 0) {
      for (const entry of input.explicitTargets) {
        if (targets.length >= maxTargets) break;
        const memberKey = peerMemberKey(
          entry.environmentId,
          entry.threadId,
          input.localEnvironmentId,
        );
        const task =
          (entry.taskId != null ? taskById.get(entry.taskId) : undefined) ??
          claimedByMember.get(memberKey) ??
          null;
        yield* tryPushMemberTarget(entry.threadId, entry.environmentId, task, false);
      }
      return { targets, transientErrors };
    }

    for (const raw of input.mentions) {
      if (targets.length >= maxTargets) break;
      const token = raw.trim().replace(/^@/, "");
      if (token.length === 0 || token.toLowerCase() === "coordinator") {
        continue;
      }

      const taskRef = parseTaskMentionToken(token);
      if (taskRef !== null) {
        const task =
          taskRef.kind === "seq" ? taskBySeq.get(taskRef.seq) : taskById.get(taskRef.taskId);
        if (
          task === undefined ||
          !isTaskLeaseActive(task, input.nowMs) ||
          task.claimedByThreadId === null
        ) {
          continue;
        }
        yield* tryPushMemberTarget(
          task.claimedByThreadId,
          task.targetEnvironmentId ?? null,
          task,
          true,
        );
        continue;
      }

      const candidateThreadId = token as ThreadId;
      const claimedTasks = claimedByThreadId.get(candidateThreadId);
      if (claimedTasks !== undefined && claimedTasks.length > 0) {
        for (const claimedTask of claimedTasks) {
          if (targets.length >= maxTargets) break;
          if (claimedTask.claimedByThreadId === null) continue;
          yield* tryPushMemberTarget(
            claimedTask.claimedByThreadId,
            claimedTask.targetEnvironmentId ?? null,
            claimedTask,
            true,
          );
        }
      }

      if (targets.length >= maxTargets) break;
      if (input.threadManagement !== null) {
        yield* tryPushMemberTarget(candidateThreadId, null, null, true);
      }
    }

    return { targets, transientErrors };
  },
);
