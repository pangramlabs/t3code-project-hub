import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  ProjectArtifactCommentAnchor,
  ProjectHubArtifactCreateCommentInput,
} from "./projectHub.ts";

const legacyAnchorSchema = Schema.Struct({
  id: TrimmedNonEmptyString,
  projectId: ProjectId,
  artifactId: TrimmedNonEmptyString,
  artifactVersion: PositiveInt,
  rootPostId: TrimmedNonEmptyString,
  anchorKind: Schema.optional(Schema.Literals(["text_range", "document"])),
  quote: Schema.String,
  prefixContext: Schema.String,
  suffixContext: Schema.String,
  startOffset: NonNegativeInt,
  endOffset: NonNegativeInt,
  resolvedAt: Schema.NullOr(IsoDateTime),
  resolvedBy: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

const isValidCreateInput = Schema.is(ProjectHubArtifactCreateCommentInput);
const encodeAnchor = Schema.encodeSync(ProjectArtifactCommentAnchor);
const decodeAnchor = Schema.decodeUnknownSync(ProjectArtifactCommentAnchor);
const decodeLegacyAnchor = Schema.decodeUnknownSync(legacyAnchorSchema);

it("requires a bounded selector, readable quote and zero offsets only on element picks", () => {
  const input = {
    projectId: ProjectId.make("project"),
    artifactId: "a",
    artifactVersion: 1,
    body: "Move",
    anchorKind: "element",
    elementSelector: "#go",
    quote: "button Go",
    startOffset: 0,
    endOffset: 0,
  };
  expect(isValidCreateInput(input)).toBe(true);
  for (const patch of [
    { elementSelector: undefined },
    { elementSelector: " " },
    { elementSelector: "x".repeat(513) },
    { quote: " " },
    { quote: "x".repeat(241) },
    { endOffset: 1 },
    { anchorKind: "document" },
  ])
    expect(isValidCreateInput({ ...input, ...patch })).toBe(false);
});

it("encodes element anchors as .35-compatible document anchors on the wire and decodes them back to element", () => {
  const anchor: ProjectArtifactCommentAnchor = {
    id: "anchor-1",
    projectId: ProjectId.make("project"),
    artifactId: "artifact-1",
    artifactVersion: 1,
    rootPostId: "post-1",
    anchorKind: "element",
    elementSelector: "#go",
    quote: "button Go",
    prefixContext: "",
    suffixContext: "",
    startOffset: 0,
    endOffset: 0,
    resolvedAt: null,
    resolvedBy: null,
    createdAt: IsoDateTime.make("2026-12-12T17:00:00.000Z"),
    updatedAt: IsoDateTime.make("2026-12-12T17:00:00.000Z"),
  };
  const encoded = encodeAnchor(anchor);
  expect(encoded.anchorKind).toBe("document");
  expect(encoded.elementSelector).toBe("#go");
  expect(decodeLegacyAnchor(encoded).anchorKind).toBe("document");
  const decoded = decodeAnchor(encoded);
  expect(decoded.anchorKind).toBe("element");
  expect(decoded.elementSelector).toBe("#go");
});
