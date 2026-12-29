import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectArtifactMeta,
  ProjectArtifactVersion,
  ProjectBoardAuthorKind,
} from "@t3tools/contracts/projectHub";
import type {
  B3CanvasCodeRef,
  B3CanvasDocumentV1,
  B3CanvasEdgeElement,
  B3CanvasElement,
  B3CanvasFieldValue,
  B3CanvasNodeElement,
  B3CanvasProposalDecision,
  B3CanvasProposalMeta,
  B3CanvasProposedPatch,
  B3CanvasStickyElement,
  CanvasInspectionResult,
  CanvasLayoutAlgorithm,
  CanvasLayoutScope,
  CanvasOp,
  ProjectHubCanvasDiffResult,
  ProjectHubCanvasLayoutResult,
  ProjectHubCanvasPatchResult,
  ProjectHubCanvasResolveProposalResult,
  ProjectHubCanvasSubmitProposalsResult,
} from "@t3tools/contracts/projectHubCanvas";
import { computeCanvasDiff } from "@t3tools/shared/canvasDiff";
import { layoutCanvas } from "@t3tools/shared/canvasLayout";
import {
  applyCanvasOps,
  buildCanvasInspection,
  validateCanvasDocument,
  validateCanvasSubmissionProvenance,
} from "@t3tools/shared/canvasSchema";
import { renderCanvasToSvg } from "@t3tools/shared/canvasSvg";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import * as CanvasRoomService from "./CanvasRoomService.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import {
  type ProjectHubDomainError,
  ProjectHubConflictError,
  ProjectHubNotEnabledError,
  ProjectHubNotFoundError,
  ProjectHubStorageError,
  ProjectHubValidationError,
} from "./ProjectHubErrors.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import { encodeJson, makeUuidGenerator } from "./projectHubUtils.ts";

const DEFAULT_RENDER_MAX_WIDTH_PX = 1_400;
const MIN_RENDER_WIDTH_PX = 240;
const MAX_RENDER_WIDTH_PX = 1_600;
const MAX_CANVAS_RENDER_FILES = 40;
const MAX_CANVAS_RENDER_AGE_MS = 24 * 60 * 60 * 1_000;
const MAX_ANCHOR_QUOTE_CHARS = 240;
const MAX_ANCHOR_SELECTOR_CHARS = 512;
const CANVAS_PROPOSAL_INBOX_PRIORITY = 85;
const UNTRUSTED_EXTERNAL_TAG = "untrusted_external_comment";
const UNTRUSTED_EXTERNAL_DELIMITER_RE = /<(\s*\/?\s*untrusted_external_comment)/giu;

const canvasProposalAnchorSelector = (carrierId: string, proposalId: string): string =>
  `canvas:proposal:${carrierId}:${proposalId}`;

export interface ProjectCanvasInspectResult {
  readonly artifact: ProjectArtifactMeta;
  readonly version: ProjectArtifactVersion;
  readonly inspection: CanvasInspectionResult;
}

export interface ProjectCanvasRenderResult {
  readonly artifact: ProjectArtifactMeta;
  readonly version: ProjectArtifactVersion;
  readonly imagePath: string;
  readonly mimeType: "image/png";
  readonly width: number;
  readonly height: number;
  readonly byteSize: number;
}

function clampRenderWidth(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_RENDER_MAX_WIDTH_PX;
  return Math.max(MIN_RENDER_WIDTH_PX, Math.min(MAX_RENDER_WIDTH_PX, Math.round(raw)));
}

function extractSvgWidth(svg: string, fallback: number): number {
  const match = /\bwidth="(\d+(?:\.\d+)?)"/.exec(svg);
  if (match?.[1] === undefined) return fallback;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed)
    ? Math.max(MIN_RENDER_WIDTH_PX, Math.min(MAX_RENDER_WIDTH_PX, Math.round(parsed)))
    : fallback;
}

function wrapSvgInHtml(svg: string, theme: "dark" | "light"): string {
  const bg = theme === "dark" ? "#0b0d12" : "#f8fafc";
  return [
    "<!doctype html>",
    "<html>",
    "<head>",
    '<meta charset="utf-8">',
    `<style>html,body{margin:0;padding:0;background:${bg};overflow:hidden;}svg{display:block;max-width:100%;height:auto;}</style>`,
    "</head>",
    `<body>${svg}</body>`,
    "</html>",
  ].join("");
}

function frameExternalText(text: string): string {
  const escaped = text.replace(UNTRUSTED_EXTERNAL_DELIMITER_RE, "&lt;$1");
  return `<${UNTRUSTED_EXTERNAL_TAG} source="shared_artifact_link">\n${escaped}\n</${UNTRUSTED_EXTERNAL_TAG}>`;
}

function clipQuote(raw: string, fallback: string): string {
  const cleaned = raw.replace(/\s+/gu, " ").trim();
  const base = cleaned.length > 0 ? cleaned : fallback;
  if (base.length <= MAX_ANCHOR_QUOTE_CHARS) return base;
  return `${base.slice(0, MAX_ANCHOR_QUOTE_CHARS - 1).trimEnd()}…`;
}

function describeTargetTitle(
  doc: B3CanvasDocumentV1,
  targetId: string | null | undefined,
): string | null {
  if (!targetId) return null;
  const el = doc.elements[targetId];
  if (el === undefined) return null;
  switch (el.type) {
    case "frame":
    case "node":
      return el.title.trim() || el.id;
    case "edge":
      return el.label?.trim() || `${el.fromId} -> ${el.toId}`;
    case "sticky":
      return clipQuote(el.text, el.id);
    case "annotation":
      return el.text?.trim() || el.id;
  }
}

function elementCodeRef(doc: B3CanvasDocumentV1, el: B3CanvasElement): B3CanvasCodeRef | null {
  if (el.type === "node") {
    return el.codeRef ?? el.proposal?.proposedPatch?.codeRef ?? null;
  }
  if (el.type === "sticky" && el.attachedToId) {
    const attached = doc.elements[el.attachedToId];
    if (attached?.type === "node") {
      return attached.codeRef ?? null;
    }
  }
  return null;
}

function buildNodePatchOps(
  targetId: string,
  patch: B3CanvasProposedPatch | undefined,
): Array<CanvasOp> {
  if (patch === undefined) return [];
  const ops: Array<CanvasOp> = [];
  const setFields: Record<string, B3CanvasFieldValue> = {};
  const removeFields: Array<string> = [];
  if (patch.fields !== undefined) {
    for (const [k, v] of Object.entries(patch.fields)) {
      if (v === null) {
        removeFields.push(k);
      } else {
        setFields[k] = v;
      }
    }
  }
  const hasFieldPatch =
    patch.title !== undefined ||
    patch.body !== undefined ||
    patch.status !== undefined ||
    patch.codeRef !== undefined ||
    Object.keys(setFields).length > 0 ||
    removeFields.length > 0;
  if (hasFieldPatch) {
    ops.push({
      op: "update_fields",
      id: targetId,
      ...(patch.title === undefined ? {} : { title: patch.title }),
      ...(patch.body === undefined ? {} : { body: patch.body }),
      ...(patch.status === undefined ? {} : { status: patch.status }),
      ...(patch.codeRef === undefined ? {} : { codeRef: patch.codeRef }),
      ...(Object.keys(setFields).length === 0 ? {} : { set: setFields }),
      ...(removeFields.length === 0 ? {} : { remove: removeFields }),
    });
  }
  if (patch.frameId !== undefined) {
    ops.push({
      op: "move_to_frame",
      id: targetId,
      frameId: patch.frameId,
    });
  }
  return ops;
}

