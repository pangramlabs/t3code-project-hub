import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  buildSlackHubUpdatePayload,
  createSlackHubDraft,
  filterSlackDirectoryChannels,
  filterSlackDirectoryUserGroups,
  filterSlackDirectoryUsers,
  findHubRoutingConflicts,
  isSlackHubDraftDirty,
  resolveEffectiveSharedHomeChannel,
  SLACK_ACCESS_POLICY_MODES,
  SLACK_HUB_USER_ROLES,
  slackHubDraftSignature,
  type SlackHubSettingsDraft,
} from "@t3tools/client-runtime/project-hub-slack";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  deriveSlackHandleFromProjectTitle,
  type ProjectHubSlackCapabilities,
  type ProjectHubSlackCreatedLinkCode,
  type ProjectHubSlackDirectory,
  type ProjectHubSlackHubConfig,
  type ProjectHubSlackHubUserRole,
  type ProjectHubSlackRoutingConflict,
  type ProjectHubSlackStatus,
  type ProjectHubSlackUpdateHubInput,
} from "@t3tools/contracts/projectHub";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { AppState, Pressable, StyleSheet, View } from "react-native";

import { StatusPill } from "../../components/StatusPill";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import * as Dialog from "../../components/ui/Dialog";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import {
  computeEffectiveSlackTagCounts,
  derivePrimarySlackCardView,
  isSlackRelayOffline,
  reconcileCreatedLinkCode,
  SLACK_ACCESS_POLICY_MODE_LABELS,
  SLACK_CONNECTION_STATE_LABELS,
  SLACK_HUB_USER_ROLE_LABELS,
  SLACK_MIRROR_OUTBOX_MODE_LABELS,
  SLACK_MIRROR_OUTBOX_MODES,
  slackStatusPillStyle,
} from "./projectHubSlackSettings.logic";
import { openSettings } from "./settings-navigation";

function NoticeBanner(props: {
  readonly tone: "warning" | "danger";
  readonly title?: string;
  readonly body: string;
}) {
  const isDanger = props.tone === "danger";
  return (
    <View
      className={
        isDanger
          ? "gap-1 rounded-xl bg-danger px-3.5 py-3"
          : "gap-1 rounded-xl bg-warning px-3.5 py-3"
      }
    >
      {props.title ? (
        <View className="flex-row items-center gap-2">
          <SymbolView
            name={isDanger ? "exclamationmark.triangle" : "exclamationmark.shield"}
            size={15}
            tintColorClassName={isDanger ? "accent-danger-foreground" : "accent-warning-foreground"}
          />
          <Text
            textRole="footnote"
            className={
              isDanger
                ? "min-w-0 flex-1 font-t3-semibold text-danger-foreground"
                : "min-w-0 flex-1 font-t3-semibold text-warning-foreground"
            }
          >
            {props.title}
          </Text>
        </View>
      ) : null}
      <Text
        textRole="caption"
        selectable
        className={isDanger ? "text-danger-foreground" : "text-warning-foreground"}
      >
        {props.body}
      </Text>
    </View>
  );
}

