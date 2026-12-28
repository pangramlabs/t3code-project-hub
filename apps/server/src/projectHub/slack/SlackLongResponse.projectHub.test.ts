import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectInboxEvent } from "@t3tools/contracts/projectHub";

import { ProjectHubControlTool } from "../../mcp/toolkits/projectHub/tools.ts";
import { formatInboxBatchPrompt } from "../ProjectHubRuntime.ts";
import {
  MAX_SLACK_BODY_SECTION_BLOCKS,
  MAX_SLACK_FALLBACK_CHARS,
  MAX_SLACK_SECTION_MRKDWN_CHARS,
  MAX_SLACK_TOTAL_BODY_MRKDWN_CHARS,
  renderSlackOutboxCard,
  splitSlackMrkdwnSections,
  type SlackActionsBlock,
  type SlackContextBlock,
  type SlackSectionBlock,
} from "./SlackBlocks.ts";

const makeSlackInboxEvent = (input: {
  readonly id: string;
  readonly channelId: string;
  readonly threadTs: string;
  readonly text: string;
}): ProjectInboxEvent => ({
  id: input.id,
  projectId: ProjectId.make("project-alpha"),
  kind: "user_message",
  sourceType: "user",
  sourceId: `slack:${input.channelId}:${input.id}`,
  dedupeKey: `slack:T01TEAM:${input.channelId}:${input.id}`,
  priority: 10,
  status: "pending",
  payload: {
    text: input.text,
    author: "Alice (U01ALICE)",
    slack: {
      teamId: "T01TEAM",
      channelId: input.channelId,
      threadTs: input.threadTs,
      messageTs: "1733670000.000200",
      userId: "U01ALICE",
      channelType: "channel",
      isDm: false,
      senderScope: "environment_admin",
      senderRole: "admin",
    },
  },
  createdAt: "2026-12-27T17:00:00.000Z",
  processedAt: null,
  coalescedIntoBatchId: null,
  coordinatorRunId: null,
});

const makeNonSlackInboxEvent = (id: string): ProjectInboxEvent => ({
  id,
  projectId: ProjectId.make("project-alpha"),
  kind: "user_message",
  sourceType: "user",
  sourceId: `web:${id}`,
  dedupeKey: `web:${id}`,
  priority: 10,
  status: "pending",
  payload: { text: "Give me a full architecture report." },
  createdAt: "2026-12-27T17:00:00.000Z",
  processedAt: null,
  coalescedIntoBatchId: null,
  coordinatorRunId: null,
});

const bodySectionBlocks = (blocks: ReturnType<typeof renderSlackOutboxCard>["blocks"]) =>
  blocks.filter((block): block is SlackSectionBlock => block.type === "section");

it("keeps short Outbox bodies in a single Slack section block without truncation", () => {
  const rendered = renderSlackOutboxCard({
    title: "Quick status",
    body: "All checks are green.",
    cardState: { kind: "plain" },
  });
  const sections = bodySectionBlocks(rendered.blocks);
  expect(sections).toHaveLength(1);
  expect(sections[0]!.text.text).toBe("*Quick status*\nAll checks are green.");
  expect(sections[0]!.text.text.length).toBeLessThanOrEqual(MAX_SLACK_SECTION_MRKDWN_CHARS);
  expect(sections[0]!.text.text).not.toContain("...[truncated]");
});

it("splits medium multi-paragraph bodies cleanly across 2-4 section blocks with no content loss", () => {
  const paragraphs = Array.from(
    { length: 12 },
    (_, index) => `Paragraph ${index + 1}: ${"detail ".repeat(95).trim()}`,
  );
  const body = paragraphs.join("\n\n");
  expect(body.length).toBeGreaterThan(7_500);
  expect(body.length).toBeLessThan(9_500);

  const rendered = renderSlackOutboxCard({
    title: "Weekly digest",
    body,
    cardState: { kind: "plain" },
  });
  const sections = bodySectionBlocks(rendered.blocks);
  expect(sections.length).toBeGreaterThanOrEqual(3);
  expect(sections.length).toBeLessThanOrEqual(MAX_SLACK_BODY_SECTION_BLOCKS);

  for (const section of sections) {
    expect(section.text.text.length).toBeGreaterThan(0);
    expect(section.text.text.length).toBeLessThanOrEqual(MAX_SLACK_SECTION_MRKDWN_CHARS);
    expect(section.text.text).not.toContain("...[truncated]");
  }

  const rejoined = sections.map((section) => section.text.text).join("\n\n");
  for (const paragraph of paragraphs) {
    expect(rejoined).toContain(paragraph);
  }
  expect(rendered.text.length).toBeLessThanOrEqual(MAX_SLACK_FALLBACK_CHARS);
});

