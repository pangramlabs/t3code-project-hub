#!/usr/bin/env node

// oxlint-disable-next-line effecttsgo/node-builtin-import -- ES256 JWT signing needs Node crypto.sign with ieee-p1363 encoding.
import * as NodeCrypto from "node:crypto";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Schema from "effect/Schema";

import {
  DEFAULT_CHANGELOG_FILE,
  deriveReleaseChannel,
  parseHubChangelog,
  parseInlineMarkdown,
  type ChangelogCategorySection,
  type InlineMarkdownToken,
} from "./release-changelog.ts";

export const ASC_API_ORIGIN = "https://api.appstoreconnect.apple.com";
export const ASC_JWT_TTL_SECONDS = 900;
export const ASC_JWT_REFRESH_AGE_SECONDS = 600;
export const DEFAULT_POLL_INTERVAL_MS = 20_000;
export const DEFAULT_POLL_TIMEOUT_MS = 1_500_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
export const TESTFLIGHT_WHATS_NEW_MAX_BYTES = 4000;
export const DEFAULT_MAX_RETRIES = 4;
export const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;
export const DEFAULT_RETRY_MAX_DELAY_MS = 30_000;
export const MAX_BETA_GROUP_PAGES = 50;

export const ACCEPTED_BETA_REVIEW_STATES: ReadonlySet<string> = new Set([
  "WAITING_FOR_REVIEW",
  "IN_REVIEW",
  "APPROVED",
]);

export class AscHttpError extends Schema.TaggedError<AscHttpError>()("AscHttpError", {
  status: Schema.Number,
  method: Schema.String,
  path: Schema.String,
  detail: Schema.String,
  message: Schema.String,
}) {}

export class AscTransportError extends Schema.TaggedError<AscTransportError>()(
  "AscTransportError",
  {
    method: Schema.String,
    path: Schema.String,
    reason: Schema.String,
    message: Schema.String,
  },
) {}

export class AscTimeoutError extends Schema.TaggedError<AscTimeoutError>()("AscTimeoutError", {
  step: Schema.String,
  message: Schema.String,
}) {}

export class AscDistributionError extends Schema.TaggedError<AscDistributionError>()(
  "AscDistributionError",
  {
    step: Schema.String,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export type DistributeError =
  | AscHttpError
  | AscTransportError
  | AscTimeoutError
  | AscDistributionError;

export interface DistributeIosTestFlightOptions {
  readonly bundleId: string;
  readonly version: string;
  readonly buildNumber: string;
  readonly groups: string | undefined;
  readonly tag: string | undefined;
  readonly changelogPath: string;
  readonly ascApiKeyPath: string | undefined;
  readonly ascApiKeyId: string | undefined;
  readonly ascApiIssuerId: string | undefined;
  readonly pollIntervalMs: number;
  readonly pollTimeoutMs: number;
  readonly dryRun: boolean;
}

export type ParseDistributeIosTestFlightArgsResult =
  | { readonly kind: "help" }
  | { readonly kind: "options"; readonly options: DistributeIosTestFlightOptions }
  | { readonly kind: "error"; readonly message: string };

export type ParsedBetaGroupSelectors =
  | { readonly kind: "none" }
  | { readonly kind: "all-external" }
  | { readonly kind: "selectors"; readonly selectors: ReadonlyArray<string> };

export interface AscBuild {
  readonly id: string;
  readonly version: string;
  readonly processingState: string;
}

export interface AscBetaGroup {
  readonly id: string;
  readonly name: string;
  readonly isInternalGroup: boolean;
}

export interface AscTransportRequest {
  readonly method: "GET" | "POST" | "PATCH";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs?: number;
  readonly deadlineTimeout?: boolean;
}

export interface AscTransportResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export type AscTransport = (
  url: string,
  init: AscTransportRequest,
) => Effect.Effect<AscTransportResponse, AscTransportError | AscTimeoutError>;

export interface AscTokenProvider {
  readonly getToken: (nowSeconds: number) => string;
}

export interface AscClient {
  readonly requestJson: (input: {
    readonly method: "GET" | "POST" | "PATCH";
    readonly pathOrUrl: string;
    readonly body?: unknown;
    readonly deadlineMs?: number;
  }) => Effect.Effect<{ readonly status: number; readonly json: unknown }, DistributeError>;
}

export interface DistributeIosTestFlightResult {
  readonly status: "skipped" | "distributed" | "dry-run";
  readonly summary: string;
  readonly appId?: string;
  readonly buildId?: string;
  readonly selectedGroups: ReadonlyArray<AscBetaGroup>;
  readonly whatsNew?: string;
  readonly whatsNewSource?: "changelog" | "fallback";
  readonly localizationAction?: "created" | "updated" | "dry-run";
  readonly reviewSubmission?: {
    readonly status: "submitted" | "already-submitted" | "dry-run";
    readonly submissionId: string | null;
    readonly reviewState: string | null;
  };
}

export interface RunDistributeIosTestFlightOverrides {
  readonly privateKeyPem?: string | Buffer;
  readonly nowMs?: () => number;
  readonly sleep?: (ms: number) => Effect.Effect<void>;
  readonly maxRetries?: number;
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
  readonly requestTimeoutMs?: number;
  readonly logProgress?: (line: string) => Effect.Effect<void>;
}

export function sanitizeSecretText(input: string): string {
  return input
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
      "[REDACTED PRIVATE KEY]",
    )
    .replace(/Bearer\s+[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/giu, "Bearer [REDACTED]");
}

export function formatDistributeIosTestFlightHelp(): string {
  return [
    "Usage: node scripts/projectHub/distribute-ios-testflight.ts [options]",
    "",
    "Wait for an uploaded iOS TestFlight build to finish processing, populate What to Test,",
    "attach it to external TestFlight beta group(s), and ensure Beta App Review submission.",
    "",
    "Options:",
    "  --bundle-id <id>           iOS bundle ID (required).",
    "  --version <X.Y.Z>          Marketing version CFBundleShortVersionString (required).",
    "  --build-number <build>     Build number CFBundleVersion (required).",
    "  --groups <csv|*|all-external>",
    "                             Comma-separated external beta group names/IDs, or * / all-external.",
    "                             Omitted or empty exits 0 with a skip notice without ASC keys.",
    "  --tag <releaseTag>         Optional release tag to derive What to Test from HUB_CHANGELOG.md.",
    `  --changelog-path <path>    Path to changelog markdown (default: ${DEFAULT_CHANGELOG_FILE}).`,
    "  --asc-api-key-path <p8>    Path to App Store Connect API .p8 private key (required with --groups).",
    "  --asc-api-key-id <id>      App Store Connect API Key ID (required with --groups).",
    "  --asc-api-issuer-id <uuid> App Store Connect API Issuer ID (required with --groups).",
    `  --poll-interval-ms <ms>    Build poll interval in ms (default: ${DEFAULT_POLL_INTERVAL_MS}).`,
    `  --poll-timeout-ms <ms>     Build poll timeout in ms (default: ${DEFAULT_POLL_TIMEOUT_MS}).`,
    "  --dry-run                  Validate app, build, groups, and What to Test without mutating ASC.",
    "  -h, --help                 Show this help.",
  ].join("\n");
}

function readFlagValue(
  argv: ReadonlyArray<string>,
  index: number,
  flag: string,
  allowEmpty = false,
):
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly message: string } {
  const value = argv[index + 1];
  if (value === undefined) {
    return { ok: false, message: `Missing value for ${flag}.` };
  }
  if (!allowEmpty && value.length === 0) {
    return { ok: false, message: `Missing value for ${flag}.` };
  }
  if (value.length > 0 && value.startsWith("-")) {
    return { ok: false, message: `Missing value for ${flag}.` };
  }
  return { ok: true, value };
}

function parsePositiveIntegerFlag(
  raw: string,
  flag: string,
):
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly message: string } {
  if (!/^[1-9]\d*$/u.test(raw)) {
    return {
      ok: false,
      message: `Invalid ${flag} "${raw}". Expected a positive integer.`,
    };
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return {
      ok: false,
      message: `Invalid ${flag} "${raw}". Expected a positive integer.`,
    };
  }
  return { ok: true, value: parsed };
}

