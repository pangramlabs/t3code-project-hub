import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";

import { holdServerOwnershipLock } from "../serverOwnership.ts";
import { projectHubCommand, resolveHubPaths, withHubServerStopped } from "./projectHub.ts";

const fakeHome = "/fake-home";
const devUrl = new URL("http://localhost:5733");

const failureMessage = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "succeeded";

const resolveWith = (
  flags: { readonly baseDir?: string; readonly devUrl?: URL },
  env: Record<string, string> = {},
) =>
  resolveHubPaths({
    baseDir: Option.fromUndefinedOr(flags.baseDir),
    devUrl: Option.fromUndefinedOr(flags.devUrl),
  }).pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
    Effect.provideService(HostProcess.HomeDirectory, fakeHome),
    Effect.provide(NodeServices.layer),
  );

describe("project-hub state dir", () => {
  it.effect("defaults to <home>/.t3/userdata", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const paths = yield* resolveWith({});
      expect(paths.baseDir).toBe(join(fakeHome, ".t3"));
      expect(paths.stateDir).toBe(join(fakeHome, ".t3", "userdata"));
      expect(paths.hubDbPath).toBe(
        join(fakeHome, ".t3", "userdata", "project-hub", "project-hub.sqlite"),
      );
      expect(paths.hasExplicitBaseDirFlag).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("follows a dev server's state with --dev-url or VITE_DEV_SERVER_URL", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const devState = join(fakeHome, ".t3", "dev");
      expect((yield* resolveWith({ devUrl })).stateDir).toBe(devState);
      const fromEnv = yield* resolveWith({}, { VITE_DEV_SERVER_URL: devUrl.href });
      expect(fromEnv.stateDir).toBe(devState);
      expect(fromEnv.hubRootDir).toBe(join(devState, "project-hub"));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps userdata for an explicit home, as the server does", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const fromFlag = yield* resolveWith({ baseDir: "/worktree/.t3", devUrl });
      expect(fromFlag.stateDir).toBe(join("/worktree/.t3", "userdata"));
      expect(fromFlag.hasExplicitBaseDirFlag).toBe(true);

      const fromEnv = yield* resolveWith(
        {},
        { T3CODE_HOME: "/env-home", VITE_DEV_SERVER_URL: devUrl.href },
      );
      expect(fromEnv.stateDir).toBe(join("/env-home", "userdata"));
      expect(fromEnv.hasExplicitBaseDirFlag).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a blank --base-dir instead of falling back to T3CODE_HOME", () =>
    Effect.gen(function* () {
      const exit = yield* resolveWith({ baseDir: " ", devUrl }, { T3CODE_HOME: "/alternate" }).pipe(
        Effect.exit,
      );
      expect(failureMessage(exit)).toContain("--base-dir is blank");
    }),
  );

  it.effect("ignores an invalid ambient VITE_DEV_SERVER_URL when a flag already decides", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const env = { VITE_DEV_SERVER_URL: "unset" };
      expect((yield* resolveWith({ baseDir: "/worktree/.t3" }, env)).stateDir).toBe(
        join("/worktree/.t3", "userdata"),
      );
      expect((yield* resolveWith({ devUrl }, env)).stateDir).toBe(join(fakeHome, ".t3", "dev"));
      expect(Exit.isFailure(yield* resolveWith({}, env).pipe(Effect.exit))).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a dev URL beside an inherited T3CODE_HOME=~/.t3, leaving userdata alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { join } = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-cli-" });
      const t3Home = join(home, ".t3");
      const liveHub = join(t3Home, "userdata", "project-hub");
      const devHub = join(t3Home, "dev", "project-hub");
      yield* fs.makeDirectory(liveHub, { recursive: true });
      yield* fs.makeDirectory(devHub, { recursive: true });
      yield* fs.writeFileString(join(liveHub, "project-hub.sqlite"), "live");

      const exit = yield* Command.runWith(projectHubCommand, { version: "0.0.0" })([
        "import",
        "project-1",
        join(home, "bundle.json"),
        "--dev-url",
        devUrl.href,
        "--allow-default-base-dir",
        "--overwrite",
      ]).pipe(
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_HOME: t3Home } })),
        ),
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.exit,
      );

      expect(failureMessage(exit)).toContain("Unset T3CODE_HOME");
      expect(yield* fs.readDirectory(liveHub)).toEqual(["project-hub.sqlite"]);
      expect(yield* fs.readFileString(join(liveHub, "project-hub.sqlite"))).toBe("live");
      expect(yield* fs.readDirectory(devHub)).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
  it.effect("refuses a dev URL beside an inherited T3CODE_HOME that symlinks to ~/.t3", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { join } = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-cli-" });
      const t3Home = join(home, ".t3");
      yield* fs.makeDirectory(join(t3Home, "userdata"), { recursive: true });
      const alias = join(home, "t3-alias");
      yield* fs.symlink(t3Home, alias);

      const exit = yield* resolveHubPaths({
        baseDir: Option.none(),
        devUrl: Option.some(devUrl),
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_HOME: alias } })),
        ),
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.exit,
      );

      expect(failureMessage(exit)).toContain("Unset T3CODE_HOME");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("project-hub export --handoff", () => {
  it.effect("refuses while a server owns the state dir, and holds the lock while it runs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { join } = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-handoff-" });
      const runtimeState = join(stateDir, "server-runtime.json");
      let ran = false;
      const handoff = Effect.sync(() => {
        ran = true;
      });

      const refused = yield* Effect.scoped(
        holdServerOwnershipLock(runtimeState).pipe(
          Effect.andThen(Effect.exit(withHubServerStopped(stateDir, handoff))),
        ),
      );
      expect(failureMessage(refused)).toContain("Stop it, then retry --handoff");
      expect(ran).toBe(false);

      // While the handoff runs, a server starting against the same state dir is refused.
      const serverStart = yield* withHubServerStopped(
        stateDir,
        Effect.scoped(holdServerOwnershipLock(runtimeState)).pipe(Effect.exit),
      );
      expect(failureMessage(serverStart)).toContain("already owns");

      yield* withHubServerStopped(stateDir, handoff);
      expect(ran).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses while a pre-lock server's runtime record names a live process", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { join } = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-handoff-legacy-" });
      const record = (extra: Record<string, unknown>) =>
        fs.writeFileString(
          join(stateDir, "server-runtime.json"),
          JSON.stringify({
            version: 1,
            // The test runner's parent stands in for a live legacy server.
            pid: process.ppid,
            port: 3773,
            origin: "http://127.0.0.1:3773",
            startedAt: "2026-01-01T00:00:00.000Z",
            ...extra,
          }),
        );
      let ran = false;
      const handoff = Effect.sync(() => {
        ran = true;
      });

      yield* record({});
      const refused = yield* Effect.exit(withHubServerStopped(stateDir, handoff));
      expect(failureMessage(refused)).toContain(`Stop it, then retry --handoff`);
      expect(failureMessage(refused)).toContain(`pid ${process.ppid}`);
      expect(ran).toBe(false);

      // A lock-aware server would still hold the lock, so its leftover record is stale.
      yield* record({ ownerId: "owner-1" });
      yield* withHubServerStopped(stateDir, handoff);
      expect(ran).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
