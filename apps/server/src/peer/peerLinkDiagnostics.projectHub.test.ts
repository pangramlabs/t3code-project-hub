import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import { AuthAccessReadScope, AuthAccessWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CLIENT_GUARDED_RPC_SCOPES } from "@t3tools/contracts/clientRpcPermissions";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SqlClient from "effect/sql/SqlClient";

import { requiredScopeForRpcMethod } from "../auth/RpcAuthorization.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerLinkDiagnostics from "./peerLinkDiagnostics.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

const dummyRequest = HttpClientRequest.post("https://peer.example/mcp");

const responseOf = (status: number, body: string, contentType = "application/json") =>
  HttpClientResponse.fromWeb(
    dummyRequest,
    new Response(body, { status, headers: { "content-type": contentType } }),
  );

const probeToolkit = Toolkit.make(
  Tool.make("probe", {
    description: "Returns ok.",
    success: Schema.Struct({ ok: Schema.Boolean }),
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
);

const probeHandlers = McpToolAccess.toLayer(probeToolkit, {
  probe: McpToolAccess.reads(() => Effect.succeed({ ok: true })),
});

it.effect("classifies 403 invalid_sender_thread as legacy_unbound_link", () =>
  Effect.gen(function* () {
    const diagnostic = yield* PeerLinkDiagnostics.diagnosePeerHttpResponse(
      responseOf(
        403,
        JSON.stringify({
          error: "invalid_sender_thread",
          message: "T3-Sender-Thread must be valid and bound.",
        }),
      ),
      "MacBook Air",
    );
    expect(diagnostic).toMatchObject({
      ok: false,
      kind: "legacy_unbound_link",
      mcpCode: "capability_denied",
      persistLastError: true,
    });
    expect(diagnostic.message).toContain("predates verified machine identity");
    expect(diagnostic.message).toContain("Re-link");
    expect(diagnostic.message).not.toContain("Settings → Labs");
  }),
);

it.effect("classifies 403 invalid_federation_source as legacy_unbound_link", () =>
  Effect.gen(function* () {
    const diagnostic = yield* PeerLinkDiagnostics.diagnosePeerHttpResponse(
      responseOf(403, JSON.stringify({ error: "invalid_federation_source" })),
      "MacBook Air",
    );
    expect(diagnostic).toMatchObject({
      ok: false,
      kind: "legacy_unbound_link",
      mcpCode: "capability_denied",
      persistLastError: true,
    });
  }),
);

it.effect("classifies 403 linked_environments_off as linked_environments_off", () =>
  Effect.gen(function* () {
    const diagnostic = yield* PeerLinkDiagnostics.diagnosePeerHttpResponse(
      responseOf(
        403,
        JSON.stringify({ error: "linked_environments_off", message: "Disabled by policy." }),
      ),
      "MacBook Air",
    );
    expect(diagnostic).toMatchObject({
      ok: false,
      kind: "linked_environments_off",
      mcpCode: "orchestration_error",
      persistLastError: true,
    });
    expect(diagnostic.message).toContain("linked environments turned off");
  }),
);

it.effect(
  "classifies HTML, empty, unknown JSON, and oversized 403 bodies as proxy_forbidden without echoing raw text",
  () =>
    Effect.gen(function* () {
      const cases = [
        responseOf(403, "<html><body>Cloudflare 403 SECRET_MARKER</body></html>", "text/html"),
        responseOf(403, "", "text/plain"),
        responseOf(403, JSON.stringify({ error: "cloudflare_waf" })),
        responseOf(403, `${"x".repeat(16 * 1024)}SECRET_MARKER`, "text/plain"),
      ];
      for (const response of cases) {
        const diagnostic = yield* PeerLinkDiagnostics.diagnosePeerHttpResponse(
          response,
          "MacBook Air",
        );
        expect(diagnostic).toMatchObject({
          ok: false,
          kind: "proxy_forbidden",
          mcpCode: "orchestration_error",
          persistLastError: true,
        });
        expect(diagnostic.message).toContain("HTTP 403 before reaching T3 Code");
        expect(diagnostic.message).not.toContain("SECRET_MARKER");
        expect(diagnostic.message).not.toContain("Settings → Labs");
      }
    }),
);

it.effect("classifies HTTP 401 as revoked and HTTP 408 / 502 as transient unreachable", () =>
  Effect.gen(function* () {
    const revoked = yield* PeerLinkDiagnostics.diagnosePeerHttpResponse(
      responseOf(401, JSON.stringify({ error: "invalid_token" })),
      "MacBook Air",
    );
    expect(revoked).toMatchObject({
      ok: false,
      kind: "revoked",
      mcpCode: "capability_denied",
      persistLastError: true,
    });

    for (const [status, body] of [
      [408, "Request Timeout"],
      [502, "Bad Gateway"],
    ] as const) {
      const transient = yield* PeerLinkDiagnostics.diagnosePeerHttpResponse(
        responseOf(status, body, "text/plain"),
        "MacBook Air",
      );
      expect(transient, `HTTP ${status}`).toMatchObject({
        ok: false,
        kind: "unreachable",
        mcpCode: "orchestration_error",
        persistLastError: false,
      });
    }
  }),
);

it.effect(
  "probePeerMcpLink fails closed on oversized HTTP 200 and malformed tools/list results",
  () =>
    Effect.gen(function* () {
      const runWithToolsListBody = (body: string) => {
        let step = 0;
        const http = HttpClient.make((request) =>
          Effect.sync(() => {
            if (request.method === "DELETE") {
              return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
            }
            const current = step++;
            if (current === 0) {
              return HttpClientResponse.fromWeb(
                request,
                new Response("{}", { status: 200, headers: { "mcp-session-id": "probe-sess" } }),
              );
            }
            if (current === 1) {
              return HttpClientResponse.fromWeb(request, new Response("", { status: 202 }));
            }
            return HttpClientResponse.fromWeb(
              request,
              new Response(body, {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }),
        );
        return PeerLinkDiagnostics.probePeerMcpLink({
          httpClient: http,
          url: "https://peer.example",
          token: "tok",
          label: "MacBook Air",
          selfEnvironmentId: EnvironmentId.make("environment-a"),
          timeout: Duration.seconds(5),
          onLinkExpiresAt: () => Effect.void,
        });
      };

      const oversized = yield* runWithToolsListBody(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: ["x".repeat(600 * 1024)] } }),
      );
      expect(oversized).toMatchObject({ ok: false, kind: "unknown", persistLastError: true });

      const nullResult = yield* runWithToolsListBody(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: null }),
      );
      expect(nullResult).toMatchObject({ ok: false, kind: "unknown", persistLastError: true });

      const nonArrayTools = yield* runWithToolsListBody(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: "not-an-array" } }),
      );
      expect(nonArrayTools).toMatchObject({ ok: false, kind: "unknown", persistLastError: true });

      const valid = yield* runWithToolsListBody(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }),
      );
      expect(valid).toMatchObject({ ok: true, kind: "ok", persistLastError: false });
    }),
);

