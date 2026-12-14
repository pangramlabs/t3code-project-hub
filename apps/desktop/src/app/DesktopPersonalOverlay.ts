// oxlint-disable effecttsgo/node-builtin-import -- Packaged personal overlay metadata is read once pre-ready before Effect FileSystem services exist.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export type DesktopPersonalOverlayMode = "coexist" | "replace";

export interface DesktopPersonalOverlay {
  readonly mode?: DesktopPersonalOverlayMode | undefined;
  readonly appId?: string | undefined;
  readonly productName?: string | undefined;
  readonly userDataDir?: string | undefined;
  readonly defaultBaseDir?: string | undefined;
  readonly urlScheme?: string | undefined;
  /** Further schemes the package registers; the app accepts them but produces only `urlScheme`. */
  readonly extraUrlSchemes?: ReadonlyArray<string> | undefined;
  readonly disableAutoUpdate?: boolean | undefined;
}

export type ParsedDesktopPersonalOverlay =
  | { readonly _tag: "Absent" }
  | { readonly _tag: "Valid"; readonly overlay: DesktopPersonalOverlay }
  | { readonly _tag: "Invalid"; readonly reason: string; readonly rawValue: string };

export const OFFICIAL_ELECTRON_PROFILE_NAMES = [
  "t3code-v2",
  "t3code-dev",
  "t3code",
  "T3 Code (Alpha)",
  "T3 Code (Dev)",
] as const;

const OFFICIAL_ELECTRON_PROFILE_NAMES_LOWER: ReadonlySet<string> = new Set(
  OFFICIAL_ELECTRON_PROFILE_NAMES.map((name) => name.toLowerCase()),
);
const ALLOWED_OVERLAY_KEYS: ReadonlySet<string> = new Set([
  "mode",
  "appId",
  "productName",
  "userDataDir",
  "defaultBaseDir",
  "urlScheme",
  "extraUrlSchemes",
  "disableAutoUpdate",
]);

