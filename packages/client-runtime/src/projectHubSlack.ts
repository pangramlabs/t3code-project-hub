import {
  deriveSlackUserGroupHandle,
  type ProjectHubSlackAccessPolicy,
  type ProjectHubSlackAccessPolicyMode,
  type ProjectHubSlackDirectoryChannel,
  type ProjectHubSlackDirectoryUser,
  type ProjectHubSlackDirectoryUserGroup,
  type ProjectHubSlackHubConfig,
  type ProjectHubSlackHubUserRole,
  type ProjectHubSlackMirrorOutboxMode,
  type ProjectHubSlackRoutingConflict,
  type ProjectHubSlackUpdateHubInput,
} from "@t3tools/contracts/projectHub";

export const SLACK_ACCESS_POLICY_MODES: readonly ProjectHubSlackAccessPolicyMode[] = [
  "owner_only",
  "selected",
  "shared_channel",
  "workspace_members",
];

export const SLACK_HUB_USER_ROLES: readonly ProjectHubSlackHubUserRole[] = ["chat", "operator"];

export interface SlackHubSettingsDraft {
  readonly enabled: boolean;
  readonly handle: string;
  readonly homeChannelId: string;
  readonly mirrorOutboxMode: ProjectHubSlackMirrorOutboxMode;
  readonly accessPolicyMode: ProjectHubSlackAccessPolicyMode;
  readonly includeGuests: boolean;
  readonly accessUserGroupIds: ReadonlyArray<string>;
  readonly sharedHomeChannel: boolean;
  readonly aliasSubteamId: string;
  readonly personaName: string;
  readonly personaEmoji: string;
}

function resolveHubAccessPolicyMode(
  hub: ProjectHubSlackHubConfig,
): ProjectHubSlackAccessPolicyMode {
  return hub.accessPolicy?.mode ?? "owner_only";
}

function resolveHubIncludeGuests(hub: ProjectHubSlackHubConfig): boolean {
  if (
    hub.accessPolicy?.mode === "shared_channel" ||
    hub.accessPolicy?.mode === "workspace_members"
  ) {
    return hub.accessPolicy.includeGuests;
  }
  return false;
}

function resolveHubAccessUserGroupIds(hub: ProjectHubSlackHubConfig): ReadonlyArray<string> {
  return hub.accessPolicy?.mode === "selected" ? hub.accessPolicy.userGroupIds : [];
}

export function createSlackHubDraft(hub: ProjectHubSlackHubConfig): SlackHubSettingsDraft {
  const accessPolicyMode = resolveHubAccessPolicyMode(hub);
  const homeChannelId = hub.homeChannelId ?? "";
  return {
    enabled: hub.enabled,
    handle: hub.handle ?? "",
    homeChannelId,
    mirrorOutboxMode: hub.mirrorOutboxMode,
    accessPolicyMode,
    includeGuests: resolveHubIncludeGuests(hub),
    accessUserGroupIds: resolveHubAccessUserGroupIds(hub),
    sharedHomeChannel:
      hub.sharedHomeChannel === true ||
      (accessPolicyMode === "shared_channel" && homeChannelId.trim().length > 0),
    aliasSubteamId: hub.aliasSubteamId ?? "",
    personaName: hub.personaName ?? "",
    personaEmoji: hub.personaEmoji ?? "",
  };
}

export function slackHubDraftSignature(hub: ProjectHubSlackHubConfig): string {
  const mode = resolveHubAccessPolicyMode(hub);
  const guests = resolveHubIncludeGuests(hub);
  const groups = resolveHubAccessUserGroupIds(hub).join(",");
  return [
    hub.enabled,
    hub.handle ?? "",
    hub.homeChannelId ?? "",
    hub.mirrorOutboxMode,
    mode,
    guests,
    groups,
    hub.sharedHomeChannel === true,
    hub.aliasSubteamId ?? "",
    hub.personaName ?? "",
    hub.personaEmoji ?? "",
  ].join("|");
}

