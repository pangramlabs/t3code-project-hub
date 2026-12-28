import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubHandoffTombstone } from "@t3tools/contracts/projectHub";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProjectFavicon } from "../ProjectFavicon";
import { SymbolView, type AppSymbolName } from "../ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../ui/AppText";
import { Button } from "../ui/Button";
import * as Dialog from "../ui/Dialog";
import { resolveProjectHubOnboardingMode } from "./projectHubLifecycle";

export function ProjectHubOnboarding(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly project?: EnvironmentProject | null;
  readonly projectName: string;
  readonly initialGoal: string;
  readonly hasExistingHub: boolean;
  readonly handoffTombstone: ProjectHubHandoffTombstone | null;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const [goal, setGoal] = useState(props.initialGoal);
  const [enabling, setEnabling] = useState(false);
  const canEnable = useAtomValue(
    serverEnvironment.projectHubEnable.permissionAtom(props.environmentId),
  );
  const enableHub = useAtomCommand(serverEnvironment.projectHubEnable, {
    reportFailure: false,
  });

  const tombstone = props.handoffTombstone;
  const onboardingMode = resolveProjectHubOnboardingMode({
    hasExistingHub: props.hasExistingHub,
    handoffTombstone: tombstone,
  });
  const movedAt = tombstone === null ? "" : new Date(tombstone.movedAt).toLocaleString();

  const enable = async () => {
    setEnabling(true);
    const result = await enableHub({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        goal: goal.trim(),
        createCoordinatorThread: true,
        ...(tombstone === null ? {} : { confirmMovedTo: tombstone.movedTo }),
      },
    });
    setEnabling(false);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Failed to enable Project Hub`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleEnable = () => {
    if (!canEnable || enabling) return;
    if (tombstone === null) {
      void enable();
      return;
    }
    Dialog.confirm({
      title: gt`Re-enable Project Hub on this environment?`,
      message: gt`This Hub moved to ${{ destination: tombstone.movedTo }} on ${{ movedAt }}. If the Hub on ${{ destination: tombstone.movedTo }} is still enabled, both will coordinate the same project. Disable it there first.`,
      confirmText: gt`Re-enable here`,
      destructive: true,
      onConfirm: () => void enable(),
    });
  };

  const pillars: ReadonlyArray<{
    readonly key: string;
    readonly icon: AppSymbolName;
    readonly title: string;
    readonly description: string;
  }> = [
    {
      key: "coordinator",
      icon: "robot",
      title: gt`Always-on Coordinator`,
      description: gt`A dedicated coordinator thread wakes on task completions, mentions, and follow-ups.`,
    },
    {
      key: "board",
      icon: "square.grid.2x2",
      title: gt`Coordination Board`,
      description: gt`Dependency-aware tasks, worker leases, and channel discussions with @coordinator mentions.`,
    },
    {
      key: "memory",
      icon: "doc.text",
      title: gt`Shared Memory`,
      description: gt`Versioned Markdown knowledge (INSTRUCTIONS.md, MEMORY.md, decisions) accessible to every agent.`,
    },
    {
      key: "artifacts",
      icon: "cube",
      title: gt`Artifacts Library`,
      description: gt`Versioned Markdown specs, JSON outputs, and code references shared across devices.`,
    },
  ];

  return (
    <ScrollView
      className="flex-1 bg-screen"
      contentContainerClassName="gap-4 px-5 py-6"
      keyboardShouldPersistTaps="handled"
    >
      {onboardingMode === "handed_off" && tombstone !== null ? (
        <View className="flex-row items-start gap-3 rounded-2xl border border-warning-border bg-warning p-4">
          <SymbolView
            name="exclamationmark.triangle"
            size={18}
            tintColorClassName="accent-warning-foreground"
          />
          <View className="min-w-0 flex-1 gap-1">
            <Text textRole="footnote" className="font-t3-semibold text-foreground">
              <T>
                This Project Hub moved to <Var>{tombstone.movedTo}</Var>
              </T>
            </Text>
            <Text textRole="label" className="text-foreground-muted">
              <T>
                It was handed off on <Var>{movedAt}</Var> and is disabled here so only one server
                coordinates this project. Re-enable it here only if the Hub on{" "}
                <Var>{tombstone.movedTo}</Var> is disabled or gone.
              </T>
            </Text>
          </View>
        </View>
      ) : onboardingMode === "disabled" ? (
        <View className="flex-row items-start gap-3 rounded-2xl border border-border bg-card p-4">
          <SymbolView name="info.circle" size={18} tintColorClassName="accent-foreground" />
          <View className="min-w-0 flex-1 gap-1">
            <Text textRole="footnote" className="font-t3-semibold text-foreground">
              <T>Project Hub is turned off</T>
            </Text>
            <Text textRole="label" className="text-foreground-muted">
              <T>
                Coordinator wakes and scheduled timers are paused. Your Memory, Board, Artifacts,
                and settings are preserved and will be restored when you enable the Hub again.
              </T>
            </Text>
          </View>
        </View>
      ) : null}
      <View className="gap-4 rounded-2xl border border-border bg-card p-5">
        <View className="flex-row items-start gap-3">
          <View className="h-10 w-10 items-center justify-center rounded-xl bg-subtle">
            {props.project ? (
              <ProjectFavicon
                environmentId={props.project.environmentId}
                projectTitle={props.project.title}
                workspaceRoot={props.project.workspaceRoot}
                faviconPath={props.project.faviconPath}
                projectIcon={props.project.projectIcon}
                size={26}
              />
            ) : (
              <SymbolView name="square.grid.2x2" size={20} tintColorClassName="accent-foreground" />
            )}
          </View>
          <View className="min-w-0 flex-1 gap-1">
            <Text textRole="headline" className="font-t3-semibold text-foreground">
              <T>
                Enable Project Hub for <Var>{props.projectName}</Var>
              </T>
            </Text>
            <Text textRole="footnote" className="text-foreground-muted">
              <T>
                Coordinate multi-agent work with shared memory, durable task boards, versioned
                artifacts, and an always-on coordinator.
              </T>
            </Text>
          </View>
        </View>

        <View className="gap-2.5">
          {pillars.map((pillar) => (
            <View
              key={pillar.key}
              className="flex-row items-start gap-3 rounded-xl border border-border-subtle bg-screen p-3"
            >
              <SymbolView name={pillar.icon} size={18} tintColorClassName="accent-icon-muted" />
              <View className="min-w-0 flex-1 gap-0.5">
                <Text textRole="footnote" className="font-t3-semibold text-foreground">
                  {pillar.title}
                </Text>
                <Text textRole="label" className="text-foreground-muted">
                  {pillar.description}
                </Text>
              </View>
            </View>
          ))}
        </View>

        <View className="gap-2">
          <Text textRole="label" className="font-t3-medium text-foreground">
            <T>Project Goal (optional)</T>
          </Text>
          <AppTextInput
            accessibilityLabel={gt`Project Goal`}
            multiline
            numberOfLines={3}
            value={goal}
            onChangeText={setGoal}
            placeholder={gt`What is the primary goal for this project?`}
            textAlignVertical="top"
            className="min-h-24"
          />
        </View>

        <Button
          label={
            enabling
              ? gt`Enabling Project Hub…`
              : tombstone !== null
                ? gt`Re-enable Project Hub here`
                : gt`Enable Project Hub`
          }
          icon="square.grid.2x2"
          tone="primary"
          fullWidth
          disabled={!canEnable || enabling}
          loading={enabling}
          onPress={handleEnable}
        />
      </View>
    </ScrollView>
  );
}
