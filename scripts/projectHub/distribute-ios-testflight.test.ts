// oxlint-disable effecttsgo/node-builtin-import -- Generates ephemeral EC P-256 keys to verify ES256 JWT signing in unit tests.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import {
  ASC_API_ORIGIN,
  ASC_JWT_REFRESH_AGE_SECONDS,
  ASC_JWT_TTL_SECONDS,
  TESTFLIGHT_WHATS_NEW_MAX_BYTES,
  attachBuildToBetaGroups,
  createAscClient,
  createAscTokenProvider,
  deriveWhatsNewFromChangelogMarkdown,
  ensureBetaAppReviewSubmission,
  fetchAllBetaGroups,
  formatTestFlightWhatsNew,
  mintAscJwt,
  parseBetaGroupSelectors,
  parseDistributeIosTestFlightArgs,
  parseRetryAfterMs,
  pollForValidBuild,
  runDistributeIosTestFlight,
  sanitizeSecretText,
  selectExternalBetaGroups,
  upsertBetaBuildLocalization,
  validateAscApiUrl,
  type AscBetaGroup,
} from "./distribute-ios-testflight.ts";

const TEST_KEY_PAIR = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const TEST_PRIVATE_KEY_PEM = TEST_KEY_PAIR.privateKey
  .export({ type: "pkcs8", format: "pem" })
  .toString();
const TEST_PUBLIC_KEY = TEST_KEY_PAIR.publicKey;

const SAMPLE_CHANGELOG = `# B3 Project Hub Changelog

Release notes for [B3 Project Hub](https://b3hub.dev).

## Unreleased

Nightly summary with \`code\` and **bold** and [docs](/start).

### New

- **External TestFlight distribution**: Automatically distributes iOS builds to external beta groups.

## v0.1.13-hub.1 — 2026-12-05

Stable release summary for **B3 Project Hub**.

### New

- **Native iPhone Duo iOS builds**: Built with \`iOS 27.1\` SDK.

### Fixed

- Fixed [TestFlight link](https://b3hub.dev/changelog) formatting.
`;

type MockFetchFn = (url: string, init: RequestInit | undefined) => Promise<Response>;

function jsonResponse(
  status: number,
  body: unknown,
  headers?: Readonly<Record<string, string>>,
): Response {
  if (status === 204 || body === null) {
    return new Response(null, { status, ...(headers ? { headers } : {}) });
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function mockFetchLayer(handler: MockFetchFn) {
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return await handler(url, init);
  };
  return FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchImpl)));
}

function getHeader(headers: HeadersInit | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  return new Headers(headers).get(name) ?? undefined;
}

function makeTestClient(
  handler: MockFetchFn,
  options: {
    readonly nowMs?: () => number;
    readonly sleep?: (ms: number) => Effect.Effect<void>;
    readonly maxRetries?: number;
    readonly retryBaseDelayMs?: number;
    readonly retryMaxDelayMs?: number;
    readonly requestTimeoutMs?: number;
  } = {},
) {
  return Effect.gen(function* () {
    const httpClient = yield* HttpClient.HttpClient;
    return createAscClient({
      tokenProvider: createAscTokenProvider({
        privateKeyPem: TEST_PRIVATE_KEY_PEM,
        keyId: "KEY1234567",
        issuerId: "11111111-2222-3333-4444-555555555555",
      }),
      httpClient,
      ...options,
    });
  }).pipe(Effect.provide(mockFetchLayer(handler)));
}

function createVirtualClock(initialMs = 1_700_000_000_000) {
  let currentMs = initialMs;
  const sleeps: Array<number> = [];
  return {
    nowMs: () => currentMs,
    advanceMs: (ms: number) => {
      currentMs += ms;
    },
    sleeps,
    sleep: (ms: number) =>
      Effect.sync(() => {
        sleeps.push(ms);
        currentMs += ms;
      }),
  };
}

describe("distribute-ios-testflight CLI parsing", () => {
  it("accepts omitted or empty --groups without requiring ASC credentials", () => {
    const omitted = parseDistributeIosTestFlightArgs([
      "--bundle-id",
      "com.bglick13.projecthub",
      "--version",
      "2.6.0",
      "--build-number",
      "25",
    ]);
    assert.strictEqual(omitted.kind, "options");
    if (omitted.kind === "options") {
      assert.strictEqual(omitted.options.groups, undefined);
      assert.strictEqual(omitted.options.ascApiKeyPath, undefined);
    }

    const empty = parseDistributeIosTestFlightArgs([
      "--bundle-id",
      "com.bglick13.projecthub",
      "--version",
      "2.6.0",
      "--build-number",
      "25",
      "--groups",
      "   ",
    ]);
    assert.strictEqual(empty.kind, "options");
    if (empty.kind === "options") {
      assert.strictEqual(empty.options.groups, undefined);
    }
  });

  it("requires ASC credentials when --groups is non-empty", () => {
    const parsed = parseDistributeIosTestFlightArgs([
      "--bundle-id",
      "com.bglick13.projecthub",
      "--version",
      "2.6.0",
      "--build-number",
      "25",
      "--groups",
      "Public Beta",
    ]);
    assert.strictEqual(parsed.kind, "error");
    if (parsed.kind === "error") {
      assert.include(parsed.message, "--asc-api-key-path");
      assert.include(parsed.message, "--asc-api-key-id");
      assert.include(parsed.message, "--asc-api-issuer-id");
    }
  });

  it("parses full options, dry-run, tag, and custom poll settings", () => {
    const parsed = parseDistributeIosTestFlightArgs([
      "--bundle-id",
      "com.bglick13.projecthub",
      "--version",
      "2.6.0",
      "--build-number",
      "261205164700025",
      "--groups",
      "Public Beta, Friends",
      "--tag",
      "v0.1.13-nightly.20261205.25",
      "--changelog-path",
      "custom-changelog.md",
      "--asc-api-key-path",
      "/tmp/asc-key.p8",
      "--asc-api-key-id",
      "KEY1234567",
      "--asc-api-issuer-id",
      "11111111-2222-3333-4444-555555555555",
      "--poll-interval-ms",
      "5000",
      "--poll-timeout-ms",
      "60000",
      "--dry-run",
    ]);
    assert.strictEqual(parsed.kind, "options");
    if (parsed.kind === "options") {
      assert.strictEqual(parsed.options.bundleId, "com.bglick13.projecthub");
      assert.strictEqual(parsed.options.version, "2.6.0");
      assert.strictEqual(parsed.options.buildNumber, "261205164700025");
      assert.strictEqual(parsed.options.groups, "Public Beta, Friends");
      assert.strictEqual(parsed.options.tag, "v0.1.13-nightly.20261205.25");
      assert.strictEqual(parsed.options.changelogPath, "custom-changelog.md");
      assert.strictEqual(parsed.options.pollIntervalMs, 5000);
      assert.strictEqual(parsed.options.pollTimeoutMs, 60000);
      assert.strictEqual(parsed.options.dryRun, true);
    }
  });

  it("rejects invalid poll numbers, unknown flags, and mixed wildcard selectors", () => {
    const badPoll = parseDistributeIosTestFlightArgs([
      "--bundle-id",
      "com.bglick13.projecthub",
      "--version",
      "2.6.0",
      "--build-number",
      "1",
      "--poll-interval-ms",
      "0",
    ]);
    assert.strictEqual(badPoll.kind, "error");

    const unknown = parseDistributeIosTestFlightArgs(["--bogus"]);
    assert.strictEqual(unknown.kind, "error");

    const mixedWildcard = parseBetaGroupSelectors("*, Public Beta");
    assert.strictEqual(mixedWildcard.ok, false);

    const onlyCommas = parseBetaGroupSelectors(", , ");
    assert.strictEqual(onlyCommas.ok, false);

    const help = parseDistributeIosTestFlightArgs(["--help"]);
    assert.strictEqual(help.kind, "help");
  });
});

