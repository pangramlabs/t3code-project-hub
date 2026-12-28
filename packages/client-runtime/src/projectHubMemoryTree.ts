import {
  classifyMemoryFileTier,
  type ProjectMemoryFileMeta,
  type ProjectMemoryFileTier,
} from "@t3tools/contracts/projectHub";
import { normalizeMemoryPath } from "@t3tools/shared/memoryLinks";

export type MemoryTreeFileInput = Pick<ProjectMemoryFileMeta, "relPath" | "pinned"> & {
  readonly summary?: string;
};

export interface MemoryTreeFileNode<TFile extends MemoryTreeFileInput = ProjectMemoryFileMeta> {
  readonly kind: "file";
  readonly id: string;
  readonly name: string;
  readonly relPath: string;
  readonly parentPath: string | null;
  readonly depth: number;
  readonly tier: ProjectMemoryFileTier;
  readonly file: TFile;
}

export interface MemoryTreeFolderNode<TFile extends MemoryTreeFileInput = ProjectMemoryFileMeta> {
  readonly kind: "folder";
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly depth: number;
  readonly fileCount: number;
  readonly directFileCount: number;
  readonly collapsedByDefault: boolean;
  readonly tier: ProjectMemoryFileTier | null;
  readonly children: ReadonlyArray<MemoryTreeNode<TFile>>;
}

export type MemoryTreeNode<TFile extends MemoryTreeFileInput = ProjectMemoryFileMeta> =
  | MemoryTreeFileNode<TFile>
  | MemoryTreeFolderNode<TFile>;

export type MemoryFolderExpandedOverrides = Readonly<Record<string, boolean>>;

export type VisibleMemoryTreeRow<TFile extends MemoryTreeFileInput = ProjectMemoryFileMeta> =
  | {
      readonly kind: "folder";
      readonly node: MemoryTreeFolderNode<TFile>;
      readonly expanded: boolean;
    }
  | {
      readonly kind: "file";
      readonly node: MemoryTreeFileNode<TFile>;
    };

const DEFAULT_COLLAPSED_FOLDER_SEGMENTS = new Set([
  "episodic",
  "archive",
  "archives",
  "logs",
  "log",
  "history",
  "tmp",
]);

function compareStrings(a: string, b: string): number {
  const aLower = a.toLowerCase();
  const bLower = b.toLowerCase();
  if (aLower < bLower) return -1;
  if (aLower > bLower) return 1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function splitMemoryPathSegments(relPath: string): ReadonlyArray<string> {
  const normalized = normalizeMemoryPath(relPath);
  if (normalized.length === 0) {
    const trimmed = relPath.trim();
    return trimmed.length > 0 ? [trimmed] : [];
  }
  return normalized.split("/");
}

function memoryFolderKey(folderPath: string): string {
  return normalizeMemoryPath(folderPath).normalize("NFC").toLowerCase();
}

export function getMemoryFileBasename(relPath: string): string {
  const segments = splitMemoryPathSegments(relPath);
  return segments[segments.length - 1] ?? relPath;
}

export function getMemoryAncestorFolderIds(relPath: string): ReadonlyArray<string> {
  const segments = splitMemoryPathSegments(relPath);
  if (segments.length <= 1) return [];
  const ancestors: string[] = [];
  for (let index = 0; index < segments.length - 1; index += 1) {
    ancestors.push(memoryFolderKey(segments.slice(0, index + 1).join("/")));
  }
  return ancestors;
}

export function isMemoryFolderCollapsedByDefault(folderPath: string): boolean {
  const segments = splitMemoryPathSegments(folderPath);
  const leaf = segments[segments.length - 1];
  if (!leaf) return false;
  return DEFAULT_COLLAPSED_FOLDER_SEGMENTS.has(leaf.normalize("NFC").toLowerCase());
}

function isRootMemoryIndex(relPath: string): boolean {
  return normalizeMemoryPath(relPath).normalize("NFC").toLowerCase() === "memory.md";
}

function classifyMemoryFolderTier(folderId: string): ProjectMemoryFileTier | null {
  if (folderId === "facts" || folderId.startsWith("facts/")) {
    return "facts";
  }
  return null;
}

function compareMemoryFiles<TFile extends MemoryTreeFileInput>(a: TFile, b: TFile): number {
  const aNormalized = normalizeMemoryPath(a.relPath);
  const bNormalized = normalizeMemoryPath(b.relPath);
  const aIsLaw = classifyMemoryFileTier(aNormalized || a.relPath) === "laws";
  const bIsLaw = classifyMemoryFileTier(bNormalized || b.relPath) === "laws";
  if (aIsLaw !== bIsLaw) return aIsLaw ? -1 : 1;

  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;

  const aSegments = splitMemoryPathSegments(a.relPath);
  const bSegments = splitMemoryPathSegments(b.relPath);
  const aIsRoot = aSegments.length <= 1;
  const bIsRoot = bSegments.length <= 1;
  if (aIsRoot !== bIsRoot) return aIsRoot ? -1 : 1;

  if (aIsRoot && bIsRoot) {
    const aIsIndex = isRootMemoryIndex(a.relPath);
    const bIsIndex = isRootMemoryIndex(b.relPath);
    if (aIsIndex !== bIsIndex) return aIsIndex ? -1 : 1;
    return compareStrings(aSegments[0] ?? a.relPath, bSegments[0] ?? b.relPath);
  }

  const aTopCollapsed = isMemoryFolderCollapsedByDefault(aSegments[0] ?? "");
  const bTopCollapsed = isMemoryFolderCollapsedByDefault(bSegments[0] ?? "");
  if (aTopCollapsed !== bTopCollapsed) return aTopCollapsed ? 1 : -1;

  return compareStrings(a.relPath, b.relPath);
}

export function sortMemoryFiles<TFile extends MemoryTreeFileInput>(
  files: ReadonlyArray<TFile>,
): ReadonlyArray<TFile> {
  if (files.length <= 1) return files;
  return [...files].sort(compareMemoryFiles);
}

export function filterMemoryFiles<TFile extends MemoryTreeFileInput>(
  files: ReadonlyArray<TFile>,
  query: string,
): ReadonlyArray<TFile> {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) return files;
  return files.filter(
    (file) =>
      file.relPath.toLowerCase().includes(normalized) ||
      (file.summary?.toLowerCase().includes(normalized) ?? false),
  );
}

