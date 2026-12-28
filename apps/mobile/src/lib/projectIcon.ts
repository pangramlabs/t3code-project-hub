import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { ProjectIconColor, type ProjectIconOverride } from "@t3tools/contracts/project";
import { isProjectFaviconFallbackUrl } from "@t3tools/shared/projectFavicon";
import { projectMonogram } from "@t3tools/shared/projectMonogram";
import type { AppSymbolName } from "../components/ui/AppSymbol";

export type ProjectIconGlyph =
  | { readonly kind: "emoji"; readonly emoji: string }
  | { readonly kind: "monogram"; readonly text: string; readonly color: ProjectIconColor };

const LEADING_EMOJI_RE =
  /^(?:\p{Regional_Indicator}{2}|[#*0-9]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*)/u;

/** Hermes lacks Intl.Segmenter; fold Indic virama conjuncts and combining marks into base characters. */
export function countGlyphs(text: string): number {
  return Array.from(
    text
      .replace(/[\u094D\u09CD\u0A4D\u0ACD\u0B4D\u0BCD\u0C4D\u0CCD\u0D4D\u0DCA]\p{L}/gu, "")
      .replace(/\p{M}/gu, ""),
  ).length;
}

export function firstEmoji(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  return LEADING_EMOJI_RE.exec(trimmed)?.[0] ?? null;
}

function projectMonogramColor(projectName: string): ProjectIconColor {
  // Same mapping as en-US, but Hermes on Android routes the locale-aware call through Java (~5 ms each).
  const seed = projectName.normalize("NFKC").trim().toLowerCase() || "project";
  let index = 0;
  for (const glyph of seed) {
    index = (index * 31 + (glyph.codePointAt(0) ?? 0)) % ProjectIconColor.literals.length;
  }
  return ProjectIconColor.literals[index] ?? "blue";
}

export function projectAutoMonogram(projectTitle: string): ProjectIconGlyph | null {
  if (!projectTitle.trim()) return null;
  return {
    kind: "monogram",
    text: projectMonogram(projectTitle),
    color: projectMonogramColor(projectTitle),
  };
}

export function resolveProjectIconGlyph(
  projectIcon: ProjectIconOverride | null | undefined,
  projectTitle: string,
): ProjectIconGlyph | null {
  switch (projectIcon?.kind) {
    case "emoji":
      return { kind: "emoji", emoji: projectIcon.emoji };
    case "monogram":
      return { kind: "monogram", text: projectIcon.text, color: projectIcon.color };
    case "lucide":
      return { kind: "monogram", text: projectMonogram(projectTitle), color: projectIcon.color };
    case undefined:
      return null;
  }
}

export const SYMBOL_BY_LUCIDE_NAME: Partial<Record<string, AppSymbolName>> = {
  "message-square-dashed": "text.bubble",
  "folder-code": "folder",
  code: "chevron.left.forwardslash.chevron.right",
  terminal: "terminal",
  bot: "robot",
  brain: "brain",
  "flask-conical": "flask",
  globe: "globe",
  server: "server.rack",
  database: "internaldrive",
  smartphone: "iphone",
  laptop: "laptopcomputer",
  cloud: "cloud",
  box: "cube",
  star: "star",
  zap: "bolt.circle",
  hammer: "hammer",
  wrench: "wrench.and.screwdriver",
  target: "target",
  palette: "paintbrush",
  "git-branch": "arrow.triangle.branch",
  "layout-grid": "square.grid.2x2",
};

export const PROJECT_ICON_LUCIDE_OPTIONS: ReadonlyArray<{
  readonly name: string;
  readonly symbol: AppSymbolName;
}> = Object.entries(SYMBOL_BY_LUCIDE_NAME).flatMap(([name, symbol]) =>
  symbol ? [{ name, symbol }] : [],
);

export const PROJECT_ICON_QUICK_EMOJIS = [
  "💻",
  "🚀",
  "🧪",
  "⚡",
  "📦",
  "🌐",
  "🤖",
  "📱",
  "🔧",
  "🎯",
  "🔥",
  "✨",
] as const;

const SCRATCH_PROJECT_ICON = {
  kind: "lucide",
  name: "message-square-dashed",
  color: "gray",
} as const satisfies ProjectIconOverride;

const MONOGRAM_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}\u200c\u200d]*$/u;

export function isValidProjectMonogram(text: string): boolean {
  const normalized = text.normalize("NFKC").trim();
  return (
    normalized.length > 0 &&
    normalized.length <= 32 &&
    MONOGRAM_PATTERN.test(normalized) &&
    countGlyphs(normalized) >= 1 &&
    countGlyphs(normalized) <= 2
  );
}

export function defaultProjectIcon(project: { readonly isScratch?: boolean }): {
  readonly faviconPath: null;
  readonly projectIcon: ProjectIconOverride | null;
} {
  return { faviconPath: null, projectIcon: project.isScratch ? SCRATCH_PROJECT_ICON : null };
}