describe("ES256 JWT minting and token refresh", () => {
  it("mints a verifiable ES256 App Store Connect JWT with expected claims", () => {
    const nowSeconds = 1_700_000_000;
    const token = mintAscJwt({
      privateKeyPem: TEST_PRIVATE_KEY_PEM,
      keyId: "ABC1234567",
      issuerId: "11111111-2222-3333-4444-555555555555",
      nowSeconds,
    });

    const parts = token.split(".");
    assert.strictEqual(parts.length, 3);

    const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;

    assert.deepStrictEqual(header, { alg: "ES256", kid: "ABC1234567", typ: "JWT" });
    assert.deepStrictEqual(payload, {
      iss: "11111111-2222-3333-4444-555555555555",
      iat: nowSeconds,
      exp: nowSeconds + ASC_JWT_TTL_SECONDS,
      aud: "appstoreconnect-v1",
    });

    const verified = NodeCrypto.verify(
      "sha256",
      Buffer.from(`${parts[0]}.${parts[1]}`, "utf8"),
      { key: TEST_PUBLIC_KEY, dsaEncoding: "ieee-p1363" },
      Buffer.from(parts[2]!, "base64url"),
    );
    assert.strictEqual(verified, true);
  });

  it("caches JWT within refresh window and mints a fresh token across long polls", () => {
    const provider = createAscTokenProvider({
      privateKeyPem: TEST_PRIVATE_KEY_PEM,
      keyId: "ABC1234567",
      issuerId: "11111111-2222-3333-4444-555555555555",
    });

    const t0 = 1_700_000_000;
    const token1 = provider.getToken(t0);
    const token2 = provider.getToken(t0 + ASC_JWT_REFRESH_AGE_SECONDS - 1);
    assert.strictEqual(token2, token1);

    const token3 = provider.getToken(t0 + ASC_JWT_REFRESH_AGE_SECONDS);
    assert.notStrictEqual(token3, token1);
    const payload3 = JSON.parse(
      Buffer.from(token3.split(".")[1]!, "base64url").toString("utf8"),
    ) as { iat: number; exp: number };
    assert.strictEqual(payload3.iat, t0 + ASC_JWT_REFRESH_AGE_SECONDS);
    assert.strictEqual(payload3.exp, t0 + ASC_JWT_REFRESH_AGE_SECONDS + ASC_JWT_TTL_SECONDS);

    // A second refresh at 20 minutes into a 25-minute poll keeps tokens valid.
    const token4 = provider.getToken(t0 + 2 * ASC_JWT_REFRESH_AGE_SECONDS);
    assert.notStrictEqual(token4, token3);
  });

  it("redacts Bearer JWTs and PEM private keys in diagnostic text", () => {
    const token = mintAscJwt({
      privateKeyPem: TEST_PRIVATE_KEY_PEM,
      keyId: "ABC1234567",
      issuerId: "11111111-2222-3333-4444-555555555555",
      nowSeconds: 1_700_000_000,
    });
    const scrubbed = sanitizeSecretText(
      `Authorization: Bearer ${token}\n${TEST_PRIVATE_KEY_PEM}\nstatus=500`,
    );
    assert.notInclude(scrubbed, token);
    assert.notInclude(scrubbed, "BEGIN PRIVATE KEY");
    assert.include(scrubbed, "Bearer [REDACTED]");
    assert.include(scrubbed, "[REDACTED PRIVATE KEY]");
  });
});

