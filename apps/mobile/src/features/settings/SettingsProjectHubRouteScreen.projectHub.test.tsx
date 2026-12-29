import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ProjectHubRequestError,
  type ProjectHubPrStacksConfig,
  type ProjectHubSlackCreatedLinkCode,
  type ProjectHubSlackStatus,
} from "@t3tools/contracts/projectHub";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-devbox");
const PROJECT_ID = ProjectId.make("proj-hub-1");

const mocks = vi.hoisted(() => ({
  targets: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly serverConfig: {
      readonly environment: {
        readonly environmentId: EnvironmentId;
        readonly label: string;
        readonly platform: { readonly os: "linux"; readonly arch: "x64" };
        readonly capabilities: {
          readonly repositoryIdentity?: boolean;
          readonly projectHub?: boolean;
          readonly projectHubPrStacksConfigV1?: boolean;
        };
      };
      readonly providers: ReadonlyArray<unknown>;
    };
  }>,
  permissions: {
    prStacksRead: true,
    prStacksWrite: true,
    slackRead: true,
    slackStartOAuth: true,
    slackConnect: true,
    slackDisconnect: true,
    slackCreateLinkCode: true,
    slackUpdateUsers: true,
    slackUpdateHub: true,
  },
  prStacksConfig: {
    modelSelection: null,
    groupingInstructions: null,
    maxPrAgeDays: null,
    updatedAt: null,
  } as ProjectHubPrStacksConfig,
  slackStatus: null as ProjectHubSlackStatus | null,
  slackDirectory: {
    users: [] as Array<{
      readonly userId: string;
      readonly displayName: string;
      readonly realName: string;
      readonly handle: string;
      readonly avatarUrl: string | null;
      readonly isGuest: boolean;
    }>,
    userGroups: [] as Array<{
      readonly id: string;
      readonly handle: string;
      readonly name: string;
      readonly userCount: number;
    }>,
    channels: [] as Array<{
      readonly id: string;
      readonly name: string;
      readonly isPrivate: boolean;
    }>,
    fetchedAt: "2026-12-22T20:00:00.000Z",
  },
  nextCreateUserGroupError: null as {
    readonly field: string;
    readonly message: string;
  } | null,
  nextCreateUserGroupWarning: null as string | null,
  startOAuthAuthorizeUrl: "https://relay.example.test/slack/oauth/start?state=abc",
  createdLinkCode: {
    code: "ABCD1234",
    expiresAt: "2099-01-01T00:00:00.000Z",
    remainingAttempts: 5,
  } as ProjectHubSlackCreatedLinkCode,
  commandCalls: [] as Array<{ readonly name: string; readonly input: unknown }>,
  appStateListeners: new Set<(state: string) => void>(),
  tryOpenExternalUrl: vi.fn<(url: string, target?: string) => Promise<boolean>>(),
  tryCopyTextWithHaptic: vi.fn<(value: string, options?: unknown) => Promise<boolean>>(),
  confirmRequests: [] as Array<{
    readonly title: string;
    readonly message?: string;
    readonly confirmText: string;
    readonly destructive?: boolean;
    readonly onConfirm: () => void;
  }>,
  openSettings: vi.fn(),
  sheetOpenProps: [] as Array<{ readonly open: boolean; readonly hosts: ReadonlyArray<unknown> }>,
}));

function makeSlackStatus(overrides: Partial<ProjectHubSlackStatus> = {}): ProjectHubSlackStatus {
  return {
    configured: false,
    enabled: false,
    transportMode: "socket_mode",
    relayAvailable: true,
    tunnelReachable: true,
    connectionState: "disconnected",
    copiedStateBlocked: false,
    policyDeniedBy: null,
    teamId: null,
    teamName: null,
    appId: null,
    botUserId: null,
    installedByUserId: null,
    reauthReason: null,
    appTokenLast4: null,
    botTokenLast4: null,
    numConnections: 0,
    multiConnectionWarning: false,
    lastError: null,
    lastConnectedAt: null,
    users: [],
    hubs: [],
    pendingLinkCode: null,
    manifestYaml: "display_information:\n  name: B3 Project Hub\n",
    createAppUrl: "https://api.slack.com/apps?new_app=1",
    ...overrides,
  };
}

function makeTarget(overrides?: {
  readonly projectHub?: boolean;
  readonly projectHubPrStacksConfigV1?: boolean;
  readonly label?: string;
}) {
  return {
    environmentId: ENV_ID,
    label: overrides?.label ?? "Devbox",
    serverConfig: {
      environment: {
        environmentId: ENV_ID,
        label: overrides?.label ?? "Devbox",
        platform: { os: "linux" as const, arch: "x64" as const },
        capabilities: {
          repositoryIdentity: true,
          ...(overrides?.projectHub !== undefined ? { projectHub: overrides.projectHub } : {}),
          ...(overrides?.projectHubPrStacksConfigV1 !== undefined
            ? { projectHubPrStacksConfigV1: overrides.projectHubPrStacksConfigV1 }
            : {}),
        },
      },
      providers: [
        {
          driver: "codex",
          instanceId: ProviderInstanceId.make("codex"),
          displayName: "Codex",
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-12-16T00:00:00.000Z",
          slashCommands: [],
          skills: [],
          models: [{ slug: "gpt-6-luna", name: "GPT-6 Luna", isCustom: false, capabilities: null }],
        },
      ],
    },
  };
}

/* oxlint-disable t3code/no-mock-soup-in-tests -- React Native jsdom tests stub Flow-typed RN/Expo native modules unavailable in Node. */
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  StyleSheet: { hairlineWidth: 1 },
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      mocks.appStateListeners.add(listener);
      return {
        remove: () => {
          mocks.appStateListeners.delete(listener);
        },
      };
    },
  },
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
    disabled,
    testID,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
    disabled?: boolean;
    testID?: string;
  }) => (
    <button
      type="button"
      data-testid={testID}
      aria-label={accessibilityLabel}
      disabled={disabled}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 0, top: 0, left: 0, right: 0 }),
}));

vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: vi.fn(), dispatch: vi.fn() }),
}));

vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: () => <span data-testid="env-symbol" />,
}));

vi.mock("../../components/StatusPill", () => ({
  StatusPill: ({ label }: { label: string }) => <span data-testid="status-pill">{label}</span>,
}));

vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <i data-symbol={name} />,
}));

vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <span data-testid={testID}>{children}</span>
  ),
  AppTextInput: ({
    testID,
    accessibilityLabel,
    value,
    onChangeText,
    editable,
    secureTextEntry,
    placeholder,
  }: {
    testID?: string;
    accessibilityLabel?: string;
    value?: string;
    onChangeText?: (text: string) => void;
    editable?: boolean;
    secureTextEntry?: boolean;
    placeholder?: string;
  }) => (
    <input
      data-testid={testID}
      aria-label={accessibilityLabel}
      type={secureTextEntry ? "password" : "text"}
      placeholder={placeholder}
      value={value ?? ""}
      disabled={editable === false}
      onChange={(event) => onChangeText?.(event.currentTarget.value)}
    />
  ),
}));

vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    accessibilityLabel,
    disabled,
    onPress,
  }: {
    label: string;
    accessibilityLabel?: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button
      type="button"
      aria-label={accessibilityLabel ?? label}
      disabled={disabled}
      onClick={onPress}
    >
      {label}
    </button>
  ),
}));

vi.mock("../../components/ui/Chip", () => ({
  Chip: ({
    label,
    accessibilityLabel,
    selected,
    disabled,
    onPress,
  }: {
    label: string;
    accessibilityLabel?: string;
    selected?: boolean;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button
      type="button"
      aria-label={accessibilityLabel ?? label}
      aria-pressed={selected}
      disabled={disabled}
      onClick={onPress}
    >
      {label}
    </button>
  ),
}));

vi.mock("../../components/ui/Dialog", () => ({
  confirm: (request: {
    readonly title: string;
    readonly message?: string;
    readonly confirmText: string;
    readonly destructive?: boolean;
    readonly onConfirm: () => void;
  }) => {
    mocks.confirmRequests.push(request);
  },
}));

vi.mock("../../components/ui/EmptyState", () => ({
  EmptyState: ({ title, detail }: { title: string; detail: string }) => (
    <div data-testid="empty-state">
      <span>{title}</span>
      <span>{detail}</span>
    </div>
  ),
}));

vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));

vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("../../components/ui/ThemedSwitch", () => ({
  ThemedSwitch: ({
    accessibilityLabel,
    value,
    disabled,
    onValueChange,
  }: {
    accessibilityLabel?: string;
    value: boolean;
    disabled?: boolean;
    onValueChange: (next: boolean) => void;
  }) => (
    <input
      type="checkbox"
      aria-label={accessibilityLabel}
      checked={value}
      disabled={disabled}
      onChange={(event) => onValueChange(event.currentTarget.checked)}
    />
  ),
}));

vi.mock("../../components/projectHub/HubPrStacksSettingsSheet", () => ({
  HubPrStacksSettingsSheet: ({
    open,
    hosts,
    onClose,
  }: {
    open: boolean;
    hosts: ReadonlyArray<unknown>;
    onClose: () => void;
  }) => {
    mocks.sheetOpenProps.push({ open, hosts });
    if (!open) return null;
    return (
      <div data-testid="pr-stacks-settings-sheet">
        <button type="button" onClick={onClose}>
          Close PR Stacks sheet
        </button>
      </div>
    );
  },
}));

vi.mock("../../lib/copyTextWithHaptic", () => ({
  tryCopyTextWithHaptic: (value: string, options?: unknown) =>
    mocks.tryCopyTextWithHaptic(value, options),
}));

vi.mock("../../lib/openExternalUrl", () => ({
  tryOpenExternalUrl: (url: string, target?: string) => mocks.tryOpenExternalUrl(url, target),
}));

vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => ({
    title: "Filter",
    icon: "line.3.horizontal.decrease",
    items: [],
  }),
}));

vi.mock("./components/SettingsScreen", () => ({
  SettingsScreen: ({ title, children }: { title: string; children?: ReactNode }) => (
    <div data-testid="settings-screen" data-title={title}>
      {children}
    </div>
  ),
}));

vi.mock("./components/SettingsSection", () => ({
  SettingsSection: ({
    title,
    trailing,
    footer,
    children,
  }: {
    title?: string;
    trailing?: ReactNode;
    footer?: string;
    children?: ReactNode;
  }) => (
    <section data-section={title}>
      {title ? <h2>{title}</h2> : null}
      {trailing}
      {children}
      {footer ? <p>{footer}</p> : null}
    </section>
  ),
}));

vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    availableTargets: mocks.targets,
    selectedTargets: mocks.targets,
    selectedProjectKey: null,
    projectGroups: [],
  }),
}));

vi.mock("./settings-navigation", () => ({
  openSettings: (...args: unknown[]) => mocks.openSettings(...args),
}));

vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: (environmentId: EnvironmentId) =>
    mocks.targets.find((target) => target.environmentId === environmentId)?.serverConfig ?? null,
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    settingsValueAtom: () =>
      Atom.make(() => ({
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6-luna",
        },
      })),
    projectHubPrStacksConfigGet: {
      __cmd: "prStacksGet",
      permissionAtom: () => Atom.make(() => mocks.permissions.prStacksRead),
    },
    projectHubPrStacksConfigUpdate: {
      __cmd: "prStacksUpdate",
      permissionAtom: () => Atom.make(() => mocks.permissions.prStacksWrite),
    },
    projectHubSlackGetStatus: {
      __cmd: "slackGetStatus",
      permissionAtom: () => Atom.make(() => mocks.permissions.slackRead),
    },
    projectHubSlackListDirectory: {
      __cmd: "slackListDirectory",
      permissionAtom: () => Atom.make(() => mocks.permissions.slackUpdateUsers),
    },
    projectHubSlackStartOAuth: {
      __cmd: "slackStartOAuth",
      permissionAtom: () => Atom.make(() => mocks.permissions.slackStartOAuth),
    },
    projectHubSlackConnect: {
      __cmd: "slackConnect",
      permissionAtom: () => Atom.make(() => mocks.permissions.slackConnect),
    },
    projectHubSlackDisconnect: {
      __cmd: "slackDisconnect",
      permissionAtom: () => Atom.make(() => mocks.permissions.slackDisconnect),
    },
    projectHubSlackCreateLinkCode: {
      __cmd: "slackCreateLinkCode",
      permissionAtom: () => Atom.make(() => mocks.permissions.slackCreateLinkCode),
    },
    projectHubSlackUpdateUsers: {
      __cmd: "slackUpdateUsers",
      permissionAtom: () => Atom.make(() => mocks.permissions.slackUpdateUsers),
    },
    projectHubSlackUpdateHub: {
      __cmd: "slackUpdateHub",
      permissionAtom: () => Atom.make(() => mocks.permissions.slackUpdateHub),
    },
    projectHubSlackCreateUserGroup: {
      __cmd: "slackCreateUserGroup",
      permissionAtom: () => Atom.make(() => mocks.permissions.slackUpdateHub),
    },
  },
}));