it("caps huge bodies at 4 section blocks and appends an explicit truncation marker on the final chunk", () => {
  const paragraphs = Array.from(
    { length: 40 },
    (_, index) => `Section ${index + 1}: ${"analysis ".repeat(55).trim()}`,
  );
  const body = paragraphs.join("\n\n");
  expect(body.length).toBeGreaterThan(18_000);

  const rendered = renderSlackOutboxCard({
    title: "Full audit report",
    body,
    cardState: { kind: "plain" },
  });
  const sections = bodySectionBlocks(rendered.blocks);
  expect(sections).toHaveLength(MAX_SLACK_BODY_SECTION_BLOCKS);

  const totalSectionChars = sections.reduce((sum, section) => sum + section.text.text.length, 0);
  expect(totalSectionChars).toBeLessThanOrEqual(MAX_SLACK_TOTAL_BODY_MRKDWN_CHARS);

  for (const section of sections) {
    expect(section.text.text.length).toBeLessThanOrEqual(MAX_SLACK_SECTION_MRKDWN_CHARS);
  }
  expect(sections[0]!.text.text).not.toContain("...[truncated]");
  expect(sections[sections.length - 1]!.text.text).toContain("...[truncated]");
  expect(rendered.text.length).toBeLessThanOrEqual(MAX_SLACK_FALLBACK_CHARS);
});

it("closes and reopens fenced code blocks cleanly across split boundaries with preserved language tags", () => {
  const codeLines = Array.from(
    { length: 120 },
    (_, index) =>
      `const value${index} = "line-${String(index).padStart(3, "0")}-${"x".repeat(25)}";`,
  );
  const body = ["Here is the snippet:", "```ts", ...codeLines, "```", "End of snippet."].join("\n");
  expect(body.length).toBeGreaterThan(5_000);
  expect(body.length).toBeLessThan(8_000);

  const sections = splitSlackMrkdwnSections(body);
  expect(sections.length).toBeGreaterThanOrEqual(2);
  expect(sections.length).toBeLessThanOrEqual(MAX_SLACK_BODY_SECTION_BLOCKS);

  for (const section of sections) {
    expect(section.length).toBeLessThanOrEqual(MAX_SLACK_SECTION_MRKDWN_CHARS);
    const fenceLines = section.split("\n").filter((line) => line.startsWith("```"));
    expect(fenceLines.length % 2).toBe(0);
  }
  expect(sections[0]!.endsWith("\n```")).toBe(true);
  expect(sections[1]!.startsWith("```ts\n")).toBe(true);
  expect(sections.join("\n")).toContain("const value0 =");
  expect(sections.join("\n")).toContain("const value119 =");
  expect(sections[sections.length - 1]!).toContain("End of snippet.");
});

it("closes an open fenced code block before the truncation marker when a huge code block exceeds the cap", () => {
  const codeLines = Array.from(
    { length: 320 },
    (_, index) => `export const entry${index} = "${"z".repeat(40)}";`,
  );
  const body = ["```ts", ...codeLines, "```"].join("\n");
  expect(body.length).toBeGreaterThan(15_000);

  const sections = splitSlackMrkdwnSections(body);
  expect(sections).toHaveLength(MAX_SLACK_BODY_SECTION_BLOCKS);

  const totalChars = sections.reduce((sum, section) => sum + section.length, 0);
  expect(totalChars).toBeLessThanOrEqual(MAX_SLACK_TOTAL_BODY_MRKDWN_CHARS);
  for (const section of sections) {
    expect(section.length).toBeLessThanOrEqual(MAX_SLACK_SECTION_MRKDWN_CHARS);
  }

  const lastSection = sections[sections.length - 1]!;
  expect(lastSection).toContain("\n```\n...[truncated]");
  const lastFenceLines = lastSection.split("\n").filter((line) => line.startsWith("```"));
  expect(lastFenceLines.length % 2).toBe(0);
});

