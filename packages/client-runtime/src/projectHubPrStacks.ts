// oxlint-disable effecttsgo/global-timers -- Bounded trailing refreshes for visible environments outside Effect.
import {
  type EnvironmentId,
  EnvironmentAuthorizationError,
  type ExecutionEnvironmentCapabilities,
  type ProjectHubPrStack,
  type ProjectHubPrStacksInput,
  type ProjectHubPrStacksRecategorizeInput,
  type ProjectHubPrStacksResponse,
  type ProjectHubPrStacksScope,
  type ProjectId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import type { AtomCommandResult } from "./state/runtime.ts";

export type ProjectHubPrStacksAccess =
  | {
      readonly kind: "granted";
      readonly epoch: string;
      readonly online: boolean;
      readonly operate: boolean;
    }
  | { readonly kind: "unknown" }
  | { readonly kind: "revoked" };

export type ProjectHubPrStacksHostState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "loading";
      readonly scope: ProjectHubPrStacksScope;
      readonly data?: ProjectHubPrStacksResponse;
    }
  | { readonly kind: "ready"; readonly data: ProjectHubPrStacksResponse }
  | {
      readonly kind: "stale";
      readonly data: ProjectHubPrStacksResponse;
      readonly reason: "changed" | "offline" | "failed";
    }
  | { readonly kind: "failed"; readonly reason: "offline" | "failed" };

export interface ProjectHubPrStacksBindings {
  watchAccess(id: EnvironmentId, update: (access: ProjectHubPrStacksAccess) => void): () => void;
  watchRefresh?(id: EnvironmentId, invalidate: () => void): () => void;
  read(
    id: EnvironmentId,
    input: ProjectHubPrStacksInput,
  ): Promise<AtomCommandResult<ProjectHubPrStacksResponse, unknown>>;
  recategorize(
    id: EnvironmentId,
    input: ProjectHubPrStacksRecategorizeInput,
  ): Promise<AtomCommandResult<ProjectHubPrStacksResponse, unknown>>;
}

export interface ScopedPrStack {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly stack: ProjectHubPrStack;
}

export interface MergedPrStackGroup {
  readonly id: string;
  readonly label: string;
  readonly summary: string | null;
  readonly stacks: ReadonlyArray<ScopedPrStack>;
}

export interface MergedPrStacksSnapshot {
  readonly groups: ReadonlyArray<MergedPrStackGroup>;
  readonly stacks: ReadonlyArray<ScopedPrStack>;
  readonly isLoading: boolean;
  readonly isRefreshingClassification: boolean;
  readonly canRecategorize: boolean;
  readonly hasAnyData: boolean;
  readonly hasFailure: boolean;
  readonly hasStale: boolean;
  readonly errors: ReadonlyArray<string>;
}

const FOCUS_REFRESH_INTERVAL_MS = 5 * 60_000;
const CLASSIFICATION_POLL_DELAYS_MS = [1_500, 3_000, 5_000, 10_000, 20_000] as const;
const isDenied = Schema.is(EnvironmentAuthorizationError);
const idle: ProjectHubPrStacksHostState = { kind: "idle" };

export function supportsProjectHubPrStacks(caps?: ExecutionEnvironmentCapabilities): boolean {
  return caps?.projectHub === true && caps.projectHubPrStacksV1 === true;
}

