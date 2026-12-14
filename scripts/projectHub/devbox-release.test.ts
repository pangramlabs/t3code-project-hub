// oxlint-disable effecttsgo/node-builtin-import -- Drives the real shell script against stubbed host commands.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

const SCRIPT = NodePath.join(import.meta.dirname, "devbox-release.sh");
const OLD = "aaaaaaaaaaaa-20261101000000";
const NEW = "bbbbbbbbbbbb-20261102000000";
const UNIT = "t3code-project-hub.service";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function writeExecutable(file: string, body: string) {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
}

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// A fake devbox: $HOME, the pinned Node, and stubs driven by files in state/. Each restart bumps
// MainPID/start time and writes a cmdline: the release `current` resolves to once daemon-reload
// loaded the drop-in, else literal current/dist/bin.mjs (state/cmdline_bin overrides both).
// CRASHLOOP start-limits the unit until reset-failed; `*_once` flags fire once.
function makeHost(options: { homeName?: string } = {}) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "devbox-release-test-"));
  cleanups.push(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const home = NodePath.join(root, options.homeName ?? "home");
  const stubs = NodePath.join(root, "stubs");
  const state = NodePath.join(root, "state");
  const releaseRoot = NodePath.join(home, ".t3/fork-releases");
  NodeFS.mkdirSync(state, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(home, ".t3/userdata/project-hub/projects/p1"), {
    recursive: true,
  });
  NodeFS.writeFileSync(NodePath.join(home, ".t3/userdata/project-hub/project-hub.sqlite"), "db");
  NodeFS.writeFileSync(NodePath.join(state, "mainpid"), "4242");
  NodeFS.writeFileSync(NodePath.join(state, "startts"), "1000");
  const cgroup = NodePath.join(state, "cgroup");
  NodeFS.writeFileSync(
    cgroup,
    "0::/user.slice/user-1000.slice/user@1000.service/app.slice/hub-upgrade-1764400000.service\n",
  );

  const proc = NodePath.join(state, "proc");
  NodeFS.mkdirSync(proc);
  const calls = NodePath.join(state, "calls");
  const s = (name: string) => JSON.stringify(NodePath.join(state, name));
  const current = `"$(readlink -f ${JSON.stringify(NodePath.join(releaseRoot, "current"))})"`;
  const dropin = NodePath.join(
    home,
    ".config/systemd/user/t3code-project-hub.service.d/10-resolved-release.conf",
  );
  writeExecutable(
    NodePath.join(home, ".local/share/vite-plus/js_runtime/node/26.13.1/bin/node"),
    `[ "$1" = -e ] && exec "${process.execPath}" "$@"
case " $* " in
  *" serve "*)
    echo $$ > ${s("smokepid")}
    [ -e ${s("smoke_ignores_term")} ] && trap '' TERM
    exec sleep 30 ;;
  *" connect status "*) echo '{"desired":true,"reachability":{"status":"reachable"}}' ;;
esac`,
  );
  writeExecutable(
    NodePath.join(home, ".local/share/vite-plus/bin/vp"),
    `echo "vp $*" >> ${JSON.stringify(calls)}`,
  );
  writeExecutable(
    NodePath.join(home, ".local/share/vite-plus/bin/pnpm"),
    `echo "pnpm $*" >> ${JSON.stringify(calls)}
out="\${@: -1}"
mkdir -p "$out/dist/client" "$out/node_modules"
touch "$out/dist/bin.mjs" "$out/dist/client/index.html"`,
  );
  writeExecutable(
    NodePath.join(stubs, "systemctl"),
    `echo "systemctl $*" >> ${JSON.stringify(calls)}
once() { [ -e ${JSON.stringify(state)}/"$1" ] && rm ${JSON.stringify(state)}/"$1"; }
case "$*" in
  *daemon-reload*)
    rm -f ${s("dropin_loaded")}
    [ -e ${JSON.stringify(dropin)} ] && [ ! -e ${s("reload_noop")} ] && touch ${s("dropin_loaded")}
    exit 0 ;;
  *NeedDaemonReload*) [ -e ${s("need_reload")} ] && echo yes || echo no ;;
  *reset-failed*) rm -f ${s("limited")} ;;
  *restart*)
    once restart_fail_once && exit 1
    [ -e ${s("limited")} ] && exit 1
    once restart_noop_once && exit 0
    pid=$(( $(cat ${s("mainpid")}) + 1 ))
    echo $pid > ${s("mainpid")}
    echo $(( $(cat ${s("startts")}) + 1 )) > ${s("startts")}
    bin=${JSON.stringify(NodePath.join(releaseRoot, "current/dist/bin.mjs"))}
    [ -e ${s("dropin_loaded")} ] && bin=${current}/dist/bin.mjs
    [ -e ${s("cmdline_bin")} ] && bin="$(cat ${s("cmdline_bin")})"
    mkdir -p ${JSON.stringify(proc)}/$pid
    printf 'node\\0%s\\0serve\\0' "$bin" > ${JSON.stringify(proc)}/$pid/cmdline
    [ -e ${current}/CRASHLOOP ] && touch ${s("limited")}
    exit 0 ;;
  *ActiveState*) [ -e ${s("limited")} ] && echo failed || echo active ;;
  *MainPID*) [ -e ${s("limited")} ] && echo 0 || cat ${s("mainpid")} ;;
  *ExecMainStartTimestampMonotonic*) cat ${s("startts")} ;;
  *Result*) [ -e ${s("limited")} ] && echo start-limit-hit || echo success ;;
esac`,
  );
  writeExecutable(
    NodePath.join(stubs, "ss"),
    `line() { echo "LISTEN 0 511 127.0.0.1:$1 0.0.0.0:* users:((\\"node\\",pid=$2,fd=23))"; }
case "$*" in
  *":3773"*)
    if [ -e ${s("listenerpid")} ]; then line 3773 "$(cat ${s("listenerpid")})"
    elif [ ! -e ${s("limited")} ]; then line 3773 "$(cat ${s("mainpid")})"; fi ;;
  *":3799"*)
    [ -e ${s("smokepid")} ] || exit 0
    if [ -e ${s("smokeowner")} ]; then line 3799 "$(cat ${s("smokeowner")})"
    else line 3799 "$(cat ${s("smokepid")})"; fi ;;
esac`,
  );
  writeExecutable(
    NodePath.join(stubs, "curl"),
    `url="\${@: -1}"
case "$url" in
  *127.0.0.1:3773*)
    [ -e ${s("term_on_health_once")} ] && rm ${s("term_on_health_once")} && kill -TERM $PPID
    [ ! -e ${current}/UNHEALTHY ] ;;
  *127.0.0.1:3799*) [ -e ${s("term_on_smoke")} ] && kill -TERM $PPID; exit 0 ;;
esac`,
  );
  // Writes to the relative destination in the cwd, like sqlite3's .backup does.
  writeExecutable(
    NodePath.join(stubs, "sqlite3"),
    `[ "$1" = -readonly ] && [ "\${3%% *}" = .backup ] || exit 2
cp "$2" "\${3#.backup }"`,
  );
  writeExecutable(
    NodePath.join(stubs, "ln"),
    `[ -e "\${@: -2:1}/FAIL_LINK" ] && exit 1
/bin/ln "$@" || exit
[ -e ${s("after_ln_once")} ] && bash ${s("after_ln_once")} && rm ${s("after_ln_once")}
exit 0`,
  );

  const env = {
    HOME: home,
    PATH: `${stubs}:${process.env.PATH ?? ""}`,
    TMPDIR: root,
    HUB_HEALTH_TRIES: "3",
    HUB_HEALTH_INTERVAL: "0",
    HUB_TAILSCALE_URL: "https://devbox.ts.test/",
    HUB_CGROUP_FILE: cgroup,
    HUB_PROC: proc,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.test",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.test",
  };

  const run = (args: ReadonlyArray<string>, extraEnv: Record<string, string | undefined> = {}) => {
    const result = NodeChildProcess.spawnSync("bash", [SCRIPT, ...args], {
      env: { ...env, ...extraEnv },
      encoding: "utf8",
    });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
  };

  const makeRelease = (
    name: string,
    options: { unhealthy?: boolean; crashloop?: boolean; failLink?: boolean } = {},
  ) => {
    const dir = NodePath.join(releaseRoot, name);
    NodeFS.mkdirSync(NodePath.join(dir, "dist/client"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(dir, "node_modules"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, "dist/bin.mjs"), "");
    NodeFS.writeFileSync(NodePath.join(dir, "dist/client/index.html"), "");
    if (options.unhealthy) NodeFS.writeFileSync(NodePath.join(dir, "UNHEALTHY"), "");
    if (options.crashloop) NodeFS.writeFileSync(NodePath.join(dir, "CRASHLOOP"), "");
    if (options.failLink) NodeFS.writeFileSync(NodePath.join(dir, "FAIL_LINK"), "");
    return dir;
  };

  const setCurrent = (target: string) => {
    NodeFS.mkdirSync(releaseRoot, { recursive: true });
    NodeFS.rmSync(NodePath.join(releaseRoot, "current"), { force: true });
    NodeFS.symlinkSync(target, NodePath.join(releaseRoot, "current"));
  };

  const git = (cwd: string, ...args: Array<string>) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd, env, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };

  return {
    root,
    home,
    state,
    proc,
    tool: NodePath.join(releaseRoot, "bin/devbox-release.sh"),
    dropin,
    stubs,
    releaseRoot,
    env,
    run,
    makeRelease,
    setCurrent,
    git,
    flag: (name: string, value = "") => NodeFS.writeFileSync(NodePath.join(state, name), value),
    unflag: (name: string) => NodeFS.rmSync(NodePath.join(state, name), { force: true }),
    read: (relPath: string) => NodeFS.readFileSync(NodePath.join(releaseRoot, relPath), "utf8"),
    mainPid: () => NodeFS.readFileSync(NodePath.join(state, "mainpid"), "utf8").trim(),
    exists: (relPath: string) => NodeFS.existsSync(NodePath.join(releaseRoot, relPath)),
    current: () => NodeFS.realpathSync(NodePath.join(releaseRoot, "current")),
    calls: () => (NodeFS.existsSync(calls) ? NodeFS.readFileSync(calls, "utf8") : ""),
    status: () => NodeFS.readFileSync(NodePath.join(releaseRoot, "last-upgrade.status"), "utf8"),
  };
}

