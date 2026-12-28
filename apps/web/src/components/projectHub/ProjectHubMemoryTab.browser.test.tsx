import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ProjectHubRequestError,
  type ProjectHubSnapshot,
  type ProjectMemoryFile,
  type ProjectProvisionalHabit,
} from "@t3tools/contracts/projectHub";
import * as Cause from "effect/Cause";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const ENV_ID = EnvironmentId.make("env-memory");
const PROJECT_ID = ProjectId.make("proj-memory");
const NOW = "2026-11-30T18:00:00.000Z";

const mockState = vi.hoisted(() => ({
  files: new Map<string, string>(),
  readGates: new Map<string, Promise<void>>(),
  readHolds: new Map<string, Array<Promise<string>>>(),
  canOperate: true,
  write: vi.fn(),
  history: vi.fn(),
  revert: vi.fn(),
  search: vi.fn(),
  promoteHabit: vi.fn(),
  keepHabit: vi.fn(),
  dismissHabit: vi.fn(),
  restoreHabit: vi.fn(),
  pruneStaleHabits: vi.fn(),
  confirm: vi.fn(),
}));

function memoryFile(relPath: string, content: string, revision = 1): ProjectMemoryFile {
  return {
    projectId: PROJECT_ID,
    relPath,
    revision,
    sha256: "sha",
    byteSize: content.length,
    summary: relPath === "MEMORY.md" ? "Project memory index" : "",
    pinned: relPath === "MEMORY.md",
    updatedByThreadId: null,
    updatedByActor: "coordinator",
    updatedAt: NOW,
    content,
  };
}

// Matched by payload: importing state/server here would cycle back into this mocked module.
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    runAtomCommand: (async (
      registry: unknown,
      command: unknown,
      payload: unknown,
      options: unknown,
    ) => {
      const input = (payload as { input?: { projectId?: unknown; relPath?: unknown } } | null)
        ?.input;
      if (input?.projectId === PROJECT_ID && typeof input.relPath === "string") {
        const hold = mockState.readHolds.get(input.relPath)?.shift();
        await mockState.readGates.get(input.relPath);
        const content = hold === undefined ? mockState.files.get(input.relPath) : await hold;
        return content === undefined
          ? { _tag: "Failure", cause: Cause.fail(new Error(`missing ${input.relPath}`)) }
          : { _tag: "Success", value: memoryFile(input.relPath, content) };
      }
      return actual.runAtomCommand(
        registry as never,
        command as never,
        payload as never,
        options as never,
      );
    }) as typeof actual.runAtomCommand,
  };
});

vi.mock(import("../../state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  const withPermission = <T extends object>(cmd: T) => ({
    ...cmd,
    permissionAtom: () => Atom.make(() => mockState.canOperate),
  });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      projectHubMemoryWrite: withPermission(actual.serverEnvironment.projectHubMemoryWrite),
      projectHubMemoryRevert: withPermission(actual.serverEnvironment.projectHubMemoryRevert),
      projectHubHabitPromote: withPermission(actual.serverEnvironment.projectHubHabitPromote),
      projectHubHabitKeep: withPermission(actual.serverEnvironment.projectHubHabitKeep),
      projectHubHabitDismiss: withPermission(actual.serverEnvironment.projectHubHabitDismiss),
      projectHubHabitRestore: withPermission(actual.serverEnvironment.projectHubHabitRestore),
      projectHubHabitPruneStale: withPermission(actual.serverEnvironment.projectHubHabitPruneStale),
    },
  };
});

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => {
  const { serverEnvironment } = await import("../../state/server");
  return {
    ...(await importOriginal()),
    useAtomCommand: ((command: unknown) => {
      if (command === serverEnvironment.projectHubMemoryWrite) return mockState.write;
      if (command === serverEnvironment.projectHubMemoryHistory) return mockState.history;
      if (command === serverEnvironment.projectHubMemoryRevert) return mockState.revert;
      if (command === serverEnvironment.projectHubMemorySearch) return mockState.search;
      if (command === serverEnvironment.projectHubHabitPromote) return mockState.promoteHabit;
      if (command === serverEnvironment.projectHubHabitKeep) return mockState.keepHabit;
      if (command === serverEnvironment.projectHubHabitDismiss) return mockState.dismissHabit;
      if (command === serverEnvironment.projectHubHabitRestore) return mockState.restoreHabit;
      if (command === serverEnvironment.projectHubHabitPruneStale)
        return mockState.pruneStaleHabits;
      return vi.fn().mockResolvedValue({ _tag: "Success", value: undefined });
    }) as never,
  };
});

vi.mock(import("../../localApi"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readLocalApi: () => ({ dialogs: { confirm: mockState.confirm } }) as never,
  };
});

import { act, render } from "../../../test/render";
import "../../index.css";
import { toastManager } from "../ui/toast";
import { ProjectHubMemoryTab } from "./ProjectHubMemoryTab";

function makeSnapshot(options?: {
  readonly memoryFiles?: ReadonlyArray<ReturnType<typeof memoryFile>>;
  readonly provisionalHabits?: ReadonlyArray<ProjectProvisionalHabit>;
}): ProjectHubSnapshot {
  const defaultFiles = [
    memoryFile("MEMORY.md", ""),
    memoryFile("decisions.md", ""),
    memoryFile("topics/architecture.md", ""),
  ];
  const files = (options?.memoryFiles ?? defaultFiles).map(
    ({ content: _content, ...meta }) => meta,
  );
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Keep memory readable",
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
      rotationConfig: {
        enabled: true,
        maxTurnsBeforeRotate: 40,
        maxHoursBeforeRotate: 24,
        lastRotatedAt: null,
        rotationCount: 0,
      },
      reviewPolicy: { maxRounds: 4, escalateUnresolvedP1: true },
      allowCrossProjectMessages: true,
      maxWakesPerHour: 50,
      inboxCoalesceMs: 1000,
      createdAt: NOW,
      updatedAt: NOW,
    },
    channels: [],
    tasks: [],
    recentPosts: [],
    memoryFiles: files,
    ...(options?.provisionalHabits !== undefined
      ? { provisionalHabits: [...options.provisionalHabits] }
      : {}),
    artifacts: [],
    timers: [],
    outbox: [],
    recentInbox: [],
    recentDreamRuns: [],
    circuitBreaker: {
      wakesInWindow: 0,
      maxWakesPerHour: 20,
      tripped: false,
      cooldownUntil: null,
    },
    revision: 1,
  };
}

