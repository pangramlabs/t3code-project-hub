import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { FORK_RELEASE_REPOSITORY, HUB_SERVER_SWITCH_COMMAND } from "@t3tools/shared/forkNotice";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    environment: {
      environmentId: "env-devbox",
      environmentLabel: "devbox",
      isEnabled: true,
      connectionState: "connected" as "connected" | "offline" | "reconnecting",
    },
    config: null as unknown as Pick<ServerConfig, "environment" | "auth" | "providers"> | null,
  },
}));

vi.mock("react-native", () => ({
  View: Children,
  Alert: { alert: vi.fn() },
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 0 }),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: vi.fn() }),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: { readonly _tag?: string }) => {
    switch (atom?._tag) {
      case "config":
        return mocks.config;
      case "session":
        return { authenticated: true, permissions: [] };
      case "sessionResult":
        return AsyncResult.success({ authenticated: true, permissions: [] });
      case "updateState":
        return { status: "idle" };
      case "presentation":
        return { entry: { serverUpdateRequired: false } };
      default:
        return null;
    }
  },
  useAtom: () => [AsyncResult.initial(), vi.fn()],
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: { get: vi.fn() },
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: {
    presentationAtom: () => ({ _tag: "presentation" }),
  },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    configValueAtom: () => ({ _tag: "config" }),
    updateStateAtom: () => ({ _tag: "updateState" }),
    updateServer: {},
    updateProvider: {},
    refreshProviders: {},
  },
}));
vi.mock("../../state/session", () => ({
  environmentSession: {
    sessionStateValueAtom: () => ({ _tag: "session" }),
    sessionStateAtom: () => ({ _tag: "sessionResult" }),
  },
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(),
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteConnections: () => ({
    connectedEnvironments: [mocks.environment],
    onReconnectEnvironment: vi.fn(),
    onRemoveEnvironmentPress: vi.fn(),
    onSetEnvironmentEnabled: vi.fn(),
    onUpdateEnvironment: vi.fn(),
  }),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: ({ label, onPress }: { label: string; onPress?: () => void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/projectHub/HubPrStacksSettingsSheet", () => ({
  HubPrStacksSettingsSheet: () => null,
}));
vi.mock("../connection/ConnectionEnvironmentRow", () => ({
  ConnectionEnvironmentRow: () => null,
}));
vi.mock("./EnvironmentRoutesSection", () => ({
  EnvironmentRoutesSection: () => null,
}));
vi.mock("./OutdatedServerUpdateSection", () => ({
  OutdatedServerUpdateSection: () => null,
}));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsSection", () => ({ SettingsSection: Children }));
vi.mock("./components/SettingsSwitchRow", () => ({ SettingsSwitchRow: () => null }));
vi.mock("./environmentUpdateCheck", () => ({
  environmentReleaseCheckAtom: () => ({ _tag: "releaseCheck" }),
  releaseCheckValue: () => null,
}));
vi.mock("../../lib/copyTextWithHaptic", () => ({
  tryCopyTextWithHaptic: vi.fn().mockResolvedValue(true),
}));
vi.mock("../../lib/openExternalUrl", () => ({
  tryOpenExternalUrl: vi.fn(),
}));
vi.mock("../cloud/publicConfig", () => ({
  resolveCloudPublicConfig: () => ({ relay: { url: null } }),
}));

import { SettingsEnvironmentDetailRouteScreen } from "./SettingsEnvironmentDetailRouteScreen";

const ENV_ID = EnvironmentId.make("env-devbox");

function makeConfig(
  overrides?: Partial<{
    platformOs: "linux" | "darwin" | "windows";
    serverVersion: string;
    releaseRepository: string | undefined;
    capabilities: ServerConfig["environment"]["capabilities"];
    authPolicy: ServerConfig["auth"]["policy"];
    bootstrapMethods: ServerConfig["auth"]["bootstrapMethods"];
  }>,
): Pick<ServerConfig, "environment" | "auth" | "providers"> {
  return {
    environment: {
      environmentId: ENV_ID,
      label: "devbox",
      platform: { os: overrides?.platformOs ?? "linux", arch: "x64" },
      serverVersion: overrides?.serverVersion ?? "0.1.10",
      ...(overrides?.releaseRepository !== undefined
        ? { releaseRepository: overrides.releaseRepository }
        : {}),
      capabilities: overrides?.capabilities ?? { repositoryIdentity: true },
    },
    auth: {
      policy: overrides?.authPolicy ?? "remote-reachable",
      bootstrapMethods: overrides?.bootstrapMethods ?? ["one-time-token"],
      sessionMethods: ["bearer-access-token"],
      sessionCookieName: "t3_session",
    },
    providers: [],
  };
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.environment = {
    environmentId: ENV_ID,
    environmentLabel: "devbox",
    isEnabled: true,
    connectionState: "connected",
  };
  mocks.config = makeConfig();
});

afterEach(() => {
  act(() => root.unmount());
});

describe("SettingsEnvironmentDetailRouteScreen Hub switch notice", () => {
  it("hides the notice for cached non-Hub config while disconnected, disabled, or reconnecting", () => {
    for (const state of [
      { isEnabled: true, connectionState: "offline" as const },
      { isEnabled: false, connectionState: "connected" as const },
      { isEnabled: true, connectionState: "reconnecting" as const },
    ]) {
      mocks.environment = {
        environmentId: ENV_ID,
        environmentLabel: "devbox",
        ...state,
      };
      act(() =>
        root.render(
          <SettingsEnvironmentDetailRouteScreen route={{ params: { environmentId: ENV_ID } }} />,
        ),
      );
      expect(container.textContent).not.toContain(HUB_SERVER_SWITCH_COMMAND);
      expect(container.textContent).not.toContain("doesn't advertise Project Hub support");
    }
  });

  it("shows neutral switch guidance when connected to a standalone non-Hub host", () => {
    act(() =>
      root.render(
        <SettingsEnvironmentDetailRouteScreen route={{ params: { environmentId: ENV_ID } }} />,
      ),
    );

    expect(container.textContent).toContain(
      "This host (0.1.10) doesn't advertise Project Hub support",
    );
    expect(container.textContent).toContain("Switch devbox to B3 Project Hub");
    expect(container.textContent).toContain(HUB_SERVER_SWITCH_COMMAND);
  });

  it("hides the notice for connected desktop-managed hosts and legacy Hub builds", () => {
    for (const config of [
      makeConfig({
        capabilities: { repositoryIdentity: true, serverSelfUpdate: "desktop-managed" },
      }),
      makeConfig({
        authPolicy: "desktop-managed-local",
        bootstrapMethods: ["desktop-bootstrap"],
      }),
      makeConfig({
        releaseRepository: FORK_RELEASE_REPOSITORY,
      }),
      makeConfig({
        capabilities: { repositoryIdentity: true, projectHub: true },
      }),
    ]) {
      mocks.config = config;
      act(() =>
        root.render(
          <SettingsEnvironmentDetailRouteScreen route={{ params: { environmentId: ENV_ID } }} />,
        ),
      );
      expect(container.textContent).not.toContain(HUB_SERVER_SWITCH_COMMAND);
    }
  });
});