export function mergeHostPrStacks(
  hosts: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly state: ProjectHubPrStacksHostState;
    readonly canOperate: boolean;
  }>,
): MergedPrStacksSnapshot {
  const dedupedByKey = new Map<string, ScopedPrStack>();
  const rawGroups: Array<{
    readonly label: string;
    readonly summary: string | null;
    readonly stackKeys: ReadonlyArray<string>;
  }> = [];
  const errorSet = new Set<string>();

  let isLoading = false;
  let isRefreshingClassification = false;
  let canRecategorize = false;
  let hasAnyData = false;
  let hasFailure = false;
  let hasStale = false;

  for (const host of hosts) {
    if (host.state.kind === "loading") isLoading = true;
    if (host.state.kind === "failed") hasFailure = true;
    if (host.state.kind === "stale") hasStale = true;
    if (!("data" in host.state) || !host.state.data) continue;

    hasAnyData = true;
    const { data } = host.state;
    if (data.classificationState === "refreshing") isRefreshingClassification = true;
    if (data.canRecategorize && host.canOperate) canRecategorize = true;
    for (const err of data.errors) errorSet.add(err);

    for (const stack of data.stacks) {
      const existing = dedupedByKey.get(stack.stackKey);
      if (!existing || stack.updatedAt > existing.stack.updatedAt) {
        dedupedByKey.set(stack.stackKey, {
          environmentId: host.environmentId,
          environmentLabel: host.environmentLabel,
          stack,
        });
      }
    }
    for (const group of data.groups) {
      rawGroups.push({
        label: group.label,
        summary: group.summary,
        stackKeys: group.stackKeys,
      });
    }
  }

  const assigned = new Set<string>();
  const groupByNormLabel = new Map<
    string,
    { id: string; label: string; summary: string | null; stacks: ScopedPrStack[] }
  >();

  for (const raw of rawGroups) {
    const norm = raw.label.trim().toLowerCase();
    if (!norm) continue;
    const matched: ScopedPrStack[] = [];
    for (const key of raw.stackKeys) {
      if (assigned.has(key)) continue;
      const scoped = dedupedByKey.get(key);
      if (!scoped) continue;
      assigned.add(key);
      matched.push(scoped);
    }
    if (matched.length === 0) continue;
    const existing = groupByNormLabel.get(norm);
    if (existing) {
      existing.stacks.push(...matched);
      if (!existing.summary && raw.summary) existing.summary = raw.summary;
    } else {
      groupByNormLabel.set(norm, {
        id: norm.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "group",
        label: raw.label,
        summary: raw.summary,
        stacks: matched,
      });
    }
  }

  for (const [key, scoped] of dedupedByKey) {
    if (assigned.has(key)) continue;
    const repoLabel = scoped.stack.repoShort;
    const norm = repoLabel.trim().toLowerCase();
    const existing = groupByNormLabel.get(norm);
    if (existing) {
      existing.stacks.push(scoped);
    } else {
      groupByNormLabel.set(norm, {
        id: norm.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "group",
        label: repoLabel,
        summary: null,
        stacks: [scoped],
      });
    }
  }

  const groups: MergedPrStackGroup[] = Array.from(groupByNormLabel.values())
    .map((group) => ({
      ...group,
      stacks: [...group.stacks].sort((a, b) =>
        b.stack.updatedAt !== a.stack.updatedAt
          ? b.stack.updatedAt > a.stack.updatedAt
            ? 1
            : -1
          : a.stack.stackKey.localeCompare(b.stack.stackKey),
      ),
    }))
    .sort((a, b) => {
      const aTime = a.stacks[0]?.stack.updatedAt ?? "";
      const bTime = b.stacks[0]?.stack.updatedAt ?? "";
      if (bTime !== aTime) return bTime > aTime ? 1 : -1;
      return a.label.localeCompare(b.label);
    });

  const stacks = Array.from(dedupedByKey.values()).sort((a, b) =>
    b.stack.updatedAt !== a.stack.updatedAt
      ? b.stack.updatedAt > a.stack.updatedAt
        ? 1
        : -1
      : a.stack.stackKey.localeCompare(b.stack.stackKey),
  );

  return {
    groups,
    stacks,
    isLoading,
    isRefreshingClassification,
    canRecategorize,
    hasAnyData,
    hasFailure,
    hasStale,
    errors: Array.from(errorSet),
  };
}

