import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProjectArtifactCommentAnchorKind, ProjectArtifactCommentThread } from "./projectHub.ts";

const SHAREABLE_ARTIFACT_KINDS = [
  "markdown",
  "html",
  "json",
  "code_ref",
  "image",
  "canvas",
] as const;

const SHAREABLE_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

export const MAX_ARTIFACT_SHARE_SNAPSHOT_BYTES = 5 * 1024 * 1024;
export const MAX_ARTIFACT_SHARES_PER_USER = 50;
export const MAX_ARTIFACT_SHARE_R2_BYTES_PER_USER = 100 * 1024 * 1024;
export const MAX_ARTIFACT_SHARE_GRANTS = 100;
export const MAX_ARTIFACT_SHARE_REPORT_DETAILS_LENGTH = 2_000;
export const MAX_ARTIFACT_SHARE_COMMENTS_PER_SHARE = 500;
export const MAX_ARTIFACT_SHARE_COMMENT_BODY_LENGTH = 4_000;
export const MAX_ARTIFACT_SHARE_COMMENT_QUOTE_LENGTH = 2_000;
export const MAX_ARTIFACT_SHARE_COMMENT_CONTEXT_LENGTH = 256;
export const MAX_ARTIFACT_SHARE_COMMENT_PULL_LIMIT = 100;
export const MAX_ARTIFACT_SHARE_SECRET_WARNINGS = 20;

const CONSUMER_WEBMAIL_DOMAINS: ReadonlySet<string> = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "icloud.com",
  "me.com",
  "proton.me",
  "protonmail.com",
]);

export const ShareableArtifactKind = Schema.Literals(SHAREABLE_ARTIFACT_KINDS);
export type ShareableArtifactKind = typeof ShareableArtifactKind.Type;

export const ShareAccessMode = Schema.Literals(["off", "email_list", "public"]);
export type ShareAccessMode = typeof ShareAccessMode.Type;

export const ActiveShareAccessMode = Schema.Literals(["email_list", "public"]);
export type ActiveShareAccessMode = typeof ActiveShareAccessMode.Type;

export const ShareRole = Schema.Literals(["viewer", "commenter", "editor"]);
export type ShareRole = typeof ShareRole.Type;

export const ShareEffectiveRole = Schema.Literals(["owner", "viewer", "commenter", "editor"]);
export type ShareEffectiveRole = typeof ShareEffectiveRole.Type;

export const ShareGrantType = Schema.Literals(["email", "domain"]);
export type ShareGrantType = typeof ShareGrantType.Type;

export const ShareNotifyMode = Schema.Literals(["silent", "digest", "attention"]);
export type ShareNotifyMode = typeof ShareNotifyMode.Type;

export const ShareReportReason = Schema.Literals([
  "phishing",
  "malware",
  "spam",
  "copyright",
  "other",
]);
export type ShareReportReason = typeof ShareReportReason.Type;

export const ShareCommentOrigin = Schema.Literals(["external", "hub"]);
export type ShareCommentOrigin = typeof ShareCommentOrigin.Type;

export const ShareCommentAnchorKind = ProjectArtifactCommentAnchorKind;
export type ShareCommentAnchorKind = typeof ShareCommentAnchorKind.Type;

export const ShareCommentModerationAction = Schema.Literals(["hide", "unhide", "delete"]);
export type ShareCommentModerationAction = typeof ShareCommentModerationAction.Type;

export const ArtifactShareGrant = Schema.Struct({
  grantType: ShareGrantType,
  principal: TrimmedNonEmptyString.check(Schema.isMaxLength(320)),
  role: ShareRole,
});
export type ArtifactShareGrant = typeof ArtifactShareGrant.Type;

export const ArtifactShareSecretWarning = Schema.Struct({
  ruleId: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  line: PositiveInt,
  snippet: Schema.String,
});
export type ArtifactShareSecretWarning = typeof ArtifactShareSecretWarning.Type;

