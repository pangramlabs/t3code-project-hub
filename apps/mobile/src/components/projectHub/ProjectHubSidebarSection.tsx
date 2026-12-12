import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, ProjectHubSummary } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { cn } from "../../lib/cn";
import { useServerConfigs } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { ProjectFavicon } from "../ProjectFavicon";
import { AppText as Text } from "../ui/AppText";
import { NewProjectHubSheet } from "./NewProjectHubSheet";
import { type HubEntry, projectHubEnablePermittedEnvironmentsAtom } from "./projectHubAtoms";
import { filterProjectHubSupportedEnvironmentIds } from "./projectHubCapabilities";

type OpenHub = (environmentId: EnvironmentId, projectId: ProjectId) => void;

export function NewHubAction(props: {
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
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`New Project Hub`}
        onPress={() => setOpen(true)}
        className="min-h-11 justify-center px-4 active:opacity-70"
      >
        <Text
          textRole="footnote"
          className="font-t3-medium text-primary-text"
        >{gt`New Project Hub`}</Text>
      </Pressable>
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
          <Text
            textRole="footnote"
            className={cn(
              "font-t3-semibold",
              summary.urgentUnreadCount ? "text-danger" : "text-warning",
            )}
          >
            {count}
          </Text>
        ) : null}
      </Pressable>
    );
  });
}
