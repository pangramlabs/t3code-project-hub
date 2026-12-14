import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type ProjectHubPrStack,
  type ProjectHubPrStacksResponse,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createProjectHubPrStacks,
  mergeHostPrStacks,
  supportsProjectHubPrStacks,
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

      // Returning to visible resumes cleanly while preserving data.
      store.setVisible(true);
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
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
});
