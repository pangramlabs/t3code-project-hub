import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import {
  OFFICIAL_ELECTRON_PROFILE_NAMES,
  resolvePersonalBaseDir,
  resolvePersonalUserDataDir,
} from "./DesktopPersonalOverlay.ts";

export class DesktopUserDataInitializationError extends Schema.TaggedError<DesktopUserDataInitializationError>()(
  "DesktopUserDataInitializationError",
  {
    operation: Schema.Literals(["inspect", "read", "create-directory", "write"]),
    resourcePath: Schema.String,
    category: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Could not initialize Electron user data during ${this.operation} at ${this.resourcePath} (${this.category}).`;
  }

  static fromFileSystem(
    cause: PlatformError.PlatformError,
    operation: DesktopUserDataInitializationError["operation"],
    resourcePath: string,
  ) {
    return new DesktopUserDataInitializationError({
      operation,
      resourcePath,
      category: cause.reason._tag,
      cause,
    });
  }
}

const canonicalizePathWithExistingParent = Effect.fn(
  "desktop.userData.canonicalizePathWithExistingParent",
)(function* (
  targetPath: string,
  depth = 0,
): Effect.fn.Return<string, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let current = path.resolve(targetPath);
  const missingTail: Array<string> = [];

  while (!(yield* fs.exists(current).pipe(Effect.orElseSucceed(() => false)))) {
    if (depth < 32) {
      const linkTarget = yield* fs
        .readLink(current)
        .pipe(Effect.orElseSucceed(() => undefined as string | undefined));
      if (linkTarget !== undefined) {
        const resolvedLink = path.resolve(path.dirname(current), linkTarget);
        const canonicalTarget = yield* canonicalizePathWithExistingParent(resolvedLink, depth + 1);
        return missingTail.length > 0
          ? path.join(canonicalTarget, ...missingTail)
          : canonicalTarget;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    missingTail.unshift(path.basename(current));
    current = parent;
  }

  const realAncestor = (yield* fs.exists(current).pipe(Effect.orElseSucceed(() => false)))
    ? yield* fs.realPath(current).pipe(Effect.orElseSucceed(() => current))
    : current;

  return missingTail.length > 0 ? path.join(realAncestor, ...missingTail) : realAncestor;
});

function isSameOrSubpath(
  candidate: string,
  forbiddenRoot: string,
  pathApi: Path.Path,
  caseInsensitive: boolean,
): boolean {
  const normalizedCandidate = caseInsensitive ? candidate.toLowerCase() : candidate;
  const normalizedRoot = caseInsensitive ? forbiddenRoot.toLowerCase() : forbiddenRoot;
  const relative = pathApi.relative(normalizedRoot, normalizedCandidate);
  const isOutside =
    relative === ".." || relative.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(relative);
  return !isOutside;
}

const findCollidingOfficialProfile = Effect.fn("desktop.userData.findCollidingOfficialProfile")(
  function* (input: {
    readonly candidatePath: string;
    readonly appDataDirectory: string;
    readonly platform: NodeJS.Platform;
  }) {
    const path = yield* Path.Path;
    const caseInsensitive = input.platform === "darwin" || input.platform === "win32";
    const canonicalCandidate = yield* canonicalizePathWithExistingParent(input.candidatePath);
    const canonicalAppData = yield* canonicalizePathWithExistingParent(input.appDataDirectory);

    for (const profileName of OFFICIAL_ELECTRON_PROFILE_NAMES) {
      const officialPath = path.join(input.appDataDirectory, profileName);
      const canonicalOfficial = yield* canonicalizePathWithExistingParent(officialPath);
      const derivedOfficial = path.join(canonicalAppData, profileName);
      if (
        isSameOrSubpath(canonicalCandidate, canonicalOfficial, path, caseInsensitive) ||
        isSameOrSubpath(canonicalCandidate, derivedOfficial, path, caseInsensitive)
      ) {
        return { profileName, canonicalCandidate };
      }
    }
    return undefined;
  },
);

const findCollidingOfficialBaseDir = Effect.fn("desktop.userData.findCollidingOfficialBaseDir")(
  function* (input: {
    readonly candidateBaseDir: string;
    readonly homeDirectory: string;
    readonly platform: NodeJS.Platform;
  }) {
    const path = yield* Path.Path;
    const caseInsensitive = input.platform === "darwin" || input.platform === "win32";
    const canonicalOfficialBase = yield* canonicalizePathWithExistingParent(
      path.join(input.homeDirectory, ".t3"),
    );
    const canonicalOfficialUserdata = yield* canonicalizePathWithExistingParent(
      path.join(input.homeDirectory, ".t3", "userdata"),
    );
    const derivedOfficialUserdata = path.join(canonicalOfficialBase, "userdata");
    const forbiddenRoots = [
      canonicalOfficialBase,
      canonicalOfficialUserdata,
      derivedOfficialUserdata,
    ];

    const canonicalBase = yield* canonicalizePathWithExistingParent(input.candidateBaseDir);
    const canonicalUserdata = yield* canonicalizePathWithExistingParent(
      path.join(input.candidateBaseDir, "userdata"),
    );

    for (const candidate of [canonicalBase, canonicalUserdata]) {
      for (const forbidden of forbiddenRoots) {
        if (isSameOrSubpath(candidate, forbidden, path, caseInsensitive)) {
          return { canonicalCandidate: candidate, forbiddenRoot: forbidden };
        }
      }
    }
    return undefined;
  },
);

export interface PersonalBaseDirErrorDetails {
  readonly category: "InvalidPersonalBaseDir" | "OfficialStateDirCollision";
  readonly resourcePath: string;
  readonly reason: string;
}

export type CoexistenceBaseDirResolution =
  | { readonly _tag: "Ok"; readonly effectiveT3Home: Option.Option<string> }
  | ({ readonly _tag: "Invalid" } & PersonalBaseDirErrorDetails);

export const resolveCoexistenceBaseDir = Effect.fn("desktop.userData.resolveCoexistenceBaseDir")(
  function* (input: {
    readonly homeDirectory: string;
    readonly cwd?: string | undefined;
    readonly platform: NodeJS.Platform;
    readonly runtimeT3Home: Option.Option<string>;
    readonly personalOverlayDefaultBaseDir: Option.Option<string>;
  }): Effect.fn.Return<CoexistenceBaseDirResolution, never, FileSystem.FileSystem | Path.Path> {
    const path = yield* Path.Path;
    if (Option.isNone(input.personalOverlayDefaultBaseDir)) {
      return { _tag: "Ok", effectiveT3Home: input.runtimeT3Home };
    }

    const rawBakedBaseDir = input.personalOverlayDefaultBaseDir.value;
    const resolvedBakedBaseDir = resolvePersonalBaseDir({
      homeDirectory: input.homeDirectory,
      baseDirectory: input.homeDirectory,
      joinPath: path.join,
      resolvePath: path.resolve,
      defaultBaseDir: rawBakedBaseDir,
    });
    if (resolvedBakedBaseDir === undefined) {
      return {
        _tag: "Invalid",
        category: "InvalidPersonalBaseDir",
        resourcePath: rawBakedBaseDir,
        reason: `Invalid baked personal overlay defaultBaseDir "${rawBakedBaseDir}".`,
      };
    }

    const bakedCollision = yield* findCollidingOfficialBaseDir({
      candidateBaseDir: resolvedBakedBaseDir,
      homeDirectory: input.homeDirectory,
      platform: input.platform,
    });
    if (bakedCollision !== undefined) {
      return {
        _tag: "Invalid",
        category: "OfficialStateDirCollision",
        resourcePath: bakedCollision.canonicalCandidate,
        reason: `Baked personal overlay defaultBaseDir "${rawBakedBaseDir}" (or its userdata child) resolves to official state directory "${bakedCollision.canonicalCandidate}".`,
      };
    }

    if (Option.isSome(input.runtimeT3Home)) {
      const runtimeAnchor = input.cwd ?? (yield* HostProcess.WorkingDirectory);
      const resolvedRuntime = resolvePersonalBaseDir({
        homeDirectory: input.homeDirectory,
        baseDirectory: runtimeAnchor,
        joinPath: path.join,
        resolvePath: path.resolve,
        defaultBaseDir: input.runtimeT3Home.value,
      });
      if (resolvedRuntime !== undefined) {
        const runtimeCollision = yield* findCollidingOfficialBaseDir({
          candidateBaseDir: resolvedRuntime,
          homeDirectory: input.homeDirectory,
          platform: input.platform,
        });
        if (runtimeCollision === undefined) {
          return { _tag: "Ok", effectiveT3Home: Option.some(resolvedRuntime) };
        }
      }
      return { _tag: "Ok", effectiveT3Home: Option.some(resolvedBakedBaseDir) };
    }

    return { _tag: "Ok", effectiveT3Home: Option.some(resolvedBakedBaseDir) };
  },
);

export const validatePersonalStateDir = Effect.fn("desktop.userData.validatePersonalStateDir")(
  function* (input: {
    readonly homeDirectory?: string | undefined;
    readonly platform: NodeJS.Platform;
    readonly baseDir?: string | undefined;
    readonly stateDir: string;
    readonly personalOverlayDefaultBaseDir?: Option.Option<string> | undefined;
    readonly personalOverlayBaseDirError?: Option.Option<PersonalBaseDirErrorDetails> | undefined;
  }) {
    const path = yield* Path.Path;
    if (input.personalOverlayBaseDirError && Option.isSome(input.personalOverlayBaseDirError)) {
      const err = input.personalOverlayBaseDirError.value;
      return yield* new DesktopUserDataInitializationError({
        operation: "inspect",
        resourcePath: err.resourcePath,
        category: err.category,
        cause: new Error(err.reason),
      });
    }

    if (
      !input.personalOverlayDefaultBaseDir ||
      Option.isNone(input.personalOverlayDefaultBaseDir)
    ) {
      return;
    }

    if (!input.homeDirectory) {
      return yield* new DesktopUserDataInitializationError({
        operation: "inspect",
        resourcePath: input.stateDir,
        category: "InvalidPersonalBaseDir",
        cause: new Error(
          "Cannot verify personal coexistence state directory isolation without homeDirectory.",
        ),
      });
    }

    const rawBakedBaseDir = input.personalOverlayDefaultBaseDir.value;
    const resolvedBakedBaseDir = resolvePersonalBaseDir({
      homeDirectory: input.homeDirectory,
      baseDirectory: input.homeDirectory,
      joinPath: path.join,
      resolvePath: path.resolve,
      defaultBaseDir: rawBakedBaseDir,
    });
    if (resolvedBakedBaseDir === undefined) {
      return yield* new DesktopUserDataInitializationError({
        operation: "inspect",
        resourcePath: rawBakedBaseDir,
        category: "InvalidPersonalBaseDir",
        cause: new Error(`Invalid baked personal overlay defaultBaseDir "${rawBakedBaseDir}".`),
      });
    }

    const bakedCollision = yield* findCollidingOfficialBaseDir({
      candidateBaseDir: resolvedBakedBaseDir,
      homeDirectory: input.homeDirectory,
      platform: input.platform,
    });
    if (bakedCollision !== undefined) {
      return yield* new DesktopUserDataInitializationError({
        operation: "inspect",
        resourcePath: bakedCollision.canonicalCandidate,
        category: "OfficialStateDirCollision",
        cause: new Error(
          `Baked personal overlay defaultBaseDir "${rawBakedBaseDir}" (or its userdata child) resolves to official state directory "${bakedCollision.canonicalCandidate}".`,
        ),
      });
    }

    if (
      !path.isAbsolute(input.stateDir) ||
      (input.baseDir !== undefined && !path.isAbsolute(input.baseDir))
    ) {
      return yield* new DesktopUserDataInitializationError({
        operation: "inspect",
        resourcePath: input.baseDir ?? input.stateDir,
        category: "InvalidPersonalBaseDir",
        cause: new Error(
          `Personal coexistence baseDir/stateDir must be resolved to an absolute path before validation (got baseDir="${input.baseDir ?? ""}", stateDir="${input.stateDir}").`,
        ),
      });
    }

    const effectiveBaseDir = input.baseDir ?? path.dirname(input.stateDir);
    const effectiveBaseCollision = yield* findCollidingOfficialBaseDir({
      candidateBaseDir: effectiveBaseDir,
      homeDirectory: input.homeDirectory,
      platform: input.platform,
    });
    if (effectiveBaseCollision !== undefined) {
      return yield* new DesktopUserDataInitializationError({
        operation: "inspect",
        resourcePath: effectiveBaseCollision.canonicalCandidate,
        category: "OfficialStateDirCollision",
        cause: new Error(
          `Effective personal coexistence baseDir "${effectiveBaseDir}" resolves to official state directory "${effectiveBaseCollision.canonicalCandidate}".`,
        ),
      });
    }

    const caseInsensitive = input.platform === "darwin" || input.platform === "win32";
    const canonicalOfficialBase = yield* canonicalizePathWithExistingParent(
      path.join(input.homeDirectory, ".t3"),
    );
    const canonicalOfficialUserdata = yield* canonicalizePathWithExistingParent(
      path.join(input.homeDirectory, ".t3", "userdata"),
    );
    const derivedOfficialUserdata = path.join(canonicalOfficialBase, "userdata");
    const canonicalStateDir = yield* canonicalizePathWithExistingParent(input.stateDir);
    for (const forbidden of [
      canonicalOfficialBase,
      canonicalOfficialUserdata,
      derivedOfficialUserdata,
    ]) {
      if (isSameOrSubpath(canonicalStateDir, forbidden, path, caseInsensitive)) {
        return yield* new DesktopUserDataInitializationError({
          operation: "inspect",
          resourcePath: canonicalStateDir,
          category: "OfficialStateDirCollision",
          cause: new Error(
            `Effective personal coexistence stateDir "${input.stateDir}" resolves to official state directory "${canonicalStateDir}".`,
          ),
        });
      }
    }
  },
);

export const resolveUserDataPath = Effect.fn("desktop.userData.resolveUserDataPath")(
  function* (input: {
    readonly appDataDirectory: string;
    readonly homeDirectory?: string | undefined;
    readonly userDataDirectoryOverride?: string | undefined;
    readonly isDevelopment: boolean;
    readonly platform: NodeJS.Platform;
    readonly userDataDirOverride?: Option.Option<string> | undefined;
    readonly personalOverlayUserDataDir?: Option.Option<string> | undefined;
    readonly personalOverlayError?: Option.Option<string> | undefined;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    if (input.personalOverlayError && Option.isSome(input.personalOverlayError)) {
      return yield* new DesktopUserDataInitializationError({
        operation: "inspect",
        resourcePath: input.appDataDirectory,
        category: "InvalidPersonalOverlay",
        cause: new Error(input.personalOverlayError.value),
      });
    }

    let validatedBakedPath: string | undefined;
    if (input.personalOverlayUserDataDir && Option.isSome(input.personalOverlayUserDataDir)) {
      const resolvedBaked = resolvePersonalUserDataDir({
        appDataDirectory: input.appDataDirectory,
        homeDirectory: input.homeDirectory,
        override: input.personalOverlayUserDataDir.value,
        isAbsolute: path.isAbsolute,
        joinPath: path.join,
        resolvePath: path.resolve,
      });
      if (resolvedBaked === undefined) {
        // Fail closed rather than colliding with Nightly's t3code-v2 profile when a baked personal overlay is invalid.
        return yield* new DesktopUserDataInitializationError({
          operation: "inspect",
          resourcePath: input.personalOverlayUserDataDir.value,
          category: "InvalidPersonalUserDataDir",
          cause: new Error(
            `Invalid baked personal overlay userDataDir "${input.personalOverlayUserDataDir.value}".`,
          ),
        });
      }
      const bakedCollision = yield* findCollidingOfficialProfile({
        candidatePath: resolvedBaked,
        appDataDirectory: input.appDataDirectory,
        platform: input.platform,
      });
      if (bakedCollision !== undefined) {
        return yield* new DesktopUserDataInitializationError({
          operation: "inspect",
          resourcePath: bakedCollision.canonicalCandidate,
          category: "OfficialProfileCollision",
          cause: new Error(
            `Baked personal overlay userDataDir "${input.personalOverlayUserDataDir.value}" resolves to official Electron profile "${bakedCollision.profileName}" (${bakedCollision.canonicalCandidate}).`,
          ),
        });
      }
      validatedBakedPath = resolvedBaked;
    }

    if (input.userDataDirOverride && Option.isSome(input.userDataDirOverride)) {
      const resolvedOverride = resolvePersonalUserDataDir({
        appDataDirectory: input.appDataDirectory,
        homeDirectory: input.homeDirectory,
        override: input.userDataDirOverride.value,
        isAbsolute: path.isAbsolute,
        joinPath: path.join,
        resolvePath: path.resolve,
      });
      if (resolvedOverride !== undefined) {
        if (validatedBakedPath !== undefined) {
          const runtimeCollision = yield* findCollidingOfficialProfile({
            candidatePath: resolvedOverride,
            appDataDirectory: input.appDataDirectory,
            platform: input.platform,
          });
          if (runtimeCollision === undefined) {
            return resolvedOverride;
          }
          return validatedBakedPath;
        }
        return resolvedOverride;
      }
    }

    if (validatedBakedPath !== undefined) {
      return validatedBakedPath;
    }
    if (input.isDevelopment && input.userDataDirectoryOverride !== undefined) {
      return path.resolve(input.userDataDirectoryOverride);
    }
    const names = input.isDevelopment
      ? { current: "t3code-dev", legacy: "T3 Code (Dev)" }
      : { current: "t3code-v2", legacy: "T3 Code (Alpha)" };
    const destinationPath = path.join(input.appDataDirectory, names.current);
    const legacyPath = path.join(input.appDataDirectory, names.legacy);
    const inspect = (resourcePath: string) =>
      fs
        .exists(resourcePath)
        .pipe(
          Effect.mapError((cause) =>
            DesktopUserDataInitializationError.fromFileSystem(cause, "inspect", resourcePath),
          ),
        );
    if (input.isDevelopment) {
      return (yield* inspect(legacyPath)) ? legacyPath : destinationPath;
    }
    // Chromium databases require their own profile for each running version.
    if (input.platform !== "win32") return destinationPath;
    const destinationState = path.join(destinationPath, "Local State");
    if (yield* inspect(destinationState)) return destinationPath;
    const legacyState = path.join(legacyPath, "Local State");
    const sourceState = (yield* inspect(legacyState))
      ? legacyState
      : path.join(input.appDataDirectory, "t3code", "Local State");
    if (!(yield* inspect(sourceState))) return destinationPath;
    // Windows safeStorage keys live here. Copy only these preferences, never locked databases.
    const state = yield* fs
      .readFileString(sourceState)
      .pipe(
        Effect.mapError((cause) =>
          DesktopUserDataInitializationError.fromFileSystem(cause, "read", sourceState),
        ),
      );
    yield* fs
      .makeDirectory(destinationPath, { recursive: true })
      .pipe(
        Effect.mapError((cause) =>
          DesktopUserDataInitializationError.fromFileSystem(
            cause,
            "create-directory",
            destinationPath,
          ),
        ),
      );
    yield* fs.writeFileString(destinationState, state, { flag: "wx" }).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "AlreadyExists",
        () => Effect.void,
      ),
      Effect.mapError((cause) =>
        DesktopUserDataInitializationError.fromFileSystem(cause, "write", destinationState),
      ),
    );
    return destinationPath;
  },
);

const GPU_CACHE_DIRECTORIES = [
  "GPUCache",
  "GrShaderCache",
  "ShaderCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GPUPersistentCache",
];

// Keyed on Electron, not Chromium: Electron patches ship Chromium backports under the same Chrome version.
export const clearStaleGpuCaches = Effect.fn("desktop.userData.clearStaleGpuCaches")(
  function* (input: { readonly userDataPath: string; readonly electronVersion: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const markerPath = path.join(input.userDataPath, "gpu-cache-electron-version");
    const cachedVersion = yield* fs.readFileString(markerPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (cachedVersion?.trim() === input.electronVersion) return;
    for (const name of GPU_CACHE_DIRECTORIES) {
      yield* fs.remove(path.join(input.userDataPath, name), { recursive: true, force: true });
    }
    yield* fs.makeDirectory(input.userDataPath, { recursive: true });
    yield* fs.writeFileString(markerPath, input.electronVersion);
  },
  (effect, input) =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.logWarning("could not clear stale GPU caches", {
          userDataPath: input.userDataPath,
          electronVersion: input.electronVersion,
          error: error.message,
        }),
      ),
    ),
);
