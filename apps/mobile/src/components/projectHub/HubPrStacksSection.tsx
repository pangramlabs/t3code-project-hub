import { useAtomValue } from "@effect/atom-react";
import {
  mergeHostPrStacks,
  supportsProjectHubPrStacks,
  supportsProjectHubPrStacksConfig,
  type ScopedPrStack,
} from "@t3tools/client-runtime/project-hub-pr-stacks";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ProjectHubPrStack } from "@t3tools/contracts/projectHub";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, useState, useSyncExternalStore } from "react";
import { AppState, Pressable, StyleSheet, View } from "react-native";

import type { SplitPageLayout } from "../../features/layout/useSplitPage";
import { useServerConfigs } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { StatusPill } from "../StatusPill";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text } from "../ui/AppText";
import { Chip } from "../ui/Chip";
import { HomeAction } from "./HubHomeQuestion";
import { HubPrStackSheet, PR_STACK_PILL_TONES, type SelectedPrStack } from "./HubPrStackSheet";
import { HubPrStacksSettingsSheet, type HubPrStacksSettingsHost } from "./HubPrStacksSettingsSheet";
import type { HubEntry } from "./projectHubAtoms";
import { formatHubTimestamp } from "./projectHubUtils";

export interface HubPrStacksSectionProps {
  readonly entries: ReadonlyArray<HubEntry>;
  readonly environmentNames: ReadonlyMap<EnvironmentId, string>;
  readonly split: SplitPageLayout | null;
  readonly onOpenHub: (environmentId: EnvironmentId, projectId: ProjectId) => void;
}

const PEEK_OFFSETS = [
  { inset: 6, opacity: 0.8 },
  { inset: 12, opacity: 0.55 },
  { inset: 18, opacity: 0.35 },
] as const;

export function HubPrStacksSection(props: HubPrStacksSectionProps) {
  const configs = useServerConfigs();
  const capableEntries = props.entries.filter(({ projectRef: { environmentId } }) =>
    supportsProjectHubPrStacks(configs.get(environmentId)?.environment.capabilities),
  );
  if (capableEntries.length === 0) return null;
  return <HubPrStacksContent {...props} entries={capableEntries} />;
}

