import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectArtifactContent, ProjectArtifactMeta } from "@t3tools/contracts/projectHub";
import {
  PROJECT_ARTIFACT_CANVAS_MIME_TYPE,
  type B3CanvasTemplate,
} from "@t3tools/contracts/projectHubCanvas";
import { createCanvasTemplate } from "@t3tools/shared/canvasSchema";
import { msg, type Msg, T, useGT, useMessages } from "gt-react";
import {
  FlaskConicalIcon,
  GitBranchIcon,
  LayoutDashboardIcon,
  PenToolIcon,
  SquareDashedIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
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
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { slugifyTitle } from "./projectHubUtils";

interface CanvasStarterOption {
  readonly id: B3CanvasTemplate;
  readonly label: string | Msg;
  readonly badge: string | Msg;
  readonly description: string | Msg;
  readonly defaultTitle: string | Msg;
  readonly defaultSlug: string;
  readonly icon: ReactNode;
}

const CANVAS_STARTERS: ReadonlyArray<CanvasStarterOption> = [
  {
    id: "blank",
    label: msg({ context: "canvas starter template" })`Blank Canvas`,
    badge: msg({ context: "canvas starter category" })`Freeform`,
    description: msg(
      "Start with an empty infinite canvas for sketching, diagrams, or whiteboarding.",
    ),
    defaultTitle: msg({ context: "default canvas title" })`Untitled Canvas`,
    defaultSlug: "canvas",
    icon: <SquareDashedIcon className="size-4 text-muted-foreground" />,
  },
  {
    id: "freeform",
    label: msg({ context: "canvas starter template" })`FigJam Planning`,
    badge: msg({ context: "canvas starter category" })`Planning`,
    description: msg(
      "Three planning frames (Goals & Context, This Week Focus, Parking Lot) with starter cards and stickies.",
    ),
    defaultTitle: msg({ context: "default canvas title" })`Planning Board`,
    defaultSlug: "planning-board",
    icon: <LayoutDashboardIcon className="size-4 text-muted-foreground" />,
  },
  {
    id: "experiment_board",
    label: msg({ context: "canvas starter template" })`Experiment Board`,
    badge: msg({ context: "canvas starter category" })`Research`,
    description: msg(
      "Structured experiment lanes for backbones, training recipes, and active runs with key-value metric fields.",
    ),
    defaultTitle: msg({ context: "default canvas title" })`Experiment Board`,
    defaultSlug: "experiment-board",
    icon: <FlaskConicalIcon className="size-4 text-muted-foreground" />,
  },
  {
    id: "dag",
    label: msg({ context: "canvas starter template" })`Agent DAG`,
    badge: msg({ context: "canvas starter category" })`Architecture`,
    description: msg(
      "Stage-grouped directed pipeline with connected nodes and status indicators ready for auto-layout.",
    ),
    defaultTitle: msg({ context: "default canvas title" })`Agent Pipeline DAG`,
    defaultSlug: "agent-pipeline-dag",
    icon: <GitBranchIcon className="size-4 text-muted-foreground" />,
  },
];

function findUniqueSlug(
  baseSlug: string,
  existingArtifacts: ReadonlyArray<ProjectArtifactMeta>,
): string {
  const taken = new Set(
    existingArtifacts.filter((a) => a.archivedAt === null).map((a) => a.slug.toLowerCase()),
  );
  if (!taken.has(baseSlug.toLowerCase())) return baseSlug;
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${baseSlug}-${i}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${baseSlug}-${Date.now().toString(36).slice(-4)}`;
}

export function ArtifactCanvasTemplateDialog({
  environmentId,
  projectId,
  existingArtifacts,
  supportsCanvas,
  autoOpen = false,
  onAutoOpenConsumed,
  onCreated,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly existingArtifacts: ReadonlyArray<ProjectArtifactMeta>;
  readonly supportsCanvas: boolean;
  readonly autoOpen?: boolean | undefined;
  readonly onAutoOpenConsumed?: (() => void) | undefined;
  readonly onCreated: (published: ProjectArtifactContent) => void;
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
  const [selectedTemplate, setSelectedTemplate] = useState<B3CanvasTemplate>("freeform");
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [creating, setCreating] = useState(false);

  const handleAutoOpen = useStableCallback(() => {
    onAutoOpenConsumed?.();
    if (!canPublish || !supportsCanvas) return;
    setOpen(true);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Consumes one-shot Command Palette requests to open the New Canvas dialog.
  useEffect(() => {
    if (!autoOpen) return;
    handleAutoOpen();
  }, [autoOpen, handleAutoOpen]);

  if (!canPublish || !supportsCanvas) {
    return null;
  }

  const activeStarter =
    CANVAS_STARTERS.find((item) => item.id === selectedTemplate) ?? CANVAS_STARTERS[0]!;
  const resolvedDefaultTitle = resolveMessage(activeStarter.defaultTitle);
  const effectiveTitle = title.trim() || resolvedDefaultTitle;
  const effectiveSlug =
    slug.trim() ||
    findUniqueSlug(slugifyTitle(effectiveTitle) || activeStarter.defaultSlug, existingArtifacts);

  const handleCreate = async () => {
    if (creating) return;
    setCreating(true);
    const starterDoc = createCanvasTemplate(selectedTemplate);
    const result = await publishArtifact({
      environmentId,
      input: {
        projectId,
        slug: effectiveSlug,
        title: effectiveTitle,
        kind: "canvas",
        mimeType: PROJECT_ARTIFACT_CANVAS_MIME_TYPE,
        summary: resolveMessage(activeStarter.description),
        tags: ["canvas", selectedTemplate],
        content: JSON.stringify(starterDoc),
        changeNote: `Created from ${selectedTemplate} canvas starter`,
      },
    });
    setCreating(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Created canvas ${{ title: result.value.artifact.title }}`,
      });
      setTitle("");
      setSlug("");
      setOpen(false);
      onCreated(result.value);
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to create canvas`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button size="sm" variant="outline" />}>
        <PenToolIcon />
        <T>New Canvas</T>
      </DialogTrigger>

      <DialogPopup className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>New Interactive Canvas</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Choose a starter layout for your infinite canvas artifact. You can edit freely,
              auto-layout, diff versions, and send stickies or proposals to the Coordinator.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="flex flex-col gap-3">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">
                  <T>Canvas title</T>
                </span>
                <Input
                  size="sm"
                  value={title}
                  placeholder={resolvedDefaultTitle}
                  aria-label={gt`Canvas title`}
                  onChange={(event) => {
                    setTitle(event.target.value);
                  }}
                />
              </div>
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">
                  <T>Slug</T>
                </span>
                <Input
                  size="sm"
                  font="mono"
                  dir="ltr"
                  value={slug}
                  placeholder={effectiveSlug}
                  aria-label={gt`Canvas slug`}
                  onChange={(event) => setSlug(event.target.value)}
                />
              </div>
            </div>

            <div
              className="grid grid-cols-1 gap-2 sm:grid-cols-2"
              role="radiogroup"
              aria-label={gt`Canvas starter template`}
            >
              {CANVAS_STARTERS.map((starter) => {
                const isSelected = selectedTemplate === starter.id;
                return (
                  <button
                    key={starter.id}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    onClick={() => setSelectedTemplate(starter.id)}
                    className={`flex cursor-pointer flex-col gap-1.5 rounded-lg border p-3 text-left transition-colors ${
                      isSelected
                        ? "border-primary bg-accent/60"
                        : "border-border bg-card hover:bg-accent/30"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        {starter.icon}
                        <span className="text-sm font-semibold text-foreground">
                          {resolveMessage(starter.label)}
                        </span>
                      </div>
                      <Badge variant="secondary" size="sm">
                        {resolveMessage(starter.badge)}
                      </Badge>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {resolveMessage(starter.description)}
                    </p>
                  </button>
                );
              })}
            </div>
          </div>
        </DialogPanel>

        <DialogFooter>
          <DialogClose render={<Button variant="outline" disabled={creating} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button disabled={creating} onClick={() => void handleCreate()}>
            {creating ? <T>Creating...</T> : <T>Create Canvas</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