const commandRunners = new Map<
  string,
  (payload: { readonly input: unknown }) => Promise<unknown>
>();

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { readonly __cmd?: string }) => {
    const name = command.__cmd ?? "unknown";
    const existing = commandRunners.get(name);
    if (existing) return existing;
    const runner = async (payload: { readonly input: unknown }) => {
      mocks.commandCalls.push({ name, input: payload.input });
      switch (name) {
        case "prStacksGet":
          return AsyncResult.success(mocks.prStacksConfig);
        case "slackGetStatus":
          return AsyncResult.success(mocks.slackStatus ?? makeSlackStatus());
        case "slackListDirectory":
          return AsyncResult.success(mocks.slackDirectory);
        case "slackStartOAuth": {
          const next = makeSlackStatus({
            ...mocks.slackStatus,
            transportMode: "relay",
            connectionState: "connecting",
          });
          mocks.slackStatus = next;
          return AsyncResult.success({
            authorizeUrl: mocks.startOAuthAuthorizeUrl,
            expiresAt: "2099-01-01T00:00:00.000Z",
            status: next,
          });
        }
        case "slackCreateUserGroup": {
          if (mocks.nextCreateUserGroupError !== null) {
            const err = mocks.nextCreateUserGroupError;
            mocks.nextCreateUserGroupError = null;
            return AsyncResult.failure(
              Cause.fail(
                new ProjectHubRequestError({
                  code: "invalid_request",
                  field: err.field,
                  message: err.message,
                }),
              ),
            );
          }
          const input = payload.input as {
            readonly projectId: ProjectId;
            readonly name: string;
            readonly handle: string;
          };
          const created = {
            id: "S09MOBILE1",
            handle: input.handle,
            name: input.name,
            userCount: 0,
          };
          const next = makeSlackStatus({
            ...mocks.slackStatus,
            hubs: (mocks.slackStatus?.hubs ?? []).map((hub) =>
              hub.projectId === input.projectId
                ? { ...hub, enabled: true, aliasSubteamId: created.id }
                : hub,
            ),
          });
          mocks.slackStatus = next;
          const routingSyncWarning = mocks.nextCreateUserGroupWarning;
          mocks.nextCreateUserGroupWarning = null;
          return AsyncResult.success({
            userGroup: created,
            status: next,
            ...(routingSyncWarning !== null ? { routingSyncWarning } : {}),
          });
        }
        case "slackConnect": {
          const next = makeSlackStatus({
            ...mocks.slackStatus,
            configured: true,
            enabled: true,
            transportMode: "socket_mode",
            connectionState: "connected",
            teamId: "T123",
            teamName: "Pangram",
            botUserId: "B123",
            appTokenLast4: "9876",
            botTokenLast4: "5432",
          });
          mocks.slackStatus = next;
          return AsyncResult.success(next);
        }
        case "slackDisconnect": {
          const input = payload.input as { readonly clearTokens?: boolean };
          const next = makeSlackStatus({
            ...mocks.slackStatus,
            configured: input.clearTokens ? false : Boolean(mocks.slackStatus?.configured),
            enabled: false,
            connectionState: "disconnected",
            appTokenLast4: input.clearTokens ? null : (mocks.slackStatus?.appTokenLast4 ?? null),
            botTokenLast4: input.clearTokens ? null : (mocks.slackStatus?.botTokenLast4 ?? null),
          });
          mocks.slackStatus = next;
          return AsyncResult.success(next);
        }
        case "slackCreateLinkCode": {
          const next = makeSlackStatus({
            ...mocks.slackStatus,
            pendingLinkCode: {
              expiresAt: mocks.createdLinkCode.expiresAt,
              remainingAttempts: mocks.createdLinkCode.remainingAttempts,
            },
          });
          mocks.slackStatus = next;
          return AsyncResult.success({
            status: next,
            linkCode: mocks.createdLinkCode,
          });
        }
        case "slackUpdateUsers": {
          const input = payload.input as {
            readonly action: "add" | "remove" | "add_hub_collaborator" | "remove_hub_collaborator";
            readonly userId: string;
            readonly displayName?: string;
            readonly projectId?: ProjectId;
          };
          const current = mocks.slackStatus ?? makeSlackStatus();
          let nextUsers = [...current.users];
          let nextHubs = [...current.hubs];
          if (input.action === "add") {
            nextUsers.push({
              userId: input.userId,
              displayName: input.displayName ?? "",
              addedBy: "manual",
              addedAt: "2026-12-16T00:00:00.000Z",
            });
          } else if (input.action === "remove") {
            nextUsers = nextUsers.filter((user) => user.userId !== input.userId);
          } else if (input.action === "add_hub_collaborator" && input.projectId) {
            nextHubs = nextHubs.map((hub) =>
              hub.projectId === input.projectId
                ? {
                    ...hub,
                    users: [
                      ...(hub.users ?? []),
                      {
                        userId: input.userId,
                        displayName: input.displayName ?? "",
                        role: "chat" as const,
                        addedBy: "manual",
                        addedAt: "2026-12-16T00:00:00.000Z",
                      },
                    ],
                  }
                : hub,
            );
          } else if (input.action === "remove_hub_collaborator" && input.projectId) {
            nextHubs = nextHubs.map((hub) =>
              hub.projectId === input.projectId
                ? {
                    ...hub,
                    users: (hub.users ?? []).filter((user) => user.userId !== input.userId),
                  }
                : hub,
            );
          }
          const next = { ...current, users: nextUsers, hubs: nextHubs };
          mocks.slackStatus = next;
          return AsyncResult.success(next);
        }
        case "slackUpdateHub": {
          const input = payload.input as {
            readonly projectId: ProjectId;
            readonly enabled: boolean;
            readonly handle: string | null;
            readonly homeChannelId: string | null;
            readonly mirrorOutboxMode: "off" | "correlated_only" | "attention";
          };
          const current = mocks.slackStatus ?? makeSlackStatus();
          const next = {
            ...current,
            hubs: current.hubs.map((hub) =>
              hub.projectId === input.projectId
                ? {
                    ...hub,
                    enabled: input.enabled,
                    handle: input.handle,
                    homeChannelId: input.homeChannelId,
                    mirrorOutboxMode: input.mirrorOutboxMode,
                  }
                : hub,
            ),
          };
          mocks.slackStatus = next;
          return AsyncResult.success(next);
        }
        default:
          return AsyncResult.success(undefined);
      }
    };
    commandRunners.set(name, runner);
    return runner;
  },
}));
/* oxlint-enable t3code/no-mock-soup-in-tests */