describe("build polling, deadlines, and Retry-After budgets", () => {
  it.effect("polls MISSING -> PROCESSING -> VALID and refreshes JWT across a 12-minute poll", () =>
    Effect.gen(function* () {
      const clock = createVirtualClock(1_700_000_000_000);
      const authHeaders: Array<string> = [];
      let call = 0;

      const client = yield* makeTestClient(
        async (_url, init) => {
          authHeaders.push(getHeader(init?.headers, "authorization") ?? "");
          call += 1;
          if (call === 1) {
            return jsonResponse(200, { data: [] });
          }
          if (call === 2) {
            return jsonResponse(200, {
              data: [
                { id: "build-1", attributes: { version: "25", processingState: "PROCESSING" } },
              ],
            });
          }
          return jsonResponse(200, {
            data: [{ id: "build-1", attributes: { version: "25", processingState: "VALID" } }],
          });
        },
        { nowMs: clock.nowMs, sleep: clock.sleep },
      );

      const progress: Array<string> = [];
      const build = yield* pollForValidBuild({
        client,
        appId: "app-1",
        version: "2.6.0",
        buildNumber: "25",
        pollIntervalMs: 360_000,
        pollTimeoutMs: 1_500_000,
        nowMs: clock.nowMs,
        sleep: clock.sleep,
        logProgress: (line) => Effect.sync(() => void progress.push(line)),
      });

      assert.deepStrictEqual(build, { id: "build-1", version: "25", processingState: "VALID" });
      assert.deepStrictEqual(clock.sleeps, [360_000, 360_000]);
      assert.strictEqual(progress.length, 2);
      assert.strictEqual(authHeaders.length, 3);
      assert.strictEqual(authHeaders[0], authHeaders[1]);
      assert.notStrictEqual(authHeaders[2], authHeaders[0]);
    }),
  );

  it.effect("fails immediately without sleeping on FAILED or INVALID build states", () =>
    Effect.gen(function* () {
      for (const state of ["FAILED", "INVALID"] as const) {
        const clock = createVirtualClock();
        const client = yield* makeTestClient(
          async () =>
            jsonResponse(200, {
              data: [{ id: "build-bad", attributes: { version: "25", processingState: state } }],
            }),
          { nowMs: clock.nowMs, sleep: clock.sleep },
        );

        const outcome = yield* pollForValidBuild({
          client,
          appId: "app-1",
          version: "2.6.0",
          buildNumber: "25",
          pollIntervalMs: 20_000,
          pollTimeoutMs: 120_000,
          nowMs: clock.nowMs,
          sleep: clock.sleep,
        }).pipe(Effect.result);

        assert.strictEqual(outcome._tag, "Failure");
        assert.deepStrictEqual(clock.sleeps, []);
        if (outcome._tag === "Failure") {
          assert.include(outcome.failure.message, state);
        }
      }
    }),
  );

  it.effect("fails cleanly on timeout without overshooting the polling deadline", () =>
    Effect.gen(function* () {
      const clock = createVirtualClock();
      const client = yield* makeTestClient(
        async () =>
          jsonResponse(200, {
            data: [
              { id: "build-slow", attributes: { version: "25", processingState: "PROCESSING" } },
            ],
          }),
        { nowMs: clock.nowMs, sleep: clock.sleep },
      );

      const outcome = yield* pollForValidBuild({
        client,
        appId: "app-1",
        version: "2.6.0",
        buildNumber: "25",
        pollIntervalMs: 20_000,
        pollTimeoutMs: 50_000,
        nowMs: clock.nowMs,
        sleep: clock.sleep,
      }).pipe(Effect.result);

      assert.strictEqual(outcome._tag, "Failure");
      assert.deepStrictEqual(clock.sleeps, [20_000, 20_000]);
      if (outcome._tag === "Failure") {
        assert.include(outcome.failure.message, "Timed out");
        assert.include(outcome.failure.message, "PROCESSING");
      }
    }),
  );

  it.live("aborts a slow request that exceeds the remaining polling timeout", () =>
    Effect.gen(function* () {
      let aborted = false;
      const client = yield* makeTestClient(async (_url, init) => {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      });

      const outcome = yield* pollForValidBuild({
        client,
        appId: "app-1",
        version: "2.6.0",
        buildNumber: "25",
        pollIntervalMs: 20,
        pollTimeoutMs: 50,
      }).pipe(Effect.result);

      assert.strictEqual(outcome._tag, "Failure");
      assert.strictEqual(aborted, true);
      if (outcome._tag === "Failure") {
        assert.include(outcome.failure.message, "Timed out");
      }
    }),
  );

  it.effect(
    "respects explicit Retry-After: 120 without clamping to 30s and fails immediately if it exceeds polling deadline",
    () =>
      Effect.gen(function* () {
        // Case 1: Sufficient remaining polling budget -> waits the full 120s (not clamped to 30s).
        const clockAllow = createVirtualClock(1_700_000_000_000);
        let callsAllow = 0;
        const clientAllow = yield* makeTestClient(
          async () => {
            callsAllow += 1;
            if (callsAllow === 1) {
              return jsonResponse(
                429,
                { errors: [{ detail: "Slow down" }] },
                { "Retry-After": "120" },
              );
            }
            return jsonResponse(200, {
              data: [{ id: "build-ok", attributes: { version: "25", processingState: "VALID" } }],
            });
          },
          { nowMs: clockAllow.nowMs, sleep: clockAllow.sleep, retryMaxDelayMs: 30_000 },
        );

        const build = yield* pollForValidBuild({
          client: clientAllow,
          appId: "app-1",
          version: "2.6.0",
          buildNumber: "25",
          pollIntervalMs: 20_000,
          pollTimeoutMs: 300_000,
          nowMs: clockAllow.nowMs,
          sleep: clockAllow.sleep,
        });
        assert.strictEqual(build.id, "build-ok");
        assert.deepStrictEqual(clockAllow.sleeps, [120_000]);

        // Case 2: Retry-After: 120 exceeds remaining 50s polling budget -> fails immediately with 0 sleeps.
        const clockTight = createVirtualClock(1_700_000_000_000);
        let callsTight = 0;
        const clientTight = yield* makeTestClient(
          async () => {
            callsTight += 1;
            return jsonResponse(
              429,
              { errors: [{ detail: "Slow down" }] },
              { "Retry-After": "120" },
            );
          },
          { nowMs: clockTight.nowMs, sleep: clockTight.sleep, retryMaxDelayMs: 30_000 },
        );

        const tightOutcome = yield* pollForValidBuild({
          client: clientTight,
          appId: "app-1",
          version: "2.6.0",
          buildNumber: "25",
          pollIntervalMs: 20_000,
          pollTimeoutMs: 50_000,
          nowMs: clockTight.nowMs,
          sleep: clockTight.sleep,
        }).pipe(Effect.result);

        assert.strictEqual(tightOutcome._tag, "Failure");
        assert.strictEqual(callsTight, 1);
        assert.deepStrictEqual(clockTight.sleeps, []);
        if (tightOutcome._tag === "Failure") {
          assert.include(tightOutcome.failure.message, "Retry-After");
          assert.include(tightOutcome.failure.message, "120s");
        }
      }),
  );
});

