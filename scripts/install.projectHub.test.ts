// oxlint-disable effecttsgo/node-builtin-import -- Drives the real shell installer against a local GitHub fixture.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

/** The launcher install.sh, `t3 install`, and `t3 update` write; exec by absolute path. */
const launcherScript = (executable: string) =>
  `#!/bin/sh\nexec '${executable.replaceAll("'", "'\\''")}' "$@"\n`;

const FORK_NOTICE =
  "B3 Project Hub — an unofficial fork based on the T3 Code source code. Not affiliated with T3 Tools, Inc.";

const nightlies = Array.from({ length: 100 }, (_, index) => ({
  tag_name: `v1.2.4-nightly.20261020.${200 - index}`,
}));

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("installer home", () => {
  it("installs a relative home from a directory ending in a newline", async () => {
    const temporaryRoot = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-home-")),
    );
    const root = NodePath.join(temporaryRoot, "cwd\n");
    const homeName = "-custom home\\home\n";
    const home = NodePath.join(root, homeName);
    const version = "1.2.3";
    const target = NodePath.join(home, "runtime/versions", version);
    const launcher = NodePath.join(root, "bin/t3");
    try {
      await NodeFSP.mkdir(target, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(target, ".install-complete"), `${version}\n`);
      await NodeFSP.writeFile(NodePath.join(target, "t3"), "#!/bin/sh\necho 't3 v1.2.3'\n", {
        mode: 0o755,
      });
      const install = () =>
        NodeChildProcess.spawnSync("sh", [NodePath.resolve(import.meta.dirname, "install.sh")], {
          cwd: root,
          env: {
            ...process.env,
            HOME: root,
            T3CODE_HOME: homeName,
            T3CODE_VERSION: version,
            T3CODE_INSTALL_BIN_DIR: NodePath.dirname(launcher),
            T3CODE_RELEASE_BASE_URL: "http://127.0.0.1:1",
          },
          encoding: "utf8",
        });
      // The second run replaces the launcher the first wrote, newlines in its path and all.
      const first = install();
      expect(first.status, first.stdout + first.stderr).toBe(0);
      expect(first.stderr).toContain(FORK_NOTICE);
      // T3 Code is named only in the fork notice.
      expect(first.stderr.replace(FORK_NOTICE, "")).not.toContain("T3 Code");
      expect(first.stderr).not.toContain("Replacing the existing t3");
      const { status, stdout, stderr } = install();
      expect(status, stdout + stderr).toBe(0);
      expect(stderr).toContain(
        `Replacing the existing t3 at ${launcher} with B3 Project Hub's t3 CLI.`,
      );
      expect(stderr).toContain(`Installed B3 Project Hub ${version}`);
      expect(await NodeFSP.readFile(launcher, "utf8")).toBe(
        launcherScript(NodePath.join(target, "t3")),
      );
      expect(
        NodeChildProcess.execFileSync(launcher, ["--version"], {
          cwd: NodeOS.tmpdir(),
          encoding: "utf8",
        }).trim(),
      ).toBe("t3 v1.2.3");
    } finally {
      await NodeFSP.rm(temporaryRoot, { recursive: true, force: true });
    }
  });
});

const RELEASE_REPO = "pangramlabs/t3code-project-hub";

