import * as Schema from "effect/Schema";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

class ClickHelperBuildError extends Schema.TaggedError<ClickHelperBuildError>()(
  "ClickHelperBuildError",
  { exitCode: Schema.Number },
) {}

export const buildRecordingClicks = Command.make(
  "recording-clicks",
  {
    platform: Flag.String("platform"),
    arch: Flag.String("arch"),
    output: Flag.String("output"),
  },
  Effect.fn("buildRecordingClicks")(function* ({ platform, arch, output }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const cwd = path.resolve(import.meta.dirname, "../native/recording-clicks");
    yield* fs.makeDirectory(output, { recursive: true });
    const binary = path.join(output, "t3-recording-clicks");
    const macArch =
      arch === "universal"
        ? ["-arch", "arm64", "-arch", "x86_64"]
        : ["-arch", arch === "arm64" ? "arm64" : "x86_64"];
    const options = { cwd, stderr: "inherit" } as const;
    const command =
      platform === "win"
        ? ChildProcess.make(
            "go",
            ["build", "-trimpath", "-ldflags=-s -w", "-o", binary + ".exe", "clicks_windows.go"],
            {
              ...options,
              extendEnv: true,
              env: {
                GOOS: "windows",
                GOARCH: arch === "x64" ? "amd64" : "arm64",
                CGO_ENABLED: "0",
              },
            },
          )
        : ChildProcess.make(
            "cc",
            [
              "-O2",
              "clicks.c",
              "-o",
              binary,
              ...(platform === "mac"
                ? [...macArch, "-framework", "ApplicationServices", "-framework", "IOKit"]
                : ["-pthread", "-lXtst", "-lX11"]),
            ],
            options,
          );
    const code = yield* spawner.exitCode(command);
    if (Number(code) !== 0) return yield* new ClickHelperBuildError({ exitCode: Number(code) });
  }),
);
if (import.meta.main)
  Command.run(buildRecordingClicks, { version: "1" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