function HubPrStacksContent({
  entries,
  environmentNames,
  split,
  onOpenHub,
}: HubPrStacksSectionProps) {
  const gt = useGT();
  const configs = useServerConfigs();
  const prStacks = useAtomValue(serverEnvironment.projectHubPrStacks);
  const [stacksOnly, setStacksOnly] = useState(false);
  const [selectedStackKey, setSelectedStackKey] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const capableHostIds = Array.from(new Set(entries.map((e) => e.projectRef.environmentId)));
  const configCapableHosts: HubPrStacksSettingsHost[] = capableHostIds
    .filter((environmentId) =>
      supportsProjectHubPrStacksConfig(configs.get(environmentId)?.environment.capabilities),
    )
    .map((environmentId) => ({
      environmentId,
      label: environmentNames.get(environmentId) ?? "",
    }));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Scope PR stack reads to mounted capable hosts.
  useEffect(() => {
    prStacks.setVisible(AppState.currentState == null || AppState.currentState === "active");
    prStacks.show(entries.map((entry) => entry.projectRef));
  }, [prStacks, entries]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Preserve loaded stacks across AppState background/active transitions and release hosts on unmount.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState) => {
      prStacks.setVisible(nextState === "active");
    });
    return () => {
      subscription.remove();
      prStacks.show([]);
    };
  }, [prStacks]);

  useSyncExternalStore(prStacks.subscribe, prStacks.getSnapshot);

  const scope = prStacks.getScope();
  const recategorizing = prStacks.isRecategorizing();
  const merged = mergeHostPrStacks(
    capableHostIds.map((environmentId) => ({
      environmentId,
      environmentLabel: environmentNames.get(environmentId) ?? "",
      state: prStacks.hostState(environmentId),
      canOperate: prStacks.canOperate(environmentId),
    })),
  );

  const visibleGroups = merged.groups
    .map((group) => ({
      ...group,
      stacks: group.stacks.filter(({ stack }) => !stacksOnly || stack.size >= 2),
    }))
    .filter((group) => group.stacks.length > 0);
  const visibleStackCount = visibleGroups.reduce((acc, g) => acc + g.stacks.length, 0);
  const visiblePrCount = visibleGroups.reduce(
    (acc, g) => acc + g.stacks.reduce((sum, item) => sum + item.stack.size, 0),
    0,
  );

  const hubRefByProject = new Map<string, ScopedProjectRef>(
    entries.map((e) => [`${e.projectRef.environmentId}:${e.projectRef.projectId}`, e.projectRef]),
  );
  let selectedInspector: SelectedPrStack | null = null;
  if (selectedStackKey !== null) {
    for (const group of merged.groups) {
      const match = group.stacks.find((item) => item.stack.stackKey === selectedStackKey);
      if (match) {
        selectedInspector = {
          scoped: match,
          groupLabel: group.label,
          hubRef:
            hubRefByProject.get(`${match.environmentId}:${match.stack.primaryProjectId}`) ?? null,
        };
        break;
      }
    }
  }

  const formatCounts = (stackCount: number, prCount: number) =>
    gt`${plural(
      { stackCount },
      { one: part`${{ stackCount }} stack`, other: part`${{ stackCount }} stacks` },
    )} · ${plural({ prCount }, { one: part`${{ prCount }} PR`, other: part`${{ prCount }} PRs` })}`;

  return (
    <View
      testID="pr-stacks-section"
      className="border-border-subtle pt-3 pb-4"
      style={{ borderTopWidth: StyleSheet.hairlineWidth }}
    >
      <View className="flex-row items-center justify-between gap-2 px-4">
        <View className="min-w-0 flex-1 flex-row flex-wrap items-baseline gap-x-2">
          <Text accessibilityRole="header" textRole="headline" className="font-t3-semibold">
            {gt`PR Stacks`}
          </Text>
          {merged.isRefreshingClassification || recategorizing ? (
            <Text textRole="caption" className="text-foreground-muted">
              {gt`Grouping…`}
            </Text>
          ) : merged.isRefreshingTopology ? (
            <Text textRole="caption" className="text-foreground-muted">
              {gt`Updating…`}
            </Text>
          ) : merged.hasAnyData && visibleStackCount > 0 ? (
            <Text textRole="caption" className="text-foreground-muted">
              {formatCounts(visibleStackCount, visiblePrCount)}
            </Text>
          ) : null}
        </View>
        {merged.canRecategorize || configCapableHosts.length > 0 ? (
          <View className="flex-row items-center gap-0.5">
            {merged.canRecategorize ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Recategorize`}
                disabled={recategorizing || merged.isLoading}
                hitSlop={6}
                onPress={() => void prStacks.recategorize()}
                className="size-9 items-center justify-center rounded-full active:opacity-70 disabled:opacity-45"
              >
                <SymbolView
                  name="arrow.clockwise"
                  size={16}
                  tintColorClassName="accent-foreground-muted"
                />
              </Pressable>
            ) : null}
            {configCapableHosts.length > 0 ? (
              <Pressable
                testID="pr-stacks-settings-button"
                accessibilityRole="button"
                accessibilityLabel={gt`PR Stacks settings`}
                hitSlop={6}
                onPress={() => setSettingsOpen(true)}
                className="size-9 items-center justify-center rounded-full active:opacity-70"
              >
                <SymbolView
                  name="gearshape"
                  size={16}
                  tintColorClassName="accent-foreground-muted"
                />
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </View>

      <View className="flex-row flex-wrap items-center gap-2 px-4 pt-2">
        <View className="shrink-0 flex-row flex-nowrap items-center gap-1">
          <Chip
            size="small"
            selected={scope === "mine"}
            label={gt({ context: "PR author scope filter" })`Mine`}
            onPress={() => prStacks.setScope("mine")}
          />
          <Chip
            size="small"
            selected={scope === "all"}
            label={gt({ context: "PR author scope filter" })`All`}
            onPress={() => prStacks.setScope("all")}
          />
        </View>
        <Chip
          size="small"
          selected={stacksOnly}
          label={gt`Stacks only`}
          onPress={() => setStacksOnly(!stacksOnly)}
        />
      </View>

      {merged.hasFailure || merged.hasStale || merged.errors.length > 0 ? (
        <View
          className="mx-4 mt-2 flex-row flex-wrap items-center justify-between gap-2 border-border-subtle py-2"
          style={{ borderBottomWidth: StyleSheet.hairlineWidth }}
        >
          <Text textRole="caption" className="min-w-0 flex-1 text-foreground-muted">
            {merged.hasFailure
              ? gt`Could not load PR stacks.`
              : merged.hasStale
                ? gt`PR stacks may be out of date.`
                : merged.errors[0]}
          </Text>
          <HomeAction label={gt`Try again`} onPress={() => prStacks.refresh()} />
        </View>
      ) : null}

      {merged.isLoading && !merged.hasAnyData ? (
        <View
          testID="pr-stacks-cold-placeholder"
          accessible
          accessibilityRole="progressbar"
          accessibilityLabel={gt`Loading…`}
          className="gap-3 px-4 pt-3"
        >
          {[0, 1].map((index) => (
            <View
              key={index}
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              className="gap-2 rounded-xl border-border bg-card px-3.5 py-3"
              style={{ borderWidth: StyleSheet.hairlineWidth }}
            >
              <View className="h-3 w-24 rounded bg-grouped-card" />
              <View className="h-4 w-5/6 rounded bg-grouped-card" />
              <View className="h-3 w-1/2 rounded bg-grouped-card" />
            </View>
          ))}
        </View>
      ) : visibleGroups.length === 0 && merged.hasAnyData ? (
        <View className="flex-row flex-wrap items-center justify-between gap-2 px-4 pt-3">
          <Text textRole="footnote" className="text-foreground-muted">
            {gt`No open PR stacks`}
          </Text>
          {scope === "mine" || stacksOnly ? (
            <HomeAction
              label={gt`Show all`}
              onPress={() => {
                prStacks.setScope("all");
                setStacksOnly(false);
              }}
            />
          ) : null}
        </View>
      ) : (
        <View className="gap-4 pt-3">
          {visibleGroups.map((group) => {
            const groupPrs = group.stacks.reduce((acc, item) => acc + item.stack.size, 0);
            return (
              <View key={group.id} className="gap-2.5">
                <View
                  className="mx-4 flex-row items-baseline justify-between gap-2 border-border-subtle pb-1.5"
                  style={{ borderBottomWidth: StyleSheet.hairlineWidth }}
                >
                  <Text
                    accessibilityRole="header"
                    textRole="footnote"
                    className="min-w-0 shrink font-t3-semibold text-foreground"
                  >
                    {group.label}
                  </Text>
                  <Text textRole="caption" className="shrink-0 text-foreground-muted">
                    {formatCounts(group.stacks.length, groupPrs)}
                  </Text>
                </View>
                <DeckList stacks={group.stacks} split={split} onSelect={setSelectedStackKey} />
              </View>
            );
          })}
        </View>
      )}

      <HubPrStackSheet
        selected={selectedInspector}
        onClose={() => setSelectedStackKey(null)}
        onOpenHub={onOpenHub}
      />

      <HubPrStacksSettingsSheet
        open={settingsOpen}
        hosts={configCapableHosts}
        onClose={() => setSettingsOpen(false)}
      />
    </View>
  );
}

function DeckList({
  stacks,
  split,
  onSelect,
}: {
  readonly stacks: ReadonlyArray<ScopedPrStack>;
  readonly split: SplitPageLayout | null;
  readonly onSelect: (stackKey: string) => void;
}) {
  if (!split) {
    return (
      <View className="gap-3 px-4">
        {stacks.map(({ stack }) => (
          <PrStackDeckCard
            key={stack.stackKey}
            stack={stack}
            onSelect={() => onSelect(stack.stackKey)}
          />
        ))}
      </View>
    );
  }
  const rows: Array<readonly [ScopedPrStack, ScopedPrStack | undefined]> = [];
  for (let i = 0; i < stacks.length; i += 2) rows.push([stacks[i]!, stacks[i + 1]]);
  const laneStyle = (leading: boolean) =>
    split.alignedToHinge
      ? { width: (leading ? split.leadingWidth : split.trailingWidth) ?? undefined }
      : { flex: 1 };
  return (
    <View className="gap-3">
      {rows.map(([left, right]) => (
        <View
          key={left.stack.stackKey}
          testID="pr-stacks-split-row"
          style={{ flexDirection: "row", columnGap: split.gap }}
        >
          <View className="min-w-0 px-4" style={laneStyle(true)}>
            <PrStackDeckCard stack={left.stack} onSelect={() => onSelect(left.stack.stackKey)} />
          </View>
          <View className="min-w-0 px-4" style={laneStyle(false)}>
            {right ? (
              <PrStackDeckCard
                stack={right.stack}
                onSelect={() => onSelect(right.stack.stackKey)}
              />
            ) : null}
          </View>
        </View>
      ))}
    </View>
  );
}

function PrStackDeckCard({
  stack,
  onSelect,
}: {
  readonly stack: ProjectHubPrStack;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const tip = stack.prs[0];
  if (!tip) return null;

  const layers = Math.min(3, Math.max(0, stack.size - 1));
  const age = formatHubTimestamp(stack.updatedAt, resolveMessage);
  const stackCountLabel = stack.isBranching
    ? gt`${plural(
        { count: stack.size },
        { one: part`${{ count: stack.size }} PR`, other: part`${{ count: stack.size }} PRs` },
      )} · fork`
    : gt`${plural(
        { count: stack.size },
        { one: part`${{ count: stack.size }} PR`, other: part`${{ count: stack.size }} PRs` },
      )}`;
  const actionable = stack.needsRestack
    ? { label: gt`Needs restack`, ...PR_STACK_PILL_TONES.warning }
    : stack.reviewState === "changes_requested"
      ? { label: gt`Changes requested`, ...PR_STACK_PILL_TONES.warning }
      : stack.reviewState === "draft"
        ? {
            label: gt({ context: "pull request draft state" })`Draft`,
            ...PR_STACK_PILL_TONES.neutral,
          }
        : null;

  return (
    <Pressable
      testID={`pr-stack-card-${stack.stackKey}`}
      accessibilityRole="button"
      accessibilityLabel={tip.title}
      onPress={onSelect}
      className="relative active:opacity-80"
      style={{ paddingBottom: layers * 5 }}
    >
      {Array.from({ length: layers }, (_, idx) => layers - 1 - idx).map((layerIndex) => {
        const peek = PEEK_OFFSETS[layerIndex]!;
        return (
          <View
            key={layerIndex}
            testID="pr-stack-peek-layer"
            pointerEvents="none"
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            className="rounded-xl border-border bg-grouped-card"
            style={{
              position: "absolute",
              left: peek.inset,
              right: peek.inset,
              bottom: (layers - 1 - layerIndex) * 5,
              height: 18,
              opacity: peek.opacity,
              borderWidth: StyleSheet.hairlineWidth,
            }}
          />
        );
      })}

      <View
        className="gap-1.5 rounded-xl border-border bg-card px-3.5 py-3"
        style={{ borderWidth: StyleSheet.hairlineWidth }}
      >
        <View className="flex-row items-center justify-between gap-2">
          <Text
            textRole="micro"
            numberOfLines={1}
            className="min-w-0 shrink font-mono text-foreground-muted"
          >
            {stack.repoShort}
          </Text>
          {stack.size > 1 ? (
            <StatusPill size="compact" label={stackCountLabel} {...PR_STACK_PILL_TONES.neutral} />
          ) : (
            <Text textRole="micro" className="shrink-0 font-mono text-foreground-muted">
              #{tip.number}
            </Text>
          )}
        </View>
        <Text textRole="footnote" numberOfLines={2} className="font-t3-medium text-foreground">
          {tip.title}
        </Text>
        <Text textRole="micro" numberOfLines={1} className="font-mono text-foreground-muted">
          #{tip.number} · {tip.headBranch}
        </Text>
        <View
          className="mt-1 flex-row items-center justify-between gap-2 border-border-subtle pt-2"
          style={{ borderTopWidth: StyleSheet.hairlineWidth }}
        >
          <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
            {stack.ciStatus === "failing" ? (
              <StatusPill
                size="compact"
                label={gt`${{ count: stack.ciFailingCount }} failing`}
                {...PR_STACK_PILL_TONES.danger}
              />
            ) : stack.ciStatus === "pending" ? (
              <StatusPill
                size="compact"
                label={gt({ context: "CI checks in progress" })`Running`}
                {...PR_STACK_PILL_TONES.warning}
              />
            ) : null}
            {actionable ? <StatusPill size="compact" {...actionable} /> : null}
          </View>
          {age ? (
            <Text textRole="micro" className="shrink-0 text-foreground-muted">
              {age}
            </Text>
          ) : null}
        </View>
      </View>
    </Pressable>
  );
}
