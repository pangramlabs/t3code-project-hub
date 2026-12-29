import type {
  B3CanvasAnnotationElement,
  B3CanvasDocumentV1,
  B3CanvasEdgeElement,
  B3CanvasElement,
  B3CanvasFrameElement,
  B3CanvasNodeElement,
  B3CanvasNodeStatus,
  B3CanvasProposalMeta,
  B3CanvasStickyColor,
  B3CanvasStickyElement,
  CanvasDiffBucket,
  CanvasDiffItem,
  CanvasDiffResult,
} from "@t3tools/contracts/projectHubCanvas";

export interface RenderCanvasToSvgOptions {
  readonly theme?: "dark" | "light";
  readonly frameId?: string;
  readonly elementIds?: ReadonlyArray<string>;
  readonly diff?: CanvasDiffResult;
  readonly maxWidthPx?: number;
}

interface ThemePalette {
  readonly bg: string;
  readonly frameFill: string;
  readonly frameStroke: string;
  readonly frameTitle: string;
  readonly cardFill: string;
  readonly cardStroke: string;
  readonly textPrimary: string;
  readonly textSecondary: string;
  readonly textMuted: string;
  readonly edgeStroke: string;
  readonly edgeLabelBg: string;
  readonly divider: string;
}

const DARK_PALETTE: ThemePalette = {
  bg: "#0b0d12",
  frameFill: "#121622",
  frameStroke: "#2a3245",
  frameTitle: "#e2e8f0",
  cardFill: "#171c28",
  cardStroke: "#334155",
  textPrimary: "#f8fafc",
  textSecondary: "#cbd5e1",
  textMuted: "#94a3b8",
  edgeStroke: "#64748b",
  edgeLabelBg: "#0f172a",
  divider: "#242c3d",
};

const LIGHT_PALETTE: ThemePalette = {
  bg: "#f8fafc",
  frameFill: "#f1f5f9",
  frameStroke: "#cbd5e1",
  frameTitle: "#0f172a",
  cardFill: "#ffffff",
  cardStroke: "#cbd5e1",
  textPrimary: "#0f172a",
  textSecondary: "#334155",
  textMuted: "#64748b",
  edgeStroke: "#475569",
  edgeLabelBg: "#ffffff",
  divider: "#e2e8f0",
};

const STICKY_COLORS_DARK: Readonly<
  Record<B3CanvasStickyColor, { fill: string; stroke: string; text: string }>
> = {
  yellow: { fill: "#3b3214", stroke: "#eab308", text: "#fef08a" },
  amber: { fill: "#3d2712", stroke: "#f59e0b", text: "#fde68a" },
  blue: { fill: "#162942", stroke: "#3b82f6", text: "#bfdbfe" },
  green: { fill: "#133324", stroke: "#10b981", text: "#a7f3d0" },
  pink: { fill: "#3d182d", stroke: "#ec4899", text: "#fbcfe8" },
  violet: { fill: "#2a1b47", stroke: "#8b5cf6", text: "#ddd6fe" },
};

const STICKY_COLORS_LIGHT: Readonly<
  Record<B3CanvasStickyColor, { fill: string; stroke: string; text: string }>
> = {
  yellow: { fill: "#fef9c3", stroke: "#ca8a04", text: "#422006" },
  amber: { fill: "#ffedd5", stroke: "#d97706", text: "#451a03" },
  blue: { fill: "#dbeafe", stroke: "#2563eb", text: "#1e3a8a" },
  green: { fill: "#d1fae5", stroke: "#059669", text: "#064e3b" },
  pink: { fill: "#fce7f3", stroke: "#db2777", text: "#831843" },
  violet: { fill: "#ede9fe", stroke: "#7c3aed", text: "#4c1d95" },
};

const STATUS_BADGE_COLORS: Readonly<Record<B3CanvasNodeStatus, { bg: string; fg: string }>> = {
  planned: { bg: "#334155", fg: "#e2e8f0" },
  running: { bg: "#1d4ed8", fg: "#dbeafe" },
  passed: { bg: "#047857", fg: "#d1fae5" },
  failed: { bg: "#b91c1c", fg: "#fee2e2" },
  blocked: { bg: "#b45309", fg: "#fef3c7" },
  paused: { bg: "#475569", fg: "#f1f5f9" },
};

const DIFF_HALO_COLORS: Readonly<
  Record<CanvasDiffBucket, { stroke: string; badgeBg: string; symbol: string }>
