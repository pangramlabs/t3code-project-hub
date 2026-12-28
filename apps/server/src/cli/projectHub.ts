import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as CliError from "effect/cli/CliError";

import * as ServerConfig from "../config.ts";
import { expandHomePath, resolveBaseDir } from "../os-jank.ts";
import { holdServerOwnershipLock } from "../serverOwnership.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { authLocationFlags, type CliAuthLocationFlags } from "./config.ts";

const encodePrettyJson = Schema.encodeSync(fromJsonStringPretty(Schema.Unknown));

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit machine-readable JSON output."),
  Flag.withDefault(false),
);

const overwriteFlag = Flag.Boolean("overwrite").pipe(
  Flag.withDescription("Replace an existing Project Hub on the destination project."),
  Flag.withDefault(false),
);

const allowLossyDowngradeFlag = Flag.Boolean("allow-lossy-downgrade").pipe(
  Flag.withDescription(
    "Allow importing into an older destination Project Hub schema by dropping tables/columns absent on the destination DB.",
  ),
  Flag.withDefault(false),
);

const preserveCoordinatorThreadFlag = Flag.Boolean("preserve-coordinator-thread").pipe(
  Flag.withDescription(
    "Keep the source coordinatorThreadId instead of resetting it to null on import.",
  ),
  Flag.withDefault(false),
);

const targetSchemaVersionFlag = Flag.Int("target-schema-version").pipe(
  Flag.withDescription(
    "Optional destination Hub schema version compatibility target (8 omits v9+ fields; 9 omits v10+ review/visit fields; 10 omits v11+ visit/catch-up fields; 11 omits v12+ artifact comments; 12 omits v13 Outbox question choices).",
  ),
  Flag.optional,
);

const handoffFlag = Flag.String("handoff").pipe(
  Flag.withDescription(
    "Hand this Hub off to <environment> (id or label): stop this server first. The Hub here is disabled with a tombstone naming that destination. The bundle imports there under the same project id as enabled as the Hub was here; anywhere else, or under another project id, it imports disabled. With --target-schema-version it always imports disabled. Re-run with the same destination to finish an interrupted handoff. Re-enabling it here then requires confirming that destination.",
  ),
  Flag.optional,
);

const confirmMovedToFlag = Flag.String("confirm-moved-to").pipe(
  Flag.withDescription(
    "Name the environment a Hub was handed off to, to import it enabled anyway: when --overwrite replaces a handed-off Hub, or when a handoff bundle is imported under another project id or on the environment it left. Without it those imports land disabled with the tombstone.",
  ),
  Flag.optional,
);

const allowDefaultBaseDirFlag = Flag.Boolean("allow-default-base-dir").pipe(
  Flag.withDescription(
    "Allow importing into the default T3 Code home (~/.t3 or T3CODE_HOME) without passing --base-dir.",
  ),
  Flag.withDefault(false),
);

const hubLocationFlags = {
  baseDir: authLocationFlags.baseDir,
  devUrl: authLocationFlags.devUrl.pipe(
    Flag.withDescription(
      "Read a dev server's state (~/.t3/dev) instead of userdata (equivalent to VITE_DEV_SERVER_URL). Like the server, ignored when --base-dir or T3CODE_HOME sets the home; refused when T3CODE_HOME is the default ~/.t3, which the dev runner drops.",
    ),
  ),
} as const;

const loadTransferModules = () =>
  Effect.promise(() =>
    Promise.all([
      import("../projectHub/ProjectHubDb.ts"),
      import("../projectHub/ProjectHubConfigService.ts"),
      import("../projectHub/ProjectHubTransferService.ts"),
    ]),
  );

const failCliUserError = (message: string) =>
  Effect.fail(new CliError.UserError({ cause: message }));

const sameRealPath = Effect.fn("cli.projectHub.sameRealPath")(function* (a: string, b: string) {
  const fs = yield* FileSystem.FileSystem;
  const real = (p: string) => fs.realPath(p).pipe(Effect.orElseSucceed(() => p));
  return (yield* real(a)) === (yield* real(b));
});

