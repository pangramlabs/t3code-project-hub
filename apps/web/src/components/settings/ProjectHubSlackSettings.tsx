import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  buildSlackHubUpdatePayload,
  createSlackHubDraft,
  filterSlackDirectoryChannels,
  filterSlackDirectoryUserGroups,
  filterSlackDirectoryUsers,
  findHubRoutingConflicts,
  hasEmptySharedHomeChannelWarning,
  isSlackHubDraftDirty,
  resolveEffectiveSharedHomeChannel,
  resolveSlackUserGroupCreateErrorCode,
  SLACK_ACCESS_POLICY_MODES,
  SLACK_HUB_USER_ROLES,
  slackHubDraftSignature,
  suggestSlackUserGroupHandle,
  type SlackHubSettingsDraft,
  type SlackUserGroupCreateErrorCode,
} from "@t3tools/client-runtime/project-hub-slack";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  deriveSlackHandleFromProjectTitle,
  deriveSlackUserGroupHandle,
  isValidSlackUserGroupHandle,
  type ProjectHubSlackAccessPolicyMode,
  type ProjectHubSlackCapabilities,
  type ProjectHubSlackConnectionState,
  type ProjectHubSlackCreatedLinkCode,
  type ProjectHubSlackDirectory,
  type ProjectHubSlackDirectoryUserGroup,
  type ProjectHubSlackHubConfig,
  type ProjectHubSlackHubUserRole,
  type ProjectHubSlackMirrorOutboxMode,
  type ProjectHubSlackReauthReason,
  type ProjectHubSlackRoutingConflict,
  type ProjectHubSlackStatus,
  type ProjectHubSlackUpdateHubInput,
} from "@t3tools/contracts/projectHub";
import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react";
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  ExternalLinkIcon,
  HashIcon,
  KeyRoundIcon,
  Link2Icon,
  LockIcon,
  PlusIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { m as resolveMessage } from "../../i18n/messages";
import { ensureLocalApi } from "../../localApi";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

const CONNECTION_STATE_LABELS: Readonly<Record<ProjectHubSlackConnectionState, string | Msg>> = {
  connected: msg("Connected"),
  connecting: msg("Connecting"),
  disconnected: msg("Disconnected"),
  reauth_required: msg("Reconnect"),
  error: msg("Error"),
  paused_copied_state: msg("Paused (copied state)"),
  policy_disabled: msg("Disabled by policy"),
};

function connectionBadgeVariant(
  state: ProjectHubSlackConnectionState,
): "success" | "warning" | "error" | "secondary" | "info" {
  switch (state) {
    case "connected":
      return "success";
    case "connecting":
      return "info";
    case "paused_copied_state":
    case "policy_disabled":
    case "reauth_required":
      return "warning";
    case "error":
      return "error";
    case "disconnected":
      return "secondary";
  }
}

const MIRROR_OUTBOX_MODE_LABELS: Readonly<Record<ProjectHubSlackMirrorOutboxMode, string | Msg>> = {
  off: msg("Off"),
  correlated_only: msg("Replies only"),
  attention: msg("Replies + home alerts"),
};

const ACCESS_POLICY_MODE_LABELS: Readonly<Record<ProjectHubSlackAccessPolicyMode, string | Msg>> = {
  owner_only: msg("Only me"),
  selected: msg("Selected people & groups"),
  shared_channel: msg("Anyone in home channel"),
  workspace_members: msg("Anyone in workspace"),
};

const HUB_USER_ROLE_LABELS: Readonly<Record<ProjectHubSlackHubUserRole, string | Msg>> = {
  chat: msg("Chat"),
  operator: msg("Operator"),
};

type PrimarySlackCardView =
  | { readonly kind: "loading" }
  | { readonly kind: "relay_connecting" }
  | { readonly kind: "relay_connected"; readonly tunnelReachable: boolean }
  | { readonly kind: "relay_reauth_required"; readonly reason: ProjectHubSlackReauthReason | null }
  | { readonly kind: "relay_ready"; readonly switchingFromSocketMode: boolean }
  | { readonly kind: "relay_unavailable" };

function derivePrimarySlackCardView(status: ProjectHubSlackStatus | null): PrimarySlackCardView {
  if (status === null) {
    return { kind: "loading" };
  }
  if (status.transportMode === "relay" && status.connectionState === "connecting") {
    return { kind: "relay_connecting" };
  }
  if (status.transportMode === "relay" && status.connectionState === "connected") {
    return { kind: "relay_connected", tunnelReachable: status.tunnelReachable };
  }
  if (status.transportMode === "relay" && status.connectionState === "reauth_required") {
    return { kind: "relay_reauth_required", reason: status.reauthReason };
  }
  if (status.relayAvailable) {
    return {
      kind: "relay_ready",
      switchingFromSocketMode: status.configured && status.transportMode === "socket_mode",
    };
  }
  return { kind: "relay_unavailable" };
}

