import type { ScopedPrStack } from "@t3tools/client-runtime/project-hub-pr-stacks";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react-native";
import { Pressable, StyleSheet, View } from "react-native";

import { cn } from "../../lib/cn";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { StatusPill } from "../StatusPill";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text } from "../ui/AppText";
import { Chip } from "../ui/Chip";
import { Sheet } from "../ui/Sheet";
import { SheetScrollView } from "../ui/SheetScrollView";

export interface SelectedPrStack {
  readonly scoped: ScopedPrStack;
  readonly groupLabel: string;
  readonly hubRef: ScopedProjectRef | null;
}

export const PR_STACK_PILL_TONES = {
  neutral: { pillClassName: "bg-grouped-card", textClassName: "text-foreground-secondary" },
  success: {
    pillClassName: "bg-adaptive-emerald-500-a12-a16",
    textClassName: "text-adaptive-emerald-700-300",
  },
  warning: { pillClassName: "bg-warning", textClassName: "text-warning-foreground" },
  danger: { pillClassName: "bg-danger", textClassName: "text-danger-foreground" },
  info: { pillClassName: "bg-update", textClassName: "text-update-foreground" },
} as const;

function ExternalLink(props: {
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly url: string;
  readonly accent?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={props.accessibilityLabel}
      hitSlop={6}
      onPress={() => void tryOpenWebLink(props.url, "pull-request")}
      className="flex-row items-center gap-0.5 active:opacity-70"
    >
      <Text
        textRole="caption"
        className={cn(
          "font-t3-medium",
          props.accent ? "text-primary-text" : "text-foreground-muted",
        )}
      >
        {props.label}
      </Text>
      <SymbolView
        name="arrow.up.right"
        size={11}
        tintColorClassName={props.accent ? "accent-primary-text" : "accent-chevron"}
      />
    </Pressable>
  );
}

