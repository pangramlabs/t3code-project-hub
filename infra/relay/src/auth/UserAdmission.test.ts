import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import * as RelayConfiguration from "../Config.ts";
import * as UserAdmission from "./UserAdmission.ts";

const baseSettings: RelayConfiguration.RelayConfiguration["Service"] = {
  relayIssuer: "https://relay.example.test",
  apns: null,
  clerkSecretKey: Redacted.make("sk_test_secret"),
  clerkPublishableKey: "pk_test_publishable",
  clerkJwtAudience: "t3-code-relay",
  apnsDeliveryJobSigningSecret: Redacted.make("apns-secret"),
  cloudMintPrivateKey: Redacted.make("mint-private"),
  cloudMintPublicKey: "mint-public",
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
  managedEndpointConnectorTokenKey: Redacted.make("unused"),
};

interface ClerkUserFixture {
  readonly id: string;
  readonly banned?: boolean;
  readonly locked?: boolean;
  readonly deprovisioned?: boolean;
  readonly public_metadata?: Record<string, unknown> | null;
  readonly private_metadata?: Record<string, unknown> | null;
  readonly unsafe_metadata?: Record<string, unknown> | null;
  readonly email_addresses?: ReadonlyArray<{
    readonly email_address: string;
    readonly verification?: { readonly status?: string | null } | null;
  }>;
}

const clerkUserJson = (fixture: ClerkUserFixture) => ({
  id: fixture.id,
  banned: fixture.banned ?? false,
  locked: fixture.locked ?? false,
  ...(fixture.deprovisioned === undefined ? {} : { deprovisioned: fixture.deprovisioned }),
  public_metadata: fixture.public_metadata ?? {},
  private_metadata: fixture.private_metadata ?? {},
  ...(fixture.unsafe_metadata === undefined ? {} : { unsafe_metadata: fixture.unsafe_metadata }),
  email_addresses: fixture.email_addresses ?? [],
});

const jsonResponse = (request: HttpClientRequest.HttpClientRequest, body: unknown, status = 200) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );

const makeAdmissionLayer = (
  overrides: Partial<RelayConfiguration.RelayConfiguration["Service"]>,
  handler: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>,
  cache?: UserAdmission.UserAdmissionDecisionCache,
) =>
  (cache ? UserAdmission.layerWithCache(cache) : UserAdmission.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(RelayConfiguration.RelayConfiguration, { ...baseSettings, ...overrides }),
        Layer.succeed(HttpClient.HttpClient, HttpClient.make(handler)),
      ),
    ),
  );

const failOnFetch = (request: HttpClientRequest.HttpClientRequest) =>
  Effect.die(new Error(`Unexpected Clerk API request: ${request.url}`));

