import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { artifactLinkHref } from "@t3tools/shared/artifactLinks";
import { describe, expect, it } from "vite-plus/test";

import { enrichedArtifactLinkPresentation } from "../../lib/enrichedLinkPresentation";
import { resolveMarkdownLinkPresentation } from "../../lib/markdownLinks";
import {
  applyDeepLinkToViewState,
  buildProjectHubDeepLinkSignature,
  createInitialProjectHubViewState,
  resolveProjectHubMarkdownLinkAction,
} from "./projectHubLayout";

const ENV_ID = EnvironmentId.make("env-mobile-art");
const PROJECT_ID = ProjectId.make("mcp:proj-mobile-art");

describe("Mobile artifact deep links", () => {
  it("recognizes valid t3-artifact links in markdownLinks and enrichedLinkPresentation and rejects invalid ones", () => {
    const validHref = artifactLinkHref({
      environmentId: ENV_ID,
      projectId: PROJECT_ID,
      artifactId: "art-99",
    });

    expect(resolveMarkdownLinkPresentation(validHref)).toEqual({
      kind: "link",
      href: validHref,
    });
    expect(enrichedArtifactLinkPresentation(validHref)).toBeDefined();

    for (const invalid of [
      "t3-artifact://v2/env/proj/art",
      "t3-artifact://v1/env/proj",
      "t3-artifact:javascript:alert(1)",
    ]) {
      expect(resolveMarkdownLinkPresentation(invalid)).toEqual({
        kind: "link",
        href: null,
      });
      expect(enrichedArtifactLinkPresentation(invalid)).toBeUndefined();
    }
  });

  it("initializes and reapplies ProjectHubViewState artifact deep links with monotonic nonce", () => {
    const initial = createInitialProjectHubViewState({
      deepLink: { artifactId: "art-initial" },
    });
    expect(initial).toMatchObject({
      activeTab: "artifacts",
      compactPane: "hub",
      requestedArtifactId: "art-initial",
      requestedArtifactNonce: 1,
    });

    const sig1 = buildProjectHubDeepLinkSignature({
      tab: "artifacts",
      artifactId: "art-initial",
      linkEventId: 1,
    });
    const sig2 = buildProjectHubDeepLinkSignature({
      tab: "artifacts",
      artifactId: "art-initial",
      linkEventId: 2,
    });
    expect(sig1).not.toBe(sig2);

    const reapplied = applyDeepLinkToViewState(initial, {
      tab: "artifacts",
      artifactId: "art-initial",
      linkEventId: 2,
    });
    expect(reapplied).toMatchObject({
      activeTab: "artifacts",
      compactPane: "hub",
      requestedArtifactId: "art-initial",
      requestedArtifactNonce: 2,
    });
  });

  it("routes valid t3-artifact links in ProjectHubMarkdown to the artifact target and preserves thread/external fallback", () => {
    const href = artifactLinkHref({
      environmentId: ENV_ID,
      projectId: PROJECT_ID,
      artifactId: "art-deep-1",
    });

    expect(resolveProjectHubMarkdownLinkAction(href, ENV_ID)).toEqual({
      kind: "artifact",
      environmentId: ENV_ID,
      projectId: PROJECT_ID,
      artifactId: "art-deep-1",
    });

    expect(resolveProjectHubMarkdownLinkAction("t3-thread://v1/thread-1", ENV_ID)).toEqual({
      kind: "thread",
      environmentId: ENV_ID,
      threadId: ThreadId.make("thread-1"),
      sameEnvironment: true,
    });

    expect(resolveProjectHubMarkdownLinkAction("t3-artifact://v2/env/proj/art", ENV_ID)).toEqual({
      kind: "external",
      href: "t3-artifact://v2/env/proj/art",
    });
  });
});
