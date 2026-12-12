import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { ProjectId } from "./baseSchemas.ts";
import { ProjectHubArtifactCreateCommentInput } from "./projectHub.ts";

it("requires a bounded selector, readable quote and zero offsets only on element picks", () => {
  const valid = Schema.is(ProjectHubArtifactCreateCommentInput);
  const input = {
    projectId: ProjectId.make("project"),
    artifactId: "a",
    artifactVersion: 1,
    body: "Move",
    anchorKind: "element",
    elementSelector: "#go",
    quote: "button Go",
    startOffset: 0,
    endOffset: 0,
  };
  expect(valid(input)).toBe(true);
  for (const patch of [
    { elementSelector: undefined },
    { elementSelector: " " },
    { elementSelector: "x".repeat(513) },
    { quote: " " },
    { quote: "x".repeat(241) },
    { endOffset: 1 },
    { anchorKind: "document" },
  ])
    expect(valid({ ...input, ...patch })).toBe(false);
});