> = {
  added: { stroke: "#22c55e", badgeBg: "#16a34a", symbol: "+" },
  removed: { stroke: "#ef4444", badgeBg: "#dc2626", symbol: "-" },
  content_changed: { stroke: "#f59e0b", badgeBg: "#d97706", symbol: "~" },
  reconnected: { stroke: "#8b5cf6", badgeBg: "#7c3aed", symbol: "⇄" },
  frame_changed: { stroke: "#3b82f6", badgeBg: "#2563eb", symbol: "→" },
  geometry_only: { stroke: "#94a3b8", badgeBg: "#64748b", symbol: "↔" },
  unchanged: { stroke: "#64748b", badgeBg: "#475569", symbol: "" },
};

const SAFE_HEX_COLOR = /^#[0-9a-fA-F]{3,8}$/;
const NAMED_SAFE_COLORS: Readonly<Record<string, string>> = {
  yellow: "#eab308",
  amber: "#f59e0b",
  blue: "#3b82f6",
  green: "#10b981",
  pink: "#ec4899",
  violet: "#8b5cf6",
  red: "#ef4444",
  slate: "#64748b",
  indigo: "#6366f1",
  teal: "#14b8a6",
};

const MIN_SVG_WIDTH_PX = 64;
const MAX_SVG_WIDTH_PX = 4_096;
const MAX_SVG_HEIGHT_PX = 8_192;
const MAX_VIEWBOX_SPAN = 200_000;
const XML_CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export function escapeXml(raw: string): string {
  return raw
    .replace(XML_CONTROL_CHARS, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function sanitizeColor(raw: string | undefined, fallback: string): string {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (SAFE_HEX_COLOR.test(trimmed)) return trimmed;
  const lower = trimmed.toLowerCase();
  return Object.hasOwn(NAMED_SAFE_COLORS, lower) ? NAMED_SAFE_COLORS[lower]! : fallback;
}

function fontStack(fontFamily: B3CanvasDocumentV1["styleDefaults"]["fontFamily"]): string {
  switch (fontFamily) {
    case "mono":
      return "ui-monospace, SFMono-Regular, Menlo, monospace";
    case "hand":
      return "Comic Sans MS, Chalkboard SE, sans-serif";
    case "sans":
      return "Inter, system-ui, -apple-system, Segoe UI, sans-serif";
  }
}

function wrapLines(text: string, maxCharsPerLine: number, maxLines: number): ReadonlyArray<string> {
  const limit = Math.max(8, maxCharsPerLine);
  const words = text.replace(/\r\n/g, "\n").split(/\s+/);
  const lines: Array<string> = [];
  let current = "";

  for (const word of words) {
    if (word.length === 0) continue;
    const candidate = current.length === 0 ? word : `${current} ${word}`;
    if (candidate.length <= limit) {
      current = candidate;
    } else {
      if (current.length > 0) {
        lines.push(current);
        if (lines.length >= maxLines) break;
      }
      current = word.length > limit ? `${word.slice(0, limit - 1)}…` : word;
    }
  }
  if (lines.length < maxLines && current.length > 0) {
    lines.push(current);
  }
  return lines;
}

function fmt(n: number): string {
  return Number.isFinite(n) ? String(Math.round(n * 100) / 100) : "0";
}

interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function expandBounds(bounds: Bounds, x: number, y: number, w: number, h: number): void {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) {
    return;
  }
  if (x < bounds.minX) bounds.minX = x;
  if (y < bounds.minY) bounds.minY = y;
  if (x + w > bounds.maxX) bounds.maxX = x + w;
  if (y + h > bounds.maxY) bounds.maxY = y + h;
}

function anchorPoint(
  from: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
  to: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
): { readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number } {
  const fcX = from.x + from.w / 2;
  const fcY = from.y + from.h / 2;
  const tcX = to.x + to.w / 2;
  const tcY = to.y + to.h / 2;
  const dx = tcX - fcX;
  const dy = tcY - fcY;

  if (Math.abs(dx) >= Math.abs(dy)) {
    const x1 = dx >= 0 ? from.x + from.w : from.x;
    const x2 = dx >= 0 ? to.x : to.x + to.w;
    return { x1, y1: fcY, x2, y2: tcY };
  }
  const y1 = dy >= 0 ? from.y + from.h : from.y;
  const y2 = dy >= 0 ? to.y : to.y + to.h;
  return { x1: fcX, y1, x2: tcX, y2 };
}

function renderArrowHead(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  color: string,
  size = 9,
): string {
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const spread = Math.PI / 6;
  const p1x = x2 - size * Math.cos(angle - spread);
  const p1y = y2 - size * Math.sin(angle - spread);
  const p2x = x2 - size * Math.cos(angle + spread);
  const p2y = y2 - size * Math.sin(angle + spread);
  return `<polygon points="${fmt(x2)},${fmt(y2)} ${fmt(p1x)},${fmt(p1y)} ${fmt(p2x)},${fmt(p2y)}" fill="${color}"/>`;
}

function renderDiffBadge(x: number, y: number, bucket: CanvasDiffBucket): string {
  const style = DIFF_HALO_COLORS[bucket];
  if (!style.symbol) return "";
  return `<g><rect x="${fmt(x - 10)}" y="${fmt(y - 10)}" width="20" height="20" rx="10" fill="${style.badgeBg}"/><text x="${fmt(x)}" y="${fmt(y + 4)}" text-anchor="middle" font-size="11" font-weight="700" fill="#ffffff">${escapeXml(style.symbol)}</text></g>`;
}

function renderFrame(
  frame: B3CanvasFrameElement,
  palette: ThemePalette,
  diffItem: CanvasDiffItem | undefined,
  dimmed: boolean,
): string {
  const accent = sanitizeColor(frame.color, palette.frameStroke);
  const opacityAttr = dimmed ? ' opacity="0.35"' : "";
  const parts: Array<string> = [`<g data-id="${escapeXml(frame.id)}"${opacityAttr}>`];

  if (diffItem !== undefined && diffItem.bucket !== "unchanged") {
    const halo = DIFF_HALO_COLORS[diffItem.bucket];
    parts.push(
      `<rect x="${fmt(frame.x - 4)}" y="${fmt(frame.y - 4)}" width="${fmt(frame.w + 8)}" height="${fmt(frame.h + 8)}" rx="16" fill="none" stroke="${halo.stroke}" stroke-width="2.5" stroke-dasharray="6 4"/>`,
    );
  }

  parts.push(
    `<rect x="${fmt(frame.x)}" y="${fmt(frame.y)}" width="${fmt(frame.w)}" height="${fmt(frame.h)}" rx="12" fill="${palette.frameFill}" stroke="${accent}" stroke-width="1.5"/>`,
  );
  parts.push(
    `<text x="${fmt(frame.x + 16)}" y="${fmt(frame.y + 28)}" font-size="14" font-weight="700" fill="${palette.frameTitle}">${escapeXml(frame.title)}</text>`,
  );

  if (diffItem !== undefined && diffItem.bucket !== "unchanged") {
    parts.push(renderDiffBadge(frame.x + frame.w, frame.y, diffItem.bucket));
  }

  parts.push("</g>");
  return parts.join("");
}

function isActiveProposal(proposal: B3CanvasProposalMeta | undefined): boolean {
  return proposal !== undefined && (proposal.state === "draft" || proposal.state === "submitted");
}

function renderNode(
  node: B3CanvasNodeElement,
  palette: ThemePalette,
  diffItem: CanvasDiffItem | undefined,
  dimmed: boolean,
  isGhost = false,
): string {
  const isProposal = isActiveProposal(node.proposal);
  const isProposedDelete = isProposal && node.proposal?.action === "delete";
  const borderColor = isGhost
    ? "#ef4444"
    : isProposedDelete
      ? "#ef4444"
      : sanitizeColor(node.color, palette.cardStroke);
  const strokeDash = isGhost || isProposal ? ' stroke-dasharray="6 4"' : "";
  const opacityAttr = isGhost ? ' opacity="0.45"' : dimmed ? ' opacity="0.35"' : "";
  const parts: Array<string> = [`<g data-id="${escapeXml(node.id)}"${opacityAttr}>`];

  if (!isGhost && diffItem !== undefined && diffItem.bucket !== "unchanged") {
    const halo = DIFF_HALO_COLORS[diffItem.bucket];
    parts.push(
      `<rect x="${fmt(node.x - 4)}" y="${fmt(node.y - 4)}" width="${fmt(node.w + 8)}" height="${fmt(node.h + 8)}" rx="13" fill="none" stroke="${halo.stroke}" stroke-width="2.5"/>`,
    );
  }

  const fill = isGhost ? "none" : palette.cardFill;
  if (node.shape === "ellipse") {
    parts.push(
      `<ellipse cx="${fmt(node.x + node.w / 2)}" cy="${fmt(node.y + node.h / 2)}" rx="${fmt(node.w / 2)}" ry="${fmt(node.h / 2)}" fill="${fill}" stroke="${borderColor}" stroke-width="1.5"${strokeDash}/>`,
    );
  } else if (node.shape === "diamond") {
    const cx = node.x + node.w / 2;
    const cy = node.y + node.h / 2;
    parts.push(
      `<polygon points="${fmt(cx)},${fmt(node.y)} ${fmt(node.x + node.w)},${fmt(cy)} ${fmt(cx)},${fmt(node.y + node.h)} ${fmt(node.x)},${fmt(cy)}" fill="${fill}" stroke="${borderColor}" stroke-width="1.5"${strokeDash}/>`,
    );
  } else {
    const rx = node.shape === "rect" ? "3" : "10";
    parts.push(
      `<rect x="${fmt(node.x)}" y="${fmt(node.y)}" width="${fmt(node.w)}" height="${fmt(node.h)}" rx="${rx}" fill="${fill}" stroke="${borderColor}" stroke-width="1.5"${strokeDash}/>`,
    );
  }

  const titleMaxChars = Math.max(10, Math.floor((node.w - (node.status ? 92 : 28)) / 7.5));
  const titleLines = wrapLines(node.title, titleMaxChars, 2);
  let cursorY = node.y + 24;
  for (const line of titleLines) {
    const strike = isProposedDelete ? ' text-decoration="line-through"' : "";
    parts.push(
      `<text x="${fmt(node.x + 14)}" y="${fmt(cursorY)}" font-size="13" font-weight="600" fill="${palette.textPrimary}"${strike}>${escapeXml(line)}</text>`,
    );
    cursorY += 17;
  }

  if (node.status !== undefined) {
    const badge = STATUS_BADGE_COLORS[node.status];
    const badgeW = Math.max(54, node.status.length * 7 + 16);
    const badgeX = node.x + node.w - badgeW - 10;
    const badgeY = node.y + 10;
    parts.push(
      `<rect x="${fmt(badgeX)}" y="${fmt(badgeY)}" width="${fmt(badgeW)}" height="18" rx="9" fill="${badge.bg}"/><text x="${fmt(badgeX + badgeW / 2)}" y="${fmt(badgeY + 12.5)}" text-anchor="middle" font-size="10" font-weight="600" fill="${badge.fg}">${escapeXml(node.status)}</text>`,
    );
  }

  if (node.body !== undefined && node.body.length > 0 && cursorY + 14 < node.y + node.h - 10) {
    const bodyChars = Math.max(12, Math.floor((node.w - 28) / 6.5));
    const bodyLines = wrapLines(node.body, bodyChars, 2);
    for (const line of bodyLines) {
      if (cursorY + 12 > node.y + node.h - 10) break;
      parts.push(
        `<text x="${fmt(node.x + 14)}" y="${fmt(cursorY + 2)}" font-size="11" fill="${palette.textSecondary}">${escapeXml(line)}</text>`,
      );
      cursorY += 15;
    }
  }

  if (node.fields !== undefined) {
    const entries = Object.entries(node.fields).sort(([a], [b]) => a.localeCompare(b));
    if (entries.length > 0 && cursorY + 16 < node.y + node.h - 6) {
      parts.push(
        `<line x1="${fmt(node.x + 12)}" y1="${fmt(cursorY)}" x2="${fmt(node.x + node.w - 12)}" y2="${fmt(cursorY)}" stroke="${palette.divider}" stroke-width="1"/>`,
      );
      cursorY += 15;
      for (const [key, val] of entries.slice(0, 3)) {
        if (cursorY > node.y + node.h - 8) break;
        const rowText = `${key}: ${String(val)}`;
        const clipped = rowText.length > 36 ? `${rowText.slice(0, 35)}…` : rowText;
        parts.push(
          `<text x="${fmt(node.x + 14)}" y="${fmt(cursorY)}" font-size="10.5" fill="${palette.textMuted}">${escapeXml(clipped)}</text>`,
        );
        cursorY += 14;
      }
    }
  }

  if (isProposal && node.proposal !== undefined) {
    const label = `PROPOSAL:${node.proposal.action.toUpperCase()}`;
    parts.push(
      `<text x="${fmt(node.x + 14)}" y="${fmt(node.y + node.h - 8)}" font-size="9.5" font-weight="700" fill="${isProposedDelete ? "#ef4444" : "#38bdf8"}">${escapeXml(label)}</text>`,
    );
  }

  if (isGhost) {
    parts.push(renderDiffBadge(node.x + node.w, node.y, "removed"));
  } else if (diffItem !== undefined && diffItem.bucket !== "unchanged") {
    parts.push(renderDiffBadge(node.x + node.w, node.y, diffItem.bucket));
  }

  parts.push("</g>");
  return parts.join("");
}

function renderSticky(
  sticky: B3CanvasStickyElement,
  theme: "dark" | "light",
  diffItem: CanvasDiffItem | undefined,
  dimmed: boolean,
  isGhost = false,
): string {
  const colors = (theme === "dark" ? STICKY_COLORS_DARK : STICKY_COLORS_LIGHT)[sticky.color];
  const opacityAttr = isGhost ? ' opacity="0.45"' : dimmed ? ' opacity="0.35"' : "";
  const strokeDash = isGhost ? ' stroke-dasharray="6 4"' : "";
  const stroke = isGhost ? "#ef4444" : colors.stroke;
  const parts: Array<string> = [`<g data-id="${escapeXml(sticky.id)}"${opacityAttr}>`];

  if (!isGhost && diffItem !== undefined && diffItem.bucket !== "unchanged") {
    const halo = DIFF_HALO_COLORS[diffItem.bucket];
    parts.push(
      `<rect x="${fmt(sticky.x - 4)}" y="${fmt(sticky.y - 4)}" width="${fmt(sticky.w + 8)}" height="${fmt(sticky.h + 8)}" rx="11" fill="none" stroke="${halo.stroke}" stroke-width="2.5"/>`,
    );
  }

  parts.push(
    `<rect x="${fmt(sticky.x)}" y="${fmt(sticky.y)}" width="${fmt(sticky.w)}" height="${fmt(sticky.h)}" rx="8" fill="${isGhost ? "none" : colors.fill}" stroke="${stroke}" stroke-width="1.5"${strokeDash}/>`,
  );

  const maxChars = Math.max(10, Math.floor((sticky.w - 24) / 6.8));
  const lines = wrapLines(sticky.text, maxChars, 4);
  let cursorY = sticky.y + 22;
  for (const line of lines) {
    if (cursorY > sticky.y + sticky.h - 22) break;
    parts.push(
      `<text x="${fmt(sticky.x + 12)}" y="${fmt(cursorY)}" font-size="11.5" fill="${colors.text}">${escapeXml(line)}</text>`,
    );
    cursorY += 15;
  }

  const footer =
    sticky.authorKind === "external"
      ? `${sticky.authorLabel} · External`
      : `${sticky.authorLabel} · ${sticky.status}`;
  parts.push(
    `<text x="${fmt(sticky.x + 12)}" y="${fmt(sticky.y + sticky.h - 9)}" font-size="9.5" opacity="0.8" fill="${colors.text}">${escapeXml(footer)}</text>`,
  );

  if (isGhost) {
    parts.push(renderDiffBadge(sticky.x + sticky.w, sticky.y, "removed"));
  } else if (diffItem !== undefined && diffItem.bucket !== "unchanged") {
    parts.push(renderDiffBadge(sticky.x + sticky.w, sticky.y, diffItem.bucket));
  }

  parts.push("</g>");
  return parts.join("");
}

function renderEdge(
  edge: B3CanvasEdgeElement,
  elements: Readonly<Record<string, B3CanvasElement>>,
  palette: ThemePalette,
  diffItem: CanvasDiffItem | undefined,
  dimmed: boolean,
  isGhost = false,
): string {
  const from = elements[edge.fromId];
  const to = elements[edge.toId];
  if (from === undefined || to === undefined || from.type === "edge" || to.type === "edge") {
    return "";
  }
  const anchor = anchorPoint(from, to);
  const points: Array<readonly [number, number]> = [
    [anchor.x1, anchor.y1],
    ...(edge.waypoints ?? []),
    [anchor.x2, anchor.y2],
  ];
  const isProposal = isActiveProposal(edge.proposal);
  const isProposedDelete = isProposal && edge.proposal?.action === "delete";
  const hasActiveDiff = !isGhost && diffItem !== undefined && diffItem.bucket !== "unchanged";
  const stroke = isGhost
    ? "#ef4444"
    : hasActiveDiff
      ? DIFF_HALO_COLORS[diffItem.bucket].stroke
      : isProposedDelete
        ? "#ef4444"
        : isProposal
          ? "#38bdf8"
          : palette.edgeStroke;

  const dash =
    isGhost || isProposal || edge.lineStyle === "dashed"
      ? ' stroke-dasharray="6 4"'
      : edge.lineStyle === "dotted"
        ? ' stroke-dasharray="2 4"'
        : "";
  const strokeWidth = hasActiveDiff ? "2.5" : "1.75";
  const opacityAttr = isGhost ? ' opacity="0.45"' : dimmed ? ' opacity="0.35"' : "";
  const groupAttr = isGhost
    ? `data-removed-edge-id="${escapeXml(edge.id)}"`
    : `data-id="${escapeXml(edge.id)}"`;

  const pointsAttr = points.map(([px, py]) => `${fmt(px)},${fmt(py)}`).join(" ");
  const lastFrom = points[points.length - 2]!;
  const lastTo = points[points.length - 1]!;
  const parts: Array<string> = [
    `<g ${groupAttr}${opacityAttr}>`,
    `<polyline points="${pointsAttr}" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}"${dash}/>`,
  ];

  if (edge.directed) {
    parts.push(renderArrowHead(lastFrom[0], lastFrom[1], lastTo[0], lastTo[1], stroke));
  }

  const midIndex = Math.floor(points.length / 2);
  const pA = points[midIndex - 1]!;
  const pB = points[midIndex]!;
  const mx = (pA[0] + pB[0]) / 2;
  const my = (pA[1] + pB[1]) / 2;

  if (edge.label !== undefined && edge.label.length > 0) {
    const labelW = Math.min(220, edge.label.length * 6.5 + 16);
    parts.push(
      `<rect x="${fmt(mx - labelW / 2)}" y="${fmt(my - 10)}" width="${fmt(labelW)}" height="20" rx="6" fill="${palette.edgeLabelBg}" stroke="${stroke}" stroke-width="1"/>`,
      `<text x="${fmt(mx)}" y="${fmt(my + 3.5)}" text-anchor="middle" font-size="10.5" fill="${palette.textSecondary}">${escapeXml(edge.label)}</text>`,
    );
  }

  if (isGhost) {
    parts.push(renderDiffBadge(mx, my - (edge.label ? 20 : 0), "removed"));
  } else if (hasActiveDiff) {
    parts.push(renderDiffBadge(mx, my - (edge.label ? 20 : 0), diffItem.bucket));
  }

  parts.push("</g>");
  return parts.join("");
}

function renderAnnotation(
  ann: B3CanvasAnnotationElement,
  palette: ThemePalette,
  diffItem: CanvasDiffItem | undefined,
  dimmed: boolean,
  isGhost = false,
): string {
  const color = isGhost ? "#ef4444" : sanitizeColor(ann.color, palette.textSecondary);
  const strokeWidth = fmt(ann.strokeWidth ?? 2);
  const opacityAttr = isGhost ? ' opacity="0.45"' : dimmed ? ' opacity="0.35"' : "";
  const strokeDash = isGhost ? ' stroke-dasharray="6 4"' : "";
  const groupAttr = isGhost
    ? `data-removed-id="${escapeXml(ann.id)}"`
    : `data-id="${escapeXml(ann.id)}"`;
  const parts: Array<string> = [`<g ${groupAttr}${opacityAttr}>`];

  if (!isGhost && diffItem !== undefined && diffItem.bucket !== "unchanged") {
    const halo = DIFF_HALO_COLORS[diffItem.bucket];
    parts.push(
      `<rect x="${fmt(ann.x - 4)}" y="${fmt(ann.y - 4)}" width="${fmt(ann.w + 8)}" height="${fmt(ann.h + 8)}" rx="8" fill="none" stroke="${halo.stroke}" stroke-width="2" stroke-dasharray="5 3"/>`,
    );
  }

  if (ann.subtype === "freehand" && ann.points !== undefined && ann.points.length > 1) {
    const pts = ann.points.map(([px, py]) => `${fmt(ann.x + px)},${fmt(ann.y + py)}`).join(" ");
    parts.push(
      `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"${strokeDash}/>`,
    );
  } else if (ann.subtype === "text" && ann.text !== undefined) {
    parts.push(
      `<text x="${fmt(ann.x)}" y="${fmt(ann.y + 16)}" font-size="13" fill="${color}">${escapeXml(ann.text)}</text>`,
    );
  } else {
    parts.push(
      `<rect x="${fmt(ann.x)}" y="${fmt(ann.y)}" width="${fmt(ann.w)}" height="${fmt(ann.h)}" rx="6" fill="none" stroke="${color}" stroke-width="${strokeWidth}"${strokeDash}/>`,
    );
  }

  if (isGhost) {
    parts.push(renderDiffBadge(ann.x + ann.w, ann.y, "removed"));
  } else if (diffItem !== undefined && diffItem.bucket !== "unchanged") {
    parts.push(renderDiffBadge(ann.x + ann.w, ann.y, diffItem.bucket));
  }

  parts.push("</g>");
  return parts.join("");
}

export function renderCanvasToSvg(
  doc: B3CanvasDocumentV1,
  opts?: RenderCanvasToSvgOptions,
): string {
  const theme = opts?.theme ?? "dark";
  const palette = theme === "dark" ? DARK_PALETTE : LIGHT_PALETTE;
  const requestedMaxWidth = opts?.maxWidthPx ?? 1400;
  const maxWidthPx = Number.isFinite(requestedMaxWidth)
    ? Math.max(MIN_SVG_WIDTH_PX, Math.min(MAX_SVG_WIDTH_PX, Math.round(requestedMaxWidth)))
    : 1400;
  const diff = opts?.diff;

  const diffById = new Map<string, CanvasDiffItem>();
  if (diff !== undefined) {
    for (const item of diff.items) {
      diffById.set(item.id, item);
    }
  }

  const elementFilter =
    opts?.elementIds !== undefined ? new Set<string>(opts.elementIds) : undefined;
  const frameFilter = opts?.frameId;

  const included = new Set<string>();
  for (const el of Object.values(doc.elements)) {
    if (elementFilter !== undefined) {
      if (elementFilter.has(el.id)) included.add(el.id);
      continue;
    }
    if (frameFilter !== undefined) {
      if (el.type === "frame" && el.id === frameFilter) {
        included.add(el.id);
      } else if (el.type !== "frame" && el.type !== "edge" && el.frameId === frameFilter) {
        included.add(el.id);
      }
      continue;
    }
    included.add(el.id);
  }
  for (const el of Object.values(doc.elements)) {
    if (el.type === "edge" && included.has(el.fromId) && included.has(el.toId)) {
      included.add(el.id);
    }
  }

  const removedGhosts: Array<CanvasDiffItem> = [];
  const ghostLookup: Record<string, B3CanvasElement> = { ...doc.elements };
  if (diff !== undefined) {
    for (const item of diff.items) {
      if (item.bucket !== "removed" || item.before === undefined) continue;
      ghostLookup[item.id] = item.before;
      if (elementFilter !== undefined && !elementFilter.has(item.id)) continue;
      if (
        frameFilter !== undefined &&
        item.previousFrameId !== frameFilter &&
        item.id !== frameFilter
      ) {
        continue;
      }
      removedGhosts.push(item);
    }
  }

  const bounds: Bounds = {
    minX: Number.POSITIVE_INFINITY,
    minY: Number.POSITIVE_INFINITY,
    maxX: Number.NEGATIVE_INFINITY,
    maxY: Number.NEGATIVE_INFINITY,
  };

  for (const id of included) {
    const el = doc.elements[id];
    if (el !== undefined && el.type !== "edge") {
      expandBounds(bounds, el.x, el.y, el.w, el.h);
    }
  }
  for (const ghost of removedGhosts) {
    if (ghost.before === undefined) continue;
    if (ghost.before.type !== "edge") {
      expandBounds(bounds, ghost.before.x, ghost.before.y, ghost.before.w, ghost.before.h);
    } else if (ghost.before.waypoints !== undefined) {
      for (const [wx, wy] of ghost.before.waypoints) {
        expandBounds(bounds, wx, wy, 1, 1);
      }
    }
  }

  const pad = 40;
  const hasContent = Number.isFinite(bounds.minX) && Number.isFinite(bounds.maxX);
  const vbX = hasContent ? Math.floor(bounds.minX - pad) : 0;
  const vbY = hasContent ? Math.floor(bounds.minY - pad) : 0;
  const rawVbW = hasContent ? Math.max(200, Math.ceil(bounds.maxX - bounds.minX + pad * 2)) : 480;
  const rawVbH = hasContent ? Math.max(140, Math.ceil(bounds.maxY - bounds.minY + pad * 2)) : 240;
  const vbW = Math.min(MAX_VIEWBOX_SPAN, rawVbW);
  const vbH = Math.min(MAX_VIEWBOX_SPAN, rawVbH);

  const widthScale = vbW > maxWidthPx ? maxWidthPx / vbW : 1;
  const heightScale = vbH * widthScale > MAX_SVG_HEIGHT_PX ? MAX_SVG_HEIGHT_PX / vbH : widthScale;
  const scale = Math.min(widthScale, heightScale);
  const outW = Math.max(1, Math.min(MAX_SVG_WIDTH_PX, Math.round(vbW * scale)));
  const outH = Math.max(1, Math.min(MAX_SVG_HEIGHT_PX, Math.round(vbH * scale)));

  const ordered: Array<B3CanvasElement> = [];
  for (const id of doc.zOrder) {
    if (included.has(id) && Object.hasOwn(doc.elements, id)) {
      ordered.push(doc.elements[id]!);
    }
  }

  const frames = ordered.filter((el): el is B3CanvasFrameElement => el.type === "frame");
  const edges = ordered.filter((el): el is B3CanvasEdgeElement => el.type === "edge");
  const nodes = ordered.filter((el): el is B3CanvasNodeElement => el.type === "node");
  const annotations = ordered.filter(
    (el): el is B3CanvasAnnotationElement => el.type === "annotation",
  );
  const stickies = ordered.filter((el): el is B3CanvasStickyElement => el.type === "sticky");

  const isDimmed = (id: string): boolean => {
    if (diff === undefined) return false;
    const item = diffById.get(id);
    return item === undefined || item.bucket === "unchanged";
  };

  const parts: Array<string> = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${outW}" height="${outH}" viewBox="${vbX} ${vbY} ${vbW} ${vbH}" font-family="${escapeXml(fontStack(doc.styleDefaults.fontFamily))}">`,
    `<rect x="${vbX}" y="${vbY}" width="${vbW}" height="${vbH}" fill="${palette.bg}"/>`,
  ];

  if (!hasContent) {
    parts.push(
      `<text x="${vbX + vbW / 2}" y="${vbY + vbH / 2}" text-anchor="middle" font-size="14" fill="${palette.textMuted}">Empty canvas</text>`,
    );
  } else {
    for (const frame of frames) {
      parts.push(renderFrame(frame, palette, diffById.get(frame.id), isDimmed(frame.id)));
    }
    for (const edge of edges) {
      parts.push(renderEdge(edge, doc.elements, palette, diffById.get(edge.id), isDimmed(edge.id)));
    }
    for (const node of nodes) {
      parts.push(renderNode(node, palette, diffById.get(node.id), isDimmed(node.id)));
    }
    for (const ann of annotations) {
      parts.push(renderAnnotation(ann, palette, diffById.get(ann.id), isDimmed(ann.id)));
    }
    for (const sticky of stickies) {
      parts.push(renderSticky(sticky, theme, diffById.get(sticky.id), isDimmed(sticky.id)));
    }

    // Cross-frame movement arrows from diff (including elements that were both edited and moved across frames).
    if (diff !== undefined) {
      for (const item of diff.items) {
        if (
          item.elementType !== "frame" &&
          item.elementType !== "edge" &&
          item.bucket !== "added" &&
          item.bucket !== "removed" &&
          item.previousFrameId !== item.frameId &&
          item.before !== undefined &&
          item.after !== undefined &&
          item.before.type !== "edge" &&
          item.after.type !== "edge" &&
          included.has(item.id)
        ) {
          const x1 = item.before.x + item.before.w / 2;
          const y1 = item.before.y + item.before.h / 2;
          const x2 = item.after.x + item.after.w / 2;
          const y2 = item.after.y + item.after.h / 2;
          parts.push(
            `<g data-diff-move="${escapeXml(item.id)}"><line x1="${fmt(x1)}" y1="${fmt(y1)}" x2="${fmt(x2)}" y2="${fmt(y2)}" stroke="${DIFF_HALO_COLORS.frame_changed.stroke}" stroke-width="2" stroke-dasharray="5 4"/>${renderArrowHead(x1, y1, x2, y2, DIFF_HALO_COLORS.frame_changed.stroke)}</g>`,
          );
        }
      }
    }

    // Translucent red dashed ghosts for removed elements (including removed edges and annotations).
    for (const ghost of removedGhosts) {
      const prev = ghost.before!;
      if (prev.type === "node") {
        parts.push(renderNode(prev, palette, ghost, false, true));
      } else if (prev.type === "sticky") {
        parts.push(renderSticky(prev, theme, ghost, false, true));
      } else if (prev.type === "edge") {
        parts.push(renderEdge(prev, ghostLookup, palette, ghost, false, true));
      } else if (prev.type === "annotation") {
        parts.push(renderAnnotation(prev, palette, ghost, false, true));
      } else if (prev.type === "frame") {
        parts.push(
          `<g data-removed-id="${escapeXml(prev.id)}" opacity="0.45"><rect x="${fmt(prev.x)}" y="${fmt(prev.y)}" width="${fmt(prev.w)}" height="${fmt(prev.h)}" rx="12" fill="none" stroke="#ef4444" stroke-width="1.5" stroke-dasharray="6 4"/><text x="${fmt(prev.x + 16)}" y="${fmt(prev.y + 28)}" font-size="14" font-weight="700" fill="#ef4444">${escapeXml(prev.title)}</text>${renderDiffBadge(prev.x + prev.w, prev.y, "removed")}</g>`,
        );
      }
    }
  }

  parts.push("</svg>");
  return parts.join("");
}
