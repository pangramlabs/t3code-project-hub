import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthStandardClientScopes } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Redacted from "effect/Redacted";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as McpOAuth from "./McpOAuth.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

const ORIGIN = "https://box.example.ts.net";
const verifier = "a".repeat(43) + "-verifier-for-tests";
const challenge = "DeB41nTVkPwpbbYecrnqtVq7VXLezustdHAK4SWt13c";

const at = (path: string, init?: RequestInit) =>
  new Request(`http://127.0.0.1${path}`, {
    ...init,
    headers: { host: "box.example.ts.net", "x-forwarded-proto": "https", ...init?.headers },
  });

const authorizeParams = (clientId: string, redirect = "http://localhost:51234/callback") => ({
  response_type: "code",
  client_id: clientId,
  redirect_uri: redirect,
  code_challenge: challenge,
  code_challenge_method: "S256",
  state: "state-1",
  resource: `${ORIGIN}/mcp`,
});

const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-oauth-hub-test-" });
const layerEnvironmentAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(Sqlite.layerMemory),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(ServerEnvironment.layerIdentity),
  Layer.provide(layerConfig),
);

it.effect(
  "records onboarding.mcp_connector.authorized without client names on code exchange",
  () => {
    const recorded: Array<{ readonly event: string; readonly properties: unknown }> = [];
    const layerAnalytics = Layer.succeed(
      AnalyticsService.AnalyticsService,
      AnalyticsService.AnalyticsService.of({
        record: (event, properties) =>
          Effect.sync(() => {
            recorded.push({ event, properties });
            return true;
          }),
        flush: Effect.void,
        recordOwners: () => Effect.void,
      }),
    );
    const layerMcpOAuth = McpOAuth.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerAnalytics),
      Layer.provideMerge(layerEnvironmentAuth),
      Layer.provide(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return Effect.gen(function* () {
      const oauth = yield* McpOAuth.McpOAuth;
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const req = HttpServerRequest.fromWeb(at("/oauth/mcp/token"));
      const urls = McpOAuth.requestUrls(req);
      const client = yield* oauth.register({
        client_name: "Private Secret MCP Client",
        redirect_uris: ["http://localhost:51234/callback"],
      });
      const authorization = yield* oauth.validateAuthorization({
        urls,
        request: {
          ...authorizeParams(client.clientId),
          state: Redacted.make("state-1"),
        },
      });
      const pairing = yield* auth.issuePairingCredential({ scopes: AuthStandardClientScopes });
      const redirectTo = yield* oauth.approve({
        request: req,
        authorization,
        decision: { _tag: "pairing-code", code: pairing.credential, access: "auto" },
      });
      const code = new URL(redirectTo).searchParams.get("code")!;
      yield* oauth.exchangeCode({
        request: req,
        urls,
        token: {
          grant_type: "authorization_code",
          code: Redacted.make(code),
          redirect_uri: "http://localhost:51234/callback",
          client_id: client.clientId,
          code_verifier: Redacted.make(verifier),
          resource: `${ORIGIN}/mcp`,
        },
      });
      expect(recorded).toEqual([
        {
          event: "onboarding.mcp_connector.authorized",
          properties: { access: "auto", peerLink: false },
        },
      ]);
      expect(JSON.stringify(recorded)).not.toContain("Private Secret MCP Client");
    }).pipe(Effect.provide(layerMcpOAuth));
  },
);
