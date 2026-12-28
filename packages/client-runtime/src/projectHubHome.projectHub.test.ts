import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ProjectHubRequestError,
  type ProjectHubHomePage,
  type ProjectOutboxMessage,
  PROJECT_OUTBOX_OTHER_OPTION_ID,
} from "@t3tools/contracts/projectHub";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { vi } from "vite-plus/test";
import {
  createProjectHubHome,
  formatHomeBodyPreview,
  supportsProjectHubHome,
} from "./projectHubHome.ts";

const a = EnvironmentId.make("a");
const b = EnvironmentId.make("b");
const projectId = ProjectId.make("same");
const target = { environmentId: a, projectId, messageId: "q", answerRevision: 7 };
const asOf = "2026-01-01T00:00:00.000Z";
const access = { kind: "granted" as const, online: true, operate: true, epoch: "session" };
const page: ProjectHubHomePage = {
  asOf,
  hubs: [
    {
      projectId,
      nextQ: { createdAt: asOf, id: "q" },
      nextT: { seq: 1, priority: 1 },
      motion: [],
      needs: [
        {
          id: "q",
          createdAt: asOf,
          title: "Ship?",
          bodyPreview: "",
          truncated: false,
          answerRevision: 7,
          level: "urgent",
          action: {
            kind: "inline",
            options: [
              { id: "y", label: "Yes" },
              { id: "n", label: "No" },
            ],
          },
        },
      ],
    },
  ],
};

type Bindings = Parameters<typeof createProjectHubHome>[0];
function setup() {
  const sessions = new Map<EnvironmentId, Parameters<Bindings["watchAccess"]>[1]>();
  const summaries = new Map<EnvironmentId, () => void>();
  const read = vi.fn<Bindings["read"]>().mockResolvedValue(AsyncResult.success(page));
  const answer = vi.fn<Bindings["answer"]>();
  const home = createProjectHubHome({
    watchAccess(id, update) {
      sessions.set(id, update);
      update(access);
      return () => sessions.delete(id);
    },
    watchSummaries(id, update) {
      summaries.set(id, update);
      return () => summaries.delete(id);
    },
    read,
    answer,
  });
  return { home, sessions, summaries, answer, read };
}

it("needs both capabilities, mounts only visible refs, and shares one summary listener per host", async () => {
  expect(supportsProjectHubHome({ repositoryIdentity: false, projectHub: true })).toBe(false);
  expect(supportsProjectHubHome({ repositoryIdentity: false, projectHubHomeV1: true })).toBe(false);
  const { home, read, summaries, sessions } = setup();
  expect(sessions.size).toBe(0);
  expect(read).not.toHaveBeenCalled();
  const refs = Array.from({ length: 9 }, (_, i) => ({
    environmentId: i < 8 ? a : b,
    projectId: ProjectId.make(String(i)),
  }));
  home.show(refs);
  home.show([...refs]);
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0]?.[1].hubs).toHaveLength(8);
  expect(read.mock.calls[0]?.[1].inlineTruncated).toBe(true);
  expect(summaries.size).toBe(1);
  home.show(refs, 8);
  expect(read.mock.calls[1]?.[0]).toBe(b);
  home.show([]);
  await read.mock.results[0]?.value;
  expect(home.page(a).kind).toBe("idle");
  expect(summaries.size + sessions.size).toBe(0);
});

it("limits simultaneous reads to two, discards old epochs and ignores late replies after revocation", async () => {
  const { home, read, sessions } = setup();
  const pending = Promise.withResolvers<Awaited<ReturnType<Bindings["read"]>>>();
  read.mockReturnValueOnce(pending.promise);
  home.show([a, b, EnvironmentId.make("c")].map((environmentId) => ({ ...target, environmentId })));
  expect(read).toHaveBeenCalledTimes(2);
  sessions.get(a)!({ ...access, epoch: "new" });
  const ready = Promise.withResolvers<void>();
  home.subscribe(() => {
    if (home.page(a).kind === "ready") ready.resolve();
  });
  await ready.promise;
  expect(read).toHaveBeenCalledTimes(4);
  pending.resolve(AsyncResult.success({ ...page, hubs: [] }));
  await pending.promise;
  expect(home.page(a)).toEqual({ kind: "ready", page });
  home.refresh(a);
  sessions.get(a)!({ kind: "revoked" });
  await read.mock.results.at(-1)?.value;
  expect(home.page(a).kind).toBe("idle");
});

