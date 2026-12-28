import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { CLIENT_GUARDED_RPC_SCOPES } from "@t3tools/contracts/clientRpcPermissions";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ArtifactLiveDataMode } from "@t3tools/contracts/settings";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as AssetSigner from "../assets/AssetSigner.ts";
import { RPC_REQUIRED_SCOPES } from "../auth/RpcAuthorization.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { base64UrlEncode } from "../auth/utils.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { layerProjectHubArtifactPreviewRoute } from "../http.ts";
import {
  ARTIFACT_STUDIO_CSP,
  clearArtifactBrowserPreviewTicketsForTests,
  createArtifactBrowserPreviewUrl,
  handleProjectHubArtifactPreviewRequest,
  PLAIN_ARTIFACT_PREVIEW_OUTER_CSP,
  PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX,
  PROJECT_HUB_ARTIFACT_PREVIEW_TTL_MS,
  STUDIO_ARTIFACT_PREVIEW_OUTER_CSP,
} from "./ProjectArtifactBrowserPreview.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";

const ENV_ID = EnvironmentId.make("env-artifact-preview");
const PROJECT_ID = ProjectId.make("proj-artifact-preview");
const OTHER_PROJECT_ID = ProjectId.make("proj-other-preview");

const SAMPLE_HTML_V1 = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Dashboard v1</title></head>
<body><h1>Metrics v1</h1><script>window.__rendered = "v1";</script></body>
</html>`;

const SAMPLE_HTML_V2 = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Dashboard v2</title></head>
<body><h1>Metrics v2</h1><script>window.__rendered = "v2";</script></body>
</html>`;

const STUDIO_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="t3-studio-sources" content="metrics-data">
  <title>Studio Dashboard</title>
</head>
<body>
  <div id="app"></div>
  <script>
    window.__T3_ARTIFACT_STUDIO__.onData(function (data) {
      document.getElementById("app").textContent = JSON.stringify(data);
    });
  </script>