export function parseBetaGroupSelectors(
  rawGroups: string | undefined,
):
  | { readonly ok: true; readonly value: ParsedBetaGroupSelectors }
  | { readonly ok: false; readonly message: string } {
  if (rawGroups === undefined || rawGroups.trim().length === 0) {
    return { ok: true, value: { kind: "none" } };
  }
  const trimmed = rawGroups.trim();
  if (trimmed === "*" || trimmed.toLowerCase() === "all-external") {
    return { ok: true, value: { kind: "all-external" } };
  }
  const selectors = trimmed
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (selectors.length === 0) {
    return {
      ok: false,
      message: `Invalid --groups "${rawGroups}": no external beta group names or IDs specified.`,
    };
  }
  const hasWildcard = selectors.some(
    (entry) => entry === "*" || entry.toLowerCase() === "all-external",
  );
  if (hasWildcard) {
    return {
      ok: false,
      message: `Invalid --groups "${rawGroups}": use "*" or "all-external" alone rather than combining with specific group selectors.`,
    };
  }
  return { ok: true, value: { kind: "selectors", selectors } };
}

export function parseDistributeIosTestFlightArgs(
  argv: ReadonlyArray<string>,
): ParseDistributeIosTestFlightArgsResult {
  let bundleId: string | undefined;
  let version: string | undefined;
  let buildNumber: string | undefined;
  let groups: string | undefined;
  let tag: string | undefined;
  let changelogPath = DEFAULT_CHANGELOG_FILE;
  let ascApiKeyPath: string | undefined;
  let ascApiKeyId: string | undefined;
  let ascApiIssuerId: string | undefined;
  let pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
  let pollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS;
  let dryRun = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "-h" || arg === "--help") {
      return { kind: "help" };
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (
      arg === "--bundle-id" ||
      arg === "--version" ||
      arg === "--build-number" ||
      arg === "--groups" ||
      arg === "--tag" ||
      arg === "--changelog-path" ||
      arg === "--asc-api-key-path" ||
      arg === "--asc-api-key-id" ||
      arg === "--asc-api-issuer-id" ||
      arg === "--poll-interval-ms" ||
      arg === "--poll-timeout-ms"
    ) {
      const allowEmpty = arg === "--groups" || arg === "--tag";
      const next = readFlagValue(argv, index, arg, allowEmpty);
      if (!next.ok) return { kind: "error", message: next.message };
      index += 1;
      switch (arg) {
        case "--bundle-id":
          bundleId = next.value.trim();
          break;
        case "--version":
          version = next.value.trim();
          break;
        case "--build-number":
          buildNumber = next.value.trim();
          break;
        case "--groups":
          groups = next.value;
          break;
        case "--tag":
          tag = next.value.trim() || undefined;
          break;
        case "--changelog-path":
          changelogPath = next.value.trim();
          break;
        case "--asc-api-key-path":
          ascApiKeyPath = next.value.trim();
          break;
        case "--asc-api-key-id":
          ascApiKeyId = next.value.trim();
          break;
        case "--asc-api-issuer-id":
          ascApiIssuerId = next.value.trim();
          break;
        case "--poll-interval-ms": {
          const parsed = parsePositiveIntegerFlag(next.value, arg);
          if (!parsed.ok) return { kind: "error", message: parsed.message };
          pollIntervalMs = parsed.value;
          break;
        }
        case "--poll-timeout-ms": {
          const parsed = parsePositiveIntegerFlag(next.value, arg);
          if (!parsed.ok) return { kind: "error", message: parsed.message };
          pollTimeoutMs = parsed.value;
          break;
        }
      }
      continue;
    }

    return { kind: "error", message: `Unknown argument: ${arg}` };
  }

  if (!bundleId) {
    return { kind: "error", message: "Missing required argument: --bundle-id." };
  }
  if (!version) {
    return { kind: "error", message: "Missing required argument: --version." };
  }
  if (!buildNumber) {
    return { kind: "error", message: "Missing required argument: --build-number." };
  }

  const parsedGroups = parseBetaGroupSelectors(groups);
  if (!parsedGroups.ok) {
    return { kind: "error", message: parsedGroups.message };
  }

  if (parsedGroups.value.kind !== "none") {
    const missing: Array<string> = [];
    if (!ascApiKeyPath) missing.push("--asc-api-key-path");
    if (!ascApiKeyId) missing.push("--asc-api-key-id");
    if (!ascApiIssuerId) missing.push("--asc-api-issuer-id");
    if (missing.length > 0) {
      return {
        kind: "error",
        message: `Missing required App Store Connect credential flag(s) when --groups is set: ${missing.join(", ")}.`,
      };
    }
  }

  return {
    kind: "options",
    options: {
      bundleId,
      version,
      buildNumber,
      groups: parsedGroups.value.kind === "none" ? undefined : groups?.trim(),
      tag,
      changelogPath: changelogPath || DEFAULT_CHANGELOG_FILE,
      ascApiKeyPath,
      ascApiKeyId,
      ascApiIssuerId,
      pollIntervalMs,
      pollTimeoutMs,
      dryRun,
    },
  };
}

function base64UrlEncodeJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

export function mintAscJwt(input: {
  readonly privateKeyPem: string | Buffer;
  readonly keyId: string;
  readonly issuerId: string;
  readonly nowSeconds: number;
  readonly ttlSeconds?: number;
}): string {
  const iat = Math.floor(input.nowSeconds);
  const ttlSeconds = input.ttlSeconds ?? ASC_JWT_TTL_SECONDS;
  const header = base64UrlEncodeJson({
    alg: "ES256",
    kid: input.keyId,
    typ: "JWT",
  });
  const payload = base64UrlEncodeJson({
    iss: input.issuerId,
    iat,
    exp: iat + ttlSeconds,
    aud: "appstoreconnect-v1",
  });
  const unsigned = `${header}.${payload}`;
  const signature = NodeCrypto.sign("sha256", Buffer.from(unsigned, "utf8"), {
    key: input.privateKeyPem,
    dsaEncoding: "ieee-p1363",
  });
  return `${unsigned}.${signature.toString("base64url")}`;
}

export function createAscTokenProvider(input: {
  readonly privateKeyPem: string | Buffer;
  readonly keyId: string;
  readonly issuerId: string;
  readonly ttlSeconds?: number;
  readonly refreshAgeSeconds?: number;
}): AscTokenProvider {
  const ttlSeconds = input.ttlSeconds ?? ASC_JWT_TTL_SECONDS;
  const refreshAgeSeconds = input.refreshAgeSeconds ?? ASC_JWT_REFRESH_AGE_SECONDS;
  let cached: { readonly token: string; readonly issuedAtSeconds: number } | undefined;

  return {
    getToken: (nowSeconds: number) => {
      const flooredNow = Math.floor(nowSeconds);
      if (
        cached !== undefined &&
        flooredNow >= cached.issuedAtSeconds &&
        flooredNow - cached.issuedAtSeconds < refreshAgeSeconds &&
        flooredNow < cached.issuedAtSeconds + ttlSeconds - 60
      ) {
        return cached.token;
      }
      const token = mintAscJwt({
        privateKeyPem: input.privateKeyPem,
        keyId: input.keyId,
        issuerId: input.issuerId,
        nowSeconds: flooredNow,
        ttlSeconds,
      });
      cached = { token, issuedAtSeconds: flooredNow };
      return token;
    },
  };
}

