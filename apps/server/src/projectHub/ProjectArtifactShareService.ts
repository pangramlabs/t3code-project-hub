import {
  ArtifactShareGrant,
  MAX_ARTIFACT_SHARE_GRANTS,
  MAX_ARTIFACT_SHARE_SECRET_WARNINGS,
  MAX_ARTIFACT_SHARE_SNAPSHOT_BYTES,
  isShareableArtifactKind,
  isShareableImageMimeType,
  normalizeShareGrant,
  scanArtifactContentForSecrets,
  shareHasEditorAccess,
  validateShareRoleForArtifact,
  type ActiveShareAccessMode,
  type ArtifactShareSecretWarning,
  type ArtifactShareSummary,
  type ProjectHubArtifactShareGetInput,
  type ProjectHubArtifactShareGetResult,
  type ProjectHubArtifactShareListInput,
  type ProjectHubArtifactShareListResult,
  type ProjectHubArtifactSharePublishInput,
  type ProjectHubArtifactSharePublishResult,
  type ProjectHubArtifactShareRevokeInput,
  type ProjectHubArtifactShareRevokeResult,
  type ProjectHubArtifactShareRotateInput,
  type ProjectHubArtifactShareRotateResult,
  type ProjectHubArtifactShareUpdateInput,
  type ProjectHubArtifactShareUpdateResult,
  type ShareNotifyMode,
  type ShareRole,
  type ShareableArtifactKind,
} from "@t3tools/contracts/artifactShares";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectArtifactContent, ProjectHubConfig } from "@t3tools/contracts/projectHub";
import type {
  RelayOkResponse,
  RelayServerShareComment,
  RelayServerShareCommentModerateRequest,
  RelayServerShareCommentReplyRequest,
  RelayServerShareCommentResolveRequest,
  RelayServerShareCommentsPullResponse,
  RelayServerSharePublishRequest,
  RelayServerSharePublishResponse,
  RelayServerShareRotateResponse,
  RelayServerShareUpdateConfigRequest,
  RelayServerShareUpdateConfigResponse,
  RelayServerShareUpdateSnapshotRequest,
  RelayServerShareUpdateSnapshotResponse,
  RelayShareContentEncoding,
} from "@t3tools/contracts/relay";
import {
  MAX_STUDIO_JSON_ARTIFACT_BYTES,
  MAX_STUDIO_JSON_SOURCES,
  MAX_STUDIO_TOTAL_JSON_BYTES,
  STUDIO_JSON_PARSE_ERROR_MESSAGE,
  buildStandaloneArtifactStudioSrcDoc,
  createCumulativeBudgetExcludedStudioJsonEntry,
  createOverBudgetStudioJsonEntry,
  isArtifactStudioHtml,
  parseBoundedStudioJsonContent,
  parseDeclaredStudioJsonSources,
  selectStudioJsonArtifacts,
  type ArtifactStudioDataPayload,
  type ArtifactStudioJsonDatasetEntry,
} from "@t3tools/shared/artifactStudio";
import { extractCanvasSearchableText, validateCanvasDocument } from "@t3tools/shared/canvasSchema";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Base64 from "effect/encoding/Base64";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { readRelayConnection } from "../cloud/config.ts";
import { hostedAppUrlConfig } from "../cloud/publicConfig.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as StateOwnership from "../environment/StateOwnership.ts";
import { matchesImageSignature } from "../guest/guestAttachments.ts";
import { makeRelayEnvironmentClient } from "../relay/relayEnvironmentClient.ts";
import * as CanvasRelayBridge from "./CanvasRelayBridge.ts";
import * as CanvasRoomService from "./CanvasRoomService.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import {
  ProjectHubNotEnabledError,
  ProjectHubNotFoundError,
  ProjectHubStorageError,
  ProjectHubValidationError,
} from "./ProjectHubErrors.ts";
import { nowIso } from "./projectHubUtils.ts";

// Base64 encoding expands raw bytes by ~4/3 plus the data URI prefix.
const MAX_SHARE_READ_BYTES = Math.ceil((MAX_ARTIFACT_SHARE_SNAPSHOT_BYTES * 4) / 3) + 4_096;
const DATA_IMAGE_URI_PATTERN = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/u;

const GrantsJsonSchema = Schema.fromJsonString(Schema.Array(ArtifactShareGrant));
const decodeGrantsJson = Schema.decodeUnknownOption(GrantsJsonSchema);
const encodeGrantsJson = Schema.encodeSync(GrantsJsonSchema);

