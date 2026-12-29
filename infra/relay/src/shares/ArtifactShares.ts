import {
  MAX_ARTIFACT_SHARE_COMMENT_BODY_LENGTH,
  MAX_ARTIFACT_SHARE_COMMENT_CONTEXT_LENGTH,
  MAX_ARTIFACT_SHARE_COMMENT_PULL_LIMIT,
  MAX_ARTIFACT_SHARE_COMMENT_QUOTE_LENGTH,
  MAX_ARTIFACT_SHARE_COMMENTS_PER_SHARE,
  MAX_ARTIFACT_SHARE_GRANTS,
  MAX_ARTIFACT_SHARE_R2_BYTES_PER_USER,
  MAX_ARTIFACT_SHARE_SNAPSHOT_BYTES,
  MAX_ARTIFACT_SHARES_PER_USER,
  isShareableImageMimeType,
  normalizeShareGrant,
  shareHasEditorAccess,
  validateShareRoleForArtifact,
  type ActiveShareAccessMode,
  type ShareCommentAnchorKind,
  type ShareCommentModerationAction,
  type ShareEffectiveRole,
  type ShareReportReason,
  type ShareRole,
  type ShareableArtifactKind,
} from "@t3tools/contracts/artifactShares";
import { PositiveInt } from "@t3tools/contracts/baseSchemas";
import { isValidArtifactCommentAnchor } from "@t3tools/contracts/projectHub";
import { validateCanvasDocument } from "@t3tools/shared/canvasSchema";
import type {
  RelayPublicShareComment,
  RelayPublicShareCommentCreateRequest,
  RelayPublicShareCommentsListResponse,
  RelayPublicShareViewResponse,
  RelayServerShareComment,
  RelayServerShareCommentReplyRequest,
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
import { and, asc, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";

import * as RelayShareIdentityAuth from "../auth/ShareIdentityAuth.ts";
import * as RelayDb from "../db.ts";
import {
  relayAccountDeletions,
  relayArtifactShareComments,
  relayArtifactShareGrants,
  relayArtifactShareReports,
  relayArtifactShares,
  relayEnvironmentLinks,
} from "../persistence/schema.ts";
import * as ArtifactShareSyncNotifier from "./ArtifactShareSyncNotifier.ts";
import * as CanvasRoomClient from "./CanvasRoomClient.ts";
import * as SharedArtifactObjects from "./SharedArtifactObjects.ts";

const SHARE_TOKEN_BYTES = 16; // 128-bit unguessable token
const SHARE_PREFIX = "shares/";

const startsWithBytes = (header: Uint8Array, bytes: ReadonlyArray<number>, offset = 0): boolean =>
  header.byteLength >= offset + bytes.length &&
  bytes.every((byte, index) => header[offset + index] === byte);

const asciiBytes = (text: string) => Array.from(text, (char) => char.charCodeAt(0));

const RASTER_IMAGE_SIGNATURES: Readonly<Record<string, (header: Uint8Array) => boolean>> = {
  "image/png": (header) =>
    startsWithBytes(header, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  "image/jpeg": (header) => startsWithBytes(header, [0xff, 0xd8, 0xff]),
  "image/gif": (header) => startsWithBytes(header, asciiBytes("GIF8")),
  "image/webp": (header) =>
    startsWithBytes(header, asciiBytes("RIFF")) && startsWithBytes(header, asciiBytes("WEBP"), 8),
};

export function matchesRasterImageSignature(mimeType: string, bytes: Uint8Array): boolean {
  const normalized = mimeType.trim().toLowerCase();
  return RASTER_IMAGE_SIGNATURES[normalized]?.(bytes) === true;
}

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export const r2PrefixForOwner = (ownerUserId: string): string =>
  `${SHARE_PREFIX}${encodeURIComponent(ownerUserId)}/`;

export const r2PrefixForShare = (ownerUserId: string, shareId: string): string =>
  `${r2PrefixForOwner(ownerUserId)}${shareId}/`;

export const r2KeyForShareSnapshot = (
  ownerUserId: string,
  shareId: string,
  snapshotVersion: number,
  randomId: string,
): string => `${r2PrefixForShare(ownerUserId, shareId)}${snapshotVersion}-${randomId}.bin`;

/**
 * Serializes all per-owner share quota mutations, revocations, and account-deletion sweeps
 * within a Postgres transaction so concurrent requests cannot bypass caps or orphan R2 blobs.
 */
export const acquireArtifactShareOwnerLock = (
  db: RelayDb.RelayDb["Service"],
  ownerUserId: string,
) =>
  db.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`artifact-share-owner:${ownerUserId}`}, 0))`,
  );

export class ArtifactShareNotFoundError extends Schema.TaggedError<ArtifactShareNotFoundError>()(
  "ArtifactShareNotFoundError",
  { reason: Schema.String },
) {}

export class ArtifactShareCommentNotFoundError extends Schema.TaggedError<ArtifactShareCommentNotFoundError>()(
  "ArtifactShareCommentNotFoundError",
  { reason: Schema.String },
) {}

export class ArtifactShareForbiddenError extends Schema.TaggedError<ArtifactShareForbiddenError>()(
  "ArtifactShareForbiddenError",
  { reason: Schema.Literals(["owner_mismatch"]) },
) {}

export class ArtifactShareUnauthorizedError extends Schema.TaggedError<ArtifactShareUnauthorizedError>()(
  "ArtifactShareUnauthorizedError",
  { reason: Schema.String },
) {}

export class ArtifactShareSignInRequiredError extends Schema.TaggedError<ArtifactShareSignInRequiredError>()(
  "ArtifactShareSignInRequiredError",
  {},
) {}

export class ArtifactShareAccessDeniedError extends Schema.TaggedError<ArtifactShareAccessDeniedError>()(
  "ArtifactShareAccessDeniedError",
  {},
) {}

export class ArtifactShareIdentityUnavailableError extends Schema.TaggedError<ArtifactShareIdentityUnavailableError>()(
  "ArtifactShareIdentityUnavailableError",
  {},
) {}

export class ArtifactShareValidationError extends Schema.TaggedError<ArtifactShareValidationError>()(
  "ArtifactShareValidationError",
  {
    reason: Schema.String,
    publishedVersion: Schema.optional(PositiveInt),
  },
) {}

export class ArtifactShareQuotaExceededError extends Schema.TaggedError<ArtifactShareQuotaExceededError>()(
  "ArtifactShareQuotaExceededError",
  {
    reason: Schema.Literals([
      "snapshot_too_large",
      "max_shares_exceeded",
      "storage_quota_exceeded",
      "max_grants_exceeded",
      "max_comments_exceeded",
    ]),
  },
) {}

export class ArtifactSharePersistenceError extends Schema.TaggedError<ArtifactSharePersistenceError>()(
  "ArtifactSharePersistenceError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export class ArtifactSharePurgeUnavailableError extends Schema.TaggedError<ArtifactSharePurgeUnavailableError>()(
  "ArtifactSharePurgeUnavailableError",
  {
    shareId: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export type ArtifactShareError =
  | ArtifactShareNotFoundError
  | ArtifactShareCommentNotFoundError
  | ArtifactShareForbiddenError
  | ArtifactShareUnauthorizedError
  | ArtifactShareSignInRequiredError
  | ArtifactShareAccessDeniedError
  | ArtifactShareIdentityUnavailableError
  | ArtifactShareValidationError
  | ArtifactShareQuotaExceededError
  | ArtifactSharePurgeUnavailableError
  | ArtifactSharePersistenceError;

const isArtifactShareNotFoundError = Schema.is(ArtifactShareNotFoundError);
const isArtifactShareCommentNotFoundError = Schema.is(ArtifactShareCommentNotFoundError);
const isArtifactShareForbiddenError = Schema.is(ArtifactShareForbiddenError);
const isArtifactShareAccessDeniedError = Schema.is(ArtifactShareAccessDeniedError);
const isArtifactShareSignInRequiredError = Schema.is(ArtifactShareSignInRequiredError);
const isArtifactShareIdentityUnavailableError = Schema.is(ArtifactShareIdentityUnavailableError);
const isArtifactShareQuotaExceededError = Schema.is(ArtifactShareQuotaExceededError);
const isArtifactShareValidationError = Schema.is(ArtifactShareValidationError);
const isArtifactSharePersistenceError = Schema.is(ArtifactSharePersistenceError);

const isDomainShareError = (
  error: unknown,
): error is
  | ArtifactShareNotFoundError
  | ArtifactShareForbiddenError
  | ArtifactShareQuotaExceededError
  | ArtifactShareValidationError =>
  isArtifactShareNotFoundError(error) ||
  isArtifactShareForbiddenError(error) ||
  isArtifactShareQuotaExceededError(error) ||
  isArtifactShareValidationError(error);

export interface EnvironmentShareCaller {
  readonly environmentId: string;
  readonly environmentPublicKey: string;
}

export interface ViewerShareBlob {
  readonly shareId: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

export interface ViewerCanvasRoomAuthorization {
  readonly shareId: string;
  readonly ownerUserId: string;
  readonly effectiveRole: ShareEffectiveRole;
  readonly actorId: string;
  readonly actorLabel: string;
  readonly email: string | null;
  readonly verifiedEmails: ReadonlyArray<string>;
  readonly verifiedDomains: ReadonlyArray<string>;
  readonly grantEpoch: number;
}

export interface ServerCanvasBridgeAuthorization {
  readonly shareId: string;
  readonly ownerUserId: string;
  readonly environmentId: string;
  readonly publishedVersion: number;
  readonly hasEditorAccess: boolean;
}

export class ArtifactShares extends Context.Service<
  ArtifactShares,
  {
    readonly resolveOwnerUserId: (
      caller: EnvironmentShareCaller,
    ) => Effect.Effect<string, ArtifactShareUnauthorizedError | ArtifactSharePersistenceError>;
    readonly authorizeCanvasRoomForViewer: (input: {
      readonly token: string;
      readonly viewerUserId: string | null;
    }) => Effect.Effect<
      ViewerCanvasRoomAuthorization,
      | ArtifactShareNotFoundError
      | ArtifactShareSignInRequiredError
      | ArtifactShareAccessDeniedError
      | ArtifactShareIdentityUnavailableError
      | ArtifactShareValidationError
      | ArtifactSharePersistenceError
    >;
    readonly authorizeCanvasBridgeForServer: (input: {
      readonly caller: EnvironmentShareCaller;
      readonly ownerUserId: string;
      readonly shareId: string;
      readonly requireEditorEnabled?: boolean;
    }) => Effect.Effect<
      ServerCanvasBridgeAuthorization,
      | ArtifactShareNotFoundError
      | ArtifactShareForbiddenError
      | ArtifactShareValidationError
      | ArtifactSharePersistenceError
    >;
    readonly publish: (input: {
      readonly caller: EnvironmentShareCaller;
      readonly ownerUserId: string;
      readonly payload: RelayServerSharePublishRequest;
    }) => Effect.Effect<
      RelayServerSharePublishResponse,
      ArtifactShareValidationError | ArtifactShareQuotaExceededError | ArtifactSharePersistenceError
    >;
    readonly updateSnapshot: (input: {
      readonly caller: EnvironmentShareCaller;
      readonly ownerUserId: string;
      readonly shareId: string;
      readonly payload: RelayServerShareUpdateSnapshotRequest;
    }) => Effect.Effect<
      RelayServerShareUpdateSnapshotResponse,
      | ArtifactShareNotFoundError
      | ArtifactShareForbiddenError
      | ArtifactShareValidationError
      | ArtifactShareQuotaExceededError
      | ArtifactSharePersistenceError
    >;
    readonly updateConfig: (input: {
      readonly caller: EnvironmentShareCaller;
      readonly ownerUserId: string;
      readonly shareId: string;
      readonly payload: RelayServerShareUpdateConfigRequest;
    }) => Effect.Effect<
      RelayServerShareUpdateConfigResponse,
      | ArtifactShareNotFoundError
      | ArtifactShareForbiddenError
      | ArtifactShareValidationError
      | ArtifactShareQuotaExceededError
      | ArtifactSharePersistenceError
    >;
    readonly rotateToken: (input: {
      readonly caller: EnvironmentShareCaller;
      readonly ownerUserId: string;
      readonly shareId: string;
    }) => Effect.Effect<
      RelayServerShareRotateResponse,
      ArtifactShareNotFoundError | ArtifactShareForbiddenError | ArtifactSharePersistenceError
    >;
    readonly revoke: (input: {
      readonly caller: EnvironmentShareCaller;
      readonly ownerUserId: string;
      readonly shareId: string;
    }) => Effect.Effect<
      void,
      | ArtifactShareNotFoundError
      | ArtifactShareForbiddenError
      | ArtifactSharePurgeUnavailableError
      | ArtifactSharePersistenceError
    >;
    readonly getForViewer: (input: {
      readonly token: string;
      readonly viewerUserId: string | null;
    }) => Effect.Effect<
      RelayPublicShareViewResponse,
      | ArtifactShareNotFoundError
      | ArtifactShareSignInRequiredError
      | ArtifactShareAccessDeniedError
      | ArtifactShareIdentityUnavailableError
      | ArtifactSharePersistenceError
    >;
    readonly getBlobForViewer: (input: {
      readonly token: string;
      readonly viewerUserId: string | null;
    }) => Effect.Effect<
      ViewerShareBlob,
      | ArtifactShareNotFoundError
      | ArtifactShareSignInRequiredError
      | ArtifactShareAccessDeniedError
      | ArtifactShareIdentityUnavailableError
      | ArtifactSharePersistenceError
    >;
    readonly reportAbuse: (input: {
      readonly token: string;
      readonly reporterUserId: string | null;
      readonly reporterIp: string;
      readonly reason: ShareReportReason;
      readonly details: string;
    }) => Effect.Effect<
      { readonly reportId: string },
      ArtifactShareNotFoundError | ArtifactSharePersistenceError
    >;
    readonly resolveActiveShareIdByToken: (
      token: string,
      actorId?: string,
    ) => Effect.Effect<
      string,
      ArtifactShareNotFoundError | ArtifactShareAccessDeniedError | ArtifactSharePersistenceError
    >;
    readonly listCommentsForViewer: (input: {
      readonly token: string;
      readonly viewerUserId: string | null;
    }) => Effect.Effect<
      RelayPublicShareCommentsListResponse,
      | ArtifactShareNotFoundError
      | ArtifactShareSignInRequiredError
      | ArtifactShareAccessDeniedError
      | ArtifactShareIdentityUnavailableError
      | ArtifactSharePersistenceError
    >;
    readonly createCommentForViewer: (input: {
      readonly token: string;
      readonly viewerUserId: string;
      readonly payload: RelayPublicShareCommentCreateRequest;
    }) => Effect.Effect<
      RelayPublicShareComment,
      | ArtifactShareNotFoundError
      | ArtifactShareCommentNotFoundError
      | ArtifactShareSignInRequiredError
      | ArtifactShareAccessDeniedError
      | ArtifactShareIdentityUnavailableError
      | ArtifactShareValidationError
      | ArtifactShareQuotaExceededError
      | ArtifactSharePersistenceError
    >;
    readonly resolveCommentForViewer: (input: {
      readonly token: string;
      readonly viewerUserId: string;
      readonly commentId: string;
      readonly resolved: boolean;
    }) => Effect.Effect<
      RelayPublicShareComment,
      | ArtifactShareNotFoundError
      | ArtifactShareCommentNotFoundError
      | ArtifactShareSignInRequiredError
      | ArtifactShareAccessDeniedError
      | ArtifactShareIdentityUnavailableError
      | ArtifactShareValidationError
      | ArtifactSharePersistenceError
    >;
    readonly deleteCommentForViewer: (input: {
      readonly token: string;
      readonly viewerUserId: string;
      readonly commentId: string;
    }) => Effect.Effect<
      void,
      | ArtifactShareNotFoundError
      | ArtifactShareCommentNotFoundError
      | ArtifactShareSignInRequiredError
      | ArtifactShareAccessDeniedError
      | ArtifactShareIdentityUnavailableError
      | ArtifactSharePersistenceError
    >;
    readonly moderateCommentForViewer: (input: {
      readonly token: string;
      readonly viewerUserId: string;
      readonly commentId: string;
      readonly action: ShareCommentModerationAction;
    }) => Effect.Effect<
      RelayPublicShareComment,
      | ArtifactShareNotFoundError
      | ArtifactShareCommentNotFoundError
      | ArtifactShareSignInRequiredError
      | ArtifactShareAccessDeniedError
      | ArtifactShareIdentityUnavailableError
      | ArtifactSharePersistenceError
    >;
    readonly pullCommentsForServer: (input: {
      readonly caller: EnvironmentShareCaller;
      readonly ownerUserId: string;
      readonly afterSeq: number;
      readonly limit?: number | undefined;
      readonly shareId?: string | undefined;
    }) => Effect.Effect<
      RelayServerShareCommentsPullResponse,
      ArtifactShareNotFoundError | ArtifactShareForbiddenError | ArtifactSharePersistenceError
    >;
    readonly pushOwnerReplyForServer: (input: {
      readonly caller: EnvironmentShareCaller;
      readonly ownerUserId: string;
      readonly shareId: string;
      readonly payload: RelayServerShareCommentReplyRequest;
    }) => Effect.Effect<
      RelayServerShareComment,
      | ArtifactShareNotFoundError
      | ArtifactShareCommentNotFoundError
      | ArtifactShareForbiddenError
      | ArtifactShareValidationError
      | ArtifactShareQuotaExceededError
      | ArtifactSharePersistenceError
    >;
    readonly pushOwnerResolveForServer: (input: {
      readonly caller: EnvironmentShareCaller;
      readonly ownerUserId: string;
      readonly shareId: string;
      readonly commentId: string;
      readonly resolved: boolean;
      readonly resolvedBy?: string | null | undefined;
    }) => Effect.Effect<
      RelayServerShareComment,
      | ArtifactShareNotFoundError
      | ArtifactShareCommentNotFoundError
      | ArtifactShareForbiddenError
      | ArtifactShareValidationError
      | ArtifactSharePersistenceError
    >;
    readonly pushOwnerModerateForServer: (input: {
      readonly caller: EnvironmentShareCaller;
      readonly ownerUserId: string;
      readonly shareId: string;
      readonly commentId: string;
      readonly action: ShareCommentModerationAction;
    }) => Effect.Effect<
      RelayServerShareComment,
      | ArtifactShareNotFoundError
      | ArtifactShareCommentNotFoundError
      | ArtifactShareForbiddenError
      | ArtifactSharePersistenceError
    >;
  }
>()("t3code-relay/shares/ArtifactShares") {}

type RelayShareGrant = RelayServerSharePublishRequest["grants"][number];

const SHARE_ROLE_RANK: Readonly<Record<ShareRole, number>> = {
  viewer: 0,
  commenter: 1,
  editor: 2,
};

function validateRolesForShareTarget(input: {
  readonly kind: string;
  readonly accessMode: ActiveShareAccessMode;
  readonly defaultRole: ShareRole;
  readonly grants: ReadonlyArray<RelayShareGrant>;
}): Effect.Effect<void, ArtifactShareValidationError> {
  const defaultCheck = validateShareRoleForArtifact({
    kind: input.kind,
    accessMode: input.accessMode,
    role: input.defaultRole,
  });
  if (!defaultCheck.ok) {
    return Effect.fail(new ArtifactShareValidationError({ reason: defaultCheck.message }));
  }
  for (const grant of input.grants) {
    const grantCheck = validateShareRoleForArtifact({
      kind: input.kind,
      accessMode: input.accessMode,
      role: grant.role,
    });
    if (!grantCheck.ok) {
      return Effect.fail(new ArtifactShareValidationError({ reason: grantCheck.message }));
    }
  }
  return Effect.void;
}

function normalizeAndDedupeGrants(
  rawGrants: ReadonlyArray<RelayShareGrant>,
): Effect.Effect<
  ReadonlyArray<RelayShareGrant>,
  ArtifactShareValidationError | ArtifactShareQuotaExceededError
> {
  if (rawGrants.length > MAX_ARTIFACT_SHARE_GRANTS) {
    return Effect.fail(new ArtifactShareQuotaExceededError({ reason: "max_grants_exceeded" }));
  }
  const byKey = new Map<string, RelayShareGrant>();
  for (const grant of rawGrants) {
    const normalized = normalizeShareGrant(grant);
    if (!normalized.ok) {
      return Effect.fail(
        new ArtifactShareValidationError({
          reason:
            normalized.reason === "consumer_webmail_domain"
              ? `Consumer webmail domain wildcards are not allowed (${grant.principal}). Use exact email addresses instead.`
              : `Invalid share grant principal (${grant.principal}).`,
        }),
      );
    }
    const key = `${normalized.grant.grantType}:${normalized.grant.principal}`;
    const existing = byKey.get(key);
    // Keep highest privilege if duplicated in the same request.
    if (!existing || SHARE_ROLE_RANK[normalized.grant.role] > SHARE_ROLE_RANK[existing.role]) {
      byKey.set(key, normalized.grant);
    }
  }
  return Effect.succeed([...byKey.values()]);
}

function decodeSnapshotPayload(input: {
  readonly kind: ShareableArtifactKind;
  readonly mimeType: string;
  readonly content: string;
  readonly contentEncoding: RelayShareContentEncoding;
}): Effect.Effect<
  { readonly bytes: Uint8Array; readonly mimeType: string },
  ArtifactShareValidationError | ArtifactShareQuotaExceededError
> {
  const normalizedMimeType = input.mimeType.trim().toLowerCase();
  if (input.kind === "image") {
    if (input.contentEncoding !== "base64") {
      return Effect.fail(
        new ArtifactShareValidationError({
          reason: "Image artifacts must be uploaded with base64 encoding.",
        }),
      );
    }
    if (!isShareableImageMimeType(normalizedMimeType)) {
      return Effect.fail(
        new ArtifactShareValidationError({
          reason: `Unsupported image MIME type '${normalizedMimeType}'. Only PNG, JPEG, GIF, and WebP are allowed.`,
        }),
      );
    }
    const decoded = Base64.decode(input.content);
    if (Result.isFailure(decoded)) {
      return Effect.fail(
        new ArtifactShareValidationError({ reason: "Invalid base64 image payload." }),
      );
    }
    const bytes = decoded.success;
    if (bytes.byteLength === 0) {
      return Effect.fail(new ArtifactShareValidationError({ reason: "Image payload is empty." }));
    }
    if (bytes.byteLength > MAX_ARTIFACT_SHARE_SNAPSHOT_BYTES) {
      return Effect.fail(new ArtifactShareQuotaExceededError({ reason: "snapshot_too_large" }));
    }
    if (!matchesRasterImageSignature(normalizedMimeType, bytes)) {
      return Effect.fail(
        new ArtifactShareValidationError({
          reason: "Image bytes do not match the declared raster image format.",
        }),
      );
    }
    return Effect.succeed({ bytes, mimeType: normalizedMimeType });
  }

  if (input.contentEncoding !== "utf8") {
    return Effect.fail(
      new ArtifactShareValidationError({
        reason: "Text artifacts must be uploaded with utf8 encoding.",
      }),
    );
  }
  const bytes = new TextEncoder().encode(input.content);
  if (bytes.byteLength > MAX_ARTIFACT_SHARE_SNAPSHOT_BYTES) {
    return Effect.fail(new ArtifactShareQuotaExceededError({ reason: "snapshot_too_large" }));
  }
  return Effect.succeed({ bytes, mimeType: input.mimeType.trim() || "text/plain" });
}

function higherRole(a: ShareRole | null, b: ShareRole): ShareRole {
  if (a === null) return b;
  return SHARE_ROLE_RANK[b] > SHARE_ROLE_RANK[a] ? b : a;
}

function resolveGrantRoleForIdentity(
  grants: ReadonlyArray<{
    readonly grantType: "email" | "domain";
    readonly principalNormalized: string;
    readonly role: ShareRole;
  }>,
  verifiedEmails: ReadonlySet<string>,
  verifiedDomains: ReadonlySet<string>,
): ShareRole | null {
  let emailRole: ShareRole | null = null;
  for (const grant of grants) {
    if (grant.grantType === "email" && verifiedEmails.has(grant.principalNormalized)) {
      emailRole = higherRole(emailRole, grant.role);
    }
  }
  if (emailRole !== null) return emailRole;

  let domainRole: ShareRole | null = null;
  for (const grant of grants) {
    if (grant.grantType === "domain" && verifiedDomains.has(grant.principalNormalized)) {
      domainRole = higherRole(domainRole, grant.role);
    }
  }
  return domainRole;
}

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const transactions = yield* RelayDb.RelayTransactions;
  const objects = yield* SharedArtifactObjects.SharedArtifactObjects;
  const shareIdentity = yield* RelayShareIdentityAuth.RelayShareIdentityAuth;
  const syncNotifierOpt = yield* Effect.serviceOption(
    ArtifactShareSyncNotifier.ArtifactShareSyncNotifier,
  );
  const canvasRoomClientOpt = yield* Effect.serviceOption(CanvasRoomClient.CanvasRoomClient);
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;

  const ROLE_RANK: Record<ShareRole, number> = { viewer: 0, commenter: 1, editor: 2 };

  const isPolicyRestriction = (
    prev: {
      readonly kind: string;
      readonly accessMode: string;
      readonly defaultRole: ShareRole;
      readonly grants: ReadonlyArray<{
        readonly grantType: string;
        readonly principal: string;
        readonly role: ShareRole;
      }>;
    },
    next: {
      readonly kind: string;
      readonly accessMode: string;
      readonly defaultRole: ShareRole;
      readonly grants: ReadonlyArray<{
        readonly grantType: string;
        readonly principal: string;
        readonly role: ShareRole;
      }>;
    },
  ): boolean => {
    if (prev.kind === "canvas" && next.kind !== "canvas") return true;
    if (prev.accessMode !== next.accessMode) return true;
    if (ROLE_RANK[next.defaultRole] < ROLE_RANK[prev.defaultRole]) return true;
    const nextMap = new Map(
      next.grants.map((grant) => [
        `${grant.grantType}:${grant.principal.trim().toLowerCase()}`,
        grant.role,
      ]),
    );
    for (const prevGrant of prev.grants) {
      const nextRole = nextMap.get(
        `${prevGrant.grantType}:${prevGrant.principal.trim().toLowerCase()}`,
      );
      if (nextRole === undefined || ROLE_RANK[nextRole] < ROLE_RANK[prevGrant.role]) {
        return true;
      }
    }
    return false;
  };

  // Re-reads latest committed share + grants before pushing to CanvasRoomObject so concurrent
  // policy updates can never apply stale grants out of order. Fails closed on DB or DO error.
  const syncLatestAccessPolicyToCanvasRoom = Effect.fn(
    "ArtifactShares.syncLatestAccessPolicyToCanvasRoom",
  )(function* (shareId: string, reason: "config_updated" | "token_rotated") {
    if (Option.isNone(canvasRoomClientOpt)) return;
    const latest = yield* transactions
      .withTransaction(
        Effect.gen(function* () {
          yield* db.execute(sql`set transaction isolation level repeatable read read only`);
          const rows = yield* db
            .select()
            .from(relayArtifactShares)
            .where(eq(relayArtifactShares.shareId, shareId))
            .limit(1);
          const share = rows[0];
          if (!share) return null;
          const grants = yield* listShareGrants(shareId);
          return { share, grants };
        }),
      )
      .pipe(Effect.mapError(mapPersistenceError("canvasRoom.syncPolicyRead")));

    if (latest === null) return;
    if (latest.share.revokedAt !== null || latest.share.takedownAt !== null) {
      yield* canvasRoomClientOpt.value
        .terminate(shareId, "revoked")
        .pipe(Effect.mapError(mapPersistenceError("canvasRoom.terminate")));
      return;
    }

    yield* canvasRoomClientOpt.value
      .enforceAccessUpdate(shareId, {
        reason,
        kind: latest.share.kind,
        ownerUserId: latest.share.ownerUserId,
        accessMode: latest.share.accessMode as ActiveShareAccessMode,
        defaultRole: latest.share.defaultRole,
        grants: latest.grants,
      })
      .pipe(Effect.mapError(mapPersistenceError("canvasRoom.enforceAccessUpdate")));
  });

  const fireSyncHint = (target: ArtifactShareSyncNotifier.ArtifactShareSyncHintTarget) =>
    Option.isSome(syncNotifierOpt) ? syncNotifierOpt.value.notify(target) : Effect.void;

  const nextCommentSeqSql = () => sql<number>`nextval('relay_artifact_share_comments_seq')`;

  const resolveCommentAuthorDisplayName = (
    identity: Extract<RelayShareIdentityAuth.ShareIdentityResult, { readonly status: "active" }>,
    isOwner: boolean,
  ): string => {
    const candidate = identity.displayName?.trim();
    if (candidate && candidate.length > 0 && !candidate.includes("@")) {
      return candidate.slice(0, 128);
    }
    return isOwner ? "Owner" : "Shared reviewer";
  };

  const resolvePrimaryVerifiedEmail = (
    identity: Extract<RelayShareIdentityAuth.ShareIdentityResult, { readonly status: "active" }>,
  ): string | null => {
    const sorted = [...identity.verifiedEmails].toSorted();
    return sorted[0] ?? null;
  };

  const toPublicShareComment = (
    row: typeof relayArtifactShareComments.$inferSelect,
    viewer: {
      readonly effectiveRole: ShareEffectiveRole;
      readonly viewerUserId: string | null;
      readonly ownerUserId: string;
    },
  ): RelayPublicShareComment => ({
    id: row.id,
    shareId: row.shareId,
    seq: Number(row.seq),
    parentCommentId: row.parentCommentId,
    origin: row.origin,
    anchorKind: row.anchorKind,
    ...(row.elementSelector ? { elementSelector: row.elementSelector } : {}),
    artifactVersion: Number(row.artifactVersion),
    quote: row.anchorQuote,
    prefixContext: row.anchorPrefixContext,
    suffixContext: row.anchorSuffixContext,
    startOffset: Number(row.anchorStartOffset),
    endOffset: Number(row.anchorEndOffset),
    authorDisplayName: row.authorDisplayName,
    authorEmail: viewer.effectiveRole === "owner" ? row.authorEmail : null,
    isOwnComment: viewer.viewerUserId !== null && row.authorUserId === viewer.viewerUserId,
    isOwnerAuthor: row.authorUserId === viewer.ownerUserId,
    body: row.body,
    resolvedAt: row.resolvedAt,
    resolvedBy: row.resolvedBy,
    hiddenAt: viewer.effectiveRole === "owner" ? row.hiddenAt : null,
    hiddenBy: viewer.effectiveRole === "owner" ? row.hiddenBy : null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

  const toServerShareComment = (
    row: typeof relayArtifactShareComments.$inferSelect,
    sourceArtifactId: string,
  ): RelayServerShareComment => ({
    id: row.id,
    shareId: row.shareId,
    sourceArtifactId,
    seq: Number(row.seq),
    parentCommentId: row.parentCommentId,
    origin: row.origin,
    anchorKind: row.anchorKind,
    ...(row.elementSelector ? { elementSelector: row.elementSelector } : {}),
    artifactVersion: Number(row.artifactVersion),
    quote: row.anchorQuote,
    prefixContext: row.anchorPrefixContext,
    suffixContext: row.anchorSuffixContext,
    startOffset: Number(row.anchorStartOffset),
    endOffset: Number(row.anchorEndOffset),
    authorUserId: row.authorUserId,
    authorDisplayName: row.authorDisplayName,
    authorEmail: row.authorEmail,
    body: row.body,
    resolvedAt: row.resolvedAt,
    resolvedBy: row.resolvedBy,
    hiddenAt: row.hiddenAt,
    hiddenBy: row.hiddenBy,
    deletedAt: row.deletedAt,
    deletedBy: row.deletedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

  const sha256Hex = (data: Uint8Array) =>
    digest.digest(Digest.sha256, data).pipe(Effect.map(bytesToHex));

  const sha256TextHex = (text: string) => sha256Hex(new TextEncoder().encode(text));

  const generateShareToken = Effect.gen(function* () {
    const tokenBytes = yield* random.randomBytes(SHARE_TOKEN_BYTES);
    const shareToken = Base64Url.encode(tokenBytes);
    const shareTokenHash = yield* sha256TextHex(shareToken);
    return { shareToken, shareTokenHash };
  });

  const mapPersistenceError =
    (operation: string) =>
    (cause: unknown): ArtifactSharePersistenceError =>
      new ArtifactSharePersistenceError({ operation, cause });

  const mapTxError =
    (operation: string) =>
    (
      error: unknown,
    ):
      | ArtifactShareNotFoundError
      | ArtifactShareForbiddenError
      | ArtifactShareQuotaExceededError
      | ArtifactShareValidationError
      | ArtifactSharePersistenceError =>
      isDomainShareError(error)
        ? error
        : isArtifactSharePersistenceError(error)
          ? error
          : mapPersistenceError(operation)(error);

  const resolveOwnerDisplayName = Effect.fn("ArtifactShares.resolveOwnerDisplayName")(
    function* (input: {
      readonly ownerUserId: string;
      readonly showOwnerName: boolean | undefined;
      readonly explicitDisplayName: string | null | undefined;
    }) {
      if (input.showOwnerName === false) {
        return null;
      }
      const trimmedExplicit = input.explicitDisplayName?.trim();
      if (trimmedExplicit && trimmedExplicit.length > 0 && !trimmedExplicit.includes("@")) {
        return trimmedExplicit.slice(0, 128);
      }
      if (input.showOwnerName === true) {
        const identity = yield* shareIdentity.lookupUser(input.ownerUserId);
        if (
          identity.status === "active" &&
          identity.displayName &&
          !identity.displayName.includes("@")
        ) {
          return identity.displayName.slice(0, 128);
        }
      }
      return null;
    },
  );

  const resolveOwnerUserId = Effect.fn("ArtifactShares.resolveOwnerUserId")(function* (
    caller: EnvironmentShareCaller,
  ) {
    const rows = yield* db
      .select({ userId: relayEnvironmentLinks.userId })
      .from(relayEnvironmentLinks)
      .where(
        and(
          eq(relayEnvironmentLinks.environmentId, caller.environmentId),
          eq(relayEnvironmentLinks.environmentPublicKey, caller.environmentPublicKey),
          isNull(relayEnvironmentLinks.revokedAt),
        ),
      )
      .orderBy(desc(relayEnvironmentLinks.updatedAt))
      .limit(1)
      .pipe(Effect.mapError(mapPersistenceError("resolveOwnerUserId")));
    const row = rows[0];
    if (!row) {
      return yield* new ArtifactShareUnauthorizedError({
        reason: "Environment has no active B3 Connect user link.",
      });
    }
    return row.userId;
  });

  const enforceUserQuotas = Effect.fn("ArtifactShares.enforceUserQuotas")(function* (input: {
    readonly ownerUserId: string;
    readonly incomingBytes: number;
    readonly existingShare: { readonly shareId: string; readonly contentByteSize: number } | null;
  }) {
    const [usage] = yield* db
      .select({
        activeCount: sql<number>`count(*) filter (where ${relayArtifactShares.revokedAt} is null)::int`,
        // Unpurged revoked rows still occupy R2 storage until deletePrefix completes and clears r2_object_key.
        totalBytes: sql<number>`coalesce(sum(${relayArtifactShares.contentByteSize}) filter (where ${relayArtifactShares.revokedAt} is null or ${relayArtifactShares.r2ObjectKey} <> ''), 0)::bigint`,
      })
      .from(relayArtifactShares)
      .where(eq(relayArtifactShares.ownerUserId, input.ownerUserId))
      .pipe(Effect.mapError(mapPersistenceError("enforceUserQuotas")));

    const activeCount = Number(usage?.activeCount ?? 0);
    const totalBytes = Number(usage?.totalBytes ?? 0);

    if (input.existingShare === null && activeCount >= MAX_ARTIFACT_SHARES_PER_USER) {
      return yield* new ArtifactShareQuotaExceededError({ reason: "max_shares_exceeded" });
    }
    const projectedBytes =
      totalBytes - (input.existingShare?.contentByteSize ?? 0) + input.incomingBytes;
    if (projectedBytes > MAX_ARTIFACT_SHARE_R2_BYTES_PER_USER) {
      return yield* new ArtifactShareQuotaExceededError({ reason: "storage_quota_exceeded" });
    }
  });

  const replaceShareGrants = Effect.fn("ArtifactShares.replaceShareGrants")(function* (
    shareId: string,
    grants: ReadonlyArray<RelayShareGrant>,
    nowIso: string,
  ) {
    yield* db.delete(relayArtifactShareGrants).where(eq(relayArtifactShareGrants.shareId, shareId));
    if (grants.length === 0) return;
    const rows = yield* Effect.forEach(grants, (grant) =>
      random.uuidV4().pipe(
        Effect.map((id) => ({
          id,
          shareId,
          grantType: grant.grantType,
          principalNormalized: grant.principal,
          role: grant.role,
          createdAt: nowIso,
        })),
      ),
    );
    yield* db.insert(relayArtifactShareGrants).values(rows);
  });

  const listShareGrants = Effect.fn("ArtifactShares.listShareGrants")(function* (shareId: string) {
    const rows = yield* db
      .select({
        grantType: relayArtifactShareGrants.grantType,
        principal: relayArtifactShareGrants.principalNormalized,
        role: relayArtifactShareGrants.role,
      })
      .from(relayArtifactShareGrants)
      .where(eq(relayArtifactShareGrants.shareId, shareId));
    return rows.map((row) => ({
      grantType: row.grantType,
      principal: row.principal,
      role: row.role,
    }));
  });

  const publish = Effect.fn("ArtifactShares.publish")(function* (input: {
    readonly caller: EnvironmentShareCaller;
    readonly ownerUserId: string;
    readonly payload: RelayServerSharePublishRequest;
  }) {
    const grants = yield* normalizeAndDedupeGrants(input.payload.grants);
    yield* validateRolesForShareTarget({
      kind: input.payload.kind,
      accessMode: input.payload.accessMode,
      defaultRole: input.payload.defaultRole,
      grants,
    });
    const decoded = yield* decodeSnapshotPayload({
      kind: input.payload.kind,
      mimeType: input.payload.mimeType,
      content: input.payload.content,
      contentEncoding: input.payload.contentEncoding,
    });
    if (input.payload.kind === "canvas") {
      const validatedCanvas = validateCanvasDocument(input.payload.content);
      if (!validatedCanvas.ok) {
        return yield* new ArtifactShareValidationError({ reason: validatedCanvas.message });
      }
    }
    const contentSha256 = yield* sha256Hex(decoded.bytes);
    const ownerDisplayName = yield* resolveOwnerDisplayName({
      ownerUserId: input.ownerUserId,
      showOwnerName: input.payload.showOwnerName,
      explicitDisplayName: input.payload.ownerDisplayName,
    });
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const { shareToken, shareTokenHash } = yield* generateShareToken;
    const uploadedKeys: Array<string> = [];
    let bodyCompleted = false;

    // Pre-commit fence: if an existing canvas share is being republished (which rotates its token
    // and may restrict grants or change kind), fence the DO BEFORE committing Postgres so a DO
    // RPC failure never leaves existing sockets writable after the DB downgrade/rotation commits.
    let preFencedPublish: {
      readonly shareId: string;
      readonly updatedAt: string;
      readonly terminated: boolean;
    } | null = null;
    if (Option.isSome(canvasRoomClientOpt)) {
      const preRows = yield* db
        .select({
          shareId: relayArtifactShares.shareId,
          kind: relayArtifactShares.kind,
          updatedAt: relayArtifactShares.updatedAt,
        })
        .from(relayArtifactShares)
        .where(
          and(
            eq(relayArtifactShares.ownerUserId, input.ownerUserId),
            eq(relayArtifactShares.environmentId, input.caller.environmentId),
            eq(relayArtifactShares.environmentPublicKey, input.caller.environmentPublicKey),
            eq(relayArtifactShares.sourceArtifactId, input.payload.sourceArtifactId),
            isNull(relayArtifactShares.revokedAt),
          ),
        )
        .limit(1)
        .pipe(Effect.mapError(mapPersistenceError("publish.precheck")));
      const preExisting = preRows[0];
      if (preExisting !== undefined && preExisting.kind === "canvas") {
        if (input.payload.kind !== "canvas") {
          yield* canvasRoomClientOpt.value
            .terminate(preExisting.shareId, "artifact_kind_changed")
            .pipe(Effect.mapError(mapPersistenceError("canvasRoom.terminate")));
          preFencedPublish = {
            shareId: preExisting.shareId,
            updatedAt: preExisting.updatedAt,
            terminated: true,
          };
        } else {
          yield* canvasRoomClientOpt.value
            .enforceAccessUpdate(preExisting.shareId, {
              reason: "token_rotated",
              kind: input.payload.kind,
              ownerUserId: input.ownerUserId,
              accessMode: input.payload.accessMode,
              defaultRole: input.payload.defaultRole,
              grants,
            })
            .pipe(Effect.mapError(mapPersistenceError("canvasRoom.enforceAccessUpdate")));
          preFencedPublish = {
            shareId: preExisting.shareId,
            updatedAt: preExisting.updatedAt,
            terminated: false,
          };
        }
      }
    }

    const committed = yield* transactions
      .withTransaction(
        Effect.gen(function* () {
          yield* acquireArtifactShareOwnerLock(db, input.ownerUserId);

          const existingRows = yield* db
            .select()
            .from(relayArtifactShares)
            .where(
              and(
                eq(relayArtifactShares.ownerUserId, input.ownerUserId),
                eq(relayArtifactShares.environmentId, input.caller.environmentId),
                eq(relayArtifactShares.environmentPublicKey, input.caller.environmentPublicKey),
                eq(relayArtifactShares.sourceArtifactId, input.payload.sourceArtifactId),
                isNull(relayArtifactShares.revokedAt),
              ),
            )
            .limit(1);
          const existing = existingRows[0] ?? null;

          yield* enforceUserQuotas({
            ownerUserId: input.ownerUserId,
            incomingBytes: decoded.bytes.byteLength,
            existingShare: existing
              ? { shareId: existing.shareId, contentByteSize: existing.contentByteSize }
              : null,
          });

          const shareId = existing?.shareId ?? (yield* random.uuidV4());
          const snapshotSeq = existing ? existing.snapshotSeq + 1 : 1;
          const createdAt = existing?.createdAt ?? nowIso;
          const uploadId = yield* random.uuidV4();
          const finalR2Key = r2KeyForShareSnapshot(
            input.ownerUserId,
            shareId,
            snapshotSeq,
            uploadId,
          );

          uploadedKeys.push(finalR2Key);
          yield* objects
            .put(finalR2Key, decoded.bytes, { contentType: decoded.mimeType })
            .pipe(Effect.mapError(mapPersistenceError("publish.putR2")));

          if (existing) {
            yield* db
              .update(relayArtifactShares)
              .set({
                shareTokenHash,
                sourceProjectHash: input.payload.sourceProjectHash,
                slug: input.payload.slug,
                title: input.payload.title,
                kind: input.payload.kind,
                mimeType: decoded.mimeType,
                summary: input.payload.summary,
                tagsJson: [...input.payload.tags],
                ownerDisplayName,
                accessMode: input.payload.accessMode,
                defaultRole: input.payload.defaultRole,
                publishedVersion: input.payload.publishedVersion,
                snapshotSeq,
                contentSha256,
                contentByteSize: decoded.bytes.byteLength,
                r2ObjectKey: finalR2Key,
                updatedAt: nowIso,
              })
              .where(eq(relayArtifactShares.shareId, shareId));
          } else {
            yield* db.insert(relayArtifactShares).values({
              shareId,
              shareTokenHash,
              ownerUserId: input.ownerUserId,
              environmentId: input.caller.environmentId,
              environmentPublicKey: input.caller.environmentPublicKey,
              sourceProjectHash: input.payload.sourceProjectHash,
              sourceArtifactId: input.payload.sourceArtifactId,
              slug: input.payload.slug,
              title: input.payload.title,
              kind: input.payload.kind,
              mimeType: decoded.mimeType,
              summary: input.payload.summary,
              tagsJson: [...input.payload.tags],
              ownerDisplayName,
              accessMode: input.payload.accessMode,
              defaultRole: input.payload.defaultRole,
              publishedVersion: input.payload.publishedVersion,
              snapshotSeq,
              contentSha256,
              contentByteSize: decoded.bytes.byteLength,
              r2ObjectKey: finalR2Key,
              commentsSyncCursor: 0,
              revokedAt: null,
              takedownAt: null,
              takedownReason: null,
              createdAt,
              updatedAt: nowIso,
            });
          }
          yield* replaceShareGrants(shareId, grants, nowIso);
          bodyCompleted = true;

          return {
            shareId,
            existed: existing !== null,
            previousKind: existing?.kind ?? null,
            previousUpdatedAt: existing?.updatedAt ?? null,
            snapshotSeq,
            createdAt,
            finalR2Key,
            previousR2ObjectKey: existing?.r2ObjectKey ?? null,
          };
        }),
      )
      .pipe(
        Effect.onExit((exit) =>
          // Preserve uploaded R2 objects once the tx body finishes and enters COMMIT so an
          // interrupt or uncertain commit outcome never deletes a snapshot pointed to by Postgres.
          Exit.isSuccess(exit) || bodyCompleted || uploadedKeys.length === 0
            ? Effect.void
            : objects.delete(uploadedKeys).pipe(Effect.ignore),
        ),
        Effect.mapError((error) =>
          isArtifactShareQuotaExceededError(error) ||
          isArtifactShareValidationError(error) ||
          isArtifactSharePersistenceError(error)
            ? error
            : mapPersistenceError("publish.db")(error),
        ),
      );

    if (committed.previousR2ObjectKey && committed.previousR2ObjectKey !== committed.finalR2Key) {
      yield* objects.delete([committed.previousR2ObjectKey]).pipe(Effect.ignore);
    }

    if (committed.existed) {
      const alreadyFencedUncontended =
        preFencedPublish !== null &&
        preFencedPublish.shareId === committed.shareId &&
        preFencedPublish.updatedAt === committed.previousUpdatedAt;
      if (committed.previousKind === "canvas" && input.payload.kind !== "canvas") {
        if (
          Option.isSome(canvasRoomClientOpt) &&
          !(alreadyFencedUncontended && preFencedPublish?.terminated === true)
        ) {
          yield* canvasRoomClientOpt.value
            .terminate(committed.shareId, "artifact_kind_changed")
            .pipe(Effect.mapError(mapPersistenceError("canvasRoom.terminate")));
        }
      } else if (
        (committed.previousKind === "canvas" || input.payload.kind === "canvas") &&
        !(alreadyFencedUncontended && preFencedPublish?.terminated === false)
      ) {
        // Republishing an existing share always rotates shareTokenHash; evict all existing room sockets.
        yield* syncLatestAccessPolicyToCanvasRoom(committed.shareId, "token_rotated");
      }
    }

    return {
      shareId: committed.shareId,
      shareToken,
      accessMode: input.payload.accessMode,
      defaultRole: input.payload.defaultRole,
      grants: [...grants],
      publishedVersion: input.payload.publishedVersion,
      snapshotSeq: committed.snapshotSeq,
      contentSha256,
      contentByteSize: decoded.bytes.byteLength,
      createdAt: committed.createdAt,
      updatedAt: nowIso,
    } satisfies RelayServerSharePublishResponse;
  });

  const loadOwnedActiveShare = Effect.fn("ArtifactShares.loadOwnedActiveShare")(function* (input: {
    readonly caller: EnvironmentShareCaller;
    readonly ownerUserId: string;
    readonly shareId: string;
  }) {
    const rows = yield* db
      .select()
      .from(relayArtifactShares)
      .where(eq(relayArtifactShares.shareId, input.shareId))
      .limit(1)
      .pipe(Effect.mapError(mapPersistenceError("loadOwnedActiveShare")));
    const row = rows[0];
    if (!row) {
      return yield* new ArtifactShareNotFoundError({ reason: "share_not_found" });
    }
    if (row.ownerUserId !== input.ownerUserId) {
      return yield* new ArtifactShareForbiddenError({ reason: "owner_mismatch" });
    }
    if (
      row.environmentId !== input.caller.environmentId ||
      row.environmentPublicKey !== input.caller.environmentPublicKey ||
      row.revokedAt !== null ||
      row.takedownAt !== null
    ) {
      return yield* new ArtifactShareNotFoundError({ reason: "share_not_found" });
    }
    return row;
  });

  const updateSnapshot = Effect.fn("ArtifactShares.updateSnapshot")(function* (input: {
    readonly caller: EnvironmentShareCaller;
    readonly ownerUserId: string;
    readonly shareId: string;
    readonly payload: RelayServerShareUpdateSnapshotRequest;
  }) {
    const decoded = yield* decodeSnapshotPayload({
      kind: input.payload.kind,
      mimeType: input.payload.mimeType,
      content: input.payload.content,
      contentEncoding: input.payload.contentEncoding,
    });
    const nextGrants =
      input.payload.grants !== undefined
        ? yield* normalizeAndDedupeGrants(input.payload.grants)
        : undefined;
    const hasOwnerNameUpdate =
      input.payload.showOwnerName !== undefined || input.payload.ownerDisplayName !== undefined;
    const resolvedOwnerDisplayName = hasOwnerNameUpdate
      ? yield* resolveOwnerDisplayName({
          ownerUserId: input.ownerUserId,
          showOwnerName: input.payload.showOwnerName,
          explicitDisplayName: input.payload.ownerDisplayName,
        })
      : undefined;

    const contentSha256 = yield* sha256Hex(decoded.bytes);
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const uploadedKeys: Array<string> = [];
    let bodyCompleted = false;

    // Pre-commit fence for restrictive snapshot updates or kind changes on active canvas shares.
    let preFencedSnapshot: {
      readonly updatedAt: string;
      readonly terminated: boolean;
    } | null = null;
    if (Option.isSome(canvasRoomClientOpt)) {
      const preExisting = yield* loadOwnedActiveShare(input).pipe(
        Effect.mapError(mapTxError("updateSnapshot.precheck")),
      );
      if (preExisting.kind === "canvas") {
        const prevGrants = yield* listShareGrants(preExisting.shareId).pipe(
          Effect.mapError(mapPersistenceError("updateSnapshot.precheckGrants")),
        );
        const nextAccessMode =
          input.payload.accessMode ?? (preExisting.accessMode as ActiveShareAccessMode);
        const nextDefaultRole = input.payload.defaultRole ?? preExisting.defaultRole;
        const effectiveGrants = nextGrants !== undefined ? nextGrants : prevGrants;
        yield* validateRolesForShareTarget({
          kind: input.payload.kind,
          accessMode: nextAccessMode,
          defaultRole: nextDefaultRole,
          grants: effectiveGrants,
        });
        if (input.payload.kind !== "canvas") {
          yield* canvasRoomClientOpt.value
            .terminate(preExisting.shareId, "artifact_kind_changed")
            .pipe(Effect.mapError(mapPersistenceError("canvasRoom.terminate")));
          preFencedSnapshot = { updatedAt: preExisting.updatedAt, terminated: true };
        } else if (
          isPolicyRestriction(
            {
              kind: preExisting.kind,
              accessMode: preExisting.accessMode,
              defaultRole: preExisting.defaultRole,
              grants: prevGrants,
            },
            {
              kind: input.payload.kind,
              accessMode: nextAccessMode,
              defaultRole: nextDefaultRole,
              grants: effectiveGrants,
            },
          )
        ) {
          yield* canvasRoomClientOpt.value
            .enforceAccessUpdate(preExisting.shareId, {
              reason: "config_updated",
              kind: input.payload.kind,
              ownerUserId: preExisting.ownerUserId,
              accessMode: nextAccessMode,
              defaultRole: nextDefaultRole,
              grants: effectiveGrants,
            })
            .pipe(Effect.mapError(mapPersistenceError("canvasRoom.enforceAccessUpdate")));
          preFencedSnapshot = { updatedAt: preExisting.updatedAt, terminated: false };
        }
      }
    }

    const committed = yield* transactions
      .withTransaction(
        Effect.gen(function* () {
          yield* acquireArtifactShareOwnerLock(db, input.ownerUserId);

          const existing = yield* loadOwnedActiveShare(input);

          yield* enforceUserQuotas({
            ownerUserId: input.ownerUserId,
            incomingBytes: decoded.bytes.byteLength,
            existingShare: { shareId: existing.shareId, contentByteSize: existing.contentByteSize },
          });

          const snapshotSeq = existing.snapshotSeq + 1;
          const uploadId = yield* random.uuidV4();
          const r2ObjectKey = r2KeyForShareSnapshot(
            input.ownerUserId,
            existing.shareId,
            snapshotSeq,
            uploadId,
          );

          uploadedKeys.push(r2ObjectKey);
          yield* objects
            .put(r2ObjectKey, decoded.bytes, { contentType: decoded.mimeType })
            .pipe(Effect.mapError(mapPersistenceError("updateSnapshot.putR2")));

          const nextAccessMode =
            input.payload.accessMode ?? (existing.accessMode as ActiveShareAccessMode);
          const nextDefaultRole = input.payload.defaultRole ?? existing.defaultRole;
          const effectiveGrants =
            nextGrants !== undefined ? nextGrants : yield* listShareGrants(existing.shareId);
          yield* validateRolesForShareTarget({
            kind: input.payload.kind,
            accessMode: nextAccessMode,
            defaultRole: nextDefaultRole,
            grants: effectiveGrants,
          });
          if (input.payload.kind === "canvas") {
            const validatedCanvas = validateCanvasDocument(input.payload.content);
            if (!validatedCanvas.ok) {
              return yield* new ArtifactShareValidationError({ reason: validatedCanvas.message });
            }
          }
          const nextOwnerDisplayName = hasOwnerNameUpdate
            ? (resolvedOwnerDisplayName ?? null)
            : existing.ownerDisplayName;

          yield* db
            .update(relayArtifactShares)
            .set({
              slug: input.payload.slug,
              title: input.payload.title,
              kind: input.payload.kind,
              mimeType: decoded.mimeType,
              summary: input.payload.summary,
              tagsJson: [...input.payload.tags],
              ownerDisplayName: nextOwnerDisplayName,
              accessMode: nextAccessMode,
              defaultRole: nextDefaultRole,
              publishedVersion: input.payload.publishedVersion,
              snapshotSeq,
              contentSha256,
              contentByteSize: decoded.bytes.byteLength,
              r2ObjectKey,
              updatedAt: nowIso,
            })
            .where(eq(relayArtifactShares.shareId, existing.shareId));

          if (nextGrants !== undefined) {
            yield* replaceShareGrants(existing.shareId, nextGrants, nowIso);
          }

          const finalGrants =
            nextGrants !== undefined ? nextGrants : yield* listShareGrants(existing.shareId);
          bodyCompleted = true;

          return {
            shareId: existing.shareId,
            previousKind: existing.kind,
            previousUpdatedAt: existing.updatedAt,
            accessMode: nextAccessMode,
            defaultRole: nextDefaultRole,
            grants: finalGrants,
            snapshotSeq,
            r2ObjectKey,
            previousR2ObjectKey: existing.r2ObjectKey,
          };
        }),
      )
      .pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) || bodyCompleted || uploadedKeys.length === 0
            ? Effect.void
            : objects.delete(uploadedKeys).pipe(Effect.ignore),
        ),
        Effect.mapError(mapTxError("updateSnapshot.db")),
      );

    if (committed.previousR2ObjectKey && committed.previousR2ObjectKey !== committed.r2ObjectKey) {
      yield* objects.delete([committed.previousR2ObjectKey]).pipe(Effect.ignore);
    }

    const snapshotAlreadyFenced =
      preFencedSnapshot !== null && preFencedSnapshot.updatedAt === committed.previousUpdatedAt;
    if (committed.previousKind === "canvas" && input.payload.kind !== "canvas") {
      if (
        Option.isSome(canvasRoomClientOpt) &&
        !(snapshotAlreadyFenced && preFencedSnapshot?.terminated === true)
      ) {
        yield* canvasRoomClientOpt.value
          .terminate(committed.shareId, "artifact_kind_changed")
          .pipe(Effect.mapError(mapPersistenceError("canvasRoom.terminate")));
      }
    } else if (
      input.payload.kind === "canvas" &&
      (input.payload.accessMode !== undefined ||
        input.payload.defaultRole !== undefined ||
        input.payload.grants !== undefined) &&
      !(snapshotAlreadyFenced && preFencedSnapshot?.terminated === false)
    ) {
      yield* syncLatestAccessPolicyToCanvasRoom(committed.shareId, "config_updated");
    }

    return {
      shareId: committed.shareId,
      accessMode: committed.accessMode,
      defaultRole: committed.defaultRole,
      grants: [...committed.grants],
      publishedVersion: input.payload.publishedVersion,
      snapshotSeq: committed.snapshotSeq,
      contentSha256,
      contentByteSize: decoded.bytes.byteLength,
      updatedAt: nowIso,
    } satisfies RelayServerShareUpdateSnapshotResponse;
  });

  const updateConfig = Effect.fn("ArtifactShares.updateConfig")(function* (input: {
    readonly caller: EnvironmentShareCaller;
    readonly ownerUserId: string;
    readonly shareId: string;
    readonly payload: RelayServerShareUpdateConfigRequest;
  }) {
    const grants = yield* normalizeAndDedupeGrants(input.payload.grants);
    const ownerDisplayName = yield* resolveOwnerDisplayName({
      ownerUserId: input.ownerUserId,
      showOwnerName: input.payload.showOwnerName,
      explicitDisplayName: input.payload.ownerDisplayName,
    });
    const nowIso = DateTime.formatIso(yield* DateTime.now);

    // Pre-commit fence: when restricting access on an active canvas share (downgrading a role,
    // removing a grant, or changing accessMode), enforce on CanvasRoomObject BEFORE committing
    // Postgres so a failed DO RPC can never leave a downgraded socket open and writable.
    let preFencedConfigUpdatedAt: string | null = null;
    if (Option.isSome(canvasRoomClientOpt)) {
      const preExisting = yield* loadOwnedActiveShare(input).pipe(
        Effect.mapError(mapTxError("updateConfig.precheck")),
      );
      yield* validateRolesForShareTarget({
        kind: preExisting.kind,
        accessMode: input.payload.accessMode,
        defaultRole: input.payload.defaultRole,
        grants,
      });
      if (preExisting.kind === "canvas") {
        const prevGrants = yield* listShareGrants(preExisting.shareId).pipe(
          Effect.mapError(mapPersistenceError("updateConfig.precheckGrants")),
        );
        if (
          isPolicyRestriction(
            {
              kind: preExisting.kind,
              accessMode: preExisting.accessMode,
              defaultRole: preExisting.defaultRole,
              grants: prevGrants,
            },
            {
              kind: preExisting.kind,
              accessMode: input.payload.accessMode,
              defaultRole: input.payload.defaultRole,
              grants,
            },
          )
        ) {
          yield* canvasRoomClientOpt.value
            .enforceAccessUpdate(preExisting.shareId, {
              reason: "config_updated",
              kind: preExisting.kind,
              ownerUserId: preExisting.ownerUserId,
              accessMode: input.payload.accessMode,
              defaultRole: input.payload.defaultRole,
              grants,
            })
            .pipe(Effect.mapError(mapPersistenceError("canvasRoom.enforceAccessUpdate")));
          preFencedConfigUpdatedAt = preExisting.updatedAt;
        }
      }
    }

    const updated = yield* transactions
      .withTransaction(
        Effect.gen(function* () {
          yield* acquireArtifactShareOwnerLock(db, input.ownerUserId);
          const existing = yield* loadOwnedActiveShare(input);
          yield* validateRolesForShareTarget({
            kind: existing.kind,
            accessMode: input.payload.accessMode,
            defaultRole: input.payload.defaultRole,
            grants,
          });
          yield* db
            .update(relayArtifactShares)
            .set({
              accessMode: input.payload.accessMode,
              defaultRole: input.payload.defaultRole,
              ownerDisplayName,
              updatedAt: nowIso,
            })
            .where(eq(relayArtifactShares.shareId, existing.shareId));
          yield* replaceShareGrants(existing.shareId, grants, nowIso);
          return {
            shareId: existing.shareId,
            kind: existing.kind,
            previousUpdatedAt: existing.updatedAt,
            r2ObjectKey: existing.r2ObjectKey,
            publishedVersion: existing.publishedVersion,
          };
        }),
      )
      .pipe(Effect.mapError(mapTxError("updateConfig.db")));

    if (
      updated.kind === "canvas" &&
      (preFencedConfigUpdatedAt === null || preFencedConfigUpdatedAt !== updated.previousUpdatedAt)
    ) {
      yield* syncLatestAccessPolicyToCanvasRoom(updated.shareId, "config_updated");
    }

    return {
      shareId: updated.shareId,
      accessMode: input.payload.accessMode,
      defaultRole: input.payload.defaultRole,
      grants: [...grants],
      updatedAt: nowIso,
    } satisfies RelayServerShareUpdateConfigResponse;
  });

  const rotateToken = Effect.fn("ArtifactShares.rotateToken")(function* (input: {
    readonly caller: EnvironmentShareCaller;
    readonly ownerUserId: string;
    readonly shareId: string;
  }) {
    const { shareToken, shareTokenHash } = yield* generateShareToken;
    const nowIso = DateTime.formatIso(yield* DateTime.now);

    let preFencedRotateUpdatedAt: string | null = null;
    if (Option.isSome(canvasRoomClientOpt)) {
      const preExisting = yield* loadOwnedActiveShare(input).pipe(
        Effect.mapError((error) =>
          isArtifactShareNotFoundError(error) || isArtifactShareForbiddenError(error)
            ? error
            : mapPersistenceError("rotateToken.precheck")(error),
        ),
      );
      if (preExisting.kind === "canvas") {
        const prevGrants = yield* listShareGrants(preExisting.shareId).pipe(
          Effect.mapError(mapPersistenceError("rotateToken.precheckGrants")),
        );
        yield* canvasRoomClientOpt.value
          .enforceAccessUpdate(preExisting.shareId, {
            reason: "token_rotated",
            kind: preExisting.kind,
            ownerUserId: preExisting.ownerUserId,
            accessMode: preExisting.accessMode as ActiveShareAccessMode,
            defaultRole: preExisting.defaultRole,
            grants: prevGrants,
          })
          .pipe(Effect.mapError(mapPersistenceError("canvasRoom.enforceAccessUpdate")));
        preFencedRotateUpdatedAt = preExisting.updatedAt;
      }
    }

    const rotated = yield* transactions
      .withTransaction(
        Effect.gen(function* () {
          yield* acquireArtifactShareOwnerLock(db, input.ownerUserId);
          const existing = yield* loadOwnedActiveShare(input);
          yield* db
            .update(relayArtifactShares)
            .set({
              shareTokenHash,
              updatedAt: nowIso,
            })
            .where(eq(relayArtifactShares.shareId, existing.shareId));
          return {
            shareId: existing.shareId,
            kind: existing.kind,
            previousUpdatedAt: existing.updatedAt,
          };
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          isArtifactShareNotFoundError(error) || isArtifactShareForbiddenError(error)
            ? error
            : mapPersistenceError("rotateToken.db")(error),
        ),
      );

    if (
      rotated.kind === "canvas" &&
      (preFencedRotateUpdatedAt === null || preFencedRotateUpdatedAt !== rotated.previousUpdatedAt)
    ) {
      yield* syncLatestAccessPolicyToCanvasRoom(rotated.shareId, "token_rotated");
    }

    return {
      shareId: rotated.shareId,
      shareToken,
      updatedAt: nowIso,
    } satisfies RelayServerShareRotateResponse;
  });

  const revoke = Effect.fn("ArtifactShares.revoke")(function* (input: {
    readonly caller: EnvironmentShareCaller;
    readonly ownerUserId: string;
    readonly shareId: string;
  }) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);

    // Step 1: Under the per-owner lock, mark revoked_at FIRST and commit so viewers immediately
    // receive 404 and concurrent updateSnapshot calls abort even if the subsequent R2 purge fails.
    const state = yield* transactions
      .withTransaction(
        Effect.gen(function* () {
          yield* acquireArtifactShareOwnerLock(db, input.ownerUserId);
          const rows = yield* db
            .select({
              shareId: relayArtifactShares.shareId,
              ownerUserId: relayArtifactShares.ownerUserId,
              environmentId: relayArtifactShares.environmentId,
              environmentPublicKey: relayArtifactShares.environmentPublicKey,
              kind: relayArtifactShares.kind,
              revokedAt: relayArtifactShares.revokedAt,
              r2ObjectKey: relayArtifactShares.r2ObjectKey,
            })
            .from(relayArtifactShares)
            .where(eq(relayArtifactShares.shareId, input.shareId))
            .limit(1);
          const row = rows[0];
          if (!row) {
            return yield* new ArtifactShareNotFoundError({ reason: "share_not_found" });
          }
          if (row.ownerUserId !== input.ownerUserId) {
            return yield* new ArtifactShareForbiddenError({ reason: "owner_mismatch" });
          }
          if (
            row.environmentId !== input.caller.environmentId ||
            row.environmentPublicKey !== input.caller.environmentPublicKey
          ) {
            return yield* new ArtifactShareNotFoundError({ reason: "share_not_found" });
          }
          if (row.revokedAt === null) {
            yield* db
              .update(relayArtifactShares)
              .set({
                revokedAt: nowIso,
                updatedAt: nowIso,
              })
              .where(eq(relayArtifactShares.shareId, row.shareId));
          }
          yield* db
            .delete(relayArtifactShareComments)
            .where(eq(relayArtifactShareComments.shareId, row.shareId));
          return {
            shareId: row.shareId,
            kind: row.kind,
            needsR2Purge: row.r2ObjectKey.length > 0,
          };
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          isArtifactShareNotFoundError(error) || isArtifactShareForbiddenError(error)
            ? error
            : mapPersistenceError("revoke.markRevoked")(error),
        ),
      );

    // Synchronously evict all external and bridge sockets from CanvasRoomObject on revoke.
    if (state.kind === "canvas" && Option.isSome(canvasRoomClientOpt)) {
      yield* canvasRoomClientOpt.value
        .terminate(state.shareId, "revoked")
        .pipe(
          Effect.mapError(
            (cause) => new ArtifactSharePurgeUnavailableError({ shareId: state.shareId, cause }),
          ),
        );
    }

    if (!state.needsR2Purge) {
      return;
    }

    // Step 2: Purge all R2 objects under the share prefix. Never swallow errors: return a
    // retryable 503 so the local server keeps its binding and retries until R2 purge succeeds.
    yield* objects
      .deletePrefix(r2PrefixForShare(input.ownerUserId, state.shareId))
      .pipe(
        Effect.mapError(
          (cause) => new ArtifactSharePurgeUnavailableError({ shareId: state.shareId, cause }),
        ),
      );

    // Step 3: Record purge completion by clearing r2_object_key so storage quota is released.
    const purgedIso = DateTime.formatIso(yield* DateTime.now);
    yield* transactions
      .withTransaction(
        Effect.gen(function* () {
          yield* acquireArtifactShareOwnerLock(db, input.ownerUserId);
          yield* db
            .update(relayArtifactShares)
            .set({
              r2ObjectKey: "",
              updatedAt: purgedIso,
            })
            .where(eq(relayArtifactShares.shareId, state.shareId));
        }),
      )
      .pipe(Effect.mapError(mapPersistenceError("revoke.markPurged")));
  });

  type ShareDomainError =
    | ArtifactShareNotFoundError
    | ArtifactShareCommentNotFoundError
    | ArtifactShareSignInRequiredError
    | ArtifactShareAccessDeniedError
    | ArtifactShareIdentityUnavailableError
    | ArtifactShareValidationError
    | ArtifactShareQuotaExceededError
    | ArtifactSharePersistenceError;

  const isShareDomainError = (error: unknown): error is ShareDomainError =>
    isArtifactShareNotFoundError(error) ||
    isArtifactShareCommentNotFoundError(error) ||
    isArtifactShareSignInRequiredError(error) ||
    isArtifactShareAccessDeniedError(error) ||
    isArtifactShareIdentityUnavailableError(error) ||
    isArtifactShareValidationError(error) ||
    isArtifactShareQuotaExceededError(error) ||
    isArtifactSharePersistenceError(error);

  const mapTxPersistenceError =
    <E>(op: string) =>
    (error: E): Extract<E, ShareDomainError> | ArtifactSharePersistenceError =>
      isShareDomainError(error)
        ? (error as Extract<E, ShareDomainError>)
        : mapPersistenceError(op)(error);

  const precheckActiveShareByToken = Effect.fn("ArtifactShares.precheckActiveShareByToken")(
    function* (tokenHash: string, op: string) {
      const precheckRows = yield* db
        .select({
          shareId: relayArtifactShares.shareId,
          ownerUserId: relayArtifactShares.ownerUserId,
          revokedAt: relayArtifactShares.revokedAt,
          takedownAt: relayArtifactShares.takedownAt,
        })
        .from(relayArtifactShares)
        .where(eq(relayArtifactShares.shareTokenHash, tokenHash))
        .limit(1)
        .pipe(Effect.mapError(mapPersistenceError(op)));
      const precheck = precheckRows[0];
      if (!precheck || precheck.revokedAt !== null || precheck.takedownAt !== null) {
        return yield* new ArtifactShareNotFoundError({ reason: "not_found_or_revoked" });
      }
      return precheck;
    },
  );

  const resolveViewerRoleInTx = Effect.fn("ArtifactShares.resolveViewerRoleInTx")(function* (
    share: typeof relayArtifactShares.$inferSelect,
    identity: RelayShareIdentityAuth.ShareIdentityResult | null,
  ) {
    if (identity === null) {
      if (share.accessMode === "public") {
        return share.defaultRole as ShareEffectiveRole;
      }
      return yield* new ArtifactShareSignInRequiredError({});
    }

    let effectiveRole: ShareEffectiveRole | null = null;
    if (identity.status === "active") {
      if (identity.userId === share.ownerUserId) {
        effectiveRole = "owner";
      } else {
        const grants = yield* db
          .select({
            grantType: relayArtifactShareGrants.grantType,
            principalNormalized: relayArtifactShareGrants.principalNormalized,
            role: relayArtifactShareGrants.role,
          })
          .from(relayArtifactShareGrants)
          .where(eq(relayArtifactShareGrants.shareId, share.shareId));
        effectiveRole = resolveGrantRoleForIdentity(
          grants,
          identity.verifiedEmails,
          identity.verifiedDomains,
        );
      }
    }

    if (effectiveRole !== null) {
      return effectiveRole;
    }
    if (share.accessMode === "public") {
      return share.defaultRole;
    }
    if (identity.status === "unavailable") {
      return yield* new ArtifactShareIdentityUnavailableError({});
    }
    return yield* new ArtifactShareAccessDeniedError({});
  });

  const authorizeViewerByToken = Effect.fn("ArtifactShares.authorizeViewerByToken")(function* <
    A = undefined,
    E = never,
  >(
    tokenHash: string,
    viewerUserId: string | null,
    options: {
      readonly operation: string;
      readonly readInTx?: (ctx: {
        readonly share: typeof relayArtifactShares.$inferSelect;
        readonly effectiveRole: ShareEffectiveRole;
      }) => Effect.Effect<A, E>;
    },
  ) {
    // Quick existence check avoids calling Clerk for unknown/revoked tokens without carrying any
    // snapshot fields (such as r2ObjectKey) across the Clerk await.
    if (viewerUserId !== null) {
      yield* precheckActiveShareByToken(tokenHash, `${options.operation}.precheck`);
    }

    const identity = viewerUserId !== null ? yield* shareIdentity.lookupUser(viewerUserId) : null;

    // Load share + grants (+ optional comments) together inside one REPEATABLE READ transaction
    // AFTER Clerk resolution so concurrent updates never pair stale data with newer grants.
    return yield* transactions
      .withTransaction(
        Effect.gen(function* () {
          yield* db.execute(sql`set transaction isolation level repeatable read read only`);
          const rows = yield* db
            .select()
            .from(relayArtifactShares)
            .where(eq(relayArtifactShares.shareTokenHash, tokenHash))
            .limit(1);
          const share = rows[0];
          if (!share || share.revokedAt !== null || share.takedownAt !== null) {
            return yield* new ArtifactShareNotFoundError({ reason: "not_found_or_revoked" });
          }
          const checkedUserIds =
            viewerUserId !== null ? [share.ownerUserId, viewerUserId] : [share.ownerUserId];
          const deletedUsers = yield* db
            .select({ userId: relayAccountDeletions.userId })
            .from(relayAccountDeletions)
            .where(inArray(relayAccountDeletions.userId, checkedUserIds));
          if (deletedUsers.some((row) => row.userId === share.ownerUserId)) {
            return yield* new ArtifactShareNotFoundError({ reason: "not_found_or_revoked" });
          }
          if (viewerUserId !== null && deletedUsers.some((row) => row.userId === viewerUserId)) {
            return yield* new ArtifactShareAccessDeniedError({});
          }
          const effectiveRole = yield* resolveViewerRoleInTx(share, identity);
          const extra = options.readInTx
            ? yield* options.readInTx({ share, effectiveRole })
            : (undefined as A);
          return { share, effectiveRole, identity, extra };
        }),
      )
      .pipe(Effect.mapError(mapTxPersistenceError(`${options.operation}.tx`)));
  });

  const loadAuthorizedShareForViewer = Effect.fn("ArtifactShares.loadAuthorizedShareForViewer")(
    function* (input: { readonly token: string; readonly viewerUserId: string | null }) {
      const tokenHash = yield* sha256TextHex(input.token);
      return yield* authorizeViewerByToken(tokenHash, input.viewerUserId, {
        operation: "viewer.loadAuthorizedSnapshot",
      });
    },
  );

  const getForViewer = Effect.fn("ArtifactShares.getForViewer")(function* (input: {
    readonly token: string;
    readonly viewerUserId: string | null;
  }) {
    const { share, effectiveRole } = yield* loadAuthorizedShareForViewer(input);
    const isImage = share.kind === "image";

    let content: string | null = null;
    if (!isImage) {
      const bytes = yield* objects
        .get(share.r2ObjectKey)
        .pipe(Effect.mapError(mapPersistenceError("viewer.getR2")));
      if (bytes === null) {
        return yield* new ArtifactShareNotFoundError({ reason: "snapshot_missing" });
      }
      content = new TextDecoder().decode(bytes);
    }

    return {
      shareId: share.shareId,
      slug: share.slug,
      title: share.title,
      kind: share.kind,
      mimeType: share.mimeType,
      summary: share.summary,
      tags: [...share.tagsJson],
      ownerDisplayName: share.ownerDisplayName,
      accessMode: share.accessMode as ActiveShareAccessMode,
      effectiveRole,
      publishedVersion: share.publishedVersion,
      snapshotSeq: share.snapshotSeq,
      contentByteSize: share.contentByteSize,
      content,
      hasBlob: isImage,
      createdAt: share.createdAt,
      updatedAt: share.updatedAt,
    } satisfies RelayPublicShareViewResponse;
  });

  const getBlobForViewer = Effect.fn("ArtifactShares.getBlobForViewer")(function* (input: {
    readonly token: string;
    readonly viewerUserId: string | null;
  }) {
    const { share } = yield* loadAuthorizedShareForViewer(input);
    if (share.kind !== "image" || !isShareableImageMimeType(share.mimeType)) {
      return yield* new ArtifactShareNotFoundError({ reason: "not_an_image_share" });
    }
    const bytes = yield* objects
      .get(share.r2ObjectKey)
      .pipe(Effect.mapError(mapPersistenceError("viewer.getBlobR2")));
    if (bytes === null || !matchesRasterImageSignature(share.mimeType, bytes)) {
      return yield* new ArtifactShareNotFoundError({ reason: "blob_missing_or_invalid" });
    }
    return {
      shareId: share.shareId,
      mimeType: share.mimeType,
      bytes,
    } satisfies ViewerShareBlob;
  });

  const reportAbuse = Effect.fn("ArtifactShares.reportAbuse")(function* (input: {
    readonly token: string;
    readonly reporterUserId: string | null;
    readonly reporterIp: string;
    readonly reason: ShareReportReason;
    readonly details: string;
  }) {
    const tokenHash = yield* sha256TextHex(input.token);
    const rows = yield* db
      .select({
        shareId: relayArtifactShares.shareId,
        revokedAt: relayArtifactShares.revokedAt,
        takedownAt: relayArtifactShares.takedownAt,
      })
      .from(relayArtifactShares)
      .where(eq(relayArtifactShares.shareTokenHash, tokenHash))
      .limit(1)
      .pipe(Effect.mapError(mapPersistenceError("report.findShare")));
    const share = rows[0];
    if (!share || share.revokedAt !== null || share.takedownAt !== null) {
      return yield* new ArtifactShareNotFoundError({ reason: "not_found_or_revoked" });
    }

    const reporterIpHash = yield* sha256TextHex(input.reporterIp || "unknown");
    const reportId = yield* random.uuidV4();
    const nowIso = DateTime.formatIso(yield* DateTime.now);

    yield* db
      .insert(relayArtifactShareReports)
      .values({
        id: reportId,
        shareId: share.shareId,
        reporterUserId: input.reporterUserId,
        reporterIpHash,
        reason: input.reason,
        details: input.details.trim(),
        createdAt: nowIso,
      })
      .pipe(Effect.mapError(mapPersistenceError("report.insert")));

    return { reportId };
  });

  const resolveActiveShareIdByToken = Effect.fn("ArtifactShares.resolveActiveShareIdByToken")(
    function* (token: string, actorId?: string) {
      const tokenHash = yield* sha256TextHex(token);
      const rows = yield* db
        .select({
          shareId: relayArtifactShares.shareId,
          ownerUserId: relayArtifactShares.ownerUserId,
          revokedAt: relayArtifactShares.revokedAt,
          takedownAt: relayArtifactShares.takedownAt,
        })
        .from(relayArtifactShares)
        .where(eq(relayArtifactShares.shareTokenHash, tokenHash))
        .limit(1)
        .pipe(Effect.mapError(mapPersistenceError("comments.resolveShareId")));
      const share = rows[0];
      if (!share || share.revokedAt !== null || share.takedownAt !== null) {
        return yield* new ArtifactShareNotFoundError({ reason: "not_found_or_revoked" });
      }
      const checkedUserIds =
        actorId !== undefined ? [share.ownerUserId, actorId] : [share.ownerUserId];
      const deletedUsers = yield* db
        .select({ userId: relayAccountDeletions.userId })
        .from(relayAccountDeletions)
        .where(inArray(relayAccountDeletions.userId, checkedUserIds))
        .pipe(Effect.mapError(mapPersistenceError("comments.resolveShareId.deletions")));
      if (deletedUsers.some((row) => row.userId === share.ownerUserId)) {
        return yield* new ArtifactShareNotFoundError({ reason: "not_found_or_revoked" });
      }
      if (actorId !== undefined && deletedUsers.some((row) => row.userId === actorId)) {
        return yield* new ArtifactShareAccessDeniedError({});
      }
      return share.shareId;
    },
  );

  const listCommentsForViewer = Effect.fn("ArtifactShares.listCommentsForViewer")(
    function* (input: { readonly token: string; readonly viewerUserId: string | null }) {
      const tokenHash = yield* sha256TextHex(input.token);
      const snapshot = yield* authorizeViewerByToken(tokenHash, input.viewerUserId, {
        operation: "comments.list",
        readInTx: ({ share, effectiveRole }) =>
          db
            .select()
            .from(relayArtifactShareComments)
            .where(
              and(
                eq(relayArtifactShareComments.shareId, share.shareId),
                isNull(relayArtifactShareComments.deletedAt),
                ...(effectiveRole === "owner" ? [] : [isNull(relayArtifactShareComments.hiddenAt)]),
                or(
                  isNull(relayArtifactShareComments.parentCommentId),
                  effectiveRole === "owner"
                    ? sql`EXISTS (
                        SELECT 1 FROM relay_artifact_share_comments parent
                        WHERE parent.id = ${relayArtifactShareComments.parentCommentId}
                          AND parent.share_id = ${relayArtifactShareComments.shareId}
                          AND parent.deleted_at IS NULL
                      )`
                    : sql`EXISTS (
                        SELECT 1 FROM relay_artifact_share_comments parent
                        WHERE parent.id = ${relayArtifactShareComments.parentCommentId}
                          AND parent.share_id = ${relayArtifactShareComments.shareId}
                          AND parent.deleted_at IS NULL
                          AND parent.hidden_at IS NULL
                      )`,
                ),
              ),
            )
            .orderBy(
              asc(relayArtifactShareComments.createdAt),
              asc(relayArtifactShareComments.seq),
            ),
      });

      const isSignedIn = input.viewerUserId !== null && snapshot.identity?.status === "active";
      const canComment =
        isSignedIn &&
        (snapshot.effectiveRole === "owner" ||
          snapshot.effectiveRole === "editor" ||
          snapshot.effectiveRole === "commenter");

      return {
        shareId: snapshot.share.shareId,
        effectiveRole: snapshot.effectiveRole,
        canComment,
        isSignedIn,
        publishedVersion: snapshot.share.publishedVersion,
        snapshotSeq: snapshot.share.snapshotSeq,
        comments: snapshot.extra.map((row) =>
          toPublicShareComment(row, {
            effectiveRole: snapshot.effectiveRole,
            viewerUserId: isSignedIn ? input.viewerUserId : null,
            ownerUserId: snapshot.share.ownerUserId,
          }),
        ),
      } satisfies RelayPublicShareCommentsListResponse;
    },
  );

  const withAuthorizedCommentMutation = Effect.fn("ArtifactShares.withAuthorizedCommentMutation")(
    function* <A, E>(
      input: {
        readonly token: string;
        readonly viewerUserId: string;
        readonly operation: string;
        readonly requireOwnerOnly?: boolean;
      },
      run: (ctx: {
        readonly share: typeof relayArtifactShares.$inferSelect;
        readonly effectiveRole: ShareEffectiveRole;
        readonly identity: Extract<
          RelayShareIdentityAuth.ShareIdentityResult,
          { readonly status: "active" }
        >;
      }) => Effect.Effect<A, E>,
    ) {
      const tokenHash = yield* sha256TextHex(input.token);
      const precheck = yield* precheckActiveShareByToken(tokenHash, `${input.operation}.precheck`);
      const identity = yield* shareIdentity.lookupUser(input.viewerUserId);
      if (identity.status === "unavailable") {
        return yield* new ArtifactShareIdentityUnavailableError({});
      }
      if (identity.status === "blocked") {
        return yield* new ArtifactShareAccessDeniedError({});
      }

      return yield* transactions
        .withTransaction(
          Effect.gen(function* () {
            yield* acquireArtifactShareOwnerLock(db, precheck.ownerUserId);

            const shareRows = yield* db
              .select()
              .from(relayArtifactShares)
              .where(eq(relayArtifactShares.shareTokenHash, tokenHash))
              .limit(1);
            const share = shareRows[0];
            if (
              !share ||
              share.revokedAt !== null ||
              share.takedownAt !== null ||
              share.ownerUserId !== precheck.ownerUserId
            ) {
              return yield* new ArtifactShareNotFoundError({ reason: "not_found_or_revoked" });
            }

            const effectiveRole = yield* resolveViewerRoleInTx(share, identity);
            const allowed = input.requireOwnerOnly
              ? effectiveRole === "owner"
              : effectiveRole === "owner" ||
                effectiveRole === "editor" ||
                effectiveRole === "commenter";
            if (!allowed) {
              return yield* new ArtifactShareAccessDeniedError({});
            }

            return yield* run({ share, effectiveRole, identity });
          }),
        )
        .pipe(Effect.mapError(mapTxPersistenceError(`${input.operation}.tx`)));
    },
  );

  const createCommentForViewer = Effect.fn("ArtifactShares.createCommentForViewer")(
    function* (input: {
      readonly token: string;
      readonly viewerUserId: string;
      readonly payload: RelayPublicShareCommentCreateRequest;
    }) {
      const body = input.payload.body.trim();
      if (body.length === 0 || body.length > MAX_ARTIFACT_SHARE_COMMENT_BODY_LENGTH) {
        return yield* new ArtifactShareValidationError({
          reason: `Comment body must be between 1 and ${MAX_ARTIFACT_SHARE_COMMENT_BODY_LENGTH} characters.`,
        });
      }

      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const commentId = yield* random.uuidV4();

      const committed = yield* withAuthorizedCommentMutation(
        { token: input.token, viewerUserId: input.viewerUserId, operation: "comments.create" },
        ({ share, effectiveRole, identity }) =>
          Effect.gen(function* () {
            const [countRow] = yield* db
              .select({ count: sql<number>`count(*)::int` })
              .from(relayArtifactShareComments)
              .where(eq(relayArtifactShareComments.shareId, share.shareId));
            if (Number(countRow?.count ?? 0) >= MAX_ARTIFACT_SHARE_COMMENTS_PER_SHARE) {
              return yield* new ArtifactShareQuotaExceededError({
                reason: "max_comments_exceeded",
              });
            }

            const parentCommentId = input.payload.parentCommentId?.trim() || null;
            let anchorKind: ShareCommentAnchorKind;
            let elementSelector: string | null = null;
            let artifactVersion = share.publishedVersion;
            let anchorQuote = "";
            let anchorPrefixContext = "";
            let anchorSuffixContext = "";
            let anchorStartOffset = 0;
            let anchorEndOffset = 0;

            if (parentCommentId !== null) {
              const parentRows = yield* db
                .select()
                .from(relayArtifactShareComments)
                .where(
                  and(
                    eq(relayArtifactShareComments.id, parentCommentId),
                    eq(relayArtifactShareComments.shareId, share.shareId),
                  ),
                )
                .limit(1);
              const parent = parentRows[0];
              if (
                !parent ||
                parent.deletedAt !== null ||
                (effectiveRole !== "owner" && parent.hiddenAt !== null)
              ) {
                return yield* new ArtifactShareCommentNotFoundError({ reason: "parent_not_found" });
              }
              if (parent.parentCommentId !== null) {
                return yield* new ArtifactShareValidationError({
                  reason: "Replies can only target top-level comment threads.",
                });
              }
              anchorKind = parent.anchorKind;
              elementSelector = parent.elementSelector;
              artifactVersion = parent.artifactVersion;
              anchorQuote = parent.anchorQuote;
              anchorPrefixContext = parent.anchorPrefixContext;
              anchorSuffixContext = parent.anchorSuffixContext;
              anchorStartOffset = parent.anchorStartOffset;
              anchorEndOffset = parent.anchorEndOffset;
            } else {
              if (
                input.payload.artifactVersion !== undefined &&
                input.payload.artifactVersion !== share.publishedVersion
              ) {
                return yield* new ArtifactShareValidationError({
                  reason: "version_mismatch",
                  publishedVersion: share.publishedVersion,
                });
              }
              artifactVersion = share.publishedVersion;
              const requestedAnchorKind: ShareCommentAnchorKind =
                input.payload.anchorKind ??
                (share.kind === "markdown" && (input.payload.quote?.trim().length ?? 0) > 0
                  ? "text_range"
                  : "document");
              if (requestedAnchorKind === "text_range" && share.kind !== "markdown") {
                return yield* new ArtifactShareValidationError({
                  reason: "Inline text anchors are only supported on Markdown artifacts.",
                });
              }
              if (
                requestedAnchorKind === "element" &&
                share.kind !== "html" &&
                share.kind !== "canvas"
              ) {
                return yield* new ArtifactShareValidationError({
                  reason: "Element anchors are only supported on HTML and canvas artifacts.",
                });
              }
              anchorKind = requestedAnchorKind;
              if (anchorKind === "text_range") {
                const quote = input.payload.quote ?? "";
                const startOffset = input.payload.startOffset ?? 0;
                const endOffset = input.payload.endOffset ?? 0;
                if (
                  quote.trim().length === 0 ||
                  quote.length > MAX_ARTIFACT_SHARE_COMMENT_QUOTE_LENGTH
                ) {
                  return yield* new ArtifactShareValidationError({
                    reason: "Inline comments require a non-empty text quote.",
                  });
                }
                if (startOffset < 0 || endOffset <= startOffset) {
                  return yield* new ArtifactShareValidationError({
                    reason: "Inline comment offsets must satisfy endOffset > startOffset >= 0.",
                  });
                }
                anchorQuote = quote;
                anchorPrefixContext = (input.payload.prefixContext ?? "").slice(
                  0,
                  MAX_ARTIFACT_SHARE_COMMENT_CONTEXT_LENGTH,
                );
                anchorSuffixContext = (input.payload.suffixContext ?? "").slice(
                  0,
                  MAX_ARTIFACT_SHARE_COMMENT_CONTEXT_LENGTH,
                );
                anchorStartOffset = startOffset;
                anchorEndOffset = endOffset;
              } else if (anchorKind === "element") {
                const selector = input.payload.elementSelector;
                const quote = input.payload.quote ?? "";
                if (
                  selector === undefined ||
                  hasControlChars(selector) ||
                  !isValidArtifactCommentAnchor({
                    anchorKind: "element",
                    elementSelector: selector,
                    quote,
                    startOffset: 0,
                    endOffset: 0,
                  })
                ) {
                  return yield* new ArtifactShareValidationError({
                    reason: "Element comments require a valid element selector and quote.",
                  });
                }
                elementSelector = selector;
                anchorQuote = quote;
                anchorPrefixContext = "";
                anchorSuffixContext = "";
                anchorStartOffset = 0;
                anchorEndOffset = 0;
              }
            }

            const authorDisplayName = resolveCommentAuthorDisplayName(
              identity,
              effectiveRole === "owner",
            );
            const authorEmail = resolvePrimaryVerifiedEmail(identity);

            const [inserted] = yield* db
              .insert(relayArtifactShareComments)
              .values({
                id: commentId,
                shareId: share.shareId,
                seq: nextCommentSeqSql(),
                parentCommentId,
                origin: "external",
                artifactVersion,
                anchorKind,
                elementSelector,
                anchorQuote,
                anchorPrefixContext,
                anchorSuffixContext,
                anchorStartOffset,
                anchorEndOffset,
                authorUserId: identity.userId,
                authorDisplayName,
                authorEmail,
                body,
                resolvedAt: null,
                resolvedBy: null,
                hiddenAt: null,
                hiddenBy: null,
                deletedAt: null,
                deletedBy: null,
                hubSyncedAt: null,
                createdAt: nowIso,
                updatedAt: nowIso,
              })
              .returning();
            if (!inserted) {
              return yield* mapPersistenceError("comments.create.returning")(
                new Error("Inserted comment row was not returned"),
              );
            }
            return { share, effectiveRole, inserted };
          }),
      );

      yield* fireSyncHint({
        ownerUserId: committed.share.ownerUserId,
        environmentId: committed.share.environmentId,
        environmentPublicKey: committed.share.environmentPublicKey,
        shareId: committed.share.shareId,
        latestSeq: Number(committed.inserted.seq),
      });

      return toPublicShareComment(committed.inserted, {
        effectiveRole: committed.effectiveRole,
        viewerUserId: input.viewerUserId,
        ownerUserId: committed.share.ownerUserId,
      });
    },
  );

  const resolveCommentForViewer = Effect.fn("ArtifactShares.resolveCommentForViewer")(
    function* (input: {
      readonly token: string;
      readonly viewerUserId: string;
      readonly commentId: string;
      readonly resolved: boolean;
    }) {
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const committed = yield* withAuthorizedCommentMutation(
        { token: input.token, viewerUserId: input.viewerUserId, operation: "comments.resolve" },
        ({ share, effectiveRole, identity }) =>
          Effect.gen(function* () {
            const existingRows = yield* db
              .select()
              .from(relayArtifactShareComments)
              .where(
                and(
                  eq(relayArtifactShareComments.id, input.commentId),
                  eq(relayArtifactShareComments.shareId, share.shareId),
                ),
              )
              .limit(1);
            const existing = existingRows[0];
            if (
              !existing ||
              existing.deletedAt !== null ||
              (effectiveRole !== "owner" && existing.hiddenAt !== null)
            ) {
              return yield* new ArtifactShareCommentNotFoundError({ reason: "comment_not_found" });
            }
            if (existing.parentCommentId !== null) {
              return yield* new ArtifactShareValidationError({
                reason: "Only top-level comment threads can be resolved or reopened.",
              });
            }
            if (effectiveRole !== "owner" && existing.authorUserId !== identity.userId) {
              return yield* new ArtifactShareAccessDeniedError({});
            }

            const resolvedBy = input.resolved
              ? resolveCommentAuthorDisplayName(identity, effectiveRole === "owner")
              : null;
            const [updated] = yield* db
              .update(relayArtifactShareComments)
              .set({
                resolvedAt: input.resolved ? nowIso : null,
                resolvedBy,
                seq: nextCommentSeqSql(),
                updatedAt: nowIso,
              })
              .where(eq(relayArtifactShareComments.id, existing.id))
              .returning();
            if (!updated) {
              return yield* mapPersistenceError("comments.resolve.returning")(
                new Error("Updated comment row was not returned"),
              );
            }
            return { share, effectiveRole, updated };
          }),
      );

      yield* fireSyncHint({
        ownerUserId: committed.share.ownerUserId,
        environmentId: committed.share.environmentId,
        environmentPublicKey: committed.share.environmentPublicKey,
        shareId: committed.share.shareId,
        latestSeq: Number(committed.updated.seq),
      });

      return toPublicShareComment(committed.updated, {
        effectiveRole: committed.effectiveRole,
        viewerUserId: input.viewerUserId,
        ownerUserId: committed.share.ownerUserId,
      });
    },
  );

  const deleteCommentForViewer = Effect.fn("ArtifactShares.deleteCommentForViewer")(
    function* (input: {
      readonly token: string;
      readonly viewerUserId: string;
      readonly commentId: string;
    }) {
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const committed = yield* withAuthorizedCommentMutation(
        { token: input.token, viewerUserId: input.viewerUserId, operation: "comments.delete" },
        ({ share, effectiveRole, identity }) =>
          Effect.gen(function* () {
            const existingRows = yield* db
              .select()
              .from(relayArtifactShareComments)
              .where(
                and(
                  eq(relayArtifactShareComments.id, input.commentId),
                  eq(relayArtifactShareComments.shareId, share.shareId),
                ),
              )
              .limit(1);
            const existing = existingRows[0];
            if (
              !existing ||
              existing.deletedAt !== null ||
              (effectiveRole !== "owner" && existing.hiddenAt !== null)
            ) {
              return yield* new ArtifactShareCommentNotFoundError({ reason: "comment_not_found" });
            }
            if (effectiveRole !== "owner" && existing.authorUserId !== identity.userId) {
              return yield* new ArtifactShareAccessDeniedError({});
            }

            const [updated] = yield* db
              .update(relayArtifactShareComments)
              .set({
                body: "",
                deletedAt: nowIso,
                deletedBy: identity.userId,
                seq: nextCommentSeqSql(),
                updatedAt: nowIso,
              })
              .where(eq(relayArtifactShareComments.id, existing.id))
              .returning();
            if (!updated) {
              return yield* mapPersistenceError("comments.delete.returning")(
                new Error("Deleted comment row was not returned"),
              );
            }
            return { share, latestSeq: Number(updated.seq) };
          }),
      );

      yield* fireSyncHint({
        ownerUserId: committed.share.ownerUserId,
        environmentId: committed.share.environmentId,
        environmentPublicKey: committed.share.environmentPublicKey,
        shareId: committed.share.shareId,
        latestSeq: committed.latestSeq,
      });
    },
  );

  const moderateCommentForViewer = Effect.fn("ArtifactShares.moderateCommentForViewer")(
    function* (input: {
      readonly token: string;
      readonly viewerUserId: string;
      readonly commentId: string;
      readonly action: ShareCommentModerationAction;
    }) {
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const committed = yield* withAuthorizedCommentMutation(
        {
          token: input.token,
          viewerUserId: input.viewerUserId,
          operation: "comments.moderate",
          requireOwnerOnly: true,
        },
        ({ share, identity }) =>
          Effect.gen(function* () {
            const existingRows = yield* db
              .select()
              .from(relayArtifactShareComments)
              .where(
                and(
                  eq(relayArtifactShareComments.id, input.commentId),
                  eq(relayArtifactShareComments.shareId, share.shareId),
                ),
              )
              .limit(1);
            const existing = existingRows[0];
            if (!existing || existing.deletedAt !== null) {
              return yield* new ArtifactShareCommentNotFoundError({ reason: "comment_not_found" });
            }

            const patch =
              input.action === "hide"
                ? { hiddenAt: nowIso, hiddenBy: identity.userId }
                : input.action === "unhide"
                  ? { hiddenAt: null, hiddenBy: null }
                  : { body: "", deletedAt: nowIso, deletedBy: identity.userId };

            const [updated] = yield* db
              .update(relayArtifactShareComments)
              .set({
                ...patch,
                seq: nextCommentSeqSql(),
                updatedAt: nowIso,
              })
              .where(eq(relayArtifactShareComments.id, existing.id))
              .returning();
            if (!updated) {
              return yield* mapPersistenceError("comments.moderate.returning")(
                new Error("Moderated comment row was not returned"),
              );
            }
            return { share, updated };
          }),
      );

      yield* fireSyncHint({
        ownerUserId: committed.share.ownerUserId,
        environmentId: committed.share.environmentId,
        environmentPublicKey: committed.share.environmentPublicKey,
        shareId: committed.share.shareId,
        latestSeq: Number(committed.updated.seq),
      });

      return toPublicShareComment(committed.updated, {
        effectiveRole: "owner",
        viewerUserId: input.viewerUserId,
        ownerUserId: committed.share.ownerUserId,
      });
    },
  );

  const pullCommentsForServer = Effect.fn("ArtifactShares.pullCommentsForServer")(
    function* (input: {
      readonly caller: EnvironmentShareCaller;
      readonly ownerUserId: string;
      readonly afterSeq: number;
      readonly limit?: number | undefined;
      readonly shareId?: string | undefined;
    }) {
      const safeAfterSeq = Number.isFinite(input.afterSeq)
        ? Math.max(0, Math.trunc(input.afterSeq))
        : 0;
      const clampedLimit = Math.min(
        MAX_ARTIFACT_SHARE_COMMENT_PULL_LIMIT,
        Math.max(1, Math.trunc(input.limit ?? MAX_ARTIFACT_SHARE_COMMENT_PULL_LIMIT)),
      );

      if (input.shareId !== undefined) {
        yield* loadOwnedActiveShare({
          caller: input.caller,
          ownerUserId: input.ownerUserId,
          shareId: input.shareId,
        });
      }

      const conditions = [
        eq(relayArtifactShares.ownerUserId, input.ownerUserId),
        eq(relayArtifactShares.environmentId, input.caller.environmentId),
        eq(relayArtifactShares.environmentPublicKey, input.caller.environmentPublicKey),
        isNull(relayArtifactShares.revokedAt),
        isNull(relayArtifactShares.takedownAt),
        gt(relayArtifactShareComments.seq, safeAfterSeq),
      ];
      if (input.shareId !== undefined) {
        conditions.push(eq(relayArtifactShareComments.shareId, input.shareId));
      }

      const rows = yield* db
        .select({
          comment: relayArtifactShareComments,
          sourceArtifactId: relayArtifactShares.sourceArtifactId,
        })
        .from(relayArtifactShareComments)
        .innerJoin(
          relayArtifactShares,
          eq(relayArtifactShares.shareId, relayArtifactShareComments.shareId),
        )
        .where(and(...conditions))
        .orderBy(asc(relayArtifactShareComments.seq))
        .limit(clampedLimit + 1)
        .pipe(Effect.mapError(mapPersistenceError("server.pullComments")));

      const hasMore = rows.length > clampedLimit;
      const page = hasMore ? rows.slice(0, clampedLimit) : rows;
      const lastPageEntry = page[page.length - 1];
      const nextAfterSeq = lastPageEntry ? Number(lastPageEntry.comment.seq) : safeAfterSeq;

      // Resolving/hiding/deleting a root bumps its seq past its replies, so a page can include
      // replies before their root appears. Hydrate any referenced parent roots with seq > nextAfterSeq
      // and return roots before replies so callers never receive stranded orphan replies.
      const pageIds = new Set(page.map((entry) => entry.comment.id));
      const missingParentIds = Array.from(
        new Set(
          page
            .map((entry) => entry.comment.parentCommentId)
            .filter((parentId): parentId is string => parentId !== null && !pageIds.has(parentId)),
        ),
      );

      let hydratedParents: typeof page = [];
      if (missingParentIds.length > 0) {
        hydratedParents = yield* db
          .select({
            comment: relayArtifactShareComments,
            sourceArtifactId: relayArtifactShares.sourceArtifactId,
          })
          .from(relayArtifactShareComments)
          .innerJoin(
            relayArtifactShares,
            eq(relayArtifactShares.shareId, relayArtifactShareComments.shareId),
          )
          .where(
            and(
              eq(relayArtifactShares.ownerUserId, input.ownerUserId),
              eq(relayArtifactShares.environmentId, input.caller.environmentId),
              eq(relayArtifactShares.environmentPublicKey, input.caller.environmentPublicKey),
              isNull(relayArtifactShares.revokedAt),
              isNull(relayArtifactShares.takedownAt),
              inArray(relayArtifactShareComments.id, missingParentIds),
              gt(relayArtifactShareComments.seq, nextAfterSeq),
            ),
          )
          .orderBy(asc(relayArtifactShareComments.seq))
          .pipe(Effect.mapError(mapPersistenceError("server.pullComments.parents")));
      }

      const pageRoots = page.filter((entry) => entry.comment.parentCommentId === null);
      const pageReplies = page.filter((entry) => entry.comment.parentCommentId !== null);
      const ordered = [...hydratedParents, ...pageRoots, ...pageReplies];
      const comments = ordered.map((entry) =>
        toServerShareComment(entry.comment, entry.sourceArtifactId),
      );
      return {
        comments,
        nextAfterSeq,
        hasMore,
      } satisfies RelayServerShareCommentsPullResponse;
    },
  );

  const pushOwnerReplyForServer = Effect.fn("ArtifactShares.pushOwnerReplyForServer")(
    function* (input: {
      readonly caller: EnvironmentShareCaller;
      readonly ownerUserId: string;
      readonly shareId: string;
      readonly payload: RelayServerShareCommentReplyRequest;
    }) {
      const body = input.payload.body.trim();
      if (body.length === 0 || body.length > MAX_ARTIFACT_SHARE_COMMENT_BODY_LENGTH) {
        return yield* new ArtifactShareValidationError({
          reason: `Reply body must be between 1 and ${MAX_ARTIFACT_SHARE_COMMENT_BODY_LENGTH} characters.`,
        });
      }
      const explicitDisplayName = input.payload.authorDisplayName?.trim();
      const resolvedDisplayName =
        explicitDisplayName && explicitDisplayName.length > 0 && !explicitDisplayName.includes("@")
          ? explicitDisplayName.slice(0, 128)
          : null;
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const commentId = yield* random.uuidV4();

      const committed = yield* transactions
        .withTransaction(
          Effect.gen(function* () {
            yield* acquireArtifactShareOwnerLock(db, input.ownerUserId);
            const share = yield* loadOwnedActiveShare(input);

            const [countRow] = yield* db
              .select({ count: sql<number>`count(*)::int` })
              .from(relayArtifactShareComments)
              .where(eq(relayArtifactShareComments.shareId, share.shareId));
            if (Number(countRow?.count ?? 0) >= MAX_ARTIFACT_SHARE_COMMENTS_PER_SHARE) {
              return yield* new ArtifactShareQuotaExceededError({
                reason: "max_comments_exceeded",
              });
            }

            const parentRows = yield* db
              .select()
              .from(relayArtifactShareComments)
              .where(
                and(
                  eq(relayArtifactShareComments.id, input.payload.parentCommentId),
                  eq(relayArtifactShareComments.shareId, share.shareId),
                ),
              )
              .limit(1);
            const parent = parentRows[0];
            if (!parent || parent.deletedAt !== null) {
              return yield* new ArtifactShareCommentNotFoundError({ reason: "parent_not_found" });
            }
            if (parent.parentCommentId !== null) {
              return yield* new ArtifactShareValidationError({
                reason: "Owner replies must target a top-level shared thread.",
              });
            }

            const displayName = resolvedDisplayName ?? share.ownerDisplayName ?? "Owner";
            const [inserted] = yield* db
              .insert(relayArtifactShareComments)
              .values({
                id: commentId,
                shareId: share.shareId,
                seq: nextCommentSeqSql(),
                parentCommentId: parent.id,
                origin: "hub",
                artifactVersion: parent.artifactVersion,
                anchorKind: parent.anchorKind,
                elementSelector: parent.elementSelector,
                anchorQuote: parent.anchorQuote,
                anchorPrefixContext: parent.anchorPrefixContext,
                anchorSuffixContext: parent.anchorSuffixContext,
                anchorStartOffset: parent.anchorStartOffset,
                anchorEndOffset: parent.anchorEndOffset,
                authorUserId: input.ownerUserId,
                authorDisplayName: displayName,
                authorEmail: null,
                body,
                resolvedAt: null,
                resolvedBy: null,
                hiddenAt: null,
                hiddenBy: null,
                deletedAt: null,
                deletedBy: null,
                hubSyncedAt: nowIso,
                createdAt: nowIso,
                updatedAt: nowIso,
              })
              .returning();
            if (!inserted) {
              return yield* mapPersistenceError("server.ownerReply.returning")(
                new Error("Inserted owner reply row was not returned"),
              );
            }
            return { share, inserted };
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            isArtifactShareNotFoundError(error) ||
            isArtifactShareCommentNotFoundError(error) ||
            isArtifactShareForbiddenError(error) ||
            isArtifactShareValidationError(error) ||
            isArtifactShareQuotaExceededError(error) ||
            isArtifactSharePersistenceError(error)
              ? error
              : mapPersistenceError("server.ownerReply.tx")(error),
          ),
        );

      return toServerShareComment(committed.inserted, committed.share.sourceArtifactId);
    },
  );

  const pushOwnerResolveForServer = Effect.fn("ArtifactShares.pushOwnerResolveForServer")(
    function* (input: {
      readonly caller: EnvironmentShareCaller;
      readonly ownerUserId: string;
      readonly shareId: string;
      readonly commentId: string;
      readonly resolved: boolean;
      readonly resolvedBy?: string | null | undefined;
    }) {
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const committed = yield* transactions
        .withTransaction(
          Effect.gen(function* () {
            yield* acquireArtifactShareOwnerLock(db, input.ownerUserId);
            const share = yield* loadOwnedActiveShare(input);

            const existingRows = yield* db
              .select()
              .from(relayArtifactShareComments)
              .where(
                and(
                  eq(relayArtifactShareComments.id, input.commentId),
                  eq(relayArtifactShareComments.shareId, share.shareId),
                ),
              )
              .limit(1);
            const existing = existingRows[0];
            if (!existing || existing.deletedAt !== null) {
              return yield* new ArtifactShareCommentNotFoundError({ reason: "comment_not_found" });
            }
            if (existing.parentCommentId !== null) {
              return yield* new ArtifactShareValidationError({
                reason: "Only top-level shared threads can be resolved or reopened.",
              });
            }

            const explicitResolvedBy = input.resolvedBy?.trim();
            const safeResolvedBy = input.resolved
              ? explicitResolvedBy &&
                explicitResolvedBy.length > 0 &&
                !explicitResolvedBy.includes("@")
                ? explicitResolvedBy.slice(0, 128)
                : (share.ownerDisplayName ?? "Owner")
              : null;

            const [updated] = yield* db
              .update(relayArtifactShareComments)
              .set({
                resolvedAt: input.resolved ? nowIso : null,
                resolvedBy: safeResolvedBy,
                seq: nextCommentSeqSql(),
                updatedAt: nowIso,
              })
              .where(eq(relayArtifactShareComments.id, existing.id))
              .returning();
            if (!updated) {
              return yield* mapPersistenceError("server.ownerResolve.returning")(
                new Error("Updated comment row was not returned"),
              );
            }
            return { share, updated };
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            isArtifactShareNotFoundError(error) ||
            isArtifactShareCommentNotFoundError(error) ||
            isArtifactShareForbiddenError(error) ||
            isArtifactShareValidationError(error) ||
            isArtifactSharePersistenceError(error)
              ? error
              : mapPersistenceError("server.ownerResolve.tx")(error),
          ),
        );

      return toServerShareComment(committed.updated, committed.share.sourceArtifactId);
    },
  );

  const pushOwnerModerateForServer = Effect.fn("ArtifactShares.pushOwnerModerateForServer")(
    function* (input: {
      readonly caller: EnvironmentShareCaller;
      readonly ownerUserId: string;
      readonly shareId: string;
      readonly commentId: string;
      readonly action: ShareCommentModerationAction;
    }) {
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const committed = yield* transactions
        .withTransaction(
          Effect.gen(function* () {
            yield* acquireArtifactShareOwnerLock(db, input.ownerUserId);
            const share = yield* loadOwnedActiveShare(input);

            const existingRows = yield* db
              .select()
              .from(relayArtifactShareComments)
              .where(
                and(
                  eq(relayArtifactShareComments.id, input.commentId),
                  eq(relayArtifactShareComments.shareId, share.shareId),
                ),
              )
              .limit(1);
            const existing = existingRows[0];
            if (!existing || existing.deletedAt !== null) {
              return yield* new ArtifactShareCommentNotFoundError({ reason: "comment_not_found" });
            }

            const patch =
              input.action === "hide"
                ? { hiddenAt: nowIso, hiddenBy: input.ownerUserId }
                : input.action === "unhide"
                  ? { hiddenAt: null, hiddenBy: null }
                  : { body: "", deletedAt: nowIso, deletedBy: input.ownerUserId };

            const [updated] = yield* db
              .update(relayArtifactShareComments)
              .set({
                ...patch,
                seq: nextCommentSeqSql(),
                updatedAt: nowIso,
              })
              .where(eq(relayArtifactShareComments.id, existing.id))
              .returning();
            if (!updated) {
              return yield* mapPersistenceError("server.ownerModerate.returning")(
                new Error("Moderated comment row was not returned"),
              );
            }
            return { share, updated };
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            isArtifactShareNotFoundError(error) ||
            isArtifactShareCommentNotFoundError(error) ||
            isArtifactShareForbiddenError(error) ||
            isArtifactSharePersistenceError(error)
              ? error
              : mapPersistenceError("server.ownerModerate.tx")(error),
          ),
        );

      return toServerShareComment(committed.updated, committed.share.sourceArtifactId);
    },
  );

  const authorizeCanvasRoomForViewer = Effect.fn("ArtifactShares.authorizeCanvasRoomForViewer")(
    function* (input: { readonly token: string; readonly viewerUserId: string | null }) {
      if (input.viewerUserId === null) {
        return yield* new ArtifactShareSignInRequiredError({});
      }
      const tokenHash = yield* sha256TextHex(input.token);
      const precheck = yield* precheckActiveShareByToken(tokenHash, "canvasRoom.precheck");
      // Read the Durable Object's grantEpoch BEFORE Postgres authorization so any concurrent
      // grant downgrade/revoke bumps the DO past this epoch and rejects the minted ticket.
      let grantEpoch = 1;
      if (Option.isSome(canvasRoomClientOpt)) {
        const fetchedEpoch = yield* canvasRoomClientOpt.value
          .getGrantEpoch(precheck.shareId)
          .pipe(Effect.mapError(mapPersistenceError("canvasRoom.getGrantEpoch")));
        if (fetchedEpoch === null) {
          return yield* new ArtifactShareNotFoundError({ reason: "room_terminated" });
        }
        grantEpoch = fetchedEpoch;
      }

      const snapshot = yield* authorizeViewerByToken(tokenHash, input.viewerUserId, {
        operation: "canvasRoom.authorizeViewer",
        readInTx: Effect.fn("ArtifactShares.authorizeCanvasRoomForViewer.readInTx")(function* ({
          share,
        }) {
          if (share.kind !== "canvas") {
            return yield* new ArtifactShareValidationError({
              reason: "Live canvas rooms are only supported on canvas artifacts.",
            });
          }
          const grants = yield* listShareGrants(share.shareId);
          if (
            !shareHasEditorAccess({
              kind: share.kind,
              accessMode: share.accessMode as ActiveShareAccessMode,
              defaultRole: share.defaultRole,
              grants,
            })
          ) {
            return yield* new ArtifactShareAccessDeniedError({});
          }
          return grants;
        }),
      });

      if (snapshot.identity === null || snapshot.identity.status !== "active") {
        return yield* new ArtifactShareAccessDeniedError({});
      }
      const activeIdentity = snapshot.identity;
      return {
        shareId: snapshot.share.shareId,
        ownerUserId: snapshot.share.ownerUserId,
        effectiveRole: snapshot.effectiveRole,
        actorId: activeIdentity.userId,
        actorLabel: resolveCommentAuthorDisplayName(
          activeIdentity,
          snapshot.effectiveRole === "owner",
        ),
        email: resolvePrimaryVerifiedEmail(activeIdentity),
        verifiedEmails: [...activeIdentity.verifiedEmails].toSorted(),
        verifiedDomains: [...activeIdentity.verifiedDomains].toSorted(),
        grantEpoch,
      } satisfies ViewerCanvasRoomAuthorization;
    },
  );

  const authorizeCanvasBridgeForServer = Effect.fn("ArtifactShares.authorizeCanvasBridgeForServer")(
    function* (input: {
      readonly caller: EnvironmentShareCaller;
      readonly ownerUserId: string;
      readonly shareId: string;
      readonly requireEditorEnabled?: boolean;
    }) {
      const share = yield* loadOwnedActiveShare(input);
      if (share.kind !== "canvas") {
        return yield* new ArtifactShareValidationError({
          reason: `Canvas live bridge requires a canvas artifact share (got '${share.kind}').`,
        });
      }
      const grants = yield* listShareGrants(share.shareId).pipe(
        Effect.mapError(mapPersistenceError("canvasBridge.listGrants")),
      );
      const editorEnabled = shareHasEditorAccess({
        kind: share.kind,
        accessMode: share.accessMode as ActiveShareAccessMode,
        defaultRole: share.defaultRole,
        grants,
      });
      if (input.requireEditorEnabled === true && !editorEnabled) {
        return yield* new ArtifactShareValidationError({
          reason: "Canvas live bridge requires an email_list share with editor access enabled.",
        });
      }
      return {
        shareId: share.shareId,
        ownerUserId: share.ownerUserId,
        environmentId: share.environmentId,
        publishedVersion: share.publishedVersion,
        hasEditorAccess: editorEnabled,
      } satisfies ServerCanvasBridgeAuthorization;
    },
  );

  return ArtifactShares.of({
    resolveOwnerUserId,
    authorizeCanvasRoomForViewer,
    authorizeCanvasBridgeForServer,
    publish,
    updateSnapshot,
    updateConfig,
    rotateToken,
    revoke,
    getForViewer,
    getBlobForViewer,
    reportAbuse,
    resolveActiveShareIdByToken,
    listCommentsForViewer,
    createCommentForViewer,
    resolveCommentForViewer,
    deleteCommentForViewer,
    moderateCommentForViewer,
    pullCommentsForServer,
    pushOwnerReplyForServer,
    pushOwnerResolveForServer,
    pushOwnerModerateForServer,
  });
});

export const layer = Layer.effect(ArtifactShares, make);
