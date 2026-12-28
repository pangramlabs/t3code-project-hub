import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import type {
  ProjectArtifactContent,
  ProjectHubArtifactBrowserPreviewUrlInput,
  ProjectHubArtifactBrowserPreviewUrlResult,
  ProjectHubConfig,
} from "@t3tools/contracts/projectHub";
import { artifactLiveDataMode } from "@t3tools/contracts/settings";
import {
  ARTIFACT_STUDIO_CSP,
  MAX_STUDIO_JSON_ARTIFACT_BYTES,
  MAX_STUDIO_JSON_SOURCES,
  MAX_STUDIO_TOTAL_JSON_BYTES,
  PLAIN_ARTIFACT_PREVIEW_OUTER_CSP,
  PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX,
  STUDIO_ARTIFACT_PREVIEW_OUTER_CSP,
  artifactStudioJsonCacheKey,
  buildArtifactBrowserPreviewViewerHtml,
  buildArtifactStudioPayload,
  buildStandaloneArtifactStudioSrcDoc,
  createCumulativeBudgetExcludedStudioJsonEntry,
  createOverBudgetStudioJsonEntry,
  isArtifactStudioHtml,
  parseBoundedStudioJsonContent,
  parseDeclaredStudioJsonSources,
  selectStudioJsonArtifacts,
  type ArtifactStudioCachedJsonEntry,
  type ArtifactStudioDataPayload,
} from "@t3tools/shared/artifactStudio";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as AssetSigner from "../assets/AssetSigner.ts";
import { REUSABLE_DEV_SESSION_PREFIX, resolveReusableDevAuth } from "../auth/ReusableDevAuth.ts";
import { base64UrlDecodeUtf8, base64UrlEncode } from "../auth/utils.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import { requestUrl } from "../requestUrl.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  ProjectHubNotEnabledError,
  ProjectHubStorageError,
  ProjectHubValidationError,
} from "./ProjectHubErrors.ts";
import * as ProjectHubService from "./ProjectHubService.ts";

export {
  PLAIN_ARTIFACT_PREVIEW_OUTER_CSP,
  PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX,
  STUDIO_ARTIFACT_PREVIEW_OUTER_CSP,
};
export const PROJECT_HUB_ARTIFACT_PREVIEW_TTL_MS = 5 * 60 * 1000;

const MAX_ACTIVE_PREVIEW_TICKETS = 4_096;

const ArtifactBrowserPreviewClaims = Schema.Struct({
  v: Schema.Literal(1),
  kind: Schema.Literal("project-hub-artifact-preview"),
  jti: TrimmedNonEmptyString,
  sessionId: AuthSessionId,
  projectId: ProjectId,
  artifactId: TrimmedNonEmptyString,
  version: PositiveInt,
  exp: Schema.Finite,
});
type ArtifactBrowserPreviewClaims = typeof ArtifactBrowserPreviewClaims.Type;

const encodeClaims = Schema.encodeSync(Schema.fromJsonString(ArtifactBrowserPreviewClaims));
const decodeClaimsOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(ArtifactBrowserPreviewClaims),
);

const PRIVATE_ERROR_HEADERS = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
} as const;

const activePreviewTickets = new Map<string, number>();

export function clearArtifactBrowserPreviewTicketsForTests(): void {
  activePreviewTickets.clear();
}

function pruneExpiredTickets(nowMs: number): void {
  for (const [ticketId, exp] of activePreviewTickets) {
    if (exp <= nowMs) {
      activePreviewTickets.delete(ticketId);
    }
  }
}

function recordSingleUseTicket(ticketId: string, exp: number, nowMs: number): void {
  pruneExpiredTickets(nowMs);
  while (activePreviewTickets.size >= MAX_ACTIVE_PREVIEW_TICKETS) {
    const oldest = activePreviewTickets.keys().next().value;
    if (oldest === undefined) break;
    activePreviewTickets.delete(oldest);
  }
  activePreviewTickets.set(ticketId, exp);
}