describe("beta group pagination, origin checks, and matching", () => {
  it("validates ASC API origins strictly", () => {
    assert.strictEqual(validateAscApiUrl("/v1/apps").ok, true);
    assert.strictEqual(validateAscApiUrl(`${ASC_API_ORIGIN}/v1/apps`).ok, true);
    assert.strictEqual(validateAscApiUrl("https://evil.example.com/v1/apps").ok, false);
    assert.strictEqual(validateAscApiUrl("http://api.appstoreconnect.apple.com/v1/apps").ok, false);
    assert.strictEqual(validateAscApiUrl("//evil.example.com/v1/apps").ok, false);
    assert.strictEqual(
      validateAscApiUrl("https://user:pass@api.appstoreconnect.apple.com/v1/apps").ok,
      false,
    );
  });

  it.effect(
    "follows links.next across multiple pages and rejects off-origin or looping links",
    () =>
      Effect.gen(function* () {
        const requestedUrls: Array<string> = [];
        const client = yield* makeTestClient(async (url) => {
          requestedUrls.push(url);
          if (requestedUrls.length === 1) {
            return jsonResponse(200, {
              data: [
                { id: "int-1", attributes: { name: "Core Team", isInternalGroup: true } },
                { id: "ext-1", attributes: { name: "Public Beta", isInternalGroup: false } },
              ],
              links: {
                next: `${ASC_API_ORIGIN}/v1/apps/app-1/betaGroups?limit=200&cursor=page2`,
              },
            });
          }
          return jsonResponse(200, {
            data: [{ id: "ext-2", attributes: { name: "Early Adopters", isInternalGroup: false } }],
            links: {},
          });
        });

        const groups = yield* fetchAllBetaGroups(client, "app-1");
        assert.strictEqual(groups.length, 3);
        assert.strictEqual(requestedUrls.length, 2);

        // Off-origin next link must fail before sending Bearer token to another host.
        let offOriginHit = false;
        const evilClient = yield* makeTestClient(async (url) => {
          if (!url.startsWith(ASC_API_ORIGIN)) {
            offOriginHit = true;
          }
          return jsonResponse(200, {
            data: [],
            links: { next: "https://attacker.example.com/steal-jwt" },
          });
        });
        const evilResult = yield* fetchAllBetaGroups(evilClient, "app-1").pipe(Effect.result);
        assert.strictEqual(evilResult._tag, "Failure");
        assert.strictEqual(offOriginHit, false);

        // Pagination loop must fail loudly.
        const loopClient = yield* makeTestClient(async (url) =>
          jsonResponse(200, {
            data: [],
            links: { next: url },
          }),
        );
        const loopResult = yield* fetchAllBetaGroups(loopClient, "app-1").pipe(Effect.result);
        assert.strictEqual(loopResult._tag, "Failure");
        if (loopResult._tag === "Failure") {
          assert.include(loopResult.failure.message, "pagination loop");
        }
      }),
  );

  it("filters external-only groups, supports * / all-external, matches by ID or name, and rejects unknown/internal/ambiguous", () => {
    const groups: ReadonlyArray<AscBetaGroup> = [
      { id: "int-1", name: "App Store Connect Users", isInternalGroup: true },
      { id: "ext-1", name: "Public Beta", isInternalGroup: false },
      { id: "ext-2", name: "Friends & Family", isInternalGroup: false },
    ];

    const wildcard = selectExternalBetaGroups(groups, { kind: "all-external" });
    assert.strictEqual(wildcard.ok, true);
    if (wildcard.ok) {
      assert.deepStrictEqual(
        wildcard.groups.map((g) => g.id),
        ["ext-1", "ext-2"],
      );
    }

    const noExternal = selectExternalBetaGroups([groups[0]!], { kind: "all-external" });
    assert.strictEqual(noExternal.ok, false);

    // Case-insensitive name + exact ID + deduplication.
    const matched = selectExternalBetaGroups(groups, {
      kind: "selectors",
      selectors: ["  public beta ", "ext-2", "ext-1"],
    });
    assert.strictEqual(matched.ok, true);
    if (matched.ok) {
      assert.deepStrictEqual(
        matched.groups.map((g) => g.id),
        ["ext-1", "ext-2"],
      );
    }

    // Internal group rejection explains clearly.
    const internalErr = selectExternalBetaGroups(groups, {
      kind: "selectors",
      selectors: ["App Store Connect Users"],
    });
    assert.strictEqual(internalErr.ok, false);
    if (!internalErr.ok) {
      assert.include(internalErr.message, "internal group");
    }

    // Unknown group fails loudly.
    const missingErr = selectExternalBetaGroups(groups, {
      kind: "selectors",
      selectors: ["Nonexistent Group"],
    });
    assert.strictEqual(missingErr.ok, false);
    if (!missingErr.ok) {
      assert.include(missingErr.message, "Nonexistent Group");
      assert.include(missingErr.message, "Public Beta");
    }

    // Ambiguous external group name fails loudly.
    const ambiguousErr = selectExternalBetaGroups(
      [
        { id: "ext-a", name: "Beta", isInternalGroup: false },
        { id: "ext-b", name: "beta", isInternalGroup: false },
      ],
      { kind: "selectors", selectors: ["Beta"] },
    );
    assert.strictEqual(ambiguousErr.ok, false);
    if (!ambiguousErr.ok) {
      assert.include(ambiguousErr.message, "ambiguous");
      assert.include(ambiguousErr.message, "ext-a");
      assert.include(ambiguousErr.message, "ext-b");
    }
  });
});

