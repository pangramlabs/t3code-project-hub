import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export interface SettingsConnectionRowModel {
  readonly id: string;
  readonly icon: "person.crop.circle" | "desktopcomputer" | "person.2" | "bell.badge";
  readonly label: string;
  readonly value?: string;
  readonly valuePosition?: "trailing";
  readonly disabled?: boolean;
  readonly target?: "SettingsEnvironments" | "SettingsAccess" | "SettingsNotifications";
  readonly onPress?: () => void;
}

export interface BuildSettingsConnectionRowsInput {
  readonly cloudConfigured: boolean;
  readonly environmentCount: number;
  readonly labels: {
    readonly account?: string;
    readonly environments: string;
    readonly access?: string;
    readonly notifications: string;
  };
  readonly account?: {
    readonly value: string;
    readonly disabled: boolean;
    readonly onPress: () => void;
  };
}

export function buildSettingsConnectionRows(
  input: BuildSettingsConnectionRowsInput,
): ReadonlyArray<SettingsConnectionRowModel> {
  const rows: Array<SettingsConnectionRowModel> = [];
  if (input.cloudConfigured && input.account && input.labels.account) {
    rows.push({
      id: "account",
      icon: "person.crop.circle",
      label: input.labels.account,
      value: input.account.value,
      disabled: input.account.disabled,
      onPress: input.account.onPress,
    });
  }
  rows.push({
    id: "SettingsEnvironments",
    icon: "desktopcomputer",
    label: input.labels.environments,
    value: `${input.environmentCount}`,
    valuePosition: "trailing",
    target: "SettingsEnvironments",
  });
  if (input.labels.access) {
    rows.push({
      id: "SettingsAccess",
      icon: "person.2",
      label: input.labels.access,
      disabled: input.environmentCount === 0,
      target: "SettingsAccess",
    });
  }
  rows.push({
    id: "SettingsNotifications",
    icon: "bell.badge",
    label: input.labels.notifications,
    target: "SettingsNotifications",
  });
  return rows;
}

export function resolveAgentAwarenessPlatformPresentation(
  platform: string,
  resolve: MessageResolver = mSource,
): {
  readonly supported: boolean;
  readonly subtitle: string | undefined;
} {
  return platform === "ios" || platform === "android"
    ? { supported: true, subtitle: undefined }
    : { supported: false, subtitle: resolve(msg("Unavailable on this platform")) };
}