const MEMORY_MD = [
  "# Project Memory",
  "",
  "- **Stack:** Effect and React",
  "- See [decisions](decisions.md) and [docs](https://example.com/docs).",
  "- Architecture lives in [architecture](topics/architecture.md).",
  "",
  "Run `vp test` before pushing.",
].join("\n");

function revision(relPath: string, rev: number) {
  return {
    id: `${relPath}:${rev}`,
    projectId: PROJECT_ID,
    relPath,
    revision: rev,
    content: `${relPath} at r${rev}`,
    reason: "",
    actorThreadId: null,
    actorKind: "coordinator",
    createdAt: NOW,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function resetMocks() {
  mockState.canOperate = true;
  mockState.files = new Map([
    ["MEMORY.md", MEMORY_MD],
    ["decisions.md", "# Decisions\n\nUse SQLite for memory."],
    ["topics/architecture.md", "# Architecture\n\nBack to [the index](../MEMORY.md)."],
  ]);
  mockState.readGates = new Map();
  mockState.readHolds = new Map();
  mockState.confirm.mockReset().mockResolvedValue(false);
  mockState.search.mockReset().mockResolvedValue({ _tag: "Success", value: { hits: [] } });
  mockState.promoteHabit.mockReset().mockResolvedValue({
    _tag: "Success",
    value: {
      habit: {
        id: "h-1",
        projectId: PROJECT_ID,
        title: "Promoted",
        ruleText: "Rule",
        rationale: "",
        source: "dream",
        sourceModelKey: null,
        status: "promoted",
        staleReason: null,
        createdAt: NOW,
        updatedAt: NOW,
        lastConfirmedAt: NOW,
      },
      instructionsFile: memoryFile(
        "INSTRUCTIONS.md",
        "# Project Instructions\n\n## Promoted Laws\n- Rule\n",
        2,
      ),
    },
  });
  mockState.keepHabit.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mockState.dismissHabit.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mockState.restoreHabit.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mockState.pruneStaleHabits.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { dismissedCount: 1, habits: [] },
  });
  mockState.history
    .mockReset()
    .mockImplementation(async ({ input }: { input: { relPath: string } }) => ({
      _tag: "Success",
      value: { revisions: [revision(input.relPath, 1)] },
    }));
  mockState.revert
    .mockReset()
    .mockImplementation(async ({ input }: { input: { relPath: string } }) => ({
      _tag: "Success",
      value: memoryFile(input.relPath, mockState.files.get(input.relPath) ?? "", 4),
    }));
  mockState.write
    .mockReset()
    .mockImplementation(
      async ({
        input,
      }: {
        input: { relPath: string; content: string; summary: string; pinned: boolean };
      }) => {
        mockState.files.set(input.relPath, input.content);
        return {
          _tag: "Success",
          value: {
            ...memoryFile(input.relPath, input.content, 2),
            summary: input.summary,
            pinned: input.pinned,
          },
        };
      },
    );
}

async function renderTab(snapshot: ProjectHubSnapshot = makeSnapshot()) {
  await page.viewport(1200, 800);
  const container = document.createElement("div");
  container.className = "flex h-[720px] w-[1080px] flex-col";
  return render(
    <ProjectHubMemoryTab environmentId={ENV_ID} projectId={PROJECT_ID} snapshot={snapshot} />,
    { container },
  );
}

it("opens a memory file as rendered Markdown and edits it in a full-height editor", async () => {
  resetMocks();
  await using screen = await renderTab();

  await expect.element(page.getByRole("heading", { name: "Project Memory" })).toBeVisible();
  expect(screen.container.querySelector("strong")?.textContent).toBe("Stack:");
  expect(screen.container.textContent).not.toContain("**Stack:**");
  expect(screen.container.textContent).toContain("Project memory index");
  expect(page.getByLabelText("Memory file content").query()).toBeNull();
  await expect.element(page.getByRole("button", { name: "Pinned" })).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Edit" }));
  const editor = page.getByLabelText("Memory file content");
  await expect.element(editor).toHaveValue(MEMORY_MD);
  await expect.element(page.getByLabelText("Memory file summary")).toBeVisible();

  const pane = editor.element().parentElement!.getBoundingClientRect();
  const editorRect = editor.element().getBoundingClientRect();
  expect(editorRect.bottom).toBeGreaterThan(pane.bottom - 2);
  expect(editorRect.height).toBeGreaterThan(pane.height * 0.75);

  await userEvent.fill(editor, "# Discarded");
  await userEvent.click(page.getByRole("button", { name: "Cancel" }));
  await expect.element(page.getByRole("heading", { name: "Project Memory" })).toBeVisible();
  expect(mockState.write).not.toHaveBeenCalled();

  await userEvent.click(page.getByRole("button", { name: "Edit" }));
  await expect.element(page.getByLabelText("Memory file content")).toHaveValue(MEMORY_MD);
  await userEvent.fill(page.getByLabelText("Memory file content"), "# Updated memory");
  await userEvent.click(page.getByRole("button", { name: "Save" }));

  await expect.element(page.getByRole("heading", { name: "Updated memory" })).toBeVisible();
  expect(page.getByLabelText("Memory file content").query()).toBeNull();
  expect(mockState.write).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({
        relPath: "MEMORY.md",
        content: "# Updated memory",
        expectedRevision: 1,
      }),
    }),
  );
});

it("opens relative links to other memory files inside the tab", async () => {
  resetMocks();
  const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
  try {
    await using screen = await renderTab();

    await expect.element(page.getByRole("heading", { name: "Project Memory" })).toBeVisible();
    // External links are left to the browser: the tab keeps MEMORY.md open.
    const keepPageInPlace = (event: Event) => event.preventDefault();
    window.addEventListener("click", keepPageInPlace, { capture: true });
    try {
      await userEvent.click(page.getByRole("link", { name: "docs" }));
    } finally {
      window.removeEventListener("click", keepPageInPlace, { capture: true });
    }
    await expect.element(page.getByRole("heading", { name: "Project Memory" })).toBeVisible();

    await userEvent.click(page.getByRole("link", { name: "decisions" }));
    await expect.element(page.getByRole("heading", { name: "Decisions" })).toBeVisible();
    expect(screen.container.textContent).toContain("Use SQLite for memory.");
    expect(openSpy).not.toHaveBeenCalled();
  } finally {
    openSpy.mockRestore();
  }
});

