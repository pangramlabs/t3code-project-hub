// oxlint-disable effecttsgo/node-builtin-import -- tests Node child_process/net helpers directly
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Command from "effect/cli/Command";

import {
  isLiveNonZombiePid,
  isSafeRuntimeVersionSegment,
  parseLiveRuntimeVersion,
  sshHelperCommand,
} from "./sshHelper.ts";

const runtime = (fields: Record<string, unknown>) =>
  JSON.stringify({ version: 1, pid: 42, port: 3773, ...fields });

describe("runtime-version helper", () => {
  it("validates single-segment safe server versions and rejects traversal or invalid input", () => {
    assert.isTrue(isSafeRuntimeVersionSegment("0.1.10"));
    assert.isTrue(isSafeRuntimeVersionSegment("0.1.13-nightly.20261202.21"));
    assert.isTrue(isSafeRuntimeVersionSegment("0.1.10+build.1"));

    assert.isFalse(isSafeRuntimeVersionSegment(""));
    assert.isFalse(isSafeRuntimeVersionSegment("."));
    assert.isFalse(isSafeRuntimeVersionSegment(".."));
    assert.isFalse(isSafeRuntimeVersionSegment("../evil"));
    assert.isFalse(isSafeRuntimeVersionSegment("0.1.10/../evil"));
    assert.isFalse(isSafeRuntimeVersionSegment("0.1.10..1"));
    assert.isFalse(isSafeRuntimeVersionSegment("a/b"));
    assert.isFalse(isSafeRuntimeVersionSegment("a\\b"));
    assert.isFalse(isSafeRuntimeVersionSegment("0.1.10 evil"));
    assert.isFalse(isSafeRuntimeVersionSegment("0.1.10\n"));
    assert.isFalse(isSafeRuntimeVersionSegment("-0.1.10"));
    assert.isFalse(isSafeRuntimeVersionSegment(null));
  });

  it("parses live runtime versions and rejects dead PIDs or invalid versions", () => {
    const alive = (pid: number) => pid === 42;
    assert.equal(parseLiveRuntimeVersion(runtime({ serverVersion: "0.1.10" }), alive), "0.1.10");
    assert.equal(
      parseLiveRuntimeVersion(runtime({ serverVersion: "0.1.13-nightly.20261202.21" }), alive),
      "0.1.13-nightly.20261202.21",
    );
    assert.isNull(parseLiveRuntimeVersion(runtime({ pid: 99, serverVersion: "0.1.10" }), alive));
    assert.isNull(
      parseLiveRuntimeVersion(runtime({ pid: 0, serverVersion: "0.1.10" }), () => true),
    );
    assert.isNull(
      parseLiveRuntimeVersion(runtime({ pid: -1, serverVersion: "0.1.10" }), () => true),
    );
    assert.isNull(parseLiveRuntimeVersion(runtime({ serverVersion: "../evil" }), alive));
    assert.isNull(parseLiveRuntimeVersion(runtime({ serverVersion: "a/b" }), alive));
    assert.isNull(parseLiveRuntimeVersion(runtime({ serverVersion: ".." }), alive));
    assert.isNull(parseLiveRuntimeVersion(runtime({}), alive));
    assert.isNull(parseLiveRuntimeVersion("not json", alive));
  });

  it("detects zombies via /proc on Linux and via ps -o stat= fallback on non-Linux hosts", () => {
    const enoent = () => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    };
    const noopSignal = () => {};

    assert.isTrue(
      isLiveNonZombiePid(42, {
        signalZero: noopSignal,
        readProcStat: () => "42 (t3) S 1 42 42 0 -1 4194304",
      }),
    );
    assert.isFalse(
      isLiveNonZombiePid(42, {
        signalZero: noopSignal,
        readProcStat: () => "42 (t3) Z 1 42 42 0 -1 4194304",
      }),
    );
    assert.isFalse(
      isLiveNonZombiePid(42, {
        signalZero: noopSignal,
        readProcStat: () => "42 (t3) X 1 42 42 0 -1 4194304",
      }),
    );
    // Non-Linux (no /proc): ps reports zombie state.
    assert.isFalse(
      isLiveNonZombiePid(42, {
        signalZero: noopSignal,
        readProcStat: enoent,
        readPsStat: () => "Z+\n",
      }),
    );
    // Non-Linux (no /proc): ps reports live state.
    assert.isTrue(
      isLiveNonZombiePid(42, {
        signalZero: noopSignal,
        readProcStat: enoent,
        readPsStat: () => "Ss\n",
      }),
    );
    // Without /proc or ps, fall back to kill(pid, 0).
    assert.isTrue(
      isLiveNonZombiePid(42, {
        signalZero: noopSignal,
        readProcStat: enoent,
        readPsStat: () => null,
      }),
    );
    // Dead PID rejected before stat checks.
    assert.isFalse(
      isLiveNonZombiePid(42, {
        signalZero: () => {
          throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
        },
        readProcStat: () => "42 (t3) S 1 42 42 0 -1 4194304",
      }),
    );
  });

  const runRuntimeVersionCommand = (runtimeFile: string) =>
    Effect.gen(function* () {
      const previousExitCode = process.exitCode;
      process.exitCode = 0;
      let output = "";
      const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
        output += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      });
      try {
        yield* Command.runWith(sshHelperCommand, { version: "0.1.13" })([
          "runtime-version",
          runtimeFile,
        ]);
        const exitCode = Number(process.exitCode ?? 0);
        return { exitCode, stdout: output };
      } finally {
        writeSpy.mockRestore();
        process.exitCode = previousExitCode;
      }
    }).pipe(Effect.provide(NodeServices.layer));

  it.effect(
    "prints serverVersion for a live PID and exits 1 for dead, invalid, or missing files",
    () =>
      Effect.gen(function* () {
        const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-ssh-helper-test-"));
        try {
          const liveFile = NodePath.join(dir, "live.json");
          NodeFS.writeFileSync(
            liveFile,
            JSON.stringify({
              version: 1,
              pid: process.pid,
              port: 3773,
              origin: "http://127.0.0.1:3773",
              serverVersion: "0.1.10",
              serviceManaged: true,
            }),
          );
          const liveResult = yield* runRuntimeVersionCommand(liveFile);
          assert.deepEqual(liveResult, { exitCode: 0, stdout: "0.1.10" });

          const deadFile = NodePath.join(dir, "dead.json");
          NodeFS.writeFileSync(
            deadFile,
            JSON.stringify({
              version: 1,
              pid: 999_999_999,
              port: 3773,
              serverVersion: "0.1.10",
            }),
          );
          const deadResult = yield* runRuntimeVersionCommand(deadFile);
          assert.deepEqual(deadResult, { exitCode: 1, stdout: "" });

          for (const badVersion of ["../evil", "a/b", "..", ""]) {
            const badFile = NodePath.join(dir, "bad.json");
            NodeFS.writeFileSync(
              badFile,
              JSON.stringify({
                version: 1,
                pid: process.pid,
                port: 3773,
                serverVersion: badVersion,
              }),
            );
            const badResult = yield* runRuntimeVersionCommand(badFile);
            assert.deepEqual(badResult, { exitCode: 1, stdout: "" }, `version=${badVersion}`);
          }

          const missingResult = yield* runRuntimeVersionCommand(NodePath.join(dir, "missing.json"));
          assert.deepEqual(missingResult, { exitCode: 1, stdout: "" });
        } finally {
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }
      }),
  );
});
