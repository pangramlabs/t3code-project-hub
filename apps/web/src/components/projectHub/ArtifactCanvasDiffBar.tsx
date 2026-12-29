import { RegistryContext } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectArtifactContent, ProjectArtifactVersion } from "@t3tools/contracts/projectHub";
import type {
  B3CanvasDocumentV1,
  CanvasDiffBucket,
  CanvasDiffFieldChange,
  CanvasDiffResult,
} from "@t3tools/contracts/projectHubCanvas";
import { computeCanvasDiff } from "@t3tools/shared/canvasDiff";
import { validateCanvasDocument } from "@t3tools/shared/canvasSchema";
import { renderCanvasToSvg } from "@t3tools/shared/canvasSvg";
import { diffWords } from "diff";
import { msg, type Msg, T, useGT, useMessages, Var } from "gt-react";
import {
  Columns2Icon,
  LayersIcon,
  RotateCcwIcon,
  ZoomInIcon,
  ZoomOutIcon,
  MaximizeIcon,
} from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import type { CanvasThemeMode } from "./canvasExcalidrawAdapter";
import { formatHubTimestamp } from "./projectHubUtils";

const BUCKET_LABELS: Readonly<Record<CanvasDiffBucket, string | Msg>> = {
  added: msg({ context: "canvas diff bucket" })`Added`,
  removed: msg({ context: "canvas diff bucket" })`Removed`,
  content_changed: msg({ context: "canvas diff bucket" })`Edited`,
  reconnected: msg({ context: "canvas diff bucket" })`Reconnected`,
  frame_changed: msg({ context: "canvas diff bucket" })`Moved frame`,
  geometry_only: msg({ context: "canvas diff bucket" })`Layout move`,
  unchanged: msg({ context: "canvas diff bucket" })`Unchanged`,
};

function bucketBadgeVariant(
  bucket: CanvasDiffBucket,
): "success" | "destructive" | "warning" | "info" | "secondary" {
  switch (bucket) {
    case "added":
      return "success";
    case "removed":
      return "destructive";
    case "content_changed":
      return "warning";
    case "reconnected":
    case "frame_changed":
      return "info";
    case "geometry_only":
    case "unchanged":
      return "secondary";
  }
}

function findLastNamedBaseVersion(
  versions: ReadonlyArray<ProjectArtifactVersion>,
  toVersion: number,
): number | null {
  const sorted = [...versions].toSorted((a, b) => b.version - a.version);
  for (const ver of sorted) {
    if (ver.version >= toVersion) continue;
    const note = ver.changeNote?.trim() ?? "";
    if (note.length > 0 && !note.toLowerCase().startsWith("auto-checkpoint")) {
      return ver.version;
    }
  }
  return null;
}

function findBeforeLastAgentEditVersion(
  versions: ReadonlyArray<ProjectArtifactVersion>,
  toVersion: number,
): number | null {
  const sorted = [...versions].toSorted((a, b) => b.version - a.version);
  const lastAgentIndex = sorted.findIndex(
    (ver) =>
      ver.version <= toVersion && (ver.createdByThreadId !== null || ver.createdByRunId !== null),
  );
  if (lastAgentIndex === -1) return null;
  const previous = sorted[lastAgentIndex + 1];
  return previous ? previous.version : null;
}