const APP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9][A-Za-z0-9-]*)+$/u;
const FORBIDDEN_PRODUCT_NAME_CHARS = /[/\\:*?"<>|]/u;
// Keep in sync with the app-link parsers in packages/shared (promptLinks, remote, codexAuthHandoff).
const URL_SCHEME_PATTERN = /^(?:t3code(?:-[a-z0-9]+(?:-[a-z0-9]+)*)?|projecthub)$/u;

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function normalizeSlashPath(rawValue: string): string {
  const slashed = rawValue.trim().replaceAll("\\", "/");
  const isTilde = slashed === "~" || slashed.startsWith("~/");
  const driveMatch = /^([A-Za-z]:)(\/.*)?$/u.exec(slashed);
  const isRootAbsolute = !driveMatch && slashed.startsWith("/");
  const body = isTilde
    ? slashed.slice(2)
    : driveMatch
      ? (driveMatch[2] ?? "")
      : isRootAbsolute
        ? slashed.slice(1)
        : slashed;
  const segments: Array<string> = [];
  for (const segment of body.split("/")) {
    if (!segment || segment === ".") continue;
    segments.push(segment);
  }
  if (isTilde) {
    return segments.length > 0 ? `~/${segments.join("/")}` : "~";
  }
  if (driveMatch) {
    return `${driveMatch[1]}/${segments.join("/")}`;
  }
  if (isRootAbsolute) {
    return `/${segments.join("/")}`;
  }
  return segments.join("/");
}

function isOfficialElectronProfileSyntax(trimmed: string): boolean {
  const normalized = normalizeSlashPath(trimmed);
  if (!normalized) return false;
  const lower = normalized.toLowerCase();
  const isAbsolute = normalized.startsWith("/") || /^[A-Za-z]:\//u.test(normalized);
  const isTilde = normalized === "~" || normalized.startsWith("~/");
  if (!isAbsolute && !isTilde) {
    const firstSegment = lower.split("/")[0];
    return firstSegment !== undefined && OFFICIAL_ELECTRON_PROFILE_NAMES_LOWER.has(firstSegment);
  }
  const wellKnownMatch =
    /^(?:~\/library\/application support\/|~\/\.config\/|~\/appdata\/roaming\/|\/users\/[^/]+\/library\/application support\/|\/home\/[^/]+\/\.config\/|[a-z]:\/users\/[^/]+\/appdata\/roaming\/)([^/]+)(?:\/|$)/u.exec(
      lower,
    );
  return Boolean(
    wellKnownMatch?.[1] && OFFICIAL_ELECTRON_PROFILE_NAMES_LOWER.has(wellKnownMatch[1]),
  );
}

function isValidPersonalBaseDirSyntax(trimmed: string): boolean {
  if (
    trimmed.startsWith("~") &&
    trimmed !== "~" &&
    !trimmed.startsWith("~/") &&
    !trimmed.startsWith("~\\")
  ) {
    return false;
  }
  const normalizedSlashes = trimmed.replaceAll("\\", "/");
  if (normalizedSlashes.split("/").some((segment) => segment === "..")) {
    return false;
  }
  const normalized = normalizeSlashPath(trimmed);
  return Boolean(normalized && normalized !== "~" && normalized !== "/");
}

function isOfficialBaseDirSyntax(trimmed: string): boolean {
  const normalized = normalizeSlashPath(trimmed).toLowerCase();
  return (
    normalized === "~/.t3" ||
    normalized.startsWith("~/.t3/") ||
    normalized === ".t3" ||
    normalized.startsWith(".t3/")
  );
}

function isOfficialUrlScheme(scheme: string): boolean {
  return scheme === "t3code" || scheme === "t3code-dev";
}

function isOfficialAppId(appId: string): boolean {
  const lower = appId.toLowerCase();
  return lower === "com.t3tools.t3code" || lower.startsWith("com.t3tools.t3code.");
}

function describeRawValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function validateNonEmptyStringField(
  field: string,
  value: unknown,
):
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: string; readonly rawValue: string } {
  if (typeof value !== "string") {
    return {
      ok: false,
      reason: `Invalid baked personal overlay ${field}: expected a non-empty string.`,
      rawValue: describeRawValue(value),
    };
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || hasControlChar(value)) {
    return {
      ok: false,
      reason: `Invalid baked personal overlay ${field}: must be non-empty without control characters.`,
      rawValue: value,
    };
  }
  return { ok: true, value: trimmed };
}

function isValidPersonalUserDataDirSyntax(trimmed: string): boolean {
  if (
    trimmed.startsWith("~") &&
    trimmed !== "~" &&
    !trimmed.startsWith("~/") &&
    !trimmed.startsWith("~\\")
  ) {
    return false;
  }
  const normalizedSlashes = trimmed.replaceAll("\\", "/");
  const segments = normalizedSlashes.split("/");
  if (segments.some((segment) => segment === "..")) {
    return false;
  }
  if (normalizedSlashes === "~" || normalizedSlashes === "/") {
    return false;
  }
  const body = normalizedSlashes.startsWith("~/")
    ? normalizedSlashes.slice(2)
    : normalizedSlashes.startsWith("/")
      ? normalizedSlashes.slice(1)
      : normalizedSlashes;
  const meaningfulSegments = body
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".");
  return meaningfulSegments.length > 0;
}