function consumeSingleUseTicket(ticketId: string, nowMs: number): boolean {
  const exp = activePreviewTickets.get(ticketId);
  if (exp === undefined) return false;
  activePreviewTickets.delete(ticketId);
  return exp > nowMs;
}

function isHubActive(config: ProjectHubConfig | null): boolean {
  return config !== null && config.enabled === true && (config.handoffTombstone ?? null) === null;
}

function randomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return Base64Url.encode(bytes);
}

function decodeClaims(encodedPayload: string): ArtifactBrowserPreviewClaims | null {
  try {
    const decoded = decodeClaimsOption(base64UrlDecodeUtf8(encodedPayload));
    return Option.isSome(decoded) ? decoded.value : null;
  } catch {
    return null;
  }
}

const verifySessionActiveWithReadScope = Effect.fn(
  "ProjectArtifactBrowserPreview.verifySessionActiveWithReadScope",
)(function* (
  authSessions: AuthSessions.AuthSessionRepository["Service"],
  sessionId: AuthSessionId,
) {
  if (sessionId.startsWith(REUSABLE_DEV_SESSION_PREFIX)) {
    const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const devAuth = Option.isSome(serverConfigOpt)
      ? resolveReusableDevAuth(serverConfigOpt.value)
      : undefined;
    if (devAuth?.sessionId !== sessionId) {
      return false;
    }
  }
  const row = yield* authSessions.getById({ sessionId }).pipe(
    Effect.tapError((cause) =>
      Effect.logError("Failed to look up auth session for project hub artifact preview.", {
        sessionId,
        cause,
      }),
    ),
    Effect.orElseSucceed(() => Option.none()),
  );
  if (Option.isNone(row) || row.value.revokedAt !== null) {
    return false;
  }
  const now = yield* DateTime.now;
  if (row.value.expiresAt.epochMilliseconds <= now.epochMilliseconds) {
    return false;
  }
  return row.value.scopes.includes(AuthOrchestrationReadScope);
});

export const createArtifactBrowserPreviewUrl = Effect.fn("ProjectArtifactBrowserPreview.createUrl")(
  function* (input: ProjectHubArtifactBrowserPreviewUrlInput, sessionId: AuthSessionId) {
    const authSessionsOpt = yield* Effect.serviceOption(AuthSessions.AuthSessionRepository);
    if (Option.isSome(authSessionsOpt)) {
      const sessionValid = yield* verifySessionActiveWithReadScope(
        authSessionsOpt.value,
        sessionId,
      );
      if (!sessionValid) {
        return yield* new ProjectHubValidationError({
          field: "sessionId",
          reason: "Session is not authorized to open artifact previews",
        });
      }
    }

    const projectHub = yield* ProjectHubService.ProjectHubService;
    const config = yield* projectHub.getConfig(input.projectId);
    if (!isHubActive(config)) {
      return yield* new ProjectHubNotEnabledError({ projectId: input.projectId });
    }

    const resolved = yield* projectHub.resolveArtifactVersion(
      input.projectId,
      input.artifactId,
      input.version,
    );
    if (resolved.artifact.projectId !== input.projectId || resolved.artifact.kind !== "html") {
      return yield* new ProjectHubValidationError({
        field: "artifactId",
        reason: "Only HTML artifacts can be opened in a browser",
      });
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const exp = nowMs + PROJECT_HUB_ARTIFACT_PREVIEW_TTL_MS;
    const jti = randomBase64Url(24);
    const encodedPayload = base64UrlEncode(
      encodeClaims({
        v: 1,
        kind: "project-hub-artifact-preview",
        jti,
        sessionId,
        projectId: resolved.artifact.projectId,
        artifactId: resolved.artifact.id,
        version: resolved.version.version,
        exp,
      }),
    );

    const signer = yield* AssetSigner.AssetSigner;
    const signature = yield* signer.sign(encodedPayload).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectHubStorageError({
            operation: "artifact.browserPreviewUrl.sign",
            cause,
          }),
      ),
    );

    recordSingleUseTicket(jti, exp, nowMs);

    return {
      path: `${PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX}/${encodedPayload}.${signature}`,
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(exp)),
    } satisfies ProjectHubArtifactBrowserPreviewUrlResult;
  },
);