export function validateAscApiUrl(
  pathOrUrl: string,
): { readonly ok: true; readonly url: string } | { readonly ok: false; readonly error: string } {
  let parsed: URL;
  try {
    parsed = pathOrUrl.startsWith("/") ? new URL(pathOrUrl, ASC_API_ORIGIN) : new URL(pathOrUrl);
  } catch {
    return { ok: false, error: `Invalid App Store Connect URL: "${pathOrUrl}".` };
  }
  if (parsed.protocol !== "https:" || parsed.origin !== ASC_API_ORIGIN) {
    return {
      ok: false,
      error: `Refusing non-App Store Connect URL "${parsed.origin}" (expected ${ASC_API_ORIGIN}).`,
    };
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return {
      ok: false,
      error: "Refusing App Store Connect URL with embedded credentials.",
    };
  }
  return { ok: true, url: parsed.toString() };
}

export function createHttpClientTransport(client: HttpClient.HttpClient): AscTransport {
  return Effect.fn("projectHub.distributeIosTestFlight.httpTransport")(function* (
    url: string,
    init: AscTransportRequest,
  ) {
    let request =
      init.method === "GET"
        ? HttpClientRequest.get(url)
        : init.method === "POST"
          ? HttpClientRequest.post(url)
          : HttpClientRequest.patch(url);
    request = HttpClientRequest.setHeaders(request, init.headers);
    if (init.body !== undefined) {
      request = HttpClientRequest.bodyText(request, init.body, "application/json");
    }

    const executeAndRead = Effect.gen(function* () {
      const response = yield* client.execute(request).pipe(
        Effect.mapError((cause) => {
          const reason = sanitizeSecretText(String(cause));
          return new AscTransportError({
            method: init.method,
            path: url,
            reason,
            message: `App Store Connect ${init.method} ${url} transport error: ${reason}`,
          });
        }),
      );
      const body = yield* response.text.pipe(
        Effect.mapError((cause) => {
          const reason = sanitizeSecretText(String(cause));
          return new AscTransportError({
            method: init.method,
            path: url,
            reason,
            message: `App Store Connect ${init.method} ${url} body read error: ${reason}`,
          });
        }),
      );
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(response.headers)) {
        if (typeof value === "string") {
          headers[key.toLowerCase()] = value;
        }
      }
      return {
        status: response.status,
        headers,
        body,
      } satisfies AscTransportResponse;
    });

    if (init.timeoutMs === undefined) {
      return yield* executeAndRead;
    }

    const timeoutMs = Math.max(1, Math.floor(init.timeoutMs));
    return yield* executeAndRead.pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () =>
          Effect.fail<AscTimeoutError | AscTransportError>(
            init.deadlineTimeout
              ? new AscTimeoutError({
                  step: "request",
                  message: `App Store Connect ${init.method} ${url} exceeded remaining polling deadline (${timeoutMs}ms).`,
                })
              : new AscTransportError({
                  method: init.method,
                  path: url,
                  reason: `request timed out after ${timeoutMs}ms`,
                  message: `App Store Connect ${init.method} ${url} timed out after ${timeoutMs}ms.`,
                }),
          ),
      }),
    );
  });
}

function parseJsonSafe(
  raw: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

function stringifyJson(value: unknown): string {
  return JSON.stringify(value);
}

function extractAscErrorDetail(body: string): string {
  const trimmed = body.trim();
  if (trimmed.length === 0) return "(empty response body)";
  const parsed = parseJsonSafe(trimmed);
  if (parsed.ok && isRecord(parsed.value) && Array.isArray(parsed.value.errors)) {
    const parts: Array<string> = [];
    for (const entry of parsed.value.errors) {
      if (!isRecord(entry)) continue;
      const code = typeof entry.code === "string" ? entry.code : undefined;
      const title = typeof entry.title === "string" ? entry.title : undefined;
      const detail = typeof entry.detail === "string" ? entry.detail : undefined;
      const summary = [code, title, detail].filter(Boolean).join(": ");
      if (summary.length > 0) parts.push(summary);
    }
    if (parts.length > 0) {
      return sanitizeSecretText(parts.join(" | "));
    }
  }
  const snippet = trimmed.length > 300 ? `${trimmed.slice(0, 297)}...` : trimmed;
  return sanitizeSecretText(snippet);
}

export function parseRetryAfterMs(
  retryAfterHeader: string | undefined,
  nowMs: number,
): number | undefined {
  if (!retryAfterHeader) return undefined;
  const trimmed = retryAfterHeader.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.ceil(seconds * 1000);
    }
  }
  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    return Math.max(0, parsedDateMs - nowMs);
  }
  return undefined;
}

function isIdempotentMethod(method: "GET" | "POST" | "PATCH"): boolean {
  return method === "GET" || method === "PATCH";
}

function isServerErrorStatus(status: number): boolean {
  return status >= 500 && status <= 599;
}

