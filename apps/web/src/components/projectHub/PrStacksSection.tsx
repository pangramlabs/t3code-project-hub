import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import {
  mergeHostPrStacks,
  supportsProjectHubPrStacks,
  supportsProjectHubPrStacksConfig,
  type ScopedPrStack,
} from "@t3tools/client-runtime/project-hub-pr-stacks";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { Plural, T, Var, useGT } from "gt-react";
import { RefreshCwIcon, SettingsIcon } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import type { SidebarHubEntry } from "../../sidebarProjectGrouping";
import { useServerConfigs } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { PrStackDeckCard } from "./PrStackDeckCard";
import { PrStackInspectorSheet } from "./PrStackInspectorSheet";

function matchesQuery(stack: ScopedPrStack["stack"], query: string): boolean {
  if (!query) return true;
  if (
    stack.repoShort.toLowerCase().includes(query) ||
    stack.repository.toLowerCase().includes(query)
  ) {
    return true;
  }
  return stack.prs.some(
    (pr) =>
      String(pr.number).includes(query) ||
      pr.title.toLowerCase().includes(query) ||
      pr.headBranch.toLowerCase().includes(query),
  );
}

export function PrStacksSection({ entries }: { entries: SidebarHubEntry[] }) {
  const gt = useGT();
  const navigate = useNavigate();
  const configs = useServerConfigs();
  const prStacks = useAtomValue(serverEnvironment.projectHubPrStacks);
  const [stacksOnly, setStacksOnly] = useState(false);
  const [search, setSearch] = useState("");
  const [selectedStackKey, setSelectedStackKey] = useState<string | null>(null);

  const capableEntries = entries.filter(({ projectRef: { environmentId } }) =>
    supportsProjectHubPrStacks(configs.get(environmentId)?.environment.capabilities),
  );
  const capableHostMap = new Map<EnvironmentId, string>();
  for (const entry of capableEntries) {
    if (!capableHostMap.has(entry.projectRef.environmentId)) {
      capableHostMap.set(entry.projectRef.environmentId, entry.environmentLabel ?? "");
    }
  }
  const capableHostIds = Array.from(capableHostMap.keys());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Scope PR stack reads to mounted capable hosts.
  useEffect(() => {
    prStacks.setVisible(!document.hidden);
    prStacks.show(capableEntries.map((entry) => entry.projectRef));
  }, [prStacks, capableEntries]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Pause polling while hidden, refresh on focus, and release host mounts on unmount.
  useEffect(() => {
    const onVisibilityChange = () => prStacks.setVisible(!document.hidden);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", prStacks.focus);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", prStacks.focus);
      prStacks.show([]);
    };
  }, [prStacks]);

  useSyncExternalStore(prStacks.subscribe, prStacks.getSnapshot);

  if (capableHostIds.length === 0) return null;

  const hasPrStacksConfigHost = capableHostIds.some((environmentId) =>
    supportsProjectHubPrStacksConfig(configs.get(environmentId)?.environment.capabilities),
  );

  const scope = prStacks.getScope();
  const recategorizing = prStacks.isRecategorizing();
  const merged = mergeHostPrStacks(
    capableHostIds.map((environmentId) => ({
      environmentId,
      environmentLabel: capableHostMap.get(environmentId) ?? "",
      state: prStacks.hostState(environmentId),
      canOperate: prStacks.canOperate(environmentId),
    })),
  );

  const normalizedQuery = search.trim().toLowerCase();
  const visibleGroups = merged.groups
    .map((group) => ({
      ...group,
      stacks: group.stacks.filter(
        ({ stack }) => (!stacksOnly || stack.size >= 2) && matchesQuery(stack, normalizedQuery),
      ),
    }))
    .filter((group) => group.stacks.length > 0);

  const visibleStackCount = visibleGroups.reduce((acc, group) => acc + group.stacks.length, 0);
  const visiblePrCount = visibleGroups.reduce(
    (acc, group) => acc + group.stacks.reduce((sum, item) => sum + item.stack.size, 0),
    0,
  );

  const hubRefByProject = new Map<string, ScopedProjectRef>();
  for (const entry of capableEntries) {
    hubRefByProject.set(
      `${entry.projectRef.environmentId}:${entry.projectRef.projectId}`,
      entry.projectRef,
    );
  }

  let selectedInspector: {
    readonly scoped: ScopedPrStack;
    readonly groupLabel: string;
    readonly hubRef: ScopedProjectRef | null;
  } | null = null;
  if (selectedStackKey !== null) {
    for (const group of merged.groups) {
      const match = group.stacks.find((item) => item.stack.stackKey === selectedStackKey);
      if (match) {
        const hubRef =
          hubRefByProject.get(`${match.environmentId}:${match.stack.primaryProjectId}`) ?? null;
        selectedInspector = { scoped: match, groupLabel: group.label, hubRef };
        break;
      }
    }
  }

  const isFiltered = scope === "mine" || stacksOnly || normalizedQuery.length > 0;
  const resetFilters = () => {
    prStacks.setScope("all");
    setStacksOnly(false);
    setSearch("");
  };

  return (
    <section aria-label={gt`PR Stacks`} className="mt-7">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2.5">
        <div className="flex items-baseline gap-2.5">
          <h2 className="text-base font-semibold">
            <T>PR Stacks</T>
          </h2>
          {merged.isRefreshingClassification || recategorizing ? (
            <span role="status" className="text-xs text-muted-foreground">
              <T>Grouping…</T>
            </span>
          ) : merged.isRefreshingTopology ? (
            <span role="status" className="text-xs text-muted-foreground">
              <T>Updating…</T>
            </span>
          ) : merged.hasAnyData && visibleStackCount > 0 ? (
            <span className="text-xs tabular-nums text-muted-foreground">
              <T>
                <Plural
                  n={visibleStackCount}
                  one={
                    <>
                      <Var>{visibleStackCount}</Var> stack
                    </>
                  }
                >
                  <Var>{visibleStackCount}</Var> stacks
                </Plural>
                {" · "}
                <Plural
                  n={visiblePrCount}
                  one={
                    <>
                      <Var>{visiblePrCount}</Var> PR
                    </>
                  }
                >
                  <Var>{visiblePrCount}</Var> PRs
                </Plural>
              </T>
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="hidden w-44 sm:block">
            <Input
              size="compact"
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={gt`Filter stacks…`}
              aria-label={gt`Filter PR stacks`}
            />
          </div>

          <div
            role="group"
            aria-label={gt`PR author scope`}
            className="inline-flex items-center gap-0.5 rounded-md border bg-muted/40 p-0.5"
          >
            <Button
              size="xs"
              variant={scope === "mine" ? "secondary" : "ghost"}
              aria-pressed={scope === "mine"}
              onClick={() => prStacks.setScope("mine")}
            >
              <T>Mine</T>
            </Button>
            <Button
              size="xs"
              variant={scope === "all" ? "secondary" : "ghost"}
              aria-pressed={scope === "all"}
              onClick={() => prStacks.setScope("all")}
            >
              <T>All</T>
            </Button>
          </div>

          <Button
            size="xs"
            variant={stacksOnly ? "secondary" : "outline"}
            aria-pressed={stacksOnly}
            onClick={() => setStacksOnly(!stacksOnly)}
          >
            <T>Stacks only</T>
          </Button>

          {merged.canRecategorize ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={recategorizing || merged.isLoading}
              onClick={() => void prStacks.recategorize()}
              title={gt`Re-run semantic grouping`}
            >
              <RefreshCwIcon aria-hidden />
              <T>Recategorize</T>
            </Button>
          ) : null}

          {hasPrStacksConfigHost ? (
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`PR Stacks settings`}
              title={gt`PR Stacks settings`}
              onClick={() => void navigate({ to: "/settings/project-hub" })}
            >
              <SettingsIcon aria-hidden />
            </Button>
          ) : null}
        </div>
      </div>

      {merged.hasFailure || merged.hasStale || merged.errors.length > 0 ? (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 border-b py-2 text-xs text-muted-foreground"
        >
          <span>
            {merged.hasFailure ? (
              <T>Could not load PR stacks.</T>
            ) : merged.hasStale ? (
              <T>PR stacks may be out of date.</T>
            ) : (
              merged.errors[0]
            )}
          </span>
          <Button size="xs" variant="outline" onClick={() => prStacks.refresh()}>
            <T>Try again</T>
          </Button>
        </div>
      ) : null}

      {merged.isLoading && !merged.hasAnyData ? (
        <div
          aria-hidden="true"
          data-testid="pr-stacks-cold-placeholder"
          className="mt-4 grid grid-cols-1 gap-4 @xl:grid-cols-2 @4xl:grid-cols-3"
        >
          {[0, 1, 2].map((index) => (
            <div key={index} className="rounded-lg border bg-card px-3.5 py-3">
              <div className="mb-2 flex items-center justify-between">
                <div className="h-3 w-24 rounded bg-muted-foreground/15" />
                <div className="h-4 w-12 rounded bg-muted-foreground/10" />
              </div>
              <div className="mb-1.5 h-4 w-5/6 rounded bg-muted-foreground/15" />
              <div className="mb-3 h-3 w-1/2 rounded bg-muted-foreground/10" />
              <div className="flex items-center justify-between border-t pt-2">
                <div className="h-4 w-16 rounded bg-muted-foreground/10" />
                <div className="h-3 w-8 rounded bg-muted-foreground/10" />
              </div>
            </div>
          ))}
        </div>
      ) : visibleGroups.length === 0 && merged.hasAnyData ? (
        <div className="flex flex-wrap items-center gap-2 border-b py-3 text-sm text-muted-foreground">
          <span>
            <T>No open PR stacks</T>
          </span>
          {isFiltered ? (
            <Button size="xs" variant="outline" onClick={resetFilters}>
              <T>Show all</T>
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="space-y-5 pt-4">
          {visibleGroups.map((group) => {
            const groupPrs = group.stacks.reduce((acc, item) => acc + item.stack.size, 0);
            return (
              <div key={group.id}>
                <div className="mb-3 flex items-baseline justify-between gap-3 border-b pb-1.5">
                  <div className="flex min-w-0 items-baseline gap-2">
                    <h3 className="text-sm font-semibold text-foreground">{group.label}</h3>
                    {group.summary ? (
                      <span className="hidden truncate text-xs text-muted-foreground sm:inline">
                        {group.summary}
                      </span>
                    ) : null}
                  </div>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    <T>
                      <Plural
                        n={group.stacks.length}
                        one={
                          <>
                            <Var>{group.stacks.length}</Var> stack
                          </>
                        }
                      >
                        <Var>{group.stacks.length}</Var> stacks
                      </Plural>
                      {" · "}
                      <Plural
                        n={groupPrs}
                        one={
                          <>
                            <Var>{groupPrs}</Var> PR
                          </>
                        }
                      >
                        <Var>{groupPrs}</Var> PRs
                      </Plural>
                    </T>
                  </span>
                </div>

                <div className="grid grid-cols-1 items-start gap-4 @xl:grid-cols-2 @4xl:grid-cols-3">
                  {group.stacks.map((item) => (
                    <PrStackDeckCard
                      key={item.stack.stackKey}
                      stack={item.stack}
                      selected={selectedStackKey === item.stack.stackKey}
                      onSelect={() => setSelectedStackKey(item.stack.stackKey)}
                    />
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <PrStackInspectorSheet
        selected={selectedInspector}
        onClose={() => setSelectedStackKey(null)}
      />
    </section>
  );
}