it.effect(
  "peerLinks.test scopes DB updates to the tested secret_name so stale probes never clobber a concurrent re-link",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const box = descriptorOf("environment-box", "Box");
        const peer = yield* servePeer(
          box,
          McpHttpServer.toolkitRegistration(probeToolkit, probeHandlers),
        );
        const probeEntered = yield* Deferred.make<void>();
        const releaseProbe = yield* Deferred.make<void>();
        const passthrough = yield* HttpClient.HttpClient.pipe(
          Effect.provide(FetchHttpClient.layer),
        );

        const holdingHttp = HttpClient.make((request) =>
          Effect.gen(function* () {
            const bodyText =
              request.body._tag === "Uint8Array"
                ? new TextDecoder().decode(request.body.body)
                : undefined;
            const isHeldToolsList =
              request.method === "POST" &&
              request.url.endsWith("/mcp") &&
              bodyText?.includes('"method":"tools/list"') === true;
            if (isHeldToolsList) {
              yield* Deferred.succeed(probeEntered, undefined);
              yield* Deferred.await(releaseProbe);
              // Simulate the stale old token failing with 401 after re-link already succeeded.
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ error: "invalid_token" }), {
                  status: 401,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            return yield* passthrough.execute(request);
          }),
        );

        const context = yield* Layer.build(
          layerLinkingEnvironment(
            descriptorOf("environment-a", "A"),
            undefined,
            undefined,
            undefined,
            Layer.succeed(HttpClient.HttpClient, holdingHttp),
          ),
        );
        const links = Context.get(context, PeerLinks.PeerLinks);
        yield* linkTo(links, peer);

        // Start a slow probe against generation 1.
        const staleProbe = yield* links.test(box.environmentId).pipe(Effect.forkScoped);
        yield* Deferred.await(probeEntered);

        // Concurrently re-link (generation 2 with a new secret_name and lastError: null).
        yield* linkTo(links, peer);
        const beforeRelease = yield* links.get(box.environmentId);
        expect(Option.isSome(beforeRelease) ? beforeRelease.value.lastError : "missing").toBeNull();

        // Now let the stale generation-1 probe finish with 401.
        yield* Deferred.succeed(releaseProbe, undefined);
        const probeResult = yield* Fiber.join(staleProbe);
        expect(probeResult).toMatchObject({ ok: false, kind: "revoked" });

        // Generation 2's row must remain untouched (lastError stays null).
        const afterRelease = yield* links.get(box.environmentId);
        expect(Option.isSome(afterRelease) ? afterRelease.value.lastError : "missing").toBeNull();
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "PeerMcpClient does not evict a newer cached session when an older session receives a delayed 403",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const box = descriptorOf("environment-box", "Box");
        const peer = yield* servePeer(
          box,
          McpHttpServer.toolkitRegistration(probeToolkit, probeHandlers),
        );
        const firstCallEntered = yield* Deferred.make<void>();
        const releaseFirstCall = yield* Deferred.make<void>();
        const passthrough = yield* HttpClient.HttpClient.pipe(
          Effect.provide(FetchHttpClient.layer),
        );
        let initCount = 0;
        let callCount = 0;
        const observedSessionHeaders: Array<string | undefined> = [];

        const interceptedHttp = HttpClient.make((request) =>
          Effect.gen(function* () {
            if (!request.url.endsWith("/mcp")) {
              return yield* passthrough.execute(request);
            }
            const bodyText =
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
            if (bodyText.includes('"method":"initialize"')) {
              const id = `sess-${++initCount}`;
              return HttpClientResponse.fromWeb(
                request,
                new Response("{}", { status: 200, headers: { "mcp-session-id": id } }),
              );
            }
            if (bodyText.includes('"method":"notifications/initialized"')) {
              return HttpClientResponse.fromWeb(request, new Response("", { status: 202 }));
            }
            if (bodyText.includes('"method":"tools/call"')) {
              const seenSession = request.headers["mcp-session-id"];
              observedSessionHeaders.push(seenSession);
              const idx = ++callCount;
              if (idx === 1) {
                // First call on sess-1 blocks, then eventually returns 403 after sess-2 replaced it.
                yield* Deferred.succeed(firstCallEntered, undefined);
                yield* Deferred.await(releaseFirstCall);
                return HttpClientResponse.fromWeb(
                  request,
                  new Response(JSON.stringify({ error: "invalid_sender_thread" }), {
                    status: 403,
                    headers: { "content-type": "application/json" },
                  }),
                );
              }
              if (idx === 2) {
                // Second call triggers 404 on sess-1 so PeerMcpClient renews to sess-2.
                return HttpClientResponse.fromWeb(request, new Response("", { status: 404 }));
              }
              // Calls on sess-2 succeed.
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({ result: { content: [{ type: "text", text: '{"ok":true}' }] } }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }
            return yield* passthrough.execute(request);
          }),
        );

        const context = yield* Layer.build(
          layerLinkingEnvironment(
            descriptorOf("environment-a", "A"),
            undefined,
            undefined,
            undefined,
            Layer.succeed(HttpClient.HttpClient, interceptedHttp),
          ),
        );
        const links = Context.get(context, PeerLinks.PeerLinks);
        const client = Context.get(context, PeerMcpClient.PeerMcpClient);
        yield* linkTo(links, peer);

        const runProbe = client.call({
          environmentId: box.environmentId,
          tool: "probe",
          arguments: {},
          limits: { runtimeMode: "approval-required", interactionMode: "plan" },
          success: Schema.Struct({ ok: Schema.Boolean }),
        });

        const delayed = yield* runProbe.pipe(Effect.flip, Effect.forkScoped);
        yield* Deferred.await(firstCallEntered);

        // Second call sees 404 on sess-1, renews to sess-2, and succeeds.
        expect(yield* runProbe).toEqual({ ok: true });

        // Release delayed call on sess-1 (returns 403) — must NOT evict sess-2!
        yield* Deferred.succeed(releaseFirstCall, undefined);
        const delayedErr = yield* Fiber.join(delayed);
        expect(delayedErr.code).toBe("capability_denied");

        // Third call must still reuse sess-2 (no third initialize).
        expect(yield* runProbe).toEqual({ ok: true });
        expect(initCount).toBe(2);
        expect(observedSessionHeaders).toEqual(["sess-1", "sess-1", "sess-2", "sess-2"]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "PeerMcpClient surfaces exact 403 diagnostics at tools/call and persists them without collapsing to Labs off",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const box = descriptorOf("environment-box", "Box");
        const peer = yield* servePeer(
          box,
          McpHttpServer.toolkitRegistration(probeToolkit, probeHandlers),
        );
        const context = yield* Layer.build(
          layerLinkingEnvironment(descriptorOf("environment-a", "A")),
        );
        const links = Context.get(context, PeerLinks.PeerLinks);
        const client = Context.get(context, PeerMcpClient.PeerMcpClient);
        const sql = Context.get(context, SqlClient.SqlClient);
        const secrets = Context.get(context, ServerSecretStore.ServerSecretStore);

        // Mint a legacy peer-link session without peerEnvironmentId so initialize succeeds (200)
        // and tools/call with T3-Sender-Thread hits real HTTP 403 invalid_sender_thread.
        const legacySession = yield* peer.auth.issueMcpClientSession({
          access: "auto",
          label: `${PeerLinks.LINK_CLIENT_NAME_PREFIX}A`,
          peerLink: true,
          client: { label: `${PeerLinks.LINK_CLIENT_NAME_PREFIX}A`, deviceType: "unknown" },
        });
        const secretName = "peer-link-mcp-client-legacy-test";
        yield* secrets.set(secretName, new TextEncoder().encode(legacySession.token));
        const now = yield* DateTime.now;
        const expiresAt = DateTime.add(now, { days: 30 });
        yield* sql`
          INSERT INTO peer_environment_links (
            environment_id, secret_name, label, urls_json, access, linked_at, expires_at,
            last_reached_at, last_error, fenced
          ) VALUES (
            ${box.environmentId}, ${secretName}, ${box.label}, ${JSON.stringify([peer.url])},
            ${"auto"}, ${DateTime.formatIso(now)}, ${DateTime.formatIso(expiresAt)},
            ${DateTime.formatIso(now)}, NULL, 1
          )
        `;

        const failed = yield* client
          .call({
            environmentId: box.environmentId,
            tool: "probe",
            arguments: {},
            limits: { runtimeMode: "approval-required", interactionMode: "plan" },
            sender: {
              environmentId: EnvironmentId.make("environment-a"),
              threadId: ThreadId.make("thread:caller"),
              title: "Caller",
            },
            success: Schema.Struct({ ok: Schema.Boolean }),
          })
          .pipe(Effect.flip);
        expect(failed.code).toBe("capability_denied");
        expect(failed.message).toContain("predates verified machine identity");
        expect(failed.message).not.toContain("Settings → Labs");

        const stored = yield* links.get(box.environmentId);
        expect(Option.isSome(stored) ? stored.value.lastError : null).toBe(failed.message);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "peerLinks.test clears stale last_error on pass while peerLinks.list stays unauthenticated",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const box = descriptorOf("environment-box", "Box");
        const peer = yield* servePeer(
          box,
          McpHttpServer.toolkitRegistration(probeToolkit, probeHandlers),
        );
        const context = yield* Layer.build(
          layerLinkingEnvironment(descriptorOf("environment-a", "A")),
        );
        const links = Context.get(context, PeerLinks.PeerLinks);
        yield* linkTo(links, peer);

        // Seed a stale bogus error from before Slice 1.
        yield* links.recordOutcome(box.environmentId, {
          error: "The linked environment has linked environments turned off.",
        });

        const bearersBeforeList = (yield* Ref.get(peer.bearers)).length;
        const listedBefore = yield* links.list;
        expect(listedBefore[0]?.lastError).toContain("linked environments turned off");
        // Invariant: peerLinks.list never performs authenticated /mcp probes.
        expect((yield* Ref.get(peer.bearers)).length).toBe(bearersBeforeList);

        const tested = yield* links.test(box.environmentId);
        expect(tested.ok).toBe(true);
        expect(tested.kind).toBe("ok");
        expect((yield* Ref.get(peer.bearers)).length).toBeGreaterThan(bearersBeforeList);

        const after = yield* links.get(box.environmentId);
        expect(Option.isSome(after) ? after.value.lastError : "missing").toBeNull();
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "peerLinks.test detects a legacy unbound peer token via T3-Sender-Thread and persists legacy_unbound_link",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const box = descriptorOf("environment-box", "Box");
        const peer = yield* servePeer(
          box,
          McpHttpServer.toolkitRegistration(probeToolkit, probeHandlers),
        );
        const context = yield* Layer.build(
          layerLinkingEnvironment(descriptorOf("environment-a", "A")),
        );
        const links = Context.get(context, PeerLinks.PeerLinks);
        const sql = Context.get(context, SqlClient.SqlClient);
        const secrets = Context.get(context, ServerSecretStore.ServerSecretStore);

        // Mint a legacy peer-link session on the target WITHOUT peerEnvironmentId binding.
        const legacySession = yield* peer.auth.issueMcpClientSession({
          access: "auto",
          label: `${PeerLinks.LINK_CLIENT_NAME_PREFIX}A`,
          peerLink: true,
          client: { label: `${PeerLinks.LINK_CLIENT_NAME_PREFIX}A`, deviceType: "unknown" },
        });
        const secretName = "peer-link-legacy-unbound-test";
        yield* secrets.set(secretName, new TextEncoder().encode(legacySession.token));
        const now = yield* DateTime.now;
        const expiresAt = DateTime.add(now, { days: 30 });
        yield* sql`
          INSERT INTO peer_environment_links (
            environment_id, secret_name, label, urls_json, access, linked_at, expires_at,
            last_reached_at, last_error, fenced
          ) VALUES (
            ${box.environmentId}, ${secretName}, ${box.label}, ${JSON.stringify([peer.url])},
            ${"auto"}, ${DateTime.formatIso(now)}, ${DateTime.formatIso(expiresAt)},
            ${DateTime.formatIso(now)}, NULL, 1
          )
        `;

        const tested = yield* links.test(box.environmentId);
        expect(tested).toMatchObject({
          ok: false,
          kind: "legacy_unbound_link",
        });
        expect(tested.message).toContain("predates verified machine identity");
        expect(tested.message).not.toContain("Settings → Labs");

        const stored = yield* links.get(box.environmentId);
        expect(Option.isSome(stored) ? stored.value.lastError : null).toBe(tested.message);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "peerLinks.test reports revoked on revoked session and preserves last_error on unreachable",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const box = descriptorOf("environment-box", "Box");
        const peer = yield* servePeer(
          box,
          McpHttpServer.toolkitRegistration(probeToolkit, probeHandlers),
        );
        const context = yield* Layer.build(
          layerLinkingEnvironment(descriptorOf("environment-a", "A")),
        );
        const links = Context.get(context, PeerLinks.PeerLinks);
        yield* linkTo(links, peer);

        // Revoke on target -> revoked + persisted.
        const [session] = yield* peer.linkedSessions;
        yield* peer.auth.revokeSession(session!.sessionId);
        const revoked = yield* links.test(box.environmentId);
        expect(revoked).toMatchObject({ ok: false, kind: "revoked" });
        const storedAfterRevoke = yield* links.get(box.environmentId);
        expect(Option.isSome(storedAfterRevoke) ? storedAfterRevoke.value.lastError : null).toBe(
          revoked.message,
        );

        // Put the peer to sleep and clear last_error -> unreachable, must NOT persist last_error.
        yield* links.recordOutcome(box.environmentId, { error: null });
        yield* Ref.set(peer.asleep, true);
        const pending = yield* links.test(box.environmentId).pipe(Effect.forkScoped);
        yield* Queue.take(peer.unanswered);
        yield* TestClock.adjust(Duration.seconds(3));
        const unreachable = yield* Fiber.join(pending);
        expect(unreachable).toMatchObject({ ok: false, kind: "unreachable" });
        const storedAfterUnreachable = yield* links.get(box.environmentId);
        expect(
          Option.isSome(storedAfterUnreachable)
            ? storedAfterUnreachable.value.lastError
            : "missing",
        ).toBeNull();
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("peerLinks.test fails with unknown_link when environment is not linked", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const failed = yield* links.test(EnvironmentId.make("environment-missing")).pipe(Effect.flip);
      expect(failed.reason).toBe("unknown_link");
    }),
  ),
);