describe("What to Test formatting and localization upsert", () => {
  it("extracts matching dated release or nightly Unreleased entry, strips markdown, falls back cleanly, and caps by UTF-8 bytes", () => {
    const stable = deriveWhatsNewFromChangelogMarkdown({
      markdown: SAMPLE_CHANGELOG,
      tag: "v0.1.13-hub.1",
      version: "2.6.0",
    });
    assert.strictEqual(stable.source, "changelog");
    assert.include(stable.text, "Stable release summary for B3 Project Hub.");
    assert.include(stable.text, "New:\n- Native iPhone Duo iOS builds: Built with iOS 27.1 SDK.");
    assert.include(stable.text, "Fixed:\n- Fixed TestFlight link formatting.");
    assert.notInclude(stable.text, "**");
    assert.notInclude(stable.text, "###");
    assert.notInclude(stable.text, "https://b3hub.dev/changelog");

    const nightly = deriveWhatsNewFromChangelogMarkdown({
      markdown: SAMPLE_CHANGELOG,
      tag: "v0.1.13-nightly.20261205.99",
      version: "2.6.0",
    });
    assert.strictEqual(nightly.source, "changelog");
    assert.include(nightly.text, "Nightly summary with code and bold and docs.");
    assert.include(nightly.text, "External TestFlight distribution:");

    const fallbackTag = deriveWhatsNewFromChangelogMarkdown({
      markdown: undefined,
      tag: "v0.1.13-hub.99",
      version: "2.6.0",
    });
    assert.strictEqual(fallbackTag.source, "fallback");
    assert.strictEqual(fallbackTag.text, "B3 Project Hub v0.1.13-hub.99");

    const fallbackVersion = deriveWhatsNewFromChangelogMarkdown({
      markdown: SAMPLE_CHANGELOG,
      tag: undefined,
      version: "2.6.0",
    });
    assert.strictEqual(fallbackVersion.source, "fallback");
    assert.strictEqual(fallbackVersion.text, "B3 Project Hub 2.6.0");

    // ASCII overflow -> exact 4000 bytes.
    const hugeAscii = "x".repeat(TESTFLIGHT_WHATS_NEW_MAX_BYTES + 500);
    const cappedAscii = formatTestFlightWhatsNew(hugeAscii);
    assert.strictEqual(Buffer.byteLength(cappedAscii, "utf8"), TESTFLIGHT_WHATS_NEW_MAX_BYTES);
    assert.isTrue(cappedAscii.endsWith("..."));

    // Multibyte 4-byte UTF-8 letters ("𠀀" = 4 UTF-8 bytes, 2 UTF-16 code units): 1500 chars is
    // only 3000 UTF-16 units (< 4000 chars) but 6000 UTF-8 bytes; must cap <= 4000 bytes without
    // splitting surrogates.
    const hugeMultibyte = "𠀀".repeat(1500);
    assert.isBelow(hugeMultibyte.length, TESTFLIGHT_WHATS_NEW_MAX_BYTES);
    const cappedMultibyte = formatTestFlightWhatsNew(hugeMultibyte);
    assert.isAtMost(Buffer.byteLength(cappedMultibyte, "utf8"), TESTFLIGHT_WHATS_NEW_MAX_BYTES);
    assert.isTrue(cappedMultibyte.endsWith("..."));
    // Valid UTF-8 round-trip proves no broken surrogate pairs or replacement characters.
    assert.strictEqual(Buffer.from(cappedMultibyte, "utf8").toString("utf8"), cappedMultibyte);
    assert.notInclude(cappedMultibyte, "\uFFFD");

    // Mixed 1/2/3/4-byte boundary test right on an odd byte budget.
    const mixed = `aé日𠀀`.repeat(600);
    const cappedMixed = formatTestFlightWhatsNew(mixed);
    assert.isAtMost(Buffer.byteLength(cappedMixed, "utf8"), TESTFLIGHT_WHATS_NEW_MAX_BYTES);
    assert.isTrue(cappedMixed.endsWith("..."));
    assert.strictEqual(Buffer.from(cappedMixed, "utf8").toString("utf8"), cappedMixed);
  });

  it("sanitizes ASC-rejected symbols (★, emojis, dingbats, control chars) while preserving readable text and byte cap", () => {
    // Exact Release .42 failure case (`★`) plus ☆, arrows, and ⌘ shortcut glyph.
    const release42Changelog = `# B3 Project Hub Changelog

## v0.1.15-nightly.20261212.42 — 2026-12-12

Summary with \`⌘+1–9\` shortcuts and **Settings → Hub ← Sync ↔ Mobile**.

### New

- **Recommended highlights**: Keep \`★\` and ☆ highlights readable.
- **Launch polish**: 🚀 Shipped ✨ faster builds 👍🏽 with ⚠️ alerts and 👨‍👩‍👧‍👦 teams.
`;
    const derived = deriveWhatsNewFromChangelogMarkdown({
      markdown: release42Changelog,
      tag: "v0.1.15-nightly.20261212.42",
      version: "2.6.0",
    });
    assert.strictEqual(derived.source, "changelog");
    assert.strictEqual(
      derived.text,
      [
        "Summary with Cmd+1–9 shortcuts and Settings -> Hub <- Sync <-> Mobile.",
        "",
        "New:",
        "- Recommended highlights: Keep * and * highlights readable.",
        "- Launch polish: Shipped faster builds with alerts and teams.",
      ].join("\n"),
    );
    assert.notMatch(derived.text, /[★☆→←↔⌘]/u);
    assert.notMatch(derived.text, /[\p{So}\p{Cf}\p{Co}\uFE0E\uFE0F]/u);
    assert.notInclude(derived.text, "  ");

    // Control characters except \n and \t are stripped; printable ASCII like ^ stays intact;
    // symbol-only lines are dropped without leaving extra blank lines or double spaces.
    const withControls = [
      "Line\u0000 1\u0007\u001B\u007F\u009F\u000B\u000C ^1.2.3\taligned",
      "🚀✨✓\uF8FF",
      "Line  🚀  2",
      "",
      "🎉",
      "",
      "- Bullet — keeps – punctuation…",
    ].join("\n");
    assert.strictEqual(
      formatTestFlightWhatsNew(withControls),
      "Line 1 ^1.2.3\taligned\nLine 2\n\n- Bullet — keeps – punctuation…",
    );

    // Changelog entry containing only stripped symbols falls back instead of returning empty text.
    const symbolOnlyChangelog = `# B3 Project Hub Changelog

## v0.1.15-nightly.20261213.43 — 2026-12-13

🚀✨🎉
`;
    const fallback = deriveWhatsNewFromChangelogMarkdown({
      markdown: symbolOnlyChangelog,
      tag: "v0.1.15-nightly.20261213.43",
      version: "2.6.0",
    });
    assert.strictEqual(fallback.source, "fallback");
    assert.strictEqual(fallback.text, "B3 Project Hub v0.1.15-nightly.20261213.43");
  });

  it.effect(
    "sanitizes real HUB_CHANGELOG.md Release .42 entry without ASC-rejected characters",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repoRoot = yield* path.fromFileUrl(new URL("../..", import.meta.url));
        const changelog = yield* fs.readFileString(path.join(repoRoot, "HUB_CHANGELOG.md"));

        const derived = deriveWhatsNewFromChangelogMarkdown({
          markdown: changelog,
          tag: "v0.1.15-nightly.20261212.42",
          version: "2.6.0",
        });
        assert.strictEqual(derived.source, "changelog");
        assert.include(derived.text, "(* on Mobile, Recommended badge on Web)");
        assert.notInclude(derived.text, "★");
        assert.notMatch(derived.text, /[\p{So}\p{Cf}\p{Co}\uFE0E\uFE0F]/u);
        assert.isAtMost(Buffer.byteLength(derived.text, "utf8"), TESTFLIGHT_WHATS_NEW_MAX_BYTES);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "creates en-US localization via POST when absent and updates via PATCH when present",
    () =>
      Effect.gen(function* () {
        const createRequests: Array<{ readonly method: string; readonly url: string }> = [];
        const createClient = yield* makeTestClient(async (url, init) => {
          const method = init?.method ?? "GET";
          createRequests.push({ method, url });
          if (method === "GET") {
            return jsonResponse(200, {
              data: [{ id: "loc-fr", attributes: { locale: "fr-FR", whatsNew: "Bonjour" } }],
            });
          }
          return jsonResponse(201, { data: { id: "loc-en" } });
        });

        const created = yield* upsertBetaBuildLocalization(createClient, "build-1", "Test notes");
        assert.deepStrictEqual(created, { action: "created", id: "loc-en" });
        assert.strictEqual(createRequests[1]?.method, "POST");
        assert.strictEqual(createRequests[1]?.url, `${ASC_API_ORIGIN}/v1/betaBuildLocalizations`);

        const patchRequests: Array<{ readonly method: string; readonly url: string }> = [];
        const patchClient = yield* makeTestClient(async (url, init) => {
          const method = init?.method ?? "GET";
          patchRequests.push({ method, url });
          if (method === "GET") {
            return jsonResponse(200, {
              data: [{ id: "loc-en-existing", attributes: { locale: "en-US", whatsNew: "Old" } }],
            });
          }
          return jsonResponse(200, { data: { id: "loc-en-existing" } });
        });

        const patched = yield* upsertBetaBuildLocalization(patchClient, "build-1", "Updated notes");
        assert.deepStrictEqual(patched, { action: "updated", id: "loc-en-existing" });
        assert.strictEqual(patchRequests[1]?.method, "PATCH");
        assert.strictEqual(
          patchRequests[1]?.url,
          `${ASC_API_ORIGIN}/v1/betaBuildLocalizations/loc-en-existing`,
        );
      }),
  );

  it.effect(
    "recovers via GET + PATCH instead of replaying POST when localization create commits before connection drop",
    () =>
      Effect.gen(function* () {
        let serverHasEnUs = false;
        let postCalls = 0;
        const methods: Array<string> = [];

        const client = yield* makeTestClient(async (url, init) => {
          const method = init?.method ?? "GET";
          methods.push(`${method} ${new URL(url).pathname}`);
          if (method === "GET" && url.includes("/betaBuildLocalizations")) {
            return jsonResponse(200, {
              data: serverHasEnUs
                ? [{ id: "loc-committed", attributes: { locale: "en-US", whatsNew: "Test notes" } }]
                : [],
            });
          }
          if (method === "POST" && url.endsWith("/v1/betaBuildLocalizations")) {
            postCalls += 1;
            // Server commits the localization, then the TCP connection drops before the response arrives.
            serverHasEnUs = true;
            throw new Error("socket hang up after commit");
          }
          if (method === "PATCH" && url.endsWith("/v1/betaBuildLocalizations/loc-committed")) {
            return jsonResponse(200, { data: { id: "loc-committed" } });
          }
          return jsonResponse(500, { errors: [{ detail: `Unexpected ${method} ${url}` }] });
        });

        const result = yield* upsertBetaBuildLocalization(client, "build-1", "Test notes");
        assert.deepStrictEqual(result, { action: "updated", id: "loc-committed" });
        assert.strictEqual(postCalls, 1);
        assert.deepStrictEqual(methods, [
          "GET /v1/builds/build-1/betaBuildLocalizations",
          "POST /v1/betaBuildLocalizations",
          "GET /v1/builds/build-1/betaBuildLocalizations",
          "PATCH /v1/betaBuildLocalizations/loc-committed",
        ]);
      }),
  );
});

