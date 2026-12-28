import * as IdentityProvider from "../auth/IdentityProvider.ts";
import * as HttpServer from "effect/http/HttpServer";
import {
  RelayAdmissionUnavailableError,
  RelayClientAuth,
  RelayClientPrincipal,
  RelayDpopClientAuth,
  RelayUserNotAllowedError,
  type RelayClientDeviceRecord,
} from "@t3tools/contracts/relay";
import * as EnvironmentLinker from "../environments/EnvironmentLinker.ts";
import * as RelayTokens from "../auth/RelayTokens.ts";
import * as UserAdmission from "../auth/UserAdmission.ts";
import * as DpopProofs from "../auth/DpopProofs.ts";
import * as Devices from "../agentActivity/Devices.ts";
import * as MobileRegistrations from "../agentActivity/MobileRegistrations.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Etag from "effect/http/Etag";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  RelayEnvironmentAuth,
  RelayEnvironmentPrincipal,
  RelayApi,
  RelayEnvironmentLinkUnavailableError,
  RelayEnvironmentLinkRequest,
} from "@t3tools/contracts/relay";
import { RELAY_MANAGED_TUNNEL_RECOVERY_TYP, signRelayJwt } from "@t3tools/shared/relayJwt";

import { RELAY_HTTP_ROUTER_CONFIG, recoverEnvironmentTunnelRecord } from "./Api.ts";
import * as RelayHttpApi from "./Api.ts";
import * as RelayRateLimiter from "./RelayRateLimiter.ts";
import * as EnvironmentConnector from "../environments/EnvironmentConnector.ts";
import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import * as EnvironmentCredentials from "../environments/EnvironmentCredentials.ts";
import * as HeldHooks from "../hooks/HeldHooks.ts";
import * as HookInbox from "../hooks/HookInbox.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as ManagedEndpointAllocations from "../environments/ManagedEndpointAllocations.ts";
import * as ManagedEndpointProvider from "../environments/ManagedEndpointProvider.ts";
import * as HostRequests from "../environments/HostRequests.ts";
import * as ManagedTunnelLimits from "../environments/ManagedTunnelLimits.ts";
import * as AgentActivityPublisher from "../agentActivity/AgentActivityPublisher.ts";
import * as EnvironmentPublishSignatures from "../environments/EnvironmentPublishSignatures.ts";
import * as T3ChatAccounts from "../t3chat/T3ChatAccounts.ts";

const allowAllPublishRateLimiter = Layer.succeed(
  AgentActivityPublisher.AgentActivityPublishRateLimiter,
  { allow: () => Effect.succeed(true) },
);

const mockVerifySessionToken =
  vi.fn<
    (
      token: string,
    ) => Effect.Effect<
      { readonly sub?: string; readonly aud?: unknown },
      IdentityProvider.IdentityProviderError
    >
  >();
const mockVerifyOAuthToken =
  vi.fn<
    (
      token: string,
    ) => Effect.Effect<{ readonly sub: string }, IdentityProvider.IdentityProviderError>
  >();
const mockIdentityProviderLayer = Layer.succeed(IdentityProvider.IdentityProvider, {
  verifySessionToken: (token) => mockVerifySessionToken(token),
  verifyOAuthToken: (token) => mockVerifyOAuthToken(token),
  getUserEmails: () => Effect.succeed({ primaryEmail: null, verifiedEmails: [] }),
});
const mockConnectProofRateLimiter = Layer.succeed(EnvironmentConnector.ConnectProofRateLimiter, {
  allow: () => Effect.succeed(true),
});

const relaySettings: RelayConfiguration.RelayConfiguration["Service"] = {
  relayIssuer: "https://relay.example.test",
  apns: {
    teamId: "apns-team",
    keyId: "apns-key",
    privateKey: Redacted.make("apns-private-key"),
    bundleId: "com.example.t3",
    environment: "sandbox",
  },
  clerkSecretKey: Redacted.make("clerk-secret-key"),
  clerkPublishableKey: "pk_test_test",
  clerkJwtAudience: "t3-code-relay",
  apnsDeliveryJobSigningSecret: Redacted.make("apns-delivery-secret"),
  cloudMintPrivateKey: Redacted.make("cloud-mint-private-key"),
  cloudMintPublicKey: "cloud-mint-public-key",
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
  managedEndpointConnectorTokenKey: Redacted.make("unused"),
};

const unrestrictedUserAdmission = Layer.succeed(UserAdmission.UserAdmission, {
  check: () => Effect.succeed("allowed"),
  checkMany: (userIds) =>
    Effect.succeed(new Map(userIds.map((userId) => [userId, "allowed" as const]))),
});

interface ClerkAdmissionTestOptions {
  readonly users?: ReadonlyMap<string, Record<string, unknown>> | undefined;
  readonly outageStatus?: number | undefined;
  readonly onLookup?: ((userId: string) => void) | undefined;
}

const isClerkUserMap = (
  value: ReadonlyMap<string, Record<string, unknown>> | ClerkAdmissionTestOptions | undefined,
): value is ReadonlyMap<string, Record<string, unknown>> =>
  value !== undefined && "get" in value && typeof value.get === "function";

const userAdmissionForConfig = (
  settings: RelayConfiguration.RelayConfiguration["Service"],
  clerk?: ReadonlyMap<string, Record<string, unknown>> | ClerkAdmissionTestOptions,
) => {
  const options: ClerkAdmissionTestOptions = isClerkUserMap(clerk)
    ? { users: clerk }
    : (clerk ?? {});
  return UserAdmission.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(RelayConfiguration.RelayConfiguration, settings),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            const userId = request.url.split("/").at(-1) ?? "";
            options.onLookup?.(userId);
            if (options.outageStatus !== undefined) {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(JSON.stringify({ error: "unavailable" }), {
                    status: options.outageStatus,
                    headers: { "content-type": "application/json" },
                  }),
                ),
              );
            }
            if (!options.users) {
              return Effect.die(new Error(`Unexpected Clerk lookup: ${request.url}`));
            }
            const user = options.users.get(userId);
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify(user ?? { error: "not_found" }), {
                  status: user ? 200 : 404,
                  headers: { "content-type": "application/json" },
                }),
              ),
            );
          }),
        ),
      ),
    ),
  );
};

const encodeLinkRequest = Schema.encodeEffect(Schema.fromJsonString(RelayEnvironmentLinkRequest));
const decodeLinkUnavailableError = Schema.decodeUnknownEffect(RelayEnvironmentLinkUnavailableError);
const decodeUserNotAllowedError = Schema.decodeUnknownEffect(RelayUserNotAllowedError);

describe("managed endpoint provisioning errors", () => {
  it.effect("returns the failed stage without exposing provider secrets through HTTP", () => {
    let traceId = "";
    const handlers = RelayHttpApi.layerClientApi.pipe(
      HttpRouter.provideRequest(
        Layer.mergeAll(
          Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(RelayDb.RelayTransactions, {}),
          Layer.mock(HookInbox.HookInbox, {}),
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
          unrestrictedUserAdmission,
          NodeCryptoLayer.layer,
          Layer.mock(RelayTokens.RelayTokens, { resolveDpopAccessTokenScopes: () => null }),
          Layer.mock(EnvironmentLinker.EnvironmentLinker, {
            link: () =>
              Effect.gen(function* () {
                traceId = (yield* Effect.currentSpan.pipe(Effect.orDie)).traceId;
                return yield* new ManagedEndpointProvider.ManagedEndpointProvisioningFailed({
                  userId: "user-1",
                  environmentId: "environment-1",
                  stage: "ensure-tunnel",
                  tunnelId: "private-tunnel-id",
                  cause: new Error("private-provider-token"),
                });
              }),
          }),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(Devices.Devices, {}),
          Layer.mock(T3ChatAccounts.T3ChatAccounts, { available: false }),
          Layer.mock(ManagedTunnelLimits.ManagedTunnelLimits, {}),
          Layer.mock(HostRequests.HostRequests, {}),
          RelayRateLimiter.layerAllowAll,
        ),
      ),
      Layer.provideMerge(
        Layer.succeed(RelayClientAuth, {
          clientBearer: (effect) =>
            Effect.provideService(effect, RelayClientPrincipal, {
              userId: "user-1",
              token: "test-token",
            }),
        }),
      ),
    );
    return Effect.gen(function* () {
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.client)).pipe(
              Layer.provide(handlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        ),
        (app) => Effect.promise(() => app.dispose()),
      );
      const payload = yield* encodeLinkRequest({
        proof: "test-proof",
        notificationsEnabled: false,
        liveActivitiesEnabled: false,
        managedTunnelsEnabled: true,
      });
      const response = yield* Effect.promise(() =>
        app.handler(
          new Request("https://relay.example.test/v1/client/environment-links", {
            method: "POST",
            headers: {
              authorization: "Bearer test-token",
              "content-type": "application/json",
            },
            body: payload,
          }),
        ),
      );
      expect(response.status).toBe(503);
      const body = yield* Effect.promise(() => response.json());
      expect(body).toEqual({
        _tag: "RelayEnvironmentLinkUnavailableError",
        code: "environment_link_unavailable",
        reason: "managed_endpoint_provisioning_failed",
        provisioningStage: "ensure-tunnel",
        traceId,
      });
      const error = yield* decodeLinkUnavailableError(body);
      expect(error.reason).toBe("managed_endpoint_provisioning_failed");
      expect(error.provisioningStage).toBe("ensure-tunnel");
    }).pipe(Effect.scoped);
  });
});

