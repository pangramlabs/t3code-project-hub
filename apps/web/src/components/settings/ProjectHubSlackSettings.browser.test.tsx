import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubSlackStatus } from "@t3tools/contracts/projectHub";
import * as Cause from "effect/Cause";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import { ProjectHubSlackSettings } from "./ProjectHubSlackSettings";

const envId = EnvironmentId.make("env-local");
const projectId = ProjectId.make("project-alpha");

const baseStatus = (overrides?: Partial<ProjectHubSlackStatus>): ProjectHubSlackStatus => ({
  configured: false,
  enabled: false,
  transportMode: "socket_mode",
  relayAvailable: false,
  tunnelReachable: false,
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
  hubs: [
    {
      projectId,
      projectTitle: "Alpha Project",
      hubEnabled: true,
      enabled: false,
      handle: null,
      homeChannelId: null,
      mirrorOutboxMode: "correlated_only",
      users: [],
    },
  ],
  pendingLinkCode: null,
  manifestYaml: "display_information:\n  name: B3 Project Hub\n",
  createAppUrl: "https://api.slack.com/apps?new_app=1&manifest_yaml=test",
  ...overrides,
});

const state = vi.hoisted(() => ({
  status: null as ProjectHubSlackStatus | null,
  calls: [] as Array<{ readonly name: string; readonly input: unknown }>,
  openedExternalUrls: [] as Array<string>,
  runners: new Map<string, (payload: { readonly input: unknown }) => Promise<unknown>>(),
  nextLinkCodeExpiresAt: null as string | null,
  failNextGetStatus: false,
  preservePendingLinkOnDisconnect: false,
}));

vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: (() => ({
    shell: {
      openExternal: async (url: string) => {
        state.openedExternalUrls.push(url);
      },
    },
  })) as never,
}));

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    environment: { environmentId: envId, label: "Local" },
    connectedEnvironments: [{ environmentId: envId }],
    environments: [{ environmentId: envId }],
    search: {},
    scope: { kind: "environment", label: "Local" },
    singleEnvironment: true,
    groups: [],
    selectScope: () => undefined,
  })) as never,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const mockPermAtom = { __slackMockPermAtom: true } as never;
  const stubCmd = <T extends object>(cmd: T, name: string): T => ({
    ...cmd,
    __slackMockName: name,
    permissionAtom: () => mockPermAtom,
  });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      projectHubSlackGetStatus: stubCmd(
        actual.serverEnvironment.projectHubSlackGetStatus,
        "getStatus",
      ),
      projectHubSlackListDirectory: stubCmd(
        actual.serverEnvironment.projectHubSlackListDirectory,
        "listDirectory",
      ),
      projectHubSlackStartOAuth: stubCmd(
        actual.serverEnvironment.projectHubSlackStartOAuth,
        "startOAuth",
      ),
      projectHubSlackConnect: stubCmd(actual.serverEnvironment.projectHubSlackConnect, "connect"),
      projectHubSlackDisconnect: stubCmd(
        actual.serverEnvironment.projectHubSlackDisconnect,
        "disconnect",
      ),
      projectHubSlackCreateLinkCode: stubCmd(
        actual.serverEnvironment.projectHubSlackCreateLinkCode,
        "createLinkCode",
      ),
      projectHubSlackUpdateUsers: stubCmd(
        actual.serverEnvironment.projectHubSlackUpdateUsers,
        "updateUsers",
      ),
      projectHubSlackUpdateHub: stubCmd(
        actual.serverEnvironment.projectHubSlackUpdateHub,
        "updateHub",
      ),
      projectHubSlackCreateUserGroup: stubCmd(
        actual.serverEnvironment.projectHubSlackCreateUserGroup,
        "createUserGroup",
      ),
    },
  };
});