</body>
</html>`;

function decodeHtmlEntities(value: string): string {
  return value
    .replaceAll("&#39;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&");
}

function extractStudioIframeFromViewer(viewerHtml: string): {
  readonly sandbox: string;
  readonly srcdoc: string;
} {
  const match =
    /<iframe\s+sandbox="([^"]+)"\s+referrerpolicy="no-referrer"\s+title="[^"]*"\s+srcdoc="([^"]*)"\s*><\/iframe>/.exec(
      viewerHtml,
    );
  expect(match).not.toBeNull();
  return {
    sandbox: decodeHtmlEntities(match![1]!),
    srcdoc: decodeHtmlEntities(match![2]!),
  };
}

function extractPlainViewerFromHtml(viewerHtml: string): {
  readonly sandbox: string;
  readonly html: string;
} {
  const iframeMatch =
    /<iframe\s+id="t3-artifact-frame"\s+sandbox="([^"]+)"\s+referrerpolicy="no-referrer"\s+title="[^"]*"\s+src="data:text\/html;charset=utf-8,([^"]+)"\s*><\/iframe>/.exec(
      viewerHtml,
    );
  expect(iframeMatch).not.toBeNull();
  return {
    sandbox: decodeHtmlEntities(iframeMatch![1]!),
    html: decodeURIComponent(iframeMatch![2]!),
  };
}

const makeTestLayer = (
  rootDir: string,
  options?: { readonly artifactLiveData?: ArtifactLiveDataMode },
) => {
  const settingsLayer = ServerSettingsService.layerTest({
    artifactLiveData: options?.artifactLiveData ?? "on",
    artifactLiveDataEnabled: (options?.artifactLiveData ?? "on") === "on",
  });
  const envIdentityLayer = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(ENV_ID),
  });
  return Layer.mergeAll(
    ProjectHubLayer.layerTest(rootDir).pipe(Layer.provideMerge(settingsLayer)),
    AssetSigner.layer.pipe(Layer.provide(ServerSecretStore.layer)),
    SessionStore.layer.pipe(
      Layer.provide(SqlitePersistence.layerMemory),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(envIdentityLayer),
    ),
    settingsLayer,
    envIdentityLayer,
  ).pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(ServerConfig.layerTest(rootDir, { prefix: "t3-artifact-preview-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

const withTestContext = <A, E>(
  run: (deps: {
    readonly projectHub: ProjectHubService.ProjectHubService["Service"];
    readonly configService: ProjectHubConfigService.ProjectHubConfigService["Service"];
    readonly db: ProjectHubDb.ProjectHubDb["Service"];
    readonly signer: AssetSigner.AssetSigner["Service"];
    readonly sessions: SessionStore.SessionStore["Service"];
    readonly sessionId: AuthSessionId;
    readonly rootDir: string;
  }) => Effect.Effect<
    A,
    E,
    | ProjectHubService.ProjectHubService
    | ProjectHubConfigService.ProjectHubConfigService
    | ProjectHubDb.ProjectHubDb
    | AssetSigner.AssetSigner
    | SessionStore.SessionStore
    | AuthSessions.AuthSessionRepository
    | ServerSettingsService
    | ServerEnvironment.ServerEnvironmentIdentity
    | ServerConfig.ServerConfig
  >,
  options?: { readonly artifactLiveData?: ArtifactLiveDataMode },
) =>
  Effect.scoped(
    Effect.gen(function* () {
      clearArtifactBrowserPreviewTicketsForTests();
      const fs = yield* FileSystem.FileSystem;
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-artifact-preview-hub-" });
      const layer = makeTestLayer(rootDir, options);
      return yield* Effect.gen(function* () {
        const projectHub = yield* ProjectHubService.ProjectHubService;
        const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
        const db = yield* ProjectHubDb.ProjectHubDb;
        const signer = yield* AssetSigner.AssetSigner;
        const sessions = yield* SessionStore.SessionStore;
        const issued = yield* sessions.issue({
          subject: "preview-tester",
          ttl: Duration.hours(1),
        });
        yield* projectHub.enable({ projectId: PROJECT_ID, goal: "Preview security test" });
        yield* projectHub.enable({ projectId: OTHER_PROJECT_ID });
        return yield* run({
          projectHub,
          configService,
          db,
          signer,
          sessions,
          sessionId: issued.sessionId,
          rootDir,
        });
      }).pipe(Effect.provide(layer));
    }),
  ).pipe(Effect.provide(NodeServices.layer));

const dispatchPreviewRequest = (path: string, method: "GET" | "HEAD" = "GET") =>
  handleProjectHubArtifactPreviewRequest().pipe(
    Effect.provideService(
      HttpServerRequest.HttpServerRequest,
      HttpServerRequest.fromWeb(new Request(`http://localhost:3773${path}`, { method })),
    ),
    Effect.map(HttpServerResponse.toWeb),
  );