describe("UserAdmission", () => {
  it.effect("admits every user without calling Clerk when no admission controls are set", () =>
    Effect.gen(function* () {
      const admission = yield* UserAdmission.UserAdmission;
      expect(yield* admission.check("user_anyone")).toBe("allowed");
      expect(yield* admission.check("not-even-clerk-id")).toBe("allowed");
      const decisions = yield* admission.checkMany(["user_a", "user_b"]);
      expect([...decisions.entries()]).toEqual([
        ["user_a", "allowed"],
        ["user_b", "allowed"],
      ]);
    }).pipe(Effect.provide(makeAdmissionLayer({}, failOnFetch))),
  );

  it.effect("admits statically listed users immediately without calling Clerk", () =>
    Effect.gen(function* () {
      const admission = yield* UserAdmission.UserAdmission;
      expect(yield* admission.check("user_static1")).toBe("allowed");
    }).pipe(
      Effect.provide(
        makeAdmissionLayer(
          {
            allowedUserIds: new Set(["user_static1"]),
            clerkApprovalEnabled: true,
            allowedEmailDomains: new Set(["pangram.com"]),
          },
          failOnFetch,
        ),
      ),
    ),
  );

  it.effect("denies unlisted users without calling Clerk when only static controls are set", () =>
    Effect.gen(function* () {
      const admission = yield* UserAdmission.UserAdmission;
      expect(yield* admission.check("user_stranger")).toBe("denied");
    }).pipe(
      Effect.provide(
        makeAdmissionLayer({ allowedUserIds: new Set(["user_allowed"]) }, failOnFetch),
      ),
    ),
  );

  it.effect("fails closed with zero Clerk calls for empty domain allowlist", () =>
    Effect.gen(function* () {
      const admission = yield* UserAdmission.UserAdmission;
      expect(yield* admission.check("user_anyone")).toBe("denied");
    }).pipe(Effect.provide(makeAdmissionLayer({ allowedEmailDomains: new Set() }, failOnFetch))),
  );

  it.effect("rejects malformed user IDs without calling Clerk", () =>
    Effect.gen(function* () {
      const admission = yield* UserAdmission.UserAdmission;
      for (const badId of ["", "../admin", "user_a/b", "user_a?foo=1", "not_a_user", "user_"]) {
        expect(yield* admission.check(badId)).toBe("denied");
      }
    }).pipe(
      Effect.provide(
        makeAdmissionLayer(
          { clerkApprovalEnabled: true, allowedEmailDomains: new Set(["pangram.com"]) },
          failOnFetch,
        ),
      ),
    ),
  );

  it.effect(
    "admits users with public_metadata.relayApproved or private_metadata.relayApproved === true",
    () => {
      const requests: Array<{ readonly url: string; readonly authorization: string | undefined }> =
        [];
      const users = new Map<string, ClerkUserFixture>([
        ["user_pub", { id: "user_pub", public_metadata: { relayApproved: true } }],
        ["user_priv", { id: "user_priv", private_metadata: { relayApproved: true } }],
        ["user_false", { id: "user_false", public_metadata: { relayApproved: false } }],
        ["user_str", { id: "user_str", public_metadata: { relayApproved: "true" } }],
        ["user_num", { id: "user_num", private_metadata: { relayApproved: 1 } }],
        ["user_unsafe", { id: "user_unsafe", unsafe_metadata: { relayApproved: true } }],
        ["user_empty", { id: "user_empty" }],
      ]);
      return Effect.gen(function* () {
        const admission = yield* UserAdmission.UserAdmission;
        expect(yield* admission.check("user_pub")).toBe("allowed");
        expect(yield* admission.check("user_priv")).toBe("allowed");
        expect(yield* admission.check("user_false")).toBe("denied");
        expect(yield* admission.check("user_str")).toBe("denied");
        expect(yield* admission.check("user_num")).toBe("denied");
        expect(yield* admission.check("user_unsafe")).toBe("denied");
        expect(yield* admission.check("user_empty")).toBe("denied");
        expect(requests[0]).toEqual({
          url: "https://api.clerk.com/v1/users/user_pub",
          authorization: "Bearer sk_test_secret",
        });
      }).pipe(
        Effect.provide(
          makeAdmissionLayer({ clerkApprovalEnabled: true }, (request) => {
            requests.push({ url: request.url, authorization: request.headers.authorization });
            const userId = request.url.split("/").at(-1) ?? "";
            const user = users.get(userId);
            return Effect.succeed(
              user ? jsonResponse(request, clerkUserJson(user)) : jsonResponse(request, {}, 404),
            );
          }),
        ),
      );
    },
  );

  it.effect("ignores metadata approval when clerkApprovalEnabled is false", () =>
    Effect.gen(function* () {
      const admission = yield* UserAdmission.UserAdmission;
      expect(yield* admission.check("user_metaOnly")).toBe("denied");
    }).pipe(
      Effect.provide(
        makeAdmissionLayer(
          {
            clerkApprovalEnabled: false,
            allowedEmailDomains: new Set(["pangram.com"]),
          },
          (request) =>
            Effect.succeed(
              jsonResponse(
                request,
                clerkUserJson({
                  id: "user_metaOnly",
                  public_metadata: { relayApproved: true },
                  email_addresses: [
                    { email_address: "alice@other.com", verification: { status: "verified" } },
                  ],
                }),
              ),
            ),
        ),
      ),
    ),
  );

  it.effect(
    "admits verified allowlisted email domains and rejects unverified or spoofed domains",
    () => {
      const users = new Map<string, ClerkUserFixture>([
        [
          "user_verified",
          {
            id: "user_verified",
            email_addresses: [
              { email_address: "personal@gmail.com", verification: { status: "verified" } },
              { email_address: "Alice@PANGRAM.COM", verification: { status: "verified" } },
            ],
          },
        ],
        [
          "user_unverified",
          {
            id: "user_unverified",
            email_addresses: [
              { email_address: "alice@pangram.com", verification: { status: "unverified" } },
            ],
          },
        ],
        [
          "user_nullVerif",
          {
            id: "user_nullVerif",
            email_addresses: [{ email_address: "alice@pangram.com", verification: null }],
          },
        ],
        [
          "user_transferable",
          {
            id: "user_transferable",
            email_addresses: [
              { email_address: "alice@pangram.com", verification: { status: "transferable" } },
            ],
          },
        ],
        [
          "user_subdomain",
          {
            id: "user_subdomain",
            email_addresses: [
              { email_address: "alice@sub.pangram.com", verification: { status: "verified" } },
            ],
          },
        ],
        [
          "user_lookalike",
          {
            id: "user_lookalike",
            email_addresses: [
              { email_address: "alice@evil-pangram.com", verification: { status: "verified" } },
              { email_address: "alice@pangram.com.evil.com", verification: { status: "verified" } },
              { email_address: "alice@pangram.com.", verification: { status: "verified" } },
              { email_address: "alice@foo@pangram.com", verification: { status: "verified" } },
            ],
          },
        ],
      ]);
      return Effect.gen(function* () {
        const admission = yield* UserAdmission.UserAdmission;
        expect(yield* admission.check("user_verified")).toBe("allowed");
        expect(yield* admission.check("user_unverified")).toBe("denied");
        expect(yield* admission.check("user_nullVerif")).toBe("denied");
        expect(yield* admission.check("user_transferable")).toBe("denied");
        expect(yield* admission.check("user_subdomain")).toBe("denied");
        expect(yield* admission.check("user_lookalike")).toBe("denied");
      }).pipe(
        Effect.provide(
          makeAdmissionLayer({ allowedEmailDomains: new Set(["pangram.com"]) }, (request) => {
            const userId = request.url.split("/").at(-1) ?? "";
            const user = users.get(userId);
            return Effect.succeed(
              user ? jsonResponse(request, clerkUserJson(user)) : jsonResponse(request, {}, 404),
            );
          }),
        ),
      );
    },
  );

  it.effect(
    "rejects banned, locked, or deprovisioned users even when metadata and domain match",
    () => {
      const users = new Map<string, ClerkUserFixture>([
        [
          "user_banned",
          {
            id: "user_banned",
            banned: true,
            public_metadata: { relayApproved: true },
            email_addresses: [
              { email_address: "alice@pangram.com", verification: { status: "verified" } },
            ],
          },
        ],
        [
          "user_locked",
          {
            id: "user_locked",
            locked: true,
            public_metadata: { relayApproved: true },
            email_addresses: [
              { email_address: "alice@pangram.com", verification: { status: "verified" } },
            ],
          },
        ],
        [
          "user_deprov",
          {
            id: "user_deprov",
            deprovisioned: true,
            public_metadata: { relayApproved: true },
            email_addresses: [
              { email_address: "alice@pangram.com", verification: { status: "verified" } },
            ],
          },
        ],
      ]);
      return Effect.gen(function* () {
        const admission = yield* UserAdmission.UserAdmission;
        expect(yield* admission.check("user_banned")).toBe("denied");
        expect(yield* admission.check("user_locked")).toBe("denied");
        expect(yield* admission.check("user_deprov")).toBe("denied");
      }).pipe(
        Effect.provide(
          makeAdmissionLayer(
            { clerkApprovalEnabled: true, allowedEmailDomains: new Set(["pangram.com"]) },
            (request) => {
              const userId = request.url.split("/").at(-1) ?? "";
              const user = users.get(userId)!;
              return Effect.succeed(jsonResponse(request, clerkUserJson(user)));
            },
          ),
        ),
      );
    },
  );

  it.effect(
    "distinguishes Clerk 404 confirmed denial from transient Clerk 429, 5xx, transport, and malformed errors",
    () =>
      Effect.gen(function* () {
        const admission = yield* UserAdmission.UserAdmission;
        expect(yield* admission.check("user_http404")).toBe("denied");
        expect(yield* admission.check("user_http429")).toBe("unavailable");
        expect(yield* admission.check("user_http500")).toBe("unavailable");
        expect(yield* admission.check("user_http503")).toBe("unavailable");
        expect(yield* admission.check("user_http401")).toBe("unavailable");
        expect(yield* admission.check("user_transport")).toBe("unavailable");
        expect(yield* admission.check("user_badjson")).toBe("unavailable");
        expect(yield* admission.check("user_badschema")).toBe("unavailable");
        expect(yield* admission.check("user_mismatch")).toBe("unavailable");
      }).pipe(
        Effect.provide(
          makeAdmissionLayer({ clerkApprovalEnabled: true }, (request) => {
            const userId = request.url.split("/").at(-1) ?? "";
            switch (userId) {
              case "user_http404":
                return Effect.succeed(jsonResponse(request, { error: "not_found" }, 404));
              case "user_http429":
                return Effect.succeed(jsonResponse(request, { error: "rate_limited" }, 429));
              case "user_http500":
                return Effect.succeed(jsonResponse(request, { error: "boom" }, 500));
              case "user_http503":
                return Effect.succeed(jsonResponse(request, { error: "unavailable" }, 503));
              case "user_http401":
                return Effect.succeed(jsonResponse(request, { error: "unauthorized" }, 401));
              case "user_transport":
                return Effect.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({
                      request,
                      cause: new Error("connection reset"),
                    }),
                  }),
                );
              case "user_badjson":
                return Effect.succeed(
                  HttpClientResponse.fromWeb(request, new Response("not-json", { status: 200 })),
                );
              case "user_badschema":
                return Effect.succeed(jsonResponse(request, { id: "user_badschema" }));
              case "user_mismatch":
                return Effect.succeed(
                  jsonResponse(
                    request,
                    clerkUserJson({
                      id: "user_someoneElse",
                      public_metadata: { relayApproved: true },
                    }),
                  ),
                );
              default:
                return Effect.die("unexpected userId");
            }
          }),
        ),
      ),
  );

  it.effect("returns unavailable when a Clerk lookup times out", () =>
    Effect.gen(function* () {
      const admission = yield* UserAdmission.UserAdmission;
      const fiber = yield* Effect.forkChild(admission.check("user_slow"));
      yield* TestClock.adjust("5 seconds");
      expect(yield* Fiber.join(fiber)).toBe("unavailable");
    }).pipe(Effect.provide(makeAdmissionLayer({ clerkApprovalEnabled: true }, () => Effect.never))),
  );

  it.effect(
    "caches allowed decisions for 60s, denied decisions for 15s, and unavailable decisions for 5s",
    () => {
      let calls = 0;
      let mode: "approved" | "denied" | "error" = "approved";
      return Effect.gen(function* () {
        const admission = yield* UserAdmission.UserAdmission;

        // Positive cache: stays cached until 60s expires, then picks up revocation.
        expect(yield* admission.check("user_ttl")).toBe("allowed");
        expect(calls).toBe(1);
        mode = "denied";
        yield* TestClock.adjust("59 seconds");
        expect(yield* admission.check("user_ttl")).toBe("allowed");
        expect(calls).toBe(1);
        yield* TestClock.adjust("2 seconds");
        expect(yield* admission.check("user_ttl")).toBe("denied");
        expect(calls).toBe(2);

        // Negative cache: stays cached for 15s, then picks up transient error.
        mode = "error";
        yield* TestClock.adjust("14 seconds");
        expect(yield* admission.check("user_ttl")).toBe("denied");
        expect(calls).toBe(2);
        yield* TestClock.adjust("2 seconds");
        expect(yield* admission.check("user_ttl")).toBe("unavailable");
        expect(calls).toBe(3);

        // Unavailable cache: short 5s window so transient Clerk blips recover quickly.
        mode = "approved";
        yield* TestClock.adjust("4 seconds");
        expect(yield* admission.check("user_ttl")).toBe("unavailable");
        expect(calls).toBe(3);
        yield* TestClock.adjust("2 seconds");
        expect(yield* admission.check("user_ttl")).toBe("allowed");
        expect(calls).toBe(4);
      }).pipe(
        Effect.provide(
          makeAdmissionLayer({ clerkApprovalEnabled: true }, (request) => {
            calls += 1;
            if (mode === "error") {
              return Effect.succeed(jsonResponse(request, { error: "unavailable" }, 503));
            }
            return Effect.succeed(
              jsonResponse(
                request,
                clerkUserJson({
                  id: "user_ttl",
                  public_metadata: { relayApproved: mode === "approved" },
                }),
              ),
            );
          }),
        ),
      );
    },
  );

  it.effect(
    "does not strand Request B when Request A cancels while its Clerk lookup is in flight",
    () =>
      Effect.gen(function* () {
        const sharedCache = UserAdmission.makeDecisionCache();
        const requestAStarted = yield* Deferred.make<void>();
        const requestBStarted = yield* Deferred.make<void>();
        const requestBGate = yield* Deferred.make<void>();
        let calls = 0;

        const runRequest = (
          handler: (
            request: HttpClientRequest.HttpClientRequest,
          ) => Effect.Effect<
            HttpClientResponse.HttpClientResponse,
            HttpClientError.HttpClientError
          >,
        ) =>
          Effect.flatMap(UserAdmission.UserAdmission, (admission) =>
            admission.check("user_concurrent"),
          ).pipe(
            Effect.provide(
              makeAdmissionLayer({ clerkApprovalEnabled: true }, handler, sharedCache),
            ),
          );

        const fiberA = yield* Effect.forkChild(
          runRequest(() =>
            Effect.gen(function* () {
              calls += 1;
              yield* Deferred.succeed(requestAStarted, undefined);
              return yield* Effect.never;
            }),
          ),
        );
        yield* Deferred.await(requestAStarted);

        const fiberB = yield* Effect.forkChild(
          runRequest((request) =>
            Effect.gen(function* () {
              calls += 1;
              yield* Deferred.succeed(requestBStarted, undefined);
              yield* Deferred.await(requestBGate);
              return jsonResponse(
                request,
                clerkUserJson({
                  id: "user_concurrent",
                  public_metadata: { relayApproved: true },
                }),
              );
            }),
          ),
        );
        yield* Deferred.await(requestBStarted);

        // Cancel Request A mid-flight: Request B owns its own lookup and must complete cleanly.
        yield* Fiber.interrupt(fiberA);
        yield* Deferred.succeed(requestBGate, undefined);

        expect(yield* Fiber.join(fiberB)).toBe("allowed");
        expect(calls).toBe(2);

        // Request C hits the completed decision stored in the isolate-scoped Map without calling Clerk.
        expect(yield* runRequest(failOnFetch)).toBe("allowed");
      }),
  );

  it.effect("evicts the least recently used entry when the decision cache reaches capacity", () => {
    let calls = 0;
    return Effect.gen(function* () {
      const admission = yield* UserAdmission.UserAdmission;
      for (let i = 0; i < UserAdmission.ADMISSION_CACHE_CAPACITY; i += 1) {
        expect(yield* admission.check(`user_${i}`)).toBe("allowed");
      }
      expect(calls).toBe(UserAdmission.ADMISSION_CACHE_CAPACITY);

      // Touch user_0 so user_1 becomes the least recently used entry.
      expect(yield* admission.check("user_0")).toBe("allowed");
      expect(calls).toBe(UserAdmission.ADMISSION_CACHE_CAPACITY);

      // Inserting one more user evicts user_1, while user_0 remains cached.
      expect(yield* admission.check("user_overflow")).toBe("allowed");
      expect(calls).toBe(UserAdmission.ADMISSION_CACHE_CAPACITY + 1);
      expect(yield* admission.check("user_0")).toBe("allowed");
      expect(calls).toBe(UserAdmission.ADMISSION_CACHE_CAPACITY + 1);
      expect(yield* admission.check("user_1")).toBe("allowed");
      expect(calls).toBe(UserAdmission.ADMISSION_CACHE_CAPACITY + 2);
    }).pipe(
      Effect.provide(
        makeAdmissionLayer({ clerkApprovalEnabled: true }, (request) => {
          calls += 1;
          const userId = request.url.split("/").at(-1) ?? "";
          return Effect.succeed(
            jsonResponse(
              request,
              clerkUserJson({ id: userId, public_metadata: { relayApproved: true } }),
            ),
          );
        }),
      ),
    );
  });

  it.effect(
    "evaluates batches with deduplication across static, Clerk, unavailable, and invalid users",
    () => {
      const fetched: string[] = [];
      return Effect.gen(function* () {
        const admission = yield* UserAdmission.UserAdmission;
        const decisions = yield* admission.checkMany([
          "user_static",
          "user_approved",
          "user_approved",
          "user_domain",
          "user_denied",
          "user_outage",
          "../bad",
        ]);
        expect(decisions.get("user_static")).toBe("allowed");
        expect(decisions.get("user_approved")).toBe("allowed");
        expect(decisions.get("user_domain")).toBe("allowed");
        expect(decisions.get("user_denied")).toBe("denied");
        expect(decisions.get("user_outage")).toBe("unavailable");
        expect(decisions.get("../bad")).toBe("denied");
        expect(fetched.toSorted()).toEqual([
          "user_approved",
          "user_denied",
          "user_domain",
          "user_outage",
        ]);
      }).pipe(
        Effect.provide(
          makeAdmissionLayer(
            {
              allowedUserIds: new Set(["user_static"]),
              clerkApprovalEnabled: true,
              allowedEmailDomains: new Set(["pangram.com"]),
            },
            (request) => {
              const userId = request.url.split("/").at(-1) ?? "";
              fetched.push(userId);
              if (userId === "user_approved") {
                return Effect.succeed(
                  jsonResponse(
                    request,
                    clerkUserJson({ id: userId, public_metadata: { relayApproved: true } }),
                  ),
                );
              }
              if (userId === "user_domain") {
                return Effect.succeed(
                  jsonResponse(
                    request,
                    clerkUserJson({
                      id: userId,
                      email_addresses: [
                        { email_address: "team@pangram.com", verification: { status: "verified" } },
                      ],
                    }),
                  ),
                );
              }
              if (userId === "user_outage") {
                return Effect.succeed(jsonResponse(request, { error: "unavailable" }, 503));
              }
              return Effect.succeed(jsonResponse(request, clerkUserJson({ id: userId })));
            },
          ),
        ),
      );
    },
  );
});