export const ArtifactShareSummary = Schema.Struct({
  shareId: TrimmedNonEmptyString,
  artifactId: TrimmedNonEmptyString,
  shareUrl: TrimmedNonEmptyString,
  accessMode: ActiveShareAccessMode,
  defaultRole: ShareRole,
  grants: Schema.Array(ArtifactShareGrant),
  publishedVersion: PositiveInt,
  snapshotSeq: PositiveInt,
  notifyMode: ShareNotifyMode,
  showOwnerName: Schema.Boolean,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ArtifactShareSummary = typeof ArtifactShareSummary.Type;

export const ProjectHubArtifactShareGetInput = Schema.Struct({
  projectId: ProjectId,
  artifactId: TrimmedNonEmptyString,
});
export type ProjectHubArtifactShareGetInput = typeof ProjectHubArtifactShareGetInput.Type;

export const ProjectHubArtifactShareGetResult = Schema.Struct({
  share: Schema.NullOr(ArtifactShareSummary),
  relayConnected: Schema.Boolean,
});
export type ProjectHubArtifactShareGetResult = typeof ProjectHubArtifactShareGetResult.Type;

export const ProjectHubArtifactShareListInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectHubArtifactShareListInput = typeof ProjectHubArtifactShareListInput.Type;

export const ProjectHubArtifactShareListResult = Schema.Struct({
  shares: Schema.Array(ArtifactShareSummary),
  relayConnected: Schema.Boolean,
});
export type ProjectHubArtifactShareListResult = typeof ProjectHubArtifactShareListResult.Type;

export const ProjectHubArtifactSharePublishInput = Schema.Struct({
  projectId: ProjectId,
  artifactId: TrimmedNonEmptyString,
  accessMode: ActiveShareAccessMode,
  defaultRole: ShareRole,
  grants: Schema.Array(ArtifactShareGrant).check(Schema.isMaxLength(MAX_ARTIFACT_SHARE_GRANTS)),
  showOwnerName: Schema.Boolean,
  ownerDisplayName: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(128)))),
  notifyMode: Schema.optional(ShareNotifyMode),
  freezeStudioDatasets: Schema.optional(Schema.Boolean),
  expectedArtifactVersion: Schema.optional(PositiveInt),
  acknowledgedSnapshotSha256: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
});
export type ProjectHubArtifactSharePublishInput = typeof ProjectHubArtifactSharePublishInput.Type;

export const ProjectHubArtifactSharePublishResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("published"),
    share: ArtifactShareSummary,
  }),
  Schema.Struct({
    status: Schema.Literal("secret_warning"),
    snapshotSha256: TrimmedNonEmptyString,
    warnings: Schema.Array(ArtifactShareSecretWarning),
  }),
]);
export type ProjectHubArtifactSharePublishResult = typeof ProjectHubArtifactSharePublishResult.Type;

export const ProjectHubArtifactShareUpdateInput = Schema.Struct({
  projectId: ProjectId,
  artifactId: TrimmedNonEmptyString,
  accessMode: Schema.optional(ActiveShareAccessMode),
  defaultRole: Schema.optional(ShareRole),
  grants: Schema.optional(
    Schema.Array(ArtifactShareGrant).check(Schema.isMaxLength(MAX_ARTIFACT_SHARE_GRANTS)),
  ),
  showOwnerName: Schema.optional(Schema.Boolean),
  ownerDisplayName: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(128)))),
  notifyMode: Schema.optional(ShareNotifyMode),
  republishSnapshot: Schema.optional(Schema.Boolean),
  freezeStudioDatasets: Schema.optional(Schema.Boolean),
  expectedArtifactVersion: Schema.optional(PositiveInt),
  acknowledgedSnapshotSha256: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
});
export type ProjectHubArtifactShareUpdateInput = typeof ProjectHubArtifactShareUpdateInput.Type;

export const ProjectHubArtifactShareUpdateResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("updated"),
    share: ArtifactShareSummary,
  }),
  Schema.Struct({
    status: Schema.Literal("secret_warning"),
    snapshotSha256: TrimmedNonEmptyString,
    warnings: Schema.Array(ArtifactShareSecretWarning),
  }),
]);
export type ProjectHubArtifactShareUpdateResult = typeof ProjectHubArtifactShareUpdateResult.Type;

export const ProjectHubArtifactShareRotateInput = Schema.Struct({
  projectId: ProjectId,
  artifactId: TrimmedNonEmptyString,
});
export type ProjectHubArtifactShareRotateInput = typeof ProjectHubArtifactShareRotateInput.Type;

export const ProjectHubArtifactShareRotateResult = Schema.Struct({
  share: ArtifactShareSummary,
});
export type ProjectHubArtifactShareRotateResult = typeof ProjectHubArtifactShareRotateResult.Type;