describe("device listing compatibility", () => {
  it.effect("keeps v1 iOS-only while v2 returns every platform for the same account", () => {
    const iphone: RelayClientDeviceRecord = {
      deviceId: "iphone",
      label: "iPhone",
      platform: "ios",
      iosMajorVersion: 18,
      appVersion: "1.0.0",
      notifications: {
        enabled: true,
        notifyOnApproval: true,
        notifyOnInput: true,
        notifyOnCompletion: true,
        notifyOnFailure: true,
      },
      liveActivities: { enabled: true },
      updatedAt: "2026-09-09T00:00:00.000Z",
    };
    const android: RelayClientDeviceRecord = {
      ...iphone,
      deviceId: "android",
      label: "Android",
      platform: "android",
      iosMajorVersion: null,
      androidApiLevel: 36,
    };
    const layerHandlers = RelayHttpApi.layerClientApi.pipe(
      HttpRouter.provideRequest(
        Layer.mergeAll(
          Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(RelayDb.RelayTransactions, {}),
          Layer.mock(HookInbox.HookInbox, {}),
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
          unrestrictedUserAdmission,
          NodeCryptoLayer.layer,
          Layer.mock(RelayTokens.RelayTokens, { resolveDpopAccessTokenScopes: () => null }),
          Layer.mock(EnvironmentLinker.EnvironmentLinker, {}),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(Devices.Devices, {
            listForUser: ({ userId }) => {
              expect(userId).toBe("user-1");
              return Effect.succeed([iphone, android]);
            },
          }),
          Layer.mock(T3ChatAccounts.T3ChatAccounts, { available: false }),
          Layer.mock(ManagedTunnelLimits.ManagedTunnelLimits, {}),
          Layer.mock(HostRequests.HostRequests, {}),
          RelayRateLimiter.layerAllowAll,
        ),
      ),
      Layer.provideMerge(
        Layer.succeed(RelayClientAuth, {
          clientBearer: (effect) =>
            Effect.provideService(effect, RelayClientPrincipal, {
              userId: "user-1",
              token: "test-token",
            }),
        }),
      ),
    );
    return Effect.gen(function* () {
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.client)).pipe(
              Layer.provide(layerHandlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        ),
        (app) => Effect.promise(() => app.dispose()),
      );
      for (const [version, devices] of [
        ["v1", [iphone]],
        ["v2", [iphone, android]],
      ] as const) {
        const response = yield* Effect.promise(() =>
          app.handler(
            new Request(`https://relay.example.test/${version}/client/devices`, {
              headers: { authorization: "Bearer test-token" },
            }),
          ),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(yield* Effect.promise(() => response.json())).toEqual({ devices });
      }
    }).pipe(Effect.scoped);
  });
});

const allowlistSettings = (allowedUserIds: string | undefined) => {
  const ids =
    allowedUserIds === undefined
      ? undefined
      : RelayConfiguration.parseAllowedUserIds(allowedUserIds);
  return { ...relaySettings, ...(ids ? { allowedUserIds: ids } : {}) };
};

const runMiddleware = <A, E, R>(effect: Effect.Effect<A, E, R>, authorization: string) =>
  effect.pipe(
    Effect.provideService(
      HttpServerRequest.HttpServerRequest,
      HttpServerRequest.fromWeb(
        new Request("https://relay.test/v1/environments", { headers: { authorization } }),
      ),
    ),
    Effect.provideService(HttpServerRequest.ParsedSearchParams, {}),
    Effect.provideService(HttpRouter.RouteContext, { params: {}, route: {} as never }),
  );

describe("relay user allowlist", () => {
  const clerkSession = (sub: string) =>
    mockVerifySessionToken.mockReturnValue(
      Effect.succeed({ sub, aud: relaySettings.clerkJwtAudience }),
    );
  const resetClerk = Effect.ensuring(
    Effect.sync(() => {
      mockVerifySessionToken.mockReset();
      mockVerifyOAuthToken.mockReset();
    }),
  );

  const clientBearer = (
    settings: RelayConfiguration.RelayConfiguration["Service"],
    clerk?: ReadonlyMap<string, Record<string, unknown>> | ClerkAdmissionTestOptions,
  ) =>
    Effect.gen(function* () {
      let reached = false;
      const auth = yield* RelayClientAuth;
      const result = yield* auth
        .clientBearer(
          Effect.sync(() => {
            reached = true;
            return HttpServerResponse.empty();
          }),
          { credential: Redacted.make("session-token"), endpoint: {} as never, group: {} as never },
        )
        .pipe(Effect.result);
      return { reached, result };
    }).pipe(
      (effect) => runMiddleware(effect, "Bearer session-token"),
      Effect.provide(
        RelayHttpApi.layerClientAuth.pipe(
          Layer.provide(mockIdentityProviderLayer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(RelayConfiguration.RelayConfiguration, settings),
              userAdmissionForConfig(settings, clerk),
              RelayRateLimiter.layerAllowAll,
            ),
          ),
        ),
      ),
    );

  it.effect("admits a listed Clerk user", () =>
    Effect.gen(function* () {
      clerkSession("user_allowed");
      const { reached, result } = yield* clientBearer(
        allowlistSettings("user_other, user_allowed"),
      );
      expect(result._tag).toBe("Success");
      expect(reached).toBe(true);
    }).pipe(resetClerk),
  );

  it.effect("refuses an unlisted Clerk user before the route runs", () =>
    Effect.gen(function* () {
      clerkSession("user_stranger");
      const { reached, result } = yield* clientBearer(allowlistSettings("user_allowed"));
      expect(reached).toBe(false);
      expect(result._tag === "Failure" && result.failure).toBeInstanceOf(RelayUserNotAllowedError);
    }).pipe(resetClerk),
  );

  it.effect("refuses an unlisted headless CLI OAuth user", () =>
    Effect.gen(function* () {
      mockVerifySessionToken.mockReturnValue(
        Effect.fail(
          new IdentityProvider.IdentityProviderError({
            operation: "verify_session_token",
            cause: new Error("not a session JWT"),
          }),
        ),
      );
      mockVerifyOAuthToken.mockReturnValue(Effect.succeed({ sub: "user_stranger" }));
      const { reached, result } = yield* clientBearer(allowlistSettings("user_allowed"));
      expect(reached).toBe(false);
      expect(result._tag === "Failure" && result.failure).toBeInstanceOf(RelayUserNotAllowedError);
    }).pipe(resetClerk),
  );

  it.effect("admits every Clerk user when the list is unset", () =>
    Effect.gen(function* () {
      clerkSession("user_anyone");
      const { reached, result } = yield* clientBearer(allowlistSettings(undefined));
      expect(result._tag).toBe("Success");
      expect(reached).toBe(true);
    }).pipe(resetClerk),
  );

  it.effect("refuses everyone when a set list names no ids", () =>
    Effect.gen(function* () {
      clerkSession("user_allowed");
      const { reached, result } = yield* clientBearer(allowlistSettings(" , ,"));
      expect(reached).toBe(false);
      expect(result._tag === "Failure" && result.failure).toBeInstanceOf(RelayUserNotAllowedError);
    }).pipe(resetClerk),
  );

  it.effect("admits Clerk metadata-approved and verified-domain users and refuses others", () =>
    Effect.gen(function* () {
      const settings: RelayConfiguration.RelayConfiguration["Service"] = {
        ...relaySettings,
        clerkApprovalEnabled: true,
        allowedEmailDomains: new Set(["pangram.com"]),
      };
      const clerkUsers = new Map<string, Record<string, unknown>>([
        [
          "user_metaApproved",
          {
            id: "user_metaApproved",
            banned: false,
            locked: false,
            public_metadata: { relayApproved: true },
            private_metadata: {},
            email_addresses: [],
          },
        ],
        [
          "user_domainApproved",
          {
            id: "user_domainApproved",
            banned: false,
            locked: false,
            public_metadata: {},
            private_metadata: {},
            email_addresses: [
              { email_address: "teammate@pangram.com", verification: { status: "verified" } },
            ],
          },
        ],
        [
          "user_unverifiedDomain",
          {
            id: "user_unverifiedDomain",
            banned: false,
            locked: false,
            public_metadata: {},
            private_metadata: {},
            email_addresses: [
              { email_address: "teammate@pangram.com", verification: { status: "unverified" } },
            ],
          },
        ],
        [
          "user_bannedApproved",
          {
            id: "user_bannedApproved",
            banned: true,
            locked: false,
            public_metadata: { relayApproved: true },
            private_metadata: {},
            email_addresses: [
              { email_address: "teammate@pangram.com", verification: { status: "verified" } },
            ],
          },
        ],
      ]);

      clerkSession("user_metaApproved");
      expect(yield* clientBearer(settings, clerkUsers)).toMatchObject({
        reached: true,
        result: { _tag: "Success" },
      });

      clerkSession("user_domainApproved");
      expect(yield* clientBearer(settings, clerkUsers)).toMatchObject({
        reached: true,
        result: { _tag: "Success" },
      });

      clerkSession("user_unverifiedDomain");
      const unverified = yield* clientBearer(settings, clerkUsers);
      expect(unverified.reached).toBe(false);
      expect(unverified.result._tag === "Failure" && unverified.result.failure).toBeInstanceOf(
        RelayUserNotAllowedError,
      );

      clerkSession("user_bannedApproved");
      const banned = yield* clientBearer(settings, clerkUsers);
      expect(banned.reached).toBe(false);
      expect(banned.result._tag === "Failure" && banned.result.failure).toBeInstanceOf(
        RelayUserNotAllowedError,
      );

      clerkSession("user_outage");
      const unavailable = yield* clientBearer(settings, { outageStatus: 503 });
      expect(unavailable.reached).toBe(false);
      expect(unavailable.result._tag === "Failure" && unavailable.result.failure).toBeInstanceOf(
        RelayAdmissionUnavailableError,
      );
    }).pipe(resetClerk),
  );

  it.effect("refuses relay DPoP tokens issued to a user no longer listed", () =>
    Effect.gen(function* () {
      let reached = false;
      const auth = yield* RelayDpopClientAuth;
      const result = yield* auth
        .relayDpop(
          Effect.sync(() => {
            reached = true;
            return HttpServerResponse.empty();
          }),
          { credential: Redacted.make("relay-token"), endpoint: {} as never, group: {} as never },
        )
        .pipe(Effect.result);
      expect(reached).toBe(false);
      expect(result._tag === "Failure" && result.failure).toBeInstanceOf(RelayUserNotAllowedError);
    }).pipe(
      (effect) => runMiddleware(effect, "DPoP relay-token"),
      Effect.provide(
        RelayHttpApi.layerDpopClientAuth.pipe(
          Layer.provide(
            Layer.mergeAll(
              userAdmissionForConfig(allowlistSettings("user_allowed")),
              Layer.mock(RelayTokens.RelayTokens, {
                resolveDpopAccessTokenScopes: () => null,
                verifyDpopAccessToken: () =>
                  Effect.succeed({
                    sub: "user_stranger",
                    cnf: { jkt: "thumbprint" },
                    scope: ["environment:connect"],
                  } as never),
              }),
            ),
          ),
        ),
      ),
    ),
  );

  it.effect("refuses an unlisted user's token exchange with 403 before consuming the proof", () => {
    let proofsConsumed = 0;
    const settings = allowlistSettings("user_allowed");
    const handlers = RelayHttpApi.layerTokenApi.pipe(
      Layer.provide(mockIdentityProviderLayer),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RelayConfiguration.RelayConfiguration, settings),
          userAdmissionForConfig(settings),
          NodeCryptoLayer.layer,
          Layer.mock(DpopProofs.DpopProofReplay, {
            verifyAndConsume: () =>
              Effect.sync(() => {
                proofsConsumed += 1;
                return "thumbprint";
              }),
          }),
          Layer.mock(RelayTokens.RelayTokens, {
            resolveDpopAccessTokenScopes: () => ["environment:connect"],
            issueDpopAccessToken: () => Effect.succeed("relay-access-token"),
          }),
          RelayRateLimiter.layerAllowAll,
        ),
      ),
    );
    const exchange = (app: { handler: (request: Request) => Promise<Response> }) =>
      Effect.promise(() =>
        app.handler(
          new Request("https://relay.example.test/v1/client/dpop-token", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", dpop: "dpop-proof" },
            body: new URLSearchParams({
              grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
              subject_token: "session-token",
              subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
              requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
              resource: relaySettings.relayIssuer,
              scope: "environment:connect",
              client_id: "t3-web",
            }).toString(),
          }),
        ),
      );
    return Effect.gen(function* () {
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.token)).pipe(
              Layer.provide(handlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        ),
        (app) => Effect.promise(() => app.dispose()),
      );

      clerkSession("user_stranger");
      const denied = yield* exchange(app);
      expect(denied.status).toBe(403);
      const body = yield* Effect.promise(() => denied.json());
      expect(body).toMatchObject({ _tag: "RelayUserNotAllowedError", code: "user_not_allowed" });
      expect(proofsConsumed).toBe(0);
      const decodedNotAllowed = yield* decodeUserNotAllowedError(body);
      expect(decodedNotAllowed.code).toBe("user_not_allowed");

      clerkSession("user_allowed");
      const allowed = yield* exchange(app);
      expect(allowed.status).toBe(200);
      expect(proofsConsumed).toBe(1);
    }).pipe(Effect.scoped, resetClerk);
  });
});