function formatDiffValue(val: unknown): string {
  if (val === null || val === undefined) return "-";
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

function FieldChangeDiffRow({ change }: { readonly change: CanvasDiffFieldChange }) {
  const beforeStr = formatDiffValue(change.before);
  const afterStr = formatDiffValue(change.after);
  const isProse =
    (change.field === "title" || change.field === "body" || change.field === "text") &&
    typeof change.before === "string" &&
    typeof change.after === "string";

  const wordParts = isProse
    ? (() => {
        let offset = 0;
        return diffWords(beforeStr, afterStr).map((part) => {
          const key = `${offset}:${part.added ? "a" : part.removed ? "r" : "u"}`;
          offset += part.value.length;
          return { key, part };
        });
      })()
    : [];

  return (
    <div className="flex flex-col gap-0.5 text-2xs">
      <span className="font-mono text-muted-foreground">{change.field}</span>
      {isProse ? (
        <div className="break-words rounded bg-muted/40 px-1.5 py-1 text-foreground">
          {wordParts.map(({ key, part }) => (
            <span
              key={key}
              className={
                part.added
                  ? "rounded-xs bg-diff-addition/20 px-0.5 text-foreground"
                  : part.removed
                    ? "rounded-xs bg-diff-deletion/20 px-0.5 text-destructive line-through"
                    : undefined
              }
            >
              {part.value}
            </span>
          ))}
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1 break-all font-mono text-2xs">
          <span className="rounded-xs bg-diff-deletion/15 px-1 text-destructive line-through">
            {beforeStr}
          </span>
          <span className="text-muted-foreground">→</span>
          <span className="rounded-xs bg-diff-addition/20 px-1 text-foreground">{afterStr}</span>
        </div>
      )}
    </div>
  );
}

function SvgCanvasPreview({
  svgMarkup,
  zoom,
  highlightedElementId,
}: {
  readonly svgMarkup: string;
  readonly zoom: number;
  readonly highlightedElementId: string | null;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Safely renders deterministic SVG produced by renderCanvasToSvg and scrolls/highlights the selected diff item in the DOM.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const parser = new DOMParser();
    const parsed = parser.parseFromString(svgMarkup, "image/svg+xml");
    const svgEl = parsed.documentElement;
    if (svgEl && svgEl.nodeName.toLowerCase() === "svg") {
      container.replaceChildren(document.importNode(svgEl, true));
    }
  }, [svgMarkup]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Highlights and pans the selected changelog item's SVG group into view.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !highlightedElementId) return;
    const escaped = CSS.escape(highlightedElementId);
    const target = container.querySelector<SVGGElement>(
      `g[data-id="${escaped}"], g[data-removed-id="${escaped}"], g[data-removed-edge-id="${escaped}"]`,
    );
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
    }
  }, [highlightedElementId]);

  return (
    <div className="min-h-0 flex-1 overflow-auto p-4">
      <div
        ref={containerRef}
        className="inline-block origin-top-left"
        style={{ transform: `scale(${zoom})` }}
      />
    </div>
  );
}

export interface ArtifactCanvasDiffBarProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly loaded: ProjectArtifactContent;
  readonly currentDocument: B3CanvasDocumentV1;
  readonly versions: ReadonlyArray<ProjectArtifactVersion>;
  readonly theme: CanvasThemeMode;
  readonly canRestore: boolean;
  readonly restoring: boolean;
  readonly onRestoreVersion: (
    versionNumber: number,
    historicalDoc: B3CanvasDocumentV1,
  ) => Promise<void>;
}