function buildProposalResolutionOps(
  doc: B3CanvasDocumentV1,
  element: B3CanvasNodeElement | B3CanvasEdgeElement,
  proposal: B3CanvasProposalMeta,
  decision: B3CanvasProposalDecision,
): Effect.Effect<ReadonlyArray<CanvasOp>, ProjectHubNotFoundError | ProjectHubValidationError> {
  if (decision === "reject") {
    if (proposal.action === "add") {
      return Effect.succeed([{ op: "delete_element", id: element.id }]);
    }
    return Effect.succeed([
      {
        op: "set_proposal",
        id: element.id,
        proposal: { ...proposal, state: "rejected" },
      },
    ]);
  }

  // decision === "accept": targetElementId === null means the referenced target was deleted.
  if (proposal.targetElementId === null) {
    return Effect.fail(
      new ProjectHubValidationError({
        field: "proposalId",
        reason: `Proposal '${proposal.proposalId}' target element was deleted and cannot be accepted; reject the proposal instead.`,
      }),
    );
  }

  const targetId = proposal.targetElementId ?? element.id;
  const patch = proposal.proposedPatch;

  if (proposal.action === "add") {
    if (element.type === "edge") {
      return Effect.succeed([
        {
          op: "connect",
          id: element.id,
          fromId: patch?.fromId ?? element.fromId,
          toId: patch?.toId ?? element.toId,
          label: patch?.label !== undefined ? patch.label : (element.label ?? null),
          lineStyle:
            patch?.lineStyle ?? (element.lineStyle === "dashed" ? "solid" : element.lineStyle),
          directed: element.directed,
          proposal: null,
        },
      ]);
    }
    return Effect.succeed([
      ...buildNodePatchOps(element.id, patch),
      { op: "set_proposal", id: element.id, proposal: null },
    ]);
  }

  if (proposal.action === "delete") {
    if (!Object.hasOwn(doc.elements, targetId)) {
      return Effect.fail(new ProjectHubNotFoundError({ entity: "CanvasElement", id: targetId }));
    }
    const ops: Array<CanvasOp> = [{ op: "delete_element", id: targetId }];
    if (targetId !== element.id) {
      ops.push({ op: "delete_element", id: element.id });
    }
    return Effect.succeed(ops);
  }

  // proposal.action === "modify" | "rewire"
  const target = Object.hasOwn(doc.elements, targetId) ? doc.elements[targetId] : undefined;
  if (target === undefined) {
    return Effect.fail(new ProjectHubNotFoundError({ entity: "CanvasElement", id: targetId }));
  }

  if (target.type === "node") {
    const ops = buildNodePatchOps(target.id, patch);
    if (target.id === element.id) {
      ops.push({ op: "set_proposal", id: element.id, proposal: null });
    } else {
      ops.push({ op: "delete_element", id: element.id });
    }
    return Effect.succeed(ops);
  }

  if (target.type === "edge") {
    const ops: Array<CanvasOp> = [
      {
        op: "connect",
        id: target.id,
        fromId: patch?.fromId ?? target.fromId,
        toId: patch?.toId ?? target.toId,
        label: patch?.label !== undefined ? patch.label : (target.label ?? null),
        lineStyle: patch?.lineStyle ?? target.lineStyle,
        directed: target.directed,
        ...(target.id === element.id ? { proposal: null } : {}),
      },
    ];
    if (target.id !== element.id) {
      ops.push({ op: "delete_element", id: element.id });
    }
    return Effect.succeed(ops);
  }

  return Effect.fail(
    new ProjectHubValidationError({
      field: "proposalId",
      reason: `Proposal '${proposal.proposalId}' targets unsupported element type '${target.type}'.`,
    }),
  );
}

function mapRenderError(error: { readonly _tag: string }): ProjectHubDomainError {
  switch (error._tag) {
    case "PreviewBrowserInstallError":
    case "PreviewBrowserInstallingError":
    case "PreviewBrowserUnsupportedError":
      return new ProjectHubValidationError({
        field: "render",
        reason:
          "Headless browser is not ready on this host for PNG rendering. Use project_canvas inspect for structured semantic reading.",
      });
    case "PreviewBrowserSandboxError":
    case "PreviewBrowserLibrariesError":
    case "PreviewBrowserRootError":
      return new ProjectHubValidationError({
        field: "render",
        reason:
          "Headless browser could not launch on this host (sandbox, AppArmor, or missing system libraries). Use project_canvas inspect for structured semantic reading.",
      });
    case "HtmlRenderBrowserError":
      return new ProjectHubStorageError({
        operation: "canvas.render.browser",
        cause: error,
      });
    default:
      return new ProjectHubStorageError({
        operation: "canvas.render",
        cause: error,
      });
  }
}

export class ProjectCanvasService extends Context.Service<
  ProjectCanvasService,
  {
    readonly inspect: (input: {
      readonly projectId: ProjectId;
      readonly artifactIdOrSlug: string;
      readonly version?: number | undefined;
      readonly frameId?: string | null | undefined;
      readonly onlyActionable?: boolean | undefined;
      readonly includeAnnotations?: boolean | undefined;
      readonly fullBody?: boolean | undefined;
    }) => Effect.Effect<ProjectCanvasInspectResult, ProjectHubDomainError>;
    readonly render: (input: {
      readonly projectId: ProjectId;
      readonly artifactIdOrSlug: string;
      readonly version?: number | undefined;
      readonly frameId?: string | undefined;
      readonly elementIds?: ReadonlyArray<string> | undefined;
      readonly maxWidthPx?: number | undefined;
      readonly theme?: "dark" | "light" | undefined;
    }) => Effect.Effect<ProjectCanvasRenderResult, ProjectHubDomainError>;
    readonly patch: (input: {
      readonly projectId: ProjectId;
      readonly artifactIdOrSlug: string;
      readonly expectedVersion?: number | undefined;
      readonly ops: ReadonlyArray<CanvasOp>;
      readonly changeNote: string;
      readonly actorThreadId?: ThreadId | null | undefined;
      readonly force?: boolean | undefined;
    }) => Effect.Effect<ProjectHubCanvasPatchResult, ProjectHubDomainError>;
    readonly layout: (input: {
      readonly projectId: ProjectId;
      readonly artifactIdOrSlug: string;
      readonly scope: CanvasLayoutScope;
      readonly algorithm: CanvasLayoutAlgorithm;
      readonly expectedVersion?: number | undefined;
      readonly changeNote?: string | undefined;
      readonly actorThreadId?: ThreadId | null | undefined;
    }) => Effect.Effect<ProjectHubCanvasLayoutResult, ProjectHubDomainError>;
    readonly diff: (input: {
      readonly projectId: ProjectId;
      readonly artifactIdOrSlug: string;
      readonly fromVersion: number;
      readonly toVersion: number;
      readonly hideGeometryOnly?: boolean | undefined;
      readonly moveThresholdPx?: number | undefined;
    }) => Effect.Effect<ProjectHubCanvasDiffResult, ProjectHubDomainError>;
    readonly submitProposals: (input: {
      readonly projectId: ProjectId;
      readonly artifactIdOrSlug: string;
      readonly stickyIds?: ReadonlyArray<string> | undefined;
      readonly proposalIds?: ReadonlyArray<string> | undefined;
      readonly elementIds?: ReadonlyArray<string> | undefined;
      readonly note?: string | undefined;
      readonly expectedVersion?: number | undefined;
      readonly actorThreadId?: ThreadId | null | undefined;
      readonly authorLabel?: string | undefined;
      readonly allowExternalPromotion?: boolean | undefined;
    }) => Effect.Effect<ProjectHubCanvasSubmitProposalsResult, ProjectHubDomainError>;
    readonly resolveProposal: (input: {
      readonly projectId: ProjectId;
      readonly artifactIdOrSlug: string;
      readonly proposalId: string;
      readonly decision: B3CanvasProposalDecision;
      readonly replyBody?: string | undefined;
      readonly extraOps?: ReadonlyArray<CanvasOp> | undefined;
      readonly changeNote?: string | undefined;
      readonly expectedVersion?: number | undefined;
      readonly actorThreadId?: ThreadId | null | undefined;
      readonly authorKind?: ProjectBoardAuthorKind | undefined;
      readonly authorLabel?: string | undefined;
    }) => Effect.Effect<ProjectHubCanvasResolveProposalResult, ProjectHubDomainError>;
  }