export function parseDesktopPersonalOverlay(raw: unknown): ParsedDesktopPersonalOverlay {
  if (raw === undefined) {
    return { _tag: "Absent" };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {
      _tag: "Invalid",
      reason: "Invalid baked personal overlay: expected an object.",
      rawValue: describeRawValue(raw),
    };
  }

  const record = raw as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter((key) => !ALLOWED_OVERLAY_KEYS.has(key));
  if (unknownKeys.length > 0) {
    return {
      _tag: "Invalid",
      reason: `Invalid baked personal overlay: unexpected key(s) ${unknownKeys.join(", ")}.`,
      rawValue: describeRawValue(raw),
    };
  }

  let mode: DesktopPersonalOverlayMode | undefined;
  let appId: string | undefined;
  let productName: string | undefined;
  let userDataDir: string | undefined;
  let defaultBaseDir: string | undefined;
  let urlScheme: string | undefined;
  let extraUrlSchemes: ReadonlyArray<string> | undefined;
  let disableAutoUpdate: boolean | undefined;

  if ("mode" in record && record.mode !== undefined) {
    if (record.mode !== "coexist" && record.mode !== "replace") {
      return {
        _tag: "Invalid",
        reason: 'Invalid baked personal overlay mode: expected "coexist" or "replace".',
        rawValue: describeRawValue(record.mode),
      };
    }
    mode = record.mode;
  }

  if ("appId" in record && record.appId !== undefined) {
    const parsed = validateNonEmptyStringField("appId", record.appId);
    if (!parsed.ok) return { _tag: "Invalid", reason: parsed.reason, rawValue: parsed.rawValue };
    if (!APP_ID_PATTERN.test(parsed.value)) {
      return {
        _tag: "Invalid",
        reason: `Invalid baked personal overlay appId "${parsed.value}".`,
        rawValue: parsed.value,
      };
    }
    appId = parsed.value;
  }

  if ("productName" in record && record.productName !== undefined) {
    const parsed = validateNonEmptyStringField("productName", record.productName);
    if (!parsed.ok) return { _tag: "Invalid", reason: parsed.reason, rawValue: parsed.rawValue };
    if (parsed.value.length > 80 || FORBIDDEN_PRODUCT_NAME_CHARS.test(parsed.value)) {
      return {
        _tag: "Invalid",
        reason: `Invalid baked personal overlay productName "${parsed.value}".`,
        rawValue: parsed.value,
      };
    }
    productName = parsed.value;
  }

  if ("userDataDir" in record && record.userDataDir !== undefined) {
    const parsed = validateNonEmptyStringField("userDataDir", record.userDataDir);
    if (!parsed.ok) return { _tag: "Invalid", reason: parsed.reason, rawValue: parsed.rawValue };
    if (!isValidPersonalUserDataDirSyntax(parsed.value)) {
      return {
        _tag: "Invalid",
        reason: `Invalid baked personal overlay userDataDir "${parsed.value}".`,
        rawValue: parsed.value,
      };
    }
    userDataDir = parsed.value;
  }

  if ("defaultBaseDir" in record && record.defaultBaseDir !== undefined) {
    const parsed = validateNonEmptyStringField("defaultBaseDir", record.defaultBaseDir);
    if (!parsed.ok) return { _tag: "Invalid", reason: parsed.reason, rawValue: parsed.rawValue };
    if (!isValidPersonalBaseDirSyntax(parsed.value)) {
      return {
        _tag: "Invalid",
        reason: `Invalid baked personal overlay defaultBaseDir "${parsed.value}".`,
        rawValue: parsed.value,
      };
    }
    defaultBaseDir = parsed.value;
  }

  if ("urlScheme" in record && record.urlScheme !== undefined) {
    const parsed = validateNonEmptyStringField("urlScheme", record.urlScheme);
    if (!parsed.ok) return { _tag: "Invalid", reason: parsed.reason, rawValue: parsed.rawValue };
    const lowered = parsed.value.toLowerCase();
    if (!URL_SCHEME_PATTERN.test(lowered)) {
      return {
        _tag: "Invalid",
        reason: `Invalid baked personal overlay urlScheme "${parsed.value}".`,
        rawValue: parsed.value,
      };
    }
    urlScheme = lowered;
  }

  if ("extraUrlSchemes" in record && record.extraUrlSchemes !== undefined) {
    const schemes = record.extraUrlSchemes;
    if (
      !urlScheme ||
      !Array.isArray(schemes) ||
      schemes.some((scheme) => typeof scheme !== "string" || !URL_SCHEME_PATTERN.test(scheme))
    ) {
      return {
        _tag: "Invalid",
        reason:
          "Invalid baked personal overlay extraUrlSchemes: expected lowercase app schemes next to urlScheme.",
        rawValue: describeRawValue(schemes),
      };
    }
    if (schemes.length > 0) extraUrlSchemes = schemes as ReadonlyArray<string>;
  }

  if ("disableAutoUpdate" in record && record.disableAutoUpdate !== undefined) {
    if (typeof record.disableAutoUpdate !== "boolean") {
      return {
        _tag: "Invalid",
        reason: "Invalid baked personal overlay disableAutoUpdate: expected a boolean.",
        rawValue: describeRawValue(record.disableAutoUpdate),
      };
    }
    if (record.disableAutoUpdate) {
      disableAutoUpdate = true;
    }
  }

  // A rebranded "replace" build shares upstream state, so it may rename itself but never isolate.
  if (mode === "replace" && (userDataDir || defaultBaseDir)) {
    return {
      _tag: "Invalid",
      reason:
        'Invalid baked personal overlay: mode "replace" cannot include userDataDir or defaultBaseDir.',
      rawValue: describeRawValue(raw),
    };
  }

  const hasCoexistIdentityFields = Boolean(
    appId || productName || userDataDir || defaultBaseDir || urlScheme,
  );
  const effectiveMode: DesktopPersonalOverlayMode =
    mode === "coexist" || (mode === undefined && hasCoexistIdentityFields) ? "coexist" : "replace";

  if (effectiveMode === "coexist") {
    if (appId && isOfficialAppId(appId)) {
      return {
        _tag: "Invalid",
        reason: `Invalid baked personal overlay appId "${appId}": collides with official app ID.`,
        rawValue: appId,
      };
    }
    if (!userDataDir) {
      return {
        _tag: "Invalid",
        reason: "Invalid baked personal overlay: coexistence mode requires userDataDir.",
        rawValue: describeRawValue(raw),
      };
    }
    if (isOfficialElectronProfileSyntax(userDataDir)) {
      return {
        _tag: "Invalid",
        reason: `Invalid baked personal overlay userDataDir "${userDataDir}": collides with official Electron profile.`,
        rawValue: userDataDir,
      };
    }
    if (!defaultBaseDir) {
      return {
        _tag: "Invalid",
        reason: "Invalid baked personal overlay: coexistence mode requires defaultBaseDir.",
        rawValue: describeRawValue(raw),
      };
    }
    if (isOfficialBaseDirSyntax(defaultBaseDir)) {
      return {
        _tag: "Invalid",
        reason: `Invalid baked personal overlay defaultBaseDir "${defaultBaseDir}": collides with official ~/.t3 state directory.`,
        rawValue: defaultBaseDir,
      };
    }
    const officialScheme = [urlScheme, ...(extraUrlSchemes ?? [])].find(
      (scheme) => scheme !== undefined && isOfficialUrlScheme(scheme),
    );
    if (officialScheme) {
      return {
        _tag: "Invalid",
        reason: `Invalid baked personal overlay urlScheme "${officialScheme}": collides with official URL scheme.`,
        rawValue: officialScheme,
      };
    }
    return {
      _tag: "Valid",
      overlay: {
        mode: "coexist",
        ...(appId ? { appId } : {}),
        ...(productName ? { productName } : {}),
        userDataDir,
        defaultBaseDir,
        ...(urlScheme ? { urlScheme } : {}),
        ...(extraUrlSchemes ? { extraUrlSchemes } : {}),
        ...(disableAutoUpdate ? { disableAutoUpdate } : {}),
      },
    };
  }

  if (!disableAutoUpdate && !appId && !productName && !urlScheme) {
    return {
      _tag: "Invalid",
      reason: "Invalid baked personal overlay: overlay object has no valid configuration fields.",
      rawValue: describeRawValue(raw),
    };
  }

  return {
    _tag: "Valid",
    overlay: {
      mode: "replace",
      ...(appId ? { appId } : {}),
      ...(productName ? { productName } : {}),
      ...(urlScheme ? { urlScheme } : {}),
      ...(extraUrlSchemes ? { extraUrlSchemes } : {}),
      ...(disableAutoUpdate ? { disableAutoUpdate } : {}),
    },
  };
}

