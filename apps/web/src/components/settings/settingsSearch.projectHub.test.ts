import { describe, expect, it } from "vite-plus/test";

import { filterAvailableSettingsSearchItems, searchSettings } from "./settingsSearch";

describe("searchSettings", () => {
  it("finds Agent feedback by B3 Project Hub and mode keywords when supported", () => {
    const items = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: false,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: true,
      localEnvironmentDisabled: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
      hasAgentFeedbackEnvironment: true,
    });
    for (const query of ["feedback", "bug", "b3", "automatic", "when i ask"]) {
      expect(
        searchSettings(query, items).map((item) => item.id),
        query,
      ).toContain("agent-feedback");
    }
  });

  it("finds PR Stacks settings by title and keywords", () => {
    const items = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: false,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: true,
      localEnvironmentDisabled: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
    });
    expect(searchSettings("pr stacks", items).map((item) => item.id)).toContain(
      "project-hub-pr-stacks",
    );
    expect(searchSettings("categorizer model", items).map((item) => item.id)).toContain(
      "project-hub-pr-stacks-model",
    );
    expect(searchSettings("grouping instructions", items).map((item) => item.id)).toContain(
      "project-hub-pr-stacks-instructions",
    );
    expect(searchSettings("hide stale prs", items).map((item) => item.id)).toContain(
      "project-hub-pr-stacks-max-age",
    );
  });
});