vi.mock(import("@effect/atom-react"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomValue: ((atom: unknown) =>
      atom !== null && typeof atom === "object" && "__slackMockPermAtom" in atom
        ? true
        : actual.useAtomValue(atom as never)) as typeof actual.useAtomValue,
  };
});

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { readonly __slackMockName?: string }) => {
    const name = command.__slackMockName ?? "unknown";
    if (!state.runners.has(name)) {
      state.runners.set(name, async (payload: { readonly input: unknown }) => {
        state.calls.push({ name, input: payload.input });
        if (name === "getStatus" && state.failNextGetStatus) {
          state.failNextGetStatus = false;
          return { _tag: "Failure", cause: Cause.fail(new Error("Server unreachable")) };
        }
        if (name === "listDirectory") {
          return {
            _tag: "Success",
            value: {
              users: [],
              userGroups: [],
              channels: [],
              fetchedAt: "2026-12-22T20:00:00.000Z",
            },
          };
        }
        if (name === "startOAuth") {
          state.status = {
            ...state.status!,
            transportMode: "relay",
            connectionState: "connecting",
          };
          return {
            _tag: "Success",
            value: {
              authorizeUrl: "https://relay.b3hub.dev/v1/slack/oauth/authorize?t=launch_1",
              expiresAt: "2099-12-08T22:05:00.000Z",
              status: state.status,
            },
          };
        }
        if (name === "connect") {
          state.status = baseStatus({
            configured: true,
            enabled: true,
            connectionState: "connected",
            teamId: "T01TEAM",
            teamName: "Acme Workspace",
            appId: "A01APP",
            botUserId: "U01BOT",
            appTokenLast4: "1234",
            botTokenLast4: "9876",
            numConnections: 1,
          });
        } else if (name === "disconnect") {
          state.status = {
            ...state.status!,
            enabled: false,
            connectionState: "disconnected",
            pendingLinkCode: state.preservePendingLinkOnDisconnect
              ? state.status!.pendingLinkCode
              : null,
          };
        } else if (name === "createLinkCode") {
          const expiresAt = state.nextLinkCodeExpiresAt ?? "2099-12-08T14:10:00.000Z";
          state.nextLinkCodeExpiresAt = null;
          state.status = {
            ...state.status!,
            pendingLinkCode: {
              expiresAt,
              remainingAttempts: 5,
            },
          };
          return {
            _tag: "Success",
            value: {
              status: state.status,
              linkCode: {
                code: "ABCD-EFGH",
                expiresAt,
                remainingAttempts: 5,
              },
            },
          };
        } else if (name === "updateHub") {
          const patch = payload.input as {
            readonly enabled?: boolean;
            readonly handle?: string | null;
            readonly homeChannelId?: string | null;
            readonly mirrorOutboxMode?: "off" | "correlated_only" | "attention";
          };
          state.status = {
            ...state.status!,
            hubs: [
              {
                projectId,
                projectTitle: "Alpha Project",
                hubEnabled: true,
                enabled: patch.enabled ?? false,
                handle: patch.handle ?? null,
                homeChannelId: patch.homeChannelId ?? null,
                mirrorOutboxMode: patch.mirrorOutboxMode ?? "correlated_only",
                users: state.status?.hubs[0]?.users ?? [],
              },
            ],
          };
        }
        return { _tag: "Success", value: state.status };
      });
    }
    return state.runners.get(name)!;
  }) as never,
}));

function setup(initial: ProjectHubSlackStatus) {
  state.status = initial;
  state.calls = [];
  state.openedExternalUrls = [];
  state.nextLinkCodeExpiresAt = null;
  state.failNextGetStatus = false;
  state.preservePendingLinkOnDisconnect = false;
}

