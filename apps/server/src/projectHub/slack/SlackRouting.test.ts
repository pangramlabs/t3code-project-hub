import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { deriveSlackHandleFromProjectTitle } from "@t3tools/contracts/projectHub";
import * as Yaml from "yaml";

import {
  buildSlackCreateAppUrl,
  isHumanSideChatterInBoundThread,
  matchSlackHubsByTarget,
  MAX_SLACK_FANOUT_TARGETS,
  MAX_SLACK_INBOUND_CHARS,
  normalizeSlackHandle,
  parseLinkCommand,
  resolveExplicitSlackHubTarget,
  resolveSlackRoute,
  SLACK_APP_MANIFEST_YAML,
  type SlackRoutableHub,
  unwrapSlackMrkdwn,
  validateInboundSlackEvent,
} from "./SlackRouting.ts";

const BOT_ID = "U01BOTUSER";
const WORKSPACE = {
  teamId: "T01TEAM",
  appId: "A01APP",
  botUserId: BOT_ID,
} as const;

const HUB_ALPHA: SlackRoutableHub = {
  projectId: ProjectId.make("project-alpha"),
  projectTitle: "Alpha",
  handle: "alpha",
  homeChannelId: "C01ALPHA",
};

const HUB_BETA: SlackRoutableHub = {
  projectId: ProjectId.make("project-beta"),
  projectTitle: "Beta",
  handle: "beta",
  homeChannelId: null,
};

const HUB_T3CODE: SlackRoutableHub = {
  projectId: ProjectId.make("project-t3code"),
  projectTitle: "t3code",
  handle: null,
  homeChannelId: null,
};

const HUB_PANGRAM: SlackRoutableHub = {
  projectId: ProjectId.make("project-pangram"),
  projectTitle: "Pangram",
  handle: null,
  homeChannelId: null,
};

const HUB_PANGRAM_VERIFY: SlackRoutableHub = {
  projectId: ProjectId.make("project-pangram-verify"),
  projectTitle: "Pangram Verify",
  handle: null,
  homeChannelId: null,
};

const HUB_PANGRAM_VERIFY_DUP: SlackRoutableHub = {
  projectId: ProjectId.make("project-pangram-verify-2"),
  projectTitle: "Pangram Verify",
  handle: null,
  homeChannelId: null,
};

const HUB_VERIFY_DERIVED: SlackRoutableHub = {
  projectId: ProjectId.make("project-verify-derived"),
  projectTitle: "Verify",
  handle: null,
  homeChannelId: null,
};

const HUB_VERIFY_CUSTOM: SlackRoutableHub = {
  projectId: ProjectId.make("project-verify-custom"),
  projectTitle: "Pangram Verify",
  handle: "verify",
  homeChannelId: null,
};

const HUB_NOTE_TITLE: SlackRoutableHub = {
  projectId: ProjectId.make("project-note"),
  projectTitle: "Note",
  handle: null,
  homeChannelId: null,
};