const serveRelayApi = <App extends { readonly dispose: () => Promise<void> }>(make: () => App) =>
  Effect.acquireRelease(Effect.sync(make), (app) => Effect.promise(() => app.dispose()));

const send = (
  app: { handler: (request: Request) => Promise<Response> },
  path: string,
  init: RequestInit,
) =>
  Effect.promise(async () => {
    const response = await app.handler(new Request(`https://relay.example.test${path}`, init));
    return { status: response.status, body: (await response.json()) as unknown };
  });

const sendWithHeaders = (
  app: { handler: (request: Request) => Promise<Response> },
  path: string,
  init: RequestInit,
) =>
  Effect.promise(async () => {
    const response = await app.handler(new Request(`https://relay.example.test${path}`, init));
    return {
      status: response.status,
      headers: response.headers,
      body: (await response.json()) as unknown,
    };
  });

describe("relay user allowlist routes", () => {
  const userNotAllowed = { _tag: "RelayUserNotAllowedError", code: "user_not_allowed" };
  const admissionUnavailable = {
    _tag: "RelayAdmissionUnavailableError",
    code: "admission_unavailable",
  };
  const resetClerk = Effect.ensuring(
    Effect.sync(() => {
      mockVerifySessionToken.mockReset();
      mockVerifyOAuthToken.mockReset();
    }),
  );

  it.effect("refuses device registration with a live relay token before the proof or write", () => {
    let proofsConsumed = 0;
    let registered = 0;
    const handlers = RelayHttpApi.layerMobileApi.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(MobileRegistrations.MobileRegistrations, {
            registerDevice: () => Effect.sync(() => ((registered += 1), { ok: true as const })),
          }),
          Layer.mock(DpopProofs.DpopProofReplay, {
            verifyAndConsume: () => Effect.sync(() => ((proofsConsumed += 1), "thumbprint")),
          }),
          RelayRateLimiter.layerAllowAll,
        ),
      ),
      Layer.provideMerge(
        RelayHttpApi.layerDpopClientAuth.pipe(
          Layer.provide(
            Layer.mergeAll(
              userAdmissionForConfig(allowlistSettings("user_allowed")),
              Layer.mock(RelayTokens.RelayTokens, {
                resolveDpopAccessTokenScopes: () => null,
                verifyDpopAccessToken: () =>
                  Effect.succeed({
                    sub: "user_removed",
                    cnf: { jkt: "thumbprint" },
                    scope: ["mobile:registration"],
                  } as never),
              }),
            ),
          ),
        ),
      ),
    );
    return Effect.gen(function* () {
      const app = yield* serveRelayApi(() =>
        HttpRouter.toWebHandler(
          HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.mobile)).pipe(
            Layer.provide(handlers),
            Layer.provide(HttpServer.layerServices),
          ),
          { disableLogger: true },
        ),
      );
      const response = yield* send(app, "/v1/mobile/devices", {
        method: "POST",
        headers: {
          authorization: "DPoP relay-token",
          dpop: "dpop-proof",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          deviceId: "device-1",
          label: "Phone",
          platform: "ios",
          iosMajorVersion: 18,
          preferences: {
            liveActivitiesEnabled: true,
            notificationsEnabled: true,
            notifyOnApproval: true,
            notifyOnInput: true,
            notifyOnCompletion: true,
            notifyOnFailure: true,
          },
        }),
      });
      expect(response.status).toBe(403);
      expect(response.body).toMatchObject(userNotAllowed);
      expect(proofsConsumed).toBe(0);
      expect(registered).toBe(0);
    }).pipe(Effect.scoped);
  });

  const clientCalls = {
    link: 0,
    deprovisionChecks: 0,
    released: 0,
    releaseMarked: [] as Array<boolean | undefined>,
  };
  const clientHandlers = (
    settings: RelayConfiguration.RelayConfiguration["Service"] = allowlistSettings("user_allowed"),
    clerk?: ReadonlyMap<string, Record<string, unknown>> | ClerkAdmissionTestOptions,
  ) => {
    clientCalls.link = 0;
    clientCalls.deprovisionChecks = 0;
    clientCalls.released = 0;
    clientCalls.releaseMarked = [];
    const admission = userAdmissionForConfig(settings, clerk);
    const provider = Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {
      prepareDeprovision: () => Effect.sync(() => ((clientCalls.deprovisionChecks += 1), null)),
      deprovision: () => Effect.succeed(true),
      release: (input) =>
        Effect.sync(() => {
          clientCalls.released += 1;
          clientCalls.releaseMarked.push(input.markReleased);
          return true;
        }),
    });
    const requestServices = Layer.mergeAll(
      Layer.mock(EnvironmentLinks.EnvironmentLinks, {
        getForUser: () => Effect.succeed(null),
        pruneRevokedForUser: () => Effect.void,
      }),
      provider,
      Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
      Layer.mock(RelayDb.RelayTransactions, {}),
      Layer.mock(HookInbox.HookInbox, {}),
    );
    return RelayHttpApi.layerClientApi.pipe(
      HttpRouter.provideRequest(requestServices),
      Layer.provide(
        Layer.mergeAll(
          requestServices,
          Layer.succeed(RelayConfiguration.RelayConfiguration, settings),
          admission,
          NodeCryptoLayer.layer,
          Layer.mock(RelayTokens.RelayTokens, { resolveDpopAccessTokenScopes: () => null }),
          Layer.mock(EnvironmentLinker.EnvironmentLinker, {
            link: () =>
              Effect.sync(() => (clientCalls.link += 1)).pipe(Effect.andThen(Effect.never)),
          }),
          Layer.mock(Devices.Devices, {}),
          Layer.mock(T3ChatAccounts.T3ChatAccounts, { available: false }),
          Layer.mock(ManagedTunnelLimits.ManagedTunnelLimits, {}),
          Layer.mock(HostRequests.HostRequests, {}),
          RelayRateLimiter.layerAllowAll,
        ),
      ),
      Layer.provideMerge(
        RelayHttpApi.layerClientAuth.pipe(
          Layer.provide(mockIdentityProviderLayer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(RelayConfiguration.RelayConfiguration, settings),
              admission,
              RelayRateLimiter.layerAllowAll,
            ),
          ),
        ),
      ),
    );
  };
  const clerkUser = (sub: string) =>
    mockVerifySessionToken.mockReturnValue(
      Effect.succeed({ sub, aud: relaySettings.clerkJwtAudience }),
    );
  const bearer = { authorization: "Bearer session-token" };

  it.effect("refuses environment linking for an unlisted user before the linker runs", () =>
    Effect.gen(function* () {
      const app = yield* serveRelayApi(() =>
        HttpRouter.toWebHandler(
          HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.client)).pipe(
            Layer.provide(clientHandlers()),
            Layer.provide(HttpServer.layerServices),
          ),
          { disableLogger: true },
        ),
      );
      clerkUser("user_removed");
      const response = yield* send(app, "/v1/client/environment-links", {
        method: "POST",
        headers: { ...bearer, "content-type": "application/json" },
        body: yield* encodeLinkRequest({
          proof: "link-proof",
          notificationsEnabled: false,
          liveActivitiesEnabled: false,
          managedTunnelsEnabled: true,
        }),
      });
      expect(response.status).toBe(403);
      expect(response.body).toMatchObject(userNotAllowed);
      expect(clientCalls.link).toBe(0);
    }).pipe(Effect.scoped, resetClerk),
  );

  it.effect("still lets an unlisted user unlink and release their own environments", () =>
    Effect.gen(function* () {
      const app = yield* serveRelayApi(() =>
        HttpRouter.toWebHandler(
          HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.client)).pipe(
            Layer.provide(clientHandlers()),
            Layer.provide(HttpServer.layerServices),
          ),
          { disableLogger: true },
        ),
      );
      clerkUser("user_removed");
      const unlinked = yield* send(app, "/v1/client/environment-links/environment-1", {
        method: "DELETE",
        headers: bearer,
      });
      expect(unlinked).toEqual({ status: 200, body: { ok: false } });
      expect(clientCalls.deprovisionChecks).toBeGreaterThan(0);
      const released = yield* send(app, "/v1/client/environment-links/environment-1/tunnel", {
        method: "DELETE",
        headers: bearer,
      });
      expect(released).toEqual({ status: 200, body: { ok: true } });
      expect(clientCalls.released).toBe(1);
      // Marking the release lets a repeat skip Cloudflare.
      expect(clientCalls.releaseMarked).toEqual([true]);
      clerkUser("user_allowed");
      yield* send(app, "/v1/client/environment-links/environment-1/tunnel", {
        method: "DELETE",
        headers: bearer,
      });
      expect(clientCalls.releaseMarked).toEqual([true, undefined]);
      clerkUser("user_removed");
      const listed = yield* send(app, "/v1/environments", { method: "GET", headers: bearer });
      expect(listed.status).toBe(403);
    }).pipe(Effect.scoped, resetClerk),
  );

  const serverHarness = (
    publicKey: string,
    options?: {
      readonly settings?: RelayConfiguration.RelayConfiguration["Service"];
      readonly clerk?: ReadonlyMap<string, Record<string, unknown>> | ClerkAdmissionTestOptions;
      readonly link?: EnvironmentLinks.RelayLinkedEnvironmentRecord | null;
      readonly authenticateCredential?: EnvironmentCredentials.EnvironmentCredentials["Service"]["authenticate"];
      readonly publishError?:
        | AgentActivityPublisher.AgentActivityPublishUserNotAllowed
        | AgentActivityPublisher.AgentActivityPublishAdmissionUnavailable;
    },
  ) => {
    const settings = options?.settings ?? allowlistSettings("user_allowed");
    const calls = {
      links: 0,
      provisions: 0,
      published: 0,
    };
    const defaultLink: EnvironmentLinks.RelayLinkedEnvironmentRecord = {
      environmentId: EnvironmentId.make("environment-1"),
      label: "Environment 1",
      endpoint: {
        httpBaseUrl: "https://environment-1.example.test/",
        wsBaseUrl: "wss://environment-1.example.test/ws",
        providerKind: "cloudflare_tunnel",
      },
      environmentPublicKey: publicKey,
      linkedAt: "2026-07-28T00:00:00.000Z",
    };
    const linkRecord = options && "link" in options ? (options.link ?? null) : defaultLink;
    const admission = userAdmissionForConfig(settings, options?.clerk);
    const requestServices = Layer.mergeAll(
      Layer.succeed(RelayConfiguration.RelayConfiguration, settings),
      NodeCryptoLayer.layerSignature,
      Layer.mock(EnvironmentLinks.EnvironmentLinks, {
        getForUser: () => Effect.sync(() => ((calls.links += 1), linkRecord)),
      }),
      Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations, {}),
      Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {
        provision: () =>
          Effect.sync(() => (calls.provisions += 1)).pipe(Effect.andThen(Effect.never)),
        reconcileOrigin: () =>
          Effect.sync(() => (calls.provisions += 1)).pipe(Effect.andThen(Effect.never)),
      }),
    );
    const environmentAuthLayer = options?.authenticateCredential
      ? RelayHttpApi.layerEnvironmentAuth.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {
                authenticate: options.authenticateCredential,
              }),
              RelayRateLimiter.layerAllowAll,
            ),
          ),
        )
      : Layer.succeed(RelayEnvironmentAuth, {
          environmentBearer: (effect) =>
            Effect.provideService(effect, RelayEnvironmentPrincipal, {
              environmentId: "environment-1",
              environmentPublicKey: publicKey,
            }),
        });
    const handlers = RelayHttpApi.layerServerApi.pipe(
      HttpRouter.provideRequest(requestServices),
      Layer.provide(
        Layer.mergeAll(
          requestServices,
          admission,
          Layer.succeed(AgentActivityPublisher.AgentActivityPublisher, {
            publish: (input) =>
              Effect.sync(() => (calls.published += 1)).pipe(
                Effect.andThen(
                  Effect.fail(
                    options?.publishError ??
                      new AgentActivityPublisher.AgentActivityPublishUserNotAllowed({
                        environmentId: input.environmentId,
                      }),
                  ),
                ),
              ),
            replayForLiveActivityRegistration: () => Effect.succeed(null),
            endIdleLiveActivities: Effect.void,
          }),
          Layer.succeed(EnvironmentPublishSignatures.EnvironmentPublishSignatures, {
            verify: () => Effect.succeed({ jti: "jti-1" }),
          }),
          Layer.mock(HeldHooks.HeldHooks, {}),
          allowAllPublishRateLimiter,
          RelayRateLimiter.layerAllowAll,
        ),
      ),
      Layer.provideMerge(environmentAuthLayer),
    );
    return { calls, handlers };
  };

  // Live clock: the web handler verifies the proof against real time, not the test clock.
  it.live.each(["register", "recover"] as const)(
    "refuses %s tunnel recovery for an active managed link whose owner is unlisted",
    (action) =>
      Effect.gen(function* () {
        const keyPair = NodeCrypto.generateKeyPairSync("ed25519", {
          privateKeyEncoding: { format: "pem", type: "pkcs8" },
          publicKeyEncoding: { format: "pem", type: "spki" },
        });
        const { calls, handlers } = serverHarness(keyPair.publicKey);
        const app = yield* serveRelayApi(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.server)).pipe(
              Layer.provide(handlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        );
        const issuedAt = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
        const origin = { localHttpHost: "127.0.0.1", localHttpPort: 3773 };
        const tunnel = action === "register" ? { tunnelId: "existing-tunnel" } : {};
        const proof = yield* signRelayJwt({
          privateKey: keyPair.privateKey,
          typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
          payload: {
            iss: "t3-env:environment-1",
            aud: "https://relay.example.test",
            sub: "environment-1",
            jti: `${action}-proof`,
            iat: issuedAt,
            exp: issuedAt + 60,
            action,
            environmentId: "environment-1",
            cloudUserId: "user_removed",
            origin,
            ...tunnel,
          },
        });
        const response = yield* send(
          app,
          `/v1/environments/environment-1/tunnel${action === "register" ? "/recovery" : ""}`,
          {
            method: "POST",
            headers: {
              authorization: "Bearer environment-credential",
              "content-type": "application/json",
            },
            body: JSON.stringify({ cloudUserId: "user_removed", origin, proof, ...tunnel }),
          },
        );
        expect(response.status).toBe(403);
        expect(response.body).toMatchObject(userNotAllowed);
        expect(calls).toMatchObject({ links: 1, provisions: 0 });
      }).pipe(Effect.scoped, Effect.provide(NodeCryptoLayer.layerSignature)),
  );

  it.live.each(["register", "recover"] as const)(
    "returns 401 with zero Clerk API calls for %s tunnel recovery with invalid environment credentials",
    (action) =>
      Effect.gen(function* () {
        let clerkLookups = 0;
        const { calls, handlers } = serverHarness("unused-key", {
          settings: { ...relaySettings, clerkApprovalEnabled: true },
          clerk: {
            users: new Map(),
            onLookup: () => {
              clerkLookups += 1;
            },
          },
          authenticateCredential: () => Effect.succeedNone,
        });
        const app = yield* serveRelayApi(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.server)).pipe(
              Layer.provide(handlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        );
        const origin = { localHttpHost: "127.0.0.1", localHttpPort: 3773 };
        const tunnel = action === "register" ? { tunnelId: "existing-tunnel" } : {};
        const response = yield* send(
          app,
          `/v1/environments/environment-1/tunnel${action === "register" ? "/recovery" : ""}`,
          {
            method: "POST",
            headers: {
              authorization: "Bearer invalid-environment-credential",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              cloudUserId: "user_arbitrary",
              origin,
              proof: "not-even-verified",
              ...tunnel,
            }),
          },
        );
        expect(response.status).toBe(401);
        expect(clerkLookups).toBe(0);
        expect(calls).toMatchObject({ links: 0, provisions: 0 });
      }).pipe(Effect.scoped, Effect.provide(NodeCryptoLayer.layerSignature)),
  );

  it.live.each(["register", "recover"] as const)(
    "returns 401 with zero Clerk API calls for %s tunnel recovery when no active managed link owns the environment",
    (action) =>
      Effect.gen(function* () {
        let clerkLookups = 0;
        const keyPair = NodeCrypto.generateKeyPairSync("ed25519", {
          privateKeyEncoding: { format: "pem", type: "pkcs8" },
          publicKeyEncoding: { format: "pem", type: "spki" },
        });
        const { calls, handlers } = serverHarness(keyPair.publicKey, {
          settings: { ...relaySettings, clerkApprovalEnabled: true },
          clerk: {
            users: new Map(),
            onLookup: () => {
              clerkLookups += 1;
            },
          },
          link: null,
        });
        const app = yield* serveRelayApi(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.server)).pipe(
              Layer.provide(handlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        );
        const issuedAt = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
        const origin = { localHttpHost: "127.0.0.1", localHttpPort: 3773 };
        const tunnel = action === "register" ? { tunnelId: "existing-tunnel" } : {};
        const proof = yield* signRelayJwt({
          privateKey: keyPair.privateKey,
          typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
          payload: {
            iss: "t3-env:environment-1",
            aud: "https://relay.example.test",
            sub: "environment-1",
            jti: `${action}-unowned-proof`,
            iat: issuedAt,
            exp: issuedAt + 60,
            action,
            environmentId: "environment-1",
            cloudUserId: "user_victim",
            origin,
            ...tunnel,
          },
        });
        const response = yield* send(
          app,
          `/v1/environments/environment-1/tunnel${action === "register" ? "/recovery" : ""}`,
          {
            method: "POST",
            headers: {
              authorization: "Bearer environment-credential",
              "content-type": "application/json",
            },
            body: JSON.stringify({ cloudUserId: "user_victim", origin, proof, ...tunnel }),
          },
        );
        expect(response.status).toBe(401);
        expect(clerkLookups).toBe(0);
        expect(calls).toMatchObject({ links: 1, provisions: 0 });
      }).pipe(Effect.scoped, Effect.provide(NodeCryptoLayer.layerSignature)),
  );

  it.live.each(["register", "recover"] as const)(
    "returns retryable 503 with Retry-After for %s tunnel recovery when Clerk is unavailable",
    (action) =>
      Effect.gen(function* () {
        const keyPair = NodeCrypto.generateKeyPairSync("ed25519", {
          privateKeyEncoding: { format: "pem", type: "pkcs8" },
          publicKeyEncoding: { format: "pem", type: "spki" },
        });
        const { calls, handlers } = serverHarness(keyPair.publicKey, {
          settings: { ...relaySettings, clerkApprovalEnabled: true },
          clerk: { outageStatus: 503 },
        });
        const app = yield* serveRelayApi(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.server)).pipe(
              Layer.provide(handlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        );
        const issuedAt = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
        const origin = { localHttpHost: "127.0.0.1", localHttpPort: 3773 };
        const tunnel = action === "register" ? { tunnelId: "existing-tunnel" } : {};
        const proof = yield* signRelayJwt({
          privateKey: keyPair.privateKey,
          typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
          payload: {
            iss: "t3-env:environment-1",
            aud: "https://relay.example.test",
            sub: "environment-1",
            jti: `${action}-outage-proof`,
            iat: issuedAt,
            exp: issuedAt + 60,
            action,
            environmentId: "environment-1",
            cloudUserId: "user_member",
            origin,
            ...tunnel,
          },
        });
        const response = yield* sendWithHeaders(
          app,
          `/v1/environments/environment-1/tunnel${action === "register" ? "/recovery" : ""}`,
          {
            method: "POST",
            headers: {
              authorization: "Bearer environment-credential",
              "content-type": "application/json",
            },
            body: JSON.stringify({ cloudUserId: "user_member", origin, proof, ...tunnel }),
          },
        );
        expect(response.status).toBe(503);
        expect(response.headers.get("retry-after")).toBe("5");
        expect(response.body).toMatchObject(admissionUnavailable);
        expect(calls).toMatchObject({ links: 1, provisions: 0 });
      }).pipe(Effect.scoped, Effect.provide(NodeCryptoLayer.layerSignature)),
  );

  it.effect("refuses agent activity from an environment whose owners are unlisted", () =>
    Effect.gen(function* () {
      const { calls, handlers } = serverHarness("environment-public-key");
      const app = yield* serveRelayApi(() =>
        HttpRouter.toWebHandler(
          HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.server)).pipe(
            Layer.provide(handlers),
            Layer.provide(HttpServer.layerServices),
          ),
          { disableLogger: true },
        ),
      );
      const response = yield* send(
        app,
        "/v1/environments/environment-1/threads/thread-1/agent-activity",
        {
          method: "POST",
          headers: {
            authorization: "Bearer environment-credential",
            "content-type": "application/json",
          },
          body: '{"state":null,"proof":"signed-proof"}',
        },
      );
      expect(response.status).toBe(403);
      expect(response.body).toMatchObject(userNotAllowed);
      expect(calls.published).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "returns retryable 503 with Retry-After on agent activity when Clerk is unavailable",
    () =>
      Effect.gen(function* () {
        const { calls, handlers } = serverHarness("environment-public-key", {
          publishError: new AgentActivityPublisher.AgentActivityPublishAdmissionUnavailable({
            environmentId: "environment-1",
          }),
        });
        const app = yield* serveRelayApi(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.server)).pipe(
              Layer.provide(handlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        );
        const response = yield* sendWithHeaders(
          app,
          "/v1/environments/environment-1/threads/thread-1/agent-activity",
          {
            method: "POST",
            headers: {
              authorization: "Bearer environment-credential",
              "content-type": "application/json",
            },
            body: '{"state":null,"proof":"signed-proof"}',
          },
        );
        expect(response.status).toBe(503);
        expect(response.headers.get("retry-after")).toBe("5");
        expect(response.body).toMatchObject(admissionUnavailable);
        expect(calls.published).toBe(1);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "returns retryable 503 with Retry-After on protected client routes during Clerk outage without marking tunnel cleanup released",
    () =>
      Effect.gen(function* () {
        const settings: RelayConfiguration.RelayConfiguration["Service"] = {
          ...relaySettings,
          clerkApprovalEnabled: true,
        };
        const app = yield* serveRelayApi(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.client)).pipe(
              Layer.provide(clientHandlers(settings, { outageStatus: 503 })),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        );
        clerkUser("user_member");
        const listed = yield* sendWithHeaders(app, "/v1/environments", {
          method: "GET",
          headers: bearer,
        });
        expect(listed.status).toBe(503);
        expect(listed.headers.get("retry-after")).toBe("5");
        expect(listed.body).toMatchObject(admissionUnavailable);

        const released = yield* send(app, "/v1/client/environment-links/environment-1/tunnel", {
          method: "DELETE",
          headers: bearer,
        });
        expect(released).toEqual({ status: 200, body: { ok: true } });
        expect(clientCalls.releaseMarked).toEqual([undefined]);
      }).pipe(Effect.scoped, resetClerk),
  );

  it.effect("uses Clerk admission on client cleanup routes and marks disallowed releases", () =>
    Effect.gen(function* () {
      const settings: RelayConfiguration.RelayConfiguration["Service"] = {
        ...relaySettings,
        clerkApprovalEnabled: true,
      };
      const clerkUsers = new Map<string, Record<string, unknown>>([
        [
          "user_approved",
          {
            id: "user_approved",
            banned: false,
            locked: false,
            public_metadata: { relayApproved: true },
            private_metadata: {},
            email_addresses: [],
          },
        ],
        [
          "user_revoked",
          {
            id: "user_revoked",
            banned: false,
            locked: false,
            public_metadata: { relayApproved: false },
            private_metadata: {},
            email_addresses: [],
          },
        ],
      ]);
      const app = yield* serveRelayApi(() =>
        HttpRouter.toWebHandler(
          HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.client)).pipe(
            Layer.provide(clientHandlers(settings, clerkUsers)),
            Layer.provide(HttpServer.layerServices),
          ),
          { disableLogger: true },
        ),
      );
      clerkUser("user_revoked");
      expect(
        yield* send(app, "/v1/client/environment-links/environment-1/tunnel", {
          method: "DELETE",
          headers: bearer,
        }),
      ).toEqual({ status: 200, body: { ok: true } });
      expect(
        (yield* send(app, "/v1/environments", { method: "GET", headers: bearer })).status,
      ).toBe(403);

      clerkUser("user_approved");
      expect(
        yield* send(app, "/v1/client/environment-links/environment-1/tunnel", {
          method: "DELETE",
          headers: bearer,
        }),
      ).toEqual({ status: 200, body: { ok: true } });
      expect(clientCalls.releaseMarked).toEqual([true, undefined]);
    }).pipe(Effect.scoped, resetClerk),
  );
});

