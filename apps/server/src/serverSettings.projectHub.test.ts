import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ServerSettingsModule from "./serverSettings.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";

// Clients from before HTTP sources decode only "cliproxy" and reject the whole settings payload.

const layerServerSettings = (policy?: ManagedPolicyDocument) =>
  ServerSettingsModule.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest(policy)),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3code-server-settings-test-",
        }),
      ),
    ),
  );

/** Paths of fields typed `SettingsSecretValue` that clients decode with the settings schema itself. */

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("server settings", (it) => {
  it.effect("moves modes saved in legacy switches to their own fields", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.writeFileString(
        config.settingsPath,
        `{ "compactIdleThreads": "off", "artifactLiveDataEnabled": true }`,
      );

      const settings = yield* service.getSettings;
      // Shipped clients decode the switch as a boolean and drop the config otherwise.
      assert.strictEqual(settings.compactIdleThreads, false);
      assert.equal(settings.idleCompaction, "off");
      assert.equal(settings.artifactLiveData, "on");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "tells clients it reads idle compaction and live data modes before any settings are saved",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const settings = yield* service.getSettings;
        assert.equal(settings.idleCompaction, "onReturn");
        assert.strictEqual(settings.compactIdleThreads, false);
        assert.equal(settings.artifactLiveData, "auto");
        assert.strictEqual(settings.artifactLiveDataEnabled, false);
      }).pipe(Effect.provide(layerServerSettings())),
  );

  // A backend behind a custom model may refuse the built-in default.

  it.effect(
    "readServerSettingsFromDisk uses defaults for a missing file and safe fallback for unreadable files",
    () =>
      Effect.gen(function* () {
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;

        // Missing file -> managed defaults (Automatic feedback).
        const missing = yield* ServerSettingsModule.readServerSettingsFromDisk;
        assert.equal(missing.agentFeedback.mode, "auto");

        // Non-missing read error (EISDIR when settingsPath is a directory) -> safe unreadable fallback.
        yield* fileSystem.makeDirectory(serverConfig.settingsPath, { recursive: true });
        const unreadable = yield* ServerSettingsModule.readServerSettingsFromDisk;
        assert.equal(unreadable.agentFeedback.mode, "off");
        assert.isFalse(unreadable.continueThreadsAfterServerUpdate);

        // Corrupt JSON -> safe unreadable fallback.
        yield* fileSystem.remove(serverConfig.settingsPath, { recursive: true });
        yield* fileSystem.writeFileString(serverConfig.settingsPath, "{not-valid-json");
        const corrupt = yield* ServerSettingsModule.readServerSettingsFromDisk;
        assert.equal(corrupt.agentFeedback.mode, "off");
        assert.isFalse(corrupt.continueThreadsAfterServerUpdate);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ManagedPolicy.layerTest(),
            Layer.fresh(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3code-read-settings-disk-test-",
              }),
            ),
          ),
        ),
      ),
  );
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "server settings under a managed policy",
  (it) => {
    it.effect.each([
      { label: "the legacy switch", lockedKey: "artifactLiveDataEnabled", value: false },
      { label: "the mode", lockedKey: "artifactLiveData", value: "off" },
    ])(
      "a live data lock on $label turns off both the mode and the switch",
      ({ lockedKey, value }) =>
        Effect.gen(function* () {
          const service = yield* ServerSettingsModule.ServerSettingsService;
          const config = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          yield* fs.writeFileString(
            config.settingsPath,
            JSON.stringify({ artifactLiveData: "on", artifactLiveDataEnabled: true }),
          );

          const settings = yield* service.getSettings;
          assert.equal(settings.artifactLiveData, "off");
          assert.isFalse(settings.artifactLiveDataEnabled);
          assert.sameMembers(
            [...(service.managedPolicy?.lockedSettings ?? [])],
            ["artifactLiveData", "artifactLiveDataEnabled"],
          );

          const modeRejected = yield* service
            .updateSettings({ artifactLiveData: "auto" })
            .pipe(Effect.flip);
          assert.equal(modeRejected.operation, "write-managed-setting");
          const switchRejected = yield* service
            .updateSettings({ artifactLiveDataEnabled: true })
            .pipe(Effect.flip);
          assert.equal(switchRejected.operation, "write-managed-setting");
        }).pipe(
          Effect.provide(
            layerServerSettings({
              schemaVersion: 1,
              organization: "Example Corp",
              settings: { [lockedKey]: { value, locked: true } },
            }),
          ),
        ),
    );
  },
);