describe("SlackRouting", () => {
  it("builds a valid pre-filled Create Slack App URL with Option C scopes, events, and writable DMs", () => {
    expect(SLACK_APP_MANIFEST_YAML).toContain("app_mentions:read");
    expect(SLACK_APP_MANIFEST_YAML).toContain("channels:history");
    expect(SLACK_APP_MANIFEST_YAML).toContain("groups:history");
    expect(SLACK_APP_MANIFEST_YAML).toContain("users:read");
    expect(SLACK_APP_MANIFEST_YAML).toContain("message.channels");
    expect(SLACK_APP_MANIFEST_YAML).toContain("message.groups");
    expect(SLACK_APP_MANIFEST_YAML).toContain("socket_mode_enabled: true");

    const parsed = Yaml.parse(SLACK_APP_MANIFEST_YAML) as {
      readonly features?: {
        readonly app_home?: {
          readonly home_tab_enabled?: boolean;
          readonly messages_tab_enabled?: boolean;
          readonly messages_tab_read_only_enabled?: boolean;
        };
      };
      readonly oauth_config?: {
        readonly scopes?: {
          readonly bot?: ReadonlyArray<string>;
        };
      };
      readonly settings?: {
        readonly interactivity?: {
          readonly is_enabled?: boolean;
        };
      };
    };
    expect(parsed.oauth_config?.scopes?.bot).toContain("users:read");
    expect(parsed.settings?.interactivity?.is_enabled).toBe(true);
    expect(parsed.features?.app_home).toEqual({
      home_tab_enabled: false,
      messages_tab_enabled: true,
      messages_tab_read_only_enabled: false,
    });

    const url = buildSlackCreateAppUrl();
    expect(url).toMatch(/^https:\/\/api\.slack\.com\/apps\?new_app=1&manifest_yaml=/);
    const decodedYaml = decodeURIComponent(new URL(url).searchParams.get("manifest_yaml") ?? "");
    const decodedParsed = Yaml.parse(decodedYaml) as typeof parsed;
    expect(decodedParsed.oauth_config?.scopes?.bot).toContain("users:read");
    expect(decodedParsed.settings?.interactivity?.is_enabled).toBe(true);
    expect(decodedParsed.features?.app_home).toEqual({
      home_tab_enabled: false,
      messages_tab_enabled: true,
      messages_tab_read_only_enabled: false,
    });
  });

  it("normalizes valid handles and rejects reserved commands", () => {
    expect(normalizeSlackHandle("  T3Code_App ")).toBe("t3code_app");
    expect(normalizeSlackHandle("help")).toBeNull();
    expect(normalizeSlackHandle("hubs")).toBeNull();
    expect(normalizeSlackHandle("home")).toBeNull();
    expect(normalizeSlackHandle("link")).toBeNull();
    expect(normalizeSlackHandle("bad handle!")).toBeNull();
  });

  it("derives normalized Slack slugs from project titles", () => {
    expect(deriveSlackHandleFromProjectTitle("t3code")).toBe("t3code");
    expect(deriveSlackHandleFromProjectTitle("Pangram Verify")).toBe("pangram-verify");
    expect(deriveSlackHandleFromProjectTitle("Café App (v2)")).toBe("cafe-app-v2");
    expect(deriveSlackHandleFromProjectTitle("my_repo_2")).toBe("my_repo_2");
    expect(deriveSlackHandleFromProjectTitle("help")).toBeNull();
    expect(deriveSlackHandleFromProjectTitle("🚀")).toBeNull();
  });

  it("unwraps Slack mrkdwn links, decodes entities, and caps at 4,000 chars", () => {
    const raw =
      "Check <https://example.com/pr/42|PR #42> &amp; <https://docs.example.com> &lt;ok&gt; in <#C01ENG|eng>";
    expect(unwrapSlackMrkdwn(raw)).toBe(
      "Check [PR #42](https://example.com/pr/42) & https://docs.example.com <ok> in #eng",
    );

    const oversized = "a".repeat(MAX_SLACK_INBOUND_CHARS + 500);
    const capped = unwrapSlackMrkdwn(oversized);
    expect(capped.length).toBeLessThanOrEqual(MAX_SLACK_INBOUND_CHARS);
    expect(capped).toContain("[truncated]");
  });

  it("detects human-to-human side-chatter in bound threads without blocking bot mentions", () => {
    expect(isHumanSideChatterInBoundThread("<@U01ALICE> what do you think?", BOT_ID)).toBe(true);
    expect(
      isHumanSideChatterInBoundThread(`<@U01ALICE> loop in <@${BOT_ID}> on this`, BOT_ID),
    ).toBe(false);
    expect(isHumanSideChatterInBoundThread(`<@${BOT_ID}> follow up please`, BOT_ID)).toBe(false);
    expect(isHumanSideChatterInBoundThread("Looks good, ship it", BOT_ID)).toBe(false);
  });

  it("parses DM link commands case-insensitively", () => {
    expect(parseLinkCommand("link abcd-1234", BOT_ID)).toBe("ABCD-1234");
    expect(parseLinkCommand(`<@${BOT_ID}> LINK xy99-zz11`, BOT_ID)).toBe("XY99-ZZ11");
    expect(parseLinkCommand("hello there", BOT_ID)).toBeNull();
  });

  it("fails closed on invalid team, app, bot, self-echo, subtype, and Slack Connect events", () => {
    const base = {
      team_id: "T01TEAM",
      api_app_id: "A01APP",
      event: {
        type: "app_mention",
        user: "U01ALICE",
        channel: "C01ALPHA",
        ts: "1733659200.000100",
        text: `<@${BOT_ID}> hello`,
      },
    };
    expect(validateInboundSlackEvent(base, WORKSPACE).ok).toBe(true);
    expect(validateInboundSlackEvent({ ...base, team_id: "T99OTHER" }, WORKSPACE)).toEqual({
      ok: false,
      reason: "team_mismatch",
    });
    expect(validateInboundSlackEvent({ ...base, api_app_id: "A99OTHER" }, WORKSPACE)).toEqual({
      ok: false,
      reason: "app_mismatch",
    });
    expect(
      validateInboundSlackEvent({ ...base, event: { ...base.event, bot_id: "B01BOT" } }, WORKSPACE),
    ).toEqual({ ok: false, reason: "bot_message" });
    expect(
      validateInboundSlackEvent({ ...base, event: { ...base.event, user: BOT_ID } }, WORKSPACE),
    ).toEqual({ ok: false, reason: "self_echo" });
    expect(
      validateInboundSlackEvent(
        { ...base, event: { ...base.event, subtype: "message_changed" } },
        WORKSPACE,
      ),
    ).toEqual({ ok: false, reason: "unsupported_subtype" });
    expect(
      validateInboundSlackEvent(
        { ...base, event: { ...base.event, user_team: "T99EXT" } },
        WORKSPACE,
      ),
    ).toEqual({ ok: false, reason: "external_user_team" });
    expect(
      validateInboundSlackEvent(
        { ...base, event: { ...base.event, is_ext_shared_channel: true } },
        WORKSPACE,
      ),
    ).toEqual({ ok: false, reason: "external_shared_channel" });
  });

  it.each([
    {
      name: "operator command: help",
      rawText: `<@${BOT_ID}> help`,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: null,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: { kind: "command", command: "help" },
    },
    {
      name: "operator command: hubs",
      rawText: `<@${BOT_ID}> hubs`,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: null,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: { kind: "command", command: "hubs" },
    },
    {
      name: "operator command: home <handle>",
      rawText: `<@${BOT_ID}> home Beta`,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: null,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: { kind: "command", command: "home_set", handle: "beta" },
    },
    {
      name: "operator command: home off",
      rawText: `<@${BOT_ID}> home off`,
      channelId: "C01ALPHA",
      isDm: false,
      boundProjectId: null,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: { kind: "command", command: "home_off" },
    },
    {
      name: "precedence (1): bound thread routes tag-free follow-ups",
      rawText: "run the migration tests next",
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: HUB_BETA.projectId,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: {
        kind: "route",
        projectId: HUB_BETA.projectId,
        handle: "beta",
        body: "run the migration tests next",
        matchedBy: "bound_thread",
      },
    },
    {
      name: "precedence (1): bound thread routes everyday Word: prefixes to the bound Hub",
      rawText: "Also: add tests for the edge case",
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: HUB_BETA.projectId,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: {
        kind: "route",
        projectId: HUB_BETA.projectId,
        handle: "beta",
        body: "Also: add tests for the edge case",
        matchedBy: "bound_thread",
      },
    },
    {
      name: "precedence (1): bound thread strips own <handle>: prefix when repeated",
      rawText: "beta: re-run CI",
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: HUB_BETA.projectId,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: {
        kind: "route",
        projectId: HUB_BETA.projectId,
        handle: "beta",
        body: "re-run CI",
        matchedBy: "bound_thread",
      },
    },
    {
      name: "precedence (1): tag-free conflicting explicit alias in bound thread errors cleanly",
      rawText: "alpha: switch over",
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: HUB_BETA.projectId,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: {
        kind: "bound_thread_conflict",
        boundProjectId: HUB_BETA.projectId,
        boundHandle: "beta",
        requestedHandle: "alpha",
      },
    },
    {
      name: "precedence (1): tag-free bare other-hub name in bound thread stays on bound Hub",
      rawText: "t3code needs a quick look too",
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: HUB_BETA.projectId,
      hubs: [HUB_BETA, HUB_T3CODE],
      expected: {
        kind: "route",
        projectId: HUB_BETA.projectId,
        handle: "beta",
        body: "t3code needs a quick look too",
        matchedBy: "bound_thread",
      },
    },
    {
      name: "precedence (1): explicit @bot <other-hub> bare mention in bound thread routes cross-hub",
      rawText: `<@${BOT_ID}> t3code it'd be nice if we logged this`,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: HUB_BETA.projectId,
      hubs: [HUB_BETA, HUB_T3CODE],
      expected: {
        kind: "route",
        projectId: HUB_T3CODE.projectId,
        handle: null,
        body: "it'd be nice if we logged this",
        matchedBy: "explicit_handle",
      },
    },
    {
      name: "precedence (1): explicit @bot <other-hub>: colon mention in bound thread routes cross-hub",
      rawText: `<@${BOT_ID}> alpha: switch over`,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: HUB_BETA.projectId,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: {
        kind: "route",
        projectId: HUB_ALPHA.projectId,
        handle: "alpha",
        body: "switch over",
        matchedBy: "explicit_colon",
      },
    },
    {
      name: "precedence (1): explicit @bot #<other-hub> tag in bound thread routes cross-hub",
      rawText: `<@${BOT_ID}> #t3code check this`,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: HUB_BETA.projectId,
      hubs: [HUB_BETA, HUB_T3CODE],
      expected: {
        kind: "route",
        projectId: HUB_T3CODE.projectId,
        handle: null,
        body: "check this",
        matchedBy: "explicit_tag",
      },
    },
    {
      name: "precedence (1): explicit @bot <bound-hub> or no hub tag in bound thread routes to bound Hub",
      rawText: `<@${BOT_ID}> beta check status`,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: HUB_BETA.projectId,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: {
        kind: "route",
        projectId: HUB_BETA.projectId,
        handle: "beta",
        body: "check status",
        matchedBy: "bound_thread",
      },
    },
    {
      name: "precedence (1): explicit @bot without hub tag in bound thread routes to bound Hub",
      rawText: `<@${BOT_ID}> check status`,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: HUB_BETA.projectId,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: {
        kind: "route",
        projectId: HUB_BETA.projectId,
        handle: "beta",
        body: "check status",
        matchedBy: "bound_thread",
      },
    },
    {
      name: "precedence (1): explicit @bot ambiguous tag in bound thread returns ambiguous_tag",
      rawText: `<@${BOT_ID}> Pangram Verify deploy`,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: HUB_BETA.projectId,
      hubs: [HUB_BETA, HUB_PANGRAM_VERIFY, HUB_PANGRAM_VERIFY_DUP],
      expected: {
        kind: "ambiguous_tag",
        requestedTag: "Pangram Verify",
        matchingHubs: [HUB_PANGRAM_VERIFY, HUB_PANGRAM_VERIFY_DUP],
      },
    },
    {
      name: "precedence (2a): explicit <handle>: routes and strips handle",
      rawText: `<@${BOT_ID}> BETA: check nightly build`,
      channelId: "C01ALPHA",
      isDm: false,
      boundProjectId: null,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: {
        kind: "route",
        projectId: HUB_BETA.projectId,
        handle: "beta",
        body: "check nightly build",
        matchedBy: "explicit_colon",
      },
    },
    {
      name: "precedence (2a): typo with trailing colon errors instead of falling through to channel home",
      rawText: `<@${BOT_ID}> betaa: check nightly build`,
      channelId: "C01ALPHA",
      isDm: false,
      boundProjectId: null,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: {
        kind: "unknown_handle",
        requestedHandle: "betaa",
        enabledHubs: [HUB_ALPHA, HUB_BETA],
      },
    },
    {
      name: "precedence (2b): bare handle prefix routes case-insensitively",
      rawText: `<@${BOT_ID}> beta check CI`,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: null,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: {
        kind: "route",
        projectId: HUB_BETA.projectId,
        handle: "beta",
        body: "check CI",
        matchedBy: "explicit_handle",
      },
    },
    {
      name: "precedence (3): channel home default routes when no explicit handle is given",
      rawText: `<@${BOT_ID}> check https://example.com/status`,
      channelId: "C01ALPHA",
      isDm: false,
      boundProjectId: null,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: {
        kind: "route",
        projectId: HUB_ALPHA.projectId,
        handle: "alpha",
        body: "check https://example.com/status",
        matchedBy: "channel_home",
      },
    },
    {
      name: "precedence (4): single enabled Hub in DM routes automatically",
      rawText: "what is on the board today?",
      channelId: "D01DM",
      isDm: true,
      boundProjectId: null,
      hubs: [HUB_ALPHA],
      expected: {
        kind: "route",
        projectId: HUB_ALPHA.projectId,
        handle: "alpha",
        body: "what is on the board today?",
        matchedBy: "single_dm_hub",
      },
    },
    {
      name: "precedence (5): multiple enabled Hubs in DM without handle returns stateless hint",
      rawText: "what is on the board today?",
      channelId: "D01DM",
      isDm: true,
      boundProjectId: null,
      hubs: [HUB_ALPHA, HUB_BETA],
      expected: {
        kind: "ambiguous",
        enabledHubs: [HUB_ALPHA, HUB_BETA],
      },
    },
    {
      name: "project name routing: single-word project name with colon routes with handle=null",
      rawText: "t3code: check CI",
      channelId: "D01DM",
      isDm: true,
      boundProjectId: null,
      hubs: [HUB_T3CODE, HUB_PANGRAM_VERIFY],
      expected: {
        kind: "route",
        projectId: HUB_T3CODE.projectId,
        handle: null,
        body: "check CI",
        matchedBy: "explicit_colon",
      },
    },
    {
      name: "project name routing: #name and @name prefixes route with handle=null",
      rawText: `<@${BOT_ID}> #t3code hi there`,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: null,
      hubs: [HUB_T3CODE, HUB_PANGRAM_VERIFY],
      expected: {
        kind: "route",
        projectId: HUB_T3CODE.projectId,
        handle: null,
        body: "hi there",
        matchedBy: "explicit_tag",
      },
    },
    {
      name: "project name routing: @name prefix routes with handle=null",
      rawText: "@t3code hi there",
      channelId: "D01DM",
      isDm: true,
      boundProjectId: null,
      hubs: [HUB_T3CODE, HUB_PANGRAM_VERIFY],
      expected: {
        kind: "route",
        projectId: HUB_T3CODE.projectId,
        handle: null,
        body: "hi there",
        matchedBy: "explicit_tag",
      },
    },
    {
      name: "project name routing: bare single-word project name routes with handle=null",
      rawText: `<@${BOT_ID}> t3code check nightly`,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: null,
      hubs: [HUB_T3CODE, HUB_PANGRAM_VERIFY],
      expected: {
        kind: "route",
        projectId: HUB_T3CODE.projectId,
        handle: null,
        body: "check nightly",
        matchedBy: "explicit_handle",
      },
    },
    {
      name: "project name routing: multi-word project title with colon routes with handle=null",
      rawText: "Pangram Verify: check PR #42",
      channelId: "D01DM",
      isDm: true,
      boundProjectId: null,
      hubs: [HUB_T3CODE, HUB_PANGRAM_VERIFY],
      expected: {
        kind: "route",
        projectId: HUB_PANGRAM_VERIFY.projectId,
        handle: null,
        body: "check PR #42",
        matchedBy: "explicit_colon",
      },
    },
    {
      name: "project name routing: multi-word project title with em-dash routes with handle=null",
      rawText: "Pangram Verify — check PR #42",
      channelId: "D01DM",
      isDm: true,
      boundProjectId: null,
      hubs: [HUB_T3CODE, HUB_PANGRAM_VERIFY],
      expected: {
        kind: "route",
        projectId: HUB_PANGRAM_VERIFY.projectId,
        handle: null,
        body: "check PR #42",
        matchedBy: "explicit_tag",
      },
    },
    {
      name: "project name routing: derived slug with colon routes multi-word project",
      rawText: "pangram-verify: check PR #42",
      channelId: "D01DM",
      isDm: true,
      boundProjectId: null,
      hubs: [HUB_T3CODE, HUB_PANGRAM_VERIFY],
      expected: {
        kind: "route",
        projectId: HUB_PANGRAM_VERIFY.projectId,
        handle: null,
        body: "check PR #42",
        matchedBy: "explicit_colon",
      },
    },
    {
      name: "project name routing: #slug routes multi-word project",
      rawText: "#pangram-verify check PR #42",
      channelId: "D01DM",
      isDm: true,
      boundProjectId: null,
      hubs: [HUB_T3CODE, HUB_PANGRAM_VERIFY],
      expected: {
        kind: "route",
        projectId: HUB_PANGRAM_VERIFY.projectId,
        handle: null,
        body: "check PR #42",
        matchedBy: "explicit_tag",
      },
    },
    {
      name: "longest-match first: multi-word title wins over single-word prefix Hub",
      rawText: "Pangram Verify: check PR #42",
      channelId: "D01DM",
      isDm: true,
      boundProjectId: null,
      hubs: [HUB_PANGRAM, HUB_PANGRAM_VERIFY],
      expected: {
        kind: "route",
        projectId: HUB_PANGRAM_VERIFY.projectId,
        handle: null,
        body: "check PR #42",
        matchedBy: "explicit_colon",
      },
    },
    {
      name: "collision: two enabled Hubs sharing a project title return explicit ambiguous_tag",
      rawText: "Pangram Verify: deploy staging",
      channelId: "D01DM",
      isDm: true,
      boundProjectId: null,
      hubs: [HUB_PANGRAM_VERIFY, HUB_PANGRAM_VERIFY_DUP],
      expected: {
        kind: "ambiguous_tag",
        requestedTag: "Pangram Verify",
        matchingHubs: [HUB_PANGRAM_VERIFY, HUB_PANGRAM_VERIFY_DUP],
      },
    },
    {
      name: "collision: two enabled Hubs sharing a derived slug return explicit ambiguous_tag",
      rawText: "#pangram-verify deploy staging",
      channelId: "D01DM",
      isDm: true,
      boundProjectId: null,
      hubs: [HUB_PANGRAM_VERIFY, HUB_PANGRAM_VERIFY_DUP],
      expected: {
        kind: "ambiguous_tag",
        requestedTag: "pangram-verify",
        matchingHubs: [HUB_PANGRAM_VERIFY, HUB_PANGRAM_VERIFY_DUP],
      },
    },
    {
      name: "stopwords: Note: in bound thread is not hijacked even if another Hub is titled Note",
      rawText: "Note: remember to update changelog",
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: HUB_T3CODE.projectId,
      hubs: [HUB_T3CODE, HUB_NOTE_TITLE],
      expected: {
        kind: "route",
        projectId: HUB_T3CODE.projectId,
        handle: null,
        body: "Note: remember to update changelog",
        matchedBy: "bound_thread",
      },
    },
    {
      name: "stopwords: Note: in single-hub DM routes normally without triggering unknown_handle",
      rawText: "Note: remember to update changelog",
      channelId: "D01DM",
      isDm: true,
      boundProjectId: null,
      hubs: [HUB_T3CODE],
      expected: {
        kind: "route",
        projectId: HUB_T3CODE.projectId,
        handle: null,
        body: "Note: remember to update changelog",
        matchedBy: "single_dm_hub",
      },
    },
    {
      name: "stopwords: Status: in multi-hub DM falls through to ambiguous rather than unknown_handle",
      rawText: "Status: everything is green",
      channelId: "D01DM",
      isDm: true,
      boundProjectId: null,
      hubs: [HUB_T3CODE, HUB_PANGRAM_VERIFY],
      expected: {
        kind: "ambiguous",
        enabledHubs: [HUB_T3CODE, HUB_PANGRAM_VERIFY],
      },
    },
    {
      name: "precedence (4): single enabled Hub in channel mention routes without home channel",
      rawText: `<@${BOT_ID}> what is on the board today?`,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: null,
      hubs: [HUB_T3CODE],
      expected: {
        kind: "route",
        projectId: HUB_T3CODE.projectId,
        handle: null,
        body: "what is on the board today?",
        matchedBy: "single_hub",
      },
    },
    {
      name: "operator command: home supports multi-word project title without hijacking prose",
      rawText: `<@${BOT_ID}> home Pangram Verify`,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: null,
      hubs: [HUB_T3CODE, HUB_PANGRAM_VERIFY],
      expected: {
        kind: "command",
        command: "home_set",
        handle: "Pangram Verify",
      },
    },
    {
      name: "prose starting with home is not hijacked as a home_set command",
      rawText: `<@${BOT_ID}> home page is broken`,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: null,
      hubs: [HUB_T3CODE],
      expected: {
        kind: "route",
        projectId: HUB_T3CODE.projectId,
        handle: null,
        body: "home page is broken",
        matchedBy: "single_hub",
      },
    },
  ])("resolveSlackRoute: $name", ({ rawText, channelId, isDm, boundProjectId, hubs, expected }) => {
    expect(
      resolveSlackRoute({
        rawText,
        botUserId: BOT_ID,
        channelId,
        isDm,
        boundProjectId,
        enabledHubs: hubs,
      }),
    ).toEqual(expected);
  });

  it("P2-1: custom handle resolves same-title collision and flags custom-vs-derived collision", () => {
    const resolved = resolveSlackRoute({
      rawText: "Pangram Verify: deploy staging",
      botUserId: BOT_ID,
      channelId: "D01DM",
      isDm: true,
      boundProjectId: null,
      enabledHubs: [HUB_PANGRAM_VERIFY, HUB_VERIFY_CUSTOM],
    });
    expect(resolved).toMatchObject({ kind: "route", projectId: HUB_PANGRAM_VERIFY.projectId });
    expect(
      matchSlackHubsByTarget([HUB_PANGRAM_VERIFY, HUB_VERIFY_CUSTOM], "pangram-verify"),
    ).toEqual([HUB_PANGRAM_VERIFY]);

    const collided = resolveSlackRoute({
      rawText: "verify: deploy staging",
      botUserId: BOT_ID,
      channelId: "D01DM",
      isDm: true,
      boundProjectId: null,
      enabledHubs: [HUB_VERIFY_DERIVED, HUB_VERIFY_CUSTOM],
    });
    expect(collided).toEqual({
      kind: "ambiguous_tag",
      requestedTag: "verify",
      matchingHubs: [HUB_VERIFY_DERIVED, HUB_VERIFY_CUSTOM],
    });
    expect(matchSlackHubsByTarget([HUB_VERIFY_DERIVED, HUB_VERIFY_CUSTOM], "verify")).toEqual([
      HUB_VERIFY_DERIVED,
      HUB_VERIFY_CUSTOM,
    ]);
  });

  it("P2-2: bare project name stays on channel home Hub while mobile: overrides", () => {
    const web: SlackRoutableHub = {
      projectId: ProjectId.make("project-web"),
      projectTitle: "Web",
      handle: null,
      homeChannelId: "C01WEB",
    };
    const mobile: SlackRoutableHub = {
      projectId: ProjectId.make("project-mobile"),
      projectTitle: "Mobile",
      handle: null,
      homeChannelId: null,
    };
    const route = (rawText: string) =>
      resolveSlackRoute({
        rawText,
        botUserId: BOT_ID,
        channelId: "C01WEB",
        isDm: false,
        boundProjectId: null,
        enabledHubs: [web, mobile],
      });
    expect(route(`<@${BOT_ID}> mobile layout broken`)).toMatchObject({
      kind: "route",
      projectId: web.projectId,
      body: "mobile layout broken",
      matchedBy: "channel_home",
    });
    expect(route(`<@${BOT_ID}> mobile: layout broken`)).toMatchObject({
      kind: "route",
      projectId: mobile.projectId,
      body: "layout broken",
      matchedBy: "explicit_colon",
    });
  });

  it("P2-3: Slack channel mention <#C123|mobile> routes to Mobile Hub", () => {
    const mobile: SlackRoutableHub = {
      projectId: ProjectId.make("project-mobile"),
      projectTitle: "Mobile",
      handle: null,
      homeChannelId: null,
    };
    expect(
      resolveSlackRoute({
        rawText: `<@${BOT_ID}> <#C123|mobile> hi`,
        botUserId: BOT_ID,
        channelId: "C01ALPHA",
        isDm: false,
        boundProjectId: null,
        enabledHubs: [HUB_ALPHA, mobile],
      }),
    ).toEqual({
      kind: "route",
      projectId: mobile.projectId,
      handle: null,
      body: "hi",
      matchedBy: "explicit_tag",
    });
  });

  it("scrubs secrets before 4,000-char truncation so spanning PEM keys are redacted", () => {
    const pemBody = "MIIEOWIBAAKCAQEA_SECRET_KEY_MATERIAL_1234567890";
    const spanningPem = [
      "p".repeat(3_920),
      "-----BEGIN PRIVATE KEY-----",
      pemBody.repeat(4),
      "-----END PRIVATE KEY-----",
    ].join("\n");

    const unwrapped = unwrapSlackMrkdwn(spanningPem);
    expect(unwrapped).toContain("[redacted-private-key]");
    expect(unwrapped).not.toContain("SECRET_KEY_MATERIAL");
    expect(unwrapped.length).toBeLessThanOrEqual(MAX_SLACK_INBOUND_CHARS);

    const routed = resolveSlackRoute({
      rawText: `<@${BOT_ID}> alpha: ${spanningPem}`,
      botUserId: BOT_ID,
      channelId: "C01ALPHA",
      isDm: false,
      boundProjectId: null,
      enabledHubs: [HUB_ALPHA],
    });
    expect(routed.kind).toBe("route");
    if (routed.kind === "route") {
      expect(routed.body).toContain("[redacted-private-key]");
      expect(routed.body).not.toContain("SECRET_KEY_MATERIAL");
    }
  });

  it("fans out across multiple distinct Hub subteams while preserving sibling mentions and enforcing cap", () => {
    const hubs: ReadonlyArray<SlackRoutableHub> = Array.from({ length: 6 }, (_, idx) => ({
      projectId: ProjectId.make(`project-hub-${idx + 1}`),
      projectTitle: `Hub ${idx + 1}`,
      handle: `hub-${idx + 1}`,
      homeChannelId: null,
      aliasSubteamId: `S0HUB000${idx + 1}`,
    }));

    const twoHubRoute = resolveSlackRoute({
      rawText: "<!subteam^S0HUB0001|@hub-1> <!subteam^S0HUB0002|@hub-2> compare auth flows",
      botUserId: BOT_ID,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: null,
      enabledHubs: hubs,
    });
    expect(twoHubRoute).toEqual({
      kind: "route_many",
      targets: [
        {
          projectId: ProjectId.make("project-hub-1"),
          handle: "hub-1",
          body: "<!subteam^S0HUB0002|@hub-2> compare auth flows",
          matchedBy: "subteam_alias",
        },
        {
          projectId: ProjectId.make("project-hub-2"),
          handle: "hub-2",
          body: "<!subteam^S0HUB0001|@hub-1> compare auth flows",
          matchedBy: "subteam_alias",
        },
      ],
    });

    // Empty body after stripping all matched subteams returns empty_message.
    const emptyMulti = resolveSlackRoute({
      rawText: "<!subteam^S0HUB0001|@hub-1> <!subteam^S0HUB0002|@hub-2>",
      botUserId: BOT_ID,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: null,
      enabledHubs: hubs,
    });
    expect(emptyMulti).toEqual({
      kind: "empty_message",
      projectId: ProjectId.make("project-hub-1"),
      handle: "hub-1",
    });

    // Capped at MAX_SLACK_FANOUT_TARGETS (5) in order of appearance.
    const capped = resolveSlackRoute({
      rawText:
        "<!subteam^S0HUB0001> <!subteam^S0HUB0002> <!subteam^S0HUB0003> <!subteam^S0HUB0004> <!subteam^S0HUB0005> <!subteam^S0HUB0006> status?",
      botUserId: BOT_ID,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: null,
      enabledHubs: hubs,
    });
    expect(capped.kind).toBe("route_many");
    if (capped.kind === "route_many") {
      expect(capped.targets).toHaveLength(MAX_SLACK_FANOUT_TARGETS);
      expect(capped.targets.map((t) => t.projectId)).toEqual([
        ProjectId.make("project-hub-1"),
        ProjectId.make("project-hub-2"),
        ProjectId.make("project-hub-3"),
        ProjectId.make("project-hub-4"),
        ProjectId.make("project-hub-5"),
      ]);
    }

    // Explicit target lookup reports kind: "many" for 2+ distinct Hub subteams.
    expect(
      resolveExplicitSlackHubTarget({
        rawText: "<!subteam^S0HUB0001> <!subteam^S0HUB0002> compare",
        botUserId: BOT_ID,
        channelId: "C01GENERAL",
        boundProjectId: null,
        enabledHubs: hubs,
      }),
    ).toEqual({
      kind: "many",
      projectIds: [ProjectId.make("project-hub-1"), ProjectId.make("project-hub-2")],
    });
  });

  it("routes co-mentions with another bot before @B3 Hub while keeping side-chatter protection intact", () => {
    const pangramNext: SlackRoutableHub = {
      projectId: ProjectId.make("project-pangram-next"),
      projectTitle: "Pangram Next",
      handle: "pangram-next",
      homeChannelId: "C01PANGRAM",
    };

    // Leading non-B3 bot mention before @B3 Hub <handle>
    expect(
      resolveSlackRoute({
        rawText: `<@U99OTHERBOT> <@${BOT_ID}> pangram-next what do you think?`,
        botUserId: BOT_ID,
        channelId: "C01GENERAL",
        isDm: false,
        boundProjectId: null,
        enabledHubs: [HUB_ALPHA, pangramNext],
      }),
    ).toEqual({
      kind: "route",
      projectId: pangramNext.projectId,
      handle: "pangram-next",
      body: "<@U99OTHERBOT> what do you think?",
      matchedBy: "explicit_handle",
    });

    // Leading non-B3 bot mention + comma before @B3 Hub <#C_HOME>
    expect(
      resolveSlackRoute({
        rawText: `<@U99OTHERBOT>, <@${BOT_ID}> <#C01PANGRAM|pangram-next> check telemetry`,
        botUserId: BOT_ID,
        channelId: "C01GENERAL",
        isDm: false,
        boundProjectId: null,
        enabledHubs: [HUB_ALPHA, pangramNext],
      }),
    ).toEqual({
      kind: "route",
      projectId: pangramNext.projectId,
      handle: "pangram-next",
      body: "<@U99OTHERBOT> check telemetry",
      matchedBy: "channel_tag",
    });

    // Leading foreign subteam (another installation's agent) before @B3 Hub <handle>
    expect(
      resolveSlackRoute({
        rawText: `<!subteam^S99FOREIGN|@kat-agent> <@${BOT_ID}> pangram-next compare specs`,
        botUserId: BOT_ID,
        channelId: "C01GENERAL",
        isDm: false,
        boundProjectId: null,
        enabledHubs: [HUB_ALPHA, pangramNext],
      }),
    ).toEqual({
      kind: "route",
      projectId: pangramNext.projectId,
      handle: "pangram-next",
      body: "<!subteam^S99FOREIGN|@kat-agent> compare specs",
      matchedBy: "explicit_handle",
    });

    // Pre-auth explicit target lookup also sees the Hub after co-mentions.
    expect(
      resolveExplicitSlackHubTarget({
        rawText: `<@U99OTHERBOT> <@${BOT_ID}> pangram-next secret query`,
        botUserId: BOT_ID,
        channelId: "C01GENERAL",
        boundProjectId: null,
        enabledHubs: [HUB_ALPHA, pangramNext],
      }),
    ).toEqual({
      kind: "single",
      projectId: pangramNext.projectId,
      matchedBy: "explicit_prefix",
    });

    // Without @B3 Hub or an allowed subteam, leading <@U_OTHER> stays ignored as side-chatter.
    expect(isHumanSideChatterInBoundThread("<@U99OTHER> hello there", BOT_ID)).toBe(true);
    expect(
      isHumanSideChatterInBoundThread(`<@U99OTHERBOT> <@${BOT_ID}> pangram-next hi`, BOT_ID),
    ).toBe(false);
  });

  it("parses @B3 @foreign-subteam #channel identically to Relay even inside a bound thread (P1-2)", () => {
    const pangramNext: SlackRoutableHub = {
      projectId: ProjectId.make("project-pangram-next"),
      projectTitle: "Pangram Next",
      handle: "pangram-next",
      homeChannelId: "C01PANGRAM",
    };

    expect(
      resolveSlackRoute({
        rawText: `<@${BOT_ID}> <!subteam^S99FOREIGN|@kat-agent> <#C01PANGRAM|pangram> compare`,
        botUserId: BOT_ID,
        channelId: "C01GENERAL",
        isDm: false,
        boundProjectId: HUB_ALPHA.projectId,
        enabledHubs: [HUB_ALPHA, pangramNext],
      }),
    ).toEqual({
      kind: "route",
      projectId: pangramNext.projectId,
      handle: "pangram-next",
      body: "<!subteam^S99FOREIGN|@kat-agent> compare",
      matchedBy: "channel_tag",
    });

    expect(
      resolveSlackRoute({
        rawText: `<@${BOT_ID}> <!subteam^S99FOREIGN|@kat-agent> pangram-next compare`,
        botUserId: BOT_ID,
        channelId: "C01GENERAL",
        isDm: false,
        boundProjectId: HUB_ALPHA.projectId,
        enabledHubs: [HUB_ALPHA, pangramNext],
      }),
    ).toEqual({
      kind: "route",
      projectId: pangramNext.projectId,
      handle: "pangram-next",
      body: "<!subteam^S99FOREIGN|@kat-agent> compare",
      matchedBy: "explicit_handle",
    });

    // Reversed co-mention order: @B3 @OtherBot alpha / <#C_ALPHA> inside a Beta-bound thread.
    expect(
      resolveSlackRoute({
        rawText: `<@${BOT_ID}> <@U99OTHERBOT> alpha hello`,
        botUserId: BOT_ID,
        channelId: "C01GENERAL",
        isDm: false,
        boundProjectId: HUB_BETA.projectId,
        enabledHubs: [HUB_ALPHA, HUB_BETA],
      }),
    ).toEqual({
      kind: "route",
      projectId: HUB_ALPHA.projectId,
      handle: "alpha",
      body: "<@U99OTHERBOT> hello",
      matchedBy: "explicit_handle",
    });
    expect(
      resolveSlackRoute({
        rawText: `<@${BOT_ID}> <@U99OTHERBOT> <#C01ALPHA|alpha> hello`,
        botUserId: BOT_ID,
        channelId: "C01GENERAL",
        isDm: false,
        boundProjectId: HUB_BETA.projectId,
        enabledHubs: [HUB_ALPHA, HUB_BETA],
      }),
    ).toEqual({
      kind: "route",
      projectId: HUB_ALPHA.projectId,
      handle: "alpha",
      body: "<@U99OTHERBOT> hello",
      matchedBy: "channel_tag",
    });
  });

  it("preserves code-block indentation when stripping subteam and bot mentions (P2-7)", () => {
    const hub1: SlackRoutableHub = {
      projectId: ProjectId.make("project-hub-1"),
      projectTitle: "Hub 1",
      handle: "hub-1",
      homeChannelId: null,
      aliasSubteamId: "S0HUB0001",
    };
    const hub2: SlackRoutableHub = {
      projectId: ProjectId.make("project-hub-2"),
      projectTitle: "Hub 2",
      handle: "hub-2",
      homeChannelId: null,
      aliasSubteamId: "S0HUB0002",
    };
    const pythonSnippet = "fix this:\n```python\ndef foo():\n    if True:\n        return 1\n```";

    const single = resolveSlackRoute({
      rawText: `<!subteam^S0HUB0001|@hub-1> ${pythonSnippet}`,
      botUserId: BOT_ID,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: null,
      enabledHubs: [hub1, hub2],
    });
    expect(single).toEqual({
      kind: "route",
      projectId: hub1.projectId,
      handle: "hub-1",
      body: pythonSnippet,
      matchedBy: "subteam_alias",
    });

    const multi = resolveSlackRoute({
      rawText: `<@${BOT_ID}> <!subteam^S0HUB0001|@hub-1> <!subteam^S0HUB0002|@hub-2> ${pythonSnippet}`,
      botUserId: BOT_ID,
      channelId: "C01GENERAL",
      isDm: false,
      boundProjectId: null,
      enabledHubs: [hub1, hub2],
    });
    expect(multi).toEqual({
      kind: "route_many",
      targets: [
        {
          projectId: hub1.projectId,
          handle: "hub-1",
          body: `<!subteam^S0HUB0002|@hub-2> ${pythonSnippet}`,
          matchedBy: "subteam_alias",
        },
        {
          projectId: hub2.projectId,
          handle: "hub-2",
          body: `<!subteam^S0HUB0001|@hub-1> ${pythonSnippet}`,
          matchedBy: "subteam_alias",
        },
      ],
    });
  });
});
