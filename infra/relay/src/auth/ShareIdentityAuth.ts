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
export const SHARE_IDENTITY_CACHE_CAPACITY = 1_000;
const POSITIVE_CACHE_TTL_MS = 60_000;
const NEGATIVE_CACHE_TTL_MS = 15_000;
export const SHARE_IDENTITY_UNAVAILABLE_CACHE_TTL_SECONDS = 5;
const UNAVAILABLE_CACHE_TTL_MS = SHARE_IDENTITY_UNAVAILABLE_CACHE_TTL_SECONDS * 1_000;

export type ShareIdentityResult =
  | {
      readonly status: "active";
      readonly userId: string;
      readonly displayName: string | null;
      readonly verifiedEmails: ReadonlySet<string>;
      readonly verifiedDomains: ReadonlySet<string>;
    }
  | { readonly status: "blocked" }
  | { readonly status: "unavailable" };

export interface CachedShareIdentity {
  readonly result: ShareIdentityResult;
  readonly expiresAtMs: number;
}

export type ShareIdentityCache = Map<string, CachedShareIdentity>;

export const makeShareIdentityCache = (): ShareIdentityCache => new Map();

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

const ClerkShareUserResponse = Schema.Struct({
  id: Schema.String,
  banned: Schema.Boolean,
  locked: Schema.Boolean,
  deprovisioned: Schema.optional(Schema.Boolean),
  first_name: Schema.optional(Schema.NullOr(Schema.String)),
  last_name: Schema.optional(Schema.NullOr(Schema.String)),
  username: Schema.optional(Schema.NullOr(Schema.String)),
  email_addresses: Schema.optional(Schema.Array(ClerkEmailAddress)),
});
type ClerkShareUserResponse = typeof ClerkShareUserResponse.Type;

const decodeClerkShareUser = Schema.decodeUnknownEffect(ClerkShareUserResponse);

class ClerkShareIdentityLookupError extends Schema.TaggedError<ClerkShareIdentityLookupError>()(
  "ClerkShareIdentityLookupError",
  {
    userId: Schema.String,
    reason: Schema.Literals(["http_status", "request_failed", "timeout", "invalid_response"]),
    status: Schema.optional(Schema.Number),
  },
) {
  override get message(): string {
    return this.status === undefined
      ? `Clerk share identity lookup failed (${this.reason})`
      : `Clerk share identity lookup failed (${this.reason}: ${this.status})`;
  }
}

/**
 * Verifies a Clerk user's active status and verified email addresses for shared artifact access.
 * Intentionally decoupled from `UserAdmission` so invited external collaborators can view shares
 * without gaining access to B3 Connect relay or tunnel APIs.
 */
export class RelayShareIdentityAuth extends Context.Service<
  RelayShareIdentityAuth,
  {
    readonly lookupUser: (userId: string) => Effect.Effect<ShareIdentityResult>;
  }
>()("t3code-relay/auth/ShareIdentityAuth/RelayShareIdentityAuth") {}

function extractVerifiedEmail(
  entry: typeof ClerkEmailAddress.Type,
): { readonly email: string; readonly domain: string } | undefined {
  if (entry.verification?.status !== "verified") return undefined;
  const address = entry.email_address.trim();
  if (address.length === 0 || address.length > 320 || /\s/u.test(address)) return undefined;
  const atIndex = address.lastIndexOf("@");
  if (atIndex <= 0 || atIndex === address.length - 1 || address.indexOf("@") !== atIndex) {
    return undefined;
  }
  const domain = RelayConfiguration.normalizeEmailDomain(address.slice(atIndex + 1));
  if (domain === undefined) return undefined;
  return {
    email: `${address.slice(0, atIndex).toLowerCase()}@${domain}`,
    domain,
  };
}

function resolveDisplayName(user: ClerkShareUserResponse): string | null {
  const fullName = [user.first_name?.trim(), user.last_name?.trim()]
    .filter((part): part is string => Boolean(part && part.length > 0 && !part.includes("@")))
    .join(" ");
  if (fullName.length > 0) return fullName.slice(0, 128);
  const username = user.username?.trim();
  if (username && username.length > 0 && !username.includes("@")) return username.slice(0, 128);
  return null;
}

function evaluateClerkShareUser(user: ClerkShareUserResponse): ShareIdentityResult {
  if (user.banned || user.locked || user.deprovisioned === true) {
    return { status: "blocked" };
  }
  const verifiedEmails = new Set<string>();
  const verifiedDomains = new Set<string>();
  for (const entry of user.email_addresses ?? []) {
    const extracted = extractVerifiedEmail(entry);
    if (extracted !== undefined) {
      verifiedEmails.add(extracted.email);
      verifiedDomains.add(extracted.domain);
    }
  }
  return {
    status: "active",
    userId: user.id,
    displayName: resolveDisplayName(user),
    verifiedEmails,
    verifiedDomains,
  };
}

