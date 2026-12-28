import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";

const { readPreparedConnection, entities, settingsHydration } = vi.hoisted(() => ({
  readPreparedConnection: vi.fn<() => { httpBaseUrl: string } | null>(() => null),
  entities: {
    projects: [] as Array<Record<string, unknown>>,
    shellProjectId: null as string | null,
  },
  settingsHydration: {
    hydrated: true,
    finish: () => {},
    promise: Promise.resolve(),
  },
}));

vi.mock("~/state/session", () => ({ readPreparedConnection }));
vi.mock("~/state/entities", () => ({
  readThreadShell: () => (entities.shellProjectId ? { projectId: entities.shellProjectId } : null),
  readProject: (ref: { environmentId: string; projectId: string }) =>
    entities.projects.find(
      (project) => project.environmentId === ref.environmentId && project.id === ref.projectId,
    ) ?? null,
  readProjects: () => entities.projects,
  useProjects: () => entities.projects,
  useQuietThreadShell: () => null,
}));
vi.mock("./hooks/useSettings", async () => {
  const { DEFAULT_CLIENT_SETTINGS } = await import("@t3tools/contracts/settings");
  return {
    getClientSettings: () => DEFAULT_CLIENT_SETTINGS,
    useClientSettings: () => DEFAULT_CLIENT_SETTINGS,
    isClientSettingsHydrated: () => settingsHydration.hydrated,
    ensureClientSettingsHydrated: () => settingsHydration.promise,
  };
});
vi.mock("~/state/environments", () => ({
  readPrimaryEnvironmentId: () => null,
  usePrimaryEnvironmentId: () => null,
}));

import { useComposerDraftStore } from "./composerDraftStore";
import {
  recordVisitForThread,
  resetBrowserHistoryForTests,
  startPreviewTitleRecording,
  useBrowserHistoryStore,
} from "./browserHistoryStore";
import { resetPreviewStateForTests } from "./previewStateStore";

beforeEach(() => {
  readPreparedConnection.mockReturnValue(null);
  entities.projects = [];
  entities.shellProjectId = null;
  settingsHydration.hydrated = true;
  settingsHydration.promise = Promise.resolve();
  useComposerDraftStore.setState({ draftThreadsByThreadKey: {} });
});
afterEach(() => vi.restoreAllMocks());

const threadRef = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
};

function resetStores(): () => void {
  resetBrowserHistoryForTests();
  resetPreviewStateForTests();
  return startPreviewTitleRecording();
}

describe("titles before registration", () => {
  beforeEach(resetStores);

  it("keeps a surviving secondary project writing to its own qualified history bucket after primary deletion", () => {
    const secondaryId = ProjectId.make("pangram-verify");
    const envId = threadRef.environmentId;
    const secondaryProject = {
      id: secondaryId,
      environmentId: envId,
      workspaceRoot: "/home/ben/pangram",
      title: "Pangram Verify",
      repositoryIdentity: null,
      createdAt: "2026-07-02T00:00:00.000Z",
      updatedAt: "2026-07-02T00:00:00.000Z",
    };
    const primaryKey = `${envId}:/home/ben/pangram`;
    const qualifiedKey = `${primaryKey}::${secondaryId}`;

    // Primary had its own history under the unqualified key; secondary had history under its qualified key.
    useBrowserHistoryStore.getState().recordVisit(primaryKey, "http://primary.test/", 1);
    useBrowserHistoryStore.getState().recordVisit(qualifiedKey, "http://verify-old.test/", 2);

    // Primary is deleted, leaving secondary as the sole project for that workspace.
    entities.projects = [secondaryProject];
    entities.shellProjectId = secondaryId;

    recordVisitForThread(threadRef, "http://verify-new.test/", 3);

    expect(useBrowserHistoryStore.getState().byProjectKey[qualifiedKey]?.map((e) => e.url)).toEqual(
      ["http://verify-new.test/", "http://verify-old.test/"],
    );
    expect(useBrowserHistoryStore.getState().byProjectKey[primaryKey]?.map((e) => e.url)).toEqual([
      "http://primary.test/",
    ]);
  });
});