interface PendingFolderFile<TFile extends MemoryTreeFileInput> {
  readonly name: string;
  readonly depth: number;
  readonly tier: ProjectMemoryFileTier;
  readonly file: TFile;
}

interface MutableFolderBucket<TFile extends MemoryTreeFileInput> {
  readonly id: string;
  name: string;
  readonly depth: number;
  readonly folders: Map<string, MutableFolderBucket<TFile>>;
  readonly files: Array<PendingFolderFile<TFile>>;
}

function compareFolderNodes<TFile extends MemoryTreeFileInput>(
  a: MemoryTreeFolderNode<TFile>,
  b: MemoryTreeFolderNode<TFile>,
): number {
  if (a.collapsedByDefault !== b.collapsedByDefault) {
    return a.collapsedByDefault ? 1 : -1;
  }
  return compareStrings(a.name, b.name);
}

function compareFileNodesWithinDirectory<TFile extends MemoryTreeFileInput>(
  a: MemoryTreeFileNode<TFile>,
  b: MemoryTreeFileNode<TFile>,
): number {
  const aIsLaw = a.tier === "laws";
  const bIsLaw = b.tier === "laws";
  if (aIsLaw !== bIsLaw) return aIsLaw ? -1 : 1;

  if (a.file.pinned !== b.file.pinned) return a.file.pinned ? -1 : 1;

  if (a.depth === 0 && b.depth === 0) {
    const aIsRoot = splitMemoryPathSegments(a.relPath).length <= 1;
    const bIsRoot = splitMemoryPathSegments(b.relPath).length <= 1;
    if (aIsRoot !== bIsRoot) return aIsRoot ? -1 : 1;

    if (aIsRoot && bIsRoot) {
      const aIsIndex = isRootMemoryIndex(a.relPath);
      const bIsIndex = isRootMemoryIndex(b.relPath);
      if (aIsIndex !== bIsIndex) return aIsIndex ? -1 : 1;
    }
  }

  const nameDiff = compareStrings(a.name, b.name);
  if (nameDiff !== 0) return nameDiff;
  return compareStrings(a.relPath, b.relPath);
}

function pickCanonicalFolderName(current: string, candidate: string): string {
  // Among case-equivalent spellings (e.g. "Topics" vs "topics"), prefer lowercase deterministically.
  return candidate > current ? candidate : current;
}

function finalizeFolderBucket<TFile extends MemoryTreeFileInput>(
  bucket: MutableFolderBucket<TFile>,
  parentPath: string | null,
): MemoryTreeFolderNode<TFile> {
  const folderPath = parentPath ? `${parentPath}/${bucket.name}` : bucket.name;
  const childFolders = [...bucket.folders.values()]
    .map((child) => finalizeFolderBucket(child, folderPath))
    .sort(compareFolderNodes);
  const directFiles = bucket.files
    .map((entry): MemoryTreeFileNode<TFile> => ({
      kind: "file",
      id: entry.file.relPath,
      name: entry.name,
      relPath: entry.file.relPath,
      parentPath: folderPath,
      depth: entry.depth,
      tier: entry.tier,
      file: entry.file,
    }))
    .sort(compareFileNodesWithinDirectory);

  let fileCount = directFiles.length;
  for (const folder of childFolders) {
    fileCount += folder.fileCount;
  }

  return {
    kind: "folder",
    id: bucket.id,
    name: bucket.name,
    path: folderPath,
    depth: bucket.depth,
    fileCount,
    directFileCount: directFiles.length,
    collapsedByDefault: isMemoryFolderCollapsedByDefault(folderPath),
    tier: classifyMemoryFolderTier(bucket.id),
    children: [...childFolders, ...directFiles],
  };
}

