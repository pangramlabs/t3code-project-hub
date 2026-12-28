import {
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthRelayConfigureScope,
  EnvironmentAuthorizationError,
  authScopeRequiredResponse,
} from "@t3tools/contracts/auth";
import {
  CommandId,
  MessageId,
  type AuthSessionId,
  type ProjectId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2CreationSource } from "@t3tools/contracts/orchestrationV2";
import {
  PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID,
  PROJECT_HUB_MAINTAINER_REVIEW_REJECT_OPTION_ID,
  PROJECT_HUB_VOICE_MAX_PROPOSAL_SUMMARY_CHARS,
  PROJECT_HUB_VOICE_PROPOSAL_TTL_MS,
  isProjectHubMaintainerReviewOutboxMessage,
  isProjectHubMaintainerReviewOutboxMessageId,
  type ProjectHubVoiceActionProposal,
  type ProjectHubVoiceConfirmAction,
  type ProjectHubVoiceConfirmInput,
  type ProjectHubVoiceConfirmOutput,
  type ProjectHubVoiceHubRef,
  type ProjectHubVoiceProposalClearReason,
  type ProjectHubVoiceVisibilityState,
  type ProjectOutboxAnswerActor,
  type ProjectOutboxMessage,
} from "@t3tools/contracts/projectHub";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { isProviderSignOutPrompt } from "../../orchestration-v2/CommandPolicy.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as OrchestrationCommandReceipts from "../../persistence/OrchestrationCommandReceipts.ts";
import * as ProjectHubConfigService from "../ProjectHubConfigService.ts";
import {
  ProjectHubConflictError,
  ProjectHubNotEnabledError,
  ProjectHubNotFoundError,
  ProjectHubStorageError,
  ProjectHubValidationError,
  type ProjectHubDomainError,
} from "../ProjectHubErrors.ts";
import * as ProjectOutboxService from "../ProjectOutboxService.ts";
import { encodeJson, isoFromEpochMs, makeSha256Hasher, nowEpochMs } from "../projectHubUtils.ts";
import type { VoiceCallActorSession } from "./CallService.ts";
import { extractStableClauses, sanitizeSpokenText } from "./ServerSpeechEngine.ts";

const OWNER_SESSION_SUBJECTS = new Set<string>([
  "desktop-bootstrap",
  "browser",
  "administrative-bootstrap",
  "reusable-dev-token",
  "cli-issued-session",
]);

const TERMINAL_RUN_STATUSES = new Set<string>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

const MAX_SPOKEN_PROPOSAL_TEXT_CHARS = 2_000;

export type ScopedActionProposalEvent = {
  readonly callId: string;
  readonly epoch: number;
  readonly event:
    | { readonly type: "action.proposed"; readonly proposal: ProjectHubVoiceActionProposal }
    | {
        readonly type: "action.cleared";
        readonly proposalId: string;
        readonly reason: ProjectHubVoiceProposalClearReason;
        readonly receipt?: ProjectHubVoiceConfirmOutput;
      };
};

export interface ConfirmedCoordinatorRunEvent {
  readonly callId: string;
  readonly epoch: number;
  readonly proposalId: string;
  readonly target: ProjectHubVoiceHubRef;
  readonly status: "queued" | "started";
  readonly deliveryId: string | null;
  readonly runId: RunId;
  readonly trigger?: "policy" | undefined;
  readonly afterSequence: number | null;
}

export interface ConfirmedRunReplyEvent {
  readonly kind: "delta" | "final" | "terminal";
  readonly messageId?: string | undefined;
  readonly text?: string | undefined;
  readonly runStatus?: string | undefined;
}

export type VoiceConfirmedRunFollower = (input: {
  readonly target: ProjectHubVoiceHubRef;
  readonly runId: RunId;
  readonly initialStatus: "queued" | "started";
  readonly afterSequence: number | null;
}) => Stream.Stream<ConfirmedRunReplyEvent, unknown>;

export interface ScopedActionGateStats {
  readonly totalRecords: number;
  readonly activeSlots: number;
}

export interface ScopedActionGateOptions {
  readonly proposalTtlMs?: number | undefined;
  readonly runFollower?: VoiceConfirmedRunFollower | undefined;
}

export class ScopedActionGate extends Context.Service<
  ScopedActionGate,
  {
    readonly stageProposal: (input: {
      readonly session: VoiceCallActorSession;
      readonly callId: string;
      readonly epoch: number;
      readonly deviceId: string;
      readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
      readonly utteranceId: string;
      readonly target: ProjectHubVoiceHubRef;
      readonly action: ProjectHubVoiceConfirmAction;
      readonly summary?: string | undefined;
      readonly answerLabel?: string | undefined;
      readonly isCallLive?: (() => boolean) | undefined;
      readonly supportsVoiceAutoRun?: boolean | undefined;
      readonly locked?: boolean | undefined;
    }) => Effect.Effect<
      ProjectHubVoiceActionProposal & { readonly receipt?: ProjectHubVoiceConfirmOutput },
      ProjectHubDomainError | EnvironmentAuthorizationError
    >;
    readonly confirm: (input: {
      readonly session: VoiceCallActorSession;
      readonly callId: string;
      readonly epoch: number;
      readonly deviceId: string;
      readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
      readonly request: ProjectHubVoiceConfirmInput;
      readonly isCallLive?: (() => boolean) | undefined;
      readonly assertCallStillLive?: (() => Effect.Effect<boolean>) | undefined;
    }) => Effect.Effect<
      ProjectHubVoiceConfirmOutput,
      ProjectHubDomainError | EnvironmentAuthorizationError
    >;
    readonly dismiss: (input: {
      readonly session: VoiceCallActorSession;
      readonly callId: string;
      readonly epoch: number;
      readonly proposalId: string;
    }) => Effect.Effect<boolean>;
    readonly restore: (input: {
      readonly session: VoiceCallActorSession;
      readonly callId: string;
      readonly epoch: number;
      readonly proposalId: string;
    }) => Effect.Effect<
      ProjectHubVoiceActionProposal,
      ProjectHubDomainError | EnvironmentAuthorizationError
    >;
    readonly setVisibility: (input: {
      readonly callId: string;
      readonly epoch: number;
      readonly state: ProjectHubVoiceVisibilityState;
    }) => Effect.Effect<void>;
    readonly getPendingProposal: (
      callId: string,
      epoch: number,
    ) => Effect.Effect<ProjectHubVoiceActionProposal | null>;
    readonly clearForCall: (
      callId: string,
      reason: ProjectHubVoiceProposalClearReason,
      expectedEpoch?: number,
    ) => Effect.Effect<number>;
    readonly clearForProject: (
      projectId: ProjectId,
      reason: ProjectHubVoiceProposalClearReason,
    ) => Effect.Effect<number>;
    readonly followConfirmedRun: (
      run: ConfirmedCoordinatorRunEvent,
    ) => Stream.Stream<string, never>;
    readonly subscribeEvents: Effect.Effect<
      Stream.Stream<ScopedActionProposalEvent>,
      never,
      Scope.Scope
    >;
    readonly subscribeConfirmedRuns: Effect.Effect<
      Stream.Stream<ConfirmedCoordinatorRunEvent>,
      never,
      Scope.Scope
    >;
    readonly getStats: Effect.Effect<ScopedActionGateStats>;
    readonly events: Stream.Stream<ScopedActionProposalEvent>;
    readonly confirmedRuns: Stream.Stream<ConfirmedCoordinatorRunEvent>;
  }
>()("t3/projectHub/voice/ScopedActionGate") {}

export interface VoiceSessionBinding {
  readonly sessionId: AuthSessionId;
  readonly subject: string;
  readonly proofKeyThumbprint: string | undefined;
}

export interface ResolvedVoiceSessionBinding extends VoiceSessionBinding {
  readonly proofKeyVerified: boolean;
}

export function hasProofKeyThumbprint(thumbprint: string | undefined): thumbprint is string {
  return thumbprint !== undefined && thumbprint.length > 0;
}

export function lookupProofKeyThumbprint(
  sessionStore: SessionStore.SessionStore["Service"],
  sessionId: AuthSessionId,
): Effect.Effect<string | undefined> {
  if (typeof sessionStore.proofKeyThumbprintOf !== "function") {
    return Effect.undefined;
  }
  return Effect.suspend(() => sessionStore.proofKeyThumbprintOf(sessionId)).pipe(
    Effect.map(Option.getOrUndefined),
    Effect.catchCause(() => Effect.undefined),
  );
}

interface ProposalSessionBinding extends VoiceSessionBinding {
  readonly deviceId: string;
}