export function createAscClient(options: {
  readonly tokenProvider: AscTokenProvider;
  readonly httpClient: HttpClient.HttpClient;
  readonly nowMs?: () => number;
  readonly sleep?: (ms: number) => Effect.Effect<void>;
  readonly maxRetries?: number;
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
  readonly requestTimeoutMs?: number;
}): AscClient {
  const transport = createHttpClientTransport(options.httpClient);
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
  const retryMaxDelayMs = options.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const sleep = options.sleep ?? ((ms: number) => Effect.sleep(`${ms} millis`));

  const getNowMs = Effect.fn("projectHub.distributeIosTestFlight.nowMs")(function* () {
    return options.nowMs ? options.nowMs() : yield* Clock.currentTimeMillis;
  });

  const requestJson = Effect.fn("projectHub.distributeIosTestFlight.requestJson")(
    function* (input: {
      readonly method: "GET" | "POST" | "PATCH";
      readonly pathOrUrl: string;
      readonly body?: unknown;
      readonly deadlineMs?: number;
    }) {
      const validated = validateAscApiUrl(input.pathOrUrl);
      if (!validated.ok) {
        return yield* new AscDistributionError({
          step: "request",
          message: validated.error,
        });
      }
      const url = validated.url;
      const serializedBody = input.body !== undefined ? stringifyJson(input.body) : undefined;
      const idempotent = isIdempotentMethod(input.method);

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        const nowMs = yield* getNowMs();
        let timeoutMs = requestTimeoutMs;
        let deadlineTimeout = false;
        if (input.deadlineMs !== undefined) {
          const remainingMs = input.deadlineMs - nowMs;
          if (remainingMs <= 0) {
            return yield* new AscTimeoutError({
              step: "request",
              message: `Polling deadline exceeded before ${input.method} ${url}.`,
            });
          }
          if (remainingMs <= requestTimeoutMs) {
            timeoutMs = remainingMs;
            deadlineTimeout = true;
          }
        }

        const token = options.tokenProvider.getToken(Math.floor(nowMs / 1000));
        const headers: Record<string, string> = {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        };
        if (serializedBody !== undefined) {
          headers["Content-Type"] = "application/json";
        }

        const requestInit: AscTransportRequest =
          serializedBody !== undefined
            ? { method: input.method, headers, body: serializedBody, timeoutMs, deadlineTimeout }
            : { method: input.method, headers, timeoutMs, deadlineTimeout };

        const responseOrError = yield* transport(url, requestInit).pipe(Effect.result);

        if (responseOrError._tag === "Failure") {
          if (responseOrError.failure._tag === "AscTimeoutError") {
            return yield* responseOrError.failure;
          }
          // Only replay idempotent methods after an ambiguous transport failure; POST creates
          // may already have committed server-side and are reconciled by callers via GET.
          if (idempotent && attempt < maxRetries) {
            const delayMs = Math.min(retryMaxDelayMs, retryBaseDelayMs * 2 ** attempt);
            if (input.deadlineMs !== undefined) {
              const afterMs = yield* getNowMs();
              const remainingMs = input.deadlineMs - afterMs;
              if (remainingMs <= 0 || delayMs >= remainingMs) {
                return yield* new AscTimeoutError({
                  step: "request",
                  message: `Polling deadline exceeded while retrying ${input.method} ${url} after transport error: ${responseOrError.failure.reason}`,
                });
              }
            }
            yield* sleep(delayMs);
            continue;
          }
          return yield* responseOrError.failure;
        }

        const response = responseOrError.success;
        if (response.status >= 200 && response.status < 300) {
          if (response.status === 204 || response.body.trim().length === 0) {
            return { status: response.status, json: null };
          }
          const parsed = parseJsonSafe(response.body);
          if (!parsed.ok) {
            return yield* new AscDistributionError({
              step: "request",
              message: `App Store Connect ${input.method} ${url} returned invalid JSON (HTTP ${response.status}).`,
            });
          }
          return { status: response.status, json: parsed.value };
        }

        const canRetryResponse =
          attempt < maxRetries &&
          (response.status === 429 || (idempotent && isServerErrorStatus(response.status)));

        if (canRetryResponse) {
          const afterMs = yield* getNowMs();
          const retryAfterMs = parseRetryAfterMs(response.headers["retry-after"], afterMs);
          const delayMs =
            retryAfterMs ?? Math.min(retryMaxDelayMs, retryBaseDelayMs * 2 ** attempt);

          if (input.deadlineMs !== undefined) {
            const remainingMs = input.deadlineMs - afterMs;
            if (remainingMs <= 0 || delayMs >= remainingMs) {
              const detail =
                retryAfterMs !== undefined
                  ? `App Store Connect requested Retry-After of ${Math.ceil(retryAfterMs / 1000)}s, which exceeds remaining polling deadline (${Math.max(0, Math.ceil(remainingMs / 1000))}s).`
                  : `Polling deadline exceeded while retrying HTTP ${response.status} from ${input.method} ${url}.`;
              return yield* new AscTimeoutError({
                step: "request",
                message: detail,
              });
            }
          }

          yield* sleep(delayMs);
          continue;
        }

        const detail = extractAscErrorDetail(response.body);
        return yield* new AscHttpError({
          status: response.status,
          method: input.method,
          path: url,
          detail,
          message: `App Store Connect ${input.method} ${url} failed with HTTP ${response.status}: ${detail}`,
        });
      }

      return yield* new AscDistributionError({
        step: "request",
        message: `App Store Connect ${input.method} ${url} exhausted retries.`,
      });
    },
  );

  return { requestJson };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const resolveAppByBundleId = Effect.fn("projectHub.distributeIosTestFlight.resolveApp")(
  function* (client: AscClient, bundleId: string) {
    const path = `/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}&limit=1`;
    const { json } = yield* client.requestJson({ method: "GET", pathOrUrl: path });
    const data = isRecord(json) && Array.isArray(json.data) ? json.data : [];
    const first = data[0];
    if (!isRecord(first) || typeof first.id !== "string" || first.id.length === 0) {
      return yield* new AscDistributionError({
        step: "resolve-app",
        message: `No App Store Connect app found for bundle ID "${bundleId}".`,
      });
    }
    return first.id;
  },
);

export const pollForValidBuild = Effect.fn("projectHub.distributeIosTestFlight.pollForValidBuild")(
  function* (options: {
    readonly client: AscClient;
    readonly appId: string;
    readonly version: string;
    readonly buildNumber: string;
    readonly pollIntervalMs: number;
    readonly pollTimeoutMs: number;
    readonly nowMs?: () => number;
    readonly sleep?: (ms: number) => Effect.Effect<void>;
    readonly logProgress?: (line: string) => Effect.Effect<void>;
  }) {
    const sleep = options.sleep ?? ((ms: number) => Effect.sleep(`${ms} millis`));
    const getNowMs = Effect.fn("projectHub.distributeIosTestFlight.pollNowMs")(function* () {
      return options.nowMs ? options.nowMs() : yield* Clock.currentTimeMillis;
    });

    const path =
      `/v1/builds?filter[app]=${encodeURIComponent(options.appId)}` +
      `&filter[preReleaseVersion.version]=${encodeURIComponent(options.version)}` +
      `&filter[version]=${encodeURIComponent(options.buildNumber)}&limit=1`;

    const startMs = yield* getNowMs();
    const deadlineMs = startMs + options.pollTimeoutMs;
    let lastState = "MISSING";

    for (let attempt = 1; ; attempt += 1) {
      const responseResult = yield* options.client
        .requestJson({ method: "GET", pathOrUrl: path, deadlineMs })
        .pipe(Effect.result);

      if (responseResult._tag === "Failure") {
        if (responseResult.failure._tag === "AscTimeoutError") {
          const nowMs = yield* getNowMs();
          const elapsedSec = Math.round((nowMs - startMs) / 1000);
          return yield* new AscDistributionError({
            step: "poll-build",
            message: `Timed out after ${elapsedSec}s waiting for App Store Connect build ${options.version} (${options.buildNumber}) to become VALID (last state: ${lastState}): ${responseResult.failure.message}`,
          });
        }
        return yield* responseResult.failure;
      }

      const { json } = responseResult.success;
      const data = isRecord(json) && Array.isArray(json.data) ? json.data : [];
      const first = data[0];
      if (isRecord(first) && typeof first.id === "string" && first.id.length > 0) {
        const attributes = isRecord(first.attributes) ? first.attributes : {};
        const processingState =
          typeof attributes.processingState === "string" ? attributes.processingState : "UNKNOWN";
        const buildVersion =
          typeof attributes.version === "string" ? attributes.version : options.buildNumber;
        lastState = processingState;

        if (processingState === "VALID") {
          return {
            id: first.id,
            version: buildVersion,
            processingState,
          } satisfies AscBuild;
        }
        if (processingState === "FAILED" || processingState === "INVALID") {
          return yield* new AscDistributionError({
            step: "poll-build",
            message: `App Store Connect build ${options.version} (${options.buildNumber}) [${first.id}] entered terminal processingState "${processingState}".`,
          });
        }
      } else {
        lastState = "MISSING";
      }

      const nowMs = yield* getNowMs();
      const remainingMs = deadlineMs - nowMs;
      if (remainingMs <= 0 || options.pollIntervalMs >= remainingMs) {
        const elapsedSec = Math.round((nowMs - startMs) / 1000);
        return yield* new AscDistributionError({
          step: "poll-build",
          message: `Timed out after ${elapsedSec}s waiting for App Store Connect build ${options.version} (${options.buildNumber}) to become VALID (last state: ${lastState}).`,
        });
      }

      const waitMs = options.pollIntervalMs;
      if (options.logProgress) {
        const elapsedSec = Math.round((nowMs - startMs) / 1000);
        yield* options.logProgress(
          `[poll #${attempt}, ${elapsedSec}s] Build ${options.version} (${options.buildNumber}): ${lastState} — retrying in ${Math.ceil(waitMs / 1000)}s...`,
        );
      }
      yield* sleep(waitMs);
    }
  },
);

