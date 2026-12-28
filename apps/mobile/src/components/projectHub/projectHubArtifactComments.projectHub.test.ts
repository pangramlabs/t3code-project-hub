import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectArtifactCommentThread } from "@t3tools/contracts/projectHub";
import { expect, it } from "vite-plus/test";
import { partitionAndSortMobileArtifactComments } from "./projectHubArtifactComments";

it("keeps HTML element context without trying to relocate its quote as a Markdown passage", () => {
  const projectId = ProjectId.make("project");
  const createdAt = "2026-12-12T00:00:00Z";
  const thread: ProjectArtifactCommentThread = {
    anchor: {
      projectId,
      id: "a",
      artifactId: "prototype",
      artifactVersion: 1,
      anchorKind: "element",
      elementSelector: "#go",
      quote: "button Go",
      prefixContext: "",
      suffixContext: "",
      startOffset: 0,
      endOffset: 0,
      rootPostId: "post",
      createdAt,
      updatedAt: createdAt,
      resolvedAt: null,
      resolvedBy: null,
    },
    rootPost: {
      id: "post",
      projectId,
      channelId: "reviews",
      taskId: null,
      authorKind: "user",
      authorThreadId: null,
      authorLabel: "You",
      kind: "review",
      body: "Move",
      artifactIds: [],
      mentions: [],
      createdAt,
    },
    replies: [],
  };
  for (const markdown of [null, "# button Go"]) {
    const result = partitionAndSortMobileArtifactComments([thread], markdown, 2, false);
    expect(result.visible[0]?.thread.anchor).toEqual(thread.anchor);
    expect(result.visible[0]?.resolvedAnchor.startOffset).toBeNull();
  }
});
