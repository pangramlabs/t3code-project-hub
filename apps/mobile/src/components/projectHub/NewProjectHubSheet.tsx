import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  buildProjectCreateCommand,
  findExistingAddProject,
  getAddProjectInitialQuery,
  resolveAddProjectPath,
} from "@t3tools/client-runtime/operations/projects";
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
  newHubFolderAdditions,
  newHubFolderSummary,
  newHubTrackedFolders,
  resolveNewHubSelection,
  type NewHubFolders,
  resolveEffectiveNewProjectHubMode,
  type CreatedProjectPendingHubEnable,
  type NewProjectHubMode,
  type NewProjectHubSubmissionState,
} from "@t3tools/client-runtime/project-hub-new-hub";
import { inferProjectTitleFromPath } from "@t3tools/client-runtime/state/projects";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { CommandId, ProjectId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PROJECT_TRACKED_FOLDERS_MAX, type ProjectTrackedFolder } from "@t3tools/contracts/project";
import type { ProjectHubSummary } from "@t3tools/contracts/projectHub";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { cn } from "../../lib/cn";
import { uuidv4 } from "../../lib/uuid";
import { useServerConfigs } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProjectFavicon } from "../ProjectFavicon";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../ui/AppText";
import { Button } from "../ui/Button";
import { ErrorBanner } from "../ui/ErrorBanner";
import { SegmentedControl } from "../ui/SegmentedControl";
import { Sheet } from "../ui/Sheet";
import { projectHubEnablePermittedEnvironmentsAtom } from "./projectHubAtoms";
import { isProjectHubSupportedByConfig, projectHubSummaryKey } from "./projectHubCapabilities";

