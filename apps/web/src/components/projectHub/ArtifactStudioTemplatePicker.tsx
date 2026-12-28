import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectArtifactContent, ProjectArtifactMeta } from "@t3tools/contracts/projectHub";
import { T, useGT, useMessages, Var } from "gt-react";
import { AlertTriangleIcon, CheckIcon, DatabaseIcon, LayoutTemplateIcon } from "lucide-react";
import { useState } from "react";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { toastManager } from "../ui/toast";
import { ARTIFACT_STUDIO_TEMPLATES, type ArtifactStudioTemplate } from "./artifactStudioTemplates";

const SEED_SAMPLE_CHANGE_NOTE = "Seeded sample JSON dataset from Artifact Studio template";

export function ArtifactStudioTemplatePicker({
  environmentId,
  projectId,
  existingArtifacts,
  onPublished,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly existingArtifacts: ReadonlyArray<ProjectArtifactMeta>;
  readonly onPublished: (published: ProjectArtifactContent) => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const canPublish = useAtomValue(
    serverEnvironment.projectHubArtifactPublish.permissionAtom(environmentId),
  );
  const publishArtifact = useAtomCommand(serverEnvironment.projectHubArtifactPublish, {
    reportFailure: false,
  });

  const [open, setOpen] = useState(false);
  const [includeSampleJson, setIncludeSampleJson] = useState(true);
  const [creatingTemplateId, setCreatingTemplateId] = useState<string | null>(null);

  if (!canPublish) {
    return null;
  }

  const activeArtifactsBySlug = new Map<string, ProjectArtifactMeta>();
  for (const artifact of existingArtifacts) {
    if (artifact.archivedAt === null) {
      activeArtifactsBySlug.set(artifact.slug.toLowerCase(), artifact);
    }
  }

  const handleCreateFromTemplate = async (template: ArtifactStudioTemplate) => {
    if (creatingTemplateId !== null) return;
    setCreatingTemplateId(template.id);

    let seededJson = false;

    if (includeSampleJson) {
      // Atomic server-side createIfAbsent ensures concurrent publishes or retries never overwrite an existing artifact.
      const sampleResult = await publishArtifact({
        environmentId,
        input: {
          projectId,
          slug: template.sampleDataset.slug,
          title: template.sampleDataset.title,
          kind: "json",
          summary: template.sampleDataset.summary,
          tags: [...template.sampleDataset.tags],
          content: template.sampleDataset.content,
          changeNote: SEED_SAMPLE_CHANGE_NOTE,
          createIfAbsent: true,
        },
      });
      if (sampleResult._tag !== "Success") {
        setCreatingTemplateId(null);
        toastManager.add({
          type: "error",
          title: gt`Failed to seed sample dataset`,
          description: formatEnvironmentQueryError(sampleResult.cause, resolveMessage),
        });
        return;
      }
      if (sampleResult.value.artifact.archivedAt !== null) {
        setCreatingTemplateId(null);
        toastManager.add({
          type: "error",
          title: gt`Companion dataset slug is already in use`,
          description: gt`Artifact ${{ slug: template.sampleDataset.slug }} is archived. Restore or rename it before seeding a sample JSON dataset.`,
        });
        return;
      }
      if (sampleResult.value.artifact.kind !== "json") {
        setCreatingTemplateId(null);
        toastManager.add({
          type: "error",
          title: gt`Companion dataset slug is already in use`,
          description: gt`Artifact ${{ slug: template.sampleDataset.slug }} already exists as ${{ kind: sampleResult.value.artifact.kind }}. Rename or remove it before seeding a sample JSON dataset.`,
        });
        return;
      }
      seededJson =
        !activeArtifactsBySlug.has(template.sampleDataset.slug.toLowerCase()) &&
        sampleResult.value.version.changeNote === SEED_SAMPLE_CHANGE_NOTE;
    }

    const dashboardResult = await publishArtifact({
      environmentId,
      input: {
        projectId,
        slug: template.slug,
        title: template.title,
        kind: "html",
        summary: template.summary,
        tags: [...template.tags],
        content: template.html,
        changeNote: "Created from Artifact Studio template",
      },
    });
    setCreatingTemplateId(null);

    if (dashboardResult._tag === "Success") {
      toastManager.add({
        type: "success",
        title: seededJson
          ? gt`Created ${{ title: dashboardResult.value.artifact.title }} with sample dataset`
          : gt`Created ${{ title: dashboardResult.value.artifact.title }}`,
      });
      onPublished(dashboardResult.value);
      setOpen(false);
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to create dashboard`,
        description: formatEnvironmentQueryError(dashboardResult.cause, resolveMessage),
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button size="sm" variant="outline" />}>
        <LayoutTemplateIcon />
        <T>Studio Templates</T>
      </DialogTrigger>

      <DialogPopup className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>Artifact Studio Templates</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Publish a live, sandboxed HTML dashboard bound to this Project Hub&apos;s Board tasks
              and versioned JSON artifacts.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="flex flex-col gap-3">
            <label className="flex cursor-pointer items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground">
              <Checkbox
                checked={includeSampleJson}
                onCheckedChange={(checked) => setIncludeSampleJson(checked === true)}
                aria-label={gt`Seed sample JSON dataset if missing`}
              />
              <span>
                <T>Seed companion sample JSON dataset when not already present</T>
              </span>
            </label>

            <div className="flex flex-col gap-2.5">
              {ARTIFACT_STUDIO_TEMPLATES.map((template) => {
                const isBusy = creatingTemplateId === template.id;
                const existingDashboard = activeArtifactsBySlug.get(template.slug.toLowerCase());
                const dashboardExists = existingDashboard?.kind === "html";
                const existingDataset = activeArtifactsBySlug.get(
                  template.sampleDataset.slug.toLowerCase(),
                );
                const datasetExistsJson = existingDataset?.kind === "json";
                const datasetKindConflict =
                  existingDataset !== undefined && existingDataset.kind !== "json";
                return (
                  <div
                    key={template.id}
                    className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3.5"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-sm font-semibold text-foreground">
                            {resolveMessage(template.label)}
                          </span>
                          <Badge variant="secondary" size="sm">
                            {resolveMessage(template.categoryLabel)}
                          </Badge>
                          {dashboardExists ? (
                            <Badge variant="outline" size="sm">
                              <CheckIcon className="size-3" />
                              <T>New version</T>
                            </Badge>
                          ) : null}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {resolveMessage(template.description)}
                        </p>
                      </div>

                      <Button
                        size="sm"
                        variant="default"
                        disabled={creatingTemplateId !== null}
                        onClick={() => void handleCreateFromTemplate(template)}
                      >
                        {isBusy ? <T>Creating...</T> : <T>Use Template</T>}
                      </Button>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <span className="font-mono">{template.slug}</span>
                      <span className="inline-flex items-center gap-1">
                        <DatabaseIcon className="size-3" />
                        <span className="font-mono">{template.sampleDataset.slug}</span>
                        {datasetExistsJson ? (
                          <span>
                            (<T>existing</T>)
                          </span>
                        ) : datasetKindConflict ? (
                          <span className="inline-flex items-center gap-1 text-warning-foreground">
                            <AlertTriangleIcon className="size-3" />
                            {gt`used by ${{ kind: existingDataset.kind }}`}
                          </span>
                        ) : (
                          <span>
                            (
                            <T>
                              sample <Var>JSON</Var>
                            </T>
                            )
                          </span>
                        )}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </DialogPanel>

        <DialogFooter>
          <DialogClose render={<Button variant="outline" disabled={creatingTemplateId !== null} />}>
            <T>Close</T>
          </DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