>()("t3/projectHub/ProjectCanvasService") {}

const make = Effect.gen(function* () {
  const db = yield* ProjectHubDb.ProjectHubDb;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
  const board = yield* ProjectBoardService.ProjectBoardService;
  const inbox = yield* ProjectInboxService.ProjectInboxService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const htmlRenderOpt = yield* Effect.serviceOption(HtmlRender.HtmlRender);
  const canvasRoomsOpt = yield* Effect.serviceOption(CanvasRoomService.CanvasRoomService);
  const nextUuid = yield* makeUuidGenerator;

  const withCanvasRoomTx = <A>(
    projectId: ProjectId,
    artifactId: string,
    fn: (tx: CanvasRoomService.CanvasRoomLockedTx) => Effect.Effect<A, ProjectHubDomainError>,
  ): Effect.Effect<A, ProjectHubDomainError> =>
    Option.isSome(canvasRoomsOpt)
      ? canvasRoomsOpt.value.withArtifactRoomLock(projectId, artifactId, fn)
      : withArtifactLock(
          projectId,
          artifactId,
          fn({
            flushCheckpointLocked: () => Effect.succeed({ checkpointed: false, version: null }),
            applyCommittedVersionLocked: () => Effect.void,
          }),
        );

  // Serialize read-modify-write mutations per canvas artifact to prevent expectedVersion races.
  const artifactLocks = new Map<string, { readonly sem: Semaphore.Semaphore; active: number }>();

  const withArtifactLock = <A, E, R>(
    projectId: ProjectId,
    artifactKey: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const lockKey = `${projectId}:${artifactKey}`;
      let entry = artifactLocks.get(lockKey);
      if (entry === undefined) {
        entry = { sem: Semaphore.makeUnsafe(1), active: 0 };
        artifactLocks.set(lockKey, entry);
      }
      entry.active += 1;
      return entry.sem
        .withPermits(1)(effect)
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              entry.active -= 1;
              if (entry.active === 0 && artifactLocks.get(lockKey) === entry) {
                artifactLocks.delete(lockKey);
              }
            }),
          ),
        );
    });

  const requireEnabledHub = Effect.fn("ProjectCanvasService.requireEnabledHub")(function* (
    projectId: ProjectId,
  ) {
    const config = yield* configService.get(projectId);
    if (config === null || !config.enabled) {
      return yield* new ProjectHubNotEnabledError({ projectId });
    }
    return config;
  });

  const loadCanvasArtifact = Effect.fn("ProjectCanvasService.loadCanvasArtifact")(function* (
    projectId: ProjectId,
    artifactIdOrSlug: string,
    version?: number,
    options?: { readonly includeLiveRoom?: boolean | undefined },
  ) {
    yield* requireEnabledHub(projectId);
    const loaded = yield* artifacts.read(projectId, artifactIdOrSlug, version);
    if (loaded.artifact.kind !== "canvas") {
      return yield* new ProjectHubValidationError({
        field: "artifactId",
        reason: `Artifact '${loaded.artifact.slug}' has kind '${loaded.artifact.kind}', expected 'canvas'.`,
      });
    }
    if (
      options?.includeLiveRoom === true &&
      version === undefined &&
      loaded.artifact.archivedAt === null &&
      Option.isSome(canvasRoomsOpt)
    ) {
      const liveDoc = yield* canvasRoomsOpt.value
        .readLiveDocument(projectId, loaded.artifact.id, loaded.version.version)
        .pipe(Effect.orElseSucceed(() => null));
      if (liveDoc !== null) {
        return {
          artifact: loaded.artifact,
          version: loaded.version,
          document: liveDoc,
        };
      }
    }
    const validated = validateCanvasDocument(loaded.content);
    if (!validated.ok) {
      return yield* new ProjectHubValidationError({
        field: "content",
        reason: validated.message,
      });
    }
    return {
      artifact: loaded.artifact,
      version: loaded.version,
      document: validated.document,
    };
  });

  const assertExpectedVersion = (
    artifact: ProjectArtifactMeta,
    expectedVersion: number | undefined,
  ): Effect.Effect<void, ProjectHubConflictError> =>
    expectedVersion !== undefined && artifact.currentVersion !== expectedVersion
      ? Effect.fail(
          new ProjectHubConflictError({
            entity: "ProjectArtifact",
            id: artifact.id,
            reason: `expected version ${expectedVersion}, but current version is ${artifact.currentVersion}`,
          }),
        )
      : Effect.void;

  const inspect: ProjectCanvasService["Service"]["inspect"] = Effect.fn(
    "ProjectCanvasService.inspect",
  )(function* (input) {
    const loaded = yield* loadCanvasArtifact(
      input.projectId,
      input.artifactIdOrSlug,
      input.version,
      { includeLiveRoom: true },
    );
    const inspection = buildCanvasInspection(loaded.document, {
      ...(input.frameId === undefined ? {} : { frameId: input.frameId }),
      ...(input.onlyActionable === undefined ? {} : { onlyActionable: input.onlyActionable }),
      ...(input.includeAnnotations === undefined
        ? {}
        : { includeAnnotations: input.includeAnnotations }),
      ...(input.fullBody === undefined ? {} : { fullBody: input.fullBody }),
    });
    return {
      artifact: loaded.artifact,
      version: loaded.version,
      inspection,
    };
  });

  const render: ProjectCanvasService["Service"]["render"] = Effect.fn(
    "ProjectCanvasService.render",
  )(function* (input) {
    const loaded = yield* loadCanvasArtifact(
      input.projectId,
      input.artifactIdOrSlug,
      input.version,
      { includeLiveRoom: true },
    );
    if (Option.isNone(htmlRenderOpt)) {
      return yield* new ProjectHubValidationError({
        field: "render",
        reason:
          "Canvas PNG rendering is unavailable because headless browser rendering (HtmlRender) is not configured on this server. Use project_canvas inspect for structured semantic reading.",
      });
    }
    const theme = input.theme ?? "dark";
    const maxWidthPx = clampRenderWidth(input.maxWidthPx);
    const svg = renderCanvasToSvg(loaded.document, {
      theme,
      ...(input.frameId === undefined ? {} : { frameId: input.frameId }),
      ...(input.elementIds === undefined ? {} : { elementIds: input.elementIds }),
      maxWidthPx,
    });
    const renderWidth = extractSvgWidth(svg, maxWidthPx);
    const html = wrapSvgInHtml(svg, theme);
    const preview = yield* htmlRenderOpt.value
      .preview({
        html,
        width: renderWidth,
        appearance: theme,
        localImages: false,
      })
      .pipe(Effect.mapError(mapRenderError));

    const pngBytes = Buffer.from(preview.png, "base64");
    const rendersDir = Option.isSome(serverConfigOpt)
      ? path.join(serverConfigOpt.value.attachmentsDir, "canvas-renders")
      : path.join(db.artifactsDir(input.projectId), "_renders");
    const shortId = (yield* nextUuid()).slice(0, 8);
    const fileName = `canvas-${loaded.artifact.slug}-v${loaded.version.version}-${shortId}.png`;
    const imagePath = path.join(rendersDir, fileName);

    yield* fs
      .makeDirectory(rendersDir, { recursive: true })
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "canvas.render.mkdir", cause }),
        ),
      );
    yield* fs
      .writeFile(imagePath, new Uint8Array(pngBytes))
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "canvas.render.write", cause }),
        ),
      );

    // Best-effort bounded retention: prune stale (>24h) and oldest PNGs past MAX_CANVAS_RENDER_FILES.
    yield* Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const entries = yield* fs.readDirectory(rendersDir);
      const candidates: Array<{ readonly filePath: string; readonly mtimeMs: number }> = [];
      for (const name of entries) {
        if (name === fileName || !name.endsWith(".png")) continue;
        const candidatePath = path.join(rendersDir, name);
        const info = yield* fs.stat(candidatePath).pipe(Effect.option);
        if (Option.isNone(info)) continue;
        const mtimeMs = Option.isSome(info.value.mtime) ? info.value.mtime.value.getTime() : 0;
        candidates.push({ filePath: candidatePath, mtimeMs });
      }
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const keptLimit = Math.max(0, MAX_CANVAS_RENDER_FILES - 1);
      for (let i = 0; i < candidates.length; i += 1) {
        const entry = candidates[i]!;
        if (i >= keptLimit || nowMs - entry.mtimeMs > MAX_CANVAS_RENDER_AGE_MS) {
          yield* fs.remove(entry.filePath).pipe(Effect.ignore);
        }
      }
    }).pipe(Effect.ignore);

    return {
      artifact: loaded.artifact,
      version: loaded.version,
      imagePath,
      mimeType: "image/png" as const,
      width: preview.width,
      height: preview.capturedHeight,
      byteSize: pngBytes.byteLength,
    };
  });

  const patch: ProjectCanvasService["Service"]["patch"] = Effect.fn("ProjectCanvasService.patch")(
    function* (input) {
      if (input.ops.length === 0) {
        return yield* new ProjectHubValidationError({
          field: "ops",
          reason: "must contain at least one canvas operation",
        });
      }
      const changeNote = input.changeNote.trim();
      if (changeNote.length === 0) {
        return yield* new ProjectHubValidationError({
          field: "changeNote",
          reason: "must not be empty",
        });
      }
      const resolved = yield* loadCanvasArtifact(input.projectId, input.artifactIdOrSlug);
      return yield* withCanvasRoomTx(input.projectId, resolved.artifact.id, (tx) =>
        Effect.gen(function* () {
          yield* tx.flushCheckpointLocked();
          const current = yield* loadCanvasArtifact(input.projectId, resolved.artifact.id);
          yield* assertExpectedVersion(current.artifact, input.expectedVersion);

          const applied = applyCanvasOps(current.document, input.ops);
          if (!applied.ok) {
            return yield* new ProjectHubValidationError({
              field: `ops[${applied.opIndex}]`,
              reason: applied.message,
            });
          }

          const syncMeta: ProjectArtifactService.CanvasPublishSyncMeta = {
            origin: input.actorThreadId ? `agent:${input.actorThreadId}` : "agent:patch",
            actorKind: "agent",
            actorId: input.actorThreadId ?? "agent:coordinator",
            actorLabel: "Coordinator",
            selectedElementId: applied.updatedIds[0] ?? applied.createdIds[0] ?? null,
            statusLabel: changeNote.slice(0, 128),
          };
          const published = yield* artifacts.publish({
            projectId: input.projectId,
            slug: current.artifact.slug,
            title: current.artifact.title,
            kind: "canvas",
            mimeType: current.artifact.mimeType,
            summary: current.artifact.summary,
            tags: current.artifact.tags,
            pinned: current.artifact.pinned,
            content: encodeJson(applied.document),
            changeNote,
            expectedVersion: current.version.version,
            sourceThreadId:
              input.actorThreadId !== undefined
                ? input.actorThreadId
                : current.artifact.sourceThreadId,
            canvasPublishMeta: { ...syncMeta, skipRoomSync: true },
          });
          yield* tx.applyCommittedVersionLocked(published, syncMeta);

          return {
            artifact: published.artifact,
            version: published.version,
            createdIds: [...applied.createdIds],
            updatedIds: [...applied.updatedIds],
            deletedIds: [...applied.deletedIds],
            conflicts: [],
          };
        }),
      );
    },
  );

  const layout: ProjectCanvasService["Service"]["layout"] = Effect.fn(
    "ProjectCanvasService.layout",
  )(function* (input) {
    const resolved = yield* loadCanvasArtifact(input.projectId, input.artifactIdOrSlug);
    return yield* withCanvasRoomTx(input.projectId, resolved.artifact.id, (tx) =>
      Effect.gen(function* () {
        yield* tx.flushCheckpointLocked();
        const current = yield* loadCanvasArtifact(input.projectId, resolved.artifact.id);
        yield* assertExpectedVersion(current.artifact, input.expectedVersion);

        if (input.scope !== "all") {
          const targetFrame = Object.hasOwn(current.document.elements, input.scope.frameId)
            ? current.document.elements[input.scope.frameId]
            : undefined;
          if (targetFrame === undefined || targetFrame.type !== "frame") {
            return yield* new ProjectHubNotFoundError({
              entity: "CanvasFrame",
              id: input.scope.frameId,
            });
          }
        }

        const laidOut = layoutCanvas(current.document, input.scope, input.algorithm);
        const validated = validateCanvasDocument(laidOut.document);
        if (!validated.ok) {
          return yield* new ProjectHubValidationError({
            field: "layout",
            reason: validated.message,
          });
        }

        const changeNote = input.changeNote?.trim() || `Auto-layout (${input.algorithm})`;
        const syncMeta: ProjectArtifactService.CanvasPublishSyncMeta = {
          origin: input.actorThreadId ? `agent:${input.actorThreadId}` : "agent:layout",
          actorKind: "agent",
          actorId: input.actorThreadId ?? "agent:coordinator",
          actorLabel: "Coordinator",
          selectedElementId: laidOut.movedIds[0] ?? null,
          statusLabel: changeNote.slice(0, 128),
        };
        const published = yield* artifacts.publish({
          projectId: input.projectId,
          slug: current.artifact.slug,
          title: current.artifact.title,
          kind: "canvas",
          mimeType: current.artifact.mimeType,
          summary: current.artifact.summary,
          tags: current.artifact.tags,
          pinned: current.artifact.pinned,
          content: encodeJson(validated.document),
          changeNote,
          expectedVersion: current.version.version,
          allowServerManagedCanvasSubmissionFields: true,
          sourceThreadId:
            input.actorThreadId !== undefined
              ? input.actorThreadId
              : current.artifact.sourceThreadId,
          canvasPublishMeta: { ...syncMeta, skipRoomSync: true },
        });
        yield* tx.applyCommittedVersionLocked(published, syncMeta);

        return {
          artifact: published.artifact,
          version: published.version,
          movedIds: [...laidOut.movedIds],
        };
      }),
    );
  });

  const diff: ProjectCanvasService["Service"]["diff"] = Effect.fn("ProjectCanvasService.diff")(
    function* (input) {
      const [from, to] = yield* Effect.all([
        loadCanvasArtifact(input.projectId, input.artifactIdOrSlug, input.fromVersion),
        loadCanvasArtifact(input.projectId, input.artifactIdOrSlug, input.toVersion),
      ]);
      const diffResult = computeCanvasDiff(from.document, to.document, {
        ...(input.hideGeometryOnly === undefined
          ? {}
          : { hideGeometryOnly: input.hideGeometryOnly }),
        ...(input.moveThresholdPx === undefined ? {} : { moveThresholdPx: input.moveThresholdPx }),
      });
      return {
        artifactId: to.artifact.id,
        fromVersion: input.fromVersion,
        toVersion: input.toVersion,
        diff: diffResult,
      };
    },
  );

  const resolveReviewsChannelId = Effect.fn("ProjectCanvasService.resolveReviewsChannelId")(
    function* (projectId: ProjectId) {
      const channels = yield* board.listChannels(projectId);
      const reviews = channels.find((channel) => channel.name === "reviews");
      if (reviews !== undefined) return reviews.id;
      const created = yield* board.createChannel({
        projectId,
        name: "reviews",
        description: "Artifact comments and canvas proposals",
      });
      return created.id;
    },
  );

  const submitProposals: ProjectCanvasService["Service"]["submitProposals"] = Effect.fn(
    "ProjectCanvasService.submitProposals",
  )(function* (input) {
    const resolved = yield* loadCanvasArtifact(input.projectId, input.artifactIdOrSlug);
    const reviewsChannelId = yield* resolveReviewsChannelId(input.projectId);
    const authorLabel = input.authorLabel?.trim() || "You";
    const note = input.note?.trim() || undefined;

    return yield* withCanvasRoomTx(input.projectId, resolved.artifact.id, (tx) =>
      Effect.gen(function* () {
        yield* tx.flushCheckpointLocked();
        const current = yield* loadCanvasArtifact(input.projectId, resolved.artifact.id);
        yield* assertExpectedVersion(current.artifact, input.expectedVersion);

        const doc = current.document;
        const hasStickyFilter = input.stickyIds !== undefined;
        const hasProposalFilter = input.proposalIds !== undefined;
        const hasElementFilter = input.elementIds !== undefined;
        const hasExplicitFilter = hasStickyFilter || hasProposalFilter || hasElementFilter;
        const hasNonEmptyExplicitFilter =
          (input.stickyIds !== undefined && input.stickyIds.length > 0) ||
          (input.proposalIds !== undefined && input.proposalIds.length > 0) ||
          (input.elementIds !== undefined && input.elementIds.length > 0);
        // Decision 3A: unfiltered submit-all must never silently promote external stickies/proposals.
        const allowExternalPromotion =
          input.allowExternalPromotion === true && hasNonEmptyExplicitFilter;
        const stickyFilterSet = new Set(input.stickyIds ?? []);
        const proposalFilterSet = new Set(input.proposalIds ?? []);
        const elementFilterSet = new Set(input.elementIds ?? []);

        const selectedStickies: Array<B3CanvasStickyElement> = [];
        const selectedProposals: Array<{
          readonly element: B3CanvasNodeElement | B3CanvasEdgeElement;
          readonly proposal: B3CanvasProposalMeta;
        }> = [];

        for (const id of doc.zOrder) {
          const el = doc.elements[id];
          if (el === undefined) continue;
          if (el.type === "sticky" && el.status === "draft") {
            const matched = !hasExplicitFilter
              ? true
              : (hasStickyFilter && stickyFilterSet.has(el.id)) ||
                (hasElementFilter && elementFilterSet.has(el.id));
            if (!matched) continue;
            if (el.authorKind === "external" && !allowExternalPromotion) {
              if (hasExplicitFilter) {
                return yield* new ProjectHubValidationError({
                  field: "authorKind",
                  reason: `External sticky '${el.id}' cannot auto-wake the Coordinator; owner promotion is required.`,
                });
              }
              continue;
            }
            selectedStickies.push(el);
          } else if (
            (el.type === "node" || el.type === "edge") &&
            el.proposal !== undefined &&
            el.proposal.state === "draft"
          ) {
            const proposal = el.proposal;
            const matched = !hasExplicitFilter
              ? true
              : (hasProposalFilter && proposalFilterSet.has(proposal.proposalId)) ||
                (hasElementFilter && elementFilterSet.has(el.id));
            if (!matched) continue;
            if (proposal.authorKind === "external" && !allowExternalPromotion) {
              if (hasExplicitFilter) {
                return yield* new ProjectHubValidationError({
                  field: "authorKind",
                  reason: `External proposal '${proposal.proposalId}' cannot auto-wake the Coordinator; owner promotion is required.`,
                });
              }
              continue;
            }
            selectedProposals.push({ element: el, proposal });
          }
        }

        if (selectedStickies.length === 0 && selectedProposals.length === 0) {
          return yield* new ProjectHubValidationError({
            field: "proposals",
            reason: "No draft stickies or draft proposals matched for submission.",
          });
        }

        interface PendingAnchorRecord {
          readonly kind: "sticky" | "proposal";
          readonly anchorId: string;
          readonly postId: string;
          readonly elementId: string;
          readonly elementSelector: string;
          readonly quote: string;
          readonly postBody: string;
          readonly proposalId?: string;
          readonly action?: B3CanvasProposalMeta["action"];
          readonly targetElementId: string | null;
          readonly targetTitle: string | null;
          readonly codeRef: B3CanvasCodeRef | null;
          readonly trustLevel: "trusted_owner" | "untrusted_external";
          readonly authorLabel: string;
          readonly summaryLine: string;
        }

        const pendingAnchors: Array<PendingAnchorRecord> = [];
        const nextElements: Record<string, B3CanvasElement> = { ...doc.elements };

        for (const sticky of selectedStickies) {
          const anchorId = yield* nextUuid();
          const postId = yield* nextUuid();
          const elementSelector = `canvas:el:${sticky.id}`;
          const targetTitle = describeTargetTitle(doc, sticky.attachedToId);
          const trustLevel =
            sticky.authorKind === "external" ? "untrusted_external" : "trusted_owner";
          const codeRef = elementCodeRef(doc, sticky);
          const quote = clipQuote(
            targetTitle !== null ? `${targetTitle}: ${sticky.text}` : sticky.text,
            `Sticky ${sticky.id}`,
          );
          const bodyText =
            trustLevel === "untrusted_external" ? frameExternalText(sticky.text) : sticky.text;
          const postBody =
            targetTitle !== null
              ? `Canvas sticky on "${targetTitle}" (${sticky.attachedToId}): ${bodyText}`
              : `Canvas sticky (${sticky.id}): ${bodyText}`;
          const codeRefSuffix =
            codeRef !== null
              ? ` [codeRef: ${codeRef.path}${codeRef.symbol ? `#${codeRef.symbol}` : ""}${codeRef.line ? `:${codeRef.line}` : ""}]`
              : "";
          const summaryLine = `- Sticky (${sticky.id}, anchor=${anchorId}${targetTitle ? `, on "${targetTitle}"` : ""}, trust=${trustLevel}): ${bodyText}${codeRefSuffix}`;

          nextElements[sticky.id] = {
            ...sticky,
            status: "sent_to_agent",
            linkedAnchorId: anchorId,
          };
          pendingAnchors.push({
            kind: "sticky",
            anchorId,
            postId,
            elementId: sticky.id,
            elementSelector,
            quote,
            postBody,
            targetElementId: sticky.attachedToId ?? null,
            targetTitle,
            codeRef,
            trustLevel,
            authorLabel: sticky.authorLabel,
            summaryLine,
          });
        }

        for (const { element, proposal } of selectedProposals) {
          const anchorId = yield* nextUuid();
          const postId = yield* nextUuid();
          const elementSelector = canvasProposalAnchorSelector(element.id, proposal.proposalId);
          if (elementSelector.length > MAX_ANCHOR_SELECTOR_CHARS) {
            return yield* new ProjectHubValidationError({
              field: "proposalId",
              reason: `Proposal anchor selector for '${proposal.proposalId}' exceeds ${MAX_ANCHOR_SELECTOR_CHARS} characters.`,
            });
          }
          const targetId = proposal.targetElementId ?? element.id;
          const targetTitle = describeTargetTitle(doc, targetId);
          const trustLevel =
            proposal.authorKind === "external" ? "untrusted_external" : "trusted_owner";
          const codeRef =
            elementCodeRef(doc, element) ??
            (targetId !== element.id && doc.elements[targetId] !== undefined
              ? elementCodeRef(doc, doc.elements[targetId]!)
              : null);
          const rawRationale = proposal.rationale?.trim() ?? "";
          const rationaleText =
            rawRationale.length > 0
              ? trustLevel === "untrusted_external"
                ? frameExternalText(rawRationale)
                : rawRationale
              : "(no rationale)";
          const quote = clipQuote(
            `${proposal.action.toUpperCase()} ${targetTitle ?? element.id}${rawRationale ? `: ${rawRationale}` : ""}`,
            `Proposal ${proposal.proposalId}`,
          );
          const postBody = `Canvas proposal ${proposal.proposalId} (${proposal.action} on "${targetTitle ?? targetId}"): ${rationaleText}`;
          const codeRefSuffix =
            codeRef !== null
              ? ` [codeRef: ${codeRef.path}${codeRef.symbol ? `#${codeRef.symbol}` : ""}${codeRef.line ? `:${codeRef.line}` : ""}]`
              : "";
          const summaryLine = `- Proposal ${proposal.proposalId} (${proposal.action} on "${targetTitle ?? targetId}", element=${element.id}, anchor=${anchorId}, trust=${trustLevel}): ${rationaleText}${codeRefSuffix}`;

          nextElements[element.id] = {
            ...element,
            proposal: {
              ...proposal,
              state: "submitted",
              linkedAnchorId: anchorId,
            },
          };
          pendingAnchors.push({
            kind: "proposal",
            anchorId,
            postId,
            elementId: element.id,
            elementSelector,
            quote,
            postBody,
            proposalId: proposal.proposalId,
            action: proposal.action,
            targetElementId: targetId,
            targetTitle,
            codeRef,
            trustLevel,
            authorLabel: proposal.authorLabel,
            summaryLine,
          });
        }

        const nextDoc: B3CanvasDocumentV1 = {
          schemaVersion: doc.schemaVersion,
          preset: doc.preset,
          styleDefaults: doc.styleDefaults,
          elements: nextElements,
          zOrder: [...doc.zOrder],
        };

        const validated = validateCanvasDocument(nextDoc);
        if (!validated.ok) {
          return yield* new ProjectHubValidationError({
            field: "content",
            reason: validated.message,
          });
        }

        const changeNote = `Submitted ${selectedStickies.length} sticky note(s) and ${selectedProposals.length} proposal(s) to Coordinator`;
        const inboxEventId = yield* nextUuid();
        const firstRecord = pendingAnchors[0]!;

        const submitSyncMeta: ProjectArtifactService.CanvasPublishSyncMeta = {
          origin: input.actorThreadId ? `user:${input.actorThreadId}` : "server:submitProposals",
          actorKind: "human",
          actorId: input.actorThreadId ?? null,
          actorLabel: authorLabel,
        };
        const published = yield* artifacts.publish({
          projectId: input.projectId,
          slug: current.artifact.slug,
          title: current.artifact.title,
          kind: "canvas",
          mimeType: current.artifact.mimeType,
          summary: current.artifact.summary,
          tags: current.artifact.tags,
          pinned: current.artifact.pinned,
          content: encodeJson(validated.document),
          changeNote,
          expectedVersion: current.version.version,
          allowServerManagedCanvasSubmissionFields: true,
          sourceThreadId:
            input.actorThreadId !== undefined
              ? input.actorThreadId
              : current.artifact.sourceThreadId,
          canvasPublishMeta: { ...submitSyncMeta, skipRoomSync: true },
          // Shares the enclosing ProjectCanvasService.submitProposals span; commits version, anchors, posts, and batched inbox row atomically.
          onInTransaction: Effect.fnUntraced(function* (publishedArtifact) {
            for (const record of pendingAnchors) {
              yield* db.sql`
                INSERT INTO hub_posts (
                  id,
                  project_id,
                  channel_id,
                  task_id,
                  author_kind,
                  author_thread_id,
                  author_label,
                  kind,
                  body,
                  artifact_ids_json,
                  mentions_json,
                  created_at
                ) VALUES (
                  ${record.postId},
                  ${input.projectId},
                  ${reviewsChannelId},
                  ${null},
                  ${"user"},
                  ${input.actorThreadId ?? null},
                  ${authorLabel},
                  ${"review"},
                  ${record.postBody},
                  ${encodeJson([publishedArtifact.artifact.id])},
                  ${encodeJson([])},
                  ${publishedArtifact.version.createdAt}
                )
              `.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectHubStorageError({
                      operation: "canvas.submitProposals.insertPost",
                      cause,
                    }),
                ),
              );

              yield* artifacts.insertCommentAnchorInTx({
                id: record.anchorId,
                projectId: input.projectId,
                artifactId: publishedArtifact.artifact.id,
                artifactVersion: publishedArtifact.version.version,
                rootPostId: record.postId,
                anchorKind: "element",
                elementSelector: record.elementSelector,
                quote: record.quote,
                prefixContext: "",
                suffixContext: "",
                startOffset: 0,
                endOffset: 0,
                createdAt: publishedArtifact.version.createdAt,
              });
            }

            const headerLines = [
              `Canvas feedback submitted on "${publishedArtifact.artifact.title}" (${publishedArtifact.artifact.slug} v${publishedArtifact.version.version}): ${selectedStickies.length} sticky note(s), ${selectedProposals.length} proposal(s).`,
              ...(note !== undefined ? [`Owner note: ${note}`] : []),
              ...pendingAnchors.map((item) => item.summaryLine),
              `Use \`project_canvas\` (\`inspect\` / \`resolve_proposal\` / \`patch\`) to review and act on these items.`,
            ];
            const inboxPayload = {
              deliveryKind: "artifact_comment_route",
              postId: firstRecord.postId,
              channelId: reviewsChannelId,
              taskId: null,
              authorKind: "user",
              authorLabel,
              kind: "review",
              body: headerLines.join("\n"),
              ...(note !== undefined ? { note } : {}),
              artifactComment: {
                artifactId: publishedArtifact.artifact.id,
                artifactSlug: publishedArtifact.artifact.slug,
                artifactTitle: publishedArtifact.artifact.title,
                artifactVersion: publishedArtifact.version.version,
                anchorId: firstRecord.anchorId,
                anchorKind: "element",
                elementSelector: firstRecord.elementSelector,
                quote: firstRecord.quote,
                isReply: false,
              },
              canvasProposals: {
                anchorIds: pendingAnchors.map((item) => item.anchorId),
                submittedStickyIds: selectedStickies.map((sticky) => sticky.id),
                submittedProposalIds: selectedProposals.map(({ proposal }) => proposal.proposalId),
                items: pendingAnchors.map((item) => ({
                  kind: item.kind,
                  elementId: item.elementId,
                  anchorId: item.anchorId,
                  elementSelector: item.elementSelector,
                  ...(item.proposalId !== undefined ? { proposalId: item.proposalId } : {}),
                  ...(item.action !== undefined ? { action: item.action } : {}),
                  targetElementId: item.targetElementId,
                  targetTitle: item.targetTitle,
                  ...(item.codeRef !== null
                    ? {
                        codeRef: {
                          path: item.codeRef.path,
                          ...(item.codeRef.symbol !== undefined
                            ? { symbol: item.codeRef.symbol }
                            : {}),
                          ...(item.codeRef.line !== undefined ? { line: item.codeRef.line } : {}),
                        },
                      }
                    : {}),
                  trustLevel: item.trustLevel,
                  authorLabel: item.authorLabel,
                })),
              },
            };
            const dedupeKey = `canvas-proposals:${publishedArtifact.artifact.id}:v${publishedArtifact.version.version}`;

            yield* db.sql`
              INSERT INTO hub_inbox_events (
                id,
                project_id,
                kind,
                source_type,
                source_id,
                dedupe_key,
                priority,
                payload_json,
                status,
                created_at
              ) VALUES (
                ${inboxEventId},
                ${input.projectId},
                ${"board_comment"},
                ${"board"},
                ${firstRecord.postId},
                ${dedupeKey},
                ${CANVAS_PROPOSAL_INBOX_PRIORITY},
                ${encodeJson(inboxPayload)},
                'pending',
                ${publishedArtifact.version.createdAt}
              )
            `.pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectHubStorageError({
                    operation: "canvas.submitProposals.insertInbox",
                    cause,
                  }),
              ),
            );
          }),
        });

        // Signal Coordinator wake and board refresh only after the durable transaction commits.
        yield* tx.applyCommittedVersionLocked(published, submitSyncMeta);
        yield* inbox.notifyEnqueued(input.projectId, CANVAS_PROPOSAL_INBOX_PRIORITY);
        yield* configService.notifyChange({ projectId: input.projectId, area: "board" });

        return {
          artifact: published.artifact,
          version: published.version,
          submittedStickyIds: selectedStickies.map((sticky) => sticky.id),
          submittedProposalIds: selectedProposals.map(({ proposal }) => proposal.proposalId),
          anchorIds: pendingAnchors.map((item) => item.anchorId),
        };
      }),
    );
  });

  const resolveProposal: ProjectCanvasService["Service"]["resolveProposal"] = Effect.fn(
    "ProjectCanvasService.resolveProposal",
  )(function* (input) {
    const resolved = yield* loadCanvasArtifact(input.projectId, input.artifactIdOrSlug);
    const authorKind: ProjectBoardAuthorKind = input.authorKind ?? "coordinator";
    const authorLabel = input.authorLabel?.trim() || "Coordinator";
    const replyBody = input.replyBody?.trim() || "";

    return yield* withCanvasRoomTx(input.projectId, resolved.artifact.id, (tx) =>
      Effect.gen(function* () {
        yield* tx.flushCheckpointLocked();
        const current = yield* loadCanvasArtifact(input.projectId, resolved.artifact.id);
        yield* assertExpectedVersion(current.artifact, input.expectedVersion);

        let matchedElement: B3CanvasNodeElement | B3CanvasEdgeElement | undefined;
        let matchedProposal: B3CanvasProposalMeta | undefined;
        for (const el of Object.values(current.document.elements)) {
          if (
            (el.type === "node" || el.type === "edge") &&
            el.proposal !== undefined &&
            el.proposal.proposalId === input.proposalId
          ) {
            matchedElement = el;
            matchedProposal = el.proposal;
            break;
          }
        }

        if (matchedElement === undefined || matchedProposal === undefined) {
          return yield* new ProjectHubNotFoundError({
            entity: "CanvasProposal",
            id: input.proposalId,
          });
        }

        if (matchedProposal.state === "accepted" || matchedProposal.state === "rejected") {
          return yield* new ProjectHubConflictError({
            entity: "CanvasProposal",
            id: input.proposalId,
            reason: `proposal is already ${matchedProposal.state}`,
          });
        }

        // Decision 3A: external drafts must be explicitly submitted by the owner before resolution.
        if (matchedProposal.authorKind === "external" && matchedProposal.state !== "submitted") {
          return yield* new ProjectHubValidationError({
            field: "proposalId",
            reason: `External proposal '${input.proposalId}' is in state '${matchedProposal.state}' and must be explicitly submitted by the owner before resolution.`,
          });
        }

        // Verify linkedAnchorId ownership (visible, belongs to this artifact and exact proposal selector) before mutating.
        const expectedSelector = canvasProposalAnchorSelector(
          matchedElement.id,
          matchedProposal.proposalId,
        );
        const linkedAnchorId = matchedProposal.linkedAnchorId ?? null;
        let ownedAnchor: { readonly id: string; readonly channelId: string } | null = null;
        if (linkedAnchorId !== null) {
          const existingThread = yield* artifacts
            .getCommentThread(input.projectId, linkedAnchorId, { includeHidden: false })
            .pipe(
              Effect.asSome,
              Effect.catchTags({
                ProjectHubNotFoundError: () => Effect.succeedNone,
              }),
            );
          if (
            Option.isSome(existingThread) &&
            existingThread.value.anchor.artifactId === current.artifact.id &&
            existingThread.value.anchor.anchorKind === "element" &&
            existingThread.value.anchor.elementSelector === expectedSelector
          ) {
            ownedAnchor = {
              id: linkedAnchorId,
              channelId: existingThread.value.rootPost.channelId,
            };
          }
        }

        // Decision 3A: external proposals require an active, visible, owner-submitted proposal anchor.
        if (matchedProposal.authorKind === "external" && ownedAnchor === null) {
          return yield* new ProjectHubValidationError({
            field: "proposalId",
            reason: `External proposal '${input.proposalId}' requires an active owner-submitted proposal anchor before resolution.`,
          });
        }

        const resolutionOps = yield* buildProposalResolutionOps(
          current.document,
          matchedElement,
          matchedProposal,
          input.decision,
        );
        const afterResolution = applyCanvasOps(current.document, resolutionOps);
        if (!afterResolution.ok) {
          return yield* new ProjectHubValidationError({
            field: `ops[${afterResolution.opIndex}]`,
            reason: afterResolution.message,
          });
        }

        let finalDocument = afterResolution.document;
        if (input.extraOps !== undefined && input.extraOps.length > 0) {
          const withExtra = applyCanvasOps(afterResolution.document, input.extraOps);
          if (!withExtra.ok) {
            return yield* new ProjectHubValidationError({
              field: `extraOps[${withExtra.opIndex}]`,
              reason: withExtra.message,
            });
          }
          const extraProvenance = validateCanvasSubmissionProvenance(
            afterResolution.document,
            withExtra.document,
          );
          if (!extraProvenance.ok) {
            return yield* new ProjectHubValidationError({
              field: "extraOps",
              reason: extraProvenance.message,
            });
          }
          finalDocument = withExtra.document;
        }

        const replyPostId = ownedAnchor !== null && replyBody.length > 0 ? yield* nextUuid() : null;
        const changeNote =
          input.changeNote?.trim() ||
          `Proposal ${input.proposalId} ${input.decision === "accept" ? "accepted" : "rejected"}`;
        let resolvedAnchorInTx: string | null = null;

        const resolveSyncMeta: ProjectArtifactService.CanvasPublishSyncMeta = {
          origin: input.actorThreadId ? `agent:${input.actorThreadId}` : `agent:${authorKind}`,
          actorKind: authorKind === "user" ? "human" : "agent",
          actorId: input.actorThreadId ?? `agent:${authorKind}`,
          actorLabel: authorLabel,
          selectedElementId: matchedElement.id,
          statusLabel: changeNote.slice(0, 128),
        };
        const published = yield* artifacts.publish({
          projectId: input.projectId,
          slug: current.artifact.slug,
          title: current.artifact.title,
          kind: "canvas",
          mimeType: current.artifact.mimeType,
          summary: current.artifact.summary,
          tags: current.artifact.tags,
          pinned: current.artifact.pinned,
          content: encodeJson(finalDocument),
          changeNote,
          expectedVersion: current.version.version,
          allowServerManagedCanvasSubmissionFields: true,
          sourceThreadId:
            input.actorThreadId !== undefined
              ? input.actorThreadId
              : current.artifact.sourceThreadId,
          canvasPublishMeta: { ...resolveSyncMeta, skipRoomSync: true },
          // Shares the enclosing ProjectCanvasService.resolveProposal span; rechecks anchor visibility and commits version, non-routing reply, and anchor resolution atomically.
          onInTransaction: Effect.fnUntraced(function* (publishedArtifact) {
            if (ownedAnchor === null) return;
            const visibleAnchorRows = yield* db.sql<{ readonly id: string }>`
              SELECT a.id
              FROM hub_artifact_comment_anchors a
              LEFT JOIN hub_artifact_external_comment_map m
                ON m.project_id = a.project_id AND m.local_post_id = a.root_post_id
              WHERE a.project_id = ${input.projectId}
                AND a.id = ${ownedAnchor.id}
                AND a.artifact_id = ${publishedArtifact.artifact.id}
                AND a.element_selector = ${expectedSelector}
                AND m.hidden_at IS NULL
                AND m.deleted_at IS NULL
              LIMIT 1
            `.pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectHubStorageError({
                    operation: "canvas.resolveProposal.verifyAnchor",
                    cause,
                  }),
              ),
            );
            if (visibleAnchorRows[0] === undefined) {
              if (matchedProposal.authorKind === "external") {
                return yield* new ProjectHubConflictError({
                  entity: "ProjectArtifactCommentAnchor",
                  id: ownedAnchor.id,
                  reason: "proposal anchor is no longer visible",
                });
              }
              return;
            }
            if (replyPostId !== null) {
              // Strictly non-routing reply: empty mentions and no board.post_created event.
              yield* db.sql`
                INSERT INTO hub_posts (
                  id,
                  project_id,
                  channel_id,
                  task_id,
                  author_kind,
                  author_thread_id,
                  author_label,
                  kind,
                  body,
                  artifact_ids_json,
                  mentions_json,
                  created_at
                ) VALUES (
                  ${replyPostId},
                  ${input.projectId},
                  ${ownedAnchor.channelId},
                  ${null},
                  ${authorKind},
                  ${input.actorThreadId ?? null},
                  ${authorLabel},
                  ${"review"},
                  ${replyBody},
                  ${encodeJson([publishedArtifact.artifact.id])},
                  ${encodeJson([])},
                  ${publishedArtifact.version.createdAt}
                )
              `.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectHubStorageError({
                      operation: "canvas.resolveProposal.insertReply",
                      cause,
                    }),
                ),
              );
              yield* artifacts.insertCommentReplyInTx({
                projectId: input.projectId,
                anchorId: ownedAnchor.id,
                postId: replyPostId,
                createdAt: publishedArtifact.version.createdAt,
              });
            }
            yield* db.sql`
              UPDATE hub_artifact_comment_anchors
              SET resolved_at = ${publishedArtifact.version.createdAt},
                  resolved_by = ${authorLabel},
                  updated_at = ${publishedArtifact.version.createdAt}
              WHERE project_id = ${input.projectId} AND id = ${ownedAnchor.id}
            `.pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectHubStorageError({
                    operation: "canvas.resolveProposal.resolveAnchor",
                    cause,
                  }),
              ),
            );
            resolvedAnchorInTx = ownedAnchor.id;
          }),
        });

        yield* tx.applyCommittedVersionLocked(published, resolveSyncMeta);
        if (resolvedAnchorInTx !== null) {
          yield* configService.notifyChange({ projectId: input.projectId, area: "board" });
        }

        return {
          artifact: published.artifact,
          version: published.version,
          proposalId: input.proposalId,
          decision: input.decision,
          resolvedAnchorId: resolvedAnchorInTx,
        };
      }),
    );
  });

  return ProjectCanvasService.of({
    inspect,
    render,
    patch,
    layout,
    diff,
    submitProposals,
    resolveProposal,
  });
});

export const layer = Layer.effect(ProjectCanvasService, make);
