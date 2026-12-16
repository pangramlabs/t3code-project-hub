import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  deriveSlackHandleFromProjectTitle,
  type EnvironmentId,
  type ProjectHubSlackConnectionState,
  type ProjectHubSlackCreatedLinkCode,
  type ProjectHubSlackHubConfig,
  type ProjectHubSlackMirrorOutboxMode,
  type ProjectHubSlackReauthReason,
  type ProjectHubSlackStatus,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react";
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  ExternalLinkIcon,
  KeyRoundIcon,
  Link2Icon,
  RefreshCwIcon,
  ShieldAlertIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useState } from "react";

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

function HubSlackConfigRow({
  hub,
  hasTagCollision,
  hasWorkspace,
  canEdit,
  canManageUsers,
  saving,
  busyAction,
  onSave,
  onAddCollaborator,
  onRemoveCollaborator,
}: {
  readonly hub: ProjectHubSlackHubConfig;
  readonly hasTagCollision: boolean;
  readonly hasWorkspace: boolean;
  readonly canEdit: boolean;
  readonly canManageUsers: boolean;
  readonly saving: boolean;
  readonly busyAction: string | null;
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
  const gt = useGT();
  const m = useMessages();
  const [syncedSignature, setSyncedSignature] = useState(
    `${hub.enabled}:${hub.handle ?? ""}:${hub.homeChannelId ?? ""}:${hub.mirrorOutboxMode}`,
  );
  const [enabled, setEnabled] = useState(hub.enabled);
  const [handle, setHandle] = useState(hub.handle ?? "");
  const [homeChannelId, setHomeChannelId] = useState(hub.homeChannelId ?? "");
  const [mirrorOutboxMode, setMirrorOutboxMode] = useState<ProjectHubSlackMirrorOutboxMode>(
    hub.mirrorOutboxMode,
  );
  const [collaboratorUserId, setCollaboratorUserId] = useState("");
  const [collaboratorDisplayName, setCollaboratorDisplayName] = useState("");

  const incomingSignature = `${hub.enabled}:${hub.handle ?? ""}:${hub.homeChannelId ?? ""}:${hub.mirrorOutboxMode}`;
  if (syncedSignature !== incomingSignature) {
    setSyncedSignature(incomingSignature);
    setEnabled(hub.enabled);
    setHandle(hub.handle ?? "");
    setHomeChannelId(hub.homeChannelId ?? "");
    setMirrorOutboxMode(hub.mirrorOutboxMode);
  }

  const normalizedHandle = handle.trim().toLowerCase() || null;
  const normalizedHomeChannelId = homeChannelId.trim().toUpperCase() || null;
  const derivedSlug = deriveSlackHandleFromProjectTitle(hub.projectTitle);
  const savedEffectiveTag = hub.handle ?? derivedSlug;
  const activeTag = normalizedHandle ?? derivedSlug;
  const isDirty =
    enabled !== hub.enabled ||
    normalizedHandle !== (hub.handle ?? null) ||
    normalizedHomeChannelId !== (hub.homeChannelId ?? null) ||
    mirrorOutboxMode !== hub.mirrorOutboxMode;

  return (
    <div className="flex flex-col gap-3 px-3 py-3 sm:px-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{hub.projectTitle}</span>
          {activeTag !== null ? (
            <Badge variant="outline" size="sm">
              <code className="font-mono">{`${activeTag}:`}</code>
            </Badge>
          ) : null}
          {!hub.hubEnabled ? (
            <Badge variant="secondary" size="sm">
              <T>Hub disabled</T>
            </Badge>
          ) : null}
          {hasTagCollision && activeTag === savedEffectiveTag ? (
            <Badge variant="warning" size="sm">
              <T>Name collision: set a custom handle</T>
            </Badge>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground">
            <T>Enable Slack</T>
          </span>
          <Switch
            checked={enabled}
            disabled={!canEdit || saving}
            aria-label={gt`Enable Slack for ${{ project: hub.projectTitle }}`}
            onCheckedChange={(checked) => setEnabled(Boolean(checked))}
          />
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
        <div className="flex flex-col gap-1">
          <label className="text-xs text-muted-foreground">
            <T>Custom handle (optional)</T>
          </label>
          <Input
            size="sm"
            value={handle}
            disabled={!canEdit || saving}
            placeholder={derivedSlug ? gt`Default: ${{ slug: derivedSlug }}` : gt`e.g. t3code`}
            aria-label={gt`Slack handle for ${{ project: hub.projectTitle }}`}
            onChange={(event) => setHandle(event.currentTarget.value)}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label className="text-xs text-muted-foreground">
            <T>Home channel ID (optional)</T>
          </label>
          <Input
            size="sm"
            value={homeChannelId}
            disabled={!canEdit || saving}
            placeholder="C0123456789"
            aria-label={gt`Home channel ID for ${{ project: hub.projectTitle }}`}
            onChange={(event) => setHomeChannelId(event.currentTarget.value)}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label className="text-xs text-muted-foreground">
            <T>Outbox mirroring</T>
          </label>
          <Select
            value={mirrorOutboxMode}
            disabled={!canEdit || saving}
            onValueChange={(value) => {
              if (value === "off" || value === "correlated_only" || value === "attention") {
                setMirrorOutboxMode(value);
              }
            }}
          >
            <SelectTrigger
              size="sm"
              aria-label={gt`Outbox mirroring for ${{ project: hub.projectTitle }}`}
            >
              <SelectValue>{m(MIRROR_OUTBOX_MODE_LABELS[mirrorOutboxMode])}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value="off">{m(MIRROR_OUTBOX_MODE_LABELS.off)}</SelectItem>
              <SelectItem value="correlated_only">
                {m(MIRROR_OUTBOX_MODE_LABELS.correlated_only)}
              </SelectItem>
              <SelectItem value="attention">{m(MIRROR_OUTBOX_MODE_LABELS.attention)}</SelectItem>
            </SelectPopup>
          </Select>
        </div>
        <Button
          size="sm"
          variant={isDirty ? "default" : "outline"}
          disabled={!canEdit || saving || busyAction !== null || !isDirty}
          onClick={() =>
            void onSave({
              projectId: hub.projectId,
              enabled,
              handle: normalizedHandle,
              homeChannelId: normalizedHomeChannelId,
              mirrorOutboxMode,
            })
          }
        >
          <T>Save</T>
        </Button>
      </div>

      {hasWorkspace && hub.users === undefined && hub.enabled ? (
        <div
          data-slack-hub-collaborators={hub.projectId}
          className="flex flex-col gap-1 border-t border-border/70 pt-3"
        >
          <span className="text-xs font-medium text-foreground">
            <T>Project collaborators (chat only)</T>
          </span>
          <p className="text-xs text-muted-foreground">
            <T>Update this environment to manage project collaborators.</T>
          </p>
        </div>
      ) : null}

      {hasWorkspace && hub.users !== undefined && (hub.enabled || hub.users.length > 0) ? (
        <div
          data-slack-hub-collaborators={hub.projectId}
          className="flex flex-col gap-2 border-t border-border/70 pt-3"
        >
          <div className="flex flex-col gap-0.5">
            <span className="text-xs font-medium text-foreground">
              <T>Project collaborators (chat only)</T>
            </span>
            <p className="text-xs text-muted-foreground">
              <T>
                In 1-click mode, collaborators can chat inside Slack threads you start for this Hub
                (and anywhere in self-hosted Socket Mode).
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
                  <div className="flex min-w-0 flex-wrap items-baseline gap-2">
                    <span className="truncate font-medium text-foreground">
                      {user.displayName || user.userId}
                    </span>
                    <span className="font-mono text-xs text-muted-foreground">{user.userId}</span>
                  </div>
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={!canManageUsers || busyAction !== null}
                    aria-label={gt`Remove collaborator ${{ userId: user.userId }} from ${{ project: hub.projectTitle }}`}
                    onClick={() => void onRemoveCollaborator(hub.projectId, user.userId)}
                  >
                    <Trash2Icon className="size-3.5" />
                  </Button>
                </div>
              ))}
            </div>
          ) : null}

          {hub.enabled ? (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
              <Input
                size="sm"
                value={collaboratorUserId}
                disabled={!canManageUsers || busyAction !== null}
                placeholder={gt`Slack User ID (e.g. U0123456789)`}
                aria-label={gt`Collaborator Slack User ID for ${{ project: hub.projectTitle }}`}
                onChange={(event) => setCollaboratorUserId(event.currentTarget.value)}
              />
              <Input
                size="sm"
                value={collaboratorDisplayName}
                disabled={!canManageUsers || busyAction !== null}
                placeholder={gt`Name (optional)`}
                aria-label={gt`Collaborator name for ${{ project: hub.projectTitle }}`}
                onChange={(event) => setCollaboratorDisplayName(event.currentTarget.value)}
              />
              <Button
                size="sm"
                variant="outline"
                disabled={
                  !canManageUsers || collaboratorUserId.trim().length === 0 || busyAction !== null
                }
                onClick={async () => {
                  const ok = await onAddCollaborator({
                    projectId: hub.projectId,
                    userId: collaboratorUserId.trim(),
                    displayName: collaboratorDisplayName.trim(),
                  });
                  if (ok) {
                    setCollaboratorUserId("");
                    setCollaboratorDisplayName("");
                  }
                }}
              >
                <T>Add</T>
              </Button>
            </div>
          ) : null}
        </div>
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

  const [showManifestYaml, setShowManifestYaml] = useState(false);
  const [appTokenInput, setAppTokenInput] = useState("");
  const [botTokenInput, setBotTokenInput] = useState("");
  const [manualUserId, setManualUserId] = useState("");
  const [manualDisplayName, setManualDisplayName] = useState("");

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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clear displayed one-time link code when its server expiry passes
  useEffect(() => {
    if (createdLinkCode === null) return;
    const expiresAtMs = Date.parse(createdLinkCode.expiresAt);
    const delayMs = Number.isFinite(expiresAtMs) ? Math.max(0, expiresAtMs - Date.now()) : 0;
    const timer = window.setTimeout(() => {
      setCreatedLinkCode(null);
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [createdLinkCode]);

  const isRelayConnecting =
    status?.transportMode === "relay" && status.connectionState === "connecting";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls server status and refreshes on tab focus while an external Slack OAuth browser flow is in flight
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
    };
    const timer = window.setInterval(() => {
      void poll();
    }, 2_500);
    const onFocus = () => {
      void poll();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [canRead, environmentId, isRelayConnecting, runGetStatus]);

  const openExternalAuthorizeUrl = async (url: string) => {
    try {
      await ensureLocalApi().shell.openExternal(url);
    } catch (error) {
      reportError(gt`Could not open Slack authorization page`, error);
    }
  };

  const handleStartOAuth = async () => {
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

  const handleAddUser = async () => {
    const trimmedId = manualUserId.trim();
    if (trimmedId.length === 0) return;
    setBusyAction("add-user");
    setActionError(null);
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
      reportError(gt`Could not authorize Slack user`, squashAtomCommandFailure(result));
    }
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

  const handleSaveHub = async (input: {
    readonly projectId: ProjectHubSlackHubConfig["projectId"];
    readonly enabled: boolean;
    readonly handle: string | null;
    readonly homeChannelId: string | null;
    readonly mirrorOutboxMode: ProjectHubSlackMirrorOutboxMode;
  }) => {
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
    } else {
      reportError(gt`Could not save Hub settings`, squashAtomCommandFailure(result));
    }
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
            {status?.configured && status.transportMode === "socket_mode" ? (
              <Badge variant="outline" size="sm">
                <T>Active</T>
              </Badge>
            ) : null}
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

      <SettingsSection {...searchableSetting("project-hub-slack-operators")}>
        <div className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          {gt`Only listed Slack users can message Coordinators. Messages from everyone else are ignored.`}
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
              Your Slack account is authorized automatically when you connect. Add additional
              teammates by Slack User ID below.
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
                <T>No Slack operators are authorized yet. Add a Slack user ID below.</T>
              ) : (
                <T>
                  No Slack operators are authorized yet. Generate a link code or add a Slack user ID
                  below.
                </T>
              )}
            </p>
          </div>
        )}

        <div className="grid grid-cols-1 gap-2 px-3 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:px-4">
          <Input
            size="sm"
            value={manualUserId}
            disabled={!canManageUsers || !status?.configured || busyAction !== null}
            placeholder={gt`Slack User ID (e.g. U0123456789)`}
            aria-label={gt`Slack User ID`}
            onChange={(event) => setManualUserId(event.currentTarget.value)}
          />
          <Input
            size="sm"
            value={manualDisplayName}
            disabled={!canManageUsers || !status?.configured || busyAction !== null}
            placeholder={gt`Display name (optional)`}
            aria-label={gt`Operator display name`}
            onChange={(event) => setManualDisplayName(event.currentTarget.value)}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={
              !canManageUsers ||
              !status?.configured ||
              manualUserId.trim().length === 0 ||
              busyAction !== null
            }
            onClick={() => void handleAddUser()}
          >
            <T>Add operator</T>
          </Button>
        </div>
      </SettingsSection>

      <SettingsSection {...searchableSetting("project-hub-slack-hubs")}>
        <div className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          {gt`Choose which Project Hubs accept Slack messages. Messages route automatically by project name or slug (for example, project-name: or #project-name), or you can set an optional custom handle or home channel.`}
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
                canEdit={canUpdateHub}
                canManageUsers={canManageUsers}
                saving={busyAction === `hub:${hub.projectId}`}
                busyAction={busyAction}
                onSave={handleSaveHub}
                onAddCollaborator={handleAddHubCollaborator}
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
  embedded = false,
}: { readonly embedded?: boolean } = {}) {
  const { environment } = useSettingsScope();
  if (!environment) {
    const notice = (
      <p className="text-sm text-muted-foreground">
        <T>Connect an environment to configure Project Hub Slack settings.</T>
      </p>
    );
    return embedded ? notice : <SettingsPageContainer>{notice}</SettingsPageContainer>;
  }
  return (
    <ProjectHubSlackEnvironmentPanel
      environmentId={environment.environmentId}
      embedded={embedded}
    />
  );
}