it("follows topics/ and ../ links between memory files", async () => {
  resetMocks();
  await using screen = await renderTab();

  await userEvent.click(page.getByRole("link", { name: "architecture" }));
  await expect.element(page.getByRole("heading", { name: "Architecture" })).toBeVisible();
  expect(screen.container.textContent).toContain("topics/architecture.md");

  await userEvent.click(page.getByRole("link", { name: "the index" }));
  await expect.element(page.getByRole("heading", { name: "Project Memory" })).toBeVisible();
});

it("pins the open file from the read view", async () => {
  resetMocks();
  await using screen = await renderTab();

  await userEvent.click(screen.getByRole("button", { name: /^decisions\.md/ }));
  await expect.element(page.getByRole("heading", { name: "Decisions" })).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Pin", exact: true }));

  await expect.element(page.getByRole("button", { name: "Pinned", exact: true })).toBeVisible();
  expect(mockState.write).toHaveBeenCalledTimes(1);
  expect(mockState.write).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({
        relPath: "decisions.md",
        content: "# Decisions\n\nUse SQLite for memory.",
        pinned: true,
        expectedRevision: 1,
        reason: "Pinned",
      }),
    }),
  );
});

it("never pins the next file with the previous file's content while its read is pending", async () => {
  resetMocks();
  await using screen = await renderTab();
  await expect.element(page.getByRole("heading", { name: "Project Memory" })).toBeVisible();

  let releaseRead!: () => void;
  mockState.readGates.set(
    "decisions.md",
    new Promise<void>((resolve) => {
      releaseRead = resolve;
    }),
  );
  await userEvent.click(screen.getByRole("button", { name: /^decisions\.md/ }));
  const pin = page.getByRole("button", { name: /^Pin/ });
  // A DOM click reaches the handler whenever the button is enabled.
  (pin.element() as HTMLButtonElement).click();
  await expect.element(pin).toBeDisabled();

  releaseRead();
  await expect.element(page.getByRole("heading", { name: "Decisions" })).toBeVisible();
  expect(mockState.write).not.toHaveBeenCalled();
  expect(mockState.files.get("decisions.md")).toBe("# Decisions\n\nUse SQLite for memory.");
});

it("shows an error when a write conflicts", async () => {
  resetMocks();
  const toastSpy = vi.spyOn(toastManager, "add");
  mockState.write.mockResolvedValue({
    _tag: "Failure",
    cause: Cause.fail(
      new ProjectHubRequestError({
        code: "conflict",
        message: "MEMORY.md is at r3, expected r1",
      }),
    ),
  });
  try {
    await using _screen = await renderTab();
    await userEvent.click(page.getByRole("button", { name: "Edit" }));
    await userEvent.fill(page.getByLabelText("Memory file content"), "# Stale edit");
    await userEvent.click(page.getByRole("button", { name: "Save" }));

    await expect
      .poll(() => toastSpy.mock.calls.map(([toast]) => toast.title))
      .toContain("Failed to save memory file");
    await expect.element(page.getByLabelText("Memory file content")).toHaveValue("# Stale edit");
    await expect.element(page.getByRole("button", { name: "Save" })).toBeEnabled();
  } finally {
    toastSpy.mockRestore();
  }
});

it("asks before a file switch drops unsaved edits", async () => {
  resetMocks();
  await using screen = await renderTab();
  await userEvent.click(page.getByRole("button", { name: "Edit" }));
  await userEvent.fill(page.getByLabelText("Memory file content"), "# Draft");

  await userEvent.click(screen.getByRole("button", { name: /^decisions\.md/ }));
  expect(mockState.confirm).toHaveBeenCalledTimes(1);
  await expect.element(page.getByLabelText("Memory file content")).toHaveValue("# Draft");

  mockState.confirm.mockResolvedValue(true);
  await userEvent.click(screen.getByRole("button", { name: /^decisions\.md/ }));
  await expect.element(page.getByRole("heading", { name: "Decisions" })).toBeVisible();
  expect(mockState.write).not.toHaveBeenCalled();
});

it("drops a Pin response that lands after the user opened another file", async () => {
  resetMocks();
  await using screen = await renderTab();
  await expect.element(page.getByRole("heading", { name: "Project Memory" })).toBeVisible();

  const write = deferred<unknown>();
  mockState.write.mockImplementationOnce(() => write.promise);
  await userEvent.click(page.getByRole("button", { name: "Pinned", exact: true }));
  expect(mockState.write).toHaveBeenCalledTimes(1);

  await userEvent.click(screen.getByRole("button", { name: /^decisions\.md/ }));
  await expect.element(page.getByRole("heading", { name: "Decisions" })).toBeVisible();

  await act(async () => {
    write.resolve({
      _tag: "Success",
      value: { ...memoryFile("MEMORY.md", MEMORY_MD, 2), pinned: false },
    });
    await write.promise;
  });

  expect(page.getByRole("heading", { name: "Project Memory" }).query()).toBeNull();
  expect(page.getByRole("heading", { name: "Decisions" }).query()).not.toBeNull();
  await expect.element(page.getByRole("button", { name: "Edit" })).toBeEnabled();
  await expect.element(page.getByRole("button", { name: "Pin", exact: true })).toBeEnabled();
});

it("ignores a stale History response so Revert never mixes files", async () => {
  resetMocks();
  await using screen = await renderTab();
  await expect.element(page.getByRole("heading", { name: "Project Memory" })).toBeVisible();

  const memoryHistory = deferred<unknown>();
  mockState.history.mockImplementationOnce(() => memoryHistory.promise);
  await userEvent.click(page.getByRole("button", { name: "History" }));

  await userEvent.click(screen.getByRole("button", { name: /^decisions\.md/ }));
  await expect.element(page.getByRole("heading", { name: "Decisions" })).toBeVisible();
  mockState.history.mockResolvedValueOnce({
    _tag: "Success",
    value: { revisions: [revision("decisions.md", 2), revision("decisions.md", 1)] },
  });
  await userEvent.click(page.getByRole("button", { name: "History" }));
  await expect.element(page.getByText("decisions.md at r2")).toBeVisible();

  await act(async () => {
    memoryHistory.resolve({
      _tag: "Success",
      value: { revisions: [revision("MEMORY.md", 3), revision("MEMORY.md", 2)] },
    });
    await memoryHistory.promise;
  });

  expect(page.getByText("MEMORY.md at r3").query()).toBeNull();
  expect(page.getByText("decisions.md at r2").query()).not.toBeNull();
  await userEvent.click(page.getByRole("button", { name: "Revert" }));
  expect(mockState.revert).toHaveBeenCalledTimes(1);
  expect(mockState.revert).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({ relPath: "decisions.md", targetRevision: 2 }),
    }),
  );
});

