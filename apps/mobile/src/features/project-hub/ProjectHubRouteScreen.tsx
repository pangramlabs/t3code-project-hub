import { useAtomValue } from "@effect/atom-react";
import { HeaderHeightContext } from "@react-navigation/elements";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { countActiveHubWorkers } from "@t3tools/client-runtime/project-hub-threads";
import { supportsProjectHubVoice } from "@t3tools/client-runtime/project-hub-call";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";

import { LoadingScreen } from "../../components/LoadingScreen";
import { ProjectHubOnboarding } from "../../components/projectHub/ProjectHubOnboarding";
import {
  ProjectHubUnsupportedState,
  ProjectHubWorkspace,
} from "../../components/projectHub/ProjectHubWorkspace";
import type { ProjectHubMobileTab } from "../../components/projectHub/projectHubLayout";
import { isProjectHubSupportedByConfig } from "../../components/projectHub/projectHubCapabilities";
import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction } from "../../components/ui/AppBar.types";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { useEnvironmentServerConfig, useProject, useThreadShells } from "../../state/entities";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsEnvironmentFilter } from "../settings/settings-environment-filter";
import {
  useAndroidWorkspaceBack,
  useWorkspaceBackNavigation,
} from "../layout/workspace/useAndroidWorkspaceNavigation";
import { ThreadRouteScreen } from "../threads/ThreadRouteScreen";
import { InspectorContentScope } from "../threads/thread-inspector-preview";
import { ThreadPreviewRoute } from "../threads/thread-preview-route";

type ProjectHubRouteProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly projectId: string;
  readonly tab?: ProjectHubMobileTab | "overview";
  readonly channelId?: string;
  readonly postId?: string;
  readonly taskId?: string;
  readonly artifactId?: string;
  readonly linkEventId?: number | string;
}>;

