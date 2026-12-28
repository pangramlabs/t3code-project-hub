import type {
  DesktopAppBranding,
  DesktopAppStageLabel,
  DesktopRuntimeArch,
  DesktopRuntimeInfo,
} from "@t3tools/contracts/ipc";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import { resolveLinuxDesktopEntryName } from "./DesktopEarlyElectronStartup.ts";
import {
  parseDesktopPersonalOverlay,
  type DesktopPersonalOverlay,
  type ParsedDesktopPersonalOverlay,
} from "./DesktopPersonalOverlay.ts";
import { resolveDesktopBaseDir, resolveDesktopStateDir } from "./DesktopStatePaths.ts";
import { resolveCoexistenceBaseDir, type PersonalBaseDirErrorDetails } from "./DesktopUserData.ts";
import { isNightlyDesktopVersion } from "../updates/updateChannels.ts";
import { CLIENT_SETTINGS_FILE_NAME } from "@t3tools/shared/clientSettingsFile";
import type { OtlpProtocol } from "@t3tools/shared/observability";

export interface MakeDesktopEnvironmentInput {
  readonly dirname: string;
  readonly homeDirectory: string;
  readonly cwd?: string | undefined;
  readonly platform: NodeJS.Platform;
  readonly processArch: string;
  readonly appVersion: string;
  readonly appPath: string;
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly runningUnderArm64Translation: boolean;
  readonly personalOverlay?: DesktopPersonalOverlay | undefined;
  readonly packagedPersonalOverlay?: ParsedDesktopPersonalOverlay | undefined;
}

export class DesktopEnvironment extends Context.Service<
  DesktopEnvironment,
  {
    readonly path: Path.Path;
    readonly dirname: string;
    readonly platform: NodeJS.Platform;
    readonly processArch: string;
    readonly isPackaged: boolean;
    readonly isDevelopment: boolean;
    readonly appVersion: string;
    readonly appPath: string;
    readonly resourcesPath: string;
    readonly homeDirectory: string;
    readonly appDataDirectory: string;
    readonly userDataDirOverride: Option.Option<string>;
    readonly personalOverlayUserDataDir: Option.Option<string>;
    readonly personalOverlayDefaultBaseDir: Option.Option<string>;
    readonly personalOverlayUrlScheme: Option.Option<string>;
    /** Other schemes the package registers; links on them are accepted, never produced. */
    readonly personalOverlayExtraUrlSchemes: ReadonlyArray<string>;
    readonly personalOverlayError: Option.Option<string>;
    readonly personalOverlayBaseDirError: Option.Option<PersonalBaseDirErrorDetails>;
    readonly disableAutoUpdateByBuild: boolean;
    readonly userDataDirectoryOverride: string | undefined;
    readonly baseDir: string;
    readonly configuredT3Home: Option.Option<string>;
    readonly stateDir: string;
    readonly desktopSettingsPath: string;
    readonly clientSettingsPath: string;
    readonly savedEnvironmentRegistryPath: string;
    readonly serverSettingsPath: string;
    readonly logDir: string;
    readonly browserArtifactsDir: string;
    readonly rootDir: string;
    readonly appRoot: string;
    readonly serverRoot: string;
    readonly backendEntryPath: string;
    readonly clientAssetsDir: string;
    readonly backendCwd: string;
    readonly preloadPath: string;
    readonly previewPickPreloadPath: string;
    readonly compileCachePath: string;
    readonly appUpdateYmlPath: string;
    readonly devServerUrl: Option.Option<URL>;
    readonly devRemoteT3ServerEntryPath: Option.Option<string>;
    readonly configuredBackendPort: Option.Option<number>;
    readonly commitHashOverride: Option.Option<string>;
    readonly otlpTracesUrl: Option.Option<string>;
    readonly otlpMetricsUrl: Option.Option<string>;
    readonly otlpLogsUrl: Option.Option<string>;
    readonly otlpExportIntervalMs: number;
    readonly otlpHeaders: Option.Option<Record<string, string>>;
    readonly otlpProtocol: OtlpProtocol;
    readonly branding: DesktopAppBranding;
    readonly displayName: string;
    readonly appUserModelId: string;
    readonly linuxDesktopEntryName: string;
    readonly linuxApplicationsDir: string;
    readonly desktopLauncherPath: Option.Option<string>;
    readonly appImagePath: Option.Option<string>;
    readonly defaultDesktopSettings: DesktopAppSettings.DesktopSettings;
    readonly runtimeInfo: DesktopRuntimeInfo;
    readonly resolvePickFolderDefaultPath: (rawOptions: unknown) => Option.Option<string>;
    readonly resolveResourcePathCandidates: (fileName: string) => readonly string[];
  }
>()("@t3tools/desktop/app/DesktopEnvironment") {}

const APP_BASE_NAME = "T3 Code";

function resolveDesktopAppStageLabel(input: {
  readonly isDevelopment: boolean;
  readonly appVersion: string;
}): DesktopAppStageLabel {
  if (input.isDevelopment) {
    return "Dev";
  }

  return isNightlyDesktopVersion(input.appVersion) ? "Nightly" : "Beta";
}