it("keeps the newest History rows when an older response for the same file lands late", async () => {
  resetMocks();
  await using _screen = await renderTab();
  await expect.element(page.getByRole("heading", { name: "Project Memory" })).toBeVisible();

  const firstHistory = deferred<unknown>();
  mockState.history.mockImplementationOnce(() => firstHistory.promise);
  await userEvent.click(page.getByRole("button", { name: "History" }));
  await userEvent.click(page.getByRole("button", { name: "History" }));

  mockState.history.mockResolvedValueOnce({
    _tag: "Success",
    value: { revisions: [revision("MEMORY.md", 3), revision("MEMORY.md", 1)] },
  });
  await userEvent.click(page.getByRole("button", { name: "History" }));
  await expect.element(page.getByText("MEMORY.md at r3")).toBeVisible();

  await act(async () => {
    firstHistory.resolve({ _tag: "Success", value: { revisions: [revision("MEMORY.md", 1)] } });
    await firstHistory.promise;
  });

  expect(page.getByText("MEMORY.md at r3").query()).not.toBeNull();
});

it("drops a reload that lands after the user went A to B and back to A", async () => {
  resetMocks();
  await using screen = await renderTab();
  await expect.element(page.getByRole("heading", { name: "Project Memory" })).toBeVisible();

  const staleRead = deferred<string>();
  mockState.readHolds.set("MEMORY.md", [staleRead.promise]);
  await userEvent.click(screen.getByRole("button", { name: /^MEMORY\.md/ }));
  await userEvent.click(screen.getByRole("button", { name: /^decisions\.md/ }));
  await expect.element(page.getByRole("heading", { name: "Decisions" })).toBeVisible();

  mockState.files.set("MEMORY.md", "# Fresh memory");
  await userEvent.click(screen.getByRole("button", { name: /^MEMORY\.md/ }));
  await expect.element(page.getByRole("heading", { name: "Fresh memory" })).toBeVisible();

  await act(async () => {
    staleRead.resolve("# Stale memory");
    await staleRead.promise;
  });

  expect(page.getByRole("heading", { name: "Stale memory" }).query()).toBeNull();
  expect(page.getByRole("heading", { name: "Fresh memory" }).query()).not.toBeNull();
});

it("locks the file while a Pin is in flight", async () => {
  resetMocks();
  await using _screen = await renderTab();
  await expect.element(page.getByRole("heading", { name: "Project Memory" })).toBeVisible();

  const write = deferred<unknown>();
  mockState.write.mockImplementationOnce(() => write.promise);
  await userEvent.click(page.getByRole("button", { name: "Pinned", exact: true }));
  await expect.element(page.getByRole("button", { name: "Edit" })).toBeDisabled();

  await act(async () => {
    write.resolve({
      _tag: "Success",
      value: { ...memoryFile("MEMORY.md", MEMORY_MD, 2), pinned: false },
    });
    await write.promise;
  });
  await expect.element(page.getByRole("button", { name: "Pin", exact: true })).toBeEnabled();
  await expect.element(page.getByRole("button", { name: "Edit" })).toBeEnabled();
});

it("keeps the editor read-only while a Save is in flight", async () => {
  resetMocks();
  await using _screen = await renderTab();
  await userEvent.click(page.getByRole("button", { name: "Edit" }));
  const editor = page.getByLabelText("Memory file content");
  await userEvent.fill(editor, "# Saved draft");

  const write = deferred<unknown>();
  mockState.write.mockImplementationOnce(() => write.promise);
  await userEvent.click(page.getByRole("button", { name: "Save" }));
  await expect.element(editor).toHaveAttribute("readonly");
  await expect.element(page.getByLabelText("Memory file summary")).toHaveAttribute("readonly");

  await act(async () => {
    write.resolve({ _tag: "Success", value: memoryFile("MEMORY.md", "# Saved draft", 2) });
    await write.promise;
  });
  await expect.element(page.getByRole("heading", { name: "Saved draft" })).toBeVisible();
});