describe("relay environment authentication", () => {
  it.effect("preserves credential lookup persistence failures as internal errors", () => {
    const failure = new EnvironmentCredentials.EnvironmentCredentialAuthenticatePersistenceError({
      stage: "lookup-credential",
      cause: "database unavailable",
    });
    const credentials: EnvironmentCredentials.EnvironmentCredentials["Service"] = {
      create: () => Effect.die("unused create"),
      authenticate: () => Effect.fail(failure),
      revokeForEnvironmentPublicKey: () => Effect.die("unused revoke"),
      pruneRevoked: Effect.die("unused pruneRevoked"),
    };

    return Effect.gen(function* () {
      const auth = yield* RelayEnvironmentAuth;
      const error = yield* Effect.flip(
        auth.environmentBearer(Effect.succeed(HttpServerResponse.empty()), {
          credential: Redacted.make("environment-credential"),
          endpoint: {} as never,
          group: {} as never,
        }),
      );

      expect(Predicate.isTagged(error, "RelayInternalError")).toBe(true);
      if (Predicate.isTagged(error, "RelayInternalError")) {
        expect(error.reason).toBe("persistence_failed");
      }
    }).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(new Request("https://relay.test/v1/server/link")),
      ),
      Effect.provideService(HttpServerRequest.ParsedSearchParams, {}),
      Effect.provideService(HttpRouter.RouteContext, {
        params: {},
        route: {} as never,
      }),
      Effect.provide(
        RelayHttpApi.layerEnvironmentAuth.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(EnvironmentCredentials.EnvironmentCredentials, credentials),
              RelayRateLimiter.layerAllowAll,
            ),
          ),
        ),
      ),
      Effect.scoped,
    );
  });
});