it.effect("peerLinks.test refuses when linked environments are disabled by managed policy", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(
        layerLinkingEnvironment(
          descriptorOf("environment-a", "A"),
          undefined,
          undefined,
          ServerSettings.layerTest(undefined, {
            organization: "Acme Corp",
            lockedSettings: [],
            limits: { linkedEnvironments: false },
          }),
        ),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const failed = yield* links.test(EnvironmentId.make("environment-box")).pipe(Effect.flip);
      expect(failed.reason).toBe("disabled");
    }),
  ),
);

it("guards peerLinks.test behind AuthAccessWriteScope", () => {
  expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.peerLinksTest]).toBe(AuthAccessWriteScope);
  expect(requiredScopeForRpcMethod(WS_METHODS.peerLinksTest)).toBe(AuthAccessWriteScope);
  expect(requiredScopeForRpcMethod(WS_METHODS.peerLinksList)).toBe(AuthAccessReadScope);
});

it.effect("PeerMcpClient treats HTTP 408 as transient timeout without persisting last_error", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const box = descriptorOf("environment-box", "Box");
      const peer = yield* servePeer(
        box,
        McpHttpServer.toolkitRegistration(probeToolkit, probeHandlers),
      );
      const passthrough = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
      let stage: "initialize" | "notifications" | "tools_call" = "initialize";

      const interceptedHttp = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (!request.url.endsWith("/mcp")) {
            return yield* passthrough.execute(request);
          }
          const bodyText =
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
          if (stage === "initialize" && bodyText.includes('"method":"initialize"')) {
            return HttpClientResponse.fromWeb(request, new Response("", { status: 408 }));
          }
          if (bodyText.includes('"method":"initialize"')) {
            return HttpClientResponse.fromWeb(
              request,
              new Response("{}", { status: 200, headers: { "mcp-session-id": "sess-408" } }),
            );
          }
          if (
            stage === "notifications" &&
            bodyText.includes('"method":"notifications/initialized"')
          ) {
            return HttpClientResponse.fromWeb(request, new Response("", { status: 408 }));
          }
          if (bodyText.includes('"method":"notifications/initialized"')) {
            return HttpClientResponse.fromWeb(request, new Response("", { status: 202 }));
          }
          if (stage === "tools_call" && bodyText.includes('"method":"tools/call"')) {
            return HttpClientResponse.fromWeb(request, new Response("", { status: 408 }));
          }
          return yield* passthrough.execute(request);
        }),
      );

      const context = yield* Layer.build(
        layerLinkingEnvironment(
          descriptorOf("environment-a", "A"),
          undefined,
          undefined,
          undefined,
          Layer.succeed(HttpClient.HttpClient, interceptedHttp),
        ),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      yield* linkTo(links, peer);

      const runProbe = client.call({
        environmentId: box.environmentId,
        tool: "probe",
        arguments: {},
        limits: { runtimeMode: "approval-required", interactionMode: "plan" },
        success: Schema.Struct({ ok: Schema.Boolean }),
      });

      for (const nextStage of ["initialize", "notifications", "tools_call"] as const) {
        stage = nextStage;
        const err = yield* runProbe.pipe(Effect.flip);
        expect(err.code, nextStage).toBe("orchestration_error");
        const stored = yield* links.get(box.environmentId);
        expect(Option.isSome(stored) ? stored.value.lastError : "missing", nextStage).toBeNull();
      }
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
