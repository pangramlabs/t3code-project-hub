import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubPrStack, ProjectHubPrStacksResponse } from "@t3tools/contracts/projectHub";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createProjectHubPrStacks,
  mergeHostPrStacks,
  supportsProjectHubPrStacks,
  supportsProjectHubPrStacksConfig,
  type ProjectHubPrStacksAccess,
  type ProjectHubPrStacksBindings,
} from "./projectHubPrStacks.ts";

const devbox = EnvironmentId.make("devbox");
const mac = EnvironmentId.make("mac");
const projectA = ProjectId.make("proj-a");

function makeStack(
  overrides: Partial<ProjectHubPrStack> & { stackKey: string },
): ProjectHubPrStack {
  return {
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    repository: "pangramlabs/t3code-project-hub",
    repoShort: "t3code-project-hub",
    trunkBranch: "main",
    primaryProjectId: projectA,
    primaryProjectTitle: "t3code-project-hub",
    hubProjectIds: [projectA],
    size: 2,
    isBranching: false,
    containsMine: true,
    ciStatus: "passing",
    ciFailingCount: 0,
    ciPassingCount: 2,
    reviewState: "approved",
    needsRestack: false,
    updatedAt: "2026-12-13T12:00:00.000Z",
    prs: [],
    ...overrides,
  };
}

function makeResponse(
  overrides: Partial<ProjectHubPrStacksResponse> = {},
): ProjectHubPrStacksResponse {
  const stack = makeStack({ stackKey: "github.com/pangramlabs/t3code-project-hub#root:101" });
  return {
    scope: "mine",
    asOf: "2026-12-13T12:00:00.000Z",
    classificationState: "ready",
    classifierKind: "model",
    classifierModel: "claude-haiku-4-5",
    canRecategorize: true,
    stacks: [stack],
    groups: [
      {
        id: "voice",
        label: "Voice Mode",
        summary: "Audio engine",
        stackKeys: [stack.stackKey],
      },
    ],
    errors: [],
    ...overrides,
  };
}

