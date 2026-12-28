import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubSummary } from "@t3tools/contracts/projectHub";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { cn } from "../../lib/cn";
import { useServerConfigs } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { ProjectFavicon } from "../ProjectFavicon";
import { AppText as Text } from "../ui/AppText";
import { Button } from "../ui/Button";
import { IconButton } from "../ui/IconButton";
import { NewProjectHubSheet } from "./NewProjectHubSheet";
import { type HubEntry, projectHubEnablePermittedEnvironmentsAtom } from "./projectHubAtoms";
import { filterProjectHubSupportedEnvironmentIds } from "./projectHubCapabilities";

type OpenHub = (environmentId: EnvironmentId, projectId: ProjectId) => void;

export function NewHubAction(props: {
  standalone?: boolean;
  projects: readonly EnvironmentProject[];
  summaries: ReadonlyMap<string, ProjectHubSummary>;
  onOpenProjectHub: OpenHub;
}) {
  const gt = useGT();
  const supported = filterProjectHubSupportedEnvironmentIds(useServerConfigs());
  const { environments } = useEnvironments();
  const connected = environments
    .filter((env) => env.connection.phase === "connected" && supported.includes(env.environmentId))
    .map((env) => env.environmentId)
    .sort();
  const permitted = useAtomValue(
    projectHubEnablePermittedEnvironmentsAtom(JSON.stringify(connected)),
  );
  const [open, setOpen] = useState(false);
  if (!permitted.size && !open) return null;
  return (
    <>
      {props.standalone ? (
        <Button
          size="compact"
          icon="plus"
          label={gt`New Project Hub`}
          onPress={() => setOpen(true)}
        />
      ) : (
        <IconButton
          accessibilityLabel={gt`New Project Hub`}
          icon="plus"
          tintColorClassName="accent-primary-text"
          onPress={() => setOpen(true)}
        />
      )}
      {open ? (
        <NewProjectHubSheet
          projects={props.projects}
          summaries={props.summaries}
          onClose={() => setOpen(false)}
          onOpenProjectHub={(environmentId, projectId) => {
            setOpen(false);
            props.onOpenProjectHub(environmentId, projectId);
          }}
        />
      ) : null}
    </>
  );
}

export function ProjectHubSidebarSection(props: {
  entries: readonly HubEntry[];
  activeHubKey: string | null;
  onOpenProjectHub: OpenHub;
}) {
  const gt = useGT();
  return props.entries.map(({ project, summary, key, label }) => {
    const active = props.activeHubKey === key;
    const count = summary.urgentUnreadCount + (summary.attentionUnreadCount ?? 0);
    return (
      <Pressable
        key={key}
        accessibilityRole="button"
        accessibilityState={{ selected: active }}
        accessibilityLabel={gt`Open Project Hub for ${{ project: label }}`}
        onPress={() => props.onOpenProjectHub(project.environmentId, project.id)}
        style={{ borderTopWidth: StyleSheet.hairlineWidth }}
        className={cn(
          "min-h-12 flex-row items-center gap-3 border-border-subtle px-4 py-2 active:opacity-70",
          active && "bg-subtle",
        )}
      >
        <ProjectFavicon
          environmentId={project.environmentId}
          projectTitle={project.title}
          workspaceRoot={project.workspaceRoot}
          faviconPath={project.faviconPath}
          projectIcon={project.projectIcon}
          size={24}
        />
        <View className="min-w-0 flex-1 gap-0.5">
          <Text textRole="body" className="font-t3-medium">
            {label}
          </Text>
          {summary.goal.trim() ? (
            <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
              {summary.goal.trim()}
            </Text>
          ) : null}
        </View>
        {count > 0 ? (
          <View
            className={cn(
              "min-w-[20px] items-center justify-center rounded-full px-1.5 py-0.5",
              summary.urgentUnreadCount ? "bg-danger" : "bg-warning",
            )}
          >
            <Text
              textRole="caption"
              style={{ fontVariant: ["tabular-nums"] }}
              className={cn(
                "font-t3-bold",
                summary.urgentUnreadCount ? "text-danger-foreground" : "text-warning-foreground",
              )}
            >
              {count}
            </Text>
          </View>
        ) : null}
      </Pressable>
    );
  });
}
