// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect Crypto has no ECDSA signature verification.
import * as NodeCrypto from "node:crypto";
import { computeDpopJwkThumbprint } from "@t3tools/shared/dpop";
import {
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
  authScopeRequiredResponse,
} from "@t3tools/contracts/auth";
import type { AuthSessionId, EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID,
  PROJECT_HUB_MAINTAINER_REVIEW_REJECT_OPTION_ID,
  PROJECT_HUB_VOICE_GRANT_TTL_MS,
  PROJECT_HUB_VOICE_HEARTBEAT_MAX_MISSES,
  PROJECT_HUB_VOICE_MAX_ROSTER_HUBS,
  PROJECT_HUB_VOICE_SUSPENDED_EXPIRY_MS,
  isProjectHubMaintainerReviewOutboxMessageId,
  type ProjectHubVoiceConfirmInput,
  type ProjectHubVoiceConfirmOutput,
  type ProjectHubVoiceHubRef,
  type ProjectHubVoiceOpenInput,
  type ProjectHubVoiceOpenOutput,
  type ProjectHubVoiceProposalClearReason,
  type ProjectHubVoiceSpeechConfig,
  type ProjectHubVoiceSuspendReason,
} from "@t3tools/contracts/projectHub";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import * as ProjectHubConfigService from "../ProjectHubConfigService.ts";
import {
  ProjectHubConflictError,
  ProjectHubNotEnabledError,
  ProjectHubNotFoundError,
  ProjectHubStorageError,
  ProjectHubValidationError,
  type ProjectHubDomainError,
} from "../ProjectHubErrors.ts";
import {
  isoFromEpochMs,
  makeSha256Hasher,
  makeUuidGenerator,
  nowEpochMs,
} from "../projectHubUtils.ts";
import * as ScopedActionGate from "./ScopedActionGate.ts";
import { RealtimeBudget, realtimeCapabilities, type RealtimePlan } from "./RealtimeBudget.ts";
import * as VoiceSessionEngine from "./VoiceSessionEngine.ts";

export type VoiceCallRevocationReason =
  | "access_revoked"
  | "epoch_superseded"
  | "suspended_expired"
  | "revoked"
  | "shutdown";