export function ProjectHubRouteScreen(props: ProjectHubRouteProps) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const navigation = useNavigation();
  const goBack = useWorkspaceBackNavigation();
  useAndroidWorkspaceBack();
  const barOverlap = useBarOverlap();
  const insets = useSafeAreaInsets();

  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const projectId = ProjectId.make(props.route.params.projectId);
  const project = useProject({ environmentId, projectId });
  const projectName = project?.title ?? projectId;
  const { projectGroups } = useSettingsEnvironmentFilter();
  const projectSettingsKey =
    projectGroups.find((group) =>
      group.members.some(
        (member) =>
          member.project.environmentId === environmentId && member.project.id === projectId,
      ),
    )?.key ?? null;
  const serverConfig = useEnvironmentServerConfig(environmentId);
  const serverConfigUnsupported =
    serverConfig !== null && !isProjectHubSupportedByConfig(serverConfig);

  const live = useEnvironmentQuery(
    serverConfigUnsupported
      ? null
      : serverEnvironment.projectHubLive({
          environmentId,
          input: { projectId },
        }),
  );

  const canWake = useAtomValue(serverEnvironment.projectHubWake.permissionAtom(environmentId));
  const canOpenVoice = useAtomValue(
    serverEnvironment.projectHubVoiceOpen.permissionAtom(environmentId),
  );
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const wakeCoordinator = useAtomCommand(serverEnvironment.projectHubWake, {
    reportFailure: false,
  });
  const [waking, setWaking] = useState(false);
  const [hubSettingsOpen, setHubSettingsOpen] = useState(false);

  const allThreads = useThreadShells();
  const projectHubUnsupported = serverConfigUnsupported || live.data?.status === "unsupported";
  const snapshot = live.data?.status === "supported" ? live.data.snapshot : null;
  const isEnabled = snapshot?.config !== null && snapshot?.config.enabled === true;
  const coordinatorThreadId = snapshot?.config?.coordinatorThreadId ?? null;

  const workerThreads = allThreads.filter((thread) => {
    if (thread.environmentId !== environmentId || thread.projectId !== projectId) return false;
    if (thread.deletedAt !== null || thread.archivedAt !== null) return false;
    if (coordinatorThreadId !== null && thread.id === coordinatorThreadId) return false;
    return true;
  });

  const activeWorkerCount = countActiveHubWorkers(workerThreads, { coordinatorThreadId });

  const handleWake = async () => {
    if (!canWake || waking) return;
    setWaking(true);
    const result = await wakeCoordinator({
      environmentId,
      input: {
        projectId,
        reason: "Manual wake from mobile Project Hub header",
      },
    });
    setWaking(false);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Failed to wake coordinator`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleOpenFullscreenThread = (threadId: ThreadId) => {
    navigation.navigate("ThreadInspectorFullscreen", {
      environmentId: String(environmentId),
      threadId: String(threadId),
    });
  };

  const handleOpenProjectSettings = () => {
    navigation.dispatch(
      StackActions.push("SettingsProjectOverview", {
        ...(projectSettingsKey ? { projectKey: projectSettingsKey } : {}),
        environmentId: String(environmentId),
        projectId: String(projectId),
      }),
    );
  };

  const canOpenCall =
    coordinatorThreadId !== null &&
    supportsProjectHubVoice(serverConfig?.environment.capabilities) &&
    canOpenVoice &&
    canOperate &&
    canRead;

  const handleOpenCall = () => {
    if (!canOpenCall || coordinatorThreadId === null) return;
    navigation.dispatch(
      StackActions.push("ProjectHubVoiceCall", {
        environmentId: String(environmentId),
        projectId: String(projectId),
        coordinatorThreadId: String(coordinatorThreadId),
      }),
    );
  };

  const appBarActions: AppBarAction[] = [
    ...(isEnabled && canWake
      ? [
          {
            accessibilityLabel: gt`Wake Coordinator`,
            icon: "bolt.circle" as const,
            loading: waking,
            disabled: waking,
            separateBackground: true,
            onPress: () => void handleWake(),
          },
        ]
      : []),
    ...(isEnabled
      ? [
          {
            accessibilityLabel: gt`Hub settings`,
            icon: "gearshape" as const,
            selected: hubSettingsOpen,
            separateBackground: true,
            onPress: () => setHubSettingsOpen(true),
          },
        ]
      : project !== null
        ? [
            {
              accessibilityLabel: gt`Project settings for ${{ project: projectName }}`,
              icon: "gearshape" as const,
              separateBackground: true,
              onPress: handleOpenProjectSettings,
            },
          ]
        : []),
  ];

  const renderEmbeddedThread = (threadId: ThreadId, isVisible: boolean) => (
    <HeaderHeightContext value={0}>
      <SafeAreaInsetsContext value={{ ...insets, top: 0 }}>
        <InspectorContentScope>
          <View className="flex-1 bg-screen">
            <ThreadPreviewRoute environmentId={String(environmentId)} threadId={String(threadId)}>
              {(route) => (
                <ThreadRouteScreen
                  route={route}
                  embeddedInSplitPane
                  isCoordinatorThread={
                    coordinatorThreadId !== null && threadId === coordinatorThreadId
                  }
                  suspended={!isVisible}
                  disableAndroidBackHandler
                />
              )}
            </ThreadPreviewRoute>
          </View>
        </InspectorContentScope>
      </SafeAreaInsetsContext>
    </HeaderHeightContext>
  );

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={projectName}
        subtitle={gt`Project Hub`}
        onBackToList={goBack}
        actions={appBarActions.length > 0 ? appBarActions : undefined}
        hideBottomBorder
      />

      <View className="flex-1" style={{ paddingTop: barOverlap }}>
        {projectHubUnsupported ? (
          <ProjectHubUnsupportedState />
        ) : live.error ? (
          <View className="flex-1 items-center justify-center px-6">
            <EmptyState
              title={gt`Could not load Project Hub`}
              detail={live.error}
              actionLabel={gt`Retry`}
              onAction={live.refresh}
            />
          </View>
        ) : !snapshot ? (
          <LoadingScreen
            message={gt`Loading Project Hub…`}
            messagePlacement="above-spinner"
            embedded
          />
        ) : isEnabled ? (
          <ProjectHubWorkspace
            key={`${environmentId}:${projectId}`}
            environmentId={environmentId}
            projectId={projectId}
            project={project}
            snapshot={snapshot}
            workerThreads={workerThreads}
            activeWorkerCount={activeWorkerCount}
            deepLink={{
              tab: props.route.params.tab,
              channelId: props.route.params.channelId,
              postId: props.route.params.postId,
              taskId: props.route.params.taskId,
              artifactId: props.route.params.artifactId,
              linkEventId: props.route.params.linkEventId,
            }}
            hubSettingsOpen={hubSettingsOpen}
            onHubSettingsOpenChange={setHubSettingsOpen}
            renderThreadPane={renderEmbeddedThread}
            onOpenFullscreenThread={handleOpenFullscreenThread}
            onOpenProjectSettings={project !== null ? handleOpenProjectSettings : undefined}
            onOpenCall={canOpenCall ? handleOpenCall : undefined}
          />
        ) : (
          <ProjectHubOnboarding
            environmentId={environmentId}
            projectId={projectId}
            project={project}
            projectName={projectName}
            initialGoal={snapshot.config?.goal ?? ""}
            hasExistingHub={snapshot.config !== null}
            handoffTombstone={snapshot.config?.handoffTombstone ?? null}
          />
        )}
      </View>
    </View>
  );
}
