import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  clipRelayHeadline,
  formatRelayChildrenSummary,
  MAX_RELAY_CHILD_TITLE_LENGTH,
  RelayAgentActivityPublishRequest,
  RelayAgentActivityState,
  RELAY_SLACK_ALLOWED_API_METHODS,
  RELAY_SLACK_FILE_DOWNLOAD_MAX_BYTES,
  RelaySlackDirectoryResponse,
  RelaySlackFileDownloadRequest,
  RelaySlackStatusResponse,
  RelaySlackSyncRoutingRequest,
  RelaySlackSyncRoutingResponse,
  relayChoiceNotificationBody,
  sanitizeRelayChildrenSummary,
} from "./relay.ts";

const decodeStateExit = Schema.decodeUnknownExit(RelayAgentActivityState);
const decodeState = Schema.decodeUnknownSync(RelayAgentActivityState);
// A relay deployed before actions and children existed decodes with these.
const {
  actions: _actions,
  actionTarget: _actionTarget,
  children: _children,
  ...legacyFields
} = RelayAgentActivityState.fields;
const LegacyState = Schema.Struct(legacyFields);
const decodeLegacyState = Schema.decodeUnknownSync(LegacyState);
const decodeLegacyRequest = Schema.decodeUnknownSync(
  Schema.Struct({
    ...RelayAgentActivityPublishRequest.fields,
    state: Schema.NullOr(LegacyState),
  }),
);

describe("agent activity actions", () => {
  const plain = {
    environmentId: "env",
    threadId: "thread",
    projectTitle: "Project",
    threadTitle: "Coordinator · Project",
    phase: "waiting_for_input",
    headline: "Ship it?",
    modelTitle: "model",
    updatedAt: "2026-11-30T00:00:00.000Z",
    deepLink: "/project-hub/env/project/overview",
  };
  const withActions = {
    ...plain,
    actions: [
      { id: "yes", label: "Yes" },
      { id: "no", label: "No" },
    ],
    actionTarget: { projectId: "project", outboxId: "outbox-1", revision: 0 },
  };

  it("decodes rows from servers that predate actions", () => {
    expect(decodeState(plain)).toEqual(plain);
  });

  it("accepts two to four actions only", () => {
    expect(decodeState(withActions)).toEqual(withActions);
    for (const count of [1, 5]) {
      const actions = Array.from({ length: count }, (_, index) => ({
        id: `x${index}`,
        label: "X",
      }));
      expect(decodeStateExit({ ...withActions, actions })._tag).toBe("Failure");
    }
  });

  it("still verifies on a relay that predates actions", () => {
    // The relay compares the signed proof's state with the request's, each decoded on its side.
    const request = decodeLegacyRequest({ state: withActions, proof: "jwt" });
    expect(request.state).toEqual(plain);
    expect(decodeLegacyState(withActions)).toEqual(request.state);
  });
});

describe("relayChoiceNotificationBody", () => {
  it("letters each option under the headline, shortening long text", () => {
    expect(relayChoiceNotificationBody("Ship it?", ["Yes", "No"])).toBe("Ship it?\nA. Yes\nB. No");
    const body = relayChoiceNotificationBody(clipRelayHeadline("Q".repeat(300), ""), [
      `1${"x".repeat(199)}`,
      "No",
    ]);
    expect(body?.split("\n").map((line) => line.length)).toEqual([120, 63, 5]);
  });

  it("keeps each option on its own line, so a label cannot pass for another letter", () => {
    expect(relayChoiceNotificationBody("Ship\nit?", ["Yes\nB. Delete prod", "No\r\n"])).toBe(
      "Ship it?\nA. Yes B. Delete prod\nB. No",
    );
  });

  it("refuses options that read the same once shortened, and counts it cannot letter", () => {
    const prefix = "Deploy the release candidate after the migration finishes to ";
    expect(relayChoiceNotificationBody("Where?", [`${prefix}production`, `${prefix}staging`])).toBe(
      null,
    );
    expect(relayChoiceNotificationBody("Pick", ["only"])).toBeNull();
    expect(relayChoiceNotificationBody("Pick", ["a", "b", "c", "d", "e"])).toBeNull();
  });
});

