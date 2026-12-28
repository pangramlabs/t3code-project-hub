import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  buildSlackHubUpdatePayload,
  createSlackHubDraft,
  isSlackHubDraftDirty,
  resolveEffectiveSharedHomeChannel,
} from "./projectHubSlack.ts";

describe("projectHubSlack", () => {
  it("enforces effectiveSharedHomeChannel=true under shared_channel mode with a home channel", () => {
    const hub = {
      projectId: ProjectId.make("project-growth"),
      projectTitle: "Growth Experiments",
      hubEnabled: true,
      enabled: true,
      handle: "growth",
      homeChannelId: "C09GROWTH1",
      mirrorOutboxMode: "correlated_only" as const,
      users: [],
      accessPolicy: { mode: "shared_channel" as const, includeGuests: false },
      sharedHomeChannel: true,
      aliasSubteamId: null,
      personaName: null,
      personaEmoji: null,
    };

    const draft = { ...createSlackHubDraft(hub), sharedHomeChannel: false };
    expect(resolveEffectiveSharedHomeChannel(draft)).toBe(true);
    expect(isSlackHubDraftDirty(hub, draft)).toBe(false);
    expect(buildSlackHubUpdatePayload(hub, draft).sharedHomeChannel).toBe(true);

    const clearedChannelDraft = { ...draft, homeChannelId: "" };
    expect(resolveEffectiveSharedHomeChannel(clearedChannelDraft)).toBe(false);
    expect(isSlackHubDraftDirty(hub, clearedChannelDraft)).toBe(true);
    expect(buildSlackHubUpdatePayload(hub, clearedChannelDraft).sharedHomeChannel).toBe(false);
  });
});