describe("ProjectArtifactBrowserPreview", () => {
  it("guards the browser preview RPC with orchestration:read on server and client", () => {
    expect(RPC_REQUIRED_SCOPES[WS_METHODS.projectHubArtifactBrowserPreviewUrl]).toBe(
      AuthOrchestrationReadScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectHubArtifactBrowserPreviewUrl]).toBe(
      AuthOrchestrationReadScope,
    );
  });

  it.effect(
    "mints a single-use ticket, wraps plain HTML in a credential-free sandboxed viewer, and rejects replay",
    () =>
      withTestContext(({ projectHub, sessionId }) =>
        Effect.gen(function* () {
          const published = yield* projectHub.publishArtifact({
            projectId: PROJECT_ID,
            slug: "metrics-dashboard",
            title: 'Metrics "Dashboard" <v1>',
            kind: "html",
            content: SAMPLE_HTML_V1,
          });

          const minted = yield* createArtifactBrowserPreviewUrl(
            {
              projectId: PROJECT_ID,
              artifactId: published.artifact.id,
            },
            sessionId,
          );

          expect(minted.path.startsWith(`${PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX}/`)).toBe(
            true,
          );
          expect(Date.parse(minted.expiresAt)).toBeGreaterThan(0);

          const response = yield* dispatchPreviewRequest(minted.path);
          expect(response.status).toBe(200);
          expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
          expect(response.headers.get("content-security-policy")).toBe(
            PLAIN_ARTIFACT_PREVIEW_OUTER_CSP,
          );
          expect(response.headers.get("connection-allowlist")).toBeNull();
          expect(response.headers.get("x-content-type-options")).toBe("nosniff");
          expect(response.headers.get("referrer-policy")).toBe("no-referrer");
          expect(response.headers.get("cache-control")).toBe("private, no-store");

          const viewerHtml = yield* Effect.promise(() => response.text());
          expect(viewerHtml).not.toContain("nonce=");
          expect(viewerHtml).toContain(
            `history.replaceState(null,"","${PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX}")`,
          );
          expect(viewerHtml).toContain("<title>Metrics &quot;Dashboard&quot; &lt;v1&gt;</title>");
          const plain = extractPlainViewerFromHtml(viewerHtml);
          // Outer viewer must never create a same-origin Blob URL.
          expect(viewerHtml).not.toContain("createObjectURL");
          expect(plain.sandbox).toBe("allow-scripts allow-forms allow-popups allow-downloads");
          expect(plain.sandbox).not.toContain("allow-same-origin");
          expect(plain.html).toBe(SAMPLE_HTML_V1);
          expect(plain.html).not.toContain("__T3_ARTIFACT_STUDIO__");

          // Single-use ticket: second redemption must fail closed with 403.
          const replayResponse = yield* dispatchPreviewRequest(minted.path);
          expect(replayResponse.status).toBe(403);

          // HEAD on a fresh ticket returns 405 without consuming the ticket; GET then succeeds once.
          const mintedForHead = yield* createArtifactBrowserPreviewUrl(
            {
              projectId: PROJECT_ID,
              artifactId: published.artifact.id,
            },
            sessionId,
          );
          const headResponse = yield* dispatchPreviewRequest(mintedForHead.path, "HEAD");
          expect(headResponse.status).toBe(405);
          expect(headResponse.headers.get("allow")).toBe("GET");
          expect(headResponse.headers.get("cache-control")).toBe("private, no-store");

          const getAfterHead = yield* dispatchPreviewRequest(mintedForHead.path);
          expect(getAfterHead.status).toBe(200);
          expect(
            extractPlainViewerFromHtml(yield* Effect.promise(() => getAfterHead.text())).html,
          ).toBe(SAMPLE_HTML_V1);

          const secondGetAfterHead = yield* dispatchPreviewRequest(mintedForHead.path);
          expect(secondGetAfterHead.status).toBe(403);
        }),
      ),
  );

  it.live(
    "serves the HTTP route through layerProjectHubArtifactPreviewRoute and rejects HEAD without consuming the ticket",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          clearArtifactBrowserPreviewTicketsForTests();
          const fs = yield* FileSystem.FileSystem;
          const rootDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-artifact-preview-route-",
          });
          const context = yield* Layer.build(makeTestLayer(rootDir));
          const sharedLayer = Layer.succeedContext(context);
          const minted = yield* Effect.gen(function* () {
            const projectHub = yield* ProjectHubService.ProjectHubService;
            const sessions = yield* SessionStore.SessionStore;
            const issued = yield* sessions.issue({ subject: "route-test", ttl: Duration.hours(1) });
            yield* projectHub.enable({ projectId: PROJECT_ID });
            const published = yield* projectHub.publishArtifact({
              projectId: PROJECT_ID,
              slug: "route-check",
              title: "Route Check",
              kind: "html",
              content: SAMPLE_HTML_V1,
            });
            return yield* createArtifactBrowserPreviewUrl(
              {
                projectId: PROJECT_ID,
                artifactId: published.artifact.id,
              },
              issued.sessionId,
            );
          }).pipe(Effect.provide(sharedLayer));

          const routeLayer = Layer.merge(layerProjectHubArtifactPreviewRoute, sharedLayer);
          const { handler, dispose } = HttpRouter.toWebHandler(routeLayer, { disableLogger: true });
          yield* Effect.addFinalizer(() => Effect.promise(() => dispose()));

          const headRes = yield* Effect.promise(() =>
            handler(new Request(`http://localhost:3773${minted.path}`, { method: "HEAD" })),
          );
          expect(headRes.status).toBe(405);
          expect(headRes.headers.get("allow")).toBe("GET");
          expect(headRes.headers.get("cache-control")).toBe("private, no-store");

          const response = yield* Effect.promise(() =>
            handler(new Request(`http://localhost:3773${minted.path}`)),
          );
          expect(response.status).toBe(200);
          expect(response.headers.get("content-security-policy")).toBe(
            PLAIN_ARTIFACT_PREVIEW_OUTER_CSP,
          );
          expect(response.headers.get("cache-control")).toBe("private, no-store");
          const plain = extractPlainViewerFromHtml(yield* Effect.promise(() => response.text()));
          expect(plain.html).toBe(SAMPLE_HTML_V1);

          const replayRes = yield* Effect.promise(() =>
            handler(new Request(`http://localhost:3773${minted.path}`)),
          );
          expect(replayRes.status).toBe(403);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "P1-1: blocks fresh minting and already-minted previews when Hub is disabled or handed off",
    () =>
      withTestContext(({ projectHub, configService, db, sessionId }) =>
        Effect.gen(function* () {
          const published = yield* projectHub.publishArtifact({
            projectId: PROJECT_ID,
            slug: "guarded-html",
            title: "Guarded HTML",
            kind: "html",
            content: SAMPLE_HTML_V1,
          });

          // 1. Disable Hub after minting -> already-minted ticket fails closed, fresh mint fails.
          const mintedBeforeDisable = yield* createArtifactBrowserPreviewUrl(
            { projectId: PROJECT_ID, artifactId: published.artifact.id },
            sessionId,
          );
          yield* projectHub.disable({ projectId: PROJECT_ID });

          const disabledRedeemRes = yield* dispatchPreviewRequest(mintedBeforeDisable.path);
          expect(disabledRedeemRes.status).toBe(404);

          const disabledMintExit = yield* Effect.exit(
            createArtifactBrowserPreviewUrl(
              { projectId: PROJECT_ID, artifactId: published.artifact.id },
              sessionId,
            ),
          );
          expect(Exit.isFailure(disabledMintExit)).toBe(true);
          if (Exit.isFailure(disabledMintExit)) {
            expect(String(disabledMintExit.cause)).toContain("ProjectHubNotEnabledError");
          }

          // Re-enable Hub, then hand off -> already-minted ticket fails closed, fresh mint fails.
          yield* projectHub.enable({ projectId: PROJECT_ID });
          const mintedBeforeHandoff = yield* createArtifactBrowserPreviewUrl(
            { projectId: PROJECT_ID, artifactId: published.artifact.id },
            sessionId,
          );
          yield* configService.markHandedOff({
            projectId: PROJECT_ID,
            movedTo: "remote-vps",
          });

          const handoffRedeemRes = yield* dispatchPreviewRequest(mintedBeforeHandoff.path);
          expect(handoffRedeemRes.status).toBe(404);

          const handoffMintExit = yield* Effect.exit(
            createArtifactBrowserPreviewUrl(
              { projectId: PROJECT_ID, artifactId: published.artifact.id },
              sessionId,
            ),
          );
          expect(Exit.isFailure(handoffMintExit)).toBe(true);
          if (Exit.isFailure(handoffMintExit)) {
            expect(String(handoffMintExit.cause)).toContain("ProjectHubNotEnabledError");
          }

          // Even if DB row were forced enabled=1 alongside a handoff tombstone, fail closed.
          yield* db.sql`UPDATE hub_projects SET enabled = 1 WHERE project_id = ${PROJECT_ID}`;
          const tombstoneWhileEnabledExit = yield* Effect.exit(
            createArtifactBrowserPreviewUrl(
              { projectId: PROJECT_ID, artifactId: published.artifact.id },
              sessionId,
            ),
          );
          expect(Exit.isFailure(tombstoneWhileEnabledExit)).toBe(true);
        }),
      ),
  );

  it.effect(
    "P1-2: rejects already-minted previews when issuing session is revoked, expired, or lacks orchestration:read",
    () =>
      withTestContext(({ projectHub, sessions, sessionId }) =>
        Effect.gen(function* () {
          const published = yield* projectHub.publishArtifact({
            projectId: PROJECT_ID,
            slug: "session-guarded-html",
            title: "Session Guarded HTML",
            kind: "html",
            content: SAMPLE_HTML_V1,
          });

          // 1. Revoke issuing session after minting -> redemption returns 403.
          const mintedBeforeRevoke = yield* createArtifactBrowserPreviewUrl(
            { projectId: PROJECT_ID, artifactId: published.artifact.id },
            sessionId,
          );
          yield* sessions.revoke(sessionId);
          const revokedRes = yield* dispatchPreviewRequest(mintedBeforeRevoke.path);
          expect(revokedRes.status).toBe(403);

          // Fresh mint with revoked session also fails.
          const revokedMintExit = yield* Effect.exit(
            createArtifactBrowserPreviewUrl(
              { projectId: PROJECT_ID, artifactId: published.artifact.id },
              sessionId,
            ),
          );
          expect(Exit.isFailure(revokedMintExit)).toBe(true);

          // 2. Session without orchestration:read scope fails at mint time.
          const unscoped = yield* sessions.issue({
            subject: "no-read-scope",
            scopes: ["settings:write"],
            ttl: Duration.hours(1),
          });
          const unscopedMintExit = yield* Effect.exit(
            createArtifactBrowserPreviewUrl(
              { projectId: PROJECT_ID, artifactId: published.artifact.id },
              unscoped.sessionId,
            ),
          );
          expect(Exit.isFailure(unscopedMintExit)).toBe(true);

          // 3. Session expires before ticket expires -> redemption returns 403.
          const shortLived = yield* sessions.issue({
            subject: "short-lived",
            ttl: Duration.seconds(30),
          });
          const mintedShort = yield* createArtifactBrowserPreviewUrl(
            { projectId: PROJECT_ID, artifactId: published.artifact.id },
            shortLived.sessionId,
          );
          yield* TestClock.adjust("31 seconds");
          const expiredSessionRes = yield* dispatchPreviewRequest(mintedShort.path);
          expect(expiredSessionRes.status).toBe(403);
        }),
      ),
  );

  it.effect(
    "P1-3: injects egress-blocking CSP and script-safe read-only Studio runtime with bounded snapshot when live data is enabled",
    () =>
      withTestContext(
        ({ projectHub, sessionId }) =>
          Effect.gen(function* () {
            yield* projectHub.createTask({
              projectId: PROJECT_ID,
              title: "Verify </script><script>window.__xss=1</script> escaping",
              description: "Contains\u2028line\u2029separators & <tags>",
            });
            yield* projectHub.publishArtifact({
              projectId: PROJECT_ID,
              slug: "metrics-data",
              title: "Metrics JSON",
              kind: "json",
              content: JSON.stringify({
                banner: "</script><script>alert(1)</script>",
                passRate: 99.4,
              }),
            });
            const studioArtifact = yield* projectHub.publishArtifact({
              projectId: PROJECT_ID,
              slug: "studio-dash",
              title: "Studio Dashboard",
              kind: "html",
              content: STUDIO_HTML,
            });

            const minted = yield* createArtifactBrowserPreviewUrl(
              { projectId: PROJECT_ID, artifactId: studioArtifact.artifact.id },
              sessionId,
            );
            const response = yield* dispatchPreviewRequest(minted.path);
            expect(response.status).toBe(200);
            expect(response.headers.get("content-security-policy")).toBe(
              STUDIO_ARTIFACT_PREVIEW_OUTER_CSP,
            );
            expect(response.headers.get("connection-allowlist")).toBe("()");

            const viewerHtml = yield* Effect.promise(() => response.text());
            expect(viewerHtml).not.toContain("nonce=");
            const iframe = extractStudioIframeFromViewer(viewerHtml);
            expect(iframe.sandbox).toBe("allow-scripts");
            expect(iframe.srcdoc.startsWith("<!DOCTYPE html><html><head>")).toBe(true);
            expect(iframe.srcdoc).toContain(
              `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_STUDIO_CSP}">`,
            );
            expect(iframe.srcdoc).toContain("__T3_ARTIFACT_STUDIO__");
            expect(iframe.srcdoc).toContain("readOnly:true");
            expect(iframe.srcdoc).toContain("99.4");
            // Script breakout characters must be escaped inside the embedded payload.
            expect(iframe.srcdoc).not.toContain("</script><script>window.__xss=1</script>");
            expect(iframe.srcdoc).not.toContain("</script><script>alert(1)</script>");
            expect(iframe.srcdoc).toContain("\\u003c/script\\u003e");
            expect(iframe.srcdoc).not.toContain("\u2028");
            expect(iframe.srcdoc).not.toContain("\u2029");
          }),
        { artifactLiveData: "on" },
      ),
  );

  it.effect.each(["off", "auto"] as const)(
    "supplies a non-crashing data-free read-only Studio shim with zero leaked Board/JSON data when live data mode is %s",
    (mode) =>
      withTestContext(
        ({ projectHub, sessionId }) =>
          Effect.gen(function* () {
            yield* projectHub.createTask({
              projectId: PROJECT_ID,
              title: "SECRET_BOARD_TASK_TITLE",
            });
            yield* projectHub.publishArtifact({
              projectId: PROJECT_ID,
              slug: "metrics-data",
              title: "Metrics JSON",
              kind: "json",
              content: JSON.stringify({ secretToken: "SECRET_JSON_DATASET_VALUE" }),
            });
            const studioArtifact = yield* projectHub.publishArtifact({
              projectId: PROJECT_ID,
              slug: `studio-dash-${mode}`,
              title: `Studio Dashboard ${mode}`,
              kind: "html",
              content: STUDIO_HTML,
            });

            const minted = yield* createArtifactBrowserPreviewUrl(
              { projectId: PROJECT_ID, artifactId: studioArtifact.artifact.id },
              sessionId,
            );
            const response = yield* dispatchPreviewRequest(minted.path);
            expect(response.status).toBe(200);
            expect(response.headers.get("content-security-policy")).toBe(
              STUDIO_ARTIFACT_PREVIEW_OUTER_CSP,
            );
            expect(response.headers.get("connection-allowlist")).toBe("()");

            const iframe = extractStudioIframeFromViewer(
              yield* Effect.promise(() => response.text()),
            );
            expect(iframe.sandbox).toBe("allow-scripts");
            expect(iframe.srcdoc).toContain(
              `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_STUDIO_CSP}">`,
            );
            expect(iframe.srcdoc).toContain("var D=null;");
            expect(iframe.srcdoc).toContain("__T3_ARTIFACT_STUDIO__");
            expect(iframe.srcdoc).not.toContain("SECRET_BOARD_TASK_TITLE");
            expect(iframe.srcdoc).not.toContain("SECRET_JSON_DATASET_VALUE");
          }),
        { artifactLiveData: mode },
      ),
  );

  it.effect("pins the minted URL to the requested artifact version", () =>
    withTestContext(({ projectHub, sessionId }) =>
      Effect.gen(function* () {
        const v1 = yield* projectHub.publishArtifact({
          projectId: PROJECT_ID,
          slug: "versioned-html",
          title: "Versioned HTML",
          kind: "html",
          content: SAMPLE_HTML_V1,
        });
        yield* projectHub.publishArtifact({
          projectId: PROJECT_ID,
          slug: "versioned-html",
          title: "Versioned HTML",
          kind: "html",
          content: SAMPLE_HTML_V2,
        });

        const mintedV1 = yield* createArtifactBrowserPreviewUrl(
          {
            projectId: PROJECT_ID,
            artifactId: v1.artifact.id,
            version: 1,
          },
          sessionId,
        );
        const responseV1 = yield* dispatchPreviewRequest(mintedV1.path);
        expect(responseV1.status).toBe(200);
        expect(
          extractPlainViewerFromHtml(yield* Effect.promise(() => responseV1.text())).html,
        ).toBe(SAMPLE_HTML_V1);

        const mintedLatest = yield* createArtifactBrowserPreviewUrl(
          {
            projectId: PROJECT_ID,
            artifactId: v1.artifact.id,
          },
          sessionId,
        );
        const responseLatest = yield* dispatchPreviewRequest(mintedLatest.path);
        expect(responseLatest.status).toBe(200);
        expect(
          extractPlainViewerFromHtml(yield* Effect.promise(() => responseLatest.text())).html,
        ).toBe(SAMPLE_HTML_V2);
      }),
    ),
  );

  it.effect("rejects non-HTML artifacts, missing artifacts, and wrong projectId at mint time", () =>
    withTestContext(({ projectHub, sessionId }) =>
      Effect.gen(function* () {
        const markdown = yield* projectHub.publishArtifact({
          projectId: PROJECT_ID,
          slug: "arch-doc",
          title: "Architecture",
          kind: "markdown",
          content: "# Spec",
        });
        const html = yield* projectHub.publishArtifact({
          projectId: PROJECT_ID,
          slug: "real-html",
          title: "Real HTML",
          kind: "html",
          content: SAMPLE_HTML_V1,
        });

        const nonHtmlExit = yield* Effect.exit(
          createArtifactBrowserPreviewUrl(
            {
              projectId: PROJECT_ID,
              artifactId: markdown.artifact.id,
            },
            sessionId,
          ),
        );
        expect(Exit.isFailure(nonHtmlExit)).toBe(true);
        if (Exit.isFailure(nonHtmlExit)) {
          expect(String(nonHtmlExit.cause)).toContain("ProjectHubValidationError");
        }

        const wrongProjectExit = yield* Effect.exit(
          createArtifactBrowserPreviewUrl(
            {
              projectId: OTHER_PROJECT_ID,
              artifactId: html.artifact.id,
            },
            sessionId,
          ),
        );
        expect(Exit.isFailure(wrongProjectExit)).toBe(true);
        if (Exit.isFailure(wrongProjectExit)) {
          expect(String(wrongProjectExit.cause)).toContain("ProjectHubNotFoundError");
        }

        const missingExit = yield* Effect.exit(
          createArtifactBrowserPreviewUrl(
            {
              projectId: PROJECT_ID,
              artifactId: "does-not-exist",
            },
            sessionId,
          ),
        );
        expect(Exit.isFailure(missingExit)).toBe(true);
        if (Exit.isFailure(missingExit)) {
          expect(String(missingExit.cause)).toContain("ProjectHubNotFoundError");
        }
      }),
    ),
  );

  it.effect(
    "rejects tampered, malformed, expired, and cross-domain tokens with 403 without leaking tokens",
    () =>
      withTestContext(({ projectHub, signer, sessionId }) =>
        Effect.gen(function* () {
          const published = yield* projectHub.publishArtifact({
            projectId: PROJECT_ID,
            slug: "security-check",
            title: "Security Check",
            kind: "html",
            content: SAMPLE_HTML_V1,
          });
          const minted = yield* createArtifactBrowserPreviewUrl(
            {
              projectId: PROJECT_ID,
              artifactId: published.artifact.id,
            },
            sessionId,
          );
          const rawToken = minted.path.slice(
            `${PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX}/`.length,
          );
          const [encodedPayload, signature] = rawToken.split(".");
          expect(encodedPayload).toBeTruthy();
          expect(signature).toBeTruthy();

          const tamperedSig = `${signature!.startsWith("a") ? "b" : "a"}${signature!.slice(1)}`;
          const tamperedRes = yield* dispatchPreviewRequest(
            `${PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX}/${encodedPayload}.${tamperedSig}`,
          );
          expect(tamperedRes.status).toBe(403);
          expect(tamperedRes.headers.get("cache-control")).toBe("private, no-store");
          expect(tamperedRes.headers.get("x-content-type-options")).toBe("nosniff");
          expect(tamperedRes.headers.get("referrer-policy")).toBe("no-referrer");
          const tamperedText = yield* Effect.promise(() => tamperedRes.text());
          expect(tamperedText).not.toContain(encodedPayload!);
          expect(tamperedText).not.toContain(tamperedSig);

          const malformedRes = yield* dispatchPreviewRequest(
            `${PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX}/not-a-valid-token`,
          );
          expect(malformedRes.status).toBe(403);

          const crossDomainPayload = base64UrlEncode(
            JSON.stringify({
              version: 1,
              kind: "attachment-upload",
              attachmentId: "att-1",
              name: "test.png",
              mimeType: "image/png",
              sizeBytes: 10,
              expiresAt: 60_000,
            }),
          );
          const crossDomainSig = yield* signer.sign(crossDomainPayload);
          const crossDomainRes = yield* dispatchPreviewRequest(
            `${PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX}/${crossDomainPayload}.${crossDomainSig}`,
          );
          expect(crossDomainRes.status).toBe(403);

          yield* TestClock.adjust(`${PROJECT_HUB_ARTIFACT_PREVIEW_TTL_MS + 1_000} millis`);
          const expiredRes = yield* dispatchPreviewRequest(minted.path);
          expect(expiredRes.status).toBe(403);
        }),
      ),
  );

  it.effect("returns 404 when a previously signed artifact is deleted or no longer HTML", () =>
    withTestContext(({ projectHub, db, sessionId }) =>
      Effect.gen(function* () {
        const published = yield* projectHub.publishArtifact({
          projectId: PROJECT_ID,
          slug: "ephemeral-html",
          title: "Ephemeral HTML",
          kind: "html",
          content: SAMPLE_HTML_V1,
        });
        const minted1 = yield* createArtifactBrowserPreviewUrl(
          {
            projectId: PROJECT_ID,
            artifactId: published.artifact.id,
          },
          sessionId,
        );
        const minted2 = yield* createArtifactBrowserPreviewUrl(
          {
            projectId: PROJECT_ID,
            artifactId: published.artifact.id,
          },
          sessionId,
        );

        yield* db.sql`UPDATE hub_artifacts SET kind = 'markdown' WHERE id = ${published.artifact.id}`;
        const nonHtmlRes = yield* dispatchPreviewRequest(minted1.path);
        expect(nonHtmlRes.status).toBe(404);

        yield* db.sql`DELETE FROM hub_artifacts WHERE id = ${published.artifact.id}`;
        const deletedRes = yield* dispatchPreviewRequest(minted2.path);
        expect(deletedRes.status).toBe(404);
      }),
    ),
  );
});