it("locks the file while a Revert is in flight", async () => {
  resetMocks();
  mockState.history.mockResolvedValue({
    _tag: "Success",
    value: { revisions: [revision("MEMORY.md", 2), revision("MEMORY.md", 1)] },
  });
  await using _screen = await renderTab();
  await expect.element(page.getByRole("heading", { name: "Project Memory" })).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "History" }));

  const revert = deferred<unknown>();
  mockState.revert.mockImplementationOnce(() => revert.promise);
  await userEvent.click(page.getByRole("button", { name: "Revert" }));
  await expect.element(page.getByRole("button", { name: "Edit" })).toBeDisabled();
  await expect.element(page.getByRole("button", { name: "Pinned", exact: true })).toBeDisabled();

  await act(async () => {
    revert.resolve({ _tag: "Success", value: memoryFile("MEMORY.md", "# Reverted", 3) });
    await revert.promise;
  });
  await expect.element(page.getByRole("heading", { name: "Reverted" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Edit" })).toBeEnabled();
});

it("guards Create against dropping edits, stale spinners and existing paths", async () => {
  resetMocks();
  const toastSpy = vi.spyOn(toastManager, "add");
  try {
    await using screen = await renderTab();
    await userEvent.click(page.getByRole("button", { name: "Edit" }));
    await userEvent.fill(page.getByLabelText("Memory file content"), "# Draft");

    await userEvent.click(page.getByRole("button", { name: "New Memory File" }));
    await userEvent.fill(page.getByLabelText("New memory file path"), "topics/new.md");
    await userEvent.click(page.getByRole("button", { name: "Create" }));
    expect(mockState.confirm).toHaveBeenCalledTimes(1);
    await expect.element(page.getByLabelText("Memory file content")).toHaveValue("# Draft");
    expect(screen.container.textContent).not.toContain("new file");

    await userEvent.fill(page.getByLabelText("New memory file path"), "Decisions.md");
    await userEvent.click(page.getByRole("button", { name: "Create" }));
    await expect
      .poll(() => toastSpy.mock.calls.map(([toast]) => toast.title))
      .toContain("decisions.md already exists. Open it to edit.");
    await expect.element(page.getByLabelText("Memory file content")).toHaveValue("# Draft");
    expect(screen.container.textContent).not.toContain("new file");

    await userEvent.fill(page.getByLabelText("New memory file path"), "topics//architecture.md");
    await userEvent.click(page.getByRole("button", { name: "Create" }));
    await expect
      .poll(() => toastSpy.mock.calls.map(([toast]) => toast.title))
      .toContain("topics/architecture.md already exists. Open it to edit.");
    expect(screen.container.textContent).not.toContain("new file");

    // Leave the draft, start a read that never finishes, then create: the editor must appear.
    mockState.confirm.mockResolvedValue(true);
    mockState.readGates.set("decisions.md", new Promise<void>(() => {}));
    await userEvent.click(screen.getByRole("button", { name: /^decisions\.md/ }));
    await expect.element(page.getByText("Loading decisions.md...")).toBeVisible();
    await userEvent.fill(page.getByLabelText("New memory file path"), "topics/new.md");
    await userEvent.click(page.getByRole("button", { name: "Create" }));
    await expect.element(page.getByLabelText("Memory file content")).toHaveValue("");
    await expect.element(page.getByText("new file", { exact: true })).toBeVisible();
    expect(mockState.write).not.toHaveBeenCalled();
  } finally {
    toastSpy.mockRestore();
  }
});

it("shows a reverted file even after its earlier read failed", async () => {
  resetMocks();
  await using screen = await renderTab();
  await expect.element(page.getByRole("heading", { name: "Project Memory" })).toBeVisible();

  mockState.files.delete("decisions.md");
  await userEvent.click(screen.getByRole("button", { name: /^decisions\.md/ }));
  await expect.element(page.getByText("missing decisions.md")).toBeVisible();

  mockState.history.mockResolvedValueOnce({
    _tag: "Success",
    value: { revisions: [revision("decisions.md", 1)] },
  });
  mockState.revert.mockResolvedValueOnce({
    _tag: "Success",
    value: memoryFile("decisions.md", "# Restored decisions", 2),
  });
  await userEvent.click(page.getByRole("button", { name: "History" }));
  await userEvent.click(page.getByRole("button", { name: "Revert" }));

  await expect.element(page.getByRole("heading", { name: "Restored decisions" })).toBeVisible();
  expect(page.getByText("missing decisions.md").query()).toBeNull();
});

it("selects the path the server stored after creating a file", async () => {
  resetMocks();
  mockState.write.mockImplementation(
    async ({ input }: { input: { relPath: string; content: string; pinned: boolean } }) => {
      const relPath = input.relPath
        .split("/")
        .map((segment) => segment.trim())
        .join("/");
      mockState.files.set(relPath, input.content);
      return { _tag: "Success", value: memoryFile(relPath, input.content, 1) };
    },
  );
  await using _screen = await renderTab();
  await expect.element(page.getByRole("heading", { name: "Project Memory" })).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "New Memory File" }));
  await userEvent.fill(page.getByLabelText("New memory file path"), "topics/ notes.md");
  await userEvent.click(page.getByRole("button", { name: "Create" }));
  await userEvent.fill(page.getByLabelText("Memory file content"), "# Notes");
  await userEvent.click(page.getByRole("button", { name: "Save" }));

  await expect.element(page.getByRole("heading", { name: "Notes" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Edit" })).toBeEnabled();
  await expect.element(page.getByRole("button", { name: "Pin", exact: true })).toBeEnabled();
  expect(mockState.write).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({
        relPath: "topics/ notes.md",
        expectedRevision: 0,
      }),
    }),
  );
});

it("sends expectedRevision 0 on Create and surfaces server conflicts as already exists", async () => {
  resetMocks();
  const toastSpy = vi.spyOn(toastManager, "add");
  mockState.write.mockResolvedValueOnce({
    _tag: "Failure",
    cause: Cause.fail(
      new ProjectHubRequestError({
        code: "conflict",
        message: "Conflict updating MemoryFile 'topics/raced.md': expected revision 0, found 1",
      }),
    ),
  });
  try {
    await using _screen = await renderTab();
    await expect.element(page.getByRole("heading", { name: "Project Memory" })).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "New Memory File" }));
    await userEvent.fill(page.getByLabelText("New memory file path"), "topics/raced.md");
    await userEvent.click(page.getByRole("button", { name: "Create" }));
    await userEvent.fill(page.getByLabelText("Memory file content"), "# My new draft");
    await userEvent.click(page.getByRole("button", { name: "Save" }));

    expect(mockState.write).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          relPath: "topics/raced.md",
          content: "# My new draft",
          expectedRevision: 0,
        }),
      }),
    );
    await expect
      .poll(() => toastSpy.mock.calls.map(([toast]) => toast.title))
      .toContain("topics/raced.md already exists on the server.");
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        title: "topics/raced.md already exists on the server.",
        description: expect.stringContaining("expected revision 0, found 1"),
      }),
    );
    await expect.element(page.getByLabelText("Memory file content")).toHaveValue("# My new draft");
    await expect.element(page.getByText("new file", { exact: true })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Save" })).toBeEnabled();

    toastSpy.mockClear();
    mockState.write.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(
        new ProjectHubRequestError({
          code: "conflict",
          message:
            "Conflict updating MemoryFile 'topics/raced.md': file 'topics/raced.md' already exists on disk",
        }),
      ),
    });
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect
      .poll(() => toastSpy.mock.calls.map(([toast]) => toast.title))
      .toContain("topics/raced.md already exists on the server.");
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        title: "topics/raced.md already exists on the server.",
        description: expect.stringContaining("already exists on disk"),
      }),
    );

    mockState.write.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(
        new ProjectHubRequestError({
          code: "invalid_request",
          message: "Invalid relPath: must stay inside memory root",
        }),
      ),
    });
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect
      .poll(() => toastSpy.mock.calls.map(([toast]) => toast.title))
      .toContain("Failed to save memory file");
  } finally {
    toastSpy.mockRestore();
  }
});