// Same state-dir rule as the server: a dev URL selects `dev` unless the home is explicit.
export const resolveHubPaths = Effect.fn("cli.projectHub.resolveHubPaths")(function* (
  flags: CliAuthLocationFlags,
) {
  const path = yield* Path.Path;
  const baseDirFlag = flags.baseDir;
  if (Option.isSome(baseDirFlag) && baseDirFlag.value.trim().length === 0) {
    return yield* failCliUserError(
      "--base-dir is blank. Pass a T3 Code home directory, or drop the flag.",
    );
  }
  const envHome = yield* Config.String("T3CODE_HOME").pipe(
    Config.option,
    Config.map(Option.filter((value) => value.trim().length > 0)),
  );
  const explicitBaseDir = Option.orElse(baseDirFlag, () => envHome);
  const flagDevUrl = flags.devUrl ?? Option.none();
  // An explicit --base-dir or --dev-url already decides, so a stale ambient URL can't break them.
  const devUrl =
    Option.isSome(baseDirFlag) || Option.isSome(flagDevUrl)
      ? flagDevUrl
      : yield* Config.URL("VITE_DEV_SERVER_URL").pipe(Config.option);
  const baseDir = yield* resolveBaseDir(Option.getOrUndefined(explicitBaseDir));
  // `vp run dev` drops an inherited T3CODE_HOME=~/.t3 and serves ~/.t3/dev. Honouring it here
  // would point a dev-URL command at the live userdata, so that target needs --base-dir.
  // Compare real paths so a symlink to ~/.t3 can't slip past.
  if (
    Option.isSome(devUrl) &&
    Option.isNone(baseDirFlag) &&
    Option.isSome(envHome) &&
    (yield* sameRealPath(baseDir, yield* resolveBaseDir(undefined)))
  ) {
    return yield* failCliUserError(
      `T3CODE_HOME=${envHome.value} selects ${path.join(baseDir, "userdata")} (the live install), not the dev server's ${path.join(baseDir, "dev")}. Unset T3CODE_HOME to use the dev server's state, or pass --base-dir ${baseDir} to target userdata explicitly.`,
    );
  }
  const { stateDir } = yield* ServerConfig.deriveServerPaths(
    baseDir,
    Option.getOrUndefined(devUrl),
    {
      baseDirIsExplicit: Option.isSome(explicitBaseDir),
    },
  );
  const hubRootDir = path.join(stateDir, "project-hub");
  const hubDbPath = path.join(hubRootDir, "project-hub.sqlite");
  return {
    baseDir,
    stateDir,
    hubRootDir,
    hubDbPath,
    hasExplicitBaseDirFlag: Option.isSome(baseDirFlag),
  };
});

/**
 * A running server caches Hub state, so a tombstone written behind it would not stop it. Holding
 * its ownership lock also refuses a server started mid-handoff.
 */
export const withHubServerStopped = Effect.fn("cli.projectHub.withHubServerStopped")(function* <
  A,
  E,
  R,
>(stateDir: string, effect: Effect.Effect<A, E, R>) {
  const path = yield* Path.Path;
  const runtimeStatePath = path.join(stateDir, "server-runtime.json");
  const runningMessage = `A T3 Code server is running against ${stateDir}. Stop it, then retry --handoff; a running server would keep coordinating this Hub.`;
  yield* holdServerOwnershipLock(runtimeStatePath).pipe(
    Effect.catchTags({
      ServerAlreadyRunningError: () => failCliUserError(runningMessage),
      ServerOwnershipError: (error) => failCliUserError(error.message),
    }),
  );
  // Servers predating the ownership lock only publish a runtime record. A lock-aware owner
  // would hold the lock we now hold, so its live-looking record is stale.
  const runtime = yield* readPersistedServerRuntimeState(runtimeStatePath);
  if (
    Option.isSome(runtime) &&
    runtime.value.ownerId === undefined &&
    runtime.value.pid > 0 &&
    runtime.value.pid !== process.pid &&
    isProcessAlive(runtime.value.pid)
  ) {
    return yield* failCliUserError(`${runningMessage} (pid ${runtime.value.pid})`);
  }
  return yield* effect;
}, Effect.scoped);

/** The id the server persists in `<stateDir>/environment-id`; undefined before its first start. */
const readEnvironmentId = Effect.fn("cli.projectHub.readEnvironmentId")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const raw = yield* fs
    .readFileString(path.join(stateDir, "environment-id"))
    .pipe(Effect.orElseSucceed(() => ""));
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
});

const makeTransferLayer = Effect.fn("cli.projectHub.makeTransferLayer")(function* (
  projectHubRootDir: string,
  options: { readonly readonly: boolean },
) {
  const [ProjectHubDb, ProjectHubConfigService, ProjectHubTransferService] =
    yield* loadTransferModules();
  const dbLayer = options.readonly
    ? ProjectHubDb.layerReadOnlyAtDir(projectHubRootDir)
    : ProjectHubDb.layerAtDir(projectHubRootDir);
  const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
  const transferLayer = ProjectHubTransferService.layer.pipe(
    Layer.provideMerge(configLayer),
    Layer.provide(NodeCrypto.layer),
  );
  return {
    ProjectHubConfigService,
    ProjectHubTransferService,
    layer: transferLayer,
  };
});

