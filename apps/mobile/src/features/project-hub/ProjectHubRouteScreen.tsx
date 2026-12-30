import { useAtomValue } from "@effect/atom-react";
import { HeaderHeightContext } from "@react-navigation/elements";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { supportsProjectHubVoice } from "@t3tools/client-runtime/project-hub-call";
import {
  countActiveHubThreadEntries,
  indexThreadShellsByScopedKey,
  joinProjectHubThreads,
  resolveProjectHubRemoteLaunchTargets,
  scopedHubThreadKey,
  type ProjectHubLaunchTarget,
  type ProjectHubThreadEntry,
} from "@t3tools/client-runtime/project-hub-threads";
import { peerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import {
  AuthAccessReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProjectHubRemoteThreadStatus } from "@t3tools/contracts/projectHub";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages, Var } from "gt-react-native";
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
import { formatHubTimestamp } from "../../components/projectHub/projectHubUtils";
import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction } from "../../components/ui/AppBar.types";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { SymbolView } from "../../components/ui/AppSymbol";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { uuidv4 } from "../../lib/uuid";
import {
  useEnvironmentServerConfig,
  useProject,
  useProjects,
  useThreadShells,
} from "../../state/entities";
import { peerLinkEnvironment, useLinkedEnvironments } from "../../state/peerLinks";
import { connectedEnvironmentIdsAtom, environmentIdentitiesAtom } from "../../state/presentation";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { liveShellEnvironmentIdsAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import {
  useAndroidWorkspaceBack,
  useWorkspaceBackNavigation,
} from "../layout/workspace/useAndroidWorkspaceNavigation";
import { openSettings } from "../settings/settings-navigation";
import { useSettingsEnvironmentFilter } from "../settings/settings-environment-filter";
import { LinkedThreadView } from "../threads/LinkedThreadSheet";
import { linkedThreadRouteParams } from "../threads/linkedThreadRoute";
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

function remoteStatusLabel(
  status: ProjectHubRemoteThreadStatus,
  gt: ReturnType<typeof useGT>,
): string {
  switch (status) {
    case "working":
      return gt`Working`;
    case "waiting":
      return gt`Waiting on you`;
    case "idle":
      return gt`Idle`;
    case "completed":
      return gt`Completed`;
    case "failed":
      return gt`Failed`;
    case "cancelled":
      return gt`Cancelled`;
    case "settled":
      return gt`Settled`;
  }
}

export function ProjectHubRouteScreen(props: ProjectHubRouteProps) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const navigation = useNavigation();
  const goBack = useWorkspaceBackNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  useAndroidWorkspaceBack();
  const barOverlap = useBarOverlap();
  const insets = useSafeAreaInsets();

  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const projectId = ProjectId.make(props.route.params.projectId);
  const project = useProject({ environmentId, projectId });
  const allProjects = useProjects();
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
  const canRegisterRemoteThread = useAtomValue(
    serverEnvironment.projectHubRegisterRemoteThread.permissionAtom(environmentId),
  );
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canReadPeerLinks = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const wakeCoordinator = useAtomCommand(serverEnvironment.projectHubWake, {
    reportFailure: false,
  });
  const [waking, setWaking] = useState(false);
  const [hubSettingsOpen, setHubSettingsOpen] = useState(false);
  const [reachabilityNowMs] = useState(() => Date.now());

  const allThreads = useThreadShells();
  const connectedEnvironmentIds = useAtomValue(connectedEnvironmentIdsAtom);
  const loadedShellEnvironmentIds = useAtomValue(liveShellEnvironmentIdsAtom);
  const environmentIdentities = useAtomValue(environmentIdentitiesAtom);
  const operableEnvironmentIds = useEnvironmentsWithScope(
    environmentIdentities,
    AuthOrchestrationOperateScope,
  );
  const connectedEnvironmentIdSet = new Set(connectedEnvironmentIds);
  const environmentLabelById = new Map(
    environmentIdentities.map((env) => [env.environmentId, env.label] as const),
  );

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

  const hasRemoteThreads =
    snapshot?.supportsRemoteThreads === true && (snapshot.remoteThreads?.length ?? 0) > 0;
  const connectedShellsByKey = hasRemoteThreads
    ? indexThreadShellsByScopedKey(allThreads)
    : undefined;
  const unconnectedRemoteEnvIds = hasRemoteThreads
    ? (snapshot?.remoteThreads ?? [])
        .filter(
          (record) =>
            record.remoteEnvironmentId !== environmentId &&
            !connectedEnvironmentIdSet.has(record.remoteEnvironmentId),
        )
        .map((record) => record.remoteEnvironmentId)
    : [];
  const hasUnconnectedRemoteThreads = unconnectedRemoteEnvIds.length > 0;

  const linkedEnvironmentNames = useLinkedEnvironments(
    hasUnconnectedRemoteThreads ? environmentId : null,
    unconnectedRemoteEnvIds,
  );
  const peerLinksQuery = useEnvironmentQuery(
    hasUnconnectedRemoteThreads && canReadPeerLinks
      ? peerLinkEnvironment.list({ environmentId, input: {} })
      : null,
  );
  const peerLinksList =
    hasUnconnectedRemoteThreads && Array.isArray(peerLinksQuery.data?.links)
      ? peerLinksQuery.data.links
      : null;
  const reachableLinkedEnvironmentIds = (() => {
    const reachable = new Set<EnvironmentId>();
    if (peerLinksList !== null) {
      const now = DateTime.makeUnsafe(reachabilityNowMs);
      for (const link of peerLinksList) {
        if (peerLinkHealth(link, now).kind === "reachable") {
          reachable.add(link.environmentId);
        }
      }
      return reachable;
    }
    for (const linkedEnvId of linkedEnvironmentNames.keys()) {
      reachable.add(linkedEnvId);
    }
    return reachable;
  })();

  const mergedEnvironmentLabels = new Map<EnvironmentId, string>(linkedEnvironmentNames);
  for (const [envId, label] of environmentLabelById) {
    mergedEnvironmentLabels.set(envId, label);
  }

  const hubThreadEntries = joinProjectHubThreads({
    hubEnvironmentId: environmentId,
    localShells: workerThreads,
    remoteThreads: snapshot?.remoteThreads,
    supportsRemoteThreads: snapshot?.supportsRemoteThreads,
    coordinatorThreadId,
    connectedEnvironmentIds: connectedEnvironmentIdSet,
    loadedShellEnvironmentIds,
    connectedShellsByKey,
    reachableLinkedEnvironmentIds,
    environmentLabels: mergedEnvironmentLabels,
  });
  const remoteEntryByKey = new Map<string, Extract<ProjectHubThreadEntry, { kind: "remote" }>>();
  for (const entry of hubThreadEntries) {
    if (entry.kind === "remote") {
      remoteEntryByKey.set(
        scopedHubThreadKey(entry.record.remoteEnvironmentId, entry.record.remoteThreadId),
        entry,
      );
    }
  }

  const activeWorkerCount = countActiveHubThreadEntries(hubThreadEntries);

  const remoteLaunchTargets =
    isEnabled && snapshot?.supportsRemoteThreads === true && canRegisterRemoteThread
      ? resolveProjectHubRemoteLaunchTargets({
          hubEnvironmentId: environmentId,
          hubProject: project,
          allProjects,
          connectedEnvironmentIds: connectedEnvironmentIdSet,
          environmentLabels: mergedEnvironmentLabels,
          canOperateEnvironment: (targetEnvId) => operableEnvironmentIds.has(targetEnvId),
        })
      : [];
  const localEnvironmentLabel = environmentLabelById.get(environmentId) ?? String(environmentId);

  const handleStartLocalThread = () => {
    selectDetail({
      name: "Thread",
      params: {
        draft: {
          requestId: uuidv4(),
          environmentId: String(environmentId),
          projectId: String(projectId),
          title: projectName,
        },
      },
    });
  };

  const handleStartRemoteThread = (target: ProjectHubLaunchTarget) => {
    selectDetail({
      name: "Thread",
      params: {
        draft: {
          requestId: uuidv4(),
          environmentId: String(target.environmentId),
          projectId: String(target.projectId),
          title: target.projectTitle,
          originHub: {
            environmentId: String(environmentId),
            projectId: String(projectId),
            remoteEnvironmentLabel: target.environmentLabel,
          },
        },
      },
    });
  };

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

  const handleOpenFullscreenThread = (ref: ScopedThreadRef) => {
    const key = scopedHubThreadKey(ref.environmentId, ref.threadId);
    const remoteEntry =
      ref.environmentId !== environmentId ? (remoteEntryByKey.get(key) ?? null) : null;
    if (
      remoteEntry &&
      (remoteEntry.reachability === "offline" || remoteEntry.reachability === "unavailable")
    ) {
      return;
    }
    if (remoteEntry && remoteEntry.reachability === "via-link") {
      navigation.dispatch(
        StackActions.push(
          "LinkedThread",
          linkedThreadRouteParams(
            { environmentId: ref.environmentId, threadId: ref.threadId },
            { viaEnvironmentId: environmentId, label: remoteEntry.environmentLabel },
            remoteEntry.record.title || null,
          ),
        ),
      );
      return;
    }
    navigation.navigate("ThreadInspectorFullscreen", {
      environmentId: String(ref.environmentId),
      threadId: String(ref.threadId),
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

  const renderEmbeddedThread = (ref: ScopedThreadRef, isVisible: boolean) => {
    const isRemote = ref.environmentId !== environmentId;
    const key = scopedHubThreadKey(ref.environmentId, ref.threadId);
    const remoteEntry = isRemote ? (remoteEntryByKey.get(key) ?? null) : null;

    if (isRemote && remoteEntry?.reachability === "via-link") {
      return (
        <HeaderHeightContext value={0}>
          <SafeAreaInsetsContext value={{ ...insets, top: 0 }}>
            <InspectorContentScope>
              <View className="flex-1 bg-screen">
                <LinkedThreadView
                  key={`${environmentId}:${ref.environmentId}:${ref.threadId}`}
                  target={{
                    viaEnvironmentId: environmentId,
                    environmentId: ref.environmentId,
                    threadId: ref.threadId,
                    label: remoteEntry.environmentLabel,
                    title: remoteEntry.record.title || null,
                  }}
                />
              </View>
            </InspectorContentScope>
          </SafeAreaInsetsContext>
        </HeaderHeightContext>
      );
    }

    if (isRemote && remoteEntry?.reachability === "unavailable") {
      return (
        <View
          testID="hub-unavailable-thread-card"
          className="flex-1 items-center justify-center bg-screen px-6"
        >
          <Text textRole="footnote" className="text-center text-foreground-muted">
            {gt`This thread is no longer available.`}
          </Text>
        </View>
      );
    }

    if (isRemote && remoteEntry?.reachability === "offline") {
      const lastStatus = remoteStatusLabel(remoteEntry.record.lastStatus, gt);
      const updatedLabel = formatHubTimestamp(remoteEntry.record.updatedAt, resolveMessage);
      return (
        <View
          testID="hub-offline-thread-card"
          className="flex-1 items-center justify-center bg-screen px-6"
        >
          <View className="w-full max-w-[360px] items-center gap-3 rounded-2xl border border-border-subtle bg-card p-5">
            <View className="size-10 items-center justify-center rounded-full bg-subtle">
              <SymbolView
                name="wifi.slash"
                size={18}
                tintColorClassName="accent-foreground-muted"
              />
            </View>
            <Text textRole="headline" className="text-center font-t3-semibold text-foreground">
              <T>
                <Var>{remoteEntry.environmentLabel}</Var> is offline
              </T>
            </Text>
            <Text textRole="footnote" className="text-center text-foreground-muted">
              <T>
                This thread runs on <Var>{remoteEntry.environmentLabel}</Var>. Bring it online or
                connect to it to inspect and interact with the live conversation.
              </T>
            </Text>
            <View className="flex-row flex-wrap items-center justify-center gap-2">
              <View className="rounded-full bg-subtle px-2.5 py-1">
                <Text textRole="micro" className="font-t3-medium text-foreground-muted">
                  <T>
                    Last status: <Var>{lastStatus}</Var>
                  </T>
                </Text>
              </View>
              {updatedLabel ? (
                <Text textRole="micro" className="text-foreground-muted">
                  <T>
                    Updated <Var>{updatedLabel}</Var>
                  </T>
                </Text>
              ) : null}
            </View>
            {remoteEntry.record.lastError ? (
              <Text textRole="caption" className="text-center text-foreground-muted">
                {remoteEntry.record.lastError}
              </Text>
            ) : null}
            <View className="flex-row flex-wrap items-center justify-center gap-2 pt-1">
              {canReadPeerLinks ? (
                <Button
                  size="compact"
                  tone="secondary"
                  label={gt`Retry`}
                  onPress={peerLinksQuery.refresh}
                />
              ) : null}
              <Button
                size="compact"
                tone="text"
                label={gt`Open Environments`}
                onPress={() => openSettings(navigation, "SettingsEnvironments")}
              />
            </View>
          </View>
        </View>
      );
    }

    return (
      <HeaderHeightContext value={0}>
        <SafeAreaInsetsContext value={{ ...insets, top: 0 }}>
          <InspectorContentScope>
            <View className="flex-1 bg-screen">
              <ThreadPreviewRoute
                environmentId={String(ref.environmentId)}
                threadId={String(ref.threadId)}
              >
                {(route) => (
                  <ThreadRouteScreen
                    route={route}
                    embeddedInSplitPane
                    isCoordinatorThread={
                      ref.environmentId === environmentId &&
                      coordinatorThreadId !== null &&
                      ref.threadId === coordinatorThreadId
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
  };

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
            threadEntries={hubThreadEntries}
            activeWorkerCount={activeWorkerCount}
            localEnvironmentLabel={localEnvironmentLabel}
            remoteLaunchTargets={canOperate ? remoteLaunchTargets : []}
            onStartLocalThread={canOperate ? handleStartLocalThread : undefined}
            onStartRemoteThread={canOperate ? handleStartRemoteThread : undefined}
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