it("tracks mid-line list-item fences and 4-space-indented fenced blocks without inverting prose", () => {
  const proseParagraphs = Array.from(
    { length: 6 },
    (_, index) => `Prose section ${index + 1}: ${"context ".repeat(65).trim()}`,
  );
  const indentedCodeLines = Array.from(
    { length: 70 },
    (_, index) =>
      `    const item${index} = "value-${String(index).padStart(2, "0")}-${"y".repeat(25)}";`,
  );
  const body = [
    "- ```bash",
    "echo ready",
    "```",
    ...proseParagraphs,
    "- Nested code example:",
    "    ```ts",
    ...indentedCodeLines,
    "    ```",
    "Final note.",
  ].join("\n\n");

  const sections = splitSlackMrkdwnSections(body);
  expect(sections.length).toBeGreaterThanOrEqual(3);
  expect(sections.length).toBeLessThanOrEqual(MAX_SLACK_BODY_SECTION_BLOCKS);

  for (const section of sections) {
    expect(section.trim().length).toBeGreaterThan(0);
    expect(section.length).toBeLessThanOrEqual(MAX_SLACK_SECTION_MRKDWN_CHARS);
    const fenceCount = section.split("```").length - 1;
    expect(fenceCount % 2).toBe(0);
  }
  expect(sections[0]!).toContain("- ```bash");
  expect(sections[0]!.endsWith("\n```")).toBe(false);
  expect(sections.some((section) => section.startsWith("```ts\n"))).toBe(true);
  expect(sections[sections.length - 1]!).toContain("Final note.");
});

it("omits whitespace-only chunks when splitting multi-section bodies", () => {
  const body = `${"a".repeat(2_800)}\n\n${" ".repeat(3_000)}\n\n${"b".repeat(500)}`;
  const sections = splitSlackMrkdwnSections(body);
  expect(sections.length).toBeGreaterThanOrEqual(2);
  for (const section of sections) {
    expect(section.trim().length).toBeGreaterThan(0);
    expect(section.length).toBeLessThanOrEqual(MAX_SLACK_SECTION_MRKDWN_CHARS);
  }
  expect(sections.join("\n")).toContain("b".repeat(500));
});

it("splits unbroken lines safely without exceeding per-section limits or splitting surrogate pairs", () => {
  const unbroken = `${"a".repeat(MAX_SLACK_SECTION_MRKDWN_CHARS - 1)}🚀${"b".repeat(500)}`;
  const sections = splitSlackMrkdwnSections(unbroken);
  expect(sections).toHaveLength(2);
  expect(sections[0]!.length).toBeLessThanOrEqual(MAX_SLACK_SECTION_MRKDWN_CHARS);
  expect(sections[1]!.length).toBeLessThanOrEqual(MAX_SLACK_SECTION_MRKDWN_CHARS);
  expect(sections[0]!.charCodeAt(sections[0]!.length - 1)).not.toBe(0xd83d);
  expect(sections[1]!.startsWith("🚀")).toBe(true);
});

it("scrubs secrets across every generated section block and fallback text", () => {
  const slackSecret = ["xoxb", "1111111111", "firstchunksecret"].join("-");
  const openaiSecret = ["sk", "abcdefghijklmnopqrstuvwxyz123456"].join("-");
  const githubSecret = ["ghp", "1234567890abcdef1234567890abcdef"].join("_");
  const body = [
    `Chunk one secret: ${slackSecret}`,
    "a".repeat(2_850),
    `Chunk two secret: ${openaiSecret}`,
    "b".repeat(2_850),
    `Chunk three secret: ${githubSecret}`,
  ].join("\n\n");

  const rendered = renderSlackOutboxCard({
    title: "Secret scan",
    body,
    cardState: { kind: "plain" },
  });
  const sections = bodySectionBlocks(rendered.blocks);
  expect(sections.length).toBeGreaterThanOrEqual(3);

  const serializedBlocks = JSON.stringify(rendered.blocks);
  expect(serializedBlocks).not.toContain(slackSecret);
  expect(serializedBlocks).not.toContain(openaiSecret);
  expect(serializedBlocks).not.toContain(githubSecret);
  expect(sections.filter((section) => section.text.text.includes("[redacted]")).length).toBe(3);
  expect(rendered.text).not.toContain(slackSecret);
  expect(rendered.text).not.toContain(openaiSecret);
});