function layerRelayUnlinkTest(input?: {
  readonly config?: Partial<RelayConfiguration.RelayConfiguration["Service"]>;
  readonly withTransaction?: RelayDb.RelayTransactions["Service"]["withTransaction"];
  readonly getForUser?: EnvironmentLinks.EnvironmentLinks["Service"]["getForUser"];
  readonly updateManagedEndpoint?: EnvironmentLinks.EnvironmentLinks["Service"]["updateManagedEndpoint"];
  readonly revokeForUser?: EnvironmentLinks.EnvironmentLinks["Service"]["revokeForUser"];
  readonly pruneRevokedForUser?: EnvironmentLinks.EnvironmentLinks["Service"]["pruneRevokedForUser"];
  readonly revokeCredential?: EnvironmentCredentials.EnvironmentCredentials["Service"]["revokeForEnvironmentPublicKey"];
  readonly prepareDeprovision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["prepareDeprovision"];
  readonly deprovision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["deprovision"];
  readonly provision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["provision"];
  readonly reconcileOrigin?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["reconcileOrigin"];
  readonly release?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["release"];
  readonly clearInbox?: HookInbox.HookInbox["Service"]["clear"];
}) {
  return Layer.mergeAll(
    Layer.succeed(RelayConfiguration.RelayConfiguration, {
      ...relaySettings,
      ...input?.config,
    }),
    Layer.mock(HookInbox.HookInbox, {
      clear: input?.clearInbox ?? (() => Effect.void),
    }),
    Layer.succeed(
      RelayDb.RelayTransactions,
      RelayDb.RelayTransactions.of({
        withTransaction: input?.withTransaction ?? ((effect) => effect),
      }),
    ),
    Layer.succeed(
      EnvironmentLinks.EnvironmentLinks,
      EnvironmentLinks.EnvironmentLinks.of({
        upsert: () => Effect.die("unused upsert"),
        listDeliveryUsersForEnvironment: () => Effect.die("unused listDeliveryUsersForEnvironment"),
        listDeliveryPreferences: () => Effect.die("unused listDeliveryPreferences"),
        listForUser: () => Effect.die("unused listForUser"),
        getForUser: input?.getForUser ?? (() => Effect.succeed(null)),
        getWithAllocationForUser: () => Effect.die("unused getWithAllocationForUser"),
        findActiveManagedForEnvironment: () => Effect.die("unused findActiveManagedForEnvironment"),
        updateLiveActivityPreference: () =>
          Effect.die("unexpected Live Activity preference update"),
        updateManagedEndpoint: input?.updateManagedEndpoint ?? (() => Effect.succeed(false)),
        setHoldWebhooksWhileOffline: () => Effect.die("unused setHoldWebhooksWhileOffline"),
        revokeForUser: input?.revokeForUser ?? (() => Effect.succeed(false)),
        pruneRevokedForUser: input?.pruneRevokedForUser ?? (() => Effect.void),
        pruneRevoked: Effect.die("unused pruneRevoked"),
      }),
    ),
    Layer.succeed(
      EnvironmentCredentials.EnvironmentCredentials,
      EnvironmentCredentials.EnvironmentCredentials.of({
        create: () => Effect.die("unused create"),
        authenticate: () => Effect.die("unused authenticate"),
        revokeForEnvironmentPublicKey: input?.revokeCredential ?? (() => Effect.succeed(false)),
        pruneRevoked: Effect.die("unused pruneRevoked"),
      }),
    ),
    Layer.succeed(
      ManagedEndpointProvider.ManagedEndpointProvider,
      ManagedEndpointProvider.ManagedEndpointProvider.of({
        provision: input?.provision ?? (() => Effect.die("unused provision")),
        reconcileOrigin: input?.reconcileOrigin ?? (() => Effect.succeed("ready")),
        prepareDeprovision: input?.prepareDeprovision ?? (() => Effect.succeed(null)),
        deprovision: input?.deprovision ?? (() => Effect.succeed(true)),
        releaseWithOutcome: () => Effect.succeed("deleted" as const),
        release: input?.release ?? (() => Effect.die("unused release")),
      }),
    ),
    unrestrictedUserAdmission,
  );
}