// regression: #22490
describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("installer channel lookup", () => {
  it.each([
    // regression: #32897
    ["stable", "0.1.13-hub.1", 1],
    ["stable", "0.1.13-hub.12", 0],
    ["stable", "1.2.3", 0],
    ["nightly", "0.1.13-nightly.20261130.13", 0],
    ["preview", "1.2.4-preview.20261019.50", 0],
  ])("finds %s %s behind nightlies and %i HTTP 504s", async (channel, version, failures) => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-index-"));
    const target = NodePath.join(root, "home/runtime/versions", version);
    const server = NodeHttp.createServer((request, response) => {
      if (failures-- > 0) return response.writeHead(504).end();
      const url = new URL(request.url ?? "/", "http://fixture");
      const page1 =
        channel === "nightly"
          ? [{ tag_name: "v0.1.13-hub.12" }, { tag_name: `v${version}` }]
          : nightlies;
      const body =
        url.pathname === `/${RELEASE_REPO}/releases/latest` &&
        request.headers.accept === "application/json"
          ? { tag_name: `v${version}` }
          : url.pathname === `/repos/${RELEASE_REPO}/releases`
            ? { "1": page1, "2": [{ tag_name: `v${version}` }, { tag_name: "v1.2.3" }] }[
                url.searchParams.get("page") ?? ""
              ]
            : undefined;
      if (body === undefined) response.statusCode = 404;
      // The API pretty-prints and the installer reads it line by line.
      response.end(JSON.stringify(body ?? [], null, 2));
    });
    try {
      // An existing completed install isolates release resolution from archive downloads.
      await NodeFSP.mkdir(target, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(target, ".install-complete"), `${version}\n`);
      await NodeFSP.writeFile(NodePath.join(target, "t3"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
      const origin = `http://127.0.0.1:${address.port}`;
      const source = await NodeFSP.readFile(
        NodePath.resolve(import.meta.dirname, "install.sh"),
        "utf8",
      );
      const installer = NodePath.join(root, "install.sh");
      await NodeFSP.writeFile(installer, source.replace(/https:\/\/(api\.)?github\.com/g, origin));
      const { code, output } = await new Promise<{ code: number | null; output: string }>(
        (resolve, reject) => {
          const child = NodeChildProcess.spawn("sh", [installer], {
            env: {
              ...process.env,
              T3CODE_VERSION: "",
              T3CODE_CHANNEL: channel,
              T3CODE_HOME: NodePath.join(root, "home"),
              T3CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
              // A wrong version must fail here instead of downloading a real release.
              T3CODE_RELEASE_BASE_URL: origin,
            },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let output = "";
          child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, output }));
        },
      );
      expect(code, output).toBe(0);
      expect(output).toContain(`Installed B3 Project Hub ${version}`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects malformed stable tags from releases/latest", async () => {
    const invalidTags = [
      "v0.1.13-hub.0",
      "v0.1.13-hub.01",
      "v0.1.13-hub.",
      "v0.1.13-hub",
      "v0.1.13-hub.abc",
      "v0.1.13-hub.1.2",
      "v0.1.13-nightly.20261130.13",
      "v0.1.13-preview.20261130.1",
      "0.1.13-hub.1",
    ];
    let currentTag = "";
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-bad-tag-"));
    const server = NodeHttp.createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://fixture");
      if (
        url.pathname === `/${RELEASE_REPO}/releases/latest` &&
        request.headers.accept === "application/json"
      ) {
        return response.end(JSON.stringify({ tag_name: currentTag }, null, 2));
      }
      response.writeHead(404).end();
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
      const origin = `http://127.0.0.1:${address.port}`;
      const source = await NodeFSP.readFile(
        NodePath.resolve(import.meta.dirname, "install.sh"),
        "utf8",
      );
      const installer = NodePath.join(root, "install.sh");
      await NodeFSP.writeFile(installer, source.replace(/https:\/\/(api\.)?github\.com/g, origin));
      for (const tag of invalidTags) {
        currentTag = tag;
        const { code, output } = await new Promise<{ code: number | null; output: string }>(
          (resolve, reject) => {
            const child = NodeChildProcess.spawn("sh", [installer], {
              env: {
                ...process.env,
                T3CODE_VERSION: "",
                T3CODE_CHANNEL: "stable",
                T3CODE_HOME: NodePath.join(root, "home"),
                T3CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
                T3CODE_RELEASE_BASE_URL: origin,
              },
              stdio: ["ignore", "pipe", "pipe"],
            });
            let output = "";
            child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
            child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
            child.on("error", reject);
            child.on("close", (code) => resolve({ code, output }));
          },
        );
        expect(code, `${tag}: ${output}`).not.toBe(0);
        expect(output, tag).toContain("could not find a stable release");
        expect(output, tag).toContain("T3CODE_CHANNEL=nightly");
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("defaults to the nightly channel and explains a missing stable release", async () => {
    const version = "0.1.13-nightly.20261206.26";
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-default-"));
    const target = NodePath.join(root, "home/runtime/versions", version);
    const server = NodeHttp.createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://fixture");
      if (url.pathname === `/repos/${RELEASE_REPO}/releases`) {
        const page = url.searchParams.get("page") === "1" ? [{ tag_name: `v${version}` }] : [];
        return response.end(JSON.stringify(page, null, 2));
      }
      // With no stable release, github.com redirects releases/latest to the releases index JSON without a matching stable tag.
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ releases: [] }));
    });
    try {
      await NodeFSP.mkdir(target, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(target, ".install-complete"), `${version}\n`);
      await NodeFSP.writeFile(NodePath.join(target, "t3"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
      const origin = `http://127.0.0.1:${address.port}`;
      const source = await NodeFSP.readFile(
        NodePath.resolve(import.meta.dirname, "install.sh"),
        "utf8",
      );
      const installer = NodePath.join(root, "install.sh");
      await NodeFSP.writeFile(installer, source.replace(/https:\/\/(api\.)?github\.com/g, origin));
      const run = (channel: string | undefined) =>
        new Promise<{ code: number | null; output: string }>((resolve, reject) => {
          const child = NodeChildProcess.spawn("sh", [installer], {
            env: {
              ...process.env,
              T3CODE_VERSION: "",
              T3CODE_CHANNEL: channel,
              T3CODE_HOME: NodePath.join(root, "home"),
              T3CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
              T3CODE_RELEASE_BASE_URL: origin,
            },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let output = "";
          child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, output }));
        });

      const unset = await run(undefined);
      expect(unset.code, unset.output).toBe(0);
      expect(unset.output).toContain(FORK_NOTICE);
      expect(unset.output).toContain(`Installed B3 Project Hub ${version}`);

      const stable = await run("stable");
      expect(stable.code, stable.output).not.toBe(0);
      expect(stable.output).toContain("could not find a stable release");
      expect(stable.output).toContain("T3CODE_CHANNEL=nightly");

      const badVersion = await new Promise<{ code: number | null; output: string }>(
        (resolve, reject) => {
          const child = NodeChildProcess.spawn("sh", [installer], {
            env: {
              ...process.env,
              T3CODE_VERSION: "oops",
              T3CODE_HOME: NodePath.join(root, "home"),
              T3CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
            },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let output = "";
          child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, output }));
        },
      );
      expect(badVersion.code, badVersion.output).not.toBe(0);
      expect(badVersion.output).toContain(FORK_NOTICE);
      expect(badVersion.output).toContain("invalid T3CODE_VERSION");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

// regression: #35834
describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "installer archive download",
  () => {
    it("defaults archive downloads to pangramlabs/t3code-project-hub and honors T3CODE_VERSION / T3CODE_RELEASE_BASE_URL overrides", async () => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-override-"));
      const arch = HostProcess.Architecture.defaultValue() === "arm64" ? "arm64" : "x64";
      const version = "0.1.13-hub.1";
      const stem = `t3-${version}-linux-${arch}`;
      const archiveName = `${stem}.tar.gz`;
      const requestedUrls: string[] = [];
      const server = NodeHttp.createServer();
      try {
        await NodeFSP.mkdir(NodePath.join(root, stem));
        await NodeFSP.writeFile(
          NodePath.join(root, stem, "t3"),
          `#!/bin/sh\necho 't3 v${version}'\n`,
          { mode: 0o755 },
        );
        const archivePath = NodePath.join(root, archiveName);
        NodeChildProcess.execFileSync("tar", ["-czf", archivePath, "-C", root, stem]);
        const archive = await NodeFSP.readFile(archivePath);
        const digest = NodeCrypto.createHash("sha256").update(archive).digest("hex");
        server.on("request", (request, response) => {
          requestedUrls.push(request.url ?? "");
          if (request.url === `/${RELEASE_REPO}/releases/latest`) {
            response.setHeader("content-type", "application/json");
            return response.end(JSON.stringify({ tag_name: `v${version}` }));
          }
          if (request.url?.endsWith(`/v${version}/SHA256SUMS`)) {
            return response.end(`${digest}  ${archiveName}\n`);
          }
          if (request.url?.endsWith(`/v${version}/${archiveName}`)) {
            return response.end(archive);
          }
          response.writeHead(404).end();
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
        const origin = `http://127.0.0.1:${address.port}`;
        const source = await NodeFSP.readFile(
          NodePath.resolve(import.meta.dirname, "install.sh"),
          "utf8",
        );
        const installer = NodePath.join(root, "install.sh");
        await NodeFSP.writeFile(
          installer,
          source.replace(/https:\/\/(api\.)?github\.com/g, origin),
        );

        const runInstaller = (env: NodeJS.ProcessEnv) =>
          new Promise<{ code: number | null; output: string }>((resolve, reject) => {
            const child = NodeChildProcess.spawn("sh", [installer], {
              env: { ...process.env, ...env },
              stdio: ["ignore", "pipe", "pipe"],
            });
            let output = "";
            child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
            child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
            child.on("error", reject);
            child.on("close", (code) => resolve({ code, output }));
          });

        // Default release base URL (T3CODE_RELEASE_BASE_URL unset) points at the fork repo.
        const defaultRun = await runInstaller({
          T3CODE_CHANNEL: "",
          T3CODE_VERSION: version,
          T3CODE_RELEASE_BASE_URL: "",
          T3CODE_HOME: NodePath.join(root, "home-default"),
          T3CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin-default"),
        });
        expect(defaultRun.code, defaultRun.output).toBe(0);
        expect(requestedUrls).toEqual([
          `/${RELEASE_REPO}/releases/download/v${version}/SHA256SUMS`,
          `/${RELEASE_REPO}/releases/download/v${version}/${archiveName}`,
        ]);

        // Mirror override (including trailing slash) + v-prefixed T3CODE_VERSION.
        requestedUrls.length = 0;
        const mirrorRun = await runInstaller({
          T3CODE_CHANNEL: "nightly",
          T3CODE_VERSION: `v${version}`,
          T3CODE_RELEASE_BASE_URL: `${origin}/mirror/`,
          T3CODE_HOME: NodePath.join(root, "home-mirror"),
          T3CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin-mirror"),
        });
        expect(mirrorRun.code, mirrorRun.output).toBe(0);
        expect(requestedUrls).toEqual([
          `/mirror/v${version}/SHA256SUMS`,
          `/mirror/v${version}/${archiveName}`,
        ]);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    });

    it("rejects malformed or path-traversal T3CODE_VERSION before touching network or filesystem", async () => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-bad-ver-"));
      let requestCount = 0;
      const server = NodeHttp.createServer((_request, response) => {
        requestCount += 1;
        response.writeHead(500).end();
      });
      const invalidVersions = [
        "../evil",
        "0.1.13/../../x",
        "0.1.13\\..\\evil",
        "0.1.13?foo=1",
        "0.1.13#frag",
        "0.1.13-hub.0",
        "0.1.13-hub.01",
        "v0.1.13-hub.",
        "0.1.13-",
        "0.1.13\n../evil",
        " 0.1.13",
        "0.1.13 ",
        "V0.1.13",
        "0.1.13-HUB.1",
        "foo",
      ];
      try {
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
        const origin = `http://127.0.0.1:${address.port}`;
        const home = NodePath.join(root, "home");
        const binDir = NodePath.join(root, "bin");
        for (const badVersion of invalidVersions) {
          const { code, output } = await new Promise<{ code: number | null; output: string }>(
            (resolve, reject) => {
              const child = NodeChildProcess.spawn(
                "sh",
                [NodePath.resolve(import.meta.dirname, "install.sh")],
                {
                  env: {
                    ...process.env,
                    T3CODE_CHANNEL: "",
                    T3CODE_VERSION: badVersion,
                    T3CODE_HOME: home,
                    T3CODE_INSTALL_BIN_DIR: binDir,
                    T3CODE_RELEASE_BASE_URL: origin,
                  },
                  stdio: ["ignore", "pipe", "pipe"],
                },
              );
              let output = "";
              child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
              child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
              child.on("error", reject);
              child.on("close", (code) => resolve({ code, output }));
            },
          );
          expect(code, `${JSON.stringify(badVersion)}: ${output}`).not.toBe(0);
          expect(output, JSON.stringify(badVersion)).toContain("invalid T3CODE_VERSION");
        }
        expect(requestCount).toBe(0);
        await expect(NodeFSP.access(home)).rejects.toThrow();
        await expect(NodeFSP.access(binDir)).rejects.toThrow();
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    });

    it("installs darwin-arm64 from Hub releases and mirrors while rejecting Intel Macs", async () => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-darwin-"));
      const version = "0.1.13-hub.1";
      const stem = `t3-${version}-darwin-arm64`;
      const archiveName = `${stem}.tar.gz`;
      const requestedUrls: string[] = [];
      const server = NodeHttp.createServer();
      try {
        const fakeBin = NodePath.join(root, "fake-bin");
        await NodeFSP.mkdir(fakeBin);
        await NodeFSP.writeFile(
          NodePath.join(fakeBin, "uname"),
          '#!/bin/sh\ncase "${1:-}" in\n  -s) echo Darwin ;;\n  -m) echo arm64 ;;\n  *) echo Darwin ;;\nesac\n',
          { mode: 0o755 },
        );
        await NodeFSP.mkdir(NodePath.join(root, stem));
        await NodeFSP.writeFile(
          NodePath.join(root, stem, "t3"),
          `#!/bin/sh\necho 't3 v${version}'\n`,
          { mode: 0o755 },
        );
        const archivePath = NodePath.join(root, archiveName);
        NodeChildProcess.execFileSync("tar", ["-czf", archivePath, "-C", root, stem]);
        const archive = await NodeFSP.readFile(archivePath);
        const digest = NodeCrypto.createHash("sha256").update(archive).digest("hex");
        server.on("request", (request, response) => {
          requestedUrls.push(request.url ?? "");
          if (request.url === `/${RELEASE_REPO}/releases/latest`) {
            response.setHeader("content-type", "application/json");
            return response.end(JSON.stringify({ tag_name: `v${version}` }));
          }
          if (request.url?.endsWith(`/v${version}/SHA256SUMS`)) {
            return response.end(`${digest}  ${archiveName}\n`);
          }
          if (request.url?.endsWith(`/v${version}/${archiveName}`)) {
            return response.end(archive);
          }
          response.writeHead(404).end();
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
        const origin = `http://127.0.0.1:${address.port}`;
        const source = await NodeFSP.readFile(
          NodePath.resolve(import.meta.dirname, "install.sh"),
          "utf8",
        );
        const installer = NodePath.join(root, "install.sh");
        await NodeFSP.writeFile(
          installer,
          source.replace(/https:\/\/(api\.)?github\.com/g, origin),
        );

        const runDarwin = (env: NodeJS.ProcessEnv) =>
          new Promise<{ code: number | null; output: string }>((resolve, reject) => {
            const child = NodeChildProcess.spawn("sh", [installer], {
              env: {
                ...process.env,
                PATH: `${fakeBin}:${process.env.PATH}`,
                ...env,
              },
              stdio: ["ignore", "pipe", "pipe"],
            });
            let output = "";
            child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
            child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
            child.on("error", reject);
            child.on("close", (code) => resolve({ code, output }));
          });

        // Default release base URL (T3CODE_RELEASE_BASE_URL & T3CODE_VERSION unset) with
        // T3CODE_CHANNEL=stable discovers the latest Hub stable release and verifies checksums
        // via macOS's `shasum` fallback (with `sha256sum` absent from PATH).
        const macShasumBin = NodePath.join(root, "fake-bin-mac-shasum");
        await NodeFSP.mkdir(macShasumBin);
        await NodeFSP.copyFile(
          NodePath.join(fakeBin, "uname"),
          NodePath.join(macShasumBin, "uname"),
        );
        await NodeFSP.chmod(NodePath.join(macShasumBin, "uname"), 0o755);
        for (const tool of [
          "sh",
          "tar",
          "curl",
          "wget",
          "mktemp",
          "sed",
          "head",
          "tr",
          "wc",
          "cat",
          "rm",
          "mv",
          "mkdir",
          "chmod",
          "ln",
          "dirname",
          "basename",
          "env",
          "pwd",
          "grep",
          "cut",
          "awk",
          "printf",
          "sleep",
          "gzip",
        ]) {
          for (const dir of (process.env.PATH ?? "").split(":")) {
            const candidate = NodePath.join(dir, tool);
            try {
              await NodeFSP.access(candidate);
              await NodeFSP.symlink(candidate, NodePath.join(macShasumBin, tool));
              break;
            } catch {
              // continue searching PATH
            }
          }
        }
        await NodeFSP.writeFile(
          NodePath.join(macShasumBin, "shasum"),
          `#!/bin/sh\nexec "${process.execPath}" -e 'const c=require("node:crypto"),fs=require("node:fs");process.stdout.write(c.createHash("sha256").update(fs.readFileSync(0)).digest("hex")+"  -\\n")'\n`,
          { mode: 0o755 },
        );

        const defaultHome = NodePath.join(root, "home-default");
        const defaultRun = await runDarwin({
          PATH: macShasumBin,
          T3CODE_CHANNEL: "stable",
          T3CODE_VERSION: "",
          T3CODE_RELEASE_BASE_URL: "",
          T3CODE_HOME: defaultHome,
          T3CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin-default"),
        });
        expect(defaultRun.code, defaultRun.output).toBe(0);
        expect(defaultRun.output).toContain(`Installed B3 Project Hub ${version}`);
        expect(requestedUrls).toEqual([
          `/${RELEASE_REPO}/releases/latest`,
          `/${RELEASE_REPO}/releases/download/v${version}/SHA256SUMS`,
          `/${RELEASE_REPO}/releases/download/v${version}/${archiveName}`,
        ]);

        // Intel Macs still fail fast before any network or filesystem work.
        requestedUrls.length = 0;
        const intelFakeBin = NodePath.join(root, "fake-bin-intel");
        await NodeFSP.mkdir(intelFakeBin, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(intelFakeBin, "uname"),
          '#!/bin/sh\nif [ "$1" = "-s" ]; then echo Darwin; else echo x86_64; fi\n',
          { mode: 0o755 },
        );
        const intelHome = NodePath.join(root, "home-intel");
        const intelRun = await runDarwin({
          PATH: `${intelFakeBin}:${process.env.PATH}`,
          T3CODE_CHANNEL: "",
          T3CODE_VERSION: version,
          T3CODE_RELEASE_BASE_URL: "",
          T3CODE_HOME: intelHome,
          T3CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin-intel"),
        });
        expect(intelRun.code, intelRun.output).not.toBe(0);
        expect(intelRun.output).toContain("no t3 CLI for Intel Macs");
        expect(intelRun.output).toContain("Apple Silicon (arm64) only");
        expect(intelRun.output).toContain("https://b3hub.dev/start");
        expect(intelRun.output).not.toContain("/releases");
        expect(requestedUrls).toEqual([]);
        await expect(NodeFSP.access(intelHome)).rejects.toThrow();

        const mirrorRun = await runDarwin({
          T3CODE_CHANNEL: "",
          T3CODE_VERSION: version,
          T3CODE_RELEASE_BASE_URL: `${origin}/mirror`,
          T3CODE_HOME: NodePath.join(root, "home-mirror"),
          T3CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin-mirror"),
        });
        expect(mirrorRun.code, mirrorRun.output).toBe(0);
        expect(requestedUrls).toEqual([
          `/mirror/v${version}/SHA256SUMS`,
          `/mirror/v${version}/${archiveName}`,
        ]);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    });
  },
);

describe("install.ps1 release defaults parity", () => {
  it("defaults to pangramlabs/t3code-project-hub and matches stable -hub.N and nightly tag patterns", async () => {
    const source = await NodeFSP.readFile(
      NodePath.resolve(import.meta.dirname, "install.ps1"),
      "utf8",
    );
    expect(source).toContain(`$repo = "${RELEASE_REPO}"`);
    const stablePattern = /"stable"\s*\{\s*'([^']+)'\s*\}/.exec(source)?.[1];
    const nightlyPattern = /"nightly"\s*\{\s*'([^']+)'\s*\}/.exec(source)?.[1];
    const previewPattern = /"preview"\s*\{\s*'([^']+)'\s*\}/.exec(source)?.[1];
    expect(stablePattern).toBeDefined();
    expect(nightlyPattern).toBeDefined();
    expect(previewPattern).toBeDefined();

    const stableRegex = new RegExp(stablePattern!);
    const nightlyRegex = new RegExp(nightlyPattern!);
    const previewRegex = new RegExp(previewPattern!);

    for (const valid of ["v0.1.13-hub.1", "v0.1.13-hub.12", "v1.2.3"]) {
      expect(stableRegex.test(valid), valid).toBe(true);
    }
    for (const invalid of [
      "v0.1.13-hub.0",
      "v0.1.13-hub.01",
      "v0.1.13-hub.",
      "v0.1.13-hub",
      "v0.1.13-hub.abc",
      "v0.1.13-hub.1.2",
      "v0.1.13-nightly.20261130.13",
      "v0.1.13-preview.20261130.1",
      "0.1.13-hub.1",
      "V0.1.13-HUB.1",
    ]) {
      expect(stableRegex.test(invalid), invalid).toBe(false);
    }
    expect(nightlyRegex.test("v0.1.13-nightly.20261130.13")).toBe(true);
    expect(nightlyRegex.test("v0.1.13-hub.1")).toBe(false);
    expect(previewRegex.test("v1.2.4-preview.20261019.50")).toBe(true);
    expect(source).toContain("-cmatch $tagPattern");
  });

  it("fails early on Windows without T3CODE_RELEASE_BASE_URL and strictly validates T3CODE_VERSION before network/FS paths", async () => {
    const source = await NodeFSP.readFile(
      NodePath.resolve(import.meta.dirname, "install.ps1"),
      "utf8",
    );
    const guardMatch = /if \(-not \$env:T3CODE_RELEASE_BASE_URL\)\s*\{\s*Fail "([^"]+)"\s*\}/.exec(
      source,
    );
    expect(guardMatch).not.toBeNull();
    expect(guardMatch![1]).toContain(
      "Linux x64/arm64 and macOS Apple Silicon (darwin-arm64) CLI archives only",
    );
    expect(guardMatch![1]).toContain("https://app.b3hub.dev");
    expect(guardMatch![1]).toContain("T3CODE_RELEASE_BASE_URL");

    const versionPattern = /\$versionPattern\s*=\s*'([^']+)'/.exec(source)?.[1];
    expect(versionPattern).toBeDefined();
    expect(versionPattern!.startsWith("\\A")).toBe(true);
    expect(versionPattern!.endsWith("\\z")).toBe(true);
    expect(source).toContain("-cmatch $versionPattern");

    // Version validation runs before any home/bin path resolution or network work; the platform guard runs before network work.
    const guardIdx = guardMatch!.index;
    const validationIdx = source.indexOf("-cmatch $versionPattern");
    const homeResolutionIdx = source.indexOf("$t3Home =");
    const firstNetworkIdx = source.indexOf("Invoke-RestMethod");
    const targetDirIdx = source.indexOf("$targetDir = Join-Path");
    expect(validationIdx).toBeGreaterThan(-1);
    expect(homeResolutionIdx).toBeGreaterThan(validationIdx);
    expect(guardIdx).toBeGreaterThan(validationIdx);
    expect(firstNetworkIdx).toBeGreaterThan(guardIdx);
    expect(targetDirIdx).toBeGreaterThan(guardIdx);

    const jsVersionRegex = new RegExp(`^${versionPattern!.slice(2, -2)}$`);
    const normalizePsVersion = (raw: string) => (/^v[0-9]/.test(raw) ? raw.slice(1) : raw);
    for (const valid of [
      "0.1.13",
      "v0.1.13",
      "0.1.13-hub.1",
      "v0.1.13-hub.12",
      "0.1.13-nightly.20261130.13",
      "1.2.4-preview.20261019.50",
    ]) {
      expect(jsVersionRegex.test(normalizePsVersion(valid)), valid).toBe(true);
    }
    for (const invalid of [
      "../evil",
      "0.1.13/../../x",
      "0.1.13\\..\\evil",
      "0.1.13?foo=1",
      "0.1.13#frag",
      "0.1.13-hub.0",
      "0.1.13-hub.01",
      "v0.1.13-hub.",
      "0.1.13-",
      "0.1.13\n../evil",
      " 0.1.13",
      "0.1.13 ",
      "V0.1.13",
      "0.1.13-HUB.1",
      "foo",
    ]) {
      expect(jsVersionRegex.test(normalizePsVersion(invalid)), JSON.stringify(invalid)).toBe(false);
    }
  });
});

/** Runs an installer for a version that is already unpacked, so only the t3 command step runs. */
async function installOver(input: {
  readonly script: "install.sh" | "install.ps1";
  readonly home: string;
  readonly binDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}) {
  const target = NodePath.join(input.home, "runtime", "versions", "1.2.3");
  await NodeFSP.mkdir(target, { recursive: true });
  await NodeFSP.writeFile(NodePath.join(target, ".install-complete"), "1.2.3\n");
  await NodeFSP.writeFile(NodePath.join(target, "t3"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const installer = NodePath.resolve(import.meta.dirname, input.script);
  const [command, args] =
    input.script === "install.sh"
      ? ["sh", [installer]]
      : ["powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", installer]];
  const result = NodeChildProcess.spawnSync(command, args, {
    encoding: "utf8",
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    env: {
      ...process.env,
      T3CODE_CHANNEL: "",
      T3CODE_VERSION: "1.2.3",
      T3CODE_HOME: input.home,
      T3CODE_INSTALL_BIN_DIR: input.binDir,
      T3CODE_RELEASE_BASE_URL: "http://127.0.0.1:9",
      ...input.env,
    },
  });
  return { code: result.status, output: `${result.stdout}${result.stderr}`, target };
}

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("install.sh t3 command", () => {
  it("replaces only this home's own launchers and prints a PATH command", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-link-"));
    try {
      const home = NodePath.join(root, "home");
      const binDir = NodePath.join(root, "bin");
      const link = NodePath.join(binDir, "t3");
      await NodeFSP.mkdir(binDir, { recursive: true });

      await NodeFSP.writeFile(link, "#!/bin/sh\necho mine\n");
      const foreign = await installOver({ script: "install.sh", home, binDir });
      expect(foreign.code).not.toBe(0);
      expect(foreign.output).toContain(`another t3 is already at ${link}`);
      expect(await NodeFSP.readFile(link, "utf8")).toBe("#!/bin/sh\necho mine\n");
      // Not even from inside the versions folder, where `.` would resolve into it.
      const fromVersions = await installOver({
        script: "install.sh",
        home,
        binDir,
        cwd: foreign.target,
      });
      expect(fromVersions.code).not.toBe(0);
      expect(await NodeFSP.readFile(link, "utf8")).toBe("#!/bin/sh\necho mine\n");

      // A link that only looks like it points into versions (join() would normalize the ..).
      await NodeFSP.rm(link);
      await NodeFSP.mkdir(NodePath.join(home, "other"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(home, "other/t3"), "#!/bin/sh\n");
      await NodeFSP.symlink(`${home}/runtime/versions/../../other/t3`, link);
      const climbing = await installOver({ script: "install.sh", home, binDir });
      expect(climbing.code).not.toBe(0);
      expect(await NodeFSP.readlink(link)).toBe(`${home}/runtime/versions/../../other/t3`);

      // Only `<version>/t3` counts, not another program inside a version.
      await NodeFSP.rm(link);
      await NodeFSP.symlink(NodePath.join(home, "runtime/versions/1.0.0/helper"), link);
      const sibling = await installOver({ script: "install.sh", home, binDir });
      expect(sibling.code).not.toBe(0);
      expect(await NodeFSP.readlink(link)).toBe(
        NodePath.join(home, "runtime/versions/1.0.0/helper"),
      );

      // An upgrade over an older version's link, written through a symlinked T3 home.
      await NodeFSP.rm(link);
      await NodeFSP.symlink(NodePath.join(home, "runtime/versions/1.0.0/t3"), link);
      await NodeFSP.symlink(home, NodePath.join(root, "alias"));
      const upgrade = await installOver({
        script: "install.sh",
        home: NodePath.join(root, "alias"),
        binDir,
        env: { HOME: root, SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" },
      });
      expect(upgrade.code, upgrade.output).toBe(0);
      expect(upgrade.output).toContain(`Replacing the existing t3 at ${link}`);
      expect(await NodeFSP.readFile(link, "utf8")).toBe(
        launcherScript(NodePath.join(root, "alias/runtime/versions/1.2.3/t3")),
      );
      expect(upgrade.output).toContain(
        `printf '\\n%s\\n' 'export PATH="$PATH:$HOME/bin"' >> ~/.zshrc`,
      );

      // Containers and CI often have no SHELL; `set -u` must not stop the installer there.
      const noShell = await installOver({
        script: "install.sh",
        home,
        binDir,
        env: { HOME: root, SHELL: undefined, PATH: "/usr/bin:/bin" },
      });
      expect(noShell.code, noShell.output).toBe(0);
      expect(noShell.output).toContain(`Add ${binDir} to your PATH`);

      // Its folder on PATH with a trailing slash is still this t3, not another one.
      const slashed = await installOver({
        script: "install.sh",
        home,
        binDir,
        env: { HOME: root, PATH: `${binDir}/:/usr/bin:/bin` },
      });
      expect(slashed.code, slashed.output).toBe(0);
      expect(slashed.output).toContain("Run t3 to use B3 Project Hub here");

      // A relative folder is made absolute, so the PATH command never follows the working directory.
      const relative = await installOver({
        script: "install.sh",
        home,
        binDir: "bin",
        cwd: root,
        env: { HOME: root, SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" },
      });
      expect(relative.code, relative.output).toBe(0);
      expect(relative.output).toContain(`'export PATH="$PATH:$HOME/bin"'`);

      // A launcher script someone edited is theirs now.
      const edited = `${launcherScript(NodePath.join(home, "runtime/versions/1.2.3/t3"))}# mine\n`;
      await NodeFSP.writeFile(link, edited);
      const overEdited = await installOver({ script: "install.sh", home, binDir });
      expect(overEdited.code).not.toBe(0);
      expect(await NodeFSP.readFile(link, "utf8")).toBe(edited);

      await NodeFSP.rm(link);
      await NodeFSP.symlink(NodePath.join(home, "bin/t3"), link);
      const overDesktop = await installOver({
        script: "install.sh",
        home: `${home}//`,
        binDir: `${binDir}/`,
      });
      expect(overDesktop.code, overDesktop.output).toBe(0);
      expect(await NodeFSP.readFile(link, "utf8")).toBe(
        launcherScript(NodePath.join(home, "runtime/versions/1.2.3/t3")),
      );
      const b3Link = NodePath.join(binDir, "b3");
      expect(await NodeFSP.readlink(b3Link)).toBe("t3");

      // A user's own unrelated `b3` file is left untouched and never fails the install.
      await NodeFSP.rm(b3Link);
      await NodeFSP.writeFile(b3Link, "#!/bin/sh\necho custom-b3\n", { mode: 0o755 });
      const withForeignB3 = await installOver({ script: "install.sh", home, binDir });
      expect(withForeignB3.code, withForeignB3.output).toBe(0);
      expect(await NodeFSP.readFile(b3Link, "utf8")).toBe("#!/bin/sh\necho custom-b3\n");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("installer checksum", () => {
  it.each(
    ["home\\data", "home\ndata"].flatMap((homeName) =>
      [true, false].map((validChecksum) => ({ homeName, validChecksum })),
    ),
  )(
    "verifies home $homeName with valid checksum $validChecksum",
    async ({ homeName, validChecksum }) => {
      const availableTools = ["sha256sum", "shasum"].filter(
        (tool) =>
          NodeChildProcess.spawnSync("sh", ["-c", 'command -v "$1"', "sh", tool]).status === 0,
      );
      expect(availableTools.length).toBeGreaterThan(0);
      for (const checksumTool of availableTools) {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-checksum-"));
        const home = NodePath.join(root, homeName);
        const version = "1.2.3";
        const stem = `t3-${version}-linux-${HostProcess.Architecture.defaultValue()}`;
        const archiveName = `${stem}.tar.gz`;
        const server = NodeHttp.createServer();
        try {
          const tools = NodePath.join(root, "tools");
          await NodeFSP.mkdir(tools);
          for (const command of [
            "sh",
            "uname",
            "tar",
            "gzip",
            "cut",
            "curl",
            "grep",
            "mkdir",
            "mktemp",
            "rm",
            "mv",
            "ln",
            "chmod",
            "sed",
            checksumTool,
          ]) {
            const executable = NodeChildProcess.execFileSync(
              "sh",
              ["-c", 'command -v "$1"', "sh", command],
              { encoding: "utf8" },
            ).trim();
            await NodeFSP.symlink(executable, NodePath.join(tools, command));
          }
          await NodeFSP.mkdir(NodePath.join(root, stem));
          await NodeFSP.writeFile(
            NodePath.join(root, stem, "t3"),
            "#!/bin/sh\necho 't3 v1.2.3'\n",
            { mode: 0o755 },
          );
          const archivePath = NodePath.join(root, archiveName);
          NodeChildProcess.execFileSync("tar", ["-czf", archivePath, "-C", root, stem]);
          const archive = await NodeFSP.readFile(archivePath);
          const digest = NodeCrypto.createHash("sha256").update(archive).digest("hex");
          server.on("request", (request, response) => {
            response.end(
              request.url?.endsWith("/SHA256SUMS")
                ? `${validChecksum ? digest : "0".repeat(64)}  ${archiveName}\n`
                : archive,
            );
          });
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          const address = server.address();
          if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
          const { code, output } = await new Promise<{ code: number | null; output: string }>(
            (resolve, reject) => {
              const child = NodeChildProcess.spawn(
                "sh",
                [NodePath.resolve(import.meta.dirname, "install.sh")],
                {
                  env: {
                    ...process.env,
                    PATH: tools,
                    T3CODE_VERSION: version,
                    T3CODE_HOME: home,
                    T3CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
                    T3CODE_RELEASE_BASE_URL: `http://127.0.0.1:${address.port}`,
                  },
                  stdio: ["ignore", "pipe", "pipe"],
                },
              );
              let output = "";
              child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
              child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
              child.on("error", reject);
              child.on("close", (code) => resolve({ code, output }));
            },
          );
          const versions = NodePath.join(home, "runtime/versions");
          if (validChecksum) {
            expect(code, `${checksumTool}: ${output}`).toBe(0);
            expect(
              await NodeFSP.readFile(NodePath.join(versions, version, ".install-complete"), "utf8"),
            ).toBe("1.2.3\n");
            expect(
              NodeChildProcess.execFileSync(NodePath.join(root, "bin/t3"), ["--version"], {
                encoding: "utf8",
              }).trim(),
            ).toBe("t3 v1.2.3");
          } else {
            expect(code).not.toBe(0);
            expect(output).toContain("checksum mismatch");
            expect(output).not.toContain("Installed B3 Project Hub");
            expect(await NodeFSP.readdir(versions)).toEqual([]);
          }
        } finally {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
          await NodeFSP.rm(root, { recursive: true, force: true });
        }
      }
    },
  );
});

// regression: #38234