type GateProposalRecord =
  | ({
      readonly state: "staged";
      readonly proposal: ProjectHubVoiceActionProposal;
      readonly callId: string;
      readonly epoch: number;
      readonly createdAtMs: number;
      readonly expiresAtMs: number;
      locked: boolean;
      expiryFiber: Fiber.Fiber<void, never> | null;
    } & ProposalSessionBinding)
  | ({
      readonly state: "confirming";
      readonly proposal: ProjectHubVoiceActionProposal;
      readonly callId: string;
      readonly epoch: number;
      readonly createdAtMs: number;
      readonly expiresAtMs: number;
      invalidated: boolean;
    } & ProposalSessionBinding)
  | ({
      readonly state: "confirmed";
      readonly proposal: ProjectHubVoiceActionProposal;
      readonly callId: string;
      readonly epoch: number;
      readonly receipt: ProjectHubVoiceConfirmOutput;
      readonly confirmedAtMs: number;
    } & ProposalSessionBinding)
  | ({
      readonly state: "consumed_failed";
      readonly proposal: ProjectHubVoiceActionProposal;
      readonly callId: string;
      readonly epoch: number;
      readonly failedAtMs: number;
    } & ProposalSessionBinding)
  | ({
      readonly state: "dismissed";
      readonly proposal: ProjectHubVoiceActionProposal;
      readonly callId: string;
      readonly epoch: number;
      readonly createdAtMs: number;
      readonly expiresAtMs: number;
      readonly dismissedAtMs: number;
    } & ProposalSessionBinding);

function callEpochKey(callId: string, epoch: number): string {
  return `${callId}:${epoch}`;
}

function isForbiddenVoiceSubject(subject: string): boolean {
  const normalized = subject.trim().toLowerCase();
  return (
    normalized.length === 0 ||
    normalized === "guest" ||
    normalized.startsWith("guest:") ||
    normalized === "mcp-client"
  );
}

function isMaintainerReviewAction(action: ProjectHubVoiceConfirmAction): boolean {
  return (
    action.kind === "outbox_answer" &&
    (isProjectHubMaintainerReviewOutboxMessageId(action.messageId) ||
      action.messageId.includes("maintainer-review:") ||
      action.optionId === PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID ||
      action.optionId === PROJECT_HUB_MAINTAINER_REVIEW_REJECT_OPTION_ID)
  );
}

function assertAllowedVoiceAction(
  action: ProjectHubVoiceConfirmAction,
): Effect.Effect<void, ProjectHubValidationError | ProjectHubConflictError> {
  if (action.kind === "send" && isProviderSignOutPrompt({ text: action.text, attachments: [] })) {
    return Effect.fail(
      new ProjectHubValidationError({
        field: "action.text",
        reason: "Provider sign-out commands are not permitted in voice calls.",
      }),
    );
  }
  if (isMaintainerReviewAction(action)) {
    return Effect.fail(
      new ProjectHubConflictError({
        entity: "OutboxMessage",
        id: action.kind === "outbox_answer" ? action.messageId : "maintainer-review",
        reason: "Sensitive review items must be approved in the Hub, not by voice.",
      }),
    );
  }
  return Effect.void;
}

function findOutboxMessage(
  outbox: ProjectOutboxService.ProjectOutboxService["Service"],
  projectId: ProjectId,
  messageId: string,
): Effect.Effect<ProjectOutboxMessage | null> {
  if (typeof outbox.listPage === "function") {
    return outbox.listPage(projectId, { messageId }).pipe(
      Effect.map((page) => page.messages[0] ?? null),
      Effect.catchCause(() => Effect.succeed(null)),
    );
  }
  return outbox.list(projectId, 200).pipe(
    Effect.map((messages) => messages.find((item) => item.id === messageId) ?? null),
    Effect.catchCause(() => Effect.succeed(null)),
  );
}

function assertAuthorizedVoiceSession(
  session: VoiceCallActorSession,
  action: ProjectHubVoiceConfirmAction,
): Effect.Effect<void, EnvironmentAuthorizationError> {
  if (isForbiddenVoiceSubject(session.subject)) {
    return Effect.fail(
      new EnvironmentAuthorizationError({
        message: "Guest and non-interactive credentials cannot confirm Project Hub voice actions.",
        ...authScopeRequiredResponse(AuthOrchestrationOperateScope),
      }),
    );
  }
  for (const required of [AuthOrchestrationOperateScope, AuthOrchestrationReadScope] as const) {
    if (!session.scopes.includes(required)) {
      return Effect.fail(
        new EnvironmentAuthorizationError({
          message: `The authenticated token is missing required scope: ${required}.`,
          ...authScopeRequiredResponse(required),
        }),
      );
    }
  }
  if (isMaintainerReviewAction(action)) {
    for (const required of [AuthEnvironmentMaintainScope, AuthAccessWriteScope] as const) {
      if (!session.scopes.includes(required)) {
        return Effect.fail(
          new EnvironmentAuthorizationError({
            message: `Maintainer review answers require scope: ${required}.`,
            ...authScopeRequiredResponse(required),
          }),
        );
      }
    }
  }
  return Effect.void;
}

function deriveVoiceOutboxAnswerActor(session: VoiceCallActorSession): ProjectOutboxAnswerActor {
  const hasMaintainerScopes =
    session.subject !== "mcp-client" &&
    session.scopes.includes(AuthOrchestrationOperateScope) &&
    session.scopes.includes(AuthEnvironmentMaintainScope) &&
    session.scopes.includes(AuthAccessWriteScope);
  const role: ProjectOutboxAnswerActor["role"] = !hasMaintainerScopes
    ? "operator"
    : OWNER_SESSION_SUBJECTS.has(session.subject) ||
        session.scopes.includes(AuthRelayConfigureScope)
      ? "owner"
      : "maintainer";
  return {
    sessionId: session.sessionId,
    subject: session.subject,
    method: session.method,
    role,
  };
}

function deriveCreationSource(deviceId: string): OrchestrationV2CreationSource {
  return deviceId.startsWith("mobile-") ? "mobile" : "web";
}

function hubRefEquals(a: ProjectHubVoiceHubRef, b: ProjectHubVoiceHubRef): boolean {
  return (
    a.environmentId === b.environmentId &&
    a.projectId === b.projectId &&
    a.coordinatorThreadId === b.coordinatorThreadId
  );
}

function confirmActionsEqual(
  a: ProjectHubVoiceConfirmAction,
  b: ProjectHubVoiceConfirmAction,
): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "send" && b.kind === "send") {
    return a.text === b.text;
  }
  if (a.kind === "outbox_answer" && b.kind === "outbox_answer") {
    return (
      a.messageId === b.messageId &&
      a.optionId === b.optionId &&
      a.expectedRevision === b.expectedRevision &&
      (a.customText ?? undefined) === (b.customText ?? undefined)
    );
  }
  return false;
}

function summarizeAction(action: ProjectHubVoiceConfirmAction, override?: string): string {
  const raw =
    override?.trim() ||
    (action.kind === "send"
      ? action.text.trim()
      : action.customText?.trim()
        ? `Answer inbox item: ${action.customText.trim()}`
        : `Answer inbox item with option "${action.optionId}"`);
  const collapsed = raw.replaceAll(/\s+/g, " ").trim();
  if (collapsed.length <= PROJECT_HUB_VOICE_MAX_PROPOSAL_SUMMARY_CHARS) {
    return collapsed;
  }
  return `${collapsed.slice(0, PROJECT_HUB_VOICE_MAX_PROPOSAL_SUMMARY_CHARS - 1).trimEnd()}…`;
}

export function sessionMatchesBinding(
  resolved: ResolvedVoiceSessionBinding,
  binding: VoiceSessionBinding,
): boolean {
  if (resolved.subject !== binding.subject) return false;
  if (!hasProofKeyThumbprint(binding.proofKeyThumbprint)) {
    return (
      !hasProofKeyThumbprint(resolved.proofKeyThumbprint) &&
      resolved.sessionId === binding.sessionId
    );
  }
  if (hasProofKeyThumbprint(resolved.proofKeyThumbprint)) {
    return resolved.proofKeyThumbprint === binding.proofKeyThumbprint;
  }
  // Media WS tickets intentionally omit jkt; fail closed when SessionStore verified no jkt exists,
  // and only allow unverified fallback on the exact same sessionId when SessionStore is absent.
  return !resolved.proofKeyVerified && resolved.sessionId === binding.sessionId;
}

interface SpokenMessageBuffer {
  rawText: string;
  buffer: string;
  spokenText: string;
  rewritten: boolean;
}

/**
 * Turns a run's assistant message & lifecycle event stream into incremental redacted spoken text.
 * Runs redaction on the accumulated rolling buffer before emitting any chunk/clause, handles
 * mid-stream and settled rewrites cleanly (speaking corrections), final-only providers,
 * queued starts, empty/code-only replies, and dropped/aborted streams.
 */