describe("agent activity children summary", () => {
  const plain = {
    environmentId: "env",
    threadId: "thread",
    projectTitle: "Project",
    threadTitle: "Coordinator · Project",
    phase: "running",
    headline: "Coordinator is working",
    modelTitle: "model",
    updatedAt: "2026-11-30T00:00:00.000Z",
    deepLink: "/project-hub/env/project/overview",
  };
  const withChildren = {
    ...plain,
    children: {
      activeCount: 3,
      titles: ["#72 (desktop self-update)", "#65 (i18n regen)", "#80 (branding)"],
      waitingCount: 1,
    },
  };

  it("decodes valid children summaries and still verifies on relays that predate children", () => {
    expect(decodeState(withChildren)).toEqual(withChildren);
    const request = decodeLegacyRequest({ state: withChildren, proof: "jwt" });
    expect(request.state).toEqual(plain);
    expect(decodeLegacyState(withChildren)).toEqual(request.state);
  });

  it("rejects out-of-bounds child counts, title counts, waiting request ids, and title lengths", () => {
    expect(
      decodeStateExit({
        ...plain,
        children: { activeCount: 0, titles: [], waitingCount: 0 },
      })._tag,
    ).toBe("Failure");
    expect(
      decodeStateExit({
        ...plain,
        children: { activeCount: 1, titles: ["one"], waitingCount: 2 },
      })._tag,
    ).toBe("Failure");
    expect(
      decodeStateExit({
        ...plain,
        children: { activeCount: 1, titles: ["one", "two"], waitingCount: 0 },
      })._tag,
    ).toBe("Failure");
    expect(
      decodeStateExit({
        ...plain,
        children: { activeCount: 2, titles: ["one", "two", "three"], waitingCount: 0 },
      })._tag,
    ).toBe("Failure");
    expect(
      decodeStateExit({
        ...plain,
        children: { activeCount: 4, titles: ["a", "b", "c", "d"], waitingCount: 0 },
      })._tag,
    ).toBe("Failure");
    expect(
      decodeStateExit({
        ...plain,
        children: {
          activeCount: 1,
          titles: ["one"],
          waitingCount: 0,
          waitingRequestIds: ["req-1"],
        },
      })._tag,
    ).toBe("Failure");
    expect(
      decodeStateExit({
        ...plain,
        children: {
          activeCount: 2,
          titles: ["one", "two"],
          waitingCount: 1,
          waitingRequestIds: ["req-1", "req-2"],
        },
      })._tag,
    ).toBe("Failure");
    expect(
      decodeStateExit({
        ...plain,
        children: {
          activeCount: 1,
          titles: ["x".repeat(MAX_RELAY_CHILD_TITLE_LENGTH + 1)],
          waitingCount: 0,
        },
      })._tag,
    ).toBe("Failure");
  });

  it("sanitizes and formats children summaries compactly", () => {
    expect(
      sanitizeRelayChildrenSummary({
        activeCount: 4,
        titles: ["  #72\n(desktop self-update)  ", "x".repeat(80), "third", "fourth"],
        waitingCount: 9,
        waitingRequestIds: [" req-b ", "req-a", "req-a", ""],
      }),
    ).toEqual({
      activeCount: 4,
      titles: ["#72 (desktop self-update)", `${"x".repeat(45)}...`, "third"],
      waitingCount: 4,
      waitingRequestIds: ["req-a", "req-b"],
    });
    expect(
      sanitizeRelayChildrenSummary({
        activeCount: 1,
        titles: ["first", "second", "third"],
        waitingCount: 0,
        waitingRequestIds: ["stale-req"],
      }),
    ).toEqual({
      activeCount: 1,
      titles: ["first"],
      waitingCount: 0,
    });
    expect(
      formatRelayChildrenSummary({
        activeCount: 3,
        titles: ["#72 (desktop self-update)", "#65 (i18n regen)"],
        waitingCount: 0,
      }),
    ).toBe("3 agents working · #72 (desktop self-update), #65 (i18n regen)…");
    expect(
      formatRelayChildrenSummary({
        activeCount: 3,
        titles: ["#65 (i18n regen)", "#72 (desktop self-update)", "#80 (branding)"],
        waitingCount: 1,
      }),
    ).toBe("3 agents · 1 waiting · #65 (i18n regen), #72 (desktop self-update), #80 (branding)");
    expect(
      formatRelayChildrenSummary({
        activeCount: 1,
        titles: ["#65 (i18n regen)"],
        waitingCount: 1,
      }),
    ).toBe("1 agent waiting · #65 (i18n regen)");
    expect(
      formatRelayChildrenSummary({
        activeCount: 2,
        titles: [],
        waitingCount: 0,
      }),
    ).toBe("2 agents working");
  });
});

