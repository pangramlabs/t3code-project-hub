import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  mapAtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ProjectIconOverride } from "@t3tools/contracts/project";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { PencilIcon, RotateCcwIcon, SettingsIcon } from "lucide-react";
import { lazy, Suspense, useId, useState } from "react";

import { refreshProjectFaviconUrl } from "../../state/assets";
import { projectEnvironment } from "../../state/projects";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import type { Project } from "../../types";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { defaultProjectIcon, hasDefaultProjectIcon } from "../settings/ProjectSettingsPanel.logic";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { toastManager } from "../ui/toast";

const ProjectIconPickerDialog = lazy(() =>
  import("../settings/ProjectIconPickerDialog").then((module) => ({
    default: module.ProjectIconPickerDialog,
  })),
);

export function ProjectHubIdentityPopover({
  project,
  projectName,
  fallbackProjects,
  projectSettingsKey,
  projectSettingsCheckoutKey = null,
}: {
  readonly project: Project;
  readonly projectName: string;
  readonly fallbackProjects?: ReadonlyArray<ProjectFaviconProject> | undefined;
  readonly projectSettingsKey: string | null;
  readonly projectSettingsCheckoutKey?: string | null | undefined;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const canEditProject = useEnvironmentScope(project.environmentId, AuthOrchestrationOperateScope);
  const updateProject = useOrchestrationCommand(projectEnvironment.update, {
    reportFailure: false,
  });
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const [savingIcon, setSavingIcon] = useState(false);

  const reportFailure = (title: string, cause: unknown) => {
    toastManager.add({
      type: "error",
      title,
      description:
        cause instanceof Error
          ? (thrownErrorMessage(cause, resolveMessage) ?? cause.message)
          : gt`An error occurred.`,
    });
  };

  const applyIconUpdate = async (
    update: {
      readonly faviconPath: string | null;
      readonly projectIcon: ProjectIconOverride | null;
    },
    refreshFavicon: boolean,
  ) => {
    if (savingIcon) return;
    if (!readEnvironmentScope(project.environmentId, AuthOrchestrationOperateScope)) {
      toastManager.add({
        type: "error",
        title: gt`Failed to update project icon`,
        description: gt`This connection cannot change this project.`,
      });
      return;
    }
    setSavingIcon(true);
    const result = mapAtomCommandResult(
      await updateProject({
        environmentId: project.environmentId,
        input: {
          projectId: project.id,
          ...update,
        },
      }),
      () => undefined,
    );
    setSavingIcon(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(gt`Failed to update project icon`, squashAtomCommandFailure(result));
      }
      return;
    }
    if (refreshFavicon) {
      refreshProjectFaviconUrl({
        environmentId: project.environmentId,
        cwd: project.workspaceRoot,
        faviconPath: update.faviconPath,
      });
    }
  };

  const handleRename = async (nextTitle: string): Promise<boolean> => {
    const trimmed = nextTitle.trim();
    if (!trimmed) {
      toastManager.add({ type: "warning", title: gt`Project title cannot be empty` });
      return false;
    }
    if (trimmed === project.title && project.hasCustomTitle === true) {
      setPopoverOpen(false);
      return true;
    }
    if (!readEnvironmentScope(project.environmentId, AuthOrchestrationOperateScope)) {
      toastManager.add({
        type: "error",
        title: gt`Failed to rename project`,
        description: gt`This connection cannot change this project.`,
      });
      return false;
    }
    const result = mapAtomCommandResult(
      await updateProject({
        environmentId: project.environmentId,
        input: {
          projectId: project.id,
          title: trimmed,
        },
      }),
      () => undefined,
    );
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(gt`Failed to rename project`, squashAtomCommandFailure(result));
      }
      return false;
    }
    setPopoverOpen(false);
    return true;
  };

  return (
    <>
      <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
        <div className="grid min-w-0 grid-cols-1">
          <PopoverTrigger
            aria-label={gt`Customize ${{ project: projectName }}`}
            title={gt`Rename or change project icon`}
            render={<Button size="xs" variant="ghost" />}
          >
            <ProjectFavicon
              project={project}
              {...(fallbackProjects ? { fallbackProjects } : {})}
              monogramTitle={projectName}
              className="size-4 shrink-0"
            />
            <span className="min-w-0 max-w-44 truncate">{projectName}</span>
            <PencilIcon aria-hidden="true" className="size-3 shrink-0 opacity-50" />
          </PopoverTrigger>
        </div>
        <PopoverPopup align="start" width="sm">
          <ProjectHubIdentityPopoverBody
            project={project}
            projectName={projectName}
            fallbackProjects={fallbackProjects}
            projectSettingsKey={projectSettingsKey}
            projectSettingsCheckoutKey={projectSettingsCheckoutKey}
            canEditProject={canEditProject}
            savingIcon={savingIcon}
            onChooseIcon={() => {
              setPopoverOpen(false);
              setIconPickerOpen(true);
            }}
            onResetIcon={() => void applyIconUpdate(defaultProjectIcon(project), true)}
            onRename={handleRename}
            onClose={() => setPopoverOpen(false)}
          />
        </PopoverPopup>
      </Popover>

      {iconPickerOpen && canEditProject ? (
        <Suspense fallback={null}>
          <ProjectIconPickerDialog
            current={project.projectIcon ?? null}
            projectName={project.title}
            open
            onOpenChange={setIconPickerOpen}
            onSelect={(icon) =>
              void applyIconUpdate({ faviconPath: null, projectIcon: icon }, false)
            }
          />
        </Suspense>
      ) : null}
    </>
  );
}