interface ShareRow {
  readonly artifact_id: string;
  readonly project_id: string;
  readonly share_id: string;
  readonly share_url: string;
  readonly access_mode: string;
  readonly default_role: string;
  readonly grants_json: string;
  readonly published_version: number;
  readonly snapshot_seq: number;
  readonly last_comment_sync_seq: number;
  readonly last_synced_at: string | null;
  readonly notify_mode: string;
  readonly show_owner_name: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export class ArtifactShareRelayError extends Schema.TaggedError<ArtifactShareRelayError>()(
  "ArtifactShareRelayError",
  {
    operation: Schema.String,
    status: Schema.optional(Schema.Number),
    message: Schema.String,
  },
) {}

export interface ArtifactShareRelayTransportService {
  readonly isConnected: () => Effect.Effect<boolean>;
  readonly getEnvironmentId: () => Effect.Effect<EnvironmentId, ProjectHubValidationError>;
  readonly getHostedAppOrigin: () => Effect.Effect<string>;
  readonly publish: (
    environmentId: EnvironmentId,
    payload: RelayServerSharePublishRequest,
  ) => Effect.Effect<RelayServerSharePublishResponse, ArtifactShareRelayError>;
  readonly updateSnapshot: (
    environmentId: EnvironmentId,
    shareId: string,
    payload: RelayServerShareUpdateSnapshotRequest,
  ) => Effect.Effect<RelayServerShareUpdateSnapshotResponse, ArtifactShareRelayError>;
  readonly updateConfig: (
    environmentId: EnvironmentId,
    shareId: string,
    payload: RelayServerShareUpdateConfigRequest,
  ) => Effect.Effect<RelayServerShareUpdateConfigResponse, ArtifactShareRelayError>;
  readonly rotateToken: (
    environmentId: EnvironmentId,
    shareId: string,
  ) => Effect.Effect<RelayServerShareRotateResponse, ArtifactShareRelayError>;
  readonly revoke: (
    environmentId: EnvironmentId,
    shareId: string,
  ) => Effect.Effect<RelayOkResponse, ArtifactShareRelayError>;
  readonly pullComments: (
    environmentId: EnvironmentId,
    query: {
      readonly afterSeq?: number | undefined;
      readonly limit?: number | undefined;
      readonly shareId?: string | undefined;
    },
  ) => Effect.Effect<RelayServerShareCommentsPullResponse, ArtifactShareRelayError>;
  readonly pushOwnerReply: (
    environmentId: EnvironmentId,
    shareId: string,
    payload: RelayServerShareCommentReplyRequest,
  ) => Effect.Effect<RelayServerShareComment, ArtifactShareRelayError>;
  readonly pushOwnerResolve: (
    environmentId: EnvironmentId,
    shareId: string,
    commentId: string,
    payload: RelayServerShareCommentResolveRequest,
  ) => Effect.Effect<RelayServerShareComment, ArtifactShareRelayError>;
  readonly pushOwnerModerate: (
    environmentId: EnvironmentId,
    shareId: string,
    commentId: string,
    payload: RelayServerShareCommentModerateRequest,
  ) => Effect.Effect<RelayServerShareComment, ArtifactShareRelayError>;
}

export class ArtifactShareRelayTransport extends Context.Service<
  ArtifactShareRelayTransport,
  ArtifactShareRelayTransportService
>()("t3/projectHub/ProjectArtifactShareService/ArtifactShareRelayTransport") {}

export function extractRelayErrorMessage(
  error: unknown,
  fallback: string,
): {
  readonly message: string;
  readonly status?: number;
} {
  if (typeof error === "object" && error !== null) {
    const tag = "_tag" in error && typeof error._tag === "string" ? error._tag : undefined;
    if (tag === "RelayShareNotFoundError") {
      return { message: "Shared artifact was not found on the relay.", status: 404 };
    }
    if (tag === "RelayShareCommentNotFoundError") {
      return { message: "Shared artifact comment was not found on the relay.", status: 404 };
    }
    if (tag === "RelayShareForbiddenError") {
      return {
        message:
          "This share belongs to a different B3 Connect account and must be revoked from that account.",
        status: 403,
      };
    }
    if (tag === "RelayShareQuotaExceededError" && "reason" in error) {
      const reason = String(error.reason);
      const friendly =
        reason === "snapshot_too_large"
          ? "Artifact exceeds the 5 MB shared snapshot limit."
          : reason === "body_too_large"
            ? "Request payload exceeds the maximum allowed size."
            : reason === "max_shares_exceeded"
              ? "You have reached the maximum of 50 active shared artifacts."
              : reason === "storage_quota_exceeded"
                ? "You have reached the 100 MB shared artifact storage quota."
                : reason === "max_comments_exceeded"
                  ? "This shared artifact has reached the maximum of 500 comments."
                  : "Too many access grants on this shared artifact.";
      return { message: friendly, status: 413 };
    }
    if (tag === "RelayShareValidationError" && "reason" in error) {
      return { message: String(error.reason), status: 400 };
    }
    if (tag === "RelayShareUnavailableError") {
      return {
        message: "Shared artifact service is temporarily unavailable. Please try again.",
        status: 503,
      };
    }
    if (tag === "RelayRateLimitedError") {
      return {
        message: "Too many share requests. Please wait a moment and try again.",
        status: 429,
      };
    }
    if (tag === "RelayUserNotAllowedError") {
      return {
        message: "Your B3 Connect account is not permitted to publish shares.",
        status: 403,
      };
    }
    if (error instanceof Error && error.message.trim().length > 0) {
      return { message: error.message };
    }
  }
  return { message: fallback };
}

export const layerDefaultRelayTransport = Layer.effect(
  ArtifactShareRelayTransport,
  Effect.gen(function* () {
    const serverEnvOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
    const secretStoreOpt = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
    const httpClientOpt = yield* Effect.serviceOption(HttpClient.HttpClient);
    const provideRelayHttp = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
      Option.isSome(httpClientOpt)
        ? Effect.provideService(effect, HttpClient.HttpClient, httpClientOpt.value)
        : Effect.provide(effect, FetchHttpClient.layer);

    const loadConnection = Effect.fn("ArtifactShareRelayTransport.loadConnection")(function* () {
      if (Option.isNone(secretStoreOpt)) {
        return null;
      }
      return yield* readRelayConnection.pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, secretStoreOpt.value),
      );
    });

    const requireClient = Effect.fn("ArtifactShareRelayTransport.requireClient")(function* (
      operation: string,
    ) {
      const connection = yield* loadConnection();
      if (connection === null) {
        return yield* new ArtifactShareRelayError({
          operation,
          status: 400,
          message: "B3 Connect must be linked before sharing artifacts.",
        });
      }
      return yield* makeRelayEnvironmentClient(connection).pipe(
        provideRelayHttp,
        Effect.mapError(
          (error) =>
            new ArtifactShareRelayError({
              operation,
              ...extractRelayErrorMessage(error, "Could not connect to B3 Connect relay."),
            }),
        ),
      );
    });

    const getHostedAppOrigin = Effect.fn("ArtifactShareRelayTransport.getHostedAppOrigin")(
      function* () {
        const origin = yield* hostedAppUrlConfig.pipe(
          Effect.orElseSucceed(() => DEFAULT_HOSTED_APP_URL),
        );
        return origin.replace(/\/+$/u, "");
      },
    );

    return ArtifactShareRelayTransport.of({
      isConnected: Effect.fn("ArtifactShareRelayTransport.isConnected")(function* () {
        const connection = yield* loadConnection();
        return connection !== null;
      }),
      getEnvironmentId: Effect.fn("ArtifactShareRelayTransport.getEnvironmentId")(function* () {
        if (Option.isNone(serverEnvOpt)) {
          return yield* new ProjectHubValidationError({
            field: "environmentId",
            reason: "Server environment identity is unavailable.",
          });
        }
        return yield* serverEnvOpt.value.getEnvironmentId;
      }),
      getHostedAppOrigin,
      publish: Effect.fn("ArtifactShareRelayTransport.publish")(function* (environmentId, payload) {
        const client = yield* requireClient("publish");
        return yield* client.server
          .publishArtifactShare({ params: { environmentId }, payload })
          .pipe(
            Effect.mapError(
              (error) =>
                new ArtifactShareRelayError({
                  operation: "publish",
                  ...extractRelayErrorMessage(error, "Failed to publish shared artifact."),
                }),
            ),
          );
      }),
      updateSnapshot: Effect.fn("ArtifactShareRelayTransport.updateSnapshot")(
        function* (environmentId, shareId, payload) {
          const client = yield* requireClient("updateSnapshot");
          return yield* client.server
            .updateArtifactShareSnapshot({ params: { environmentId, shareId }, payload })
            .pipe(
              Effect.mapError(
                (error) =>
                  new ArtifactShareRelayError({
                    operation: "updateSnapshot",
                    ...extractRelayErrorMessage(error, "Failed to update shared snapshot."),
                  }),
              ),
            );
        },
      ),
      updateConfig: Effect.fn("ArtifactShareRelayTransport.updateConfig")(
        function* (environmentId, shareId, payload) {
          const client = yield* requireClient("updateConfig");
          return yield* client.server
            .updateArtifactShareConfig({ params: { environmentId, shareId }, payload })
            .pipe(
              Effect.mapError(
                (error) =>
                  new ArtifactShareRelayError({
                    operation: "updateConfig",
                    ...extractRelayErrorMessage(error, "Failed to update share settings."),
                  }),
              ),
            );
        },
      ),
      rotateToken: Effect.fn("ArtifactShareRelayTransport.rotateToken")(
        function* (environmentId, shareId) {
          const client = yield* requireClient("rotateToken");
          return yield* client.server
            .rotateArtifactShareToken({ params: { environmentId, shareId } })
            .pipe(
              Effect.mapError(
                (error) =>
                  new ArtifactShareRelayError({
                    operation: "rotateToken",
                    ...extractRelayErrorMessage(error, "Failed to rotate share link."),
                  }),
              ),
            );
        },
      ),
      revoke: Effect.fn("ArtifactShareRelayTransport.revoke")(function* (environmentId, shareId) {
        const client = yield* requireClient("revoke");
        return yield* client.server
          .revokeArtifactShare({ params: { environmentId, shareId } })
          .pipe(
            Effect.mapError(
              (error) =>
                new ArtifactShareRelayError({
                  operation: "revoke",
                  ...extractRelayErrorMessage(error, "Failed to revoke share link."),
                }),
            ),
          );
      }),
      pullComments: Effect.fn("ArtifactShareRelayTransport.pullComments")(
        function* (_environmentId, query) {
          const client = yield* requireClient("pullComments");
          return yield* client.server
            .pullArtifactShareComments({
              query: {
                ...(query.afterSeq === undefined ? {} : { afterSeq: String(query.afterSeq) }),
                ...(query.limit === undefined ? {} : { limit: String(query.limit) }),
                ...(query.shareId === undefined ? {} : { shareId: query.shareId }),
              },
            })
            .pipe(
              Effect.mapError(
                (error) =>
                  new ArtifactShareRelayError({
                    operation: "pullComments",
                    ...extractRelayErrorMessage(error, "Failed to pull shared artifact comments."),
                  }),
              ),
            );
        },
      ),
      pushOwnerReply: Effect.fn("ArtifactShareRelayTransport.pushOwnerReply")(
        function* (_environmentId, shareId, payload) {
          const client = yield* requireClient("pushOwnerReply");
          return yield* client.server
            .pushArtifactShareOwnerReply({ params: { shareId }, payload })
            .pipe(
              Effect.mapError(
                (error) =>
                  new ArtifactShareRelayError({
                    operation: "pushOwnerReply",
                    ...extractRelayErrorMessage(error, "Failed to publish reply to shared link."),
                  }),
              ),
            );
        },
      ),
      pushOwnerResolve: Effect.fn("ArtifactShareRelayTransport.pushOwnerResolve")(
        function* (_environmentId, shareId, commentId, payload) {
          const client = yield* requireClient("pushOwnerResolve");
          return yield* client.server
            .pushArtifactShareOwnerResolve({ params: { shareId, commentId }, payload })
            .pipe(
              Effect.mapError(
                (error) =>
                  new ArtifactShareRelayError({
                    operation: "pushOwnerResolve",
                    ...extractRelayErrorMessage(
                      error,
                      "Failed to sync comment resolution to shared link.",
                    ),
                  }),
              ),
            );
        },
      ),
      pushOwnerModerate: Effect.fn("ArtifactShareRelayTransport.pushOwnerModerate")(
        function* (_environmentId, shareId, commentId, payload) {
          const client = yield* requireClient("pushOwnerModerate");
          return yield* client.server
            .pushArtifactShareOwnerModerate({ params: { shareId, commentId }, payload })
            .pipe(
              Effect.mapError(
                (error) =>
                  new ArtifactShareRelayError({
                    operation: "pushOwnerModerate",
                    ...extractRelayErrorMessage(
                      error,
                      "Failed to moderate shared artifact comment.",
                    ),
                  }),
              ),
            );
        },
      ),
    });
  }),
);

export type ProjectArtifactShareServiceError =
  | ProjectHubNotEnabledError
  | ProjectHubNotFoundError
  | ProjectHubValidationError
  | ProjectHubStorageError;

export class ProjectArtifactShareService extends Context.Service<
  ProjectArtifactShareService,
  {
    readonly getShare: (
      input: ProjectHubArtifactShareGetInput,
    ) => Effect.Effect<ProjectHubArtifactShareGetResult, ProjectArtifactShareServiceError>;
    readonly listShares: (
      input: ProjectHubArtifactShareListInput,
    ) => Effect.Effect<ProjectHubArtifactShareListResult, ProjectArtifactShareServiceError>;
    readonly publishShare: (
      input: ProjectHubArtifactSharePublishInput,
    ) => Effect.Effect<ProjectHubArtifactSharePublishResult, ProjectArtifactShareServiceError>;
    readonly updateShare: (
      input: ProjectHubArtifactShareUpdateInput,
    ) => Effect.Effect<ProjectHubArtifactShareUpdateResult, ProjectArtifactShareServiceError>;
    readonly rotateShare: (
      input: ProjectHubArtifactShareRotateInput,
    ) => Effect.Effect<ProjectHubArtifactShareRotateResult, ProjectArtifactShareServiceError>;
    readonly revokeShare: (
      input: ProjectHubArtifactShareRevokeInput,
    ) => Effect.Effect<ProjectHubArtifactShareRevokeResult, ProjectArtifactShareServiceError>;
  }
>()("t3/projectHub/ProjectArtifactShareService") {}

function isHubActive(config: ProjectHubConfig | null): boolean {
  return config !== null && config.enabled === true && (config.handoffTombstone ?? null) === null;
}

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const SHARE_ROLE_RANK: Readonly<Record<ShareRole, number>> = {
  viewer: 0,
  commenter: 1,
  editor: 2,
};