it("preserves open_options and artifactLink blocks after multi-section body blocks", () => {
  const longBody = Array.from(
    { length: 8 },
    (_, index) => `Finding ${index + 1}: ${"evidence ".repeat(75).trim()}`,
  ).join("\n\n");
  expect(longBody.length).toBeGreaterThan(4_500);

  const renderedShared = renderSlackOutboxCard({
    title: "Architecture review",
    body: longBody,
    cardState: {
      kind: "open_options",
      options: [
        { id: "opt-a", label: "Proceed with Option A", recommended: true },
        { id: "opt-b", label: "Hold for revisions" },
      ],
      optionHandles: new Map([
        ["opt-a", "handle-a"],
        ["opt-b", "handle-b"],
      ]),
    },
    artifactLink: {
      kind: "shared",
      title: "Architecture Review v1",
      shareUrl: "https://share.b3hub.dev/artifacts/arch-v1",
    },
  });

  const sections = bodySectionBlocks(renderedShared.blocks);
  expect(sections.length).toBeGreaterThanOrEqual(2);
  const actionsBlocks = renderedShared.blocks.filter(
    (block): block is SlackActionsBlock => block.type === "actions",
  );
  expect(actionsBlocks).toHaveLength(2);
  expect(actionsBlocks[0]!.block_id).toBe("b3_outbox_options");
  expect(actionsBlocks[1]!.block_id).toBe("b3_artifact_link_actions");
  expect(renderedShared.blocks[renderedShared.blocks.length - 2]!.type).toBe("actions");
  expect(renderedShared.blocks[renderedShared.blocks.length - 1]!.type).toBe("actions");

  const renderedUnshared = renderSlackOutboxCard({
    title: "Private report",
    body: longBody,
    cardState: { kind: "dismissed" },
    artifactLink: { kind: "unshared", title: "Private Analysis" },
  });
  const contextBlocks = renderedUnshared.blocks.filter(
    (block): block is SlackContextBlock => block.type === "context",
  );
  expect(contextBlocks).toHaveLength(2);
  expect(JSON.stringify(contextBlocks[0])).toContain("Dismissed in B3");
  expect(JSON.stringify(contextBlocks[1])).toContain("Artifact: *Private Analysis* (open in B3)");
});

it("adds Slack length and artifact guidance to single- and multi-destination Slack batches, and omits it for non-Slack batches", () => {
  const singlePrompt = formatInboxBatchPrompt([
    makeSlackInboxEvent({
      id: "evt-slack-1",
      channelId: "C01ENG",
      threadTs: "1733670000.000100",
      text: "Send me a full breakdown of all open PRs.",
    }),
  ]).prompt;

  expect(singlePrompt).toContain("under ~2,500 chars");
  expect(singlePrompt).toContain('`project_artifact` (`action: "publish"`)');
  expect(singlePrompt).toContain("UUID as `relatedArtifactId`");
  expect(singlePrompt).toContain("`project_hub` `notify_user`");
  expect(singlePrompt).toContain("don't call `share_publish` unless the user asks");

  const multiPrompt = formatInboxBatchPrompt([
    makeSlackInboxEvent({
      id: "evt-slack-dm",
      channelId: "D01DM",
      threadTs: "1733670000.000100",
      text: "Summarize the audit in DM.",
    }),
    makeSlackInboxEvent({
      id: "evt-slack-ch",
      channelId: "C01ENG",
      threadTs: "1733670001.000100",
      text: "Post the brief update in #eng.",
    }),
  ]).prompt;

  expect(multiPrompt).toContain("messages came from multiple Slack threads/DMs");
  expect(multiPrompt).toContain("Pass `replyToInboxEventId`");
  expect(multiPrompt).toContain("under ~2,500 chars");
  expect(multiPrompt).toContain('`project_artifact` (`action: "publish"`)');
  expect(multiPrompt).toContain("UUID as `relatedArtifactId`");
  expect(multiPrompt).toContain("don't call `share_publish` unless the user asks");

  const nonSlackPrompt = formatInboxBatchPrompt([makeNonSlackInboxEvent("evt-web-1")]).prompt;
  expect(nonSlackPrompt).not.toContain("under ~2,500 chars");
  expect(nonSlackPrompt).not.toContain("Keep Slack replies concise");
  expect(nonSlackPrompt).not.toContain("`relatedArtifactId`");
});

it("documents relatedArtifactId on notify_user in the project_hub MCP tool description", () => {
  expect(ProjectHubControlTool.description).toMatch(
    /notify_user\s*\([^)]*relatedArtifactId\?: UUID/,
  );
});
