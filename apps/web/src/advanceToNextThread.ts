import type { ScopedThreadRef } from "@t3tools/contracts/environment";

/** Snapshots the thread after `threadRef` in the list; the returned function navigates there. */
type PlanAdvanceToNextThread = (threadRef: ScopedThreadRef) => (() => void) | null;

let registeredPlanner: PlanAdvanceToNextThread | null = null;

export function registerAdvanceToNextThread(planner: PlanAdvanceToNextThread): () => void {
  registeredPlanner = planner;
  return () => {
    if (registeredPlanner === planner) registeredPlanner = null;
  };
}

/** Null means no mounted sidebar supplies an order for this thread. */
export function planAdvanceToNextThread(threadRef: ScopedThreadRef): (() => void) | null {
  return registeredPlanner?.(threadRef) ?? null;
}