export const ProjectHubArtifactShareRevokeInput = Schema.Struct({
  projectId: ProjectId,
  artifactId: TrimmedNonEmptyString,
});
export type ProjectHubArtifactShareRevokeInput = typeof ProjectHubArtifactShareRevokeInput.Type;

export const ProjectHubArtifactShareRevokeResult = Schema.Struct({
  revoked: Schema.Boolean,
});
export type ProjectHubArtifactShareRevokeResult = typeof ProjectHubArtifactShareRevokeResult.Type;

export const ProjectHubArtifactShareSyncCommentsInput = Schema.Struct({
  projectId: ProjectId,
  artifactId: Schema.optional(TrimmedNonEmptyString),
});
export type ProjectHubArtifactShareSyncCommentsInput =
  typeof ProjectHubArtifactShareSyncCommentsInput.Type;

export const ProjectHubArtifactShareSyncCommentsResult = Schema.Struct({
  syncedCount: NonNegativeInt,
  updatedCount: NonNegativeInt,
  latestSeq: NonNegativeInt,
});
export type ProjectHubArtifactShareSyncCommentsResult =
  typeof ProjectHubArtifactShareSyncCommentsResult.Type;

export const ProjectHubArtifactShareModerateCommentInput = Schema.Struct({
  projectId: ProjectId,
  artifactId: TrimmedNonEmptyString,
  cloudCommentId: TrimmedNonEmptyString,
  action: ShareCommentModerationAction,
});
export type ProjectHubArtifactShareModerateCommentInput =
  typeof ProjectHubArtifactShareModerateCommentInput.Type;

export const ProjectHubArtifactShareModerateCommentResult = Schema.Struct({
  ok: Schema.Boolean,
  thread: Schema.NullOr(ProjectArtifactCommentThread),
});
export type ProjectHubArtifactShareModerateCommentResult =
  typeof ProjectHubArtifactShareModerateCommentResult.Type;

export const ShareContentByteSize = NonNegativeInt.check(
  Schema.isLessThanOrEqualTo(MAX_ARTIFACT_SHARE_SNAPSHOT_BYTES),
);

const ASCII_DOMAIN_REGEX =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,58}[a-z0-9])$/u;
const EMAIL_LOCAL_REGEX = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}$/u;

export function isShareableArtifactKind(kind: string): kind is ShareableArtifactKind {
  return (SHAREABLE_ARTIFACT_KINDS as ReadonlyArray<string>).includes(kind);
}

export function isShareableImageMimeType(mimeType: string): boolean {
  return (SHAREABLE_IMAGE_MIME_TYPES as ReadonlyArray<string>).includes(
    mimeType.trim().toLowerCase(),
  );
}

export type ValidateShareRoleForArtifactResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "editor_requires_canvas" | "editor_disallowed_for_public";
      readonly message: string;
    };

export function validateShareRoleForArtifact(input: {
  readonly kind: string;
  readonly accessMode: ShareAccessMode;
  readonly role: ShareRole;
}): ValidateShareRoleForArtifactResult {
  if (input.role !== "editor") {
    return { ok: true };
  }
  if (input.kind !== "canvas") {
    return {
      ok: false,
      reason: "editor_requires_canvas",
      message: `Share role 'editor' is only supported on canvas artifacts (got '${input.kind}').`,
    };
  }
  if (input.accessMode !== "email_list") {
    return {
      ok: false,
      reason: "editor_disallowed_for_public",
      message:
        "Share role 'editor' requires 'email_list' access mode with verified email or non-webmail domain grants; public editing is not permitted.",
    };
  }
  return { ok: true };
}

export function shareHasEditorAccess(input: {
  readonly kind: string;
  readonly accessMode: ShareAccessMode;
  readonly defaultRole: ShareRole;
  readonly grants: ReadonlyArray<Pick<ArtifactShareGrant, "role">>;
}): boolean {
  if (input.kind !== "canvas" || input.accessMode !== "email_list") {
    return false;
  }
  return input.defaultRole === "editor" || input.grants.some((grant) => grant.role === "editor");
}

function normalizeShareDomain(raw: string): string | null {
  const cleaned = raw.trim().toLowerCase().replace(/^@/u, "");
  if (cleaned.length === 0 || cleaned.length > 253) return null;
  return ASCII_DOMAIN_REGEX.test(cleaned) ? cleaned : null;
}

