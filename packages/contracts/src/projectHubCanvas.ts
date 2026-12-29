import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProjectArtifactMeta, ProjectArtifactVersion } from "./projectHub.ts";

export const PROJECT_ARTIFACT_CANVAS_MIME_TYPE = "application/vnd.t3.canvas+json" as const;
export const CANVAS_SCHEMA_VERSION = 1 as const;
export const MAX_CANVAS_ELEMENTS = 2_000;
export const MAX_CANVAS_JSON_BYTES = 2 * 1024 * 1024;
export const MAX_ELEMENT_TEXT_BYTES = 16 * 1024;
const MAX_CANVAS_ID_LENGTH = 256;
export const MAX_FREEHAND_POINTS = 4_000;
export const MAX_CANVAS_COORDINATE = 1_000_000;
export const MAX_CANVAS_DIMENSION = 100_000;
export const DEFAULT_CANVAS_DIFF_MOVE_THRESHOLD_PX = 12;
export const DEFAULT_CANVAS_INSPECT_BODY_MAX_CHARS = 240;

const CanvasElementId = TrimmedNonEmptyString.check(Schema.isMaxLength(MAX_CANVAS_ID_LENGTH));

const CanvasCoordinate = Schema.Finite.check(
  Schema.isBetween({ minimum: -MAX_CANVAS_COORDINATE, maximum: MAX_CANVAS_COORDINATE }),
);
const CanvasDimension = Schema.Finite.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(MAX_CANVAS_DIMENSION),
);
const CanvasStrokeWidth = Schema.Finite.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(100),
);

export const B3CanvasPreset = Schema.Literals(["freeform", "dag", "experiment_board"]);
export type B3CanvasPreset = typeof B3CanvasPreset.Type;

export const B3CanvasTemplate = Schema.Literals(["blank", "freeform", "experiment_board", "dag"]);
export type B3CanvasTemplate = typeof B3CanvasTemplate.Type;

export const B3CanvasRoughness = Schema.Literals([0, 1]);
export type B3CanvasRoughness = typeof B3CanvasRoughness.Type;

export const B3CanvasFontFamily = Schema.Literals(["sans", "mono", "hand"]);
export type B3CanvasFontFamily = typeof B3CanvasFontFamily.Type;

export const B3CanvasStyleDefaults = Schema.Struct({
  roughness: B3CanvasRoughness,
  fontFamily: B3CanvasFontFamily,
});
export type B3CanvasStyleDefaults = typeof B3CanvasStyleDefaults.Type;

export const B3CanvasElementType = Schema.Literals([
  "frame",
  "node",
  "sticky",
  "edge",
  "annotation",
]);
export type B3CanvasElementType = typeof B3CanvasElementType.Type;

export const B3CanvasNodeShape = Schema.Literals(["card", "rect", "rounded", "diamond", "ellipse"]);
export type B3CanvasNodeShape = typeof B3CanvasNodeShape.Type;

export const B3CanvasNodeStatus = Schema.Literals([
  "planned",
  "running",
  "passed",
  "failed",
  "blocked",
  "paused",
]);
export type B3CanvasNodeStatus = typeof B3CanvasNodeStatus.Type;

export const B3CanvasStickyColor = Schema.Literals([
  "yellow",
  "amber",
  "blue",
  "green",
  "pink",
  "violet",
]);
export type B3CanvasStickyColor = typeof B3CanvasStickyColor.Type;

export const B3CanvasStickyStatus = Schema.Literals(["draft", "sent_to_agent", "resolved"]);
export type B3CanvasStickyStatus = typeof B3CanvasStickyStatus.Type;

export const B3CanvasAuthorKind = Schema.Literals(["user", "coordinator", "worker", "external"]);
export type B3CanvasAuthorKind = typeof B3CanvasAuthorKind.Type;

export const B3CanvasTrustLevel = Schema.Literals(["trusted_owner", "untrusted_external"]);
export type B3CanvasTrustLevel = typeof B3CanvasTrustLevel.Type;

export const B3CanvasEdgeLineStyle = Schema.Literals(["solid", "dashed", "dotted"]);
export type B3CanvasEdgeLineStyle = typeof B3CanvasEdgeLineStyle.Type;