export class ProjectHubVoiceGrantError extends Schema.TaggedError<ProjectHubVoiceGrantError>()(
  "ProjectHubVoiceGrantError",
  {
    code: Schema.Literals(["unauthorized", "invalid_grant", "epoch_mismatch"]),
    cause: Schema.optionalKey(Schema.Defect()),
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

// The one-use continuation is the challenge. Its registry entry binds the call, device and epoch.
function provesContinuation(
  token: string,
  proof: string | undefined,
  thumbprint: string | undefined,
) {
  if (!thumbprint || !proof) return false;
  const [x, y, signature] = proof.split(".");
  if (!x || !y || !signature) return false;
  const jwk = { kty: "EC", crv: "P-256", x, y } as const;
  if (computeDpopJwkThumbprint(jwk) !== thumbprint) return false;
  try {
    return NodeCrypto.verify(
      "sha256",
      Buffer.from("t3-voice-reconnect:" + token),
      NodeCrypto.createPublicKey({ format: "jwk", key: jwk }),
      Buffer.from(signature, "base64url"),
    );
  } catch {
    return false;
  }
}

export type VoiceCallActorSession = Pick<
  EnvironmentAuth.AuthenticatedSession,
  "sessionId" | "subject" | "method" | "scopes" | "proofKeyThumbprint"
>;

export type VoiceCallHeartbeatTickResult =
  | { readonly kind: "ok" }
  | { readonly kind: "suspended"; readonly reason: "network" }
  | { readonly kind: "expired" };

export interface VoiceCallRegistryStats {
  readonly activeCalls: number;
  readonly pendingGrants: number;
}

export interface ActiveVoiceCallLease {
  readonly reconnectGrant?: string;
  readonly callId: string;
  readonly epoch: number;
  readonly environmentId: EnvironmentId;
  readonly sessionId: AuthSessionId;
  readonly deviceId: string;
  readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
  readonly supportsVoiceAutoRun?: boolean | undefined;
  readonly realtime?: RealtimePlan | undefined;
  readonly speech?: ProjectHubVoiceSpeechConfig | undefined;
  readonly revocation: Deferred.Deferred<VoiceCallRevocationReason>;
  readonly isLive: () => boolean;
  readonly recordHeartbeat: () => Effect.Effect<boolean>;
  readonly checkHeartbeatTick: () => Effect.Effect<VoiceCallHeartbeatTickResult>;
  readonly suspend: (reason: ProjectHubVoiceSuspendReason) => Effect.Effect<boolean>;
  readonly disconnect: () => Effect.Effect<boolean>;
  readonly resume: (
    session: VoiceCallActorSession,
  ) => Effect.Effect<void, ProjectHubVoiceGrantError>;
  readonly end: () => Effect.Effect<void>;
}

export type VoiceCallConfirmExecutor = (input: {
  readonly session: VoiceCallActorSession;
  readonly callId: string;
  readonly epoch: number;
  readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
  readonly request: ProjectHubVoiceConfirmInput;
}) => Effect.Effect<
  ProjectHubVoiceConfirmOutput,
  ProjectHubDomainError | EnvironmentAuthorizationError
>;

export interface CallServiceOptions {
  readonly grantTtlMs?: number;
  readonly heartbeatMaxMisses?: number;
  readonly suspendedExpiryMs?: number;
  readonly confirmExecutor?: VoiceCallConfirmExecutor;
}

export class ProjectHubVoiceCallService extends Context.Service<
  ProjectHubVoiceCallService,
  {
    readonly open: (
      session: VoiceCallActorSession,
      input: ProjectHubVoiceOpenInput,
    ) => Effect.Effect<
      ProjectHubVoiceOpenOutput,
      ProjectHubDomainError | EnvironmentAuthorizationError
    >;
    readonly reconnectSession: (
      callId: string,
      token: string,
    ) => Effect.Effect<VoiceCallActorSession | undefined>;
    readonly redeemGrant: (
      session: VoiceCallActorSession,
      input: {
        readonly nativeReconnect?: boolean;
        readonly reconnectProof?: string | undefined;
        readonly grantToken: string;
        readonly callId: string;
        readonly epoch: number;
        readonly deviceId: string;
      },
    ) => Effect.Effect<ActiveVoiceCallLease, ProjectHubVoiceGrantError>;
    readonly confirm: (
      session: VoiceCallActorSession,
      input: ProjectHubVoiceConfirmInput,
    ) => Effect.Effect<
      ProjectHubVoiceConfirmOutput,
      ProjectHubDomainError | EnvironmentAuthorizationError
    >;
    readonly revoke: (
      callId: string,
      reason: VoiceCallRevocationReason,
      expectedEpoch?: number,
    ) => Effect.Effect<boolean>;
    readonly revokeSession: (
      sessionId: AuthSessionId,
      reason?: VoiceCallRevocationReason,
    ) => Effect.Effect<number>;
    readonly getStats: Effect.Effect<VoiceCallRegistryStats>;
  }
>()("t3/projectHub/voice/CallService/ProjectHubVoiceCallService") {}

interface PendingVoiceGrant extends ScopedActionGate.VoiceSessionBinding {
  readonly grantTokenHash: string;
  readonly callId: string;
  readonly epoch: number;
  readonly deviceId: string;
  readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
  readonly supportsVoiceAutoRun?: boolean | undefined;
  readonly realtime?: RealtimePlan | undefined;
  readonly speech?: ProjectHubVoiceSpeechConfig | undefined;
  readonly expiresAtMs: number;
}

interface ReconnectBinding {
  readonly supportsVoiceAutoRun: boolean | undefined;
  readonly hash: string;
  readonly speech: ProjectHubVoiceSpeechConfig | undefined;
}

type VoiceCallRecord = {
  readonly billing: { kind: "cascade" | "realtime"; budget: RealtimeBudget };
} & (
  | ({
      readonly kind: "grant_pending";
      readonly callId: string;
      readonly epoch: number;
      readonly deviceId: string;
      readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
      readonly grantTokenHash: string;
      readonly grantExpiresAtMs: number;
      readonly expiryFiber: Fiber.Fiber<void, never>;
    } & ScopedActionGate.VoiceSessionBinding)
  | ({
      readonly kind: "live";
      readonly reconnect: ReconnectBinding | undefined;
      readonly callId: string;
      readonly epoch: number;
      readonly deviceId: string;
      readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
      readonly lastHeartbeatAtMs: number;
      readonly missedHeartbeats: number;
      readonly revocation: Deferred.Deferred<VoiceCallRevocationReason>;
    } & ScopedActionGate.VoiceSessionBinding)
  | ({
      readonly kind: "suspended";
      readonly reconnect: ReconnectBinding | undefined;
      readonly callId: string;
      readonly epoch: number;
      readonly deviceId: string;
      readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
      readonly reason: ProjectHubVoiceSuspendReason;
      readonly suspendedAtMs: number;
      readonly expiresAtMs: number;
      readonly revocation: Deferred.Deferred<VoiceCallRevocationReason>;
      readonly expiryFiber: Fiber.Fiber<void, never>;
    } & ScopedActionGate.VoiceSessionBinding)
);

function isForbiddenVoiceSubject(subject: string): boolean {
  const normalized = subject.trim().toLowerCase();
  return (
    normalized.length === 0 ||
    normalized === "guest" ||
    normalized.startsWith("guest:") ||
    normalized === "mcp-client"
  );
}

function assertAuthorizedVoiceSession(
  session: VoiceCallActorSession,
): Effect.Effect<void, EnvironmentAuthorizationError> {
  if (isForbiddenVoiceSubject(session.subject)) {
    return Effect.fail(
      new EnvironmentAuthorizationError({
        message: "Guest and non-interactive credentials cannot use Project Hub voice calls.",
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
  return Effect.void;
}

function hubRefEquals(a: ProjectHubVoiceHubRef, b: ProjectHubVoiceHubRef): boolean {
  return (
    a.environmentId === b.environmentId &&
    a.projectId === b.projectId &&
    a.coordinatorThreadId === b.coordinatorThreadId
  );
}

const make = Effect.fn("ProjectHubVoiceCallService.make")(function* (
  options: CallServiceOptions = {},
) {
  const scope = yield* Scope.Scope;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const voiceEngineOpt = yield* Effect.serviceOption(VoiceSessionEngine.VoiceSessionEngine);
  const actionGateOpt = yield* Effect.serviceOption(ScopedActionGate.ScopedActionGate);
  const projectStoreOpt = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const sessionStoreOpt = yield* Effect.serviceOption(SessionStore.SessionStore);
  const orchestrationEventsOpt = yield* Effect.serviceOption(
    OrchestrationEventStore.OrchestrationEventStore,
  );
  const random = yield* SecureRandom.SecureRandom;
  const nextUuid = yield* makeUuidGenerator;
  const sha256Hex = yield* makeSha256Hasher;

  const grantTtlMs = options.grantTtlMs ?? PROJECT_HUB_VOICE_GRANT_TTL_MS;
  const heartbeatMaxMisses = options.heartbeatMaxMisses ?? PROJECT_HUB_VOICE_HEARTBEAT_MAX_MISSES;
  const suspendedExpiryMs = options.suspendedExpiryMs ?? PROJECT_HUB_VOICE_SUSPENDED_EXPIRY_MS;

  const environmentId = yield* serverEnvironment.getEnvironmentId;
  const mutex = yield* Semaphore.make(1);
  const calls = new Map<string, VoiceCallRecord>();
  const overlapsPaidCall = (callId: string, roster: readonly ProjectHubVoiceHubRef[]) => {
    for (const other of calls.values()) {
      if (
        other.callId === callId ||
        other.billing.kind === "cascade" ||
        other.billing.budget.reason ||
        (other.kind === "suspended" && other.reason === "network")
      )
        continue;
      if (other.roster.some((hub) => roster.some((ref) => ref.projectId === hub.projectId)))
        return true;
    }
    return false;
  };
  const pendingGrants = new Map<string, PendingVoiceGrant>();

  // Advertise projectHubVoiceV1 only when a real VoiceSessionEngine is installed in this scope.
  if (
    Option.isSome(voiceEngineOpt) &&
    Object.hasOwn(serverEnvironment, "registerProjectHubVoice")
  ) {
    yield* serverEnvironment.registerProjectHubVoice ?? Effect.void;
  }

  const resolveSessionBinding = Effect.fnUntraced(function* (
    session: VoiceCallActorSession,
  ): Effect.fn.Return<ScopedActionGate.ResolvedVoiceSessionBinding> {
    if (ScopedActionGate.hasProofKeyThumbprint(session.proofKeyThumbprint)) {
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

  const mintGrantToken = Effect.fnUntraced(function* () {
    const bytes = yield* random.randomBytes(32);
    return Buffer.from(bytes).toString("base64url");
  });

  const verifyHubRef = Effect.fn("ProjectHubVoiceCallService.verifyHubRef")(function* (
    ref: ProjectHubVoiceHubRef,
  ) {
    if (ref.environmentId !== environmentId) {
      return yield* new ProjectHubValidationError({
        field: "roster.environmentId",
        reason: "Voice calls only support Hubs on the authenticated environment.",
      });
    }
    if (Option.isSome(projectStoreOpt)) {
      const projectOpt = yield* projectStoreOpt.value
        .get(ref.projectId)
        .pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "voice.lookupProject", cause }),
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
        reason: "Coordinator thread ID does not match the current Hub Coordinator.",
      });
    }
  });

  const verifyRoster = Effect.fn("ProjectHubVoiceCallService.verifyRoster")(function* (
    roster: ReadonlyArray<ProjectHubVoiceHubRef>,
  ) {
    if (roster.length === 0 || roster.length > PROJECT_HUB_VOICE_MAX_ROSTER_HUBS) {
      return yield* new ProjectHubValidationError({
        field: "roster",
        reason: `Roster must include between 1 and ${PROJECT_HUB_VOICE_MAX_ROSTER_HUBS} distinct Hubs.`,
      });
    }
    const seenProjects = new Set<ProjectId>();
    for (const ref of roster) {
      if (seenProjects.has(ref.projectId)) {
        return yield* new ProjectHubValidationError({
          field: "roster",
          reason: "Roster cannot contain duplicate Hubs.",
        });
      }
      seenProjects.add(ref.projectId);
      yield* verifyHubRef(ref);
    }
  });

  const cancelExpiryFiber = (fiber: Fiber.Fiber<void, never>) =>
    Fiber.interrupt(fiber).pipe(Effect.forkIn(scope), Effect.asVoid);

  const clearActionProposals = (
    callId: string,
    reason: ProjectHubVoiceProposalClearReason,
    expectedEpoch?: number,
  ) =>
    Option.isSome(actionGateOpt)
      ? actionGateOpt.value.clearForCall(callId, reason, expectedEpoch).pipe(Effect.ignore)
      : Effect.void;

  const mapRevocationToClearReason = (
    reason: VoiceCallRevocationReason,
  ): ProjectHubVoiceProposalClearReason => {
    switch (reason) {
      case "epoch_superseded":
        return "superseded";
      case "suspended_expired":
        return "expired";
      case "access_revoked":
      case "revoked":
        return "revoked";
      case "shutdown":
        return "ended";
    }
  };

  const revokeCallLocked = Effect.fnUntraced(function* (
    callId: string,
    reason: VoiceCallRevocationReason,
    expectedEpoch?: number,
    skipInterruptExpiryFiber = false,
  ) {
    const current = calls.get(callId);
    if (current === undefined) return false;
    if (expectedEpoch !== undefined && current.epoch !== expectedEpoch) return false;
    calls.delete(callId);
    if (current.kind === "grant_pending") {
      pendingGrants.delete(current.grantTokenHash);
      if (!skipInterruptExpiryFiber) {
        yield* cancelExpiryFiber(current.expiryFiber);
      }
    } else {
      if (current.kind === "suspended" && !skipInterruptExpiryFiber) {
        yield* cancelExpiryFiber(current.expiryFiber);
      }
      yield* Deferred.succeed(current.revocation, reason).pipe(Effect.ignore);
    }
    yield* clearActionProposals(callId, mapRevocationToClearReason(reason), current.epoch);
    return true;
  });

  const scheduleGrantExpiry = (callId: string, epoch: number, grantTokenHash: string) =>
    Effect.sleep(Duration.millis(grantTtlMs)).pipe(
      Effect.andThen(
        mutex.withPermits(1)(
          Effect.sync(() => {
            const grant = pendingGrants.get(grantTokenHash);
            if (grant !== undefined && grant.callId === callId && grant.epoch === epoch) {
              pendingGrants.delete(grantTokenHash);
            }
            const current = calls.get(callId);
            if (
              current !== undefined &&
              current.kind === "grant_pending" &&
              current.epoch === epoch &&
              current.grantTokenHash === grantTokenHash
            ) {
              calls.delete(callId);
            }
          }),
        ),
      ),
      Effect.ignore,
      Effect.forkIn(scope),
    );

  const scheduleSuspendedExpiry = (callId: string, epoch: number, delayMs: number) =>
    Effect.sleep(Duration.millis(Math.max(0, delayMs))).pipe(
      Effect.andThen(
        mutex.withPermits(1)(
          Effect.gen(function* () {
            const current = calls.get(callId);
            if (current === undefined || current.kind !== "suspended" || current.epoch !== epoch) {
              return;
            }
            const ts = yield* nowEpochMs;
            if (ts < current.expiresAtMs) return;
            yield* revokeCallLocked(callId, "suspended_expired", epoch, true);
          }),
        ),
      ),
      Effect.ignore,
      Effect.forkIn(scope),
    );

  const transitionLiveToSuspendedLocked = Effect.fnUntraced(function* (
    current: Extract<VoiceCallRecord, { readonly kind: "live" }>,
    reason: ProjectHubVoiceSuspendReason,
    ts: number,
  ) {
    const expiryFiber = yield* scheduleSuspendedExpiry(
      current.callId,
      current.epoch,
      suspendedExpiryMs,
    );
    calls.set(current.callId, {
      kind: "suspended",
      billing: current.billing,
      reconnect: current.reconnect,
      callId: current.callId,
      epoch: current.epoch,
      sessionId: current.sessionId,
      subject: current.subject,
      proofKeyThumbprint: current.proofKeyThumbprint,
      deviceId: current.deviceId,
      roster: current.roster,
      reason,
      suspendedAtMs: ts,
      expiresAtMs: ts + suspendedExpiryMs,
      revocation: current.revocation,
      expiryFiber,
    });
    yield* clearActionProposals(current.callId, "suspended", current.epoch);
  });

  const revoke: ProjectHubVoiceCallService["Service"]["revoke"] = Effect.fn(
    "ProjectHubVoiceCallService.revoke",
  )(function* (callId, reason, expectedEpoch) {
    return yield* mutex.withPermits(1)(revokeCallLocked(callId, reason, expectedEpoch));
  });

  const revokeSession: ProjectHubVoiceCallService["Service"]["revokeSession"] = Effect.fn(
    "ProjectHubVoiceCallService.revokeSession",
  )(function* (sessionId, reason = "access_revoked") {
    return yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        let count = 0;
        for (const [callId, record] of Array.from(calls.entries())) {
          if (record.sessionId === sessionId) {
            if (yield* revokeCallLocked(callId, reason)) {
              count += 1;
            }
          }
        }
        return count;
      }),
    );
  });

  const revokeCallsForProject = Effect.fnUntraced(function* (
    projectId: ProjectId,
    reason: VoiceCallRevocationReason = "access_revoked",
  ) {
    yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        for (const [callId, record] of Array.from(calls.entries())) {
          if (record.roster.some((ref) => ref.projectId === projectId)) {
            yield* revokeCallLocked(callId, reason, record.epoch);
          }
        }
      }),
    );
  });

  const revalidateActiveCallsForProject = Effect.fnUntraced(function* (projectId: ProjectId) {
    const candidates: Array<{
      readonly callId: string;
      readonly epoch: number;
      readonly ref: ProjectHubVoiceHubRef;
    }> = [];
    for (const [callId, record] of calls.entries()) {
      const matched = record.roster.find((ref) => ref.projectId === projectId);
      if (matched !== undefined) {
        candidates.push({ callId, epoch: record.epoch, ref: matched });
      }
    }
    for (const candidate of candidates) {
      const result = yield* verifyHubRef(candidate.ref).pipe(Effect.result);
      if (result._tag === "Failure") {
        yield* revoke(candidate.callId, "access_revoked", candidate.epoch);
      }
    }
  });

  // Immediately revoke active voice calls if their session is revoked.
  if (Option.isSome(sessionStoreOpt)) {
    yield* sessionStoreOpt.value.streamChanges.pipe(
      Stream.runForEach(
        Effect.fnUntraced(function* (change) {
          if (change.type !== "clientRemoved") return;
          // Removing the last socket of an expired Connect session also emits clientRemoved.
          if (
            Array.from(calls.values()).some(
              (record) =>
                record.sessionId === change.sessionId &&
                record.kind !== "grant_pending" &&
                record.reconnect,
            )
          ) {
            const live = yield* sessionStoreOpt.value
              .resolveLiveSession(change.sessionId)
              .pipe(Effect.orElseSucceed(() => undefined));
            if (live && live.sessionId !== change.sessionId) return;
          }
          yield* revokeSession(change.sessionId, "access_revoked");
        }),
      ),
      Effect.ignore,
      Effect.forkIn(scope),
    );
  }

  // Immediately revoke active voice calls if a rostered Hub is disabled, handed off, or rotated.
  yield* configService.changes.pipe(
    Stream.runForEach((signal) =>
      signal.area === "config" ? revalidateActiveCallsForProject(signal.projectId) : Effect.void,
    ),
    Effect.ignore,
    Effect.forkIn(scope),
  );

  // Immediately revoke active voice calls when a rostered project is durably deleted.
  if (
    Option.isSome(orchestrationEventsOpt) &&
    typeof orchestrationEventsOpt.value.streamProjectedApplicationEvents === "function"
  ) {
    const eventStore = orchestrationEventsOpt.value;
    const afterSequence = yield* eventStore.latestApplicationSequence.pipe(
      Effect.orElseSucceed(() => 0),
    );
    yield* eventStore
      .streamProjectedApplicationEvents({
        afterSequence,
        filter: (event) =>
          "aggregateKind" in event &&
          event.aggregateKind === "project" &&
          event.type === "project.deleted",
        project: (event) => ({
          sequence: event.sequence,
          projectId: ("aggregateKind" in event ? event.aggregateId : "") as ProjectId,
        }),
      })
      .pipe(
        Stream.runForEach((deleted) => revokeCallsForProject(deleted.projectId, "access_revoked")),
        Effect.ignore,
        Effect.forkIn(scope),
      );
  }

  yield* Scope.addFinalizer(
    scope,
    mutex.withPermits(1)(
      Effect.gen(function* () {
        for (const callId of Array.from(calls.keys())) {
          yield* revokeCallLocked(callId, "shutdown");
        }
        pendingGrants.clear();
      }),
    ),
  );

  const open = Effect.fn("ProjectHubVoiceCallService.open")(function* (
    session: VoiceCallActorSession,
    input: ProjectHubVoiceOpenInput,
    expectedEpoch?: number,
  ) {
    yield* assertAuthorizedVoiceSession(session);
    if (Option.isNone(voiceEngineOpt)) {
      return yield* new ProjectHubNotEnabledError({
        projectId: input.roster[0]?.projectId ?? "project-hub-voice",
      });
    }
    const voiceEngine = voiceEngineOpt.value;
    yield* verifyRoster(input.roster);
    if (voiceEngine.validateSpeechConfig !== undefined) {
      yield* voiceEngine.validateSpeechConfig(input.speech).pipe(
        Effect.mapError(
          (error) =>
            new ProjectHubValidationError({
              field: "speech",
              reason: error.reason,
            }),
        ),
      );
    }
    const resolvedSession = yield* resolveSessionBinding(session);

    const consent = input.speech?.consentOpenAIRealtimeAndCascade === true;
    const available =
      consent && voiceEngine.realtimeAvailable ? yield* voiceEngine.realtimeAvailable : undefined;
    const grantToken = yield* mintGrantToken();
    const grantTokenHash = yield* sha256Hex(grantToken);
    const nowMs = yield* nowEpochMs;
    const expiresAtMs = nowMs + grantTtlMs;

    return yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        let callId: string;
        let epoch: number;

        if (input.callId === undefined) {
          callId = `voice-call-${yield* nextUuid()}`;
          epoch = 1;
        } else {
          const existing = calls.get(input.callId);
          if (
            existing === undefined ||
            (expectedEpoch !== undefined && existing.epoch !== expectedEpoch) ||
            !ScopedActionGate.sessionMatchesBinding(resolvedSession, existing)
          ) {
            return yield* new ProjectHubNotFoundError({
              entity: "VoiceCall",
              id: input.callId,
            });
          }
          if (existing.kind === "grant_pending" && nowMs > existing.grantExpiresAtMs) {
            yield* revokeCallLocked(existing.callId, "revoked", existing.epoch);
            return yield* new ProjectHubNotFoundError({
              entity: "VoiceCall",
              id: input.callId,
            });
          }
          if (existing.kind === "suspended" && nowMs >= existing.expiresAtMs) {
            yield* revokeCallLocked(existing.callId, "suspended_expired", existing.epoch);
            return yield* new ProjectHubNotFoundError({
              entity: "VoiceCall",
              id: input.callId,
            });
          }
          callId = existing.callId;
          epoch = existing.epoch + 1;

          // Invalidate the prior epoch (pending grant, suspended window, or active device socket) immediately.
          if (existing.kind === "grant_pending") {
            pendingGrants.delete(existing.grantTokenHash);
            yield* cancelExpiryFiber(existing.expiryFiber);
          } else {
            if (existing.kind === "suspended") {
              yield* cancelExpiryFiber(existing.expiryFiber);
            }
            yield* Deferred.succeed(existing.revocation, "epoch_superseded").pipe(Effect.ignore);
          }
          yield* clearActionProposals(existing.callId, "superseded", existing.epoch);
        }

        const verifiedRoster = [...input.roster];
        const budget = calls.get(callId)?.billing.budget ?? new RealtimeBudget(nowMs);
        if (epoch > 1) budget.reconnect();
        if (available === false) budget.stop("missing-key");
        if (available && overlapsPaidCall(callId, verifiedRoster)) budget.stop("paid-call-active");
        const realtime =
          available !== undefined
            ? {
                budget,
                limits: Effect.forEach(verifiedRoster, (ref) =>
                  configService.get(ref.projectId),
                ).pipe(
                  Effect.map((configs) => ({
                    minutes: Math.min(...configs.map((c) => c?.voiceCallMinutes ?? 10)),
                    usd: Math.min(...configs.map((c) => c?.voiceCallUsd ?? 1)),
                  })),
                  Effect.orElseSucceed(() => ({ minutes: 0, usd: 0 })),
                ),
              }
            : undefined;
        const grant: PendingVoiceGrant = {
          realtime,
          grantTokenHash,
          callId,
          epoch,
          sessionId: resolvedSession.sessionId,
          subject: resolvedSession.subject,
          proofKeyThumbprint: resolvedSession.proofKeyThumbprint,
          deviceId: input.deviceId,
          roster: verifiedRoster,
          supportsVoiceAutoRun: input.supportsVoiceAutoRun,
          ...(input.speech === undefined ? {} : { speech: input.speech }),
          expiresAtMs,
        };
        const expiryFiber = yield* scheduleGrantExpiry(callId, epoch, grantTokenHash);
        pendingGrants.set(grantTokenHash, grant);
        calls.set(callId, {
          kind: "grant_pending",
          billing: { kind: realtime ? "realtime" : "cascade", budget },
          callId,
          epoch,
          sessionId: resolvedSession.sessionId,
          subject: resolvedSession.subject,
          proofKeyThumbprint: resolvedSession.proofKeyThumbprint,
          deviceId: input.deviceId,
          roster: verifiedRoster,
          grantTokenHash,
          grantExpiresAtMs: expiresAtMs,
          expiryFiber,
        });

        return {
          callId,
          epoch,
          grantToken,
          expiresAt: isoFromEpochMs(expiresAtMs),
          roster: verifiedRoster,
          capabilities: !realtime
            ? voiceEngine.capabilities
            : budget.reason
              ? { ...voiceEngine.capabilities, fallbackReason: budget.reason }
              : realtimeCapabilities,
        } satisfies ProjectHubVoiceOpenOutput;
      }),
    );
  });

  const reconnectSession = Effect.fn("ProjectHubVoiceCallService.reconnectSession")(function* (
    callId: string,
    token: string,
  ) {
    const record = calls.get(callId);
    if (
      !record ||
      record.kind === "grant_pending" ||
      !record.reconnect ||
      record.reconnect.hash !== (yield* sha256Hex(token)) ||
      Option.isNone(sessionStoreOpt)
    )
      return;
    if (record.kind === "suspended" && record.expiresAtMs <= (yield* nowEpochMs)) return;
    const live = yield* sessionStoreOpt.value
      .resolveLiveSession(record.sessionId)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (!live || live.subject !== record.subject) return;
    return {
      sessionId: live.sessionId,
      subject: live.subject,
      method: live.method,
      scopes: live.scopes,
      ...(live.proofKeyThumbprint !== null ? { proofKeyThumbprint: live.proofKeyThumbprint } : {}),
    } satisfies VoiceCallActorSession;
  });

  const redeemGrant: ProjectHubVoiceCallService["Service"]["redeemGrant"] = Effect.fn(
    "ProjectHubVoiceCallService.redeemGrant",
  )(function* (session, input) {
    const authResult = yield* assertAuthorizedVoiceSession(session).pipe(Effect.result);
    if (authResult._tag === "Failure") {
      return yield* new ProjectHubVoiceGrantError({
        code: "unauthorized",
        reason: authResult.failure.message,
      });
    }
    if (Option.isNone(voiceEngineOpt)) {
      return yield* new ProjectHubVoiceGrantError({
        code: "invalid_grant",
        reason: "Project Hub voice session engine is unavailable.",
      });
    }

    const resolvedSession = yield* resolveSessionBinding(session);
    let grantTokenHash = yield* sha256Hex(input.grantToken);
    const previous = calls.get(input.callId);
    // Only the current device can exchange its continuation for a fresh single-use grant.
    // open checks the epoch again under the mutex after authorization and roster verification.
    if (
      input.nativeReconnect &&
      previous &&
      previous.kind !== "grant_pending" &&
      previous.reconnect?.hash === grantTokenHash &&
      previous.deviceId === input.deviceId &&
      previous.epoch + 1 === input.epoch &&
      provesContinuation(input.grantToken, input.reconnectProof, previous.proofKeyThumbprint) &&
      ScopedActionGate.sessionMatchesBinding(resolvedSession, previous)
    ) {
      const next = yield* open(
        session,
        {
          callId: previous.callId,
          deviceId: previous.deviceId,
          roster: previous.roster,
          ...(previous.reconnect.supportsVoiceAutoRun !== undefined
            ? { supportsVoiceAutoRun: previous.reconnect.supportsVoiceAutoRun }
            : {}),
          ...(previous.reconnect.speech ? { speech: previous.reconnect.speech } : {}),
        },
        previous.epoch,
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubVoiceGrantError({
              code: "invalid_grant",
              reason: "Voice continuation expired.",
              cause,
            }),
        ),
      );
      grantTokenHash = yield* sha256Hex(next.grantToken);
    }
    const nowMs = yield* nowEpochMs;

    const claimed = yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        const grant = pendingGrants.get(grantTokenHash);
        if (grant === undefined) {
          return yield* new ProjectHubVoiceGrantError({
            code: "invalid_grant",
            reason: "Voice call grant is invalid or has already been used.",
          });
        }
        // Single-use: consume immediately even if a downstream validation check fails.
        pendingGrants.delete(grantTokenHash);

        if (nowMs > grant.expiresAtMs) {
          yield* revokeCallLocked(grant.callId, "revoked", grant.epoch);
          return yield* new ProjectHubVoiceGrantError({
            code: "invalid_grant",
            reason: "Voice call grant has expired.",
          });
        }

        if (grant.callId !== input.callId || grant.epoch !== input.epoch) {
          yield* revokeCallLocked(grant.callId, "revoked", grant.epoch);
          return yield* new ProjectHubVoiceGrantError({
            code: "epoch_mismatch",
            reason: "Voice call grant does not match the requested call or epoch.",
          });
        }

        if (
          !ScopedActionGate.sessionMatchesBinding(resolvedSession, grant) ||
          grant.deviceId !== input.deviceId
        ) {
          yield* revokeCallLocked(grant.callId, "revoked", grant.epoch);
          return yield* new ProjectHubVoiceGrantError({
            code: "unauthorized",
            reason: "Voice call grant is bound to a different session or device.",
          });
        }

        const record = calls.get(grant.callId);
        if (
          record === undefined ||
          record.kind !== "grant_pending" ||
          record.epoch !== grant.epoch ||
          record.grantTokenHash !== grantTokenHash
        ) {
          return yield* new ProjectHubVoiceGrantError({
            code: "epoch_mismatch",
            reason: "Voice call grant has been superseded.",
          });
        }

        return grant;
      }),
    );

    // Recheck live roster access before transitioning the call to live.
    const rosterResult = yield* verifyRoster(claimed.roster).pipe(Effect.result);
    if (rosterResult._tag === "Failure") {
      yield* revoke(claimed.callId, "access_revoked", claimed.epoch);
      return yield* new ProjectHubVoiceGrantError({
        code: "unauthorized",
        reason: rosterResult.failure.message,
      });
    }

    const reconnectGrant =
      input.nativeReconnect &&
      resolvedSession.proofKeyVerified &&
      ScopedActionGate.hasProofKeyThumbprint(claimed.proofKeyThumbprint) &&
      resolvedSession.proofKeyThumbprint === claimed.proofKeyThumbprint
        ? yield* mintGrantToken()
        : undefined;
    const reconnect = reconnectGrant
      ? {
          hash: yield* sha256Hex(reconnectGrant),
          speech: claimed.speech,
          supportsVoiceAutoRun: claimed.supportsVoiceAutoRun,
        }
      : undefined;
    const revocation = yield* Deferred.make<VoiceCallRevocationReason>();
    const activated = yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        const record = calls.get(claimed.callId);
        if (
          record === undefined ||
          record.kind !== "grant_pending" ||
          record.epoch !== claimed.epoch
        ) {
          return yield* new ProjectHubVoiceGrantError({
            code: "epoch_mismatch",
            reason: "Voice call epoch was superseded during activation.",
          });
        }
        yield* cancelExpiryFiber(record.expiryFiber);
        calls.set(claimed.callId, {
          kind: "live",
          billing: record.billing,
          reconnect,
          callId: claimed.callId,
          epoch: claimed.epoch,
          sessionId: resolvedSession.sessionId,
          subject: claimed.subject,
          proofKeyThumbprint: claimed.proofKeyThumbprint,
          deviceId: claimed.deviceId,
          roster: claimed.roster,
          lastHeartbeatAtMs: nowMs,
          missedHeartbeats: 0,
          revocation,
        });
        return {
          ...claimed,
          sessionId: resolvedSession.sessionId,
        };
      }),
    );

    const lease: ActiveVoiceCallLease = {
      ...(reconnectGrant ? { reconnectGrant } : {}),
      callId: activated.callId,
      realtime: activated.realtime,
      epoch: activated.epoch,
      environmentId,
      sessionId: activated.sessionId,
      deviceId: activated.deviceId,
      roster: activated.roster,
      supportsVoiceAutoRun: activated.supportsVoiceAutoRun,
      ...(activated.speech === undefined ? {} : { speech: activated.speech }),
      revocation,
      isLive: () => {
        const current = calls.get(activated.callId);
        return current?.kind === "live" && current.epoch === activated.epoch;
      },
      recordHeartbeat: Effect.fn("ProjectHubVoiceCallService.recordHeartbeat")(function* () {
        // Re-verify project & Hub access on every heartbeat so deleted/disabled projects cannot linger.
        const rosterCheck = yield* verifyRoster(activated.roster).pipe(Effect.result);
        if (rosterCheck._tag === "Failure") {
          yield* revoke(activated.callId, "access_revoked", activated.epoch);
          return false;
        }
        const ts = yield* nowEpochMs;
        return yield* mutex.withPermits(1)(
          Effect.sync(() => {
            const current = calls.get(activated.callId);
            if (current?.kind !== "live" || current.epoch !== activated.epoch) {
              return false;
            }
            calls.set(activated.callId, {
              ...current,
              lastHeartbeatAtMs: ts,
              missedHeartbeats: 0,
            });
            return true;
          }),
        );
      }),
      checkHeartbeatTick: Effect.fn("ProjectHubVoiceCallService.checkHeartbeatTick")(function* () {
        const ts = yield* nowEpochMs;
        return yield* mutex.withPermits(1)(
          Effect.gen(function* () {
            const current = calls.get(activated.callId);
            if (current === undefined || current.epoch !== activated.epoch) {
              return { kind: "expired" } satisfies VoiceCallHeartbeatTickResult;
            }
            if (current.kind === "grant_pending") {
              return { kind: "expired" } satisfies VoiceCallHeartbeatTickResult;
            }
            if (current.kind === "suspended") {
              if (ts >= current.expiresAtMs) {
                yield* revokeCallLocked(activated.callId, "suspended_expired", activated.epoch);
                return { kind: "expired" } satisfies VoiceCallHeartbeatTickResult;
              }
              return { kind: "ok" } satisfies VoiceCallHeartbeatTickResult;
            }
            const nextMisses = current.missedHeartbeats + 1;
            if (nextMisses >= heartbeatMaxMisses) {
              yield* transitionLiveToSuspendedLocked(current, "network", ts);
              return {
                kind: "suspended",
                reason: "network",
              } satisfies VoiceCallHeartbeatTickResult;
            }
            calls.set(activated.callId, {
              ...current,
              missedHeartbeats: nextMisses,
            });
            return { kind: "ok" } satisfies VoiceCallHeartbeatTickResult;
          }),
        );
      }),
      suspend: Effect.fn("ProjectHubVoiceCallService.suspend")(function* (reason) {
        const ts = yield* nowEpochMs;
        return yield* mutex.withPermits(1)(
          Effect.gen(function* () {
            const current = calls.get(activated.callId);
            if (current?.kind !== "live" || current.epoch !== activated.epoch) {
              return false;
            }
            yield* transitionLiveToSuspendedLocked(current, reason, ts);
            return true;
          }),
        );
      }),
      disconnect: Effect.fn("ProjectHubVoiceCallService.disconnect")(function* () {
        const ts = yield* nowEpochMs;
        return yield* mutex.withPermits(1)(
          Effect.gen(function* () {
            const current = calls.get(activated.callId);
            if (current === undefined || current.epoch !== activated.epoch) {
              return false;
            }
            if (current.kind === "suspended") {
              return true;
            }
            if (current.kind !== "live") {
              return false;
            }
            yield* transitionLiveToSuspendedLocked(current, "network", ts);
            return true;
          }),
        );
      }),
      resume: Effect.fn("ProjectHubVoiceCallService.resume")(function* (resumeSession) {
        const authCheck = yield* assertAuthorizedVoiceSession(resumeSession).pipe(Effect.result);
        if (authCheck._tag === "Failure") {
          yield* revoke(activated.callId, "access_revoked", activated.epoch);
          return yield* new ProjectHubVoiceGrantError({
            code: "unauthorized",
            reason: authCheck.failure.message,
          });
        }
        const resolvedResume = yield* resolveSessionBinding(resumeSession);
        const ts = yield* nowEpochMs;
        const current = calls.get(activated.callId);
        if (
          current === undefined ||
          current.epoch !== activated.epoch ||
          current.kind !== "suspended"
        ) {
          return yield* new ProjectHubVoiceGrantError({
            code: "epoch_mismatch",
            reason: "Voice call is not in a resumable suspended state.",
          });
        }
        if (!ScopedActionGate.sessionMatchesBinding(resolvedResume, current)) {
          return yield* new ProjectHubVoiceGrantError({
            code: "unauthorized",
            reason: "Session mismatch on voice call resume.",
          });
        }
        if (ts >= current.expiresAtMs) {
          yield* revoke(activated.callId, "suspended_expired", activated.epoch);
          return yield* new ProjectHubVoiceGrantError({
            code: "invalid_grant",
            reason: "Suspended voice call has expired.",
          });
        }
        const rosterCheck = yield* verifyRoster(current.roster).pipe(Effect.result);
        if (rosterCheck._tag === "Failure") {
          yield* revoke(activated.callId, "access_revoked", activated.epoch);
          return yield* new ProjectHubVoiceGrantError({
            code: "unauthorized",
            reason: rosterCheck.failure.message,
          });
        }
        yield* mutex.withPermits(1)(
          Effect.gen(function* () {
            const latest = calls.get(activated.callId);
            if (latest?.kind !== "suspended" || latest.epoch !== activated.epoch) {
              return yield* new ProjectHubVoiceGrantError({
                code: "epoch_mismatch",
                reason: "Voice call state changed during resume.",
              });
            }
            if (
              latest.billing.kind === "realtime" &&
              overlapsPaidCall(latest.callId, latest.roster)
            )
              latest.billing.budget.stop("paid-call-active");
            yield* cancelExpiryFiber(latest.expiryFiber);
            calls.set(activated.callId, {
              kind: "live",
              billing: latest.billing,
              reconnect: latest.reconnect,
              callId: latest.callId,
              epoch: latest.epoch,
              sessionId: resolvedResume.sessionId,
              subject: latest.subject,
              proofKeyThumbprint: latest.proofKeyThumbprint,
              deviceId: latest.deviceId,
              roster: latest.roster,
              lastHeartbeatAtMs: ts,
              missedHeartbeats: 0,
              revocation: latest.revocation,
            });
          }),
        );
      }),
      end: () =>
        mutex.withPermits(1)(
          Effect.gen(function* () {
            const current = calls.get(activated.callId);
            if (current === undefined || current.epoch !== activated.epoch) {
              return;
            }
            calls.delete(activated.callId);
            if (current.kind === "suspended") {
              yield* cancelExpiryFiber(current.expiryFiber);
            }
            yield* clearActionProposals(activated.callId, "ended", activated.epoch);
          }),
        ),
    };

    return lease;
  });

  const assertLiveCallForConfirmLocked = Effect.fnUntraced(function* (
    resolvedSession: ScopedActionGate.ResolvedVoiceSessionBinding,
    input: ProjectHubVoiceConfirmInput,
  ) {
    const record = calls.get(input.callId);
    if (record === undefined) {
      return yield* new ProjectHubNotFoundError({ entity: "VoiceCall", id: input.callId });
    }
    if (!ScopedActionGate.sessionMatchesBinding(resolvedSession, record)) {
      return yield* new EnvironmentAuthorizationError({
        message: "Voice call belongs to a different authenticated session.",
        ...authScopeRequiredResponse(AuthOrchestrationOperateScope),
      });
    }
    if (input.deviceId !== undefined && input.deviceId !== record.deviceId) {
      return yield* new EnvironmentAuthorizationError({
        message: "Voice call is bound to a different active device.",
        ...authScopeRequiredResponse(AuthOrchestrationOperateScope),
      });
    }
    if (record.epoch !== input.epoch) {
      return yield* new ProjectHubConflictError({
        entity: "VoiceCall",
        id: input.callId,
        reason: "Voice call epoch is stale.",
      });
    }
    if (record.kind !== "live") {
      return yield* new ProjectHubConflictError({
        entity: "VoiceCall",
        id: input.callId,
        reason: `Voice call is not live (current state: ${record.kind}).`,
      });
    }
    const targetInRoster = record.roster.some((ref) => hubRefEquals(ref, input.target));
    if (!targetInRoster) {
      return yield* new ProjectHubValidationError({
        field: "target",
        reason: "Confirmed target Hub is not part of this voice call roster.",
      });
    }
    return record;
  });

  const confirm: ProjectHubVoiceCallService["Service"]["confirm"] = Effect.fn(
    "ProjectHubVoiceCallService.confirm",
  )(function* (session, input) {
    yield* assertAuthorizedVoiceSession(session);

    if (
      input.action.kind === "outbox_answer" &&
      (isProjectHubMaintainerReviewOutboxMessageId(input.action.messageId) ||
        input.action.optionId === PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID ||
        input.action.optionId === PROJECT_HUB_MAINTAINER_REVIEW_REJECT_OPTION_ID)
    ) {
      for (const required of [AuthEnvironmentMaintainScope, AuthAccessWriteScope] as const) {
        if (!session.scopes.includes(required)) {
          return yield* new EnvironmentAuthorizationError({
            message: `Maintainer review answers require scope: ${required}.`,
            ...authScopeRequiredResponse(required),
          });
        }
      }
    }

    const resolvedSession = yield* resolveSessionBinding(session);
    const active = yield* mutex.withPermits(1)(
      assertLiveCallForConfirmLocked(resolvedSession, input),
    );

    // Re-verify ALL rostered Hubs (existence, enabled state, non-transferred state, Coordinator ID).
    yield* verifyRoster(active.roster);

    // Re-verify call is still live at the exact same epoch immediately before invoking the executor.
    const verifiedLive = yield* mutex.withPermits(1)(
      assertLiveCallForConfirmLocked(resolvedSession, input),
    );

    if (options.confirmExecutor !== undefined) {
      return yield* options.confirmExecutor({
        session,
        callId: verifiedLive.callId,
        epoch: verifiedLive.epoch,
        roster: verifiedLive.roster,
        request: input,
      });
    }

    if (Option.isSome(actionGateOpt)) {
      return yield* actionGateOpt.value.confirm({
        session,
        callId: verifiedLive.callId,
        epoch: verifiedLive.epoch,
        deviceId: verifiedLive.deviceId,
        roster: verifiedLive.roster,
        request: input,
        isCallLive: () => {
          const current = calls.get(verifiedLive.callId);
          return (
            current?.kind === "live" &&
            current.epoch === verifiedLive.epoch &&
            current.deviceId === verifiedLive.deviceId &&
            ScopedActionGate.sessionMatchesBinding(resolvedSession, current)
          );
        },
      });
    }

    // Fail closed when neither confirmExecutor nor ScopedActionGate is wired.
    return yield* new ProjectHubNotEnabledError({ projectId: input.target.projectId });
  });

  const getStats: ProjectHubVoiceCallService["Service"]["getStats"] = mutex.withPermits(1)(
    Effect.sync(() => ({
      activeCalls: calls.size,
      pendingGrants: pendingGrants.size,
    })),
  );

  return ProjectHubVoiceCallService.of({
    open,
    reconnectSession,
    redeemGrant,
    confirm,
    revoke,
    revokeSession,
    getStats,
  });
});

export const layer = Layer.effect(ProjectHubVoiceCallService, make());

export const layerWithOptions = (options: CallServiceOptions) =>
  Layer.effect(ProjectHubVoiceCallService, make(options));
