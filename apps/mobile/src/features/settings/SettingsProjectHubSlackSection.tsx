import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  deriveSlackHandleFromProjectTitle,
  type EnvironmentId,
  type ProjectHubSlackCreatedLinkCode,
  type ProjectHubSlackHubConfig,
  type ProjectHubSlackMirrorOutboxMode,
  type ProjectHubSlackStatus,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useEffect, useState } from "react";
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
  normalizeSlackChannelIdInput,
  normalizeSlackHandleInput,
  reconcileCreatedLinkCode,
  SLACK_CONNECTION_STATE_LABELS,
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

function HubSlackConfigCard(props: {
  readonly hub: ProjectHubSlackHubConfig;
  readonly hasTagCollision: boolean;
  readonly hasWorkspace: boolean;
  readonly canEdit: boolean;
  readonly canManageUsers: boolean;
  readonly saving: boolean;
  readonly busyAction: string | null;
  readonly borderTop: boolean;
  readonly onSave: (input: {
    readonly projectId: ProjectHubSlackHubConfig["projectId"];
    readonly enabled: boolean;
    readonly handle: string | null;
    readonly homeChannelId: string | null;
    readonly mirrorOutboxMode: ProjectHubSlackMirrorOutboxMode;
  }) => Promise<void>;
  readonly onAddCollaborator: (input: {
    readonly projectId: ProjectHubSlackHubConfig["projectId"];
    readonly userId: string;
    readonly displayName: string;
  }) => Promise<boolean>;
  readonly onRemoveCollaborator: (
    projectId: ProjectHubSlackHubConfig["projectId"],
    userId: string,
  ) => Promise<void>;
}) {
  const { hub } = props;
  const gt = useGT();
  const m = useMessages();
  const incomingSignature = `${hub.enabled}:${hub.handle ?? ""}:${hub.homeChannelId ?? ""}:${hub.mirrorOutboxMode}`;
  const [syncedSignature, setSyncedSignature] = useState(incomingSignature);
  const [enabled, setEnabled] = useState(hub.enabled);
  const [handle, setHandle] = useState(hub.handle ?? "");
  const [homeChannelId, setHomeChannelId] = useState(hub.homeChannelId ?? "");
  const [mirrorOutboxMode, setMirrorOutboxMode] = useState<ProjectHubSlackMirrorOutboxMode>(
    hub.mirrorOutboxMode,
  );
  const [collaboratorUserId, setCollaboratorUserId] = useState("");
  const [collaboratorDisplayName, setCollaboratorDisplayName] = useState("");

  if (syncedSignature !== incomingSignature) {
    setSyncedSignature(incomingSignature);
    setEnabled(hub.enabled);
    setHandle(hub.handle ?? "");
    setHomeChannelId(hub.homeChannelId ?? "");
    setMirrorOutboxMode(hub.mirrorOutboxMode);
  }

  const normalizedHandle = normalizeSlackHandleInput(handle);
  const normalizedHomeChannelId = normalizeSlackChannelIdInput(homeChannelId);
  const derivedSlug = deriveSlackHandleFromProjectTitle(hub.projectTitle);
  const savedEffectiveTag = hub.handle ?? derivedSlug;
  const activeTag = normalizedHandle ?? derivedSlug;
  const isDirty =
    enabled !== hub.enabled ||
    normalizedHandle !== (hub.handle ?? null) ||
    normalizedHomeChannelId !== (hub.homeChannelId ?? null) ||
    mirrorOutboxMode !== hub.mirrorOutboxMode;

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
          </View>
        </View>
        <View className="flex-row items-center gap-2">
          <Text textRole="caption" className="text-foreground-muted">
            <T>Enable Slack</T>
          </Text>
          <ThemedSwitch
            accessibilityLabel={gt`Enable Slack for ${{ project: hub.projectTitle }}`}
            value={enabled}
            disabled={!props.canEdit || props.saving}
            onValueChange={(nextValue) => setEnabled(nextValue)}
          />
        </View>
      </View>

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
            value={handle}
            onChangeText={setHandle}
            placeholder={derivedSlug ? gt`Default: ${{ slug: derivedSlug }}` : gt`e.g. t3code`}
            className="min-h-10 rounded-xl border-border-subtle bg-card px-3 py-2 text-sm text-foreground"
            style={{ borderWidth: StyleSheet.hairlineWidth }}
          />
        </View>

        <View className="gap-1">
          <Text textRole="caption" className="text-foreground-muted">
            <T>Home channel ID (optional)</T>
          </Text>
          <AppTextInput
            testID={`slack-hub-channel-${hub.projectId}`}
            accessibilityLabel={gt`Home channel ID for ${{ project: hub.projectTitle }}`}
            autoCapitalize="characters"
            autoCorrect={false}
            editable={props.canEdit && !props.saving}
            value={homeChannelId}
            onChangeText={setHomeChannelId}
            placeholder="C0123456789"
            className="min-h-10 rounded-xl border-border-subtle bg-card px-3 py-2 font-mono text-sm text-foreground"
            style={{ borderWidth: StyleSheet.hairlineWidth }}
          />
        </View>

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
                selected={mirrorOutboxMode === mode}
                disabled={!props.canEdit || props.saving}
                onPress={() => setMirrorOutboxMode(mode)}
              />
            ))}
          </View>
        </View>

        <Button
          label={gt`Save`}
          accessibilityLabel={gt`Save Slack settings for ${{ project: hub.projectTitle }}`}
          size="compact"
          tone={isDirty ? "primary" : "secondary"}
          loading={props.saving}
          disabled={!props.canEdit || props.saving || props.busyAction !== null || !isDirty}
          onPress={() =>
            void props.onSave({
              projectId: hub.projectId,
              enabled,
              handle: normalizedHandle,
              homeChannelId: normalizedHomeChannelId,
              mirrorOutboxMode,
            })
          }
        />
      </View>

      {props.hasWorkspace && hub.users === undefined && hub.enabled ? (
        <View
          className="gap-1 border-border-subtle pt-3"
          style={{ borderTopWidth: StyleSheet.hairlineWidth }}
        >
          <Text textRole="caption" className="font-t3-semibold text-foreground">
            <T>Project collaborators (chat only)</T>
          </Text>
          <Text textRole="caption" className="text-foreground-muted">
            <T>Update this environment to manage project collaborators.</T>
          </Text>
        </View>
      ) : null}

      {props.hasWorkspace && hub.users !== undefined && (hub.enabled || hub.users.length > 0) ? (
        <View
          testID={`slack-hub-collaborators-${hub.projectId}`}
          className="gap-2.5 border-border-subtle pt-3"
          style={{ borderTopWidth: StyleSheet.hairlineWidth }}
        >
          <View className="gap-0.5">
            <Text textRole="caption" className="font-t3-semibold text-foreground">
              <T>Project collaborators (chat only)</T>
            </Text>
            <Text textRole="caption" className="text-foreground-muted">
              <T>
                In 1-click mode, collaborators can chat inside Slack threads you start for this Hub
                (and anywhere in self-hosted Socket Mode).
              </T>
            </Text>
          </View>

          {hub.users.length > 0 ? (
            <View className="gap-1.5">
              {hub.users.map((user) => (
                <View
                  key={user.userId}
                  testID={`slack-hub-collaborator-${hub.projectId}-${user.userId}`}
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
              ))}
            </View>
          ) : null}

          {hub.enabled ? (
            <View className="gap-2">
              <AppTextInput
                testID={`slack-hub-collab-userid-${hub.projectId}`}
                accessibilityLabel={gt`Collaborator Slack User ID for ${{ project: hub.projectTitle }}`}
                autoCapitalize="characters"
                autoCorrect={false}
                editable={props.canManageUsers && props.busyAction === null}
                value={collaboratorUserId}
                onChangeText={setCollaboratorUserId}
                placeholder={gt`Slack User ID (e.g. U0123456789)`}
                className="min-h-10 rounded-xl border-border-subtle bg-card px-3 py-2 font-mono text-sm text-foreground"
                style={{ borderWidth: StyleSheet.hairlineWidth }}
              />
              <AppTextInput
                testID={`slack-hub-collab-name-${hub.projectId}`}
                accessibilityLabel={gt`Collaborator name for ${{ project: hub.projectTitle }}`}
                editable={props.canManageUsers && props.busyAction === null}
                value={collaboratorDisplayName}
                onChangeText={setCollaboratorDisplayName}
                placeholder={gt`Name (optional)`}
                className="min-h-10 rounded-xl border-border-subtle bg-card px-3 py-2 text-sm text-foreground"
                style={{ borderWidth: StyleSheet.hairlineWidth }}
              />
              <Button
                label={gt`Add collaborator`}
                accessibilityLabel={gt`Add collaborator to ${{ project: hub.projectTitle }}`}
                size="compact"
                tone="secondary"
                disabled={
                  !props.canManageUsers ||
                  collaboratorUserId.trim().length === 0 ||
                  props.busyAction !== null
                }
                onPress={async () => {
                  const ok = await props.onAddCollaborator({
                    projectId: hub.projectId,
                    userId: collaboratorUserId.trim(),
                    displayName: collaboratorDisplayName.trim(),
                  });
                  if (ok) {
                    setCollaboratorUserId("");
                    setCollaboratorDisplayName("");
                  }
                }}
              />
            </View>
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
  const [createdLinkCode, setCreatedLinkCode] = useState<ProjectHubSlackCreatedLinkCode | null>(
    null,
  );
  const [pendingAuthorizeUrl, setPendingAuthorizeUrl] = useState<string | null>(null);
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
  const [manualUserId, setManualUserId] = useState("");
  const [manualDisplayName, setManualDisplayName] = useState("");

  const applyStatus = (next: ProjectHubSlackStatus) => {
    setStatus(next);
    if (next.connectionState !== "connecting") {
      setPendingAuthorizeUrl(null);
    }
    setCreatedLinkCode((prev) => reconcileCreatedLinkCode(prev, next));
  };

  const reportError = (fallback: string, error: unknown) => {
    const detail = thrownErrorMessage(error, m) ?? fallback;
    setActionError(detail);
    setNotice(null);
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
    pendingAuthorizeUrl !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls server status and refreshes on app foreground while an external Slack OAuth browser flow is in flight
  useEffect(() => {
    if (!canRead || !isRelayConnecting) return;
    let active = true;
    const poll = async () => {
      const result = await runGetStatus({ environmentId, input: {} });
      if (!active || result._tag !== "Success") return;
      setStatus(result.value);
      if (result.value.connectionState !== "connecting") {
        setPendingAuthorizeUrl(null);
      }
      setCreatedLinkCode((prev) => reconcileCreatedLinkCode(prev, result.value));
    };
    const timer = setInterval(() => {
      void poll();
    }, 2_500);
    const subscription = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active") {
        void poll();
      }
    });
    return () => {
      active = false;
      clearInterval(timer);
      subscription.remove();
    };
  }, [canRead, environmentId, isRelayConnecting, runGetStatus]);

  const openExternalAuthorizeUrl = async (url: string) => {
    const opened = await tryOpenExternalUrl(url, "provider-auth");
    if (!opened) {
      setActionError(gt`Could not open Slack authorization page.`);
    }
  };

  const handleStartOAuth = async () => {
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

  const handleAddUser = async () => {
    const trimmedId = manualUserId.trim();
    if (trimmedId.length === 0) return;
    setBusyAction("add-user");
    setActionError(null);
    setNotice(null);
    const trimmedName = manualDisplayName.trim();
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
      setManualUserId("");
      setManualDisplayName("");
    } else {
      reportError(gt`Could not authorize Slack user.`, squashAtomCommandFailure(result));
    }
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

  const handleSaveHub = async (input: {
    readonly projectId: ProjectHubSlackHubConfig["projectId"];
    readonly enabled: boolean;
    readonly handle: string | null;
    readonly homeChannelId: string | null;
    readonly mirrorOutboxMode: ProjectHubSlackMirrorOutboxMode;
  }) => {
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

  const statusPillTone = status ? slackStatusPillStyle(status.connectionState, relayOffline) : null;
  const statusLabel = status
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
            {status?.configured && status.transportMode === "socket_mode" ? (
              <StatusPill
                size="compact"
                label={gt`Active`}
                pillClassName="bg-subtle"
                textClassName="text-foreground-secondary"
              />
            ) : null}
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

      <SettingsSection title={gt`Environment admins (all Hubs)`}>
        <View className="gap-3 px-4 py-3.5">
          <Text textRole="caption" className="text-foreground-muted">
            {gt`Only listed Slack users can message Coordinators. Messages from everyone else are ignored.`}
          </Text>

          <NoticeBanner
            tone="warning"
            title={gt`Shell access warning`}
            body={gt`Authorized users can trigger shell commands on this machine. Only add people you trust with access to this host.`}
          />

          {status?.transportMode === "relay" ? (
            <Text textRole="caption" className="text-foreground-muted">
              <T>
                Your Slack account is authorized automatically when you connect. Add additional
                teammates by Slack User ID below.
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
                <T>No Slack operators are authorized yet. Add a Slack user ID below.</T>
              ) : (
                <T>
                  No Slack operators are authorized yet. Generate a link code or add a Slack user ID
                  below.
                </T>
              )}
            </Text>
          )}
        </View>

        <View
          className="gap-2 border-border-subtle px-4 py-3.5"
          style={{ borderTopWidth: StyleSheet.hairlineWidth }}
        >
          <AppTextInput
            testID="slack-operator-userid-input"
            accessibilityLabel={gt`Slack User ID`}
            autoCapitalize="characters"
            autoCorrect={false}
            editable={canManageUsers && Boolean(status?.configured) && busyAction === null}
            value={manualUserId}
            onChangeText={setManualUserId}
            placeholder={gt`Slack User ID (e.g. U0123456789)`}
            className="min-h-10 rounded-xl border-border-subtle bg-card px-3 py-2 font-mono text-sm text-foreground"
            style={{ borderWidth: StyleSheet.hairlineWidth }}
          />
          <AppTextInput
            testID="slack-operator-name-input"
            accessibilityLabel={gt`Operator display name`}
            editable={canManageUsers && Boolean(status?.configured) && busyAction === null}
            value={manualDisplayName}
            onChangeText={setManualDisplayName}
            placeholder={gt`Display name (optional)`}
            className="min-h-10 rounded-xl border-border-subtle bg-card px-3 py-2 text-sm text-foreground"
            style={{ borderWidth: StyleSheet.hairlineWidth }}
          />
          <Button
            label={gt`Add operator`}
            size="compact"
            tone="secondary"
            loading={busyAction === "add-user"}
            disabled={
              !canManageUsers ||
              !status?.configured ||
              manualUserId.trim().length === 0 ||
              busyAction !== null
            }
            onPress={() => void handleAddUser()}
          />
        </View>
      </SettingsSection>

      <SettingsSection title={gt`Slack-enabled Project Hubs`}>
        <View className="px-4 py-3">
          <Text textRole="caption" className="text-foreground-muted">
            {gt`Choose which Project Hubs accept Slack messages. Messages route automatically by project name or slug (for example, project-name: or #project-name), or you can set an optional custom handle or home channel.`}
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
                canEdit={canUpdateHub}
                canManageUsers={canManageUsers}
                saving={busyAction === `hub:${hub.projectId}`}
                busyAction={busyAction}
                borderTop
                onSave={handleSaveHub}
                onAddCollaborator={handleAddHubCollaborator}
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
