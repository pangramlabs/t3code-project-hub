import type { ProjectId, RunId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestDetail } from "@t3tools/contracts/pullRequest";
import type {
  ThreadPullRequestLink,
  ThreadPullRequestSnapshot,
  ThreadPullRequestWatch,
} from "@t3tools/contracts/threadPullRequest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { type PullRequestWatchChange } from "../orchestration-v2/pullRequestWatch.ts";
import { type WebhookRequest } from "../scheduledTasks/webhookTemplate.ts";
import {
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import {
  decodeJson,
  encodeJson,
  makeSha256Hasher,
  nowIso,
  scrubInlineSecrets,
} from "./projectHubUtils.ts";

export interface FeedResult {
  readonly enqueued: boolean;
  readonly reason: "enqueued" | "not_enabled" | "deduplicated" | "ignored" | "error";
  readonly dedupeKey?: string;
}

export interface PullRequestWatchTransitionInput {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly link: Pick<ThreadPullRequestLink, "host" | "repository" | "number" | "url">;
  readonly detail: Pick<
    PullRequestDetail,
    | "title"
    | "state"
    | "baseBranch"
    | "headBranch"
    | "headSha"
    | "isDraft"
    | "mergeability"
    | "rebaseRequired"
  >;
  readonly changes: ReadonlyArray<PullRequestWatchChange>;
  readonly nextWatch: Pick<ThreadPullRequestWatch, "headSha" | "remarksThrough" | "remarkIds">;
}

export interface PullRequestEndedInput {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly link: Pick<ThreadPullRequestLink, "host" | "repository" | "number" | "url">;
  readonly detail: Pick<
    PullRequestDetail,
    "state" | "baseBranch" | "mergeCommitSha" | "mergedBy"
  > & { readonly title?: string };
}

export interface ThreadPullRequestsSyncedInput {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink>;
}

export interface WebhookDeliveryFeedInput {
  readonly projectId: ProjectId;
  readonly taskId: ScheduledTaskId;
  readonly taskTitle: string;
  readonly deliveryId: string;
  readonly source?: "direct" | "relay";
  readonly relayDeliveryId?: string;
  readonly receivedAt: string;
  readonly signatureVerified: boolean;
  readonly signatureHeaderName?: string;
  readonly excludedHeaderNames?: ReadonlyArray<string>;
  readonly dedupeKeyOverride?: string;
  readonly request: Pick<WebhookRequest, "method" | "path" | "query" | "headers" | "bodyText">;
}

export interface WebhookDedupeKeyInput {
  readonly taskId: ScheduledTaskId;
  readonly deliveryId: string;
  readonly relayDeliveryId?: string;
  readonly signatureHeaderName?: string;
  readonly excludedHeaderNames?: ReadonlyArray<string>;
  readonly headers: Readonly<Record<string, string>>;
}

export interface ScheduledTaskCompletedFeedInput {
  readonly projectId: ProjectId;
  readonly taskId: ScheduledTaskId;
  readonly taskTitle: string;
  readonly trigger: "scheduled" | "manual";
  readonly startedAt: string;
  readonly status: "succeeded" | "failed";
  readonly threadId: ThreadId | null;
  readonly runId?: RunId | null;
  readonly error?: string | null;
}

const MAX_EVENT_PAYLOAD_CHARS = 1_500;
const MAX_TITLE_CHARS = 160;
const MAX_LABEL_CHARS = 100;
const MAX_URL_CHARS = 240;
const MAX_PATH_CHARS = 160;
const MAX_METHOD_CHARS = 16;
const MAX_SNIPPET_CHARS = 200;
const MAX_ERROR_CHARS = 300;
const MAX_LISTED_CHECKS = 10;
const MAX_LISTED_REMARKS = 6;
const MAX_HEADER_VALUE_CHARS = 128;
const MAX_USER_AGENT_CHARS = 96;
const MAX_JSON_DEPTH = 2;
const MAX_JSON_KEYS = 12;
const MAX_JSON_KEY_CHARS = 48;
const MAX_JSON_STRING_CHARS = 120;

const ALLOWED_WEBHOOK_HEADERS = new Set<string>([
  "content-type",
  "x-github-event",
  "x-gitlab-event",
  "x-event-type",
  "x-hook-event",
  "x-gitea-event",
  "x-forgejo-event",
  "x-bitbucket-event-key",
  "user-agent",
]);

const DELIVERY_ID_HEADERS = [
  "x-github-delivery",
  "x-gitlab-event-uuid",
  "svix-id",
  "webhook-id",
  "x-webhook-id",
  "x-hook-delivery",
  "x-delivery-id",
  "delivery-id",
  "idempotency-key",
  "x-idempotency-key",
  "x-request-id",
] as const;

const EVENT_TYPE_HEADERS = [
  "x-github-event",
  "x-gitlab-event",
  "x-event-type",
  "x-hook-event",
  "x-gitea-event",
  "x-forgejo-event",
  "x-bitbucket-event-key",
] as const;

const ALLOWED_WEBHOOK_PRIMITIVE_KEYS = new Set<string>([
  "event",
  "type",
  "event_type",
  "action",
  "status",
  "state",
  "conclusion",
  "result",
  "outcome",
  "reason",
  "severity",
  "level",
  "priority",
  "phase",
  "stage",
  "id",
  "number",
  "iid",
  "slug",
  "name",
  "full_name",
  "title",
  "ref",
  "branch",
  "head_branch",
  "base_branch",
  "target_branch",
  "default_branch",
  "sha",
  "head_sha",
  "after",
  "before",
  "commit_sha",
  "release",
  "version",
  "tag",
  "tag_name",
  "environment",
  "env",
  "service",
  "project",
  "namespace",
  "merged",
  "draft",
  "is_draft",
  "success",
  "ok",
  "created_at",
  "updated_at",
  "completed_at",
  "started_at",
  "timestamp",
  "login",
  "username",
]);

const ALLOWED_WEBHOOK_URL_KEYS = new Set<string>(["html_url", "url", "web_url", "target_url"]);

const ALLOWED_WEBHOOK_CONTAINER_KEYS = new Set<string>([
  "repository",
  "repo",
  "workflow",
  "workflow_run",
  "workflow_job",
  "check_run",
  "check_suite",
  "pull_request",
  "merge_request",
  "issue",
  "deployment",
  "deployment_status",
  "build",
  "pipeline",
  "job",
  "run",
  "sender",
  "author",
  "actor",
  "review",
  "alert",
  "incident",
  "object_attributes",
  "head_commit",
]);

const CORE_BOUNDED_PAYLOAD_KEYS = [
  "origin",
  "prKey",
  "number",
  "repository",
  "state",
  "threadId",
  "taskId",
  "taskTitle",
  "deliveryId",
  "source",
  "receivedAt",
  "signatureVerified",
  "eventType",
  "method",
  "path",
  "bodyBytes",
  "status",
  "trigger",
  "startedAt",
  "runId",
  "title",
  "headSha",
  "headBranch",
  "baseBranch",
  "isDraft",
  "mergeability",
  "rebaseRequired",
  "reviewDecision",
  "checksState",
  "mergeReady",
  "mergeCommitSha",
  "mergedBy",
  "url",
  "error",
] as const;

type PullRequestTrack = "watch" | "ended" | "review" | "snapshot";

interface KeyedMutexEntry {
  readonly semaphore: Semaphore.Semaphore;
  waiters: number;
}

function truncate(value: string, maxChars: number): string {
  if (maxChars <= 3) return value.slice(0, Math.max(0, maxChars));
  return value.length <= maxChars ? value : `${value.slice(0, maxChars - 3)}...`;
}

function sanitizeSafeUrl(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined || raw.trim() === "") return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return truncate(parsed.toString(), MAX_URL_CHARS);
  } catch {
    return null;
  }
}

function buildExcludedHeaderSet(
  signatureHeaderName: string | undefined,
  excludedHeaderNames: ReadonlyArray<string> | undefined,
): ReadonlySet<string> {
  const excluded = new Set<string>();
  const primary = signatureHeaderName?.trim().toLowerCase();
  if (primary) excluded.add(primary);
  if (excludedHeaderNames !== undefined) {
    for (const raw of excludedHeaderNames) {
      const normalized = raw.trim().toLowerCase();
      if (normalized) excluded.add(normalized);
    }
  }
  return excluded;
}