const linkedEnvironmentRecord = {
  environmentId: EnvironmentId.make("environment-1"),
  label: "Environment 1",
  endpoint: {
    httpBaseUrl: "https://environment-1.example.test/",
    wsBaseUrl: "wss://environment-1.example.test/ws",
    providerKind: "cloudflare_tunnel",
  },
  environmentPublicKey: "public-key",
  linkedAt: "2026-07-28T00:00:00.000Z",
} as const;

describe("relay managed tunnel recovery", () => {
  it.effect(
    "migrates the stored link endpoint to the new tunnel zone when recovery rebuilds a legacy-zone tunnel",
    () => {
      const legacyEndpoint = {
        httpBaseUrl: "https://prod-0123456789abcdef.b3hub.dev/",
        wsBaseUrl: "wss://prod-0123456789abcdef.b3hub.dev/ws",
        providerKind: "cloudflare_tunnel" as const,
      };
      const migratedEndpoint = {
        httpBaseUrl: "https://prod-0123456789abcdef.b3tunnels.dev/",
        wsBaseUrl: "wss://prod-0123456789abcdef.b3tunnels.dev/ws",
        providerKind: "cloudflare_tunnel" as const,
      };
      const runtime = {
        providerKind: "cloudflare_tunnel" as const,
        connectorToken: "migrated-token",
        tunnelId: "migrated-tunnel",
      };
      let updatedLinkEndpoint: unknown = null;
      let recoveryEnabledFor: unknown = null;

      return Effect.gen(function* () {
        expect(
          yield* recoverEnvironmentTunnelRecord({
            userId: "user-1",
            environmentId: "environment-1",
            environmentPublicKey: "public-key",
            origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
            dnsMissing: false,
          }),
        ).toEqual({
          endpoint: migratedEndpoint,
          endpointRuntime: runtime,
        });
        expect(updatedLinkEndpoint).toEqual({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "public-key",
          endpoint: migratedEndpoint,
        });
        expect(recoveryEnabledFor).toMatchObject({
          userId: "user-1",
          environmentId: "environment-1",
          tunnelId: "migrated-tunnel",
        });
      }).pipe(
        Effect.provide(
          Layer.merge(
            layerRelayUnlinkTest({
              config: {
                managedEndpointBaseDomain: "b3tunnels.dev",
                legacyManagedEndpointBaseDomains: ["b3hub.dev"],
              },
              getForUser: () =>
                Effect.succeed({
                  ...linkedEnvironmentRecord,
                  endpoint: legacyEndpoint,
                }),
              updateManagedEndpoint: (input) =>
                Effect.sync(() => {
                  updatedLinkEndpoint = input;
                  return true;
                }),
              provision: () =>
                Effect.succeed({
                  endpoint: migratedEndpoint,
                  runtime,
                }),
            }),
            Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
              enableRecovery: (input) =>
                Effect.sync(() => {
                  recoveryEnabledFor = input;
                  return true;
                }),
            }),
          ),
        ),
      );
    },
  );
});

