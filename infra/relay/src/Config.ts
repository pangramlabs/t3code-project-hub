import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export const ApnsEnvironment = Schema.Literals(["sandbox", "production"]);
export type ApnsEnvironment = typeof ApnsEnvironment.Type;

export const ManagedEndpointCleanupMode = Schema.Literals(["off", "dry-run", "enabled"]);
export type ManagedEndpointCleanupMode = typeof ManagedEndpointCleanupMode.Type;
const decodeManagedEndpointCleanupMode = Schema.decodeUnknownEffect(ManagedEndpointCleanupMode);

const RELAY_TUNNEL_CLEANUP_MODE = "RELAY_TUNNEL_CLEANUP_MODE";
const RELAY_LEGACY_TUNNEL_CLEANUP_MODE = "RELAY_LEGACY_TUNNEL_CLEANUP_MODE";

const cleanupModeConfig = (name: string) =>
  Config.String(name).pipe(
    Config.withDefault("off"),
    Config.map((value) => value.trim() || "off"),
    Config.mapEffect((value) =>
      decodeManagedEndpointCleanupMode(value).pipe(
        Effect.mapError((error) => new Config.ConfigError(error)),
      ),
    ),
  );

export const managedEndpointCleanupModeConfig = cleanupModeConfig(RELAY_TUNNEL_CLEANUP_MODE);
export const legacyManagedEndpointCleanupModeConfig = cleanupModeConfig(
  RELAY_LEGACY_TUNNEL_CLEANUP_MODE,
);

const RELAY_LEGACY_TUNNEL_GRACE_MINUTES = "RELAY_LEGACY_TUNNEL_GRACE_MINUTES";

export const legacyTunnelGraceMinutesConfig = Config.option(
  Config.schema(
    Schema.NumberFromString.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThan(0))),
    RELAY_LEGACY_TUNNEL_GRACE_MINUTES,
  ),
);

const ASCII_BLANK = /^[ \t\r\n]*$/u;
const ASCII_LIST_SEPARATOR = /[ \t\r\n,]+/u;
const ASCII_ALPHA = /^[A-Za-z]+$/u;
const ASCII_EMAIL_DOMAIN_CHARS = /^[A-Za-z0-9.-]+$/u;
const CLERK_USER_ID = /^user_[A-Za-z0-9]+$/u;
const EMAIL_DOMAIN =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,58}[a-z0-9])$/u;

export const isClerkUserId = (value: string): boolean => CLERK_USER_ID.test(value);

export const normalizeEmailDomain = (value: string): string | undefined => {
  if (value.length > 253 || !ASCII_EMAIL_DOMAIN_CHARS.test(value)) return undefined;
  const normalized = value.toLowerCase();
  return EMAIL_DOMAIN.test(normalized) ? normalized : undefined;
};

/**
 * Clerk user ids split strictly on ASCII commas and ASCII whitespace (` `, `\t`, `\r`, `\n`).
 * Only an empty or ASCII-blank value is unset; any non-ASCII separator or malformed token fails
 * closed to an empty set, matching the deploy preflight.
 */
export const parseAllowedUserIds = (value: string): ReadonlySet<string> | undefined => {
  if (ASCII_BLANK.test(value)) return undefined;
  const ids = new Set<string>();
  for (const token of value.split(ASCII_LIST_SEPARATOR)) {
    if (token.length === 0) continue;
    if (!CLERK_USER_ID.test(token)) return new Set();
    ids.add(token);
  }
  return ids;
};

export const allowedUserIdsConfig = Config.String("RELAY_ALLOWED_USER_IDS").pipe(
  Config.withDefault(""),
  Config.map(parseAllowedUserIds),
);

const ClerkApprovalEnabledString = Schema.Literals(["true", "false"]);
const decodeClerkApprovalEnabled = Schema.decodeUnknownEffect(ClerkApprovalEnabledString);

export const clerkApprovalEnabledConfig = Config.String("RELAY_CLERK_APPROVAL_ENABLED").pipe(
  Config.withDefault(""),
  Config.map((value) => {
    if (ASCII_BLANK.test(value)) return "false";
    const trimmed = value.replace(/^[ \t\r\n]+|[ \t\r\n]+$/gu, "");
    return ASCII_ALPHA.test(trimmed) ? trimmed.toLowerCase() : trimmed;
  }),
  Config.mapEffect((value) =>
    decodeClerkApprovalEnabled(value).pipe(
      Effect.map((parsed) => parsed === "true"),
      Effect.mapError((error) => new Config.ConfigError(error)),
    ),
  ),
);

