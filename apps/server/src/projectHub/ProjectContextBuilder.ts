import type { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  ProjectBoardPeer,
  ProjectBoardPost,
  ProjectBoardTask,
  ProjectHubReviewPolicy,
} from "@t3tools/contracts/projectHub";
import { fileBasename } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubRemoteThreadService from "./ProjectHubRemoteThreadService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import { listActiveProjectPeers } from "./projectHubPeers.ts";
import { nowEpochMs, truncateWithMarker } from "./projectHubUtils.ts";

const CONTEXT_OPEN_TAG = "<t3_project_context>\n";
const CONTEXT_CLOSE_TAG = "\n</t3_project_context>";
const INSTRUCTIONS_UNCHANGED_STUB =
  'Unchanged since full injection earlier in this session (read anytime via `project_memory` `action: "read"`, `relPath: "INSTRUCTIONS.md"`).';
const MEMORY_INDEX_SOURCE_HINT =
  'read full file via `project_memory` (`action: "read"`, `relPath: "MEMORY.md"`)';
const GOAL_SOURCE_HINT = 'read full goal via `project_hub` (`action: "status"`)';
const CONTEXT_OVERFLOW_SOURCE_HINT =
  "read full details via `project_memory`, `project_board`, or `project_artifact`";

const MAX_GOAL_CHARS = 400;
const MAX_WORKER_TARGET_CHARS = 320;
const MAX_CLAIMED_TASK_DISCUSSION_CHARS = 700;
const MAX_CLAIMED_TASK_POSTS_PER_TASK = 5;
const MAX_CLAIMED_TASK_FETCH_POSTS_PER_TASK = 50;
const MAX_CLAIMED_TASK_POST_BODY_CHARS = 220;
const MAX_CLAIMED_TASKS_WITH_POSTS = 3;
const MAX_SIBLING_WORKERS_CHARS = 520;
const MAX_SIBLING_WORKERS_ROWS = 5;
const MAX_SIBLING_LABEL_CHARS = 72;
const MAX_SIBLING_BRANCH_CHARS = 48;
export const REMOTE_SIBLING_ENRICHMENT_TIMEOUT_MS = 1_500;
const MAX_DELIVERED_INSTRUCTIONS_SESSIONS = 2_000;
// A per-turn preview, not MEMORY.md's ~20 KB budget: agents read the index with project_memory.
const MAX_MEMORY_INDEX_CHARS = 1_200;
const MAX_BOARD_SECTION_CHARS = 1_100;
const MAX_ROLE_CLAIMED_LIST = 8;
const MAX_REMOTE_TARGETED_TASKS = 6;
const MAX_ACTIVE_REMOTE_THREADS = 5;
const MAX_TASK_TITLE_CHARS = 120;
const MAX_ID_CHARS = 128;
const MAX_LIST_SUMMARY_CHARS = 120;
export const MAX_CONTEXT_CHARS = 8_000;
const MAX_BODY_CHARS = MAX_CONTEXT_CHARS - CONTEXT_OPEN_TAG.length - CONTEXT_CLOSE_TAG.length;