const validateAndConsumeArtifactBrowserPreviewToken = Effect.fn(
  "ProjectArtifactBrowserPreview.validateAndConsumeToken",
)(function* (token: string) {
  if (token.length === 0 || token.includes("/")) {
    return null;
  }
  const [encodedPayload, signature, unexpectedSegment] = token.split(".");
  if (!encodedPayload || !signature || unexpectedSegment !== undefined) {
    return null;
  }

  const signer = yield* AssetSigner.AssetSigner;
  const verified = yield* signer.verify(encodedPayload, signature).pipe(
    Effect.tapError((cause) =>
      Effect.logError("Failed to verify project hub artifact preview signature.", { cause }),
    ),
    Effect.orElseSucceed(() => false),
  );
  if (!verified) {
    return null;
  }

  const claims = decodeClaims(encodedPayload);
  const nowMs = yield* Clock.currentTimeMillis;
  if (claims === null || claims.exp <= nowMs) {
    return null;
  }
  if (!consumeSingleUseTicket(claims.jti, nowMs)) {
    return null;
  }
  return claims;
});

function parseMaxBytesExceeded(reason: string): number | null {
  const match = /\((\d+)\s+bytes\)\s+exceeds\s+maxBytes\s+limit/i.exec(reason);
  if (!match?.[1]) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

const buildStandaloneStudioPayloadForPreview = Effect.fn(
  "ProjectArtifactBrowserPreview.buildStandaloneStudioPayload",
)(function* (projectId: ProjectId, loaded: ProjectArtifactContent) {
  const serverSettingsOpt = yield* Effect.serviceOption(ServerSettingsService);
  // Standalone browser preview has not run the in-app egress isolation probe, so only explicit
  // "on" embeds Hub data; both "off" and "auto" keep the Studio shim data-free.
  const liveDataEnabled = Option.isSome(serverSettingsOpt)
    ? yield* serverSettingsOpt.value.getSettings.pipe(
        Effect.map((settings) => artifactLiveDataMode(settings) === "on"),
        Effect.orElseSucceed(() => false),
      )
    : false;
  if (!liveDataEnabled) {
    return null as ArtifactStudioDataPayload | null;
  }

  const projectHub = yield* ProjectHubService.ProjectHubService;
  const snapshot = yield* projectHub.getSnapshot(projectId);
  const envIdentityOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity);
  const environmentId = Option.isSome(envIdentityOpt)
    ? String(yield* envIdentityOpt.value.getEnvironmentId)
    : "local";

  const declaredSlugs = parseDeclaredStudioJsonSources(loaded.content);
  const { selected: selectedJsonArtifacts, missing: missingSlugs } = selectStudioJsonArtifacts(
    snapshot.artifacts,
    declaredSlugs,
  );
  const jsonEntriesByKey = new Map<string, ArtifactStudioCachedJsonEntry>();
  let cumulativeBytes = 0;

  for (const jsonMeta of selectedJsonArtifacts.slice(0, MAX_STUDIO_JSON_SOURCES)) {
    const key = artifactStudioJsonCacheKey(
      environmentId,
      projectId,
      jsonMeta.id,
      jsonMeta.currentVersion,
    );
    const remainingBudget = MAX_STUDIO_TOTAL_JSON_BYTES - cumulativeBytes;
    if (remainingBudget <= 0) {
      jsonEntriesByKey.set(
        key,
        createCumulativeBudgetExcludedStudioJsonEntry(0, MAX_STUDIO_TOTAL_JSON_BYTES),
      );
      continue;
    }

    const requestMaxBytes = Math.min(MAX_STUDIO_JSON_ARTIFACT_BYTES, remainingBudget);
    const readResult = yield* projectHub
      .readArtifact(projectId, jsonMeta.id, jsonMeta.currentVersion, {
        maxBytes: requestMaxBytes,
      })
      .pipe(
        Effect.map((content) => ({ _tag: "Success" as const, content })),
        Effect.catch((error) => Effect.succeed({ _tag: "Failure" as const, error })),
      );

    if (readResult._tag === "Success") {
      const parsed = parseBoundedStudioJsonContent(
        readResult.content.content,
        MAX_STUDIO_JSON_ARTIFACT_BYTES,
      );
      jsonEntriesByKey.set(key, parsed);
      if (
        !parsed.truncated &&
        parsed.parseError === null &&
        cumulativeBytes + parsed.byteSize <= MAX_STUDIO_TOTAL_JSON_BYTES
      ) {
        cumulativeBytes += parsed.byteSize;
      }
      continue;
    }

    const err = readResult.error;
    if (err._tag === "ProjectHubValidationError" && err.field === "maxBytes") {
      const byteSize = parseMaxBytesExceeded(err.reason);
      const exceedsSingleLimit =
        (byteSize !== null && byteSize > MAX_STUDIO_JSON_ARTIFACT_BYTES) ||
        (byteSize === null && requestMaxBytes === MAX_STUDIO_JSON_ARTIFACT_BYTES);
      jsonEntriesByKey.set(
        key,
        exceedsSingleLimit
          ? createOverBudgetStudioJsonEntry(
              byteSize ?? MAX_STUDIO_JSON_ARTIFACT_BYTES + 1,
              MAX_STUDIO_JSON_ARTIFACT_BYTES,
            )
          : createCumulativeBudgetExcludedStudioJsonEntry(
              byteSize ?? 0,
              MAX_STUDIO_TOTAL_JSON_BYTES,
            ),
      );
    } else {
      jsonEntriesByKey.set(key, {
        byteSize: 0,
        data: null,
        parseError: err.message,
        truncated: false,
      });
    }
  }

  return buildArtifactStudioPayload({
    environmentId,
    snapshot,
    artifact: {
      id: loaded.artifact.id,
      slug: loaded.artifact.slug,
      title: loaded.artifact.title,
      version: loaded.version.version,
    },
    declaredSlugs,
    selectedJsonArtifacts,
    missingSlugs,
    jsonEntriesByKey,
    nowIso: loaded.version.createdAt,
  });
});