function readCached(
  cache: ShareIdentityCache,
  userId: string,
  nowMs: number,
): ShareIdentityResult | undefined {
  const entry = cache.get(userId);
  if (entry === undefined) return undefined;
  if (entry.expiresAtMs <= nowMs) {
    cache.delete(userId);
    return undefined;
  }
  cache.delete(userId);
  cache.set(userId, entry);
  return entry.result;
}

function writeCached(
  cache: ShareIdentityCache,
  userId: string,
  result: ShareIdentityResult,
  nowMs: number,
): void {
  const ttlMs =
    result.status === "active"
      ? POSITIVE_CACHE_TTL_MS
      : result.status === "blocked"
        ? NEGATIVE_CACHE_TTL_MS
        : UNAVAILABLE_CACHE_TTL_MS;
  cache.delete(userId);
  if (cache.size >= SHARE_IDENTITY_CACHE_CAPACITY) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(userId, { result, expiresAtMs: nowMs + ttlMs });
}

const makeForSecret = Effect.fnUntraced(function* (
  clerkSecretKey: Redacted.Redacted<string>,
  cache: ShareIdentityCache = makeShareIdentityCache(),
) {
  const httpClient = yield* HttpClient.HttpClient;

  const fetchClerkUser = Effect.fn("RelayShareIdentityAuth.fetchClerkUser")(function* (
    userId: string,
  ): Effect.fn.Return<ShareIdentityResult> {
    return yield* Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(
        `${CLERK_API_BASE_URL}/v1/users/${encodeURIComponent(userId)}`,
      ).pipe(
        HttpClientRequest.bearerToken(Redacted.value(clerkSecretKey)),
        HttpClientRequest.acceptJson,
        httpClient.execute,
        Effect.tapError((cause) =>
          Effect.logDebug("Clerk share identity request failed", { userId, cause }),
        ),
        Effect.mapError(
          () => new ClerkShareIdentityLookupError({ userId, reason: "request_failed" }),
        ),
      );
      if (response.status === 404) {
        yield* response.text.pipe(Effect.ignore);
        return { status: "blocked" as const };
      }
      if (response.status !== 200) {
        yield* response.text.pipe(Effect.ignore);
        return yield* new ClerkShareIdentityLookupError({
          userId,
          reason: "http_status",
          status: response.status,
        });
      }
      const body = yield* response.json.pipe(
        Effect.tapError((cause) =>
          Effect.logDebug("Clerk share identity JSON decode failed", { userId, cause }),
        ),
        Effect.mapError(
          () => new ClerkShareIdentityLookupError({ userId, reason: "invalid_response" }),
        ),
      );
      const user = yield* decodeClerkShareUser(body).pipe(
        Effect.tapError((cause) =>
          Effect.logDebug("Clerk share identity schema decode failed", { userId, cause }),
        ),
        Effect.mapError(
          () => new ClerkShareIdentityLookupError({ userId, reason: "invalid_response" }),
        ),
      );
      if (user.id !== userId) {
        return yield* new ClerkShareIdentityLookupError({ userId, reason: "invalid_response" });
      }
      return evaluateClerkShareUser(user);
    }).pipe(
      Effect.timeoutOrElse({
        duration: CLERK_LOOKUP_TIMEOUT,
        orElse: () => Effect.fail(new ClerkShareIdentityLookupError({ userId, reason: "timeout" })),
      }),
      Effect.catch((error) =>
        Effect.logWarning("Clerk share identity lookup unavailable; failing closed", {
          userId: error.userId,
          reason: error.reason,
          ...(error.status === undefined ? {} : { status: error.status }),
        }).pipe(Effect.as({ status: "unavailable" as const })),
      ),
    );
  });

  const lookupUser = Effect.fn("RelayShareIdentityAuth.lookupUser")(function* (userId: string) {
    if (!RelayConfiguration.isClerkUserId(userId)) {
      return { status: "blocked" as const };
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const cached = readCached(cache, userId, nowMs);
    if (cached !== undefined) {
      yield* Effect.annotateCurrentSpan({
        "relay.share_identity.status": cached.status,
        "relay.share_identity.cache_hit": true,
      });
      return cached;
    }

    const result = yield* fetchClerkUser(userId);
    const completedAtMs = yield* Clock.currentTimeMillis;
    writeCached(cache, userId, result, completedAtMs);
    yield* Effect.annotateCurrentSpan({
      "relay.share_identity.status": result.status,
      "relay.share_identity.cache_hit": false,
    });
    return result;
  });

  return RelayShareIdentityAuth.of({ lookupUser });
});

export const layerWithCache = (cache: ShareIdentityCache) =>
  Layer.effect(
    RelayShareIdentityAuth,
    Effect.flatMap(RelayConfiguration.RelayConfiguration, (config) =>
      makeForSecret(config.clerkSecretKey, cache),
    ),
  );

export const layer = Layer.effect(
  RelayShareIdentityAuth,
  Effect.flatMap(RelayConfiguration.RelayConfiguration, (config) =>
    makeForSecret(config.clerkSecretKey),
  ),
);