const deriveWebhookDedupeKeyWithHasher = Effect.fnUntraced(function* (
  input: WebhookDedupeKeyInput,
  excludedHeaders: ReadonlySet<string>,
  sha256: (text: string) => Effect.Effect<string>,
): Effect.fn.Return<string> {
  const lowered = new Map<string, string>();
  for (const [name, value] of Object.entries(input.headers)) {
    const normalized = name.trim().toLowerCase();
    if (excludedHeaders.has(normalized)) continue;
    lowered.set(normalized, value);
  }
  for (const headerName of DELIVERY_ID_HEADERS) {
    const value = lowered.get(headerName)?.trim();
    if (value) {
      const digest = (yield* sha256(`${headerName}:${value}`)).slice(0, 24);
      return `webhook:${input.taskId}:event:${digest}`;
    }
  }
  if (input.relayDeliveryId !== undefined && input.relayDeliveryId.trim() !== "") {
    const digest = (yield* sha256(input.relayDeliveryId.trim())).slice(0, 24);
    return `webhook:${input.taskId}:relay:${digest}`;
  }
  const digest = (yield* sha256(input.deliveryId.trim())).slice(0, 24);
  return `webhook:${input.taskId}:delivery:${digest}`;
});

export const deriveWebhookDedupeKey = Effect.fnUntraced(function* (
  input: WebhookDedupeKeyInput,
): Effect.fn.Return<string, never, Digest.Digest> {
  const sha256 = yield* makeSha256Hasher;
  const excludedHeaders = buildExcludedHeaderSet(
    input.signatureHeaderName,
    input.excludedHeaderNames,
  );
  return yield* deriveWebhookDedupeKeyWithHasher(input, excludedHeaders, sha256);
});

function sanitizeWebhookHeaders(
  headers: Readonly<Record<string, string>>,
  excludedHeaders: ReadonlySet<string>,
): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [rawName, value] of Object.entries(headers)) {
    const name = rawName.trim().toLowerCase();
    if (excludedHeaders.has(name)) continue;
    if (!ALLOWED_WEBHOOK_HEADERS.has(name)) continue;
    const cap = name === "user-agent" ? MAX_USER_AGENT_CHARS : MAX_HEADER_VALUE_CHARS;
    safe[name] = truncate(scrubInlineSecrets(value.trim()), cap);
  }
  return safe;
}

function sanitizeWebhookMethod(method: string): string {
  return truncate(method.trim().toUpperCase(), MAX_METHOD_CHARS);
}

function sanitizeWebhookPath(path: string): string {
  const withoutQuery = path.split(/[?#]/, 1)[0] ?? "";
  const match = /^(\/api\/hooks\/[^/]+)\/[^/]+/.exec(withoutQuery);
  return truncate(scrubInlineSecrets(match?.[1] ?? withoutQuery), MAX_PATH_CHARS);
}

function parseWebhookBody(request: Pick<WebhookRequest, "headers" | "bodyText">): unknown {
  const contentType = (request.headers["content-type"] ?? "").toLowerCase();
  if (contentType.includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(request.bodyText));
  }
  try {
    return JSON.parse(request.bodyText) as unknown;
  } catch {
    return undefined;
  }
}

function sanitizeWebhookBodyObject(
  value: unknown,
  depth: number,
): Record<string, Schema.Json> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const result: Record<string, Schema.Json> = {};
  let count = 0;
  for (const [rawKey, entry] of Object.entries(value as Record<string, unknown>)) {
    if (count >= MAX_JSON_KEYS) break;
    const normalizedKey = rawKey.trim().toLowerCase();
    const safeKey = truncate(rawKey.trim(), MAX_JSON_KEY_CHARS);
    if (safeKey === "") continue;

    if (ALLOWED_WEBHOOK_URL_KEYS.has(normalizedKey)) {
      if (typeof entry === "string") {
        const safeUrl = sanitizeSafeUrl(entry);
        if (safeUrl !== null) {
          result[safeKey] = safeUrl;
          count += 1;
        }
      }
      continue;
    }

    if (ALLOWED_WEBHOOK_PRIMITIVE_KEYS.has(normalizedKey)) {
      if (entry === null || typeof entry === "boolean") {
        result[safeKey] = entry;
        count += 1;
      } else if (typeof entry === "number") {
        if (Number.isFinite(entry)) {
          result[safeKey] = entry;
          count += 1;
        }
      } else if (typeof entry === "string") {
        result[safeKey] = truncate(scrubInlineSecrets(entry), MAX_JSON_STRING_CHARS);
        count += 1;
      }
      continue;
    }

    if (ALLOWED_WEBHOOK_CONTAINER_KEYS.has(normalizedKey) && depth < MAX_JSON_DEPTH) {
      const nested = sanitizeWebhookBodyObject(entry, depth + 1);
      if (nested !== null) {
        result[safeKey] = nested;
        count += 1;
      }
    }
  }
  return count > 0 ? result : null;
}

function deriveWebhookEventType(
  safeHeaders: Readonly<Record<string, string>>,
  parsedBody: unknown,
): string | null {
  for (const headerName of EVENT_TYPE_HEADERS) {
    const value = safeHeaders[headerName]?.trim();
    if (value) {
      const action =
        parsedBody !== null &&
        typeof parsedBody === "object" &&
        !Array.isArray(parsedBody) &&
        typeof (parsedBody as Record<string, unknown>).action === "string"
          ? ((parsedBody as Record<string, unknown>).action as string).trim()
          : "";
      const combined = action ? `${value}.${action}` : value;
      return truncate(scrubInlineSecrets(combined), MAX_LABEL_CHARS);
    }
  }
  if (parsedBody !== null && typeof parsedBody === "object" && !Array.isArray(parsedBody)) {
    const record = parsedBody as Record<string, unknown>;
    const base =
      typeof record.event === "string"
        ? record.event.trim()
        : typeof record.type === "string"
          ? record.type.trim()
          : "";
    const action = typeof record.action === "string" ? record.action.trim() : "";
    const combined = base && action && base !== action ? `${base}.${action}` : base || action || "";
    if (combined !== "") return truncate(scrubInlineSecrets(combined), MAX_LABEL_CHARS);
  }
  return null;
}

function compactScalarValue(value: Schema.Json, maxStringChars: number): Schema.Json | undefined {
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return truncate(value, maxStringChars);
  return undefined;
}

function shrinkJsonValue(
  value: Schema.Json,
  maxStringChars: number,
  maxArray: number,
  depth = 0,
): Schema.Json {
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return truncate(value, maxStringChars);
  if (Array.isArray(value)) {
    return value
      .slice(0, maxArray)
      .map((item) => shrinkJsonValue(item, maxStringChars, maxArray, depth + 1));
  }
  const next: Record<string, Schema.Json> = {};
  const maxKeys = depth === 0 ? 20 : 8;
  let count = 0;
  for (const [key, entry] of Object.entries(value)) {
    if (count >= maxKeys) break;
    if (key === "url" && depth > 0 && maxStringChars < 80) continue;
    next[truncate(key, MAX_JSON_KEY_CHARS)] = shrinkJsonValue(
      entry,
      maxStringChars,
      maxArray,
      depth + 1,
    );
    count += 1;
  }
  return next;
}

function boundEventPayload(payload: Schema.Json, maxChars = MAX_EVENT_PAYLOAD_CHARS): Schema.Json {
  if (encodeJson(payload).length <= maxChars) return payload;

  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    const record = payload as Record<string, Schema.Json>;
    const compacted: Record<string, Schema.Json> = {
      ...(shrinkJsonValue(record, 64, 3) as Record<string, Schema.Json>),
      truncated: true,
    };
    if (encodeJson(compacted).length <= maxChars) return compacted;

    const minimal: Record<string, Schema.Json> = { truncated: true };
    for (const key of CORE_BOUNDED_PAYLOAD_KEYS) {
      if (!Object.hasOwn(record, key)) continue;
      const scalar = compactScalarValue(record[key]!, 80);
      if (scalar === undefined) continue;
      const candidate = { ...minimal, [key]: scalar };
      if (encodeJson(candidate).length <= maxChars) {
        minimal[key] = scalar;
      }
    }
    return encodeJson(minimal).length <= maxChars ? minimal : { truncated: true };
  }

  return { truncated: true };
}

function compactRemarkSnippet(body: string): string {
  const normalized = body.replaceAll(/\s+/g, " ").trim();
  return truncate(scrubInlineSecrets(normalized), MAX_SNIPPET_CHARS);
}

function normalizeReviewState(
  reviewState: string | null | undefined,
): "approved" | "changes_requested" | "commented" | null {
  if (reviewState === null || reviewState === undefined) return null;
  const lowered = reviewState.toLowerCase().replaceAll("-", "_");
  if (lowered === "approved") return "approved";
  if (lowered === "changes_requested") return "changes_requested";
  if (lowered === "commented") return "commented";
  return null;
}

