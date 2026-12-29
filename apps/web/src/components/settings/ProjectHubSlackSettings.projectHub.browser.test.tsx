import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProjectHubRequestError, type ProjectHubSlackStatus } from "@t3tools/contracts/projectHub";
import * as Cause from "effect/Cause";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ProjectHubSlackSettings } from "./ProjectHubSlackSettings";

const envId = EnvironmentId.make("env-local");
const projectAlpha = ProjectId.make("project-alpha");
const projectBeta = ProjectId.make("project-beta");

const state = vi.hoisted(() => ({
  status: null as ProjectHubSlackStatus | null,
  directory: {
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
  calls: [] as Array<{ readonly name: string; readonly input: unknown }>,
  runners: new Map<string, (payload: { readonly input: unknown }) => Promise<unknown>>(),
  pendingUpdateUsersGate: null as {
    readonly promise: Promise<void>;
    readonly resolve: () => void;
  } | null,
  nextCreateUserGroupError: null as {
    readonly field: string;
    readonly message: string;
  } | null,
  nextCreateUserGroupWarning: null as string | null,
}));

vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: (() => ({
    shell: {
      openExternal: async () => undefined,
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
  const mockPermAtom = { __slackPermsMockPermAtom: true } as never;
  const stubCmd = <T extends object>(cmd: T, name: string): T => ({
    ...cmd,
    __slackPermsMockName: name,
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
      atom !== null && typeof atom === "object" && "__slackPermsMockPermAtom" in atom
        ? true
        : actual.useAtomValue(atom as never)) as typeof actual.useAtomValue,
  };
});

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { readonly __slackPermsMockName?: string }) => {
    const name = command.__slackPermsMockName ?? "unknown";
    if (!state.runners.has(name)) {
      state.runners.set(name, async (payload: { readonly input: unknown }) => {
        state.calls.push({ name, input: payload.input });
        if (name === "listDirectory") {
          return {
            _tag: "Success",
            value: state.directory,
          };
        }
        if (name === "startOAuth") {
          return {
            _tag: "Success",
            value: {
              authorizeUrl: "https://relay.b3hub.dev/v1/slack/oauth/authorize?t=upgrade_1",
              expiresAt: "2099-01-01T00:00:00.000Z",
              status: state.status,
            },
          };
        }
        if (name === "createUserGroup") {
          if (state.nextCreateUserGroupError !== null) {
            const err = state.nextCreateUserGroupError;
            state.nextCreateUserGroupError = null;
            return {
              _tag: "Failure",
              cause: Cause.fail(
                new ProjectHubRequestError({
                  code: "invalid_request",
                  field: err.field,
                  message: err.message,
                }),
              ),
            };
          }
          const input = payload.input as {
            readonly projectId: ProjectId;
            readonly name: string;
            readonly handle: string;
          };
          const created = {
            id: "S09CREATED",
            handle: input.handle,
            name: input.name,
            userCount: 0,
          };
          state.directory = {
            ...state.directory,
            userGroups: [...state.directory.userGroups, created],
          };
          state.status = {
            ...state.status!,
            hubs: state.status!.hubs.map((hub) =>
              hub.projectId === input.projectId
                ? { ...hub, enabled: true, aliasSubteamId: created.id }
                : hub,
            ),
          };
          const routingSyncWarning = state.nextCreateUserGroupWarning;
          state.nextCreateUserGroupWarning = null;
          return {
            _tag: "Success",
            value: {
              userGroup: created,
              status: state.status,
              ...(routingSyncWarning !== null ? { routingSyncWarning } : {}),
            },
          };
        }
        if (name === "updateUsers") {
          if (state.pendingUpdateUsersGate !== null) {
            await state.pendingUpdateUsersGate.promise;
          }
          const input = payload.input as {
            readonly action: "add" | "remove" | "add_hub_collaborator" | "remove_hub_collaborator";
            readonly userId: string;
            readonly displayName?: string;
            readonly projectId?: ProjectId;
          };
          if (
            input.action === "add_hub_collaborator" ||
            input.action === "remove_hub_collaborator"
          ) {
            state.status = {
              ...state.status!,
              hubs: state.status!.hubs.map((hub) => {
                if (hub.projectId !== input.projectId || hub.users === undefined) return hub;
                if (input.action === "add_hub_collaborator") {
                  const nextUser = {
                    userId: input.userId.trim().toUpperCase(),
                    displayName: input.displayName?.trim() || input.userId.trim().toUpperCase(),
                    role: "chat" as const,
                    addedBy: "settings",
                    addedAt: "2026-12-09T16:30:00.000Z",
                  };
                  return {
                    ...hub,
                    users: [...hub.users.filter((u) => u.userId !== nextUser.userId), nextUser],
                  };
                }
                return {
                  ...hub,
                  users: hub.users.filter((u) => u.userId !== input.userId),
                };
              }),
            };
          }
        }
        return { _tag: "Success", value: state.status };
      });
    }
    return state.runners.get(name)!;
  }) as never,
}));