import { SettingsProjectHubRouteScreen } from "./SettingsProjectHubRouteScreen";

function setInputValue(input: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function renderScreen(options?: {
  readonly targets?: typeof mocks.targets;
  readonly permissions?: Partial<typeof mocks.permissions>;
  readonly prStacksConfig?: ProjectHubPrStacksConfig;
  readonly slackStatus?: ProjectHubSlackStatus;
}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.targets = options?.targets ?? [
    makeTarget({ projectHub: true, projectHubPrStacksConfigV1: true }),
  ];
  mocks.permissions = {
    prStacksRead: true,
    prStacksWrite: true,
    slackRead: true,
    slackStartOAuth: true,
    slackConnect: true,
    slackDisconnect: true,
    slackCreateLinkCode: true,
    slackUpdateUsers: true,
    slackUpdateHub: true,
    ...options?.permissions,
  };
  mocks.prStacksConfig = options?.prStacksConfig ?? {
    modelSelection: null,
    groupingInstructions: "Prefer buckets: mobile, web",
    maxPrAgeDays: 14,
    updatedAt: "2026-12-16T00:00:00.000Z",
  };
  mocks.slackStatus = options?.slackStatus ?? makeSlackStatus();
  mocks.commandCalls = [];
  mocks.confirmRequests = [];
  mocks.sheetOpenProps = [];
  mocks.appStateListeners.clear();
  mocks.tryOpenExternalUrl.mockReset().mockResolvedValue(true);
  mocks.tryCopyTextWithHaptic.mockReset().mockResolvedValue(true);
  mocks.openSettings.mockReset();

  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  const root = createRoot(container);

  await act(async () => {
    root.render(
      <RegistryContext value={registry}>
        <SettingsProjectHubRouteScreen />
      </RegistryContext>,
    );
  });

  const clickButton = async (label: string) => {
    const button = Array.from(container.querySelectorAll("button")).find(
      (candidate) =>
        candidate.textContent === label || candidate.getAttribute("aria-label") === label,
    );
    expect(button, `Expected button "${label}"`).toBeDefined();
    await act(async () => {
      button!.click();
    });
  };

  return {
    container,
    clickButton,
    emitAppState: async (next: string) => {
      await act(async () => {
        for (const listener of mocks.appStateListeners) listener(next);
      });
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
    },
  };
}

describe("SettingsProjectHubRouteScreen", () => {
  it("shows an unsupported empty state when no connected environment supports Project Hub", async () => {
    using screen = await renderScreen({
      targets: [makeTarget({ projectHub: false, projectHubPrStacksConfigV1: false })],
    });
    expect(screen.container.querySelector('[data-testid="empty-state"]')?.textContent).toContain(
      "Project Hub is not available",
    );
    expect(mocks.commandCalls).toEqual([]);
  });

  it("omits PR Stacks on older Project Hub hosts without projectHubPrStacksConfigV1 while showing Slack Bridge", async () => {
    using screen = await renderScreen({
      targets: [makeTarget({ projectHub: true, projectHubPrStacksConfigV1: false })],
    });
    expect(screen.container.querySelector('section[data-section="PR Stacks"]')).toBeNull();
    expect(screen.container.querySelector('section[data-section="Slack"]')).not.toBeNull();
  });

  it("renders PR Stacks summary, opens HubPrStacksSettingsSheet, and refreshes summary on close", async () => {
    using screen = await renderScreen();
    const prSection = screen.container.querySelector('section[data-section="PR Stacks"]');
    expect(prSection).not.toBeNull();
    expect(prSection?.textContent).toContain("Default (Codex · GPT-6 Luna)");
    expect(prSection?.textContent).toContain("Prefer buckets: mobile, web");
    expect(prSection?.textContent).toContain("Older than 14 days");

    await screen.clickButton("Edit PR Stacks settings");
    expect(
      screen.container.querySelector('[data-testid="pr-stacks-settings-sheet"]'),
    ).not.toBeNull();

    // Update mocked server config before closing sheet and confirm refresh runs.
    mocks.prStacksConfig = {
      modelSelection: null,
      groupingInstructions: null,
      maxPrAgeDays: 30,
      updatedAt: "2026-12-16T01:00:00.000Z",
    };
    await screen.clickButton("Close PR Stacks sheet");
    expect(screen.container.querySelector('[data-testid="pr-stacks-settings-sheet"]')).toBeNull();
    expect(prSection?.textContent).toContain("None");
    expect(prSection?.textContent).toContain("Older than 30 days");
  });

  it("runs 1-click Slack OAuth with returnSurface mobile and refreshes status on foreground", async () => {
    using screen = await renderScreen({
      slackStatus: makeSlackStatus({
        relayAvailable: true,
        connectionState: "disconnected",
      }),
    });

    await screen.clickButton("Connect Slack");
    expect(mocks.commandCalls).toContainEqual({
      name: "slackStartOAuth",
      input: { returnSurface: "mobile" },
    });
    expect(mocks.tryOpenExternalUrl).toHaveBeenCalledWith(
      mocks.startOAuthAuthorizeUrl,
      "provider-auth",
    );
    expect(screen.container.textContent).toContain("Connecting to Slack…");

    // Simulate Slack OAuth completing on the server before returning to foreground.
    mocks.slackStatus = makeSlackStatus({
      configured: true,
      enabled: true,
      transportMode: "relay",
      relayAvailable: true,
      tunnelReachable: true,
      connectionState: "connected",
      teamId: "T999",
      teamName: "Pangram Labs",
      botUserId: "B999",
    });

    await screen.emitAppState("active");
    expect(screen.container.textContent).toContain("Pangram Labs");
    expect(screen.container.textContent).toContain("Connected");
  });

  it("supports manual Socket Mode tokens (secureTextEntry), disconnect confirmation, link code, operators, and per-Hub routing", async () => {
    using screen = await renderScreen({
      slackStatus: makeSlackStatus({
        configured: true,
        enabled: true,
        transportMode: "socket_mode",
        relayAvailable: false,
        connectionState: "connected",
        teamId: "T123",
        teamName: "Pangram",
        botUserId: "B123",
        appTokenLast4: "1111",
        botTokenLast4: "2222",
        users: [
          {
            userId: "U001",
            displayName: "Ben",
            addedBy: "manual",
            addedAt: "2026-12-16T00:00:00.000Z",
          },
        ],
        hubs: [
          {
            projectId: PROJECT_ID,
            projectTitle: "T3 Code",
            hubEnabled: true,
            enabled: true,
            handle: null,
            homeChannelId: null,
            mirrorOutboxMode: "correlated_only",
            users: [],
          },
        ],
      }),
    });

    // Manual Socket Mode inputs are secureTextEntry and submit via projectHubSlackConnect.
    const appInput = screen.container.querySelector<HTMLInputElement>(
      '[data-testid="slack-app-token-input"]',
    );
    const botInput = screen.container.querySelector<HTMLInputElement>(
      '[data-testid="slack-bot-token-input"]',
    );
    expect(appInput?.type).toBe("password");
    expect(botInput?.type).toBe("password");

    await act(async () => {
      setInputValue(appInput!, "xapp-1-secret-token");
      setInputValue(botInput!, "xoxb-secret-token");
    });
    await screen.clickButton("Verify & Connect");
    expect(mocks.commandCalls).toContainEqual({
      name: "slackConnect",
      input: {
        appToken: "xapp-1-secret-token",
        botToken: "xoxb-secret-token",
        enabled: true,
      },
    });
    expect(appInput?.value).toBe("");
    expect(botInput?.value).toBe("");

    // Link code creation and copy command.
    await screen.clickButton("Generate link code");
    expect(
      screen.container.querySelector('[data-testid="slack-created-link-code"]')?.textContent,
    ).toContain("link ABCD1234");
    await screen.clickButton("Copy command");
    expect(mocks.tryCopyTextWithHaptic).toHaveBeenCalledWith("link ABCD1234", {
      target: "slack-link-command",
    });

    // Add and remove operator.
    const opIdInput = screen.container.querySelector<HTMLInputElement>(
      '[data-testid="slack-operator-userid-input"]',
    );
    const opNameInput = screen.container.querySelector<HTMLInputElement>(
      '[data-testid="slack-operator-name-input"]',
    );
    await act(async () => {
      setInputValue(opIdInput!, "U002");
      setInputValue(opNameInput!, "Alice");
    });
    await screen.clickButton("Add operator");
    expect(mocks.commandCalls).toContainEqual({
      name: "slackUpdateUsers",
      input: { action: "add", userId: "U002", displayName: "Alice" },
    });
    expect(screen.container.querySelector('[data-testid="slack-operator-U002"]')).not.toBeNull();

    await screen.clickButton("Remove Slack operator U001");
    expect(mocks.commandCalls).toContainEqual({
      name: "slackUpdateUsers",
      input: { action: "remove", userId: "U001" },
    });

    // Per-Hub routing update inside Advanced (handle lowercased, channel uppercased, outbox mirroring changed).
    await screen.clickButton("Advanced settings for T3 Code");
    const handleInput = screen.container.querySelector<HTMLInputElement>(
      `[data-testid="slack-hub-handle-${PROJECT_ID}"]`,
    );
    const channelInput = screen.container.querySelector<HTMLInputElement>(
      `[data-testid="slack-hub-channel-${PROJECT_ID}"]`,
    );
    await act(async () => {
      setInputValue(handleInput!, " My-Hub ");
      setInputValue(channelInput!, " c0999888777 ");
    });
    await screen.clickButton("Outbox mirroring for T3 Code: Replies + home alerts");
    await screen.clickButton("Save Slack settings for T3 Code");
    expect(mocks.commandCalls).toContainEqual({
      name: "slackUpdateHub",
      input: {
        projectId: PROJECT_ID,
        enabled: true,
        handle: "my-hub",
        homeChannelId: "C0999888777",
        mirrorOutboxMode: "attention",
      },
    });

    // Per-Hub collaborator add + remove.
    const collabIdInput = screen.container.querySelector<HTMLInputElement>(
      `[data-testid="slack-hub-collab-userid-${PROJECT_ID}"]`,
    );
    await act(async () => {
      setInputValue(collabIdInput!, "U777");
    });
    await screen.clickButton("Add collaborator to T3 Code");
    expect(mocks.commandCalls).toContainEqual({
      name: "slackUpdateUsers",
      input: {
        projectId: PROJECT_ID,
        action: "add_hub_collaborator",
        userId: "U777",
      },
    });
    await screen.clickButton("Remove collaborator U777 from T3 Code");
    expect(mocks.commandCalls).toContainEqual({
      name: "slackUpdateUsers",
      input: {
        projectId: PROJECT_ID,
        action: "remove_hub_collaborator",
        userId: "U777",
      },
    });

    // Disconnect requires confirmation via Dialog.confirm before invoking RPC.
    await screen.clickButton("Disconnect");
    expect(mocks.confirmRequests).toHaveLength(1);
    expect(mocks.confirmRequests[0]?.title).toBe("Disconnect Slack?");
    expect(mocks.commandCalls.filter((call) => call.name === "slackDisconnect")).toHaveLength(0);
    await act(async () => {
      mocks.confirmRequests[0]!.onConfirm();
    });
    expect(mocks.commandCalls).toContainEqual({
      name: "slackDisconnect",
      input: { clearTokens: false },
    });
  });

  it("gates read and mutation controls according to server permissions", async () => {
    using readOnlyScreen = await renderScreen({
      permissions: {
        prStacksRead: false,
        slackRead: false,
      },
    });
    expect(readOnlyScreen.container.querySelector('section[data-section="PR Stacks"]')).toBeNull();
    expect(readOnlyScreen.container.textContent).toContain(
      "Your session does not have permission to view Project Hub Slack settings.",
    );

    using limitedMutationScreen = await renderScreen({
      permissions: {
        prStacksRead: true,
        prStacksWrite: false,
        slackRead: true,
        slackStartOAuth: false,
        slackConnect: false,
        slackDisconnect: false,
        slackCreateLinkCode: false,
        slackUpdateUsers: false,
        slackUpdateHub: false,
      },
      slackStatus: makeSlackStatus({
        configured: true,
        enabled: true,
        transportMode: "relay",
        relayAvailable: true,
        connectionState: "connected",
        teamName: "Pangram",
        hubs: [
          {
            projectId: PROJECT_ID,
            projectTitle: "T3 Code",
            hubEnabled: true,
            enabled: true,
            handle: "t3",
            homeChannelId: null,
            mirrorOutboxMode: "off",
            users: [],
          },
        ],
      }),
    });

    expect(limitedMutationScreen.container.textContent).toContain("View PR Stacks settings");
    const disconnectBtn = Array.from(
      limitedMutationScreen.container.querySelectorAll("button"),
    ).find((btn) => btn.textContent === "Disconnect");
    expect(disconnectBtn?.disabled).toBe(true);
    const addOpBtn = Array.from(limitedMutationScreen.container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Add operator",
    );
    expect(addOpBtn?.disabled).toBe(true);
    const hubSwitch = limitedMutationScreen.container.querySelector<HTMLInputElement>(
      'input[aria-label="Enable Slack for T3 Code"]',
    );
    expect(hubSwitch?.disabled).toBe(true);
  });

  it("renders scope upgrade banner, searchable pickers, 4-mode policy, collaborator roles, and persona fields on mobile", async () => {
    mocks.slackDirectory = {
      users: [
        {
          userId: "U04ALEX01",
          displayName: "Alex Rivera",
          realName: "Alex Rivera",
          handle: "alex",
          avatarUrl: null,
          isGuest: true,
        },
      ],
      userGroups: [{ id: "S09GROWTH1", handle: "hub-growth", name: "Growth Hub", userCount: 2 }],
      channels: [{ id: "C09GROWTH1", name: "growth-general", isPrivate: false }],
      fetchedAt: "2026-12-22T20:00:00.000Z",
    };

    using screen = await renderScreen({
      slackStatus: makeSlackStatus({
        configured: true,
        enabled: true,
        transportMode: "relay",
        relayAvailable: true,
        tunnelReachable: true,
        connectionState: "connected",
        teamId: "T05PANGRAM",
        teamName: "Pangram",
        needsScopeUpgrade: true,
        capabilities: {
          customPersona: false,
          userGroups: false,
          channelPicker: false,
        },
        hubs: [
          {
            projectId: PROJECT_ID,
            projectTitle: "T3 Code",
            hubEnabled: true,
            enabled: true,
            handle: "t3",
            homeChannelId: "C09GROWTH1",
            mirrorOutboxMode: "correlated_only",
            users: [
              {
                userId: "U02BOB01",
                displayName: "Bob",
                role: "chat",
                addedBy: "settings",
                addedAt: "2026-12-22T20:00:00.000Z",
              },
            ],
            accessPolicy: { mode: "selected", userGroupIds: [] },
            sharedHomeChannel: true,
            aliasSubteamId: null,
            personaName: null,
            personaEmoji: null,
          },
        ],
      }),
    });

    expect(screen.container.textContent).toContain("Upgrade Slack permissions");
    await screen.clickButton("Upgrade permissions");
    expect(mocks.commandCalls.some((c) => c.name === "slackStartOAuth")).toBe(true);

    // Searchable collaborator picker shows Guest pill and adds on tap.
    const collabSearch = screen.container.querySelector<HTMLInputElement>(
      `[data-testid="slack-hub-collab-search-${PROJECT_ID}"]`,
    );
    await act(async () => {
      setInputValue(collabSearch!, "alex");
    });
    expect(screen.container.textContent).toContain("Guest");
    await screen.clickButton("Add Alex Rivera");
    expect(mocks.commandCalls).toContainEqual({
      name: "slackUpdateUsers",
      input: {
        projectId: PROJECT_ID,
        action: "add_hub_collaborator",
        userId: "U04ALEX01",
        displayName: "Alex Rivera",
      },
    });

    // Raw Slack UID is not printed inline on collaborator rows.
    const bobCard = screen.container.querySelector(
      `[data-testid="slack-hub-collaborator-${PROJECT_ID}-U02BOB01"]`,
    );
    expect(bobCard?.textContent).toContain("Bob");
    expect(bobCard?.textContent).not.toContain("U02BOB01");

    // Promote Bob to Operator role.
    await screen.clickButton("Set role Operator for collaborator U02BOB01 in T3 Code");
    expect(mocks.commandCalls).toContainEqual({
      name: "slackUpdateUsers",
      input: {
        projectId: PROJECT_ID,
        action: "add_hub_collaborator",
        userId: "U02BOB01",
        displayName: "Bob",
        role: "operator",
      },
    });

    // Switch access policy mode and expand Advanced to set persona fields.
    await screen.clickButton("Who can message T3 Code: Anyone in workspace");
    await screen.clickButton("Advanced settings for T3 Code");
    const personaNameInput = screen.container.querySelector<HTMLInputElement>(
      `[data-testid="slack-hub-persona-name-${PROJECT_ID}"]`,
    );
    const personaEmojiInput = screen.container.querySelector<HTMLInputElement>(
      `[data-testid="slack-hub-persona-emoji-${PROJECT_ID}"]`,
    );
    await act(async () => {
      setInputValue(personaNameInput!, "T3 Hub");
      setInputValue(personaEmojiInput!, ":sparkles:");
    });
    await screen.clickButton("Save Slack settings for T3 Code");
    expect(
      mocks.commandCalls.filter((c) => c.name === "slackUpdateHub").at(-1)?.input,
    ).toMatchObject({
      projectId: PROJECT_ID,
      accessPolicy: { mode: "workspace_members", includeGuests: false },
      personaName: "T3 Hub",
      personaEmoji: ":sparkles:",
    });

    mocks.slackDirectory = {
      users: [],
      userGroups: [],
      channels: [],
      fetchedAt: "2026-12-22T20:00:00.000Z",
    };
  });

  it("auto-refreshes status and directory after permission upgrade, keeps raw ID chips when absent from directory, and locks shared channel switch under shared_channel policy on mobile", async () => {
    mocks.slackDirectory = {
      users: [],
      userGroups: [{ id: "S09OTHER01", handle: "other-group", name: "Other", userCount: 1 }],
      channels: [{ id: "C09OTHER01", name: "other-channel", isPrivate: false }],
      fetchedAt: "2026-12-22T20:00:00.000Z",
    };

    using screen = await renderScreen({
      slackStatus: makeSlackStatus({
        configured: true,
        enabled: true,
        transportMode: "relay",
        relayAvailable: true,
        tunnelReachable: true,
        connectionState: "connected",
        teamId: "T05PANGRAM",
        teamName: "Pangram",
        needsScopeUpgrade: true,
        capabilities: {
          customPersona: false,
          userGroups: false,
          channelPicker: false,
        },
        hubs: [
          {
            projectId: PROJECT_ID,
            projectTitle: "T3 Code",
            hubEnabled: true,
            enabled: true,
            handle: "t3",
            homeChannelId: "C99MISSING1",
            mirrorOutboxMode: "correlated_only",
            users: [],
            accessPolicy: { mode: "shared_channel", includeGuests: false },
            sharedHomeChannel: true,
            aliasSubteamId: "S99MISSING1",
            personaName: null,
            personaEmoji: null,
          },
        ],
      }),
    });

    // Opus P2-3: Configured IDs absent from directory still render (trigger visible; home channel inside Advanced).
    expect(screen.container.textContent).toContain("S99MISSING1");
    await screen.clickButton("Advanced settings for T3 Code");
    expect(screen.container.textContent).toContain("C99MISSING1");

    // Opus P2-1: Shared Hub channel switch is checked and disabled under shared_channel mode.
    const sharedSwitch = screen.container.querySelector<HTMLInputElement>(
      'input[aria-label="Shared Hub channel for T3 Code"]',
    );
    expect(sharedSwitch?.checked).toBe(true);
    expect(sharedSwitch?.disabled).toBe(true);

    // Opus P2-2: Click Upgrade permissions while connected -> AppState active refreshes status -> capabilities turn on -> force-refreshes directory!
    await screen.clickButton("Upgrade permissions");
    mocks.slackStatus = {
      ...mocks.slackStatus!,
      connectionState: "connected",
      needsScopeUpgrade: false,
      capabilities: {
        customPersona: true,
        userGroups: true,
        userGroupsWrite: true,
        channelPicker: true,
      },
    };
    await act(async () => {
      for (const listener of mocks.appStateListeners) {
        listener("active");
      }
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      mocks.commandCalls.some(
        (call) =>
          call.name === "slackListDirectory" &&
          typeof call.input === "object" &&
          call.input !== null &&
          (call.input as { readonly refresh?: boolean }).refresh === true,
      ),
    ).toBe(true);

    mocks.slackDirectory = {
      users: [],
      userGroups: [],
      channels: [],
      fetchedAt: "2026-12-22T20:00:00.000Z",
    };
  });

  it("supports 1-click Create @group and empty home-channel warning with shortcut on mobile", async () => {
    mocks.slackDirectory = {
      users: [],
      userGroups: [],
      channels: [{ id: "C09GEN001", name: "general", isPrivate: false }],
      fetchedAt: "2026-12-29T20:00:00.000Z",
    };

    using screen = await renderScreen({
      slackStatus: makeSlackStatus({
        configured: true,
        enabled: true,
        transportMode: "relay",
        relayAvailable: true,
        tunnelReachable: true,
        connectionState: "connected",
        teamId: "T05PANGRAM",
        teamName: "Pangram",
        needsScopeUpgrade: false,
        capabilities: {
          customPersona: true,
          userGroups: true,
          userGroupsWrite: true,
          channelPicker: true,
        },
        hubs: [
          {
            projectId: PROJECT_ID,
            projectTitle: "T3 Code",
            hubEnabled: true,
            enabled: true,
            handle: "t3",
            homeChannelId: null,
            mirrorOutboxMode: "correlated_only",
            users: [],
            accessPolicy: { mode: "shared_channel", includeGuests: false },
            sharedHomeChannel: false,
            aliasSubteamId: null,
            personaName: null,
            personaEmoji: null,
          },
        ],
      }),
    });

    // Empty home channel warning appears and Set home channel opens Advanced.
    expect(
      screen.container.querySelector(`[data-testid="slack-hub-empty-home-warning-${PROJECT_ID}"]`),
    ).not.toBeNull();
    await screen.clickButton("Set home channel");
    expect(
      screen.container.querySelector(`[data-testid="slack-hub-channel-search-${PROJECT_ID}"]`),
    ).not.toBeNull();

    // 1-click Create @t3 -> name_already_exists reveals Group name -> routingSyncWarning + Retry sync.
    await screen.clickButton("Create @t3");
    const handleInput = screen.container.querySelector<HTMLInputElement>(
      `[data-testid="slack-hub-create-group-handle-${PROJECT_ID}"]`,
    );
    expect(handleInput?.value).toBe("t3");
    await act(async () => {
      setInputValue(handleInput!, "t3-team");
    });
    mocks.nextCreateUserGroupError = {
      field: "slackUserGroup:name_already_exists",
      message: "Name exists.",
    };
    await screen.clickButton("Create group");
    const nameInput = screen.container.querySelector<HTMLInputElement>(
      `[data-testid="slack-hub-create-group-name-${PROJECT_ID}"]`,
    );
    expect(nameInput?.value).toBe("T3 Code");
    await act(async () => {
      setInputValue(nameInput!, "T3 Core");
    });

    mocks.nextCreateUserGroupWarning =
      "Created and bound @t3-team (S09MOBILE1), but syncing routing with B3 Relay failed.";
    await screen.clickButton("Create group");

    expect(mocks.commandCalls).toContainEqual({
      name: "slackCreateUserGroup",
      input: {
        projectId: PROJECT_ID,
        name: "T3 Core",
        handle: "t3-team",
      },
    });
    expect(screen.container.textContent).toContain("@t3-team");
    expect(
      screen.container.querySelector(
        `[data-testid="slack-hub-routing-sync-warning-${PROJECT_ID}"]`,
      ),
    ).not.toBeNull();

    // P2-1: Dirtying the Hub disables Retry sync so it never implicitly saves unsaved edits.
    const prefixInput = screen.container.querySelector<HTMLInputElement>(
      `[data-testid="slack-hub-handle-${PROJECT_ID}"]`,
    );
    await act(async () => {
      setInputValue(prefixInput!, "t3-unsaved");
    });
    const retryBtnDirty = Array.from(screen.container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Retry sync",
    );
    expect(retryBtnDirty?.disabled).toBe(true);
    await act(async () => {
      setInputValue(prefixInput!, "t3");
    });

    await screen.clickButton("Retry sync");
    expect(
      screen.container.querySelector(
        `[data-testid="slack-hub-routing-sync-warning-${PROJECT_ID}"]`,
      ),
    ).toBeNull();

    mocks.slackDirectory = {
      users: [],
      userGroups: [],
      channels: [],
      fetchedAt: "2026-12-22T20:00:00.000Z",
    };
  });

  it("blocks Create while dirty (P1-2), gates mixed-version/BYO capabilities (P2-4), and keeps manual collaborator ID in Advanced (P2-5) on mobile", async () => {
    mocks.slackDirectory = {
      users: [
        {
          userId: "U01DIR",
          displayName: "Dir User",
          realName: "Dir User",
          handle: "diruser",
          avatarUrl: null,
          isGuest: false,
        },
      ],
      userGroups: [],
      channels: [],
      fetchedAt: "2026-12-29T20:00:00.000Z",
    };

    {
      using screen = await renderScreen({
        slackStatus: makeSlackStatus({
          configured: true,
          enabled: true,
          transportMode: "relay",
          relayAvailable: true,
          tunnelReachable: true,
          connectionState: "connected",
          teamId: "T05PANGRAM",
          teamName: "Pangram",
          needsScopeUpgrade: false,
          capabilities: {
            customPersona: true,
            userGroups: true,
            userGroupsWrite: true,
            channelPicker: true,
          },
          hubs: [
            {
              projectId: PROJECT_ID,
              projectTitle: "T3 Code",
              hubEnabled: true,
              enabled: true,
              handle: "t3",
              homeChannelId: null,
              mirrorOutboxMode: "correlated_only",
              users: [],
              accessPolicy: { mode: "owner_only" },
              sharedHomeChannel: false,
              aliasSubteamId: null,
              personaName: null,
              personaEmoji: null,
            },
          ],
        }),
      });

      // P1-2: Editing prefix dirties the card -> Create disabled + "Save pending changes first."
      await screen.clickButton("Advanced settings for T3 Code");
      const prefixInput = screen.container.querySelector<HTMLInputElement>(
        `[data-testid="slack-hub-handle-${PROJECT_ID}"]`,
      );
      await act(async () => {
        setInputValue(prefixInput!, "t3-v2");
      });
      expect(
        screen.container.querySelector(`[data-testid="slack-hub-create-save-first-${PROJECT_ID}"]`),
      ).not.toBeNull();

      // P2-5: Manual collaborator ID fallback stays reachable inside Advanced even when directory has users.
      const manualUserId = screen.container.querySelector<HTMLInputElement>(
        `[data-testid="slack-hub-manual-collab-userid-${PROJECT_ID}"]`,
      );
      expect(manualUserId).not.toBeNull();
      await act(async () => {
        setInputValue(manualUserId!, "U99LARGE1");
      });
      await screen.clickButton("Add manual collaborator to T3 Code");
      expect(mocks.commandCalls.some((c) => c.name === "slackUpdateUsers")).toBe(true);
    }

    // P2-4a: capabilities.userGroupsWrite === undefined hides both Create and Upgrade.
    {
      using screen = await renderScreen({
        slackStatus: makeSlackStatus({
          configured: true,
          enabled: true,
          transportMode: "relay",
          relayAvailable: true,
          tunnelReachable: true,
          connectionState: "connected",
          teamId: "T05PANGRAM",
          teamName: "Pangram",
          capabilities: {
            customPersona: true,
            userGroups: true,
            channelPicker: true,
          },
          hubs: [
            {
              projectId: PROJECT_ID,
              projectTitle: "T3 Code",
              hubEnabled: true,
              enabled: true,
              handle: "t3",
              homeChannelId: null,
              mirrorOutboxMode: "correlated_only",
              users: [],
              accessPolicy: { mode: "owner_only" },
              sharedHomeChannel: false,
              aliasSubteamId: null,
              personaName: null,
              personaEmoji: null,
            },
          ],
        }),
      });
      expect(screen.container.textContent).not.toContain("Create @t3");
      expect(screen.container.textContent).not.toContain("Upgrade permissions to create @group");
    }

    // P2-4b: BYO Socket Mode with userGroupsWrite === false shows manifest note, NOT Relay OAuth upgrade button.
    {
      using screen = await renderScreen({
        slackStatus: makeSlackStatus({
          configured: true,
          enabled: true,
          transportMode: "socket_mode",
          relayAvailable: false,
          tunnelReachable: false,
          connectionState: "connected",
          teamId: "T05PANGRAM",
          teamName: "Pangram",
          capabilities: {
            customPersona: true,
            userGroups: true,
            userGroupsWrite: false,
            channelPicker: true,
          },
          hubs: [
            {
              projectId: PROJECT_ID,
              projectTitle: "T3 Code",
              hubEnabled: true,
              enabled: true,
              handle: "t3",
              homeChannelId: null,
              mirrorOutboxMode: "correlated_only",
              users: [],
              accessPolicy: { mode: "owner_only" },
              sharedHomeChannel: false,
              aliasSubteamId: null,
              personaName: null,
              personaEmoji: null,
            },
          ],
        }),
      });
      expect(screen.container.textContent).toContain(
        "Add usergroups:write to your Slack app manifest to create @group triggers.",
      );
      expect(screen.container.textContent).not.toContain("Upgrade permissions to create @group");
    }

    mocks.slackDirectory = {
      users: [],
      userGroups: [],
      channels: [],
      fetchedAt: "2026-12-22T20:00:00.000Z",
    };
  });
});