export function isBlockedConsumerWebmailDomain(domain: string): boolean {
  const normalized = normalizeShareDomain(domain);
  return normalized !== null && CONSUMER_WEBMAIL_DOMAINS.has(normalized);
}

function normalizeShareEmail(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed.length > 320 || /\s/u.test(trimmed)) return null;
  const atIndex = trimmed.lastIndexOf("@");
  if (atIndex <= 0 || atIndex === trimmed.length - 1 || trimmed.indexOf("@") !== atIndex) {
    return null;
  }
  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  if (!EMAIL_LOCAL_REGEX.test(local) || !ASCII_DOMAIN_REGEX.test(domain)) {
    return null;
  }
  return `${local}@${domain}`;
}

export type NormalizedShareGrantResult<R extends ShareRole = ShareRole> =
  | { readonly ok: true; readonly grant: Omit<ArtifactShareGrant, "role"> & { readonly role: R } }
  | { readonly ok: false; readonly reason: "invalid_format" | "consumer_webmail_domain" };

export function normalizeShareGrant<R extends ShareRole = ShareRole>(
  grant: Omit<ArtifactShareGrant, "role"> & { readonly role: R },
): NormalizedShareGrantResult<R> {
  if (grant.grantType === "domain") {
    const domain = normalizeShareDomain(grant.principal);
    if (domain === null) {
      return { ok: false, reason: "invalid_format" };
    }
    if (CONSUMER_WEBMAIL_DOMAINS.has(domain)) {
      return { ok: false, reason: "consumer_webmail_domain" };
    }
    return {
      ok: true,
      grant: {
        grantType: "domain",
        principal: domain,
        role: grant.role,
      },
    };
  }
  const email = normalizeShareEmail(grant.principal);
  if (email === null) {
    return { ok: false, reason: "invalid_format" };
  }
  return {
    ok: true,
    grant: {
      grantType: "email",
      principal: email,
      role: grant.role,
    },
  };
}

export function parseShareGrantInput(
  rawInput: string,
  role: ShareRole,
): NormalizedShareGrantResult {
  const trimmed = rawInput.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "invalid_format" };
  }
  if (trimmed.startsWith("@")) {
    return normalizeShareGrant({
      grantType: "domain",
      principal: trimmed.slice(1),
      role,
    });
  }
  if (trimmed.includes("@")) {
    return normalizeShareGrant({
      grantType: "email",
      principal: trimmed,
      role,
    });
  }
  return { ok: false, reason: "invalid_format" };
}

interface SecretScanRule {
  readonly ruleId: string;
  readonly label: string;
  readonly pattern: RegExp;
}

const SECRET_SCAN_RULES: ReadonlyArray<SecretScanRule> = [
  {
    ruleId: "aws_access_key",
    label: "AWS Access Key ID",
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
  },
  {
    ruleId: "github_token",
    label: "GitHub Personal Access Token",
    pattern: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  },
  {
    ruleId: "api_secret_key",
    label: "API Secret Key",
    pattern: /\b(?:sk-proj-[A-Za-z0-9_-]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{20,})\b/g,
  },
  {
    ruleId: "private_key",
    label: "Private Key Block",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    ruleId: "jwt_token",
    label: "JSON Web Token (JWT)",
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    ruleId: "slack_token",
    label: "Slack Token",
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  },
];

function redactSecretSnippet(match: string): string {
  if (match.startsWith("-----BEGIN ")) {
    return match;
  }
  if (match.length <= 12) {
    return `${match.slice(0, 4)}…`;
  }
  return `${match.slice(0, 6)}…${match.slice(-4)}`;
}

export function scanArtifactContentForSecrets(
  content: string,
): ReadonlyArray<ArtifactShareSecretWarning> {
  const warnings: Array<ArtifactShareSecretWarning> = [];
  const lines = content.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const lineText = lines[index] ?? "";
    if (lineText.length === 0) continue;
    for (const rule of SECRET_SCAN_RULES) {
      rule.pattern.lastIndex = 0;
      const match = rule.pattern.exec(lineText);
      if (match !== null) {
        warnings.push({
          ruleId: rule.ruleId,
          label: rule.label,
          line: index + 1,
          snippet: redactSecretSnippet(match[0]),
        });
        if (warnings.length >= MAX_ARTIFACT_SHARE_SECRET_WARNINGS) {
          return warnings;
        }
      }
    }
  }
  return warnings;
}