describe("relay routing fallback", () => {
  it.effect("publishes activity for escaped delegated thread IDs longer than 100 characters", () =>
    Effect.gen(function* () {
      const environmentId = "environment-1";
      const environmentPublicKey = "environment-public-key";
      const published: Array<
        Parameters<AgentActivityPublisher.AgentActivityPublisher["Service"]["publish"]>[0]
      > = [];
      const verified: Array<
        Parameters<
          EnvironmentPublishSignatures.EnvironmentPublishSignatures["Service"]["verify"]
        >[0]
      > = [];
      const layerPublisher = Layer.succeed(AgentActivityPublisher.AgentActivityPublisher, {
        publish: (input) =>
          Effect.sync(() => {
            published.push(input);
            return { ok: true as const, deliveries: [] };
          }),
        replayForLiveActivityRegistration: () => Effect.succeed(null),
        endIdleLiveActivities: Effect.void,
      });
      const layerSignatures = Layer.succeed(
        EnvironmentPublishSignatures.EnvironmentPublishSignatures,
        {
          verify: (input) =>
            Effect.sync(() => {
              verified.push(input);
              return { jti: "jti-1" };
            }),
        },
      );
      const layerAuth = Layer.succeed(RelayEnvironmentAuth, {
        environmentBearer: (effect) =>
          effect.pipe(
            Effect.provideService(RelayEnvironmentPrincipal, {
              environmentId,
              environmentPublicKey,
            }),
          ),
      });
      const layerRoutes = HttpApiBuilder.layer(
        HttpApi.make("RelayApi").add(RelayApi.groups.server),
      ).pipe(
        Layer.provide(
          RelayHttpApi.layerServerApi.pipe(
            HttpRouter.provideRequest(
              Layer.mergeAll(
                Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
                Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
                Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations, {}),
                Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
              ),
            ),
            Layer.provide([
              layerPublisher,
              layerSignatures,
              unrestrictedUserAdmission,
              Layer.mock(HeldHooks.HeldHooks, {}),
              allowAllPublishRateLimiter,
              Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
              RelayRateLimiter.layerAllowAll,
            ]),
          ),
        ),
        Layer.provide(layerAuth),
        Layer.provide([NodeServices.layer, NodeHttpPlatform.layer, Etag.layerWeak]),
      );
      const httpEffect = yield* HttpRouter.toHttpEffect(
        Layer.mergeAll(layerRoutes, RelayHttpApi.layerNotFoundRoute, RelayHttpApi.layerCors),
      ).pipe(Effect.provideService(HttpRouter.RouterConfig, RELAY_HTTP_ROUTER_CONFIG));
      const threadIds = [
        "b7c8c522-d244-43dc-875f-7224fce79912",
        "t".repeat(512),
        "thread:delegated-task:command%3Amcp%3Ab7c8c522-d244-43dc-875f-7224fce79912%3Adelegate-task%3Agreet-subagent-20260813",
      ];
      for (const threadId of threadIds) {
        const request = HttpServerRequest.fromWeb(
          new Request(
            `https://relay.test/v1/environments/${environmentId}/threads/${encodeURIComponent(threadId)}/agent-activity`,
            {
              method: "POST",
              headers: {
                authorization: "Bearer environment-credential",
                "content-type": "application/json",
              },
              body: '{"state":null,"proof":"signed-proof"}',
            },
          ),
        );
        const response = yield* httpEffect.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        );
        expect(response.status).toBe(200);
      }
      expect(published).toEqual(
        threadIds.map((threadId) => ({
          environmentId,
          environmentPublicKey,
          threadId,
          state: null,
          proofJti: "jti-1",
        })),
      );
      expect(verified.map((input) => input.threadId)).toEqual(threadIds);
    }).pipe(Effect.scoped, Effect.provide(NodeCryptoLayer.layerSignature)),
  );
});