it("drops a reload that started before a Pin landed", async () => {
  resetMocks();
  await using screen = await renderTab();
  await expect.element(page.getByRole("heading", { name: "Project Memory" })).toBeVisible();

  const write = deferred<unknown>();
  mockState.write.mockImplementationOnce(() => write.promise);
  await userEvent.click(page.getByRole("button", { name: "Pinned", exact: true }));

  const staleRead = deferred<string>();
  mockState.readHolds.set("MEMORY.md", [staleRead.promise]);
  await userEvent.click(screen.getByRole("button", { name: /^MEMORY\.md/ }));

  await act(async () => {
    write.resolve({
      _tag: "Success",
      value: { ...memoryFile("MEMORY.md", MEMORY_MD, 2), pinned: false },
    });
    await write.promise;
  });
  await expect.element(page.getByRole("button", { name: "Pin", exact: true })).toBeVisible();

  await act(async () => {
    staleRead.resolve("# Stale memory");
    await staleRead.promise;
  });
  expect(page.getByRole("heading", { name: "Stale memory" }).query()).toBeNull();
  expect(page.getByRole("button", { name: "Pin", exact: true }).query()).not.toBeNull();
});

it("keeps the newest search results when an older search lands late", async () => {
  resetMocks();
  await using _screen = await renderTab();
  const search = page.getByLabelText("Search memory files");

  const firstSearch = deferred<unknown>();
  mockState.search.mockImplementationOnce(() => firstSearch.promise);
  await userEvent.fill(search, "sqlite");
  await userEvent.keyboard("{Enter}");

  mockState.search.mockResolvedValueOnce({
    _tag: "Success",
    value: { hits: [{ relPath: "decisions.md", snippet: "Newest hit", revision: 1 }] },
  });
  await userEvent.fill(search, "decisions");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Newest hit")).toBeVisible();

  await act(async () => {
    firstSearch.resolve({
      _tag: "Success",
      value: { hits: [{ relPath: "MEMORY.md", snippet: "Older hit", revision: 1 }] },
    });
    await firstSearch.promise;
  });
  expect(page.getByText("Older hit").query()).toBeNull();
  expect(page.getByText("Newest hit").query()).not.toBeNull();
});