describe("ProjectHubSlackSettings", () => {
  it("renders manifest setup, connects write-only tokens, generates link code, and saves Hub handle", async () => {
    setup(baseStatus());
    await using screen = await render(<ProjectHubSlackSettings />);

    // 1-click Create Slack App link & shell access warning are visible.
    const createLink = screen.getByRole("link", { name: "Create Slack App" });
    await expect.element(createLink).toBeVisible();
    await expect.element(screen.getByText("Shell access warning")).toBeVisible();
    await expect
      .element(
        screen.getByText(
          "Environment admins can message any enabled Hub and approve ordinary Outbox actions.",
        ),
      )
      .toBeVisible();

    // Expand Manifest YAML fallback.
    await screen.getByRole("button", { name: "Manifest YAML" }).click();
    await expect.element(screen.getByText(/display_information:/)).toBeVisible();

    // Paste write-only tokens and Verify & Connect.
    await userEvent.type(screen.getByLabelText("App-Level Token (xapp-...)"), "xapp-1-A01APP-1234");
    await userEvent.type(
      screen.getByLabelText("Bot User OAuth Token (xoxb-...)"),
      "xoxb-test-9876",
    );
    await screen.getByRole("button", { name: "Verify & Connect" }).click();

    // Healthy connected state hides the always-on green "Connected" badge.
    await expect.element(screen.getByText(/••••1234/)).toBeVisible();
    await expect.element(screen.getByText(/••••9876/)).toBeVisible();
    expect(screen.getByText("Connected", { exact: true }).query()).toBeNull();
    // Write-only inputs cleared after save.
    await expect.element(screen.getByLabelText("App-Level Token (xapp-...)")).toHaveValue("");
    await expect.element(screen.getByLabelText("Bot User OAuth Token (xoxb-...)")).toHaveValue("");

    // Generate 10-min DM link code (shown locally with Dismiss, never persisted in status).
    await screen.getByRole("button", { name: "Generate link code" }).click();
    await expect.element(screen.getByText(/ABCD-EFGH/)).toBeVisible();
    await screen.getByRole("button", { name: "Dismiss" }).click();
    await expect.element(screen.getByText(/A single-use link code is active/)).toBeVisible();
    expect(screen.getByText(/ABCD-EFGH/).query()).toBeNull();

    // Enable Slack on Alpha Project, expand Advanced, and set prefix handle.
    await screen.getByRole("switch", { name: "Enable Slack for Alpha Project" }).click();
    await screen.getByRole("button", { name: "Advanced settings for Alpha Project" }).click();
    await userEvent.type(screen.getByLabelText("Slack handle for Alpha Project"), "alpha");
    await screen.getByRole("button", { name: "Save" }).click();

    await vi.waitFor(() =>
      expect(state.calls.some((call) => call.name === "updateHub")).toBe(true),
    );
    const updateCall = state.calls.find((call) => call.name === "updateHub");
    expect(updateCall?.input).toEqual({
      projectId,
      enabled: true,
      handle: "alpha",
      homeChannelId: null,
      mirrorOutboxMode: "correlated_only",
    });
  });

  it("shows copied-state pause and multi-connection warnings", async () => {
    setup(
      baseStatus({
        configured: true,
        enabled: true,
        connectionState: "paused_copied_state",
        copiedStateBlocked: true,
        numConnections: 2,
        multiConnectionWarning: true,
      }),
    );
    await using screen = await render(<ProjectHubSlackSettings />);

    await expect.element(screen.getByText("Paused on copied server state")).toBeVisible();
    await expect
      .element(screen.getByText("Multiple Socket Mode connections detected"))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Verify & Connect" })).toBeDisabled();
  });

  it("clears the displayed link code on ordinary disconnect, failed status refresh, and expiry", async () => {
    const connectedStatus = baseStatus({
      configured: true,
      enabled: true,
      connectionState: "connected",
      teamId: "T01TEAM",
      teamName: "Acme Workspace",
      appId: "A01APP",
      botUserId: "U01BOT",
      appTokenLast4: "1234",
      botTokenLast4: "9876",
      numConnections: 1,
    });
    setup(connectedStatus);
    await using screen = await render(<ProjectHubSlackSettings />);

    // 1. Ordinary Disconnect clears displayed code even if a server response kept pendingLinkCode.
    await screen.getByRole("button", { name: "Generate link code" }).click();
    await expect.element(screen.getByText(/ABCD-EFGH/)).toBeVisible();
    state.preservePendingLinkOnDisconnect = true;
    await screen.getByRole("button", { name: "Disconnect" }).click();
    await vi.waitFor(() => {
      expect(screen.getByText(/ABCD-EFGH/).query()).toBeNull();
    });

    // 2. Failed status refresh clears the local displayed code.
    state.status = connectedStatus;
    await screen.getByRole("button", { name: "Refresh" }).click();
    await expect.element(screen.getByText(/••••1234/)).toBeVisible();
    expect(screen.getByText("Connected", { exact: true }).query()).toBeNull();
    await screen.getByRole("button", { name: "Generate link code" }).click();
    await expect.element(screen.getByText(/ABCD-EFGH/)).toBeVisible();
    state.failNextGetStatus = true;
    await screen.getByRole("button", { name: "Refresh" }).click();
    await vi.waitFor(() => {
      expect(screen.getByText(/ABCD-EFGH/).query()).toBeNull();
    });

    // 3. Passing server expiresAt clears the displayed code automatically via timer.
    using _timers = fakeTimers();
    vi.setSystemTime(new Date("2026-12-08T14:00:00.000Z"));
    state.nextLinkCodeExpiresAt = "2026-12-08T14:10:00.000Z";
    await screen.getByRole("button", { name: "Generate link code" }).click();
    await expect.element(screen.getByText(/ABCD-EFGH/)).toBeVisible();
    await act(() => vi.advanceTimersByTime(10 * 60 * 1000));
    expect(screen.getByText(/ABCD-EFGH/).query()).toBeNull();
  });

  it("displays derived project-name tags, default handle placeholders, and collision warnings", async () => {
    const makeHub = (id: string, projectTitle: string, handle: string | null) => ({
      projectId: ProjectId.make(id),
      projectTitle,
      hubEnabled: true,
      enabled: true,
      handle,
      homeChannelId: null,
      mirrorOutboxMode: "correlated_only" as const,
      users: [],
    });
    setup(
      baseStatus({
        configured: true,
        enabled: true,
        connectionState: "connected",
        hubs: [
          makeHub("project-verify-1", "Pangram Verify", null),
          makeHub("project-verify-2", "Pangram Verify", null),
          makeHub("project-frontend", "Frontend", "web"),
          makeHub("project-web", "Web", null),
        ],
      }),
    );
    await using screen = await render(<ProjectHubSlackSettings />);

    // Trigger summary & collision warnings appear right in the compact header row.
    await expect.element(screen.getByText("pangram-verify:").first()).toBeVisible();
    // Both same-title derived Hubs AND the custom-handle ("web") vs derived ("Web") pair are flagged.
    expect(screen.getByText("Name collision: set a custom handle").elements()).toHaveLength(4);

    // Expanding Advanced reveals the custom prefix handle input with derived placeholder.
    await screen
      .getByRole("button", { name: "Advanced settings for Pangram Verify" })
      .first()
      .click();
    const handleInputs = screen.getByLabelText("Slack handle for Pangram Verify");
    await expect
      .element(handleInputs.first())
      .toHaveAttribute("placeholder", "Default: pangram-verify");
  });

  it("supports 1-click Connect Slack when relay is available with collapsed Advanced Socket Mode fallback", async () => {
    setup(
      baseStatus({
        transportMode: "relay",
        relayAvailable: true,
        tunnelReachable: true,
      }),
    );
    await using screen = await render(<ProjectHubSlackSettings />);

    // Primary 1-click Connect Slack button is visible and Advanced Socket Mode starts collapsed.
    const connectButton = screen.getByRole("button", { name: "Connect Slack" });
    await expect.element(connectButton).toBeVisible();
    const advancedTrigger = screen.getByRole("button", {
      name: /Advanced \/ Self-hosted \(Socket Mode\)/,
    });
    await expect.element(advancedTrigger).toHaveAttribute("aria-expanded", "false");

    // Clicking Connect Slack invokes slackStartOAuth, opens external authorizeUrl, and shows Connecting + Cancel.
    await connectButton.click();
    await expect.element(screen.getByText("Connecting to Slack…")).toBeVisible();
    expect(state.openedExternalUrls).toEqual([
      "https://relay.b3hub.dev/v1/slack/oauth/authorize?t=launch_1",
    ]);
    expect(state.calls.some((call) => call.name === "startOAuth")).toBe(true);

    // Cancel returns cleanly to disconnected.
    await screen.getByRole("button", { name: "Cancel" }).click();
    await expect.element(screen.getByRole("button", { name: "Connect Slack" })).toBeVisible();

    // Expanding Advanced disclosure reveals the BYO Socket Mode form.
    await advancedTrigger.click();
    await expect.element(advancedTrigger).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByRole("button", { name: "Verify & Connect" })).toBeVisible();
  });

  it("shows connected Relay workspace badge with offline tunnel banner and reauth_required Reconnect action", async () => {
    setup(
      baseStatus({
        configured: true,
        enabled: true,
        transportMode: "relay",
        relayAvailable: true,
        tunnelReachable: false,
        connectionState: "connected",
        teamId: "T05PANGRAM",
        teamName: "Pangram Labs",
        appId: "A05B3HUB",
        botUserId: "U05BOT",
        installedByUserId: "U05BEN",
        users: [
          {
            userId: "U05BEN",
            displayName: "Ben",
            addedBy: "slack_oauth",
            addedAt: "2026-12-08T21:55:00.000Z",
          },
        ],
      }),
    );
    await using screen = await render(<ProjectHubSlackSettings />);

    const workspaceTitle = screen.getByText("Pangram Labs");
    await expect.element(workspaceTitle).toBeVisible();
    expect(screen.getByText("T05PANGRAM").query()).toBeNull();
    await expect.element(screen.getByText(/Connected by Ben \(U05BEN\)/)).toBeVisible();
    await expect.element(screen.getByText("Offline", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("T3 Connect tunnel offline")).toBeVisible();
    // P2-5: DM link-code enrollment is hidden in Relay mode; manual Slack User ID input stays available.
    expect(screen.getByRole("button", { name: "Generate link code" }).query()).toBeNull();
    expect(screen.getByText("Authorize yourself via DM").query()).toBeNull();
    await expect.element(screen.getByLabelText("Slack User ID")).toBeVisible();

    // Transition to reauth_required and refresh to verify Reconnect Slack flow.
    state.status = baseStatus({
      configured: true,
      enabled: false,
      transportMode: "relay",
      relayAvailable: true,
      tunnelReachable: true,
      connectionState: "reauth_required",
      reauthReason: "tokens_revoked",
      teamId: "T05PANGRAM",
      teamName: "Pangram Labs",
    });
    await screen.getByRole("button", { name: "Refresh" }).click();
    await expect.element(screen.getByText("Slack needs to be reconnected")).toBeVisible();
    const reconnectButton = screen.getByRole("button", { name: "Reconnect Slack" });
    await expect.element(reconnectButton).toBeVisible();
    await reconnectButton.click();
    await expect.element(screen.getByText("Connecting to Slack…")).toBeVisible();
  });

  it("hides green Connected pill while keeping Refresh accessible next to Disconnect when Relay is healthy", async () => {
    setup(
      baseStatus({
        configured: true,
        enabled: true,
        transportMode: "relay",
        relayAvailable: true,
        tunnelReachable: true,
        connectionState: "connected",
        teamId: "T05PANGRAM",
        teamName: "Pangram Labs",
        installedByUserId: "U05BEN",
        users: [
          {
            userId: "U05BEN",
            displayName: "Ben",
            addedBy: "slack_oauth",
            addedAt: "2026-12-08T21:55:00.000Z",
          },
        ],
      }),
    );
    await using screen = await render(<ProjectHubSlackSettings />);

    await expect.element(screen.getByText("Pangram Labs")).toBeVisible();
    await expect.element(screen.getByText(/Connected by Ben \(U05BEN\)/)).toBeVisible();
    expect(screen.getByText("Connected", { exact: true }).query()).toBeNull();
    expect(screen.getByText("T05PANGRAM").query()).toBeNull();

    const refreshButton = screen.getByRole("button", { name: "Refresh" });
    const disconnectButton = screen.getByRole("button", { name: "Disconnect" });
    await expect.element(refreshButton).toBeVisible();
    await expect.element(disconnectButton).toBeVisible();
    expect(refreshButton.element().parentElement).toBe(disconnectButton.element().parentElement);

    // Refreshing from the healthy relay card picks up a later tunnel drop without leaving Settings.
    state.status = baseStatus({
      configured: true,
      enabled: true,
      transportMode: "relay",
      relayAvailable: true,
      tunnelReachable: false,
      connectionState: "connected",
      teamId: "T05PANGRAM",
      teamName: "Pangram Labs",
      installedByUserId: "U05BEN",
    });
    await refreshButton.click();
    await expect.element(screen.getByText("T3 Connect tunnel offline")).toBeVisible();
    await expect.element(screen.getByText("Offline", { exact: true })).toBeVisible();
  });
});
