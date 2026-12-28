import {
  deriveSlackHandleFromProjectTitle,
  type ProjectHubSlackAccessPolicyMode,
  type ProjectHubSlackConnectionState,
  type ProjectHubSlackCreatedLinkCode,
  type ProjectHubSlackHubConfig,
  type ProjectHubSlackHubUserRole,
  type ProjectHubSlackMirrorOutboxMode,
  type ProjectHubSlackReauthReason,
  type ProjectHubSlackStatus,
} from "@t3tools/contracts/projectHub";
import { msg, type Msg } from "gt-react-native";

export const SLACK_CONNECTION_STATE_LABELS: Readonly<
  Record<ProjectHubSlackConnectionState, string | Msg>
> = {
  connected: msg("Connected"),
  connecting: msg("Connecting"),
  disconnected: msg("Disconnected"),
  reauth_required: msg("Reconnect"),
  error: msg("Error"),
  paused_copied_state: msg("Paused (copied state)"),
  policy_disabled: msg("Disabled by policy"),
};

export const SLACK_MIRROR_OUTBOX_MODE_LABELS: Readonly<
  Record<ProjectHubSlackMirrorOutboxMode, string | Msg>
> = {
  off: msg("Off"),
  correlated_only: msg("Replies only"),
  attention: msg("Replies + home alerts"),
};

export const SLACK_ACCESS_POLICY_MODE_LABELS: Readonly<
  Record<ProjectHubSlackAccessPolicyMode, string | Msg>
> = {
  owner_only: msg("Only me"),
  selected: msg("Selected people & groups"),
  shared_channel: msg("Anyone in home channel"),
  workspace_members: msg("Anyone in workspace"),
};

export const SLACK_HUB_USER_ROLE_LABELS: Readonly<
  Record<ProjectHubSlackHubUserRole, string | Msg>
> = {
  chat: msg("Chat"),
  operator: msg("Operator"),
};

export const SLACK_MIRROR_OUTBOX_MODES: readonly ProjectHubSlackMirrorOutboxMode[] = [
  "off",
  "correlated_only",
  "attention",
];

export type PrimarySlackCardView =
  | { readonly kind: "loading" }
  | { readonly kind: "relay_connecting" }
  | { readonly kind: "relay_connected"; readonly tunnelReachable: boolean }
  | { readonly kind: "relay_reauth_required"; readonly reason: ProjectHubSlackReauthReason | null }
  | { readonly kind: "relay_ready"; readonly switchingFromSocketMode: boolean }
  | { readonly kind: "relay_unavailable" };

export function derivePrimarySlackCardView(
  status: ProjectHubSlackStatus | null,
): PrimarySlackCardView {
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

export function isSlackRelayOffline(status: ProjectHubSlackStatus | null): boolean {
  return (
    status !== null &&
    status.transportMode === "relay" &&
    status.connectionState === "connected" &&
    !status.tunnelReachable
  );
}

export function slackStatusPillStyle(
  state: ProjectHubSlackConnectionState,
  relayOffline: boolean,
): { readonly pillClassName: string; readonly textClassName: string } {
  if (relayOffline) {
    return { pillClassName: "bg-warning", textClassName: "text-warning-foreground" };
  }
  switch (state) {
    case "connected":
      return {
        pillClassName: "bg-adaptive-emerald-500-a12-a16",
        textClassName: "text-adaptive-emerald-700-300",
      };
    case "connecting":
      return { pillClassName: "bg-update", textClassName: "text-update-foreground" };
    case "paused_copied_state":
    case "policy_disabled":
    case "reauth_required":
      return { pillClassName: "bg-warning", textClassName: "text-warning-foreground" };
    case "error":
      return { pillClassName: "bg-danger", textClassName: "text-danger-foreground" };
    case "disconnected":
      return { pillClassName: "bg-subtle", textClassName: "text-foreground-secondary" };
  }
}

export function reconcileCreatedLinkCode(
  previous: ProjectHubSlackCreatedLinkCode | null,
  nextStatus: ProjectHubSlackStatus,
  nowMs: number = Date.now(),
): ProjectHubSlackCreatedLinkCode | null {
  if (
    previous === null ||
    !nextStatus.enabled ||
    nextStatus.connectionState === "disconnected" ||
    nextStatus.pendingLinkCode === null
  ) {
    return null;
  }
  if (previous.expiresAt !== nextStatus.pendingLinkCode.expiresAt) return null;
  const expiresAtMs = Date.parse(previous.expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) return null;
  return {
    ...previous,
    remainingAttempts: nextStatus.pendingLinkCode.remainingAttempts,
  };
}

export function computeEffectiveSlackTagCounts(
  hubs: ReadonlyArray<ProjectHubSlackHubConfig>,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const hub of hubs) {
    if (!hub.hubEnabled || !hub.enabled) continue;
    const effectiveTag = hub.handle ?? deriveSlackHandleFromProjectTitle(hub.projectTitle);
    if (effectiveTag !== null) {
      counts.set(effectiveTag, (counts.get(effectiveTag) ?? 0) + 1);
    }
  }
  return counts;
}

export function normalizeSlackHandleInput(value: string): string | null {
  return value.trim().toLowerCase() || null;
}

export function normalizeSlackChannelIdInput(value: string): string | null {
  return value.trim().toUpperCase() || null;
}
