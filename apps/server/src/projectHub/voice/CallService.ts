import {
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
  PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID,
  PROJECT_HUB_MAINTAINER_REVIEW_REJECT_OPTION_ID,
  PROJECT_HUB_VOICE_GRANT_TTL_MS,
  PROJECT_HUB_VOICE_HEARTBEAT_MAX_MISSES,
  PROJECT_HUB_VOICE_MAX_ROSTER_HUBS,
  PROJECT_HUB_VOICE_SUSPENDED_EXPIRY_MS,
  authScopeRequiredResponse,
  isProjectHubMaintainerReviewOutboxMessageId,
  type AuthSessionId,
  type EnvironmentId,
  type ProjectHubVoiceConfirmInput,
  type ProjectHubVoiceConfirmOutput,
  type ProjectHubVoiceHubRef,
  type ProjectHubVoiceOpenInput,
  type ProjectHubVoiceOpenOutput,
  type ProjectHubVoiceSuspendReason,
  type ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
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
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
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

export interface ActiveVoiceCallLease {
  readonly callId: string;
  readonly epoch: number;
  readonly environmentId: EnvironmentId;
  readonly sessionId: AuthSessionId;
  readonly deviceId: string;
  readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
  readonly revocation: Deferred.Deferred<VoiceCallRevocationReason>;
  readonly isLive: () => boolean;
  readonly recordHeartbeat: () => Effect.Effect<boolean>;
  readonly checkHeartbeatTick: () => Effect.Effect<VoiceCallHeartbeatTickResult>;
  readonly suspend: (reason: ProjectHubVoiceSuspendReason) => Effect.Effect<boolean>;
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
    readonly redeemGrant: (
      session: VoiceCallActorSession,
      input: {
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
  }
>()("t3/projectHub/voice/CallService/ProjectHubVoiceCallService") {}

interface PendingVoiceGrant {
  readonly grantTokenHash: string;
  readonly callId: string;
  readonly epoch: number;
  readonly sessionId: AuthSessionId;
  readonly proofKeyThumbprint: string | undefined;
  readonly deviceId: string;
  readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
  readonly expiresAtMs: number;
}

type VoiceCallRecord =
  | {
      readonly kind: "grant_pending";
      readonly callId: string;
      readonly epoch: number;
      readonly sessionId: AuthSessionId;
      readonly proofKeyThumbprint: string | undefined;
      readonly deviceId: string;
      readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
      readonly grantTokenHash: string;
      readonly grantExpiresAtMs: number;
    }
  | {
      readonly kind: "live";
      readonly callId: string;
      readonly epoch: number;
      readonly sessionId: AuthSessionId;
      readonly proofKeyThumbprint: string | undefined;
      readonly deviceId: string;
      readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
      readonly lastHeartbeatAtMs: number;
      readonly missedHeartbeats: number;
      readonly revocation: Deferred.Deferred<VoiceCallRevocationReason>;
    }
  | {
      readonly kind: "suspended";
      readonly callId: string;
      readonly epoch: number;
      readonly sessionId: AuthSessionId;
      readonly proofKeyThumbprint: string | undefined;
      readonly deviceId: string;
      readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
      readonly reason: ProjectHubVoiceSuspendReason;
      readonly suspendedAtMs: number;
      readonly expiresAtMs: number;
      readonly revocation: Deferred.Deferred<VoiceCallRevocationReason>;
    }
  | {
      readonly kind: "ended";
      readonly callId: string;
      readonly epoch: number;
      readonly reason: VoiceCallRevocationReason | "ended";
    };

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

function sessionMatchesBinding(
  session: VoiceCallActorSession,
  binding: {
    readonly sessionId: AuthSessionId;
    readonly proofKeyThumbprint: string | undefined;
  },
): boolean {
  if (session.sessionId !== binding.sessionId) return false;
  if (
    binding.proofKeyThumbprint !== undefined &&
    session.proofKeyThumbprint !== binding.proofKeyThumbprint
  ) {
    return false;
  }
  return true;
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
  const voiceEngine = yield* VoiceSessionEngine.VoiceSessionEngine;
  const projectStoreOpt = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const sessionStoreOpt = yield* Effect.serviceOption(SessionStore.SessionStore);
  const random = yield* SecureRandom.SecureRandom;
  const nextUuid = yield* makeUuidGenerator;
  const sha256Hex = yield* makeSha256Hasher;

  const grantTtlMs = options.grantTtlMs ?? PROJECT_HUB_VOICE_GRANT_TTL_MS;
  const heartbeatMaxMisses = options.heartbeatMaxMisses ?? PROJECT_HUB_VOICE_HEARTBEAT_MAX_MISSES;
  const suspendedExpiryMs = options.suspendedExpiryMs ?? PROJECT_HUB_VOICE_SUSPENDED_EXPIRY_MS;

  const environmentId = yield* serverEnvironment.getEnvironmentId;
  const mutex = yield* Semaphore.make(1);
  const calls = new Map<string, VoiceCallRecord>();
  const pendingGrants = new Map<string, PendingVoiceGrant>();

  // Advertise projectHubVoiceV1 only while this CallService scope is live.
  if (Object.hasOwn(serverEnvironment, "registerProjectHubVoice")) {
    yield* serverEnvironment.registerProjectHubVoice ?? Effect.void;
  }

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

  const revokeCallLocked = Effect.fnUntraced(function* (
    callId: string,
    reason: VoiceCallRevocationReason,
    expectedEpoch?: number,
  ) {
    const current = calls.get(callId);
    if (current === undefined || current.kind === "ended") return false;
    if (expectedEpoch !== undefined && current.epoch !== expectedEpoch) return false;
    if (current.kind === "grant_pending") {
      pendingGrants.delete(current.grantTokenHash);
    } else {
      yield* Deferred.succeed(current.revocation, reason).pipe(Effect.ignore);
    }
    calls.set(callId, {
      kind: "ended",
      callId,
      epoch: current.epoch,
      reason,
    });
    return true;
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
        for (const [callId, record] of calls.entries()) {
          if (record.kind !== "ended" && record.sessionId === sessionId) {
            if (yield* revokeCallLocked(callId, reason)) {
              count += 1;
            }
          }
        }
        return count;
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
      if (record.kind === "ended") continue;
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
      Stream.runForEach((change) =>
        change.type === "clientRemoved"
          ? revokeSession(change.sessionId, "access_revoked").pipe(Effect.asVoid)
          : Effect.void,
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

  const open: ProjectHubVoiceCallService["Service"]["open"] = Effect.fn(
    "ProjectHubVoiceCallService.open",
  )(function* (session, input) {
    yield* assertAuthorizedVoiceSession(session);
    yield* verifyRoster(input.roster);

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
            existing.kind === "ended" ||
            !sessionMatchesBinding(session, existing)
          ) {
            return yield* new ProjectHubNotFoundError({
              entity: "VoiceCall",
              id: input.callId,
            });
          }
          callId = existing.callId;
          epoch = existing.epoch + 1;

          // Invalidate the prior epoch (pending grant or active device socket) immediately.
          if (existing.kind === "grant_pending") {
            pendingGrants.delete(existing.grantTokenHash);
          } else {
            yield* Deferred.succeed(existing.revocation, "epoch_superseded").pipe(Effect.ignore);
          }
        }

        const verifiedRoster = [...input.roster];
        const grant: PendingVoiceGrant = {
          grantTokenHash,
          callId,
          epoch,
          sessionId: session.sessionId,
          proofKeyThumbprint: session.proofKeyThumbprint,
          deviceId: input.deviceId,
          roster: verifiedRoster,
          expiresAtMs,
        };
        pendingGrants.set(grantTokenHash, grant);
        calls.set(callId, {
          kind: "grant_pending",
          callId,
          epoch,
          sessionId: session.sessionId,
          proofKeyThumbprint: session.proofKeyThumbprint,
          deviceId: input.deviceId,
          roster: verifiedRoster,
          grantTokenHash,
          grantExpiresAtMs: expiresAtMs,
        });

        return {
          callId,
          epoch,
          grantToken,
          expiresAt: isoFromEpochMs(expiresAtMs),
          roster: verifiedRoster,
          capabilities: voiceEngine.capabilities,
        } satisfies ProjectHubVoiceOpenOutput;
      }),
    );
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

    const grantTokenHash = yield* sha256Hex(input.grantToken);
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

        if (!sessionMatchesBinding(session, grant) || grant.deviceId !== input.deviceId) {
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
        calls.set(claimed.callId, {
          kind: "live",
          callId: claimed.callId,
          epoch: claimed.epoch,
          sessionId: claimed.sessionId,
          proofKeyThumbprint: claimed.proofKeyThumbprint,
          deviceId: claimed.deviceId,
          roster: claimed.roster,
          lastHeartbeatAtMs: nowMs,
          missedHeartbeats: 0,
          revocation,
        });
        return claimed;
      }),
    );

    const lease: ActiveVoiceCallLease = {
      callId: activated.callId,
      epoch: activated.epoch,
      environmentId,
      sessionId: activated.sessionId,
      deviceId: activated.deviceId,
      roster: activated.roster,
      revocation,
      isLive: () => {
        const current = calls.get(activated.callId);
        return current?.kind === "live" && current.epoch === activated.epoch;
      },
      recordHeartbeat: Effect.fn("ProjectHubVoiceCallService.recordHeartbeat")(function* () {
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
            if (current.kind === "ended" || current.kind === "grant_pending") {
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
              calls.set(activated.callId, {
                kind: "suspended",
                callId: current.callId,
                epoch: current.epoch,
                sessionId: current.sessionId,
                proofKeyThumbprint: current.proofKeyThumbprint,
                deviceId: current.deviceId,
                roster: current.roster,
                reason: "network",
                suspendedAtMs: ts,
                expiresAtMs: ts + suspendedExpiryMs,
                revocation: current.revocation,
              });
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
          Effect.sync(() => {
            const current = calls.get(activated.callId);
            if (current?.kind !== "live" || current.epoch !== activated.epoch) {
              return false;
            }
            calls.set(activated.callId, {
              kind: "suspended",
              callId: current.callId,
              epoch: current.epoch,
              sessionId: current.sessionId,
              proofKeyThumbprint: current.proofKeyThumbprint,
              deviceId: current.deviceId,
              roster: current.roster,
              reason,
              suspendedAtMs: ts,
              expiresAtMs: ts + suspendedExpiryMs,
              revocation: current.revocation,
            });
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
        if (!sessionMatchesBinding(resumeSession, current)) {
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
            calls.set(activated.callId, {
              kind: "live",
              callId: latest.callId,
              epoch: latest.epoch,
              sessionId: latest.sessionId,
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
          Effect.sync(() => {
            const current = calls.get(activated.callId);
            if (
              current === undefined ||
              current.epoch !== activated.epoch ||
              current.kind === "ended"
            ) {
              return;
            }
            calls.set(activated.callId, {
              kind: "ended",
              callId: activated.callId,
              epoch: activated.epoch,
              reason: "ended",
            });
          }),
        ),
    };

    return lease;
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

    const active = yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        const record = calls.get(input.callId);
        if (record === undefined || record.kind === "ended") {
          return yield* new ProjectHubNotFoundError({ entity: "VoiceCall", id: input.callId });
        }
        if (!sessionMatchesBinding(session, record)) {
          return yield* new EnvironmentAuthorizationError({
            message: "Voice call belongs to a different authenticated session.",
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
      }),
    );

    // Re-verify live Hub access, enabled state, non-transferred state, and Coordinator identity.
    yield* verifyHubRef(input.target);

    if (options.confirmExecutor !== undefined) {
      return yield* options.confirmExecutor({
        session,
        callId: active.callId,
        epoch: active.epoch,
        roster: active.roster,
        request: input,
      });
    }

    // Fail closed until B4 wires ScopedActionGate.
    return yield* new ProjectHubNotEnabledError({ projectId: input.target.projectId });
  });

  return ProjectHubVoiceCallService.of({
    open,
    redeemGrant,
    confirm,
    revoke,
    revokeSession,
  });
});

export const layer = Layer.effect(ProjectHubVoiceCallService, make());

export const layerWithOptions = (options: CallServiceOptions) =>
  Layer.effect(ProjectHubVoiceCallService, make(options));
