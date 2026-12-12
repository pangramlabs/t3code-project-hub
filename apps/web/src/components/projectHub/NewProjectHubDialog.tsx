import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  findExistingAddProject,
  getAddProjectInitialQuery,
  resolveAddProjectPath,
} from "@t3tools/client-runtime/operations/projects";
import { inferProjectTitleFromPath } from "@t3tools/client-runtime/state/projects";
import {
  buildNewProjectHubCandidates,
  canSubmitNewProjectHub,
  editNewHubFolder,
  filterNewProjectHubCandidates,
  getNewProjectHubErrorMessage,
  getPendingCreatedProject,
  INITIAL_NEW_PROJECT_HUB_SUBMISSION_STATE,
  isNewProjectHubBusy,
  NEW_PROJECT_HUB_FILTER_THRESHOLD,
  newHubFolderSummary,
  newHubTrackedFolders,
  type NewHubFolders,
  resolveEffectiveNewProjectHubMode,
  type CreatedProjectPendingHubEnable,
  type NewProjectHubMode,
  type NewProjectHubSubmissionState,
} from "@t3tools/client-runtime/project-hub-new-hub";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  PROJECT_TRACKED_FOLDERS_MAX,
  type DesktopWslState,
  type EnvironmentId,
  type ProjectId,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import { AlertCircleIcon, CheckIcon, FolderOpenIcon, XIcon } from "lucide-react";
import { useId, useState } from "react";
import { create } from "zustand";

import { isDesktopLocalConnectionTarget } from "../../connection/desktopLocal";
import { useDesktopLocalBootstraps } from "../../connection/useDesktopLocalBootstraps";
import { cn, newProjectId } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { useProjects, useServerConfigs } from "../../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { resolveProjectPickerTarget } from "../../wslPaths";
import { ProjectFavicon } from "../ProjectFavicon";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  projectHubEnablePermittedEnvironmentsAtom,
  projectHubSummariesAcrossAtom,
  projectHubSummaryKey,
} from "./projectHubUtils";

export interface NewProjectHubDialogRequest {
  readonly preferredEnvironmentId?: EnvironmentId | null;
}

const useNewProjectHubDialogStore = create<{
  request: NewProjectHubDialogRequest | null;
  session: number;
}>(() => ({
  request: null,
  session: 0,
}));

export function openNewProjectHubDialog(request: NewProjectHubDialogRequest = {}): void {
  useNewProjectHubDialogStore.setState((state) => ({
    request,
    session: state.session + 1,
  }));
}

export function closeNewProjectHubDialog(): void {
  useNewProjectHubDialogStore.setState({ request: null });
}

export function NewProjectHubDialogHost() {
  const request = useNewProjectHubDialogStore((state) => state.request);
  const session = useNewProjectHubDialogStore((state) => state.session);
  if (request === null) return null;
  return (
    <NewProjectHubDialog
      key={session}
      open
      preferredEnvironmentId={request.preferredEnvironmentId ?? null}
      onClose={closeNewProjectHubDialog}
    />
  );
}