export function NewProjectHubSheet(props: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly summaries: ReadonlyMap<string, ProjectHubSummary>;
  readonly preferredEnvironmentId?: EnvironmentId | null;
  readonly onClose: () => void;
  readonly onOpenProjectHub: (environmentId: EnvironmentId, projectId: ProjectId) => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const { environments } = useEnvironments();
  const serverConfigs = useServerConfigs();

  const hubEnvironments = environments.filter(
    (env) =>
      env.connection.phase === "connected" &&
      (isProjectHubSupportedByConfig(serverConfigs.get(env.environmentId)) ||
        isProjectHubSupportedByConfig(env.serverConfig)),
  );
  const hubEnvironmentIdsKey = JSON.stringify(
    hubEnvironments.map((env) => env.environmentId).sort(),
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

  const environmentLabelById = new Map<EnvironmentId, string>();
  const scratchWorkspaceRootByEnvironment = new Map<EnvironmentId, string | null>();
  for (const env of hubEnvironments) {
    environmentLabelById.set(env.environmentId, env.label);
    const config = serverConfigs.get(env.environmentId) ?? env.serverConfig;
    scratchWorkspaceRootByEnvironment.set(env.environmentId, config?.scratchWorkspaceRoot ?? null);
  }

  const candidates = buildNewProjectHubCandidates({
    projects: props.projects,
    eligibleEnvironmentIds: enablePermittedIds,
    summaries: props.summaries,
    scratchWorkspaceRootByEnvironment,
    environmentLabelById,
  });

  const [requestedMode, setRequestedMode] = useState<NewProjectHubMode | null>(null);
  const [filterQuery, setFilterQuery] = useState("");
  const [selectedKeys, setSelectedKeys] = useState<readonly string[] | null>(null);
  const [selectedEnvIdOverride, setSelectedEnvIdOverride] = useState<EnvironmentId | null>(
    props.preferredEnvironmentId ?? null,
  );
  const [folderDraft, setFolderDraft] = useState<NewHubFolders | null>(null);
  const [goal, setGoal] = useState("");
  const [submissionState, setSubmissionState] = useState<NewProjectHubSubmissionState>(
    INITIAL_NEW_PROJECT_HUB_SUBMISSION_STATE,
  );

  const enableHub = useAtomCommand(serverEnvironment.projectHubEnable, { reportFailure: false });
  const updateProject = useAtomCommand(projectEnvironment.update, { reportFailure: false });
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
  const selection = resolveNewHubSelection(candidates, selectedKeys, operatePermittedIds);
  const selectedCandidate = selection.primary;

  const defaultCreateEnv =
    createAndEnableEnvironments.find((env) => env.environmentId === props.preferredEnvironmentId) ??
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
    setSubmissionState(INITIAL_NEW_PROJECT_HUB_SUBMISSION_STATE);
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
    canEnableSelectedExisting: canEnableSelectedExisting && selection.canSubmit,
    canCreateAndEnableSelectedEnv: canEnableSelectedEnv && canCreateInSelectedEnv,
    canEnablePendingCreated,
  });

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
      props.onOpenProjectHub(created.environmentId, created.projectId);
      return;
    }
    setSubmissionState({
      _tag: "enable_created_failed",
      created,
      message: formatEnvironmentQueryError(enableResult.cause, resolveMessage),
    });
  };

  const enableExistingProject = async (
    { environmentId, id: projectId }: EnvironmentProject,
    trackFolders: readonly ProjectTrackedFolder[],
  ) => {
    setSubmissionState({ _tag: "enabling_existing", environmentId, projectId });
    const retryEnable =
      submissionState._tag === "enable_existing_failed" &&
      submissionState.environmentId === environmentId &&
      submissionState.projectId === projectId;
    if (trackFolders.length > 0 && !retryEnable) {
      const update = await updateProject({ environmentId, input: { projectId, trackFolders } });
      if (update._tag === "Failure") {
        setSubmissionState({
          _tag: "update_project_failed",
          message: formatEnvironmentQueryError(update.cause, resolveMessage),
        });
        return;
      }
    }
    const trimmedGoal = goal.trim();
    const result = await enableHub({
      environmentId,
      input: {
        projectId,
        ...(trimmedGoal.length > 0 ? { goal: trimmedGoal } : {}),
        createCoordinatorThread: true,
      },
    });
    if (result._tag === "Success") {
      props.onOpenProjectHub(environmentId, projectId);
      return;
    }
    setSubmissionState({
      _tag: "enable_existing_failed",
      environmentId,
      projectId,
      message: formatEnvironmentQueryError(result.cause, resolveMessage),
    });
  };

  const handleSubmit = async () => {
    if (!canSubmit) return;

    if (submissionState._tag === "enable_created_failed") {
      await enableCreatedProject(submissionState.created);
      return;
    }

    if (mode === "existing") {
      if (selectedCandidate && selection.additions) {
        await enableExistingProject(selectedCandidate.project, selection.additions);
      }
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
      projects: props.projects,
      environmentId: selectedEnv.environmentId,
      path: resolved.path,
    });
    if (existing !== null && existing.archivedAt == null) {
      if (props.summaries.get(projectHubSummaryKey(existing.environmentId, existing.id))?.enabled) {
        setSubmissionState({
          _tag: "create_project_failed",
          message: gt`A Project Hub is already enabled for this folder.`,
        });
        return;
      }
      const additions = newHubFolderAdditions(existing, trackedFolders);
      if (!additions) {
        setSubmissionState({
          _tag: "create_project_failed",
          message:
            existing.trackedFolders?.length === PROJECT_TRACKED_FOLDERS_MAX
              ? gt`Choose a new project folder to include additional folders.`
              : gt`A project can cover up to ${{ max: PROJECT_TRACKED_FOLDERS_MAX }} folders.`,
        });
        return;
      }
      await enableExistingProject(existing, additions);
      return;
    }

    const projectId = ProjectId.make(uuidv4());
    const title = inferProjectTitleFromPath(resolved.path);
    const command = buildProjectCreateCommand({
      commandId: CommandId.make(uuidv4()),
      projectId,
      workspaceRoot: resolved.path,
      trackedFolders,
      title,
    });
    setSubmissionState({
      _tag: "creating_project",
      environmentId: selectedEnv.environmentId,
      workspaceRoot: resolved.path,
    });
    const createResult = await createProject({
      environmentId: selectedEnv.environmentId,
      input: command,
    });
    if (createResult._tag === "Failure") {
      const error = squashAtomCommandFailure(createResult);
      setSubmissionState({
        _tag: "create_project_failed",
        message: errorDisplayMessage(error, resolveMessage) || gt`Failed to create project.`,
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
      case "enable_existing_failed":
      case "enable_created_failed":
        return gt`Retry enabling Hub`;
      default:
        return gt`Create Hub`;
    }
  })();

  return (
    <Sheet title={gt`New Project Hub`} dismissDisabled={isBusy} onClose={props.onClose}>
      <ScrollView
        className="flex-1 bg-sheet"
        contentContainerClassName="gap-4 px-4 py-4 pb-10"
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
      >
        <Text textRole="footnote" className="text-foreground-muted">
          <T>Give a project an always-on Coordinator, shared memory, and a task board.</T>
        </Text>

        {showModeSwitch ? (
          <SegmentedControl<NewProjectHubMode>
            size="compact"
            selected={mode}
            options={[
              { value: "existing", label: gt`Existing project` },
              { value: "new", label: gt`New project` },
            ]}
            onSelect={(nextMode) => {
              if (isBusy) return;
              setRequestedMode(nextMode);
              setSubmissionState(INITIAL_NEW_PROJECT_HUB_SUBMISSION_STATE);
            }}
          />
        ) : null}

        {mode === "existing" ? (
          <View className="gap-2.5">
            {showFilter ? (
              <AppTextInput
                accessibilityLabel={gt`Filter projects`}
                placeholder={gt`Filter projects…`}
                autoCapitalize="none"
                autoCorrect={false}
                editable={!isBusy}
                value={filterQuery}
                onChangeText={setFilterQuery}
              />
            ) : null}

            {selectedCandidate &&
            (selection.selectedKeys.length > 1 ||
              !filteredCandidates.includes(selectedCandidate)) ? (
              <Text
                accessibilityLiveRegion="polite"
                textRole="footnote"
                className="text-foreground-muted"
              >
                {selection.selectedKeys.length > 1
                  ? gt`Primary project · ${{ name: selectedCandidate.project.title }} (+${{ count: selection.selectedKeys.length - 1 }})`
                  : selectedCandidate.project.title}
              </Text>
            ) : null}
            {candidates.length === 0 ? (
              <View className="rounded-xl border border-border-subtle bg-card px-4 py-4">
                <Text textRole="footnote" className="text-center text-foreground-muted">
                  {canCreateNew ? (
                    <T>
                      Every existing project already has a Hub. Switch to New project to add a
                      folder.
                    </T>
                  ) : (
                    <T>Every available project already has a Hub enabled.</T>
                  )}
                </Text>
              </View>
            ) : filteredCandidates.length === 0 ? (
              <View className="rounded-xl border border-border-subtle bg-card px-4 py-4">
                <Text textRole="footnote" className="text-center text-foreground-muted">
                  <T>No matching projects.</T>
                </Text>
              </View>
            ) : (
              <View className="overflow-hidden rounded-xl border border-border-subtle bg-card">
                {filteredCandidates.map((candidate, index) => {
                  const isSelected = selection.selectedKeys.includes(candidate.key);
                  const nextKeys = selection.toggle(candidate);
                  const canSelectMultiple = operatePermittedIds.has(candidate.environmentId);
                  return (
                    <Pressable
                      key={candidate.key}
                      accessibilityRole={canSelectMultiple ? "checkbox" : "radio"}
                      accessibilityState={{ checked: isSelected }}
                      accessibilityLabel={
                        showEnvironmentLabels && candidate.environmentLabel
                          ? `${candidate.project.title}, ${candidate.environmentLabel}`
                          : candidate.project.title
                      }
                      disabled={isBusy || !nextKeys}
                      onPress={() => {
                        if (!nextKeys) return;
                        setSelectedKeys(nextKeys);
                        setSubmissionState(INITIAL_NEW_PROJECT_HUB_SUBMISSION_STATE);
                      }}
                      className={cn(
                        "min-h-[48px] flex-row items-center gap-3 px-3 py-2.5 active:opacity-70",
                        index > 0 && "border-t border-border-subtle",
                        isSelected && "bg-subtle",
                        !nextKeys && "opacity-50",
                      )}
                    >
                      <ProjectFavicon
                        environmentId={candidate.project.environmentId}
                        projectTitle={candidate.project.title}
                        workspaceRoot={candidate.project.workspaceRoot}
                        faviconPath={candidate.project.faviconPath}
                        projectIcon={candidate.project.projectIcon}
                        size={22}
                      />
                      <View className="min-w-0 flex-1 gap-0.5">
                        <Text
                          textRole="footnote"
                          numberOfLines={1}
                          className={cn(
                            "text-foreground",
                            isSelected ? "font-t3-semibold" : "font-t3-medium",
                          )}
                        >
                          {showEnvironmentLabels && candidate.environmentLabel
                            ? `${candidate.project.title} · ${candidate.environmentLabel}`
                            : candidate.project.title}
                        </Text>
                        <Text
                          textRole="caption"
                          numberOfLines={1}
                          className="text-foreground-muted"
                        >
                          {newHubFolderSummary(candidate.project)}
                        </Text>
                      </View>
                      <View
                        className={cn(
                          "size-5 items-center justify-center",
                          canSelectMultiple && "rounded border border-foreground-muted",
                          isSelected && "border-foreground",
                        )}
                      >
                        {isSelected ? (
                          <SymbolView
                            name="checkmark"
                            size={15}
                            tintColorClassName="accent-foreground"
                          />
                        ) : null}
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            )}
          </View>
        ) : (
          <View className="gap-3">
            {createAndEnableEnvironments.length > 1 ? (
              <View className="gap-1.5">
                <Text textRole="label" className="font-t3-medium text-foreground">
                  <T>Environment</T>
                </Text>
                <View className="overflow-hidden rounded-xl border border-border-subtle bg-card">
                  {createAndEnableEnvironments.map((env, index) => {
                    const isSelected = selectedEnv?.environmentId === env.environmentId;
                    return (
                      <Pressable
                        key={env.environmentId}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: isSelected }}
                        accessibilityLabel={env.label}
                        disabled={isBusy || pendingCreated !== null}
                        onPress={() => {
                          setSelectedEnvIdOverride(env.environmentId);
                          setFolderDraft(null);
                          setSubmissionState(INITIAL_NEW_PROJECT_HUB_SUBMISSION_STATE);
                        }}
                        className={cn(
                          "min-h-[44px] flex-row items-center justify-between gap-2 px-3 py-2 active:opacity-70",
                          index > 0 && "border-t border-border-subtle",
                          isSelected && "bg-subtle",
                        )}
                      >
                        <Text
                          textRole="footnote"
                          numberOfLines={1}
                          className={cn(
                            "text-foreground",
                            isSelected ? "font-t3-semibold" : "font-t3-medium",
                          )}
                        >
                          {env.label}
                        </Text>
                        {isSelected ? (
                          <SymbolView
                            name="checkmark"
                            size={15}
                            tintColorClassName="accent-primary-text"
                          />
                        ) : null}
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}

            <View className="gap-1.5">
              <Text textRole="label" className="font-t3-medium text-foreground">
                <T>Project folder</T>
              </Text>
              <AppTextInput
                accessibilityLabel={gt`Project folder`}
                placeholder={defaultPath || "/path/to/project"}
                autoCapitalize="none"
                autoCorrect={false}
                editable={!isBusy && pendingCreated === null}
                value={pendingCreated ? pendingCreated.workspaceRoot : workspacePath}
                onChangeText={(value) => editFolder(null, value)}
              />
              {pendingCreated === null ? (
                <>
                  {paths.map(({ id, path }, index) => (
                    <View key={id} className="flex-row items-center gap-2">
                      <View className="min-w-0 flex-1">
                        <AppTextInput
                          accessibilityLabel={gt`Folder path`}
                          placeholder={gt`Folder path`}
                          autoCapitalize="none"
                          autoCorrect={false}
                          value={path}
                          editable={!isBusy}
                          onChangeText={(value) => editFolder(index, value)}
                        />
                      </View>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt`Remove folder`}
                        disabled={isBusy}
                        className="size-11 items-center justify-center active:opacity-70"
                        onPress={() => editFolder(index, null)}
                      >
                        <SymbolView
                          name="xmark"
                          size={16}
                          tintColorClassName="accent-foreground-muted"
                        />
                      </Pressable>
                    </View>
                  ))}
                  {paths.length < PROJECT_TRACKED_FOLDERS_MAX ? (
                    <Pressable
                      accessibilityRole="button"
                      disabled={isBusy}
                      accessibilityLabel={gt`Add another folder`}
                      className="min-h-[44px] flex-row items-center gap-1.5 self-start active:opacity-70"
                      onPress={() => editFolder(paths.length, "")}
                    >
                      <SymbolView name="plus" size={16} tintColorClassName="accent-foreground" />
                      <Text
                        textRole="footnote"
                        className="font-t3-medium text-foreground"
                      >{gt`Add another folder`}</Text>
                    </Pressable>
                  ) : null}
                </>
              ) : null}
            </View>
          </View>
        )}

        <View className="gap-1.5">
          <Text textRole="label" className="font-t3-medium text-foreground">
            <T>Goal (optional)</T>
          </Text>
          <AppTextInput
            accessibilityLabel={gt`Goal (optional)`}
            placeholder={gt`What should this Hub focus on?`}
            editable={!isBusy}
            value={goal}
            onChangeText={setGoal}
          />
        </View>

        {submissionState._tag === "enable_created_failed" ? (
          <View className="gap-1">
            <Text textRole="footnote" className="font-t3-semibold text-danger">
              <T>
                Project <Var>{submissionState.created.title}</Var> was created, but enabling its Hub
                failed
              </T>
            </Text>
            <ErrorBanner message={submissionState.message} />
          </View>
        ) : errorMessage !== null ? (
          <ErrorBanner message={errorMessage} />
        ) : null}

        <Button
          label={submitLabel}
          tone="primary"
          fullWidth
          disabled={!canSubmit}
          loading={isBusy}
          onPress={() => void handleSubmit()}
        />
      </ScrollView>
    </Sheet>
  );
}