export function ArtifactCanvasDiffBar({
  environmentId,
  projectId,
  loaded,
  currentDocument,
  versions,
  theme,
  canRestore,
  restoring,
  onRestoreVersion,
}: ArtifactCanvasDiffBarProps) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const registry = useContext(RegistryContext);

  const sortedVersions = [...versions].toSorted((a, b) => b.version - a.version);
  const latestVer = sortedVersions[0]?.version ?? loaded.artifact.currentVersion;
  const prevVer = sortedVersions[1]?.version ?? latestVer;

  const [fromVersion, setFromVersion] = useState<number>(prevVer);
  const [toVersion, setToVersion] = useState<number>(latestVer);
  // Decision spec: "Hide layout-only moves" is ON by default.
  const [hideGeometryOnly, setHideGeometryOnly] = useState(true);
  const [viewLayout, setViewLayout] = useState<"overlay" | "split">("overlay");
  const [zoom, setZoom] = useState(1);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);

  const [diffState, setDiffState] = useState<{
    readonly key: string;
    readonly fromDoc: B3CanvasDocumentV1 | null;
    readonly toDoc: B3CanvasDocumentV1 | null;
    readonly diff: CanvasDiffResult | null;
    readonly error: string | null;
  }>({
    key: "",
    fromDoc: null,
    toDoc: null,
    diff: null,
    error: null,
  });

  const requestKey = `${loaded.artifact.id}:${fromVersion}:${toVersion}:${hideGeometryOnly ? "1" : "0"}`;
  const isLoading = diffState.key !== requestKey;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loads historical canvas versions and computes semantic/visual diff via server RPC (with local fallback).
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const readDoc = async (version: number): Promise<B3CanvasDocumentV1 | null> => {
        if (version === loaded.version.version) {
          return currentDocument;
        }
        const res = await runAtomCommand(
          registry,
          serverEnvironment.projectHubArtifactRead,
          {
            environmentId,
            input: {
              projectId,
              artifactIdOrSlug: loaded.artifact.id,
              version,
            },
          },
          { reportFailure: false },
        );
        if (res._tag !== "Success") return null;
        const validated = validateCanvasDocument(res.value.content);
        return validated.ok ? validated.document : null;
      };

      const [fromDoc, toDoc, rpcDiffRes] = await Promise.all([
        readDoc(fromVersion),
        readDoc(toVersion),
        runAtomCommand(
          registry,
          serverEnvironment.projectHubCanvasDiff,
          {
            environmentId,
            input: {
              projectId,
              artifactId: loaded.artifact.id,
              fromVersion,
              toVersion,
              hideGeometryOnly,
            },
          },
          { reportFailure: false },
        ),
      ]);

      if (cancelled) return;
      if (fromDoc === null || toDoc === null) {
        setDiffState({
          key: requestKey,
          fromDoc,
          toDoc,
          diff: null,
          error: gt`Unable to load selected canvas versions for comparison.`,
        });
        return;
      }

      const diffResult =
        rpcDiffRes._tag === "Success"
          ? rpcDiffRes.value.diff
          : computeCanvasDiff(fromDoc, toDoc, { hideGeometryOnly });

      setDiffState({
        key: requestKey,
        fromDoc,
        toDoc,
        diff: diffResult,
        error: null,
      });
    })();

    return () => {
      cancelled = true;
    };
  }, [
    currentDocument,
    environmentId,
    fromVersion,
    gt,
    hideGeometryOnly,
    loaded.artifact.id,
    loaded.version.version,
    projectId,
    registry,
    requestKey,
    toVersion,
  ]);

  const lastNamedVersion = findLastNamedBaseVersion(versions, toVersion);
  const beforeLastAgentVersion = findBeforeLastAgentEditVersion(versions, toVersion);
  const diff = diffState.key === requestKey ? diffState.diff : null;
  const fromDoc = diffState.key === requestKey ? diffState.fromDoc : null;
  const toDoc = diffState.key === requestKey ? diffState.toDoc : null;
  const error = diffState.key === requestKey ? diffState.error : null;

  const overlaySvg =
    toDoc && diff ? renderCanvasToSvg(toDoc, { theme, diff, maxWidthPx: 1600 }) : null;
  const fromSvg =
    fromDoc && viewLayout === "split"
      ? renderCanvasToSvg(fromDoc, { theme, maxWidthPx: 1400 })
      : null;

  const visibleGroups = (diff?.frameGroups ?? []).filter((group) =>
    group.items.some((item) => item.bucket !== "unchanged"),
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card/50 px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-muted-foreground">
              <T>Compare</T>
            </span>
            <Select
              value={String(fromVersion)}
              onValueChange={(value) => {
                if (value !== null) setFromVersion(Number.parseInt(value, 10));
              }}
            >
              <SelectTrigger size="xs" aria-label={gt`Base version`}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {sortedVersions.map((ver) => (
                  <SelectItem key={ver.id} value={String(ver.version)}>
                    {`v${ver.version}${ver.changeNote ? ` · ${ver.changeNote.slice(0, 28)}` : ` (${formatHubTimestamp(ver.createdAt, resolveMessage)})`}`}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <span className="text-xs text-muted-foreground">→</span>
            <Select
              value={String(toVersion)}
              onValueChange={(value) => {
                if (value !== null) setToVersion(Number.parseInt(value, 10));
              }}
            >
              <SelectTrigger size="xs" aria-label={gt`Target version`}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {sortedVersions.map((ver) => (
                  <SelectItem key={ver.id} value={String(ver.version)}>
                    {`v${ver.version}${ver.changeNote ? ` · ${ver.changeNote.slice(0, 28)}` : ` (${formatHubTimestamp(ver.createdAt, resolveMessage)})`}`}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>

          {lastNamedVersion !== null ? (
            <Button
              size="xs"
              variant={fromVersion === lastNamedVersion ? "secondary" : "ghost"}
              onClick={() => setFromVersion(lastNamedVersion)}
            >
              <T>Since last named version</T>
            </Button>
          ) : null}

          {beforeLastAgentVersion !== null ? (
            <Button
              size="xs"
              variant={fromVersion === beforeLastAgentVersion ? "secondary" : "ghost"}
              onClick={() => setFromVersion(beforeLastAgentVersion)}
            >
              <T>Before last agent edit</T>
            </Button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-foreground">
            <Switch
              size="sm"
              checked={hideGeometryOnly}
              onCheckedChange={setHideGeometryOnly}
              aria-label={gt`Hide layout-only moves`}
            />
            <span>
              <T>Hide layout-only moves</T>
            </span>
          </label>

          <div
            className="flex items-center gap-0.5"
            role="group"
            aria-label={gt`Diff display mode`}
          >
            <Button
              size="xs"
              variant={viewLayout === "overlay" ? "secondary" : "ghost"}
              aria-pressed={viewLayout === "overlay"}
              onClick={() => setViewLayout("overlay")}
            >
              <LayersIcon />
              <T>Overlay</T>
            </Button>
            <Button
              size="xs"
              variant={viewLayout === "split" ? "secondary" : "ghost"}
              aria-pressed={viewLayout === "split"}
              onClick={() => setViewLayout("split")}
            >
              <Columns2Icon />
              <T>Side-by-Side</T>
            </Button>
          </div>

          <div className="flex items-center gap-0.5">
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Zoom out`}
              onClick={() =>
                setZoom((prev) => Math.max(0.4, Math.round((prev - 0.15) * 100) / 100))
              }
            >
              <ZoomOutIcon />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Reset zoom`}
              onClick={() => setZoom(1)}
            >
              <MaximizeIcon />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Zoom in`}
              onClick={() =>
                setZoom((prev) => Math.min(2.5, Math.round((prev + 0.15) * 100) / 100))
              }
            >
              <ZoomInIcon />
            </Button>
          </div>

          {canRestore && fromDoc && fromVersion !== latestVer ? (
            <Button
              size="xs"
              variant="outline"
              disabled={restoring}
              onClick={() => void onRestoreVersion(fromVersion, fromDoc)}
            >
              <RotateCcwIcon />
              {restoring ? (
                <T>Restoring...</T>
              ) : (
                <T>
                  Restore v<Var>{fromVersion}</Var>
                </T>
              )}
            </Button>
          ) : null}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
          {isLoading ? (
            <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
              <Spinner size="sm" />
              <T>Computing canvas diff...</T>
            </div>
          ) : error ? (
            <div className="m-4 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive-foreground">
              {error}
            </div>
          ) : viewLayout === "split" && fromSvg && overlaySvg ? (
            <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-border lg:grid-cols-2 lg:divide-x lg:divide-y-0">
              <div className="flex min-h-0 flex-col">
                <div className="border-b border-border px-3 py-1.5 text-xs font-medium text-muted-foreground">
                  <T>
                    Before · v<Var>{fromVersion}</Var>
                  </T>
                </div>
                <SvgCanvasPreview
                  svgMarkup={fromSvg}
                  zoom={zoom}
                  highlightedElementId={highlightedId}
                />
              </div>
              <div className="flex min-h-0 flex-col">
                <div className="border-b border-border px-3 py-1.5 text-xs font-medium text-muted-foreground">
                  <T>
                    After · v<Var>{toVersion}</Var>
                  </T>
                </div>
                <SvgCanvasPreview
                  svgMarkup={overlaySvg}
                  zoom={zoom}
                  highlightedElementId={highlightedId}
                />
              </div>
            </div>
          ) : overlaySvg ? (
            <SvgCanvasPreview
              svgMarkup={overlaySvg}
              zoom={zoom}
              highlightedElementId={highlightedId}
            />
          ) : null}
        </div>

        <aside
          aria-label={gt`Semantic changelog`}
          className="flex h-64 min-h-0 w-full shrink-0 flex-col border-t border-border bg-background/40 lg:h-full lg:w-80 lg:border-t-0 lg:border-l"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-border px-3 py-2">
            <span className="text-xs font-semibold text-foreground">
              <T>Semantic changelog</T>
            </span>
            {diff ? (
              <div className="flex flex-wrap items-center gap-1">
                {diff.visibleCounts.added > 0 ? (
                  <Badge variant="success" size="sm">
                    +{diff.visibleCounts.added}
                  </Badge>
                ) : null}
                {diff.visibleCounts.removed > 0 ? (
                  <Badge variant="destructive" size="sm">
                    -{diff.visibleCounts.removed}
                  </Badge>
                ) : null}
                {diff.visibleCounts.content_changed > 0 ? (
                  <Badge variant="warning" size="sm">
                    ~{diff.visibleCounts.content_changed}
                  </Badge>
                ) : null}
                {diff.visibleCounts.reconnected + diff.visibleCounts.frame_changed > 0 ? (
                  <Badge variant="info" size="sm">
                    ⇄{diff.visibleCounts.reconnected + diff.visibleCounts.frame_changed}
                  </Badge>
                ) : null}
              </div>
            ) : null}
          </div>

          <ScrollArea className="min-h-0 flex-1">
            <div className="flex flex-col gap-3 p-3">
              {diff && hideGeometryOnly && diff.counts.geometry_only > 0 ? (
                <p className="text-2xs text-muted-foreground">
                  <T>
                    <Var>{diff.counts.geometry_only}</Var> layout-only move(s) hidden.
                  </T>
                </p>
              ) : null}

              {visibleGroups.length === 0 ? (
                <p className="py-6 text-center text-xs text-muted-foreground">
                  {diff && diff.counts.geometry_only > 0 && hideGeometryOnly ? (
                    <T>No semantic changes between these versions (only layout moves).</T>
                  ) : (
                    <T>No differences between selected versions.</T>
                  )}
                </p>
              ) : (
                visibleGroups.map((group) => {
                  const changedItems = group.items.filter((item) => item.bucket !== "unchanged");
                  return (
                    <div key={group.frameId ?? "__ungrouped__"} className="flex flex-col gap-1.5">
                      <span className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                        {group.frameTitle}
                      </span>
                      <div className="flex flex-col divide-y divide-border border-t border-border">
                        {changedItems.map((item) => {
                          const isHighlighted = highlightedId === item.id;
                          return (
                            <button
                              key={item.id}
                              type="button"
                              onClick={() => setHighlightedId(item.id)}
                              className={`flex w-full cursor-pointer flex-col gap-1.5 px-2 py-2 text-left transition-colors ${isHighlighted ? "bg-accent" : "hover:bg-muted/40"}`}
                            >
                              <div className="flex items-center justify-between gap-1.5">
                                <span className="min-w-0 truncate text-xs font-medium text-foreground">
                                  {item.label}
                                </span>
                                <Badge variant={bucketBadgeVariant(item.bucket)} size="sm">
                                  {resolveMessage(BUCKET_LABELS[item.bucket])}
                                </Badge>
                              </div>
                              {item.fieldChanges.length > 0 ? (
                                <div className="flex flex-col gap-1">
                                  {item.fieldChanges.slice(0, 5).map((change) => (
                                    <FieldChangeDiffRow key={change.field} change={change} />
                                  ))}
                                </div>
                              ) : null}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </ScrollArea>
        </aside>
      </div>
    </div>
  );
}
