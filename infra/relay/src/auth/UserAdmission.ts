import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as RelayConfiguration from "../Config.ts";

const CLERK_API_BASE_URL = "https://api.clerk.com";
const CLERK_LOOKUP_TIMEOUT = Duration.seconds(5);
export const ADMISSION_CACHE_CAPACITY = 1_000;
const POSITIVE_CACHE_TTL_MS = 60_000;
const NEGATIVE_CACHE_TTL_MS = 15_000;
export const UNAVAILABLE_CACHE_TTL_SECONDS = 5;
const UNAVAILABLE_CACHE_TTL_MS = UNAVAILABLE_CACHE_TTL_SECONDS * 1_000;
const BATCH_ADMISSION_CONCURRENCY = 4;

export type UserAdmissionDecision = "allowed" | "denied" | "unavailable";

export interface CachedUserAdmissionDecision {
  readonly decision: UserAdmissionDecision;
  readonly expiresAtMs: number;
}

export type UserAdmissionDecisionCache = Map<string, CachedUserAdmissionDecision>;

export const makeDecisionCache = (): UserAdmissionDecisionCache => new Map();

const ClerkMetadata = Schema.Record(Schema.String, Schema.Unknown);

const ClerkEmailAddress = Schema.Struct({
  email_address: Schema.String,
  verification: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        status: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});

const ClerkUserResponse = Schema.Struct({
  id: Schema.String,
  banned: Schema.Boolean,
  locked: Schema.Boolean,
  deprovisioned: Schema.optional(Schema.Boolean),
  public_metadata: Schema.optional(Schema.NullOr(ClerkMetadata)),
  private_metadata: Schema.optional(Schema.NullOr(ClerkMetadata)),
  email_addresses: Schema.optional(Schema.Array(ClerkEmailAddress)),
});
type ClerkUserResponse = typeof ClerkUserResponse.Type;

const decodeClerkUser = Schema.decodeUnknownEffect(ClerkUserResponse);

class ClerkAdmissionLookupError extends Schema.TaggedError<ClerkAdmissionLookupError>()(
  "ClerkAdmissionLookupError",
  {
    userId: Schema.String,
    reason: Schema.Literals(["http_status", "request_failed", "timeout", "invalid_response"]),
    status: Schema.optional(Schema.Number),
  },
) {
  override get message(): string {
    return this.status === undefined
      ? `Clerk user admission lookup failed (${this.reason})`
      : `Clerk user admission lookup failed (${this.reason}: ${this.status})`;
  }
}

interface UserAdmissionPolicy {
  readonly clerkSecretKey: Redacted.Redacted<string>;
  readonly allowedUserIds?: ReadonlySet<string> | undefined;
  readonly clerkApprovalEnabled?: boolean | undefined;
  readonly allowedEmailDomains?: ReadonlySet<string> | undefined;
}