describe("group attachment, Beta App Review submission, and retries", () => {
  it.effect(
    "attaches builds to groups and verifies 409 membership via /v1/builds?filter[id]=...&filter[betaGroups]=...",
    () =>
      Effect.gen(function* () {
        const calls: Array<string> = [];
        const client = yield* makeTestClient(async (url, init) => {
          const method = init?.method ?? "GET";
          calls.push(`${method} ${url}`);
          if (url.includes("/grp-1/relationships/builds")) {
            return jsonResponse(204, null);
          }
          if (url.includes("/grp-2/relationships/builds")) {
            return jsonResponse(409, {
              errors: [{ code: "ENTITY_ERROR.RELATIONSHIP.INVALID", detail: "Already added" }],
            });
          }
          if (
            url ===
            `${ASC_API_ORIGIN}/v1/builds?filter[id]=build-1&filter[betaGroups]=grp-2&limit=1`
          ) {
            return jsonResponse(200, { data: [{ id: "build-1" }] });
          }
          return jsonResponse(400, { errors: [{ detail: `Unexpected ${method} ${url}` }] });
        });

        yield* attachBuildToBetaGroups(client, "build-1", [
          { id: "grp-1", name: "Public Beta", isInternalGroup: false },
          { id: "grp-2", name: "Friends", isInternalGroup: false },
        ]);

        assert.deepStrictEqual(calls, [
          `POST ${ASC_API_ORIGIN}/v1/betaGroups/grp-1/relationships/builds`,
          `POST ${ASC_API_ORIGIN}/v1/betaGroups/grp-2/relationships/builds`,
          `GET ${ASC_API_ORIGIN}/v1/builds?filter[id]=build-1&filter[betaGroups]=grp-2&limit=1`,
        ]);

        // When membership verification shows build is NOT in the group, surface the 409 error.
        const unattachedClient = yield* makeTestClient(async (url, init) => {
          const method = init?.method ?? "GET";
          if (method === "POST") {
            return jsonResponse(409, {
              errors: [{ code: "STATE_ERROR", detail: "Build cannot be added to group" }],
            });
          }
          assert.strictEqual(
            url,
            `${ASC_API_ORIGIN}/v1/builds?filter[id]=build-1&filter[betaGroups]=grp-3&limit=1`,
          );
          return jsonResponse(200, { data: [] });
        });

        const failOutcome = yield* attachBuildToBetaGroups(unattachedClient, "build-1", [
          { id: "grp-3", name: "Closed Group", isInternalGroup: false },
        ]).pipe(Effect.result);
        assert.strictEqual(failOutcome._tag, "Failure");
      }),
  );

  it.effect("validates Beta App Review submission states on initial GET and after POST 409", () =>
    Effect.gen(function* () {
      // Case 1: GET returns 404 -> submits via POST -> succeeds.
      const calls1: Array<string> = [];
      const client1 = yield* makeTestClient(async (url, init) => {
        const method = init?.method ?? "GET";
        calls1.push(`${method} ${url}`);
        if (method === "GET") return jsonResponse(404, { errors: [{ title: "Not Found" }] });
        return jsonResponse(201, {
          data: { id: "sub-1", attributes: { betaReviewState: "WAITING_FOR_REVIEW" } },
        });
      });
      const res1 = yield* ensureBetaAppReviewSubmission(client1, "build-1");
      assert.deepStrictEqual(res1, {
        status: "submitted",
        submissionId: "sub-1",
        reviewState: "WAITING_FOR_REVIEW",
      });
      assert.strictEqual(calls1.length, 2);

      // Case 2: GET returns existing APPROVED submission -> skips POST.
      const calls2: Array<string> = [];
      const client2 = yield* makeTestClient(async (url, init) => {
        const method = init?.method ?? "GET";
        calls2.push(`${method} ${url}`);
        return jsonResponse(200, {
          data: { id: "sub-existing", attributes: { betaReviewState: "APPROVED" } },
        });
      });
      const res2 = yield* ensureBetaAppReviewSubmission(client2, "build-1");
      assert.deepStrictEqual(res2, {
        status: "already-submitted",
        submissionId: "sub-existing",
        reviewState: "APPROVED",
      });
      assert.strictEqual(calls2.length, 1);

      // Case 3 (R1 P1 #2a): Missing submission + POST 409 where re-read STILL returns missing -> fails loudly!
      const client3 = yield* makeTestClient(async (_url, init) => {
        const method = init?.method ?? "GET";
        if (method === "GET") return jsonResponse(404, { errors: [{ title: "Not Found" }] });
        return jsonResponse(409, {
          errors: [
            {
              code: "STATE_ERROR.ENTITY_STATE_INVALID",
              detail: "Another build is already in review for this version",
            },
          ],
        });
      });
      const res3 = yield* ensureBetaAppReviewSubmission(client3, "build-1").pipe(Effect.result);
      assert.strictEqual(res3._tag, "Failure");
      if (res3._tag === "Failure") {
        assert.include(res3.failure.message, "Another build is already in review");
      }

      // Case 4 (R1 P1 #2b): POST 409 race where re-read confirms target build is WAITING_FOR_REVIEW -> succeeds!
      let getCalls4 = 0;
      const client4 = yield* makeTestClient(async (_url, init) => {
        const method = init?.method ?? "GET";
        if (method === "GET") {
          getCalls4 += 1;
          if (getCalls4 === 1) return jsonResponse(200, { data: null });
          return jsonResponse(200, {
            data: { id: "sub-race", attributes: { betaReviewState: "WAITING_FOR_REVIEW" } },
          });
        }
        return jsonResponse(409, {
          errors: [{ code: "STATE_ERROR", detail: "Already submitted for review" }],
        });
      });
      const res4 = yield* ensureBetaAppReviewSubmission(client4, "build-1");
      assert.deepStrictEqual(res4, {
        status: "already-submitted",
        submissionId: "sub-race",
        reviewState: "WAITING_FOR_REVIEW",
      });

      // Case 5 (R1 P1 #2c): Existing submission in REJECTED state -> fails loudly!
      const client5 = yield* makeTestClient(async () =>
        jsonResponse(200, {
          data: { id: "sub-rejected", attributes: { betaReviewState: "REJECTED" } },
        }),
      );
      const res5 = yield* ensureBetaAppReviewSubmission(client5, "build-1").pipe(Effect.result);
      assert.strictEqual(res5._tag, "Failure");
      if (res5._tag === "Failure") {
        assert.include(res5.failure.message, "REJECTED");
        assert.include(res5.failure.message, "sub-rejected");
      }

      // Case 6: POST 409 where re-read reveals target build is REJECTED -> fails loudly!
      let getCalls6 = 0;
      const client6 = yield* makeTestClient(async (_url, init) => {
        const method = init?.method ?? "GET";
        if (method === "GET") {
          getCalls6 += 1;
          if (getCalls6 === 1) return jsonResponse(404, { errors: [{ title: "Not Found" }] });
          return jsonResponse(200, {
            data: { id: "sub-rej-2", attributes: { betaReviewState: "REJECTED" } },
          });
        }
        return jsonResponse(409, { errors: [{ code: "STATE_ERROR", detail: "Conflict" }] });
      });
      const res6 = yield* ensureBetaAppReviewSubmission(client6, "build-1").pipe(Effect.result);
      assert.strictEqual(res6._tag, "Failure");
      if (res6._tag === "Failure") {
        assert.include(res6.failure.message, "REJECTED");
      }

      // Case 7 (R2 P2): POST 503 followed by failed follow-up GET 503 reports the lookup failure alongside the POST error (never "confirmed no active submission").
      const clock7 = createVirtualClock(1_700_000_000_000);
      let getCalls7 = 0;
      const client7 = yield* makeTestClient(
        async (_url, init) => {
          const method = init?.method ?? "GET";
          if (method === "GET") {
            getCalls7 += 1;
            if (getCalls7 === 1) return jsonResponse(404, { errors: [{ title: "Not Found" }] });
            return jsonResponse(503, { errors: [{ detail: "Lookup temporarily unavailable" }] });
          }
          return jsonResponse(503, { errors: [{ detail: "Submit gateway timeout" }] });
        },
        { nowMs: clock7.nowMs, sleep: clock7.sleep },
      );
      const res7 = yield* ensureBetaAppReviewSubmission(client7, "build-1").pipe(Effect.result);
      assert.strictEqual(res7._tag, "Failure");
      if (res7._tag === "Failure") {
        assert.include(res7.failure.message, "Submit gateway timeout");
        assert.include(res7.failure.message, "Lookup temporarily unavailable");
        assert.notInclude(res7.failure.message, "confirmed no active submission");
      }
    }),
  );

  it.effect("retries transient 429 (honoring Retry-After), 5xx, and network errors on GET", () =>
    Effect.gen(function* () {
      const clock = createVirtualClock(1_700_000_000_000);
      let attempts = 0;

      const client = yield* makeTestClient(
        async () => {
          attempts += 1;
          if (attempts === 1) {
            return jsonResponse(
              429,
              { errors: [{ detail: "Rate limit" }] },
              { "Retry-After": "3" },
            );
          }
          if (attempts === 2) {
            return jsonResponse(503, { errors: [{ detail: "Service unavailable" }] });
          }
          if (attempts === 3) {
            throw new Error("socket hang up");
          }
          return jsonResponse(200, { data: [{ id: "app-ok" }] });
        },
        {
          nowMs: clock.nowMs,
          sleep: clock.sleep,
          maxRetries: 4,
          retryBaseDelayMs: 500,
          retryMaxDelayMs: 10_000,
        },
      );

      const res = yield* client.requestJson({ method: "GET", pathOrUrl: "/v1/apps?limit=1" });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(attempts, 4);
      // 429 Retry-After: 3s -> 3000ms; 503 attempt 1 -> 500*2^1 = 1000ms; network attempt 2 -> 500*2^2 = 2000ms
      assert.deepStrictEqual(clock.sleeps, [3000, 1000, 2000]);

      // Retry-After HTTP-date parsing without 30s clamping.
      assert.strictEqual(
        parseRetryAfterMs(
          "Wed, 21 Oct 2015 07:30:00 GMT",
          Date.parse("Wed, 21 Oct 2015 07:28:00 GMT"),
        ),
        120_000,
      );
    }),
  );
});

