import { RegistryContext } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectArtifactVersion } from "@t3tools/contracts/projectHub";
import type { CanvasDiffItem, CanvasDiffResult } from "@t3tools/contracts/projectHubCanvas";
import { part, plural, T, useGT, useMessages } from "gt-react-native";
import { useContext, useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { StatusPill } from "../StatusPill";
import { AppActivityIndicator } from "../ui/AppActivityIndicator";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text } from "../ui/AppText";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import { Notice } from "../ui/Notice";
import { ThemedSwitch } from "../ui/ThemedSwitch";
import {
  canvasDiffBucketTone,
  canvasElementTypeLabel,
  computeInlineWordDiff,
  formatCanvasFieldChangeLabel,
  formatCanvasFieldValue,
  isWordDiffableField,
  resolveCanvasDiffShortcuts,
} from "./projectHubCanvasHelpers";

export interface ProjectHubCanvasDiffViewProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly artifactId: string;
  readonly activeVersion: number;
  readonly versions: ReadonlyArray<ProjectArtifactVersion>;
  readonly supportsCanvas: boolean;
  readonly contentSideInsets: { readonly left: number; readonly right: number };
  readonly bottomClearance: number;
  readonly onInspectDiffItem: (item: CanvasDiffItem) => void;
}

type DiffFetchResult =
  | { readonly requestKey: string; readonly kind: "ready"; readonly diff: CanvasDiffResult }
  | { readonly requestKey: string; readonly kind: "error"; readonly message: string };

