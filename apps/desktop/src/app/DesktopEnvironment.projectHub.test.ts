import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const defaultInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.0.22",
  appPath: "/Applications/T3 Code.app/Contents/Resources/app.asar",
  isPackaged: false,
  resourcesPath: "/Applications/T3 Code.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) =>
  DesktopEnvironment.layer({
    ...defaultInput,
    ...overrides,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest(env)),
    ),
  );

const makeEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) => DesktopEnvironment.DesktopEnvironment.pipe(Effect.provide(layerEnvironment(overrides, env)));

describe("DesktopEnvironment (Project Hub)", () => {
  it.effect(
    "derives Windows appUserModelId from the packaged overlay appId or falls back to upstream default",
    () =>
      Effect.gen(function* () {
        const defaultProd = yield* makeEnvironment({ platform: "win32", isPackaged: true });
        assert.equal(defaultProd.appUserModelId, "com.t3tools.t3code");

        const defaultDev = yield* makeEnvironment(
          { platform: "win32", isPackaged: false },
          { VITE_DEV_SERVER_URL: "http://localhost:5173" },
        );
        assert.equal(defaultDev.appUserModelId, "com.t3tools.t3code.dev");

        const brandedProd = yield* makeEnvironment({
          platform: "win32",
          isPackaged: true,
          personalOverlay: {
            mode: "replace",
            appId: "com.bglick13.projecthub",
            productName: "B3 Project Hub",
          },
        });
        assert.equal(brandedProd.appUserModelId, "com.bglick13.projecthub");

        const brandedDev = yield* makeEnvironment(
          {
            platform: "win32",
            isPackaged: false,
            personalOverlay: {
              mode: "replace",
              appId: "com.bglick13.projecthub",
              productName: "B3 Project Hub",
            },
          },
          { VITE_DEV_SERVER_URL: "http://localhost:5173" },
        );
        assert.equal(brandedDev.appUserModelId, "com.bglick13.projecthub.dev");

        const overridden = yield* makeEnvironment(
          {
            platform: "win32",
            isPackaged: true,
            personalOverlay: {
              mode: "replace",
              appId: "com.bglick13.projecthub",
              productName: "B3 Project Hub",
            },
          },
          { T3CODE_DESKTOP_APP_USER_MODEL_ID: "com.custom.override" },
        );
        assert.equal(overridden.appUserModelId, "com.custom.override");
      }),
  );

  it.effect(
    "preserves personalOverlayError when baked coexistence metadata has blank or control-containing userDataDir",
    () =>
      Effect.gen(function* () {
        const blankOverlayEnv = yield* makeEnvironment({
          isPackaged: true,
          personalOverlay: { productName: "T3 Project Hub", userDataDir: "   " },
        });
        assert.isTrue(Option.isSome(blankOverlayEnv.personalOverlayError));
        assert.isTrue(Option.isNone(blankOverlayEnv.personalOverlayUserDataDir));

        const controlOverlayEnv = yield* makeEnvironment({
          isPackaged: true,
          personalOverlay: { userDataDir: "t3code\u0000hub" },
        });
        assert.isTrue(Option.isSome(controlOverlayEnv.personalOverlayError));

        const absentOverlayEnv = yield* makeEnvironment({ isPackaged: true });
        assert.isTrue(Option.isNone(absentOverlayEnv.personalOverlayError));

        const replacementEnv = yield* makeEnvironment({
          isPackaged: true,
          personalOverlay: { mode: "replace", disableAutoUpdate: true },
        });
        assert.isTrue(Option.isNone(replacementEnv.personalOverlayError));
        assert.isTrue(Option.isNone(replacementEnv.personalOverlayBaseDirError));
      }),
  );

  it.effect(
    "resolves relative coexistence T3CODE_HOME to an absolute path and guards against ~/.t3 collisions",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-env-relative-" });
        const fakeHome = path.join(sandbox, "home");
        const otherCwd = path.join(sandbox, "other-cwd");
        const officialBase = path.join(fakeHome, ".t3");
        const officialUserdata = path.join(officialBase, "userdata");
        yield* fs.makeDirectory(officialUserdata, { recursive: true });
        yield* fs.makeDirectory(otherCwd, { recursive: true });

        const overlay = {
          mode: "coexist" as const,
          productName: "T3 Project Hub",
          userDataDir: "t3code-project-hub",
          defaultBaseDir: "~/.t3-project-hub",
          urlScheme: "t3code-hub",
          disableAutoUpdate: true,
        };

        for (const relHome of [".t3", "./.t3"]) {
          const env = yield* makeEnvironment(
            { isPackaged: true, homeDirectory: fakeHome, cwd: otherCwd, personalOverlay: overlay },
            { T3CODE_HOME: relHome },
          );
          assert.isTrue(Option.isNone(env.personalOverlayBaseDirError));
          assert.equal(env.backendCwd, fakeHome);
          assert.isTrue(path.isAbsolute(env.baseDir));
          assert.equal(env.baseDir, path.join(otherCwd, ".t3"));
          assert.equal(env.stateDir, path.join(otherCwd, ".t3", "userdata"));
        }

        for (const relHome of [".t3", "./.t3"]) {
          const env = yield* makeEnvironment(
            { isPackaged: true, homeDirectory: fakeHome, cwd: fakeHome, personalOverlay: overlay },
            { T3CODE_HOME: relHome },
          );
          assert.isTrue(Option.isNone(env.personalOverlayBaseDirError));
          assert.equal(env.baseDir, path.join(fakeHome, ".t3-project-hub"));
          assert.equal(env.stateDir, path.join(fakeHome, ".t3-project-hub", "userdata"));
        }

        yield* fs.symlink(officialBase, path.join(fakeHome, ".t3-project-hub"));
        const symlinkedHomeEnv = yield* makeEnvironment({
          isPackaged: true,
          homeDirectory: fakeHome,
          personalOverlay: overlay,
        });
        assert.isTrue(Option.isSome(symlinkedHomeEnv.personalOverlayBaseDirError));
        if (Option.isSome(symlinkedHomeEnv.personalOverlayBaseDirError)) {
          assert.equal(
            symlinkedHomeEnv.personalOverlayBaseDirError.value.category,
            "OfficialStateDirCollision",
          );
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