export function HubPrStackSheet({
  selected,
  onClose,
  onOpenHub,
}: {
  readonly selected: SelectedPrStack | null;
  readonly onClose: () => void;
  readonly onOpenHub: (environmentId: EnvironmentId, projectId: ProjectId) => void;
}) {
  const gt = useGT();
  if (!selected) return null;

  const { stack, environmentLabel } = selected.scoped;
  const tip = stack.prs[0];
  const base = stack.prs[stack.prs.length - 1];
  if (!tip || !base) return null;

  const title =
    stack.size > 1
      ? gt`${{ count: stack.size }}-PR Stack · #${{ base: base.number }} → #${{ tip: tip.number }}`
      : gt`PR #${{ number: tip.number }}`;

  return (
    <Sheet title={title} onClose={onClose}>
      <SheetScrollView className="flex-1 bg-sheet" contentContainerClassName="gap-3 px-4 py-3">
        <View className="gap-1.5">
          <View className="flex-row flex-wrap items-center gap-2">
            <StatusPill
              size="compact"
              label={selected.groupLabel}
              {...PR_STACK_PILL_TONES.neutral}
            />
            {environmentLabel ? (
              <Text textRole="caption" className="text-foreground-muted">
                {environmentLabel}
              </Text>
            ) : null}
          </View>
          <Text textRole="caption" className="font-mono text-foreground-muted">
            {stack.isBranching
              ? gt`${{ repo: stack.repository }} · targeting ${{ branch: stack.trunkBranch }} · branching stack`
              : gt`${{ repo: stack.repository }} · targeting ${{ branch: stack.trunkBranch }}`}
          </Text>
        </View>

        <View
          className="flex-row flex-wrap items-center gap-2 border-border-subtle py-2.5"
          style={{
            borderTopWidth: StyleSheet.hairlineWidth,
            borderBottomWidth: StyleSheet.hairlineWidth,
          }}
        >
          {tip.graphiteUrl ? (
            <Chip
              size="small"
              selected
              trailingIcon="arrow.up.right"
              label={gt`Open tip in Graphite`}
              onPress={() => void tryOpenWebLink(tip.graphiteUrl!, "pull-request")}
            />
          ) : null}
          <Chip
            size="small"
            trailingIcon="arrow.up.right"
            label="GitHub"
            accessibilityLabel={gt`Open tip on GitHub`}
            onPress={() => void tryOpenWebLink(tip.url, "pull-request")}
          />
          {selected.hubRef ? (
            <Chip
              size="small"
              label={gt`Open Hub`}
              onPress={() => {
                onClose();
                onOpenHub(selected.hubRef!.environmentId, selected.hubRef!.projectId);
              }}
            />
          ) : null}
        </View>

        <View testID="pr-stack-inspector-list">
          {stack.prs.map((pr, index) => {
            const total = stack.prs.length;
            const stackPos = total - index;
            const dotTone = pr.isDraft
              ? "bg-foreground-muted"
              : pr.checksState === "failing"
                ? "bg-danger-foreground"
                : pr.checksState === "pending"
                  ? "bg-warning-foreground"
                  : pr.checksState === "passing"
                    ? "bg-adaptive-emerald-600-400"
                    : "bg-foreground-muted";
            const ciPill =
              pr.checksState === "passing"
                ? { label: gt`CI passing`, ...PR_STACK_PILL_TONES.success }
                : pr.checksState === "failing"
                  ? { label: gt`CI failing`, ...PR_STACK_PILL_TONES.danger }
                  : pr.checksState === "pending"
                    ? { label: gt`CI running`, ...PR_STACK_PILL_TONES.warning }
                    : null;
            const reviewPill = pr.isDraft
              ? {
                  label: gt({ context: "pull request draft state" })`Draft`,
                  ...PR_STACK_PILL_TONES.neutral,
                }
              : pr.reviewDecision === "approved"
                ? { label: gt`Approved`, ...PR_STACK_PILL_TONES.success }
                : pr.reviewDecision === "changes-requested"
                  ? { label: gt`Changes requested`, ...PR_STACK_PILL_TONES.warning }
                  : { label: gt`Needs review`, ...PR_STACK_PILL_TONES.neutral };

            return (
              <View
                key={pr.number}
                testID={`pr-stack-row-${pr.number}`}
                className={cn("flex-row gap-2.5", pr.isForkBranch && "pl-3")}
              >
                <View className="w-4 items-center">
                  <View className={cn("mt-1.5 size-2.5 rounded-full", dotTone)} />
                  <View className="mt-1 w-px flex-1 bg-border" />
                </View>

                <View
                  className="min-w-0 flex-1 gap-1.5 border-border-subtle pb-3"
                  style={{ borderBottomWidth: StyleSheet.hairlineWidth }}
                >
                  <View className="flex-row flex-wrap items-center justify-between gap-2">
                    <View className="flex-row flex-wrap items-center gap-1.5">
                      <Text textRole="micro" className="font-t3-medium text-foreground-muted">
                        {stackPos}/{total}
                      </Text>
                      {stackPos === total && total > 1 ? (
                        <StatusPill
                          size="compact"
                          label={gt({ context: "top pull request in a stack" })`Tip`}
                          {...PR_STACK_PILL_TONES.neutral}
                        />
                      ) : null}
                      {stackPos === 1 && total > 1 ? (
                        <StatusPill
                          size="compact"
                          label={gt`Base · merges first`}
                          {...PR_STACK_PILL_TONES.info}
                        />
                      ) : null}
                      {pr.isForkBranch ? (
                        <StatusPill
                          size="compact"
                          label={gt`Branch fork`}
                          {...PR_STACK_PILL_TONES.neutral}
                        />
                      ) : null}
                    </View>

                    <View className="flex-row items-center gap-3">
                      {pr.graphiteUrl ? (
                        <ExternalLink
                          // oxlint-disable-next-line t3code/no-untranslated-copy -- Brand name stays English per 14_i18n.md
                          label="Graphite"
                          accessibilityLabel={gt`Open #${{ number: pr.number }} in Graphite`}
                          url={pr.graphiteUrl}
                          accent
                        />
                      ) : null}
                      <ExternalLink
                        label="GitHub"
                        accessibilityLabel={gt`Open #${{ number: pr.number }} on GitHub`}
                        url={pr.url}
                      />
                    </View>
                  </View>

                  <Text textRole="footnote" className="font-t3-medium text-foreground">
                    <Text textRole="caption" className="font-mono text-foreground-muted">
                      #{pr.number}{" "}
                    </Text>
                    {pr.title}
                  </Text>
                  <Text textRole="micro" className="font-mono text-foreground-muted">
                    {pr.headBranch} → {pr.baseBranch}
                  </Text>

                  <View className="flex-row flex-wrap items-center gap-1.5 pt-0.5">
                    {ciPill ? <StatusPill size="compact" {...ciPill} /> : null}
                    <StatusPill size="compact" {...reviewPill} />
                    {pr.mergeability === "conflicting" || pr.rebaseRequired ? (
                      <StatusPill
                        size="compact"
                        label={gt`Needs restack`}
                        {...PR_STACK_PILL_TONES.warning}
                      />
                    ) : null}
                  </View>
                </View>
              </View>
            );
          })}

          <View className="mt-2 flex-row items-center gap-2">
            <Text textRole="caption" className="w-4 text-center text-foreground-muted">
              ↳
            </Text>
            <StatusPill size="compact" label={stack.trunkBranch} {...PR_STACK_PILL_TONES.neutral} />
            <Text textRole="caption" className="text-foreground-muted">
              {gt`trunk branch`}
            </Text>
          </View>
        </View>
      </SheetScrollView>
    </Sheet>
  );
}