export const fetchAllBetaGroups = Effect.fn(
  "projectHub.distributeIosTestFlight.fetchAllBetaGroups",
)(function* (client: AscClient, appId: string, maxPages = MAX_BETA_GROUP_PAGES) {
  const groups: Array<AscBetaGroup> = [];
  const seenUrls = new Set<string>();
  let nextPathOrUrl: string | undefined =
    `/v1/apps/${encodeURIComponent(appId)}/betaGroups?limit=200`;

  let pageCount = 0;
  while (nextPathOrUrl !== undefined) {
    const validated = validateAscApiUrl(nextPathOrUrl);
    if (!validated.ok) {
      return yield* new AscDistributionError({
        step: "fetch-beta-groups",
        message: validated.error,
      });
    }
    if (seenUrls.has(validated.url)) {
      return yield* new AscDistributionError({
        step: "fetch-beta-groups",
        message: `Detected pagination loop while listing beta groups: repeated URL ${validated.url}.`,
      });
    }
    pageCount += 1;
    if (pageCount > maxPages) {
      return yield* new AscDistributionError({
        step: "fetch-beta-groups",
        message: `Exceeded maximum beta group pagination depth (${maxPages} pages).`,
      });
    }
    seenUrls.add(validated.url);

    const { json } = yield* client.requestJson({ method: "GET", pathOrUrl: validated.url });
    const data = isRecord(json) && Array.isArray(json.data) ? json.data : [];
    for (const entry of data) {
      if (!isRecord(entry) || typeof entry.id !== "string" || entry.id.length === 0) continue;
      const attributes = isRecord(entry.attributes) ? entry.attributes : {};
      const name = typeof attributes.name === "string" ? attributes.name : "";
      const isInternalGroup = attributes.isInternalGroup !== false;
      groups.push({ id: entry.id, name, isInternalGroup });
    }

    const links = isRecord(json) && isRecord(json.links) ? json.links : undefined;
    nextPathOrUrl =
      links && typeof links.next === "string" && links.next.trim().length > 0
        ? links.next.trim()
        : undefined;
  }

  return groups as ReadonlyArray<AscBetaGroup>;
});

export function selectExternalBetaGroups(
  allGroups: ReadonlyArray<AscBetaGroup>,
  parsedSelectors: Exclude<ParsedBetaGroupSelectors, { readonly kind: "none" }>,
):
  | { readonly ok: true; readonly groups: ReadonlyArray<AscBetaGroup> }
  | { readonly ok: false; readonly message: string } {
  const externalGroups = allGroups.filter((group) => group.isInternalGroup === false);
  const internalGroups = allGroups.filter((group) => group.isInternalGroup === true);

  if (parsedSelectors.kind === "all-external") {
    if (externalGroups.length === 0) {
      return {
        ok: false,
        message:
          "No external TestFlight beta groups exist for this app (all groups are internal or none exist).",
      };
    }
    const deduped: Array<AscBetaGroup> = [];
    const seen = new Set<string>();
    for (const group of externalGroups) {
      if (!seen.has(group.id)) {
        seen.add(group.id);
        deduped.push(group);
      }
    }
    return { ok: true, groups: deduped };
  }

  const selected: Array<AscBetaGroup> = [];
  const seenIds = new Set<string>();

  for (const selector of parsedSelectors.selectors) {
    const normalized = selector.trim().toLowerCase();
    const exactIdMatch = externalGroups.find((group) => group.id === selector);
    if (exactIdMatch) {
      if (!seenIds.has(exactIdMatch.id)) {
        seenIds.add(exactIdMatch.id);
        selected.push(exactIdMatch);
      }
      continue;
    }

    const nameMatches = externalGroups.filter(
      (group) => group.name.trim().toLowerCase() === normalized,
    );
    if (nameMatches.length === 1) {
      const match = nameMatches[0]!;
      if (!seenIds.has(match.id)) {
        seenIds.add(match.id);
        selected.push(match);
      }
      continue;
    }

    if (nameMatches.length > 1) {
      const details = nameMatches.map((group) => `"${group.name}" (${group.id})`).join(", ");
      return {
        ok: false,
        message: `Beta group selector "${selector}" is ambiguous across multiple external groups: ${details}. Specify the group ID instead.`,
      };
    }

    const internalMatch = internalGroups.find(
      (group) => group.id === selector || group.name.trim().toLowerCase() === normalized,
    );
    if (internalMatch) {
      return {
        ok: false,
        message: `Beta group selector "${selector}" matched internal group "${internalMatch.name}" (${internalMatch.id}). Internal groups are not targeted by external TestFlight distribution.`,
      };
    }

    const available =
      externalGroups.length > 0
        ? externalGroups.map((group) => `"${group.name}" (${group.id})`).join(", ")
        : "(none)";
    return {
      ok: false,
      message: `External TestFlight beta group "${selector}" was not found. Available external groups: ${available}.`,
    };
  }

  return { ok: true, groups: selected };
}

function renderInlineTokensToPlainText(tokens: ReadonlyArray<InlineMarkdownToken>): string {
  return tokens
    .map((token) => {
      switch (token.type) {
        case "text":
          return token.value;
        case "code":
          return token.value;
        case "strong":
          return renderInlineTokensToPlainText(token.children);
        case "link":
          return token.label;
      }
    })
    .join("");
}

function stripRawMarkdownToPlainText(text: string): string {
  return text
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => {
      const withoutHeading = line.replace(/^#{1,6}\s+/u, "");
      return renderInlineTokensToPlainText(parseInlineMarkdown(withoutHeading)).trimEnd();
    })
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function truncateUtf8Bytes(text: string, maxBytes: number, ellipsis = "..."): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  const ellipsisBytes = Buffer.byteLength(ellipsis, "utf8");
  if (maxBytes <= ellipsisBytes) {
    let prefix = "";
    let used = 0;
    for (const char of text) {
      const charBytes = Buffer.byteLength(char, "utf8");
      if (used + charBytes > maxBytes) break;
      prefix += char;
      used += charBytes;
    }
    return prefix;
  }

  const budget = maxBytes - ellipsisBytes;
  let prefix = "";
  let used = 0;
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (used + charBytes > budget) break;
    prefix += char;
    used += charBytes;
  }
  return `${prefix.trimEnd()}${ellipsis}`;
}

const ASC_WHATS_NEW_REPLACEMENTS: Readonly<Record<string, string>> = {
  "★": "*",
  "☆": "*",
  "→": "->",
  "←": "<-",
  "↔": "<->",
  "⌘": "Cmd",
};
const ASC_WHATS_NEW_REPLACEMENT_RE = /[★☆→←↔⌘]/gu;
// App Store Connect rejects Unicode symbols/dingbats/emojis (\p{So}, non-ASCII \p{Sk}),
// format/private-use/surrogate code points, variation selectors, and control chars except \n/\t.
const ASC_WHATS_NEW_DISALLOWED_RE =
  /[\p{So}\p{Cf}\p{Co}\p{Cs}\uFE0E\uFE0F\u20E3]|(?![ -~])\p{Sk}|(?![\n\t])\p{Cc}/gu;