describe("ProjectHubSlackSettings per-Hub collaborators", () => {
  it("labels Environment admins (all Hubs) and manages per-Hub chat-only collaborators inline", async () => {
    state.calls = [];
    state.status = {
      configured: true,
      enabled: true,
      transportMode: "relay",
      relayAvailable: true,
      tunnelReachable: true,
      connectionState: "connected",
      copiedStateBlocked: false,
      policyDeniedBy: null,
      teamId: "T05PANGRAM",
      teamName: "Pangram Labs",
      appId: "A05B3HUB",
      botUserId: "U05BOT",
      installedByUserId: "U05BEN",
      reauthReason: null,
      appTokenLast4: null,
      botTokenLast4: null,
      numConnections: 1,
      multiConnectionWarning: false,
      lastError: null,
      lastConnectedAt: "2026-12-09T16:00:00.000Z",
      users: [
        {
          userId: "U05BEN",
          displayName: "Ben",
          addedBy: "slack_oauth",
          addedAt: "2026-12-09T16:00:00.000Z",
        },
      ],
      hubs: [
        {
          projectId: projectAlpha,
          projectTitle: "Alpha Hub",
          hubEnabled: true,
          enabled: true,
          handle: "alpha",
          homeChannelId: null,
          mirrorOutboxMode: "correlated_only",
          users: [
            {
              userId: "U02BOB",
              displayName: "Bob",
              role: "chat",
              addedBy: "settings",
              addedAt: "2026-12-09T16:10:00.000Z",
            },
          ],
        },
        {
          projectId: projectBeta,
          projectTitle: "Beta Hub",
          hubEnabled: true,
          enabled: false,
          handle: "beta",
          homeChannelId: null,
          mirrorOutboxMode: "correlated_only",
          users: [],
        },
      ],
      pendingLinkCode: null,
      manifestYaml: "display_information:\n  name: B3 Project Hub\n",
      createAppUrl: "https://api.slack.com/apps?new_app=1",
    };

    await using screen = await render(<ProjectHubSlackSettings />);

    // Top-level section is labeled Environment admins (all Hubs).
    await expect.element(screen.getByText("Environment admins (all Hubs)")).toBeVisible();

    // Enabled Hub shows flat hairline collaborators subsection; disabled Hub collapses to header row only.
    const alphaSection = screen.container.querySelector<HTMLElement>(
      `[data-slack-hub-collaborators="${projectAlpha}"]`,
    );
    expect(alphaSection).not.toBeNull();
    expect(alphaSection?.querySelector("div.rounded-lg.border")).toBeNull();
    expect(
      screen.container.querySelector(`[data-slack-hub-collaborators="${projectBeta}"]`),
    ).toBeNull();
    const betaRow = screen.container.querySelector<HTMLElement>(
      `[data-slack-hub-row="${projectBeta}"]`,
    );
    expect(betaRow?.querySelector('input:not([type="checkbox"])')).toBeNull();

    await expect.element(screen.getByText("Project collaborators")).toBeVisible();
    await expect.element(screen.getByText("Bob")).toBeVisible();
    // Raw Slack UID is hidden inline (available in tooltip on hover only).
    expect(screen.getByText("U02BOB").query()).toBeNull();
    expect(
      screen.container.querySelector('[data-slack-hub-collaborator-id="U02BOB"]')?.textContent,
    ).not.toContain("U02BOB");

    // Add a collaborator to Alpha Hub via inline inputs.
    await userEvent.type(
      screen.getByLabelText("Collaborator Slack User ID for Alpha Hub"),
      "U03CAROL",
    );
    await userEvent.type(screen.getByLabelText("Collaborator name for Alpha Hub"), "Carol");
    await screen.getByRole("button", { name: "Add", exact: true }).click();

    await expect.element(screen.getByText("Carol")).toBeVisible();
    expect(state.calls.filter((c) => c.name === "updateUsers").at(-1)?.input).toEqual({
      projectId: projectAlpha,
      action: "add_hub_collaborator",
      userId: "U03CAROL",
      displayName: "Carol",
    });

    // Inputs clear after successful add.
    await expect
      .element(screen.getByLabelText("Collaborator Slack User ID for Alpha Hub"))
      .toHaveValue("");
    await expect.element(screen.getByLabelText("Collaborator name for Alpha Hub")).toHaveValue("");

    // Remove Bob from Alpha Hub.
    await screen.getByRole("button", { name: "Remove collaborator U02BOB from Alpha Hub" }).click();
    expect(state.calls.filter((c) => c.name === "updateUsers").at(-1)?.input).toEqual({
      projectId: projectAlpha,
      action: "remove_hub_collaborator",
      userId: "U02BOB",
    });
    expect(screen.container.querySelector('[data-slack-hub-collaborator-id="U02BOB"]')).toBeNull();
    expect(
      screen.container.querySelector('[data-slack-hub-collaborator-id="U03CAROL"]'),
    ).not.toBeNull();
  });

  it("hides collaborator mutations when an older server omits hub.users", async () => {
    state.calls = [];
    state.pendingUpdateUsersGate = null;
    state.status = {
      configured: true,
      enabled: true,
      transportMode: "relay",
      relayAvailable: true,
      tunnelReachable: true,
      connectionState: "connected",
      copiedStateBlocked: false,
      policyDeniedBy: null,
      teamId: "T05PANGRAM",
      teamName: "Pangram Labs",
      appId: "A05B3HUB",
      botUserId: "U05BOT",
      installedByUserId: "U05BEN",
      reauthReason: null,
      appTokenLast4: null,
      botTokenLast4: null,
      numConnections: 1,
      multiConnectionWarning: false,
      lastError: null,
      lastConnectedAt: "2026-12-09T16:00:00.000Z",
      users: [],
      hubs: [
        {
          projectId: projectAlpha,
          projectTitle: "Alpha Hub",
          hubEnabled: true,
          enabled: true,
          handle: "alpha",
          homeChannelId: null,
          mirrorOutboxMode: "correlated_only",
        },
      ],
      pendingLinkCode: null,
      manifestYaml: "display_information:\n  name: B3 Project Hub\n",
      createAppUrl: "https://api.slack.com/apps?new_app=1",
    };

    await using screen = await render(<ProjectHubSlackSettings />);

    await expect
      .element(screen.getByText("Update this environment to manage project collaborators."))
      .toBeVisible();
    expect(
      screen.container.querySelector(
        'input[aria-label="Collaborator Slack User ID for Alpha Hub"]',
      ),
    ).toBeNull();
  });

  it("allows revoking saved collaborators while disconnected/reauth_required and disables Hub Save during in-flight collaborator mutations", async () => {
    state.calls = [];
    let releaseGate!: () => void;
    const gatePromise = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    state.pendingUpdateUsersGate = { promise: gatePromise, resolve: releaseGate };
    state.status = {
      configured: true,
      enabled: false,
      transportMode: "relay",
      relayAvailable: true,
      tunnelReachable: true,
      connectionState: "reauth_required",
      copiedStateBlocked: false,
      policyDeniedBy: null,
      teamId: "T05PANGRAM",
      teamName: "Pangram Labs",
      appId: "A05B3HUB",
      botUserId: "U05BOT",
      installedByUserId: "U05BEN",
      reauthReason: "tokens_revoked",
      appTokenLast4: null,
      botTokenLast4: null,
      numConnections: 0,
      multiConnectionWarning: false,
      lastError: null,
      lastConnectedAt: "2026-12-09T16:00:00.000Z",
      users: [],
      hubs: [
        {
          projectId: projectAlpha,
          projectTitle: "Alpha Hub",
          hubEnabled: true,
          enabled: true,
          handle: "alpha",
          homeChannelId: null,
          mirrorOutboxMode: "correlated_only",
          users: [
            {
              userId: "U02BOB",
              displayName: "Bob",
              role: "chat",
              addedBy: "settings",
              addedAt: "2026-12-09T16:10:00.000Z",
            },
          ],
        },
      ],
      pendingLinkCode: null,
      manifestYaml: "display_information:\n  name: B3 Project Hub\n",
      createAppUrl: "https://api.slack.com/apps?new_app=1",
    };

    await using screen = await render(<ProjectHubSlackSettings />);

    // Collaborator list is visible even when Slack is in reauth_required state.
    await expect.element(screen.getByText("Bob")).toBeVisible();
    // Save button stays hidden until the Hub row is dirty.
    expect(screen.getByRole("button", { name: "Save", exact: true }).query()).toBeNull();

    // Expand Advanced and dirty the Hub row so its header Save button appears & enables.
    await screen.getByRole("button", { name: "Advanced settings for Alpha Hub" }).click();
    const handleInput = screen.getByLabelText("Slack handle for Alpha Hub");
    await userEvent.type(handleInput, "-v2");
    const saveButton = screen.getByRole("button", { name: "Save", exact: true });
    await expect.element(saveButton).toBeEnabled();

    // Start revoking Bob (held by gate) -> Save button must immediately disable while busyAction !== null.
    await screen.getByRole("button", { name: "Remove collaborator U02BOB from Alpha Hub" }).click();
    await expect.element(saveButton).toBeDisabled();

    // Release gate -> Bob is removed and Save re-enables.
    releaseGate();
    state.pendingUpdateUsersGate = null;

    await expect.element(saveButton).toBeEnabled();
    expect(state.calls.filter((c) => c.name === "updateUsers").at(-1)?.input).toEqual({
      projectId: projectAlpha,
      action: "remove_hub_collaborator",
      userId: "U02BOB",
    });
    expect(screen.container.querySelector('[data-slack-hub-collaborator-id="U02BOB"]')).toBeNull();
  });

  it("renders scope upgrade banner, searchable people/group/channel pickers, 4-mode access policy, persona fields, and conflict alerts", async () => {
    state.calls = [];
    state.pendingUpdateUsersGate = null;
    state.directory = {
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
      userGroups: [
        {
          id: "S09GROWTH1",
          handle: "hub-growth",
          name: "Growth Hub",
          userCount: 3,
        },
      ],
      channels: [
        {
          id: "C09GROWTH1",
          name: "growth-general",
          isPrivate: false,
        },
      ],
      fetchedAt: "2026-12-22T20:00:00.000Z",
    };
    state.status = {
      configured: true,
      enabled: true,
      transportMode: "relay",
      relayAvailable: true,
      tunnelReachable: true,
      connectionState: "connected",
      copiedStateBlocked: false,
      policyDeniedBy: null,
      teamId: "T05PANGRAM",
      teamName: "Pangram Labs",
      appId: "A05B3HUB",
      botUserId: "U05BOT",
      installedByUserId: "U05BEN",
      reauthReason: null,
      needsScopeUpgrade: true,
      capabilities: {
        customPersona: false,
        userGroups: false,
        channelPicker: false,
      },
      routingConflicts: [
        {
          kind: "shared_channel",
          key: "C09GROWTH1",
          reason: "Channel C09GROWTH1 is already claimed by another environment.",
        },
      ],
      appTokenLast4: null,
      botTokenLast4: null,
      numConnections: 0,
      multiConnectionWarning: false,
      lastError: null,
      lastConnectedAt: "2026-12-22T20:00:00.000Z",
      users: [],
      hubs: [
        {
          projectId: projectAlpha,
          projectTitle: "Alpha Hub",
          hubEnabled: true,
          enabled: true,
          handle: "alpha",
          homeChannelId: "C09GROWTH1",
          mirrorOutboxMode: "correlated_only",
          users: [],
          accessPolicy: { mode: "selected", userGroupIds: [] },
          sharedHomeChannel: true,
          aliasSubteamId: null,
          personaName: null,
          personaEmoji: null,
        },
      ],
      pendingLinkCode: null,
      manifestYaml: "display_information:\n  name: B3 Project Hub\n",
      createAppUrl: "https://api.slack.com/apps?new_app=1",
    };

    await using screen = await render(<ProjectHubSlackSettings />);

    // 1-click scope upgrade banner is visible and calls startOAuth.
    await expect.element(screen.getByText("Upgrade Slack permissions")).toBeVisible();
    await screen.getByRole("button", { name: "Upgrade permissions", exact: true }).click();
    expect(state.calls.some((c) => c.name === "startOAuth")).toBe(true);

    // Routing conflict alert renders clearly.
    await expect.element(screen.getByText("Routing conflict")).toBeVisible();
    await expect
      .element(screen.getByText("Channel C09GROWTH1 is already claimed by another environment."))
      .toBeVisible();

    // Searchable People Picker displays Guest badge and adds collaborator on click.
    await userEvent.type(screen.getByLabelText("Search collaborators for Alpha Hub"), "alex");
    await expect.element(screen.getByText("Guest")).toBeVisible();
    await screen.getByText("Alex Rivera").click();
    expect(state.calls.filter((c) => c.name === "updateUsers").at(-1)?.input).toEqual({
      projectId: projectAlpha,
      action: "add_hub_collaborator",
      userId: "U04ALEX01",
      displayName: "Alex Rivera",
    });

    // Searchable @group trigger picker + persona fields (inside Advanced) save cleanly via header Save.
    await userEvent.type(screen.getByLabelText("Search @group trigger for Alpha Hub"), "growth");
    await screen.getByText("@hub-growth").click();
    await screen.getByRole("button", { name: "Advanced settings for Alpha Hub" }).click();
    await userEvent.type(screen.getByLabelText("Slack display name for Alpha Hub"), "Growth Bot");
    await userEvent.type(screen.getByLabelText("Slack emoji for Alpha Hub"), ":rocket:");
    await screen.getByRole("button", { name: "Save", exact: true }).click();
    expect(state.calls.filter((c) => c.name === "updateHub").at(-1)?.input).toMatchObject({
      projectId: projectAlpha,
      aliasSubteamId: "S09GROWTH1",
      personaName: "Growth Bot",
      personaEmoji: ":rocket:",
    });

    state.directory = {
      users: [],
      userGroups: [],
      channels: [],
      fetchedAt: "2026-12-22T20:00:00.000Z",
    };
  });

  it("auto-refreshes status and directory after permission upgrade, keeps raw ID chips when absent from directory, and locks shared channel switch under shared_channel policy", async () => {
    state.calls = [];
    state.pendingUpdateUsersGate = null;
    state.directory = {
      users: [],
      userGroups: [{ id: "S09OTHER01", handle: "other-group", name: "Other", userCount: 1 }],
      channels: [{ id: "C09OTHER01", name: "other-channel", isPrivate: false }],
      fetchedAt: "2026-12-22T20:00:00.000Z",
    };
    state.status = {
      configured: true,
      enabled: true,
      transportMode: "relay",
      relayAvailable: true,
      tunnelReachable: true,
      connectionState: "connected",
      copiedStateBlocked: false,
      policyDeniedBy: null,
      teamId: "T05PANGRAM",
      teamName: "Pangram Labs",
      appId: "A05B3HUB",
      botUserId: "U05BOT",
      installedByUserId: "U05BEN",
      reauthReason: null,
      needsScopeUpgrade: true,
      capabilities: {
        customPersona: false,
        userGroups: false,
        channelPicker: false,
      },
      appTokenLast4: null,
      botTokenLast4: null,
      numConnections: 0,
      multiConnectionWarning: false,
      lastError: null,
      lastConnectedAt: "2026-12-22T20:00:00.000Z",
      users: [],
      hubs: [
        {
          projectId: projectAlpha,
          projectTitle: "Alpha Hub",
          hubEnabled: true,
          enabled: true,
          handle: "alpha",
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
      pendingLinkCode: null,
      manifestYaml: "display_information:\n  name: B3 Project Hub\n",
      createAppUrl: "https://api.slack.com/apps?new_app=1",
    };

    await using screen = await render(<ProjectHubSlackSettings />);

    // Opus P2-3: Configured IDs absent from directory still render (trigger chip visible; home channel inside Advanced).
    await expect.element(screen.getByText("S99MISSING1").first()).toBeVisible();
    await screen.getByRole("button", { name: "Advanced settings for Alpha Hub" }).click();
    await expect.element(screen.getByText("C99MISSING1")).toBeVisible();

    // Opus P2-1: Shared Hub channel switch is checked and disabled under shared_channel mode.
    const sharedSwitch = screen.getByLabelText("Shared Hub channel for Alpha Hub");
    await expect.element(sharedSwitch).toBeDisabled();
    await expect.element(sharedSwitch).toHaveAttribute("aria-checked", "true");

    // Opus P2-2: Click Upgrade permissions while connected -> window focus refreshes status -> capabilities turn on -> force-refreshes directory!
    await screen.getByRole("button", { name: "Upgrade permissions", exact: true }).click();
    state.status = {
      ...state.status,
      needsScopeUpgrade: false,
      capabilities: {
        customPersona: true,
        userGroups: true,
        userGroupsWrite: true,
        channelPicker: true,
      },
    };
    window.dispatchEvent(new Event("focus"));

    await expect
      .poll(() =>
        state.calls.some(
          (call) =>
            call.name === "listDirectory" &&
            typeof call.input === "object" &&
            call.input !== null &&
            (call.input as { readonly refresh?: boolean }).refresh === true,
        ),
      )
      .toBe(true);

    state.directory = {
      users: [],
      userGroups: [],
      channels: [],
      fetchedAt: "2026-12-22T20:00:00.000Z",
    };
  });

  it("supports 1-click Create @group, missing-scope upgrade prompt, error mapping, and empty home-channel warning with shortcut", async () => {
    state.calls = [];
    state.nextCreateUserGroupError = null;
    state.directory = {
      users: [],
      userGroups: [
        { id: "S09EXIST01", handle: "existing-hub", name: "Existing Hub", userCount: 0 },
      ],
      channels: [{ id: "C09GEN001", name: "general", isPrivate: false }],
      fetchedAt: "2026-12-29T20:00:00.000Z",
    };
    state.status = {
      configured: true,
      enabled: true,
      transportMode: "relay",
      relayAvailable: true,
      tunnelReachable: true,
      connectionState: "connected",
      copiedStateBlocked: false,
      policyDeniedBy: null,
      teamId: "T05PANGRAM",
      teamName: "Pangram Labs",
      appId: "A05B3HUB",
      botUserId: "U05BOT",
      installedByUserId: "U05BEN",
      reauthReason: null,
      needsScopeUpgrade: false,
      capabilities: {
        customPersona: true,
        userGroups: true,
        userGroupsWrite: true,
        channelPicker: true,
      },
      appTokenLast4: null,
      botTokenLast4: null,
      numConnections: 0,
      multiConnectionWarning: false,
      lastError: null,
      lastConnectedAt: "2026-12-29T20:00:00.000Z",
      users: [],
      hubs: [
        {
          projectId: projectAlpha,
          projectTitle: "Alpha Hub",
          hubEnabled: true,
          enabled: true,
          handle: "alpha",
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
      pendingLinkCode: null,
      manifestYaml: "display_information:\n  name: B3 Project Hub\n",
      createAppUrl: "https://api.slack.com/apps?new_app=1",
    };

    await using screen = await render(<ProjectHubSlackSettings />);

    // Bug 3: shared_channel without homeChannelId shows inline warning + 1-click "Set home channel" opening Advanced.
    await expect.element(screen.getByText("Home channel required")).toBeVisible();
    await screen.getByRole("button", { name: "Set home channel" }).click();
    await expect.element(screen.getByLabelText("Search home channel for Alpha Hub")).toBeVisible();

    // Error mapping: paid_teams_only, permission_denied, and handle_already_exists.
    await screen.getByRole("button", { name: "Create @alpha" }).click();
    const handleInput = screen.getByLabelText("New Slack @group handle for Alpha Hub");
    await expect.element(handleInput).toHaveValue("alpha");

    state.nextCreateUserGroupError = {
      field: "slackUserGroup:paid_teams_only",
      message: "Slack User Groups require a paid Slack plan.",
    };
    await screen.getByRole("button", { name: "Create group" }).click();
    await expect
      .element(screen.getByText("Slack User Groups require a paid Slack plan."))
      .toBeVisible();

    state.nextCreateUserGroupError = {
      field: "slackUserGroup:permission_denied",
      message: "Restricted.",
    };
    await screen.getByRole("button", { name: "Create group" }).click();
    await expect
      .element(
        screen.getByText(
          "Your Slack workspace restricts User Group creation. Ask a Slack admin to create it or pick an existing group.",
        ),
      )
      .toBeVisible();

    // handle_already_exists offers 1-click "Use @existing-hub" when found in directory.
    await userEvent.clear(handleInput);
    await userEvent.type(handleInput, "existing-hub");
    state.nextCreateUserGroupError = {
      field: "slackUserGroup:handle_already_exists",
      message: "Already exists.",
    };
    await screen.getByRole("button", { name: "Create group" }).click();
    await expect.element(screen.getByRole("button", { name: "Use @existing-hub" })).toBeVisible();

    // Happy path with name_already_exists retry (P2-6) + routingSyncWarning retry (P2-2):
    await userEvent.clear(handleInput);
    await userEvent.type(handleInput, "alpha-team");
    state.nextCreateUserGroupError = {
      field: "slackUserGroup:name_already_exists",
      message: "Name already exists.",
    };
    await screen.getByRole("button", { name: "Create group" }).click();
    const nameInput = screen.getByLabelText("New Slack @group name for Alpha Hub");
    await expect.element(nameInput).toHaveValue("Alpha Hub");
    await userEvent.clear(nameInput);
    await userEvent.type(nameInput, "Alpha Engineering");

    state.nextCreateUserGroupWarning =
      "Created and bound @alpha-team (S09CREATED), but syncing routing with B3 Relay failed.";
    await screen.getByRole("button", { name: "Create group" }).click();

    expect(state.calls.filter((c) => c.name === "createUserGroup").at(-1)?.input).toEqual({
      projectId: projectAlpha,
      name: "Alpha Engineering",
      handle: "alpha-team",
    });
    await expect.element(screen.getByText("@alpha-team").first()).toBeVisible();
    await expect.element(screen.getByText("Routing sync incomplete")).toBeVisible();

    // P2-1: Dirtying the Hub disables Retry sync so it never implicitly saves unsaved access/config changes.
    const prefixInput = screen.getByLabelText("Slack handle for Alpha Hub");
    await userEvent.type(prefixInput, "-unsaved");
    await expect.element(screen.getByRole("button", { name: "Retry sync" })).toBeDisabled();
    await userEvent.clear(prefixInput);
    await userEvent.type(prefixInput, "alpha");
    await expect.element(screen.getByRole("button", { name: "Retry sync" })).toBeEnabled();

    await screen.getByRole("button", { name: "Retry sync" }).click();
    await expect.poll(() => state.calls.some((c) => c.name === "updateHub")).toBe(true);
    await expect.element(screen.getByText("Routing sync incomplete")).not.toBeInTheDocument();

    state.directory = {
      users: [],
      userGroups: [],
      channels: [],
      fetchedAt: "2026-12-22T20:00:00.000Z",
    };
  });

  it("blocks Create while dirty (P1-2), gates mixed-version/BYO capabilities (P2-4), and keeps manual collaborator ID in Advanced (P2-5)", async () => {
    state.calls = [];
    state.nextCreateUserGroupError = null;
    state.nextCreateUserGroupWarning = null;
    state.directory = {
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
    state.status = {
      configured: true,
      enabled: true,
      transportMode: "relay",
      relayAvailable: true,
      tunnelReachable: true,
      connectionState: "connected",
      copiedStateBlocked: false,
      policyDeniedBy: null,
      teamId: "T05PANGRAM",
      teamName: "Pangram Labs",
      appId: "A05B3HUB",
      botUserId: "U05BOT",
      installedByUserId: "U05BEN",
      reauthReason: null,
      needsScopeUpgrade: false,
      capabilities: {
        customPersona: true,
        userGroups: true,
        userGroupsWrite: true,
        channelPicker: true,
      },
      appTokenLast4: null,
      botTokenLast4: null,
      numConnections: 0,
      multiConnectionWarning: false,
      lastError: null,
      lastConnectedAt: "2026-12-29T20:00:00.000Z",
      users: [],
      hubs: [
        {
          projectId: projectAlpha,
          projectTitle: "Alpha Hub",
          hubEnabled: true,
          enabled: true,
          handle: "alpha",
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
      pendingLinkCode: null,
      manifestYaml: "display_information:\n  name: B3 Project Hub\n",
      createAppUrl: "https://api.slack.com/apps?new_app=1",
    };

    {
      await using screen = await render(<ProjectHubSlackSettings />);

      // P1-2: Editing Advanced prefix handle dirties the row -> disables Create with "Save pending changes first."
      await screen.getByRole("button", { name: "Advanced settings for Alpha Hub" }).click();
      await userEvent.type(screen.getByLabelText("Slack handle for Alpha Hub"), "-v2");
      await expect.element(screen.getByRole("button", { name: "Create @alpha-v2" })).toBeDisabled();
      await expect.element(screen.getByText("Save pending changes first.")).toBeVisible();

      // P2-5: Manual collaborator ID fallback stays reachable inside Advanced even when directory has users.
      await userEvent.type(
        screen.getByLabelText("Manual collaborator Slack User ID for Alpha Hub"),
        "U99LARGE1",
      );
      await screen.getByRole("button", { name: "Add", exact: true }).click();
      expect(state.calls.some((c) => c.name === "updateUsers")).toBe(true);
    }

    // P2-4a: capabilities.userGroupsWrite === undefined (older server) hides both Create and Upgrade.
    state.status = {
      ...state.status,
      capabilities: {
        customPersona: true,
        userGroups: true,
        channelPicker: true,
      },
    };
    {
      await using screen = await render(<ProjectHubSlackSettings />);
      await expect
        .element(screen.getByRole("button", { name: /Create @/ }))
        .not.toBeInTheDocument();
      await expect
        .element(screen.getByRole("button", { name: "Upgrade permissions to create @group" }))
        .not.toBeInTheDocument();
    }

    // P2-4b: BYO Socket Mode with userGroupsWrite === false shows manifest note, NOT Relay OAuth upgrade button.
    state.status = {
      ...state.status,
      transportMode: "socket_mode",
      capabilities: {
        customPersona: true,
        userGroups: true,
        userGroupsWrite: false,
        channelPicker: true,
      },
    };
    {
      await using screen = await render(<ProjectHubSlackSettings />);
      await expect
        .element(screen.getByText(/to your Slack app manifest to create @group triggers\./))
        .toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: "Upgrade permissions to create @group" }))
        .not.toBeInTheDocument();
    }

    state.directory = {
      users: [],
      userGroups: [],
      channels: [],
      fetchedAt: "2026-12-22T20:00:00.000Z",
    };
  });
});
