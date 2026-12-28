import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CloudLink from "../cloud/CloudLink.ts";
import { RelayRequestError } from "../cloud/relayResponse.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";

interface RecordedEvent {
  readonly event: string;
  readonly properties: Readonly<Record<string, unknown>> | undefined;
}

const makeRecordingAnalytics = (recorded: Array<RecordedEvent>) =>
  Layer.succeed(
    AnalyticsService.AnalyticsService,
    makeTestAnalytics((event, properties) =>
      Effect.sync(() => {
        recorded.push({ event, properties });
        return true;
      }),
    ),
  );

it("classifies CloudLink errors into closed-enum relay link categories", () => {
  expect(CloudLink.classifyRelayLinkError(new CloudLink.CloudLinkAccountMismatchError({}))).toBe(
    "account_mismatch",
  );
  expect(
    CloudLink.classifyRelayLinkError(new CloudLink.CloudLinkAuthorizationMissingError({})),
  ).toBe("auth_missing");
  expect(
    CloudLink.classifyRelayLinkError(
      new CloudLink.CloudLinkRelayConfigInvalidError({ field: "relayUrl" }),
    ),
  ).toBe("invalid_config");
  expect(
    CloudLink.classifyRelayLinkError(
      new CloudLink.CloudLinkOriginInvalidError({ origin: "local" }),
    ),
  ).toBe("invalid_origin");
  expect(
    CloudLink.classifyRelayLinkError(
      new CloudLink.CloudLinkEndpointUnavailableError({
        reason: "runtime-not-started",
        endpointRuntimeStatus: { status: "disabled" },
      }),
    ),
  ).toBe("endpoint_unavailable");
  expect(
    CloudLink.classifyRelayLinkError(
      new RelayRequestError({ rejection: "unauthorized", description: "bad token" }),
    ),
  ).toBe("relay_unauthorized");
  expect(
    CloudLink.classifyRelayLinkError(
      new RelayRequestError({ rejection: "unavailable", description: "down" }),
    ),
  ).toBe("relay_unreachable");
  expect(
    CloudLink.classifyRelayLinkError(
      new RelayRequestError({ rejection: "rejected", description: "rejected" }),
    ),
  ).toBe("relay_error");
  expect(CloudLink.classifyRelayLinkError(new Error("unstructured host.internal"))).toBe("unknown");
});