function sanitizeTestFlightWhatsNew(text: string): string {
  const sanitizedLines: Array<string> = [];
  for (const rawLine of text.replace(/\r\n?/gu, "\n").split("\n")) {
    if (rawLine.trim().length === 0) {
      sanitizedLines.push("");
      continue;
    }
    const line = rawLine
      .replace(ASC_WHATS_NEW_REPLACEMENT_RE, (char) => ASC_WHATS_NEW_REPLACEMENTS[char] ?? "")
      .replace(ASC_WHATS_NEW_DISALLOWED_RE, "")
      .replace(/[^\S\n\t]+/gu, " ")
      .replace(/^ +/gu, "")
      .trimEnd();
    if (line.length > 0) {
      sanitizedLines.push(line);
    }
  }
  return sanitizedLines
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

export function formatTestFlightWhatsNew(
  rawText: string,
  maxBytes = TESTFLIGHT_WHATS_NEW_MAX_BYTES,
): string {
  const cleaned = sanitizeTestFlightWhatsNew(stripRawMarkdownToPlainText(rawText));
  return truncateUtf8Bytes(cleaned, maxBytes);
}

function formatChangelogEntryForTestFlight(entry: {
  readonly summary: string | null;
  readonly sections: ReadonlyArray<ChangelogCategorySection>;
}): string {
  const blocks: Array<string> = [];
  if (entry.summary && entry.summary.trim().length > 0) {
    blocks.push(renderInlineTokensToPlainText(parseInlineMarkdown(entry.summary)));
  }
  for (const section of entry.sections) {
    const bullets = section.items
      .map((item) => `- ${renderInlineTokensToPlainText(parseInlineMarkdown(item))}`)
      .join("\n");
    blocks.push(`${section.category}:\n${bullets}`);
  }
  return blocks.join("\n\n");
}

function hasChangelogBody(entry: {
  readonly summary: string | null;
  readonly sections: ReadonlyArray<ChangelogCategorySection>;
}): boolean {
  return (entry.summary !== null && entry.summary.trim().length > 0) || entry.sections.length > 0;
}

export function deriveWhatsNewFromChangelogMarkdown(input: {
  readonly markdown: string | undefined;
  readonly tag: string | undefined;
  readonly version: string;
  readonly maxBytes?: number;
}): { readonly text: string; readonly source: "changelog" | "fallback" } {
  const fallbackLabel = input.tag && input.tag.trim().length > 0 ? input.tag.trim() : input.version;
  const fallback = formatTestFlightWhatsNew(`B3 Project Hub ${fallbackLabel}`, input.maxBytes);

  if (!input.tag || input.tag.trim().length === 0 || !input.markdown) {
    return { text: fallback, source: "fallback" };
  }

  const parsed = parseHubChangelog(input.markdown);
  if (parsed.errors.length > 0) {
    return { text: fallback, source: "fallback" };
  }

  const tag = input.tag.trim();
  const matched = parsed.changelog.releases.find((release) => release.tag === tag);
  if (matched && hasChangelogBody(matched)) {
    const formatted = formatTestFlightWhatsNew(
      formatChangelogEntryForTestFlight(matched),
      input.maxBytes,
    );
    if (formatted.length > 0) {
      return { text: formatted, source: "changelog" };
    }
  }

  if (
    deriveReleaseChannel(tag) === "nightly" &&
    parsed.changelog.unreleased &&
    hasChangelogBody(parsed.changelog.unreleased)
  ) {
    const formatted = formatTestFlightWhatsNew(
      formatChangelogEntryForTestFlight(parsed.changelog.unreleased),
      input.maxBytes,
    );
    if (formatted.length > 0) {
      return { text: formatted, source: "changelog" };
    }
  }

  return { text: fallback, source: "fallback" };
}

function isAmbiguousWriteError(error: DistributeError): boolean {
  return (
    error._tag === "AscTransportError" ||
    (error._tag === "AscHttpError" && (error.status === 409 || isServerErrorStatus(error.status)))
  );
}

const findBetaBuildLocalizationId = Effect.fn(
  "projectHub.distributeIosTestFlight.findBetaBuildLocalizationId",
)(function* (client: AscClient, buildId: string, locale: string) {
  const listPath = `/v1/builds/${encodeURIComponent(buildId)}/betaBuildLocalizations?limit=50`;
  const { json } = yield* client.requestJson({ method: "GET", pathOrUrl: listPath });
  const data = isRecord(json) && Array.isArray(json.data) ? json.data : [];
  for (const entry of data) {
    if (!isRecord(entry) || typeof entry.id !== "string") continue;
    const attributes = isRecord(entry.attributes) ? entry.attributes : {};
    if (attributes.locale === locale) {
      return entry.id;
    }
  }
  return undefined;
});

const patchBetaBuildLocalization = Effect.fn(
  "projectHub.distributeIosTestFlight.patchBetaBuildLocalization",
)(function* (client: AscClient, localizationId: string, whatsNew: string) {
  yield* client.requestJson({
    method: "PATCH",
    pathOrUrl: `/v1/betaBuildLocalizations/${encodeURIComponent(localizationId)}`,
    body: {
      data: {
        type: "betaBuildLocalizations",
        id: localizationId,
        attributes: { whatsNew },
      },
    },
  });
  return { action: "updated" as const, id: localizationId };
});

export const upsertBetaBuildLocalization = Effect.fn(
  "projectHub.distributeIosTestFlight.upsertBetaBuildLocalization",
)(function* (client: AscClient, buildId: string, whatsNew: string, locale = "en-US") {
  const existingId = yield* findBetaBuildLocalizationId(client, buildId, locale);
  if (existingId !== undefined) {
    return yield* patchBetaBuildLocalization(client, existingId, whatsNew);
  }

  const createResult = yield* client
    .requestJson({
      method: "POST",
      pathOrUrl: "/v1/betaBuildLocalizations",
      body: {
        data: {
          type: "betaBuildLocalizations",
          attributes: { locale, whatsNew },
          relationships: {
            build: {
              data: {
                type: "builds",
                id: buildId,
              },
            },
          },
        },
      },
    })
    .pipe(Effect.result);

  if (createResult._tag === "Success") {
    const createdId =
      isRecord(createResult.success.json) &&
      isRecord(createResult.success.json.data) &&
      typeof createResult.success.json.data.id === "string"
        ? createResult.success.json.data.id
        : undefined;
    return { action: "created" as const, id: createdId };
  }

  // Reconcile ambiguous POST outcomes via GET before failing so a committed create followed by
  // a dropped response or concurrent 409 recovers cleanly via PATCH instead of replaying POST.
  if (isAmbiguousWriteError(createResult.failure)) {
    const reconciled = yield* findBetaBuildLocalizationId(client, buildId, locale).pipe(
      Effect.result,
    );
    if (reconciled._tag === "Success" && reconciled.success !== undefined) {
      return yield* patchBetaBuildLocalization(client, reconciled.success, whatsNew);
    }
  }

  return yield* createResult.failure;
});

export const attachBuildToBetaGroups = Effect.fn(
  "projectHub.distributeIosTestFlight.attachBuildToBetaGroups",
)(function* (client: AscClient, buildId: string, groups: ReadonlyArray<AscBetaGroup>) {
  for (const group of groups) {
    const attachResult = yield* client
      .requestJson({
        method: "POST",
        pathOrUrl: `/v1/betaGroups/${encodeURIComponent(group.id)}/relationships/builds`,
        body: {
          data: [{ type: "builds", id: buildId }],
        },
      })
      .pipe(Effect.result);

    if (attachResult._tag === "Success") {
      continue;
    }

    if (isAmbiguousWriteError(attachResult.failure)) {
      const verify = yield* client
        .requestJson({
          method: "GET",
          pathOrUrl: `/v1/builds?filter[id]=${encodeURIComponent(buildId)}&filter[betaGroups]=${encodeURIComponent(group.id)}&limit=1`,
        })
        .pipe(Effect.result);
      if (verify._tag === "Success") {
        const data =
          isRecord(verify.success.json) && Array.isArray(verify.success.json.data)
            ? verify.success.json.data
            : [];
        const alreadyAttached = data.some((entry) => isRecord(entry) && entry.id === buildId);
        if (alreadyAttached) {
          continue;
        }
      }
    }

    return yield* attachResult.failure;
  }
});

type ReadReviewSubmissionResult =
  | { readonly kind: "missing" }
  | {
      readonly kind: "present";
      readonly submissionId: string;
      readonly reviewState: string | null;
    };

const readBetaAppReviewSubmission = Effect.fn(
  "projectHub.distributeIosTestFlight.readBetaAppReviewSubmission",
)(function* (client: AscClient, buildId: string) {
  const existingPath = `/v1/builds/${encodeURIComponent(buildId)}/betaAppReviewSubmission`;
  const existingResult = yield* client
    .requestJson({ method: "GET", pathOrUrl: existingPath })
    .pipe(Effect.result);

  if (existingResult._tag === "Failure") {
    if (existingResult.failure._tag === "AscHttpError" && existingResult.failure.status === 404) {
      return { kind: "missing" } satisfies ReadReviewSubmissionResult;
    }
    return yield* existingResult.failure;
  }

  const json = existingResult.success.json;
  const data = isRecord(json) ? json.data : null;
  if (isRecord(data) && typeof data.id === "string" && data.id.length > 0) {
    const attributes = isRecord(data.attributes) ? data.attributes : {};
    const reviewState =
      typeof attributes.betaReviewState === "string" ? attributes.betaReviewState : null;
    return {
      kind: "present",
      submissionId: data.id,
      reviewState,
    } satisfies ReadReviewSubmissionResult;
  }

  return { kind: "missing" } satisfies ReadReviewSubmissionResult;
});

function validateExistingReviewState(
  buildId: string,
  submissionId: string,
  reviewState: string | null,
  contextError?: string,
): Effect.Effect<
  {
    readonly status: "already-submitted";
    readonly submissionId: string;
    readonly reviewState: string;
  },
  AscDistributionError
> {
  if (reviewState !== null && ACCEPTED_BETA_REVIEW_STATES.has(reviewState)) {
    return Effect.succeed({
      status: "already-submitted" as const,
      submissionId,
      reviewState,
    });
  }
  const suffix = contextError ? ` (submit error: ${contextError})` : "";
  return Effect.fail(
    new AscDistributionError({
      step: "beta-review",
      message: `Beta App Review submission "${submissionId}" for build "${buildId}" is in non-distributable state "${reviewState ?? "UNKNOWN"}" (expected WAITING_FOR_REVIEW, IN_REVIEW, or APPROVED)${suffix}.`,
    }),
  );
}

export const ensureBetaAppReviewSubmission = Effect.fn(
  "projectHub.distributeIosTestFlight.ensureBetaAppReviewSubmission",
)(function* (client: AscClient, buildId: string) {
  const existing = yield* readBetaAppReviewSubmission(client, buildId);
  if (existing.kind === "present") {
    return yield* validateExistingReviewState(buildId, existing.submissionId, existing.reviewState);
  }

  const submitResult = yield* client
    .requestJson({
      method: "POST",
      pathOrUrl: "/v1/betaAppReviewSubmissions",
      body: {
        data: {
          type: "betaAppReviewSubmissions",
          relationships: {
            build: {
              data: {
                type: "builds",
                id: buildId,
              },
            },
          },
        },
      },
    })
    .pipe(Effect.result);

  if (submitResult._tag === "Success") {
    const json = submitResult.success.json;
    const data = isRecord(json) && isRecord(json.data) ? json.data : undefined;
    const submissionId = data && typeof data.id === "string" ? data.id : null;
    const attributes = data && isRecord(data.attributes) ? data.attributes : {};
    const reviewState =
      typeof attributes.betaReviewState === "string" ? attributes.betaReviewState : null;
    if (reviewState !== null && !ACCEPTED_BETA_REVIEW_STATES.has(reviewState)) {
      return yield* new AscDistributionError({
        step: "beta-review",
        message: `Beta App Review submission "${submissionId ?? "unknown"}" for build "${buildId}" returned non-distributable state "${reviewState}".`,
      });
    }
    return {
      status: "submitted" as const,
      submissionId,
      reviewState,
    };
  }

  if (isAmbiguousWriteError(submitResult.failure)) {
    const rechecked = yield* readBetaAppReviewSubmission(client, buildId).pipe(Effect.result);
    if (rechecked._tag === "Success") {
      if (rechecked.success.kind === "present") {
        return yield* validateExistingReviewState(
          buildId,
          rechecked.success.submissionId,
          rechecked.success.reviewState,
          submitResult.failure.message,
        );
      }
      return yield* new AscDistributionError({
        step: "beta-review",
        message: `Beta App Review submission for build "${buildId}" failed and re-check confirmed no active submission for this build (another build may already be in review or required metadata may be missing): ${submitResult.failure.message}`,
      });
    }
    return yield* new AscDistributionError({
      step: "beta-review",
      message: `Beta App Review submission for build "${buildId}" failed (${submitResult.failure.message}) and follow-up submission lookup also failed (${rechecked.failure.message}).`,
    });
  }

  return yield* submitResult.failure;
});

export function formatDistributionSummary(input: {
  readonly status: "skipped" | "distributed" | "dry-run";
  readonly version: string;
  readonly buildNumber: string;
  readonly buildId?: string;
  readonly selectedGroups: ReadonlyArray<AscBetaGroup>;
  readonly whatsNewLength?: number;
  readonly whatsNewSource?: "changelog" | "fallback";
  readonly localizationAction?: "created" | "updated" | "dry-run";
  readonly reviewSubmission?: {
    readonly status: "submitted" | "already-submitted" | "dry-run";
    readonly submissionId: string | null;
    readonly reviewState: string | null;
  };
}): string {
  if (input.status === "skipped") {
    return `- iOS external TestFlight distribution: skipped (no external beta groups configured for ${input.version} (${input.buildNumber}))`;
  }

  const heading =
    input.status === "dry-run"
      ? "### iOS External TestFlight Distribution (dry-run)"
      : "### iOS External TestFlight Distribution";
  const groupList = input.selectedGroups
    .map((group) => `\`${group.name || group.id}\` (\`${group.id}\`)`)
    .join(", ");
  const whatsNewDesc =
    input.localizationAction === "dry-run"
      ? `dry-run (would set ${input.whatsNewLength ?? 0} chars from ${input.whatsNewSource ?? "fallback"})`
      : `${input.localizationAction ?? "updated"} (${input.whatsNewLength ?? 0} chars from ${input.whatsNewSource ?? "fallback"})`;

  let reviewDesc = "dry-run (skipped submission)";
  if (input.reviewSubmission && input.reviewSubmission.status !== "dry-run") {
    const details = [input.reviewSubmission.submissionId, input.reviewSubmission.reviewState]
      .filter((entry): entry is string => entry !== null && entry.length > 0)
      .map((entry) => `\`${entry}\``)
      .join(", ");
    reviewDesc =
      details.length > 0
        ? `${input.reviewSubmission.status} (${details})`
        : input.reviewSubmission.status;
  }

  return [
    heading,
    `- Build: \`${input.version}\` (\`${input.buildNumber}\`) — ASC build \`${input.buildId ?? "unknown"}\` (\`VALID\`)`,
    `- External beta groups (${input.selectedGroups.length}): ${groupList}`,
    `- What to Test (\`en-US\`): ${whatsNewDesc}`,
    `- Beta App Review: ${reviewDesc}`,
  ].join("\n");
}

export const runDistributeIosTestFlight = Effect.fn("projectHub.distributeIosTestFlight.run")(
  function* (
    options: DistributeIosTestFlightOptions,
    overrides: RunDistributeIosTestFlightOverrides = {},
  ) {
    const parsedSelectors = parseBetaGroupSelectors(options.groups);
    if (!parsedSelectors.ok) {
      return yield* new AscDistributionError({
        step: "validate",
        message: parsedSelectors.message,
      });
    }

    if (parsedSelectors.value.kind === "none") {
      const summary = formatDistributionSummary({
        status: "skipped",
        version: options.version,
        buildNumber: options.buildNumber,
        selectedGroups: [],
      });
      return {
        status: "skipped",
        summary,
        selectedGroups: [],
      } satisfies DistributeIosTestFlightResult;
    }

    if (!options.ascApiKeyId || !options.ascApiIssuerId) {
      return yield* new AscDistributionError({
        step: "credentials",
        message: "Missing App Store Connect API key ID or issuer ID.",
      });
    }

    const fs = yield* FileSystem.FileSystem;
    let privateKeyPem: string | Buffer;
    if (overrides.privateKeyPem !== undefined) {
      privateKeyPem = overrides.privateKeyPem;
    } else {
      if (!options.ascApiKeyPath) {
        return yield* new AscDistributionError({
          step: "credentials",
          message: "Missing --asc-api-key-path.",
        });
      }
      privateKeyPem = yield* fs.readFileString(options.ascApiKeyPath).pipe(
        Effect.mapError(
          (cause) =>
            new AscDistributionError({
              step: "credentials",
              message: `Could not read App Store Connect API key file at "${options.ascApiKeyPath}".`,
              cause,
            }),
        ),
      );
    }

    const httpClient = yield* HttpClient.HttpClient;
    const tokenProvider = createAscTokenProvider({
      privateKeyPem,
      keyId: options.ascApiKeyId,
      issuerId: options.ascApiIssuerId,
    });

    const client = createAscClient({
      tokenProvider,
      httpClient,
      ...(overrides.nowMs ? { nowMs: overrides.nowMs } : {}),
      ...(overrides.sleep ? { sleep: overrides.sleep } : {}),
      ...(overrides.maxRetries !== undefined ? { maxRetries: overrides.maxRetries } : {}),
      ...(overrides.retryBaseDelayMs !== undefined
        ? { retryBaseDelayMs: overrides.retryBaseDelayMs }
        : {}),
      ...(overrides.retryMaxDelayMs !== undefined
        ? { retryMaxDelayMs: overrides.retryMaxDelayMs }
        : {}),
      ...(overrides.requestTimeoutMs !== undefined
        ? { requestTimeoutMs: overrides.requestTimeoutMs }
        : {}),
    });

    const logProgress = overrides.logProgress ?? ((line: string) => Console.error(line));

    const appId = yield* resolveAppByBundleId(client, options.bundleId);
    const build = yield* pollForValidBuild({
      client,
      appId,
      version: options.version,
      buildNumber: options.buildNumber,
      pollIntervalMs: options.pollIntervalMs,
      pollTimeoutMs: options.pollTimeoutMs,
      ...(overrides.nowMs ? { nowMs: overrides.nowMs } : {}),
      ...(overrides.sleep ? { sleep: overrides.sleep } : {}),
      logProgress,
    });

    const allGroups = yield* fetchAllBetaGroups(client, appId);
    const selectedResult = selectExternalBetaGroups(allGroups, parsedSelectors.value);
    if (!selectedResult.ok) {
      return yield* new AscDistributionError({
        step: "select-groups",
        message: selectedResult.message,
      });
    }
    const selectedGroups = selectedResult.groups;

    let changelogMarkdown: string | undefined;
    if (options.tag) {
      changelogMarkdown = yield* fs
        .readFileString(options.changelogPath)
        .pipe(Effect.orElseSucceed(() => undefined as string | undefined));
    }

    const whatsNewResolved = deriveWhatsNewFromChangelogMarkdown({
      markdown: changelogMarkdown,
      tag: options.tag,
      version: options.version,
    });

    if (options.dryRun) {
      const reviewSubmission = {
        status: "dry-run" as const,
        submissionId: null,
        reviewState: null,
      };
      const summary = formatDistributionSummary({
        status: "dry-run",
        version: options.version,
        buildNumber: options.buildNumber,
        buildId: build.id,
        selectedGroups,
        whatsNewLength: whatsNewResolved.text.length,
        whatsNewSource: whatsNewResolved.source,
        localizationAction: "dry-run",
        reviewSubmission,
      });
      return {
        status: "dry-run",
        summary,
        appId,
        buildId: build.id,
        selectedGroups,
        whatsNew: whatsNewResolved.text,
        whatsNewSource: whatsNewResolved.source,
        localizationAction: "dry-run",
        reviewSubmission,
      } satisfies DistributeIosTestFlightResult;
    }

    const localization = yield* upsertBetaBuildLocalization(
      client,
      build.id,
      whatsNewResolved.text,
    );
    yield* attachBuildToBetaGroups(client, build.id, selectedGroups);
    const reviewSubmission = yield* ensureBetaAppReviewSubmission(client, build.id);

    const summary = formatDistributionSummary({
      status: "distributed",
      version: options.version,
      buildNumber: options.buildNumber,
      buildId: build.id,
      selectedGroups,
      whatsNewLength: whatsNewResolved.text.length,
      whatsNewSource: whatsNewResolved.source,
      localizationAction: localization.action,
      reviewSubmission,
    });

    return {
      status: "distributed",
      summary,
      appId,
      buildId: build.id,
      selectedGroups,
      whatsNew: whatsNewResolved.text,
      whatsNewSource: whatsNewResolved.source,
      localizationAction: localization.action,
      reviewSubmission,
    } satisfies DistributeIosTestFlightResult;
  },
);

const main = Effect.fn("projectHub.distributeIosTestFlight.main")(function* () {
  const argv = yield* HostProcess.Arguments;
  const parsed = parseDistributeIosTestFlightArgs(argv.slice(2));
  if (parsed.kind === "help") {
    yield* Console.log(formatDistributeIosTestFlightHelp());
    return;
  }
  if (parsed.kind === "error") {
    yield* Console.error(`Error: ${parsed.message}`);
    yield* Console.error("Run with --help for usage.");
    process.exitCode = 2;
    return;
  }

  const outcome = yield* runDistributeIosTestFlight(parsed.options).pipe(Effect.result);
  if (outcome._tag === "Failure") {
    yield* Console.error(`Error: ${sanitizeSecretText(outcome.failure.message)}`);
    process.exitCode = 1;
    return;
  }

  yield* Console.log(outcome.success.summary);
});

if (import.meta.main) {
  main().pipe(Effect.provide([NodeServices.layer, FetchHttpClient.layer]), NodeRuntime.runMain);
}