export function readPackagedPersonalOverlaySync(
  appPath: string,
  readFileSync: (filePath: string) => string = (filePath) => NodeFS.readFileSync(filePath, "utf8"),
): ParsedDesktopPersonalOverlay {
  const packageJsonPath = NodePath.join(appPath, "package.json");
  let rawText: string;
  try {
    rawText = readFileSync(packageJsonPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return { _tag: "Absent" };
    }
    return {
      _tag: "Invalid",
      reason: `Could not read packaged package.json at "${packageJsonPath}".`,
      rawValue: packageJsonPath,
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return {
      _tag: "Invalid",
      reason: `Could not parse packaged package.json at "${packageJsonPath}".`,
      rawValue: packageJsonPath,
    };
  }

  if (typeof parsedJson !== "object" || parsedJson === null || Array.isArray(parsedJson)) {
    return {
      _tag: "Invalid",
      reason: `Packaged package.json at "${packageJsonPath}" must contain a JSON object.`,
      rawValue: packageJsonPath,
    };
  }

  const record = parsedJson as Record<string, unknown>;
  if (!("t3codePersonalOverlay" in record) || record.t3codePersonalOverlay === undefined) {
    return { _tag: "Absent" };
  }

  return parseDesktopPersonalOverlay(record.t3codePersonalOverlay);
}

export function resolvePersonalBaseDir(input: {
  readonly homeDirectory: string;
  readonly baseDirectory?: string | undefined;
  readonly joinPath: (first: string, ...segments: string[]) => string;
  readonly resolvePath?: (...segments: string[]) => string;
  readonly defaultBaseDir: string;
}): string | undefined {
  const trimmed = input.defaultBaseDir.trim();
  if (!trimmed || hasControlChar(input.defaultBaseDir)) return undefined;
  const resolvePath = input.resolvePath ?? NodePath.resolve;
  const anchor = input.baseDirectory ?? input.homeDirectory;
  if (trimmed === "~") return resolvePath(input.homeDirectory);
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolvePath(input.joinPath(input.homeDirectory, trimmed.slice(2)));
  }
  if (trimmed.startsWith("~")) return undefined;
  return resolvePath(anchor, trimmed);
}

