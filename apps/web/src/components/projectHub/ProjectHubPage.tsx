import { HubBrowserLayout, HubBrowserButton } from "./HubBrowser";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  groupIconFallbacks,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  acknowledgeProjectHubVisit,
  dismissProjectHubCatchUpBrief,
  getProjectHubCatchUpState,
  markProjectHubCatchUpBriefAutoFocused,
  subscribeProjectHubCatchUp,
} from "@t3tools/client-runtime/project-hub-catch-up";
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
import { AuthAccessReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as DateTime from "effect/DateTime";
import type {
  ProjectBoardTaskDisplayStatus,
  ProjectHubHandoffTombstone,
  ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import { Link, useLocation, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowLeftIcon,
  BookOpenIcon,
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  InfoIcon,
  KanbanIcon,
  LayersIcon,
  Maximize2Icon,
  OrbitIcon,
  PlusIcon,
  ServerIcon,
  SettingsIcon,
  TriangleAlertIcon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import { useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { isElectron } from "~/env";
import { useClientSettings } from "~/hooks/useSettings";
import { formatFullTimestamp } from "~/timestampFormat";
import { cn } from "~/lib/utils";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import {
  getSidebarProjectSettingsKey,
  resolveProjectHubEnvironmentOptions,
  type ProjectHubEnvironmentOption,
} from "../../sidebarProjectGrouping";
import { resolveProjectHubOutboxCounts } from "@t3tools/client-runtime/project-hub-outbox-questions";
import {
  useProject,
  useProjects,
  useQuietThreadShell,
  useServerConfigs,
  useThreadShells,
  useThreadShellsForProjectRefs,
} from "../../state/entities";
import type { Project } from "../../types";
import { useConnectedEnvironmentIds, useEnvironmentIdentities } from "../../state/environments";
import { peerLinkEnvironment, useLinkedEnvironments } from "../../state/peerLinks";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { liveShellEnvironmentIdsAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { ResizablePane, useSplitFits } from "../ResizablePane";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuTrigger,
} from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { SidebarInset } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { resolveAllowedProjectThreadRef } from "./artifactStudioBridge";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "../../workspaceTitlebar";
import { ProjectHubIdentityPopover } from "./ProjectHubIdentityPopover";
import { ProjectHubArtifactsTab, type ActiveArtifactContext } from "./ProjectHubArtifactsTab";
import {
  ExpandedArtifactThreadPicker,
  resolveSelectableExpandedWorkerThreads,
} from "./ExpandedArtifactThreadPicker";
import { ProjectHubAutomationTab } from "./ProjectHubAutomationTab";
import { ProjectHubBoardTab } from "./ProjectHubBoardTab";
import { CoordinatorOutboxQuestions } from "./OutboxQuestion";
import { ProjectHubEmbeddedThread } from "./ProjectHubEmbeddedThread";
import { CoordinatorThreadViewToggle } from "./CoordinatorThreadViewToggle";
import { CoordinatorTalkButton } from "./voice/CoordinatorCall";
import { useCoordinatorThreadViewMode } from "../../hooks/useCoordinatorThreadViewMode";
import { ProjectHubMemoryTab } from "./ProjectHubMemoryTab";
import { ProjectHubOverviewTab } from "./ProjectHubOverviewTab";
import { ProjectHubSettingsSheet } from "./ProjectHubSettingsSheet";
import { ProjectHubThreadsTab } from "./ProjectHubThreadsTab";
import {
  isCircuitBreakerActivelyTripped,
  resolveInboxStatusCounts,
} from "./projectHubAutomationLogic";
import {
  PROJECT_HUB_TABS,
  projectHubSummariesAcrossAtom,
  projectHubSummaryKey,
  projectHubTabFocusRequestAtom,
  type ProjectHubArtifactCollectionFilter,
  type ProjectHubTab,
  type ProjectHubTabFocusRequest,
} from "./projectHubUtils";

const WORKSPACE_MIN_WIDTH = 420;
const WORKSPACE_MAX_WIDTH = 1600;
const COORDINATOR_MIN_WIDTH = 360;
const COORDINATOR_EXPANDED_MAX_WIDTH = 720;

function ProjectHubOnboarding({
  environmentId,
  projectId,
  project,
  fallbackProjects,
  projectName,
  initialGoal,
  hasExistingHub,
  handoffTombstone,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly project?: Project | null | undefined;
  readonly fallbackProjects?: ReadonlyArray<ProjectFaviconProject> | undefined;
  readonly projectName: string;
  readonly initialGoal: string;
  readonly hasExistingHub: boolean;
  readonly handoffTombstone: ProjectHubHandoffTombstone | null;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [goal, setGoal] = useState(initialGoal);
  const [enabling, setEnabling] = useState(false);
  const canEnable = useAtomValue(serverEnvironment.projectHubEnable.permissionAtom(environmentId));
  const enableHub = useAtomCommand(serverEnvironment.projectHubEnable);
  const movedAt =
    handoffTombstone === null ? "" : formatFullTimestamp(handoffTombstone.movedAt, timestampFormat);

  const handleEnable = async () => {
    if (!canEnable || enabling) return;
    if (handoffTombstone !== null) {
      const confirmed = await requestConfirmDialog(
        gt`Re-enable Project Hub on this environment?\nThis Hub moved to ${{ destination: handoffTombstone.movedTo }} on ${{ movedAt }}. If the Hub on ${{ destination: handoffTombstone.movedTo }} is still enabled, both will coordinate the same project. Disable it there first.`,
        { variant: "destructive" },
      );
      if (confirmed !== true) return;
    }
    setEnabling(true);
    const result = await enableHub({
      environmentId,
      input: {
        projectId,
        goal: goal.trim(),
        createCoordinatorThread: true,
        ...(handoffTombstone === null ? {} : { confirmMovedTo: handoffTombstone.movedTo }),
      },
    });
    setEnabling(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Project Hub enabled for ${{ project: projectName }}`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to enable Project Hub`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const pillars = [
    {
      key: "coordinator",
      icon: BotIcon,
      title: gt`Always-on Coordinator`,
      description: gt`A dedicated project coordinator thread wakes on task completions, mentions, and scheduled follow-ups.`,
    },
    {
      key: "memory",
      icon: BookOpenIcon,
      title: gt`Shared Memory`,
      description: gt`Versioned Markdown knowledge (INSTRUCTIONS.md, MEMORY.md, decisions, topics) accessible to every agent.`,
    },
    {
      key: "artifacts",
      icon: LayersIcon,
      title: gt`Artifacts Library`,
      description: gt`Publish versioned Markdown specs, interactive HTML previews, JSON outputs, and code references.`,
    },
    {
      key: "board",
      icon: KanbanIcon,
      title: gt`Coordination Board`,
      description: gt`Dependency-aware tasks, worker leases, and channel discussions with @coordinator mentions.`,
    },
  ];

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-6 sm:py-10">
        {handoffTombstone !== null ? (
          <Alert variant="warning">
            <TriangleAlertIcon />
            <AlertTitle>
              <T>
                This Project Hub moved to <Var>{handoffTombstone.movedTo}</Var>
              </T>
            </AlertTitle>
            <AlertDescription>
              <T>
                It was handed off on <Var>{movedAt}</Var> and is disabled here so only one server
                coordinates this project. Re-enable it here only if the Hub on{" "}
                <Var>{handoffTombstone.movedTo}</Var> is disabled or gone.
              </T>
            </AlertDescription>
          </Alert>
        ) : hasExistingHub ? (
          <Alert variant="info">
            <InfoIcon />
            <AlertTitle>
              <T>Project Hub is turned off</T>
            </AlertTitle>
            <AlertDescription>
              <T>
                Coordinator wakes and scheduled timers are paused. Your Memory, Board, Artifacts,
                and settings are preserved and will be restored when you enable the Hub again.
              </T>
            </AlertDescription>
          </Alert>
        ) : null}
        <div className="flex flex-col gap-5 rounded-xl border border-border bg-card p-6">
          <div className="flex items-start gap-3">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-foreground">
              {project ? (
                <ProjectFavicon
                  project={project}
                  {...(fallbackProjects ? { fallbackProjects } : {})}
                  monogramTitle={projectName}
                  className="size-6"
                />
              ) : (
                <OrbitIcon className="size-5" />
              )}
            </div>
            <div className="flex flex-col gap-1">
              <h2 className="text-base font-semibold text-foreground">
                <T>
                  Enable T3 Project Hub for <Var>{projectName}</Var>
                </T>
              </h2>
              <p className="text-sm text-muted-foreground">
                <T>
                  Coordinate long-running multi-agent work with shared memory, durable task boards,
                  versioned artifacts, and an always-on project coordinator.
                </T>
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {pillars.map((pillar) => {
              const Icon = pillar.icon;
              return (
                <div
                  key={pillar.key}
                  className="flex flex-col gap-1.5 rounded-lg border border-border/70 bg-background p-3.5"
                >
                  <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                    <Icon className="size-4 text-muted-foreground" />
                    {pillar.title}
                  </div>
                  <p className="text-xs text-muted-foreground">{pillar.description}</p>
                </div>
              );
            })}
          </div>

          <div className="flex flex-col gap-2">
            <label
              htmlFor="project-hub-initial-goal"
              className="text-xs font-medium text-foreground"
            >
              <T>Project Goal (optional)</T>
            </label>
            <Textarea
              id="project-hub-initial-goal"
              rows={3}
              value={goal}
              onChange={(event) => setGoal(event.target.value)}
              placeholder={gt`What is the primary goal for this project? You can update this anytime.`}
            />
          </div>

          <div className="flex justify-end">
            <Button disabled={!canEnable || enabling} onClick={() => void handleEnable()}>
              <OrbitIcon />
              {enabling ? (
                <T>Enabling Project Hub...</T>
              ) : handoffTombstone !== null ? (
                <T>Re-enable Project Hub here</T>
              ) : (
                <T>Enable Project Hub</T>
              )}
            </Button>
          </div>
        </div>
      </div>
    </ScrollArea>
  );
}

function InspectedWorkerHeader({
  hubEnvironmentId,
  threadRef,
  remoteEntry,
  onClose,
}: {
  readonly hubEnvironmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly remoteEntry: Extract<ProjectHubThreadEntry, { kind: "remote" }> | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const shell = useQuietThreadShell(threadRef);
  const isRemote = threadRef.environmentId !== hubEnvironmentId;
  const title = shell?.title ?? (remoteEntry?.record.title || gt`Thread`);
  const isOfflineRemote = isRemote && remoteEntry?.reachability === "offline";

  return (
    <div className="flex h-(--workspace-topbar-height) shrink-0 items-center justify-between gap-2 border-b px-3">
      <div className="flex min-w-0 items-center gap-1.5">
        <Button
          size="xs"
          variant="ghost"
          onClick={onClose}
          aria-label={gt`Back to project threads`}
        >
          <ArrowLeftIcon />
          <T>Threads</T>
        </Button>
        <span className="text-xs text-muted-foreground">/</span>
        <span className="truncate text-xs font-medium text-foreground">{title}</span>
        {isRemote && remoteEntry ? (
          <Badge variant={isOfflineRemote ? "warning" : "outline"} size="sm">
            {isOfflineRemote
              ? gt`${{ machine: remoteEntry.environmentLabel }} · Offline`
              : remoteEntry.environmentLabel}
          </Badge>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {!isRemote ? <HubBrowserButton threadId={threadRef.threadId} /> : null}
        {(
          isRemote ? remoteEntry?.reachability === "connected" && shell !== null : shell !== null
        ) ? (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Open thread full screen`}
            render={
              <Link
                to="/$environmentId/$threadId"
                params={{ environmentId: threadRef.environmentId, threadId: threadRef.threadId }}
              />
            }
          >
            <Maximize2Icon className="size-3.5" />
          </Button>
        ) : null}
        <Button
          size="icon-xs"
          variant="ghost"
          onClick={onClose}
          aria-label={gt`Close thread preview`}
        >
          <XIcon className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}

function ProjectHubEnvironmentSwitcher({
  currentEnvironmentId,
  currentProjectId,
  options,
  onSelect,
}: {
  readonly currentEnvironmentId: EnvironmentId;
  readonly currentProjectId: ProjectId;
  readonly options: ReadonlyArray<ProjectHubEnvironmentOption>;
  readonly onSelect: (option: ProjectHubEnvironmentOption) => void;
}) {
  const gt = useGT();
  if (options.length <= 1) return null;
  const activeOption =
    options.find(
      (option) =>
        option.environmentId === currentEnvironmentId && option.projectId === currentProjectId,
    ) ??
    options.find((option) => option.environmentId === currentEnvironmentId) ??
    options[0]!;

  const activeLabel = activeOption.environmentLabel;
  const shortLabel =
    activeLabel === activeOption.environmentId ||
    /^ip-(?:\d{1,3}-){3}\d{1,3}(?:\..*)?$/i.test(activeLabel)
      ? gt`Environment`
      : activeLabel;
  return (
    <Menu>
      <MenuTrigger
        title={activeLabel}
        aria-label={gt`Switch Project Hub environment (${{ environment: activeLabel }})`}
        render={<Button size="sm" variant="outline" />}
      >
        <ServerIcon aria-hidden="true" />
        <span className="max-w-28 truncate @max-[42rem]/hub:hidden @max-[34rem]/hub-top:hidden">
          {shortLabel}
        </span>
        <ChevronDownIcon aria-hidden="true" />
      </MenuTrigger>
      <MenuPopup align="start">
        {options.map((option) => {
          const isCurrent =
            option.environmentId === currentEnvironmentId && option.projectId === currentProjectId;
          return (
            <MenuItem
              key={`${option.environmentId}:${option.projectId}`}
              onClick={() => {
                if (!isCurrent) onSelect(option);
              }}
            >
              <CheckIcon aria-hidden="true" className={isCurrent ? "opacity-100" : "opacity-0"} />
              <MenuItemLabel>{option.environmentLabel}</MenuItemLabel>
              <span className="ms-auto flex shrink-0 items-center ps-2">
                {option.hubEnabled ? (
                  <Badge variant="success" size="sm">
                    <T context="Project Hub environment status">Enabled</T>
                  </Badge>
                ) : (
                  <Badge variant="outline" size="sm">
                    <T context="Project Hub environment status">Not enabled</T>
                  </Badge>
                )}
              </span>
            </MenuItem>
          );
        })}
      </MenuPopup>
    </Menu>
  );
}

export function ProjectHubSplitWorkspace({
  environmentId,
  projectId,
  project,
  fallbackProjects,
  projectSettingsKey,
  projectSettingsCheckoutKey,
  projectName,
  workspaceRoot,
  snapshot,
  requestedTab,
  requestedArtifact,
  navigationKey,
  focusRequest,
  environmentOptions,
  onSelectEnvironment,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly project?: Project | null | undefined;
  readonly fallbackProjects?: ReadonlyArray<ProjectFaviconProject> | undefined;
  readonly projectSettingsKey?: string | null | undefined;
  readonly projectSettingsCheckoutKey?: string | null | undefined;
  readonly projectName: string;
  readonly workspaceRoot: string | undefined;
  readonly snapshot: ProjectHubSnapshot;
  readonly requestedTab?: ProjectHubTab | undefined;
  readonly requestedArtifact?: string | undefined;
  readonly navigationKey: string;
  readonly focusRequest: ProjectHubTabFocusRequest | null;
  readonly environmentOptions: ReadonlyArray<ProjectHubEnvironmentOption>;
  readonly onSelectEnvironment: (option: ProjectHubEnvironmentOption) => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const navigate = useNavigate({ from: "/project-hub/$environmentId/$projectId" });
  const handleNewThread = useNewThreadHandler();
  const wakeCoordinator = useAtomCommand(serverEnvironment.projectHubWake, {
    reportFailure: false,
  });
  const enableHub = useAtomCommand(serverEnvironment.projectHubEnable, {
    reportFailure: false,
  });
  const acknowledgeVisit = useAtomCommand(serverEnvironment.projectHubAcknowledgeVisit, {
    reportFailure: false,
  });
  const canAcknowledgeVisit = useAtomValue(
    serverEnvironment.projectHubAcknowledgeVisit.permissionAtom(environmentId),
  );
  const hasRegisterRemoteThreadPermission = useAtomValue(
    serverEnvironment.projectHubRegisterRemoteThread.permissionAtom(environmentId),
  );
  const canRegisterRemoteThread =
    snapshot.supportsRemoteThreads === true && hasRegisterRemoteThreadPermission;
  const canReadPeerLinks = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const visitKey = `${environmentId}:${projectId}`;
  const catchUpState = useSyncExternalStore(
    (listener) => subscribeProjectHubCatchUp(visitKey, listener),
    () => getProjectHubCatchUpState(visitKey),
    () => getProjectHubCatchUpState(visitKey),
  );
  const catchUpBrief = catchUpState.brief;
  const acknowledgedVisitKeyRef = useRef<string | null>(null);

  const outboxCounts = resolveProjectHubOutboxCounts(snapshot);
  const unreadOutboxCount = outboxCounts.unread;
  const urgentUnreadCount = outboxCounts.urgentUnread;

  const resolvedTab = requestedTab ?? (requestedArtifact !== undefined ? "artifacts" : "inbox");
  const tabNavigationKey = `${requestedTab ?? ""}:${requestedArtifact ?? ""}:${navigationKey}`;
  const [syncedTabNavigationKey, setSyncedTabNavigationKey] = useState<string>(tabNavigationKey);
  const nextFocusSeq = focusRequest?.seq ?? 0;
  const [syncedFocusSeq, setSyncedFocusSeq] = useState<number>(nextFocusSeq);
  const [activeTab, setActiveTab] = useState<ProjectHubTab>(focusRequest?.tab ?? resolvedTab);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const { fits: splitFits, observeRow: observeSplitRow } = useSplitFits(
    WORKSPACE_MIN_WIDTH + COORDINATOR_MIN_WIDTH,
  );
  const [mobilePane, setMobilePane] = useState<"coordinator" | "workspace">(
    focusRequest !== null ||
      requestedTab !== undefined ||
      requestedArtifact !== undefined ||
      unreadOutboxCount > 0
      ? "workspace"
      : "coordinator",
  );
  const [inspectedThread, setInspectedThread] = useState<ScopedThreadRef | null>(null);
  const [artifactExpanded, setArtifactExpanded] = useState(false);
  const [showExpandedCoordinator, setShowExpandedCoordinator] = useState(true);
  const [expandedChatThreadId, setExpandedChatThreadId] = useState<ThreadId | null>(null);
  const [activeArtifactContext, setActiveArtifactContext] = useState<ActiveArtifactContext | null>(
    null,
  );
  const [requestedArtifactCollection, setRequestedArtifactCollection] = useState<
    ProjectHubArtifactCollectionFilter | undefined
  >(focusRequest?.artifactCollection);
  const [requestedArtifactCollectionNonce, setRequestedArtifactCollectionNonce] = useState(
    focusRequest?.artifactCollection !== undefined ? 1 : 0,
  );
  const [pendingOpenShare, setPendingOpenShare] = useState(focusRequest?.openSharePopover === true);
  const [pendingOpenNewCanvas, setPendingOpenNewCanvas] = useState(
    focusRequest?.openNewCanvasDialog === true,
  );
  const [requestedArtifactId, setRequestedArtifactId] = useState<string | null>(
    requestedArtifact ?? null,
  );
  const [requestedArtifactNonce, setRequestedArtifactNonce] = useState(
    requestedArtifact !== undefined ? 1 : 0,
  );
  const [requestedBoardStatusFilter, setRequestedBoardStatusFilter] = useState<{
    readonly status: "all" | ProjectBoardTaskDisplayStatus;
    readonly taskId?: string | undefined;
    readonly nonce: number;
  } | null>(null);
  const boardStatusFilterNonceRef = useRef(0);
  if (syncedTabNavigationKey !== tabNavigationKey) {
    setSyncedTabNavigationKey(tabNavigationKey);
    setActiveTab(resolvedTab);
    setInspectedThread(null);
    setArtifactExpanded(false);
    setExpandedChatThreadId(null);
    if (requestedArtifact !== undefined) {
      setRequestedArtifactId(requestedArtifact);
      setRequestedArtifactNonce((prev) => prev + 1);
      setActiveArtifactContext(null);
    }
    if (resolvedTab !== "board") {
      setRequestedBoardStatusFilter(null);
    }
    if (requestedTab !== undefined || requestedArtifact !== undefined) {
      setMobilePane("workspace");
    }
  }
  if (focusRequest !== null && syncedFocusSeq !== nextFocusSeq) {
    setSyncedFocusSeq(nextFocusSeq);
    setActiveTab(focusRequest.tab);
    setInspectedThread(null);
    setArtifactExpanded(false);
    setExpandedChatThreadId(null);
    setRequestedBoardStatusFilter(null);
    setMobilePane("workspace");
    if (focusRequest.artifactCollection !== undefined) {
      setRequestedArtifactCollection(focusRequest.artifactCollection);
      setRequestedArtifactCollectionNonce((prev) => prev + 1);
    }
    if (focusRequest.openSharePopover === true) {
      setPendingOpenShare(true);
    }
    if (focusRequest.openNewCanvasDialog === true) {
      setPendingOpenNewCanvas(true);
    }
  }
  const [waking, setWaking] = useState(false);
  const [creatingCoordinator, setCreatingCoordinator] = useState(false);
  const [coordinatorViewMode, setCoordinatorViewMode] = useCoordinatorThreadViewMode();

  const [autoFocusedBriefAt, setAutoFocusedBriefAt] = useState<string | null>(
    () => catchUpState.autoFocusedGeneratedAt,
  );
  if (catchUpBrief !== null && autoFocusedBriefAt !== catchUpBrief.generatedAt) {
    setAutoFocusedBriefAt(catchUpBrief.generatedAt);
    if (requestedTab === undefined && focusRequest === null) {
      setActiveTab("inbox");
      setInspectedThread(null);
      setRequestedBoardStatusFilter(null);
      setMobilePane("workspace");
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- acknowledges Project Hub visit once per project session into shared client store so Strict Mode / tab changes never drop the brief
  useEffect(() => {
    if (!canAcknowledgeVisit || snapshot.config?.enabled !== true) return;
    if (acknowledgedVisitKeyRef.current === visitKey) return;
    acknowledgedVisitKeyRef.current = visitKey;
    void acknowledgeProjectHubVisit(visitKey, async () => {
      const result = await acknowledgeVisit({
        environmentId,
        input: { projectId },
      });
      if (result._tag !== "Success") {
        if (acknowledgedVisitKeyRef.current === visitKey) {
          acknowledgedVisitKeyRef.current = null;
        }
        return { ok: false };
      }
      return { ok: true, brief: result.value.brief };
    });
  }, [
    acknowledgeVisit,
    canAcknowledgeVisit,
    environmentId,
    projectId,
    snapshot.config?.enabled,
    visitKey,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- marks the Catch-Up Brief as auto-focused in the shared client store so remounts do not hijack tab navigation
  useEffect(() => {
    if (catchUpBrief === null) return;
    if (catchUpState.autoFocusedGeneratedAt === catchUpBrief.generatedAt) return;
    markProjectHubCatchUpBriefAutoFocused(visitKey, catchUpBrief.generatedAt);
  }, [catchUpBrief, catchUpState.autoFocusedGeneratedAt, visitKey]);

  const handleDismissCatchUpBrief = () => {
    void dismissProjectHubCatchUpBrief(
      visitKey,
      canAcknowledgeVisit
        ? async () => {
            const result = await acknowledgeVisit({
              environmentId,
              input: { projectId, dismissBrief: true },
            });
            return { ok: result._tag === "Success" };
          }
        : undefined,
    );
  };

  const coordinatorThreadId = snapshot.config?.coordinatorThreadId ?? null;
  const projectThreads = useThreadShellsForProjectRefs([scopeProjectRef(environmentId, projectId)]);
  const allProjects = useProjects();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const connectedEnvironmentIdSet = new Set(connectedEnvironmentIds);
  const loadedShellEnvironmentIds = useAtomValue(liveShellEnvironmentIdsAtom);
  const environmentIdentities = useEnvironmentIdentities();
  const operableEnvironmentIds = useEnvironmentsWithScope(
    environmentIdentities,
    AuthOrchestrationOperateScope,
  );
  const environmentLabelById = new Map(
    environmentIdentities.map((env) => [env.environmentId, env.label] as const),
  );
  const hasRemoteThreads =
    snapshot.supportsRemoteThreads === true && (snapshot.remoteThreads?.length ?? 0) > 0;
  const allThreadShells = useThreadShells(hasRemoteThreads);
  const connectedShellsByKey = hasRemoteThreads
    ? indexThreadShellsByScopedKey(allThreadShells)
    : undefined;
  const hasUnconnectedRemoteThreads =
    hasRemoteThreads &&
    (snapshot.remoteThreads ?? []).some(
      (record) =>
        record.remoteEnvironmentId !== environmentId &&
        !connectedEnvironmentIdSet.has(record.remoteEnvironmentId),
    );
  const linkedEnvironmentNames = useLinkedEnvironments(
    hasUnconnectedRemoteThreads ? environmentId : null,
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
  const nowMinute = useNowMinute();
  const reachableLinkedEnvironmentIds = (() => {
    const reachable = new Set<EnvironmentId>();
    if (peerLinksList !== null) {
      const now = DateTime.makeUnsafe(nowMinute);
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
    localShells: projectThreads,
    remoteThreads: snapshot.remoteThreads,
    supportsRemoteThreads: snapshot.supportsRemoteThreads,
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
  const activeWorkerThreadCount = countActiveHubThreadEntries(hubThreadEntries);
  const remoteLaunchTargets = canRegisterRemoteThread
    ? resolveProjectHubRemoteLaunchTargets({
        hubEnvironmentId: environmentId,
        hubProject: project,
        allProjects,
        connectedEnvironmentIds: connectedEnvironmentIdSet,
        environmentLabels: mergedEnvironmentLabels,
        canOperateEnvironment: (targetEnvId) => operableEnvironmentIds.has(targetEnvId),
      })
    : [];
  const localEnvironmentLabel = environmentLabelById.get(environmentId) ?? environmentId;

  const readyTaskCount = snapshot.tasks.filter((task) => task.status === "ready").length;
  const showCoordinatorOutbox = !(splitFits && activeTab === "inbox");
  const staleHabitCount = (snapshot.provisionalHabits ?? []).filter(
    (habit) => habit.status === "stale",
  ).length;
  const pendingInboxCount = resolveInboxStatusCounts(snapshot).pending;
  const circuitBreakerTripped = isCircuitBreakerActivelyTripped(snapshot.circuitBreaker);

  const handleWake = async () => {
    setWaking(true);
    const result = await wakeCoordinator({
      environmentId,
      input: {
        projectId,
        reason: "Manual wake from Project Hub split view",
      },
    });
    setWaking(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Coordinator wake queued`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to wake coordinator`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleCreateCoordinator = async () => {
    setCreatingCoordinator(true);
    const result = await enableHub({
      environmentId,
      input: {
        projectId,
        createCoordinatorThread: true,
      },
    });
    setCreatingCoordinator(false);
    if (result._tag !== "Success") {
      toastManager.add({
        type: "error",
        title: gt`Failed to create coordinator thread`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const selectTab = (nextTab: ProjectHubTab) => {
    setActiveTab(nextTab);
    setRequestedBoardStatusFilter(null);
    if (nextTab !== "artifacts") {
      setArtifactExpanded(false);
      setExpandedChatThreadId(null);
    }
    void navigate({
      search: (previous) => ({
        ...previous,
        tab: nextTab,
        ...(nextTab !== "artifacts" ? { artifact: undefined } : {}),
      }),
      replace: true,
    });
  };

  const handleNavigateTab = (
    nextTab: ProjectHubTab,
    options?: {
      readonly boardStatus?: "all" | ProjectBoardTaskDisplayStatus | undefined;
      readonly boardTaskId?: string | undefined;
    },
  ) => {
    selectTab(nextTab);
    if (
      nextTab === "board" &&
      (options?.boardStatus !== undefined || options?.boardTaskId !== undefined)
    ) {
      boardStatusFilterNonceRef.current += 1;
      setRequestedBoardStatusFilter({
        status: options.boardStatus ?? "all",
        ...(options.boardTaskId !== undefined ? { taskId: options.boardTaskId } : {}),
        nonce: boardStatusFilterNonceRef.current,
      });
    }
    setMobilePane("workspace");
  };

  const handleOpenArtifact = (artifactId: string) => {
    setInspectedThread(null);
    setActiveArtifactContext(null);
    if (requestedTab === "artifacts" && requestedArtifact === artifactId) {
      setActiveTab("artifacts");
      setRequestedArtifactId(artifactId);
      setRequestedArtifactNonce((prev) => prev + 1);
      setRequestedBoardStatusFilter(null);
      setMobilePane("workspace");
      return;
    }
    void navigate({
      search: (previous) => ({ ...previous, tab: "artifacts", artifact: artifactId }),
      replace: true,
    });
  };

  const handleSelectThread = (ref: ScopedThreadRef) => {
    const allowedRef = resolveAllowedProjectThreadRef(snapshot, projectThreads, ref, {
      environmentId,
      projectId,
    });
    if (allowedRef === null) return;
    setArtifactExpanded(false);
    setExpandedChatThreadId(null);
    setInspectedThread(allowedRef);
    setMobilePane("workspace");
  };

  const handleCreateProjectThread = () => {
    void handleNewThread(scopeProjectRef(environmentId, projectId), { originHub: null });
  };

  const handleCreateRemoteProjectThread = (target: ProjectHubLaunchTarget) => {
    void handleNewThread(scopeProjectRef(target.environmentId, target.projectId), {
      environmentSelection: "manual",
      originHub: { environmentId, projectId },
    });
  };

  const isArtifactExpanded =
    artifactExpanded && activeTab === "artifacts" && inspectedThread === null;
  const inspectedRemoteEntry =
    inspectedThread !== null && inspectedThread.environmentId !== environmentId
      ? (remoteEntryByKey.get(
          scopedHubThreadKey(inspectedThread.environmentId, inspectedThread.threadId),
        ) ?? null)
      : null;
  const showTopBar = !splitFits && !isArtifactExpanded;
  const selectableExpandedWorkerThreadsById = resolveSelectableExpandedWorkerThreads(
    projectThreads,
    coordinatorThreadId,
  );
  const selectedExpandedWorkerThread =
    isArtifactExpanded && expandedChatThreadId !== null
      ? (selectableExpandedWorkerThreadsById.get(expandedChatThreadId) ?? null)
      : null;
  const isShowingExpandedWorkerThread = selectedExpandedWorkerThread !== null;
  const activeChatThreadId = selectedExpandedWorkerThread?.id ?? coordinatorThreadId;

  const defaultActiveArtifact =
    [...snapshot.artifacts]
      .filter((artifact) => artifact.archivedAt === null)
      .toSorted((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return b.updatedAt.localeCompare(a.updatedAt);
      })[0] ?? null;
  const activeArtifactId =
    activeArtifactContext?.artifactId ?? requestedArtifactId ?? defaultActiveArtifact?.id ?? null;
  const activeSnapshotArtifact =
    activeArtifactId === null
      ? null
      : (snapshot.artifacts.find((artifact) => artifact.id === activeArtifactId) ?? null);
  const matchesActiveArtifactContext =
    activeArtifactContext !== null && activeArtifactContext.artifactId === activeArtifactId;
  const activeArtifactAuthorThreadId =
    activeSnapshotArtifact !== null &&
    (!matchesActiveArtifactContext ||
      activeArtifactContext.version === null ||
      activeArtifactContext.version === activeSnapshotArtifact.currentVersion)
      ? (activeSnapshotArtifact.sourceThreadId ??
        (matchesActiveArtifactContext ? activeArtifactContext.authorThreadId : null))
      : matchesActiveArtifactContext
        ? activeArtifactContext.authorThreadId
        : null;

  const workspace = (
    <div
      ref={observeSplitRow}
      data-expanded-artifact-stage={isArtifactExpanded ? "true" : "false"}
      className={cn("flex min-h-0 min-w-0 flex-1", splitFits ? "flex-row" : "flex-col")}
    >
      <div
        className={cn(
          "@container/hub-top shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5",
          COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
          showTopBar ? "flex" : "hidden",
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {project ? (
            <ProjectHubIdentityPopover
              project={project}
              projectName={projectName}
              fallbackProjects={fallbackProjects}
              projectSettingsKey={projectSettingsKey ?? null}
            />
          ) : (
            <span className="flex min-w-0 items-center gap-1.5 truncate text-xs font-medium text-foreground">
              <OrbitIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{projectName}</span>
            </span>
          )}
          <ProjectHubEnvironmentSwitcher
            currentEnvironmentId={environmentId}
            currentProjectId={projectId}
            options={environmentOptions}
            onSelect={onSelectEnvironment}
          />
        </div>
        <ToggleGroup
          value={[mobilePane]}
          onValueChange={(next) => {
            const picked = next[0];
            if (picked === "coordinator" || picked === "workspace") {
              setMobilePane(picked);
            }
          }}
          aria-label={gt`Project Hub pane`}
        >
          <Toggle value="coordinator">
            <T>Coordinator</T>
          </Toggle>
          <Toggle value="workspace">
            <T>Workspace</T>
          </Toggle>
        </ToggleGroup>
      </div>

      <ResizablePane
        as="section"
        aria-label={isShowingExpandedWorkerThread ? gt`Project thread` : gt`Project Coordinator`}
        resizable={isArtifactExpanded && splitFits && showExpandedCoordinator}
        storageKey="t3code.projectHub.expandedCoordinatorWidth"
        edge="left"
        defaultWidth={COORDINATOR_EXPANDED_MAX_WIDTH}
        defaultWidthFraction={0.31}
        minWidth={COORDINATOR_MIN_WIDTH}
        maxWidth={COORDINATOR_EXPANDED_MAX_WIDTH}
        contentMinWidth={WORKSPACE_MIN_WIDTH}
        resizeLabel={gt`Resize Project Coordinator`}
        className={cn(
          "flex-col bg-background",
          isArtifactExpanded
            ? splitFits && showExpandedCoordinator
              ? "order-2 flex border-s"
              : "hidden"
            : splitFits || mobilePane === "coordinator"
              ? "order-1 flex"
              : "hidden",
        )}
      >
        <WorkspacePageHeader electron={isElectron} className="@container/hub gap-1.5 border-b">
          <WorkspaceBreadcrumb ariaLabel={gt`Project Hub breadcrumb`} className="flex-1">
            {!showTopBar ? (
              <>
                {" "}
                <WorkspaceBreadcrumbItem className="shrink">
                  {project ? (
                    <ProjectHubIdentityPopover
                      project={project}
                      projectName={projectName}
                      fallbackProjects={fallbackProjects}
                      projectSettingsKey={projectSettingsKey ?? null}
                      projectSettingsCheckoutKey={projectSettingsCheckoutKey ?? null}
                    />
                  ) : (
                    <span className="flex min-w-0 items-center gap-1.5">
                      <OrbitIcon
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-muted-foreground"
                      />
                      <WorkspaceBreadcrumbText>{projectName}</WorkspaceBreadcrumbText>
                    </span>
                  )}
                </WorkspaceBreadcrumbItem>
                <WorkspaceBreadcrumbSeparator
                  className={isArtifactExpanded ? "" : "@max-[42rem]/hub:hidden"}
                />
              </>
            ) : null}
            <WorkspaceBreadcrumbItem
              current
              className={showTopBar || isArtifactExpanded ? "" : "@max-[42rem]/hub:sr-only"}
            >
              {isArtifactExpanded ? (
                <ExpandedArtifactThreadPicker
                  projectThreads={projectThreads}
                  coordinatorThreadId={coordinatorThreadId}
                  selectedWorkerThread={selectedExpandedWorkerThread}
                  artifactAuthorThreadId={activeArtifactAuthorThreadId}
                  onSelectThread={setExpandedChatThreadId}
                />
              ) : (
                <h1 className="flex items-center gap-1.5 truncate">
                  <OrbitIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <WorkspaceBreadcrumbText>
                    <T>Coordinator</T>
                  </WorkspaceBreadcrumbText>
                </h1>
              )}
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>

          <div className={splitFits ? "contents" : "hidden"}>
            <ProjectHubEnvironmentSwitcher
              currentEnvironmentId={environmentId}
              currentProjectId={projectId}
              options={environmentOptions}
              onSelect={onSelectEnvironment}
            />
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {!isShowingExpandedWorkerThread && coordinatorThreadId ? (
              <CoordinatorTalkButton
                environmentId={environmentId}
                projectId={projectId}
                coordinatorThreadId={coordinatorThreadId}
                projectName={projectName}
              />
            ) : null}
            {!isShowingExpandedWorkerThread && coordinatorThreadId ? (
              <CoordinatorThreadViewToggle
                mode={coordinatorViewMode}
                onChange={setCoordinatorViewMode}
              />
            ) : null}
            {!isShowingExpandedWorkerThread ? (
              <Button
                size="icon-sm"
                variant="ghost"
                disabled={waking}
                onClick={() => void handleWake()}
                aria-label={gt`Wake Coordinator`}
                title={gt`Wake Coordinator`}
              >
                <ZapIcon className="size-3.5" />
              </Button>
            ) : null}
            {activeChatThreadId ? (
              <HubBrowserButton
                threadId={activeChatThreadId}
                size="icon-sm"
                onOpen={() => setMobilePane("coordinator")}
              />
            ) : null}
            {activeChatThreadId ? (
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={
                  isShowingExpandedWorkerThread
                    ? gt`Open thread full screen`
                    : gt`Open Coordinator Thread`
                }
                title={
                  isShowingExpandedWorkerThread
                    ? gt`Open thread full screen`
                    : gt`Open Coordinator Thread`
                }
                render={
                  <Link
                    to="/$environmentId/$threadId"
                    params={{ environmentId, threadId: activeChatThreadId }}
                  />
                }
              >
                <Maximize2Icon className="size-3.5" />
              </Button>
            ) : null}
          </div>
        </WorkspacePageHeader>

        {isShowingExpandedWorkerThread && activeChatThreadId ? (
          <ProjectHubEmbeddedThread
            key={`${environmentId}:${activeChatThreadId}`}
            environmentId={environmentId}
            threadId={activeChatThreadId}
          />
        ) : coordinatorThreadId ? (
          <>
            {showCoordinatorOutbox ? (
              <CoordinatorOutboxQuestions
                environmentId={environmentId}
                outbox={snapshot.outbox}
                snapshot={snapshot}
                supportsCustomAnswer={snapshot.supportsOutboxCustomAnswer === true}
                supportsOptionlessReply={snapshot.supportsOutboxOptionlessReply === true}
              />
            ) : null}
            <ProjectHubEmbeddedThread
              key={`${environmentId}:${coordinatorThreadId}`}
              environmentId={environmentId}
              threadId={coordinatorThreadId}
              isCoordinatorThread
            />
          </>
        ) : (
          <div className="flex min-h-0 flex-1 items-center justify-center p-6">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <BotIcon />
                </EmptyMedia>
                <EmptyTitle>
                  <T>No coordinator thread yet</T>
                </EmptyTitle>
                <EmptyDescription>
                  <T>
                    Create a dedicated Coordinator thread to plan tasks, manage shared memory, and
                    receive automatic worker updates.
                  </T>
                </EmptyDescription>
              </EmptyHeader>
              <Button
                size="sm"
                disabled={creatingCoordinator}
                onClick={() => void handleCreateCoordinator()}
              >
                <BotIcon />
                {creatingCoordinator ? (
                  <T>Creating Coordinator...</T>
                ) : (
                  <T>Create Coordinator Thread</T>
                )}
              </Button>
            </Empty>
          </div>
        )}
      </ResizablePane>

      <ResizablePane
        as="aside"
        aria-label={gt`Project Workspace`}
        resizable={splitFits && !isArtifactExpanded}
        storageKey="t3code.projectHub.workspaceWidth"
        edge="left"
        defaultWidth={WORKSPACE_MAX_WIDTH}
        defaultWidthFraction={0.5}
        minWidth={WORKSPACE_MIN_WIDTH}
        maxWidth={WORKSPACE_MAX_WIDTH}
        contentMinWidth={COORDINATOR_MIN_WIDTH}
        resizeLabel={gt`Resize Project Workspace`}
        className={cn(
          "flex-col bg-background",
          isArtifactExpanded
            ? "order-1 flex"
            : splitFits
              ? "order-2 flex border-s"
              : mobilePane === "workspace"
                ? "flex"
                : "hidden",
        )}
      >
        {inspectedThread !== null ? (
          <>
            <InspectedWorkerHeader
              hubEnvironmentId={environmentId}
              threadRef={inspectedThread}
              remoteEntry={inspectedRemoteEntry}
              onClose={() => setInspectedThread(null)}
            />
            <ProjectHubEmbeddedThread
              key={`${inspectedThread.environmentId}:${inspectedThread.threadId}`}
              environmentId={inspectedThread.environmentId}
              threadId={inspectedThread.threadId}
              hubEnvironmentId={environmentId}
              remoteEntry={inspectedRemoteEntry}
              onRetryReachability={
                hasUnconnectedRemoteThreads && canReadPeerLinks ? peerLinksQuery.refresh : undefined
              }
            />
          </>
        ) : (
          <>
            {!isArtifactExpanded ? (
              <div className="flex h-(--workspace-topbar-height) shrink-0 items-center justify-between gap-2 border-b px-3">
                <div className="min-w-0 flex-1 overflow-x-auto">
                  <ToggleGroup
                    value={[activeTab]}
                    onValueChange={(next) => {
                      const picked = next[0];
                      if (picked !== undefined) selectTab(picked as ProjectHubTab);
                    }}
                    aria-label={gt`Project Hub sections`}
                  >
                    {PROJECT_HUB_TABS.map((tab) => (
                      <Toggle key={tab.value} value={tab.value}>
                        {resolveMessage(tab.label)}
                        {tab.value === "threads" && activeWorkerThreadCount > 0 ? (
                          <span className="text-xs font-normal text-muted-foreground tabular-nums">
                            {activeWorkerThreadCount}
                          </span>
                        ) : null}
                        {tab.value === "board" && readyTaskCount > 0 ? (
                          <span className="text-xs font-normal text-muted-foreground tabular-nums">
                            {readyTaskCount}
                          </span>
                        ) : null}
                        {tab.value === "memory" && staleHabitCount > 0 ? (
                          <Badge variant="warning" size="sm">
                            {staleHabitCount}
                          </Badge>
                        ) : null}
                        {tab.value === "automation" && circuitBreakerTripped ? (
                          <Badge variant="destructive" size="sm">
                            !
                          </Badge>
                        ) : tab.value === "automation" && pendingInboxCount > 0 ? (
                          <span className="text-xs font-normal text-muted-foreground tabular-nums">
                            {pendingInboxCount}
                          </span>
                        ) : null}
                        {tab.value === "inbox" && unreadOutboxCount > 0 ? (
                          <Badge
                            variant={urgentUnreadCount > 0 ? "destructive" : "warning"}
                            size="sm"
                          >
                            {unreadOutboxCount}
                          </Badge>
                        ) : tab.value === "inbox" && catchUpBrief !== null ? (
                          <Badge variant="info" size="sm">
                            <T>Brief</T>
                          </Badge>
                        ) : null}
                      </Toggle>
                    ))}
                  </ToggleGroup>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    onClick={() => setSettingsOpen(true)}
                    aria-label={gt`Hub settings`}
                    title={gt`Hub settings`}
                  >
                    <SettingsIcon className="size-3.5" />
                  </Button>
                  {remoteLaunchTargets.length > 0 ? (
                    <Menu>
                      <MenuTrigger
                        render={
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            aria-label={gt`New thread in ${{ project: projectName }}`}
                            title={gt`New thread in ${{ project: projectName }}`}
                          />
                        }
                      >
                        <PlusIcon className="size-4" />
                      </MenuTrigger>
                      <MenuPopup align="end">
                        <MenuGroup>
                          <MenuGroupLabel>
                            <T>New thread on…</T>
                          </MenuGroupLabel>
                          <MenuItem onClick={handleCreateProjectThread}>
                            <ServerIcon aria-hidden="true" />
                            <MenuItemLabel>
                              <T>This machine</T>
                            </MenuItemLabel>
                            <span className="ms-auto ps-3 text-xs text-muted-foreground">
                              {localEnvironmentLabel}
                            </span>
                          </MenuItem>
                          {remoteLaunchTargets.map((target) => (
                            <MenuItem
                              key={`${target.environmentId}:${target.projectId}`}
                              onClick={() => void handleCreateRemoteProjectThread(target)}
                            >
                              <ServerIcon aria-hidden="true" />
                              <MenuItemLabel>{target.environmentLabel}</MenuItemLabel>
                            </MenuItem>
                          ))}
                        </MenuGroup>
                      </MenuPopup>
                    </Menu>
                  ) : (
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      onClick={handleCreateProjectThread}
                      aria-label={gt`New thread in ${{ project: projectName }}`}
                      title={gt`New thread in ${{ project: projectName }}`}
                    >
                      <PlusIcon className="size-4" />
                    </Button>
                  )}
                </div>
              </div>
            ) : null}

            {activeTab === "threads" ? (
              <ProjectHubThreadsTab
                environmentId={environmentId}
                projectId={projectId}
                snapshot={snapshot}
                threadEntries={hubThreadEntries}
                onSelectThread={handleSelectThread}
                onOpenArtifact={handleOpenArtifact}
                onSwitchToAutomation={() => selectTab("automation")}
              />
            ) : activeTab === "board" ? (
              <ProjectHubBoardTab
                environmentId={environmentId}
                projectId={projectId}
                workspaceRoot={workspaceRoot}
                snapshot={snapshot}
                requestedStatusFilter={requestedBoardStatusFilter}
                onOpenArtifact={handleOpenArtifact}
                onSelectThread={handleSelectThread}
              />
            ) : activeTab === "memory" ? (
              <ProjectHubMemoryTab
                environmentId={environmentId}
                projectId={projectId}
                snapshot={snapshot}
              />
            ) : activeTab === "artifacts" ? (
              <ProjectHubArtifactsTab
                key={
                  requestedArtifactId
                    ? `${requestedArtifactId}:${requestedArtifactNonce}`
                    : "artifacts"
                }
                environmentId={environmentId}
                projectId={projectId}
                workspaceRoot={workspaceRoot}
                snapshot={snapshot}
                requestedArtifactId={requestedArtifactId}
                requestedCollection={requestedArtifactCollection}
                requestedCollectionNonce={requestedArtifactCollectionNonce}
                openShareRequest={pendingOpenShare}
                onConsumeOpenShareRequest={() => setPendingOpenShare(false)}
                openNewCanvasRequest={pendingOpenNewCanvas}
                onConsumeOpenNewCanvasRequest={() => setPendingOpenNewCanvas(false)}
                expanded={isArtifactExpanded}
                onExpandedChange={(next) => {
                  setArtifactExpanded(next);
                  if (!next) setExpandedChatThreadId(null);
                }}
                showCoordinatorInExpanded={showExpandedCoordinator}
                onToggleCoordinatorInExpanded={() => setShowExpandedCoordinator((prev) => !prev)}
                canToggleCoordinatorInExpanded={splitFits}
                expandedChatIsWorkerThread={isShowingExpandedWorkerThread}
                onActiveArtifactContextChange={setActiveArtifactContext}
                onOpenThread={(threadId) =>
                  handleSelectThread(scopeThreadRef(environmentId, threadId))
                }
                onOpenThreadRef={handleSelectThread}
              />
            ) : activeTab === "automation" ? (
              <ProjectHubAutomationTab
                environmentId={environmentId}
                projectId={projectId}
                workspaceRoot={workspaceRoot}
                snapshot={snapshot}
              />
            ) : (
              <ProjectHubOverviewTab
                environmentId={environmentId}
                projectId={projectId}
                workspaceRoot={workspaceRoot}
                snapshot={snapshot}
                catchUpBrief={catchUpBrief}
                onDismissCatchUpBrief={handleDismissCatchUpBrief}
                onNavigateTab={handleNavigateTab}
                onOpenArtifact={handleOpenArtifact}
                onOpenSettings={() => setSettingsOpen(true)}
              />
            )}
          </>
        )}
      </ResizablePane>

      <ProjectHubSettingsSheet
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        environmentId={environmentId}
        projectId={projectId}
        workspaceRoot={workspaceRoot}
        snapshot={snapshot}
        onNavigateTab={handleNavigateTab}
      />
    </div>
  );
  return (
    <HubBrowserLayout
      threads={projectThreads}
      currentThreadId={
        inspectedThread?.environmentId === environmentId
          ? inspectedThread.threadId
          : activeChatThreadId
      }
    >
      {workspace}
    </HubBrowserLayout>
  );
}

export function ProjectHubPage() {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const navigate = useNavigate();
  const params = useParams({ from: "/_chat/project-hub/$environmentId/$projectId" });
  const search = useSearch({ from: "/_chat/project-hub/$environmentId/$projectId" });
  const navigationKey = useLocation({
    select: (location) => location.state.__TSR_key ?? location.state.key ?? "",
  });
  const focusRequest = useAtomValue(projectHubTabFocusRequestAtom);
  const environmentId = EnvironmentId.make(params.environmentId);
  const projectId = ProjectId.make(params.projectId);
  const matchingFocusRequest =
    focusRequest !== null &&
    focusRequest.environmentId === environmentId &&
    focusRequest.projectId === projectId &&
    focusRequest.tab === search.tab
      ? focusRequest
      : null;
  const project = useProject({ environmentId, projectId });
  const allProjects = useProjects();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const projectName = project?.title ?? projectId;
  const serverConfigs = useServerConfigs();
  const serverConfig = serverConfigs.get(environmentId);
  const serverConfigUnsupported =
    serverConfig !== undefined && serverConfig.environment?.capabilities?.projectHub !== true;
  const projectGroups = useSidebarProjectGroups();
  const environments = useEnvironmentIdentities();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const projectHubEnvironmentIds = connectedEnvironmentIds.filter(
    (candidateId) => serverConfigs.get(candidateId)?.environment?.capabilities?.projectHub === true,
  );
  const projectHubSummaries = useAtomValue(
    projectHubSummariesAcrossAtom(JSON.stringify(projectHubEnvironmentIds)),
  );

  const live = useEnvironmentQuery(
    serverConfigUnsupported
      ? null
      : serverEnvironment.projectHubLive({
          environmentId,
          input: { projectId },
        }),
  );

  const projectHubUnsupported = serverConfigUnsupported || live.data?.status === "unsupported";
  const snapshot = live.data?.status === "supported" ? live.data.snapshot : null;
  const isEnabled = snapshot?.config !== null && snapshot?.config.enabled === true;
  const workspaceReady = isEnabled && snapshot !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clears one-shot command palette focus requests only after the Hub workspace mounts with a loaded snapshot so initial loading never drops them.
  useEffect(() => {
    if (!workspaceReady || matchingFocusRequest === null) return;
    if (registry.get(projectHubTabFocusRequestAtom)?.seq === matchingFocusRequest.seq) {
      registry.set(projectHubTabFocusRequestAtom, null);
    }
  }, [matchingFocusRequest, registry, workspaceReady]);

  const currentGroup =
    projectGroups.find(
      (group) =>
        (group.environmentId === environmentId && group.id === projectId) ||
        group.memberProjectRefs.some(
          (ref) => ref.environmentId === environmentId && ref.projectId === projectId,
        ),
    ) ?? null;
  const projectFallbackIcons =
    currentGroup && project ? groupIconFallbacks(currentGroup.memberProjects, project) : undefined;
  const currentGroupMember =
    currentGroup?.memberProjects.find(
      (member) => member.environmentId === environmentId && member.id === projectId,
    ) ?? null;
  const projectSettingsCheckoutKey = currentGroupMember?.physicalProjectKey ?? null;
  const projectSettingsKey =
    currentGroup !== null
      ? getSidebarProjectSettingsKey(
          currentGroup,
          projectGroupingSettings,
          allProjects,
          scopeProjectRef(environmentId, projectId),
        )
      : null;
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const environmentOptions = resolveProjectHubEnvironmentOptions({
    group: currentGroup,
    currentEnvironmentId: environmentId,
    currentProjectId: projectId,
    hasProjectHubCapability: (candidateId) =>
      serverConfigs.get(candidateId)?.environment?.capabilities?.projectHub === true,
    hasEnabledProjectHub: (ref) => {
      if (ref.environmentId === environmentId && ref.projectId === projectId && snapshot !== null) {
        return isEnabled;
      }
      return (
        projectHubSummaries.get(projectHubSummaryKey(ref.environmentId, ref.projectId))?.enabled ===
        true
      );
    },
    resolveEnvironmentLabel: (candidateId) => environmentLabelById.get(candidateId) ?? null,
  });

  const handleSelectEnvironment = (option: ProjectHubEnvironmentOption) => {
    void navigate({
      to: "/project-hub/$environmentId/$projectId",
      params: {
        environmentId: option.environmentId,
        projectId: option.projectId,
      },
      ...(search.tab !== undefined ? { search: { tab: search.tab } } : {}),
    });
  };

  if (isEnabled && snapshot) {
    return (
      <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
        <ProjectHubSplitWorkspace
          key={`${environmentId}:${projectId}`}
          environmentId={environmentId}
          projectId={projectId}
          project={project}
          fallbackProjects={projectFallbackIcons}
          projectSettingsKey={projectSettingsKey}
          projectSettingsCheckoutKey={projectSettingsCheckoutKey}
          projectName={projectName}
          workspaceRoot={project?.workspaceRoot}
          snapshot={snapshot}
          requestedTab={search.tab}
          requestedArtifact={search.artifact}
          navigationKey={navigationKey}
          focusRequest={matchingFocusRequest}
          environmentOptions={environmentOptions}
          onSelectEnvironment={handleSelectEnvironment}
        />
      </SidebarInset>
    );
  }

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="@container/hub gap-1.5 border-b">
          <WorkspaceBreadcrumb ariaLabel={gt`Project Hub breadcrumb`} className="flex-1">
            <WorkspaceBreadcrumbItem className="shrink">
              {project ? (
                <ProjectHubIdentityPopover
                  key={`${environmentId}:${projectId}`}
                  project={project}
                  projectName={projectName}
                  fallbackProjects={projectFallbackIcons}
                  projectSettingsKey={projectSettingsKey}
                  projectSettingsCheckoutKey={projectSettingsCheckoutKey}
                />
              ) : (
                <span className="flex min-w-0 items-center gap-1.5">
                  <OrbitIcon
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                  <WorkspaceBreadcrumbText>{projectName}</WorkspaceBreadcrumbText>
                </span>
              )}
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator />
            <WorkspaceBreadcrumbItem current>
              <h1 className="flex items-center gap-1.5 truncate">
                <OrbitIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <WorkspaceBreadcrumbText>
                  <T>Project Hub</T>
                </WorkspaceBreadcrumbText>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          <Link to="/all-hubs" className="shrink-0 text-sm hover:underline">
            <T>All Hubs</T>
          </Link>
          <ProjectHubEnvironmentSwitcher
            currentEnvironmentId={environmentId}
            currentProjectId={projectId}
            options={environmentOptions}
            onSelect={handleSelectEnvironment}
          />
        </WorkspacePageHeader>

        {projectHubUnsupported ? (
          <div className="flex min-h-0 flex-1 items-center justify-center p-6">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <OrbitIcon />
                </EmptyMedia>
                <EmptyTitle>
                  <T>Project Hub is not available on this environment</T>
                </EmptyTitle>
                <EmptyDescription>
                  <T>
                    This server does not advertise Project Hub support. Upgrade it to a build with
                    Project Hub enabled to use this workspace.
                  </T>
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </div>
        ) : live.error ? (
          <div className="flex min-h-0 flex-1 items-center justify-center p-6">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <OrbitIcon />
                </EmptyMedia>
                <EmptyTitle>
                  <T>Could not load Project Hub</T>
                </EmptyTitle>
                <EmptyDescription>{live.error}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          </div>
        ) : !snapshot ? (
          <div className="flex min-h-0 flex-1 items-center justify-center gap-2 p-6 text-sm text-muted-foreground">
            <Spinner size="sm" />
            <span>
              <T>Loading Project Hub...</T>
            </span>
          </div>
        ) : (
          <ProjectHubOnboarding
            environmentId={environmentId}
            projectId={projectId}
            project={project}
            fallbackProjects={projectFallbackIcons}
            projectName={projectName}
            initialGoal={snapshot.config?.goal ?? ""}
            hasExistingHub={snapshot.config !== null}
            handoffTombstone={snapshot.config?.handoffTombstone ?? null}
          />
        )}
      </div>
    </SidebarInset>
  );
}