export function buildMemoryFileTree<TFile extends MemoryTreeFileInput>(
  files: ReadonlyArray<TFile>,
): ReadonlyArray<MemoryTreeNode<TFile>> {
  if (files.length === 0) return [];

  const rootFolders = new Map<string, MutableFolderBucket<TFile>>();
  const rootFiles: Array<MemoryTreeFileNode<TFile>> = [];

  for (const file of files) {
    const normalizedPath = normalizeMemoryPath(file.relPath);
    const segments = splitMemoryPathSegments(file.relPath);
    const tier = classifyMemoryFileTier(normalizedPath || file.relPath);

    if (segments.length <= 1 || file.pinned) {
      rootFiles.push({
        kind: "file",
        id: file.relPath,
        name: segments.length <= 1 ? (segments[0] ?? file.relPath) : segments.join("/"),
        relPath: file.relPath,
        parentPath: null,
        depth: 0,
        tier,
        file,
      });
      continue;
    }

    let currentFolders = rootFolders;
    let currentBucket: MutableFolderBucket<TFile> | null = null;
    let folderIdPrefix = "";

    for (let index = 0; index < segments.length - 1; index += 1) {
      const segmentName = segments[index]!;
      const segmentKey = memoryFolderKey(segmentName);
      const folderId = folderIdPrefix ? `${folderIdPrefix}/${segmentKey}` : segmentKey;
      let nextBucket = currentFolders.get(folderId);
      if (nextBucket === undefined) {
        nextBucket = {
          id: folderId,
          name: segmentName,
          depth: index,
          folders: new Map(),
          files: [],
        };
        currentFolders.set(folderId, nextBucket);
      } else {
        nextBucket.name = pickCanonicalFolderName(nextBucket.name, segmentName);
      }
      currentBucket = nextBucket;
      currentFolders = nextBucket.folders;
      folderIdPrefix = folderId;
    }

    const leafName = segments[segments.length - 1]!;
    currentBucket!.files.push({
      name: leafName,
      depth: segments.length - 1,
      tier,
      file,
    });
  }

  const sortedRootFiles = [...rootFiles].sort(compareFileNodesWithinDirectory);
  const sortedTopFolders = [...rootFolders.values()]
    .map((bucket) => finalizeFolderBucket(bucket, null))
    .sort(compareFolderNodes);

  return [...sortedRootFiles, ...sortedTopFolders];
}

export function isMemoryFolderExpanded(
  folder: Pick<MemoryTreeFolderNode, "id" | "collapsedByDefault">,
  overrides: MemoryFolderExpandedOverrides,
  forceExpandAll = false,
): boolean {
  if (Object.hasOwn(overrides, folder.id)) {
    return overrides[folder.id]!;
  }
  if (forceExpandAll) {
    return true;
  }
  return !folder.collapsedByDefault;
}

export function toggleMemoryFolderExpanded(
  overrides: MemoryFolderExpandedOverrides,
  folder: Pick<MemoryTreeFolderNode, "id" | "collapsedByDefault">,
  forceExpandAll = false,
): MemoryFolderExpandedOverrides {
  const currentlyExpanded = isMemoryFolderExpanded(folder, overrides, forceExpandAll);
  return {
    ...overrides,
    [folder.id]: !currentlyExpanded,
  };
}

export function setMemoryFolderExpanded(
  overrides: MemoryFolderExpandedOverrides,
  folderId: string,
  expanded: boolean,
): MemoryFolderExpandedOverrides {
  if (Object.hasOwn(overrides, folderId) && overrides[folderId] === expanded) {
    return overrides;
  }
  return {
    ...overrides,
    [folderId]: expanded,
  };
}

export function expandMemoryAncestorFolders(
  overrides: MemoryFolderExpandedOverrides,
  relPath: string | null,
): MemoryFolderExpandedOverrides {
  if (relPath === null) return overrides;
  const ancestorIds = getMemoryAncestorFolderIds(relPath);
  if (ancestorIds.length === 0) return overrides;

  let changed = false;
  for (const id of ancestorIds) {
    if (overrides[id] !== true) {
      changed = true;
      break;
    }
  }
  if (!changed) return overrides;

  const next: Record<string, boolean> = { ...overrides };
  for (const id of ancestorIds) {
    next[id] = true;
  }
  return next;
}

export function flattenVisibleMemoryTree<TFile extends MemoryTreeFileInput>(
  nodes: ReadonlyArray<MemoryTreeNode<TFile>>,
  options?: {
    readonly overrides?: MemoryFolderExpandedOverrides;
    readonly forceExpandAll?: boolean;
  },
): ReadonlyArray<VisibleMemoryTreeRow<TFile>> {
  const overrides = options?.overrides ?? {};
  const forceExpandAll = options?.forceExpandAll ?? false;
  const rows: Array<VisibleMemoryTreeRow<TFile>> = [];

  const visit = (items: ReadonlyArray<MemoryTreeNode<TFile>>) => {
    for (const node of items) {
      if (node.kind === "file") {
        rows.push({ kind: "file", node });
      } else {
        const expanded = isMemoryFolderExpanded(node, overrides, forceExpandAll);
        rows.push({ kind: "folder", node, expanded });
        if (expanded) {
          visit(node.children);
        }
      }
    }
  };

  visit(nodes);
  return rows;
}
