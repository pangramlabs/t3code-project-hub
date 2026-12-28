import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  type ProjectArtifactContent,
  type ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const ENV_ID = EnvironmentId.make("env-studio-ready");
const PROJECT_ID = ProjectId.make("proj-studio-ready");
const NOW = "2026-11-30T12:00:00.000Z";

// Stands in for whatever answers the shell's path without being the shell, such as an SPA
// fallback. It never says ready, and echoes every message it receives, in order.
vi.mock(import("@t3tools/shared/artifactFrame"), async (original) => ({
  ...(await original()),
  ARTIFACT_FRAME_PATH: `data:text/html,${encodeURIComponent(`<script>
    window.addEventListener("message", function (e) {
      parent.postMessage({ type: "test:impostor-got", data: e.data }, "*");
    });
    window.addEventListener("load", function () {
      parent.postMessage({ type: "test:impostor-loaded" }, "*");
    });
  </script>`)}` as never,
}));

vi.mock(import("./artifactStudioLiveData"), async () => {
  const { Atom } = await import("effect/reactivity");
  return { artifactLiveDataEnabledAtom: (() => Atom.make(() => false)) as never };
});

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      projectHubBoardCreateTask: { permissionAtom: () => Atom.make(() => false) } as never,
    },
  };
});

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => async () => ({ _tag: "Failure" as const, cause: null })) as never,
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useThreadShellsForProjectRefs: () => [],
}));

vi.mock(import("../../hooks/useHtmlRenderTheme"), () => ({
  useHtmlRenderTheme: () => ({ appearance: "dark" as const, variables: {} }),
}));

import { ArtifactStudioFrame } from "./ArtifactStudioFrame";

const artifact = {
  id: "art-impostor",
  projectId: PROJECT_ID,
  slug: "impostor",
  title: "Impostor",
  kind: "html",
  mimeType: "text/html",
  summary: "",
  tags: [],
  pinned: false,
  currentVersion: 1,
  sourceThreadId: null,
  sourceRunId: null,
  sourcePath: null,
  createdAt: NOW,
  updatedAt: NOW,
  archivedAt: null,
} satisfies ProjectArtifactContent["artifact"];

const loaded: ProjectArtifactContent = {
  artifact,
  version: {
    id: "ver-impostor-1",
    artifactId: artifact.id,
    version: 1,
    sha256: "sha-impostor-1",
    byteSize: 15,
    changeNote: "",
    createdByThreadId: null,
    createdByRunId: null,
    createdAt: NOW,
  },
  content: "<p>artifact</p>",
};

const snapshot: ProjectHubSnapshot = {
  projectId: PROJECT_ID,
  config: {
    projectId: PROJECT_ID,
    enabled: true,
    goal: "",
    coordinatorThreadId: null,
    coordinatorModelSelection: null,
    workerModelPreferences: { implementation: null, review: null },
    attentionPolicy: { mode: "balanced", digestIntervalMinutes: 30 },
    dreamConfig: {
      enabled: false,
      modelSelection: null,
      idleMinutes: 30,
      minEvents: 5,
      lastDreamAt: null,
    },
    rotationConfig: DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
    reviewPolicy: DEFAULT_PROJECT_HUB_REVIEW_POLICY,
    allowCrossProjectMessages: true,
    maxWakesPerHour: DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
    inboxCoalesceMs: 1_000,
    createdAt: NOW,
    updatedAt: NOW,
  },
  channels: [],
  tasks: [],
  recentPosts: [],
  memoryFiles: [],
  artifacts: [artifact],
  timers: [],
  outbox: [],
  recentInbox: [],
  recentDreamRuns: [],
  circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  revision: 1,
};

describe("ArtifactStudioFrame shell handshake", () => {
  it("sends the artifact only to a frame shell that said ready", async () => {
    const received: unknown[] = [];
    let impostorLoaded = false;
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === "test:impostor-got") received.push(event.data.data);
      if (event.data?.type === "test:impostor-loaded") impostorLoaded = true;
    };
    window.addEventListener("message", onMessage);
    try {
      await using screen = await render(
        <ArtifactStudioFrame
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={snapshot}
          loaded={loaded}
        />,
      );
      await vi.waitFor(() => {
        expect(impostorLoaded).toBe(true);
      });
      // Posted after the frame loaded, so its echo follows any mount the host sent on load.
      screen.container
        .querySelector("iframe")
        ?.contentWindow?.postMessage({ type: "test:ping" }, "*");
      await vi.waitFor(() => {
        expect(received).toContainEqual({ type: "test:ping" });
      });
      expect(received).toEqual([{ type: "test:ping" }]);
    } finally {
      window.removeEventListener("message", onMessage);
    }
  });
});