function changeFingerprintPart(change: PullRequestWatchChange): string {
  switch (change.kind) {
    case "checks-failed": {
      const names = [...new Set(change.failed.map((check) => check.name))].toSorted();
      return `checks-failed:${names.join(",")}`;
    }
    case "checks-finished": {
      const names = [...new Set(change.failing.map((check) => check.name))].toSorted();
      return `checks-finished:${change.passed}:${names.join(",")}`;
    }
    case "checks-passed":
      return `checks-passed:${change.count}:${change.required ? "req" : "all"}`;
    case "checks-awaiting-approval": {
      const names = [...new Set(change.checks.map((check) => check.name))].toSorted();
      return `checks-approval:${names.join(",")}`;
    }
    case "remarks": {
      const ids = [
        ...new Set(
          change.remarks.map((remark) => `${remark.id}@${remark.editedAt ?? remark.createdAt}`),
        ),
      ].toSorted();
      return `remarks:${ids.join(",")}`;
    }
    case "no-checks":
      return "no-checks";
    case "conflicting":
      return "conflicting";
    case "needs-rebase":
      return "needs-rebase";
    case "merge-queue-removed":
      return `merge-queue-removed:${change.reason ?? "unknown"}`;
  }
}

function summarizeWatchChange(change: PullRequestWatchChange): Schema.Json {
  switch (change.kind) {
    case "checks-failed":
      return {
        kind: change.kind,
        failedCount: change.failed.length,
        failed: change.failed.slice(0, MAX_LISTED_CHECKS).map((check) => ({
          name: truncate(check.name, MAX_LABEL_CHARS),
          status: check.status,
          url: sanitizeSafeUrl(check.url),
        })),
      };
    case "checks-finished":
      return {
        kind: change.kind,
        passedCount: change.passed,
        failingCount: change.failing.length,
        failing: change.failing.slice(0, MAX_LISTED_CHECKS).map((check) => ({
          name: truncate(check.name, MAX_LABEL_CHARS),
          status: check.status,
          url: sanitizeSafeUrl(check.url),
        })),
      };
    case "checks-passed":
      return {
        kind: change.kind,
        count: change.count,
        required: change.required,
      };
    case "checks-awaiting-approval":
      return {
        kind: change.kind,
        checks: change.checks.slice(0, MAX_LISTED_CHECKS).map((check) => ({
          name: truncate(check.name, MAX_LABEL_CHARS),
          url: sanitizeSafeUrl(check.url),
        })),
      };
    case "remarks":
      return {
        kind: change.kind,
        count: change.remarks.length,
        remarks: change.remarks.slice(0, MAX_LISTED_REMARKS).map((remark) => ({
          id: truncate(remark.id, MAX_LABEL_CHARS),
          author:
            remark.author?.login === undefined || remark.author.login === null
              ? null
              : truncate(remark.author.login, MAX_LABEL_CHARS),
          path: remark.path === null ? null : truncate(remark.path, MAX_LABEL_CHARS),
          reviewState: normalizeReviewState(remark.reviewState) ?? remark.reviewState,
          snippet: compactRemarkSnippet(remark.body),
          url: sanitizeSafeUrl(remark.url),
        })),
      };
    case "no-checks":
      return { kind: change.kind, minutes: change.minutes };
    case "conflicting":
    case "needs-rebase":
      return { kind: change.kind };
    case "merge-queue-removed":
      return {
        kind: change.kind,
        reason: change.reason === null ? null : truncate(change.reason, MAX_LABEL_CHARS),
      };
  }
}

function watchChangesPriority(changes: ReadonlyArray<PullRequestWatchChange>): number {
  let priority = 45;
  for (const change of changes) {
    switch (change.kind) {
      case "checks-failed":
      case "checks-finished":
      case "conflicting":
      case "needs-rebase":
      case "merge-queue-removed":
        priority = Math.min(priority, 20);
        break;
      case "remarks": {
        const hasChangesRequested = change.remarks.some(
          (remark) => normalizeReviewState(remark.reviewState) === "changes_requested",
        );
        const hasApproved = change.remarks.some(
          (remark) => normalizeReviewState(remark.reviewState) === "approved",
        );
        priority = Math.min(priority, hasChangesRequested ? 20 : hasApproved ? 25 : 30);
        break;
      }
      case "checks-passed":
      case "checks-awaiting-approval":
        priority = Math.min(priority, 30);
        break;
      case "no-checks":
        priority = Math.min(priority, 45);
        break;
    }
  }
  return priority;
}

function isSnapshotMergeReady(snapshot: ThreadPullRequestSnapshot): boolean {
  return (
    snapshot.state === "open" &&
    !snapshot.isDraft &&
    snapshot.reviewDecision === "approved" &&
    snapshot.checksState === "passing" &&
    snapshot.mergeability === "mergeable" &&
    snapshot.rebaseRequired !== true
  );
}

export type DevOpsFailureSignalSource =
  | "github_check_run"
  | "github_workflow_run"
  | "pr_checks"
  | "training_job"
  | "ci_webhook";

export interface DevOpsFailureSignal {
  readonly projectId: ProjectId;
  readonly origin: "webhook" | "pr_watch";
  readonly source: DevOpsFailureSignalSource;
  readonly repository: string | null;
  readonly branch: string | null;
  readonly commitSha: string | null;
  readonly prNumber: number | null;
  readonly jobId: string | null;
  readonly failureName: string;
  readonly summary: string;
  readonly url: string | null;
  readonly occurredAt?: string | undefined;
}

export type DevOpsIntakeHandler = (
  signal: DevOpsFailureSignal,
) => Effect.Effect<{ readonly handled: boolean }>;

interface DevOpsIntakeRow {
  readonly intake_key: string;
  readonly project_id: string;
  readonly signal_json: string;
  readonly status: string;
  readonly created_at: string;
  readonly processed_at: string | null;
}

const GITHUB_FAILURE_CONCLUSIONS = new Set<string>([
  "failure",
  "timed_out",
  "action_required",
  "startup_failure",
]);
const GENERIC_FAILURE_STATUSES = new Set<string>([
  "failed",
  "failure",
  "error",
  "crashed",
  "oom",
  "timed_out",
  "startup_failure",
  "action_required",
]);
const TRAINING_JOB_HINT_PATTERN =
  /\b(train|training|eval|evaluation|finetune|fine-tune|gpu|checkpoint|model[_-]?train)\b/i;

function readObjectRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readCleanString(
  record: Record<string, unknown> | null,
  keys: ReadonlyArray<string>,
  maxChars: number,
): string | null {
  if (record === null) return null;
  for (const key of keys) {
    const raw = record[key];
    if (typeof raw === "string") {
      const cleaned = raw.replaceAll(/\s+/g, " ").trim();
      if (cleaned.length > 0) {
        return truncate(scrubInlineSecrets(cleaned), maxChars);
      }
    } else if (typeof raw === "number" && Number.isFinite(raw)) {
      return truncate(String(raw), maxChars);
    }
  }
  return null;
}

function readSafeUrlFromRecords(
  records: ReadonlyArray<Record<string, unknown> | null>,
): string | null {
  for (const record of records) {
    if (record === null) continue;
    for (const key of ["html_url", "details_url", "web_url", "target_url", "url"]) {
      const raw = record[key];
      if (typeof raw === "string") {
        const safe = sanitizeSafeUrl(raw);
        if (safe !== null) return safe;
      }
    }
  }
  return null;
}

function readCleanNumber(
  record: Record<string, unknown> | null,
  keys: ReadonlyArray<string>,
): number | null {
  if (record === null) return null;
  for (const key of keys) {
    const raw = record[key];
    if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) {
      return raw;
    }
  }
  return null;
}