export function ProjectHubCanvasDiffView(props: ProjectHubCanvasDiffViewProps) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const registry = useContext(RegistryContext);

  const sortedVersions = useMemo(
    () => [...props.versions].sort((a, b) => b.version - a.version),
    [props.versions],
  );
  const shortcuts = useMemo(
    () => resolveCanvasDiffShortcuts(sortedVersions, props.activeVersion),
    [sortedVersions, props.activeVersion],
  );

  const [fromVersion, setFromVersion] = useState<number | null>(
    () => shortcuts.defaultPair?.fromVersion ?? null,
  );
  const [toVersion, setToVersion] = useState<number | null>(
    () => shortcuts.defaultPair?.toVersion ?? null,
  );
  const [hideGeometryOnly, setHideGeometryOnly] = useState(true);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [fetchResult, setFetchResult] = useState<DiffFetchResult | null>(null);

  const resolvedFrom = fromVersion ?? shortcuts.defaultPair?.fromVersion ?? null;
  const resolvedTo = toVersion ?? shortcuts.defaultPair?.toVersion ?? null;
  const canFetch =
    props.supportsCanvas &&
    resolvedFrom !== null &&
    resolvedTo !== null &&
    resolvedFrom !== resolvedTo;
  const requestKey = canFetch
    ? `${props.environmentId}:${props.projectId}:${props.artifactId}:${resolvedFrom}:${resolvedTo}:${hideGeometryOnly ? "1" : "0"}:${refreshNonce}`
    : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetches semantic canvas diff from server RPC when selected versions or geometry filter change.
  useEffect(() => {
    if (requestKey === null || resolvedFrom === null || resolvedTo === null) {
      return;
    }
    let cancelled = false;
    void (async () => {
      const result = await runAtomCommand(
        registry,
        serverEnvironment.projectHubCanvasDiff,
        {
          environmentId: props.environmentId,
          input: {
            projectId: props.projectId,
            artifactId: props.artifactId,
            fromVersion: resolvedFrom,
            toVersion: resolvedTo,
            hideGeometryOnly,
          },
        },
        { reportFailure: false },
      );
      if (cancelled) return;
      if (result._tag === "Success") {
        setFetchResult({ requestKey, kind: "ready", diff: result.value.diff });
      } else {
        setFetchResult({
          requestKey,
          kind: "error",
          message: formatEnvironmentQueryError(result.cause, resolveMessage),
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    requestKey,
    props.environmentId,
    props.projectId,
    props.artifactId,
    resolvedFrom,
    resolvedTo,
    hideGeometryOnly,
    registry,
    resolveMessage,
  ]);

  const currentResult =
    requestKey !== null && fetchResult?.requestKey === requestKey ? fetchResult : null;
  const isLoading = requestKey !== null && currentResult === null;
  const activeDiff = currentResult?.kind === "ready" ? currentResult.diff : null;
  const errorMessage = currentResult?.kind === "error" ? currentResult.message : null;

  const containerPaddingStyle = {
    paddingLeft: 16 + props.contentSideInsets.left,
    paddingRight: 16 + props.contentSideInsets.right,
    paddingTop: 12,
    paddingBottom: props.bottomClearance + 16,
  } as const;

  if (!props.supportsCanvas) {
    return (
      <ScrollView className="flex-1 bg-screen" contentContainerStyle={containerPaddingStyle}>
        <Notice
          tone="warning"
          icon="exclamationmark.triangle"
          title={gt`Server update required`}
          message={gt`Update the connected T3 Code server to compute semantic canvas diffs between versions.`}
        />
      </ScrollView>
    );
  }

  if (sortedVersions.length < 2) {
    return (
      <ScrollView className="flex-1 bg-screen" contentContainerStyle={containerPaddingStyle}>
        <View className="gap-1.5 border-y border-border-subtle py-4">
          <Text textRole="footnote" className="font-t3-semibold text-foreground">
            <T>Nothing to compare yet</T>
          </Text>
          <Text textRole="caption" className="text-foreground-muted">
            <T>
              Save a new version or let the Coordinator edit this canvas to view semantic diffs.
            </T>
          </Text>
        </View>
      </ScrollView>
    );
  }

  const visibleGroups =
    activeDiff !== null
      ? activeDiff.frameGroups
          .map((group) => ({
            ...group,
            items: group.items.filter((item) => item.bucket !== "unchanged"),
          }))
          .filter((group) => group.items.length > 0)
      : [];

  return (
    <ScrollView
      className="flex-1 bg-screen"
      contentContainerStyle={containerPaddingStyle}
      keyboardShouldPersistTaps="handled"
    >
      <View className="gap-3 border-b border-border-subtle pb-3">
        <View className="gap-1.5">
          <Text textRole="caption" className="font-t3-semibold text-foreground-muted">
            <T>Compare from</T>
          </Text>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerClassName="gap-1.5"
          >
            {sortedVersions.map((ver) => (
              <Chip
                key={`from-${ver.id}`}
                label={gt`v${{ version: ver.version }}`}
                size="small"
                selected={resolvedFrom === ver.version}
                onPress={() => setFromVersion(ver.version)}
              />
            ))}
          </ScrollView>
        </View>

        <View className="gap-1.5">
          <Text textRole="caption" className="font-t3-semibold text-foreground-muted">
            <T>Compare to</T>
          </Text>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerClassName="gap-1.5"
          >
            {sortedVersions.map((ver) => (
              <Chip
                key={`to-${ver.id}`}
                label={gt`v${{ version: ver.version }}`}
                size="small"
                selected={resolvedTo === ver.version}
                onPress={() => setToVersion(ver.version)}
              />
            ))}
          </ScrollView>
        </View>

        {shortcuts.sinceLastNamedVersion !== null || shortcuts.beforeLastAgentEdit !== null ? (
          <View className="flex-row flex-wrap items-center gap-1.5">
            {shortcuts.sinceLastNamedVersion !== null ? (
              <Chip
                label={gt`Since last named version`}
                size="small"
                selected={
                  resolvedFrom === shortcuts.sinceLastNamedVersion.fromVersion &&
                  resolvedTo === shortcuts.sinceLastNamedVersion.toVersion
                }
                onPress={() => {
                  const target = shortcuts.sinceLastNamedVersion;
                  if (target === null) return;
                  setFromVersion(target.fromVersion);
                  setToVersion(target.toVersion);
                }}
              />
            ) : null}
            {shortcuts.beforeLastAgentEdit !== null ? (
              <Chip
                label={gt`Before last agent edit`}
                size="small"
                selected={
                  resolvedFrom === shortcuts.beforeLastAgentEdit.fromVersion &&
                  resolvedTo === shortcuts.beforeLastAgentEdit.toVersion
                }
                onPress={() => {
                  const target = shortcuts.beforeLastAgentEdit;
                  if (target === null) return;
                  setFromVersion(target.fromVersion);
                  setToVersion(target.toVersion);
                }}
              />
            ) : null}
          </View>
        ) : null}

        <View className="flex-row items-center justify-between gap-3 pt-1">
          <Text textRole="footnote" className="flex-1 text-foreground">
            <T>Hide layout-only moves</T>
          </Text>
          <ThemedSwitch
            accessibilityLabel={gt`Hide layout-only moves`}
            value={hideGeometryOnly}
            onValueChange={setHideGeometryOnly}
          />
        </View>
      </View>

      {resolvedFrom !== null && resolvedTo !== null && resolvedFrom === resolvedTo ? (
        <View className="py-4">
          <Text textRole="caption" className="text-foreground-muted">
            <T>Select two different versions to compare.</T>
          </Text>
        </View>
      ) : isLoading ? (
        <View className="items-center justify-center py-8">
          <AppActivityIndicator colorClassName="accent-icon-muted" />
        </View>
      ) : errorMessage !== null ? (
        <View className="gap-3 py-4">
          <Text textRole="footnote" className="text-danger-foreground">
            {errorMessage}
          </Text>
          <View className="flex-row justify-start">
            <Button
              label={gt`Retry`}
              icon="arrow.clockwise"
              tone="secondary"
              size="compact"
              onPress={() => setRefreshNonce((n) => n + 1)}
            />
          </View>
        </View>
      ) : activeDiff !== null ? (
        <View className="pt-3">
          <View className="flex-row flex-wrap items-center gap-1.5 border-b border-border-subtle pb-3">
            {activeDiff.visibleCounts.added > 0 ? (
              <StatusPill
                size="compact"
                {...canvasDiffBucketTone("added", resolveMessage)}
                label={gt`+${{ count: activeDiff.visibleCounts.added }} added`}
              />
            ) : null}
            {activeDiff.visibleCounts.removed > 0 ? (
              <StatusPill
                size="compact"
                {...canvasDiffBucketTone("removed", resolveMessage)}
                label={gt`-${{ count: activeDiff.visibleCounts.removed }} removed`}
              />
            ) : null}
            {activeDiff.visibleCounts.content_changed > 0 ? (
              <StatusPill
                size="compact"
                {...canvasDiffBucketTone("content_changed", resolveMessage)}
                label={gt`${{ count: activeDiff.visibleCounts.content_changed }} edited`}
              />
            ) : null}
            {activeDiff.visibleCounts.reconnected > 0 ? (
              <StatusPill
                size="compact"
                {...canvasDiffBucketTone("reconnected", resolveMessage)}
                label={gt`${{ count: activeDiff.visibleCounts.reconnected }} reconnected`}
              />
            ) : null}
            {activeDiff.visibleCounts.frame_changed > 0 ? (
              <StatusPill
                size="compact"
                {...canvasDiffBucketTone("frame_changed", resolveMessage)}
                label={gt`${{ count: activeDiff.visibleCounts.frame_changed }} moved frame`}
              />
            ) : null}
            {!hideGeometryOnly && activeDiff.visibleCounts.geometry_only > 0 ? (
              <StatusPill
                size="compact"
                {...canvasDiffBucketTone("geometry_only", resolveMessage)}
                label={gt`${{ count: activeDiff.visibleCounts.geometry_only }} layout moves`}
              />
            ) : null}
            {hideGeometryOnly && activeDiff.counts.geometry_only > 0 ? (
              <Text textRole="caption" className="text-foreground-muted">
                {gt`${plural(
                  { count: activeDiff.counts.geometry_only },
                  {
                    one: part`${{ count: activeDiff.counts.geometry_only }} layout-only move hidden`,
                    other: part`${{ count: activeDiff.counts.geometry_only }} layout-only moves hidden`,
                  },
                )}`}
              </Text>
            ) : null}
          </View>

          {visibleGroups.length === 0 ? (
            <View className="py-5">
              <Text textRole="footnote" className="text-foreground-muted">
                <T>No semantic changes between these versions.</T>
              </Text>
            </View>
          ) : (
            visibleGroups.map((group) => (
              <View
                key={group.frameId ?? "__ungrouped__"}
                className="border-b border-border-subtle py-3"
              >
                <View className="flex-row items-center justify-between gap-2 pb-2">
                  <Text textRole="label" className="font-t3-semibold text-foreground">
                    {group.frameId === null ? gt`Ungrouped` : group.frameTitle}
                  </Text>
                  <Text textRole="caption" className="text-foreground-muted">
                    {gt`${plural(
                      { count: group.items.length },
                      {
                        one: part`${{ count: group.items.length }} change`,
                        other: part`${{ count: group.items.length }} changes`,
                      },
                    )}`}
                  </Text>
                </View>

                {group.items.map((item, idx) => (
                  <Pressable
                    key={`${item.id}:${item.bucket}`}
                    accessibilityRole="button"
                    accessibilityLabel={gt`Inspect change ${{ label: item.label }}`}
                    onPress={() => props.onInspectDiffItem(item)}
                    className={
                      idx > 0
                        ? "gap-1.5 border-t border-border-subtle py-2.5 active:opacity-70"
                        : "gap-1.5 py-2 active:opacity-70"
                    }
                  >
                    <View className="flex-row items-center justify-between gap-2">
                      <View className="min-w-0 flex-1 flex-row items-center gap-2">
                        <StatusPill
                          size="compact"
                          {...canvasDiffBucketTone(item.bucket, resolveMessage)}
                        />
                        <Text
                          textRole="footnote"
                          numberOfLines={1}
                          className="min-w-0 flex-1 font-t3-semibold text-foreground"
                        >
                          {item.label}
                        </Text>
                      </View>
                      <View className="flex-row items-center gap-1">
                        <Text textRole="micro" className="text-foreground-muted">
                          {canvasElementTypeLabel(item.elementType, resolveMessage)}
                        </Text>
                        <SymbolView
                          name="chevron.right"
                          size={12}
                          tintColorClassName="accent-icon-muted"
                        />
                      </View>
                    </View>

                    {item.fieldChanges.length > 0 ? (
                      <View className="gap-1 pl-1">
                        {item.fieldChanges.map((change) => {
                          const label = formatCanvasFieldChangeLabel(change.field, resolveMessage);
                          const showWordDiff =
                            isWordDiffableField(change.field) &&
                            typeof change.before === "string" &&
                            typeof change.after === "string";
                          if (showWordDiff) {
                            const parts = computeInlineWordDiff(
                              change.before as string,
                              change.after as string,
                            );
                            return (
                              <View key={change.field} className="gap-0.5">
                                <Text
                                  textRole="micro"
                                  className="font-t3-semibold text-foreground-muted"
                                >
                                  {label}
                                </Text>
                                <Text textRole="caption" className="text-foreground-secondary">
                                  {parts.map((partItem) => (
                                    <Text
                                      key={`${partItem.kind}:${partItem.offset}`}
                                      textRole="caption"
                                      className={
                                        partItem.kind === "added"
                                          ? "bg-adaptive-emerald-500-a12-a16 font-t3-semibold text-adaptive-emerald-700-300"
                                          : partItem.kind === "removed"
                                            ? "bg-danger/20 text-danger-foreground line-through"
                                            : "text-foreground-secondary"
                                      }
                                    >
                                      {partItem.value}
                                    </Text>
                                  ))}
                                </Text>
                              </View>
                            );
                          }
                          return (
                            <View
                              key={change.field}
                              className="flex-row flex-wrap items-center gap-1.5"
                            >
                              <Text textRole="micro" className="font-mono text-foreground-muted">
                                {label}
                              </Text>
                              <Text
                                textRole="caption"
                                className="text-foreground-muted line-through"
                              >
                                {formatCanvasFieldValue(change.before)}
                              </Text>
                              <Text textRole="caption" className="text-foreground-muted">
                                →
                              </Text>
                              <Text textRole="caption" className="font-t3-medium text-foreground">
                                {formatCanvasFieldValue(change.after)}
                              </Text>
                            </View>
                          );
                        })}
                      </View>
                    ) : null}
                  </Pressable>
                ))}
              </View>
            ))
          )}
        </View>
      ) : null}
    </ScrollView>
  );
}