export function hasDefaultProjectIcon(project: {
  readonly isScratch?: boolean;
  readonly faviconPath?: string | null;
  readonly projectIcon?: ProjectIconOverride | null;
}): boolean {
  if (project.faviconPath != null) return false;
  const icon = project.projectIcon ?? null;
  if (!project.isScratch) return icon === null;
  return (
    icon?.kind === "lucide" &&
    icon.name === SCRATCH_PROJECT_ICON.name &&
    icon.color === SCRATCH_PROJECT_ICON.color
  );
}

export function resolveProjectIconSymbol(
  projectIcon: ProjectIconOverride | null | undefined,
): { readonly name: AppSymbolName; readonly color: ProjectIconColor } | null {
  if (projectIcon?.kind !== "lucide") return null;
  const name = SYMBOL_BY_LUCIDE_NAME[projectIcon.name];
  return name ? { name, color: projectIcon.color } : null;
}

export type ProjectChipIcon = { readonly kind: "favicon"; readonly uri: string } | ProjectIconGlyph;

interface ProjectChipIconSource {
  readonly title: string;
  readonly workspaceRoot: string;
  readonly projectIcon?: ProjectIconOverride | null;
}

export function resolveProjectChipIcon<Project extends ProjectChipIconSource>(
  project: Project,
  scratchWorkspaceRoot: string | null | undefined,
  faviconUrl: (source: Project) => string | null,
  fallbacks: ReadonlyArray<Project> = [],
): ProjectChipIcon | null {
  if (isScratchProject(project, scratchWorkspaceRoot)) return null;
  for (const source of [project, ...fallbacks]) {
    const glyph = resolveProjectIconGlyph(source.projectIcon, project.title);
    if (glyph) return glyph;
    const url = faviconUrl(source);
    if (url && !isProjectFaviconFallbackUrl(url)) return { kind: "favicon", uri: url };
  }
  return projectAutoMonogram(project.title);
}

const PROJECT_ICON_COLOR_CLASSES: Record<
  ProjectIconColor,
  {
    readonly text: string;
    readonly tint: string;
    readonly background: string;
    readonly swatch: string;
  }
> = {
  gray: {
    text: "text-gray-500",
    tint: "accent-gray-500",
    background: "bg-gray-500/15",
    swatch: "bg-gray-500",
  },
  red: {
    text: "text-red-500",
    tint: "accent-red-500",
    background: "bg-red-500/15",
    swatch: "bg-red-500",
  },
  orange: {
    text: "text-orange-500",
    tint: "accent-orange-500",
    background: "bg-orange-500/15",
    swatch: "bg-orange-500",
  },
  amber: {
    text: "text-amber-500",
    tint: "accent-amber-500",
    background: "bg-amber-500/15",
    swatch: "bg-amber-500",
  },
  yellow: {
    text: "text-yellow-500",
    tint: "accent-yellow-500",
    background: "bg-yellow-500/15",
    swatch: "bg-yellow-500",
  },
  lime: {
    text: "text-lime-500",
    tint: "accent-lime-500",
    background: "bg-lime-500/15",
    swatch: "bg-lime-500",
  },
  green: {
    text: "text-green-500",
    tint: "accent-green-500",
    background: "bg-green-500/15",
    swatch: "bg-green-500",
  },
  emerald: {
    text: "text-emerald-500",
    tint: "accent-emerald-500",
    background: "bg-emerald-500/15",
    swatch: "bg-emerald-500",
  },
  teal: {
    text: "text-teal-500",
    tint: "accent-teal-500",
    background: "bg-teal-500/15",
    swatch: "bg-teal-500",
  },
  cyan: {
    text: "text-cyan-500",
    tint: "accent-cyan-500",
    background: "bg-cyan-500/15",
    swatch: "bg-cyan-500",
  },
  sky: {
    text: "text-sky-500",
    tint: "accent-sky-500",
    background: "bg-sky-500/15",
    swatch: "bg-sky-500",
  },
  blue: {
    text: "text-blue-500",
    tint: "accent-blue-500",
    background: "bg-blue-500/15",
    swatch: "bg-blue-500",
  },
  indigo: {
    text: "text-indigo-500",
    tint: "accent-indigo-500",
    background: "bg-indigo-500/15",
    swatch: "bg-indigo-500",
  },
  violet: {
    text: "text-violet-500",
    tint: "accent-violet-500",
    background: "bg-violet-500/15",
    swatch: "bg-violet-500",
  },
  purple: {
    text: "text-purple-500",
    tint: "accent-purple-500",
    background: "bg-purple-500/15",
    swatch: "bg-purple-500",
  },
  fuchsia: {
    text: "text-fuchsia-500",
    tint: "accent-fuchsia-500",
    background: "bg-fuchsia-500/15",
    swatch: "bg-fuchsia-500",
  },
  pink: {
    text: "text-pink-500",
    tint: "accent-pink-500",
    background: "bg-pink-500/15",
    swatch: "bg-pink-500",
  },
  rose: {
    text: "text-rose-500",
    tint: "accent-rose-500",
    background: "bg-rose-500/15",
    swatch: "bg-rose-500",
  },
};

export function projectIconColorClassNames(color: ProjectIconColor) {
  return PROJECT_ICON_COLOR_CLASSES[color];
}