const withOptionalQuietLogs = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  quiet: boolean,
): Effect.Effect<A, E, R> =>
  quiet ? effect.pipe(Effect.provideService(References.MinimumLogLevel, "Error")) : effect;

const listCommand = Command.make("list", {
  ...hubLocationFlags,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "List Project Hubs stored in a T3 Code home (opens project-hub.sqlite read-only).",
  ),
  Command.withHandler(
    Effect.fn("cli.projectHub.list")(function* (flags) {
      yield* withOptionalQuietLogs(
        Effect.gen(function* () {
          const { baseDir, stateDir, hubRootDir, hubDbPath } = yield* resolveHubPaths(flags);
          const fs = yield* FileSystem.FileSystem;
          const [, , TransferModule] = yield* loadTransferModules();
          yield* TransferModule.assertSafeHubRootHierarchy(baseDir, stateDir, hubRootDir).pipe(
            Effect.catch((error) => failCliUserError(error.message)),
          );

          if (!(yield* fs.exists(hubDbPath))) {
            if (flags.json) {
              yield* Console.log(encodePrettyJson({ summaries: [] }));
            } else {
              yield* Console.log(`No Project Hub database found at ${hubDbPath}.`);
            }
            return;
          }

          const { ProjectHubConfigService, layer } = yield* makeTransferLayer(hubRootDir, {
            readonly: true,
          });
          const summaries = yield* Effect.gen(function* () {
            const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
            return yield* configService.listSummaries();
          }).pipe(
            Effect.provide(layer),
            Effect.catch((error) => failCliUserError(error.message)),
          );

          if (flags.json) {
            yield* Console.log(encodePrettyJson({ summaries }));
            return;
          }

          if (summaries.length === 0) {
            yield* Console.log("No Project Hubs found.");
            return;
          }

          for (const summary of summaries) {
            const status = summary.enabled
              ? "enabled"
              : summary.handoffTombstone
                ? `moved to ${summary.handoffTombstone.movedTo} at ${summary.handoffTombstone.movedAt}`
                : "disabled";
            const goal =
              summary.goal.trim().length > 0 ? `: ${summary.goal.trim().slice(0, 80)}` : "";
            yield* Console.log(
              `${summary.projectId} [${status}] ready=${summary.readyTaskCount} claimed=${summary.claimedTaskCount} blocked=${summary.blockedTaskCount} coordinator=${summary.coordinatorThreadId ?? "none"}${goal}`,
            );
          }
        }),
        flags.json,
      );
    }),
  ),
);