function decodeShareRow(row: ShareRow): ArtifactShareSummary {
  const grantsOpt = decodeGrantsJson(row.grants_json);
  const accessMode: ActiveShareAccessMode = row.access_mode === "public" ? "public" : "email_list";
  const defaultRole: ShareRole =
    row.default_role === "editor"
      ? "editor"
      : row.default_role === "commenter"
        ? "commenter"
        : "viewer";
  const notifyMode: ShareNotifyMode =
    row.notify_mode === "silent" || row.notify_mode === "attention" ? row.notify_mode : "digest";

  return {
    shareId: row.share_id,
    artifactId: row.artifact_id,
    shareUrl: row.share_url,
    accessMode,
    defaultRole,
    grants: Option.isSome(grantsOpt) ? [...grantsOpt.value] : [],
    publishedVersion: row.published_version,
    snapshotSeq: row.snapshot_seq,
    notifyMode,
    showOwnerName: row.show_owner_name !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function validateShareRolesForTarget(input: {
  readonly kind: string;
  readonly accessMode: ActiveShareAccessMode;
  readonly defaultRole: ShareRole;
  readonly grants: ReadonlyArray<ArtifactShareGrant>;
}): Effect.Effect<
  {
    readonly defaultRole: ShareRole;
    readonly grants: ReadonlyArray<ArtifactShareGrant>;
  },
  ProjectHubValidationError
> {
  const defaultCheck = validateShareRoleForArtifact({
    kind: input.kind,
    accessMode: input.accessMode,
    role: input.defaultRole,
  });
  if (!defaultCheck.ok) {
    return Effect.fail(
      new ProjectHubValidationError({
        field: "defaultRole",
        reason: defaultCheck.message,
      }),
    );
  }
  for (const grant of input.grants) {
    const grantCheck = validateShareRoleForArtifact({
      kind: input.kind,
      accessMode: input.accessMode,
      role: grant.role,
    });
    if (!grantCheck.ok) {
      return Effect.fail(
        new ProjectHubValidationError({
          field: "grants",
          reason: grantCheck.message,
        }),
      );
    }
  }
  return Effect.succeed({
    defaultRole: input.defaultRole,
    grants: [...input.grants],
  });
}

function validateAndNormalizeGrants(
  grants: ReadonlyArray<ArtifactShareGrant>,
): Effect.Effect<ReadonlyArray<ArtifactShareGrant>, ProjectHubValidationError> {
  if (grants.length > MAX_ARTIFACT_SHARE_GRANTS) {
    return Effect.fail(
      new ProjectHubValidationError({
        field: "grants",
        reason: `A share can have at most ${MAX_ARTIFACT_SHARE_GRANTS} access grants.`,
      }),
    );
  }
  const byKey = new Map<string, ArtifactShareGrant>();
  for (const grant of grants) {
    const normalized = normalizeShareGrant(grant);
    if (!normalized.ok) {
      return Effect.fail(
        new ProjectHubValidationError({
          field: "grants",
          reason:
            normalized.reason === "consumer_webmail_domain"
              ? `Consumer webmail domains like @${grant.principal.replace(/^@/u, "")} cannot be shared as wildcards. Invite exact email addresses instead.`
              : `Invalid email or domain grant: '${grant.principal}'.`,
        }),
      );
    }
    const key = `${normalized.grant.grantType}:${normalized.grant.principal}`;
    const existing = byKey.get(key);
    if (!existing || SHARE_ROLE_RANK[normalized.grant.role] > SHARE_ROLE_RANK[existing.role]) {
      byKey.set(key, normalized.grant);
    }
  }
  return Effect.succeed([...byKey.values()]);
}

function prepareScrubbedSnapshot(input: {
  readonly kind: string;
  readonly mimeType: string;
  readonly rawContent: string;
  readonly frozenStudioPayload?: ArtifactStudioDataPayload | null | undefined;
}): Effect.Effect<
  {
    readonly kind: ShareableArtifactKind;
    readonly mimeType: string;
    readonly content: string;
    readonly contentEncoding: RelayShareContentEncoding;
    readonly bytes: Uint8Array;
    readonly scannableText: string | null;
  },
  ProjectHubValidationError
> {
  if (!isShareableArtifactKind(input.kind)) {
    return Effect.fail(
      new ProjectHubValidationError({
        field: "artifactId",
        reason: `Artifact kind '${input.kind}' cannot be shared.`,
      }),
    );
  }

  if (input.kind === "image") {
    const trimmed = input.rawContent.trim();
    if (/^https?:\/\//iu.test(trimmed)) {
      return Effect.fail(
        new ProjectHubValidationError({
          field: "content",
          reason: "Remote image URLs cannot be shared. Publish a local raster image instead.",
        }),
      );
    }
    const match = DATA_IMAGE_URI_PATTERN.exec(trimmed);
    if (!match?.[1] || !match[2]) {
      return Effect.fail(
        new ProjectHubValidationError({
          field: "content",
          reason: "Image artifact must be a base64 data URI (PNG, JPEG, GIF, or WebP).",
        }),
      );
    }
    const mimeType = match[1].trim().toLowerCase();
    if (!isShareableImageMimeType(mimeType)) {
      return Effect.fail(
        new ProjectHubValidationError({
          field: "mimeType",
          reason: `Unsupported image type '${mimeType}'. Only PNG, JPEG, GIF, and WebP images can be shared (SVG is blocked).`,
        }),
      );
    }
    const cleanBase64 = match[2].replace(/\s+/gu, "");
    const decoded = Base64.decode(cleanBase64);
    if (Result.isFailure(decoded)) {
      return Effect.fail(
        new ProjectHubValidationError({
          field: "content",
          reason: "Image artifact contains invalid base64 data.",
        }),
      );
    }
    const bytes = decoded.success;
    if (bytes.byteLength === 0) {
      return Effect.fail(
        new ProjectHubValidationError({
          field: "content",
          reason: "Image artifact is empty.",
        }),
      );
    }
    if (bytes.byteLength > MAX_ARTIFACT_SHARE_SNAPSHOT_BYTES) {
      return Effect.fail(
        new ProjectHubValidationError({
          field: "content",
          reason: "Image exceeds the 5 MB shared artifact limit.",
        }),
      );
    }
    if (!matchesImageSignature(mimeType, bytes)) {
      return Effect.fail(
        new ProjectHubValidationError({
          field: "content",
          reason: "Image file header does not match its declared raster image format.",
        }),
      );
    }
    return Effect.succeed({
      kind: "image",
      mimeType,
      content: cleanBase64,
      contentEncoding: "base64",
      bytes,
      scannableText: null,
    });
  }

  // Fail closed for malformed canvas documents before preparing a shared snapshot.
  let textContent: string;
  if (input.kind === "canvas") {
    const validated = validateCanvasDocument(input.rawContent);
    if (!validated.ok) {
      return Effect.fail(
        new ProjectHubValidationError({
          field: "content",
          reason: validated.message,
        }),
      );
    }
    textContent = JSON.stringify(validated.document);
  } else {
    // Publish Artifact Studio HTML data-free by default; only explicit opt-in embeds scrubbed JSON datasets.
    textContent =
      input.kind === "html" && isArtifactStudioHtml(input.rawContent)
        ? buildStandaloneArtifactStudioSrcDoc({
            html: input.rawContent,
            payload: input.frozenStudioPayload ?? null,
          })
        : input.rawContent;
  }

  const bytes = new TextEncoder().encode(textContent);
  if (bytes.byteLength > MAX_ARTIFACT_SHARE_SNAPSHOT_BYTES) {
    return Effect.fail(
      new ProjectHubValidationError({
        field: "content",
        reason: "Artifact exceeds the 5 MB shared snapshot limit.",
      }),
    );
  }

  return Effect.succeed({
    kind: input.kind,
    mimeType: input.mimeType.trim() || "text/plain",
    content: textContent,
    contentEncoding: "utf8",
    bytes,
    scannableText: textContent,
  });
}

function collectDecodedJsonStrings(value: unknown, out: Array<string>, depth = 0): void {
  if (depth > 64) return;
  if (typeof value === "string") {
    if (value.length > 0) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectDecodedJsonStrings(item, out, depth + 1);
    }
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, entry] of Object.entries(value)) {
      if (key.length > 0) out.push(key);
      collectDecodedJsonStrings(entry, out, depth + 1);
    }
  }
}