it("coalesces bursts, replaces a single lane and marks deeper results stale without draining", async () => {
  vi.useFakeTimers();
  try {
    const { home, read, summaries } = setup();
    home.show([target]);
    const invalidate = summaries.get(a)!;
    invalidate();
    invalidate();
    await vi.advanceTimersByTimeAsync(1999);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    read.mockResolvedValueOnce(
      AsyncResult.success({
        asOf,
        hubs: [{ projectId, needs: [], motion: [], nextQ: null, nextT: null }],
      }),
    );
    home.more(target, "needs");
    await read.mock.results[2]?.value;
    expect(read.mock.calls[2]?.[1].inlineTruncated).toBe(true);
    invalidate();
    expect(home.page(a)).toMatchObject({
      kind: "stale",
      page: { hubs: [{ needs: [], nextT: page.hubs[0]!.nextT }] },
    });
    await vi.advanceTimersByTimeAsync(3000);
    expect(read).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it("freezes one tap per host and rejects a second tap until receipt and refresh", async () => {
  const { home, answer, read } = setup();
  const other = { ...target, environmentId: b };
  home.show([target, other]);
  await read.mock.results[1]?.value;
  const receipt = Promise.withResolvers<Awaited<ReturnType<Bindings["answer"]>>>();
  answer.mockReturnValueOnce(receipt.promise);
  await home.send({ ...target, answerRevision: 6 }, "y");
  expect(answer).not.toHaveBeenCalled();
  const pending = home.send(target, "y");
  home.refresh(a);
  expect(read).toHaveBeenCalledTimes(2);
  await home.send(target, "n");
  expect(home.canAnswer(target)).toBe(false);
  expect(home.canAnswer(other)).toBe(true);
  expect(answer.mock.calls).toEqual([
    [a, { projectId, messageId: "q", expectedRevision: 7, optionId: "y", answerChannel: "in_app" }],
  ]);
  const refresh = Promise.withResolvers<Awaited<ReturnType<Bindings["read"]>>>();
  read.mockReturnValueOnce(refresh.promise);
  receipt.resolve(AsyncResult.success({ id: "q" } as ProjectOutboxMessage));
  await pending;
  expect(home.answer(target).kind).toBe("acknowledged");
  refresh.resolve(AsyncResult.success(page));
  await refresh.promise;
  expect(home.answer(target).kind).toBe("idle");
});

it.each([
  ["conflict", "stale"],
  ["invalid_request", "editing"],
  ["lost", "uncertain"],
] as const)("retains Other on %s, never resending on reconnect", async (code, kind) => {
  const { home, answer, read, sessions } = setup();
  home.show([target]);
  await read.mock.results[0]?.value;
  const error =
    code === "lost" ? new Error("offline") : new ProjectHubRequestError({ code, message: code });
  answer.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(error)));
  for (const text of ["  ", "x".repeat(2001), " reply "]) {
    home.edit(target, text);
    await home.send(target, PROJECT_OUTBOX_OTHER_OPTION_ID);
  }
  expect(answer).toHaveBeenCalledWith(
    a,
    expect.objectContaining({ expectedRevision: 7, customText: "reply", optionId: "__other__" }),
  );
  sessions.get(a)!({ ...access, online: false });
  expect(home.canAnswer(target)).toBe(false);
  sessions.get(a)!(access);
  expect(home.answer(target)).toEqual({ kind, revision: 7, draft: " reply " });
  expect(answer).toHaveBeenCalledTimes(1);
  sessions.get(a)!({ kind: "revoked" });
  expect(home.answer(target).kind).toBe("idle");
});

it("keeps a pending answer through a Hub reorder until the new first page reconciles it", async () => {
  const { home, read, answer } = setup();
  const other = { ...target, projectId: ProjectId.make("other") };
  home.show([target]);
  await read.mock.results[0]?.value;
  const receipt = Promise.withResolvers<Awaited<ReturnType<Bindings["answer"]>>>();
  answer.mockReturnValueOnce(receipt.promise);
  const pending = home.send(target, "y");
  home.show([target, other]);
  home.show([other, target]);
  expect(home.answer(target).kind).toBe("sending");
  await home.send(target, "n");
  expect(answer).toHaveBeenCalledTimes(1);
  const refresh = Promise.withResolvers<Awaited<ReturnType<Bindings["read"]>>>();
  read.mockReturnValueOnce(refresh.promise);
  receipt.resolve(AsyncResult.success({ id: "q" } as ProjectOutboxMessage));
  await pending;
  expect(home.answer(target).kind).toBe("acknowledged");
  expect(read.mock.calls.at(-1)?.[1].hubs).toEqual([{ projectId: other.projectId }, { projectId }]);
  refresh.resolve(AsyncResult.success(page));
  await refresh.promise;
  expect(home.answer(target).kind).toBe("idle");
});

it("retains offline drafts through unknown access only within the same session", async () => {
  const { home, read, answer, sessions } = setup();
  home.show([target]);
  await read.mock.results[0]?.value;
  const update = sessions.get(a)!;
  home.edit(target, "draft");
  update({ kind: "unknown" });
  expect(home.page(a)).toEqual({ kind: "stale", reason: "offline", page });
  await home.send(target, "y");
  expect(answer).not.toHaveBeenCalled();
  update(access);
  await read.mock.results.at(-1)?.value;
  expect(home.answer(target)).toMatchObject({ kind: "editing", draft: "draft" });
  update({ kind: "unknown" });
  update({ ...access, epoch: "another" });
  expect(home.answer(target).kind).toBe("idle");
  expect(home.page(a)).not.toHaveProperty("page");
  await read.mock.results.at(-1)?.value;
  home.edit(target, "new");
  update({ kind: "revoked" });
  expect(home.page(a).kind).toBe("idle");
  expect(home.answer(target).kind).toBe("idle");
});

it("keeps typing in Other during a refresh while sending stays disabled", async () => {
  const { home, read, answer } = setup();
  home.show([target]);
  await read.mock.results[0]?.value;
  home.edit(target, "before");
  home.refresh(a);
  home.edit(target, "during");
  expect(home.canAnswer(target)).toBe(false);
  const blocked = home.send(target, PROJECT_OUTBOX_OTHER_OPTION_ID);
  await read.mock.results.at(-1)?.value;
  await blocked;
  expect(answer).not.toHaveBeenCalled();
  expect(home.answer(target)).toEqual({ kind: "editing", revision: 7, draft: "during" });
});

it("preserves an in-flight Other answer and blocks duplicate sends when paging away and back", async () => {
  const { home, read, answer } = setup();
  const hostB = { environmentId: b, projectId: ProjectId.make("p-b") };
  home.show([target]);
  await read.mock.results[0]?.value;
  const receipt = Promise.withResolvers<Awaited<ReturnType<Bindings["answer"]>>>();
  answer.mockReturnValueOnce(receipt.promise);
  home.edit(target, "ship it");
  const pending = home.send(target, PROJECT_OUTBOX_OTHER_OPTION_ID);
  home.show([hostB]);
  home.show([target]);
  expect(home.answer(target)).toMatchObject({ kind: "sending", draft: "ship it" });
  expect(home.canAnswer(target)).toBe(false);
  await home.send(target, PROJECT_OUTBOX_OTHER_OPTION_ID);
  expect(answer).toHaveBeenCalledTimes(1);
  const refresh = Promise.withResolvers<Awaited<ReturnType<Bindings["read"]>>>();
  read.mockReturnValueOnce(refresh.promise);
  receipt.resolve(AsyncResult.success({ id: "q" } as ProjectOutboxMessage));
  await pending;
  expect(home.answer(target).kind).toBe("acknowledged");
  refresh.resolve(AsyncResult.success(page));
  await refresh.promise;
  expect(home.answer(target).kind).toBe("idle");
});

it("clears the previous Hub page when advancing to the next Hub window while offline", async () => {
  const { home, read, sessions } = setup();
  const ninth = { environmentId: a, projectId: ProjectId.make("p-9") };
  home.show([target]);
  await read.mock.results[0]?.value;
  sessions.get(a)!({ ...access, online: false });
  expect(home.page(a)).toEqual({ kind: "stale", reason: "offline", page });
  home.show([ninth]);
  expect(home.page(a)).toEqual({ kind: "failed", reason: "offline" });
  sessions.get(a)!(access);
  await read.mock.results.at(-1)?.value;
  expect(read.mock.calls.at(-1)?.[1].hubs).toEqual([{ projectId: ninth.projectId }]);
});

it("retains overlapping Hubs in loading or offline stale state during setProjects churn", async () => {
  const { home, read, sessions } = setup();
  const secondId = ProjectId.make("second");
  const thirdId = ProjectId.make("third");
  const secondRef = { environmentId: a, projectId: secondId };
  const thirdRef = { environmentId: a, projectId: thirdId };
  const twoHubsPage: ProjectHubHomePage = {
    asOf,
    hubs: [page.hubs[0]!, { projectId: secondId, needs: [], motion: [], nextQ: null, nextT: null }],
  };
  read.mockResolvedValueOnce(AsyncResult.success(twoHubsPage));
  home.show([target, secondRef]);
  await read.mock.results[0]?.value;
  expect(home.page(a)).toEqual({ kind: "ready", page: twoHubsPage });

  // Adding a Hub and reordering keeps both overlapping Hubs visible during reload.
  const pendingAdd = Promise.withResolvers<Awaited<ReturnType<Bindings["read"]>>>();
  read.mockReturnValueOnce(pendingAdd.promise);
  home.show([secondRef, target, thirdRef]);
  expect(home.page(a)).toMatchObject({
    kind: "loading",
    page: twoHubsPage,
  });

  // Removing one Hub filters the retained page down to only the still-present Hub.
  const pendingRemove = Promise.withResolvers<Awaited<ReturnType<Bindings["read"]>>>();
  read.mockReturnValueOnce(pendingRemove.promise);
  home.show([target]);
  expect(home.page(a)).toMatchObject({
    kind: "loading",
    page: { asOf, hubs: [page.hubs[0]!] },
  });
  pendingAdd.resolve(AsyncResult.success(twoHubsPage));
  pendingRemove.resolve(AsyncResult.success(page));
  await pendingRemove.promise;

  // Offline overlapping setProjects keeps the retained Hubs in stale offline state.
  sessions.get(a)!({ ...access, online: false });
  home.show([target, thirdRef]);
  expect(home.page(a)).toEqual({
    kind: "stale",
    reason: "offline",
    page: { asOf, hubs: [page.hubs[0]!] },
  });

  // Disjoint setProjects while online starts cold with no retained page.
  sessions.get(a)!(access);
  const pendingReconnect = Promise.withResolvers<Awaited<ReturnType<Bindings["read"]>>>();
  read.mockReturnValueOnce(pendingReconnect.promise);
  home.show([thirdRef]);
  expect(home.page(a).kind).toBe("loading");
  expect(home.page(a)).not.toHaveProperty("page");
  pendingReconnect.resolve(AsyncResult.success({ asOf, hubs: [] }));
  await pendingReconnect.promise;
});

it("hydrates the epoch-scoped page cache across show([]) returns and clears on revocation, epoch change, or dispose", async () => {
  let currentAccess: Parameters<Parameters<Bindings["watchAccess"]>[1]>[0] = access;
  const sessions = new Map<EnvironmentId, Parameters<Bindings["watchAccess"]>[1]>();
  const read = vi.fn<Bindings["read"]>().mockResolvedValue(AsyncResult.success(page));
  const home = createProjectHubHome({
    watchAccess(id, update) {
      sessions.set(id, update);
      update(currentAccess);
      return () => sessions.delete(id);
    },
    watchSummaries: () => () => {},
    read,
    answer: vi.fn(),
  });

  home.show([target]);
  await read.mock.results[0]?.value;
  expect(home.page(a)).toEqual({ kind: "ready", page });

  // Navigating away unmounts host while keeping epoch-scoped cache for fast return.
  home.show([]);
  expect(home.page(a).kind).toBe("idle");

  const pendingReturn = Promise.withResolvers<Awaited<ReturnType<Bindings["read"]>>>();
  read.mockReturnValueOnce(pendingReturn.promise);
  home.show([target]);
  expect(home.page(a)).toMatchObject({ kind: "loading", page });
  pendingReturn.resolve(AsyncResult.success(page));
  await pendingReturn.promise;

  // Returning while offline within the same epoch surfaces stale cached content immediately.
  home.show([]);
  currentAccess = { ...access, online: false };
  home.show([target]);
  expect(home.page(a)).toEqual({ kind: "stale", reason: "offline", page });

  // Epoch change on remount discards cached page immediately (zero cross-session leakage).
  home.show([]);
  currentAccess = { ...access, epoch: "next-epoch" };
  const pendingNewEpoch = Promise.withResolvers<Awaited<ReturnType<Bindings["read"]>>>();
  read.mockReturnValueOnce(pendingNewEpoch.promise);
  home.show([target]);
  expect(home.page(a).kind).toBe("loading");
  expect(home.page(a)).not.toHaveProperty("page");
  pendingNewEpoch.resolve(AsyncResult.success(page));
  await pendingNewEpoch.promise;

  // Revocation while mounted clears cache so a subsequent mount starts cold.
  sessions.get(a)!({ kind: "revoked" });
  expect(home.page(a).kind).toBe("idle");
  home.show([]);
  const pendingAfterRevoke = Promise.withResolvers<Awaited<ReturnType<Bindings["read"]>>>();
  read.mockReturnValueOnce(pendingAfterRevoke.promise);
  home.show([target]);
  expect(home.page(a).kind).toBe("loading");
  expect(home.page(a)).not.toHaveProperty("page");
  pendingAfterRevoke.resolve(AsyncResult.success(page));
  await pendingAfterRevoke.promise;

  // Revocation upon remount clears cache even if revoked while unmounted.
  home.show([]);
  currentAccess = { kind: "revoked" };
  home.show([target]);
  expect(home.page(a).kind).toBe("idle");
  home.show([]);
  currentAccess = { ...access, epoch: "next-epoch" };
  const pendingAfterUnmountRevoke = Promise.withResolvers<Awaited<ReturnType<Bindings["read"]>>>();
  read.mockReturnValueOnce(pendingAfterUnmountRevoke.promise);
  home.show([target]);
  expect(home.page(a).kind).toBe("loading");
  expect(home.page(a)).not.toHaveProperty("page");
  pendingAfterUnmountRevoke.resolve(AsyncResult.success(page));
  await pendingAfterUnmountRevoke.promise;

  // dispose() clears cached pages as well.
  home.dispose();
  const pendingAfterDispose = Promise.withResolvers<Awaited<ReturnType<Bindings["read"]>>>();
  read.mockReturnValueOnce(pendingAfterDispose.promise);
  home.show([target]);
  expect(home.page(a).kind).toBe("loading");
  expect(home.page(a)).not.toHaveProperty("page");
  pendingAfterDispose.resolve(AsyncResult.success(page));
  await pendingAfterDispose.promise;
});

it("retains a legitimately empty loaded page across show([]) returns within the same epoch", async () => {
  const { home, read } = setup();
  const emptyPage: ProjectHubHomePage = { asOf, hubs: [] };
  read.mockResolvedValueOnce(AsyncResult.success(emptyPage));
  home.show([target]);
  await read.mock.results[0]?.value;
  expect(home.page(a)).toEqual({ kind: "ready", page: emptyPage });

  home.show([]);
  const pending = Promise.withResolvers<Awaited<ReturnType<Bindings["read"]>>>();
  read.mockReturnValueOnce(pending.promise);
  home.show([target]);
  expect(home.page(a)).toMatchObject({ kind: "loading", page: emptyPage });
  pending.resolve(AsyncResult.success(emptyPage));
  await pending.promise;
});

it("formats Markdown home previews into clean plain text without mangling identifiers", () => {
  const raw = [
    "Completed `#7 (Audit PRs #3684/#3685)` — pinned as **`pangram41-rollout-runbook`**.",
    "",
    "### Ready Status (as of 2026-12-08)",
    "- **PR #3684** ([Graphite](https://app.graphite.dev/g)): _deploy first_ for `answer_option_id`",
    "> ~~old~~ and [truncated](https://example.com/lo",
    "---",
    "Keep 2 * 3 * 4 and hub_outbox_messages intact.",
    "Updated `__init__.py` and `**/*.ts` with `*args, **kwargs` and **`__main__`**.",
    "Truncated code `src/__init",
  ].join("\n");
  expect(formatHomeBodyPreview(raw)).toBe(
    [
      "Completed #7 (Audit PRs #3684/#3685) — pinned as pangram41-rollout-runbook.",
      "Ready Status (as of 2026-12-08)",
      "PR #3684 (Graphite): deploy first for answer_option_id",
      "old and truncated",
      "Keep 2 * 3 * 4 and hub_outbox_messages intact.",
      "Updated __init__.py and **/*.ts with *args, **kwargs and __main__.",
      "Truncated code src/__init",
    ].join("\n"),
  );
  expect(formatHomeBodyPreview("   \n---\n```ts\n```\n")).toBe("");
});