export function resolveDesktopAppBranding(input: {
  readonly isDevelopment: boolean;
  readonly appVersion: string;
}): DesktopAppBranding {
  const stageLabel = resolveDesktopAppStageLabel(input);
  return {
    baseName: APP_BASE_NAME,
    stageLabel,
    displayName: `${APP_BASE_NAME} (${stageLabel})`,
  };
}

function normalizeDesktopArch(arch: string): DesktopRuntimeArch {
  if (arch === "arm64") return "arm64";
  if (arch === "x64") return "x64";
  return "other";
}

function resolveDesktopRuntimeInfo(input: {
  readonly platform: NodeJS.Platform;
  readonly processArch: string;
  readonly runningUnderArm64Translation: boolean;
}): DesktopRuntimeInfo {
  const appArch = normalizeDesktopArch(input.processArch);

  if (input.platform !== "darwin") {
    return {
      hostArch: appArch,
      appArch,
      runningUnderArm64Translation: false,
    };
  }

  const hostArch = appArch === "arm64" || input.runningUnderArm64Translation ? "arm64" : appArch;

  return {
    hostArch,
    appArch,
    runningUnderArm64Translation: input.runningUnderArm64Translation,
  };
}

const make = Effect.fn("desktop.environment.make")(function* (
  input: MakeDesktopEnvironmentInput,
): Effect.fn.Return<
  DesktopEnvironment["Service"],
  Config.ConfigError,
  FileSystem.FileSystem | Path.Path
> {
  const path = yield* Path.Path;
  const config = yield* DesktopConfig.DesktopConfig;
  const homeDirectory = input.homeDirectory;
  const devServerUrl = config.devServerUrl;
  const isDevelopment = Option.isSome(devServerUrl);
  const appDataDirectory =
    input.platform === "win32"
      ? Option.getOrElse(config.appDataDirectory, () =>
          path.join(homeDirectory, "AppData", "Roaming"),
        )
      : input.platform === "darwin"
        ? path.join(homeDirectory, "Library", "Application Support")
        : Option.getOrElse(config.xdgConfigHome, () => path.join(homeDirectory, ".config"));
  const parsedPersonalOverlay: ParsedDesktopPersonalOverlay =
    input.packagedPersonalOverlay !== undefined
      ? input.packagedPersonalOverlay
      : parseDesktopPersonalOverlay(input.personalOverlay);
  const personalOverlay =
    parsedPersonalOverlay._tag === "Valid" ? parsedPersonalOverlay.overlay : undefined;
  const personalOverlayError =
    parsedPersonalOverlay._tag === "Invalid"
      ? Option.some(parsedPersonalOverlay.reason)
      : Option.none();
  const personalOverlayDefaultBaseDir = Option.fromUndefinedOr(
    personalOverlay?.mode === "coexist" ? personalOverlay.defaultBaseDir : undefined,
  );
  const baseDirResolution = yield* resolveCoexistenceBaseDir({
    homeDirectory,
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    platform: input.platform,
    runtimeT3Home: config.t3Home,
    personalOverlayDefaultBaseDir,
  });
  const personalOverlayBaseDirError: Option.Option<PersonalBaseDirErrorDetails> =
    baseDirResolution._tag === "Invalid"
      ? Option.some({
          category: baseDirResolution.category,
          resourcePath: baseDirResolution.resourcePath,
          reason: baseDirResolution.reason,
        })
      : Option.none();
  const effectiveT3Home =
    baseDirResolution._tag === "Ok"
      ? baseDirResolution.effectiveT3Home
      : personalOverlayDefaultBaseDir;
  const baseDir = resolveDesktopBaseDir({
    homeDirectory,
    joinPath: path.join,
    t3Home: effectiveT3Home,
  });
  const rootDir = path.resolve(input.dirname, "../../..");
  const appRoot = input.isPackaged ? input.appPath : rootDir;
  const serverRoot =
    input.isPackaged && input.platform === "win32"
      ? path.join(input.resourcesPath, "server.asar")
      : appRoot;
  const baseBranding = resolveDesktopAppBranding({
    isDevelopment,
    appVersion: input.appVersion,
  });
  const branding: DesktopAppBranding = personalOverlay?.productName
    ? {
        ...baseBranding,
        baseName: personalOverlay.productName,
        displayName: personalOverlay.productName,
      }
    : baseBranding;
  const displayName = branding.displayName;
  const stateDir = resolveDesktopStateDir({
    baseDir,
    isDevelopment,
    joinPath: path.join,
    t3Home: effectiveT3Home,
  });
  const personalOverlayUserDataDir = Option.fromUndefinedOr(personalOverlay?.userDataDir);
  const personalOverlayUrlScheme = Option.fromUndefinedOr(personalOverlay?.urlScheme);
  const personalOverlayExtraUrlSchemes = personalOverlay?.extraUrlSchemes ?? [];
  const userDataDirOverride = Option.orElse(
    config.userDataDirOverride,
    () => personalOverlayUserDataDir,
  );
  const disableAutoUpdateByBuild = personalOverlay?.disableAutoUpdate === true;
  const linuxApplicationsDir = path.join(
    Option.getOrElse(config.xdgDataHome, () => path.join(homeDirectory, ".local", "share")),
    "applications",
  );
  const resourcesPath = input.resourcesPath;

  return DesktopEnvironment.of({
    path,
    dirname: input.dirname,
    platform: input.platform,
    processArch: input.processArch,
    isPackaged: input.isPackaged,
    isDevelopment,
    appVersion: input.appVersion,
    appPath: input.appPath,
    resourcesPath,
    homeDirectory,
    appDataDirectory,
    userDataDirOverride,
    personalOverlayUserDataDir,
    personalOverlayDefaultBaseDir,
    personalOverlayUrlScheme,
    personalOverlayExtraUrlSchemes,
    personalOverlayError,
    personalOverlayBaseDirError,
    disableAutoUpdateByBuild,
    userDataDirectoryOverride: isDevelopment
      ? Option.getOrUndefined(config.userDataDirectoryOverride)
      : undefined,
    baseDir,
    configuredT3Home: config.t3Home,
    stateDir,
    desktopSettingsPath: path.join(stateDir, "desktop-settings.json"),
    clientSettingsPath: path.join(stateDir, CLIENT_SETTINGS_FILE_NAME),
    savedEnvironmentRegistryPath: path.join(stateDir, "saved-environments.json"),
    serverSettingsPath: path.join(stateDir, "settings.json"),
    logDir: path.join(stateDir, "logs"),
    browserArtifactsDir: path.join(stateDir, "browser-artifacts"),
    rootDir,
    appRoot,
    serverRoot,
    backendEntryPath: path.join(serverRoot, "apps/server/dist/bin.mjs"),
    clientAssetsDir: path.join(serverRoot, "apps/server/dist/client"),
    backendCwd: input.isPackaged ? homeDirectory : appRoot,
    preloadPath: path.join(input.dirname, "preload.cjs"),
    previewPickPreloadPath: path.join(input.dirname, "preview-pick-preload.cjs"),
    compileCachePath: path.join(input.dirname, "compileCache.cjs"),
    appUpdateYmlPath: input.isPackaged
      ? path.join(resourcesPath, "app-update.yml")
      : path.join(input.appPath, "dev-app-update.yml"),
    devServerUrl,
    devRemoteT3ServerEntryPath: config.devRemoteT3ServerEntryPath,
    configuredBackendPort: config.configuredBackendPort,
    commitHashOverride: config.commitHashOverride,
    otlpTracesUrl: config.otlpTracesUrl,
    otlpMetricsUrl: config.otlpMetricsUrl,
    otlpLogsUrl: config.otlpLogsUrl,
    otlpExportIntervalMs: config.otlpExportIntervalMs,
    otlpHeaders: config.otlpHeaders,
    otlpProtocol: config.otlpProtocol,
    branding,
    displayName,
    appUserModelId: Option.getOrElse(config.appUserModelIdOverride, () => {
      const baseAppId = personalOverlay?.appId ?? "com.t3tools.t3code";
      return isDevelopment ? `${baseAppId}.dev` : baseAppId;
    }),
    linuxDesktopEntryName: resolveLinuxDesktopEntryName(isDevelopment),
    linuxApplicationsDir,
    desktopLauncherPath: config.desktopLauncherPath,
    appImagePath: config.appImagePath,
    defaultDesktopSettings: DesktopAppSettings.resolveDefaultDesktopSettings(input.appVersion),
    runtimeInfo: resolveDesktopRuntimeInfo({
      platform: input.platform,
      processArch: input.processArch,
      runningUnderArm64Translation: input.runningUnderArm64Translation,
    }),
    resolvePickFolderDefaultPath: (rawOptions) => {
      if (typeof rawOptions !== "object" || rawOptions === null) {
        return Option.none();
      }

      const { initialPath } = rawOptions as { initialPath?: unknown };
      if (typeof initialPath !== "string") {
        return Option.none();
      }

      const trimmedPath = initialPath.trim();
      if (trimmedPath.length === 0) {
        return Option.none();
      }

      if (trimmedPath === "~") {
        return Option.some(homeDirectory);
      }

      if (trimmedPath.startsWith("~/") || trimmedPath.startsWith("~\\")) {
        return Option.some(path.join(homeDirectory, trimmedPath.slice(2)));
      }

      return Option.some(path.resolve(trimmedPath));
    },
    resolveResourcePathCandidates: (fileName) => [
      path.join(input.dirname, "../resources", fileName),
      path.join(input.dirname, "../prod-resources", fileName),
      path.join(resourcesPath, "resources", fileName),
      path.join(resourcesPath, fileName),
    ],
  });
});

export const layer = (input: MakeDesktopEnvironmentInput) =>
  Layer.effect(DesktopEnvironment, make(input));