export class UserAdmission extends Context.Service<
  UserAdmission,
  {
    readonly check: (userId: string) => Effect.Effect<UserAdmissionDecision>;
    readonly checkMany: (
      userIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyMap<string, UserAdmissionDecision>>;
  }
>()("t3code-relay/auth/UserAdmission") {}

const hasAdmissionControls = (policy: UserAdmissionPolicy): boolean =>
  policy.allowedUserIds !== undefined ||
  policy.clerkApprovalEnabled === true ||
  policy.allowedEmailDomains !== undefined;

const hasDynamicAdmissionControls = (policy: UserAdmissionPolicy): boolean =>
  policy.clerkApprovalEnabled === true ||
  (policy.allowedEmailDomains !== undefined && policy.allowedEmailDomains.size > 0);

const extractVerifiedEmailDomain = (email: typeof ClerkEmailAddress.Type): string | undefined => {
  if (email.verification?.status !== "verified") return undefined;
  const address = email.email_address;
  if (/\s/u.test(address)) return undefined;
  const atIndex = address.lastIndexOf("@");
  if (atIndex <= 0 || atIndex === address.length - 1 || address.indexOf("@") !== atIndex) {
    return undefined;
  }
  return RelayConfiguration.normalizeEmailDomain(address.slice(atIndex + 1));
};

const evaluateClerkUserAdmission = (
  user: ClerkUserResponse,
  policy: UserAdmissionPolicy,
): boolean => {
  if (user.banned || user.locked || user.deprovisioned === true) {
    return false;
  }
  if (
    policy.clerkApprovalEnabled === true &&
    (user.public_metadata?.relayApproved === true || user.private_metadata?.relayApproved === true)
  ) {
    return true;
  }
  const allowedDomains = policy.allowedEmailDomains;
  if (allowedDomains !== undefined && allowedDomains.size > 0) {
    for (const email of user.email_addresses ?? []) {
      const domain = extractVerifiedEmailDomain(email);
      if (domain !== undefined && allowedDomains.has(domain)) {
        return true;
      }
    }
  }
  return false;
};

const readCachedDecision = (
  cache: UserAdmissionDecisionCache,
  userId: string,
  nowMs: number,
): UserAdmissionDecision | undefined => {
  const entry = cache.get(userId);
  if (entry === undefined) return undefined;
  if (entry.expiresAtMs <= nowMs) {
    cache.delete(userId);
    return undefined;
  }
  // Delete and re-insert to refresh LRU recency.
  cache.delete(userId);
  cache.set(userId, entry);
  return entry.decision;
};

const writeCachedDecision = (
  cache: UserAdmissionDecisionCache,
  userId: string,
  decision: UserAdmissionDecision,
  nowMs: number,
): void => {
  const ttlMs =
    decision === "allowed"
      ? POSITIVE_CACHE_TTL_MS
      : decision === "denied"
        ? NEGATIVE_CACHE_TTL_MS
        : UNAVAILABLE_CACHE_TTL_MS;
  cache.delete(userId);
  if (cache.size >= ADMISSION_CACHE_CAPACITY) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(userId, { decision, expiresAtMs: nowMs + ttlMs });
};

// Layer constructor; spans belong on the service operations below, not construction.
const makeForPolicy = Effect.fnUntraced(function* (
  policy: UserAdmissionPolicy,
  cache: UserAdmissionDecisionCache = makeDecisionCache(),
) {
  const httpClient = yield* HttpClient.HttpClient;
  const restricted = hasAdmissionControls(policy);
  const dynamic = hasDynamicAdmissionControls(policy);

  // Runs strictly inside the caller's request fiber so a cancelled Worker request never strands
  // another request awaiting a shared promise or fiber.
  const lookupClerkUser = Effect.fn("UserAdmission.lookupClerkUser")(function* (
    userId: string,
  ): Effect.fn.Return<UserAdmissionDecision> {
    return yield* Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(
        `${CLERK_API_BASE_URL}/v1/users/${encodeURIComponent(userId)}`,
      ).pipe(
        HttpClientRequest.bearerToken(Redacted.value(policy.clerkSecretKey)),
        HttpClientRequest.acceptJson,
        httpClient.execute,
        Effect.tapError((cause) =>
          Effect.logDebug("Clerk admission request failed", { userId, cause }),
        ),
        Effect.mapError(() => new ClerkAdmissionLookupError({ userId, reason: "request_failed" })),
      );
      if (response.status === 404) {
        yield* response.text.pipe(Effect.ignore);
        return "denied" as const;
      }
      if (response.status !== 200) {
        yield* response.text.pipe(Effect.ignore);
        return yield* new ClerkAdmissionLookupError({
          userId,
          reason: "http_status",
          status: response.status,
        });
      }
      const body = yield* response.json.pipe(
        Effect.tapError((cause) =>
          Effect.logDebug("Clerk admission JSON decode failed", { userId, cause }),
        ),
        Effect.mapError(
          () => new ClerkAdmissionLookupError({ userId, reason: "invalid_response" }),
        ),
      );
      const user = yield* decodeClerkUser(body).pipe(
        Effect.tapError((cause) =>
          Effect.logDebug("Clerk admission schema decode failed", { userId, cause }),
        ),
        Effect.mapError(
          () => new ClerkAdmissionLookupError({ userId, reason: "invalid_response" }),
        ),
      );
      if (user.id !== userId) {
        return yield* new ClerkAdmissionLookupError({ userId, reason: "invalid_response" });
      }
      return evaluateClerkUserAdmission(user, policy) ? ("allowed" as const) : ("denied" as const);
    }).pipe(
      Effect.timeoutOrElse({
        duration: CLERK_LOOKUP_TIMEOUT,
        orElse: () => Effect.fail(new ClerkAdmissionLookupError({ userId, reason: "timeout" })),
      }),
      Effect.catch((error) =>
        Effect.logWarning("Clerk user admission lookup unavailable; withholding access", {
          userId: error.userId,
          reason: error.reason,
          ...(error.status === undefined ? {} : { status: error.status }),
        }).pipe(Effect.as("unavailable" as const)),
      ),
    );
  });

  const check = Effect.fn("UserAdmission.check")(function* (userId: string) {
    if (!restricted) return "allowed" as const;
    if (policy.allowedUserIds?.has(userId)) return "allowed" as const;
    if (!dynamic || !RelayConfiguration.isClerkUserId(userId)) return "denied" as const;

    const nowMs = yield* Clock.currentTimeMillis;
    const cached = readCachedDecision(cache, userId, nowMs);
    if (cached !== undefined) {
      yield* Effect.annotateCurrentSpan({
        "relay.admission.decision": cached,
        "relay.admission.cache_hit": true,
      });
      return cached;
    }

    const decision = yield* lookupClerkUser(userId);
    const completedAtMs = yield* Clock.currentTimeMillis;
    writeCachedDecision(cache, userId, decision, completedAtMs);
    yield* Effect.annotateCurrentSpan({
      "relay.admission.decision": decision,
      "relay.admission.cache_hit": false,
    });
    return decision;
  });

  const checkMany = Effect.fn("UserAdmission.checkMany")(function* (
    userIds: ReadonlyArray<string>,
  ) {
    const decisions = new Map<string, UserAdmissionDecision>();
    if (userIds.length === 0) return decisions;
    const uniqueUserIds = [...new Set(userIds)];
    if (!restricted) {
      for (const userId of uniqueUserIds) {
        decisions.set(userId, "allowed");
      }
      return decisions;
    }
    const results = yield* Effect.forEach(
      uniqueUserIds,
      (userId) => check(userId).pipe(Effect.map((decision) => [userId, decision] as const)),
      { concurrency: BATCH_ADMISSION_CONCURRENCY },
    );
    for (const [userId, decision] of results) {
      decisions.set(userId, decision);
    }
    return decisions;
  });

  return UserAdmission.of({ check, checkMany });
});

export const layerForPolicy = (policy: UserAdmissionPolicy, cache?: UserAdmissionDecisionCache) =>
  Layer.effect(UserAdmission, makeForPolicy(policy, cache));

export const layerWithCache = (cache: UserAdmissionDecisionCache) =>
  Layer.effect(
    UserAdmission,
    Effect.flatMap(RelayConfiguration.RelayConfiguration, (policy) => makeForPolicy(policy, cache)),
  );

export const layer = Layer.effect(
  UserAdmission,
  Effect.flatMap(RelayConfiguration.RelayConfiguration, (policy) => makeForPolicy(policy)),
);