export function buildSpokenTextStreamFromRunEvents(
  events: Stream.Stream<ConfirmedRunReplyEvent, unknown>,
): Stream.Stream<string, never> {
  return Stream.unwrap(
    Effect.gen(function* () {
      const scope = yield* Scope.Scope;
      const outQueue = yield* Queue.unbounded<string, Cause.Done>();

      yield* Effect.gen(function* () {
        const stateByMessageId = new Map<string, SpokenMessageBuffer>();
        let spokenAny = false;
        let terminalSeen = false;
        let terminalStatus: string | undefined;

        const emitSanitizedClause = Effect.fnUntraced(function* (
          msgState: SpokenMessageBuffer,
          clause: string,
        ) {
          const trimmed = clause.trim();
          if (trimmed.length === 0) return;
          const chunk = spokenAny ? ` ${trimmed}` : trimmed;
          spokenAny = true;
          msgState.spokenText =
            msgState.spokenText.length > 0 ? `${msgState.spokenText} ${trimmed}` : trimmed;
          yield* Queue.offer(outQueue, chunk).pipe(Effect.ignore);
        });

        const drainBuffer = Effect.fnUntraced(function* (
          msgState: SpokenMessageBuffer,
          flush: boolean,
        ) {
          if (msgState.buffer.length === 0) return;
          const extracted = extractStableClauses(msgState.buffer, flush);
          msgState.buffer = extracted.remainder;
          for (const clause of extracted.clauses) {
            yield* emitSanitizedClause(msgState, clause);
          }
        });

        const runResult = yield* events.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              if (event.kind === "terminal") {
                terminalSeen = true;
                terminalStatus = event.runStatus;
                return;
              }
              const messageId = event.messageId ?? "default";
              const text = event.text ?? "";
              let msgState = stateByMessageId.get(messageId);
              if (msgState === undefined) {
                msgState = { rawText: "", buffer: "", spokenText: "", rewritten: false };
                stateByMessageId.set(messageId, msgState);
              }

              if (event.kind === "delta") {
                if (msgState.rewritten) {
                  // Hold back rewritten streaming output until the settled final message arrives.
                  return;
                }
                if (text.startsWith(msgState.rawText)) {
                  const delta = text.slice(msgState.rawText.length);
                  msgState.rawText = text;
                  msgState.buffer += delta;
                  yield* drainBuffer(msgState, false);
                } else {
                  msgState.rewritten = true;
                  msgState.buffer = "";
                }
                return;
              }

              // Final settled message: handles streaming completion, final-only providers, and settled rewrites.
              if (!msgState.rewritten && text.startsWith(msgState.rawText)) {
                const delta = text.slice(msgState.rawText.length);
                msgState.rawText = text;
                msgState.buffer += delta;
                yield* drainBuffer(msgState, true);
                return;
              }

              // Settled text rewrote earlier streamed output: reconcile against already-spoken text.
              msgState.rawText = text;
              msgState.buffer = "";
              msgState.rewritten = false;
              const finalSanitized = sanitizeSpokenText(text);
              if (finalSanitized.length === 0 || finalSanitized === msgState.spokenText) {
                return;
              }
              if (
                msgState.spokenText.length > 0 &&
                finalSanitized.startsWith(msgState.spokenText)
              ) {
                const suffix = finalSanitized.slice(msgState.spokenText.length).trim();
                if (suffix.length > 0) {
                  yield* emitSanitizedClause(msgState, suffix);
                }
                return;
              }
              // Settled answer contradicted/rewrote previously spoken text; speak the corrected final answer.
              const prevSpoken = msgState.spokenText;
              msgState.spokenText = "";
              yield* emitSanitizedClause(msgState, finalSanitized);
              if (msgState.spokenText.length === 0) {
                msgState.spokenText = prevSpoken;
              }
            }),
          ),
          Effect.result,
        );

        // Flush any buffered clauses that ended without an explicit final event before terminal.
        if (runResult._tag === "Success" && terminalSeen) {
          for (const msgState of stateByMessageId.values()) {
            if (!msgState.rewritten && msgState.buffer.length > 0) {
              yield* drainBuffer(msgState, true);
            }
          }
        }

        if (runResult._tag === "Failure" || !terminalSeen) {
          if (!spokenAny) {
            yield* Queue.offer(
              outQueue,
              "The Coordinator reply was interrupted before finishing. Check the Hub thread for its status.",
            ).pipe(Effect.ignore);
          }
        } else if (terminalStatus !== "completed" && !spokenAny) {
          yield* Queue.offer(
            outQueue,
            "That Coordinator run ended without a spoken reply. Check the Hub thread for details.",
          ).pipe(Effect.ignore);
        } else if (terminalStatus === "completed" && !spokenAny) {
          yield* Queue.offer(outQueue, "Done. Check the Hub thread for the full output.").pipe(
            Effect.ignore,
          );
        }

        yield* Queue.end(outQueue).pipe(Effect.ignore);
      }).pipe(Effect.forkIn(scope));

      return Stream.fromQueue(outQueue);
    }),
  );
}

const FALLBACK_WAIT_FOR_RUN_MS = 120_000;

function makeOrchestrationRunFollower(
  threadManagement: ThreadManagementService.ThreadManagementService["Service"],
): VoiceConfirmedRunFollower {
  return ({ target, runId, afterSequence }) => {
    // Strictly thread-scoped follower: never open a global environment stream or replay from cursor 0.
    if (afterSequence !== null && typeof threadManagement.streamStoredEventsFrom === "function") {
      return threadManagement
        .streamStoredEventsFrom({
          threadId: target.coordinatorThreadId,
          afterSequence,
        })
        .pipe(
          Stream.mapError(
            (cause) =>
              new ProjectHubStorageError({
                operation: "voice.followConfirmedRun.stream",
                cause,
              }),
          ),
          Stream.map((stored) => stored.event),
          Stream.filter(
            (event) =>
              event.threadId === target.coordinatorThreadId &&
              ((event.type === "message.updated" &&
                event.payload.role === "assistant" &&
                event.payload.runId === runId) ||
                (event.type === "run.updated" && event.payload.id === runId)),
          ),
          Stream.map((event): ConfirmedRunReplyEvent | null => {
            if (event.type === "message.updated") {
              return {
                kind: event.payload.streaming ? "delta" : "final",
                messageId: String(event.payload.id),
                text: event.payload.text,
              };
            }
            if (event.type === "run.updated" && TERMINAL_RUN_STATUSES.has(event.payload.status)) {
              return {
                kind: "terminal",
                runStatus: event.payload.status,
              };
            }
            return null;
          }),
          Stream.filter((event): event is ConfirmedRunReplyEvent => event !== null),
          Stream.takeUntil((event) => event.kind === "terminal"),
        );
    }

    // Cursor lookup failed or thread-scoped stream unavailable: fall back to a bounded thread-scoped final lookup.
    if (
      typeof threadManagement.waitForThread === "function" &&
      typeof threadManagement.getThreadProjection === "function"
    ) {
      return Stream.unwrap(
        Effect.gen(function* () {
          const waited = yield* threadManagement.waitForThread({
            projectId: target.projectId,
            threadId: target.coordinatorThreadId,
            runId,
            timeoutMs: FALLBACK_WAIT_FOR_RUN_MS,
          });
          if (waited.timedOut || waited.run === null) {
            return Stream.fail(
              new ProjectHubStorageError({
                operation: "voice.followConfirmedRun.timeout",
                cause: "Timed out waiting for Coordinator run.",
              }),
            );
          }
          const projection = yield* threadManagement.getThreadProjection(
            target.coordinatorThreadId,
          );
          const events: Array<ConfirmedRunReplyEvent> = [];
          if (projection !== null) {
            for (const msg of projection.messages) {
              if (msg.role === "assistant" && msg.runId === runId) {
                events.push({
                  kind: "final",
                  messageId: String(msg.id),
                  text: msg.text,
                });
              }
            }
          }
          events.push({ kind: "terminal", runStatus: waited.run.status });
          return Stream.fromIterable(events);
        }).pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({
                operation: "voice.followConfirmedRun.fallback",
                cause,
              }),
          ),
        ),
      );
    }

    return Stream.fail(
      new ProjectHubStorageError({
        operation: "voice.followConfirmedRun.cursor",
        cause: "Thread-scoped event cursor is unavailable.",
      }),
    );
  };
}