export const B3CanvasAnnotationSubtype = Schema.Literals(["text", "freehand", "shape"]);
export type B3CanvasAnnotationSubtype = typeof B3CanvasAnnotationSubtype.Type;

export const B3CanvasProposalState = Schema.Literals([
  "draft",
  "submitted",
  "accepted",
  "rejected",
]);
export type B3CanvasProposalState = typeof B3CanvasProposalState.Type;

export const B3CanvasProposalAction = Schema.Literals(["add", "modify", "delete", "rewire"]);
export type B3CanvasProposalAction = typeof B3CanvasProposalAction.Type;

export const B3CanvasProposalDecision = Schema.Literals(["accept", "reject"]);
export type B3CanvasProposalDecision = typeof B3CanvasProposalDecision.Type;

export const B3CanvasFieldValue = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]);
export type B3CanvasFieldValue = typeof B3CanvasFieldValue.Type;

export const B3CanvasPoint = Schema.Tuple([CanvasCoordinate, CanvasCoordinate]);
export type B3CanvasPoint = typeof B3CanvasPoint.Type;

export const B3CanvasCodeRef = Schema.Struct({
  path: TrimmedNonEmptyString,
  symbol: Schema.optional(TrimmedNonEmptyString),
  line: Schema.optional(PositiveInt),
});
export type B3CanvasCodeRef = typeof B3CanvasCodeRef.Type;

export const B3CanvasProposedPatch = Schema.Struct({
  title: Schema.optional(Schema.String),
  body: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(B3CanvasNodeStatus)),
  fields: Schema.optional(Schema.Record(Schema.String, Schema.NullOr(B3CanvasFieldValue))),
  frameId: Schema.optional(Schema.NullOr(CanvasElementId)),
  fromId: Schema.optional(CanvasElementId),
  toId: Schema.optional(CanvasElementId),
  label: Schema.optional(Schema.NullOr(Schema.String)),
  lineStyle: Schema.optional(B3CanvasEdgeLineStyle),
  codeRef: Schema.optional(Schema.NullOr(B3CanvasCodeRef)),
});
export type B3CanvasProposedPatch = typeof B3CanvasProposedPatch.Type;

export const B3CanvasProposalMeta = Schema.Struct({
  proposalId: TrimmedNonEmptyString,
  state: B3CanvasProposalState,
  action: B3CanvasProposalAction,
  targetElementId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  rationale: Schema.optional(Schema.String),
  proposedPatch: Schema.optional(B3CanvasProposedPatch),
  linkedAnchorId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  authorLabel: TrimmedNonEmptyString,
  authorKind: B3CanvasAuthorKind,
  createdAt: IsoDateTime,
});
export type B3CanvasProposalMeta = typeof B3CanvasProposalMeta.Type;