export function NewProjectHubDialog(props: {
  readonly open: boolean;
  readonly preferredEnvironmentId?: EnvironmentId | null;
  readonly onClose: () => void;
  readonly onOpenedHub?: (ref: ScopedProjectRef) => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const navigate = useNavigate();
  const idPrefix = useId();
  const filterId = `${idPrefix}-filter`;
  const envSelectId = `${idPrefix}-env`;
  const pathId = `${idPrefix}-path`;
  const goalId = `${idPrefix}-goal`;

  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projects = useProjects();
  const serverConfigs = useServerConfigs();
  const desktopLocalBootstraps = useDesktopLocalBootstraps();

  const hubEnvironments = environments.filter(
    (env) =>
      env.connection.phase === "connected" &&
      (env.serverConfig?.environment.capabilities?.projectHub === true ||
        serverConfigs.get(env.environmentId)?.environment?.capabilities?.projectHub === true),
  );
  const hubEnvironmentIdsKey = JSON.stringify(
    hubEnvironments.map((env) => env.environmentId).toSorted(),
  );
  const enablePermittedIds = useAtomValue(
    projectHubEnablePermittedEnvironmentsAtom(hubEnvironmentIdsKey),
  );
  const operatePermittedIds = useEnvironmentsWithScope(
    hubEnvironments,
    AuthOrchestrationOperateScope,
  );
  const createAndEnableEnvironments = hubEnvironments.filter(
    (env) =>
      enablePermittedIds.has(env.environmentId) && operatePermittedIds.has(env.environmentId),
  );
  const summaries = useAtomValue(projectHubSummariesAcrossAtom(hubEnvironmentIdsKey));

  const environmentLabelById = new Map<EnvironmentId, string>();
  const scratchWorkspaceRootByEnvironment = new Map<EnvironmentId, string | null>();
  for (const env of hubEnvironments) {
    environmentLabelById.set(env.environmentId, env.label);
    const config = serverConfigs.get(env.environmentId) ?? env.serverConfig;
    scratchWorkspaceRootByEnvironment.set(env.environmentId, config?.scratchWorkspaceRoot ?? null);
  }

  const candidates = buildNewProjectHubCandidates({
    projects,
    eligibleEnvironmentIds: enablePermittedIds,
    summaries,
    scratchWorkspaceRootByEnvironment,
    environmentLabelById,
  });

  const [requestedMode, setRequestedMode] = useState<NewProjectHubMode | null>(null);
  const [filterQuery, setFilterQuery] = useState("");
  const [selectedCandidateKey, setSelectedCandidateKey] = useState<string | null>(null);
  const [selectedEnvIdOverride, setSelectedEnvIdOverride] = useState<EnvironmentId | null>(
    props.preferredEnvironmentId ?? null,
  );
  const [folderDraft, setFolderDraft] = useState<NewHubFolders | null>(null);
  const [goal, setGoal] = useState("");
  const [isPickingFolder, setIsPickingFolder] = useState(false);
  const [submissionState, setSubmissionState] = useState<NewProjectHubSubmissionState>(
    INITIAL_NEW_PROJECT_HUB_SUBMISSION_STATE,
  );

  const enableHub = useAtomCommand(serverEnvironment.projectHubEnable, { reportFailure: false });
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });

  const canEnableExisting = enablePermittedIds.size > 0;
  const canCreateNew = createAndEnableEnvironments.length > 0;
  const mode = resolveEffectiveNewProjectHubMode({
    requestedMode,
    hasExistingCandidates: candidates.length > 0,
    canEnableExisting,
    canCreateNew,
    state: submissionState,
  });

  const showFilter = candidates.length > NEW_PROJECT_HUB_FILTER_THRESHOLD;
  const filteredCandidates = showFilter
    ? filterNewProjectHubCandidates(candidates, filterQuery)
    : candidates;
  const selectedCandidate =
    filteredCandidates.find((candidate) => candidate.key === selectedCandidateKey) ??
    filteredCandidates[0] ??
    null;

  const defaultCreateEnv =
    createAndEnableEnvironments.find((env) => env.environmentId === props.preferredEnvironmentId) ??
    createAndEnableEnvironments.find((env) => env.environmentId === primaryEnvironmentId) ??
    createAndEnableEnvironments[0] ??
    null;
  const selectedEnv =
    createAndEnableEnvironments.find((env) => env.environmentId === selectedEnvIdOverride) ??
    defaultCreateEnv;

  const selectedEnvConfig = selectedEnv
    ? (serverConfigs.get(selectedEnv.environmentId) ?? selectedEnv.serverConfig)
    : null;
  const defaultPath = getAddProjectInitialQuery(
    selectedEnvConfig?.settings.addProjectBaseDirectory,
  );
  const draft =
    folderDraft && selectedEnv && folderDraft.environmentId === selectedEnv.environmentId
      ? folderDraft
      : null;
  const workspacePath = draft?.workspacePath ?? defaultPath;
  const paths = draft?.paths ?? [];
  const editFolder = (index: number | null, value: string | null) => {
    if (!selectedEnv) return;
    setFolderDraft(
      editNewHubFolder(
        { environmentId: selectedEnv.environmentId, workspacePath, paths },
        index,
        value,
      ),
    );
    if (submissionState._tag === "create_project_failed") {
      setSubmissionState(INITIAL_NEW_PROJECT_HUB_SUBMISSION_STATE);
    }
  };

  const canEnableSelectedExisting = useAtomValue(
    serverEnvironment.projectHubEnable.permissionAtom(selectedCandidate?.environmentId ?? null),
  );
  const canEnableSelectedEnv = useAtomValue(
    serverEnvironment.projectHubEnable.permissionAtom(selectedEnv?.environmentId ?? null),
  );
  const canCreateInSelectedEnv = useEnvironmentScope(
    selectedEnv?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const pendingCreated = getPendingCreatedProject(submissionState);
  const canEnablePendingCreated = useAtomValue(
    serverEnvironment.projectHubEnable.permissionAtom(pendingCreated?.environmentId ?? null),
  );

  const isBusy = isNewProjectHubBusy(submissionState);
  const errorMessage = getNewProjectHubErrorMessage(submissionState);
  const canSubmit = canSubmitNewProjectHub({
    mode,
    state: submissionState,
    selectedCandidate,
    selectedEnvironmentId: selectedEnv?.environmentId ?? null,
    workspacePath,
    canEnableSelectedExisting,
    canCreateAndEnableSelectedEnv: canEnableSelectedEnv && canCreateInSelectedEnv,
    canEnablePendingCreated,
  });

  const selectedEnvIsDesktopLocal =
    selectedEnv !== null && isDesktopLocalConnectionTarget(selectedEnv.entry.target);
  const selectedDesktopInstanceId = (() => {
    if (!selectedEnvIsDesktopLocal || selectedEnv === null || selectedEnv.displayUrl === null) {
      return null;
    }
    return (
      desktopLocalBootstraps.find((bootstrap) => bootstrap.httpBaseUrl === selectedEnv.displayUrl)
        ?.id ?? null
    );
  })();
  const canPickFolder =
    typeof window !== "undefined" &&
    window.desktopBridge !== undefined &&
    selectedEnv !== null &&
    (selectedEnv.environmentId === primaryEnvironmentId || selectedDesktopInstanceId !== null) &&
    pendingCreated === null;

  const openHubAndClose = (environmentId: EnvironmentId, projectId: ProjectId) => {
    props.onClose();
    if (props.onOpenedHub) {
      props.onOpenedHub({ environmentId, projectId });
      return;
    }
    void navigate({
      to: "/project-hub/$environmentId/$projectId",
      params: { environmentId, projectId },
    });
  };

  const enableCreatedProject = async (created: CreatedProjectPendingHubEnable) => {
    setSubmissionState({ _tag: "enabling_created", created });
    const trimmedGoal = goal.trim();
    const enableResult = await enableHub({
      environmentId: created.environmentId,
      input: {
        projectId: created.projectId,
        ...(trimmedGoal.length > 0 ? { goal: trimmedGoal } : {}),
        createCoordinatorThread: true,
      },
    });
    if (enableResult._tag === "Success") {
      openHubAndClose(created.environmentId, created.projectId);
      return;
    }
    setSubmissionState({
      _tag: "enable_created_failed",
      created,
      message: formatEnvironmentQueryError(enableResult.cause, resolveMessage),
    });
  };

  const handlePickFolder = async (index: number | null) => {
    if (!canPickFolder || isPickingFolder || isBusy || selectedEnv === null) return;
    const api = readLocalApi();
    if (!api) return;
    setIsPickingFolder(true);
    let picked: string | null = null;
    try {
      const platformOs = selectedEnvConfig?.environment.platform.os;
      const wslState: DesktopWslState | null =
        selectedEnv.environmentId === primaryEnvironmentId && platformOs === "linux"
          ? ((await window.desktopBridge?.getWslState().catch(() => null)) ?? null)
          : null;
      const targetEnvironmentId = resolveProjectPickerTarget({
        browseEnvironmentId: selectedEnv.environmentId,
        primaryEnvironmentId,
        desktopInstanceId: selectedDesktopInstanceId,
        wslConfiguration: wslState,
      });
      const initialPath = (
        index === null ? workspacePath : paths[index]?.path || workspacePath
      ).trim();
      const pickerOptions = {
        ...(initialPath.length > 0 ? { initialPath } : {}),
        ...(targetEnvironmentId ? { targetEnvironmentId } : {}),
      };
      picked = await api.dialogs.pickFolder(
        Object.keys(pickerOptions).length > 0 ? pickerOptions : undefined,
      );
    } catch {
      setIsPickingFolder(false);
      return;
    }
    setIsPickingFolder(false);
    if (picked) editFolder(index, picked);
  };

  const handleSubmit = async () => {
    if (!canSubmit || isPickingFolder) return;

    if (submissionState._tag === "enable_created_failed") {
      await enableCreatedProject(submissionState.created);
      return;
    }

    if (mode === "existing") {
      if (selectedCandidate === null) return;
      setSubmissionState({
        _tag: "enabling_existing",
        environmentId: selectedCandidate.environmentId,
        projectId: selectedCandidate.project.id,
      });
      const trimmedGoal = goal.trim();
      const result = await enableHub({
        environmentId: selectedCandidate.environmentId,
        input: {
          projectId: selectedCandidate.project.id,
          ...(trimmedGoal.length > 0 ? { goal: trimmedGoal } : {}),
          createCoordinatorThread: true,
        },
      });
      if (result._tag === "Success") {
        openHubAndClose(selectedCandidate.environmentId, selectedCandidate.project.id);
        return;
      }
      setSubmissionState({
        _tag: "enable_existing_failed",
        environmentId: selectedCandidate.environmentId,
        projectId: selectedCandidate.project.id,
        message: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
      return;
    }

    if (selectedEnv === null) return;
    const platform = selectedEnvConfig?.environment.platform.os ?? "linux";
    const resolved = resolveAddProjectPath({ rawPath: workspacePath, platform }, resolveMessage);
    if (!resolved.ok) {
      setSubmissionState({ _tag: "create_project_failed", message: resolved.error });
      return;
    }

    const trackedFolders = newHubTrackedFolders(
      resolved.path,
      paths.map(({ path }) => path),
      platform,
    );
    if (!trackedFolders) {
      setSubmissionState({
        _tag: "create_project_failed",
        message: gt`Enter an absolute path for each additional folder.`,
      });
      return;
    }
    const existing = findExistingAddProject({
      projects,
      environmentId: selectedEnv.environmentId,
      path: resolved.path,
    });
    if (existing !== null && existing.archivedAt == null) {
      if (summaries.get(projectHubSummaryKey(existing.environmentId, existing.id))?.enabled) {
        setSubmissionState({
          _tag: "create_project_failed",
          message: gt`A Project Hub is already enabled for this folder.`,
        });
        return;
      }
      if (trackedFolders.length > 0) {
        setSubmissionState({
          _tag: "create_project_failed",
          message: gt`Choose a new project folder to include additional folders.`,
        });
        return;
      }
      setSubmissionState({
        _tag: "enabling_existing",
        environmentId: existing.environmentId,
        projectId: existing.id,
      });
      const trimmedGoal = goal.trim();
      const enableResult = await enableHub({
        environmentId: existing.environmentId,
        input: {
          projectId: existing.id,
          ...(trimmedGoal.length > 0 ? { goal: trimmedGoal } : {}),
          createCoordinatorThread: true,
        },
      });
      if (enableResult._tag === "Success") {
        openHubAndClose(existing.environmentId, existing.id);
        return;
      }
      setSubmissionState({
        _tag: "enable_existing_failed",
        environmentId: existing.environmentId,
        projectId: existing.id,
        message: formatEnvironmentQueryError(enableResult.cause, resolveMessage),
      });
      return;
    }

    const projectId = newProjectId();
    const title = inferProjectTitleFromPath(resolved.path);
    setSubmissionState({
      _tag: "creating_project",
      environmentId: selectedEnv.environmentId,
      workspaceRoot: resolved.path,
    });
    const createResult = await createProject({
      environmentId: selectedEnv.environmentId,
      input: {
        projectId,
        title,
        workspaceRoot: resolved.path,
        ...(trackedFolders.length ? { trackedFolders } : {}),
        createWorkspaceRootIfMissing: true,
        defaultModelSelection: null,
      },
    });
    if (createResult._tag === "Failure") {
      const error = squashAtomCommandFailure(createResult);
      setSubmissionState({
        _tag: "create_project_failed",
        message: thrownErrorMessage(error, resolveMessage) ?? gt`Failed to create project.`,
      });
      return;
    }

    await enableCreatedProject({
      environmentId: selectedEnv.environmentId,
      projectId,
      title,
      workspaceRoot: resolved.path,
    });
  };

  const showModeSwitch = canEnableExisting && canCreateNew && pendingCreated === null;
  const showEnvironmentLabels = hubEnvironments.length > 1;

  const submitLabel = (() => {
    switch (submissionState._tag) {
      case "creating_project":
        return gt`Creating project…`;
      case "enabling_existing":
      case "enabling_created":
        return gt`Creating Hub…`;
      case "enable_created_failed":
        return gt`Retry enabling Hub`;
      default:
        return gt`Create Hub`;
    }
  })();

  return (
    <Dialog
      open={props.open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !isBusy) {
          props.onClose();
        }
      }}
    >
      <DialogPopup className="sm:max-w-lg" data-testid="new-project-hub-dialog">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>New Project Hub</T>
            </DialogTitle>
            <DialogDescription>
              <T>Give a project an always-on Coordinator, shared memory, and a task board.</T>
            </DialogDescription>
          </DialogHeader>

          <DialogPanel>
            <div className="flex flex-col gap-4">
              {showModeSwitch ? (
                <ToggleGroup
                  value={[mode]}
                  onValueChange={(nextValue) => {
                    const next = nextValue[0] as NewProjectHubMode | undefined;
                    if (!next || isBusy) return;
                    setRequestedMode(next);
                    setSubmissionState(INITIAL_NEW_PROJECT_HUB_SUBMISSION_STATE);
                  }}
                >
                  <Toggle value="existing" disabled={isBusy}>
                    <T>Existing project</T>
                  </Toggle>
                  <Toggle value="new" disabled={isBusy}>
                    <T>New project</T>
                  </Toggle>
                </ToggleGroup>
              ) : null}

              {mode === "existing" ? (
                <div className="flex flex-col gap-2">
                  {showFilter ? (
                    <Input
                      id={filterId}
                      size="sm"
                      value={filterQuery}
                      disabled={isBusy}
                      aria-label={gt`Filter projects`}
                      placeholder={gt`Filter projects…`}
                      onChange={(event) => setFilterQuery(event.target.value)}
                    />
                  ) : null}

                  {candidates.length === 0 ? (
                    <p className="rounded-lg border border-border/70 px-3 py-4 text-center text-xs text-muted-foreground">
                      {canCreateNew ? (
                        <T>
                          Every existing project already has a Hub. Switch to New project to add a
                          folder.
                        </T>
                      ) : (
                        <T>Every available project already has a Hub enabled.</T>
                      )}
                    </p>
                  ) : filteredCandidates.length === 0 ? (
                    <p className="rounded-lg border border-border/70 px-3 py-4 text-center text-xs text-muted-foreground">
                      <T>No matching projects.</T>
                    </p>
                  ) : (
                    <div
                      role="radiogroup"
                      aria-label={gt`Choose a project`}
                      className="max-h-52 divide-y divide-border/60 overflow-y-auto rounded-lg border border-border/70"
                    >
                      {filteredCandidates.map((candidate) => {
                        const isSelected = selectedCandidate?.key === candidate.key;
                        return (
                          <button
                            key={candidate.key}
                            type="button"
                            role="radio"
                            aria-checked={isSelected}
                            disabled={isBusy}
                            onClick={() => {
                              setSelectedCandidateKey(candidate.key);
                              if (submissionState._tag === "enable_existing_failed") {
                                setSubmissionState(INITIAL_NEW_PROJECT_HUB_SUBMISSION_STATE);
                              }
                            }}
                            className={cn(
                              "flex w-full cursor-pointer items-center gap-2.5 px-3 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60",
                              isSelected ? "bg-muted/70" : "hover:bg-muted/40",
                            )}
                          >
                            <ProjectFavicon
                              project={candidate.project}
                              className="size-4 shrink-0"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-baseline gap-1.5">
                                <span className="truncate text-sm font-medium text-foreground">
                                  {candidate.project.title}
                                </span>
                                {showEnvironmentLabels && candidate.environmentLabel ? (
                                  <span className="shrink-0 text-xs text-muted-foreground">
                                    · {candidate.environmentLabel}
                                  </span>
                                ) : null}
                              </div>
                              <p className="truncate text-xs text-muted-foreground">
                                {newHubFolderSummary(candidate.project)}
                              </p>
                            </div>
                            {isSelected ? (
                              <CheckIcon aria-hidden className="size-4 shrink-0 text-foreground" />
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex flex-col gap-3">
                  {createAndEnableEnvironments.length > 1 ? (
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor={envSelectId}>
                        <T>Environment</T>
                      </Label>
                      <Select
                        value={selectedEnv?.environmentId ?? ""}
                        disabled={isBusy || isPickingFolder || pendingCreated !== null}
                        onValueChange={(value) => {
                          if (!value) return;
                          setSelectedEnvIdOverride(value as EnvironmentId);
                          setFolderDraft(null);
                          if (submissionState._tag === "create_project_failed") {
                            setSubmissionState(INITIAL_NEW_PROJECT_HUB_SUBMISSION_STATE);
                          }
                        }}
                      >
                        <SelectTrigger id={envSelectId}>
                          <SelectValue>{selectedEnv?.label ?? gt`Choose environment`}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          {createAndEnableEnvironments.map((env) => (
                            <SelectItem key={env.environmentId} value={env.environmentId}>
                              {env.label}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>
                  ) : null}

                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor={pathId}>
                      <T>Project folder</T>
                    </Label>
                    <div className="flex items-center gap-2">
                      <Input
                        id={pathId}
                        value={pendingCreated ? pendingCreated.workspaceRoot : workspacePath}
                        disabled={isBusy || isPickingFolder || pendingCreated !== null}
                        placeholder={defaultPath || "/path/to/project"}
                        onChange={(event) => editFolder(null, event.target.value)}
                      />
                      {canPickFolder ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={isBusy || isPickingFolder}
                          onClick={() => void handlePickFolder(null)}
                        >
                          <FolderOpenIcon aria-hidden />
                          <T>Browse</T>
                        </Button>
                      ) : null}
                    </div>
                    {pendingCreated === null ? (
                      <>
                        {paths.map(({ id, path }, index) => (
                          <div key={id} className="flex items-center gap-2">
                            <Input
                              aria-label={gt`Folder path`}
                              placeholder={gt`Folder path`}
                              value={path}
                              disabled={isBusy || isPickingFolder}
                              onChange={(event) => editFolder(index, event.target.value)}
                            />
                            {canPickFolder ? (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={isBusy || isPickingFolder}
                                onClick={() => void handlePickFolder(index)}
                              >
                                <FolderOpenIcon aria-hidden />
                                <T>Browse</T>
                              </Button>
                            ) : null}
                            <Button
                              type="button"
                              size="icon-sm"
                              variant="ghost"
                              aria-label={gt`Remove folder`}
                              disabled={isBusy || isPickingFolder}
                              onClick={() => editFolder(index, null)}
                            >
                              <XIcon />
                            </Button>
                          </div>
                        ))}
                        {paths.length < PROJECT_TRACKED_FOLDERS_MAX ? (
                          <div>
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              disabled={isBusy || isPickingFolder}
                              onClick={() => editFolder(paths.length, "")}
                            >{gt`Add another folder`}</Button>
                          </div>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                </div>
              )}

              <div className="flex flex-col gap-1.5">
                <Label htmlFor={goalId}>
                  <T>Goal (optional)</T>
                </Label>
                <Input
                  id={goalId}
                  value={goal}
                  disabled={isBusy}
                  placeholder={gt`What should this Hub focus on?`}
                  onChange={(event) => setGoal(event.target.value)}
                />
              </div>

              {submissionState._tag === "enable_created_failed" ? (
                <Alert variant="error" size="compact">
                  <AlertCircleIcon aria-hidden />
                  <AlertTitle>
                    <T>
                      Project <Var>{submissionState.created.title}</Var> was created, but enabling
                      its Hub failed
                    </T>
                  </AlertTitle>
                  <AlertDescription>{submissionState.message}</AlertDescription>
                </Alert>
              ) : errorMessage !== null ? (
                <Alert variant="error" size="compact">
                  <AlertCircleIcon aria-hidden />
                  <AlertDescription>{errorMessage}</AlertDescription>
                </Alert>
              ) : null}
            </div>
          </DialogPanel>

          <DialogFooter>
            <Button type="button" variant="outline" disabled={isBusy} onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={!canSubmit || isPickingFolder}>
              {submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