describe("end-to-end orchestration and workflow wiring", () => {
  it.effect("skips cleanly with zero HTTP calls when groups are empty", () =>
    Effect.gen(function* () {
      let called = false;
      const result = yield* runDistributeIosTestFlight({
        bundleId: "com.bglick13.projecthub",
        version: "2.6.0",
        buildNumber: "25",
        groups: undefined,
        tag: undefined,
        changelogPath: "HUB_CHANGELOG.md",
        ascApiKeyPath: undefined,
        ascApiKeyId: undefined,
        ascApiIssuerId: undefined,
        pollIntervalMs: 1000,
        pollTimeoutMs: 5000,
        dryRun: false,
      }).pipe(
        Effect.provide([
          NodeServices.layer,
          mockFetchLayer(async () => {
            called = true;
            return jsonResponse(200, {});
          }),
        ]),
      );

      assert.strictEqual(result.status, "skipped");
      assert.strictEqual(called, false);
      assert.include(result.summary, "skipped");
    }),
  );

  it.effect(
    "runs full distribution, respects --dry-run, and recovers end-to-end from a dropped localization POST",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "asc-distribute-test-" });
        const changelogPath = path.join(tempDir, "HUB_CHANGELOG.md");
        const keyPath = path.join(tempDir, "AuthKey.p8");
        yield* fs.writeFileString(changelogPath, SAMPLE_CHANGELOG);
        yield* fs.writeFileString(keyPath, TEST_PRIVATE_KEY_PEM);

        const makeMockFetch = (
          log: Array<{ readonly method: string; readonly url: string }>,
          options: { readonly dropLocalizationPostAfterCommit?: boolean } = {},
        ): MockFetchFn => {
          let localizationCreated = false;
          return async (url, init) => {
            const method = init?.method ?? "GET";
            log.push({ method, url });
            if (url.includes("/v1/apps?")) {
              return jsonResponse(200, { data: [{ id: "app-42" }] });
            }
            if (url.includes("/v1/builds?")) {
              return jsonResponse(200, {
                data: [{ id: "build-99", attributes: { version: "25", processingState: "VALID" } }],
              });
            }
            if (url.includes("/v1/apps/app-42/betaGroups")) {
              return jsonResponse(200, {
                data: [
                  { id: "int-1", attributes: { name: "Internal", isInternalGroup: true } },
                  { id: "ext-1", attributes: { name: "Public Beta", isInternalGroup: false } },
                ],
                links: {},
              });
            }
            if (url.includes("/betaBuildLocalizations") && method === "GET") {
              return jsonResponse(200, {
                data: localizationCreated
                  ? [{ id: "loc-1", attributes: { locale: "en-US", whatsNew: "Committed" } }]
                  : [],
              });
            }
            if (url.endsWith("/v1/betaBuildLocalizations") && method === "POST") {
              localizationCreated = true;
              if (options.dropLocalizationPostAfterCommit) {
                throw new Error("connection reset after commit");
              }
              return jsonResponse(201, { data: { id: "loc-1" } });
            }
            if (url.endsWith("/v1/betaBuildLocalizations/loc-1") && method === "PATCH") {
              return jsonResponse(200, { data: { id: "loc-1" } });
            }
            if (url.includes("/relationships/builds") && method === "POST") {
              return jsonResponse(204, null);
            }
            if (url.includes("/betaAppReviewSubmission") && method === "GET") {
              return jsonResponse(404, { errors: [{ title: "Not Found" }] });
            }
            if (url.endsWith("/v1/betaAppReviewSubmissions") && method === "POST") {
              return jsonResponse(201, {
                data: { id: "sub-7", attributes: { betaReviewState: "WAITING_FOR_REVIEW" } },
              });
            }
            return jsonResponse(500, { errors: [{ detail: `Unexpected ${method} ${url}` }] });
          };
        };

        const baseOptions = {
          bundleId: "com.bglick13.projecthub",
          version: "2.6.0",
          buildNumber: "25",
          groups: "*",
          tag: "v0.1.13-hub.1",
          changelogPath,
          ascApiKeyPath: keyPath,
          ascApiKeyId: "KEY1234567",
          ascApiIssuerId: "11111111-2222-3333-4444-555555555555",
          pollIntervalMs: 1000,
          pollTimeoutMs: 5000,
        };

        // Dry-run: GETs only, zero POST/PATCH mutations.
        const dryRunLog: Array<{ readonly method: string; readonly url: string }> = [];
        const dryResult = yield* runDistributeIosTestFlight({
          ...baseOptions,
          dryRun: true,
        }).pipe(Effect.provide(mockFetchLayer(makeMockFetch(dryRunLog))));
        assert.strictEqual(dryResult.status, "dry-run");
        assert.strictEqual(dryResult.buildId, "build-99");
        assert.deepStrictEqual(
          dryResult.selectedGroups.map((g) => g.id),
          ["ext-1"],
        );
        assert.isTrue(dryRunLog.every((entry) => entry.method === "GET"));
        assert.include(dryResult.summary, "(dry-run)");

        // Live run: full flow including POST localization, attach, and review submission.
        const liveLog: Array<{ readonly method: string; readonly url: string }> = [];
        const liveResult = yield* runDistributeIosTestFlight({
          ...baseOptions,
          dryRun: false,
        }).pipe(Effect.provide(mockFetchLayer(makeMockFetch(liveLog))));
        assert.strictEqual(liveResult.status, "distributed");
        assert.strictEqual(liveResult.localizationAction, "created");
        assert.strictEqual(liveResult.whatsNewSource, "changelog");
        assert.deepStrictEqual(liveResult.reviewSubmission, {
          status: "submitted",
          submissionId: "sub-7",
          reviewState: "WAITING_FOR_REVIEW",
        });
        assert.include(liveResult.summary, "`Public Beta` (`ext-1`)");
        assert.include(liveResult.summary, "WAITING_FOR_REVIEW");
        assert.isTrue(
          liveLog.some(
            (entry) => entry.method === "POST" && entry.url.endsWith("/v1/betaBuildLocalizations"),
          ),
        );
        assert.isTrue(
          liveLog.some(
            (entry) =>
              entry.method === "POST" &&
              entry.url.includes("/v1/betaGroups/ext-1/relationships/builds"),
          ),
        );
        assert.isTrue(
          liveLog.some(
            (entry) =>
              entry.method === "POST" && entry.url.endsWith("/v1/betaAppReviewSubmissions"),
          ),
        );

        // Dropped localization POST after server-side commit -> recovers via GET + PATCH and finishes attach + review!
        const recoveryLog: Array<{ readonly method: string; readonly url: string }> = [];
        const recoveryResult = yield* runDistributeIosTestFlight({
          ...baseOptions,
          dryRun: false,
        }).pipe(
          Effect.provide(
            mockFetchLayer(makeMockFetch(recoveryLog, { dropLocalizationPostAfterCommit: true })),
          ),
        );
        assert.strictEqual(recoveryResult.status, "distributed");
        assert.strictEqual(recoveryResult.localizationAction, "updated");
        assert.strictEqual(
          recoveryLog.filter(
            (entry) => entry.method === "POST" && entry.url.endsWith("/v1/betaBuildLocalizations"),
          ).length,
          1,
        );
        assert.isTrue(
          recoveryLog.some(
            (entry) =>
              entry.method === "PATCH" && entry.url.endsWith("/v1/betaBuildLocalizations/loc-1"),
          ),
        );
        assert.isTrue(
          recoveryLog.some(
            (entry) =>
              entry.method === "POST" &&
              entry.url.includes("/v1/betaGroups/ext-1/relationships/builds"),
          ),
        );
        assert.isTrue(
          recoveryLog.some(
            (entry) =>
              entry.method === "POST" && entry.url.endsWith("/v1/betaAppReviewSubmissions"),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "wires ios_distribute into hub-release.yml on ubuntu-24.04 without blocking publish",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repoRoot = yield* path.fromFileUrl(new URL("../..", import.meta.url));
        const workflow = yield* fs.readFileString(
          path.join(repoRoot, ".github", "workflows", "hub-release.yml"),
        );
        assert.include(workflow, "  ios_distribute:\n");
        assert.include(workflow, "needs: [plan, ios]");
        assert.include(
          workflow,
          "if: ${{ !cancelled() && needs.plan.outputs.run == 'true' && needs.plan.outputs.publish == 'true' && needs.ios.result == 'success' }}",
        );
        assert.include(
          workflow,
          "HUB_IOS_EXTERNAL_BETA_GROUPS: ${{ vars.HUB_IOS_EXTERNAL_BETA_GROUPS }}",
        );
        assert.include(workflow, "node scripts/projectHub/distribute-ios-testflight.ts");
        // publish must remain decoupled from ios_distribute.
        const publishMatch = workflow.match(/\n  publish:\n[\s\S]*?\n    needs: \[([^\]]+)\]/u);
        assert.isNotNull(publishMatch);
        assert.notInclude(publishMatch![1]!, "ios_distribute");
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