/**
 * Email domains split strictly on ASCII commas and ASCII whitespace (` `, `\t`, `\r`, `\n`).
 * Only an empty or ASCII-blank value is unset; tokens must be ASCII-only before lowercasing and
 * any non-ASCII separator or malformed token fails closed to an empty set, matching the deploy
 * preflight.
 */
export const parseAllowedEmailDomains = (value: string): ReadonlySet<string> | undefined => {
  if (ASCII_BLANK.test(value)) return undefined;
  const domains = new Set<string>();
  for (const token of value.split(ASCII_LIST_SEPARATOR)) {
    if (token.length === 0) continue;
    const domain = normalizeEmailDomain(token);
    if (domain === undefined) return new Set();
    domains.add(domain);
  }
  return domains;
};

export const allowedEmailDomainsConfig = Config.String("RELAY_ALLOWED_EMAIL_DOMAINS").pipe(
  Config.withDefault(""),
  Config.map(parseAllowedEmailDomains),
);

/**
 * Previous managed tunnel base domains kept valid for existing active links during a zone cutover.
 * Malformed entries fail closed to an empty list rather than trusting arbitrary hostnames.
 */
export const parseLegacyTunnelZoneNames = (value: string): ReadonlyArray<string> | undefined => {
  const parsed = parseAllowedEmailDomains(value);
  return parsed === undefined ? undefined : [...parsed];
};

export const legacyManagedEndpointBaseDomainsConfig = Config.String(
  "RELAY_LEGACY_TUNNEL_ZONE_NAMES",
).pipe(Config.withDefault(""), Config.map(parseLegacyTunnelZoneNames));

export interface ApnsCredentials {
  readonly teamId: string;
  readonly keyId: string;
  readonly privateKey: Redacted.Redacted<string>;
  readonly bundleId: string;
  readonly environment: ApnsEnvironment;
}

export interface T3ChatSettings {
  readonly baseUrl: string;
  // Shared with T3 Chat: signs link tokens and authenticates relay calls.
  readonly linkSecret: Redacted.Redacted<string>;
}

export interface SlackRelaySettings {
  readonly appId: string;
  readonly clientId: string;
  readonly clientSecret: Redacted.Redacted<string>;
  readonly signingSecret: Redacted.Redacted<string>;
  readonly tokenEncryptionKey: Redacted.Redacted<string>;
  /** Overridable in tests; defaults to `https://slack.com/api`. */
  readonly apiBaseUrl?: string | undefined;
  /** Overridable in tests; defaults to `https://slack.com/oauth/v2/authorize`. */
  readonly oauthAuthorizeBaseUrl?: string | undefined;
}

export class RelayConfiguration extends Context.Service<
  RelayConfiguration,
  {
    readonly relayIssuer: string;
    readonly apns: ApnsCredentials | null;
    readonly fcmServiceAccount?: Redacted.Redacted<string>;
    readonly clerkSecretKey: Redacted.Redacted<string>;
    readonly clerkPublishableKey: string;
    readonly clerkJwtAudience: string;
    /**
     * Optional static Clerk user allowlist. When all admission controls are unset, every verified
     * Clerk user is admitted; a set value with no valid ids admits no one.
     */
    readonly allowedUserIds?: ReadonlySet<string>;
    /** Admits verified Clerk users with `relayApproved: true` in public or private metadata. */
    readonly clerkApprovalEnabled?: boolean;
    /**
     * Optional verified email domain allowlist (lowercase ASCII hostnames). A set value with no
     * valid domains fails closed.
     */
    readonly allowedEmailDomains?: ReadonlySet<string>;
    /** Verifies Clerk `user.deleted` webhooks; unset leaves the webhook route disabled. */
    readonly clerkWebhookSigningSecret?: Redacted.Redacted<string>;
    readonly apnsDeliveryJobSigningSecret: Redacted.Redacted<string>;
    readonly cloudMintPrivateKey: Redacted.Redacted<string>;
    readonly cloudMintPublicKey: string;
    readonly managedEndpointBaseDomain: string | undefined;
    readonly legacyManagedEndpointBaseDomains?: ReadonlyArray<string>;
    readonly managedEndpointNamespace: string | undefined;
    readonly managedEndpointCleanupMode?: ManagedEndpointCleanupMode;
    readonly legacyManagedEndpointCleanupMode?: ManagedEndpointCleanupMode;
    readonly legacyTunnelGraceMinutes?: number;
    /** Seals cached connector tokens. */
    readonly managedEndpointConnectorTokenKey: Redacted.Redacted<string>;
    readonly t3Chat?: T3ChatSettings;
    readonly slack?: SlackRelaySettings;
  }
>()("t3code-relay/Config/RelayConfiguration") {}

export const layer = (configuration: RelayConfiguration["Service"]) =>
  Layer.succeed(RelayConfiguration, RelayConfiguration.of(configuration));