export function createProjectHubPrStacks(bindings: ProjectHubPrStacksBindings) {
  let scope: ProjectHubPrStacksScope = "mine";
  let visible = true;
  let recategorizing = false;
  let version = 0;
  const listeners = new Set<() => void>();
  const hosts = new Map<EnvironmentId, ReturnType<typeof mount>>();

  function changed() {
    version++;
    for (const listener of listeners) listener();
  }

  function mount(id: EnvironmentId, initialProjects: ProjectId[]) {
    let projects = [...initialProjects];
    let access: Extract<ProjectHubPrStacksAccess, { kind: "granted" }> | undefined;
    let state: ProjectHubPrStacksHostState = idle;
    let stopRefresh: (() => void) | undefined;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let pollAttempt = 0;
    let lastLoadedAt = 0;
    let requestToken = 0;
    let pendingRefresh = false;

    const currentData = () => ("data" in state ? state.data : undefined);

    function cancelPoll() {
      if (pollTimer !== undefined) {
        clearTimeout(pollTimer);
        pollTimer = undefined;
      }
    }

    function update(next: ProjectHubPrStacksHostState) {
      state = next;
      changed();
    }

    function markStale(reason: "changed" | "offline" | "failed") {
      const data = currentData();
      if (data) update({ kind: "stale", data, reason });
      else if (reason !== "changed") update({ kind: "failed", reason });
    }

    function reset() {
      requestToken++;
      cancelPoll();
      pollAttempt = 0;
      pendingRefresh = false;
      stopRefresh?.();
      stopRefresh = undefined;
      access = undefined;
      lastLoadedAt = 0;
      update(idle);
    }

    function scheduleClassificationPoll() {
      cancelPoll();
      const delay = CLASSIFICATION_POLL_DELAYS_MS[pollAttempt];
      if (delay === undefined || !access?.online || !visible) return;
      pollAttempt++;
      pollTimer = setTimeout(() => {
        pollTimer = undefined;
        void load({ preserveData: true, keepPollAttempt: true });
      }, delay);
    }

    async function load(options?: {
      readonly preserveData?: boolean;
      readonly keepPollAttempt?: boolean;
    }) {
      if (!access?.online) return;
      cancelPoll();
      pendingRefresh = false;
      if (!options?.keepPollAttempt) pollAttempt = 0;
      const token = ++requestToken;
      const requestedScope = scope;
      const previous =
        options?.preserveData === false
          ? undefined
          : currentData()?.scope === requestedScope
            ? currentData()
            : undefined;
      update({
        kind: "loading",
        scope: requestedScope,
        ...(previous ? { data: previous } : {}),
      });
      const result = await bindings.read(id, {
        scope: requestedScope,
        projectIds: projects,
      });
      if (token !== requestToken) return;
      if (result._tag === "Failure") {
        if (isDenied(Cause.squash(result.cause))) reset();
        else markStale("failed");
        return;
      }
      lastLoadedAt = performance.now();
      update({ kind: "ready", data: result.value });
      if (result.value.classificationState === "refreshing") {
        scheduleClassificationPoll();
      } else {
        pollAttempt = 0;
      }
    }

    async function runRecategorize() {
      if (!access?.online || !access.operate) return;
      const data = currentData();
      if (data && !data.canRecategorize) return;
      cancelPoll();
      pollAttempt = 0;
      const token = ++requestToken;
      const requestedScope = scope;
      const result = await bindings.recategorize(id, {
        scope: requestedScope,
        projectIds: projects,
      });
      if (token !== requestToken) return;
      if (result._tag === "Failure") {
        if (isDenied(Cause.squash(result.cause))) reset();
        else markStale("failed");
        return;
      }
      lastLoadedAt = performance.now();
      update({ kind: "ready", data: result.value });
    }

    function resume() {
      if (!access?.online || state.kind === "loading") return;
      if (state.kind === "idle") {
        void load({ preserveData: false });
        return;
      }
      if (
        pendingRefresh ||
        state.kind === "stale" ||
        state.kind === "failed" ||
        performance.now() - lastLoadedAt >= FOCUS_REFRESH_INTERVAL_MS
      ) {
        void load({ preserveData: true });
        return;
      }
      if (
        state.kind === "ready" &&
        state.data.classificationState === "refreshing" &&
        pollTimer === undefined
      ) {
        scheduleClassificationPoll();
      }
    }

    function onFocus() {
      if (!visible) return;
      resume();
    }

    const stopAccess = bindings.watchAccess(id, (next) => {
      if (next.kind === "revoked") {
        reset();
        return;
      }
      if (next.kind === "unknown") {
        if (access) access = { ...access, online: false };
        cancelPoll();
        markStale("offline");
        return;
      }
      const epochChanged = access !== undefined && access.epoch !== next.epoch;
      const reconnected = !access?.online;
      access = next;
      if (epochChanged) {
        requestToken++;
        cancelPoll();
        pollAttempt = 0;
        lastLoadedAt = 0;
        state = idle;
      }
      if (!next.online) {
        cancelPoll();
        markStale("offline");
        return;
      }
      stopRefresh ??= bindings.watchRefresh?.(id, () => {
        if (!visible) {
          pendingRefresh = true;
          return;
        }
        void load({ preserveData: true });
      });
      if (reconnected || epochChanged || state.kind === "idle") {
        if (visible) {
          void load({ preserveData: !epochChanged });
        } else {
          pendingRefresh = true;
          if (epochChanged) changed();
        }
      } else {
        changed();
      }
    });

    return {
      setProjects(next: ProjectId[]) {
        if (JSON.stringify(next) === JSON.stringify(projects)) return;
        projects = [...next];
        if (access?.online) {
          if (visible) void load({ preserveData: true });
          else pendingRefresh = true;
        }
      },
      reloadForScope() {
        if (access?.online) {
          if (visible) void load({ preserveData: false });
          else {
            pendingRefresh = true;
            update(idle);
          }
        } else {
          update(idle);
        }
      },
      refresh: () => void load({ preserveData: true }),
      recategorize: runRecategorize,
      pause: cancelPoll,
      resume,
      focus: onFocus,
      state: () => state,
      canOperate: () => access?.operate === true,
      dispose() {
        stopAccess();
        reset();
      },
    };
  }

  function show(
    refs: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly projectId: ProjectId }>,
  ) {
    const groups = new Map<EnvironmentId, ProjectId[]>();
    for (const { environmentId, projectId } of refs) {
      const ids = groups.get(environmentId) ?? [];
      if (!ids.includes(projectId)) ids.push(projectId);
      groups.set(environmentId, ids);
    }
    let mutated = false;
    for (const [id, host] of hosts) {
      if (groups.has(id)) continue;
      hosts.delete(id);
      host.dispose();
      mutated = true;
    }
    for (const [id, ids] of groups) {
      const existing = hosts.get(id);
      if (existing) existing.setProjects(ids);
      else {
        hosts.set(id, mount(id, ids));
        mutated = true;
      }
    }
    if (mutated) changed();
  }

  function setScope(nextScope: ProjectHubPrStacksScope) {
    if (nextScope === scope) return;
    scope = nextScope;
    for (const host of hosts.values()) host.reloadForScope();
    changed();
  }

  async function recategorize() {
    if (recategorizing) return;
    recategorizing = true;
    changed();
    await Promise.all(Array.from(hosts.values(), (host) => host.recategorize()));
    recategorizing = false;
    changed();
  }

  function setVisible(nextVisible: boolean) {
    if (nextVisible === visible) return;
    visible = nextVisible;
    for (const host of hosts.values()) {
      if (visible) host.resume();
      else host.pause();
    }
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => version,
    getScope: () => scope,
    isRecategorizing: () => recategorizing,
    show,
    setVisible,
    setScope,
    focus: () => {
      for (const host of hosts.values()) host.focus();
    },
    refresh: (id?: EnvironmentId) => {
      if (id !== undefined) hosts.get(id)?.refresh();
      else {
        for (const host of hosts.values()) host.refresh();
      }
    },
    recategorize,
    hostState: (id: EnvironmentId): ProjectHubPrStacksHostState => hosts.get(id)?.state() ?? idle,
    canOperate: (id: EnvironmentId): boolean => hosts.get(id)?.canOperate() ?? false,
    dispose() {
      show([]);
    },
  };
}