function MobileSlackPeoplePicker(props: {
  readonly directoryUsers: ProjectHubSlackDirectory["users"];
  readonly excludeUserIds: ReadonlySet<string>;
  readonly disabled: boolean;
  readonly searchTestId: string;
  readonly searchPlaceholder: string;
  readonly searchLabel: string;
  readonly manualUserIdTestId: string;
  readonly manualNameTestId: string;
  readonly manualUserIdLabel: string;
  readonly manualNameLabel: string;
  readonly manualSubmitLabel: string;
  readonly manualSubmitAccessibilityLabel: string;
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

  const hasDirectory = props.directoryUsers.length > 0;
  const matches = hasDirectory
    ? filterSlackDirectoryUsers(props.directoryUsers, query, props.excludeUserIds, 8)
    : [];
  const showManual = !hasDirectory || manualOpen;

  return (
    <View className="gap-2">
      {hasDirectory ? (
        <View className="gap-1.5">
          <AppTextInput
            testID={props.searchTestId}
            accessibilityLabel={props.searchLabel}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!props.disabled}
            value={query}
            onChangeText={setQuery}
            placeholder={props.searchPlaceholder}
            className="min-h-10 rounded-xl border-border-subtle bg-card px-3 py-2 text-sm text-foreground"
            style={{ borderWidth: StyleSheet.hairlineWidth }}
          />
          {query.trim().length > 0 ? (
            matches.length > 0 ? (
              <View
                className="border-border-subtle"
                style={{
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderBottomWidth: StyleSheet.hairlineWidth,
                }}
              >
                {matches.map((user, index) => (
                  <Pressable
                    key={user.userId}
                    accessibilityRole="button"
                    accessibilityLabel={gt`Add ${{ name: user.displayName || user.userId }}`}
                    disabled={props.disabled}
                    onPress={async () => {
                      const ok = await props.onAdd({
                        userId: user.userId,
                        displayName: user.displayName || user.realName || user.handle,
                      });
                      if (ok) setQuery("");
                    }}
                    className="flex-row items-center justify-between gap-2 border-border-subtle px-2 py-2 active:opacity-70"
                    style={index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined}
                  >
                    <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
                      <Text
                        textRole="footnote"
                        numberOfLines={1}
                        className="shrink font-t3-medium text-foreground"
                      >
                        {user.displayName || user.realName || user.userId}
                      </Text>
                      {user.handle ? (
                        <Text textRole="caption" className="text-foreground-muted">
                          {`@${user.handle}`}
                        </Text>
                      ) : null}
                      {user.isGuest ? (
                        <StatusPill
                          size="compact"
                          label={gt`Guest`}
                          pillClassName="bg-warning"
                          textClassName="text-warning-foreground"
                        />
                      ) : null}
                    </View>
                    <Text textRole="caption" className="text-foreground-muted">
                      <T>Add</T>
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : (
              <Text textRole="caption" className="text-foreground-muted">
                <T>No matching workspace members.</T>
              </Text>
            )
          ) : null}
          <Pressable
            accessibilityRole="button"
            onPress={() => setManualOpen((prev) => !prev)}
            className="flex-row items-center gap-1.5 self-start py-0.5 active:opacity-70"
          >
            <SymbolView
              name={manualOpen ? "chevron.down" : "chevron.right"}
              size={11}
              tintColorClassName="accent-foreground-muted"
            />
            <Text textRole="caption" className="text-foreground-muted">
              <T>Enter ID manually</T>
            </Text>
          </Pressable>
        </View>
      ) : null}

      {showManual ? (
        <View className="gap-2">
          <AppTextInput
            testID={props.manualUserIdTestId}
            accessibilityLabel={props.manualUserIdLabel}
            autoCapitalize="characters"
            autoCorrect={false}
            editable={!props.disabled}
            value={manualUserId}
            onChangeText={setManualUserId}
            placeholder={gt`Slack User ID (e.g. U0123456789)`}
            className="min-h-10 rounded-xl border-border-subtle bg-card px-3 py-2 font-mono text-sm text-foreground"
            style={{ borderWidth: StyleSheet.hairlineWidth }}
          />
          <AppTextInput
            testID={props.manualNameTestId}
            accessibilityLabel={props.manualNameLabel}
            editable={!props.disabled}
            value={manualDisplayName}
            onChangeText={setManualDisplayName}
            placeholder={gt`Name (optional)`}
            className="min-h-10 rounded-xl border-border-subtle bg-card px-3 py-2 text-sm text-foreground"
            style={{ borderWidth: StyleSheet.hairlineWidth }}
          />
          <Button
            label={props.manualSubmitLabel}
            accessibilityLabel={props.manualSubmitAccessibilityLabel}
            size="compact"
            tone="secondary"
            disabled={props.disabled || manualUserId.trim().length === 0}
            onPress={async () => {
              const ok = await props.onAdd({
                userId: manualUserId.trim(),
                displayName: manualDisplayName.trim(),
              });
              if (ok) {
                setManualUserId("");
                setManualDisplayName("");
              }
            }}
          />
        </View>
      ) : null}
    </View>
  );
}

function HubSlackConfigCard(props: {
  readonly hub: ProjectHubSlackHubConfig;
  readonly hasTagCollision: boolean;
  readonly hasWorkspace: boolean;
  readonly isRelayMode: boolean;
  readonly capabilities: ProjectHubSlackCapabilities | undefined;
  readonly routingConflicts: ReadonlyArray<ProjectHubSlackRoutingConflict>;
  readonly directory: ProjectHubSlackDirectory | null;
  readonly canEdit: boolean;
  readonly canManageUsers: boolean;
  readonly saving: boolean;
  readonly busyAction: string | null;
  readonly borderTop: boolean;
  readonly onSave: (input: ProjectHubSlackUpdateHubInput) => Promise<void>;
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
  const { hub } = props;
  const gt = useGT();
  const m = useMessages();
  const incomingSignature = slackHubDraftSignature(hub);
  const [syncedSignature, setSyncedSignature] = useState(incomingSignature);
  const [draft, setDraft] = useState<SlackHubSettingsDraft>(() => createSlackHubDraft(hub));
  const [channelQuery, setChannelQuery] = useState("");
  const [channelManualOpen, setChannelManualOpen] = useState(false);
  const [aliasGroupQuery, setAliasGroupQuery] = useState("");
  const [aliasManualOpen, setAliasManualOpen] = useState(false);
  const [accessGroupQuery, setAccessGroupQuery] = useState("");
  const [accessGroupManualOpen, setAccessGroupManualOpen] = useState(false);
  const [manualAccessGroupId, setManualAccessGroupId] = useState("");

  if (syncedSignature !== incomingSignature) {
    setSyncedSignature(incomingSignature);
    setDraft(createSlackHubDraft(hub));
  }

  const normalizedHandle = draft.handle.trim().toLowerCase() || null;
  const normalizedHomeChannelId = draft.homeChannelId.trim().toUpperCase() || null;
  const derivedSlug = deriveSlackHandleFromProjectTitle(hub.projectTitle);
  const savedEffectiveTag = hub.handle ?? derivedSlug;
  const activeTag = normalizedHandle ?? derivedSlug;
  const isDirty = isSlackHubDraftDirty(hub, draft);
  const sharedChannelRequired =
    draft.accessPolicyMode === "shared_channel" && normalizedHomeChannelId !== null;
  const effectiveSharedHomeChannel = resolveEffectiveSharedHomeChannel(draft);

  const directoryChannels = props.directory?.channels ?? [];
  const directoryGroups = props.directory?.userGroups ?? [];
  const directoryUsers = props.directory?.users ?? [];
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
  const hubConflicts = findHubRoutingConflicts(hub, props.routingConflicts);
  const showCollaboratorsSection =
    props.hasWorkspace &&
    hub.users !== undefined &&
    (draft.accessPolicyMode !== "owner_only" ||
      hub.users.length > 0 ||
      hub.accessPolicy === undefined) &&
    (hub.enabled || draft.enabled || hub.users.length > 0);
  const showAdvancedErgonomics = props.hasWorkspace && (hub.enabled || draft.enabled);

  return (
    <View
      testID={`slack-hub-card-${hub.projectId}`}
      className="gap-3 border-border-subtle px-4 py-3.5"
      style={props.borderTop ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined}
    >
      <View className="flex-row items-center justify-between gap-3">
        <View className="min-w-0 flex-1 gap-1">
          <View className="flex-row flex-wrap items-center gap-1.5">
            <Text
              textRole="body"
              numberOfLines={1}
              className="shrink font-t3-medium text-foreground"
            >
              {hub.projectTitle}
            </Text>
            {activeTag !== null ? (
              <View className="rounded-md bg-subtle px-2 py-0.5">
                <Text textRole="micro" className="font-mono text-foreground-secondary">
                  {`${activeTag}:`}
                </Text>
              </View>
            ) : null}
          </View>
          <View className="flex-row flex-wrap items-center gap-1.5">
            {!hub.hubEnabled ? (
              <StatusPill
                size="compact"
                label={gt`Hub disabled`}
                pillClassName="bg-subtle"
                textClassName="text-foreground-secondary"
              />
            ) : null}
            {props.hasTagCollision && activeTag === savedEffectiveTag ? (
              <StatusPill
                size="compact"
                label={gt`Name collision: set a custom handle`}
                pillClassName="bg-warning"
                textClassName="text-warning-foreground"
              />
            ) : null}
            {hubConflicts.length > 0 ? (
              <StatusPill
                size="compact"
                label={gt`Conflict`}
                pillClassName="bg-warning"
                textClassName="text-warning-foreground"
              />
            ) : null}
          </View>
        </View>
        <View className="flex-row items-center gap-2">
          <Text textRole="caption" className="text-foreground-muted">
            <T>Enable Slack</T>
          </Text>
          <ThemedSwitch
            accessibilityLabel={gt`Enable Slack for ${{ project: hub.projectTitle }}`}
            value={draft.enabled}
            disabled={!props.canEdit || props.saving}
            onValueChange={(nextValue) => setDraft((prev) => ({ ...prev, enabled: nextValue }))}
          />
        </View>
      </View>

      {hubConflicts.length > 0 ? (
        <NoticeBanner
          tone="warning"
          title={gt`Routing conflict`}
          body={hubConflicts.map((conflict) => conflict.reason).join(" ")}
        />
      ) : null}

      <View className="gap-2.5">
        <View className="gap-1">
          <Text textRole="caption" className="text-foreground-muted">
            <T>Custom handle (optional)</T>
          </Text>
          <AppTextInput
            testID={`slack-hub-handle-${hub.projectId}`}
            accessibilityLabel={gt`Slack handle for ${{ project: hub.projectTitle }}`}
            autoCapitalize="none"
            autoCorrect={false}
            editable={props.canEdit && !props.saving}
            value={draft.handle}
            onChangeText={(value) => setDraft((prev) => ({ ...prev, handle: value }))}
            placeholder={derivedSlug ? gt`Default: ${{ slug: derivedSlug }}` : gt`e.g. t3code`}
            className="min-h-10 rounded-xl border-border-subtle bg-card px-3 py-2 text-sm text-foreground"
            style={{ borderWidth: StyleSheet.hairlineWidth }}
          />
        </View>

        <View className="gap-1.5">
          <Text textRole="caption" className="text-foreground-muted">
            <T>Home channel (optional)</T>
          </Text>
          {directoryChannels.length > 0 ? (
            <View className="gap-1.5">
              {normalizedHomeChannelId !== null ? (
                <View className="flex-row items-center justify-between gap-2 rounded-xl bg-subtle px-3 py-2">
                  <Text
                    textRole="footnote"
                    numberOfLines={1}
                    className="font-t3-medium text-foreground"
                  >
                    {selectedChannel
                      ? selectedChannel.isPrivate
                        ? `🔒 #${selectedChannel.name}`
                        : `#${selectedChannel.name}`
                      : normalizedHomeChannelId}
                  </Text>
                  <Chip
                    size="small"
                    label={gt`Clear`}
                    disabled={!props.canEdit || props.saving}
                    onPress={() =>
                      setDraft((prev) => ({
                        ...prev,
                        homeChannelId: "",
                        sharedHomeChannel: false,
                      }))
                    }
                  />
                </View>
              ) : (
                <AppTextInput
                  testID={`slack-hub-channel-search-${hub.projectId}`}
                  accessibilityLabel={gt`Search home channel for ${{ project: hub.projectTitle }}`}
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={props.canEdit && !props.saving}
                  value={channelQuery}
                  onChangeText={setChannelQuery}
                  placeholder={gt`Search channels…`}
                  className="min-h-10 rounded-xl border-border-subtle bg-card px-3 py-2 text-sm text-foreground"
                  style={{ borderWidth: StyleSheet.hairlineWidth }}
                />
              )}
              {normalizedHomeChannelId === null && channelQuery.trim().length > 0 ? (
                <View
                  className="border-border-subtle"
                  style={{
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderBottomWidth: StyleSheet.hairlineWidth,
                  }}
                >
                  {filteredChannels.length > 0 ? (
                    filteredChannels.map((channel, index) => (
                      <Pressable
                        key={channel.id}
                        accessibilityRole="button"
                        disabled={!props.canEdit || props.saving}
                        onPress={() => {
                          setDraft((prev) => ({ ...prev, homeChannelId: channel.id }));
                          setChannelQuery("");
                        }}
                        className="border-border-subtle px-2 py-2 active:opacity-70"
                        style={index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined}
                      >
                        <Text textRole="footnote" className="text-foreground">
                          {channel.isPrivate ? `🔒 #${channel.name}` : `#${channel.name}`}
                        </Text>
                      </Pressable>
                    ))
                  ) : (
                    <Text textRole="caption" className="px-2 py-1.5 text-foreground-muted">
                      <T>No matching channels where the bot is a member.</T>
                    </Text>
                  )}
                </View>
              ) : null}
              <Pressable
                accessibilityRole="button"
                onPress={() => setChannelManualOpen((prev) => !prev)}
                className="flex-row items-center gap-1.5 self-start py-0.5 active:opacity-70"
              >
                <SymbolView
                  name={channelManualOpen ? "chevron.down" : "chevron.right"}
                  size={11}
                  tintColorClassName="accent-foreground-muted"
                />
                <Text textRole="caption" className="text-foreground-muted">
                  <T>Enter ID manually</T>
                </Text>
              </Pressable>
              {channelManualOpen ? (
                <AppTextInput
                  testID={`slack-hub-channel-${hub.projectId}`}
                  accessibilityLabel={gt`Home channel ID for ${{ project: hub.projectTitle }}`}
                  autoCapitalize="characters"
                  autoCorrect={false}
                  editable={props.canEdit && !props.saving}
                  value={draft.homeChannelId}
                  onChangeText={(value) =>
                    setDraft((prev) => ({
                      ...prev,
                      homeChannelId: value,
                      ...(value.trim().length === 0 ? { sharedHomeChannel: false } : {}),
                    }))
                  }
                  placeholder="C0123456789"
                  className="min-h-10 rounded-xl border-border-subtle bg-card px-3 py-2 font-mono text-sm text-foreground"
                  style={{ borderWidth: StyleSheet.hairlineWidth }}
                />
              ) : null}
            </View>
          ) : (
            <AppTextInput
              testID={`slack-hub-channel-${hub.projectId}`}
              accessibilityLabel={gt`Home channel ID for ${{ project: hub.projectTitle }}`}
              autoCapitalize="characters"
              autoCorrect={false}
              editable={props.canEdit && !props.saving}
              value={draft.homeChannelId}
              onChangeText={(value) =>
                setDraft((prev) => ({
                  ...prev,
                  homeChannelId: value,
                  ...(value.trim().length === 0 ? { sharedHomeChannel: false } : {}),
                }))
              }
              placeholder="C0123456789"
              className="min-h-10 rounded-xl border-border-subtle bg-card px-3 py-2 font-mono text-sm text-foreground"
              style={{ borderWidth: StyleSheet.hairlineWidth }}
            />
          )}
        </View>

        {normalizedHomeChannelId !== null ? (
          <View className="flex-row items-center justify-between gap-3">
            <View className="min-w-0 flex-1 gap-0.5">
              <Text textRole="caption" className="font-t3-medium text-foreground">
                <T>Shared Hub channel</T>
              </Text>
              <Text textRole="micro" className="text-foreground-muted">
                <T>Route mentions in this home channel directly to this Hub.</T>
              </Text>
            </View>
            <ThemedSwitch
              accessibilityLabel={gt`Shared Hub channel for ${{ project: hub.projectTitle }}`}
              value={effectiveSharedHomeChannel}
              disabled={!props.canEdit || props.saving || sharedChannelRequired}
              onValueChange={(nextValue) =>
                setDraft((prev) => ({ ...prev, sharedHomeChannel: nextValue }))
              }
            />
          </View>
        ) : null}

        <View className="gap-1.5">
          <Text textRole="caption" className="text-foreground-muted">
            <T>Outbox mirroring</T>
          </Text>
          <View className="flex-row flex-wrap gap-1.5">
            {SLACK_MIRROR_OUTBOX_MODES.map((mode) => (
              <Chip
                key={mode}
                size="small"
                label={m(SLACK_MIRROR_OUTBOX_MODE_LABELS[mode])}
                accessibilityLabel={gt`Outbox mirroring for ${{ project: hub.projectTitle }}: ${{ mode: m(SLACK_MIRROR_OUTBOX_MODE_LABELS[mode]) }}`}
                selected={draft.mirrorOutboxMode === mode}
                disabled={!props.canEdit || props.saving}
                onPress={() => setDraft((prev) => ({ ...prev, mirrorOutboxMode: mode }))}
              />
            ))}
          </View>
        </View>

        {showAdvancedErgonomics ? (
          <View
            className="gap-3 border-border-subtle pt-3"
            style={{ borderTopWidth: StyleSheet.hairlineWidth }}
          >
            <View className="gap-1.5">
              <Text textRole="caption" className="text-foreground-muted">
                <T>Who can message this Hub</T>
              </Text>
              <View className="flex-row flex-wrap gap-1.5">
                {SLACK_ACCESS_POLICY_MODES.map((mode) => (
                  <Chip
                    key={mode}
                    size="small"
                    label={m(SLACK_ACCESS_POLICY_MODE_LABELS[mode])}
                    accessibilityLabel={gt`Who can message ${{ project: hub.projectTitle }}: ${{ mode: m(SLACK_ACCESS_POLICY_MODE_LABELS[mode]) }}`}
                    selected={draft.accessPolicyMode === mode}
                    disabled={!props.canEdit || props.saving}
                    onPress={() =>
                      setDraft((prev) => ({
                        ...prev,
                        accessPolicyMode: mode,
                        ...(mode === "shared_channel" && prev.homeChannelId.trim().length > 0
                          ? { sharedHomeChannel: true }
                          : {}),
                      }))
                    }
                  />
                ))}
              </View>
            </View>

            {draft.accessPolicyMode === "shared_channel" ||
            draft.accessPolicyMode === "workspace_members" ? (
              <View className="flex-row items-center justify-between gap-3">
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text textRole="caption" className="font-t3-medium text-foreground">
                    <T>Include Slack guests</T>
                  </Text>
                  <Text textRole="micro" className="text-foreground-muted">
                    <T>Off by default. External Slack Connect users are always blocked.</T>
                  </Text>
                </View>
                <ThemedSwitch
                  accessibilityLabel={gt`Include Slack guests for ${{ project: hub.projectTitle }}`}
                  value={draft.includeGuests}
                  disabled={!props.canEdit || props.saving}
                  onValueChange={(nextValue) =>
                    setDraft((prev) => ({ ...prev, includeGuests: nextValue }))
                  }
                />
              </View>
            ) : null}

            {draft.accessPolicyMode === "selected" ? (
              <View className="gap-2">
                <Text textRole="caption" className="font-t3-medium text-foreground">
                  <T>Allowed user groups (chat only)</T>
                </Text>
                {draft.accessUserGroupIds.length > 0 ? (
                  <View className="flex-row flex-wrap gap-1.5">
                    {draft.accessUserGroupIds.map((groupId) => {
                      const matched = directoryGroups.find((g) => g.id === groupId);
                      return (
                        <Chip
                          key={groupId}
                          size="small"
                          label={matched ? `@${matched.handle} ×` : `${groupId} ×`}
                          accessibilityLabel={gt`Remove user group ${{ groupId }} from ${{ project: hub.projectTitle }}`}
                          disabled={!props.canEdit || props.saving}
                          onPress={() =>
                            setDraft((prev) => ({
                              ...prev,
                              accessUserGroupIds: prev.accessUserGroupIds.filter(
                                (id) => id !== groupId,
                              ),
                            }))
                          }
                        />
                      );
                    })}
                  </View>
                ) : null}
                {directoryGroups.length > 0 ? (
                  <View className="gap-1.5">
                    <AppTextInput
                      testID={`slack-hub-access-group-search-${hub.projectId}`}
                      accessibilityLabel={gt`Search allowed user groups for ${{ project: hub.projectTitle }}`}
                      autoCapitalize="none"
                      autoCorrect={false}
                      editable={props.canEdit && !props.saving}
                      value={accessGroupQuery}
                      onChangeText={setAccessGroupQuery}
                      placeholder={gt`Add a Slack user group…`}
                      className="min-h-10 rounded-xl border-border-subtle bg-card px-3 py-2 text-sm text-foreground"
                      style={{ borderWidth: StyleSheet.hairlineWidth }}
                    />
                    {accessGroupQuery.trim().length > 0 ? (
                      <View
                        className="border-border-subtle"
                        style={{
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderBottomWidth: StyleSheet.hairlineWidth,
                        }}
                      >
                        {filteredAccessGroups.length > 0 ? (
                          filteredAccessGroups.map((group, index) => (
                            <Pressable
                              key={group.id}
                              accessibilityRole="button"
                              disabled={!props.canEdit || props.saving}
                              onPress={() => {
                                setDraft((prev) => ({
                                  ...prev,
                                  accessUserGroupIds: [...prev.accessUserGroupIds, group.id],
                                }));
                                setAccessGroupQuery("");
                              }}
                              className="border-border-subtle px-2 py-2 active:opacity-70"
                              style={
                                index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined
                              }
                            >
                              <Text textRole="footnote" className="text-foreground">
                                {`@${group.handle} · ${group.name}`}
                              </Text>
                            </Pressable>
                          ))
                        ) : (
                          <Text textRole="caption" className="px-2 py-1.5 text-foreground-muted">
                            <T>No matching user groups.</T>
                          </Text>
                        )}
                      </View>
                    ) : null}
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => setAccessGroupManualOpen((prev) => !prev)}
                      className="flex-row items-center gap-1.5 self-start py-0.5 active:opacity-70"
                    >
                      <SymbolView
                        name={accessGroupManualOpen ? "chevron.down" : "chevron.right"}
                        size={11}
                        tintColorClassName="accent-foreground-muted"
                      />
                      <Text textRole="caption" className="text-foreground-muted">
                        <T>Enter ID manually</T>
                      </Text>
                    </Pressable>
                  </View>
                ) : null}
                {directoryGroups.length === 0 || accessGroupManualOpen ? (
                  <View className="gap-2">
                    <AppTextInput
                      testID={`slack-hub-access-group-id-${hub.projectId}`}
                      accessibilityLabel={gt`Allowed Slack User Group ID for ${{ project: hub.projectTitle }}`}
                      autoCapitalize="characters"
                      autoCorrect={false}
                      editable={props.canEdit && !props.saving}
                      value={manualAccessGroupId}
                      onChangeText={setManualAccessGroupId}
                      placeholder={gt`Slack User Group ID (e.g. S0123456789)`}
                      className="min-h-10 rounded-xl border-border-subtle bg-card px-3 py-2 font-mono text-sm text-foreground"
                      style={{ borderWidth: StyleSheet.hairlineWidth }}
                    />
                    <Button
                      label={gt`Add group`}
                      size="compact"
                      tone="secondary"
                      disabled={
                        !props.canEdit || props.saving || manualAccessGroupId.trim().length === 0
                      }
                      onPress={() => {
                        const nextId = manualAccessGroupId.trim().toUpperCase();
                        if (nextId.length === 0 || draft.accessUserGroupIds.includes(nextId)) {
                          return;
                        }
                        setDraft((prev) => ({
                          ...prev,
                          accessUserGroupIds: [...prev.accessUserGroupIds, nextId],
                        }));
                        setManualAccessGroupId("");
                      }}
                    />
                  </View>
                ) : null}
              </View>
            ) : null}

            <View className="gap-1.5">
              <Text textRole="caption" className="text-foreground-muted">
                <T>@group trigger (optional)</T>
              </Text>
              {directoryGroups.length > 0 ? (
                <View className="gap-1.5">
                  {normalizedAliasGroupId !== null ? (
                    <View className="flex-row items-center justify-between gap-2 rounded-xl bg-subtle px-3 py-2">
                      <Text
                        textRole="footnote"
                        numberOfLines={1}
                        className="font-t3-medium text-foreground"
                      >
                        {selectedAliasGroup
                          ? `@${selectedAliasGroup.handle}`
                          : normalizedAliasGroupId}
                      </Text>
                      <Chip
                        size="small"
                        label={gt`Clear`}
                        disabled={!props.canEdit || props.saving}
                        onPress={() => setDraft((prev) => ({ ...prev, aliasSubteamId: "" }))}
                      />
                    </View>
                  ) : (
                    <AppTextInput
                      testID={`slack-hub-alias-search-${hub.projectId}`}
                      accessibilityLabel={gt`Search @group trigger for ${{ project: hub.projectTitle }}`}
                      autoCapitalize="none"
                      autoCorrect={false}
                      editable={props.canEdit && !props.saving}
                      value={aliasGroupQuery}
                      onChangeText={setAliasGroupQuery}
                      placeholder={gt`Search Slack user groups…`}
                      className="min-h-10 rounded-xl border-border-subtle bg-card px-3 py-2 text-sm text-foreground"
                      style={{ borderWidth: StyleSheet.hairlineWidth }}
                    />
                  )}
                  {normalizedAliasGroupId === null && aliasGroupQuery.trim().length > 0 ? (
                    <View
                      className="border-border-subtle"
                      style={{
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderBottomWidth: StyleSheet.hairlineWidth,
                      }}
                    >
                      {filteredAliasGroups.length > 0 ? (
                        filteredAliasGroups.map((group, index) => (
                          <Pressable
                            key={group.id}
                            accessibilityRole="button"
                            disabled={!props.canEdit || props.saving}
                            onPress={() => {
                              setDraft((prev) => ({ ...prev, aliasSubteamId: group.id }));
                              setAliasGroupQuery("");
                            }}
                            className="border-border-subtle px-2 py-2 active:opacity-70"
                            style={
                              index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined
                            }
                          >
                            <Text textRole="footnote" className="text-foreground">
                              {`@${group.handle} · ${group.name}`}
                            </Text>
                          </Pressable>
                        ))
                      ) : (
                        <Text textRole="caption" className="px-2 py-1.5 text-foreground-muted">
                          <T>No matching user groups.</T>
                        </Text>
                      )}
                    </View>
                  ) : null}
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setAliasManualOpen((prev) => !prev)}
                    className="flex-row items-center gap-1.5 self-start py-0.5 active:opacity-70"
                  >
                    <SymbolView
                      name={aliasManualOpen ? "chevron.down" : "chevron.right"}
                      size={11}
                      tintColorClassName="accent-foreground-muted"
                    />
                    <Text textRole="caption" className="text-foreground-muted">
                      <T>Enter ID manually</T>
                    </Text>
                  </Pressable>
                  {aliasManualOpen ? (
                    <AppTextInput
                      testID={`slack-hub-alias-${hub.projectId}`}
                      accessibilityLabel={gt`Slack User Group ID for ${{ project: hub.projectTitle }}`}
                      autoCapitalize="characters"
                      autoCorrect={false}
                      editable={props.canEdit && !props.saving}
                      value={draft.aliasSubteamId}
                      onChangeText={(value) =>
                        setDraft((prev) => ({ ...prev, aliasSubteamId: value }))
                      }
                      placeholder="S0123456789"
                      className="min-h-10 rounded-xl border-border-subtle bg-card px-3 py-2 font-mono text-sm text-foreground"
                      style={{ borderWidth: StyleSheet.hairlineWidth }}
                    />
                  ) : null}
                </View>
              ) : (
                <View className="gap-1">
                  <AppTextInput
                    testID={`slack-hub-alias-${hub.projectId}`}
                    accessibilityLabel={gt`Slack User Group ID for ${{ project: hub.projectTitle }}`}
                    autoCapitalize="characters"
                    autoCorrect={false}
                    editable={props.canEdit && !props.saving}
                    value={draft.aliasSubteamId}
                    onChangeText={(value) =>
                      setDraft((prev) => ({ ...prev, aliasSubteamId: value }))
                    }
                    placeholder="S0123456789"
                    className="min-h-10 rounded-xl border-border-subtle bg-card px-3 py-2 font-mono text-sm text-foreground"
                    style={{ borderWidth: StyleSheet.hairlineWidth }}
                  />
                  {props.isRelayMode && props.capabilities?.userGroups === false ? (
                    <Text textRole="micro" className="text-foreground-muted">
                      <T>Upgrade Slack permissions above to browse User Groups.</T>
                    </Text>
                  ) : null}
                </View>
              )}
            </View>

            <View className="gap-1">
              <Text textRole="caption" className="text-foreground-muted">
                <T>Reply display name (optional)</T>
              </Text>
              <AppTextInput
                testID={`slack-hub-persona-name-${hub.projectId}`}
                accessibilityLabel={gt`Slack display name for ${{ project: hub.projectTitle }}`}
                editable={props.canEdit && !props.saving}
                value={draft.personaName}
                onChangeText={(value) => setDraft((prev) => ({ ...prev, personaName: value }))}
                placeholder={hub.projectTitle}
                className="min-h-10 rounded-xl border-border-subtle bg-card px-3 py-2 text-sm text-foreground"
                style={{ borderWidth: StyleSheet.hairlineWidth }}
              />
            </View>

            <View className="gap-1">
              <Text textRole="caption" className="text-foreground-muted">
                <T>Reply emoji (optional)</T>
              </Text>
              <AppTextInput
                testID={`slack-hub-persona-emoji-${hub.projectId}`}
                accessibilityLabel={gt`Slack emoji for ${{ project: hub.projectTitle }}`}
                autoCapitalize="none"
                autoCorrect={false}
                editable={props.canEdit && !props.saving}
                value={draft.personaEmoji}
                onChangeText={(value) => setDraft((prev) => ({ ...prev, personaEmoji: value }))}
                placeholder=":rocket:"
                className="min-h-10 rounded-xl border-border-subtle bg-card px-3 py-2 font-mono text-sm text-foreground"
                style={{ borderWidth: StyleSheet.hairlineWidth }}
              />
              {props.isRelayMode && props.capabilities?.customPersona === false ? (
                <Text textRole="micro" className="text-foreground-muted">
                  <T>Upgrade Slack permissions above to customize reply display name and emoji.</T>
                </Text>
              ) : null}
            </View>
          </View>
        ) : null}

        <Button
          label={gt`Save`}
          accessibilityLabel={gt`Save Slack settings for ${{ project: hub.projectTitle }}`}
          size="compact"
          tone={isDirty ? "primary" : "secondary"}
          loading={props.saving}
          disabled={!props.canEdit || props.saving || props.busyAction !== null || !isDirty}
          onPress={() => void props.onSave(buildSlackHubUpdatePayload(hub, draft))}
        />
      </View>

      {props.hasWorkspace && hub.users === undefined && hub.enabled ? (
        <View
          className="gap-1 border-border-subtle pt-3"
          style={{ borderTopWidth: StyleSheet.hairlineWidth }}
        >
          <Text textRole="caption" className="font-t3-semibold text-foreground">
            <T>Project collaborators</T>
          </Text>
          <Text textRole="caption" className="text-foreground-muted">
            <T>Update this environment to manage project collaborators.</T>
          </Text>
        </View>
      ) : null}

      {showCollaboratorsSection && hub.users !== undefined ? (
        <View
          testID={`slack-hub-collaborators-${hub.projectId}`}
          className="gap-2.5 border-border-subtle pt-3"
          style={{ borderTopWidth: StyleSheet.hairlineWidth }}
        >
          <View className="gap-0.5">
            <Text textRole="caption" className="font-t3-semibold text-foreground">
              <T>Project collaborators</T>
            </Text>
            <Text textRole="caption" className="text-foreground-muted">
              <T>
                Chat collaborators can message this Hub. Operators can also click ordinary Outbox
                buttons for this Hub.
              </T>
            </Text>
          </View>

          {hub.users.length > 0 ? (
            <View className="gap-1.5">
              {hub.users.map((user) => (
                <View
                  key={user.userId}
                  testID={`slack-hub-collaborator-${hub.projectId}-${user.userId}`}
                  className="gap-2 rounded-xl bg-subtle px-3 py-2"
                >
                  <View className="flex-row items-center justify-between gap-2">
                    <View className="min-w-0 flex-1">
                      <Text
                        textRole="footnote"
                        numberOfLines={1}
                        className="font-t3-medium text-foreground"
                      >
                        {user.displayName || user.userId}
                      </Text>
                      <Text textRole="micro" className="font-mono text-foreground-muted">
                        {user.userId}
                      </Text>
                    </View>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt`Remove collaborator ${{ userId: user.userId }} from ${{ project: hub.projectTitle }}`}
                      disabled={!props.canManageUsers || props.busyAction !== null}
                      hitSlop={8}
                      onPress={() => void props.onRemoveCollaborator(hub.projectId, user.userId)}
                      className="p-1 active:opacity-70 disabled:opacity-40"
                    >
                      <SymbolView
                        name="trash"
                        size={16}
                        tintColorClassName="accent-danger-foreground"
                      />
                    </Pressable>
                  </View>
                  <View className="flex-row flex-wrap gap-1.5">
                    {SLACK_HUB_USER_ROLES.map((role) => (
                      <Chip
                        key={role}
                        size="small"
                        label={m(SLACK_HUB_USER_ROLE_LABELS[role])}
                        accessibilityLabel={gt`Set role ${{ role: m(SLACK_HUB_USER_ROLE_LABELS[role]) }} for collaborator ${{ userId: user.userId }} in ${{ project: hub.projectTitle }}`}
                        selected={user.role === role}
                        disabled={!props.canManageUsers || props.busyAction !== null}
                        onPress={() => {
                          if (user.role !== role) {
                            void props.onChangeCollaboratorRole({
                              projectId: hub.projectId,
                              userId: user.userId,
                              displayName: user.displayName,
                              role,
                            });
                          }
                        }}
                      />
                    ))}
                  </View>
                </View>
              ))}
            </View>
          ) : null}

          {hub.enabled || draft.enabled ? (
            <MobileSlackPeoplePicker
              directoryUsers={directoryUsers}
              excludeUserIds={existingCollaboratorIds}
              disabled={!props.canManageUsers || props.busyAction !== null}
              searchTestId={`slack-hub-collab-search-${hub.projectId}`}
              searchPlaceholder={gt`Search workspace people to add…`}
              searchLabel={gt`Search collaborators for ${{ project: hub.projectTitle }}`}
              manualUserIdTestId={`slack-hub-collab-userid-${hub.projectId}`}
              manualNameTestId={`slack-hub-collab-name-${hub.projectId}`}
              manualUserIdLabel={gt`Collaborator Slack User ID for ${{ project: hub.projectTitle }}`}
              manualNameLabel={gt`Collaborator name for ${{ project: hub.projectTitle }}`}
              manualSubmitLabel={gt`Add collaborator`}
              manualSubmitAccessibilityLabel={gt`Add collaborator to ${{ project: hub.projectTitle }}`}
              onAdd={(picked) =>
                props.onAddCollaborator({
                  projectId: hub.projectId,
                  userId: picked.userId,
                  displayName: picked.displayName,
                })
              }
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export function SettingsProjectHubSlackSection(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();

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
  const [notice, setNotice] = useState<string | null>(null);

  const [showManifestYaml, setShowManifestYaml] = useState(false);
  const [yamlCopied, setYamlCopied] = useState(false);
  const [linkCmdCopied, setLinkCmdCopied] = useState(false);
  const [appTokenInput, setAppTokenInput] = useState("");
  const [botTokenInput, setBotTokenInput] = useState("");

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
    setCreatedLinkCode((prev) => reconcileCreatedLinkCode(prev, next));
  };

  const reportError = (fallback: string, error: unknown) => {
    const detail = thrownErrorMessage(error, m) ?? fallback;
    setActionError(detail);
    setNotice(null);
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
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Could not load Slack status.`,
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
        if (result.value.connectionState !== "connecting") {
          setPendingAuthorizeUrl(null);
        }
        setCreatedLinkCode((prev) => reconcileCreatedLinkCode(prev, result.value));
        setLoadError(null);
      } else {
        setCreatedLinkCode(null);
        setLoadError(
          thrownErrorMessage(squashAtomCommandFailure(result), m) ??
            gt`Could not load Slack status.`,
        );
      }
    })();
    return () => {
      active = false;
    };
  }, [canRead, environmentId, gt, m, runGetStatus]);

  const isDirectoryEligible =
    canListDirectory &&
    Boolean(status?.configured) &&
    status?.connectionState === "connected" &&
    !status.copiedStateBlocked &&
    status.policyDeniedBy === null;
  const isDirectoryResetState = !status?.configured || status.connectionState === "disconnected";
  const capabilitiesKey = status?.capabilities
    ? `${status.capabilities.customPersona ? 1 : 0}:${status.capabilities.userGroups ? 1 : 0}:${status.capabilities.channelPicker ? 1 : 0}`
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears displayed one-time link code once its server expiry passes
  useEffect(() => {
    if (createdLinkCode === null) return;
    const expiresAtMs = Date.parse(createdLinkCode.expiresAt);
    const delayMs = Number.isFinite(expiresAtMs) ? Math.max(0, expiresAtMs - Date.now()) : 0;
    if (delayMs > 2_147_483_647) return;
    const timer = setTimeout(() => {
      setCreatedLinkCode(null);
    }, delayMs);
    return () => {
      clearTimeout(timer);
    };
  }, [createdLinkCode]);

  const isRelayConnecting =
    (status?.transportMode === "relay" && status.connectionState === "connecting") ||
    (pendingAuthorizeUrl !== null && !awaitingUpgrade);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls server status while connecting and refreshes on app foreground while an external Slack OAuth or scope-upgrade flow is in flight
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
      setCreatedLinkCode((prev) => reconcileCreatedLinkCode(prev, result.value));
    };
    const timer = isRelayConnecting
      ? setInterval(() => {
          void poll();
        }, 2_500)
      : null;
    const subscription = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active") {
        void poll();
      }
    });
    return () => {
      active = false;
      if (timer !== null) clearInterval(timer);
      subscription.remove();
    };
  }, [awaitingUpgrade, canRead, environmentId, isRelayConnecting, runGetStatus]);

  const openExternalAuthorizeUrl = async (url: string) => {
    const opened = await tryOpenExternalUrl(url, "provider-auth");
    if (!opened) {
      setActionError(gt`Could not open Slack authorization page.`);
    }
  };

  const handleStartOAuth = async () => {
    const wasConnected = status?.connectionState === "connected";
    setBusyAction("start-oauth");
    setActionError(null);
    setNotice(null);
    const result = await runStartOAuth({
      environmentId,
      input: { returnSurface: "mobile" },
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
      reportError(gt`Could not start Slack connection.`, squashAtomCommandFailure(result));
    }
  };

  const handleCancelOAuth = async () => {
    setBusyAction("cancel-oauth");
    setActionError(null);
    setNotice(null);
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
      reportError(gt`Could not cancel Slack connection.`, squashAtomCommandFailure(result));
    }
  };

  const handleConnect = async () => {
    setBusyAction("connect");
    setActionError(null);
    setNotice(null);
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
      setNotice(gt`Slack verified and connected.`);
    } else {
      reportError(gt`Could not connect Slack.`, squashAtomCommandFailure(result));
    }
  };

  const executeDisconnect = async (clearTokens: boolean) => {
    setBusyAction(clearTokens ? "clear" : "disconnect");
    setActionError(null);
    setNotice(null);
    const result = await runDisconnect({
      environmentId,
      input: { clearTokens },
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      setCreatedLinkCode(null);
      setPendingAuthorizeUrl(null);
      applyStatus(result.value);
      setNotice(clearTokens ? gt`Slack disconnected and tokens cleared.` : gt`Slack disconnected.`);
    } else {
      reportError(gt`Could not disconnect Slack.`, squashAtomCommandFailure(result));
    }
  };

  const confirmDisconnect = (clearTokens: boolean, isClearTokensAction: boolean) => {
    Dialog.confirm({
      title: isClearTokensAction ? gt`Clear Slack tokens?` : gt`Disconnect Slack?`,
      message: isClearTokensAction
        ? gt`This disconnects Socket Mode and removes the saved App-Level and Bot tokens from this environment.`
        : gt`This disconnects the Slack bridge on this environment. You can reconnect at any time.`,
      confirmText: isClearTokensAction ? gt`Clear tokens` : gt`Disconnect`,
      destructive: true,
      onConfirm: () => {
        void executeDisconnect(clearTokens);
      },
    });
  };

  const handleCreateLinkCode = async () => {
    setBusyAction("link-code");
    setActionError(null);
    setNotice(null);
    const result = await runCreateLinkCode({ environmentId, input: {} });
    setBusyAction(null);
    if (result._tag === "Success") {
      setStatus(result.value.status);
      setCreatedLinkCode(result.value.linkCode);
      setLinkCmdCopied(false);
    } else {
      reportError(gt`Could not generate link code.`, squashAtomCommandFailure(result));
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
    setNotice(null);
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
    reportError(gt`Could not authorize Slack user.`, squashAtomCommandFailure(result));
    return false;
  };

  const handleRemoveUser = async (userId: string) => {
    setBusyAction(`remove-user:${userId}`);
    setActionError(null);
    setNotice(null);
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
      reportError(gt`Could not remove Slack user.`, squashAtomCommandFailure(result));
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
    setNotice(null);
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
    reportError(gt`Could not add project collaborator.`, squashAtomCommandFailure(result));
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
    setNotice(null);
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
      reportError(gt`Could not update collaborator role.`, squashAtomCommandFailure(result));
    }
  };

  const handleRemoveHubCollaborator = async (
    projectId: ProjectHubSlackHubConfig["projectId"],
    userId: string,
  ) => {
    setBusyAction(`remove-hub-user:${projectId}:${userId}`);
    setActionError(null);
    setNotice(null);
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
      reportError(gt`Could not remove project collaborator.`, squashAtomCommandFailure(result));
    }
  };

  const handleSaveHub = async (input: ProjectHubSlackUpdateHubInput) => {
    setBusyAction(`hub:${input.projectId}`);
    setActionError(null);
    setNotice(null);
    const result = await runUpdateHub({
      environmentId,
      input,
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      applyStatus(result.value);
      setNotice(gt`Slack Hub settings saved.`);
    } else {
      reportError(gt`Could not save Hub settings.`, squashAtomCommandFailure(result));
    }
  };

  if (!canRead) {
    return (
      <SettingsSection title={gt`Slack`}>
        <View className="px-4 py-3.5">
          <Text textRole="footnote" className="text-foreground-muted">
            <T>Your session does not have permission to view Project Hub Slack settings.</T>
          </Text>
        </View>
      </SettingsSection>
    );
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
  const relayOffline = isSlackRelayOffline(status);
  const isHealthyConnected =
    status !== null &&
    loadError === null &&
    status.connectionState === "connected" &&
    !relayOffline;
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

  const effectiveTagCounts = computeEffectiveSlackTagCounts(status?.hubs ?? []);
  const existingAdminIds = new Set((status?.users ?? []).map((u) => u.userId));

  const statusPillTone =
    status && !isHealthyConnected
      ? slackStatusPillStyle(status.connectionState, relayOffline)
      : null;
  const statusLabel =
    status && !isHealthyConnected
      ? relayOffline
        ? gt`Offline`
        : m(SLACK_CONNECTION_STATE_LABELS[status.connectionState])
      : null;

  return (
    <View testID={`project-hub-slack-section-${environmentId}`} className="gap-5">
      {loadError ? (
        <NoticeBanner
          tone="danger"
          title={gt`Could not load Slack bridge status`}
          body={loadError}
        />
      ) : null}

      {actionError ? <NoticeBanner tone="danger" body={actionError} /> : null}

      {notice ? (
        <Text textRole="caption" className="px-2 text-foreground-muted">
          {notice}
        </Text>
      ) : null}

      {status?.copiedStateBlocked ? (
        <NoticeBanner
          tone="warning"
          title={gt`Paused on copied server state`}
          body={gt`This server is running on a copied database, so Slack Socket Mode stays disconnected and will never steal live events from the original environment.`}
        />
      ) : null}

      {status?.policyDeniedBy ? (
        <NoticeBanner
          tone="warning"
          title={gt`Disabled by managed policy`}
          body={gt`${{ policy: status.policyDeniedBy }} disables external webhook and Slack bridge intake on this host.`}
        />
      ) : null}

      {status?.multiConnectionWarning ? (
        <NoticeBanner
          tone="warning"
          title={gt`Multiple Socket Mode connections detected`}
          body={gt`Slack reported ${{ count: status.numConnections }} active connections or rapid disconnects. Use one dedicated Slack app per B3 environment so live servers do not compete for events.`}
        />
      ) : null}

      <SettingsSection
        title={gt`Slack`}
        trailing={
          <View className="flex-row items-center gap-2">
            {statusPillTone && statusLabel ? (
              <StatusPill size="compact" label={statusLabel} {...statusPillTone} />
            ) : null}
            <Chip
              size="small"
              icon="arrow.clockwise"
              label={gt`Refresh`}
              accessibilityLabel={gt`Refresh Slack status`}
              disabled={loading || busyAction !== null}
              onPress={() => void refreshStatus()}
            />
          </View>
        }
      >
        <View className="gap-3 px-4 py-3.5">
          {primaryView.kind === "relay_connected" && status ? (
            <>
              <View className="gap-1">
                <Text textRole="body" className="font-t3-medium text-foreground">
                  {status.teamName || status.teamId || gt`Slack Workspace`}
                </Text>
                <Text textRole="caption" className="text-foreground-muted">
                  {installedByLabel ? (
                    <T>
                      Connected by <Var>{installedByLabel}</Var>.
                    </T>
                  ) : (
                    <T>Connected.</T>
                  )}
                </Text>
                {status.teamId || status.botUserId ? (
                  <Text textRole="micro" className="font-mono text-foreground-muted">
                    {status.teamId && status.botUserId
                      ? gt`Workspace ${{ teamId: status.teamId }} · Bot ${{ botUserId: status.botUserId }}`
                      : status.teamId
                        ? gt`Workspace ${{ teamId: status.teamId }}`
                        : gt`Bot ${{ botUserId: status.botUserId ?? "" }}`}
                  </Text>
                ) : null}
              </View>
              {status.needsScopeUpgrade ? (
                <View className="gap-2">
                  <NoticeBanner
                    tone="warning"
                    title={gt`Upgrade Slack permissions`}
                    body={gt`Re-authorize once to unlock @group triggers, custom Hub names & emoji, image forwarding, and the searchable channel picker.`}
                  />
                  <Button
                    label={gt`Upgrade permissions`}
                    icon="arrow.up.right"
                    size="compact"
                    tone="primary"
                    loading={busyAction === "start-oauth"}
                    disabled={!canTriggerOAuth}
                    onPress={() => void handleStartOAuth()}
                  />
                </View>
              ) : null}
              {!primaryView.tunnelReachable ? (
                <NoticeBanner
                  tone="warning"
                  title={gt`T3 Connect tunnel offline`}
                  body={gt`Slack messages and button clicks will resume automatically when this environment's T3 Connect tunnel reconnects. No re-authorization is needed.`}
                />
              ) : null}
              <View className="flex-row flex-wrap gap-2">
                <Button
                  label={gt`Disconnect`}
                  size="compact"
                  tone="secondary"
                  disabled={!canDisconnect || busyAction !== null}
                  loading={busyAction === "clear"}
                  onPress={() => confirmDisconnect(true, false)}
                />
              </View>
            </>
          ) : primaryView.kind === "relay_reauth_required" && status ? (
            <>
              <NoticeBanner
                tone="warning"
                title={gt`Slack needs to be reconnected`}
                body={
                  primaryView.reason === "relay_unlinked"
                    ? gt`This environment's T3 Connect link was removed. Re-link T3 Connect in Environments, then reconnect Slack.`
                    : primaryView.reason === "app_uninstalled"
                      ? gt`The B3 Project Hub app was uninstalled from ${{ workspace: status.teamName || status.teamId || gt`your Slack workspace` }}. Reconnect Slack to restore access (your Hub handles and operators are preserved).`
                      : gt`Slack authorization for ${{ workspace: status.teamName || status.teamId || gt`your Slack workspace` }} was revoked. Reconnect Slack to restore access (your Hub handles and operators are preserved).`
                }
              />
              <View className="flex-row flex-wrap gap-2">
                <Button
                  label={gt`Reconnect Slack`}
                  icon="arrow.up.right"
                  size="compact"
                  tone="primary"
                  loading={busyAction === "start-oauth"}
                  disabled={!canTriggerOAuth}
                  onPress={() => void handleStartOAuth()}
                />
                {primaryView.reason === "relay_unlinked" ? (
                  <Button
                    label={gt`Open Environments`}
                    size="compact"
                    tone="secondary"
                    onPress={() => openSettings(navigation, "SettingsEnvironments")}
                  />
                ) : null}
                <Button
                  label={gt`Disconnect`}
                  size="compact"
                  tone="secondary"
                  disabled={!canDisconnect || busyAction !== null}
                  loading={busyAction === "clear"}
                  onPress={() => confirmDisconnect(true, false)}
                />
              </View>
            </>
          ) : primaryView.kind === "relay_connecting" ? (
            <View className="gap-3">
              <View className="gap-1">
                <Text textRole="body" className="font-t3-medium text-foreground">
                  <T>Connecting to Slack…</T>
                </Text>
                <Text textRole="caption" className="text-foreground-muted">
                  <T>
                    Complete the authorization prompt in your browser to finish connecting your
                    workspace.
                  </T>
                </Text>
              </View>
              <View className="flex-row flex-wrap gap-2">
                {pendingAuthorizeUrl ? (
                  <Button
                    label={gt`Open Slack`}
                    icon="arrow.up.right"
                    size="compact"
                    tone="primary"
                    disabled={busyAction !== null}
                    onPress={() => void openExternalAuthorizeUrl(pendingAuthorizeUrl)}
                  />
                ) : null}
                <Button
                  label={gt`Cancel`}
                  size="compact"
                  tone="secondary"
                  disabled={!canDisconnect || busyAction !== null}
                  loading={busyAction === "cancel-oauth"}
                  onPress={() => void handleCancelOAuth()}
                />
              </View>
            </View>
          ) : primaryView.kind === "relay_ready" ? (
            <View className="gap-3">
              <View className="gap-1">
                <Text textRole="body" className="font-t3-medium text-foreground">
                  <T>1-click Slack setup</T>
                </Text>
                <Text textRole="caption" className="text-foreground-muted">
                  <T>
                    Connect your Slack workspace in one click. Your Slack account is authorized
                    automatically.
                  </T>
                </Text>
                {primaryView.switchingFromSocketMode ? (
                  <Text textRole="caption" className="text-foreground-muted">
                    <T>
                      Connecting here will replace your Socket Mode setup once Slack authorization
                      completes.
                    </T>
                  </Text>
                ) : null}
              </View>
              <Button
                label={gt`Connect Slack`}
                icon="arrow.up.right"
                size="compact"
                tone="primary"
                loading={busyAction === "start-oauth"}
                disabled={!canTriggerOAuth}
                onPress={() => void handleStartOAuth()}
              />
            </View>
          ) : primaryView.kind === "relay_unavailable" ? (
            <View className="gap-1.5">
              <Text textRole="body" className="font-t3-medium text-foreground">
                <T>1-click Slack setup requires T3 Connect</T>
              </Text>
              <Text textRole="caption" className="text-foreground-muted">
                <T>
                  Link this environment to T3 Connect in Environments to enable 1-click Slack setup,
                  or configure a self-hosted Socket Mode app below.
                </T>
              </Text>
            </View>
          ) : (
            <Text textRole="footnote" className="text-foreground-muted">
              <T>Loading Slack status…</T>
            </Text>
          )}
        </View>

        <View className="border-border-subtle" style={{ borderTopWidth: StyleSheet.hairlineWidth }}>
          <Pressable
            testID="slack-advanced-socket-mode-toggle"
            accessibilityRole="button"
            accessibilityState={{ expanded: advancedOpen }}
            onPress={() => setAdvancedOpenOverride(!advancedOpen)}
            className="flex-row items-center justify-between gap-2 px-4 py-3 active:opacity-70"
          >
            <View className="min-w-0 flex-1 flex-row items-center gap-2">
              <SymbolView
                name={advancedOpen ? "chevron.down" : "chevron.right"}
                size={13}
                tintColorClassName="accent-foreground-muted"
              />
              <Text textRole="footnote" className="shrink font-t3-medium text-foreground-muted">
                <T>Advanced / Self-hosted (Socket Mode)</T>
              </Text>
            </View>
          </Pressable>

          {advancedOpen ? (
            <View
              className="gap-3.5 border-border-subtle px-4 py-3.5"
              style={{ borderTopWidth: StyleSheet.hairlineWidth }}
            >
              <Text textRole="caption" className="text-foreground-muted">
                {gt`Connect your own Slack app over Socket Mode to message Project Hub Coordinators and get replies in the same Slack thread.`}
              </Text>

              <View className="gap-2">
                <Text textRole="footnote" className="font-t3-semibold text-foreground">
                  <T>1. Create a Slack app</T>
                </Text>
                <Text textRole="caption" className="text-foreground-muted">
                  {gt`Create a dedicated Socket Mode app for this environment with pre-filled scopes and bot events.`}
                </Text>
                <View className="flex-row flex-wrap gap-2">
                  {status?.createAppUrl ? (
                    <Chip
                      size="small"
                      icon="arrow.up.right"
                      label={gt`Create Slack App`}
                      onPress={() => void tryOpenExternalUrl(status.createAppUrl, "external-link")}
                    />
                  ) : null}
                  <Chip
                    size="small"
                    label={showManifestYaml ? gt`Hide manifest YAML` : gt`Manifest YAML`}
                    disabled={!status}
                    onPress={() => setShowManifestYaml((prev) => !prev)}
                  />
                </View>

                {showManifestYaml && status ? (
                  <View className="gap-2 rounded-xl bg-subtle p-3">
                    <View className="flex-row items-center justify-between gap-2">
                      <Text textRole="caption" className="font-t3-medium text-foreground-muted">
                        <T>Copyable Slack app manifest (YAML)</T>
                      </Text>
                      <Chip
                        size="small"
                        icon={yamlCopied ? "checkmark" : "doc.on.doc"}
                        label={yamlCopied ? gt`Copied` : gt`Copy YAML`}
                        onPress={() => {
                          void tryCopyTextWithHaptic(status.manifestYaml, {
                            target: "slack-manifest-yaml",
                          }).then((copied) => {
                            if (copied) setYamlCopied(true);
                          });
                        }}
                      />
                    </View>
                    <Text textRole="micro" selectable className="font-mono text-foreground">
                      {status.manifestYaml}
                    </Text>
                  </View>
                ) : null}
              </View>

              <View
                className="gap-2.5 border-border-subtle pt-3"
                style={{ borderTopWidth: StyleSheet.hairlineWidth }}
              >
                <Text textRole="footnote" className="font-t3-semibold text-foreground">
                  <T>2. Paste tokens & connect</T>
                </Text>
                {status?.configured && status.transportMode === "socket_mode" ? (
                  <Text textRole="caption" className="text-foreground-muted">
                    <T>
                      Workspace: <Var>{status.teamName || status.teamId || "-"}</Var> · Bot:{" "}
                      <Var>{status.botUserId ?? "-"}</Var> · App token:{" "}
                      <Var>{status.appTokenLast4 ? `••••${status.appTokenLast4}` : "-"}</Var> · Bot
                      token: <Var>{status.botTokenLast4 ? `••••${status.botTokenLast4}` : "-"}</Var>
                    </T>
                  </Text>
                ) : null}
                {status?.lastError ? (
                  <Text textRole="caption" selectable className="text-danger-foreground">
                    <T>
                      Last error: <Var>{status.lastError}</Var>
                    </T>
                  </Text>
                ) : null}

                <View className="gap-1">
                  <Text textRole="caption" className="text-foreground-muted">
                    <T>App-Level Token (xapp-...)</T>
                  </Text>
                  <AppTextInput
                    testID="slack-app-token-input"
                    accessibilityLabel={gt`App-Level Token (xapp-...)`}
                    secureTextEntry
                    autoCapitalize="none"
                    autoCorrect={false}
                    autoComplete="off"
                    textContentType="none"
                    editable={canConnect && busyAction === null}
                    value={appTokenInput}
                    onChangeText={setAppTokenInput}
                    placeholder={
                      status?.appTokenLast4
                        ? gt`Saved (••••${{ last4: status.appTokenLast4 }}), paste to rotate`
                        : "xapp-1-..."
                    }
                    className="min-h-10 rounded-xl border-border-subtle bg-card px-3 py-2 font-mono text-sm text-foreground"
                    style={{ borderWidth: StyleSheet.hairlineWidth }}
                  />
                </View>

                <View className="gap-1">
                  <Text textRole="caption" className="text-foreground-muted">
                    <T>Bot User OAuth Token (xoxb-...)</T>
                  </Text>
                  <AppTextInput
                    testID="slack-bot-token-input"
                    accessibilityLabel={gt`Bot User OAuth Token (xoxb-...)`}
                    secureTextEntry
                    autoCapitalize="none"
                    autoCorrect={false}
                    autoComplete="off"
                    textContentType="none"
                    editable={canConnect && busyAction === null}
                    value={botTokenInput}
                    onChangeText={setBotTokenInput}
                    placeholder={
                      status?.botTokenLast4
                        ? gt`Saved (••••${{ last4: status.botTokenLast4 }}), paste to rotate`
                        : "xoxb-..."
                    }
                    className="min-h-10 rounded-xl border-border-subtle bg-card px-3 py-2 font-mono text-sm text-foreground"
                    style={{ borderWidth: StyleSheet.hairlineWidth }}
                  />
                </View>

                <View className="flex-row flex-wrap gap-2">
                  <Button
                    label={gt`Verify & Connect`}
                    size="compact"
                    tone="primary"
                    loading={busyAction === "connect"}
                    disabled={!canSubmitConnect}
                    onPress={() => void handleConnect()}
                  />
                  {status?.configured && status.transportMode === "socket_mode" ? (
                    <>
                      <Button
                        label={gt`Disconnect`}
                        size="compact"
                        tone="secondary"
                        loading={busyAction === "disconnect"}
                        disabled={!canDisconnect || busyAction !== null}
                        onPress={() => confirmDisconnect(false, false)}
                      />
                      <Button
                        label={gt`Clear tokens`}
                        size="compact"
                        tone="danger"
                        loading={busyAction === "clear"}
                        disabled={!canDisconnect || busyAction !== null}
                        onPress={() => confirmDisconnect(true, true)}
                      />
                    </>
                  ) : null}
                </View>
              </View>
            </View>
          ) : null}
        </View>
      </SettingsSection>

      <SettingsSection
        title={gt`Environment admins (all Hubs)`}
        trailing={
          isDirectoryEligible ? (
            <Chip
              size="small"
              icon="arrow.clockwise"
              label={gt`Refresh directory`}
              disabled={directoryLoading || busyAction !== null}
              onPress={() => void refreshDirectory(true)}
            />
          ) : undefined
        }
      >
        <View className="gap-3 px-4 py-3.5">
          <Text textRole="caption" className="text-foreground-muted">
            {gt`Environment admins can message any enabled Hub and approve ordinary Outbox actions.`}
          </Text>

          <NoticeBanner
            tone="warning"
            title={gt`Shell access warning`}
            body={gt`Authorized users can trigger shell commands on this machine. Only add people you trust with access to this host.`}
          />

          {status?.transportMode === "relay" ? (
            <Text textRole="caption" className="text-foreground-muted">
              <T>
                Your Slack account is authorized automatically when you connect. Search workspace
                members below to add additional environment admins.
              </T>
            </Text>
          ) : (
            <View className="gap-2.5">
              <View className="gap-0.5">
                <Text textRole="footnote" className="font-t3-medium text-foreground">
                  {gt`Authorize yourself via DM`}
                </Text>
                <Text textRole="caption" className="text-foreground-muted">
                  {gt`Generate a 10-minute single-use code, then DM it to your Slack bot to enroll your Slack user ID.`}
                </Text>
              </View>
              <Button
                label={gt`Generate link code`}
                icon="link"
                size="compact"
                tone="secondary"
                loading={busyAction === "link-code"}
                disabled={
                  !canCreateLinkCode ||
                  !status?.configured ||
                  status.copiedStateBlocked ||
                  status.policyDeniedBy !== null ||
                  busyAction !== null
                }
                onPress={() => void handleCreateLinkCode()}
              />

              {createdLinkCode ? (
                <View testID="slack-created-link-code" className="gap-2 rounded-xl bg-subtle p-3">
                  <Text textRole="footnote" className="font-t3-medium text-foreground">
                    <T>
                      DM your Slack bot: <Var>{`link ${createdLinkCode.code}`}</Var>
                    </T>
                  </Text>
                  <Text textRole="caption" className="text-foreground-muted">
                    <T>
                      Single-use · <Var>{createdLinkCode.remainingAttempts}</Var> attempts remaining
                    </T>
                  </Text>
                  <View className="flex-row flex-wrap gap-2">
                    <Chip
                      size="small"
                      icon={linkCmdCopied ? "checkmark" : "doc.on.doc"}
                      label={linkCmdCopied ? gt`Copied` : gt`Copy command`}
                      onPress={() => {
                        void tryCopyTextWithHaptic(`link ${createdLinkCode.code}`, {
                          target: "slack-link-command",
                        }).then((copied) => {
                          if (copied) setLinkCmdCopied(true);
                        });
                      }}
                    />
                    <Chip
                      size="small"
                      label={gt`Dismiss`}
                      onPress={() => setCreatedLinkCode(null)}
                    />
                  </View>
                </View>
              ) : status?.pendingLinkCode ? (
                <View className="rounded-xl bg-subtle p-3">
                  <Text textRole="caption" className="text-foreground-muted">
                    <T>
                      A single-use link code is active ·{" "}
                      <Var>{status.pendingLinkCode.remainingAttempts}</Var> attempts remaining.
                      Generate a new code to view one in this session.
                    </T>
                  </Text>
                </View>
              ) : null}
            </View>
          )}
        </View>

        <View
          className="border-border-subtle px-4 py-3"
          style={{ borderTopWidth: StyleSheet.hairlineWidth }}
        >
          {status && status.users.length > 0 ? (
            <View className="gap-2">
              {status.users.map((user) => (
                <View
                  key={user.userId}
                  testID={`slack-operator-${user.userId}`}
                  className="flex-row items-center justify-between gap-2 rounded-xl bg-subtle px-3 py-2"
                >
                  <View className="min-w-0 flex-1">
                    <Text
                      textRole="footnote"
                      numberOfLines={1}
                      className="font-t3-medium text-foreground"
                    >
                      {user.displayName || user.userId}
                    </Text>
                    <Text textRole="micro" className="font-mono text-foreground-muted">
                      {user.userId}
                    </Text>
                  </View>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Remove Slack operator ${{ userId: user.userId }}`}
                    disabled={!canManageUsers || busyAction !== null}
                    hitSlop={8}
                    onPress={() => void handleRemoveUser(user.userId)}
                    className="p-1 active:opacity-70 disabled:opacity-40"
                  >
                    <SymbolView
                      name="trash"
                      size={16}
                      tintColorClassName="accent-danger-foreground"
                    />
                  </Pressable>
                </View>
              ))}
            </View>
          ) : (
            <Text textRole="caption" className="text-foreground-muted">
              {status?.transportMode === "relay" ? (
                <T>No Slack operators are authorized yet. Add a workspace member below.</T>
              ) : (
                <T>
                  No Slack operators are authorized yet. Generate a link code or add a workspace
                  member below.
                </T>
              )}
            </Text>
          )}
        </View>

        <View
          className="border-border-subtle px-4 py-3.5"
          style={{ borderTopWidth: StyleSheet.hairlineWidth }}
        >
          <MobileSlackPeoplePicker
            directoryUsers={directory?.users ?? []}
            excludeUserIds={existingAdminIds}
            disabled={!canManageUsers || !status?.configured || busyAction !== null}
            searchTestId="slack-operator-search-input"
            searchPlaceholder={gt`Search workspace people to authorize…`}
            searchLabel={gt`Search Slack environment admins`}
            manualUserIdTestId="slack-operator-userid-input"
            manualNameTestId="slack-operator-name-input"
            manualUserIdLabel={gt`Slack User ID`}
            manualNameLabel={gt`Operator display name`}
            manualSubmitLabel={gt`Add operator`}
            manualSubmitAccessibilityLabel={gt`Add operator`}
            onAdd={handleAddUser}
          />
        </View>
      </SettingsSection>

      <SettingsSection title={gt`Slack-enabled Project Hubs`}>
        <View className="px-4 py-3">
          <Text textRole="caption" className="text-foreground-muted">
            {gt`Choose which Project Hubs accept Slack messages, who can reach them, and how they appear in Slack.`}
          </Text>
        </View>
        {status && status.hubs.length > 0 ? (
          status.hubs.map((hub) => {
            const effectiveTag = hub.handle ?? deriveSlackHandleFromProjectTitle(hub.projectTitle);
            const hasTagCollision =
              hub.hubEnabled &&
              hub.enabled &&
              effectiveTag !== null &&
              (effectiveTagCounts.get(effectiveTag) ?? 0) > 1;
            return (
              <HubSlackConfigCard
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
                saving={busyAction === `hub:${hub.projectId}`}
                busyAction={busyAction}
                borderTop
                onSave={handleSaveHub}
                onAddCollaborator={handleAddHubCollaborator}
                onChangeCollaboratorRole={handleChangeCollaboratorRole}
                onRemoveCollaborator={handleRemoveHubCollaborator}
              />
            );
          })
        ) : (
          <View
            className="border-border-subtle px-4 py-3.5"
            style={{ borderTopWidth: StyleSheet.hairlineWidth }}
          >
            <Text textRole="caption" className="text-foreground-muted">
              <T>
                No Project Hubs exist on this environment yet. Enable Project Hub on a project first
                to connect it to Slack.
              </T>
            </Text>
          </View>
        )}
      </SettingsSection>
    </View>
  );
}