type Host = ReturnType<typeof makeHost>;

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("devbox-release.sh stage", () => {
  function makeCheckouts(host: Host) {
    const main = NodePath.join(host.root, "t3code");
    NodeFS.mkdirSync(main);
    host.git(main, "init", "-q", "-b", "main");
    NodeFS.writeFileSync(NodePath.join(main, ".gitignore"), ".env\n");
    NodeFS.mkdirSync(NodePath.join(main, "scripts/projectHub"), { recursive: true });
    NodeFS.copyFileSync(SCRIPT, NodePath.join(main, "scripts/projectHub/devbox-release.sh"));
    host.git(main, "add", ".");
    host.git(main, "commit", "-qm", "init");
    host.git(main, "remote", "add", "fork", main);
    NodeFS.writeFileSync(NodePath.join(main, ".env"), "T3CODE_RELAY_URL=x\n");
    const release = NodePath.join(host.root, "t3code-release");
    host.git(main, "worktree", "add", "-q", "--detach", release);
    return { main, release };
  }

  // The smoke child starts asynchronously, so give its listener time to appear.
  const SMOKE_ENV = { HUB_HEALTH_TRIES: "200", HUB_HEALTH_INTERVAL: "0.05" };

  const leftovers = (host: Host) => ({
    smokeHomes: NodeFS.readdirSync(host.root).filter((name) => name.startsWith("hub-smoke.")),
    stageDirs: NodeFS.existsSync(host.releaseRoot)
      ? NodeFS.readdirSync(host.releaseRoot).filter((name) => name.startsWith(".stage-"))
      : [],
  });

  it("refuses to build in the main checkout", () => {
    const host = makeHost();
    const { main } = makeCheckouts(host);
    const result = host.run(["stage", "--checkout", main]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("refusing to build in the main checkout");
    expect(host.calls()).toBe("");
  });

  it("builds in the linked worktree, smoke-tests, and moves the release into place", () => {
    const host = makeHost();
    const { release } = makeCheckouts(host);
    const result = host.run(["stage", "--checkout", release], SMOKE_ENV);
    expect(result.code, result.stderr).toBe(0);
    const releases = NodeFS.readdirSync(host.releaseRoot).filter(
      (n) => !["bin", ".lock"].includes(n),
    );
    expect(releases).toHaveLength(1);
    const [name] = releases;
    expect(name).toMatch(/^[0-9a-f]{12}-[0-9]{14}$/);
    const dir = NodePath.join(host.releaseRoot, name!);
    expect(NodeFS.existsSync(NodePath.join(dir, "devbox-release.sh"))).toBe(false);
    expect(NodeFS.readFileSync(host.tool, "utf8")).toBe(NodeFS.readFileSync(SCRIPT, "utf8"));
    expect(NodeFS.readdirSync(NodePath.dirname(host.tool))).toEqual(["devbox-release.sh"]);
    expect(NodeFS.readFileSync(NodePath.join(release, ".env"), "utf8")).toContain(
      "T3CODE_RELAY_URL",
    );
    expect(host.calls()).toContain("vp run --filter t3 build");
    expect(result.stdout).toContain("smoke test ok");
    expect(result.stdout).toMatch(/systemd-run --user --collect --unit=hub-upgrade-\d+ /);
    expect(result.stdout).toContain(
      `--on-active=30s /bin/bash ${host.tool} upgrade --detached ${dir}`,
    );
    expect(host.calls()).not.toContain("systemctl");
    const smokePid = Number(NodeFS.readFileSync(NodePath.join(host.state, "smokepid"), "utf8"));
    expect(isAlive(smokePid)).toBe(false);
    expect(leftovers(host)).toEqual({ smokeHomes: [], stageDirs: [] });
  });

  // R3-02: e.g. `stage --ref <commit before the lock>` must not install that script as the tool.
  it.each([
    { label: "no STATE_FORMAT", format: "" },
    { label: "STATE_FORMAT=1", format: "STATE_FORMAT=1\n" },
  ])("never installs a legacy script as the tool ($label)", ({ format }) => {
    const host = makeHost();
    const { main, release } = makeCheckouts(host);
    const legacy = NodeFS.readFileSync(SCRIPT, "utf8").replace(/^STATE_FORMAT=.*\n/m, format);
    NodeFS.writeFileSync(NodePath.join(main, "scripts/projectHub/devbox-release.sh"), legacy);
    host.git(main, "commit", "-qam", "legacy");
    const result = host.run(["stage", "--checkout", release], SMOKE_ENV);
    expect(result.stdout).toContain("staged ");
    expect(result.stderr).toMatch(
      /refusing to install .* state format [01] \(0 = none\) is older than 2/,
    );
    expect(result.stderr).toContain("was not updated");
    expect(NodeFS.existsSync(host.tool)).toBe(false);
  });

  it("rejects HTTP from a listener that is not the smoke child, and cleans up", () => {
    const host = makeHost();
    const { release } = makeCheckouts(host);
    host.flag("smokeowner", "999999");
    const result = host.run(["stage", "--checkout", release], SMOKE_ENV);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/smoke port 3799 is held by pid 999999, not the smoke server/);
    const smokePid = Number(NodeFS.readFileSync(NodePath.join(host.state, "smokepid"), "utf8"));
    expect(isAlive(smokePid)).toBe(false);
    expect(leftovers(host)).toEqual({ smokeHomes: [], stageDirs: [] });
  });

  it("on TERM, kills its smoke child (escalating to KILL) and removes its temp dirs", () => {
    const host = makeHost();
    const { release } = makeCheckouts(host);
    host.flag("term_on_smoke");
    host.flag("smoke_ignores_term");
    const result = host.run(["stage", "--checkout", release], {
      ...SMOKE_ENV,
      HUB_KILL_AFTER: "1",
    });
    expect(result.code).toBe(143);
    const smokePid = Number(NodeFS.readFileSync(NodePath.join(host.state, "smokepid"), "utf8"));
    expect(isAlive(smokePid)).toBe(false);
    expect(leftovers(host)).toEqual({ smokeHomes: [], stageDirs: [] });
    expect(NodeFS.readdirSync(host.releaseRoot)).toEqual([]);
  });
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "devbox-release.sh upgrade",
  () => {
    it("only prints the detached command, always naming the installed tool", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD);
      const next = host.makeRelease(NEW);
      host.setCurrent(old);
      // An older release's own copy must never be what runs the upgrade.
      NodeFS.writeFileSync(NodePath.join(next, "devbox-release.sh"), "exit 0\n");
      expect(host.run(["upgrade", NEW]).stderr).toContain("install-tool");
      expect(host.run(["install-tool"]).code).toBe(0);
      const result = host.run(["upgrade", NEW]);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toContain(
        `--on-active=30s /bin/bash ${host.tool} upgrade --detached ${next}`,
      );
      expect(host.current()).toBe(old);
      expect(host.calls()).toBe("");
    });

    it("install-tool replaces the tool only with a higher TOOL_REVISION, atomically", () => {
      const host = makeHost();
      const source = NodeFS.readFileSync(SCRIPT, "utf8");
      const revision = Number(/^TOOL_REVISION=(\d+)$/m.exec(source)![1]);
      const copy = (name: string, text: string) => {
        const file = NodePath.join(host.root, name);
        NodeFS.writeFileSync(file, text);
        return (args: Array<string>) => {
          const result = NodeChildProcess.spawnSync("bash", [file, ...args], {
            env: host.env,
            encoding: "utf8",
          });
          return { code: result.status, stderr: result.stderr };
        };
      };
      const withRevision = (n: number | null) =>
        source.replace(/^TOOL_REVISION=.*\n/m, n === null ? "" : `TOOL_REVISION=${n}\n`);

      expect(host.run(["install-tool"]).code).toBe(0);
      const inode = NodeFS.statSync(host.tool).ino;
      expect(host.run(["install-tool"]).code).toBe(0);
      expect(NodeFS.statSync(host.tool).ino).toBe(inode);

      const sameRevision = copy("same.sh", `${source}# changed\n`)(["install-tool"]);
      expect(sameRevision.code).toBe(1);
      expect(sameRevision.stderr).toContain("needs a higher TOOL_REVISION");
      expect(copy("none.sh", withRevision(null))(["install-tool"]).stderr).toContain(
        "has no TOOL_REVISION",
      );
      expect(NodeFS.readFileSync(host.tool, "utf8")).toBe(source);

      expect(copy("higher.sh", withRevision(revision + 1))(["install-tool"]).code).toBe(0);
      expect(NodeFS.statSync(host.tool).ino).not.toBe(inode);
      const lower = host.run(["install-tool"]);
      expect(lower.code).toBe(1);
      expect(lower.stderr).toContain(`tool revision ${revision + 1}`);
      expect(NodeFS.readFileSync(host.tool, "utf8")).toBe(withRevision(revision + 1));
      expect(NodeFS.readdirSync(NodePath.dirname(host.tool))).toEqual(["devbox-release.sh"]);
    });

    it("install-tool never replaces a tool with a newer state format", () => {
      const host = makeHost();
      NodeFS.mkdirSync(NodePath.dirname(host.tool), { recursive: true });
      NodeFS.writeFileSync(host.tool, "STATE_FORMAT=99\n");
      const result = host.run(["install-tool"]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("not replacing");
      expect(NodeFS.readFileSync(host.tool, "utf8")).toBe("STATE_FORMAT=99\n");
      expect(NodeFS.readdirSync(NodePath.dirname(host.tool))).toEqual(["devbox-release.sh"]);
    });

    it("refuses state written by a newer format", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD);
      host.setCurrent(old);
      host.makeRelease(NEW);
      host.run(["install-tool"]);
      for (const file of ["pending-upgrade", "last-known-good"]) {
        const path = NodePath.join(host.releaseRoot, file);
        NodeFS.writeFileSync(path, `old=${old}\nformat=3\n`);
        for (const args of [
          ["upgrade", NEW],
          ["upgrade", "--detached", NEW],
          ["prune"],
          ["recover"],
        ]) {
          const result = host.run(args);
          expect(result.code, `${file} ${args.join(" ")}`).toBe(1);
          expect(result.stderr).toContain(`${path} has state format 3, newer than this script's 2`);
        }
        NodeFS.rmSync(path);
      }
      expect(host.calls()).toBe("");
      expect(host.current()).toBe(old);
    });

    it("prints a command that survives spaces and quotes in paths, and backs up there", () => {
      const host = makeHost({ homeName: "it's my home" });
      const old = host.makeRelease(OLD);
      const next = host.makeRelease(NEW);
      host.setCurrent(old);
      host.run(["install-tool"]);
      const printed = host.run(["upgrade", NEW]);
      expect(printed.code, printed.stderr).toBe(0);
      const line = printed.stdout.split("\n").find((l) => l.trimStart().startsWith("systemd-run"));
      writeExecutable(NodePath.join(host.stubs, "systemd-run"), `printf '%s\\n' "$@"`);
      const parsed = NodeChildProcess.spawnSync("bash", ["-c", line!], {
        env: host.env,
        encoding: "utf8",
      });
      expect(parsed.stdout.trimEnd().split("\n").slice(-4)).toEqual([
        host.tool,
        "upgrade",
        "--detached",
        next,
      ]);

      const result = host.run(["upgrade", "--detached", NEW]);
      expect(result.code, result.stderr).toBe(0);
      const [backup] = NodeFS.readdirSync(NodePath.join(host.releaseRoot, "backups"));
      expect(
        NodeFS.readFileSync(
          NodePath.join(host.releaseRoot, "backups", backup!, "project-hub.sqlite"),
          "utf8",
        ),
      ).toBe("db");
    });

    it("refuses --detached outside a hub-upgrade-* unit, even with an inherited INVOCATION_ID", () => {
      const host = makeHost();
      host.setCurrent(host.makeRelease(OLD));
      host.makeRelease(NEW);
      const cgroups = {
        "agent shell":
          "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-t3code.slice/t3code-claude-1.scope",
        "server unit": `0::/user.slice/user-1000.slice/user@1000.service/app.slice/${UNIT}`,
      };
      for (const [label, cgroup] of Object.entries(cgroups)) {
        host.flag("cgroup", `${cgroup}\n`);
        for (const args of [["upgrade", "--detached", NEW], ["recover"]]) {
          const result = host.run(args, { INVOCATION_ID: "inherited" });
          expect(result.code, label).toBe(1);
          expect(result.stderr, label).toContain("must run in a systemd-run --unit=hub-upgrade-*");
        }
      }
      expect(host.calls()).toBe("");
      expect(host.exists("pending-upgrade")).toBe(false);
    });

    it("refuses when the rollback target is missing", () => {
      const host = makeHost();
      host.makeRelease(NEW);
      host.setCurrent(NodePath.join(host.releaseRoot, "deleted-release"));
      for (const args of [
        ["upgrade", NEW],
        ["upgrade", "--detached", NEW],
      ]) {
        const result = host.run(args);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("rollback target missing");
      }
      expect(host.calls()).toBe("");
    });

    it("backs up, records last-known-good, flips current, and checks both client paths", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD);
      host.setCurrent(old);
      const next = host.makeRelease(NEW);
      const result = host.run(["upgrade", "--detached", NEW]);
      expect(result.code, result.stderr).toBe(0);
      expect(host.current()).toBe(next);
      expect(host.calls().match(/ restart /g)).toHaveLength(1);
      expect(host.calls()).toMatch(/reset-failed .*\n.*restart/);
      const [backup] = NodeFS.readdirSync(NodePath.join(host.releaseRoot, "backups"));
      const backupDir = NodePath.join(host.releaseRoot, "backups", backup!);
      expect(NodeFS.readFileSync(NodePath.join(backupDir, "project-hub.sqlite"), "utf8")).toBe(
        "db",
      );
      expect(NodeFS.existsSync(NodePath.join(backupDir, "projects/p1"))).toBe(true);
      expect(host.read("last-known-good")).toBe(`${old}\nformat=2\n`);
      expect(host.exists("pending-upgrade")).toBe(false);
      const status = host.status();
      expect(status).toContain(`healthy MainPID=4243 on ${next}`);
      expect(status).toContain("tailscale serve ok https://devbox.ts.test/");
      expect(status).toContain("t3 connect ok");
      expect(status).toContain(`DONE current=${next}`);
      expect(NodeFS.readFileSync(host.dropin, "utf8")).toBe(host.run(["print-dropin"]).stdout);
      expect(host.calls()).toMatch(/daemon-reload\n(.*\n)*.*reset-failed .*\n.*restart/);
    });

    it("writes the drop-in once, and reloads again only when systemd has a stale copy", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD);
      host.setCurrent(old);
      host.makeRelease(NEW);
      expect(host.run(["upgrade", "--detached", NEW]).code).toBe(0);
      const inode = NodeFS.statSync(host.dropin).ino;
      expect(host.run(["upgrade", "--detached", OLD]).code).toBe(0);
      expect(host.status()).not.toContain("installed");
      expect(host.status()).toContain(`DONE current=${old}`);
      expect(NodeFS.statSync(host.dropin).ino).toBe(inode);
      expect(NodeFS.readdirSync(NodePath.dirname(host.dropin))).toEqual([
        "10-resolved-release.conf",
      ]);
      expect(host.calls().match(/daemon-reload/g)).toHaveLength(1);

      host.flag("need_reload");
      expect(host.run(["upgrade", "--detached", NEW]).code).toBe(0);
      expect(host.calls().match(/daemon-reload/g)).toHaveLength(2);
    });

    it("the drop-in's ExecStart launches node with the release current resolves to", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD);
      host.setCurrent(old);
      const execStart = host
        .run(["print-dropin"])
        .stdout.split("\n")
        .filter((line) => line.startsWith("ExecStart="));
      expect(execStart[0]).toBe("ExecStart=");
      // systemd turns $$ into $; the rest is one single-quoted word for /bin/sh -c.
      const command = /^ExecStart=\/bin\/sh -c '(.*)'$/
        .exec(execStart[1]!)![1]!
        .replaceAll("$$", "$");
      writeExecutable(
        NodePath.join(host.home, ".local/share/vite-plus/js_runtime/node/26.13.1/bin/node"),
        `printf '%s\\n' "$0" "$@"`,
      );
      const launched = NodeChildProcess.spawnSync("/bin/sh", ["-c", command], {
        env: { HOME: host.home, PATH: "/usr/bin:/bin" },
        encoding: "utf8",
      });
      expect(launched.stdout.trimEnd().split("\n")).toEqual([
        NodePath.join(host.home, ".local/share/vite-plus/js_runtime/node/26.13.1/bin/node"),
        `${old}/dist/bin.mjs`,
        "serve",
        "--no-browser",
        "--lan",
        "--port",
        "3773",
        "--base-dir",
        NodePath.join(host.home, ".t3"),
      ]);
    });

    // R3-01: argv names current/dist/bin.mjs, which resolves to whatever current is at check time.
    it("treats an unresolved current/ argv as an unknown release: no DONE, marker kept", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD);
      host.setCurrent(old);
      host.makeRelease(NEW);
      host.flag("reload_noop");
      expect(host.run(["upgrade", "--detached", NEW]).code).toBe(1);
      const status = host.status();
      expect(status).toContain("runs an unknown release");
      expect(status).toContain("ROLLBACK UNHEALTHY");
      expect(status).not.toContain("DONE");
      expect(status).not.toContain("ROLLED BACK ok");
      expect(host.exists("pending-upgrade")).toBe(true);
    });

    it("recover keeps the marker while the serving argv still names current/", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD, { failLink: true });
      host.setCurrent(old);
      host.makeRelease(NEW);
      host.flag("restart_fail_once");
      expect(host.run(["upgrade", "--detached", NEW]).code).toBe(1);
      NodeFS.rmSync(NodePath.join(old, "FAIL_LINK"));

      // The reviewer's case: a new, listening, HTTP-healthy MainPID whose argv is the symlink.
      host.unflag("dropin_loaded");
      host.flag("reload_noop");
      expect(host.run(["recover"]).code).toBe(1);
      expect(host.current()).toBe(old);
      expect(host.status()).toContain("runs an unknown release");
      expect(host.status()).toContain("RECOVER FAILED");
      expect(host.status()).not.toContain("RECOVERED ok");
      expect(host.read("pending-upgrade")).toContain("phase=recover");
      expect(host.run(["prune"]).code).toBe(1);
      expect(host.exists(NEW)).toBe(true);

      host.unflag("reload_noop");
      host.flag("need_reload");
      expect(host.run(["recover"]).code).toBe(0);
      expect(host.status()).toContain(`RECOVERED ok current=${old}`);
    });

    it("rolls back when the restart fails while the old process stays healthy", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD);
      host.setCurrent(old);
      host.makeRelease(NEW);
      host.flag("restart_fail_once");
      const result = host.run(["upgrade", "--detached", NEW]);
      expect(result.code).toBe(1);
      expect(host.current()).toBe(old);
      const status = host.status();
      expect(status).toContain(`restart of ${UNIT} failed`);
      expect(status).not.toContain("DONE");
      expect(status).toContain("ROLLED BACK ok");
      expect(host.exists("pending-upgrade")).toBe(false);
    });

    it("rolls back when the restart succeeds but the old invocation is still the one serving", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD);
      host.setCurrent(old);
      host.makeRelease(NEW);
      host.flag("restart_noop_once");
      const result = host.run(["upgrade", "--detached", NEW]);
      expect(result.code).toBe(1);
      expect(host.current()).toBe(old);
      expect(host.status()).not.toContain("DONE");
      expect(host.status()).toContain("ROLLED BACK ok");
    });

    it("rolls back when the new release is unhealthy, even if the status log is unwritable", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD);
      host.setCurrent(old);
      host.makeRelease(NEW, { unhealthy: true });
      NodeFS.mkdirSync(NodePath.join(host.releaseRoot, "last-upgrade.status"));
      const result = host.run(["upgrade", "--detached", NEW]);
      expect(result.code).toBe(1);
      expect(host.current()).toBe(old);
      expect(host.calls().match(/ restart /g)).toHaveLength(2);
      expect(result.stdout).toContain("rolling back");
      expect(result.stdout).toContain("ROLLED BACK ok");
    });

    it("clears a crash-looping release's start limit so the rollback can start", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD);
      host.setCurrent(old);
      host.makeRelease(NEW, { crashloop: true });
      const result = host.run(["upgrade", "--detached", NEW], { HUB_HEALTH_TRIES: "60" });
      expect(result.code).toBe(1);
      expect(host.current()).toBe(old);
      const status = host.status();
      expect(status).toContain("unit failed (Result=start-limit-hit) after 1 checks");
      expect(status).toContain("ROLLED BACK ok");
      const systemctl = host
        .calls()
        .split("\n")
        .filter((line) => / (reset-failed|restart) /.test(line));
      expect(systemctl).toEqual([
        `systemctl --user reset-failed ${UNIT}`,
        `systemctl --user restart ${UNIT}`,
        `systemctl --user reset-failed ${UNIT}`,
        `systemctl --user restart ${UNIT}`,
      ]);
    });

    it("rolls back when it is terminated after the flip", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD);
      host.setCurrent(old);
      host.makeRelease(NEW);
      host.flag("term_on_health_once");
      const result = host.run(["upgrade", "--detached", NEW]);
      expect(result.code).toBe(1);
      expect(host.current()).toBe(old);
      expect(host.status()).toContain("FAIL interrupted; rolling back");
      expect(host.status()).toContain("ROLLED BACK ok");
      expect(host.status()).not.toContain("DONE");
      expect(host.exists("pending-upgrade")).toBe(false);
    });

    it("rolls back when a command fails after the pending marker is written", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD);
      host.setCurrent(old);
      host.makeRelease(NEW, { failLink: true });
      const result = host.run(["upgrade", "--detached", NEW]);
      expect(result.code).toBe(1);
      expect(host.current()).toBe(old);
      expect(host.status()).toMatch(/FAIL error at line \d+; rolling back/);
      expect(host.status()).toContain("ROLLED BACK before any restart (service untouched)");
      expect(host.status()).not.toContain("ROLLED BACK ok");
      expect(host.calls()).not.toContain("restart");
      expect(host.exists("pending-upgrade")).toBe(false);
    });

    // R4 P1: a candidate whose entry point links to the old release would serve old under new's argv.
    it("rejects a release whose entry point is a symlink before any flip or restart", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD);
      host.setCurrent(old);
      const next = host.makeRelease(NEW);
      const entry = NodePath.join(next, "dist/bin.mjs");
      NodeFS.rmSync(entry);
      NodeFS.symlinkSync(NodePath.join(old, "dist/bin.mjs"), entry);
      host.run(["install-tool"]);

      for (const args of [
        ["upgrade", NEW],
        ["upgrade", "--detached", NEW],
      ]) {
        const result = host.run(args);
        expect(result.code, args.join(" ")).toBe(1);
        expect(result.stderr).toContain(`release incomplete: ${next}`);
      }
      expect(host.calls()).toBe("");
      expect(host.current()).toBe(old);
      expect(host.exists("pending-upgrade")).toBe(false);

      // A recorded rollback target with a symlinked entry point is never relinked either.
      const marker = `old=${next}\nnew=${old}\nphase=restart\nformat=2\n`;
      NodeFS.writeFileSync(NodePath.join(host.releaseRoot, "pending-upgrade"), marker);
      const recover = host.run(["recover"]);
      expect(recover.code).toBe(1);
      expect(recover.stderr).toContain("recorded old release is missing or incomplete");
      expect(host.read("pending-upgrade")).toBe(marker);
      expect(host.calls()).toBe("");
      expect(host.current()).toBe(old);

      // Also an entry point that resolves outside its release, and a release outside the root.
      NodeFS.rmSync(NodePath.join(host.releaseRoot, "pending-upgrade"));
      NodeFS.rmSync(entry);
      NodeFS.mkdirSync(NodePath.join(next, "dist/bin.mjs"));
      expect(host.run(["upgrade", NEW]).stderr).toContain("release incomplete");
      const outside = NodePath.join(host.root, NEW);
      NodeFS.cpSync(old, outside, { recursive: true });
      NodeFS.rmSync(next, { recursive: true });
      NodeFS.symlinkSync(outside, next);
      expect(host.run(["upgrade", NEW]).stderr).toContain("release must be a directory directly");

      // A normal release passes.
      NodeFS.rmSync(next);
      host.makeRelease(NEW);
      expect(host.run(["upgrade", NEW]).code).toBe(0);
      expect(host.run(["upgrade", "--detached", NEW]).code).toBe(0);
      expect(host.status()).toContain(`DONE current=${next}`);
    });

    it("stage rejects deploy output whose entry point is a symlink", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD);
      writeExecutable(
        NodePath.join(host.home, ".local/share/vite-plus/bin/pnpm"),
        `out="\${@: -1}"
mkdir -p "$out/dist/client" "$out/node_modules"
touch "$out/dist/client/index.html"
ln -s ${JSON.stringify(NodePath.join(old, "dist/bin.mjs"))} "$out/dist/bin.mjs"`,
      );
      const checkout = NodePath.join(host.root, "t3code");
      NodeFS.mkdirSync(checkout);
      host.git(checkout, "init", "-q", "-b", "main");
      host.git(checkout, "commit", "-q", "--allow-empty", "-m", "init");
      host.git(checkout, "remote", "add", "fork", checkout);
      const release = NodePath.join(host.root, "t3code-release");
      host.git(checkout, "worktree", "add", "-q", "--detach", release);
      const result = host.run(["stage", "--checkout", release]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("deploy output incomplete");
      expect(NodeFS.readdirSync(host.releaseRoot)).toEqual([OLD]);
    });

    it("verifies the entry point the serving argv resolves to, not just the argv", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD);
      host.setCurrent(old);
      const next = host.makeRelease(NEW);
      // After the flip, the candidate's entry point becomes a link into the old release.
      host.flag(
        "after_ln_once",
        `rm ${JSON.stringify(`${next}/dist/bin.mjs`)} && /bin/ln -s ${JSON.stringify(`${old}/dist/bin.mjs`)} ${JSON.stringify(`${next}/dist/bin.mjs`)}`,
      );
      host.flag("cmdline_bin", NodePath.join(next, "dist/bin.mjs"));
      expect(host.run(["upgrade", "--detached", NEW]).code).toBe(1);
      const status = host.status();
      expect(status).toContain(`runs ${old}/dist/bin.mjs, not ${next}/dist/bin.mjs`);
      expect(status).not.toContain("DONE");
      // The rollback restart's process really loads old's entry point, so that one verifies.
      expect(status).toContain(`healthy MainPID=4244 on ${old}`);
      expect(status).toContain("ROLLED BACK ok");
    });

    it("never relinks a rollback target whose entry point became a symlink", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD);
      host.setCurrent(old);
      const next = host.makeRelease(NEW, { unhealthy: true });
      host.flag(
        "after_ln_once",
        `rm ${JSON.stringify(`${old}/dist/bin.mjs`)} && /bin/ln -s ${JSON.stringify(`${next}/dist/bin.mjs`)} ${JSON.stringify(`${old}/dist/bin.mjs`)}`,
      );
      expect(host.run(["upgrade", "--detached", NEW]).code).toBe(1);
      const status = host.status();
      expect(status).toContain(`ROLLBACK FAILED: ${old} is no longer a complete release`);
      expect(status).not.toContain("ROLLED BACK");
      expect(host.calls().match(/ restart /g)).toHaveLength(1);
      expect(host.current()).toBe(next);
      expect(host.read("pending-upgrade")).toContain("phase=rollback");
    });

    it("rolls back only when the restarted process runs the old release", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD);
      host.setCurrent(old);
      const next = host.makeRelease(NEW, { unhealthy: true });
      host.flag("cmdline_bin", NodePath.join(next, "dist/bin.mjs"));
      expect(host.run(["upgrade", "--detached", NEW]).code).toBe(1);
      expect(host.status()).toContain(`runs ${next}/dist/bin.mjs, not ${old}/dist/bin.mjs`);
      expect(host.status()).toContain("ROLLBACK UNHEALTHY: manual recovery");
      expect(host.status()).not.toContain("ROLLED BACK ok");
      expect(host.exists("pending-upgrade")).toBe(true);
    });

    // R2-01: the forward restart fails while the old process stays healthy, then the relink fails.
    it.each([
      { label: "healthy candidate", crashloop: false },
      { label: "crash-looping candidate", crashloop: true },
    ])("stops before any restart when the rollback relink fails ($label)", ({ crashloop }) => {
      const host = makeHost();
      const old = host.makeRelease(OLD, { failLink: true });
      host.setCurrent(old);
      const next = host.makeRelease(NEW, { crashloop });
      host.flag("restart_fail_once");
      const result = host.run(["upgrade", "--detached", NEW]);
      expect(result.code).toBe(1);
      expect(host.calls().match(/ restart /g)).toHaveLength(1);
      expect(host.mainPid()).toBe("4242");
      expect(host.current()).toBe(next);
      const status = host.status();
      expect(status).toContain("ROLLBACK FAILED: could not point current back at");
      expect(status).toContain("manual recovery");
      expect(status).toMatch(/systemd-run --user --collect --unit=hub-upgrade-\d+ .* recover\n/);
      expect(status).not.toContain("ROLLED BACK");
      expect(host.read("pending-upgrade")).toContain("phase=rollback");
      expect(host.run(["prune"]).code).toBe(1);
      expect(host.exists(NEW) && host.exists(OLD)).toBe(true);
    });

    it("recover relinks, restarts, verifies the old release is serving, then clears the marker", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD, { failLink: true });
      host.setCurrent(old);
      host.makeRelease(NEW);
      host.flag("restart_fail_once");
      expect(host.run(["upgrade", "--detached", NEW]).code).toBe(1);

      // Recovery stays refused until the old release is verifiably the one serving.
      NodeFS.rmSync(NodePath.join(old, "FAIL_LINK"));
      host.flag("cmdline_bin", NodePath.join(host.releaseRoot, NEW, "dist/bin.mjs"));
      const unverified = host.run(["recover"]);
      expect(unverified.code).toBe(1);
      expect(host.status()).toContain("RECOVER FAILED");
      expect(host.read("pending-upgrade")).toContain("phase=recover");

      host.unflag("cmdline_bin");
      const result = host.run(["recover"]);
      expect(result.code, result.stdout).toBe(0);
      expect(host.current()).toBe(old);
      expect(host.exists("pending-upgrade")).toBe(false);
      expect(host.status()).toContain(`RECOVERED ok current=${old}`);
      expect(host.calls()).toMatch(/reset-failed .*\n.*restart .*\n(?![\s\S]*restart)/);
      expect(host.run(["recover"]).stderr).toContain("nothing to recover");
    });

    it("keeps the pending marker when rollback is unhealthy, then refuses with recovery steps", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD, { unhealthy: true });
      host.setCurrent(old);
      const next = host.makeRelease(NEW, { unhealthy: true });
      expect(host.run(["upgrade", "--detached", NEW]).code).toBe(1);
      expect(host.status()).toContain("ROLLBACK UNHEALTHY");
      expect(host.exists("pending-upgrade")).toBe(true);

      const pending = `phase=rollback, old=${old}, new=${next}`;
      for (const args of [["upgrade", "--detached", NEW], ["upgrade", NEW], ["prune"]]) {
        const result = host.run(args);
        expect(result.code, args.join(" ")).toBe(1);
        expect(result.stderr).toContain(pending);
        expect(result.stderr).toMatch(
          new RegExp(`--unit=hub-upgrade-\\d+ --on-active=30s /bin/bash ${host.tool} recover\n`),
        );
        expect(result.stderr).toContain("Never remove the marker by hand");
        expect(result.stderr).not.toContain("rm ");
      }
      expect(host.exists(NEW)).toBe(true);
    });

    it("reports a foreign listener even while the unit is failed, and never kills it", () => {
      const host = makeHost();
      const old = host.makeRelease(OLD);
      host.setCurrent(old);
      host.makeRelease(NEW, { crashloop: true });
      const foreign = NodeChildProcess.spawn("sleep", ["60"], { stdio: "ignore" });
      cleanups.push(() => foreign.kill());
      host.flag("listenerpid", String(foreign.pid));
      NodeFS.symlinkSync(`/proc/${foreign.pid}`, NodePath.join(host.proc, String(foreign.pid)));

      const result = host.run(["upgrade", "--detached", NEW]);
      expect(result.code).toBe(1);
      const status = host.status();
      expect(status).toContain(
        `held by pid ${foreign.pid} (sleep 60 ), not ${UNIT} MainPID 0 (unit failed); not killing it`,
      );
      expect(status).toContain("ROLLBACK UNHEALTHY");
      expect(host.current()).toBe(old);
      expect(isAlive(foreign.pid!)).toBe(true);
    });
  },
);

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("devbox-release.sh prune", () => {
  // Timestamps in the names disagree with mtimes on purpose: pruning goes by mtime.
  const names = [
    "111111111111-20261104000000",
    "222222222222-20261103000000",
    "333333333333-20261102000000",
    "444444444444-20261101000000",
    "555555555555-20261105000000",
  ];
  function makeReleases(host: Host) {
    names.forEach((name, index) => {
      const dir = host.makeRelease(name);
      const seconds = 1_793_000_000 + index * 86_400;
      NodeFS.utimesSync(dir, seconds, seconds);
    });
  }

  it("keeps current, last-known-good, and the N newest others by mtime", () => {
    const host = makeHost();
    makeReleases(host);
    // An upgrade from an old release while two newer ones were staged.
    host.setCurrent(NodePath.join(host.releaseRoot, names[1]!));
    NodeFS.writeFileSync(
      NodePath.join(host.releaseRoot, "last-known-good"),
      `${NodePath.join(host.releaseRoot, names[0]!)}\n`,
    );
    NodeFS.mkdirSync(NodePath.join(host.releaseRoot, ".stage-x"));

    const result = host.run(["prune"]);
    expect(result.code, result.stderr).toBe(0);
    expect(NodeFS.readdirSync(host.releaseRoot).toSorted()).toEqual(
      [
        ".lock",
        ".stage-x",
        "current",
        "last-known-good",
        names[0],
        names[1],
        names[3],
        names[4],
      ].toSorted(),
    );
  });

  it("refuses when current does not resolve or --keep is 0", () => {
    const host = makeHost();
    host.makeRelease(OLD);
    host.setCurrent(NodePath.join(host.releaseRoot, "gone"));
    expect(host.run(["prune"]).stderr).toContain("refusing to prune");
    host.setCurrent(NodePath.join(host.releaseRoot, OLD));
    expect(host.run(["prune", "--keep", "0"]).code).toBe(1);
    expect(host.exists(OLD)).toBe(true);
  });

  it("refuses while another upgrade or prune holds the lock", async () => {
    const host = makeHost();
    makeReleases(host);
    host.setCurrent(NodePath.join(host.releaseRoot, names[4]!));
    const holder = NodeChildProcess.spawn(
      "flock",
      [NodePath.join(host.releaseRoot, ".lock"), "bash", "-c", "echo locked; exec sleep 30"],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    cleanups.push(() => holder.kill());
    await new Promise((resolve) => holder.stdout.once("data", resolve));

    for (const args of [["prune", "--keep", "1"], ["upgrade", names[0]!], ["install-tool"]]) {
      const result = host.run(args);
      expect(result.code, args.join(" ")).toBe(1);
      expect(result.stderr).toContain("another upgrade, prune, or tool install holds");
    }
    for (const name of names) expect(host.exists(name)).toBe(true);
    expect(host.exists("bin/devbox-release.sh")).toBe(false);
  });
});