describe("environment link cap and relay rate limits", () => {
  it.effect("maps EnvironmentLinkLimitExceeded to HTTP 429 with maxEnvironments", () => {
    const handlers = RelayHttpApi.layerClientApi.pipe(
      HttpRouter.provideRequest(
        Layer.mergeAll(
          Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(RelayDb.RelayTransactions, {}),
          Layer.mock(HookInbox.HookInbox, {}),
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
          unrestrictedUserAdmission,
          NodeCryptoLayer.layer,
          Layer.mock(RelayTokens.RelayTokens, { resolveDpopAccessTokenScopes: () => null }),
          Layer.mock(EnvironmentLinker.EnvironmentLinker, {
            link: () =>
              Effect.fail(
                new EnvironmentLinks.EnvironmentLinkLimitExceeded({
                  userId: "user-1",
                  environmentId: "env-21",
                  maxEnvironments: 20,
                  activeEnvironments: 20,
                }),
              ),
          }),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(Devices.Devices, {}),
          Layer.mock(T3ChatAccounts.T3ChatAccounts, { available: false }),
          Layer.mock(ManagedTunnelLimits.ManagedTunnelLimits, {}),
          Layer.mock(HostRequests.HostRequests, {}),
          RelayRateLimiter.layerAllowAll,
        ),
      ),
      Layer.provideMerge(
        Layer.succeed(RelayClientAuth, {
          clientBearer: (effect) =>
            Effect.provideService(effect, RelayClientPrincipal, {
              userId: "user-1",
              token: "test-token",
            }),
        }),
      ),
    );

    return Effect.gen(function* () {
      const app = yield* serveRelayApi(() =>
        HttpRouter.toWebHandler(
          HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.client)).pipe(
            Layer.provide(handlers),
            Layer.provide(HttpServer.layerServices),
          ),
          { disableLogger: true },
        ),
      );
      const payload = yield* encodeLinkRequest({
        proof: "test-proof",
        notificationsEnabled: false,
        liveActivitiesEnabled: false,
        managedTunnelsEnabled: false,
      });
      const response = yield* send(app, "/v1/client/environment-links", {
        method: "POST",
        headers: {
          authorization: "Bearer test-token",
          "content-type": "application/json",
        },
        body: payload,
      });
      expect(response.status).toBe(429);
      expect(response.body).toMatchObject({
        _tag: "RelayEnvironmentLinksLimitExceededError",
        code: "environment_links_limit_exceeded",
        maxEnvironments: 20,
      });
    }).pipe(Effect.scoped);
  });

  it.effect(
    "returns HTTP 429 with Retry-After when auth, link, or connect rate limits trip",
    () => {
      const denyAll = Layer.succeed(RelayRateLimiter.RelayRateLimiter, {
        allowAuth: () => Effect.succeed(false),
        allowLink: () => Effect.succeed(false),
        allowConnect: () => Effect.succeed(false),
        allowShareView: () => Effect.succeed(false),
        allowSharePublish: () => Effect.succeed(false),
        allowShareReport: () => Effect.succeed(false),
        allowShareComment: () => Effect.succeed(false),
        allowShareCommentShare: () => Effect.succeed(false),
      });
      const tokenHandlers = RelayHttpApi.layerTokenApi.pipe(
        Layer.provide(mockIdentityProviderLayer),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
            unrestrictedUserAdmission,
            NodeCryptoLayer.layer,
            Layer.mock(DpopProofs.DpopProofReplay, {}),
            Layer.mock(RelayTokens.RelayTokens, { resolveDpopAccessTokenScopes: () => null }),
            denyAll,
          ),
        ),
      );
      const clientHandlers = RelayHttpApi.layerClientApi.pipe(
        HttpRouter.provideRequest(
          Layer.mergeAll(
            Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
            Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
            Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
            Layer.mock(RelayDb.RelayTransactions, {}),
            Layer.mock(HookInbox.HookInbox, {}),
          ),
        ),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
            unrestrictedUserAdmission,
            NodeCryptoLayer.layer,
            Layer.mock(RelayTokens.RelayTokens, { resolveDpopAccessTokenScopes: () => null }),
            Layer.mock(EnvironmentLinker.EnvironmentLinker, {}),
            Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
            Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
            Layer.mock(Devices.Devices, {}),
            Layer.mock(T3ChatAccounts.T3ChatAccounts, { available: false }),
            Layer.mock(ManagedTunnelLimits.ManagedTunnelLimits, {}),
            Layer.mock(HostRequests.HostRequests, {}),
            denyAll,
          ),
        ),
        Layer.provideMerge(
          Layer.succeed(RelayClientAuth, {
            clientBearer: (effect) =>
              Effect.provideService(effect, RelayClientPrincipal, {
                userId: "user-1",
                token: "test-token",
              }),
          }),
        ),
      );
      const dpopHandlers = RelayHttpApi.layerDpopClientApi.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(EnvironmentConnector.EnvironmentConnector, {}),
            mockConnectProofRateLimiter,
            Layer.mock(DpopProofs.DpopProofReplay, {}),
            denyAll,
          ),
        ),
        Layer.provideMerge(
          Layer.succeed(RelayDpopClientAuth, {
            relayDpop: (effect) =>
              Effect.provideService(effect, RelayClientPrincipal, {
                userId: "user-1",
                token: "dpop-token",
                proofKeyThumbprint: "jkt-1",
                dpopScopes: ["environment:connect", "environment:status"],
              }),
          }),
        ),
      );

      return Effect.gen(function* () {
        const tokenApp = yield* serveRelayApi(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.token)).pipe(
              Layer.provide(tokenHandlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        );
        const tokenRes = yield* sendWithHeaders(tokenApp, "/v1/client/dpop-token", {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            dpop: "dpop-proof",
            "cf-connecting-ip": "198.51.100.1",
          },
          body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
            subject_token: "session-token",
            subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
            requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
            resource: relaySettings.relayIssuer,
            scope: "environment:connect",
            client_id: "t3-web",
          }).toString(),
        });
        expect(tokenRes.status).toBe(429);
        expect(tokenRes.headers.get("retry-after")).toBe(
          String(RelayRateLimiter.RELAY_AUTH_RATE_LIMIT.periodSeconds),
        );
        expect(tokenRes.body).toMatchObject({
          _tag: "RelayRateLimitedError",
          code: "rate_limited",
        });

        const clientApp = yield* serveRelayApi(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.client)).pipe(
              Layer.provide(clientHandlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        );
        const challengeRes = yield* sendWithHeaders(
          clientApp,
          "/v1/client/environment-link-challenges",
          {
            method: "POST",
            headers: { authorization: "Bearer test-token", "content-type": "application/json" },
            body: JSON.stringify({
              notificationsEnabled: false,
              liveActivitiesEnabled: false,
              managedTunnelsEnabled: false,
            }),
          },
        );
        expect(challengeRes.status).toBe(429);
        expect(challengeRes.headers.get("retry-after")).toBe(
          String(RelayRateLimiter.RELAY_LINK_RATE_LIMIT.periodSeconds),
        );
        expect(challengeRes.body).toMatchObject({
          _tag: "RelayRateLimitedError",
          code: "rate_limited",
        });

        const dpopApp = yield* serveRelayApi(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.dpopClient)).pipe(
              Layer.provide(dpopHandlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        );
        const connectRes = yield* sendWithHeaders(dpopApp, "/v1/environments/env-1/connect", {
          method: "POST",
          headers: {
            authorization: "DPoP dpop-token",
            dpop: "dpop-proof",
            "content-type": "application/json",
          },
          body: JSON.stringify({ clientProofKeyThumbprint: "jkt-1" }),
        });
        expect(connectRes.status).toBe(429);
        expect(connectRes.headers.get("retry-after")).toBe(
          String(RelayRateLimiter.RELAY_CONNECT_RATE_LIMIT.periodSeconds),
        );
        expect(connectRes.body).toMatchObject({
          _tag: "RelayRateLimitedError",
          code: "rate_limited",
        });
      }).pipe(Effect.scoped);
    },
  );

  it.effect(
    "rate-limits unauthenticated environmentBearer auth and /health before querying PlanetScale",
    () => {
      const authRateLimitKeys: Array<string> = [];
      let credentialLookups = 0;
      let healthQueries = 0;
      const denyAuth = Layer.succeed(RelayRateLimiter.RelayRateLimiter, {
        allowAuth: (key) =>
          Effect.sync(() => {
            authRateLimitKeys.push(key);
            return false;
          }),
        allowLink: () => Effect.succeed(true),
        allowConnect: () => Effect.succeed(true),
        allowShareView: () => Effect.succeed(true),
        allowSharePublish: () => Effect.succeed(true),
        allowShareReport: () => Effect.succeed(true),
        allowShareComment: () => Effect.succeed(true),
        allowShareCommentShare: () => Effect.succeed(true),
      });

      const serverRequestServices = Layer.mergeAll(
        Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
        NodeCryptoLayer.layerSignature,
        Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
        Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations, {}),
        Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
      );

      const serverHandlers = RelayHttpApi.layerServerApi.pipe(
        HttpRouter.provideRequest(serverRequestServices),
        Layer.provide(
          Layer.mergeAll(
            serverRequestServices,
            unrestrictedUserAdmission,
            Layer.mock(AgentActivityPublisher.AgentActivityPublisher, {}),
            Layer.mock(EnvironmentPublishSignatures.EnvironmentPublishSignatures, {}),
            Layer.mock(HeldHooks.HeldHooks, {}),
            allowAllPublishRateLimiter,
            RelayRateLimiter.layerAllowAll,
          ),
        ),
        Layer.provideMerge(
          RelayHttpApi.layerEnvironmentAuth.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {
                  authenticate: () =>
                    Effect.sync(() => {
                      credentialLookups += 1;
                      return Option.none();
                    }),
                }),
                denyAuth,
              ),
            ),
          ),
        ),
      );

      const healthHandlers = RelayHttpApi.layerHealthApi.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(RelayDb.RelayDb, {
              execute: () =>
                Effect.sync(() => {
                  healthQueries += 1;
                  return [];
                }),
            } as unknown as RelayDb.RelayDb["Service"]),
            denyAuth,
          ),
        ),
      );

      return Effect.gen(function* () {
        const serverApp = yield* serveRelayApi(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.server)).pipe(
              Layer.provide(serverHandlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        );
        const envAuthRes = yield* sendWithHeaders(serverApp, "/v1/environments/env-1/hooks/wake", {
          method: "POST",
          headers: {
            authorization: "Bearer invalid-credential-flood",
            "cf-connecting-ip": "203.0.113.7",
          },
        });
        expect(envAuthRes.status).toBe(429);
        expect(envAuthRes.headers.get("retry-after")).toBe(
          String(RelayRateLimiter.RELAY_AUTH_RATE_LIMIT.periodSeconds),
        );
        expect(envAuthRes.body).toMatchObject({
          _tag: "RelayRateLimitedError",
          code: "rate_limited",
        });
        expect(credentialLookups).toBe(0);

        const healthApp = yield* serveRelayApi(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.health)).pipe(
              Layer.provide(healthHandlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        );
        const healthRes = yield* sendWithHeaders(healthApp, "/health", {
          method: "GET",
          headers: { "cf-connecting-ip": "203.0.113.8" },
        });
        expect(healthRes.status).toBe(429);
        expect(healthRes.headers.get("retry-after")).toBe(
          String(RelayRateLimiter.RELAY_AUTH_RATE_LIMIT.periodSeconds),
        );
        expect(healthRes.body).toMatchObject({
          _tag: "RelayRateLimitedError",
          code: "rate_limited",
        });
        expect(healthQueries).toBe(0);
        expect(authRateLimitKeys).toEqual(["env-auth:203.0.113.7", "health:203.0.113.8"]);
      }).pipe(Effect.scoped);
    },
  );
});

// Use the Workers request path so pre-response handlers apply.