const exportCommand = Command.make("export", {
  ...hubLocationFlags,
  json: jsonFlag,
  targetSchemaVersion: targetSchemaVersionFlag,
  handoff: handoffFlag,
  projectId: Argument.String("projectId").pipe(
    Argument.withDescription("Source project ID to export from Project Hub."),
  ),
  outFile: Argument.String("outFile").pipe(
    Argument.withDescription("Destination path for the portable JSON bundle."),
  ),
}).pipe(
  Command.withDescription(
    "Export a Project Hub (config, memory, artifacts, board, timers, outbox, pending inbox) into a SHA-256 verified portable bundle (opens project-hub.sqlite read-only unless --handoff).",
  ),
  Command.withHandler(
    Effect.fn("cli.projectHub.export")(function* (flags) {
      yield* withOptionalQuietLogs(
        Effect.gen(function* () {
          const requestedTargetSchemaVersion = Option.getOrUndefined(flags.targetSchemaVersion);
          if (
            requestedTargetSchemaVersion !== undefined &&
            requestedTargetSchemaVersion !== 8 &&
            requestedTargetSchemaVersion !== 9 &&
            requestedTargetSchemaVersion !== 10 &&
            requestedTargetSchemaVersion !== 11 &&
            requestedTargetSchemaVersion !== 12 &&
            requestedTargetSchemaVersion !== 13
          ) {
            return yield* failCliUserError(
              "--target-schema-version must be 8, 9, 10, 11, 12, or 13.",
            );
          }
          const targetSchemaVersion: 8 | 9 | 10 | 11 | 12 | 13 | undefined =
            requestedTargetSchemaVersion;

          const { baseDir, stateDir, hubRootDir, hubDbPath } = yield* resolveHubPaths(flags);
          const fs = yield* FileSystem.FileSystem;
          const [, , TransferModule] = yield* loadTransferModules();
          yield* TransferModule.assertSafeHubRootHierarchy(baseDir, stateDir, hubRootDir, {
            projectId: flags.projectId,
          }).pipe(Effect.catch((error) => failCliUserError(error.message)));

          if (!(yield* fs.exists(hubDbPath))) {
            return yield* failCliUserError(`No Project Hub database found at ${hubDbPath}.`);
          }

          const handoffTo = flags.handoff.pipe(
            Option.map((value) => value.trim()),
            Option.filter((value) => value.length > 0),
          );
          if (Option.isSome(flags.handoff) && Option.isNone(handoffTo)) {
            return yield* failCliUserError(
              "--handoff needs the destination environment id or label.",
            );
          }
          const expandedOutFile = yield* expandHomePath(flags.outFile);
          const sourceEnvironmentId = Option.isNone(handoffTo)
            ? undefined
            : yield* readEnvironmentId(stateDir);
          const { ProjectHubTransferService, layer } = yield* makeTransferLayer(hubRootDir, {
            readonly: Option.isNone(handoffTo),
          });
          const exportBundle = Effect.gen(function* () {
            const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
            return yield* transfer.exportProjectHubBundleToFile(
              ProjectId.make(flags.projectId),
              expandedOutFile,
              {
                ...(targetSchemaVersion === undefined ? {} : { targetSchemaVersion }),
                ...(Option.isSome(handoffTo)
                  ? { handoffTo: handoffTo.value, sourceEnvironmentId }
                  : {}),
              },
            );
          }).pipe(
            Effect.provide(layer),
            Effect.catch((error) => failCliUserError(error.message)),
          );
          const result = Option.isNone(handoffTo)
            ? yield* exportBundle
            : yield* withHubServerStopped(stateDir, exportBundle);

          const { payload } = result.bundle;
          const outboxCount = payload.outboxMessages?.length ?? 0;
          const inboxCount = payload.inboxEvents?.length ?? 0;
          const dreamRunCount = payload.dreamRuns?.length ?? 0;

          if (flags.json) {
            yield* Console.log(
              encodePrettyJson({
                outFile: result.outFile,
                byteSize: result.byteSize,
                sourceProjectId: result.bundle.sourceProjectId,
                bundleSha256: result.bundle.bundleSha256,
                handoffTombstone: result.handoffTombstone,
                counts: {
                  memoryFiles: payload.memoryFiles.length,
                  memoryRevisions: payload.memoryRevisions.length,
                  artifacts: payload.artifacts.length,
                  artifactVersions: payload.artifactVersions.length,
                  channels: payload.channels.length,
                  tasks: payload.tasks.length,
                  taskDeps: payload.taskDeps.length,
                  posts: payload.posts.length,
                  timers: payload.timers.length,
                  outboxMessages: outboxCount,
                  inboxEvents: inboxCount,
                  dreamRuns: dreamRunCount,
                },
              }),
            );
            return;
          }

          yield* Console.log(
            [
              `Exported Project Hub '${result.bundle.sourceProjectId}' to ${result.outFile}`,
              `  Bundle SHA-256 (integrity): ${result.bundle.bundleSha256}`,
              `  Size: ${result.byteSize} bytes`,
              `  Contents: ${payload.memoryFiles.length} memory files (${payload.memoryRevisions.length} revisions), ${payload.artifacts.length} artifacts (${payload.artifactVersions.length} versions), ${payload.channels.length} channels, ${payload.tasks.length} tasks, ${payload.posts.length} posts, ${payload.timers.length} timers, ${outboxCount} outbox messages, ${inboxCount} queued inbox events`,
              ...(result.handoffTombstone === null
                ? []
                : [
                    `  Handoff: this Hub is now disabled here and marked as moved to '${result.handoffTombstone.movedTo}' (${result.handoffTombstone.movedAt}).`,
                  ]),
            ].join("\n"),
          );
        }),
        flags.json,
      );
    }),
  ),
);