export const handleProjectHubArtifactPreviewRequest = Effect.fn(
  "ProjectArtifactBrowserPreview.handleHttpRequest",
)(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.method !== "GET") {
    return HttpServerResponse.text("Method Not Allowed", {
      status: 405,
      headers: {
        ...PRIVATE_ERROR_HEADERS,
        Allow: "GET",
      },
    });
  }
  const url = requestUrl(request);
  if (Option.isNone(url)) {
    return HttpServerResponse.text("Bad Request", {
      status: 400,
      headers: PRIVATE_ERROR_HEADERS,
    });
  }

  const prefixWithSlash = `${PROJECT_HUB_ARTIFACT_PREVIEW_ROUTE_PREFIX}/`;
  if (!url.value.pathname.startsWith(prefixWithSlash)) {
    return HttpServerResponse.text("Not Found", {
      status: 404,
      headers: PRIVATE_ERROR_HEADERS,
    });
  }
  const token = url.value.pathname.slice(prefixWithSlash.length);
  const claims = yield* validateAndConsumeArtifactBrowserPreviewToken(token);
  if (claims === null) {
    return HttpServerResponse.text("Forbidden", {
      status: 403,
      headers: PRIVATE_ERROR_HEADERS,
    });
  }

  const authSessions = yield* AuthSessions.AuthSessionRepository;
  const sessionValid = yield* verifySessionActiveWithReadScope(authSessions, claims.sessionId);
  if (!sessionValid) {
    return HttpServerResponse.text("Forbidden", {
      status: 403,
      headers: PRIVATE_ERROR_HEADERS,
    });
  }

  const projectHub = yield* ProjectHubService.ProjectHubService;
  const configResult = yield* projectHub.getConfig(claims.projectId).pipe(
    Effect.map((config) => ({ _tag: "Success" as const, config })),
    Effect.catchTags({
      ProjectHubStorageError: () => Effect.succeed({ _tag: "StorageError" as const }),
    }),
  );
  if (configResult._tag === "StorageError") {
    return HttpServerResponse.text("Internal Server Error", {
      status: 500,
      headers: PRIVATE_ERROR_HEADERS,
    });
  }
  if (!isHubActive(configResult.config)) {
    return HttpServerResponse.text("Not Found", {
      status: 404,
      headers: PRIVATE_ERROR_HEADERS,
    });
  }

  const loaded = yield* projectHub
    .readArtifact(claims.projectId, claims.artifactId, claims.version)
    .pipe(
      Effect.catchTags({
        ProjectHubNotFoundError: () => Effect.succeed(null),
        ProjectHubNotEnabledError: () => Effect.succeed(null),
        ProjectHubValidationError: () => Effect.succeed(null),
        ProjectHubConflictError: () => Effect.succeed(null),
        ProjectHubClaimLostError: () => Effect.succeed(null),
        ProjectHubCrossProjectDeniedError: () => Effect.succeed(null),
        ProjectHubStorageError: () => Effect.succeed("storage_error" as const),
      }),
    );

  if (loaded === "storage_error") {
    return HttpServerResponse.text("Internal Server Error", {
      status: 500,
      headers: PRIVATE_ERROR_HEADERS,
    });
  }
  if (
    loaded === null ||
    loaded.artifact.id !== claims.artifactId ||
    loaded.artifact.projectId !== claims.projectId ||
    loaded.artifact.kind !== "html"
  ) {
    return HttpServerResponse.text("Not Found", {
      status: 404,
      headers: PRIVATE_ERROR_HEADERS,
    });
  }

  const isStudio = isArtifactStudioHtml(loaded.content);
  let innerSrcDoc = loaded.content;
  if (isStudio) {
    const studioPayloadResult = yield* buildStandaloneStudioPayloadForPreview(
      claims.projectId,
      loaded,
    ).pipe(
      Effect.map((payload) => ({ _tag: "Success" as const, payload })),
      Effect.catchTags({
        ProjectHubStorageError: () => Effect.succeed({ _tag: "StorageError" as const }),
      }),
    );
    if (studioPayloadResult._tag === "StorageError") {
      return HttpServerResponse.text("Internal Server Error", {
        status: 500,
        headers: PRIVATE_ERROR_HEADERS,
      });
    }
    innerSrcDoc = buildStandaloneArtifactStudioSrcDoc({
      html: loaded.content,
      payload: studioPayloadResult.payload,
    });
  }

  const viewerHtml = buildArtifactBrowserPreviewViewerHtml({
    title: loaded.artifact.title,
    html: innerSrcDoc,
    mode: isStudio ? "studio" : "plain",
  });
  const body = new TextEncoder().encode(viewerHtml);
  const headers: Record<string, string> = {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": isStudio
      ? STUDIO_ARTIFACT_PREVIEW_OUTER_CSP
      : PLAIN_ARTIFACT_PREVIEW_OUTER_CSP,
    ...(isStudio ? { "Connection-Allowlist": "()" } : {}),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "private, no-store",
    "Content-Length": String(body.byteLength),
  };
  return HttpServerResponse.uint8Array(body, { headers });
});

export { ARTIFACT_STUDIO_CSP };