function ProjectHubIdentityPopoverBody({
  project,
  projectName,
  fallbackProjects,
  projectSettingsKey,
  projectSettingsCheckoutKey,
  canEditProject,
  savingIcon,
  onChooseIcon,
  onResetIcon,
  onRename,
  onClose,
}: {
  readonly project: Project;
  readonly projectName: string;
  readonly fallbackProjects?: ReadonlyArray<ProjectFaviconProject> | undefined;
  readonly projectSettingsKey: string | null;
  readonly projectSettingsCheckoutKey: string | null;
  readonly canEditProject: boolean;
  readonly savingIcon: boolean;
  readonly onChooseIcon: () => void;
  readonly onResetIcon: () => void;
  readonly onRename: (nextTitle: string) => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const inputId = useId();
  const [nameDraft, setNameDraft] = useState(project.title);
  const [savingName, setSavingName] = useState(false);

  const canResetIcon = !hasDefaultProjectIcon(project);
  const trimmedDraft = nameDraft.trim();
  const canSaveName =
    canEditProject &&
    !savingName &&
    trimmedDraft.length > 0 &&
    (trimmedDraft !== project.title || project.hasCustomTitle !== true);

  const submitName = async () => {
    if (!canEditProject || savingName) return;
    setSavingName(true);
    await onRename(nameDraft);
    setSavingName(false);
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2.5">
        <ProjectFavicon
          project={project}
          {...(fallbackProjects ? { fallbackProjects } : {})}
          monogramTitle={projectName}
          className="size-8 shrink-0"
        />
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="xs"
            variant="outline"
            disabled={!canEditProject || savingIcon}
            onClick={onChooseIcon}
          >
            <T>Choose icon</T>
          </Button>
          {canResetIcon ? (
            <Button
              size="icon-xs"
              variant="ghost"
              disabled={!canEditProject || savingIcon}
              aria-label={gt`Reset project icon to default`}
              title={gt`Reset project icon to default`}
              onClick={onResetIcon}
            >
              <RotateCcwIcon className="size-3.5" />
            </Button>
          ) : null}
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor={inputId} className="text-xs font-medium text-muted-foreground">
          <T>Project name</T>
        </label>
        <div className="flex items-center gap-1.5">
          <div className="min-w-0 flex-1">
            <Input
              id={inputId}
              size="sm"
              aria-label={gt`Project name`}
              disabled={!canEditProject || savingName}
              value={nameDraft}
              onChange={(event) => setNameDraft(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Enter") {
                  event.preventDefault();
                  void submitName();
                }
              }}
            />
          </div>
          <Button size="sm" disabled={!canSaveName} onClick={() => void submitName()}>
            <T>Save</T>
          </Button>
        </div>
      </div>

      {!canEditProject ? (
        <p className="text-xs text-muted-foreground">
          <T>This connection cannot change this project.</T>
        </p>
      ) : null}

      {projectSettingsKey !== null ? (
        <div className="border-t border-border pt-2">
          <Button
            size="xs"
            variant="ghost"
            onClick={onClose}
            render={
              <Link
                to="/settings/projects"
                search={{
                  project: projectSettingsKey,
                  machine: project.environmentId,
                  ...(projectSettingsCheckoutKey !== null
                    ? { checkout: projectSettingsCheckoutKey }
                    : {}),
                }}
              />
            }
          >
            <SettingsIcon className="size-3.5" />
            <T>Project settings</T>
          </Button>
        </div>
      ) : null}
    </div>
  );
}
