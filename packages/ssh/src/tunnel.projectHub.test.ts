import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthAdministrativeClientScopes, AuthRelayConfigureScope } from "@t3tools/contracts/auth";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as SshTunnel from "./tunnel.ts";

describe("buildRemotePairingScript relay:configure support", () => {
  const VERSION = "0.1.16-nightly.20261222.51";

  const runPairingScript = (binaryScript: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
      const home = yield* fs.makeTempDirectoryScoped({
        directory: path.join(repoRoot, "packages/ssh"),
        prefix: ".ssh-pairing-hub-test-",
      });
      const versionDir = path.join(home, ".t3/runtime/versions", VERSION);
      yield* fs.makeDirectory(versionDir, { recursive: true });
      yield* fs.writeFileString(path.join(versionDir, ".install-complete"), `${VERSION}\n`);
      yield* fs.writeFileString(path.join(versionDir, "t3"), binaryScript);
      yield* fs.chmod(path.join(versionDir, "t3"), 0o755);

      const script = SshTunnel.buildRemotePairingScript("hub-pairing-key", {
        archiveVersion: VERSION,
      });
      const child = yield* spawner.spawn(
        ChildProcess.make("/bin/sh", ["-s"], {
          env: {
            PATH: "/usr/bin:/bin",
            HOME: home,
          },
          extendEnv: false,
          stdin: {
            stream: Stream.make(new TextEncoder().encode(script)),
            endOnDone: true,
          },
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          child.stderr.pipe(Stream.decodeText(), Stream.mkString),
          child.exitCode.pipe(Effect.map(Number)),
        ],
        { concurrency: "unbounded" },
      );
      const invocationsPath = path.join(home, "invocations");
      const invocations = (yield* fs.exists(invocationsPath))
        ? (yield* fs.readFileString(invocationsPath)).trim().split("\n")
        : [];
      return { stdout, stderr, exitCode, invocations, home };
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

  it.effect("requests AuthAdministrativeClientScopes including relay:configure", () =>
    Effect.gen(function* () {
      const result = yield* runPairingScript(`#!/bin/sh
set -eu
if [ "$1" = "__ssh-helper" ]; then
  exit 1
fi
printf '%s\\n' "$*" >> "$HOME/invocations"
printf '{"credential":"ADMIN-CRED"}\\n'
`);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout.trim()), { credential: "ADMIN-CRED" });
      assert.equal(result.invocations.length, 1);
      for (const scope of AuthAdministrativeClientScopes) {
        assert.include(result.invocations[0]!, `--scope ${scope}`);
      }
      assert.include(result.invocations[0]!, `--scope ${AuthRelayConfigureScope}`);
    }),
  );

  it.effect("falls back to default scopes when an older remote CLI rejects relay:configure", () =>
    Effect.gen(function* () {
      const result = yield* runPairingScript(`#!/bin/sh
set -eu
if [ "$1" = "__ssh-helper" ]; then
  exit 1
fi
printf '%s\\n' "$*" >> "$HOME/invocations"
case "$*" in
  *relay:configure*)
    printf 'Invalid value for flag --scope: relay:configure\\n' >&2
    exit 1
    ;;
esac
printf '{"credential":"LEGACY-CRED"}\\n'
`);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout.trim()), { credential: "LEGACY-CRED" });
      assert.deepEqual(result.invocations, [
        `auth pairing create --base-dir ${result.home}/.t3 ${SshTunnel.SSH_PAIRING_SCOPE_ARGS} --json`,
        `auth pairing create --base-dir ${result.home}/.t3 --json`,
      ]);
    }),
  );

  it.effect("does not fall back when the remote CLI reports ServerOwnsDatabaseError", () =>
    Effect.gen(function* () {
      const result = yield* runPairingScript(`#!/bin/sh
set -eu
if [ "$1" = "__ssh-helper" ]; then
  exit 1
fi
printf '%s\\n' "$*" >> "$HOME/invocations"
printf 'ServerOwnsDatabaseError: this CLI would change its database schema (relay:configure)\\n' >&2
exit 1
`);
      assert.notEqual(result.exitCode, 0);
      assert.include(result.stderr, "T3_PAIRING_DATABASE_OWNED=1");
      assert.equal(result.invocations.length, 1);
    }),
  );

  it.effect("does not silently fall back on Permission denied for relay:configure", () =>
    Effect.gen(function* () {
      const result = yield* runPairingScript(`#!/bin/sh
set -eu
if [ "$1" = "__ssh-helper" ]; then
  exit 1
fi
printf '%s\\n' "$*" >> "$HOME/invocations"
printf 'Permission denied for relay:configure\\n' >&2
exit 1
`);
      assert.notEqual(result.exitCode, 0);
      assert.include(result.stderr, "Permission denied for relay:configure");
      assert.equal(result.invocations.length, 1);
    }),
  );

  it.effect(
    "falls back to default scopes when an older remote CLI reports an unrecognized --scope flag",
    () =>
      Effect.gen(function* () {
        const result = yield* runPairingScript(`#!/bin/sh
set -eu
if [ "$1" = "__ssh-helper" ]; then
  exit 1
fi
printf '%s\\n' "$*" >> "$HOME/invocations"
case "$*" in
  *--scope*)
    printf 'Unrecognized flag: --scope in command auth pairing create\\n' >&2
    exit 1
    ;;
esac
printf '{"credential":"OLDER-CLI-CRED"}\\n'
`);
        assert.equal(result.exitCode, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout.trim()), { credential: "OLDER-CLI-CRED" });
        assert.equal(result.invocations.length, 2);
      }),
  );
});