export function resolvePersonalUserDataDir(input: {
  readonly appDataDirectory: string;
  readonly override: string;
  readonly homeDirectory?: string | undefined;
  readonly isAbsolute: (target: string) => boolean;
  readonly joinPath: (first: string, ...segments: string[]) => string;
  readonly resolvePath: (...segments: string[]) => string;
}): string | undefined {
  const trimmed = input.override.trim();
  if (!trimmed || hasControlChar(input.override)) return undefined;
  if (!isValidPersonalUserDataDirSyntax(trimmed)) {
    return undefined;
  }

  let candidate = trimmed;
  if (candidate.startsWith("~/") || candidate.startsWith("~\\")) {
    if (!input.homeDirectory) return undefined;
    candidate = input.joinPath(input.homeDirectory, candidate.slice(2));
  }

  if (input.isAbsolute(candidate)) {
    const resolved = input.resolvePath(candidate);
    const resolvedAppData = input.resolvePath(input.appDataDirectory);
    return resolved === resolvedAppData ? undefined : resolved;
  }

  const normalizedSlashes = candidate.replaceAll("\\", "/");
  const meaningfulSegments = normalizedSlashes
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".");
  if (meaningfulSegments.length === 0) {
    return undefined;
  }
  return input.joinPath(input.appDataDirectory, ...meaningfulSegments);
}