describe("Slack relay ergonomics contracts", () => {
  it("allows usergroups.users.list and decodes routing sync, capabilities, and directory payloads", () => {
    expect(RELAY_SLACK_ALLOWED_API_METHODS).toContain("usergroups.users.list");

    const decodeRoutingReq = Schema.decodeUnknownSync(RelaySlackSyncRoutingRequest);
    const decodeRoutingRes = Schema.decodeUnknownSync(RelaySlackSyncRoutingResponse);
    const decodeStatus = Schema.decodeUnknownSync(RelaySlackStatusResponse);
    const decodeDirectory = Schema.decodeUnknownSync(RelaySlackDirectoryResponse);

    expect(
      decodeRoutingReq({
        hasEnabledHubs: true,
        homeChannelIds: ["C01234567"],
        sharedChannelIds: ["C01234567"],
        subteamAliases: [{ subteamId: "S01234567", projectId: "proj-1" }],
      }).subteamAliases,
    ).toEqual([{ subteamId: "S01234567", projectId: "proj-1" }]);

    expect(
      decodeRoutingRes({
        ok: true,
        hasEnabledHubs: true,
        homeChannelIds: ["C01234567"],
        sharedChannelIds: [],
        subteamAliases: [],
        conflicts: [
          {
            kind: "shared_channel",
            key: "C01234567",
            reason: "Already claimed by another installation.",
          },
        ],
      }).conflicts,
    ).toHaveLength(1);

    const status = decodeStatus({
      connected: true,
      installation: {
        installationId: "inst-1",
        teamId: "T1",
        teamName: "Pangram Labs",
        appId: "A1",
        botUserId: "U_BOT",
        slackUserId: "U_BEN",
        status: "active",
        dmChannelId: "D1",
        homeChannelIds: ["C01234567"],
        completedAttemptId: "att-1",
        updatedAt: "2026-12-22T19:00:00.000Z",
        grantedScopes: ["app_mentions:read", "chat:write"],
        capabilities: { customPersona: false, userGroups: false, channelPicker: false },
        needsScopeUpgrade: true,
        hasEnabledHubs: true,
      },
    });
    expect(status.installation?.needsScopeUpgrade).toBe(true);

    expect(
      decodeDirectory({
        users: [],
        userGroups: [],
        channels: [],
        fetchedAt: "2026-12-22T19:00:00.000Z",
        truncated: false,
      }).truncated,
    ).toBe(false);
  });

  it("validates RelaySlackFileDownloadRequest strictly without exposing files.info", () => {
    expect(RELAY_SLACK_ALLOWED_API_METHODS).not.toContain("files.info");
    expect(RELAY_SLACK_FILE_DOWNLOAD_MAX_BYTES).toBe(10 * 1024 * 1024);

    const decodeDownload = Schema.decodeUnknownSync(RelaySlackFileDownloadRequest);
    const decoded = decodeDownload({
      fileId: "F01234567",
      channelId: "C01234567",
      threadTs: "1700000000.123456",
      url: "https://evil.example.com/ssrf",
    });
    expect(decoded).toEqual({
      fileId: "F01234567",
      channelId: "C01234567",
      threadTs: "1700000000.123456",
    });
    expect("url" in decoded).toBe(false);

    expect(decodeDownload({ fileId: "F0ABCDEF1", channelId: "D01234567" })).toEqual({
      fileId: "F0ABCDEF1",
      channelId: "D01234567",
    });
    expect(decodeDownload({ fileId: "F0ABCDEF1", channelId: "G01234567" })).toEqual({
      fileId: "F0ABCDEF1",
      channelId: "G01234567",
    });

    for (const invalid of [
      { fileId: "X01234567", channelId: "C01234567" },
      { fileId: "F123", channelId: "C01234567" },
      { fileId: "F01234567", channelId: "U01234567" },
      { fileId: "F01234567", channelId: "C01234567", threadTs: "not-a-ts" },
    ]) {
      expect(() => decodeDownload(invalid)).toThrow();
    }
  });
});
