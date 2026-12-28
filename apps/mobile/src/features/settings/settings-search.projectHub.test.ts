import { describe, expect, it } from "vite-plus/test";

import { filterSettingsSections } from "./settings-search";

const SECTIONS = [
  {
    title: "Agents",
    rows: [
      { id: "SettingsScheduledTasks", label: "Scheduled tasks" },
      { id: "SettingsProjectHub", label: "Project Hub" },
    ],
  },
];

describe("filterSettingsSections (Project Hub)", () => {
  it.each([
    { query: "slack", expected: [["Agents", ["Project Hub"]]] },
    { query: "pr stacks", expected: [["Agents", ["Project Hub"]]] },
    { query: "socket mode", expected: [["Agents", ["Project Hub"]]] },
  ])("matches Project Hub keywords for $query", ({ query, expected }) => {
    const result = filterSettingsSections(SECTIONS, query);
    expect(result.map((section) => [section.title, section.rows.map((row) => row.label)])).toEqual(
      expected,
    );
  });
});