export const B3CanvasFrameElement = Schema.Struct({
  id: TrimmedNonEmptyString,
  type: Schema.Literal("frame"),
  title: Schema.String,
  x: CanvasCoordinate,
  y: CanvasCoordinate,
  w: CanvasDimension,
  h: CanvasDimension,
  color: Schema.optional(Schema.String),
  tags: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type B3CanvasFrameElement = typeof B3CanvasFrameElement.Type;

export const B3CanvasNodeElement = Schema.Struct({
  id: TrimmedNonEmptyString,
  type: Schema.Literal("node"),
  shape: B3CanvasNodeShape,
  title: Schema.String,
  body: Schema.optional(Schema.String),
  status: Schema.optional(B3CanvasNodeStatus),
  fields: Schema.optional(Schema.Record(Schema.String, B3CanvasFieldValue)),
  codeRef: Schema.optional(B3CanvasCodeRef),
  frameId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  x: CanvasCoordinate,
  y: CanvasCoordinate,
  w: CanvasDimension,
  h: CanvasDimension,
  color: Schema.optional(Schema.String),
  proposal: Schema.optional(B3CanvasProposalMeta),
});
export type B3CanvasNodeElement = typeof B3CanvasNodeElement.Type;

export const B3CanvasStickyElement = Schema.Struct({
  id: TrimmedNonEmptyString,
  type: Schema.Literal("sticky"),
  text: Schema.String,
  color: B3CanvasStickyColor,
  attachedToId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  frameId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  linkedAnchorId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  status: B3CanvasStickyStatus,
  authorLabel: TrimmedNonEmptyString,
  authorKind: B3CanvasAuthorKind,
  x: CanvasCoordinate,
  y: CanvasCoordinate,
  w: CanvasDimension,
  h: CanvasDimension,
});
export type B3CanvasStickyElement = typeof B3CanvasStickyElement.Type;

export const B3CanvasEdgeElement = Schema.Struct({
  id: TrimmedNonEmptyString,
  type: Schema.Literal("edge"),
  fromId: TrimmedNonEmptyString,
  toId: TrimmedNonEmptyString,
  label: Schema.optional(Schema.String),
  lineStyle: B3CanvasEdgeLineStyle,
  directed: Schema.Boolean,
  waypoints: Schema.optional(Schema.Array(B3CanvasPoint)),
  proposal: Schema.optional(B3CanvasProposalMeta),
});
export type B3CanvasEdgeElement = typeof B3CanvasEdgeElement.Type;

export const B3CanvasAnnotationElement = Schema.Struct({
  id: TrimmedNonEmptyString,
  type: Schema.Literal("annotation"),
  subtype: B3CanvasAnnotationSubtype,
  frameId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  x: CanvasCoordinate,
  y: CanvasCoordinate,
  w: CanvasDimension,
  h: CanvasDimension,
  text: Schema.optional(Schema.String),
  points: Schema.optional(
    Schema.Array(B3CanvasPoint).check(Schema.isMaxLength(MAX_FREEHAND_POINTS)),
  ),
  color: Schema.optional(Schema.String),
  strokeWidth: Schema.optional(CanvasStrokeWidth),
});
export type B3CanvasAnnotationElement = typeof B3CanvasAnnotationElement.Type;

export const B3CanvasElement = Schema.Union([
  B3CanvasFrameElement,
  B3CanvasNodeElement,
  B3CanvasStickyElement,
  B3CanvasEdgeElement,
  B3CanvasAnnotationElement,
]);
export type B3CanvasElement = typeof B3CanvasElement.Type;

export const B3CanvasDocumentV1 = Schema.Struct({
  schemaVersion: Schema.Literal(CANVAS_SCHEMA_VERSION),
  preset: B3CanvasPreset,
  styleDefaults: B3CanvasStyleDefaults,
  elements: Schema.Record(Schema.String, B3CanvasElement),
  zOrder: Schema.Array(TrimmedNonEmptyString),
});
export type B3CanvasDocumentV1 = typeof B3CanvasDocumentV1.Type;

export const CanvasOpUpsertFrame = Schema.Struct({
  op: Schema.Literal("upsert_frame"),
  id: Schema.optional(TrimmedNonEmptyString),
  title: Schema.String,
  x: Schema.optional(CanvasCoordinate),
  y: Schema.optional(CanvasCoordinate),
  w: Schema.optional(CanvasDimension),
  h: Schema.optional(CanvasDimension),
  color: Schema.optional(Schema.NullOr(Schema.String)),
  tags: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type CanvasOpUpsertFrame = typeof CanvasOpUpsertFrame.Type;

export const CanvasOpUpsertNode = Schema.Struct({
  op: Schema.Literal("upsert_node"),
  id: Schema.optional(TrimmedNonEmptyString),
  shape: Schema.optional(B3CanvasNodeShape),
  title: Schema.String,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(B3CanvasNodeStatus)),
  fields: Schema.optional(Schema.Record(Schema.String, B3CanvasFieldValue)),
  codeRef: Schema.optional(Schema.NullOr(B3CanvasCodeRef)),
  frameId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  x: Schema.optional(CanvasCoordinate),
  y: Schema.optional(CanvasCoordinate),
  w: Schema.optional(CanvasDimension),
  h: Schema.optional(CanvasDimension),
  color: Schema.optional(Schema.NullOr(Schema.String)),
  proposal: Schema.optional(Schema.NullOr(B3CanvasProposalMeta)),
});
export type CanvasOpUpsertNode = typeof CanvasOpUpsertNode.Type;

export const CanvasOpUpdateFields = Schema.Struct({
  op: Schema.Literal("update_fields"),
  id: TrimmedNonEmptyString,
  set: Schema.optional(Schema.Record(Schema.String, B3CanvasFieldValue)),
  remove: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  status: Schema.optional(Schema.NullOr(B3CanvasNodeStatus)),
  title: Schema.optional(Schema.String),
  body: Schema.optional(Schema.NullOr(Schema.String)),
  codeRef: Schema.optional(Schema.NullOr(B3CanvasCodeRef)),
});
export type CanvasOpUpdateFields = typeof CanvasOpUpdateFields.Type;

export const CanvasOpMoveToFrame = Schema.Struct({
  op: Schema.Literal("move_to_frame"),
  id: TrimmedNonEmptyString,
  frameId: Schema.NullOr(TrimmedNonEmptyString),
  x: Schema.optional(CanvasCoordinate),
  y: Schema.optional(CanvasCoordinate),
});
export type CanvasOpMoveToFrame = typeof CanvasOpMoveToFrame.Type;

export const CanvasOpConnect = Schema.Struct({
  op: Schema.Literal("connect"),
  id: Schema.optional(TrimmedNonEmptyString),
  fromId: TrimmedNonEmptyString,
  toId: TrimmedNonEmptyString,
  label: Schema.optional(Schema.NullOr(Schema.String)),
  lineStyle: Schema.optional(B3CanvasEdgeLineStyle),
  directed: Schema.optional(Schema.Boolean),
  waypoints: Schema.optional(Schema.Array(B3CanvasPoint)),
  proposal: Schema.optional(Schema.NullOr(B3CanvasProposalMeta)),
});
export type CanvasOpConnect = typeof CanvasOpConnect.Type;

export const CanvasOpDisconnect = Schema.Struct({
  op: Schema.Literal("disconnect"),
  id: Schema.optional(TrimmedNonEmptyString),
  fromId: Schema.optional(TrimmedNonEmptyString),
  toId: Schema.optional(TrimmedNonEmptyString),
});
export type CanvasOpDisconnect = typeof CanvasOpDisconnect.Type;

export const CanvasOpAddSticky = Schema.Struct({
  op: Schema.Literal("add_sticky"),
  id: Schema.optional(TrimmedNonEmptyString),
  text: Schema.String,
  color: Schema.optional(B3CanvasStickyColor),
  attachedToId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  frameId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  linkedAnchorId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  status: Schema.optional(B3CanvasStickyStatus),
  authorLabel: Schema.optional(TrimmedNonEmptyString),
  authorKind: Schema.optional(B3CanvasAuthorKind),
  x: Schema.optional(CanvasCoordinate),
  y: Schema.optional(CanvasCoordinate),
  w: Schema.optional(CanvasDimension),
  h: Schema.optional(CanvasDimension),
});
export type CanvasOpAddSticky = typeof CanvasOpAddSticky.Type;

export const CanvasOpDeleteElement = Schema.Struct({
  op: Schema.Literal("delete_element"),
  id: TrimmedNonEmptyString,
});
export type CanvasOpDeleteElement = typeof CanvasOpDeleteElement.Type;

export const CanvasOpSetProposal = Schema.Struct({
  op: Schema.Literal("set_proposal"),
  id: TrimmedNonEmptyString,
  proposal: Schema.NullOr(B3CanvasProposalMeta),
});
export type CanvasOpSetProposal = typeof CanvasOpSetProposal.Type;

export const CanvasOp = Schema.Union([
  CanvasOpUpsertFrame,
  CanvasOpUpsertNode,
  CanvasOpUpdateFields,
  CanvasOpMoveToFrame,
  CanvasOpConnect,
  CanvasOpDisconnect,
  CanvasOpAddSticky,
  CanvasOpDeleteElement,
  CanvasOpSetProposal,
]);
export type CanvasOp = typeof CanvasOp.Type;

export const CanvasLayoutAlgorithm = Schema.Literals(["dag_lr", "dag_tb", "grid", "swimlane"]);
export type CanvasLayoutAlgorithm = typeof CanvasLayoutAlgorithm.Type;

export const CanvasLayoutScope = Schema.Union([
  Schema.Literal("all"),
  Schema.Struct({
    frameId: TrimmedNonEmptyString,
  }),
]);
export type CanvasLayoutScope = typeof CanvasLayoutScope.Type;

export const CanvasDiffBucket = Schema.Literals([
  "added",
  "removed",
  "content_changed",
  "reconnected",
  "frame_changed",
  "geometry_only",
  "unchanged",
]);
export type CanvasDiffBucket = typeof CanvasDiffBucket.Type;

export const CanvasDiffFieldChange = Schema.Struct({
  field: TrimmedNonEmptyString,
  before: Schema.Unknown,
  after: Schema.Unknown,
});
export type CanvasDiffFieldChange = typeof CanvasDiffFieldChange.Type;

export const CanvasDiffGeometryDelta = Schema.Struct({
  dx: Schema.Finite,
  dy: Schema.Finite,
  dw: Schema.Finite,
  dh: Schema.Finite,
  distancePx: Schema.Finite,
});
export type CanvasDiffGeometryDelta = typeof CanvasDiffGeometryDelta.Type;

export const CanvasDiffItem = Schema.Struct({
  id: TrimmedNonEmptyString,
  elementType: B3CanvasElementType,
  bucket: CanvasDiffBucket,
  frameId: Schema.NullOr(TrimmedNonEmptyString),
  previousFrameId: Schema.NullOr(TrimmedNonEmptyString),
  label: Schema.String,
  fieldChanges: Schema.Array(CanvasDiffFieldChange),
  geometryDelta: Schema.optional(CanvasDiffGeometryDelta),
  before: Schema.optional(B3CanvasElement),
  after: Schema.optional(B3CanvasElement),
});
export type CanvasDiffItem = typeof CanvasDiffItem.Type;

export const CanvasDiffCounts = Schema.Struct({
  added: NonNegativeInt,
  removed: NonNegativeInt,
  content_changed: NonNegativeInt,
  reconnected: NonNegativeInt,
  frame_changed: NonNegativeInt,
  geometry_only: NonNegativeInt,
  unchanged: NonNegativeInt,
  total: NonNegativeInt,
});
export type CanvasDiffCounts = typeof CanvasDiffCounts.Type;

export const CanvasDiffFrameGroup = Schema.Struct({
  frameId: Schema.NullOr(TrimmedNonEmptyString),
  frameTitle: Schema.String,
  counts: CanvasDiffCounts,
  items: Schema.Array(CanvasDiffItem),
});
export type CanvasDiffFrameGroup = typeof CanvasDiffFrameGroup.Type;

export const CanvasDiffResult = Schema.Struct({
  hideGeometryOnly: Schema.Boolean,
  moveThresholdPx: Schema.Finite,
  counts: CanvasDiffCounts,
  visibleCounts: CanvasDiffCounts,
  items: Schema.Array(CanvasDiffItem),
  frameGroups: Schema.Array(CanvasDiffFrameGroup),
});
export type CanvasDiffResult = typeof CanvasDiffResult.Type;

export const CanvasInspectionElementCounts = Schema.Struct({
  total: NonNegativeInt,
  frames: NonNegativeInt,
  nodes: NonNegativeInt,
  edges: NonNegativeInt,
  stickies: NonNegativeInt,
  annotations: NonNegativeInt,
  proposals: NonNegativeInt,
  actionableStickies: NonNegativeInt,
  actionableProposals: NonNegativeInt,
});
export type CanvasInspectionElementCounts = typeof CanvasInspectionElementCounts.Type;

export const CanvasInspectionMeta = Schema.Struct({
  schemaVersion: Schema.Literal(CANVAS_SCHEMA_VERSION),
  preset: B3CanvasPreset,
  styleDefaults: B3CanvasStyleDefaults,
  elementCounts: CanvasInspectionElementCounts,
  filteredFrameId: Schema.NullOr(TrimmedNonEmptyString),
  onlyActionable: Schema.Boolean,
  truncatedBodies: NonNegativeInt,
});
export type CanvasInspectionMeta = typeof CanvasInspectionMeta.Type;

export const CanvasInspectionFrame = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: Schema.String,
  color: Schema.optional(Schema.String),
  tags: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  nodeCount: NonNegativeInt,
  stickyCount: NonNegativeInt,
});
export type CanvasInspectionFrame = typeof CanvasInspectionFrame.Type;

export const CanvasInspectionNode = Schema.Struct({
  id: TrimmedNonEmptyString,
  shape: B3CanvasNodeShape,
  title: Schema.String,
  body: Schema.optional(Schema.String),
  bodyTruncated: Schema.optional(Schema.Boolean),
  status: Schema.optional(B3CanvasNodeStatus),
  fields: Schema.optional(Schema.Record(Schema.String, B3CanvasFieldValue)),
  codeRef: Schema.optional(B3CanvasCodeRef),
  frameId: Schema.NullOr(TrimmedNonEmptyString),
  proposal: Schema.optional(B3CanvasProposalMeta),
  trustLevel: Schema.optional(B3CanvasTrustLevel),
});
export type CanvasInspectionNode = typeof CanvasInspectionNode.Type;

export const CanvasInspectionEdge = Schema.Struct({
  id: TrimmedNonEmptyString,
  fromId: TrimmedNonEmptyString,
  toId: TrimmedNonEmptyString,
  label: Schema.optional(Schema.String),
  lineStyle: B3CanvasEdgeLineStyle,
  directed: Schema.Boolean,
  proposal: Schema.optional(B3CanvasProposalMeta),
  trustLevel: Schema.optional(B3CanvasTrustLevel),
});
export type CanvasInspectionEdge = typeof CanvasInspectionEdge.Type;

export const CanvasInspectionSticky = Schema.Struct({
  id: TrimmedNonEmptyString,
  text: Schema.String,
  color: B3CanvasStickyColor,
  status: B3CanvasStickyStatus,
  attachedToId: Schema.NullOr(TrimmedNonEmptyString),
  frameId: Schema.NullOr(TrimmedNonEmptyString),
  linkedAnchorId: Schema.NullOr(TrimmedNonEmptyString),
  authorLabel: TrimmedNonEmptyString,
  authorKind: B3CanvasAuthorKind,
  trustLevel: B3CanvasTrustLevel,
});
export type CanvasInspectionSticky = typeof CanvasInspectionSticky.Type;

export const CanvasInspectionProposal = Schema.Struct({
  proposalId: TrimmedNonEmptyString,
  elementId: TrimmedNonEmptyString,
  elementType: Schema.Literals(["node", "edge"]),
  state: B3CanvasProposalState,
  action: B3CanvasProposalAction,
  targetElementId: Schema.NullOr(TrimmedNonEmptyString),
  rationale: Schema.optional(Schema.String),
  linkedAnchorId: Schema.NullOr(TrimmedNonEmptyString),
  authorLabel: TrimmedNonEmptyString,
  authorKind: B3CanvasAuthorKind,
  trustLevel: B3CanvasTrustLevel,
  createdAt: IsoDateTime,
});
export type CanvasInspectionProposal = typeof CanvasInspectionProposal.Type;

export const CanvasInspectionAnnotation = Schema.Struct({
  id: TrimmedNonEmptyString,
  subtype: B3CanvasAnnotationSubtype,
  frameId: Schema.NullOr(TrimmedNonEmptyString),
  text: Schema.optional(Schema.String),
});
export type CanvasInspectionAnnotation = typeof CanvasInspectionAnnotation.Type;

export const CanvasInspectionResult = Schema.Struct({
  meta: CanvasInspectionMeta,
  frames: Schema.Array(CanvasInspectionFrame),
  nodes: Schema.Array(CanvasInspectionNode),
  edges: Schema.Array(CanvasInspectionEdge),
  stickies: Schema.Array(CanvasInspectionSticky),
  proposals: Schema.Array(CanvasInspectionProposal),
  annotations: Schema.Array(CanvasInspectionAnnotation),
});
export type CanvasInspectionResult = typeof CanvasInspectionResult.Type;

export const CanvasPatchConflict = Schema.Struct({
  elementId: TrimmedNonEmptyString,
  reason: Schema.Literals(["human_currently_editing"]),
  editorLabel: Schema.optional(TrimmedNonEmptyString),
});
export type CanvasPatchConflict = typeof CanvasPatchConflict.Type;

export const ProjectHubCanvasPatchInput = Schema.Struct({
  projectId: ProjectId,
  artifactId: TrimmedNonEmptyString,
  expectedVersion: Schema.optional(PositiveInt),
  changeNote: TrimmedNonEmptyString,
  ops: Schema.Array(CanvasOp),
  force: Schema.optional(Schema.Boolean),
});
export type ProjectHubCanvasPatchInput = typeof ProjectHubCanvasPatchInput.Type;

export const ProjectHubCanvasPatchResult = Schema.Struct({
  artifact: ProjectArtifactMeta,
  version: ProjectArtifactVersion,
  createdIds: Schema.Array(TrimmedNonEmptyString),
  updatedIds: Schema.Array(TrimmedNonEmptyString),
  deletedIds: Schema.Array(TrimmedNonEmptyString),
  conflicts: Schema.Array(CanvasPatchConflict),
});
export type ProjectHubCanvasPatchResult = typeof ProjectHubCanvasPatchResult.Type;

export const ProjectHubCanvasLayoutInput = Schema.Struct({
  projectId: ProjectId,
  artifactId: TrimmedNonEmptyString,
  scope: CanvasLayoutScope,
  algorithm: CanvasLayoutAlgorithm,
  expectedVersion: Schema.optional(PositiveInt),
  changeNote: Schema.optional(TrimmedNonEmptyString),
});
export type ProjectHubCanvasLayoutInput = typeof ProjectHubCanvasLayoutInput.Type;

export const ProjectHubCanvasLayoutResult = Schema.Struct({
  artifact: ProjectArtifactMeta,
  version: ProjectArtifactVersion,
  movedIds: Schema.Array(TrimmedNonEmptyString),
});
export type ProjectHubCanvasLayoutResult = typeof ProjectHubCanvasLayoutResult.Type;

export const ProjectHubCanvasDiffInput = Schema.Struct({
  projectId: ProjectId,
  artifactId: TrimmedNonEmptyString,
  fromVersion: PositiveInt,
  toVersion: PositiveInt,
  hideGeometryOnly: Schema.optional(Schema.Boolean),
  moveThresholdPx: Schema.optional(Schema.Finite),
});
export type ProjectHubCanvasDiffInput = typeof ProjectHubCanvasDiffInput.Type;

export const ProjectHubCanvasDiffResult = Schema.Struct({
  artifactId: TrimmedNonEmptyString,
  fromVersion: PositiveInt,
  toVersion: PositiveInt,
  diff: CanvasDiffResult,
});
export type ProjectHubCanvasDiffResult = typeof ProjectHubCanvasDiffResult.Type;

export const ProjectHubCanvasSubmitProposalsInput = Schema.Struct({
  projectId: ProjectId,
  artifactId: TrimmedNonEmptyString,
  stickyIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  proposalIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  note: Schema.optional(Schema.String),
  expectedVersion: Schema.optional(PositiveInt),
});
export type ProjectHubCanvasSubmitProposalsInput = typeof ProjectHubCanvasSubmitProposalsInput.Type;

export const ProjectHubCanvasSubmitProposalsResult = Schema.Struct({
  artifact: ProjectArtifactMeta,
  version: ProjectArtifactVersion,
  submittedStickyIds: Schema.Array(TrimmedNonEmptyString),
  submittedProposalIds: Schema.Array(TrimmedNonEmptyString),
  anchorIds: Schema.Array(TrimmedNonEmptyString),
});
export type ProjectHubCanvasSubmitProposalsResult =
  typeof ProjectHubCanvasSubmitProposalsResult.Type;

export const ProjectHubCanvasResolveProposalInput = Schema.Struct({
  projectId: ProjectId,
  artifactId: TrimmedNonEmptyString,
  proposalId: TrimmedNonEmptyString,
  decision: B3CanvasProposalDecision,
  replyBody: Schema.optional(Schema.String),
  extraOps: Schema.optional(Schema.Array(CanvasOp)),
  changeNote: Schema.optional(TrimmedNonEmptyString),
  expectedVersion: Schema.optional(PositiveInt),
});
export type ProjectHubCanvasResolveProposalInput = typeof ProjectHubCanvasResolveProposalInput.Type;

export const ProjectHubCanvasResolveProposalResult = Schema.Struct({
  artifact: ProjectArtifactMeta,
  version: ProjectArtifactVersion,
  proposalId: TrimmedNonEmptyString,
  decision: B3CanvasProposalDecision,
  resolvedAnchorId: Schema.NullOr(TrimmedNonEmptyString),
});
export type ProjectHubCanvasResolveProposalResult =
  typeof ProjectHubCanvasResolveProposalResult.Type;