function extractDevOpsFailureFromPullRequestWatch(
  input: PullRequestWatchTransitionInput,
): DevOpsFailureSignal | null {
  const failingChecks: Array<{ readonly name: string; readonly url: string | null }> = [];
  for (const change of input.changes) {
    if (change.kind === "checks-failed") {
      for (const check of change.failed) {
        failingChecks.push({ name: check.name, url: sanitizeSafeUrl(check.url) });
      }
    } else if (change.kind === "checks-finished" && change.failing.length > 0) {
      for (const check of change.failing) {
        failingChecks.push({ name: check.name, url: sanitizeSafeUrl(check.url) });
      }
    }
  }
  if (failingChecks.length === 0) return null;

  const uniqueNames = [
    ...new Set(failingChecks.map((check) => truncate(scrubInlineSecrets(check.name.trim()), 80))),
  ]
    .filter((name) => name.length > 0)
    .toSorted();
  if (uniqueNames.length === 0) return null;

  const primaryName = uniqueNames[0]!;
  const failureName =
    uniqueNames.length === 1
      ? truncate(primaryName, MAX_LABEL_CHARS)
      : truncate(`${primaryName} (+${uniqueNames.length - 1} checks)`, MAX_LABEL_CHARS);
  const firstCheckUrl = failingChecks.find((check) => check.url !== null)?.url ?? null;
  const listed = uniqueNames.slice(0, MAX_LISTED_CHECKS).join(", ");
  const prTitle = truncate(scrubInlineSecrets(input.detail.title), MAX_TITLE_CHARS);

  return {
    projectId: input.projectId,
    origin: "pr_watch",
    source: "pr_checks",
    repository: truncate(input.link.repository, MAX_LABEL_CHARS),
    branch: truncate(input.detail.headBranch, MAX_LABEL_CHARS),
    commitSha: input.nextWatch.headSha ?? input.detail.headSha ?? null,
    prNumber: input.link.number,
    jobId: null,
    failureName,
    summary: truncate(
      `PR #${input.link.number} (${prTitle}) failing checks: ${listed}`,
      MAX_ERROR_CHARS,
    ),
    url: firstCheckUrl ?? sanitizeSafeUrl(input.link.url),
  };
}

export function extractDevOpsFailureFromWebhook(
  input: WebhookDeliveryFeedInput,
): DevOpsFailureSignal | null {
  // Never auto-trigger remediation workflows from unauthenticated webhook deliveries.
  if (!input.signatureVerified) return null;

  const excludedHeaders = buildExcludedHeaderSet(
    input.signatureHeaderName,
    input.excludedHeaderNames,
  );
  const safeHeaders = sanitizeWebhookHeaders(input.request.headers, excludedHeaders);
  const parsedBody = parseWebhookBody(input.request);
  const body = readObjectRecord(parsedBody);
  if (body === null) return null;

  const eventType = deriveWebhookEventType(safeHeaders, parsedBody);
  const eventHeader = safeHeaders["x-github-event"]?.toLowerCase() ?? "";
  const repoObj = readObjectRecord(body.repository) ?? readObjectRecord(body.repo);
  const repository =
    readCleanString(repoObj, ["full_name", "name"], MAX_LABEL_CHARS) ??
    readCleanString(body, ["repository", "repo", "project"], MAX_LABEL_CHARS);
  const prObj = readObjectRecord(body.pull_request) ?? readObjectRecord(body.merge_request);
  const prNumber = readCleanNumber(prObj, ["number", "iid"]) ?? readCleanNumber(body, ["number"]);
  const action = readCleanString(body, ["action"], 32)?.toLowerCase() ?? null;

  const checkRun = readObjectRecord(body.check_run);
  if (checkRun !== null || eventHeader === "check_run") {
    const target = checkRun ?? body;
    if (action !== null && action !== "completed") return null;
    const conclusion = readCleanString(target, ["conclusion"], 32)?.toLowerCase() ?? null;
    if (conclusion === null || !GITHUB_FAILURE_CONCLUSIONS.has(conclusion)) return null;
    const suite = readObjectRecord(target.check_suite);
    const checkName =
      readCleanString(target, ["name", "title"], MAX_LABEL_CHARS) ??
      truncate(scrubInlineSecrets(input.taskTitle), MAX_LABEL_CHARS);
    const branch =
      readCleanString(suite, ["head_branch", "branch"], MAX_LABEL_CHARS) ??
      readCleanString(target, ["head_branch", "branch"], MAX_LABEL_CHARS) ??
      readCleanString(body, ["branch", "ref"], MAX_LABEL_CHARS);
    const commitSha =
      readCleanString(target, ["head_sha", "sha", "commit_sha"], 64) ??
      readCleanString(suite, ["head_sha", "sha"], 64) ??
      readCleanString(body, ["head_sha", "sha", "after"], 64);
    const jobId = readCleanString(target, ["id"], 64);
    const output = readObjectRecord(target.output);
    const detail =
      readCleanString(output, ["title", "summary"], MAX_ERROR_CHARS) ??
      `GitHub check_run '${checkName}' concluded with '${conclusion}'.`;
    return {
      projectId: input.projectId,
      origin: "webhook",
      source: "github_check_run",
      repository,
      branch,
      commitSha,
      prNumber,
      jobId,
      failureName: checkName,
      summary: truncate(detail, MAX_ERROR_CHARS),
      url: readSafeUrlFromRecords([target, suite, body]),
      occurredAt: input.receivedAt,
    };
  }

  const workflowRun =
    readObjectRecord(body.workflow_run) ??
    readObjectRecord(body.workflow_job) ??
    readObjectRecord(body.check_suite);
  if (
    workflowRun !== null ||
    eventHeader === "workflow_run" ||
    eventHeader === "workflow_job" ||
    eventHeader === "check_suite"
  ) {
    const target = workflowRun ?? body;
    if (action !== null && action !== "completed") return null;
    const conclusion = readCleanString(target, ["conclusion"], 32)?.toLowerCase() ?? null;
    if (conclusion === null || !GITHUB_FAILURE_CONCLUSIONS.has(conclusion)) return null;
    const runName =
      readCleanString(target, ["name", "workflow_name", "title"], MAX_LABEL_CHARS) ??
      truncate(scrubInlineSecrets(input.taskTitle), MAX_LABEL_CHARS);
    const branch =
      readCleanString(target, ["head_branch", "branch"], MAX_LABEL_CHARS) ??
      readCleanString(body, ["branch", "ref"], MAX_LABEL_CHARS);
    const commitSha =
      readCleanString(target, ["head_sha", "sha", "commit_sha"], 64) ??
      readCleanString(body, ["head_sha", "sha", "after"], 64);
    const jobId = readCleanString(target, ["id"], 64);
    return {
      projectId: input.projectId,
      origin: "webhook",
      source: "github_workflow_run",
      repository,
      branch,
      commitSha,
      prNumber,
      jobId,
      failureName: runName,
      summary: truncate(
        `GitHub ${eventHeader || "workflow"} '${runName}' concluded with '${conclusion}'.`,
        MAX_ERROR_CHARS,
      ),
      url: readSafeUrlFromRecords([target, body]),
      occurredAt: input.receivedAt,
    };
  }

  const nestedContainer =
    readObjectRecord(body.job) ??
    readObjectRecord(body.run) ??
    readObjectRecord(body.pipeline) ??
    readObjectRecord(body.build) ??
    readObjectRecord(body.alert) ??
    readObjectRecord(body.incident) ??
    readObjectRecord(body.object_attributes);
  const target = nestedContainer ?? body;
  const rawStatus =
    readCleanString(target, ["conclusion", "outcome", "result", "status", "state"], 32) ??
    readCleanString(body, ["conclusion", "outcome", "result", "status", "state"], 32);
  const explicitFalseSuccess =
    target.success === false || target.ok === false || body.success === false || body.ok === false;
  const isFailure =
    explicitFalseSuccess ||
    (rawStatus !== null && GENERIC_FAILURE_STATUSES.has(rawStatus.toLowerCase()));
  if (!isFailure) return null;

  const failureName =
    readCleanString(target, ["name", "title", "stage", "phase"], MAX_LABEL_CHARS) ??
    readCleanString(body, ["name", "title", "service"], MAX_LABEL_CHARS) ??
    truncate(scrubInlineSecrets(input.taskTitle), MAX_LABEL_CHARS);
  const trainingContext = [eventType ?? "", input.taskTitle, failureName, rawStatus ?? ""].join(
    " ",
  );
  const source: DevOpsFailureSignalSource = TRAINING_JOB_HINT_PATTERN.test(trainingContext)
    ? "training_job"
    : "ci_webhook";
  const branch =
    readCleanString(target, ["head_branch", "branch", "ref"], MAX_LABEL_CHARS) ??
    readCleanString(body, ["head_branch", "branch", "ref"], MAX_LABEL_CHARS);
  const commitSha =
    readCleanString(target, ["head_sha", "commit_sha", "sha"], 64) ??
    readCleanString(body, ["head_sha", "commit_sha", "sha", "after"], 64);
  const jobId =
    readCleanString(target, ["id", "job_id", "run_id"], 64) ??
    readCleanString(body, ["id", "job_id", "run_id"], 64);
  const reason =
    readCleanString(target, ["reason", "error", "message"], MAX_ERROR_CHARS) ??
    readCleanString(body, ["reason", "error", "message"], MAX_ERROR_CHARS);
  const summary = truncate(
    reason
      ? `${source === "training_job" ? "Training job" : "CI webhook"} '${failureName}' failed: ${reason}`
      : `${source === "training_job" ? "Training job" : "CI webhook"} '${failureName}' reported status '${rawStatus ?? "failed"}'.`,
    MAX_ERROR_CHARS,
  );

  return {
    projectId: input.projectId,
    origin: "webhook",
    source,
    repository,
    branch,
    commitSha,
    prNumber,
    jobId,
    failureName,
    summary,
    url: readSafeUrlFromRecords([target, body]),
    occurredAt: input.receivedAt,
  };
}

