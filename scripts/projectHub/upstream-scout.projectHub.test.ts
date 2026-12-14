// oxlint-disable effecttsgo/node-builtin-import -- Builds tiny throwaway git repos to test merge-tree dry-run and delta classifiers.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  categorizeConflicts,
  classifyConflictCategory,
  evaluateBrandAnchors,
  formatScoutMarkdown,
  isSecurityCommitSubject,
  parseAddedMigrations,
  parseArrivedI18nLocales,
  parseMergeTreeOutput,
  parseUpstreamCommitLogRaw,
  runUpstreamScout,
  UPSTREAM_MIGRATIONS_PATH,
  UPSTREAM_ORCHESTRATOR_PATH,
} from "./upstream-scout.ts";

const tempDirs: Array<string> = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: ReadonlyArray<string>): string {
  const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

function writeText(root: string, relPath: string, content: string): void {
  const fullPath = NodePath.join(root, relPath);
  NodeFS.mkdirSync(NodePath.dirname(fullPath), { recursive: true });
  NodeFS.writeFileSync(fullPath, content, "utf8");
}

function initTempRepo(): string {
  const dir = makeTempDir("upstream-scout-");
  git(dir, ["init", "-b", "trunk"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    NodeFS.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("parseMergeTreeOutput & categorizeConflicts", () => {
  const fakeSha = "a".repeat(40);

  it("parses clean merge-tree -z output as zero conflicts", () => {
    const parsed = parseMergeTreeOutput(`${fakeSha}\0`, 0);
    expect(parsed).toEqual({ status: "clean", treeSha: fakeSha, conflicts: [] });
  });

  it("parses content, modify/delete, and rename/delete kinds from merge-tree -z output", () => {
    const stdout = [
      fakeSha,
      "apps/server/src/http.ts",
      "apps/web/src/OldView.tsx",
      "packages/shared/src/moved.ts",
      "",
      "1",
      "apps/server/src/http.ts",
      "CONFLICT (contents)",
      "CONFLICT (content): Merge conflict in apps/server/src/http.ts\n",
      "1",
      "apps/web/src/OldView.tsx",
      "CONFLICT (modify/delete)",
      "CONFLICT (modify/delete): apps/web/src/OldView.tsx deleted in upstream\n",
      "1",
      "packages/shared/src/moved.ts",
      "CONFLICT (rename/delete)",
      "CONFLICT (rename/delete): packages/shared/src/moved.ts renamed and deleted\n",
      "",
    ].join("\0");

    const parsed = parseMergeTreeOutput(stdout, 1);
    expect(parsed.status).toBe("conflicts");
    if (parsed.status !== "conflicts") return;
    expect(parsed.conflicts.map((conflict) => [conflict.path, conflict.kind])).toEqual([
      ["apps/server/src/http.ts", "content"],
      ["apps/web/src/OldView.tsx", "modify/delete"],
      ["packages/shared/src/moved.ts", "rename/delete"],
    ]);
  });

  it("categorizes conflicts cleanly into upstreamTests, i18nCatalogs, mechanical, and production areas", () => {
    expect(classifyConflictCategory("apps/web/src/foo.test.tsx")).toBe("upstreamTests");
    expect(
      classifyConflictCategory("apps/server/src/orchestration-v2/testkit/ProviderReplayHarness.ts"),
    ).toBe("upstreamTests");
    expect(classifyConflictCategory("apps/mobile/src/i18n/translations/fr.json")).toBe(
      "i18nCatalogs",
    );
    expect(classifyConflictCategory("pnpm-lock.yaml")).toBe("mechanical");
    expect(classifyConflictCategory("apps/server/src/provider/agentContextBudget.json")).toBe(
      "mechanical",
    );
    expect(classifyConflictCategory("apps/server/src/http.ts")).toBe("production");

    const categorized = categorizeConflicts([
      { path: "apps/server/src/http.ts", kind: "content" },
      { path: "apps/server/src/ws.ts", kind: "content" },
      { path: "apps/web/src/App.test.tsx", kind: "modify/delete" },
      { path: "apps/web/src/i18n/translations/en.json", kind: "content" },
      { path: "pnpm-lock.yaml", kind: "content" },
      { path: "SECURITY.md", kind: "content" },
    ]);

    expect(categorized.total).toBe(6);
    expect(categorized.byKind).toEqual({ content: 5, "modify/delete": 1 });
    expect(categorized.upstreamTests).toHaveLength(1);
    expect(categorized.i18nCatalogs).toHaveLength(1);
    expect(categorized.mechanical).toHaveLength(1);
    expect(categorized.production.total).toBe(3);
    expect(Object.keys(categorized.production.byArea)).toEqual(["apps/server", "root"]);
  });
});

describe("upstream delta parsers & brand anchor dry-check", () => {
  it("extracts arrived i18n locales, Migrations.ts entries, security commits, and mega-sweeps", () => {
    const localesZ = [
      "A",
      "apps/web/src/i18n/translations/it.json",
      "M",
      "apps/web/src/i18n/translations/en.json",
      "A",
      "apps/mobile/src/i18n/translations/it.json",
      "",
    ].join("\0");
    expect(parseArrivedI18nLocales(localesZ)).toEqual([
      "apps/web/src/i18n/translations/it.json",
      "apps/mobile/src/i18n/translations/it.json",
    ]);

    const migrationsDiff = [
      '  [125, "WorkflowRunReferenceLookup", Migration0125],',
      '+ [126, "ScheduledTaskPendingOutcome", Migration0126],',
      '+ [127, "ScheduledRunPromptIndex", Migration0127],',
    ].join("\n");
    expect(parseAddedMigrations(migrationsDiff)).toEqual([
      { id: 126, name: "ScheduledTaskPendingOutcome" },
      { id: 127, name: "ScheduledRunPromptIndex" },
    ]);

    expect(isSecurityCommitSubject("fix(security): block SSRF in preview fetch")).toBe(true);
    expect(isSecurityCommitSubject("chore: patch CVE-2026-12345 in parser")).toBe(true);
    expect(isSecurityCommitSubject("fix(web): align second column spacing")).toBe(false);

    const sweepLog = [
      `COMMIT\u001f${"1".repeat(40)}\u001f2026-12-07T00:00:00Z\u001ftest: sweep tests`,
      ":100644 100644 aaaaaaa bbbbbbb M\ta.test.ts",
      ":100644 100644 aaaaaaa bbbbbbb M\tb.test.ts",
      ":100644 100644 aaaaaaa bbbbbbb M\tc.test.ts",
      `COMMIT\u001f${"2".repeat(40)}\u001f2026-12-08T00:00:00Z\u001ffix: small fix`,
      ":100644 100644 aaaaaaa bbbbbbb M\td.ts",
    ].join("\n");
    const parsedLog = parseUpstreamCommitLogRaw(sweepLog, 3);
    expect(parsedLog.commits).toHaveLength(2);
    expect(parsedLog.megaSweeps).toEqual([
      {
        sha: "1".repeat(40),
        shortSha: "1".repeat(10),
        date: "2026-12-07T00:00:00Z",
        subject: "test: sweep tests",
        filesChanged: 3,
      },
    ]);
  });

  it("reports brand overlay anchor health, exact drift items, and conflicted files distinctly", () => {
    let readConflictedBlob = false;
    const report = evaluateBrandAnchors(
      {
        patches: [
          { file: "a.ts", find: "T3 Code", replace: "B3" },
          { file: "missing.ts", find: "x", replace: "y" },
          { file: "conflicted.ts", find: "T3 Code", replace: "B3" },
        ],
        protect: [{ file: "a.ts", text: "PROTECTED_LITERAL" }],
        sentinels: [
          { file: "b.ts", text: "MISSING_SENTINEL" },
          { file: "conflicted.ts", text: "CONFLICTED_SENTINEL" },
        ],
      },
      (filePath) => {
        if (filePath === "conflicted.ts") {
          readConflictedBlob = true;
          return "<<<<<<< trunk\nT3 Code\n=======\nT3 Code\n>>>>>>> upstream\nCONFLICTED_SENTINEL";
        }
        if (filePath === "a.ts") return "const x = 'T3 Code'; const p = 'PROTECTED_LITERAL';";
        if (filePath === "b.ts") return "const other = 1;";
        return undefined;
      },
      new Set(["conflicted.ts"]),
    );

    expect(readConflictedBlob).toBe(false);
    expect(report.status).toBe("conflicted");
    if (report.status === "skipped") return;
    expect(report.patchesOk).toBe(1);
    expect(report.patchesTotal).toBe(3);
    expect(report.protectOk).toBe(1);
    expect(report.sentinelsOk).toBe(0);
    expect(report.driftCount).toBe(2);
    expect(report.conflictedCount).toBe(2);
    expect(report.conflictedFiles).toEqual([
      {
        file: "conflicted.ts",
        status: "conflicted",
        kinds: ["patch", "sentinel"],
        anchorCount: 2,
      },
    ]);
  });
});

describe("runUpstreamScout against real temp git repos", () => {
  it("detects content conflict, modify/delete, new workflow, new locale, migrations, security commit, and brand drift without mutating the working tree", () => {
    const repo = initTempRepo();

    writeText(repo, "apps/server/src/http.ts", "export const port = 3000;\n");
    writeText(repo, "apps/server/src/brandTarget.ts", 'export const app = "T3 Code";\n');
    writeText(repo, "apps/web/src/Legacy.tsx", "export const legacy = 1;\n");
    writeText(repo, "apps/web/src/i18n/translations/en.json", '{\n  "a": "A"\n}\n');
    writeText(
      repo,
      UPSTREAM_MIGRATIONS_PATH,
      'const migrationEntries = [\n  [1, "Init", Migration0001],\n] as const;\n',
    );
    writeText(repo, UPSTREAM_ORCHESTRATOR_PATH, "export const orch = 1;\n");
    writeText(
      repo,
      "brand/brand.json",
      JSON.stringify({
        patches: [
          {
            file: "apps/server/src/brandTarget.ts",
            find: 'export const app = "T3 Code";',
            replace: "x",
          },
        ],
        protect: [],
        sentinels: [],
      }),
    );
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "base"]);

    // Upstream branch: content conflict, delete Legacy.tsx, new workflow, new locale, new migration, security commit, drifts brand patch cleanly.
    git(repo, ["checkout", "-b", "upstream"]);
    writeText(repo, "apps/server/src/http.ts", "export const port = 4000;\n");
    writeText(repo, "apps/server/src/brandTarget.ts", 'export const app = "T3 Code v2";\n');
    NodeFS.rmSync(NodePath.join(repo, "apps/web/src/Legacy.tsx"));
    writeText(repo, ".github/workflows/new-upstream.yml", "name: Upstream\n");
    writeText(repo, "apps/web/src/i18n/translations/it.json", '{\n  "a": "A"\n}\n');
    writeText(
      repo,
      UPSTREAM_MIGRATIONS_PATH,
      'const migrationEntries = [\n  [1, "Init", Migration0001],\n  [2, "NextStep", Migration0002],\n] as const;\n',
    );
    writeText(repo, UPSTREAM_ORCHESTRATOR_PATH, "export const orch = 2;\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "fix(security): harden CVE-2026-9999 in http server"]);

    // Fork trunk branch: conflicting edits + dirty untracked file to prove zero working-tree mutation.
    git(repo, ["checkout", "trunk"]);
    writeText(repo, "apps/server/src/http.ts", "export const port = 3773;\n");
    writeText(repo, "apps/web/src/Legacy.tsx", "export const legacy = 2;\n");
    writeText(repo, UPSTREAM_ORCHESTRATOR_PATH, "export const orch = 99;\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "fork changes"]);

    writeText(repo, "UNTRACKED_SENTINEL.txt", "untouched\n");
    const statusBefore = git(repo, ["status", "--porcelain"]);

    const report = runUpstreamScout({
      repoRoot: repo,
      trunkRef: "trunk",
      upstreamRef: "upstream",
      fetch: false,
    });

    expect(git(repo, ["status", "--porcelain"])).toBe(statusBefore);
    expect(report.behind).toBe(1);
    expect(report.ahead).toBe(1);
    expect(report.mergeTreeStatus).toBe("conflicts");
    expect(report.conflicts.total).toBe(3);
    expect(report.conflicts.byKind).toEqual({ content: 2, "modify/delete": 1 });
    expect(report.risks.newUpstreamWorkflows).toEqual([".github/workflows/new-upstream.yml"]);
    expect(report.risks.newI18nLocales).toEqual(["apps/web/src/i18n/translations/it.json"]);
    expect(report.risks.migrations.addedMigrations).toEqual([{ id: 2, name: "NextStep" }]);
    expect(report.risks.migrations.touchedFork).toBe(false);
    expect(report.risks.orchestrator.conflicted).toBe(true);
    expect(report.risks.securityCommits).toHaveLength(1);
    expect(report.risks.brandAnchors.status).toBe("checked");
    if (report.risks.brandAnchors.status === "checked") {
      expect(report.risks.brandAnchors.driftCount).toBe(1);
    }
    expect(report.attention.level).toBe("attention");

    const markdown = formatScoutMarkdown(report);
    expect(markdown).toContain("# Upstream Sync Scout (ATTENTION)");
    expect(markdown).toContain(".github/workflows/new-upstream.yml");
    expect(markdown).toContain("apps/web/src/i18n/translations/it.json");
  });

  it("reports conflicted brand-targeted files as conflicted (never false-OK or false drift), reads brand.json from trunk ref, and renders custom megaSweepMinFiles", () => {
    const repo = initTempRepo();
    writeText(
      repo,
      "apps/server/src/mcp.ts",
      'export const name = "T3 Code";\nexport const v = 1;\n',
    );
    writeText(
      repo,
      "brand/brand.json",
      JSON.stringify({
        patches: [{ file: "apps/server/src/mcp.ts", find: 'name = "T3 Code"', replace: "x" }],
        protect: [],
        sentinels: [{ file: "apps/server/src/mcp.ts", text: '"T3 Code"' }],
      }),
    );
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "base"]);

    git(repo, ["checkout", "-b", "upstream"]);
    writeText(
      repo,
      "apps/server/src/mcp.ts",
      'export const name = "T3 Code";\nexport const v = 2;\n',
    );
    NodeFS.rmSync(NodePath.join(repo, "brand/brand.json"));
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "upstream edits"]);

    git(repo, ["checkout", "trunk"]);
    writeText(
      repo,
      "apps/server/src/mcp.ts",
      'export const name = "T3 Code";\nexport const v = 3;\n',
    );
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "fork edits"]);

    // Check out upstream (where brand/brand.json does not exist in working tree) to prove ref-purity.
    git(repo, ["checkout", "upstream"]);

    const report = runUpstreamScout({
      repoRoot: repo,
      trunkRef: "trunk",
      upstreamRef: "upstream",
      fetch: false,
      megaSweepMinFiles: 12,
    });

    expect(report.risks.megaSweepThreshold).toBe(12);
    expect(report.risks.brandAnchors.status).toBe("conflicted");
    if (report.risks.brandAnchors.status === "skipped") return;
    expect(report.risks.brandAnchors.patchesOk).toBe(0);
    expect(report.risks.brandAnchors.sentinelsOk).toBe(0);
    expect(report.risks.brandAnchors.driftCount).toBe(0);
    expect(report.risks.brandAnchors.conflictedCount).toBe(2);
    expect(report.risks.brandAnchors.conflictedFiles).toEqual([
      {
        file: "apps/server/src/mcp.ts",
        status: "conflicted",
        kinds: ["patch", "sentinel"],
        anchorCount: 2,
      },
    ]);

    const markdown = formatScoutMarkdown(report);
    expect(markdown).toContain("Mega-sweeps (>=12 files):");
    expect(markdown).toContain(
      "[conflicted] `apps/server/src/mcp.ts` (patch, sentinel, 2 anchors)",
    );
  });

  it("reports a clean zero-conflict merge in a temp git repo", () => {
    const repo = initTempRepo();
    writeText(repo, "a.ts", "export const a = 1;\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "base"]);

    git(repo, ["checkout", "-b", "upstream"]);
    writeText(repo, "b.ts", "export const b = 2;\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "feat: add b"]);

    git(repo, ["checkout", "trunk"]);
    writeText(repo, "c.ts", "export const c = 3;\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "feat: add c"]);

    const report = runUpstreamScout({
      repoRoot: repo,
      trunkRef: "trunk",
      upstreamRef: "upstream",
      fetch: false,
    });

    expect(report.mergeTreeStatus).toBe("clean");
    expect(report.conflicts.total).toBe(0);
    expect(report.attention.level).toBe("quiet");
    expect(formatScoutMarkdown(report)).toContain("Clean merge (0 conflicts).");
  });
});
