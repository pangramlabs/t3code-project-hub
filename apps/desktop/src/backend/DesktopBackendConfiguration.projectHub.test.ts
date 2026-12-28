import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import type { DesktopPersonalOverlay } from "../app/DesktopPersonalOverlay.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import * as DesktopWslServerTree from "../wsl/DesktopWslServerTree.ts";
import * as DesktopBackendConfiguration from "./DesktopBackendConfiguration.ts";
import * as DesktopServerExposure from "./DesktopServerExposure.ts";

const layerShellEnvironment = Layer.succeed(DesktopShellEnvironment.DesktopShellEnvironment, {
  installIntoProcess: Effect.succeed(true),
  awaitDiscovery: Effect.succeed(true),
  awaitUserShellDiscovery: Effect.succeed(true),
  discoveryFinished: Effect.succeed(true),
  updates: Stream.empty,
});

const layerBackendConfiguration = () =>
  DesktopBackendConfiguration.layer.pipe(
    Layer.provide(layerShellEnvironment),
    Layer.provide(DesktopState.layer),
  );

const layerServerExposure = Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
  getState: Effect.die("unexpected getState"),
  backendConfig: Effect.succeed({
    port: 4888,
    bindHost: "0.0.0.0",
    httpBaseUrl: new URL("http://127.0.0.1:4888"),
    tailscaleServeEnabled: true,
    tailscaleServePort: 8443,
  }),
  configureFromSettings: () => Effect.die("unexpected configureFromSettings"),
  setMode: () => Effect.die("unexpected setMode"),
  setTailscaleServeEnabled: () => Effect.die("unexpected setTailscaleServeEnabled"),
  getAdvertisedEndpoints: Effect.succeed([]),
} satisfies DesktopServerExposure.DesktopServerExposure["Service"]);

describe("DesktopBackendConfiguration (Project Hub)", () => {
  it.effect(
    "resolvePrimary overrides inherited colliding T3CODE_HOME and relative paths with the validated absolute coexistence baseDir in child env and bootstrap",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const sandbox = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-coexist-backend-boundary-",
        });
        const fakeHome = path.join(sandbox, "home");
        const otherCwd = path.join(sandbox, "other-cwd");
        const officialBase = path.join(fakeHome, ".t3");
        const expectedPersonalBase = path.join(fakeHome, ".t3-project-hub");
        yield* fileSystem.makeDirectory(path.join(officialBase, "userdata"), { recursive: true });
        yield* fileSystem.makeDirectory(otherCwd, { recursive: true });

        const overlay: DesktopPersonalOverlay = {
          mode: "coexist",
          productName: "T3 Project Hub",
          userDataDir: "t3code-project-hub",
          defaultBaseDir: "~/.t3-project-hub",
          urlScheme: "t3code-hub",
          disableAutoUpdate: true,
        };

        const resolvePrimaryFor = (input: {
          readonly t3Home: string | undefined;
          readonly cwd: string;
        }) =>
          Effect.gen(function* () {
            const environment = yield* DesktopEnvironment.DesktopEnvironment;
            const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
            const startConfig = yield* configuration.resolvePrimary;
            return { environment, startConfig };
          }).pipe(
            Effect.provide(
              layerBackendConfiguration().pipe(
                Layer.provideMerge(layerServerExposure),
                Layer.provideMerge(DesktopAppSettings.layerTest()),
                Layer.provideMerge(DesktopWslEnvironment.layerTest()),
                Layer.provideMerge(DesktopWslServerTree.layerTest()),
                Layer.provideMerge(
                  DesktopEnvironment.layer({
                    dirname: "/repo/apps/desktop/src",
                    homeDirectory: fakeHome,
                    cwd: input.cwd,
                    platform: "darwin",
                    processArch: "x64",
                    appVersion: "1.2.3",
                    appPath: "/repo",
                    isPackaged: true,
                    resourcesPath: "/missing/resources",
                    runningUnderArm64Translation: false,
                    personalOverlay: overlay,
                  }).pipe(
                    Layer.provide(
                      Layer.mergeAll(
                        NodeServices.layer,
                        NodeCrypto.layer,
                        DesktopConfig.layerTest({
                          T3CODE_HOME: input.t3Home,
                          T3CODE_PORT: "9999",
                          T3CODE_MODE: "desktop",
                          T3CODE_DESKTOP_LAN_HOST: "192.168.1.50",
                        }),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          );

        const spawnAndInspectChildBaseDir = (startConfig: {
          readonly cwd: string;
          readonly env: Record<string, string | undefined>;
          readonly extendEnv: boolean;
        }) =>
          Effect.gen(function* () {
            const child = yield* spawner.spawn(
              ChildProcess.make(
                process.execPath,
                [
                  "-e",
                  "const path = require('node:path'); process.stdout.write(JSON.stringify({ raw: process.env.T3CODE_HOME ?? null, resolved: process.env.T3CODE_HOME ? path.resolve(process.env.T3CODE_HOME) : null }));",
                ],
                {
                  cwd: startConfig.cwd,
                  env: startConfig.env,
                  extendEnv: startConfig.extendEnv,
                },
              ),
            );
            const [stdout, exitCode] = yield* Effect.all(
              [Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode],
              { concurrency: 2 },
            );
            assert.equal(exitCode, 0);
            return JSON.parse(stdout) as {
              readonly raw: string | null;
              readonly resolved: string | null;
            };
          });

        for (const collidingParentHome of [officialBase, "~/.t3"]) {
          yield* Effect.sync(() => {
            vi.stubEnv("T3CODE_HOME", collidingParentHome);
          }).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                const { environment, startConfig } = yield* resolvePrimaryFor({
                  t3Home: collidingParentHome,
                  cwd: otherCwd,
                });
                assert.equal(environment.baseDir, expectedPersonalBase);
                assert.equal(startConfig.bootstrap.t3Home, expectedPersonalBase);
                assert.equal(startConfig.env.T3CODE_HOME, expectedPersonalBase);
                assert.equal(startConfig.cwd, fakeHome);

                const observed = yield* spawnAndInspectChildBaseDir(startConfig);
                assert.equal(observed.raw, expectedPersonalBase);
                assert.equal(observed.resolved, expectedPersonalBase);
              }),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                vi.unstubAllEnvs();
              }),
            ),
          );
        }

        yield* Effect.sync(() => {
          vi.stubEnv("T3CODE_HOME", ".t3");
        }).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const { environment, startConfig } = yield* resolvePrimaryFor({
                t3Home: ".t3",
                cwd: otherCwd,
              });
              const expectedRelativeAbs = path.join(otherCwd, ".t3");
              assert.equal(environment.baseDir, expectedRelativeAbs);
              assert.equal(startConfig.bootstrap.t3Home, expectedRelativeAbs);
              assert.equal(startConfig.env.T3CODE_HOME, expectedRelativeAbs);
              assert.equal(startConfig.cwd, fakeHome);

              const observed = yield* spawnAndInspectChildBaseDir(startConfig);
              assert.equal(observed.raw, expectedRelativeAbs);
              assert.equal(observed.resolved, expectedRelativeAbs);
              assert.notEqual(observed.resolved, officialBase);
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              vi.unstubAllEnvs();
            }),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