export class ProjectHubEventFeeders extends Context.Service<
  ProjectHubEventFeeders,
  {
    readonly setDevOpsIntakeHandler: (handler: DevOpsIntakeHandler | null) => Effect.Effect<void>;
    readonly drainPendingDevOpsIntake: (projectId?: ProjectId | undefined) => Effect.Effect<number>;
    /**
     * Durably records a webhook's DevOps failure signal without running remediation, so ingress
     * can persist it before acknowledging. `pending` means it still needs processing.
     */
    readonly persistWebhookDevOpsIntake: (
      input: WebhookDeliveryFeedInput,
    ) => Effect.Effect<"none" | "pending" | "processed" | "error">;
    readonly isEnabledFast: (projectId: ProjectId) => boolean;
    /** Reads persisted state, so a Hub disabled by another process (`export --handoff`) counts. */
    readonly isDisabledHubCoordinator: (threadId: ThreadId) => Effect.Effect<boolean>;
    readonly getCoordinatorHubDisableState: (
      threadId: ThreadId,
    ) => Effect.Effect<"enabled" | "disabled" | "handed_off">;
    readonly listPausedCoordinatorThreads: () => Effect.Effect<ReadonlyArray<ThreadId>>;
    readonly withCoordinatorLifecycleGuard: <A, E, R>(
      threadId: ThreadId,
      run: (state: "enabled" | "disabled" | "handed_off") => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly getCoordinatorLifecycleVersionSync: () => number;
    readonly coordinatorLifecycleChanges: Stream.Stream<void>;
    readonly onPullRequestWatchTransition: (
      input: PullRequestWatchTransitionInput,
    ) => Effect.Effect<FeedResult>;
    readonly onPullRequestEnded: (input: PullRequestEndedInput) => Effect.Effect<FeedResult>;
    readonly onThreadPullRequestsSynced: (
      input: ThreadPullRequestsSyncedInput,
    ) => Effect.Effect<ReadonlyArray<FeedResult>>;
    readonly onWebhookDelivery: (input: WebhookDeliveryFeedInput) => Effect.Effect<FeedResult>;
    readonly onScheduledTaskCompleted: (
      input: ScheduledTaskCompletedFeedInput,
    ) => Effect.Effect<FeedResult>;
  }
>()("t3/projectHub/ProjectHubEventFeeders") {}

const make = Effect.gen(function* () {
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const inboxService = yield* ProjectInboxService.ProjectInboxService;
  const dbOpt = yield* Effect.serviceOption(ProjectHubDb.ProjectHubDb);
  const sha256 = yield* makeSha256Hasher;

  const prLocks = new Map<string, KeyedMutexEntry>();
  const intakeMutex = Semaphore.makeUnsafe(1);
  let devOpsIntakeHandler: DevOpsIntakeHandler | null = null;

  if (Option.isSome(dbOpt)) {
    yield* dbOpt.value.sql`
      CREATE TABLE IF NOT EXISTS project_hub_devops_intake (
        intake_key TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        signal_json TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        processed_at TEXT
      )
    `.pipe(
      Effect.provideService(SqlClient.SafeIntegers, false),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("ProjectHubEventFeeders failed to initialize durable intake table", {
              cause: Cause.pretty(cause),
            }),
      ),
    );
  }

  const persistAndAdmitDevOpsSignal = Effect.fnUntraced(function* (
    intakeKey: string,
    signal: DevOpsFailureSignal,
  ): Effect.fn.Return<{ readonly ok: boolean }> {
    const now = yield* nowIso;
    let alreadyProcessed = false;
    if (Option.isSome(dbOpt)) {
      const db = dbOpt.value;
      const persisted = yield* Effect.gen(function* () {
        yield* db.sql`
          INSERT OR IGNORE INTO project_hub_devops_intake (
            intake_key,
            project_id,
            signal_json,
            status,
            created_at,
            processed_at
          ) VALUES (
            ${intakeKey},
            ${signal.projectId},
            ${encodeJson(signal)},
            'pending',
            ${now},
            NULL
          )
        `;
        const rows = yield* db.sql<{ readonly status: string }>`
          SELECT status FROM project_hub_devops_intake
          WHERE intake_key = ${intakeKey}
          LIMIT 1
        `;
        return { ok: true as const, status: rows[0]?.status ?? "pending" };
      }).pipe(
        Effect.provideService(SqlClient.SafeIntegers, false),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("ProjectHubEventFeeders failed to persist DevOps intake row", {
                projectId: signal.projectId,
                intakeKey,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as({ ok: false as const, status: "error" })),
        ),
      );
      if (!persisted.ok) {
        return { ok: false };
      }
      alreadyProcessed = persisted.status === "processed";
    }

    if (alreadyProcessed || devOpsIntakeHandler === null) {
      return { ok: true };
    }

    const handler = devOpsIntakeHandler;
    const outcome = yield* handler(signal).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("ProjectHubEventFeeders DevOps intake handler failed", {
              projectId: signal.projectId,
              intakeKey,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as({ handled: false })),
      ),
    );
    if (!outcome.handled) {
      return { ok: false };
    }

    if (Option.isSome(dbOpt)) {
      const completedAt = yield* nowIso;
      yield* dbOpt.value.sql`
        UPDATE project_hub_devops_intake
        SET status = 'processed', processed_at = ${completedAt}
        WHERE intake_key = ${intakeKey}
      `.pipe(Effect.provideService(SqlClient.SafeIntegers, false), Effect.ignore);
    }
    return { ok: true };
  });

  const drainPendingDevOpsIntake: ProjectHubEventFeeders["Service"]["drainPendingDevOpsIntake"] =
    Effect.fn("ProjectHubEventFeeders.drainPendingDevOpsIntake")(function* (projectId) {
      if (Option.isNone(dbOpt) || devOpsIntakeHandler === null) {
        return 0;
      }
      const db = dbOpt.value;
      const handler = devOpsIntakeHandler;
      return yield* intakeMutex.withPermits(1)(
        Effect.gen(function* () {
          const rows = yield* (
            projectId !== undefined
              ? db.sql<DevOpsIntakeRow>`
                SELECT * FROM project_hub_devops_intake
                WHERE status = 'pending' AND project_id = ${projectId}
                ORDER BY created_at ASC
              `
              : db.sql<DevOpsIntakeRow>`
                SELECT * FROM project_hub_devops_intake
                WHERE status = 'pending'
                ORDER BY created_at ASC
              `
          ).pipe(
            Effect.provideService(SqlClient.SafeIntegers, false),
            Effect.orElseSucceed(() => [] as ReadonlyArray<DevOpsIntakeRow>),
          );

          let drained = 0;
          for (const row of rows) {
            const parsedSignal = yield* Effect.try({
              try: () => decodeJson<DevOpsFailureSignal>(row.signal_json),
              catch: () => "invalid-intake-json" as const,
            }).pipe(Effect.option);
            if (Option.isNone(parsedSignal)) {
              const badAt = yield* nowIso;
              yield* db.sql`
                UPDATE project_hub_devops_intake
                SET status = 'processed', processed_at = ${badAt}
                WHERE intake_key = ${row.intake_key}
              `.pipe(Effect.provideService(SqlClient.SafeIntegers, false), Effect.ignore);
              continue;
            }
            const signal = parsedSignal.value;
            const outcome = yield* handler(signal).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Effect.succeed({ handled: false }),
              ),
            );
            if (outcome.handled) {
              const completedAt = yield* nowIso;
              yield* db.sql`
                UPDATE project_hub_devops_intake
                SET status = 'processed', processed_at = ${completedAt}
                WHERE intake_key = ${row.intake_key}
              `.pipe(Effect.provideService(SqlClient.SafeIntegers, false), Effect.ignore);
              drained += 1;
            }
          }
          return drained;
        }),
      );
    });

  const setDevOpsIntakeHandler: ProjectHubEventFeeders["Service"]["setDevOpsIntakeHandler"] = (
    handler,
  ) =>
    Effect.sync(() => {
      devOpsIntakeHandler = handler;
    });

  const withPrLock = <A>(
    projectId: ProjectId,
    prKey: string,
    effect: Effect.Effect<A>,
  ): Effect.Effect<A> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const key = `${projectId}\u0000${prKey}`;
        let entry = prLocks.get(key);
        if (entry === undefined) {
          entry = { semaphore: Semaphore.makeUnsafe(1), waiters: 0 };
          prLocks.set(key, entry);
        }
        entry.waiters += 1;
        return { key, entry };
      }),
      ({ entry }) => entry.semaphore.withPermits(1)(effect),
      ({ key, entry }) =>
        Effect.sync(() => {
          entry.waiters -= 1;
          if (entry.waiters <= 0 && prLocks.get(key) === entry) {
            prLocks.delete(key);
          }
        }),
    );

  const trackPrefix = (prKey: string, track: PullRequestTrack): string => `pr:${prKey}:${track}:`;

  // Internal helper covered by the enclosing feeder operation's span.
  const recordIntermediateTrackState = Effect.fnUntraced(function* (
    projectId: ProjectId,
    prKey: string,
    track: PullRequestTrack,
    state: string,
  ): Effect.fn.Return<void> {
    yield* inboxService
      .recordTrackState({
        projectId,
        kind: "pr_status_changed",
        sourceType: "system",
        sourceId: prKey,
        trackPrefix: trackPrefix(prKey, track),
        stateSignature: state,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("ProjectHub event feeder failed to persist PR state cursor", {
                projectId,
                prKey,
                track,
                cause: Cause.pretty(cause),
              }),
        ),
      );
  });

  const isEnabledFast: ProjectHubEventFeeders["Service"]["isEnabledFast"] = (projectId) => {
    try {
      return configService.isEnabledSync(projectId);
    } catch {
      return false;
    }
  };

  const isDisabledHubCoordinator: ProjectHubEventFeeders["Service"]["isDisabledHubCoordinator"] = (
    threadId,
  ) =>
    configService.isDisabledHubCoordinator(threadId).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("ProjectHub could not read Coordinator Hub state", {
          threadId,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );

  const getCoordinatorHubDisableState: ProjectHubEventFeeders["Service"]["getCoordinatorHubDisableState"] =
    (threadId) =>
      configService.getCoordinatorHubDisableState(threadId).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("ProjectHub could not read Coordinator Hub disable state", {
            threadId,
            cause,
          }).pipe(Effect.as("enabled" as const)),
        ),
      );

  const listPausedCoordinatorThreads: ProjectHubEventFeeders["Service"]["listPausedCoordinatorThreads"] =
    () =>
      configService.listPausedCoordinatorThreads().pipe(
        Effect.catch((cause) =>
          Effect.logWarning("ProjectHub could not list paused Coordinator threads", {
            cause,
          }).pipe(Effect.as<ReadonlyArray<ThreadId>>([])),
        ),
      );

  const withCoordinatorLifecycleGuard: ProjectHubEventFeeders["Service"]["withCoordinatorLifecycleGuard"] =
    <A, E, R>(
      threadId: ThreadId,
      run: (state: "enabled" | "disabled" | "handed_off") => Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> =>
      configService
        .withCoordinatorLifecycleGuard(threadId, (state) => Effect.exit(run(state)))
        .pipe(
          Effect.catchTags({
            ProjectHubStorageError: (cause) =>
              Effect.logWarning("ProjectHub could not guard Coordinator lifecycle dispatch", {
                threadId,
                cause,
              }).pipe(Effect.andThen(Effect.exit(run("enabled")))),
          }),
          Effect.flatten,
        );

  const getCoordinatorLifecycleVersionSync: ProjectHubEventFeeders["Service"]["getCoordinatorLifecycleVersionSync"] =
    () => configService.getLifecycleVersionSync();

  const coordinatorLifecycleChanges: ProjectHubEventFeeders["Service"]["coordinatorLifecycleChanges"] =
    Stream.suspend(() => configService.changes).pipe(
      Stream.filter((signal) => signal.area === "config"),
      Stream.map(() => undefined),
    );

  const isHubEnabled = (projectId: ProjectId): Effect.Effect<boolean> =>
    Effect.sync(() => configService.isEnabledSync(projectId)).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("ProjectHub event feeder failed to check enabled state", {
              projectId,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as(false)),
      ),
    );

  // Internal helper covered by the enclosing feeder operation's span.
  const enqueueGuarded = Effect.fnUntraced(function* (input: {
    readonly projectId: ProjectId;
    readonly kind: "pr_status_changed" | "webhook_received" | "timer_fired";
    readonly sourceType: "system" | "webhook" | "timer";
    readonly sourceId: string;
    readonly dedupeKey: string;
    readonly priority: number;
    readonly payload: Schema.Json;
  }): Effect.fn.Return<FeedResult> {
    const boundedPayload = boundEventPayload(input.payload, MAX_EVENT_PAYLOAD_CHARS);
    const inserted = yield* inboxService
      .enqueueIfUnseen({ ...input, payload: boundedPayload })
      .pipe(
        Effect.map((event) => ({ ok: true as const, event })),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("ProjectHub event feeder failed to enqueue inbox event", {
                projectId: input.projectId,
                kind: input.kind,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as({ ok: false as const })),
        ),
      );
    if (!inserted.ok) {
      return { enqueued: false, reason: "error", dedupeKey: input.dedupeKey };
    }
    return inserted.event === null
      ? { enqueued: false, reason: "deduplicated", dedupeKey: input.dedupeKey }
      : { enqueued: true, reason: "enqueued", dedupeKey: input.dedupeKey };
  });

  // Internal helper covered by the enclosing feeder operation's span.
  const enqueueTrackTransition = Effect.fnUntraced(function* (input: {
    readonly projectId: ProjectId;
    readonly prKey: string;
    readonly track: PullRequestTrack;
    readonly stateSignature: string;
    readonly priority: number;
    readonly payload: Schema.Json;
  }): Effect.fn.Return<FeedResult> {
    const boundedPayload = boundEventPayload(input.payload, MAX_EVENT_PAYLOAD_CHARS);
    const outcome = yield* inboxService
      .enqueueTrackTransitionIfChanged({
        projectId: input.projectId,
        kind: "pr_status_changed",
        sourceType: "system",
        sourceId: input.prKey,
        trackPrefix: trackPrefix(input.prKey, input.track),
        stateSignature: input.stateSignature,
        priority: input.priority,
        payload: boundedPayload,
      })
      .pipe(
        Effect.map((result) => ({ ok: true as const, ...result })),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("ProjectHub event feeder failed to enqueue PR transition", {
                projectId: input.projectId,
                prKey: input.prKey,
                track: input.track,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as({ ok: false as const })),
        ),
      );
    if (!outcome.ok) {
      return { enqueued: false, reason: "error" };
    }
    return outcome.event === null
      ? { enqueued: false, reason: "deduplicated", dedupeKey: outcome.dedupeKey }
      : { enqueued: true, reason: "enqueued", dedupeKey: outcome.dedupeKey };
  });

  const guardFeeder = <A>(
    operation: string,
    projectId: ProjectId,
    fallback: A,
    effect: Effect.Effect<A>,
  ): Effect.Effect<A> =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("ProjectHub event feeder aborted unexpectedly", {
              operation,
              projectId,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as(fallback)),
      ),
    );

  const onPullRequestWatchTransition: ProjectHubEventFeeders["Service"]["onPullRequestWatchTransition"] =
    Effect.fn("ProjectHubEventFeeders.onPullRequestWatchTransition")(function* (input) {
      return yield* guardFeeder(
        "onPullRequestWatchTransition",
        input.projectId,
        { enqueued: false, reason: "error" } satisfies FeedResult,
        Effect.gen(function* () {
          if (input.changes.length === 0) {
            return { enqueued: false, reason: "ignored" as const };
          }
          if (!(yield* isHubEnabled(input.projectId))) {
            return { enqueued: false, reason: "not_enabled" as const };
          }
          const prKey = threadPullRequestKeyOf(input.link);
          const headSha = input.nextWatch.headSha ?? input.detail.headSha ?? "unknown";
          const fingerprintSource = input.changes.map(changeFingerprintPart).toSorted().join("|");
          const fingerprintHash = (yield* sha256(fingerprintSource)).slice(0, 16);
          const stateSignature = `${headSha.slice(0, 12)}:${fingerprintHash}`;

          const reviewStates = input.changes.flatMap((change) =>
            change.kind === "remarks"
              ? change.remarks
                  .map((remark) => normalizeReviewState(remark.reviewState))
                  .filter((state): state is NonNullable<typeof state> => state !== null)
              : [],
          );

          return yield* withPrLock(
            input.projectId,
            prKey,
            Effect.gen(function* () {
              if (input.detail.state === "open") {
                yield* recordIntermediateTrackState(input.projectId, prKey, "ended", "open");
              }
              const failureSignal = extractDevOpsFailureFromPullRequestWatch(input);
              if (failureSignal !== null) {
                const admitted = yield* persistAndAdmitDevOpsSignal(
                  `pr_watch:${input.projectId}:${prKey}:${stateSignature}`,
                  failureSignal,
                );
                if (!admitted.ok) {
                  return { enqueued: false, reason: "error" as const };
                }
              }
              const result = yield* enqueueTrackTransition({
                projectId: input.projectId,
                prKey,
                track: "watch",
                stateSignature,
                priority: watchChangesPriority(input.changes),
                payload: {
                  prKey: truncate(prKey, MAX_LABEL_CHARS),
                  number: input.link.number,
                  repository: truncate(input.link.repository, MAX_LABEL_CHARS),
                  url: sanitizeSafeUrl(input.link.url),
                  title: truncate(scrubInlineSecrets(input.detail.title), MAX_TITLE_CHARS),
                  state: input.detail.state,
                  headBranch: truncate(input.detail.headBranch, MAX_LABEL_CHARS),
                  baseBranch: truncate(input.detail.baseBranch, MAX_LABEL_CHARS),
                  headSha: input.nextWatch.headSha ?? input.detail.headSha ?? null,
                  isDraft: input.detail.isDraft,
                  mergeability: input.detail.mergeability,
                  rebaseRequired: input.detail.rebaseRequired ?? false,
                  threadId: input.threadId,
                  reviewSignals: [...new Set(reviewStates)],
                  changes: input.changes.map(summarizeWatchChange),
                },
              });
              return result;
            }),
          );
        }),
      );
    });

  const onPullRequestEnded: ProjectHubEventFeeders["Service"]["onPullRequestEnded"] = Effect.fn(
    "ProjectHubEventFeeders.onPullRequestEnded",
  )(function* (input) {
    return yield* guardFeeder(
      "onPullRequestEnded",
      input.projectId,
      { enqueued: false, reason: "error" } satisfies FeedResult,
      Effect.gen(function* () {
        if (input.detail.state !== "merged" && input.detail.state !== "closed") {
          return { enqueued: false, reason: "ignored" as const };
        }
        if (!(yield* isHubEnabled(input.projectId))) {
          return { enqueued: false, reason: "not_enabled" as const };
        }
        const prKey = threadPullRequestKeyOf(input.link);
        return yield* withPrLock(
          input.projectId,
          prKey,
          enqueueTrackTransition({
            projectId: input.projectId,
            prKey,
            track: "ended",
            stateSignature: input.detail.state,
            priority: input.detail.state === "merged" ? 25 : 35,
            payload: {
              prKey: truncate(prKey, MAX_LABEL_CHARS),
              number: input.link.number,
              repository: truncate(input.link.repository, MAX_LABEL_CHARS),
              url: sanitizeSafeUrl(input.link.url),
              ...(input.detail.title === undefined
                ? {}
                : { title: truncate(scrubInlineSecrets(input.detail.title), MAX_TITLE_CHARS) }),
              state: input.detail.state,
              baseBranch: truncate(input.detail.baseBranch, MAX_LABEL_CHARS),
              mergeCommitSha: input.detail.mergeCommitSha ?? null,
              mergedBy:
                input.detail.mergedBy?.login === undefined || input.detail.mergedBy.login === null
                  ? null
                  : truncate(input.detail.mergedBy.login, MAX_LABEL_CHARS),
              threadId: input.threadId,
            },
          }),
        );
      }),
    );
  });

  const onThreadPullRequestsSynced: ProjectHubEventFeeders["Service"]["onThreadPullRequestsSynced"] =
    Effect.fn("ProjectHubEventFeeders.onThreadPullRequestsSynced")(function* (input) {
      return yield* guardFeeder(
        "onThreadPullRequestsSynced",
        input.projectId,
        [] as ReadonlyArray<FeedResult>,
        Effect.gen(function* () {
          const visible = visibleThreadPullRequests(input.pullRequests);
          if (visible.length === 0) return [];
          if (!(yield* isHubEnabled(input.projectId))) {
            return [{ enqueued: false, reason: "not_enabled" as const }];
          }
          const results: Array<FeedResult> = [];
          for (const link of visible) {
            const snapshot = link.snapshot;
            if (snapshot === null) continue;
            if (snapshot.state === "merged" || snapshot.state === "closed") {
              results.push(
                yield* onPullRequestEnded({
                  projectId: input.projectId,
                  threadId: input.threadId,
                  link,
                  detail: {
                    state: snapshot.state,
                    baseBranch: snapshot.baseBranch,
                    title: snapshot.title,
                  },
                }),
              );
              continue;
            }
            const prKey = threadPullRequestKeyOf(link);
            const openResult = yield* withPrLock(
              input.projectId,
              prKey,
              Effect.gen(function* () {
                // Persist re-open so a subsequent close enqueues even after restart/cache eviction.
                yield* recordIntermediateTrackState(input.projectId, prKey, "ended", "open");

                const mergeReady = isSnapshotMergeReady(snapshot);
                if (link.watch !== undefined) {
                  const reviewState = `${snapshot.reviewDecision ?? "none"}:mergeReady:${mergeReady ? "1" : "0"}`;
                  // Watched PRs already emit checks/conflicts/remarks via PullRequestWatchReactor;
                  // only supplement review approval / changes-requested / merge-ready snapshot transitions.
                  if (
                    !mergeReady &&
                    snapshot.reviewDecision !== "approved" &&
                    snapshot.reviewDecision !== "changes-requested"
                  ) {
                    yield* recordIntermediateTrackState(
                      input.projectId,
                      prKey,
                      "review",
                      reviewState,
                    );
                    return null;
                  }
                  return yield* enqueueTrackTransition({
                    projectId: input.projectId,
                    prKey,
                    track: "review",
                    stateSignature: reviewState,
                    priority: snapshot.reviewDecision === "changes-requested" ? 20 : 25,
                    payload: {
                      prKey: truncate(prKey, MAX_LABEL_CHARS),
                      number: link.number,
                      repository: truncate(link.repository, MAX_LABEL_CHARS),
                      url: sanitizeSafeUrl(link.url),
                      title: truncate(scrubInlineSecrets(snapshot.title), MAX_TITLE_CHARS),
                      state: snapshot.state,
                      headBranch: truncate(snapshot.headBranch, MAX_LABEL_CHARS),
                      baseBranch: truncate(snapshot.baseBranch, MAX_LABEL_CHARS),
                      isDraft: snapshot.isDraft,
                      reviewDecision: snapshot.reviewDecision ?? null,
                      checksState: snapshot.checksState ?? null,
                      mergeability: snapshot.mergeability ?? "unknown",
                      rebaseRequired: snapshot.rebaseRequired ?? false,
                      mergeReady,
                      threadId: input.threadId,
                    },
                  });
                }
                const snapshotState = `${snapshot.reviewDecision ?? "none"}:${snapshot.checksState ?? "none"}:${snapshot.mergeability ?? "unknown"}:${snapshot.rebaseRequired ? "1" : "0"}:${snapshot.isDraft ? "1" : "0"}`;
                const hasActionableSignal =
                  mergeReady ||
                  snapshot.reviewDecision === "approved" ||
                  snapshot.reviewDecision === "changes-requested" ||
                  snapshot.checksState === "passing" ||
                  snapshot.checksState === "failing" ||
                  snapshot.mergeability === "conflicting" ||
                  snapshot.rebaseRequired === true;
                if (!hasActionableSignal) {
                  yield* recordIntermediateTrackState(
                    input.projectId,
                    prKey,
                    "snapshot",
                    snapshotState,
                  );
                  return null;
                }
                const priority =
                  snapshot.checksState === "failing" ||
                  snapshot.reviewDecision === "changes-requested" ||
                  snapshot.mergeability === "conflicting" ||
                  snapshot.rebaseRequired === true
                    ? 20
                    : mergeReady || snapshot.reviewDecision === "approved"
                      ? 25
                      : 30;
                return yield* enqueueTrackTransition({
                  projectId: input.projectId,
                  prKey,
                  track: "snapshot",
                  stateSignature: snapshotState,
                  priority,
                  payload: {
                    prKey: truncate(prKey, MAX_LABEL_CHARS),
                    number: link.number,
                    repository: truncate(link.repository, MAX_LABEL_CHARS),
                    url: sanitizeSafeUrl(link.url),
                    title: truncate(scrubInlineSecrets(snapshot.title), MAX_TITLE_CHARS),
                    state: snapshot.state,
                    headBranch: truncate(snapshot.headBranch, MAX_LABEL_CHARS),
                    baseBranch: truncate(snapshot.baseBranch, MAX_LABEL_CHARS),
                    isDraft: snapshot.isDraft,
                    reviewDecision: snapshot.reviewDecision ?? null,
                    checksState: snapshot.checksState ?? null,
                    mergeability: snapshot.mergeability ?? "unknown",
                    rebaseRequired: snapshot.rebaseRequired ?? false,
                    mergeReady,
                    threadId: input.threadId,
                  },
                });
              }),
            );
            if (openResult !== null) results.push(openResult);
          }
          return results;
        }),
      );
    });

  const webhookIntakeKey = (projectId: ProjectId, dedupeKey: string): string =>
    `webhook:${projectId}:${dedupeKey}`;

  const resolveWebhookDedupeKey = Effect.fnUntraced(function* (
    input: WebhookDeliveryFeedInput,
    excludedHeaders: ReturnType<typeof buildExcludedHeaderSet>,
  ) {
    const overrideKey = input.dedupeKeyOverride?.trim();
    if (overrideKey !== undefined && overrideKey !== "") return overrideKey;
    return yield* deriveWebhookDedupeKeyWithHasher(
      {
        taskId: input.taskId,
        deliveryId: input.deliveryId,
        ...(input.relayDeliveryId === undefined ? {} : { relayDeliveryId: input.relayDeliveryId }),
        ...(input.signatureHeaderName === undefined
          ? {}
          : { signatureHeaderName: input.signatureHeaderName }),
        ...(input.excludedHeaderNames === undefined
          ? {}
          : { excludedHeaderNames: input.excludedHeaderNames }),
        headers: input.request.headers,
      },
      excludedHeaders,
      sha256,
    );
  });

  const persistWebhookDevOpsIntake: ProjectHubEventFeeders["Service"]["persistWebhookDevOpsIntake"] =
    Effect.fn("ProjectHubEventFeeders.persistWebhookDevOpsIntake")(function* (input) {
      if (Option.isNone(dbOpt) || !(yield* isHubEnabled(input.projectId))) return "none" as const;
      const signal = extractDevOpsFailureFromWebhook(input);
      if (signal === null) return "none" as const;
      const db = dbOpt.value;
      const excludedHeaders = buildExcludedHeaderSet(
        input.signatureHeaderName,
        input.excludedHeaderNames,
      );
      const intakeKey = webhookIntakeKey(
        input.projectId,
        yield* resolveWebhookDedupeKey(input, excludedHeaders),
      );
      const now = yield* nowIso;
      return yield* Effect.gen(function* () {
        yield* db.sql`
          INSERT OR IGNORE INTO project_hub_devops_intake (
            intake_key,
            project_id,
            signal_json,
            status,
            created_at,
            processed_at
          ) VALUES (
            ${intakeKey},
            ${signal.projectId},
            ${encodeJson(signal)},
            'pending',
            ${now},
            NULL
          )
        `;
        const rows = yield* db.sql<{ readonly status: string }>`
          SELECT status FROM project_hub_devops_intake WHERE intake_key = ${intakeKey} LIMIT 1
        `;
        return rows[0]?.status === "processed" ? ("processed" as const) : ("pending" as const);
      }).pipe(
        Effect.provideService(SqlClient.SafeIntegers, false),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("ProjectHubEventFeeders failed to persist webhook DevOps intake", {
                projectId: input.projectId,
                intakeKey,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as("error" as const)),
        ),
      );
    });

  const onWebhookDelivery: ProjectHubEventFeeders["Service"]["onWebhookDelivery"] = Effect.fn(
    "ProjectHubEventFeeders.onWebhookDelivery",
  )(function* (input) {
    return yield* guardFeeder(
      "onWebhookDelivery",
      input.projectId,
      { enqueued: false, reason: "error" } satisfies FeedResult,
      Effect.gen(function* () {
        if (!(yield* isHubEnabled(input.projectId))) {
          return { enqueued: false, reason: "not_enabled" as const };
        }
        const excludedHeaders = buildExcludedHeaderSet(
          input.signatureHeaderName,
          input.excludedHeaderNames,
        );
        const dedupeKey = yield* resolveWebhookDedupeKey(input, excludedHeaders);
        const safeHeaders = sanitizeWebhookHeaders(input.request.headers, excludedHeaders);
        const safePath = sanitizeWebhookPath(input.request.path);
        const parsedBody = parseWebhookBody(input.request);
        const eventType = deriveWebhookEventType(safeHeaders, parsedBody);
        const bodySummary = sanitizeWebhookBodyObject(parsedBody, 0);
        const bodyBytes = new TextEncoder().encode(input.request.bodyText).byteLength;
        const source = input.source ?? (input.relayDeliveryId === undefined ? "direct" : "relay");

        // Persist and admit DevOps failure signals BEFORE marking the webhook delivery as deduplicated.
        const failureSignal = extractDevOpsFailureFromWebhook(input);
        if (failureSignal !== null) {
          const admitted = yield* persistAndAdmitDevOpsSignal(
            webhookIntakeKey(input.projectId, dedupeKey),
            failureSignal,
          );
          if (!admitted.ok) {
            return { enqueued: false, reason: "error" as const, dedupeKey };
          }
        }

        const result = yield* enqueueGuarded({
          projectId: input.projectId,
          kind: "webhook_received",
          sourceType: "webhook",
          sourceId: input.deliveryId,
          dedupeKey,
          priority: 25,
          payload: {
            taskId: input.taskId,
            taskTitle: truncate(scrubInlineSecrets(input.taskTitle), MAX_TITLE_CHARS),
            deliveryId: truncate(input.deliveryId, MAX_LABEL_CHARS),
            source,
            receivedAt: input.receivedAt,
            signatureVerified: input.signatureVerified,
            method: sanitizeWebhookMethod(input.request.method),
            path: safePath,
            ...(eventType === null ? {} : { eventType }),
            headers: safeHeaders,
            bodyBytes,
            ...(bodySummary === null ? {} : { body: bodySummary }),
          },
        });
        return result;
      }),
    );
  });

  const onScheduledTaskCompleted: ProjectHubEventFeeders["Service"]["onScheduledTaskCompleted"] =
    Effect.fn("ProjectHubEventFeeders.onScheduledTaskCompleted")(function* (input) {
      return yield* guardFeeder(
        "onScheduledTaskCompleted",
        input.projectId,
        { enqueued: false, reason: "error" } satisfies FeedResult,
        Effect.gen(function* () {
          if (!(yield* isHubEnabled(input.projectId))) {
            return { enqueued: false, reason: "not_enabled" as const };
          }
          const dedupeKey = `scheduled-task:${input.taskId}:${input.startedAt}:${input.status}`;
          return yield* enqueueGuarded({
            projectId: input.projectId,
            kind: "timer_fired",
            sourceType: "timer",
            sourceId: input.taskId,
            dedupeKey,
            priority: input.status === "failed" ? 20 : 40,
            payload: {
              origin: "scheduled_task",
              taskId: input.taskId,
              taskTitle: truncate(scrubInlineSecrets(input.taskTitle), MAX_TITLE_CHARS),
              trigger: input.trigger,
              startedAt: input.startedAt,
              status: input.status,
              threadId: input.threadId,
              runId: input.runId ?? null,
              error: input.error
                ? truncate(scrubInlineSecrets(input.error), MAX_ERROR_CHARS)
                : null,
            },
          });
        }),
      );
    });

  return ProjectHubEventFeeders.of({
    setDevOpsIntakeHandler,
    drainPendingDevOpsIntake,
    persistWebhookDevOpsIntake,
    isEnabledFast,
    isDisabledHubCoordinator,
    getCoordinatorHubDisableState,
    listPausedCoordinatorThreads,
    withCoordinatorLifecycleGuard,
    getCoordinatorLifecycleVersionSync,
    coordinatorLifecycleChanges,
    onPullRequestWatchTransition,
    onPullRequestEnded,
    onThreadPullRequestsSynced,
    onWebhookDelivery,
    onScheduledTaskCompleted,
  });
});

export const layer = Layer.effect(ProjectHubEventFeeders, make);