function sameStringList(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function normalizeSlackHandleDraft(raw: string): string | null {
  return raw.trim().toLowerCase() || null;
}

function normalizeSlackUpperIdDraft(raw: string): string | null {
  return raw.trim().toUpperCase() || null;
}

function normalizeSlackTextDraft(raw: string): string | null {
  return raw.trim() || null;
}

export function resolveEffectiveSharedHomeChannel(
  draft: Pick<SlackHubSettingsDraft, "accessPolicyMode" | "homeChannelId" | "sharedHomeChannel">,
): boolean {
  const normalizedHomeChannel = normalizeSlackUpperIdDraft(draft.homeChannelId);
  if (normalizedHomeChannel === null) return false;
  if (draft.accessPolicyMode === "shared_channel") return true;
  return draft.sharedHomeChannel;
}

export function isSlackHubDraftDirty(
  hub: ProjectHubSlackHubConfig,
  draft: SlackHubSettingsDraft,
): boolean {
  const savedHandle = hub.handle ?? null;
  const savedChannel = hub.homeChannelId ?? null;
  const savedMode = resolveHubAccessPolicyMode(hub);
  const savedGuests = resolveHubIncludeGuests(hub);
  const savedGroups = resolveHubAccessUserGroupIds(hub);
  const savedShared = hub.sharedHomeChannel === true;
  const savedSubteam = hub.aliasSubteamId ?? null;
  const savedPersonaName = hub.personaName ?? null;
  const savedPersonaEmoji = hub.personaEmoji ?? null;
  const effectiveSharedHomeChannel = resolveEffectiveSharedHomeChannel(draft);

  return (
    draft.enabled !== hub.enabled ||
    normalizeSlackHandleDraft(draft.handle) !== savedHandle ||
    normalizeSlackUpperIdDraft(draft.homeChannelId) !== savedChannel ||
    draft.mirrorOutboxMode !== hub.mirrorOutboxMode ||
    draft.accessPolicyMode !== savedMode ||
    ((draft.accessPolicyMode === "shared_channel" ||
      draft.accessPolicyMode === "workspace_members") &&
      draft.includeGuests !== savedGuests) ||
    (draft.accessPolicyMode === "selected" &&
      !sameStringList(draft.accessUserGroupIds, savedGroups)) ||
    effectiveSharedHomeChannel !== savedShared ||
    normalizeSlackUpperIdDraft(draft.aliasSubteamId) !== savedSubteam ||
    normalizeSlackTextDraft(draft.personaName) !== savedPersonaName ||
    normalizeSlackTextDraft(draft.personaEmoji) !== savedPersonaEmoji
  );
}

function buildSlackHubAccessPolicyFromDraft(
  draft: SlackHubSettingsDraft,
): ProjectHubSlackAccessPolicy {
  switch (draft.accessPolicyMode) {
    case "owner_only":
      return { mode: "owner_only" };
    case "selected":
      return { mode: "selected", userGroupIds: [...draft.accessUserGroupIds] };
    case "shared_channel":
      return { mode: "shared_channel", includeGuests: draft.includeGuests };
    case "workspace_members":
      return { mode: "workspace_members", includeGuests: draft.includeGuests };
  }
}

export function buildSlackHubUpdatePayload(
  hub: ProjectHubSlackHubConfig,
  draft: SlackHubSettingsDraft,
): ProjectHubSlackUpdateHubInput {
  const supportsErgonomics = hub.accessPolicy !== undefined;
  const normalizedChannel = normalizeSlackUpperIdDraft(draft.homeChannelId);
  const savedMode = resolveHubAccessPolicyMode(hub);
  const savedGuests = resolveHubIncludeGuests(hub);
  const savedGroups = resolveHubAccessUserGroupIds(hub);
  const policyChanged =
    draft.accessPolicyMode !== savedMode ||
    ((draft.accessPolicyMode === "shared_channel" ||
      draft.accessPolicyMode === "workspace_members") &&
      draft.includeGuests !== savedGuests) ||
    (draft.accessPolicyMode === "selected" &&
      !sameStringList(draft.accessUserGroupIds, savedGroups));
  const effectiveSharedHomeChannel = resolveEffectiveSharedHomeChannel(draft);
  const sharedChanged = effectiveSharedHomeChannel !== (hub.sharedHomeChannel === true);
  const nextSubteam = normalizeSlackUpperIdDraft(draft.aliasSubteamId);
  const subteamChanged = nextSubteam !== (hub.aliasSubteamId ?? null);
  const nextPersonaName = normalizeSlackTextDraft(draft.personaName);
  const personaNameChanged = nextPersonaName !== (hub.personaName ?? null);
  const nextPersonaEmoji = normalizeSlackTextDraft(draft.personaEmoji);
  const personaEmojiChanged = nextPersonaEmoji !== (hub.personaEmoji ?? null);

  return {
    projectId: hub.projectId,
    enabled: draft.enabled,
    handle: normalizeSlackHandleDraft(draft.handle),
    homeChannelId: normalizedChannel,
    mirrorOutboxMode: draft.mirrorOutboxMode,
    ...(supportsErgonomics || policyChanged
      ? { accessPolicy: buildSlackHubAccessPolicyFromDraft(draft) }
      : {}),
    ...(supportsErgonomics || sharedChanged
      ? { sharedHomeChannel: effectiveSharedHomeChannel }
      : {}),
    ...(supportsErgonomics || subteamChanged ? { aliasSubteamId: nextSubteam } : {}),
    ...(supportsErgonomics || personaNameChanged ? { personaName: nextPersonaName } : {}),
    ...(supportsErgonomics || personaEmojiChanged ? { personaEmoji: nextPersonaEmoji } : {}),
  };
}

export function filterSlackDirectoryUsers(
  users: ReadonlyArray<ProjectHubSlackDirectoryUser>,
  query: string,
  excludeUserIds?: ReadonlySet<string>,
  limit = 25,
): ReadonlyArray<ProjectHubSlackDirectoryUser> {
  const q = query.trim().toLowerCase();
  const out: Array<ProjectHubSlackDirectoryUser> = [];
  for (const user of users) {
    if (excludeUserIds?.has(user.userId)) continue;
    if (q.length > 0) {
      const hay =
        `${user.displayName} ${user.realName} @${user.handle} ${user.userId}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    out.push(user);
    if (out.length >= limit) break;
  }
  return out;
}

export function filterSlackDirectoryUserGroups(
  groups: ReadonlyArray<ProjectHubSlackDirectoryUserGroup>,
  query: string,
  excludeIds?: ReadonlySet<string>,
  limit = 25,
): ReadonlyArray<ProjectHubSlackDirectoryUserGroup> {
  const q = query.trim().toLowerCase();
  const out: Array<ProjectHubSlackDirectoryUserGroup> = [];
  for (const group of groups) {
    if (excludeIds?.has(group.id)) continue;
    if (q.length > 0) {
      const hay = `${group.name} @${group.handle} ${group.id}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    out.push(group);
    if (out.length >= limit) break;
  }
  return out;
}

export function filterSlackDirectoryChannels(
  channels: ReadonlyArray<ProjectHubSlackDirectoryChannel>,
  query: string,
  limit = 25,
): ReadonlyArray<ProjectHubSlackDirectoryChannel> {
  const q = query.trim().toLowerCase().replace(/^#/, "");
  const out: Array<ProjectHubSlackDirectoryChannel> = [];
  for (const channel of channels) {
    if (q.length > 0) {
      const hay = `${channel.name} ${channel.id}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    out.push(channel);
    if (out.length >= limit) break;
  }
  return out;
}

export function findHubRoutingConflicts(
  hub: ProjectHubSlackHubConfig,
  conflicts: ReadonlyArray<ProjectHubSlackRoutingConflict> | undefined,
): ReadonlyArray<ProjectHubSlackRoutingConflict> {
  if (!conflicts || conflicts.length === 0) return [];
  return conflicts.filter(
    (conflict) =>
      (conflict.kind === "shared_channel" &&
        hub.homeChannelId !== null &&
        conflict.key === hub.homeChannelId) ||
      (conflict.kind === "subteam_alias" &&
        hub.aliasSubteamId !== null &&
        hub.aliasSubteamId !== undefined &&
        conflict.key === hub.aliasSubteamId),
  );
}

export function hasEmptySharedHomeChannelWarning(
  draft: Pick<SlackHubSettingsDraft, "accessPolicyMode" | "homeChannelId">,
): boolean {
  return draft.accessPolicyMode === "shared_channel" && draft.homeChannelId.trim().length === 0;
}

export function suggestSlackUserGroupHandle(
  hub: Pick<ProjectHubSlackHubConfig, "handle" | "projectTitle">,
  draftHandle?: string,
): string {
  const candidates = [draftHandle, hub.handle, hub.projectTitle];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || candidate.trim().length === 0) continue;
    const derived = deriveSlackUserGroupHandle(candidate);
    if (derived !== null) return derived;
  }
  return "hub";
}

export type SlackUserGroupCreateErrorCode =
  | "paid_teams_only"
  | "permission_denied"
  | "handle_already_exists"
  | "name_already_exists"
  | "not_allowed_token_type"
  | "missing_scope"
  | "invalid_arguments"
  | "rate_limited"
  | "create_failed";

const SLACK_USERGROUP_ERROR_CODES: ReadonlySet<string> = new Set<SlackUserGroupCreateErrorCode>([
  "paid_teams_only",
  "permission_denied",
  "handle_already_exists",
  "name_already_exists",
  "not_allowed_token_type",
  "missing_scope",
  "invalid_arguments",
  "rate_limited",
  "create_failed",
]);

export function resolveSlackUserGroupCreateErrorCode(
  error: unknown,
): SlackUserGroupCreateErrorCode | null {
  if (error === null || typeof error !== "object") return null;
  const field = "field" in error && typeof error.field === "string" ? error.field : null;
  if (field !== null && field.startsWith("slackUserGroup:")) {
    const code = field.slice("slackUserGroup:".length);
    if (SLACK_USERGROUP_ERROR_CODES.has(code)) {
      return code as SlackUserGroupCreateErrorCode;
    }
  }
  return null;
}