const CONTEXT_TAG_PATTERN = /<\s*(\/?)\s*t3_project_context/gi;
const CONTEXT_TAG_CHECK_PATTERN = /<\s*\/?\s*t3_project_context/i;
const UNSAFE_ROUTING_ID_PATTERN = /[\r\n\u2028\u2029\x00-\x1f\x7f`]/;

const neutralizeContextTags = (text: string): string =>
  text.replace(CONTEXT_TAG_PATTERN, "[$1t3_project_context");

const capInline = (text: string, maxChars: number): string => {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  const cut = maxChars - 1;
  const last = text.charCodeAt(cut - 1);
  const safeCut = last >= 0xd800 && last <= 0xdbff ? cut - 1 : cut;
  return `${text.slice(0, safeCut).trimEnd()}…`;
};

const sanitizeInlineText = (raw: string, maxChars: number): string => {
  const collapsed = neutralizeContextTags(raw)
    .replace(/`/g, "")
    .split(/[\r\n\u2028\u2029]+/)
    .map((line) => line.trim().replace(/^#+\s*/, ""))
    .filter((line) => line.length > 0)
    .join(" ")
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return capInline(collapsed, maxChars);
};

const sanitizeInlineId = (raw: string): string => sanitizeInlineText(raw, MAX_ID_CHARS);

// Routing IDs must be emitted verbatim or omitted—never truncated with an ellipsis.
const sanitizeExactRoutingId = (raw: string): string | null => {
  if (raw.length === 0 || raw.length > MAX_ID_CHARS) return null;
  if (raw.trim() !== raw) return null;
  if (UNSAFE_ROUTING_ID_PATTERN.test(raw)) return null;
  if (raw.startsWith("#")) return null;
  if (CONTEXT_TAG_CHECK_PATTERN.test(raw)) return null;
  return raw;
};

const formatClaimedRoleRefs = (tasks: ReadonlyArray<{ readonly seq: number }>): string => {
  const shown = tasks.slice(0, MAX_ROLE_CLAIMED_LIST).map((t) => `#${t.seq}`);
  const extra = tasks.length - shown.length;
  return extra > 0 ? `${shown.join(", ")} (+${extra} more)` : shown.join(", ");
};

const truncateSectionContent = (text: string, maxChars: number, sourceHint?: string): string =>
  truncateWithMarker(text, maxChars, {
    newlineBeforeMarker: true,
    sourceHint,
  }).text;

const appendCompleteRows = (
  header: string,
  rows: ReadonlyArray<string>,
  maxChars: number,
  extraOmitted = 0,
): string => {
  if (header.length > maxChars) return "";
  let out = header;
  let added = 0;
  for (const row of rows) {
    const candidate = `${out}\n${row}`;
    if (candidate.length > maxChars) continue;
    out = candidate;
    added += 1;
  }
  const remaining = rows.length - added + extraOmitted;
  if (remaining > 0) {
    const omittedLine = `\n- ...(+${remaining} more)`;
    if (out.length + omittedLine.length <= maxChars) {
      out += omittedLine;
    }
  }
  return out;
};

const sanitizeBoardInline = (text: string, maxChars: number, sourceHint?: string): string => {
  const neutralized = neutralizeContextTags(text)
    .replace(/(^|\r?\n)(?:[ \t]*#+[ \t]*)+/g, "$1")
    .replace(/\s+/g, " ")
    .replace(/^#+\s*/, "")
    .trim();
  if (neutralized.length <= maxChars) return neutralized;
  if (sourceHint !== undefined) {
    return truncateWithMarker(neutralized, maxChars, { sourceHint }).text;
  }
  return `${neutralized.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
};

const formatDiscussionOmissionNotice = (
  omittedCount: number,
  omittedTasks: ReadonlyArray<ProjectBoardTask>,
  hasMoreBeyondFetchLimit: boolean,
  extraUnfetchedTasks: ReadonlyArray<ProjectBoardTask> = [],
): string => {
  const countLabel =
    hasMoreBeyondFetchLimit || extraUnfetchedTasks.length > 0
      ? `${omittedCount}+`
      : `${omittedCount}`;
  const noun =
    omittedCount === 1 && !hasMoreBeyondFetchLimit && extraUnfetchedTasks.length === 0
      ? "comment"
      : "comments";
  const calls: string[] = [];
  const seen = new Set<string>();
  for (const task of [...omittedTasks, ...extraUnfetchedTasks]) {
    const safeTaskId = sanitizeExactRoutingId(task.id);
    const ref =
      safeTaskId !== null
        ? `project_board read_channel({ taskId: "${safeTaskId}" })`
        : `task #${task.seq}`;
    if (!seen.has(ref)) {
      seen.add(ref);
      calls.push(ref);
    }
  }
  const extraTaskSuffix =
    extraUnfetchedTasks.length > 0
      ? ` (+${extraUnfetchedTasks.length} other claimed ${extraUnfetchedTasks.length === 1 ? "task" : "tasks"} not previewed)`
      : "";
  if (calls.length > 0) {
    return `- ...(+${countLabel} ${noun} omitted${extraTaskSuffix}; read full discussion with ${calls.join(" / ")})`;
  }
  return `- ...(+${countLabel} ${noun} omitted${extraTaskSuffix}; read full discussion with project_board read_channel)`;
};

const buildClaimedTaskDiscussion = (
  claimedTaskDiscussions: ReadonlyArray<{
    readonly task: ProjectBoardTask;
    readonly posts: ReadonlyArray<ProjectBoardPost>;
    readonly extraOmitted?: number;
    readonly hasMoreBeyondFetchLimit?: boolean;
  }>,
  maxChars: number = MAX_CLAIMED_TASK_DISCUSSION_CHARS,
  extraUnfetchedTasks: ReadonlyArray<ProjectBoardTask> = [],
): string | null => {
  if (maxChars <= 0) return null;
  const headersByTask = new Map<string, string>();
  const tasksWithPosts: ProjectBoardTask[] = [];
  const extraOmittedByTask = new Map<string, number>();
  let extraOmittedCount = 0;
  let hasMoreBeyondFetchLimit = false;
  const entries: Array<{
    readonly taskId: string;
    readonly postSourceHint: string;
    readonly postOrder: number;
    readonly createdAt: string;
    readonly line: string;
  }> = [];

  let globalOrder = 0;
  for (const {
    task,
    posts,
    extraOmitted = 0,
    hasMoreBeyondFetchLimit: taskHasMore = false,
  } of claimedTaskDiscussions) {
    if (posts.length === 0) continue;
    tasksWithPosts.push(task);
    headersByTask.set(task.id, `Task #${task.seq} (${sanitizeBoardInline(task.title, 120)}):`);
    if (extraOmitted > 0) {
      extraOmittedByTask.set(task.id, extraOmitted);
      extraOmittedCount += extraOmitted;
    }
    if (taskHasMore) {
      hasMoreBeyondFetchLimit = true;
    }
    for (const post of posts) {
      const authorLabel = sanitizeBoardInline(post.authorLabel, 40) || post.authorKind;
      const safePostId = sanitizeExactRoutingId(post.id);
      const postSourceHint =
        safePostId !== null ? `project_board get_post postId="${safePostId}"` : `task #${task.seq}`;
      const body = sanitizeBoardInline(post.body, MAX_CLAIMED_TASK_POST_BODY_CHARS, postSourceHint);
      entries.push({
        taskId: task.id,
        postSourceHint,
        postOrder: globalOrder++,
        createdAt: post.createdAt,
        line: `- [${post.authorKind}/${post.kind}] ${authorLabel}: ${body}`,
      });
    }
  }
  if (entries.length === 0) {
    if (extraUnfetchedTasks.length === 0) return null;
    const notice = formatDiscussionOmissionNotice(0, [], false, extraUnfetchedTasks);
    return notice.length <= maxChars ? notice : null;
  }

  // Measure the full section first so we only reserve omission-notice space when comments will be dropped.
  const seenTasksForTotal = new Set<string>();
  let totalAllChars = 0;
  for (const entry of entries) {
    if (!seenTasksForTotal.has(entry.taskId)) {
      totalAllChars +=
        (seenTasksForTotal.size > 0 ? 1 : 0) +
        headersByTask.get(entry.taskId)!.length +
        1 +
        entry.line.length;
      seenTasksForTotal.add(entry.taskId);
    } else {
      totalAllChars += 1 + entry.line.length;
    }
  }

  const mightOmitComments =
    extraOmittedCount > 0 ||
    extraUnfetchedTasks.length > 0 ||
    (entries.length > 1 && totalAllChars > maxChars);
  const worstNotice = mightOmitComments
    ? formatDiscussionOmissionNotice(
        entries.length + extraOmittedCount,
        tasksWithPosts,
        hasMoreBeyondFetchLimit,
        extraUnfetchedTasks,
      )
    : "";
  const entriesBudget = mightOmitComments
    ? Math.max(0, maxChars - (1 + worstNotice.length))
    : maxChars;

  // Select complete entries newest-first so budget trimming never drops the newest comment.
  const newestFirst = entries.toSorted((a, b) => {
    if (a.createdAt !== b.createdAt) {
      return a.createdAt < b.createdAt ? 1 : -1;
    }
    return b.postOrder - a.postOrder;
  });

  const selectedByTask = new Map<
    string,
    Array<{ readonly postOrder: number; readonly line: string }>
  >();
  const selectedOrders = new Set<number>();
  let usedChars = 0;
  for (const entry of newestFirst) {
    const existing = selectedByTask.get(entry.taskId);
    const header = headersByTask.get(entry.taskId)!;
    const addedChars =
      existing !== undefined
        ? 1 + entry.line.length
        : (selectedByTask.size > 0 ? 1 : 0) + header.length + 1 + entry.line.length;
    if (usedChars + addedChars > entriesBudget) {
      if (selectedByTask.size === 0) {
        const maxLineChars = entriesBudget - header.length - 1;
        if (maxLineChars >= 24) {
          selectedByTask.set(entry.taskId, [
            {
              postOrder: entry.postOrder,
              line: truncateWithMarker(entry.line, maxLineChars, {
                sourceHint: entry.postSourceHint,
              }).text,
            },
          ]);
          selectedOrders.add(entry.postOrder);
        }
      }
      break;
    }
    if (existing !== undefined) {
      existing.push({ postOrder: entry.postOrder, line: entry.line });
    } else {
      selectedByTask.set(entry.taskId, [{ postOrder: entry.postOrder, line: entry.line }]);
    }
    selectedOrders.add(entry.postOrder);
    usedChars += addedChars;
  }

  const omittedTaskIds = new Set<string>();
  for (const [taskId, extra] of extraOmittedByTask) {
    if (extra > 0) omittedTaskIds.add(taskId);
  }
  for (const entry of entries) {
    if (!selectedOrders.has(entry.postOrder)) {
      omittedTaskIds.add(entry.taskId);
    }
  }
  const omittedCount = entries.length - selectedOrders.size + extraOmittedCount;
  const omittedTasks = tasksWithPosts.filter((task) => omittedTaskIds.has(task.id));

  const blocks: string[] = [];
  for (const { task } of claimedTaskDiscussions) {
    const selected = selectedByTask.get(task.id);
    if (selected === undefined || selected.length === 0) continue;
    selected.sort((a, b) => a.postOrder - b.postOrder);
    blocks.push(`${headersByTask.get(task.id)!}\n${selected.map((item) => item.line).join("\n")}`);
  }

  if (omittedCount > 0 || extraUnfetchedTasks.length > 0) {
    const omissionNotice = formatDiscussionOmissionNotice(
      omittedCount,
      omittedTasks,
      hasMoreBeyondFetchLimit,
      extraUnfetchedTasks,
    );
    if (blocks.length > 0) {
      const candidate = `${blocks.join("\n")}\n${omissionNotice}`;
      if (candidate.length <= maxChars) {
        return candidate;
      }
    }
    if (omissionNotice.length <= maxChars) {
      return omissionNotice;
    }
    return maxChars >= 16 ? truncateWithMarker(omissionNotice, maxChars).text : null;
  }

  return blocks.length > 0 ? blocks.join("\n") : null;
};

const formatWorkerTarget = (selection: ModelSelection): string | null => {
  const rawOptions = Array.isArray(selection.options) ? selection.options : [];
  const optionsRecord: Record<string, string | boolean> = {};
  for (const option of rawOptions) {
    if (
      option === null ||
      option === undefined ||
      typeof option !== "object" ||
      typeof option.id !== "string" ||
      option.id.length === 0 ||
      (typeof option.value !== "string" && typeof option.value !== "boolean")
    ) {
      continue;
    }
    optionsRecord[option.id] = option.value;
  }

  const baseTarget = {
    providerInstanceId: selection.instanceId,
    model: selection.model,
  };
  const baseJson = JSON.stringify(baseTarget);
  if (baseJson.length > MAX_WORKER_TARGET_CHARS) {
    return null;
  }

  const optionEntries = Object.entries(optionsRecord);
  if (optionEntries.length === 0) {
    return baseJson;
  }

  const fullJson = JSON.stringify({ ...baseTarget, options: optionsRecord });
  if (fullJson.length <= MAX_WORKER_TARGET_CHARS) {
    return fullJson;
  }

  // Fit as many valid option pairs as possible without truncating JSON mid-token.
  const fittedOptions: Record<string, string | boolean> = {};
  for (const [key, value] of optionEntries) {
    const candidate = { ...fittedOptions, [key]: value };
    if (JSON.stringify({ ...baseTarget, options: candidate }).length <= MAX_WORKER_TARGET_CHARS) {
      fittedOptions[key] = value;
    }
  }
  return Object.keys(fittedOptions).length > 0
    ? JSON.stringify({ ...baseTarget, options: fittedOptions })
    : baseJson;
};

/** The Coordinator's standing role, sent with every Coordinator turn. */
export const PROJECT_COORDINATOR_ROLE = [
  'Role: Project Coordinator (Chief of Staff). Decompose goals, manage Project Board tasks, delegate worktree workers across any provider/model, maintain Memory, publish key Artifacts, schedule Hub timers via `project_hub` (`schedule_timer`, not `schedule_task`), and use `project_hub` outbox `notify_user` only when human attention is warranted. When you need the user to decide, pass `options` so they answer in one tap instead of asking them to reply A or B. Automated wake turns (`<project_inbox_batch>` and delegated completions) stay folded in the user\'s default "For me" view unless you call `notify_user`, so when delivering results the user asked for (including artifacts they requested), call `notify_user` (`level: "digest"` unless it needs attention) rather than ending with a silent text reply.',
  'Routing rubric (overrides generic "Ordinary coding tasks need no T3 tools" guidance for regular threads): handle only small edits, quick reads, and 1-2 line review fixes inline; multi-step work (features, spikes, research investigations, refactors, long builds/tests, and independent code reviews) MUST be tracked as `project_board` tasks and delegated via `delegate_task` (`isolation: "worktree"`). Prioritize direct human messages and `@coordinator` user posts ahead of background inbox events; track active user asks under `## Open User Requests` in `MEMORY.md`.',
].join("\n");

export interface ProjectContextBuilderRuntimeDeps {
  readonly serverEnvironment?: ServerEnvironment.ServerEnvironment["Service"] | undefined;
  readonly threadManagement?:
    | ThreadManagementService.ThreadManagementService["Service"]
    | undefined;
  readonly peerLinks?: PeerLinks.PeerLinks["Service"] | undefined;
  readonly peerMcpClient?: PeerMcpClient.PeerMcpClient["Service"] | undefined;
}

export interface ProjectContextInstructionsSession {
  readonly providerThreadId: string;
  readonly nativeThreadId: string | null;
  readonly lastCompactionId: string | null;
  readonly isDeliveredRunActive: (deliveredRunId: RunId) => Effect.Effect<boolean>;
}

export interface ProjectTurnContextBuildInput {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly remotePeerTimeoutMs?: number | undefined;
  readonly instructionsSession?: ProjectContextInstructionsSession | undefined;
}

export interface ProjectTurnContextWithMeta {
  readonly text: string;
  readonly fullInstructionsRevision: number | null;
}

export interface MarkInstructionsDeliveredInput {
  readonly threadId: ThreadId;
  readonly providerThreadId: string;
  readonly nativeThreadId: string;
  readonly revision: number;
  readonly lastCompactionId: string | null;
  readonly deliveredRunId: RunId;
}

export interface ClearDeliveredInstructionsInput {
  readonly threadId: ThreadId;
  readonly providerThreadId: string;
}

export class ProjectContextBuilder extends Context.Service<
  ProjectContextBuilder,
  {
    readonly hasEnabledHub: (projectId: ProjectId) => boolean;
    readonly buildTurnContext: (input: ProjectTurnContextBuildInput) => Effect.Effect<string>;
    readonly buildTurnContextWithMeta: (
      input: ProjectTurnContextBuildInput,
    ) => Effect.Effect<ProjectTurnContextWithMeta>;
    readonly markInstructionsDelivered: (
      input: MarkInstructionsDeliveredInput,
    ) => Effect.Effect<void>;
    readonly clearDeliveredInstructions: (
      input: ClearDeliveredInstructionsInput,
    ) => Effect.Effect<void>;
    readonly attachRuntimeDeps: (deps: ProjectContextBuilderRuntimeDeps) => Effect.Effect<void>;
  }
>()("t3/projectHub/ProjectContextBuilder") {}

const formatReviewPolicyGuidance = (policy: ProjectHubReviewPolicy): string => {
  const maxRounds = policy.maxRounds;
  const escalation = policy.escalateUnresolvedP1
    ? "if P0/P1 remains, escalate via `attention` Outbox"
    : "if P0/P1 remains, record status in `#reviews`";
  const roundRules =
    maxRounds === 1
      ? "R1: fix P0/P1 + triaged high-value P2s."
      : maxRounds === 2
        ? "R1: fix P0/P1 + triaged high-value P2s. R2: blocker verification only."
        : maxRounds === 3
          ? "R1: fix P0/P1 + triaged high-value P2s. R2–R3: P0/P1 regressions only (R3 blocker verification)."
          : `R1–R2: fix P0/P1 + triaged high-value P2s. R3–R${maxRounds}: P0/P1 regressions only (R${maxRounds} blocker verification).`;
  return [
    `### Review Policy (max ${maxRounds} rounds)`,
    `\`delegate_task(role: "review")\` tracks \`reviewRound\` on Board tasks automatically (include \`Board Task #N\` or \`task:#N\` in the review brief; do not manually bump \`reviewRound\` before delegating a review, and never reset on rebase, rotation, or PR bot remarks). Brief reviewers with diff base, scope, threat model, non-goals, and prior objections; require realistic trigger paths within the threat model and challenge disproportionate or out-of-scope findings. Triage before fixing: never forward all P2s blindly; every accepted P2 must name its concrete invariant, prefer deleting/reusing code over adding machinery, keep diffs minimal, and use small single-invariant tests instead of mega-harnesses. Model non-trivial state as small explicit state machines (discriminated unions/transition tables); never pile extra booleans, parallel refs, shadow caches, second dedupe layers, or redundant status columns onto implicit state. ${roundRules} After R${maxRounds}: if 0 P0/P1 remain, apply at most one narrow P2 fix + tests and land/merge with no additional review round (or decline P2s in \`#reviews\`); ${escalation}.`,
  ].join("\n");
};

const buildSiblingWorkersSection = (
  peers: ReadonlyArray<ProjectBoardPeer>,
  hasClaimedTask: boolean,
  maxChars: number,
): string => {
  const validRows: string[] = [];
  let skipped = 0;
  for (const peer of peers) {
    const safeThreadId = sanitizeExactRoutingId(peer.threadId);
    if (safeThreadId === null) {
      skipped += 1;
      continue;
    }
    const safeEnv =
      peer.targetEnvironmentId !== null ? sanitizeExactRoutingId(peer.targetEnvironmentId) : null;
    const safeBranch = peer.linkedBranch
      ? sanitizeInlineText(peer.linkedBranch, MAX_SIBLING_BRANCH_CHARS)
      : "";
    const metaParts: string[] = [];
    if (safeBranch.length > 0) metaParts.push(`branch: ${safeBranch}`);
    if (safeEnv !== null) metaParts.push(`env: ${safeEnv}`);
    const meta = metaParts.length > 0 ? ` [${metaParts.join(", ")}]` : "";
    if (peer.taskSeq !== null) {
      const safeTaskTitle =
        sanitizeInlineText(peer.taskTitle ?? peer.title, MAX_SIBLING_LABEL_CHARS) || "(untitled)";
      validRows.push(`- #${peer.taskSeq} (\`${safeThreadId}\`): ${safeTaskTitle}${meta}`);
    } else {
      const safeTitle = sanitizeInlineText(peer.title, MAX_SIBLING_LABEL_CHARS) || "Worker";
      validRows.push(`- \`${safeThreadId}\` (${peer.status}): ${safeTitle}${meta}`);
    }
  }
  const shown = validRows.slice(0, MAX_SIBLING_WORKERS_ROWS);
  const extraOmitted = validRows.length - shown.length + skipped;
  if (shown.length > 0) {
    const header =
      '### Active Sibling Workers\nMessage peers directly via `project_board` (`notify_peer`, `list_peers`, or `post` with `mentions: ["task:#<seq>"]` / `["<threadId>"]`) for shared files, git/rebase heads-up, compute runs, or footguns without waking `@coordinator`:';
    return appendCompleteRows(header, shown, maxChars, extraOmitted);
  }
  if (!hasClaimedTask) return "";
  const idleGuidance =
    "### Active Sibling Workers\nNo other active workers right now. Use `project_board` (`list_peers`, `notify_peer`, or `post` with `mentions`) to coordinate directly with sibling workers on shared files, git/rebase heads-up, compute runs, or footguns without waking `@coordinator`.";
  return idleGuidance.length <= maxChars ? idleGuidance : "";
};

const make = Effect.gen(function* () {
  const projectStore = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const memoryService = yield* ProjectMemoryService.ProjectMemoryService;
  const artifactService = yield* ProjectArtifactService.ProjectArtifactService;
  const boardService = yield* ProjectBoardService.ProjectBoardService;
  const remoteThreadServiceOpt = yield* Effect.serviceOption(
    ProjectHubRemoteThreadService.ProjectHubRemoteThreadService,
  );
  let serverEnvironmentOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  let threadManagementOpt = yield* Effect.serviceOption(
    ThreadManagementService.ThreadManagementService,
  );
  let peerLinksOpt = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  let peerMcpClientOpt = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);

  const attachRuntimeDeps: ProjectContextBuilder["Service"]["attachRuntimeDeps"] = (deps) =>
    Effect.sync(() => {
      if (deps.serverEnvironment !== undefined) {
        serverEnvironmentOpt = Option.some(deps.serverEnvironment);
      }
      if (deps.threadManagement !== undefined) {
        threadManagementOpt = Option.some(deps.threadManagement);
      }
      if (deps.peerLinks !== undefined) {
        peerLinksOpt = Option.some(deps.peerLinks);
      }
      if (deps.peerMcpClient !== undefined) {
        peerMcpClientOpt = Option.some(deps.peerMcpClient);
      }
    });

  interface DeliveredInstructionsRecord {
    readonly revision: number;
    readonly nativeThreadId: string;
    readonly lastCompactionId: string | null;
    readonly deliveredRunId: RunId;
  }

  const deliveredInstructions = new Map<string, DeliveredInstructionsRecord>();
  const deliveredInstructionsKey = (threadId: ThreadId, providerThreadId: string): string =>
    `${threadId}::${providerThreadId}`;

  const markInstructionsDelivered: ProjectContextBuilder["Service"]["markInstructionsDelivered"] = (
    input,
  ) =>
    Effect.sync(() => {
      const key = deliveredInstructionsKey(input.threadId, input.providerThreadId);
      deliveredInstructions.delete(key);
      deliveredInstructions.set(key, {
        revision: input.revision,
        nativeThreadId: input.nativeThreadId,
        lastCompactionId: input.lastCompactionId,
        deliveredRunId: input.deliveredRunId,
      });
      while (deliveredInstructions.size > MAX_DELIVERED_INSTRUCTIONS_SESSIONS) {
        const oldestKey = deliveredInstructions.keys().next().value;
        if (oldestKey === undefined) break;
        deliveredInstructions.delete(oldestKey);
      }
    });

  const clearDeliveredInstructions: ProjectContextBuilder["Service"]["clearDeliveredInstructions"] =
    (input) =>
      Effect.sync(() => {
        deliveredInstructions.delete(
          deliveredInstructionsKey(input.threadId, input.providerThreadId),
        );
      });

  const hasEnabledHub: ProjectContextBuilder["Service"]["hasEnabledHub"] = (projectId) =>
    configService.isEnabledSync(projectId);

  type BuildTurnContextWithMeta = ProjectContextBuilder["Service"]["buildTurnContextWithMeta"];
  const buildTurnContextWithMeta: BuildTurnContextWithMeta = Effect.fn(
    "ProjectContextBuilder.buildTurnContextWithMeta",
  )(function* ({ projectId, threadId, remotePeerTimeoutMs, instructionsSession }) {
    const config = yield* configService.get(projectId).pipe(Effect.orElseSucceed(() => null));
    if (config === null || !config.enabled) {
      return { text: "", fullInstructionsRevision: null };
    }

    const isCoordinator = config.coordinatorThreadId === threadId;

    const [instructionsFile, memoryIndexFile, memoryList, pinnedArtifacts, tasks, remoteThreads] =
      yield* Effect.all([
        memoryService.read(projectId, "INSTRUCTIONS.md").pipe(Effect.orElseSucceed(() => null)),
        memoryService.read(projectId, "MEMORY.md").pipe(Effect.orElseSucceed(() => null)),
        memoryService.list(projectId).pipe(Effect.orElseSucceed(() => [])),
        artifactService.list(projectId, { pinnedOnly: true }).pipe(Effect.orElseSucceed(() => [])),
        boardService.listTasks(projectId).pipe(Effect.orElseSucceed(() => [])),
        isCoordinator && Option.isSome(remoteThreadServiceOpt)
          ? remoteThreadServiceOpt.value
              .listActiveRemoteThreads(projectId)
              .pipe(Effect.orElseSucceed(() => []))
          : Effect.succeed([]),
      ]);

    const claimedByThisThread = tasks.filter(
      (task) => task.status === "claimed" && task.claimedByThreadId === threadId,
    );
    const claimedTaskDiscussions =
      claimedByThisThread.length === 0
        ? []
        : yield* Effect.forEach(
            claimedByThisThread.slice(0, MAX_CLAIMED_TASKS_WITH_POSTS),
            (task) =>
              boardService
                .listPosts(projectId, {
                  taskId: task.id,
                  limit: MAX_CLAIMED_TASK_FETCH_POSTS_PER_TASK,
                })
                .pipe(
                  Effect.orElseSucceed(() => []),
                  Effect.map((fetched) => {
                    const posts = fetched.slice(-MAX_CLAIMED_TASK_POSTS_PER_TASK);
                    return {
                      task,
                      posts,
                      extraOmitted: Math.max(0, fetched.length - posts.length),
                      hasMoreBeyondFetchLimit:
                        fetched.length >= MAX_CLAIMED_TASK_FETCH_POSTS_PER_TASK,
                    };
                  }),
                ),
          );
    const readyCount = tasks.filter((t) => t.status === "ready").length;
    const claimedCount = tasks.filter(
      (t) => t.status === "claimed" && t.review === undefined,
    ).length;
    const blockedCount = tasks.filter((t) => t.status === "blocked").length;
    const inReviewCount = tasks.filter((t) => t.review !== undefined).length;

    const roleLine = isCoordinator
      ? PROJECT_COORDINATOR_ROLE
      : claimedByThisThread.length > 0
        ? `Role: Project Worker Thread (claimed ${formatClaimedRoleRefs(claimedByThisThread)}). Favor the smallest clean change that solves the task (YAGNI), model non-trivial state as small explicit state machines (never pile booleans/parallel refs/shadow caches), and write focused single-invariant tests; on review-fix passes, raise objections in \`#reviews\` or handoff if a finding adds disproportionate complexity or lacks a realistic trigger within the task's threat model. Publish durable outputs to \`project_artifact\` and update \`project_memory\` with reusable findings when warranted, then finish via \`project_board\` \`complete_task\`.`
        : "Role: Project Thread. Use `project_board` to create/track Board tasks and post updates, `project_memory` for shared memory, `project_artifact` for artifacts, and `project_hub` for Hub controls.";

    // Validate target environment IDs before applying the 6-task cap so invalid/oversized
    // target IDs never consume candidate slots and hide valid tasks ranked 7+.
    const validRemoteTargetedTasks: Array<{
      readonly task: (typeof tasks)[number];
      readonly safeTargetEnv: string;
    }> = [];
    let skippedRemoteCount = 0;
    if (isCoordinator) {
      for (const task of tasks) {
        if (
          task.targetEnvironmentId == null ||
          (task.status !== "ready" && task.status !== "claimed" && task.status !== "blocked")
        ) {
          continue;
        }
        const safeTargetEnv = sanitizeExactRoutingId(task.targetEnvironmentId);
        if (safeTargetEnv === null) {
          skippedRemoteCount += 1;
          continue;
        }
        validRemoteTargetedTasks.push({ task, safeTargetEnv });
      }
    }
    const remoteTargetedTasks = validRemoteTargetedTasks.slice(0, MAX_REMOTE_TARGETED_TASKS);
    const extraOmittedRemoteCount =
      validRemoteTargetedTasks.length - remoteTargetedTasks.length + skippedRemoteCount;
    const validActiveRemoteThreads: Array<{
      readonly thread: (typeof remoteThreads)[number];
      readonly safeEnvId: string;
      readonly safeThreadId: string;
    }> = [];
    let skippedActiveRemoteCount = 0;
    if (isCoordinator) {
      for (const remoteThread of remoteThreads) {
        if (
          remoteThread.settledAt !== null ||
          (remoteThread.lastStatus !== "working" &&
            remoteThread.lastStatus !== "waiting" &&
            remoteThread.lastStatus !== "idle")
        ) {
          continue;
        }
        const safeEnvId = sanitizeExactRoutingId(remoteThread.remoteEnvironmentId);
        const safeThreadId = sanitizeExactRoutingId(remoteThread.remoteThreadId);
        if (safeEnvId === null || safeThreadId === null) {
          skippedActiveRemoteCount += 1;
          continue;
        }
        validActiveRemoteThreads.push({ thread: remoteThread, safeEnvId, safeThreadId });
      }
    }
    const activeRemoteThreads = validActiveRemoteThreads.slice(0, MAX_ACTIVE_REMOTE_THREADS);
    const extraOmittedActiveRemoteCount =
      validActiveRemoteThreads.length - activeRemoteThreads.length + skippedActiveRemoteCount;
    const hubEnvironmentId = Option.isSome(serverEnvironmentOpt)
      ? yield* serverEnvironmentOpt.value.getEnvironmentId.pipe(Effect.orElseSucceed(() => null))
      : null;

    const remoteProbe =
      Option.isSome(peerLinksOpt) && Option.isSome(peerMcpClientOpt)
        ? { peerLinks: peerLinksOpt.value, peerMcpClient: peerMcpClientOpt.value }
        : null;

    const activeSiblingPeers = isCoordinator
      ? ([] as ReadonlyArray<ProjectBoardPeer>)
      : yield* listActiveProjectPeers({
          projectId,
          config,
          tasks,
          nowMs: yield* nowEpochMs,
          threadManagement: Option.getOrNull(threadManagementOpt),
          localEnvironmentId: hubEnvironmentId,
          remoteProbe,
          remoteProbeTimeoutMs: remotePeerTimeoutMs ?? REMOTE_SIBLING_ENRICHMENT_TIMEOUT_MS,
          excludeThreadId: threadId,
          excludeEnvironmentId: hubEnvironmentId,
          limit: MAX_SIBLING_WORKERS_ROWS + 4,
        }).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ProjectBoardPeer>));

    // Render Board Summary + Hub Routing FIRST within its reserved budget so long preceding
    // header, goal, memory, or artifact sections can never push it past the 3,800-char cap.
    const boardBudget = MAX_BOARD_SECTION_CHARS;
    let boardSection = `### Project Board Summary\nReady: ${readyCount} | Claimed: ${claimedCount} | Blocked: ${blockedCount} | In review: ${inReviewCount}`;

    if (claimedByThisThread.length > 0) {
      const claimedBudget =
        remoteTargetedTasks.length > 0 ? Math.max(0, boardBudget - 600) : boardBudget;
      const claimedRows = claimedByThisThread.map((task) => {
        const safeId = sanitizeExactRoutingId(task.id);
        const safeEnv =
          task.targetEnvironmentId != null
            ? sanitizeExactRoutingId(task.targetEnvironmentId)
            : null;
        const safeTitle = sanitizeInlineText(task.title, MAX_TASK_TITLE_CHARS) || "(untitled)";
        return `- #${task.seq}${safeId !== null ? ` (${safeId})` : ""}${safeEnv !== null ? ` [env: ${safeEnv}]` : ""}: ${safeTitle}`;
      });
      const claimedHeader = `${boardSection}\nYour active claimed tasks:`;
      const withClaimed = appendCompleteRows(claimedHeader, claimedRows, claimedBudget);
      if (withClaimed.length > 0) {
        boardSection = withClaimed;
      }
    }

    if (remoteTargetedTasks.length > 0) {
      const safeProjectId = sanitizeExactRoutingId(projectId);
      const safeHubEnvId =
        hubEnvironmentId !== null ? sanitizeExactRoutingId(hubEnvironmentId) : null;
      const routingCoords: string[] = [];
      if (safeProjectId !== null) {
        routingCoords.push(`\`projectId: ${safeProjectId}\``);
      }
      if (safeHubEnvId !== null) {
        routingCoords.push(`\`environmentId: ${safeHubEnvId}\``);
      }
      const routingHint =
        routingCoords.length > 0
          ? `; pass Hub ${routingCoords.join(" and ")} so workers access this Hub`
          : "";
      const remoteHeader = `${boardSection}\nRemote-targeted tasks (delegate with \`target.environmentId\`${routingHint}):`;
      const remoteRows = remoteTargetedTasks.map(({ task, safeTargetEnv }) => {
        const safeId = sanitizeExactRoutingId(task.id);
        const safeTitle = sanitizeInlineText(task.title, MAX_TASK_TITLE_CHARS) || "(untitled)";
        return `- #${task.seq}${safeId !== null ? ` (${safeId})` : ""} [${task.status} → ${safeTargetEnv}]: ${safeTitle}`;
      });
      const remoteTaskBudget =
        activeRemoteThreads.length > 0 ? Math.max(0, boardBudget - 350) : boardBudget;
      const withRemote = appendCompleteRows(
        remoteHeader,
        remoteRows,
        remoteTaskBudget,
        extraOmittedRemoteCount,
      );
      if (withRemote.length > 0) {
        boardSection = withRemote;
      }
    }

    if (activeRemoteThreads.length > 0) {
      const activeRemoteHeader = `${boardSection}\nActive remote threads:`;
      const activeRemoteRows = activeRemoteThreads.map(({ thread, safeEnvId, safeThreadId }) => {
        const safeLabel = sanitizeInlineText(thread.remoteEnvironmentLabel, 40);
        const envDisplay =
          safeLabel.length > 0 && safeLabel !== safeEnvId
            ? `${safeLabel} (${safeEnvId})`
            : safeEnvId;
        const safeTitle = sanitizeInlineText(thread.title, MAX_TASK_TITLE_CHARS) || "(untitled)";
        return `- [${thread.lastStatus}] ${envDisplay} \`${safeThreadId}\`: ${safeTitle}`;
      });
      const withActiveRemote = appendCompleteRows(
        activeRemoteHeader,
        activeRemoteRows,
        boardBudget,
        extraOmittedActiveRemoteCount,
      );
      if (withActiveRemote.length > 0) {
        boardSection = withActiveRemote;
      }
    }

    const normalizedInstructions =
      instructionsFile !== null
        ? neutralizeContextTags(instructionsFile.content.replace(/\r\n/g, "\n").trim())
        : "";
    const instructionsHeading =
      instructionsFile !== null
        ? `### Instructions (INSTRUCTIONS.md rev ${instructionsFile.revision})`
        : "### Instructions (INSTRUCTIONS.md)";

    let emitUnchangedInstructionsStub = false;
    if (
      instructionsFile !== null &&
      normalizedInstructions.length > 0 &&
      instructionsSession !== undefined &&
      instructionsSession.nativeThreadId !== null
    ) {
      const cacheKey = deliveredInstructionsKey(threadId, instructionsSession.providerThreadId);
      const cached = deliveredInstructions.get(cacheKey);
      if (
        cached !== undefined &&
        cached.revision === instructionsFile.revision &&
        cached.nativeThreadId === instructionsSession.nativeThreadId &&
        cached.lastCompactionId === instructionsSession.lastCompactionId
      ) {
        if (yield* instructionsSession.isDeliveredRunActive(cached.deliveredRunId)) {
          deliveredInstructions.delete(cacheKey);
          deliveredInstructions.set(cacheKey, cached);
          emitUnchangedInstructionsStub = true;
        } else {
          deliveredInstructions.delete(cacheKey);
        }
      }
    }

    const fullInstructionsRevision =
      instructionsFile !== null &&
      normalizedInstructions.length > 0 &&
      !emitUnchangedInstructionsStub
        ? instructionsFile.revision
        : null;
    const instructionsSection =
      normalizedInstructions.length > 0
        ? `${instructionsHeading}\n${emitUnchangedInstructionsStub ? INSTRUCTIONS_UNCHANGED_STUB : normalizedInstructions}`
        : isCoordinator
          ? `${instructionsHeading}\nRead standing project rules via \`project_memory\` (\`action: "read"\`, \`relPath: "INSTRUCTIONS.md"\`).`
          : "";
    // Full INSTRUCTIONS.md is injected untruncated once per provider session outside MAX_BODY_CHARS;
    // stubs and empty-file pointers stay bounded inside MAX_BODY_CHARS with reserved room.
    const instructionsBounded = fullInstructionsRevision === null;
    const instructionsReserve =
      instructionsBounded && instructionsSection.length > 0 ? instructionsSection.length + 2 : 0;

    const beforeInstructionsSections: string[] = [];
    const afterInstructionsSections: string[] = [];
    let targetSections = beforeInstructionsSections;
    let nonInstructionsSectionCount = 0;
    let remainingBeforeBoard = Math.max(
      0,
      MAX_BODY_CHARS - boardSection.length - 2 - instructionsReserve,
    );

    const pushPrecedingSection = (section: string): boolean => {
      if (section.length === 0) return false;
      const separatorLen = nonInstructionsSectionCount > 0 ? 2 : 0;
      if (separatorLen + section.length > remainingBeforeBoard) return false;
      targetSections.push(section);
      nonInstructionsSectionCount += 1;
      remainingBeforeBoard -= separatorLen + section.length;
      return true;
    };

    const headerBase = ["## T3 Project Hub Context", roleLine].join("\n\n");
    const trimmedGoal = config.goal.trim();
    if (trimmedGoal.length > 0) {
      const goalPrefix = "Project Goal: ";
      const maxGoalAvailable = Math.min(
        MAX_GOAL_CHARS,
        Math.max(0, remainingBeforeBoard - headerBase.length - 2 - goalPrefix.length),
      );
      if (maxGoalAvailable > 0) {
        pushPrecedingSection(
          `${headerBase}\n\n${goalPrefix}${truncateSectionContent(neutralizeContextTags(trimmedGoal), maxGoalAvailable, GOAL_SOURCE_HINT)}`,
        );
      } else {
        pushPrecedingSection(headerBase);
      }
    } else {
      pushPrecedingSection(headerBase);
    }

    if (config.prStackCli === "graphite") {
      pushPrecedingSection(
        "PR Stack CLI: Graphite (`gt`). `pull_request_create` submits via `gt` and preserves Graphite stack metadata; report `https://app.graphite.dev/github/pr/<owner>/<repo>/<n>` links alongside GitHub PR URLs.",
      );
    }

    if (Option.isSome(projectStore)) {
      const project = yield* projectStore.value.get(projectId).pipe(
        Effect.map(Option.getOrNull),
        Effect.orElseSucceed(() => null),
      );
      if (project && project.trackedFolders.length > 0) {
        const folders = project.trackedFolders.slice(0, 8);
        const row = (name: string, path: string) =>
          `- ${sanitizeInlineText(name, 48)}: ${sanitizeInlineText(path, 160)}`;
        pushPrecedingSection(
          appendCompleteRows(
            "### Workspace Repositories\nUse `repo:branch` for Board `linkedBranch`.",
            [
              `${row(fileBasename(project.workspaceRoot), project.workspaceRoot)} (primary)`,
              ...folders.map(({ name, path }) => row(name, path)),
            ],
            Math.min(600, remainingBeforeBoard - 2),
            project.trackedFolders.length - folders.length,
          ),
        );
      }
    }

    if (isCoordinator) {
      const workerLines: string[] = [];
      if (config.workerModelPreferences.implementation !== null) {
        const target = formatWorkerTarget(config.workerModelPreferences.implementation);
        if (target !== null) {
          workerLines.push(
            `- Default / Implementation (\`role: "implementation"\`, \`"research"\`, \`"design"\`, \`"test"\`, \`"general"\`, or omitted): \`${neutralizeContextTags(target)}\``,
          );
        }
      }
      if (config.workerModelPreferences.review !== null) {
        const target = formatWorkerTarget(config.workerModelPreferences.review);
        if (target !== null) {
          workerLines.push(
            `- Code Review (\`role: "review"\`): \`${neutralizeContextTags(target)}\``,
          );
        }
      }
      if (workerLines.length > 0) {
        pushPrecedingSection(
          `### Preferred Worker Models\nAuto-applied by \`delegate_task\` \`role\`; omit \`target\` unless explicitly asked to override:\n${workerLines.join("\n")}`,
        );
      }
      pushPrecedingSection(formatReviewPolicyGuidance(config.reviewPolicy));
    }

    const pushTruncatedSection = (
      heading: string,
      rawContent: string,
      capChars: number,
      sourceHint: string,
    ): boolean => {
      const trimmed = neutralizeContextTags(rawContent.trim());
      if (trimmed.length === 0) return false;
      const separatorLen = nonInstructionsSectionCount > 0 ? 2 : 0;
      const available = remainingBeforeBoard - separatorLen;
      const fallbackPointer = `${heading}\n...[truncated] (${trimmed.length} chars omitted; ${sourceHint})`;
      const contentBudget = Math.min(capChars, available - heading.length - 1);
      if (contentBudget >= trimmed.length) {
        return pushPrecedingSection(`${heading}\n${trimmed}`);
      }
      const markerWithPreviewMinLen =
        `\n...[truncated] (${trimmed.length} chars omitted; ${sourceHint})`.length + 16;
      if (contentBudget >= markerWithPreviewMinLen) {
        const truncated = truncateWithMarker(trimmed, contentBudget, {
          newlineBeforeMarker: true,
          sourceHint,
        });
        return pushPrecedingSection(`${heading}\n${truncated.text}`);
      }
      if (available >= fallbackPointer.length) {
        return pushPrecedingSection(fallbackPointer);
      }
      return false;
    };

    const pushListSection = (heading: string, rows: ReadonlyArray<string>) => {
      const separatorLen = nonInstructionsSectionCount > 0 ? 2 : 0;
      const available = remainingBeforeBoard - separatorLen;
      if (available <= heading.length + 2) return;
      const rendered = appendCompleteRows(heading, rows, available);
      if (rendered.length <= heading.length) return;
      pushPrecedingSection(rendered);
    };

    const discussionHeading = "### Claimed Task Discussion";
    const discussionSeparatorLen = nonInstructionsSectionCount > 0 ? 2 : 0;
    const discussionBudget = Math.min(
      MAX_CLAIMED_TASK_DISCUSSION_CHARS,
      Math.max(0, remainingBeforeBoard - discussionSeparatorLen - discussionHeading.length - 1),
    );
    const discussionText = buildClaimedTaskDiscussion(
      claimedTaskDiscussions,
      discussionBudget,
      claimedByThisThread.slice(MAX_CLAIMED_TASKS_WITH_POSTS),
    );
    if (discussionText !== null) {
      pushPrecedingSection(`${discussionHeading}\n${discussionText}`);
    }

    if (!isCoordinator) {
      const separatorLen = nonInstructionsSectionCount > 0 ? 2 : 0;
      const siblingBudget = Math.min(
        MAX_SIBLING_WORKERS_CHARS,
        Math.max(0, remainingBeforeBoard - separatorLen),
      );
      const siblingSection = buildSiblingWorkersSection(
        activeSiblingPeers,
        claimedByThisThread.length > 0,
        siblingBudget,
      );
      if (siblingSection.length > 0) {
        pushPrecedingSection(siblingSection);
      }
    }

    if (instructionsBounded) {
      remainingBeforeBoard += instructionsReserve;
      if (instructionsSection.length > 0) {
        pushPrecedingSection(instructionsSection);
      }
    }
    targetSections = afterInstructionsSections;

    if (memoryIndexFile !== null && memoryIndexFile.content.trim().length > 0) {
      pushTruncatedSection(
        `### Memory Index (MEMORY.md rev ${memoryIndexFile.revision})`,
        memoryIndexFile.content,
        MAX_MEMORY_INDEX_CHARS,
        MEMORY_INDEX_SOURCE_HINT,
      );
    }

    const otherMemory = memoryList
      .filter((file) => file.relPath !== "INSTRUCTIONS.md" && file.relPath !== "MEMORY.md")
      .slice(0, 8);
    if (otherMemory.length > 0) {
      pushListSection(
        "### Other Memory Files (read on demand with `project_memory`)",
        otherMemory.map((file) => {
          const safePath = sanitizeInlineId(file.relPath);
          const safeSummary = file.summary
            ? sanitizeInlineText(file.summary, MAX_LIST_SUMMARY_CHARS)
            : "";
          return `- \`${safePath}\` (rev ${file.revision})${safeSummary ? `: ${safeSummary}` : ""}`;
        }),
      );
    }

    if (pinnedArtifacts.length > 0) {
      pushListSection(
        "### Pinned Artifacts (read on demand with `project_artifact`)",
        pinnedArtifacts.slice(0, 8).map((artifact) => {
          const safeSlug = sanitizeInlineId(artifact.slug);
          const safeTitle =
            sanitizeInlineText(artifact.title, MAX_TASK_TITLE_CHARS) || "(untitled)";
          const safeSummary = artifact.summary
            ? sanitizeInlineText(artifact.summary, MAX_LIST_SUMMARY_CHARS)
            : "";
          return `- \`${safeSlug}\` (${artifact.kind}, v${artifact.currentVersion}): ${safeTitle}${safeSummary ? `: ${safeSummary}` : ""}`;
        }),
      );
    }

    if (instructionsBounded) {
      const body = neutralizeContextTags(
        [...beforeInstructionsSections, ...afterInstructionsSections, boardSection].join("\n\n"),
      );
      return {
        text: `${CONTEXT_OPEN_TAG}${truncateSectionContent(body, MAX_BODY_CHARS, CONTEXT_OVERFLOW_SOURCE_HINT)}${CONTEXT_CLOSE_TAG}`,
        fullInstructionsRevision: null,
      };
    }

    const beforeText = neutralizeContextTags(beforeInstructionsSections.join("\n\n"));
    const afterText = neutralizeContextTags(
      [...afterInstructionsSections, boardSection].join("\n\n"),
    );
    const assembled = [beforeText, neutralizeContextTags(instructionsSection), afterText]
      .filter((part) => part.length > 0)
      .join("\n\n");
    return {
      text: `${CONTEXT_OPEN_TAG}${assembled}${CONTEXT_CLOSE_TAG}`,
      fullInstructionsRevision,
    };
  });

  const buildTurnContext: ProjectContextBuilder["Service"]["buildTurnContext"] = (input) =>
    buildTurnContextWithMeta(input).pipe(Effect.map((result) => result.text));

  return ProjectContextBuilder.of({
    hasEnabledHub,
    buildTurnContext,
    buildTurnContextWithMeta,
    markInstructionsDelivered,
    clearDeliveredInstructions,
    attachRuntimeDeps,
  });
});

export const layer = Layer.effect(ProjectContextBuilder, make);