it.effect(
  "emits onboarding.mobile.paired only for native mobile clients and handles Connect device approval",
  () => {
    const recorded: Array<RecordedEvent> = [];
    const configLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-onboarding-auth-",
    }).pipe(Layer.provide(NodeServices.layer));
    const authLayer = EnvironmentAuth.layer.pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(makeRecordingAnalytics(recorded)),
      Layer.provide(SqlitePersistence.layerMemory),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(ServerEnvironment.layerIdentity),
      Layer.provide(configLayer),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

    return Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;

      // 1. Native mobile app pairing code (with explicit surface) -> records pairing_code.
      const mobileGrant = yield* auth.issuePairingCredential({
        scopes: AuthStandardClientScopes,
      });
      yield* auth.exchangeBootstrapCredentialForAccessToken(mobileGrant.credential, undefined, {
        label: "Ben's iPhone 16 Pro",
        deviceType: "mobile",
        os: "iOS",
        surface: "mobile",
      });

      // 2. Mobile web browser on iOS Safari -> MUST NOT record onboarding.mobile.paired.
      const mobileWebGrant = yield* auth.issuePairingCredential({
        scopes: AuthStandardClientScopes,
      });
      yield* auth.exchangeBootstrapCredentialForAccessToken(mobileWebGrant.credential, undefined, {
        label: "T3 Code Web",
        deviceType: "mobile",
        os: "iOS",
        browser: "Safari",
        surface: "web",
      });

      // 3. Older mobile browser without surface (only UA-inferred browser/os/deviceType) -> MUST NOT record.
      const legacyMobileBrowserGrant = yield* auth.issuePairingCredential({
        scopes: AuthStandardClientScopes,
      });
      yield* auth.exchangeBootstrapCredentialForAccessToken(
        legacyMobileBrowserGrant.credential,
        undefined,
        {
          deviceType: "mobile",
          os: "Android",
          browser: "Chrome",
        },
      );

      // 4. Desktop pairing code -> MUST NOT record.
      const desktopGrant = yield* auth.issuePairingCredential({
        scopes: AuthStandardClientScopes,
      });
      yield* auth.exchangeBootstrapCredentialForAccessToken(desktopGrant.credential, undefined, {
        label: "MacBook Pro",
        deviceType: "desktop",
        os: "macOS",
        surface: "desktop",
      });

      // 5. Connect mobile device with pre-exchange approval required -> records once upon approval,
      //    and neither the post-approval exchange nor subsequent refreshes double-count.
      const approvedDeviceKey = "Kq3vZ8sYbTn0eW1pLr5uXc7dHf9gJm2aQs4tVw6yBzE";
      const nativeAndroid = {
        label: "T3 Code Mobile",
        deviceType: "mobile" as const,
        os: "Android",
        surface: "mobile" as const,
      };
      const pending = yield* auth.issueConnectCredential({
        proofKeyThumbprint: approvedDeviceKey,
        requireApproval: true,
      });
      const pendingError = yield* auth
        .exchangeBootstrapCredentialForAccessToken(pending.credential, undefined, nativeAndroid, {
          proofKeyThumbprint: approvedDeviceKey,
        })
        .pipe(Effect.flip);
      expect(pendingError._tag).toBe("ServerAuthConnectApprovalPendingError");

      const [pendingLink] = (yield* auth.listPairingLinks()).filter(
        (link) => link.connectDeviceRequest !== undefined,
      );
      expect(pendingLink).toBeDefined();
      expect(yield* auth.approveConnectDevice(pendingLink!.id)).toBe(true);
      yield* auth.exchangeBootstrapCredentialForAccessToken(
        pending.credential,
        undefined,
        nativeAndroid,
        { proofKeyThumbprint: approvedDeviceKey },
      );
      const refreshed = yield* auth.issueConnectCredential({
        proofKeyThumbprint: approvedDeviceKey,
        requireApproval: true,
      });
      yield* auth.exchangeBootstrapCredentialForAccessToken(
        refreshed.credential,
        undefined,
        nativeAndroid,
        { proofKeyThumbprint: approvedDeviceKey },
      );

      // 6. Connect mobile device without approval required -> records once on first exchange, not second.
      const directConnectKey = "Mp4wA9tZcUo1fX2qMs6vYd8eIg0hKn3bRt5uWx7zCaF";
      const firstDirect = yield* auth.issueConnectCredential({
        proofKeyThumbprint: directConnectKey,
        requireApproval: false,
      });
      yield* auth.exchangeBootstrapCredentialForAccessToken(
        firstDirect.credential,
        undefined,
        {
          label: "T3 Code Mobile",
          deviceType: "tablet",
          os: "iOS",
        },
        { proofKeyThumbprint: directConnectKey },
      );
      const secondDirect = yield* auth.issueConnectCredential({
        proofKeyThumbprint: directConnectKey,
        requireApproval: false,
      });
      yield* auth.exchangeBootstrapCredentialForAccessToken(
        secondDirect.credential,
        undefined,
        {
          label: "T3 Code Mobile",
          deviceType: "tablet",
          os: "iOS",
        },
        { proofKeyThumbprint: directConnectKey },
      );

      expect(recorded).toEqual([
        {
          event: "onboarding.mobile.paired",
          properties: {
            method: "pairing_code",
            clientOs: "iOS",
            clientDeviceType: "phone",
          },
        },
        {
          event: "onboarding.mobile.paired",
          properties: {
            method: "connect",
            clientOs: "Android",
            clientDeviceType: "phone",
          },
        },
        {
          event: "onboarding.mobile.paired",
          properties: {
            method: "connect",
            clientOs: "iOS",
            clientDeviceType: "tablet",
          },
        },
      ]);
      expect(JSON.stringify(recorded)).not.toContain("Ben's iPhone");
    }).pipe(Effect.provide(authLayer));
  },
);

it.effect(
  "respects telemetry opt-out (T3CODE_TELEMETRY_ENABLED=false) for onboarding events",
  () => {
    const requests: Array<string> = [];
    const client = HttpClient.make((request) => {
      requests.push(request.url);
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(null, { status: 204 })),
      );
    });

    const analyticsLayer = AnalyticsService.layer.pipe(
      Layer.provideMerge(
        ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-onboarding-optout-" }),
      ),
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            T3CODE_TELEMETRY_ENABLED: false,
            T3CODE_TELEMETRY_KEY: "phc_test_key",
            T3CODE_TELEMETRY_HOST: "http://localhost",
          }),
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Architecture, "x64"),
          Layer.succeed(HttpClient.HttpClient, client),
          ManagedPolicy.layerTest(),
        ),
      ),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

    return Effect.gen(function* () {
      const analytics = yield* AnalyticsService.AnalyticsService;
      const queued = yield* analytics.record("client.session.started", {
        surface: "desktop",
        connectionMethod: "ssh",
        environmentKind: "ssh",
      });
      yield* analytics.flush;
      expect(queued).toBe(false);
      expect(requests).toEqual([]);
    }).pipe(Effect.provide(analyticsLayer));
  },
);