describe("projectHubPrStacks client runtime", () => {
  it("gates capability support on both projectHub and projectHubPrStacksV1", () => {
    expect(supportsProjectHubPrStacks(undefined)).toBe(false);
    expect(
      supportsProjectHubPrStacks({ repositoryIdentity: false, projectHubPrStacksV1: true }),
    ).toBe(false);
    expect(supportsProjectHubPrStacks({ repositoryIdentity: false, projectHub: true })).toBe(false);
    expect(
      supportsProjectHubPrStacks({
        repositoryIdentity: false,
        projectHub: true,
        projectHubPrStacksV1: true,
      }),
    ).toBe(true);
  });

  it("merges multi-host stacks, deduplicates shared repos by newest updatedAt, and respects operate permission", () => {
    const sharedKey = "github.com/pangramlabs/t3code-project-hub#root:101";
    const macOnlyKey = "github.com/pangramlabs/pangram-web#root:200";
    const merged = mergeHostPrStacks([
      {
        environmentId: devbox,
        environmentLabel: "devbox",
        canOperate: false,
        state: {
          kind: "ready",
          data: makeResponse({
            stacks: [makeStack({ stackKey: sharedKey, updatedAt: "2026-12-13T10:00:00.000Z" })],
            groups: [{ id: "voice", label: "Voice Mode", summary: null, stackKeys: [sharedKey] }],
          }),
        },
      },
      {
        environmentId: mac,
        environmentLabel: "mac",
        canOperate: true,
        state: {
          kind: "ready",
          data: makeResponse({
            stacks: [
              makeStack({ stackKey: sharedKey, updatedAt: "2026-12-13T14:00:00.000Z" }),
              makeStack({
                stackKey: macOnlyKey,
                repository: "pangramlabs/pangram-web",
                repoShort: "pangram-web",
                updatedAt: "2026-12-13T13:00:00.000Z",
              }),
            ],
            groups: [
              {
                id: "voice",
                label: "voice mode",
                summary: "Duplex work",
                stackKeys: [sharedKey, macOnlyKey],
              },
            ],
          }),
        },
      },
    ]);

    expect(merged.stacks).toHaveLength(2);
    expect(merged.stacks.find((s) => s.stack.stackKey === sharedKey)?.environmentId).toBe(mac);
    expect(merged.groups).toHaveLength(1);
    expect(merged.groups[0]!.stacks).toHaveLength(2);
    expect(merged.groups[0]!.summary).toBe("Duplex work");
    expect(merged.canRecategorize).toBe(true);
  });

  it("drives explicit state transitions across loading, ready, stale, scope switches, and recategorize", async () => {
    let emitAccess: ((access: ProjectHubPrStacksAccess) => void) | undefined;
    const read = vi
      .fn<ProjectHubPrStacksBindings["read"]>()
      .mockResolvedValueOnce(AsyncResult.success(makeResponse({ scope: "mine" })))
      .mockResolvedValueOnce(AsyncResult.success(makeResponse({ scope: "all" })))
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("network down"))));
    const recategorize = vi.fn<ProjectHubPrStacksBindings["recategorize"]>().mockResolvedValueOnce(
      AsyncResult.success(
        makeResponse({
          scope: "all",
          groups: [
            {
              id: "refreshed",
              label: "Refreshed Theme",
              summary: null,
              stackKeys: ["github.com/pangramlabs/t3code-project-hub#root:101"],
            },
          ],
        }),
      ),
    );

    const store = createProjectHubPrStacks({
      watchAccess(_id, update) {
        emitAccess = update;
        update({ kind: "granted", epoch: "e1", online: true, operate: true });
        return () => {};
      },
      read,
      recategorize,
    });

    store.show([{ environmentId: devbox, projectId: projectA }]);
    await vi.waitFor(() => expect(store.hostState(devbox).kind).toBe("ready"));
    expect(read).toHaveBeenCalledWith(devbox, { scope: "mine", projectIds: [projectA] });

    store.setScope("all");
    await vi.waitFor(() => {
      const state = store.hostState(devbox);
      expect(state.kind).toBe("ready");
      if (state.kind === "ready") expect(state.data.scope).toBe("all");
    });

    await store.recategorize();
    const afterRecat = store.hostState(devbox);
    expect(afterRecat.kind).toBe("ready");
    if (afterRecat.kind === "ready") {
      expect(afterRecat.data.groups[0]!.label).toBe("Refreshed Theme");
    }

    store.refresh(devbox);
    await vi.waitFor(() => expect(store.hostState(devbox).kind).toBe("stale"));

    emitAccess?.({ kind: "revoked" });
    expect(store.hostState(devbox).kind).toBe("idle");
    store.dispose();
  });

  it("pauses polling and refresh while hidden and preserves loaded state across visibility toggles", async () => {
    vi.useFakeTimers();
    try {
      let triggerRefresh: (() => void) | undefined;
      const read = vi
        .fn<ProjectHubPrStacksBindings["read"]>()
        .mockResolvedValueOnce(
          AsyncResult.success(makeResponse({ classificationState: "refreshing" })),
        )
        .mockResolvedValueOnce(AsyncResult.success(makeResponse({ classificationState: "ready" })));

      const store = createProjectHubPrStacks({
        watchAccess(_id, update) {
          update({ kind: "granted", epoch: "e1", online: true, operate: true });
          return () => {};
        },
        watchRefresh(_id, invalidate) {
          triggerRefresh = invalidate;
          return () => {};
        },
        read,
        recategorize: vi.fn(),
      });

      store.show([{ environmentId: devbox, projectId: projectA }]);
      await vi.waitFor(() => expect(store.hostState(devbox).kind).toBe("ready"));
      expect(read).toHaveBeenCalledTimes(1);

      // Hide tab: loaded state stays intact and scheduled classification polling is paused.
      store.setVisible(false);
      expect(store.hostState(devbox).kind).toBe("ready");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(read).toHaveBeenCalledTimes(1);

      // A refresh notification arriving while hidden defers until visible.
      triggerRefresh?.();
      expect(read).toHaveBeenCalledTimes(1);
      expect(store.hostState(devbox).kind).toBe("ready");

      // Returning to visible resumes cleanly while preserving data and forwarding forceRefresh from watchRefresh.
      store.setVisible(true);
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      expect(read).toHaveBeenNthCalledWith(2, devbox, {
        scope: "mine",
        projectIds: [projectA],
        forceRefresh: true,
      });
      const resumed = store.hostState(devbox);
      expect(resumed.kind).toBe("ready");
      if (resumed.kind === "ready") {
        expect(resumed.data.classificationState).toBe("ready");
      }

      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("triggers forceRefresh while preserving displayed data when watchRefresh fires on a visible host", async () => {
    let triggerRefresh: (() => void) | undefined;
    let resolveForcedRead:
      | ((result: ReturnType<typeof AsyncResult.success<ProjectHubPrStacksResponse>>) => void)
      | undefined;
    const initialStack = makeStack({
      stackKey: "github.com/pangramlabs/t3code-project-hub#root:50",
    });
    const updatedStack = makeStack({
      stackKey: "github.com/pangramlabs/t3code-project-hub#root:51",
    });

    const read = vi
      .fn<ProjectHubPrStacksBindings["read"]>()
      .mockResolvedValueOnce(
        AsyncResult.success(makeResponse({ scope: "mine", stacks: [initialStack], groups: [] })),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveForcedRead = resolve;
          }),
      );

    const store = createProjectHubPrStacks({
      watchAccess(_id, update) {
        update({ kind: "granted", epoch: "e1", online: true, operate: true });
        return () => {};
      },
      watchRefresh(_id, invalidate) {
        triggerRefresh = invalidate;
        return () => {};
      },
      read,
      recategorize: vi.fn(),
    });

    store.show([{ environmentId: devbox, projectId: projectA }]);
    await vi.waitFor(() => expect(store.hostState(devbox).kind).toBe("ready"));
    expect(read).toHaveBeenCalledTimes(1);

    triggerRefresh?.();
    const loading = store.hostState(devbox);
    expect(loading.kind).toBe("loading");
    if (loading.kind === "loading") {
      expect(loading.data?.stacks[0]?.stackKey).toBe(initialStack.stackKey);
    }
    expect(read).toHaveBeenNthCalledWith(2, devbox, {
      scope: "mine",
      projectIds: [projectA],
      forceRefresh: true,
    });

    resolveForcedRead?.(
      AsyncResult.success(makeResponse({ scope: "mine", stacks: [updatedStack], groups: [] })),
    );
    await vi.waitFor(() => {
      const state = store.hostState(devbox);
      expect(state.kind).toBe("ready");
      if (state.kind === "ready") {
        expect(state.data.stacks[0]?.stackKey).toBe(updatedStack.stackKey);
      }
    });

    store.dispose();
  });

  it("hydrates synchronously on remount while running a non-blocking background refresh and keeps Mine/All switches instant", async () => {
    vi.useFakeTimers();
    try {
      const mineStack = makeStack({ stackKey: "github.com/pangramlabs/t3code-project-hub#root:1" });
      const remountUpdatedStack = makeStack({
        stackKey: "github.com/pangramlabs/t3code-project-hub#root:1b",
      });
      const allStack = makeStack({
        stackKey: "github.com/pangramlabs/t3code-project-hub#root:2",
        containsMine: false,
      });
      const updatedMineStack = makeStack({
        stackKey: "github.com/pangramlabs/t3code-project-hub#root:3",
      });

      let resolveRemountRefresh:
        | ((result: ReturnType<typeof AsyncResult.success<ProjectHubPrStacksResponse>>) => void)
        | undefined;
      let resolveStaleRefresh:
        | ((result: ReturnType<typeof AsyncResult.success<ProjectHubPrStacksResponse>>) => void)
        | undefined;

      const read = vi
        .fn<ProjectHubPrStacksBindings["read"]>()
        .mockResolvedValueOnce(
          AsyncResult.success(makeResponse({ scope: "mine", stacks: [mineStack], groups: [] })),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveRemountRefresh = resolve;
            }),
        )
        .mockResolvedValueOnce(
          AsyncResult.success(makeResponse({ scope: "all", stacks: [allStack], groups: [] })),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveStaleRefresh = resolve;
            }),
        );

      const store = createProjectHubPrStacks({
        watchAccess(_id, update) {
          update({ kind: "granted", epoch: "e1", online: true, operate: true });
          return () => {};
        },
        read,
        recategorize: vi.fn(),
      });

      // Cold load for "mine"
      store.show([{ environmentId: devbox, projectId: projectA }]);
      await vi.waitFor(() => expect(store.hostState(devbox).kind).toBe("ready"));
      expect(read).toHaveBeenCalledTimes(1);

      // Unmount (show([])) then remount within 60s: hydrates cached data synchronously on frame 0
      // AND still schedules a non-blocking background refresh so changes during unmount appear.
      store.show([]);
      expect(store.hostState(devbox).kind).toBe("idle");
      store.show([{ environmentId: devbox, projectId: projectA }]);
      const remountedFresh = store.hostState(devbox);
      expect(remountedFresh.kind).toBe("loading");
      if (remountedFresh.kind === "loading") {
        expect(remountedFresh.data?.stacks[0]?.stackKey).toBe(mineStack.stackKey);
      }
      expect(read).toHaveBeenCalledTimes(2);

      resolveRemountRefresh?.(
        AsyncResult.success(
          makeResponse({ scope: "mine", stacks: [remountUpdatedStack], groups: [] }),
        ),
      );
      await vi.waitFor(() => {
        const s = store.hostState(devbox);
        expect(s.kind).toBe("ready");
        if (s.kind === "ready") {
          expect(s.data.stacks[0]?.stackKey).toBe(remountUpdatedStack.stackKey);
        }
      });

      // Switch to "all" (cold miss -> fetches), then switch back to "mine" (fresh cache hit -> 0 reads).
      store.setScope("all");
      await vi.waitFor(() => {
        const s = store.hostState(devbox);
        expect(s.kind).toBe("ready");
        if (s.kind === "ready") expect(s.data.scope).toBe("all");
      });
      expect(read).toHaveBeenCalledTimes(3);

      store.setScope("mine");
      const switchedBack = store.hostState(devbox);
      expect(switchedBack.kind).toBe("ready");
      if (switchedBack.kind === "ready") {
        expect(switchedBack.data.stacks[0]?.stackKey).toBe(remountUpdatedStack.stackKey);
      }
      expect(read).toHaveBeenCalledTimes(3);

      // Advance past 60s SWR fresh window, unmount & remount: hydrates cached data immediately
      // while kicking off a background refresh with preserveData: true (zero blank loading state).
      vi.advanceTimersByTime(65_000);
      store.show([]);
      store.show([{ environmentId: devbox, projectId: projectA }]);
      const staleRemount = store.hostState(devbox);
      expect(staleRemount.kind).toBe("loading");
      if (staleRemount.kind === "loading") {
        expect(staleRemount.data?.stacks[0]?.stackKey).toBe(remountUpdatedStack.stackKey);
      }
      const mergedWhileLoading = mergeHostPrStacks([
        {
          environmentId: devbox,
          environmentLabel: "devbox",
          state: staleRemount,
          canOperate: true,
        },
      ]);
      expect(mergedWhileLoading.hasAnyData).toBe(true);
      expect(mergedWhileLoading.isRefreshingTopology).toBe(true);
      expect(read).toHaveBeenCalledTimes(4);

      resolveStaleRefresh?.(
        AsyncResult.success(
          makeResponse({ scope: "mine", stacks: [updatedMineStack], groups: [] }),
        ),
      );
      await vi.waitFor(() => {
        const s = store.hostState(devbox);
        expect(s.kind).toBe("ready");
        if (s.kind === "ready") {
          expect(s.data.stacks[0]?.stackKey).toBe(updatedMineStack.stackKey);
        }
      });

      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("evicts cached snapshots on revoked access or epoch change and sends forceRefresh on manual refresh", async () => {
    let epoch = "e1";
    let emitAccess: ((access: ProjectHubPrStacksAccess) => void) | undefined;
    const read = vi
      .fn<ProjectHubPrStacksBindings["read"]>()
      .mockResolvedValue(AsyncResult.success(makeResponse({ scope: "mine" })));

    const store = createProjectHubPrStacks({
      watchAccess(_id, update) {
        emitAccess = update;
        update({ kind: "granted", epoch, online: true, operate: true });
        return () => {};
      },
      read,
      recategorize: vi.fn(),
    });

    store.show([{ environmentId: devbox, projectId: projectA }]);
    await vi.waitFor(() => expect(store.hostState(devbox).kind).toBe("ready"));
    expect(read).toHaveBeenCalledTimes(1);

    // Manual refresh sends forceRefresh: true while keeping data visible.
    store.refresh(devbox);
    const loadingDuringRefresh = store.hostState(devbox);
    expect(loadingDuringRefresh.kind).toBe("loading");
    if (loadingDuringRefresh.kind === "loading") {
      expect(loadingDuringRefresh.data).toBeDefined();
    }
    await vi.waitFor(() => expect(store.hostState(devbox).kind).toBe("ready"));
    expect(read).toHaveBeenNthCalledWith(2, devbox, {
      scope: "mine",
      projectIds: [projectA],
      forceRefresh: true,
    });

    // Revoking evicts cache: unmount + remount must NOT hydrate old data.
    emitAccess?.({ kind: "revoked" });
    expect(store.hostState(devbox).kind).toBe("idle");
    store.show([]);
    store.show([{ environmentId: devbox, projectId: projectA }]);
    const afterRevoke = store.hostState(devbox);
    expect(afterRevoke.kind).toBe("loading");
    if (afterRevoke.kind === "loading") {
      expect(afterRevoke.data).toBeUndefined();
    }
    await vi.waitFor(() => expect(store.hostState(devbox).kind).toBe("ready"));
    expect(read).toHaveBeenCalledTimes(3);

    // Epoch change across unmount + remount evicts cache too.
    store.show([]);
    epoch = "e2";
    store.show([{ environmentId: devbox, projectId: projectA }]);
    const afterEpochChange = store.hostState(devbox);
    expect(afterEpochChange.kind).toBe("loading");
    if (afterEpochChange.kind === "loading") {
      expect(afterEpochChange.data).toBeUndefined();
    }
    await vi.waitFor(() => expect(store.hostState(devbox).kind).toBe("ready"));
    expect(read).toHaveBeenCalledTimes(4);

    store.dispose();
  });

  it("polls progressively when topologyState is refreshing and stops once ready", async () => {
    vi.useFakeTimers();
    try {
      const initialStack = makeStack({
        stackKey: "github.com/pangramlabs/t3code-project-hub#root:10",
      });
      const updatedStack = makeStack({
        stackKey: "github.com/pangramlabs/t3code-project-hub#root:20",
      });
      const read = vi
        .fn<ProjectHubPrStacksBindings["read"]>()
        .mockResolvedValueOnce(
          AsyncResult.success(
            makeResponse({
              topologyState: "refreshing",
              classificationState: "ready",
              stacks: [initialStack],
              groups: [],
            }),
          ),
        )
        .mockResolvedValueOnce(
          AsyncResult.success(
            makeResponse({
              topologyState: "ready",
              classificationState: "ready",
              stacks: [updatedStack],
              groups: [],
            }),
          ),
        );

      const store = createProjectHubPrStacks({
        watchAccess(_id, update) {
          update({ kind: "granted", epoch: "e1", online: true, operate: true });
          return () => {};
        },
        read,
        recategorize: vi.fn(),
      });

      store.show([{ environmentId: devbox, projectId: projectA }]);
      await vi.waitFor(() => expect(store.hostState(devbox).kind).toBe("ready"));
      expect(read).toHaveBeenCalledTimes(1);

      const refreshingMerged = mergeHostPrStacks([
        {
          environmentId: devbox,
          environmentLabel: "devbox",
          state: store.hostState(devbox),
          canOperate: true,
        },
      ]);
      expect(refreshingMerged.isRefreshingTopology).toBe(true);
      expect(refreshingMerged.isRefreshingClassification).toBe(false);

      // Advance first backoff interval (1.5s): polls once and updates in place.
      await vi.advanceTimersByTimeAsync(1_500);
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      const readyState = store.hostState(devbox);
      expect(readyState.kind).toBe("ready");
      if (readyState.kind === "ready") {
        expect(readyState.data.topologyState).toBe("ready");
        expect(readyState.data.stacks[0]?.stackKey).toBe(updatedStack.stackKey);
      }

      const readyMerged = mergeHostPrStacks([
        {
          environmentId: devbox,
          environmentLabel: "devbox",
          state: readyState,
          canOperate: true,
        },
      ]);
      expect(readyMerged.isRefreshingTopology).toBe(false);

      // Polling stops immediately once both topologyState and classificationState are ready.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(read).toHaveBeenCalledTimes(2);

      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears isRefreshingTopology and marks host stale when max poll attempts are exhausted", async () => {
    vi.useFakeTimers();
    try {
      const read = vi.fn<ProjectHubPrStacksBindings["read"]>().mockResolvedValue(
        AsyncResult.success(
          makeResponse({
            topologyState: "refreshing",
            classificationState: "ready",
          }),
        ),
      );

      const store = createProjectHubPrStacks({
        watchAccess(_id, update) {
          update({ kind: "granted", epoch: "e1", online: true, operate: true });
          return () => {};
        },
        read,
        recategorize: vi.fn(),
      });

      store.show([{ environmentId: devbox, projectId: projectA }]);
      await vi.waitFor(() => expect(store.hostState(devbox).kind).toBe("ready"));
      expect(read).toHaveBeenCalledTimes(1);

      // Exhaust all 5 backoff polls (1.5s + 3s + 5s + 10s + 20s).
      for (const delay of [1_500, 3_000, 5_000, 10_000, 20_000]) {
        await vi.advanceTimersByTimeAsync(delay);
      }
      expect(read).toHaveBeenCalledTimes(6);

      const exhausted = store.hostState(devbox);
      expect(exhausted.kind).toBe("stale");
      if (exhausted.kind === "stale") {
        expect(exhausted.reason).toBe("failed");
        expect(exhausted.data.topologyState).toBe("ready");
      }

      const merged = mergeHostPrStacks([
        {
          environmentId: devbox,
          environmentLabel: "devbox",
          state: exhausted,
          canOperate: true,
        },
      ]);
      expect(merged.hasAnyData).toBe(true);
      expect(merged.hasStale).toBe(true);
      expect(merged.isRefreshingTopology).toBe(false);

      // No further polls fire after exhaustion.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(read).toHaveBeenCalledTimes(6);

      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("gates PR Stacks config capability on both projectHub and projectHubPrStacksConfigV1", () => {
    expect(supportsProjectHubPrStacksConfig(undefined)).toBe(false);
    expect(
      supportsProjectHubPrStacksConfig({
        repositoryIdentity: false,
        projectHubPrStacksConfigV1: true,
      }),
    ).toBe(false);
    expect(
      supportsProjectHubPrStacksConfig({
        repositoryIdentity: false,
        projectHub: true,
        projectHubPrStacksV1: true,
      }),
    ).toBe(false);
    expect(
      supportsProjectHubPrStacksConfig({
        repositoryIdentity: false,
        projectHub: true,
        projectHubPrStacksConfigV1: true,
      }),
    ).toBe(true);
  });

  it("invalidateHost refreshes mounted hosts immediately without forceRefresh and marks cached scopes dirty", async () => {
    const initialStack = makeStack({
      stackKey: "github.com/pangramlabs/t3code-project-hub#root:10",
    });
    const updatedStack = makeStack({
      stackKey: "github.com/pangramlabs/t3code-project-hub#root:11",
    });
    const read = vi
      .fn<ProjectHubPrStacksBindings["read"]>()
      .mockResolvedValue(
        AsyncResult.success(makeResponse({ scope: "mine", stacks: [updatedStack], groups: [] })),
      )
      .mockResolvedValueOnce(
        AsyncResult.success(makeResponse({ scope: "mine", stacks: [initialStack], groups: [] })),
      )
      .mockResolvedValueOnce(
        AsyncResult.success(makeResponse({ scope: "mine", stacks: [updatedStack], groups: [] })),
      )
      .mockResolvedValueOnce(
        AsyncResult.success(makeResponse({ scope: "all", stacks: [initialStack], groups: [] })),
      )
      .mockResolvedValueOnce(
        AsyncResult.success(makeResponse({ scope: "all", stacks: [updatedStack], groups: [] })),
      )
      .mockResolvedValueOnce(
        AsyncResult.success(makeResponse({ scope: "mine", stacks: [updatedStack], groups: [] })),
      );

    const store = createProjectHubPrStacks({
      watchAccess(_id, update) {
        update({ kind: "granted", epoch: "e1", online: true, operate: true });
        return () => {};
      },
      read,
      recategorize: vi.fn(),
    });

    store.show([{ environmentId: devbox, projectId: projectA }]);
    await vi.waitFor(() => expect(store.hostState(devbox).kind).toBe("ready"));
    expect(read).toHaveBeenCalledTimes(1);

    store.invalidateHost(devbox);
    await vi.waitFor(() => {
      const state = store.hostState(devbox);
      expect(state.kind).toBe("ready");
      if (state.kind === "ready") {
        expect(state.data.stacks[0]?.stackKey).toBe(updatedStack.stackKey);
      }
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith(devbox, {
      scope: "mine",
      projectIds: [projectA],
    });

    // Switch to "all" so "mine" stays cached, mark dirty while hidden, then resume + switch back to "mine".
    store.setScope("all");
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    store.setVisible(false);
    store.invalidateHost(devbox);
    store.setVisible(true);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(4));
    store.setScope("mine");
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(5));

    store.dispose();
  });
});