function scanPreparedSnapshotForSecrets(input: {
  readonly kind: ShareableArtifactKind;
  readonly scannableText: string | null;
  readonly frozenStudioPayload: ArtifactStudioDataPayload | null;
}): ReadonlyArray<ArtifactShareSecretWarning> {
  if (input.scannableText === null) return [];

  const warnings: Array<ArtifactShareSecretWarning> = [];
  const seen = new Set<string>();
  const appendWarnings = (next: ReadonlyArray<ArtifactShareSecretWarning>) => {
    for (const warning of next) {
      if (warnings.length >= MAX_ARTIFACT_SHARE_SECRET_WARNINGS) return;
      const dedupeKey = `${warning.ruleId}:${warning.snippet}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      warnings.push(warning);
    }
  };

  // Also scan decoded JSON keys and string values before serialization escapes (\n, \t) break word boundaries.
  const decodedStrings: Array<string> = [];
  if (input.kind === "canvas") {
    const validated = validateCanvasDocument(input.scannableText);
    if (validated.ok) {
      appendWarnings(
        scanArtifactContentForSecrets(extractCanvasSearchableText(validated.document)),
      );
      collectDecodedJsonStrings(validated.document, decodedStrings);
    }
    appendWarnings(scanArtifactContentForSecrets(input.scannableText));
  } else {
    appendWarnings(scanArtifactContentForSecrets(input.scannableText));
    if (input.frozenStudioPayload !== null) {
      collectDecodedJsonStrings(input.frozenStudioPayload.datasets, decodedStrings);
    } else if (input.kind === "json") {
      try {
        collectDecodedJsonStrings(JSON.parse(input.scannableText) as unknown, decodedStrings);
      } catch {
        // Malformed JSON is already scanned as raw text above.
      }
    }
  }

  for (const segment of decodedStrings) {
    if (warnings.length >= MAX_ARTIFACT_SHARE_SECRET_WARNINGS) break;
    appendWarnings(scanArtifactContentForSecrets(segment));
  }

  return warnings;
}

function mapRelayTransportError(
  error: ArtifactShareRelayError,
): ProjectHubValidationError | ProjectHubStorageError {
  if (
    error.status === 400 ||
    error.status === 403 ||
    error.status === 404 ||
    error.status === 413 ||
    error.status === 429
  ) {
    return new ProjectHubValidationError({
      field: "share",
      reason: error.message,
    });
  }
  return new ProjectHubStorageError({
    operation: `artifactShare.${error.operation}`,
    cause: error,
  });
}

const make = Effect.gen(function* () {
  const db = yield* ProjectHubDb.ProjectHubDb;
  const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const relay = yield* ArtifactShareRelayTransport;
  const digest = yield* Digest.Digest;
  const stateOwnershipOpt = yield* Effect.serviceOption(StateOwnership.StateOwnership);
  const canvasRoomsOpt = yield* Effect.serviceOption(CanvasRoomService.CanvasRoomService);
  const canvasRelayBridgeOpt = yield* Effect.serviceOption(CanvasRelayBridge.CanvasRelayBridge);

  const mapCanvasDomainError = (error: unknown): ProjectArtifactShareServiceError => {
    if (
      typeof error === "object" &&
      error !== null &&
      "_tag" in error &&
      (error._tag === "ProjectHubNotEnabledError" ||
        error._tag === "ProjectHubNotFoundError" ||
        error._tag === "ProjectHubValidationError" ||
        error._tag === "ProjectHubStorageError")
    ) {
      return error as ProjectArtifactShareServiceError;
    }
    return new ProjectHubValidationError({
      field: "share",
      reason: error instanceof Error ? error.message : String(error),
    });
  };

  const stripEditorRolesForPreSeed = (
    defaultRole: ShareRole,
    grants: ReadonlyArray<ArtifactShareGrant>,
  ): {
    readonly defaultRole: ShareRole;
    readonly grants: ReadonlyArray<ArtifactShareGrant>;
  } => ({
    defaultRole: defaultRole === "editor" ? "viewer" : defaultRole,
    grants: grants.map((grant) =>
      grant.role === "editor" ? { ...grant, role: "viewer" as const } : grant,
    ),
  });

  const freezeAndCaptureRelayHandback = Effect.fn(
    "ProjectArtifactShareService.freezeAndCaptureRelayHandback",
  )(function* (input: {
    readonly projectId: ProjectId;
    readonly artifactId: string;
    readonly shareId: string;
    readonly environmentId: EnvironmentId;
    readonly stopReason: string;
  }) {
    if (Option.isNone(canvasRoomsOpt) || Option.isNone(canvasRelayBridgeOpt)) {
      return yield* new ProjectHubValidationError({
        field: "share",
        reason: "Canvas live relay bridge is unavailable on this server.",
      });
    }
    yield* canvasRoomsOpt.value
      .beginHandbackFromRelay({
        projectId: input.projectId,
        artifactId: input.artifactId,
        shareId: input.shareId,
      })
      .pipe(Effect.mapError(mapCanvasDomainError));
    yield* canvasRelayBridgeOpt.value.stopBridge(input.artifactId, input.stopReason);

    // Freeze external writes on Relay DO and pull the exact final immutable state.
    // Never coerce 503/network errors to null; fail closed so accepted external edits are never dropped.
    const finalRelayYjsState = yield* canvasRelayBridgeOpt.value.pullFinalRelayState({
      environmentId: input.environmentId,
      shareId: input.shareId,
      freeze: true,
    });
    yield* canvasRoomsOpt.value
      .applyHandbackFinalState({
        projectId: input.projectId,
        artifactId: input.artifactId,
        shareId: input.shareId,
        finalRelayYjsState,
      })
      .pipe(Effect.mapError(mapCanvasDomainError));
  });

  // Before unfreezing/re-seeding a canvas stuck in "handing_back" (e.g. after a previous freeze
  // response was lost with 503), repeat the idempotent frozen pull and apply it fail-closed so
  // accepted edits on the frozen DO are never overwritten by stale pre-freeze Hub state.
  const resumeRelayFromHandback = Effect.fn("ProjectArtifactShareService.resumeRelayFromHandback")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly artifactId: string;
      readonly shareId: string;
      readonly environmentId: EnvironmentId;
    }) {
      if (Option.isNone(canvasRoomsOpt) || Option.isNone(canvasRelayBridgeOpt)) {
        return yield* new ProjectHubValidationError({
          field: "share",
          reason: "Canvas live relay bridge is unavailable on this server.",
        });
      }
      yield* freezeAndCaptureRelayHandback({
        projectId: input.projectId,
        artifactId: input.artifactId,
        shareId: input.shareId,
        environmentId: input.environmentId,
        stopReason: "resume_handback_capture",
      });
      const handbackState = yield* canvasRoomsOpt.value
        .loadRelayBridgeYjsState({
          projectId: input.projectId,
          artifactId: input.artifactId,
          shareId: input.shareId,
          allowHandingBack: true,
        })
        .pipe(Effect.mapError(mapCanvasDomainError));
      if (handbackState === null) {
        return yield* new ProjectHubValidationError({
          field: "share",
          reason:
            "Canvas handback state is unavailable; complete demotion or revoke this share before re-enabling editing.",
        });
      }
      const reseeded = yield* canvasRelayBridgeOpt.value
        .seedRelayRoom({
          environmentId: input.environmentId,
          shareId: input.shareId,
          yjsState: handbackState.yjsState,
          baseVersion: handbackState.lastCheckpointVersion,
        })
        .pipe(Effect.mapError(mapCanvasDomainError));
      yield* canvasRoomsOpt.value
        .commitRelayAuthority({
          projectId: input.projectId,
          artifactId: input.artifactId,
          shareId: input.shareId,
          localSeedYjsState: handbackState.yjsState,
          returnedRelayYjsState: reseeded.yjsState,
          checkpointVersion: handbackState.lastCheckpointVersion,
        })
        .pipe(Effect.mapError(mapCanvasDomainError));
    },
  );

  const requireNonCopiedState = (operation: string) =>
    Option.isSome(stateOwnershipOpt) && stateOwnershipOpt.value.copiedFrom !== null
      ? Effect.fail(
          new ProjectHubValidationError({
            field: "stateOwnership",
            reason: `Cannot ${operation} while running against a copied state database.`,
          }),
        )
      : Effect.void;

  const parseMaxBytesExceeded = (reason: string): number | null => {
    const match = /\((\d+)\s+bytes\)\s+exceeds\s+maxBytes\s+limit/i.exec(reason);
    if (!match?.[1]) return null;
    const parsed = Number(match[1]);
    return Number.isFinite(parsed) ? parsed : null;
  };

  // Builds a scrubbed, read-only Studio payload containing ONLY explicitly declared
  // t3-studio-sources JSON artifacts (never Board tasks, project goal, or local paths).
  const buildFrozenStudioSharePayload = Effect.fn(
    "ProjectArtifactShareService.buildFrozenStudioSharePayload",
  )(function* (
    projectId: ProjectHubArtifactSharePublishInput["projectId"],
    loaded: {
      readonly artifact: {
        readonly id: string;
        readonly slug: string;
        readonly title: string;
        readonly kind: string;
      };
      readonly version: { readonly version: number; readonly createdAt: string };
      readonly content: string;
    },
  ): Effect.fn.Return<ArtifactStudioDataPayload | null, ProjectArtifactShareServiceError> {
    if (loaded.artifact.kind !== "html" || !isArtifactStudioHtml(loaded.content)) {
      return null;
    }
    const declaredSlugs = parseDeclaredStudioJsonSources(loaded.content);
    // Never auto-sweep undeclared JSON artifacts into a shared snapshot.
    if (declaredSlugs.length === 0) {
      return null;
    }

    const allArtifacts = yield* artifacts.list(projectId, { includeArchived: false });
    const { selected, missing } = selectStudioJsonArtifacts(allArtifacts, declaredSlugs);

    const datasets: Record<string, unknown> = {};
    const bound: Array<ArtifactStudioJsonDatasetEntry> = [];
    let cumulativeBytes = 0;

    for (const jsonMeta of selected.slice(0, MAX_STUDIO_JSON_SOURCES)) {
      const remainingBudget = MAX_STUDIO_TOTAL_JSON_BYTES - cumulativeBytes;
      if (remainingBudget <= 0) {
        const excluded = createCumulativeBudgetExcludedStudioJsonEntry(
          0,
          MAX_STUDIO_TOTAL_JSON_BYTES,
        );
        bound.push({
          id: jsonMeta.id,
          slug: jsonMeta.slug,
          title: jsonMeta.title,
          version: jsonMeta.currentVersion,
          updatedAt: jsonMeta.updatedAt,
          pinned: jsonMeta.pinned,
          byteSize: excluded.byteSize,
          data: excluded.data,
          truncated: excluded.truncated,
          parseError: excluded.parseError,
        });
        continue;
      }

      const requestMaxBytes = Math.min(MAX_STUDIO_JSON_ARTIFACT_BYTES, remainingBudget);
      const readResult = yield* artifacts
        .read(projectId, jsonMeta.id, jsonMeta.currentVersion, { maxBytes: requestMaxBytes })
        .pipe(
          Effect.map((content) => ({ _tag: "Success" as const, content })),
          Effect.catch((error) => Effect.succeed({ _tag: "Failure" as const, error })),
        );

      if (readResult._tag === "Success") {
        const parsed = parseBoundedStudioJsonContent(
          readResult.content.content,
          MAX_STUDIO_JSON_ARTIFACT_BYTES,
        );
        const exceedsTotal =
          !parsed.truncated &&
          parsed.parseError === null &&
          cumulativeBytes + parsed.byteSize > MAX_STUDIO_TOTAL_JSON_BYTES;
        if (exceedsTotal) {
          const excluded = createCumulativeBudgetExcludedStudioJsonEntry(
            parsed.byteSize,
            MAX_STUDIO_TOTAL_JSON_BYTES,
          );
          bound.push({
            id: jsonMeta.id,
            slug: jsonMeta.slug,
            title: jsonMeta.title,
            version: jsonMeta.currentVersion,
            updatedAt: jsonMeta.updatedAt,
            pinned: jsonMeta.pinned,
            byteSize: excluded.byteSize,
            data: excluded.data,
            truncated: excluded.truncated,
            parseError: excluded.parseError,
          });
          continue;
        }
        if (!parsed.truncated && parsed.parseError === null) {
          cumulativeBytes += parsed.byteSize;
          datasets[jsonMeta.slug] = parsed.data;
        }
        bound.push({
          id: jsonMeta.id,
          slug: jsonMeta.slug,
          title: jsonMeta.title,
          version: jsonMeta.currentVersion,
          updatedAt: jsonMeta.updatedAt,
          pinned: jsonMeta.pinned,
          byteSize: parsed.byteSize,
          data: parsed.truncated || parsed.parseError !== null ? null : parsed.data,
          truncated: parsed.truncated,
          parseError: parsed.truncated
            ? parsed.parseError
            : parsed.parseError !== null
              ? STUDIO_JSON_PARSE_ERROR_MESSAGE
              : null,
        });
        continue;
      }

      const err = readResult.error;
      if (err._tag === "ProjectHubValidationError" && err.field === "maxBytes") {
        const byteSize = parseMaxBytesExceeded(err.reason);
        const exceedsSingleLimit =
          (byteSize !== null && byteSize > MAX_STUDIO_JSON_ARTIFACT_BYTES) ||
          (byteSize === null && requestMaxBytes === MAX_STUDIO_JSON_ARTIFACT_BYTES);
        const entry = exceedsSingleLimit
          ? createOverBudgetStudioJsonEntry(
              byteSize ?? MAX_STUDIO_JSON_ARTIFACT_BYTES + 1,
              MAX_STUDIO_JSON_ARTIFACT_BYTES,
            )
          : createCumulativeBudgetExcludedStudioJsonEntry(
              byteSize ?? 0,
              MAX_STUDIO_TOTAL_JSON_BYTES,
            );
        bound.push({
          id: jsonMeta.id,
          slug: jsonMeta.slug,
          title: jsonMeta.title,
          version: jsonMeta.currentVersion,
          updatedAt: jsonMeta.updatedAt,
          pinned: jsonMeta.pinned,
          byteSize: entry.byteSize,
          data: entry.data,
          truncated: entry.truncated,
          parseError: entry.parseError,
        });
      } else {
        bound.push({
          id: jsonMeta.id,
          slug: jsonMeta.slug,
          title: jsonMeta.title,
          version: jsonMeta.currentVersion,
          updatedAt: jsonMeta.updatedAt,
          pinned: jsonMeta.pinned,
          byteSize: 0,
          data: null,
          truncated: false,
          parseError: "Dataset could not be loaded.",
        });
      }
    }

    return {
      schemaVersion: 1,
      revision: 0,
      updatedAt: loaded.version.createdAt,
      project: {
        projectId: "",
        goal: "",
        coordinatorThreadId: null,
        revision: 0,
      },
      artifact: {
        id: loaded.artifact.id,
        slug: loaded.artifact.slug,
        title: loaded.artifact.title,
        version: loaded.version.version,
      },
      board: {
        summary: {
          total: 0,
          waiting: 0,
          ready: 0,
          claimed: 0,
          blocked: 0,
          completed: 0,
          failed: 0,
          canceled: 0,
        },
        tasks: [],
        truncated: false,
      },
      datasets,
      sources: {
        declared: declaredSlugs,
        bound,
        missing,
      },
    } satisfies ArtifactStudioDataPayload;
  });

  const requireActiveHub = Effect.fn("ProjectArtifactShareService.requireActiveHub")(function* (
    projectId: ProjectHubArtifactShareGetInput["projectId"],
  ) {
    const config = yield* configService.get(projectId);
    if (!isHubActive(config)) {
      return yield* new ProjectHubNotEnabledError({ projectId });
    }
    return config;
  });

  const computeSourceProjectHash = Effect.fn(
    "ProjectArtifactShareService.computeSourceProjectHash",
  )(function* (environmentId: string, projectId: string) {
    const bytes = yield* digest.digest(
      Digest.sha256,
      new TextEncoder().encode(`${environmentId}:${projectId}`),
    );
    return bytesToHex(bytes);
  });

  const computeSnapshotSha256 = Effect.fn("ProjectArtifactShareService.computeSnapshotSha256")(
    function* (bytes: Uint8Array) {
      return bytesToHex(yield* digest.digest(Digest.sha256, bytes));
    },
  );

  const loadLocalShareRow = Effect.fn("ProjectArtifactShareService.loadLocalShareRow")(function* (
    projectId: string,
    artifactId: string,
  ) {
    const rows = yield* db.sql<ShareRow>`
      SELECT
        artifact_id,
        project_id,
        share_id,
        share_url,
        access_mode,
        default_role,
        grants_json,
        published_version,
        snapshot_seq,
        last_comment_sync_seq,
        last_synced_at,
        notify_mode,
        show_owner_name,
        created_at,
        updated_at
      FROM hub_artifact_shares
      WHERE project_id = ${projectId} AND artifact_id = ${artifactId}
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectHubStorageError({
            operation: "artifactShare.getRow",
            cause,
          }),
      ),
    );
    return rows[0] ?? null;
  });

  const getShare = Effect.fn("ProjectArtifactShareService.getShare")(function* (
    input: ProjectHubArtifactShareGetInput,
  ) {
    yield* requireActiveHub(input.projectId);
    const [row, relayConnected] = yield* Effect.all([
      loadLocalShareRow(input.projectId, input.artifactId),
      relay.isConnected(),
    ]);
    return {
      share: row ? decodeShareRow(row) : null,
      relayConnected,
    } satisfies ProjectHubArtifactShareGetResult;
  });

  const listShares = Effect.fn("ProjectArtifactShareService.listShares")(function* (
    input: ProjectHubArtifactShareListInput,
  ) {
    yield* requireActiveHub(input.projectId);
    const [rows, relayConnected] = yield* Effect.all([
      db.sql<ShareRow>`
        SELECT
          artifact_id,
          project_id,
          share_id,
          share_url,
          access_mode,
          default_role,
          grants_json,
          published_version,
          snapshot_seq,
          last_comment_sync_seq,
          last_synced_at,
          notify_mode,
          show_owner_name,
          created_at,
          updated_at
        FROM hub_artifact_shares
        WHERE project_id = ${input.projectId}
        ORDER BY updated_at DESC
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({
              operation: "artifactShare.listRows",
              cause,
            }),
        ),
      ),
      relay.isConnected(),
    ]);
    return {
      shares: rows.map(decodeShareRow),
      relayConnected,
    } satisfies ProjectHubArtifactShareListResult;
  });

  const publishShare = Effect.fn("ProjectArtifactShareService.publishShare")(function* (
    input: ProjectHubArtifactSharePublishInput,
  ): Effect.fn.Return<ProjectHubArtifactSharePublishResult, ProjectArtifactShareServiceError> {
    yield* requireNonCopiedState("publish a shared artifact");
    yield* requireActiveHub(input.projectId);
    const grants = yield* validateAndNormalizeGrants(input.grants);
    let loaded = yield* artifacts.read(input.projectId, input.artifactId, undefined, {
      maxBytes: MAX_SHARE_READ_BYTES,
    });
    const validatedRoles = yield* validateShareRolesForTarget({
      kind: loaded.artifact.kind,
      accessMode: input.accessMode,
      defaultRole: input.defaultRole,
      grants,
    });
    const wantsEditor = shareHasEditorAccess({
      kind: loaded.artifact.kind,
      accessMode: input.accessMode,
      defaultRole: validatedRoles.defaultRole,
      grants: validatedRoles.grants,
    });
    const prevAuthority = Option.isSome(canvasRoomsOpt)
      ? yield* canvasRoomsOpt.value
          .getRoomAuthority(loaded.artifact.id)
          .pipe(Effect.orElseSucceed(() => null))
      : null;
    const wasRelayOwned =
      prevAuthority !== null &&
      (prevAuthority.authority === "relay" || prevAuthority.authority === "handing_back") &&
      prevAuthority.relayShareId !== null;
    const promotingToEditor = !wasRelayOwned && wantsEditor;
    const demotingFromEditor = wasRelayOwned && !wantsEditor;
    const resumingFromHandback =
      prevAuthority !== null &&
      prevAuthority.authority === "handing_back" &&
      prevAuthority.relayShareId !== null &&
      wantsEditor;

    if (
      (wantsEditor || wasRelayOwned) &&
      (Option.isNone(canvasRoomsOpt) || Option.isNone(canvasRelayBridgeOpt))
    ) {
      return yield* new ProjectHubValidationError({
        field: "grants",
        reason: "Canvas live relay bridge is unavailable on this server.",
      });
    }
    if (promotingToEditor && loaded.artifact.archivedAt !== null) {
      return yield* new ProjectHubValidationError({
        field: "artifactId",
        reason: "Unarchive this canvas before enabling live external editing.",
      });
    }
    if (
      input.expectedArtifactVersion !== undefined &&
      loaded.artifact.currentVersion !== input.expectedArtifactVersion
    ) {
      return yield* new ProjectHubValidationError({
        field: "expectedArtifactVersion",
        reason: `Artifact updated to v${loaded.artifact.currentVersion} (expected v${input.expectedArtifactVersion}). Reload and review the latest version before sharing.`,
      });
    }

    const environmentId = yield* relay.getEnvironmentId();
    const existingLocalShare = yield* loadLocalShareRow(input.projectId, loaded.artifact.id);
    const ownerDisplayName =
      input.showOwnerName && input.ownerDisplayName?.trim()
        ? input.ownerDisplayName.trim().slice(0, 128)
        : null;

    // Demoting or resuming an existing relay-owned canvas from handing_back via republish:
    // repeat the idempotent freeze+pull BEFORE scanning/publishing so no frozen external edits are lost.
    if ((demotingFromEditor || resumingFromHandback) && prevAuthority?.relayShareId) {
      yield* freezeAndCaptureRelayHandback({
        projectId: input.projectId,
        artifactId: loaded.artifact.id,
        shareId: prevAuthority.relayShareId,
        environmentId,
        stopReason: demotingFromEditor ? "editor_disabled" : "resume_handback_capture",
      });
      loaded = yield* artifacts.read(input.projectId, loaded.artifact.id, undefined, {
        maxBytes: MAX_SHARE_READ_BYTES,
      });
    }

    // Promoting local -> relay: atomically flush, pin exact snapshot + Yjs state, and fence local
    // mutations in "promoting" BEFORE secret scanning so scan/publish/seed observe the identical doc.
    let preparedHandoff: {
      readonly loaded: ProjectArtifactContent;
      readonly yjsState: Uint8Array;
      readonly currentVersion: number;
    } | null = null;
    if (promotingToEditor && Option.isSome(canvasRoomsOpt)) {
      preparedHandoff = yield* canvasRoomsOpt.value
        .prepareLocalToRelayHandoff({
          projectId: input.projectId,
          artifactId: loaded.artifact.id,
          expectedArtifactVersion: input.expectedArtifactVersion,
          maxBytes: MAX_SHARE_READ_BYTES,
        })
        .pipe(Effect.mapError(mapCanvasDomainError));
      loaded = preparedHandoff.loaded;
    }

    const abortPromotionIfActive = () =>
      promotingToEditor && Option.isSome(canvasRoomsOpt)
        ? canvasRoomsOpt.value
            .abortPromotionToLocal({
              projectId: input.projectId,
              artifactId: loaded.artifact.id,
            })
            .pipe(Effect.ignore)
        : Effect.void;

    const frozenStudioPayload =
      input.freezeStudioDatasets === true
        ? yield* buildFrozenStudioSharePayload(input.projectId, loaded).pipe(
            Effect.onError(abortPromotionIfActive),
          )
        : null;
    const prepared = yield* prepareScrubbedSnapshot({
      kind: loaded.artifact.kind,
      mimeType: loaded.artifact.mimeType,
      rawContent: loaded.content,
      frozenStudioPayload,
    }).pipe(Effect.onError(abortPromotionIfActive));

    const warnings = scanPreparedSnapshotForSecrets({
      kind: prepared.kind,
      scannableText: prepared.scannableText,
      frozenStudioPayload,
    });
    if (warnings.length > 0) {
      const snapshotSha256 = yield* computeSnapshotSha256(prepared.bytes).pipe(
        Effect.onError(abortPromotionIfActive),
      );
      if (input.acknowledgedSnapshotSha256 !== snapshotSha256) {
        yield* abortPromotionIfActive();
        return {
          status: "secret_warning" as const,
          snapshotSha256,
          warnings: [...warnings],
        };
      }
    }

    const sourceProjectHash = yield* computeSourceProjectHash(environmentId, input.projectId).pipe(
      Effect.onError(abortPromotionIfActive),
    );

    // When promoting to editor, publish with non-editor roles first so external editor access is
    // activated ONLY AFTER the Relay DO is durably seeded from the pinned Hub Yjs lineage.
    const initialRoles = promotingToEditor
      ? stripEditorRolesForPreSeed(validatedRoles.defaultRole, validatedRoles.grants)
      : validatedRoles;

    // Allowlist-only upload payload: never sends sourcePath, projectId, or thread/run IDs.
    const published = yield* relay
      .publish(environmentId, {
        sourceProjectHash,
        sourceArtifactId: loaded.artifact.id,
        slug: loaded.artifact.slug.slice(0, 128),
        title: loaded.artifact.title.slice(0, 256),
        kind: prepared.kind,
        mimeType: prepared.mimeType,
        summary: loaded.artifact.summary.slice(0, 4_000),
        tags: loaded.artifact.tags.slice(0, 32).map((tag) => tag.slice(0, 64)),
        showOwnerName: input.showOwnerName,
        ownerDisplayName,
        accessMode: input.accessMode,
        defaultRole: initialRoles.defaultRole,
        grants: [...initialRoles.grants],
        publishedVersion: loaded.version.version,
        content: prepared.content,
        contentEncoding: prepared.contentEncoding,
      })
      .pipe(Effect.mapError(mapRelayTransportError), Effect.onError(abortPromotionIfActive));

    let finalDefaultRole = published.defaultRole;
    let finalGrants = published.grants;
    let finalUpdatedAt = published.updatedAt;
    const hostedAppOrigin = yield* relay.getHostedAppOrigin();
    const shareUrl = `${hostedAppOrigin}/s/${published.shareToken}`;
    const notifyMode: ShareNotifyMode = input.notifyMode ?? "digest";
    const showOwnerNameInt = input.showOwnerName ? 1 : 0;

    if (
      promotingToEditor &&
      preparedHandoff !== null &&
      Option.isSome(canvasRelayBridgeOpt) &&
      Option.isSome(canvasRoomsOpt)
    ) {
      const cleanupFailedPromotion = Effect.fnUntraced(function* () {
        if (existingLocalShare === null) {
          yield* relay.revoke(environmentId, published.shareId).pipe(Effect.ignore);
        }
        yield* abortPromotionIfActive();
      });

      const seeded = yield* canvasRelayBridgeOpt.value
        .seedRelayRoom({
          environmentId,
          shareId: published.shareId,
          yjsState: preparedHandoff.yjsState,
          baseVersion: preparedHandoff.currentVersion,
        })
        .pipe(Effect.mapError(mapCanvasDomainError), Effect.onError(cleanupFailedPromotion));

      // Persist durable relay authority + share binding BEFORE calling the fallible editor
      // activation RPC so an uncertain 503/timeout never rolls back to local (zero split-brain).
      yield* canvasRoomsOpt.value
        .commitRelayAuthority({
          projectId: input.projectId,
          artifactId: loaded.artifact.id,
          shareId: published.shareId,
          localSeedYjsState: preparedHandoff.yjsState,
          returnedRelayYjsState: seeded.yjsState,
          checkpointVersion: preparedHandoff.currentVersion,
        })
        .pipe(Effect.mapError(mapCanvasDomainError), Effect.onError(cleanupFailedPromotion));

      const preActivationNow = yield* nowIso;
      yield* db.sql`
        INSERT INTO hub_artifact_shares (
          artifact_id,
          project_id,
          share_id,
          share_url,
          access_mode,
          default_role,
          grants_json,
          published_version,
          snapshot_seq,
          last_comment_sync_seq,
          last_synced_at,
          notify_mode,
          show_owner_name,
          created_at,
          updated_at
        ) VALUES (
          ${loaded.artifact.id},
          ${input.projectId},
          ${published.shareId},
          ${shareUrl},
          ${published.accessMode},
          ${published.defaultRole},
          ${encodeGrantsJson([...published.grants])},
          ${published.publishedVersion},
          ${published.snapshotSeq},
          0,
          ${preActivationNow},
          ${notifyMode},
          ${showOwnerNameInt},
          ${published.createdAt},
          ${published.updatedAt}
        )
        ON CONFLICT(artifact_id) DO UPDATE SET
          share_id = excluded.share_id,
          share_url = excluded.share_url,
          access_mode = excluded.access_mode,
          default_role = excluded.default_role,
          grants_json = excluded.grants_json,
          published_version = excluded.published_version,
          snapshot_seq = excluded.snapshot_seq,
          last_synced_at = excluded.last_synced_at,
          notify_mode = excluded.notify_mode,
          show_owner_name = excluded.show_owner_name,
          updated_at = excluded.updated_at
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({
              operation: "artifactShare.upsertPreActivation",
              cause,
            }),
        ),
      );

      // Do NOT roll back authority on activation error: Relay may have committed editor grants.
      const activated = yield* relay
        .updateConfig(environmentId, published.shareId, {
          accessMode: input.accessMode,
          defaultRole: validatedRoles.defaultRole,
          grants: [...validatedRoles.grants],
          showOwnerName: input.showOwnerName,
          ownerDisplayName,
        })
        .pipe(Effect.mapError(mapRelayTransportError));

      finalDefaultRole = activated.defaultRole;
      finalGrants = activated.grants;
      finalUpdatedAt = activated.updatedAt;
    } else if (
      resumingFromHandback &&
      Option.isSome(canvasRelayBridgeOpt) &&
      Option.isSome(canvasRoomsOpt)
    ) {
      yield* resumeRelayFromHandback({
        projectId: input.projectId,
        artifactId: loaded.artifact.id,
        shareId: published.shareId,
        environmentId,
      });
    } else if (demotingFromEditor && prevAuthority?.relayShareId && Option.isSome(canvasRoomsOpt)) {
      yield* canvasRoomsOpt.value
        .commitLocalAuthority({
          projectId: input.projectId,
          artifactId: loaded.artifact.id,
          shareId: prevAuthority.relayShareId,
        })
        .pipe(Effect.mapError(mapCanvasDomainError));
    }

    const grantsJson = encodeGrantsJson([...finalGrants]);
    const now = yield* nowIso;

    yield* db.sql`
      INSERT INTO hub_artifact_shares (
        artifact_id,
        project_id,
        share_id,
        share_url,
        access_mode,
        default_role,
        grants_json,
        published_version,
        snapshot_seq,
        last_comment_sync_seq,
        last_synced_at,
        notify_mode,
        show_owner_name,
        created_at,
        updated_at
      ) VALUES (
        ${loaded.artifact.id},
        ${input.projectId},
        ${published.shareId},
        ${shareUrl},
        ${published.accessMode},
        ${finalDefaultRole},
        ${grantsJson},
        ${published.publishedVersion},
        ${published.snapshotSeq},
        0,
        ${now},
        ${notifyMode},
        ${showOwnerNameInt},
        ${published.createdAt},
        ${finalUpdatedAt}
      )
      ON CONFLICT(artifact_id) DO UPDATE SET
        share_id = excluded.share_id,
        share_url = excluded.share_url,
        access_mode = excluded.access_mode,
        default_role = excluded.default_role,
        grants_json = excluded.grants_json,
        published_version = excluded.published_version,
        snapshot_seq = excluded.snapshot_seq,
        last_synced_at = excluded.last_synced_at,
        notify_mode = excluded.notify_mode,
        show_owner_name = excluded.show_owner_name,
        updated_at = excluded.updated_at
    `.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectHubStorageError({
            operation: "artifactShare.upsert",
            cause,
          }),
      ),
    );

    if (wantsEditor && Option.isSome(canvasRelayBridgeOpt)) {
      yield* canvasRelayBridgeOpt.value.ensureBridgeConnected({
        projectId: input.projectId,
        artifactId: loaded.artifact.id,
        shareId: published.shareId,
        environmentId,
      });
    }

    const summary: ArtifactShareSummary = {
      shareId: published.shareId,
      artifactId: loaded.artifact.id,
      shareUrl,
      accessMode: published.accessMode,
      defaultRole: finalDefaultRole,
      grants: [...finalGrants],
      publishedVersion: published.publishedVersion,
      snapshotSeq: published.snapshotSeq,
      notifyMode,
      showOwnerName: input.showOwnerName,
      createdAt: published.createdAt,
      updatedAt: finalUpdatedAt,
    };

    return {
      status: "published" as const,
      share: summary,
    };
  });

  const updateShare = Effect.fn("ProjectArtifactShareService.updateShare")(function* (
    input: ProjectHubArtifactShareUpdateInput,
  ): Effect.fn.Return<ProjectHubArtifactShareUpdateResult, ProjectArtifactShareServiceError> {
    yield* requireNonCopiedState("update a shared artifact");
    yield* requireActiveHub(input.projectId);
    const existingRow = yield* loadLocalShareRow(input.projectId, input.artifactId);
    if (!existingRow) {
      return yield* new ProjectHubNotFoundError({
        entity: "artifactShare",
        id: input.artifactId,
      });
    }
    const existing = decodeShareRow(existingRow);

    const nextAccessMode = input.accessMode ?? existing.accessMode;
    const nextDefaultRole = input.defaultRole ?? existing.defaultRole;
    const nextGrants =
      input.grants !== undefined
        ? yield* validateAndNormalizeGrants(input.grants)
        : existing.grants;
    const resolvedArtifact = yield* artifacts.resolveArtifactAndVersion(
      input.projectId,
      input.artifactId,
    );
    const validatedRoles = yield* validateShareRolesForTarget({
      kind: resolvedArtifact.artifact.kind,
      accessMode: nextAccessMode,
      defaultRole: nextDefaultRole,
      grants: nextGrants,
    });

    // Validate expectedArtifactVersion BEFORE stopping bridge or entering handoff transitions.
    if (
      input.republishSnapshot === true &&
      input.expectedArtifactVersion !== undefined &&
      resolvedArtifact.artifact.currentVersion !== input.expectedArtifactVersion
    ) {
      return yield* new ProjectHubValidationError({
        field: "expectedArtifactVersion",
        reason: `Artifact updated to v${resolvedArtifact.artifact.currentVersion} (expected v${input.expectedArtifactVersion}). Reload and review the latest version before updating the shared snapshot.`,
      });
    }

    const prevAuthority = Option.isSome(canvasRoomsOpt)
      ? yield* canvasRoomsOpt.value
          .getRoomAuthority(existing.artifactId)
          .pipe(Effect.orElseSucceed(() => null))
      : null;
    const wasRelayOwned =
      prevAuthority !== null &&
      (prevAuthority.authority === "relay" || prevAuthority.authority === "handing_back") &&
      prevAuthority.relayShareId === existing.shareId;
    const willHaveEditor = shareHasEditorAccess({
      kind: resolvedArtifact.artifact.kind,
      accessMode: nextAccessMode,
      defaultRole: validatedRoles.defaultRole,
      grants: validatedRoles.grants,
    });
    const promotingToEditor = !wasRelayOwned && willHaveEditor;
    const demotingFromEditor = wasRelayOwned && !willHaveEditor;
    const resumingFromHandback =
      prevAuthority !== null &&
      prevAuthority.authority === "handing_back" &&
      prevAuthority.relayShareId === existing.shareId &&
      willHaveEditor;
    if (
      (promotingToEditor || demotingFromEditor || resumingFromHandback) &&
      (Option.isNone(canvasRoomsOpt) || Option.isNone(canvasRelayBridgeOpt))
    ) {
      return yield* new ProjectHubValidationError({
        field: "grants",
        reason: "Canvas live relay bridge is unavailable on this server.",
      });
    }
    if (promotingToEditor && resolvedArtifact.artifact.archivedAt !== null) {
      return yield* new ProjectHubValidationError({
        field: "artifactId",
        reason: "Unarchive this canvas before enabling live external editing.",
      });
    }
    const nextShowOwnerName = input.showOwnerName ?? existing.showOwnerName;
    const nextNotifyMode = input.notifyMode ?? existing.notifyMode;
    const ownerDisplayName =
      nextShowOwnerName && input.ownerDisplayName?.trim()
        ? input.ownerDisplayName.trim().slice(0, 128)
        : null;

    let nextPublishedVersion = existing.publishedVersion;
    let nextSnapshotSeq = existing.snapshotSeq;
    let updatedAt = existing.updatedAt;

    const environmentId = yield* relay.getEnvironmentId();

    const configChanged =
      input.accessMode !== undefined ||
      input.defaultRole !== undefined ||
      input.grants !== undefined ||
      input.showOwnerName !== undefined ||
      input.ownerDisplayName !== undefined;

    let preparedPromotion: {
      readonly loaded: ProjectArtifactContent;
      readonly yjsState: Uint8Array;
      readonly currentVersion: number;
    } | null = null;
    const abortPromotionIfActive = () =>
      promotingToEditor && Option.isSome(canvasRoomsOpt)
        ? canvasRoomsOpt.value
            .abortPromotionToLocal({
              projectId: input.projectId,
              artifactId: existing.artifactId,
            })
            .pipe(Effect.ignore)
        : Effect.void;

    if (promotingToEditor && Option.isSome(canvasRoomsOpt)) {
      preparedPromotion = yield* canvasRoomsOpt.value
        .prepareLocalToRelayHandoff({
          projectId: input.projectId,
          artifactId: existing.artifactId,
          expectedArtifactVersion:
            input.republishSnapshot === true ? input.expectedArtifactVersion : undefined,
          maxBytes: MAX_SHARE_READ_BYTES,
        })
        .pipe(Effect.mapError(mapCanvasDomainError));

      const preparedForScan = yield* prepareScrubbedSnapshot({
        kind: preparedPromotion.loaded.artifact.kind,
        mimeType: preparedPromotion.loaded.artifact.mimeType,
        rawContent: preparedPromotion.loaded.content,
      }).pipe(Effect.onError(abortPromotionIfActive));
      const warnings = scanPreparedSnapshotForSecrets({
        kind: preparedForScan.kind,
        scannableText: preparedForScan.scannableText,
        frozenStudioPayload: null,
      });
      if (warnings.length > 0) {
        const snapshotSha256 = yield* computeSnapshotSha256(preparedForScan.bytes).pipe(
          Effect.onError(abortPromotionIfActive),
        );
        if (input.acknowledgedSnapshotSha256 !== snapshotSha256) {
          yield* abortPromotionIfActive();
          return {
            status: "secret_warning" as const,
            snapshotSha256,
            warnings: [...warnings],
          };
        }
      }
    }

    if (demotingFromEditor || resumingFromHandback) {
      yield* freezeAndCaptureRelayHandback({
        projectId: input.projectId,
        artifactId: existing.artifactId,
        shareId: existing.shareId,
        environmentId,
        stopReason: demotingFromEditor ? "editor_disabled" : "resume_handback_capture",
      });
    }

    let finalAccessMode = nextAccessMode;
    let finalDefaultRole = nextDefaultRole;
    let finalGrants = nextGrants;

    if (
      promotingToEditor &&
      preparedPromotion !== null &&
      Option.isSome(canvasRelayBridgeOpt) &&
      Option.isSome(canvasRoomsOpt)
    ) {
      if (input.republishSnapshot === true) {
        const preSeedRoles = stripEditorRolesForPreSeed(
          validatedRoles.defaultRole,
          validatedRoles.grants,
        );
        const preparedSnap = yield* prepareScrubbedSnapshot({
          kind: preparedPromotion.loaded.artifact.kind,
          mimeType: preparedPromotion.loaded.artifact.mimeType,
          rawContent: preparedPromotion.loaded.content,
        }).pipe(Effect.onError(abortPromotionIfActive));
        const snapResult = yield* relay
          .updateSnapshot(environmentId, existing.shareId, {
            slug: preparedPromotion.loaded.artifact.slug.slice(0, 128),
            title: preparedPromotion.loaded.artifact.title.slice(0, 256),
            kind: preparedSnap.kind,
            mimeType: preparedSnap.mimeType,
            summary: preparedPromotion.loaded.artifact.summary.slice(0, 4_000),
            tags: preparedPromotion.loaded.artifact.tags
              .slice(0, 32)
              .map((tag) => tag.slice(0, 64)),
            publishedVersion: preparedPromotion.loaded.version.version,
            content: preparedSnap.content,
            contentEncoding: preparedSnap.contentEncoding,
            accessMode: nextAccessMode,
            defaultRole: preSeedRoles.defaultRole,
            grants: [...preSeedRoles.grants],
            ...(input.showOwnerName !== undefined || input.ownerDisplayName !== undefined
              ? { showOwnerName: nextShowOwnerName, ownerDisplayName }
              : {}),
          })
          .pipe(Effect.mapError(mapRelayTransportError), Effect.onError(abortPromotionIfActive));
        nextPublishedVersion = snapResult.publishedVersion;
        nextSnapshotSeq = snapResult.snapshotSeq;
      }

      // Seed Relay DO from the exact pinned Hub Yjs state BEFORE activating editor grants.
      const seeded = yield* canvasRelayBridgeOpt.value
        .seedRelayRoom({
          environmentId,
          shareId: existing.shareId,
          yjsState: preparedPromotion.yjsState,
          baseVersion: preparedPromotion.currentVersion,
        })
        .pipe(Effect.mapError(mapCanvasDomainError), Effect.onError(abortPromotionIfActive));

      // Commit durable relay authority BEFORE calling the fallible editor activation RPC so an
      // uncertain 503/timeout never rolls back to local while Relay may have activated editor grants.
      yield* canvasRoomsOpt.value
        .commitRelayAuthority({
          projectId: input.projectId,
          artifactId: existing.artifactId,
          shareId: existing.shareId,
          localSeedYjsState: preparedPromotion.yjsState,
          returnedRelayYjsState: seeded.yjsState,
          checkpointVersion: preparedPromotion.currentVersion,
        })
        .pipe(Effect.mapError(mapCanvasDomainError), Effect.onError(abortPromotionIfActive));

      const configResult = yield* relay
        .updateConfig(environmentId, existing.shareId, {
          accessMode: nextAccessMode,
          defaultRole: validatedRoles.defaultRole,
          grants: [...validatedRoles.grants],
          showOwnerName: nextShowOwnerName,
          ownerDisplayName,
        })
        .pipe(Effect.mapError(mapRelayTransportError));

      finalAccessMode = configResult.accessMode;
      finalDefaultRole = configResult.defaultRole;
      finalGrants = configResult.grants;
      updatedAt = configResult.updatedAt;
    } else if (input.republishSnapshot === true) {
      const loaded = yield* artifacts.read(input.projectId, input.artifactId, undefined, {
        maxBytes: MAX_SHARE_READ_BYTES,
      });
      if (
        !demotingFromEditor &&
        input.expectedArtifactVersion !== undefined &&
        loaded.artifact.currentVersion !== input.expectedArtifactVersion
      ) {
        return yield* new ProjectHubValidationError({
          field: "expectedArtifactVersion",
          reason: `Artifact updated to v${loaded.artifact.currentVersion} (expected v${input.expectedArtifactVersion}). Reload and review the latest version before updating the shared snapshot.`,
        });
      }
      const frozenStudioPayload =
        input.freezeStudioDatasets === true
          ? yield* buildFrozenStudioSharePayload(input.projectId, loaded)
          : null;
      const prepared = yield* prepareScrubbedSnapshot({
        kind: loaded.artifact.kind,
        mimeType: loaded.artifact.mimeType,
        rawContent: loaded.content,
        frozenStudioPayload,
      });
      const warnings = scanPreparedSnapshotForSecrets({
        kind: prepared.kind,
        scannableText: prepared.scannableText,
        frozenStudioPayload,
      });
      if (warnings.length > 0) {
        const snapshotSha256 = yield* computeSnapshotSha256(prepared.bytes);
        if (input.acknowledgedSnapshotSha256 !== snapshotSha256) {
          return {
            status: "secret_warning" as const,
            snapshotSha256,
            warnings: [...warnings],
          };
        }
      }
      // Commit snapshot + any access-policy changes in ONE atomic relay transaction.
      const snapResult = yield* relay
        .updateSnapshot(environmentId, existing.shareId, {
          slug: loaded.artifact.slug.slice(0, 128),
          title: loaded.artifact.title.slice(0, 256),
          kind: prepared.kind,
          mimeType: prepared.mimeType,
          summary: loaded.artifact.summary.slice(0, 4_000),
          tags: loaded.artifact.tags.slice(0, 32).map((tag) => tag.slice(0, 64)),
          publishedVersion: loaded.version.version,
          content: prepared.content,
          contentEncoding: prepared.contentEncoding,
          ...(input.accessMode !== undefined ? { accessMode: nextAccessMode } : {}),
          ...(input.defaultRole !== undefined ? { defaultRole: validatedRoles.defaultRole } : {}),
          ...(input.grants !== undefined ? { grants: [...validatedRoles.grants] } : {}),
          ...(input.showOwnerName !== undefined || input.ownerDisplayName !== undefined
            ? { showOwnerName: nextShowOwnerName, ownerDisplayName }
            : {}),
        })
        .pipe(Effect.mapError(mapRelayTransportError));
      nextPublishedVersion = snapResult.publishedVersion;
      nextSnapshotSeq = snapResult.snapshotSeq;
      finalAccessMode = snapResult.accessMode;
      finalDefaultRole = snapResult.defaultRole;
      finalGrants = snapResult.grants;
      updatedAt = snapResult.updatedAt;
    } else if (configChanged) {
      const configResult = yield* relay
        .updateConfig(environmentId, existing.shareId, {
          accessMode: nextAccessMode,
          defaultRole: validatedRoles.defaultRole,
          grants: [...validatedRoles.grants],
          showOwnerName: nextShowOwnerName,
          ownerDisplayName,
        })
        .pipe(Effect.mapError(mapRelayTransportError));
      finalAccessMode = configResult.accessMode;
      finalDefaultRole = configResult.defaultRole;
      finalGrants = configResult.grants;
      updatedAt = configResult.updatedAt;
    } else if (input.notifyMode !== undefined) {
      updatedAt = yield* nowIso;
    }

    if (
      resumingFromHandback &&
      Option.isSome(canvasRelayBridgeOpt) &&
      Option.isSome(canvasRoomsOpt)
    ) {
      yield* resumeRelayFromHandback({
        projectId: input.projectId,
        artifactId: existing.artifactId,
        shareId: existing.shareId,
        environmentId,
      });
    }

    if (demotingFromEditor && Option.isSome(canvasRoomsOpt)) {
      yield* canvasRoomsOpt.value
        .commitLocalAuthority({
          projectId: input.projectId,
          artifactId: existing.artifactId,
          shareId: existing.shareId,
        })
        .pipe(Effect.mapError(mapCanvasDomainError));
    }

    const now = yield* nowIso;
    const grantsJson = encodeGrantsJson([...finalGrants]);
    yield* db.sql`
      UPDATE hub_artifact_shares
      SET
        access_mode = ${finalAccessMode},
        default_role = ${finalDefaultRole},
        grants_json = ${grantsJson},
        published_version = ${nextPublishedVersion},
        snapshot_seq = ${nextSnapshotSeq},
        notify_mode = ${nextNotifyMode},
        show_owner_name = ${nextShowOwnerName ? 1 : 0},
        last_synced_at = ${now},
        updated_at = ${updatedAt}
      WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
    `.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectHubStorageError({
            operation: "artifactShare.update",
            cause,
          }),
      ),
    );

    if (willHaveEditor && Option.isSome(canvasRelayBridgeOpt)) {
      yield* canvasRelayBridgeOpt.value.ensureBridgeConnected({
        projectId: input.projectId,
        artifactId: existing.artifactId,
        shareId: existing.shareId,
        environmentId,
      });
    }

    return {
      status: "updated" as const,
      share: {
        ...existing,
        accessMode: finalAccessMode,
        defaultRole: finalDefaultRole,
        grants: [...finalGrants],
        publishedVersion: nextPublishedVersion,
        snapshotSeq: nextSnapshotSeq,
        notifyMode: nextNotifyMode,
        showOwnerName: nextShowOwnerName,
        updatedAt,
      },
    };
  });

  const rotateShare = Effect.fn("ProjectArtifactShareService.rotateShare")(function* (
    input: ProjectHubArtifactShareRotateInput,
  ) {
    yield* requireNonCopiedState("rotate a shared artifact link");
    yield* requireActiveHub(input.projectId);
    const existingRow = yield* loadLocalShareRow(input.projectId, input.artifactId);
    if (!existingRow) {
      return yield* new ProjectHubNotFoundError({
        entity: "artifactShare",
        id: input.artifactId,
      });
    }
    const existing = decodeShareRow(existingRow);
    const environmentId = yield* relay.getEnvironmentId();
    const rotated = yield* relay
      .rotateToken(environmentId, existing.shareId)
      .pipe(Effect.mapError(mapRelayTransportError));
    const hostedAppOrigin = yield* relay.getHostedAppOrigin();
    const shareUrl = `${hostedAppOrigin}/s/${rotated.shareToken}`;
    const now = yield* nowIso;

    yield* db.sql`
      UPDATE hub_artifact_shares
      SET
        share_url = ${shareUrl},
        last_synced_at = ${now},
        updated_at = ${rotated.updatedAt}
      WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
    `.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectHubStorageError({
            operation: "artifactShare.rotate",
            cause,
          }),
      ),
    );

    return {
      share: {
        ...existing,
        shareUrl,
        updatedAt: rotated.updatedAt,
      },
    } satisfies ProjectHubArtifactShareRotateResult;
  });

  const revokeShare = Effect.fn("ProjectArtifactShareService.revokeShare")(function* (
    input: ProjectHubArtifactShareRevokeInput,
  ) {
    yield* requireNonCopiedState("revoke a shared artifact");
    yield* requireActiveHub(input.projectId);
    const existingRow = yield* loadLocalShareRow(input.projectId, input.artifactId);
    if (!existingRow) {
      return { revoked: false } satisfies ProjectHubArtifactShareRevokeResult;
    }

    const environmentId = yield* relay.getEnvironmentId();
    const roomAuthority = Option.isSome(canvasRoomsOpt)
      ? yield* canvasRoomsOpt.value
          .getRoomAuthority(existingRow.artifact_id)
          .pipe(Effect.orElseSucceed(() => null))
      : null;
    const isRelayOwnedCanvas =
      roomAuthority !== null &&
      (roomAuthority.authority === "relay" || roomAuthority.authority === "handing_back") &&
      roomAuthority.relayShareId === existingRow.share_id;

    if (isRelayOwnedCanvas) {
      yield* freezeAndCaptureRelayHandback({
        projectId: input.projectId,
        artifactId: existingRow.artifact_id,
        shareId: existingRow.share_id,
        environmentId,
        stopReason: "revoked",
      });
    }

    yield* relay.revoke(environmentId, existingRow.share_id).pipe(
      // Only remove the local binding on confirmed revoke or genuine 404 (share no longer exists).
      // 403 (owner_mismatch after relinking to another account) and 503 (purge failed) keep it intact,
      // while the Relay DO remains frozen so external access stays revoked on retry.
      Effect.catch((error) =>
        error.status === 404
          ? Effect.succeed({ ok: true })
          : Effect.fail(mapRelayTransportError(error)),
      ),
    );

    if (isRelayOwnedCanvas && Option.isSome(canvasRoomsOpt)) {
      yield* canvasRoomsOpt.value
        .commitLocalAuthority({
          projectId: input.projectId,
          artifactId: existingRow.artifact_id,
          shareId: existingRow.share_id,
        })
        .pipe(Effect.mapError(mapCanvasDomainError));
    }

    yield* db.sql`
      DELETE FROM hub_artifact_shares
      WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
    `.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectHubStorageError({
            operation: "artifactShare.revoke",
            cause,
          }),
      ),
    );

    return { revoked: true } satisfies ProjectHubArtifactShareRevokeResult;
  });

  return ProjectArtifactShareService.of({
    getShare,
    listShares,
    publishShare,
    updateShare,
    rotateShare,
    revokeShare,
  });
});

export const layer = Layer.effect(ProjectArtifactShareService, make);