const importCommand = Command.make("import", {
  ...hubLocationFlags,
  json: jsonFlag,
  overwrite: overwriteFlag,
  allowLossyDowngrade: allowLossyDowngradeFlag,
  preserveCoordinatorThread: preserveCoordinatorThreadFlag,
  confirmMovedTo: confirmMovedToFlag,
  allowDefaultBaseDir: allowDefaultBaseDirFlag,
  projectId: Argument.String("projectId").pipe(
    Argument.withDescription("Destination project ID on this environment."),
  ),
  inFile: Argument.String("inFile").pipe(
    Argument.withDescription("Path to the exported Project Hub bundle JSON file."),
  ),
}).pipe(
  Command.withDescription(
    "Verify and atomically import a Project Hub bundle into an offline destination Project Hub (requires --base-dir or --allow-default-base-dir).",
  ),
  Command.withHandler(
    Effect.fn("cli.projectHub.import")(function* (flags) {
      yield* withOptionalQuietLogs(
        Effect.gen(function* () {
          const { baseDir, stateDir, hubRootDir, hasExplicitBaseDirFlag } =
            yield* resolveHubPaths(flags);
          if (!hasExplicitBaseDirFlag && !flags.allowDefaultBaseDir) {
            return yield* failCliUserError(
              "Refusing to mutate the default T3 Code home without explicit confirmation. Pass --base-dir <dir> to target a specific T3 Code home, or pass --allow-default-base-dir to import into the default home (stop the destination server first).",
            );
          }

          // Validate bundle schema, envelope SHA-256, per-file checksums, and Hub root symlink
          // containment BEFORE touching any destination directory or opening SQLite.
          const expandedInFile = yield* expandHomePath(flags.inFile);
          const [, , TransferModule] = yield* loadTransferModules();
          const validated = yield* TransferModule.validateProjectHubBundleFile(expandedInFile).pipe(
            Effect.provide(NodeCrypto.layer),
            Effect.catch((error) => failCliUserError(error.message)),
          );
          yield* TransferModule.assertSafeHubRootHierarchy(baseDir, stateDir, hubRootDir, {
            projectId: flags.projectId,
          }).pipe(Effect.catch((error) => failCliUserError(error.message)));

          const currentEnvironmentId = yield* readEnvironmentId(stateDir);
          const { ProjectHubTransferService, layer } = yield* makeTransferLayer(hubRootDir, {
            readonly: false,
          });
          const summary = yield* Effect.gen(function* () {
            const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
            return yield* transfer.importProjectHubBundle(
              ProjectId.make(flags.projectId),
              validated.bundle,
              {
                overwrite: flags.overwrite,
                allowLossyDowngrade: flags.allowLossyDowngrade,
                preserveCoordinatorThreadId: flags.preserveCoordinatorThread,
                currentEnvironmentId,
                ...(Option.isSome(flags.confirmMovedTo)
                  ? { confirmMovedTo: flags.confirmMovedTo.value }
                  : {}),
              },
            );
          }).pipe(
            Effect.provide(layer),
            Effect.catch((error) => failCliUserError(error.message)),
          );

          if (flags.json) {
            yield* Console.log(encodePrettyJson(summary));
            return;
          }

          const lines = [
            `Imported Project Hub '${summary.sourceProjectId}' -> '${summary.targetProjectId}'`,
            `  Bundle SHA-256 (integrity): ${summary.bundleSha256}`,
            `  Coordinator thread: ${summary.coordinatorThreadId ?? "reset (create a fresh Coordinator thread on this host)"}`,
            `  Contents: ${summary.memoryFileCount} memory files (${summary.memoryRevisionCount} revisions), ${summary.artifactCount} artifacts (${summary.artifactVersionCount} versions), ${summary.channelCount} channels, ${summary.taskCount} tasks (${summary.resetClaimedTasks} claimed leases reset to ready), ${summary.postCount} posts, ${summary.timerCount} timers, ${summary.outboxMessageCount} outbox messages, ${summary.inboxEventCount} inbox events (${summary.resetProcessingInboxEvents} processing reset to pending)`,
          ];
          if (summary.handoffTombstone !== null) {
            lines.push(
              `  Handoff: this Hub moved to '${summary.handoffTombstone.movedTo}', so the import is disabled and keeps that tombstone (a handoff bundle imports enabled only on its destination, under its source project id). Re-run with --confirm-moved-to ${summary.handoffTombstone.movedTo} to import it enabled.`,
            );
          }
          if (summary.coordinatorLaunchError !== null) {
            lines.push(
              `  Coordinator launch warning (${summary.coordinatorLaunchStatus}): ${summary.coordinatorLaunchError}`,
            );
          }
          lines.push(
            "  Next: Start the destination T3 Code server, then open Project Hub (web/desktop, or mobile once T-201 merges) to create the host's Coordinator thread.",
          );
          yield* Console.log(lines.join("\n"));
        }),
        flags.json,
      );
    }),
  ),
);

export const projectHubCommand = Command.make("project-hub").pipe(
  Command.withDescription("Export, import, and inspect isolated Project Hub state."),
  Command.withSubcommands([listCommand, exportCommand, importCommand]),
);