it("labels Project Rules and Facts, hides Suggested Rules when empty, and supports quiet 1-click actions with permission gating", async () => {
  resetMocks();
  mockState.files.set("INSTRUCTIONS.md", "# Project Instructions\n\n- Keep diffs small.");
  mockState.files.set("facts/chromium.md", "# Chromium Facts\n\n- 2026-11-30: CSP quirk.");

  const files = [
    { ...memoryFile("INSTRUCTIONS.md", ""), pinned: true },
    memoryFile("facts/chromium.md", ""),
    memoryFile("MEMORY.md", ""),
  ];

  // 1. When no provisional habits exist, no Provisional Habits banner is rendered.
  {
    await using _emptyScreen = await renderTab(
      makeSnapshot({ memoryFiles: files, provisionalHabits: [] }),
    );
    await expect.element(page.getByText("Project Rules").first()).toBeVisible();
    await expect.element(page.getByText("Facts").first()).toBeVisible();
    expect(page.getByRole("region", { name: "Suggested Rules" }).query()).toBeNull();
  }

  // 2. When stale + active + dismissed habits exist, show compact banner with 1-click Prune stale
  //    and expandable Promote to Law / Keep / Dismiss / Restore actions.
  const habits: ReadonlyArray<ProjectProvisionalHabit> = [
    {
      id: "habit-stale",
      projectId: PROJECT_ID,
      title: "Old Opus workaround",
      ruleText: "Avoid Neon for blocking tasks.",
      rationale: "From prior model run.",
      source: "dream",
      sourceModelKey: "claudeAgent/claude-opus-5-5",
      status: "stale",
      staleReason: "model_changed",
      createdAt: NOW,
      updatedAt: NOW,
      lastConfirmedAt: NOW,
    },
    {
      id: "habit-active",
      projectId: PROJECT_ID,
      title: "Targeted vitest",
      ruleText: "Run targeted vitest files before check:changed.",
      rationale: "Faster loop.",
      source: "coordinator",
      sourceModelKey: "antigravity/gemini-4-neon",
      status: "active",
      staleReason: null,
      createdAt: "2026-11-28T12:00:00.000Z",
      updatedAt: NOW,
      lastConfirmedAt: NOW,
    },
    {
      id: "habit-dismissed",
      projectId: PROJECT_ID,
      title: "Retired note",
      ruleText: "Legacy rule.",
      rationale: "",
      source: "worker",
      sourceModelKey: null,
      status: "dismissed",
      staleReason: null,
      createdAt: NOW,
      updatedAt: NOW,
      lastConfirmedAt: NOW,
    },
  ];

  {
    await using _screen = await renderTab(
      makeSnapshot({ memoryFiles: files, provisionalHabits: habits }),
    );
    const region = page.getByRole("region", { name: "Suggested Rules" });
    await expect.element(region).toBeVisible();
    await expect.element(region.getByText("1 stale")).toBeVisible();
    await expect.element(region.getByText("1 active")).toBeVisible();

    // Collapsed by default (ultra-low-noise): rule text not visible until expanded.
    expect(region.getByText("Avoid Neon for blocking tasks.").query()).toBeNull();

    // 1-click Prune stale works directly from the collapsed bar.
    await userEvent.click(region.getByRole("button", { name: /Prune stale \(1\)/ }));
    expect(mockState.pruneStaleHabits).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID },
    });

    // Expand the drawer to review individual habits.
    await userEvent.click(region.getByRole("button", { name: /Suggested Rules/ }));
    await expect.element(region.getByText("Stale · model changed")).toBeVisible();
    await expect.element(region.getByText("Dream · claudeAgent/claude-opus-5-5")).toBeVisible();
    await expect.element(region.getByText("Coordinator · antigravity/gemini-4-neon")).toBeVisible();
    await expect.element(region.getByText(/Suggested .+ · Confirmed /)).toBeVisible();
    await expect.element(region.getByText("Avoid Neon for blocking tasks.")).toBeVisible();

    // Keep stale habit.
    await userEvent.click(region.getByRole("button", { name: "Keep", exact: true }));
    expect(mockState.keepHabit).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID, habitId: "habit-stale" },
    });

    // Promote to Law updates INSTRUCTIONS.md in place when INSTRUCTIONS.md is selected and clean.
    await userEvent.click(region.getByRole("button", { name: "Approve" }).first());
    expect(mockState.promoteHabit).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID, habitId: "habit-stale" },
    });

    // Show dismissed and Restore (reverse state).
    await userEvent.click(region.getByRole("button", { name: /Show dismissed \(1\)/ }));
    await expect.element(region.getByText("Retired note")).toBeVisible();
    await expect.element(region.getByText("Worker", { exact: true })).toBeVisible();
    await userEvent.click(region.getByRole("button", { name: "Restore", exact: true }));
    expect(mockState.restoreHabit).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID, habitId: "habit-dismissed" },
    });

    // Unsaved INSTRUCTIONS.md edits disable Promote to Law and display a hint.
    await userEvent.click(page.getByRole("button", { name: "Edit", exact: true }));
    const editor = page.getByRole("textbox", { name: "Memory file content" });
    await userEvent.type(editor, "\n- Draft law in progress");
    await expect
      .element(
        region.getByText(
          "Save or discard unsaved INSTRUCTIONS.md edits before approving a suggested rule.",
        ),
      )
      .toBeVisible();
    await expect.element(region.getByRole("button", { name: "Approve" }).first()).toBeDisabled();

    // Cancel edit so INSTRUCTIONS.md is clean again, then start an in-flight Promote to Law
    // and edit INSTRUCTIONS.md while promotion is pending: draft must NOT be overwritten.
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    let resolvePromote!: (value: {
      readonly _tag: "Success";
      readonly value: {
        readonly habit: ProjectProvisionalHabit;
        readonly instructionsFile: ProjectMemoryFile;
      };
    }) => void;
    mockState.promoteHabit.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePromote = resolve;
        }),
    );
    await userEvent.click(region.getByRole("button", { name: "Approve" }).first());
    await userEvent.click(page.getByRole("button", { name: "Edit", exact: true }));
    await userEvent.fill(
      page.getByRole("textbox", { name: "Memory file content" }),
      "# Project Instructions\n\n- Typed while promote in flight",
    );
    resolvePromote({
      _tag: "Success",
      value: {
        habit: { ...habits[0]!, status: "promoted", staleReason: null },
        instructionsFile: memoryFile(
          "INSTRUCTIONS.md",
          "# Project Instructions\n\n## Promoted Laws\n- Rule\n- Promoted from server\n",
          3,
        ),
      },
    });
    await expect
      .element(page.getByText(/INSTRUCTIONS\.md updated to r3 while you were editing/))
      .toBeVisible();
    await expect
      .element(page.getByRole("textbox", { name: "Memory file content" }))
      .toHaveValue("# Project Instructions\n\n- Typed while promote in flight");
    // Clicking "Load latest" explicitly adopts the server's r3 promoted content.
    await userEvent.click(page.getByRole("button", { name: "Load latest", exact: true }));
    await expect.element(page.getByText("Promoted from server")).toBeVisible();

    // Clicking "Cancel" when an in-flight promotion committed also adopts the new r4 revision.
    let resolvePromoteCancel!: (value: {
      readonly _tag: "Success";
      readonly value: {
        readonly habit: ProjectProvisionalHabit;
        readonly instructionsFile: ProjectMemoryFile;
      };
    }) => void;
    mockState.promoteHabit.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePromoteCancel = resolve;
        }),
    );
    await userEvent.click(region.getByRole("button", { name: "Approve" }).first());
    await userEvent.click(page.getByRole("button", { name: "Edit", exact: true }));
    await userEvent.fill(
      page.getByRole("textbox", { name: "Memory file content" }),
      "# Project Instructions\n\n- Draft to discard on cancel",
    );
    resolvePromoteCancel({
      _tag: "Success",
      value: {
        habit: { ...habits[1]!, status: "promoted", staleReason: null },
        instructionsFile: memoryFile(
          "INSTRUCTIONS.md",
          "# Project Instructions\n\n## Promoted Laws\n- Adopted on cancel r4\n",
          4,
        ),
      },
    });
    await expect
      .element(page.getByText(/INSTRUCTIONS\.md updated to r4 while you were editing/))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    await expect.element(page.getByText("Adopted on cancel r4")).toBeVisible();
  }

  // 3. Read-only users (permissionAtom false) do not see mutation buttons.
  mockState.canOperate = false;
  {
    await using _readOnlyScreen = await renderTab(
      makeSnapshot({ memoryFiles: files, provisionalHabits: habits }),
    );
    const region = page.getByRole("region", { name: "Suggested Rules" });
    await expect.element(region).toBeVisible();
    expect(region.getByRole("button", { name: /Prune stale/ }).query()).toBeNull();
    await userEvent.click(region.getByRole("button", { name: /Suggested Rules/ }));
    expect(region.getByRole("button", { name: "Approve" }).query()).toBeNull();
    expect(region.getByRole("button", { name: "Keep" }).query()).toBeNull();
    expect(page.getByRole("button", { name: "Edit", exact: true }).query()).toBeNull();
  }
});

