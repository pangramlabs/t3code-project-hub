import type { ProjectHubCatchUpBrief } from "@t3tools/contracts/projectHub";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  acknowledgeProjectHubVisit,
  dismissProjectHubCatchUpBrief,
  getProjectHubCatchUpState,
  markProjectHubCatchUpBriefAutoFocused,
  resetProjectHubCatchUpStoreForTests,
  subscribeProjectHubCatchUp,
  type ProjectHubVisitAckOutcome,
} from "./projectHubCatchUp.ts";

function makeBrief(generatedAt = "2026-11-28T14:00:00.000Z"): ProjectHubCatchUpBrief {
  return {
    since: "2026-11-28T02:00:00.000Z",
    generatedAt,
    triggeredBy: "quiet_hours",
    pausedUntil: "2026-11-28T18:00:00.000Z",
    completedTasks: [],
    completedTasksTotal: 0,
    blockedOrFailedTasks: [],
    blockedOrFailedTasksTotal: 0,
    unreadOutbox: [],
    unreadOutboxTotal: 0,
    recentDecisionsAndReviews: [],
    recentDecisionsAndReviewsTotal: 0,
    mergedPullRequests: [],
    mergedPullRequestsTotal: 0,
  };
}

describe("projectHubCatchUp store", () => {
  beforeEach(() => {
    resetProjectHubCatchUpStoreForTests();
  });

  it("deduplicates concurrent in-flight visit acknowledgements and preserves the brief across unsubscribe/resubscribe", async () => {
    const key = "env-1:proj-1";
    let resolveRpc!: (outcome: ProjectHubVisitAckOutcome) => void;
    const rpcSpy = vi.fn(
      () =>
        new Promise<ProjectHubVisitAckOutcome>((resolve) => {
          resolveRpc = resolve;
        }),
    );

    const listener1 = vi.fn();
    const unsub1 = subscribeProjectHubCatchUp(key, listener1);
    const first = acknowledgeProjectHubVisit(key, rpcSpy);
    // Simulate React Strict Mode cleanup + remount while RPC is pending.
    unsub1();
    const listener2 = vi.fn();
    const unsub2 = subscribeProjectHubCatchUp(key, listener2);
    const second = acknowledgeProjectHubVisit(key, rpcSpy);

    expect(rpcSpy).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);

    const brief = makeBrief();
    resolveRpc({ ok: true, brief });
    await first;

    expect(listener1).not.toHaveBeenCalled();
    expect(listener2).toHaveBeenCalledTimes(1);
    expect(getProjectHubCatchUpState(key)).toEqual({
      brief,
      autoFocusedGeneratedAt: null,
    });

    markProjectHubCatchUpBriefAutoFocused(key, brief.generatedAt);
    expect(getProjectHubCatchUpState(key).autoFocusedGeneratedAt).toBe(brief.generatedAt);

    dismissProjectHubCatchUpBrief(key);
    expect(getProjectHubCatchUpState(key)).toEqual({
      brief: null,
      autoFocusedGeneratedAt: null,
    });
    unsub2();
  });

  it("allows retry after a failed acknowledgeVisit call without swallowing future briefs", async () => {
    const key = "env-1:proj-retry";
    const failedOutcome = await acknowledgeProjectHubVisit(key, async () => ({ ok: false }));
    expect(failedOutcome).toEqual({ ok: false });
    expect(getProjectHubCatchUpState(key).brief).toBeNull();

    const brief = makeBrief("2026-11-28T15:00:00.000Z");
    const retryOutcome = await acknowledgeProjectHubVisit(key, async () => ({
      ok: true,
      brief,
    }));
    expect(retryOutcome).toEqual({ ok: true, brief });
    expect(getProjectHubCatchUpState(key).brief).toEqual(brief);
  });

  it("executes dismiss RPC while a visit replay is in-flight and prevents the stale replay from resurrecting the card", async () => {
    const key = "env-1:proj-overlap-dismiss";
    const brief = makeBrief("2026-11-28T16:00:00.000Z");
    const listener = vi.fn();
    const unsub = subscribeProjectHubCatchUp(key, listener);

    // Seed an active brief in the store.
    await acknowledgeProjectHubVisit(key, async () => ({ ok: true, brief }));
    markProjectHubCatchUpBriefAutoFocused(key, brief.generatedAt);
    expect(getProjectHubCatchUpState(key)).toEqual({
      brief,
      autoFocusedGeneratedAt: brief.generatedAt,
    });

    // Start an overlapping visit replay that remains pending.
    let resolveReplay!: (outcome: ProjectHubVisitAckOutcome) => void;
    const replayPromise = acknowledgeProjectHubVisit(
      key,
      () =>
        new Promise<ProjectHubVisitAckOutcome>((resolve) => {
          resolveReplay = resolve;
        }),
    );

    // User clicks Dismiss while the visit replay is still in-flight.
    let resolveDismiss!: (outcome: { readonly ok: boolean }) => void;
    const dismissRpc = vi.fn(
      () =>
        new Promise<{ readonly ok: boolean }>((resolve) => {
          resolveDismiss = resolve;
        }),
    );
    const dismissPromise = dismissProjectHubCatchUpBrief(key, dismissRpc);

    // Dismiss RPC executes immediately (not coalesced or blocked by the pending replay) and clears the card.
    expect(dismissRpc).toHaveBeenCalledTimes(1);
    expect(getProjectHubCatchUpState(key)).toEqual({
      brief: null,
      autoFocusedGeneratedAt: null,
    });

    // The server accepts the dismissal.
    resolveDismiss({ ok: true });
    expect(await dismissPromise).toEqual({ ok: true });

    // Even when the earlier visit replay later resolves with the old brief, it must NOT resurrect the card.
    resolveReplay({ ok: true, brief });
    await replayPromise;
    expect(getProjectHubCatchUpState(key)).toEqual({
      brief: null,
      autoFocusedGeneratedAt: null,
    });
    unsub();
  });

  it("restores the brief honestly when the dismiss RPC fails and lets a subsequent retry clear it", async () => {
    const key = "env-1:proj-dismiss-failure";
    const brief = makeBrief("2026-11-28T17:00:00.000Z");
    const listener = vi.fn();
    const unsub = subscribeProjectHubCatchUp(key, listener);

    await acknowledgeProjectHubVisit(key, async () => ({ ok: true, brief }));
    markProjectHubCatchUpBriefAutoFocused(key, brief.generatedAt);

    let resolveDismiss!: (outcome: { readonly ok: boolean }) => void;
    const failedDismissPromise = dismissProjectHubCatchUpBrief(
      key,
      () =>
        new Promise<{ readonly ok: boolean }>((resolve) => {
          resolveDismiss = resolve;
        }),
    );

    // Optimistically hidden while RPC is in-flight.
    expect(getProjectHubCatchUpState(key).brief).toBeNull();

    // RPC fails -> brief is restored with autoFocusedGeneratedAt preserved.
    resolveDismiss({ ok: false });
    expect(await failedDismissPromise).toEqual({ ok: false });
    expect(getProjectHubCatchUpState(key)).toEqual({
      brief,
      autoFocusedGeneratedAt: brief.generatedAt,
    });

    // Retry succeeds -> card stays cleared.
    expect(await dismissProjectHubCatchUpBrief(key, async () => ({ ok: true }))).toEqual({
      ok: true,
    });
    expect(getProjectHubCatchUpState(key)).toEqual({
      brief: null,
      autoFocusedGeneratedAt: null,
    });
    unsub();
  });

  it("serializes a new visit acknowledgement after an in-flight dismiss settles", async () => {
    const key = "env-1:proj-visit-after-dismiss";
    const brief = makeBrief("2026-11-28T18:00:00.000Z");
    await acknowledgeProjectHubVisit(key, async () => ({ ok: true, brief }));

    let resolveDismiss!: (outcome: { readonly ok: boolean }) => void;
    const dismissPromise = dismissProjectHubCatchUpBrief(
      key,
      () =>
        new Promise<{ readonly ok: boolean }>((resolve) => {
          resolveDismiss = resolve;
        }),
    );

    const postDismissVisitRpc = vi.fn(async (): Promise<ProjectHubVisitAckOutcome> => ({
      ok: true,
      brief: null,
    }));
    const visitPromise = acknowledgeProjectHubVisit(key, postDismissVisitRpc);

    // Visit RPC must wait for the in-flight dismissal to finish first.
    expect(postDismissVisitRpc).not.toHaveBeenCalled();

    resolveDismiss({ ok: true });
    await dismissPromise;
    await visitPromise;

    expect(postDismissVisitRpc).toHaveBeenCalledTimes(1);
    expect(getProjectHubCatchUpState(key).brief).toBeNull();
  });
});