const make = Effect.fn("ScopedActionGate.make")(function* (options: ScopedActionGateOptions = {}) {
  const scope = yield* Scope.Scope;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const outboxOpt = yield* Effect.serviceOption(ProjectOutboxService.ProjectOutboxService);
  const threadManagementOpt = yield* Effect.serviceOption(
    ThreadManagementService.ThreadManagementService,
  );
  const commandReceiptRepoOpt = yield* Effect.serviceOption(
    OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository,
  );
  const projectStoreOpt = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const sessionStoreOpt = yield* Effect.serviceOption(SessionStore.SessionStore);
  const sha256Hex = yield* makeSha256Hasher;

  const environmentId = yield* serverEnvironment.getEnvironmentId;
  const proposalTtlMs = options.proposalTtlMs ?? PROJECT_HUB_VOICE_PROPOSAL_TTL_MS;
  const gateMutex = yield* Semaphore.make(1);

  const proposalsById = new Map<string, GateProposalRecord>();
  const activeProposalByCallEpoch = new Map<string, string>();
  const visibilityByCallEpoch = new Map<string, ProjectHubVoiceVisibilityState>();
  const activeCallEpochs = new Set<string>();

  const eventPubSub = yield* PubSub.unbounded<ScopedActionProposalEvent>();
  const confirmedRunPubSub = yield* PubSub.unbounded<ConfirmedCoordinatorRunEvent>();

  const runFollower: VoiceConfirmedRunFollower | null =
    options.runFollower ??
    (Option.isSome(threadManagementOpt)
      ? makeOrchestrationRunFollower(threadManagementOpt.value)
      : null);

  const publishEvent = (event: ScopedActionProposalEvent) =>
    PubSub.publish(eventPubSub, event).pipe(Effect.asVoid);

  const hasAcceptedSendReceipt = (commandId: CommandId): Effect.Effect<boolean> => {
    if (Option.isNone(commandReceiptRepoOpt)) {
      return Effect.succeed(false);
    }
    return commandReceiptRepoOpt.value.getByCommandId({ commandId }).pipe(
      Effect.map(
        (receiptOpt) =>
          Option.isSome(receiptOpt) &&
          receiptOpt.value.aggregateKind === "thread" &&
          receiptOpt.value.status === "accepted",
      ),
      Effect.catchCause(() => Effect.succeed(false)),
    );
  };

  const cancelExpiryFiber = (fiber: Fiber.Fiber<void, never> | null) =>
    fiber === null ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.forkIn(scope), Effect.asVoid);

  const resolveSessionBinding = Effect.fnUntraced(function* (
    session: VoiceCallActorSession,
  ): Effect.fn.Return<ResolvedVoiceSessionBinding> {
    if (hasProofKeyThumbprint(session.proofKeyThumbprint)) {
      return {
        sessionId: session.sessionId,
        subject: session.subject,
        proofKeyThumbprint: session.proofKeyThumbprint,
        proofKeyVerified: true,
      };
    }
    if (
      Option.isSome(sessionStoreOpt) &&
      typeof sessionStoreOpt.value.proofKeyThumbprintOf === "function"
    ) {
      const stored = yield* sessionStoreOpt.value
        .proofKeyThumbprintOf(session.sessionId)
        .pipe(Effect.result);
      if (stored._tag === "Failure") {
        return {
          sessionId: session.sessionId,
          subject: session.subject,
          proofKeyThumbprint: undefined,
          proofKeyVerified: true,
        };
      }
      return {
        sessionId: session.sessionId,
        subject: session.subject,
        proofKeyThumbprint: Option.getOrUndefined(stored.success),
        proofKeyVerified: true,
      };
    }
    return {
      sessionId: session.sessionId,
      subject: session.subject,
      proofKeyThumbprint: undefined,
      proofKeyVerified: false,
    };
  });

  const verifyTargetHub = Effect.fn("ScopedActionGate.verifyTargetHub")(function* (
    ref: ProjectHubVoiceHubRef,
  ) {
    if (ref.environmentId !== environmentId) {
      return yield* new ProjectHubValidationError({
        field: "target.environmentId",
        reason: "Voice actions only target Hubs on the authenticated environment.",
      });
    }
    if (Option.isSome(projectStoreOpt)) {
      const projectOpt = yield* projectStoreOpt.value
        .get(ref.projectId)
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "voice.action.lookupProject", cause }),
          ),
        );
      if (Option.isNone(projectOpt) || projectOpt.value.deletedAt != null) {
        return yield* new ProjectHubNotFoundError({ entity: "Project", id: ref.projectId });
      }
    }
    const config = yield* configService.get(ref.projectId);
    if (config === null || !config.enabled) {
      return yield* new ProjectHubNotEnabledError({ projectId: ref.projectId });
    }
    if (config.handoffTombstone != null) {
      return yield* new ProjectHubConflictError({
        entity: "ProjectHub",
        id: ref.projectId,
        reason: "Project Hub was handed off to another environment.",
      });
    }
    if (config.coordinatorThreadId === null) {
      return yield* new ProjectHubConflictError({
        entity: "ProjectHub",
        id: ref.projectId,
        reason: "Project Hub has no active Coordinator thread.",
      });
    }
    if (config.coordinatorThreadId !== ref.coordinatorThreadId) {
      return yield* new ProjectHubConflictError({
        entity: "ProjectHub",
        id: ref.projectId,
        reason: "Hub Coordinator rotated since this action was proposed.",
      });
    }
    return config;
  });

  const removeActiveSlotIfMatches = (callId: string, epoch: number, proposalId: string) => {
    const key = callEpochKey(callId, epoch);
    if (activeProposalByCallEpoch.get(key) === proposalId) {
      activeProposalByCallEpoch.delete(key);
    }
  };

  const isTerminalClearReason = (reason: ProjectHubVoiceProposalClearReason): boolean =>
    reason === "ended" || reason === "expired" || reason === "revoked" || reason === "superseded";

  const clearRecordLocked = Effect.fnUntraced(function* (
    record: GateProposalRecord,
    reason: ProjectHubVoiceProposalClearReason,
    skipInterruptExpiry = false,
  ) {
    const id = record.proposal.proposalId;
    if (record.state === "staged") {
      if (!skipInterruptExpiry) {
        yield* cancelExpiryFiber(record.expiryFiber);
      }
      proposalsById.delete(id);
      removeActiveSlotIfMatches(record.callId, record.epoch, id);
      yield* publishEvent({
        callId: record.callId,
        epoch: record.epoch,
        event: { type: "action.cleared", proposalId: id, reason },
      });
      return true;
    }
    if (record.state === "dismissed") {
      proposalsById.delete(id);
      removeActiveSlotIfMatches(record.callId, record.epoch, id);
      return true;
    }
    if (reason === "suspended" && record.state === "confirming") {
      record.invalidated = true;
      removeActiveSlotIfMatches(record.callId, record.epoch, id);
      yield* publishEvent({
        callId: record.callId,
        epoch: record.epoch,
        event: { type: "action.cleared", proposalId: id, reason },
      });
      return true;
    }
    // Terminal call/epoch teardown deletes ALL proposal records (pending, confirming, confirmed, consumed)
    // so zero transcripts or proposal records linger in memory after the call ends.
    if (isTerminalClearReason(reason)) {
      if (record.state === "confirming") {
        record.invalidated = true;
      }
      removeActiveSlotIfMatches(record.callId, record.epoch, id);
      proposalsById.delete(id);
      return true;
    }
    return false;
  });

  const scheduleProposalExpiry = (proposalId: string, delayMs: number) =>
    Effect.sleep(Duration.millis(Math.max(0, delayMs))).pipe(
      Effect.andThen(
        gateMutex.withPermits(1)(
          Effect.gen(function* () {
            const current = proposalsById.get(proposalId);
            if (current === undefined || current.state !== "staged") return;
            const ts = yield* nowEpochMs;
            if (ts < current.expiresAtMs) return;
            yield* clearRecordLocked(current, "expired", true);
          }),
        ),
      ),
      Effect.ignore,
      Effect.forkIn(scope),
    );

  const clearForCall: ScopedActionGate["Service"]["clearForCall"] = Effect.fn(
    "ScopedActionGate.clearForCall",
  )(function* (callId, reason, expectedEpoch) {
    return yield* gateMutex.withPermits(1)(
      Effect.gen(function* () {
        const terminal = isTerminalClearReason(reason);
        let cleared = 0;
        for (const record of Array.from(proposalsById.values())) {
          if (record.callId !== callId) continue;
          if (expectedEpoch !== undefined && record.epoch !== expectedEpoch) continue;
          if (yield* clearRecordLocked(record, reason)) {
            cleared += 1;
          }
        }
        if (expectedEpoch !== undefined) {
          const key = callEpochKey(callId, expectedEpoch);
          visibilityByCallEpoch.delete(key);
          if (terminal) {
            activeProposalByCallEpoch.delete(key);
            activeCallEpochs.delete(key);
          }
        } else {
          for (const key of Array.from(visibilityByCallEpoch.keys())) {
            if (key.startsWith(`${callId}:`)) {
              visibilityByCallEpoch.delete(key);
            }
          }
          if (terminal) {
            for (const key of Array.from(activeProposalByCallEpoch.keys())) {
              if (key.startsWith(`${callId}:`)) {
                activeProposalByCallEpoch.delete(key);
              }
            }
            for (const key of Array.from(activeCallEpochs)) {
              if (key.startsWith(`${callId}:`)) {
                activeCallEpochs.delete(key);
              }
            }
          }
        }
        return cleared;
      }),
    );
  });

  const clearForProject: ScopedActionGate["Service"]["clearForProject"] = Effect.fn(
    "ScopedActionGate.clearForProject",
  )(function* (projectId, reason) {
    return yield* gateMutex.withPermits(1)(
      Effect.gen(function* () {
        let cleared = 0;
        for (const record of Array.from(proposalsById.values())) {
          if (record.proposal.target.projectId !== projectId) continue;
          if (yield* clearRecordLocked(record, reason)) {
            cleared += 1;
          }
        }
        return cleared;
      }),
    );
  });

  const clearForSession = Effect.fnUntraced(function* (
    sessionId: AuthSessionId,
    reason: ProjectHubVoiceProposalClearReason,
  ) {
    yield* gateMutex.withPermits(1)(
      Effect.gen(function* () {
        for (const record of Array.from(proposalsById.values())) {
          if (record.sessionId !== sessionId) continue;
          yield* clearRecordLocked(record, reason);
        }
      }),
    );
  });

  // Automatically invalidate pending proposals if a Hub is disabled, handed off, or its Coordinator rotates.
  yield* configService.changes.pipe(
    Stream.runForEach((signal) =>
      signal.area === "config"
        ? Effect.gen(function* () {
            const latest = yield* configService
              .get(signal.projectId)
              .pipe(Effect.orElseSucceed(() => null));
            yield* gateMutex.withPermits(1)(
              Effect.gen(function* () {
                for (const record of Array.from(proposalsById.values())) {
                  if (record.proposal.target.projectId !== signal.projectId) continue;
                  if (record.state !== "staged" && record.state !== "dismissed") continue;
                  if (latest === null || !latest.enabled || latest.handoffTombstone != null) {
                    yield* clearRecordLocked(record, "revoked");
                  } else if (
                    latest.coordinatorThreadId !== record.proposal.target.coordinatorThreadId
                  ) {
                    yield* clearRecordLocked(record, "rotated");
                  }
                }
              }),
            );
          })
        : Effect.void,
    ),
    Effect.ignore,
    Effect.forkIn(scope),
  );

  // Automatically invalidate pending proposals when a session is revoked.
  if (Option.isSome(sessionStoreOpt)) {
    yield* sessionStoreOpt.value.streamChanges.pipe(
      Stream.runForEach((change) =>
        change.type === "clientRemoved"
          ? clearForSession(change.sessionId, "revoked")
          : Effect.void,
      ),
      Effect.ignore,
      Effect.forkIn(scope),
    );
  }

  yield* Scope.addFinalizer(
    scope,
    gateMutex.withPermits(1)(
      Effect.gen(function* () {
        for (const record of Array.from(proposalsById.values())) {
          if (record.state === "staged") {
            yield* cancelExpiryFiber(record.expiryFiber);
          }
        }
        proposalsById.clear();
        activeProposalByCallEpoch.clear();
        visibilityByCallEpoch.clear();
        activeCallEpochs.clear();
      }),
    ),
  );

  const stageProposal: ScopedActionGate["Service"]["stageProposal"] = Effect.fn(
    "ScopedActionGate.stageProposal",
  )(function* (input) {
    yield* assertAuthorizedVoiceSession(input.session, input.action);
    yield* assertAllowedVoiceAction(input.action);
    const targetInRoster = input.roster.some((ref) => hubRefEquals(ref, input.target));
    if (!targetInRoster) {
      return yield* new ProjectHubValidationError({
        field: "target",
        reason: "Proposed action target Hub is not part of this voice call roster.",
      });
    }
    if (
      input.action.kind === "send" &&
      input.action.text.trim().length > MAX_SPOKEN_PROPOSAL_TEXT_CHARS
    ) {
      return yield* new ProjectHubValidationError({
        field: "action.text",
        reason: `Proposed voice message exceeds ${MAX_SPOKEN_PROPOSAL_TEXT_CHARS} characters.`,
      });
    }

    const config = yield* verifyTargetHub(input.target);
    let outboxItem: ProjectOutboxMessage | null = null;
    if (input.action.kind === "outbox_answer" && Option.isSome(outboxOpt)) {
      outboxItem = yield* findOutboxMessage(
        outboxOpt.value,
        input.target.projectId,
        input.action.messageId,
      );
      if (outboxItem !== null && isProjectHubMaintainerReviewOutboxMessage(outboxItem)) {
        return yield* new ProjectHubConflictError({
          entity: "OutboxMessage",
          id: outboxItem.id,
          reason: "Sensitive review items must be approved in the Hub, not by voice.",
        });
      }
    }
    const resolvedSession = yield* resolveSessionBinding(input.session);
    const nowMs = yield* nowEpochMs;
    const expiresAtMs = nowMs + proposalTtlMs;
    const proposalId = `prop-${yield* sha256Hex(encodeJson([input.callId, input.epoch, input.utteranceId]))}`;

    const normalizedAction: ProjectHubVoiceConfirmAction =
      input.action.kind === "send"
        ? { kind: "send", text: input.action.text.trim() }
        : {
            kind: "outbox_answer",
            messageId: input.action.messageId,
            optionId: input.action.optionId,
            expectedRevision: input.action.expectedRevision,
            ...(input.action.customText === undefined
              ? {}
              : { customText: input.action.customText.trim() }),
          };

    const explicitAnswerLabel = input.answerLabel?.trim();
    const resolvedAnswerLabel =
      explicitAnswerLabel && explicitAnswerLabel.length > 0
        ? explicitAnswerLabel
        : normalizedAction.kind === "outbox_answer"
          ? (normalizedAction.customText ??
            outboxItem?.options?.find((opt) => opt.id === normalizedAction.optionId)?.label)
          : undefined;

    const staged = yield* gateMutex.withPermits(1)(
      Effect.gen(function* () {
        const key = callEpochKey(input.callId, input.epoch);
        if (proposalsById.has(proposalId) || input.isCallLive?.() === false) {
          return yield* new ProjectHubConflictError({
            entity: "VoiceProposal",
            id: proposalId,
            reason: "Duplicate utterance or inactive call.",
          });
        }
        const existingId = activeProposalByCallEpoch.get(key);
        if (existingId !== undefined) {
          const existing = proposalsById.get(existingId);
          if (existing !== undefined && existing.state === "staged") {
            if (nowMs >= existing.expiresAtMs) {
              yield* clearRecordLocked(existing, "expired");
            } else {
              return yield* new ProjectHubConflictError({
                entity: "VoiceProposal",
                id: existingId,
                reason: "An unresolved voice action proposal is already pending.",
              });
            }
          } else if (existing !== undefined && existing.state === "confirming") {
            return yield* new ProjectHubConflictError({
              entity: "VoiceProposal",
              id: existingId,
              reason: "A voice action proposal is currently being confirmed.",
            });
          } else {
            activeProposalByCallEpoch.delete(key);
          }
        }

        activeCallEpochs.add(key);
        const visibility = visibilityByCallEpoch.get(key);
        const locked = input.locked ?? visibility !== "foreground";

        const proposal: ProjectHubVoiceActionProposal = {
          proposalId,
          utteranceId: input.utteranceId,
          target: input.target,
          action: normalizedAction,
          ...(input.supportsVoiceAutoRun && config.voiceAutoRun
            ? { trigger: "policy" as const }
            : {}),
          summary: summarizeAction(normalizedAction, input.summary),
          ...(resolvedAnswerLabel === undefined ? {} : { answerLabel: resolvedAnswerLabel }),
          createdAt: isoFromEpochMs(nowMs),
          expiresAt: isoFromEpochMs(expiresAtMs),
          ...(locked ? { locked: true } : {}),
        };

        const expiryFiber = yield* scheduleProposalExpiry(proposalId, proposalTtlMs);
        proposalsById.set(proposalId, {
          state: "staged",
          proposal,
          callId: input.callId,
          epoch: input.epoch,
          sessionId: resolvedSession.sessionId,
          subject: resolvedSession.subject,
          proofKeyThumbprint: resolvedSession.proofKeyThumbprint,
          deviceId: input.deviceId,
          createdAtMs: nowMs,
          expiresAtMs,
          locked,
          expiryFiber,
        });
        activeProposalByCallEpoch.set(key, proposalId);

        yield* publishEvent({
          callId: input.callId,
          epoch: input.epoch,
          event: { type: "action.proposed", proposal },
        });
        return proposal;
      }),
    );
    if (staged.trigger !== "policy") return staged;
    const receipt = yield* confirm({
      ...input,
      request: {
        callId: input.callId,
        epoch: input.epoch,
        deviceId: input.deviceId,
        proposalId,
        utteranceId: staged.utteranceId,
        target: staged.target,
        action: staged.action,
      },
    });
    return { ...staged, receipt };
  });

  const confirm: ScopedActionGate["Service"]["confirm"] = Effect.fn("ScopedActionGate.confirm")(
    function* (input) {
      const { session, request } = input;
      yield* assertAuthorizedVoiceSession(session, request.action);
      yield* assertAllowedVoiceAction(request.action);

      // Active device binding is mandatory for confirmed Coordinator writes.
      if (request.deviceId === undefined || request.deviceId !== input.deviceId) {
        return yield* new EnvironmentAuthorizationError({
          message: "Voice confirmation must come from the active call device.",
          ...authScopeRequiredResponse(AuthOrchestrationOperateScope),
        });
      }

      const resolvedSession = yield* resolveSessionBinding(session);
      const nowMs = yield* nowEpochMs;

      // Atomically claim the single-use lock on the staged proposal before doing any I/O.
      const claimed = yield* gateMutex.withPermits(1)(
        Effect.gen(function* () {
          const record = proposalsById.get(request.proposalId);
          if (record === undefined) {
            return yield* new ProjectHubNotFoundError({
              entity: "VoiceProposal",
              id: request.proposalId,
            });
          }
          if (record.callId !== input.callId || record.epoch !== input.epoch) {
            return yield* new ProjectHubConflictError({
              entity: "VoiceProposal",
              id: request.proposalId,
              reason: "Voice action proposal belongs to a different call or epoch.",
            });
          }
          if (
            !sessionMatchesBinding(resolvedSession, record) ||
            record.deviceId !== input.deviceId
          ) {
            return yield* new EnvironmentAuthorizationError({
              message: "Voice action proposal is bound to a different session or device.",
              ...authScopeRequiredResponse(AuthOrchestrationOperateScope),
            });
          }
          if (record.state === "confirming") {
            return yield* new ProjectHubConflictError({
              entity: "VoiceProposal",
              id: request.proposalId,
              reason: "Voice action proposal is already being confirmed.",
            });
          }
          if (record.state === "confirmed") {
            return yield* new ProjectHubConflictError({
              entity: "VoiceProposal",
              id: request.proposalId,
              reason: "Voice action proposal was already confirmed.",
            });
          }
          if (record.state === "consumed_failed") {
            return yield* new ProjectHubConflictError({
              entity: "VoiceProposal",
              id: request.proposalId,
              reason: "Voice action proposal has already been attempted and cannot be replayed.",
            });
          }
          if (record.state === "dismissed") {
            return yield* new ProjectHubConflictError({
              entity: "VoiceProposal",
              id: request.proposalId,
              reason: "Voice action proposal was dismissed.",
            });
          }
          if (nowMs >= record.expiresAtMs) {
            yield* clearRecordLocked(record, "expired");
            return yield* new ProjectHubConflictError({
              entity: "VoiceProposal",
              id: request.proposalId,
              reason: "Voice action proposal has expired.",
            });
          }
          const visibility = visibilityByCallEpoch.get(callEpochKey(input.callId, input.epoch));
          if (
            record.proposal.trigger !== "policy" &&
            (record.locked || visibility !== "foreground")
          ) {
            return yield* new ProjectHubConflictError({
              entity: "VoiceProposal",
              id: request.proposalId,
              reason: "Unlock and return to the foreground to confirm this voice action.",
            });
          }
          if (
            request.utteranceId !== record.proposal.utteranceId ||
            !hubRefEquals(request.target, record.proposal.target) ||
            !confirmActionsEqual(request.action, record.proposal.action)
          ) {
            return yield* new ProjectHubValidationError({
              field: "action",
              reason: "Confirmed payload does not match the staged immutable proposal.",
            });
          }

          yield* cancelExpiryFiber(record.expiryFiber);
          const confirming: Extract<GateProposalRecord, { readonly state: "confirming" }> = {
            state: "confirming",
            proposal: record.proposal,
            callId: record.callId,
            epoch: record.epoch,
            sessionId: record.sessionId,
            subject: record.subject,
            proofKeyThumbprint: record.proofKeyThumbprint,
            deviceId: record.deviceId,
            createdAtMs: record.createdAtMs,
            expiresAtMs: record.expiresAtMs,
            invalidated: false,
          };
          proposalsById.set(request.proposalId, confirming);
          return confirming;
        }),
      );

      const claimedKey = callEpochKey(claimed.callId, claimed.epoch);
      let dispatchStarted = false;
      let sendCommandId: CommandId | null = null;
      let sendMessageId: MessageId | null = null;
      let committedOutcome: {
        readonly receipt: ProjectHubVoiceConfirmOutput;
        readonly confirmedRun: ConfirmedCoordinatorRunEvent | null;
      } | null = null;

      const executeUnderProjectLock = configService.withProjectLock(
        claimed.proposal.target.projectId,
        Effect.gen(function* () {
          // Perform ALL async preparation first so zero yield* occurs between the final live/visibility/TTL check and mutation.
          const clock = yield* Clock.Clock;
          if (input.assertCallStillLive !== undefined) {
            const stillLive = yield* input.assertCallStillLive();
            if (!stillLive) {
              return yield* new ProjectHubConflictError({
                entity: "VoiceCall",
                id: claimed.callId,
                reason: "Voice call is no longer live.",
              });
            }
          }
          const config = yield* verifyTargetHub(claimed.proposal.target);
          if (claimed.proposal.trigger === "policy") {
            if (!config.voiceAutoRun) {
              return yield* new ProjectHubConflictError({
                entity: "VoiceProposal",
                id: claimed.proposal.proposalId,
                reason: "Voice auto-run was turned off.",
              });
            }
            for (const ref of input.roster) {
              if (!hubRefEquals(ref, claimed.proposal.target)) yield* verifyTargetHub(ref);
            }
          }

          const action = claimed.proposal.action;
          yield* assertAllowedVoiceAction(action);

          const assertReadyForImmediateDispatch = (): ProjectHubConflictError | null => {
            const current = proposalsById.get(claimed.proposal.proposalId);
            if (
              current === undefined ||
              current.state !== "confirming" ||
              current.invalidated ||
              !activeCallEpochs.has(claimedKey)
            ) {
              return new ProjectHubConflictError({
                entity: "VoiceProposal",
                id: claimed.proposal.proposalId,
                reason: "Voice action proposal was invalidated before dispatch.",
              });
            }
            if (input.isCallLive !== undefined && !input.isCallLive()) {
              return new ProjectHubConflictError({
                entity: "VoiceCall",
                id: claimed.callId,
                reason: "Voice call is no longer live.",
              });
            }
            if (
              claimed.proposal.trigger !== "policy" &&
              visibilityByCallEpoch.get(claimedKey) !== "foreground"
            ) {
              return new ProjectHubConflictError({
                entity: "VoiceProposal",
                id: claimed.proposal.proposalId,
                reason: "Unlock and return to the foreground to confirm this voice action.",
              });
            }
            if (clock.currentTimeMillisUnsafe() >= claimed.expiresAtMs) {
              return new ProjectHubConflictError({
                entity: "VoiceProposal",
                id: claimed.proposal.proposalId,
                reason: "Voice action proposal has expired.",
              });
            }
            return null;
          };

          if (action.kind === "send") {
            if (Option.isNone(threadManagementOpt)) {
              return yield* new ProjectHubNotEnabledError({
                projectId: claimed.proposal.target.projectId,
              });
            }
            const threadManagement = threadManagementOpt.value;
            const digest = yield* sha256Hex(
              `${claimed.callId}:${claimed.epoch}:${claimed.proposal.proposalId}`,
            );
            const commandId = CommandId.make(`voice-confirm-${digest.slice(0, 24)}`);
            const messageId = MessageId.make(`voice-msg-${digest.slice(0, 24)}`);
            sendCommandId = commandId;
            sendMessageId = messageId;
            const afterSequence = yield* threadManagement
              .getThreadEventSequence(claimed.proposal.target.coordinatorThreadId)
              .pipe(Effect.orElseSucceed(() => null));

            const syncPrecheckError = assertReadyForImmediateDispatch();
            if (syncPrecheckError !== null) {
              return yield* syncPrecheckError;
            }
            dispatchStarted = true;
            const sentResult = yield* threadManagement
              .sendToThread({
                projectId: claimed.proposal.target.projectId,
                commandId,
                threadId: claimed.proposal.target.coordinatorThreadId,
                messageId,
                text: action.text,
                attachments: [],
                mode: "queue",
                createdBy: "user",
                creationSource: deriveCreationSource(claimed.deviceId),
              })
              .pipe(Effect.result);

            if (sentResult._tag === "Failure") {
              // If the orchestrator already persisted an accepted command receipt (e.g. a post-dispatch
              // projection lookup failed), treat the work as committed and never emit `superseded`.
              const alreadyCommitted = yield* hasAcceptedSendReceipt(commandId);
              if (alreadyCommitted) {
                const fallbackReceipt: ProjectHubVoiceConfirmOutput = {
                  callId: claimed.callId,
                  epoch: claimed.epoch,
                  proposalId: claimed.proposal.proposalId,
                  target: claimed.proposal.target,
                  status: "queued",
                  deliveryId: String(messageId),
                  runId: null,
                };
                committedOutcome = { receipt: fallbackReceipt, confirmedRun: null };
                return committedOutcome;
              }
              return yield* new ProjectHubStorageError({
                operation: "voice.confirm.sendToThread",
                cause: sentResult.failure,
              });
            }

            const sent = sentResult.success;
            const status: "queued" | "started" =
              sent.delivery === "queued" || sent.run.status === "queued" ? "queued" : "started";
            const receipt: ProjectHubVoiceConfirmOutput = {
              callId: claimed.callId,
              epoch: claimed.epoch,
              proposalId: claimed.proposal.proposalId,
              target: claimed.proposal.target,
              status,
              deliveryId: String(sent.message.id),
              runId: sent.run.id,
            };
            committedOutcome = {
              receipt,
              confirmedRun: {
                callId: claimed.callId,
                epoch: claimed.epoch,
                proposalId: claimed.proposal.proposalId,
                target: claimed.proposal.target,
                status,
                deliveryId: receipt.deliveryId,
                runId: sent.run.id,
                trigger: claimed.proposal.trigger,
                afterSequence,
              } satisfies ConfirmedCoordinatorRunEvent,
            };
            return committedOutcome;
          }

          if (Option.isNone(outboxOpt)) {
            return yield* new ProjectHubNotEnabledError({
              projectId: claimed.proposal.target.projectId,
            });
          }
          const outboxItem = yield* findOutboxMessage(
            outboxOpt.value,
            claimed.proposal.target.projectId,
            action.messageId,
          );
          if (outboxItem !== null && isProjectHubMaintainerReviewOutboxMessage(outboxItem)) {
            return yield* new ProjectHubConflictError({
              entity: "OutboxMessage",
              id: outboxItem.id,
              reason: "Sensitive review items must be approved in the Hub, not by voice.",
            });
          }

          const syncPrecheckError = assertReadyForImmediateDispatch();
          if (syncPrecheckError !== null) {
            return yield* syncPrecheckError;
          }
          dispatchStarted = true;
          const answered = yield* outboxOpt.value.answer({
            projectId: claimed.proposal.target.projectId,
            messageId: action.messageId,
            optionId: action.optionId,
            expectedRevision: action.expectedRevision,
            answerChannel: "in_app",
            actor: deriveVoiceOutboxAnswerActor(session),
            ...(action.customText === undefined ? {} : { customText: action.customText }),
          });
          const receipt: ProjectHubVoiceConfirmOutput = {
            callId: claimed.callId,
            epoch: claimed.epoch,
            proposalId: claimed.proposal.proposalId,
            target: claimed.proposal.target,
            status: "queued",
            deliveryId: answered.id,
            runId: null,
          };
          committedOutcome = { receipt, confirmedRun: null };
          return committedOutcome;
        }),
      );

      const finalizeCommitted = Effect.fnUntraced(function* (outcome: {
        readonly receipt: ProjectHubVoiceConfirmOutput;
        readonly confirmedRun: ConfirmedCoordinatorRunEvent | null;
      }) {
        const confirmedAtMs = yield* nowEpochMs;
        const callStillActive = yield* gateMutex.withPermits(1)(
          Effect.gen(function* () {
            removeActiveSlotIfMatches(claimed.callId, claimed.epoch, claimed.proposal.proposalId);
            if (!activeCallEpochs.has(claimedKey)) {
              proposalsById.delete(claimed.proposal.proposalId);
              return false;
            }
            proposalsById.set(claimed.proposal.proposalId, {
              state: "confirmed",
              proposal: claimed.proposal,
              callId: claimed.callId,
              epoch: claimed.epoch,
              sessionId: claimed.sessionId,
              subject: claimed.subject,
              proofKeyThumbprint: claimed.proofKeyThumbprint,
              deviceId: claimed.deviceId,
              receipt: outcome.receipt,
              confirmedAtMs,
            });
            const callLive = input.isCallLive === undefined || input.isCallLive();
            if (callLive) {
              yield* publishEvent({
                callId: claimed.callId,
                epoch: claimed.epoch,
                event: {
                  type: "action.cleared",
                  proposalId: claimed.proposal.proposalId,
                  reason: "confirmed",
                  receipt: outcome.receipt,
                },
              });
            }
            return callLive;
          }),
        );
        if (callStillActive && outcome.confirmedRun !== null) {
          yield* PubSub.publish(confirmedRunPubSub, outcome.confirmedRun).pipe(Effect.asVoid);
        }
      });

      const outcome = yield* executeUnderProjectLock.pipe(
        Effect.onExit((exit) => {
          if (Exit.isSuccess(exit)) {
            return finalizeCommitted(exit.value);
          }
          if (committedOutcome !== null) {
            return finalizeCommitted(committedOutcome);
          }
          if (dispatchStarted) {
            return Effect.gen(function* () {
              const action = claimed.proposal.action;
              if (action.kind === "send" && sendCommandId !== null) {
                const committed = yield* hasAcceptedSendReceipt(sendCommandId);
                if (committed) {
                  yield* finalizeCommitted({
                    receipt: {
                      callId: claimed.callId,
                      epoch: claimed.epoch,
                      proposalId: claimed.proposal.proposalId,
                      target: claimed.proposal.target,
                      status: "queued",
                      deliveryId: sendMessageId === null ? null : String(sendMessageId),
                      runId: null,
                    },
                    confirmedRun: null,
                  });
                  return;
                }
              } else if (action.kind === "outbox_answer" && Option.isSome(outboxOpt)) {
                const item = yield* findOutboxMessage(
                  outboxOpt.value,
                  claimed.proposal.target.projectId,
                  action.messageId,
                );
                const committed =
                  item !== null &&
                  item.answer !== null &&
                  item.answer !== undefined &&
                  (item.answerRevision ?? 0) > action.expectedRevision &&
                  item.answer.optionId === action.optionId &&
                  (action.customText === undefined || item.answer.label === action.customText);
                if (committed) {
                  yield* finalizeCommitted({
                    receipt: {
                      callId: claimed.callId,
                      epoch: claimed.epoch,
                      proposalId: claimed.proposal.proposalId,
                      target: claimed.proposal.target,
                      status: "queued",
                      deliveryId: item.id,
                      runId: null,
                    },
                    confirmedRun: null,
                  });
                  return;
                }
              }

              // Unknown commit status: release the active slot while permanently blocking replay,
              // and never emit `superseded` so the client remains in `uncertain` ("Check in Hub").
              const failedAtMs = yield* nowEpochMs;
              yield* gateMutex.withPermits(1)(
                Effect.gen(function* () {
                  removeActiveSlotIfMatches(
                    claimed.callId,
                    claimed.epoch,
                    claimed.proposal.proposalId,
                  );
                  if (!activeCallEpochs.has(claimedKey)) {
                    proposalsById.delete(claimed.proposal.proposalId);
                    return;
                  }
                  proposalsById.set(claimed.proposal.proposalId, {
                    state: "consumed_failed",
                    proposal: claimed.proposal,
                    callId: claimed.callId,
                    epoch: claimed.epoch,
                    sessionId: claimed.sessionId,
                    subject: claimed.subject,
                    proofKeyThumbprint: claimed.proofKeyThumbprint,
                    deviceId: claimed.deviceId,
                    failedAtMs,
                  });
                  // Automatic confirmations have no client RPC failure to resolve the pending UI.
                  if (claimed.proposal.trigger === "policy") {
                    yield* publishEvent({
                      callId: claimed.callId,
                      epoch: claimed.epoch,
                      event: {
                        type: "action.cleared",
                        proposalId: claimed.proposal.proposalId,
                        reason: "uncertain",
                      },
                    });
                  }
                }),
              );
            });
          }

          const failureOpt = Cause.findErrorOption(exit.cause);
          const failure = Option.getOrUndefined(failureOpt) as
            | ProjectHubDomainError
            | EnvironmentAuthorizationError
            | undefined;
          const clearReason: ProjectHubVoiceProposalClearReason =
            failure?._tag === "ProjectHubConflictError" &&
            failure.reason.toLowerCase().includes("rotated")
              ? "rotated"
              : failure?._tag === "ProjectHubConflictError" &&
                  failure.reason.toLowerCase().includes("expired")
                ? "expired"
                : failure?._tag === "ProjectHubNotEnabledError" ||
                    failure?._tag === "ProjectHubNotFoundError"
                  ? "revoked"
                  : Cause.hasInterruptsOnly(exit.cause)
                    ? "expired"
                    : "superseded";
          return gateMutex.withPermits(1)(
            Effect.gen(function* () {
              removeActiveSlotIfMatches(claimed.callId, claimed.epoch, claimed.proposal.proposalId);
              proposalsById.delete(claimed.proposal.proposalId);
              if (!activeCallEpochs.has(claimedKey)) {
                return;
              }
              yield* publishEvent({
                callId: claimed.callId,
                epoch: claimed.epoch,
                event: {
                  type: "action.cleared",
                  proposalId: claimed.proposal.proposalId,
                  reason: clearReason,
                },
              });
            }),
          );
        }),
      );

      return outcome.receipt;
    },
  );

  const dismiss: ScopedActionGate["Service"]["dismiss"] = Effect.fn("ScopedActionGate.dismiss")(
    function* (input) {
      const resolvedSession = yield* resolveSessionBinding(input.session);
      const nowMs = yield* nowEpochMs;
      return yield* gateMutex.withPermits(1)(
        Effect.gen(function* () {
          const record = proposalsById.get(input.proposalId);
          if (
            record === undefined ||
            record.state !== "staged" ||
            record.callId !== input.callId ||
            record.epoch !== input.epoch ||
            !sessionMatchesBinding(resolvedSession, record)
          ) {
            return false;
          }
          yield* cancelExpiryFiber(record.expiryFiber);
          removeActiveSlotIfMatches(record.callId, record.epoch, input.proposalId);
          proposalsById.set(input.proposalId, {
            state: "dismissed",
            proposal: record.proposal,
            callId: record.callId,
            epoch: record.epoch,
            sessionId: record.sessionId,
            subject: record.subject,
            proofKeyThumbprint: record.proofKeyThumbprint,
            deviceId: record.deviceId,
            createdAtMs: record.createdAtMs,
            expiresAtMs: record.expiresAtMs,
            dismissedAtMs: nowMs,
          });
          yield* publishEvent({
            callId: record.callId,
            epoch: record.epoch,
            event: {
              type: "action.cleared",
              proposalId: input.proposalId,
              reason: "dismissed",
            },
          });
          return true;
        }),
      );
    },
  );

  const restore: ScopedActionGate["Service"]["restore"] = Effect.fn("ScopedActionGate.restore")(
    function* (input) {
      const resolvedSession = yield* resolveSessionBinding(input.session);
      const nowMs = yield* nowEpochMs;

      const candidate = yield* gateMutex.withPermits(1)(
        Effect.gen(function* () {
          const record = proposalsById.get(input.proposalId);
          if (
            record === undefined ||
            record.callId !== input.callId ||
            record.epoch !== input.epoch
          ) {
            return yield* new ProjectHubNotFoundError({
              entity: "VoiceProposal",
              id: input.proposalId,
            });
          }
          if (!sessionMatchesBinding(resolvedSession, record)) {
            return yield* new EnvironmentAuthorizationError({
              message: "Voice action proposal belongs to a different session.",
              ...authScopeRequiredResponse(AuthOrchestrationOperateScope),
            });
          }
          if (record.state !== "dismissed") {
            return yield* new ProjectHubConflictError({
              entity: "VoiceProposal",
              id: input.proposalId,
              reason: "Only a dismissed proposal can be restored.",
            });
          }
          if (nowMs >= record.expiresAtMs) {
            proposalsById.delete(input.proposalId);
            return yield* new ProjectHubConflictError({
              entity: "VoiceProposal",
              id: input.proposalId,
              reason: "Dismissed voice action proposal has expired.",
            });
          }
          const key = callEpochKey(input.callId, input.epoch);
          const occupyingId = activeProposalByCallEpoch.get(key);
          if (occupyingId !== undefined && occupyingId !== input.proposalId) {
            return yield* new ProjectHubConflictError({
              entity: "VoiceProposal",
              id: input.proposalId,
              reason: "Another voice action proposal is already active.",
            });
          }
          return record;
        }),
      );

      yield* verifyTargetHub(candidate.proposal.target);

      return yield* gateMutex.withPermits(1)(
        Effect.gen(function* () {
          const latest = proposalsById.get(input.proposalId);
          if (latest === undefined || latest.state !== "dismissed") {
            return yield* new ProjectHubConflictError({
              entity: "VoiceProposal",
              id: input.proposalId,
              reason: "Voice action proposal state changed while restoring.",
            });
          }
          const ts = yield* nowEpochMs;
          if (ts >= latest.expiresAtMs) {
            proposalsById.delete(input.proposalId);
            return yield* new ProjectHubConflictError({
              entity: "VoiceProposal",
              id: input.proposalId,
              reason: "Dismissed voice action proposal has expired.",
            });
          }
          const key = callEpochKey(input.callId, input.epoch);
          if (activeProposalByCallEpoch.has(key)) {
            return yield* new ProjectHubConflictError({
              entity: "VoiceProposal",
              id: input.proposalId,
              reason: "Another voice action proposal is already active.",
            });
          }
          const visibility = visibilityByCallEpoch.get(key);
          const locked = visibility !== "foreground";
          const restoredProposal: ProjectHubVoiceActionProposal = {
            ...latest.proposal,
            ...(locked ? { locked: true } : { locked: false }),
          };
          const expiryFiber = yield* scheduleProposalExpiry(
            input.proposalId,
            latest.expiresAtMs - ts,
          );
          proposalsById.set(input.proposalId, {
            state: "staged",
            proposal: restoredProposal,
            callId: latest.callId,
            epoch: latest.epoch,
            sessionId: latest.sessionId,
            subject: latest.subject,
            proofKeyThumbprint: latest.proofKeyThumbprint,
            deviceId: latest.deviceId,
            createdAtMs: latest.createdAtMs,
            expiresAtMs: latest.expiresAtMs,
            locked,
            expiryFiber,
          });
          activeProposalByCallEpoch.set(key, input.proposalId);
          yield* publishEvent({
            callId: latest.callId,
            epoch: latest.epoch,
            event: { type: "action.proposed", proposal: restoredProposal },
          });
          return restoredProposal;
        }),
      );
    },
  );

  const setVisibility: ScopedActionGate["Service"]["setVisibility"] = Effect.fn(
    "ScopedActionGate.setVisibility",
  )(function* (input) {
    yield* gateMutex.withPermits(1)(
      Effect.gen(function* () {
        const key = callEpochKey(input.callId, input.epoch);
        activeCallEpochs.add(key);
        visibilityByCallEpoch.set(key, input.state);
        const locked = input.state !== "foreground";
        const activeId = activeProposalByCallEpoch.get(key);
        if (activeId === undefined) return;
        const record = proposalsById.get(activeId);
        if (record === undefined || record.state !== "staged") return;
        if (record.locked === locked) return;
        const nowMs = yield* nowEpochMs;
        if (nowMs >= record.expiresAtMs) {
          yield* clearRecordLocked(record, "expired");
          return;
        }
        record.locked = locked;
        const updatedProposal: ProjectHubVoiceActionProposal = {
          ...record.proposal,
          ...(locked ? { locked: true } : { locked: false }),
        };
        proposalsById.set(activeId, { ...record, proposal: updatedProposal });
        yield* publishEvent({
          callId: record.callId,
          epoch: record.epoch,
          event: { type: "action.proposed", proposal: updatedProposal },
        });
      }),
    );
  });

  const getPendingProposal: ScopedActionGate["Service"]["getPendingProposal"] = Effect.fn(
    "ScopedActionGate.getPendingProposal",
  )(function* (callId, epoch) {
    const nowMs = yield* nowEpochMs;
    return yield* gateMutex.withPermits(1)(
      Effect.gen(function* () {
        const activeId = activeProposalByCallEpoch.get(callEpochKey(callId, epoch));
        if (activeId === undefined) return null;
        const record = proposalsById.get(activeId);
        if (record === undefined || record.state !== "staged") return null;
        if (nowMs >= record.expiresAtMs) {
          yield* clearRecordLocked(record, "expired");
          return null;
        }
        return record.proposal;
      }),
    );
  });

  const followConfirmedRun: ScopedActionGate["Service"]["followConfirmedRun"] = (run) => {
    const reply =
      runFollower === null
        ? Stream.succeed("Action confirmed. Check the Hub thread for the Coordinator response.")
        : buildSpokenTextStreamFromRunEvents(
            runFollower({
              target: run.target,
              runId: run.runId,
              initialStatus: run.status,
              afterSequence: run.afterSequence,
            }),
          );
    return run.trigger === "policy"
      ? Stream.concat(
          Stream.succeed(run.status === "queued" ? "Action queued." : "Action started."),
          reply,
        )
      : reply;
  };

  const subscribeEvents: ScopedActionGate["Service"]["subscribeEvents"] = Effect.map(
    PubSub.subscribe(eventPubSub),
    Stream.fromSubscription,
  );

  const subscribeConfirmedRuns: ScopedActionGate["Service"]["subscribeConfirmedRuns"] = Effect.map(
    PubSub.subscribe(confirmedRunPubSub),
    Stream.fromSubscription,
  );

  const getStats: ScopedActionGate["Service"]["getStats"] = gateMutex.withPermits(1)(
    Effect.sync(() => ({
      totalRecords: proposalsById.size,
      activeSlots: activeProposalByCallEpoch.size,
    })),
  );

  return ScopedActionGate.of({
    stageProposal,
    confirm,
    dismiss,
    restore,
    setVisibility,
    getPendingProposal,
    clearForCall,
    clearForProject,
    followConfirmedRun,
    subscribeEvents,
    subscribeConfirmedRuns,
    getStats,
    events: Stream.fromPubSub(eventPubSub),
    confirmedRuns: Stream.fromPubSub(confirmedRunPubSub),
  });
});

export const layer = Layer.effect(ScopedActionGate, make());

export const layerWithOptions = (options: ScopedActionGateOptions) =>
  Layer.effect(ScopedActionGate, make(options));