it("renders a collapsible directory tree with root files first, clean basenames, smart defaults, auto-expand on select, and search filtering", async () => {
  resetMocks();
  mockState.files = new Map([
    [
      "INSTRUCTIONS.md",
      "# Laws\n\n- Check [episodic log](episodic/2026-11-28.md) for recent context.",
    ],
    ["MEMORY.md", "# Project Memory"],
    ["decisions/001-v0-architecture.md", "# Architecture Decision"],
    ["topics/coordinator-and-workers.md", "# Coordinator"],
    ["topics/nested/sync-v2.md", "# Sync V2"],
    ["facts/2026-12-01.md", "# Dated Fact"],
    ["episodic/2026-11-28.md", "# Episodic Entry"],
    ["episodic/2026-11-29.md", "# Episodic Entry 2"],
  ]);

  const files = [
    { ...memoryFile("INSTRUCTIONS.md", ""), pinned: true },
    { ...memoryFile("MEMORY.md", ""), pinned: true },
    { ...memoryFile("decisions/001-v0-architecture.md", ""), summary: "Core v0 architecture" },
    { ...memoryFile("topics/coordinator-and-workers.md", ""), summary: "Worker orchestration" },
    { ...memoryFile("topics/nested/sync-v2.md", ""), summary: "Nested sync protocol" },
    { ...memoryFile("facts/2026-12-01.md", ""), summary: "Observed facts" },
    { ...memoryFile("episodic/2026-11-28.md", ""), summary: "Deploy log entry" },
    { ...memoryFile("episodic/2026-11-29.md", ""), summary: "Follow-up log" },
  ];

  const initialSnapshot = makeSnapshot({ memoryFiles: files, provisionalHabits: [] });
  await using screen = await renderTab(initialSnapshot);
  const sidebar = page.getByRole("complementary", { name: "Memory files" });

  // Root files are rendered at top level above folders; active folders are expanded and episodic is collapsed.
  await expect.element(sidebar.getByRole("button", { name: /^INSTRUCTIONS\.md/ })).toBeVisible();
  await expect.element(sidebar.getByRole("button", { name: /^MEMORY\.md/ })).toBeVisible();

  const decisionsFolder = sidebar.getByRole("button", { name: /^decisions\b/ });
  const topicsFolder = sidebar.getByRole("button", { name: /^topics\b/ });
  const episodicFolder = sidebar.getByRole("button", { name: /^episodic\b/ });
  await expect.element(decisionsFolder).toHaveAttribute("aria-expanded", "true");
  await expect.element(topicsFolder).toHaveAttribute("aria-expanded", "true");
  await expect.element(episodicFolder).toHaveAttribute("aria-expanded", "false");
  await expect.element(episodicFolder.getByText("2", { exact: true })).toBeVisible();
  await expect.element(topicsFolder.getByText("2", { exact: true })).toBeVisible();

  // Nested files show clean basenames without repeated directory prefixes.
  const archFileButton = sidebar.getByRole("button", { name: /^001-v0-architecture\.md/ });
  await expect.element(archFileButton).toBeVisible();
  expect(archFileButton.element().textContent).not.toContain("decisions/001-v0-architecture.md");
  await expect.element(sidebar.getByRole("button", { name: /^sync-v2\.md/ })).toBeVisible();

  // Collapsed episodic folder hides its children by default.
  expect(sidebar.getByRole("button", { name: /^2026-11-28\.md/ }).query()).toBeNull();

  // Manual collapse of decisions/ and expand of episodic/ persists across snapshot refreshes.
  await userEvent.click(decisionsFolder);
  await expect.element(decisionsFolder).toHaveAttribute("aria-expanded", "false");
  expect(sidebar.getByRole("button", { name: /^001-v0-architecture\.md/ }).query()).toBeNull();

  await userEvent.click(episodicFolder);
  await expect.element(episodicFolder).toHaveAttribute("aria-expanded", "true");
  await expect.element(sidebar.getByRole("button", { name: /^2026-11-28\.md/ })).toBeVisible();

  // Keyboard ArrowLeft collapses and ArrowRight expands a focused folder row.
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(episodicFolder).toHaveAttribute("aria-expanded", "false");
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(episodicFolder).toHaveAttribute("aria-expanded", "true");

  const refreshedSnapshot = {
    ...makeSnapshot({
      memoryFiles: [...files, memoryFile("episodic/2026-11-30.md", "")],
      provisionalHabits: [],
    }),
    revision: 2,
  };
  await screen.rerender(
    <ProjectHubMemoryTab
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      snapshot={refreshedSnapshot}
    />,
  );
  await expect.element(decisionsFolder).toHaveAttribute("aria-expanded", "false");
  await expect.element(episodicFolder).toHaveAttribute("aria-expanded", "true");
  await expect.element(episodicFolder.getByText("3", { exact: true })).toBeVisible();

  // Collapse episodic/ again, then follow a markdown link into episodic/2026-11-28.md:
  // selecting that file auto-expands its ancestor folder.
  await userEvent.click(episodicFolder);
  await expect.element(episodicFolder).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(page.getByRole("link", { name: "episodic log" }));
  await expect.element(page.getByRole("heading", { name: "Episodic Entry" })).toBeVisible();
  await expect.element(episodicFolder).toHaveAttribute("aria-expanded", "true");
  await expect
    .element(sidebar.getByRole("button", { name: /^2026-11-28\.md/ }))
    .toHaveAttribute("aria-current", "page");

  // Live filter auto-expands matching collapsed folders (decisions/), and clearing restores prior overrides.
  const searchInput = page.getByLabelText("Search memory files");
  await userEvent.fill(searchInput, "v0-architecture");
  await expect.element(decisionsFolder).toHaveAttribute("aria-expanded", "true");
  await expect
    .element(sidebar.getByRole("button", { name: /^001-v0-architecture\.md/ }))
    .toBeVisible();
  expect(sidebar.getByRole("button", { name: /^MEMORY\.md/ }).query()).toBeNull();

  await userEvent.click(page.getByRole("button", { name: "Clear search" }));
  await expect.element(decisionsFolder).toHaveAttribute("aria-expanded", "false");
  await expect.element(sidebar.getByRole("button", { name: /^MEMORY\.md/ })).toBeVisible();

  // Submitting a content search and then typing a different query clears old hits, invalidates
  // in-flight searches, and immediately returns to live tree filtering.
  const staleSearch = deferred<unknown>();
  mockState.search.mockImplementationOnce(() => staleSearch.promise);
  await userEvent.fill(searchInput, "sqlite");
  await userEvent.keyboard("{Enter}");

  mockState.search.mockResolvedValueOnce({
    _tag: "Success",
    value: { hits: [{ relPath: "MEMORY.md", snippet: "Submitted search hit", revision: 1 }] },
  });
  await userEvent.fill(searchInput, "deploy");
  await userEvent.keyboard("{Enter}");
  await expect.element(sidebar.getByText("Submitted search hit")).toBeVisible();

  await userEvent.fill(searchInput, "v0-architecture");
  expect(sidebar.getByText("Submitted search hit").query()).toBeNull();
  await expect
    .element(sidebar.getByRole("button", { name: /^001-v0-architecture\.md/ }))
    .toBeVisible();

  await act(async () => {
    staleSearch.resolve({
      _tag: "Success",
      value: { hits: [{ relPath: "MEMORY.md", snippet: "Late stale hit", revision: 1 }] },
    });
    await staleSearch.promise;
  });
  expect(sidebar.getByText("Late stale hit").query()).toBeNull();
  await expect
    .element(sidebar.getByRole("button", { name: /^001-v0-architecture\.md/ }))
    .toBeVisible();
});
