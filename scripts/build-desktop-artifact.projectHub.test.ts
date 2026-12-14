import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as FileSystem from "effect/FileSystem";
import * as Effect from "effect/Effect";

import { createBuildConfig, wantsMacPasskeySigning } from "./build-desktop-artifact.ts";

// Keeps pnpm from auto-installing TypeScript, a types-only peer, into the app.

it.layer(NodeServices.layer)("build-desktop-artifact", (it) => {
  it.effect("names the Electron window class in the Linux desktop entry", () =>
    Effect.gen(function* () {
      const linux = yield* createBuildConfig(
        "linux",
        "AppImage",
        "0.0.33",
        false,
        false,
        undefined,
        undefined,
      );

      assert.nestedPropertyVal(linux, "linux.desktop.entry.StartupWMClass", "com.t3tools.T3Code");

      const fs = yield* FileSystem.FileSystem;
      const linuxConfig = linux.linux as { readonly executableName: string };
      const debConfig = linux.deb as { readonly fpm: ReadonlyArray<string> };
      const metainfoMapping = debConfig.fpm.find((entry) => entry.includes(".metainfo.xml="));
      assert.isDefined(metainfoMapping);
      const metainfoSource = metainfoMapping!.split("=")[0]!;
      const metainfoXml = yield* fs.readFileString(metainfoSource);
      assert.include(
        metainfoXml,
        `<launchable type="desktop-id">${linuxConfig.executableName}.desktop</launchable>`,
      );
    }),
  );

  // pnpm writes "set this to true or false" placeholders into allowBuilds when a
  // tarball changes. pnpm ignores them, but the release build decode rejects them.

  // The fixture's t3code.exe is a text placeholder, not an executable. These
  // cases reach the native-load probe, so pin only that host-platform check to
  // Linux. Host-native paths and the real Windows tar/archive checks still run.

  it("signs personal overlay macOS builds without passkeys unless they bring a profile", () => {
    const personal = {
      T3CODE_DESKTOP_COEXIST: "0",
      T3CODE_DESKTOP_APP_ID: "com.example.projecthub",
      T3CODE_DESKTOP_PRODUCT_NAME: "Example Hub",
      T3CODE_DESKTOP_URL_SCHEME: "projecthub",
      T3CODE_DESKTOP_DISABLE_AUTO_UPDATE: "1",
    };

    assert.strictEqual(wantsMacPasskeySigning({}), true);
    assert.strictEqual(wantsMacPasskeySigning(personal), false);
    assert.strictEqual(
      wantsMacPasskeySigning({ ...personal, T3CODE_MACOS_PROVISIONING_PROFILE: "/tmp/p" }),
      true,
    );
  });
});