function SlackPeoplePicker({
  directoryUsers,
  excludeUserIds,
  disabled,
  showManualToggle = true,
  manualIdLabel,
  manualNameLabel,
  manualSubmitLabel,
  searchPlaceholder,
  searchAriaLabel,
  onAdd,
}: {
  readonly directoryUsers: ProjectHubSlackDirectory["users"];
  readonly excludeUserIds: ReadonlySet<string>;
  readonly disabled: boolean;
  readonly showManualToggle?: boolean;
  readonly manualIdLabel: string;
  readonly manualNameLabel: string;
  readonly manualSubmitLabel: string;
  readonly searchPlaceholder: string;
  readonly searchAriaLabel: string;
  readonly onAdd: (input: {
    readonly userId: string;
    readonly displayName: string;
  }) => Promise<boolean>;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [manualOpen, setManualOpen] = useState(false);
  const [manualUserId, setManualUserId] = useState("");
  const [manualDisplayName, setManualDisplayName] = useState("");

  const hasDirectory = directoryUsers.length > 0;
  const matches = hasDirectory
    ? filterSlackDirectoryUsers(directoryUsers, query, excludeUserIds, 8)
    : [];
  const showManual = !hasDirectory || (showManualToggle && manualOpen);

  return (
    <div className="flex flex-col gap-2">
      {hasDirectory ? (
        <div className="flex flex-col gap-1.5">
          <Input
            size="sm"
            value={query}
            disabled={disabled}
            placeholder={searchPlaceholder}
            aria-label={searchAriaLabel}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
          {query.trim().length > 0 ? (
            matches.length > 0 ? (
              <div className="max-h-48 divide-y divide-border/50 overflow-y-auto border-y border-border/60">
                {matches.map((user) => (
                  <button
                    key={user.userId}
                    type="button"
                    disabled={disabled}
                    className="flex w-full items-center justify-between gap-2 px-2 py-1.5 text-left text-xs hover:bg-muted/50 disabled:opacity-50"
                    onClick={async () => {
                      const ok = await onAdd({
                        userId: user.userId,
                        displayName: user.displayName || user.realName || user.handle,
                      });
                      if (ok) {
                        setQuery("");
                      }
                    }}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      {user.avatarUrl ? (
                        <img
                          src={user.avatarUrl}
                          alt=""
                          className="size-5 shrink-0 rounded-full object-cover"
                        />
                      ) : (
                        <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-3xs font-medium text-muted-foreground">
                          {(user.displayName || user.handle || "?").slice(0, 1).toUpperCase()}
                        </span>
                      )}
                      <span className="truncate font-medium text-foreground">
                        {user.displayName || user.realName || user.userId}
                      </span>
                      {user.handle ? (
                        <span className="truncate text-muted-foreground">{`@${user.handle}`}</span>
                      ) : null}
                      {user.isGuest ? (
                        <Badge variant="warning" size="sm">
                          <T>Guest</T>
                        </Badge>
                      ) : null}
                    </div>
                    <span className="shrink-0 text-muted-foreground">
                      <T>Add</T>
                    </span>
                  </button>
                ))}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                <T>No matching workspace members.</T>
              </p>
            )
          ) : null}
          {showManualToggle ? (
            <div>
              <button
                type="button"
                className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                onClick={() => setManualOpen((prev) => !prev)}
              >
                {manualOpen ? (
                  <ChevronDownIcon className="size-3" />
                ) : (
                  <ChevronRightIcon className="size-3" />
                )}
                <T>Enter ID manually</T>
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {showManual ? (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
          <Input
            size="sm"
            value={manualUserId}
            disabled={disabled}
            placeholder={gt`Slack User ID (e.g. U0123456789)`}
            aria-label={manualIdLabel}
            onChange={(event) => setManualUserId(event.currentTarget.value)}
          />
          <Input
            size="sm"
            value={manualDisplayName}
            disabled={disabled}
            placeholder={gt`Name (optional)`}
            aria-label={manualNameLabel}
            onChange={(event) => setManualDisplayName(event.currentTarget.value)}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={disabled || manualUserId.trim().length === 0}
            onClick={async () => {
              const ok = await onAdd({
                userId: manualUserId.trim(),
                displayName: manualDisplayName.trim(),
              });
              if (ok) {
                setManualUserId("");
                setManualDisplayName("");
              }
            }}
          >
            {manualSubmitLabel}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

type CreateSlackUserGroupOutcome =
  | {
      readonly ok: true;
      readonly userGroup: ProjectHubSlackDirectoryUserGroup;
      readonly routingSyncWarning?: string | undefined;
    }
  | {
      readonly ok: false;
      readonly errorCode: SlackUserGroupCreateErrorCode | null;
      readonly message: string;
    };

function HubSlackConfigRow({
  hub,
  hasTagCollision,
  hasWorkspace,
  isRelayMode,
  capabilities,
  routingConflicts,
  directory,
  canEdit,
  canManageUsers,
  canCreateUserGroup,
  canUpgradePermissions,
  saving,
  creatingUserGroup,
  busyAction,
  onSave,
  onCreateUserGroup,
  onUpgradePermissions,
  onRefreshDirectory,
  onAddCollaborator,
  onChangeCollaboratorRole,
  onRemoveCollaborator,
}: {
  readonly hub: ProjectHubSlackHubConfig;
  readonly hasTagCollision: boolean;
  readonly hasWorkspace: boolean;
  readonly isRelayMode: boolean;
  readonly capabilities: ProjectHubSlackCapabilities | undefined;
  readonly routingConflicts: ReadonlyArray<ProjectHubSlackRoutingConflict>;
  readonly directory: ProjectHubSlackDirectory | null;
  readonly canEdit: boolean;
  readonly canManageUsers: boolean;
  readonly canCreateUserGroup: boolean;
  readonly canUpgradePermissions: boolean;
  readonly saving: boolean;
  readonly creatingUserGroup: boolean;
  readonly busyAction: string | null;
  readonly onSave: (input: ProjectHubSlackUpdateHubInput) => Promise<boolean>;
  readonly onCreateUserGroup: (input: {
    readonly projectId: ProjectHubSlackHubConfig["projectId"];
    readonly name: string;
    readonly handle: string;
  }) => Promise<CreateSlackUserGroupOutcome>;
  readonly onUpgradePermissions: () => Promise<void>;
  readonly onRefreshDirectory: () => Promise<void>;
  readonly onAddCollaborator: (input: {
    readonly projectId: ProjectHubSlackHubConfig["projectId"];
    readonly userId: string;
    readonly displayName: string;
    readonly role?: ProjectHubSlackHubUserRole;
  }) => Promise<boolean>;
  readonly onChangeCollaboratorRole: (input: {
    readonly projectId: ProjectHubSlackHubConfig["projectId"];
    readonly userId: string;
    readonly displayName: string;
    readonly role: ProjectHubSlackHubUserRole;
  }) => Promise<void>;
  readonly onRemoveCollaborator: (
    projectId: ProjectHubSlackHubConfig["projectId"],
    userId: string,
  ) => Promise<void>;
}) {
  const gt = useGT();
  const m = useMessages();
  const incomingSignature = slackHubDraftSignature(hub);
  const [syncedSignature, setSyncedSignature] = useState(incomingSignature);
  const [draft, setDraft] = useState<SlackHubSettingsDraft>(() => createSlackHubDraft(hub));
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [channelQuery, setChannelQuery] = useState("");
  const [channelManualOpen, setChannelManualOpen] = useState(false);
  const [aliasGroupQuery, setAliasGroupQuery] = useState("");
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  const [createHandleInput, setCreateHandleInput] = useState("");
  const [createNameInput, setCreateNameInput] = useState(hub.projectTitle);
  const [showCreateNameInput, setShowCreateNameInput] = useState(false);
  const [createError, setCreateError] = useState<{
    readonly code: SlackUserGroupCreateErrorCode | null;
    readonly message: string;
    readonly attemptedHandle: string;
  } | null>(null);
  const [routingSyncWarning, setRoutingSyncWarning] = useState<string | null>(null);
  const [accessGroupQuery, setAccessGroupQuery] = useState("");
  const [manualAccessGroupId, setManualAccessGroupId] = useState("");
  const [manualCollaboratorId, setManualCollaboratorId] = useState("");
  const [manualCollaboratorName, setManualCollaboratorName] = useState("");
  const homeChannelInputRef = useRef<HTMLInputElement | null>(null);

  if (syncedSignature !== incomingSignature) {
    setSyncedSignature(incomingSignature);
    setDraft(createSlackHubDraft(hub));
  }

  const isExpanded = draft.enabled || hub.enabled;
  const rowEditDisabled = !canEdit || saving || creatingUserGroup;
  const normalizedHandle = draft.handle.trim().toLowerCase() || null;
  const normalizedHomeChannelId = draft.homeChannelId.trim().toUpperCase() || null;
  const derivedSlug = deriveSlackHandleFromProjectTitle(hub.projectTitle);
  const savedEffectiveTag = hub.handle ?? derivedSlug;
  const activeTag = normalizedHandle ?? derivedSlug;
  const isDirty = isSlackHubDraftDirty(hub, draft);
  const sharedChannelRequired =
    draft.accessPolicyMode === "shared_channel" && normalizedHomeChannelId !== null;
  const effectiveSharedHomeChannel = resolveEffectiveSharedHomeChannel(draft);
  const emptySharedHomeChannelWarning = isExpanded && hasEmptySharedHomeChannelWarning(draft);

  const directoryChannels = directory?.channels ?? [];
  const directoryGroups = directory?.userGroups ?? [];
  const directoryUsers = directory?.users ?? [];
  const selectedChannel = directoryChannels.find((ch) => ch.id === normalizedHomeChannelId);
  const filteredChannels = filterSlackDirectoryChannels(directoryChannels, channelQuery, 8);
  const normalizedAliasGroupId = draft.aliasSubteamId.trim().toUpperCase() || null;
  const selectedAliasGroup = directoryGroups.find((g) => g.id === normalizedAliasGroupId);
  const filteredAliasGroups = filterSlackDirectoryUserGroups(
    directoryGroups,
    aliasGroupQuery,
    undefined,
    8,
  );
  const selectedAccessGroupSet = new Set(draft.accessUserGroupIds);
  const filteredAccessGroups = filterSlackDirectoryUserGroups(
    directoryGroups,
    accessGroupQuery,
    selectedAccessGroupSet,
    8,
  );
  const existingCollaboratorIds = new Set((hub.users ?? []).map((u) => u.userId));
  const hubConflicts = findHubRoutingConflicts(hub, routingConflicts);

  const suggestedGroupHandle =
    deriveSlackUserGroupHandle(aliasGroupQuery) ?? suggestSlackUserGroupHandle(hub, draft.handle);
  const userGroupsWriteCapability = capabilities?.userGroupsWrite;
  const canShowCreateUserGroup = userGroupsWriteCapability === true;
  const showRelayUpgradeForUserGroup = isRelayMode && userGroupsWriteCapability === false;
  const showByoManifestNoteForUserGroup = !isRelayMode && userGroupsWriteCapability === false;
  const createBlockedByUnsavedChanges = isDirty || !hub.enabled;
  const normalizedCreateHandle = createHandleInput.trim().replace(/^@+/, "").toLowerCase();
  const resolvedCreateName = (showCreateNameInput ? createNameInput : hub.projectTitle).trim();
  const canSubmitCreateGroup =
    canShowCreateUserGroup &&
    canCreateUserGroup &&
    !createBlockedByUnsavedChanges &&
    !saving &&
    !creatingUserGroup &&
    busyAction === null &&
    resolvedCreateName.length > 0 &&
    isValidSlackUserGroupHandle(normalizedCreateHandle);

  const showCollaboratorsSection =
    hasWorkspace &&
    hub.users !== undefined &&
    (draft.accessPolicyMode === "selected" ||
      hub.users.length > 0 ||
      hub.accessPolicy === undefined) &&
    (hub.enabled || draft.enabled || hub.users.length > 0);
  const showAccessSubgroup =
    hasWorkspace &&
    isExpanded &&
    (draft.accessPolicyMode === "selected" || showCollaboratorsSection || hub.users === undefined);

  const advancedSummaryParts: Array<string> = [];
  if (normalizedHomeChannelId !== null) {
    advancedSummaryParts.push(
      selectedChannel ? `#${selectedChannel.name}` : normalizedHomeChannelId,
    );
  }
  if (effectiveSharedHomeChannel) {
    advancedSummaryParts.push(gt`Shared channel`);
  }
  if (normalizedHandle !== null) {
    advancedSummaryParts.push(gt`prefix: ${{ handle: normalizedHandle }}`);
  }
  if (draft.mirrorOutboxMode !== "correlated_only") {
    advancedSummaryParts.push(
      gt`Outbox: ${{ mode: m(MIRROR_OUTBOX_MODE_LABELS[draft.mirrorOutboxMode]) }}`,
    );
  }
  if (draft.personaName.trim().length > 0 || draft.personaEmoji.trim().length > 0) {
    advancedSummaryParts.push(
      [draft.personaEmoji.trim(), draft.personaName.trim()].filter(Boolean).join(" "),
    );
  }
  if (
    (draft.accessPolicyMode === "shared_channel" ||
      draft.accessPolicyMode === "workspace_members") &&
    draft.includeGuests
  ) {
    advancedSummaryParts.push(gt`Guests allowed`);
  }

  const headerTriggerLabel =
    normalizedAliasGroupId !== null
      ? selectedAliasGroup
        ? `@${selectedAliasGroup.handle}`
        : normalizedAliasGroupId
      : activeTag !== null
        ? `${activeTag}:`
        : null;

  const focusHomeChannelInAdvanced = () => {
    setAdvancedOpen(true);
    window.setTimeout(() => {
      homeChannelInputRef.current?.focus();
    }, 0);
  };

  const handleSaveHubRow = async () => {
    const ok = await onSave(buildSlackHubUpdatePayload(hub, draft));
    if (ok) {
      setRoutingSyncWarning(null);
    }
  };

  const handleOpenCreateGroup = () => {
    setCreateError(null);
    setCreateHandleInput(suggestedGroupHandle);
    setCreateNameInput(hub.projectTitle);
    setShowCreateNameInput(false);
    setCreateGroupOpen(true);
  };

  const handleSubmitCreateGroup = async () => {
    if (!canSubmitCreateGroup) return;
    setCreateError(null);
    const outcome = await onCreateUserGroup({
      projectId: hub.projectId,
      name: resolvedCreateName,
      handle: normalizedCreateHandle,
    });
    if (outcome.ok) {
      setCreateGroupOpen(false);
      setCreateHandleInput("");
      setCreateNameInput(hub.projectTitle);
      setShowCreateNameInput(false);
      setAliasGroupQuery("");
      setCreateError(null);
      setRoutingSyncWarning(outcome.routingSyncWarning ?? null);
    } else {
      if (outcome.errorCode === "name_already_exists") {
        setShowCreateNameInput(true);
        if (createNameInput.trim().length === 0) {
          setCreateNameInput(hub.projectTitle);
        }
      }
      setCreateError({
        code: outcome.errorCode,
        message: outcome.message,
        attemptedHandle: normalizedCreateHandle,
      });
    }
  };

  const existingMatchForConflict =
    createError?.code === "handle_already_exists"
      ? directoryGroups.find((g) => g.handle.toLowerCase() === createError.attemptedHandle)
      : undefined;

  return (
    <div data-slack-hub-row={hub.projectId} className="flex flex-col gap-3 px-3 py-3 sm:px-4">
      {/* Header row — always visible, compact when disabled */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{hub.projectTitle}</span>
          {isExpanded && headerTriggerLabel !== null ? (
            <span className="truncate font-mono text-xs text-muted-foreground">
              {headerTriggerLabel}
            </span>
          ) : null}
          {!hub.hubEnabled ? (
            <Badge variant="secondary" size="sm">
              <T>Hub disabled</T>
            </Badge>
          ) : null}
          {isExpanded && hasTagCollision && activeTag === savedEffectiveTag ? (
            <Badge variant="warning" size="sm">
              <T>Name collision: set a custom handle</T>
            </Badge>
          ) : null}
          {isExpanded && hubConflicts.length > 0 ? (
            <Badge variant="warning" size="sm">
              <T>Conflict</T>
            </Badge>
          ) : null}
          {emptySharedHomeChannelWarning ? (
            <Badge variant="warning" size="sm">
              <T>Needs home channel</T>
            </Badge>
          ) : null}
        </div>
        <div className="flex items-center gap-2.5">
          {isDirty ? (
            <Button
              size="xs"
              variant="default"
              disabled={rowEditDisabled || busyAction !== null}
              onClick={() => void handleSaveHubRow()}
            >
              <T>Save</T>
            </Button>
          ) : null}
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">
              <T>Enable Slack</T>
            </span>
            <Switch
              checked={draft.enabled}
              disabled={rowEditDisabled}
              aria-label={gt`Enable Slack for ${{ project: hub.projectTitle }}`}
              onCheckedChange={(checked) =>
                setDraft((prev) => ({ ...prev, enabled: Boolean(checked) }))
              }
            />
          </div>
        </div>
      </div>

      {isExpanded ? (
        <>
          {hubConflicts.length > 0 ? (
            <Alert variant="warning">
              <AlertTriangleIcon />
              <AlertTitle>
                <T>Routing conflict</T>
              </AlertTitle>
              <AlertDescription>
                {hubConflicts.map((conflict) => conflict.reason).join(" ")}
              </AlertDescription>
            </Alert>
          ) : null}

          {routingSyncWarning !== null ? (
            <Alert variant="warning" data-slack-routing-sync-warning={hub.projectId}>
              <AlertTriangleIcon />
              <AlertTitle>
                <T>Routing sync incomplete</T>
              </AlertTitle>
              <AlertDescription>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>{routingSyncWarning}</span>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={rowEditDisabled || isDirty || busyAction !== null}
                    onClick={() => void handleSaveHubRow()}
                  >
                    <T>Retry sync</T>
                  </Button>
                </div>
              </AlertDescription>
            </Alert>
          ) : null}

          {hasWorkspace ? (
            <div className="flex flex-col gap-3">
              {/* Section 1: Trigger (@group trigger — primary recommended) */}
              <div className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-baseline justify-between gap-1">
                  <label className="text-xs font-medium text-foreground">
                    <T>@group trigger</T>
                  </label>
                  <span className="text-2xs text-muted-foreground">
                    <T>
                      Invite <code className="font-mono">@B3 Hub</code> to any channel where
                      teammates tag{" "}
                      <code className="font-mono">
                        @<Var>{selectedAliasGroup?.handle ?? suggestedGroupHandle}</Var>
                      </code>
                      .
                    </T>
                  </span>
                </div>

                {normalizedAliasGroupId !== null ? (
                  <div className="flex items-center justify-between gap-2 rounded-md border border-input bg-background px-2.5 py-1.5 text-xs">
                    <span className="truncate font-medium text-foreground">
                      {selectedAliasGroup
                        ? `@${selectedAliasGroup.handle}${selectedAliasGroup.name && selectedAliasGroup.name !== selectedAliasGroup.handle ? ` · ${selectedAliasGroup.name}` : ""}`
                        : normalizedAliasGroupId}
                    </span>
                    <button
                      type="button"
                      disabled={rowEditDisabled}
                      aria-label={gt`Clear @group trigger for ${{ project: hub.projectTitle }}`}
                      className="text-muted-foreground hover:text-foreground disabled:opacity-50"
                      onClick={() => setDraft((prev) => ({ ...prev, aliasSubteamId: "" }))}
                    >
                      <XIcon className="size-3.5" />
                    </button>
                  </div>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                      {directoryGroups.length > 0 ? (
                        <div className="min-w-0 flex-1">
                          <Input
                            size="sm"
                            value={aliasGroupQuery}
                            disabled={rowEditDisabled}
                            placeholder={gt`Search Slack user groups…`}
                            aria-label={gt`Search @group trigger for ${{ project: hub.projectTitle }}`}
                            onChange={(event) => {
                              setAliasGroupQuery(event.currentTarget.value);
                              setCreateError(null);
                            }}
                          />
                        </div>
                      ) : null}

                      {canShowCreateUserGroup ? (
                        !createGroupOpen ? (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={
                              !canCreateUserGroup ||
                              createBlockedByUnsavedChanges ||
                              saving ||
                              creatingUserGroup ||
                              busyAction !== null
                            }
                            onClick={handleOpenCreateGroup}
                          >
                            <PlusIcon className="size-3.5" />
                            <T>
                              Create @<Var>{suggestedGroupHandle}</Var>
                            </T>
                          </Button>
                        ) : null
                      ) : showRelayUpgradeForUserGroup ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!canUpgradePermissions || busyAction !== null}
                            onClick={() => void onUpgradePermissions()}
                          >
                            <ExternalLinkIcon className="size-3.5" />
                            <T>Upgrade permissions to create @group</T>
                          </Button>
                        </div>
                      ) : showByoManifestNoteForUserGroup ? (
                        <span className="text-2xs text-muted-foreground">
                          <T>
                            Add <code className="font-mono">usergroups:write</code> to your Slack
                            app manifest to create @group triggers.
                          </T>
                        </span>
                      ) : null}
                    </div>

                    {canShowCreateUserGroup && createBlockedByUnsavedChanges ? (
                      <span
                        data-slack-create-save-first={hub.projectId}
                        className="text-2xs text-muted-foreground"
                      >
                        <T>Save pending changes first.</T>
                      </span>
                    ) : null}

                    {directoryGroups.length > 0 && aliasGroupQuery.trim().length > 0 ? (
                      <div className="max-h-36 divide-y divide-border/50 overflow-y-auto border-y border-border/60">
                        {filteredAliasGroups.length > 0 ? (
                          filteredAliasGroups.map((group) => (
                            <button
                              key={group.id}
                              type="button"
                              disabled={rowEditDisabled}
                              className="flex w-full items-center justify-between gap-2 px-2 py-1 text-left text-xs hover:bg-muted/50"
                              onClick={() => {
                                setDraft((prev) => ({ ...prev, aliasSubteamId: group.id }));
                                setAliasGroupQuery("");
                                setCreateGroupOpen(false);
                                setCreateError(null);
                              }}
                            >
                              <span className="truncate font-medium text-foreground">
                                {`@${group.handle}`}
                              </span>
                              <span className="truncate text-muted-foreground">{group.name}</span>
                            </button>
                          ))
                        ) : (
                          <p className="px-2 py-1 text-xs text-muted-foreground">
                            <T>No matching user groups.</T>
                          </p>
                        )}
                      </div>
                    ) : null}

                    {createGroupOpen && canShowCreateUserGroup ? (
                      <div className="flex flex-col gap-2 pt-0.5">
                        {showCreateNameInput ? (
                          <div className="flex flex-col gap-1">
                            <label className="text-2xs text-muted-foreground">
                              <T>Group name</T>
                            </label>
                            <Input
                              size="sm"
                              value={createNameInput}
                              disabled={creatingUserGroup || saving}
                              placeholder={hub.projectTitle}
                              aria-label={gt`New Slack @group name for ${{ project: hub.projectTitle }}`}
                              onChange={(event) => {
                                setCreateNameInput(event.currentTarget.value);
                                setCreateError(null);
                              }}
                            />
                          </div>
                        ) : null}
                        <div className="flex flex-wrap items-center gap-2">
                          <div className="flex min-w-0 flex-1 items-center gap-1">
                            <span className="font-mono text-xs text-muted-foreground">@</span>
                            <Input
                              size="sm"
                              value={createHandleInput}
                              disabled={creatingUserGroup || saving}
                              placeholder={suggestedGroupHandle}
                              aria-label={gt`New Slack @group handle for ${{ project: hub.projectTitle }}`}
                              onChange={(event) => {
                                setCreateHandleInput(event.currentTarget.value);
                                setCreateError(null);
                              }}
                              onKeyDown={(event) => {
                                if (event.key === "Enter" && canSubmitCreateGroup) {
                                  event.preventDefault();
                                  void handleSubmitCreateGroup();
                                }
                              }}
                            />
                          </div>
                          <Button
                            size="sm"
                            variant="default"
                            disabled={!canSubmitCreateGroup}
                            onClick={() => void handleSubmitCreateGroup()}
                          >
                            {creatingUserGroup ? <T>Creating…</T> : <T>Create group</T>}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={creatingUserGroup}
                            onClick={() => {
                              setCreateGroupOpen(false);
                              setShowCreateNameInput(false);
                              setCreateError(null);
                            }}
                          >
                            <T>Cancel</T>
                          </Button>
                        </div>
                      </div>
                    ) : null}

                    {createError !== null ? (
                      <div
                        data-slack-usergroup-error={createError.code ?? "unknown"}
                        className="flex flex-wrap items-center justify-between gap-2 text-xs text-destructive"
                      >
                        <span>
                          {createError.code === "paid_teams_only" ? (
                            <T>Slack User Groups require a paid Slack plan.</T>
                          ) : createError.code === "permission_denied" ||
                            createError.code === "not_allowed_token_type" ? (
                            <T>
                              Your Slack workspace restricts User Group creation. Ask a Slack admin
                              to create it or pick an existing group.
                            </T>
                          ) : createError.code === "handle_already_exists" ? (
                            <T>
                              A Slack User Group named @<Var>{createError.attemptedHandle}</Var>{" "}
                              already exists. Pick the existing group or try another handle.
                            </T>
                          ) : createError.code === "name_already_exists" ? (
                            <T>
                              A Slack User Group with that name already exists. Enter a different
                              group name and try again.
                            </T>
                          ) : createError.code === "missing_scope" ? (
                            isRelayMode ? (
                              <T>
                                Upgrade Slack permissions to create User Groups directly from B3
                                Settings.
                              </T>
                            ) : (
                              <T>
                                Add <code className="font-mono">usergroups:write</code> to your
                                Slack app manifest to create @group triggers.
                              </T>
                            )
                          ) : createError.code === "invalid_arguments" ? (
                            <T>
                              Use 1–21 lowercase letters, digits, dots, hyphens, or underscores.
                            </T>
                          ) : createError.code === "rate_limited" ? (
                            <T>Too many requests. Wait a moment and try again.</T>
                          ) : (
                            createError.message
                          )}
                        </span>
                        {createError.code === "handle_already_exists" ? (
                          existingMatchForConflict ? (
                            <Button
                              size="xs"
                              variant="outline"
                              onClick={() => {
                                setDraft((prev) => ({
                                  ...prev,
                                  aliasSubteamId: existingMatchForConflict.id,
                                }));
                                setCreateGroupOpen(false);
                                setCreateError(null);
                              }}
                            >
                              <T>
                                Use @<Var>{existingMatchForConflict.handle}</Var>
                              </T>
                            </Button>
                          ) : (
                            <Button
                              size="xs"
                              variant="outline"
                              onClick={() => {
                                setAliasGroupQuery(createError.attemptedHandle);
                                setCreateGroupOpen(false);
                                setCreateError(null);
                                void onRefreshDirectory();
                              }}
                            >
                              <T>Pick existing</T>
                            </Button>
                          )
                        ) : createError.code === "missing_scope" && isRelayMode ? (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={!canUpgradePermissions || busyAction !== null}
                            onClick={() => void onUpgradePermissions()}
                          >
                            <ExternalLinkIcon className="size-3" />
                            <T>Upgrade permissions</T>
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                )}
              </div>

              {/* Section 2: Access (Who can message this Hub) — clearly separated from routing trigger */}
              <div className="flex flex-col gap-2.5 border-t border-border/60 pt-3">
                <div className="flex flex-col gap-1 sm:max-w-xs">
                  <label className="text-xs font-medium text-foreground">
                    <T>Who can message this Hub</T>
                  </label>
                  <Select
                    value={draft.accessPolicyMode}
                    disabled={rowEditDisabled}
                    onValueChange={(value) => {
                      if (
                        value === "owner_only" ||
                        value === "selected" ||
                        value === "shared_channel" ||
                        value === "workspace_members"
                      ) {
                        setDraft((prev) => ({
                          ...prev,
                          accessPolicyMode: value,
                          ...(value === "shared_channel" && prev.homeChannelId.trim().length > 0
                            ? { sharedHomeChannel: true }
                            : {}),
                        }));
                      }
                    }}
                  >
                    <SelectTrigger
                      size="sm"
                      aria-label={gt`Who can message ${{ project: hub.projectTitle }}`}
                    >
                      <SelectValue>
                        {m(ACCESS_POLICY_MODE_LABELS[draft.accessPolicyMode])}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="start" alignItemWithTrigger={false}>
                      {SLACK_ACCESS_POLICY_MODES.map((mode) => (
                        <SelectItem key={mode} value={mode}>
                          {m(ACCESS_POLICY_MODE_LABELS[mode])}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>

                {emptySharedHomeChannelWarning ? (
                  <Alert variant="warning" data-slack-empty-home-channel-warning={hub.projectId}>
                    <AlertTriangleIcon />
                    <AlertTitle>
                      <T>Home channel required</T>
                    </AlertTitle>
                    <AlertDescription>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span>
                          <T>
                            Pick a Home channel for this Hub, or switch access to Anyone in
                            workspace.
                          </T>
                        </span>
                        <Button size="xs" variant="outline" onClick={focusHomeChannelInAdvanced}>
                          <T>Set home channel</T>
                        </Button>
                      </div>
                    </AlertDescription>
                  </Alert>
                ) : null}

                {showAccessSubgroup ? (
                  <div className="flex flex-col gap-3 border-l border-border/60 pl-3">
                    {draft.accessPolicyMode === "selected" ? (
                      <div className="flex flex-col gap-2">
                        <span className="text-xs font-medium text-foreground">
                          <T>Allowed user groups (chat only)</T>
                        </span>
                        {draft.accessUserGroupIds.length > 0 ? (
                          <div className="flex flex-wrap gap-1.5">
                            {draft.accessUserGroupIds.map((groupId) => {
                              const matched = directoryGroups.find((g) => g.id === groupId);
                              return (
                                <Badge key={groupId} variant="outline" size="sm">
                                  <span className="inline-flex items-center gap-1">
                                    <span>{matched ? `@${matched.handle}` : groupId}</span>
                                    <button
                                      type="button"
                                      disabled={rowEditDisabled}
                                      aria-label={gt`Remove user group ${{ groupId }} from ${{ project: hub.projectTitle }}`}
                                      onClick={() =>
                                        setDraft((prev) => ({
                                          ...prev,
                                          accessUserGroupIds: prev.accessUserGroupIds.filter(
                                            (id) => id !== groupId,
                                          ),
                                        }))
                                      }
                                    >
                                      <XIcon className="size-3" />
                                    </button>
                                  </span>
                                </Badge>
                              );
                            })}
                          </div>
                        ) : null}
                        {directoryGroups.length > 0 ? (
                          <div className="flex flex-col gap-1">
                            <Input
                              size="sm"
                              value={accessGroupQuery}
                              disabled={rowEditDisabled}
                              placeholder={gt`Add a Slack user group…`}
                              aria-label={gt`Search allowed user groups for ${{ project: hub.projectTitle }}`}
                              onChange={(event) => setAccessGroupQuery(event.currentTarget.value)}
                            />
                            {accessGroupQuery.trim().length > 0 ? (
                              <div className="max-h-36 divide-y divide-border/50 overflow-y-auto border-y border-border/60">
                                {filteredAccessGroups.length > 0 ? (
                                  filteredAccessGroups.map((group) => (
                                    <button
                                      key={group.id}
                                      type="button"
                                      disabled={rowEditDisabled}
                                      className="flex w-full items-center justify-between gap-2 px-2 py-1 text-left text-xs hover:bg-muted/50"
                                      onClick={() => {
                                        setDraft((prev) => ({
                                          ...prev,
                                          accessUserGroupIds: [
                                            ...prev.accessUserGroupIds,
                                            group.id,
                                          ],
                                        }));
                                        setAccessGroupQuery("");
                                      }}
                                    >
                                      <span className="truncate font-medium text-foreground">
                                        {`@${group.handle}`}
                                      </span>
                                      <span className="truncate text-muted-foreground">
                                        {group.name}
                                      </span>
                                    </button>
                                  ))
                                ) : (
                                  <p className="px-2 py-1 text-xs text-muted-foreground">
                                    <T>No matching user groups.</T>
                                  </p>
                                )}
                              </div>
                            ) : null}
                          </div>
                        ) : (
                          <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
                            <Input
                              size="sm"
                              value={manualAccessGroupId}
                              disabled={rowEditDisabled}
                              placeholder={gt`Slack User Group ID (e.g. S0123456789)`}
                              aria-label={gt`Allowed Slack User Group ID for ${{ project: hub.projectTitle }}`}
                              onChange={(event) =>
                                setManualAccessGroupId(event.currentTarget.value)
                              }
                            />
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={rowEditDisabled || manualAccessGroupId.trim().length === 0}
                              onClick={() => {
                                const nextId = manualAccessGroupId.trim().toUpperCase();
                                if (
                                  nextId.length === 0 ||
                                  draft.accessUserGroupIds.includes(nextId)
                                ) {
                                  return;
                                }
                                setDraft((prev) => ({
                                  ...prev,
                                  accessUserGroupIds: [...prev.accessUserGroupIds, nextId],
                                }));
                                setManualAccessGroupId("");
                              }}
                            >
                              <T>Add group</T>
                            </Button>
                          </div>
                        )}
                      </div>
                    ) : null}

                    {hub.users === undefined && hub.enabled ? (
                      <div
                        data-slack-hub-collaborators={hub.projectId}
                        className="flex flex-col gap-1"
                      >
                        <span className="text-xs font-medium text-foreground">
                          <T>Project collaborators</T>
                        </span>
                        <p className="text-xs text-muted-foreground">
                          <T>Update this environment to manage project collaborators.</T>
                        </p>
                      </div>
                    ) : null}

                    {showCollaboratorsSection && hub.users !== undefined ? (
                      <div
                        data-slack-hub-collaborators={hub.projectId}
                        className="flex flex-col gap-2"
                      >
                        <div className="flex flex-col gap-0.5">
                          <span className="text-xs font-medium text-foreground">
                            <T>Project collaborators</T>
                          </span>
                          <p className="text-xs text-muted-foreground">
                            <T>
                              Chat collaborators can message this Hub. Operators can also click
                              ordinary Outbox buttons for this Hub.
                            </T>
                          </p>
                        </div>

                        {hub.users.length > 0 ? (
                          <div className="divide-y divide-border/50">
                            {hub.users.map((user) => (
                              <div
                                key={user.userId}
                                data-slack-hub-collaborator-id={user.userId}
                                data-slack-hub-project-id={hub.projectId}
                                className="flex items-center justify-between gap-2 py-1.5 text-sm"
                              >
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <span className="min-w-0 truncate text-xs font-medium text-foreground">
                                        {user.displayName || user.userId}
                                      </span>
                                    }
                                  />
                                  <TooltipPopup side="top">{user.userId}</TooltipPopup>
                                </Tooltip>
                                <div className="flex items-center gap-1.5">
                                  <Select
                                    value={user.role}
                                    disabled={
                                      !canManageUsers || creatingUserGroup || busyAction !== null
                                    }
                                    onValueChange={(value) => {
                                      if (value === "chat" || value === "operator") {
                                        void onChangeCollaboratorRole({
                                          projectId: hub.projectId,
                                          userId: user.userId,
                                          displayName: user.displayName,
                                          role: value,
                                        });
                                      }
                                    }}
                                  >
                                    <SelectTrigger
                                      size="sm"
                                      aria-label={gt`Role for collaborator ${{ userId: user.userId }} in ${{ project: hub.projectTitle }}`}
                                    >
                                      <SelectValue>
                                        {m(HUB_USER_ROLE_LABELS[user.role])}
                                      </SelectValue>
                                    </SelectTrigger>
                                    <SelectPopup align="end" alignItemWithTrigger={false}>
                                      {SLACK_HUB_USER_ROLES.map((role) => (
                                        <SelectItem key={role} value={role}>
                                          {m(HUB_USER_ROLE_LABELS[role])}
                                        </SelectItem>
                                      ))}
                                    </SelectPopup>
                                  </Select>
                                  <Button
                                    size="icon-xs"
                                    variant="ghost-muted"
                                    disabled={
                                      !canManageUsers || creatingUserGroup || busyAction !== null
                                    }
                                    aria-label={gt`Remove collaborator ${{ userId: user.userId }} from ${{ project: hub.projectTitle }}`}
                                    onClick={() =>
                                      void onRemoveCollaborator(hub.projectId, user.userId)
                                    }
                                  >
                                    <Trash2Icon className="size-3.5" />
                                  </Button>
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : null}

                        <SlackPeoplePicker
                          directoryUsers={directoryUsers}
                          excludeUserIds={existingCollaboratorIds}
                          disabled={!canManageUsers || creatingUserGroup || busyAction !== null}
                          showManualToggle={false}
                          manualIdLabel={gt`Collaborator Slack User ID for ${{ project: hub.projectTitle }}`}
                          manualNameLabel={gt`Collaborator name for ${{ project: hub.projectTitle }}`}
                          manualSubmitLabel={gt`Add`}
                          searchPlaceholder={gt`Search workspace people to add…`}
                          searchAriaLabel={gt`Search collaborators for ${{ project: hub.projectTitle }}`}
                          onAdd={(picked) =>
                            onAddCollaborator({
                              projectId: hub.projectId,
                              userId: picked.userId,
                              displayName: picked.displayName,
                            })
                          }
                        />
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}

          {/* Collapsed Advanced disclosure */}
          <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
            <CollapsibleTrigger
              aria-label={gt`Advanced settings for ${{ project: hub.projectTitle }}`}
              className="flex w-full items-center justify-between gap-2 border-t border-border/60 pt-2.5 text-left text-xs text-muted-foreground hover:text-foreground"
            >
              <span className="inline-flex items-center gap-1 font-medium">
                {advancedOpen ? (
                  <ChevronDownIcon className="size-3.5" />
                ) : (
                  <ChevronRightIcon className="size-3.5" />
                )}
                <T>Advanced</T>
              </span>
              {!advancedOpen && advancedSummaryParts.length > 0 ? (
                <span className="truncate text-2xs text-muted-foreground">
                  {advancedSummaryParts.join(" · ")}
                </span>
              ) : null}
            </CollapsibleTrigger>
            <CollapsiblePanel animate={false}>
              <div className="flex flex-col gap-3 pt-3">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {/* Home channel */}
                  <div className="flex flex-col gap-1">
                    <label className="text-xs text-muted-foreground">
                      <T>Home channel (optional)</T>
                    </label>
                    {directoryChannels.length > 0 ? (
                      <div className="flex flex-col gap-1">
                        {normalizedHomeChannelId !== null ? (
                          <div className="flex h-8 items-center justify-between gap-1 rounded-md border border-input bg-background px-2.5 text-xs">
                            <span className="inline-flex min-w-0 items-center gap-1 truncate text-foreground">
                              {selectedChannel?.isPrivate ? (
                                <LockIcon className="size-3 shrink-0 text-muted-foreground" />
                              ) : (
                                <HashIcon className="size-3 shrink-0 text-muted-foreground" />
                              )}
                              <span className="truncate">
                                {selectedChannel ? selectedChannel.name : normalizedHomeChannelId}
                              </span>
                            </span>
                            <button
                              type="button"
                              disabled={rowEditDisabled}
                              aria-label={gt`Clear home channel for ${{ project: hub.projectTitle }}`}
                              className="text-muted-foreground hover:text-foreground disabled:opacity-50"
                              onClick={() =>
                                setDraft((prev) => ({
                                  ...prev,
                                  homeChannelId: "",
                                  sharedHomeChannel: false,
                                }))
                              }
                            >
                              <XIcon className="size-3.5" />
                            </button>
                          </div>
                        ) : (
                          <Input
                            ref={homeChannelInputRef}
                            size="sm"
                            value={channelQuery}
                            disabled={rowEditDisabled}
                            placeholder={gt`Search channels…`}
                            aria-label={gt`Search home channel for ${{ project: hub.projectTitle }}`}
                            onChange={(event) => setChannelQuery(event.currentTarget.value)}
                          />
                        )}
                        {normalizedHomeChannelId === null && channelQuery.trim().length > 0 ? (
                          <div className="max-h-36 divide-y divide-border/50 overflow-y-auto border-y border-border/60">
                            {filteredChannels.length > 0 ? (
                              filteredChannels.map((channel) => (
                                <button
                                  key={channel.id}
                                  type="button"
                                  disabled={rowEditDisabled}
                                  className="flex w-full items-center gap-1.5 px-2 py-1 text-left text-xs hover:bg-muted/50"
                                  onClick={() => {
                                    setDraft((prev) => ({ ...prev, homeChannelId: channel.id }));
                                    setChannelQuery("");
                                  }}
                                >
                                  {channel.isPrivate ? (
                                    <LockIcon className="size-3 shrink-0 text-muted-foreground" />
                                  ) : (
                                    <HashIcon className="size-3 shrink-0 text-muted-foreground" />
                                  )}
                                  <span className="truncate font-medium text-foreground">
                                    {channel.name}
                                  </span>
                                </button>
                              ))
                            ) : (
                              <p className="px-2 py-1 text-xs text-muted-foreground">
                                <T>No matching channels where the bot is a member.</T>
                              </p>
                            )}
                          </div>
                        ) : null}
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 self-start text-2xs text-muted-foreground hover:text-foreground"
                          onClick={() => setChannelManualOpen((prev) => !prev)}
                        >
                          {channelManualOpen ? (
                            <ChevronDownIcon className="size-3" />
                          ) : (
                            <ChevronRightIcon className="size-3" />
                          )}
                          <T>Enter ID manually</T>
                        </button>
                        {channelManualOpen ? (
                          <Input
                            size="sm"
                            value={draft.homeChannelId}
                            disabled={rowEditDisabled}
                            placeholder="C0123456789"
                            aria-label={gt`Home channel ID for ${{ project: hub.projectTitle }}`}
                            onChange={(event) => {
                              const value = event.currentTarget.value;
                              setDraft((prev) => ({
                                ...prev,
                                homeChannelId: value,
                                ...(value.trim().length === 0 ? { sharedHomeChannel: false } : {}),
                              }));
                            }}
                          />
                        ) : null}
                      </div>
                    ) : (
                      <Input
                        ref={homeChannelInputRef}
                        size="sm"
                        value={draft.homeChannelId}
                        disabled={rowEditDisabled}
                        placeholder="C0123456789"
                        aria-label={gt`Home channel ID for ${{ project: hub.projectTitle }}`}
                        onChange={(event) => {
                          const value = event.currentTarget.value;
                          setDraft((prev) => ({
                            ...prev,
                            homeChannelId: value,
                            ...(value.trim().length === 0 ? { sharedHomeChannel: false } : {}),
                          }));
                        }}
                      />
                    )}
                  </div>

                  {/* Custom prefix handle */}
                  <div className="flex flex-col gap-1">
                    <label className="text-xs text-muted-foreground">
                      <T>Custom prefix handle (optional)</T>
                    </label>
                    <Input
                      size="sm"
                      value={draft.handle}
                      disabled={rowEditDisabled}
                      placeholder={
                        derivedSlug ? gt`Default: ${{ slug: derivedSlug }}` : gt`e.g. t3code`
                      }
                      aria-label={gt`Slack handle for ${{ project: hub.projectTitle }}`}
                      onChange={(event) => {
                        const value = event.currentTarget.value;
                        setDraft((prev) => ({ ...prev, handle: value }));
                      }}
                    />
                  </div>

                  {/* Outbox mirroring */}
                  <div className="flex flex-col gap-1">
                    <label className="text-xs text-muted-foreground">
                      <T>Outbox mirroring</T>
                    </label>
                    <Select
                      value={draft.mirrorOutboxMode}
                      disabled={rowEditDisabled}
                      onValueChange={(value) => {
                        if (
                          value === "off" ||
                          value === "correlated_only" ||
                          value === "attention"
                        ) {
                          setDraft((prev) => ({ ...prev, mirrorOutboxMode: value }));
                        }
                      }}
                    >
                      <SelectTrigger
                        size="sm"
                        aria-label={gt`Outbox mirroring for ${{ project: hub.projectTitle }}`}
                      >
                        <SelectValue>
                          {m(MIRROR_OUTBOX_MODE_LABELS[draft.mirrorOutboxMode])}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup align="end" alignItemWithTrigger={false}>
                        <SelectItem value="off">{m(MIRROR_OUTBOX_MODE_LABELS.off)}</SelectItem>
                        <SelectItem value="correlated_only">
                          {m(MIRROR_OUTBOX_MODE_LABELS.correlated_only)}
                        </SelectItem>
                        <SelectItem value="attention">
                          {m(MIRROR_OUTBOX_MODE_LABELS.attention)}
                        </SelectItem>
                      </SelectPopup>
                    </Select>
                  </div>

                  {/* Manual @group trigger ID fallback */}
                  {hasWorkspace ? (
                    <div className="flex flex-col gap-1">
                      <label className="text-xs text-muted-foreground">
                        <T>Manual @group ID (optional)</T>
                      </label>
                      <Input
                        size="sm"
                        value={draft.aliasSubteamId}
                        disabled={rowEditDisabled}
                        placeholder="S0123456789"
                        aria-label={gt`Slack User Group ID for ${{ project: hub.projectTitle }}`}
                        onChange={(event) => {
                          const value = event.currentTarget.value;
                          setDraft((prev) => ({ ...prev, aliasSubteamId: value }));
                        }}
                      />
                    </div>
                  ) : null}

                  {/* Reply display name & emoji */}
                  {hasWorkspace ? (
                    <>
                      <div className="flex flex-col gap-1">
                        <label className="text-xs text-muted-foreground">
                          <T>Reply display name (optional)</T>
                        </label>
                        <Input
                          size="sm"
                          value={draft.personaName}
                          disabled={rowEditDisabled}
                          placeholder={hub.projectTitle}
                          aria-label={gt`Slack display name for ${{ project: hub.projectTitle }}`}
                          onChange={(event) => {
                            const value = event.currentTarget.value;
                            setDraft((prev) => ({ ...prev, personaName: value }));
                          }}
                        />
                      </div>
                      <div className="flex flex-col gap-1">
                        <label className="text-xs text-muted-foreground">
                          <T>Reply emoji (optional)</T>
                        </label>
                        <Input
                          size="sm"
                          value={draft.personaEmoji}
                          disabled={rowEditDisabled}
                          placeholder=":rocket:"
                          aria-label={gt`Slack emoji for ${{ project: hub.projectTitle }}`}
                          onChange={(event) => {
                            const value = event.currentTarget.value;
                            setDraft((prev) => ({ ...prev, personaEmoji: value }));
                          }}
                        />
                      </div>
                    </>
                  ) : null}
                </div>

                {hasWorkspace && isRelayMode && capabilities?.customPersona === false ? (
                  <span className="text-2xs text-muted-foreground">
                    <T>
                      Upgrade Slack permissions above to customize reply display name and emoji.
                    </T>
                  </span>
                ) : null}

                {normalizedHomeChannelId !== null ? (
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex flex-col">
                      <span className="text-xs font-medium text-foreground">
                        <T>Shared Hub channel</T>
                      </span>
                      <span className="text-xs text-muted-foreground">
                        <T>
                          Route mentions in this home channel (and cross-channel #channel tags)
                          directly to this Hub.
                        </T>
                      </span>
                    </div>
                    <Switch
                      checked={effectiveSharedHomeChannel}
                      disabled={rowEditDisabled || sharedChannelRequired}
                      aria-label={gt`Shared Hub channel for ${{ project: hub.projectTitle }}`}
                      onCheckedChange={(checked) =>
                        setDraft((prev) => ({ ...prev, sharedHomeChannel: Boolean(checked) }))
                      }
                    />
                  </div>
                ) : null}

                {hasWorkspace &&
                (draft.accessPolicyMode === "shared_channel" ||
                  draft.accessPolicyMode === "workspace_members") ? (
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex flex-col">
                      <span className="text-xs font-medium text-foreground">
                        <T>Include Slack guests</T>
                      </span>
                      <span className="text-xs text-muted-foreground">
                        <T>Off by default. External Slack Connect users are always blocked.</T>
                      </span>
                    </div>
                    <Switch
                      checked={draft.includeGuests}
                      disabled={rowEditDisabled}
                      aria-label={gt`Include Slack guests for ${{ project: hub.projectTitle }}`}
                      onCheckedChange={(checked) =>
                        setDraft((prev) => ({ ...prev, includeGuests: Boolean(checked) }))
                      }
                    />
                  </div>
                ) : null}

                {hasWorkspace && hub.users !== undefined && directoryUsers.length > 0 ? (
                  <div className="flex flex-col gap-1.5 border-t border-border/60 pt-3">
                    <label className="text-xs text-muted-foreground">
                      <T>Add collaborator by Slack User ID (for large workspaces)</T>
                    </label>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                      <Input
                        size="sm"
                        value={manualCollaboratorId}
                        disabled={!canManageUsers || creatingUserGroup || busyAction !== null}
                        placeholder={gt`Slack User ID (e.g. U0123456789)`}
                        aria-label={gt`Manual collaborator Slack User ID for ${{ project: hub.projectTitle }}`}
                        onChange={(event) => setManualCollaboratorId(event.currentTarget.value)}
                      />
                      <Input
                        size="sm"
                        value={manualCollaboratorName}
                        disabled={!canManageUsers || creatingUserGroup || busyAction !== null}
                        placeholder={gt`Name (optional)`}
                        aria-label={gt`Manual collaborator name for ${{ project: hub.projectTitle }}`}
                        onChange={(event) => setManualCollaboratorName(event.currentTarget.value)}
                      />
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={
                          !canManageUsers ||
                          creatingUserGroup ||
                          busyAction !== null ||
                          manualCollaboratorId.trim().length === 0
                        }
                        onClick={async () => {
                          const ok = await onAddCollaborator({
                            projectId: hub.projectId,
                            userId: manualCollaboratorId.trim(),
                            displayName: manualCollaboratorName.trim(),
                          });
                          if (ok) {
                            setManualCollaboratorId("");
                            setManualCollaboratorName("");
                          }
                        }}
                      >
                        <T>Add</T>
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            </CollapsiblePanel>
          </Collapsible>
        </>
      ) : null}
    </div>
  );
}

function ProjectHubSlackEnvironmentPanel({
  environmentId,
  embedded = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly embedded?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();

  const canRead = useAtomValue(
    serverEnvironment.projectHubSlackGetStatus.permissionAtom(environmentId),
  );
  const canListDirectory = useAtomValue(
    serverEnvironment.projectHubSlackListDirectory.permissionAtom(environmentId),
  );
  const canStartOAuth = useAtomValue(
    serverEnvironment.projectHubSlackStartOAuth.permissionAtom(environmentId),
  );
  const canConnect = useAtomValue(
    serverEnvironment.projectHubSlackConnect.permissionAtom(environmentId),
  );
  const canDisconnect = useAtomValue(
    serverEnvironment.projectHubSlackDisconnect.permissionAtom(environmentId),
  );
  const canManageUsers = useAtomValue(
    serverEnvironment.projectHubSlackUpdateUsers.permissionAtom(environmentId),
  );
  const canCreateLinkCode = useAtomValue(
    serverEnvironment.projectHubSlackCreateLinkCode.permissionAtom(environmentId),
  );
  const canUpdateHub = useAtomValue(
    serverEnvironment.projectHubSlackUpdateHub.permissionAtom(environmentId),
  );
  const canCreateUserGroup = useAtomValue(
    serverEnvironment.projectHubSlackCreateUserGroup.permissionAtom(environmentId),
  );

  const runGetStatus = useAtomCommand(serverEnvironment.projectHubSlackGetStatus, {
    reportFailure: false,
  });
  const runListDirectory = useAtomCommand(serverEnvironment.projectHubSlackListDirectory, {
    reportFailure: false,
  });
  const runStartOAuth = useAtomCommand(serverEnvironment.projectHubSlackStartOAuth, {
    reportFailure: false,
  });
  const runConnect = useAtomCommand(serverEnvironment.projectHubSlackConnect, {
    reportFailure: false,
  });
  const runDisconnect = useAtomCommand(serverEnvironment.projectHubSlackDisconnect, {
    reportFailure: false,
  });
  const runCreateLinkCode = useAtomCommand(serverEnvironment.projectHubSlackCreateLinkCode, {
    reportFailure: false,
  });
  const runUpdateUsers = useAtomCommand(serverEnvironment.projectHubSlackUpdateUsers, {
    reportFailure: false,
  });
  const runUpdateHub = useAtomCommand(serverEnvironment.projectHubSlackUpdateHub, {
    reportFailure: false,
  });
  const runCreateUserGroup = useAtomCommand(serverEnvironment.projectHubSlackCreateUserGroup, {
    reportFailure: false,
  });

  const [status, setStatus] = useState<ProjectHubSlackStatus | null>(null);
  const [directory, setDirectory] = useState<ProjectHubSlackDirectory | null>(null);
  const [directoryLoading, setDirectoryLoading] = useState(false);
  const [createdLinkCode, setCreatedLinkCode] = useState<ProjectHubSlackCreatedLinkCode | null>(
    null,
  );
  const [pendingAuthorizeUrl, setPendingAuthorizeUrl] = useState<string | null>(null);
  const [awaitingUpgrade, setAwaitingUpgrade] = useState(false);
  const [advancedOpenOverride, setAdvancedOpenOverride] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(canRead);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [showManifestYaml, setShowManifestYaml] = useState(false);
  const [appTokenInput, setAppTokenInput] = useState("");
  const [botTokenInput, setBotTokenInput] = useState("");

  const { copyToClipboard: copyYaml, isCopied: yamlCopied } = useCopyToClipboard();
  const { copyToClipboard: copyLinkCmd, isCopied: linkCmdCopied } = useCopyToClipboard();

  const reportError = (title: string, error: unknown) => {
    const detail = thrownErrorMessage(error, resolveMessage) ?? gt`An error occurred.`;
    setActionError(detail);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: detail,
      }),
    );
  };

  const applyStatus = (next: ProjectHubSlackStatus) => {
    setStatus(next);
    if (next.connectionState !== "connecting") {
      setPendingAuthorizeUrl(null);
    }
    if (
      !next.configured ||
      next.connectionState === "disconnected" ||
      next.needsScopeUpgrade === false
    ) {
      setAwaitingUpgrade(false);
    }
    if (!next.configured || next.connectionState === "disconnected") {
      setDirectory(null);
    }
    setCreatedLinkCode((prev) => {
      if (
        prev === null ||
        !next.enabled ||
        next.connectionState === "disconnected" ||
        next.pendingLinkCode === null
      ) {
        return null;
      }
      if (prev.expiresAt !== next.pendingLinkCode.expiresAt) return null;
      const expiresAtMs = Date.parse(prev.expiresAt);
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) return null;
      return {
        ...prev,
        remainingAttempts: next.pendingLinkCode.remainingAttempts,
      };
    });
  };

  const refreshDirectory = async (forceRefresh: boolean) => {
    if (!canListDirectory) return;
    setDirectoryLoading(true);
    const result = await runListDirectory({
      environmentId,
      input: forceRefresh ? { refresh: true } : {},
    });
    setDirectoryLoading(false);
    if (result._tag === "Success") {
      setDirectory(result.value);
    }
  };

  const refreshStatus = async () => {
    if (!canRead) return;
    setLoading(true);
    setLoadError(null);
    const result = await runGetStatus({ environmentId, input: {} });
    setLoading(false);
    if (result._tag === "Success") {
      applyStatus(result.value);
    } else {
      setCreatedLinkCode(null);
      setLoadError(
        thrownErrorMessage(squashAtomCommandFailure(result), resolveMessage) ??
          gt`Could not load Slack status.`,
      );
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Slack bridge status from the selected server environment
  useEffect(() => {
    if (!canRead) return;
    let active = true;
    void (async () => {
      const result = await runGetStatus({ environmentId, input: {} });
      if (!active) return;
      setLoading(false);
      if (result._tag === "Success") {
        setStatus(result.value);
        setCreatedLinkCode((prev) => {
          if (
            prev === null ||
            !result.value.enabled ||
            result.value.connectionState === "disconnected" ||
            result.value.pendingLinkCode === null
          ) {
            return null;
          }
          if (prev.expiresAt !== result.value.pendingLinkCode.expiresAt) return null;
          const expiresAtMs = Date.parse(prev.expiresAt);
          if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) return null;
          return {
            ...prev,
            remainingAttempts: result.value.pendingLinkCode.remainingAttempts,
          };
        });
        setLoadError(null);
      } else {
        setCreatedLinkCode(null);
        setLoadError(
          thrownErrorMessage(squashAtomCommandFailure(result), resolveMessage) ??
            gt`Could not load Slack status.`,
        );
      }
    })();
    return () => {
      active = false;
    };
  }, [canRead, environmentId, gt, runGetStatus]);

  const isDirectoryEligible =
    canListDirectory &&
    Boolean(status?.configured) &&
    status?.connectionState === "connected" &&
    !status.copiedStateBlocked &&
    status.policyDeniedBy === null;
  const isDirectoryResetState = !status?.configured || status.connectionState === "disconnected";
  const capabilitiesKey = status?.capabilities
    ? `${status.capabilities.customPersona ? 1 : 0}:${status.capabilities.userGroups ? 1 : 0}:${status.capabilities.userGroupsWrite ? 1 : 0}:${status.capabilities.channelPicker ? 1 : 0}`
    : null;
  const prevDirectoryCapabilitiesRef = useRef<{
    readonly environmentId: EnvironmentId;
    readonly capabilitiesKey: string | null;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches Slack workspace directory once connected and force-refreshes when granted capabilities change
  useEffect(() => {
    if (!isDirectoryEligible) {
      if (isDirectoryResetState) {
        prevDirectoryCapabilitiesRef.current = null;
      }
      return;
    }
    const prev = prevDirectoryCapabilitiesRef.current;
    const forceRefresh =
      prev !== null &&
      prev.environmentId === environmentId &&
      prev.capabilitiesKey !== capabilitiesKey;
    prevDirectoryCapabilitiesRef.current = { environmentId, capabilitiesKey };
    let active = true;
    void (async () => {
      const result = await runListDirectory({
        environmentId,
        input: forceRefresh ? { refresh: true } : {},
      });
      if (!active) return;
      if (result._tag === "Success") {
        setDirectory(result.value);
      }
    })();
    return () => {
      active = false;
    };
  }, [
    capabilitiesKey,
    environmentId,
    isDirectoryEligible,
    isDirectoryResetState,
    runListDirectory,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clear displayed one-time link code when its server expiry passes
  useEffect(() => {
    if (createdLinkCode === null) return;
    const expiresAtMs = Date.parse(createdLinkCode.expiresAt);
    const delayMs = Number.isFinite(expiresAtMs) ? Math.max(0, expiresAtMs - Date.now()) : 0;
    // Cap delay below 2^31-1 ms so browsers do not overflow setTimeout to 0ms.
    if (delayMs > 2_147_483_647) return;
    const timer = window.setTimeout(() => {
      setCreatedLinkCode(null);
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [createdLinkCode]);

  const isRelayConnecting =
    status?.transportMode === "relay" && status.connectionState === "connecting";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls server status while connecting and refreshes on tab focus while an external Slack OAuth or scope-upgrade flow is in flight
  useEffect(() => {
    if (!canRead || (!isRelayConnecting && !awaitingUpgrade)) return;
    let active = true;
    const poll = async () => {
      const result = await runGetStatus({ environmentId, input: {} });
      if (!active || result._tag !== "Success") return;
      setStatus(result.value);
      if (result.value.connectionState !== "connecting") {
        setPendingAuthorizeUrl(null);
      }
      if (
        !result.value.configured ||
        result.value.connectionState === "disconnected" ||
        result.value.needsScopeUpgrade === false
      ) {
        setAwaitingUpgrade(false);
      }
    };
    const timer = isRelayConnecting
      ? window.setInterval(() => {
          void poll();
        }, 2_500)
      : null;
    const onFocus = () => {
      void poll();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      active = false;
      if (timer !== null) window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [awaitingUpgrade, canRead, environmentId, isRelayConnecting, runGetStatus]);

  const openExternalAuthorizeUrl = async (url: string) => {
    try {
      await ensureLocalApi().shell.openExternal(url);
    } catch (error) {
      reportError(gt`Could not open Slack authorization page`, error);
    }
  };

  const handleStartOAuth = async () => {
    const wasConnected = status?.connectionState === "connected";
    setBusyAction("start-oauth");
    setActionError(null);
    const returnSurface =
      typeof window !== "undefined" && window.desktopBridge
        ? ("desktop" as const)
        : ("web" as const);
    const result = await runStartOAuth({
      environmentId,
      input: { returnSurface },
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      applyStatus(result.value.status);
      if (wasConnected && result.value.status.needsScopeUpgrade !== false) {
        setAwaitingUpgrade(true);
      }
      setPendingAuthorizeUrl(result.value.authorizeUrl);
      await openExternalAuthorizeUrl(result.value.authorizeUrl);
    } else {
      reportError(gt`Could not start Slack connection`, squashAtomCommandFailure(result));
    }
  };

  const handleCancelOAuth = async () => {
    setBusyAction("cancel-oauth");
    setActionError(null);
    const result = await runDisconnect({
      environmentId,
      input: { clearTokens: false },
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      setPendingAuthorizeUrl(null);
      setAwaitingUpgrade(false);
      applyStatus(result.value);
    } else {
      reportError(gt`Could not cancel Slack connection`, squashAtomCommandFailure(result));
    }
  };

  const handleConnect = async () => {
    setBusyAction("connect");
    setActionError(null);
    const trimmedApp = appTokenInput.trim();
    const trimmedBot = botTokenInput.trim();
    const result = await runConnect({
      environmentId,
      input: {
        ...(trimmedApp.length > 0 ? { appToken: trimmedApp } : {}),
        ...(trimmedBot.length > 0 ? { botToken: trimmedBot } : {}),
        enabled: true,
      },
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      applyStatus(result.value);
      setAppTokenInput("");
      setBotTokenInput("");
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: gt`Slack verified and connected`,
        }),
      );
    } else {
      reportError(gt`Could not connect Slack`, squashAtomCommandFailure(result));
    }
  };

  const handleDisconnect = async (clearTokens: boolean) => {
    setBusyAction(clearTokens ? "clear" : "disconnect");
    setActionError(null);
    const result = await runDisconnect({
      environmentId,
      input: { clearTokens },
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      setCreatedLinkCode(null);
      applyStatus(result.value);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: clearTokens ? gt`Slack disconnected and tokens cleared` : gt`Slack disconnected`,
        }),
      );
    } else {
      reportError(gt`Could not disconnect Slack`, squashAtomCommandFailure(result));
    }
  };

  const handleCreateLinkCode = async () => {
    setBusyAction("link-code");
    setActionError(null);
    const result = await runCreateLinkCode({ environmentId, input: {} });
    setBusyAction(null);
    if (result._tag === "Success") {
      setStatus(result.value.status);
      setCreatedLinkCode(result.value.linkCode);
    } else {
      reportError(gt`Could not generate link code`, squashAtomCommandFailure(result));
    }
  };

  const handleAddUser = async (input: {
    readonly userId: string;
    readonly displayName: string;
  }): Promise<boolean> => {
    const trimmedId = input.userId.trim();
    if (trimmedId.length === 0) return false;
    setBusyAction("add-user");
    setActionError(null);
    const trimmedName = input.displayName.trim();
    const result = await runUpdateUsers({
      environmentId,
      input: {
        action: "add",
        userId: trimmedId,
        ...(trimmedName.length > 0 ? { displayName: trimmedName } : {}),
      },
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      applyStatus(result.value);
      return true;
    }
    reportError(gt`Could not authorize Slack user`, squashAtomCommandFailure(result));
    return false;
  };

  const handleRemoveUser = async (userId: string) => {
    setBusyAction(`remove-user:${userId}`);
    setActionError(null);
    const result = await runUpdateUsers({
      environmentId,
      input: {
        action: "remove",
        userId,
      },
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      applyStatus(result.value);
    } else {
      reportError(gt`Could not remove Slack user`, squashAtomCommandFailure(result));
    }
  };

  const handleAddHubCollaborator = async (input: {
    readonly projectId: ProjectHubSlackHubConfig["projectId"];
    readonly userId: string;
    readonly displayName: string;
    readonly role?: ProjectHubSlackHubUserRole;
  }): Promise<boolean> => {
    const trimmedId = input.userId.trim();
    if (trimmedId.length === 0) return false;
    setBusyAction(`add-hub-user:${input.projectId}`);
    setActionError(null);
    const trimmedName = input.displayName.trim();
    const result = await runUpdateUsers({
      environmentId,
      input: {
        projectId: input.projectId,
        action: "add_hub_collaborator",
        userId: trimmedId,
        ...(trimmedName.length > 0 ? { displayName: trimmedName } : {}),
        ...(input.role !== undefined ? { role: input.role } : {}),
      },
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      applyStatus(result.value);
      return true;
    }
    reportError(gt`Could not add project collaborator`, squashAtomCommandFailure(result));
    return false;
  };

  const handleChangeCollaboratorRole = async (input: {
    readonly projectId: ProjectHubSlackHubConfig["projectId"];
    readonly userId: string;
    readonly displayName: string;
    readonly role: ProjectHubSlackHubUserRole;
  }) => {
    setBusyAction(`role-hub-user:${input.projectId}:${input.userId}`);
    setActionError(null);
    const result = await runUpdateUsers({
      environmentId,
      input: {
        projectId: input.projectId,
        action: "add_hub_collaborator",
        userId: input.userId,
        displayName: input.displayName,
        role: input.role,
      },
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      applyStatus(result.value);
    } else {
      reportError(gt`Could not update collaborator role`, squashAtomCommandFailure(result));
    }
  };

  const handleRemoveHubCollaborator = async (
    projectId: ProjectHubSlackHubConfig["projectId"],
    userId: string,
  ) => {
    setBusyAction(`remove-hub-user:${projectId}:${userId}`);
    setActionError(null);
    const result = await runUpdateUsers({
      environmentId,
      input: {
        projectId,
        action: "remove_hub_collaborator",
        userId,
      },
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      applyStatus(result.value);
    } else {
      reportError(gt`Could not remove project collaborator`, squashAtomCommandFailure(result));
    }
  };

  const handleSaveHub = async (input: ProjectHubSlackUpdateHubInput): Promise<boolean> => {
    setBusyAction(`hub:${input.projectId}`);
    setActionError(null);
    const result = await runUpdateHub({
      environmentId,
      input,
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      applyStatus(result.value);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: gt`Slack Hub settings saved`,
        }),
      );
      return true;
    }
    reportError(gt`Could not save Hub settings`, squashAtomCommandFailure(result));
    return false;
  };

  const handleCreateUserGroup = async (input: {
    readonly projectId: ProjectHubSlackHubConfig["projectId"];
    readonly name: string;
    readonly handle: string;
  }): Promise<CreateSlackUserGroupOutcome> => {
    setBusyAction(`create-group:${input.projectId}`);
    setActionError(null);
    const result = await runCreateUserGroup({
      environmentId,
      input,
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      applyStatus(result.value.status);
      const created = result.value.userGroup;
      setDirectory((prev) => {
        if (prev === null) {
          return {
            users: [],
            userGroups: [created],
            channels: [],
            fetchedAt: new Date().toISOString(),
          };
        }
        const merged = [
          ...prev.userGroups.filter((group) => group.id !== created.id),
          created,
        ].toSorted((a, b) => a.handle.localeCompare(b.handle));
        return { ...prev, userGroups: merged };
      });
      if (result.value.routingSyncWarning === undefined) {
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: gt`Created @${{ handle: created.handle }}`,
          }),
        );
      }
      return {
        ok: true,
        userGroup: created,
        ...(result.value.routingSyncWarning !== undefined
          ? { routingSyncWarning: result.value.routingSyncWarning }
          : {}),
      };
    }
    const failure = squashAtomCommandFailure(result);
    const errorCode = resolveSlackUserGroupCreateErrorCode(failure);
    const detail =
      thrownErrorMessage(failure, resolveMessage) ?? gt`Could not create Slack User Group.`;
    return { ok: false, errorCode, message: detail };
  };

  if (!canRead) {
    const notice = (
      <p className="text-sm text-muted-foreground">
        <T>Your session does not have permission to view Project Hub Slack settings.</T>
      </p>
    );
    return embedded ? notice : <SettingsPageContainer>{notice}</SettingsPageContainer>;
  }

  const canSubmitConnect =
    canConnect &&
    busyAction === null &&
    !status?.copiedStateBlocked &&
    status?.policyDeniedBy === null &&
    ((appTokenInput.trim().length > 0 && botTokenInput.trim().length > 0) ||
      Boolean(status?.configured && status.transportMode === "socket_mode"));

  const canTriggerOAuth =
    canStartOAuth &&
    busyAction === null &&
    Boolean(status?.relayAvailable) &&
    !status?.copiedStateBlocked &&
    status?.policyDeniedBy === null;

  const primaryView = derivePrimarySlackCardView(status);
  const isRelayOffline =
    status !== null &&
    status.transportMode === "relay" &&
    status.connectionState === "connected" &&
    !status.tunnelReachable;
  const isHealthyConnected =
    status !== null &&
    loadError === null &&
    status.connectionState === "connected" &&
    !isRelayOffline;
  const hasWorkspace = Boolean(status?.configured || status?.teamId);
  const defaultAdvancedOpen =
    status !== null &&
    (!status.relayAvailable || (status.configured && status.transportMode === "socket_mode"));
  const advancedOpen = advancedOpenOverride ?? defaultAdvancedOpen;

  const installedByUser =
    status?.installedByUserId != null
      ? status.users.find((user) => user.userId === status.installedByUserId)
      : undefined;
  const installedByLabel =
    installedByUser?.displayName && installedByUser.displayName !== status?.installedByUserId
      ? `${installedByUser.displayName} (${status?.installedByUserId})`
      : (status?.installedByUserId ?? null);

  const effectiveTagCounts = new Map<string, number>();
  for (const hub of status?.hubs ?? []) {
    if (!hub.hubEnabled || !hub.enabled) continue;
    const effectiveTag = hub.handle ?? deriveSlackHandleFromProjectTitle(hub.projectTitle);
    if (effectiveTag !== null) {
      effectiveTagCounts.set(effectiveTag, (effectiveTagCounts.get(effectiveTag) ?? 0) + 1);
    }
  }
  const existingAdminIds = new Set((status?.users ?? []).map((u) => u.userId));

  const content = (
    <>
      {loadError ? (
        <Alert variant="error">
          <AlertTriangleIcon />
          <AlertTitle>
            <T>Could not load Slack bridge status</T>
          </AlertTitle>
          <AlertDescription>{loadError}</AlertDescription>
        </Alert>
      ) : null}

      {actionError ? (
        <Alert variant="error">
          <AlertTriangleIcon />
          <AlertDescription>{actionError}</AlertDescription>
        </Alert>
      ) : null}

      {status?.copiedStateBlocked ? (
        <Alert variant="warning">
          <AlertTriangleIcon />
          <AlertTitle>
            <T>Paused on copied server state</T>
          </AlertTitle>
          <AlertDescription>
            <T>
              This server is running on a copied database, so Slack Socket Mode stays disconnected
              and will never steal live events from the original environment.
            </T>
          </AlertDescription>
        </Alert>
      ) : null}

      {status?.policyDeniedBy ? (
        <Alert variant="warning">
          <ShieldAlertIcon />
          <AlertTitle>
            <T>Disabled by managed policy</T>
          </AlertTitle>
          <AlertDescription>
            <T>
              <Var>{status.policyDeniedBy}</Var> disables external webhook and Slack bridge intake
              on this host.
            </T>
          </AlertDescription>
        </Alert>
      ) : null}

      {status?.multiConnectionWarning ? (
        <Alert variant="warning">
          <AlertTriangleIcon />
          <AlertTitle>
            <T>Multiple Socket Mode connections detected</T>
          </AlertTitle>
          <AlertDescription>
            <T>
              Slack reported <Var>{status.numConnections}</Var> active connections or rapid
              disconnects. Use one dedicated Slack app per B3 environment so live servers do not
              compete for events.
            </T>
          </AlertDescription>
        </Alert>
      ) : null}

      <SettingsSection
        {...searchableSetting("project-hub-slack")}
        headerAction={
          isHealthyConnected ? undefined : (
            <div className="flex items-center gap-2">
              {status ? (
                <Badge
                  variant={
                    isRelayOffline ? "warning" : connectionBadgeVariant(status.connectionState)
                  }
                >
                  {isRelayOffline ? (
                    <T>Offline</T>
                  ) : (
                    m(CONNECTION_STATE_LABELS[status.connectionState])
                  )}
                </Badge>
              ) : null}
              <Button
                size="xs"
                variant="ghost"
                disabled={loading || busyAction !== null}
                onClick={() => void refreshStatus()}
              >
                <RefreshCwIcon className="size-3.5" />
                <T>Refresh</T>
              </Button>
            </div>
          )
        }
      >
        <div className="flex flex-col gap-3 px-3 py-3 sm:px-4">
          {primaryView.kind === "relay_connected" && status ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    {status.teamId ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <span className="truncate text-sm font-medium text-foreground">
                              {status.teamName || status.teamId || gt`Slack Workspace`}
                            </span>
                          }
                        />
                        <TooltipPopup side="top">
                          {gt`Workspace ID: ${{ teamId: status.teamId }}`}
                        </TooltipPopup>
                      </Tooltip>
                    ) : (
                      <span className="truncate text-sm font-medium text-foreground">
                        {status.teamName || gt`Slack Workspace`}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {installedByLabel ? (
                      <T>
                        Connected by <Var>{installedByLabel}</Var>.
                      </T>
                    ) : (
                      <T>Connected.</T>
                    )}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {isHealthyConnected ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={loading || busyAction !== null}
                      onClick={() => void refreshStatus()}
                    >
                      <RefreshCwIcon className="size-3.5" />
                      <T>Refresh</T>
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!canDisconnect || busyAction !== null}
                    onClick={() => void handleDisconnect(true)}
                  >
                    <T>Disconnect</T>
                  </Button>
                </div>
              </div>
              {status.needsScopeUpgrade ? (
                <Alert variant="warning">
                  <AlertTriangleIcon />
                  <AlertTitle>
                    <T>Upgrade Slack permissions</T>
                  </AlertTitle>
                  <AlertDescription>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        <T>
                          Re-authorize once to unlock @group triggers, custom Hub names &amp; emoji,
                          image forwarding, and the searchable channel picker.
                        </T>
                      </span>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!canTriggerOAuth}
                        onClick={() => void handleStartOAuth()}
                      >
                        <ExternalLinkIcon className="size-3.5" />
                        <T>Upgrade permissions</T>
                      </Button>
                    </div>
                  </AlertDescription>
                </Alert>
              ) : null}
              {!primaryView.tunnelReachable ? (
                <Alert variant="warning">
                  <AlertTriangleIcon />
                  <AlertTitle>
                    <T>T3 Connect tunnel offline</T>
                  </AlertTitle>
                  <AlertDescription>
                    <T>
                      Slack messages and button clicks will resume automatically when this
                      environment&apos;s T3 Connect tunnel reconnects. No re-authorization is
                      needed.
                    </T>
                  </AlertDescription>
                </Alert>
              ) : null}
            </>
          ) : primaryView.kind === "relay_reauth_required" && status ? (
            <>
              <Alert variant="warning">
                <AlertTriangleIcon />
                <AlertTitle>
                  <T>Slack needs to be reconnected</T>
                </AlertTitle>
                <AlertDescription>
                  {primaryView.reason === "relay_unlinked" ? (
                    <T>
                      This environment&apos;s T3 Connect link was removed. Re-link T3 Connect in{" "}
                      <Link to="/settings/connections" className="underline underline-offset-2">
                        Connections
                      </Link>
                      , then reconnect Slack.
                    </T>
                  ) : primaryView.reason === "app_uninstalled" ? (
                    <T>
                      The B3 Project Hub app was uninstalled from{" "}
                      <Var>{status.teamName || status.teamId || gt`your Slack workspace`}</Var>.
                      Reconnect Slack to restore access (your Hub handles and operators are
                      preserved).
                    </T>
                  ) : (
                    <T>
                      Slack authorization for{" "}
                      <Var>{status.teamName || status.teamId || gt`your Slack workspace`}</Var> was
                      revoked. Reconnect Slack to restore access (your Hub handles and operators are
                      preserved).
                    </T>
                  )}
                </AlertDescription>
              </Alert>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  disabled={!canTriggerOAuth}
                  onClick={() => void handleStartOAuth()}
                >
                  <ExternalLinkIcon className="size-3.5" />
                  <T>Reconnect Slack</T>
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!canDisconnect || busyAction !== null}
                  onClick={() => void handleDisconnect(true)}
                >
                  <T>Disconnect</T>
                </Button>
              </div>
            </>
          ) : primaryView.kind === "relay_connecting" ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-col gap-0.5">
                <span className="text-sm font-medium text-foreground">
                  <T>Connecting to Slack…</T>
                </span>
                <p className="text-xs text-muted-foreground">
                  <T>
                    Complete the authorization prompt in your browser to finish connecting your
                    workspace.
                  </T>
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {pendingAuthorizeUrl ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busyAction !== null}
                    onClick={() => void openExternalAuthorizeUrl(pendingAuthorizeUrl)}
                  >
                    <ExternalLinkIcon className="size-3.5" />
                    <T>Open Slack</T>
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!canDisconnect || busyAction !== null}
                  onClick={() => void handleCancelOAuth()}
                >
                  <T>Cancel</T>
                </Button>
              </div>
            </div>
          ) : primaryView.kind === "relay_ready" ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-sm font-medium text-foreground">
                  <T>1-click Slack setup</T>
                </span>
                <p className="text-xs text-muted-foreground">
                  <T>
                    Connect your Slack workspace in one click. Your Slack account is authorized
                    automatically.
                  </T>
                </p>
                {primaryView.switchingFromSocketMode ? (
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Connecting here will replace your Socket Mode setup once Slack authorization
                      completes.
                    </T>
                  </p>
                ) : null}
              </div>
              <Button size="sm" disabled={!canTriggerOAuth} onClick={() => void handleStartOAuth()}>
                <ExternalLinkIcon className="size-3.5" />
                <T>Connect Slack</T>
              </Button>
            </div>
          ) : primaryView.kind === "relay_unavailable" ? (
            <div className="flex flex-col gap-1">
              <span className="text-sm font-medium text-foreground">
                <T>1-click Slack setup requires T3 Connect</T>
              </span>
              <p className="text-xs text-muted-foreground">
                <T>
                  Link this environment to T3 Connect in{" "}
                  <Link to="/settings/connections" className="underline underline-offset-2">
                    Connections
                  </Link>{" "}
                  to enable 1-click Slack setup, or configure a self-hosted Socket Mode app below.
                </T>
              </p>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              <T>Loading Slack status…</T>
            </p>
          )}
        </div>

        <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpenOverride}>
          <CollapsibleTrigger className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-xs font-medium text-muted-foreground hover:text-foreground sm:px-4">
            <span className="inline-flex items-center gap-1.5">
              {advancedOpen ? (
                <ChevronDownIcon className="size-3.5" />
              ) : (
                <ChevronRightIcon className="size-3.5" />
              )}
              <T>Advanced / Self-hosted (Socket Mode)</T>
            </span>
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <div className="divide-y divide-border/70 border-t border-border/70">
              <div className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
                {gt`Connect your own Slack app over Socket Mode to message Project Hub Coordinators and get replies in the same Slack thread.`}
              </div>
              <SettingsRow
                title={gt`1. Create a Slack app`}
                description={gt`Create a dedicated Socket Mode app for this environment with pre-filled scopes and bot events.`}
                control={
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {status?.createAppUrl ? (
                      <a
                        href={status.createAppUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 rounded-md border border-input bg-background px-3 py-1.5 text-xs font-medium text-foreground shadow-xs hover:bg-accent"
                      >
                        <ExternalLinkIcon className="size-3.5" />
                        <T>Create Slack App</T>
                      </a>
                    ) : null}
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!status}
                      onClick={() => setShowManifestYaml((prev) => !prev)}
                    >
                      {showManifestYaml ? <T>Hide manifest YAML</T> : <T>Manifest YAML</T>}
                    </Button>
                  </div>
                }
              />

              {showManifestYaml && status ? (
                <div className="flex flex-col gap-2 px-3 py-3 sm:px-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground">
                      <T>Copyable Slack app manifest (YAML)</T>
                    </span>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => copyYaml(status.manifestYaml)}
                    >
                      {yamlCopied ? (
                        <CheckIcon className="size-3.5" />
                      ) : (
                        <CopyIcon className="size-3.5" />
                      )}
                      {yamlCopied ? <T>Copied</T> : <T>Copy YAML</T>}
                    </Button>
                  </div>
                  <pre className="max-h-64 overflow-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs text-foreground">
                    {status.manifestYaml}
                  </pre>
                </div>
              ) : null}

              <div className="flex flex-col gap-3 px-3 py-3 sm:px-4">
                <div className="flex flex-col gap-0.5">
                  <span className="text-sm font-medium text-foreground">
                    <T>2. Paste tokens & connect</T>
                  </span>
                  {status?.configured && status.transportMode === "socket_mode" ? (
                    <p className="text-xs text-muted-foreground">
                      <T>
                        Workspace: <Var>{status.teamName || status.teamId || "-"}</Var> · Bot:{" "}
                        <Var>{status.botUserId ?? "-"}</Var> · App token:{" "}
                        <Var>{status.appTokenLast4 ? `••••${status.appTokenLast4}` : "-"}</Var> ·
                        Bot token:{" "}
                        <Var>{status.botTokenLast4 ? `••••${status.botTokenLast4}` : "-"}</Var>
                      </T>
                    </p>
                  ) : null}
                  {status?.lastError ? (
                    <p className="text-xs text-destructive">
                      <T>
                        Last error: <Var>{status.lastError}</Var>
                      </T>
                    </p>
                  ) : null}
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="flex flex-col gap-1">
                    <label htmlFor="slack-app-token" className="text-xs text-muted-foreground">
                      <T>App-Level Token (xapp-...)</T>
                    </label>
                    <Input
                      id="slack-app-token"
                      size="sm"
                      type="password"
                      autoComplete="off"
                      value={appTokenInput}
                      disabled={!canConnect || busyAction !== null}
                      placeholder={
                        status?.appTokenLast4
                          ? gt`Saved (••••${{ last4: status.appTokenLast4 }}), paste to rotate`
                          : "xapp-1-..."
                      }
                      onChange={(event) => setAppTokenInput(event.currentTarget.value)}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label htmlFor="slack-bot-token" className="text-xs text-muted-foreground">
                      <T>Bot User OAuth Token (xoxb-...)</T>
                    </label>
                    <Input
                      id="slack-bot-token"
                      size="sm"
                      type="password"
                      autoComplete="off"
                      value={botTokenInput}
                      disabled={!canConnect || busyAction !== null}
                      placeholder={
                        status?.botTokenLast4
                          ? gt`Saved (••••${{ last4: status.botTokenLast4 }}), paste to rotate`
                          : "xoxb-..."
                      }
                      onChange={(event) => setBotTokenInput(event.currentTarget.value)}
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    disabled={!canSubmitConnect}
                    onClick={() => void handleConnect()}
                  >
                    <KeyRoundIcon className="size-3.5" />
                    <T>Verify & Connect</T>
                  </Button>
                  {status?.configured && status.transportMode === "socket_mode" ? (
                    <>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!canDisconnect || busyAction !== null}
                        onClick={() => void handleDisconnect(false)}
                      >
                        <T>Disconnect</T>
                      </Button>
                      <Button
                        size="sm"
                        variant="destructive-outline"
                        disabled={!canDisconnect || busyAction !== null}
                        onClick={() => void handleDisconnect(true)}
                      >
                        <T>Clear tokens</T>
                      </Button>
                      {isHealthyConnected ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={loading || busyAction !== null}
                          onClick={() => void refreshStatus()}
                        >
                          <RefreshCwIcon className="size-3.5" />
                          <T>Refresh</T>
                        </Button>
                      ) : null}
                    </>
                  ) : null}
                </div>
              </div>
            </div>
          </CollapsiblePanel>
        </Collapsible>
      </SettingsSection>

      <SettingsSection
        {...searchableSetting("project-hub-slack-operators")}
        headerAction={
          isDirectoryEligible ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={directoryLoading || busyAction !== null}
              onClick={() => void refreshDirectory(true)}
            >
              <RefreshCwIcon className="size-3.5" />
              <T>Refresh directory</T>
            </Button>
          ) : undefined
        }
      >
        <div className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          {gt`Environment admins can message any enabled Hub and approve ordinary Outbox actions.`}
        </div>
        <div className="px-3 py-3 sm:px-4">
          <Alert variant="warning">
            <ShieldAlertIcon />
            <AlertTitle>
              <T>Shell access warning</T>
            </AlertTitle>
            <AlertDescription>
              <T>
                Authorized users can trigger shell commands on this machine. Only add people you
                trust with access to this host.
              </T>
            </AlertDescription>
          </Alert>
        </div>

        {status?.transportMode === "relay" ? (
          <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
            <T>
              Your Slack account is authorized automatically when you connect. Search workspace
              members below to add additional environment admins.
            </T>
          </p>
        ) : (
          <>
            <SettingsRow
              title={gt`Authorize yourself via DM`}
              description={gt`Generate a 10-minute single-use code, then DM it to your Slack bot to enroll your Slack user ID.`}
              control={
                <Button
                  size="sm"
                  variant="outline"
                  disabled={
                    !canCreateLinkCode ||
                    !status?.configured ||
                    status.copiedStateBlocked ||
                    status.policyDeniedBy !== null ||
                    busyAction !== null
                  }
                  onClick={() => void handleCreateLinkCode()}
                >
                  <Link2Icon className="size-3.5" />
                  <T>Generate link code</T>
                </Button>
              }
            />

            {createdLinkCode ? (
              <div className="flex flex-wrap items-center justify-between gap-2 bg-muted/30 px-3 py-3 sm:px-4">
                <div className="flex flex-col gap-0.5 text-xs">
                  <span className="font-medium text-foreground">
                    <T>
                      DM your Slack bot:{" "}
                      <code className="rounded bg-muted px-1.5 py-0.5 font-mono">
                        link <Var>{createdLinkCode.code}</Var>
                      </code>
                    </T>
                  </span>
                  <span className="text-muted-foreground">
                    <T>
                      Single-use · <Var>{createdLinkCode.remainingAttempts}</Var> attempts remaining
                    </T>
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => copyLinkCmd(`link ${createdLinkCode.code}`)}
                  >
                    {linkCmdCopied ? (
                      <CheckIcon className="size-3.5" />
                    ) : (
                      <CopyIcon className="size-3.5" />
                    )}
                    {linkCmdCopied ? <T>Copied</T> : <T>Copy command</T>}
                  </Button>
                  <Button size="xs" variant="ghost" onClick={() => setCreatedLinkCode(null)}>
                    <T>Dismiss</T>
                  </Button>
                </div>
              </div>
            ) : status?.pendingLinkCode ? (
              <div className="flex flex-wrap items-center justify-between gap-2 bg-muted/20 px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
                <T>
                  A single-use link code is active ·{" "}
                  <Var>{status.pendingLinkCode.remainingAttempts}</Var> attempts remaining. Generate
                  a new code to view one in this session.
                </T>
              </div>
            ) : null}
          </>
        )}

        {status && status.users.length > 0 ? (
          status.users.map((user) => (
            <div
              key={user.userId}
              data-slack-operator-id={user.userId}
              className="flex items-center justify-between gap-2 px-3 py-2.5 text-sm sm:px-4"
            >
              <div className="flex min-w-0 flex-col">
                <span className="truncate font-medium text-foreground">
                  {user.displayName || user.userId}
                </span>
                <span className="font-mono text-xs text-muted-foreground">{user.userId}</span>
              </div>
              <Button
                size="icon-xs"
                variant="ghost-muted"
                disabled={!canManageUsers || busyAction !== null}
                aria-label={gt`Remove Slack operator ${{ userId: user.userId }}`}
                onClick={() => void handleRemoveUser(user.userId)}
              >
                <Trash2Icon className="size-3.5" />
              </Button>
            </div>
          ))
        ) : (
          <div className="px-3 py-3 sm:px-4">
            <p className="text-xs text-muted-foreground">
              {status?.transportMode === "relay" ? (
                <T>No Slack operators are authorized yet. Add a workspace member below.</T>
              ) : (
                <T>
                  No Slack operators are authorized yet. Generate a link code or add a workspace
                  member below.
                </T>
              )}
            </p>
          </div>
        )}

        <div className="px-3 py-3 sm:px-4">
          <SlackPeoplePicker
            directoryUsers={directory?.users ?? []}
            excludeUserIds={existingAdminIds}
            disabled={!canManageUsers || !status?.configured || busyAction !== null}
            manualIdLabel={gt`Slack User ID`}
            manualNameLabel={gt`Operator display name`}
            manualSubmitLabel={gt`Add operator`}
            searchPlaceholder={gt`Search workspace people to authorize…`}
            searchAriaLabel={gt`Search Slack environment admins`}
            onAdd={handleAddUser}
          />
        </div>
      </SettingsSection>

      <SettingsSection {...searchableSetting("project-hub-slack-hubs")}>
        <div className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          {gt`Choose which Project Hubs accept Slack messages, who can reach them, and how they appear in Slack.`}
        </div>
        {status && status.hubs.length > 0 ? (
          status.hubs.map((hub) => {
            const effectiveTag = hub.handle ?? deriveSlackHandleFromProjectTitle(hub.projectTitle);
            const hasTagCollision =
              hub.hubEnabled &&
              hub.enabled &&
              effectiveTag !== null &&
              (effectiveTagCounts.get(effectiveTag) ?? 0) > 1;
            return (
              <HubSlackConfigRow
                key={hub.projectId}
                hub={hub}
                hasTagCollision={hasTagCollision}
                hasWorkspace={hasWorkspace}
                isRelayMode={status.transportMode === "relay"}
                capabilities={status.capabilities}
                routingConflicts={status.routingConflicts ?? []}
                directory={directory}
                canEdit={canUpdateHub}
                canManageUsers={canManageUsers}
                canCreateUserGroup={canCreateUserGroup}
                canUpgradePermissions={canTriggerOAuth}
                saving={busyAction === `hub:${hub.projectId}`}
                creatingUserGroup={busyAction === `create-group:${hub.projectId}`}
                busyAction={busyAction}
                onSave={handleSaveHub}
                onCreateUserGroup={handleCreateUserGroup}
                onUpgradePermissions={handleStartOAuth}
                onRefreshDirectory={() => refreshDirectory(true)}
                onAddCollaborator={handleAddHubCollaborator}
                onChangeCollaboratorRole={handleChangeCollaboratorRole}
                onRemoveCollaborator={handleRemoveHubCollaborator}
              />
            );
          })
        ) : (
          <div className="px-3 py-4 sm:px-4">
            <p className="text-xs text-muted-foreground">
              <T>
                No Project Hubs exist on this environment yet. Enable Project Hub on a project first
                to connect it to Slack.
              </T>
            </p>
          </div>
        )}
      </SettingsSection>
    </>
  );

  return embedded ? content : <SettingsPageContainer>{content}</SettingsPageContainer>;
}

export function ProjectHubSlackSettings({
  environmentId: explicitEnvironmentId,
  embedded = false,
}: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly embedded?: boolean;
}) {
  const settingsScope = useSettingsScope();
  const environmentId = explicitEnvironmentId ?? settingsScope.environment?.environmentId ?? null;

  if (environmentId === null) {
    const notice = (
      <p className="text-sm text-muted-foreground">
        <T>Select a connected environment to configure Project Hub Slack settings.</T>
      </p>
    );
    return embedded ? notice : <SettingsPageContainer>{notice}</SettingsPageContainer>;
  }

  return (
    <ProjectHubSlackEnvironmentPanel
      key={environmentId}
      environmentId={environmentId}
      embedded={embedded}
    />
  );
}
