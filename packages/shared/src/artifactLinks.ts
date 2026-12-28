import { EnvironmentId, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { UNFINISHED_DRIVE_PATH } from "./markdownLinks.ts";

export const ARTIFACT_LINK_PROTOCOL = "t3-artifact";
const V1_PREFIX = `${ARTIFACT_LINK_PROTOCOL}://v1/`;

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeProjectId = Schema.decodeUnknownOption(ProjectId);
const decodeArtifactId = Schema.decodeUnknownOption(TrimmedNonEmptyString);

export interface ArtifactLink {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly artifactId: string;
}

// Escapes even URL-safe punctuation so Markdown link destinations and prose punctuation never collide.
const encodeSegment = (value: string) =>
  encodeURIComponent(value).replace(
    /[.!~*'()]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );

const UNSAFE_RAW_CHARS = /[\s<>\\?#\p{Cc}]/u;
const CONTROL_CHARS = /\p{Cc}/u;

const decodeSafeSegment = (raw: string): string | null => {
  if (raw.length === 0) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (
    decoded.length === 0 ||
    decoded !== decoded.trim() ||
    decoded === "." ||
    decoded === ".." ||
    CONTROL_CHARS.test(decoded)
  ) {
    return null;
  }
  return decoded;
};

/** Encodes a deep link targeting one Project Hub artifact on a specific environment and project. */
export function artifactLinkHref(ref: ArtifactLink): string {
  return `${V1_PREFIX}${encodeSegment(ref.environmentId)}/${encodeSegment(ref.projectId)}/${encodeSegment(ref.artifactId)}`;
}

/**
 * Parses a strict `t3-artifact://v1/<envId>/<projectId>/<artifactId>` link.
 * Rejects unknown versions, extra/missing path segments, query/hash fragments, control chars,
 * and malformed percent-encodings.
 */
export function parseArtifactLinkHref(href: string): ArtifactLink | null {
  if (!href.startsWith(V1_PREFIX)) return null;
  const rest = href.slice(V1_PREFIX.length);
  if (rest.length === 0 || UNSAFE_RAW_CHARS.test(rest)) return null;
  const parts = rest.split("/");
  if (parts.length !== 3) return null;
  const rawEnv = decodeSafeSegment(parts[0]!);
  const rawProject = decodeSafeSegment(parts[1]!);
  const rawArtifact = decodeSafeSegment(parts[2]!);
  if (rawEnv === null || rawProject === null || rawArtifact === null) return null;
  const environmentId = Option.getOrNull(decodeEnvironmentId(rawEnv));
  const projectId = Option.getOrNull(decodeProjectId(rawProject));
  const artifactId = Option.getOrNull(decodeArtifactId(rawArtifact));
  if (environmentId === null || projectId === null || artifactId === null) return null;
  return { environmentId, projectId, artifactId };
}

const escapeLinkLabel = (label: string | undefined) =>
  label
    ?.replace(/\s+/g, " ")
    .trim()
    .replace(/[[\]\\*_`~<&|$]/g, (character, index: number, text: string) =>
      UNFINISHED_DRIVE_PATH.test(text.slice(text.lastIndexOf(" ", index) + 1, index))
        ? `&#${character.charCodeAt(0)};`
        : `\\${character}`,
    );

/** Formats a Markdown link `[Title](t3-artifact://v1/...)` that agents can cite verbatim. */
export function formatArtifactLink(ref: ArtifactLink, label?: string): string {
  const href = artifactLinkHref(ref);
  const cleaned = escapeLinkLabel(label);
  return cleaned ? `[${cleaned}](${href})` : `<${href}>`;
}

/** Encodes a hosted web URL targeting one Project Hub artifact for callers outside T3 Code. */
export function hostedArtifactLink(ref: ArtifactLink, origin: string): string {
  const url = new URL(
    `/project-hub/${encodeSegment(ref.environmentId)}/${encodeSegment(ref.projectId)}`,
    origin,
  );
  url.searchParams.set("tab", "artifacts");
  url.searchParams.set("artifact", ref.artifactId);
  return url.toString();
}
