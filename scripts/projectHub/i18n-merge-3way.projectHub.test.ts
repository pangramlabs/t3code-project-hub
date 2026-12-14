// oxlint-disable effecttsgo/node-builtin-import -- Builds tiny throwaway git repos to test --resolve-git against real unmerged index stages.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  formatI18nCatalog,
  isI18nCatalogPath,
  main,
  mergeI18nCatalogs,
  parseI18nCatalog,
  resolveGitUnmergedI18n,
  type CatalogObject,
} from "./i18n-merge-3way.ts";

const tempDirs: Array<string> = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: ReadonlyArray<string>, allowFailure = false): string {
  const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.error) throw result.error;
  if (!allowFailure && result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

function writeCatalog(root: string, relPath: string, catalog: CatalogObject): void {
  const fullPath = NodePath.join(root, relPath);
  NodeFS.mkdirSync(NodePath.dirname(fullPath), { recursive: true });
  NodeFS.writeFileSync(fullPath, formatI18nCatalog(catalog), "utf8");
}

function initTempRepo(): string {
  const dir = makeTempDir("i18n-merge-3way-");
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    NodeFS.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("isI18nCatalogPath", () => {
  it("matches web, mobile, and desktop translation JSON catalogs only", () => {
    expect(isI18nCatalogPath("apps/web/src/i18n/translations/en.json")).toBe(true);
    expect(isI18nCatalogPath("apps/mobile/src/i18n/translations/pt-BR.json")).toBe(true);
    expect(isI18nCatalogPath("apps/desktop/src/i18n/translations/de.json")).toBe(true);
    expect(isI18nCatalogPath("apps/marketing/src/i18n/en.json")).toBe(false);
    expect(isI18nCatalogPath("apps/web/src/i18n/translations/nested/en.json")).toBe(false);
  });
});

describe("mergeI18nCatalogs", () => {
  it("preserves theirs key order verbatim and appends fork-only keys in ours relative order", () => {
    const base = { a: "A", b: "B" };
    const ours = { b: "B", a: "A", forkTwo: "Fork 2", forkOne: "Fork 1" };
    const theirs = { zNew: "Z", b: "B", a: "A" };

    const result = mergeI18nCatalogs(base, ours, theirs);
    expect(result.collisions).toEqual([]);
    expect(Object.keys(result.merged)).toEqual(["zNew", "b", "a", "forkTwo", "forkOne"]);
    expect(result.stats.forkOnlyKeys).toBe(2);
  });

  it("applies one-sided edits including nested GT array/object values cleanly", () => {
    const base: CatalogObject = {
      plain: "Old",
      tpl: ["Version ", ["version"]],
      bothSame: "Before",
    };
    const ours: CatalogObject = {
      plain: "Fork edit",
      tpl: ["Version ", ["version"]],
      bothSame: "Agreed",
    };
    const theirs: CatalogObject = {
      plain: "Old",
      tpl: ["Release ", ["version"], "!"],
      bothSame: "Agreed",
    };

    const result = mergeI18nCatalogs(base, ours, theirs);
    expect(result.collisions).toEqual([]);
    expect(result.merged).toEqual({
      plain: "Fork edit",
      tpl: ["Release ", ["version"], "!"],
      bothSame: "Agreed",
    });
    expect(result.stats.oursEditsApplied).toBe(1);
    expect(result.stats.theirsEditsApplied).toBe(1);
  });

  it("applies clean one-sided deletions without flagging collisions", () => {
    const base = { keep: "K", dropOurs: "O", dropTheirs: "T", dropBoth: "B" };
    const ours = { keep: "K", dropTheirs: "T" };
    const theirs = { keep: "K", dropOurs: "O" };

    const result = mergeI18nCatalogs(base, ours, theirs);
    expect(result.collisions).toEqual([]);
    expect(result.merged).toEqual({ keep: "K" });
    expect(result.stats.deletedKeys).toBe(3);
  });

  it("records modify/delete collisions when one side edits a key the other side deleted", () => {
    const base = { editedInOurs: "v1", editedInTheirs: "v1" };
    const ours = { editedInOurs: "v2-ours" };
    const theirs = { editedInTheirs: "v2-theirs" };

    const defaultRes = mergeI18nCatalogs(base, ours, theirs);
    expect(defaultRes.collisions).toEqual([
      {
        kind: "modify-delete",
        key: "editedInTheirs",
        modifiedSide: "theirs",
        deletedSide: "ours",
        base: "v1",
        modifiedValue: "v2-theirs",
      },
      {
        kind: "modify-delete",
        key: "editedInOurs",
        modifiedSide: "ours",
        deletedSide: "theirs",
        base: "v1",
        modifiedValue: "v2-ours",
      },
    ]);
    // Default (ours) keeps ours's edit and honors ours's deletion.
    expect(defaultRes.merged).toEqual({ editedInOurs: "v2-ours" });

    const preferTheirs = mergeI18nCatalogs(base, ours, theirs, { prefer: "theirs" });
    expect(preferTheirs.collisions).toHaveLength(2);
    expect(preferTheirs.merged).toEqual({ editedInTheirs: "v2-theirs" });
  });

  it("records value-conflict collisions on divergent edits and honors prefer option", () => {
    const base = { shared: "v1" };
    const ours = { shared: "v-ours", addedBoth: "ours-new" };
    const theirs = { shared: "v-theirs", addedBoth: "theirs-new" };

    const preferOurs = mergeI18nCatalogs(base, ours, theirs, { prefer: "ours" });
    expect(preferOurs.collisions).toEqual([
      { kind: "value-conflict", key: "shared", base: "v1", ours: "v-ours", theirs: "v-theirs" },
      {
        kind: "value-conflict",
        key: "addedBoth",
        base: undefined,
        ours: "ours-new",
        theirs: "theirs-new",
      },
    ]);
    expect(preferOurs.merged).toEqual({ shared: "v-ours", addedBoth: "ours-new" });

    const preferTheirs = mergeI18nCatalogs(base, ours, theirs, { prefer: "theirs" });
    expect(preferTheirs.merged).toEqual({ shared: "v-theirs", addedBoth: "theirs-new" });
  });
});

function vpFmtCheck(filePath: string): NodeChildProcess.SpawnSyncReturns<string> {
  const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
  const bin = NodePath.join(
    repoRoot,
    "node_modules",
    ".bin",
    NodePath.sep === "\\" ? "vp.cmd" : "vp",
  );
  return NodeChildProcess.spawnSync(bin, ["fmt", "--check", "--", filePath], {
    cwd: repoRoot,
    encoding: "utf8",
  });
}

describe("CLI file mode and --resolve-git", () => {
  it("formats written merged catalogs with oxfmt so short GT arrays match vp fmt --check", () => {
    const dir = makeTempDir("i18n-fmt-");
    const basePath = NodePath.join(dir, "base.json");
    const oursPath = NodePath.join(dir, "ours.json");
    const theirsPath = NodePath.join(dir, "theirs.json");
    const outPath = NodePath.join(dir, "out.json");
    const base: CatalogObject = { a: ["Thread on ", ["machine"]] };
    const ours: CatalogObject = {
      a: ["Thread on ", ["machine"]],
      forkGreeting: ["Hello", " ", { v: "name" }],
    };
    const theirs: CatalogObject = {
      a: ["Thread on ", ["machine"]],
      b: [["organization"], " manages updates."],
    };
    NodeFS.writeFileSync(basePath, formatI18nCatalog(base));
    NodeFS.writeFileSync(oursPath, formatI18nCatalog(ours));
    NodeFS.writeFileSync(theirsPath, formatI18nCatalog(theirs));

    expect(
      main(["--base", basePath, "--ours", oursPath, "--theirs", theirsPath, "--out", outPath]),
    ).toBe(0);

    const written = NodeFS.readFileSync(outPath, "utf8");
    expect(written).toContain('"a": ["Thread on ", ["machine"]]');
    expect(written).toContain('"b": [["organization"], " manages updates."]');
    expect(parseI18nCatalog(written, "out")).toEqual({
      a: ["Thread on ", ["machine"]],
      b: [["organization"], " manages updates."],
      forkGreeting: ["Hello", " ", { v: "name" }],
    });
    expect(vpFmtCheck(outPath).status).toBe(0);
  });

  it("fails closed on collisions without --prefer and succeeds when --prefer is passed", () => {
    const dir = makeTempDir("i18n-cli-");
    const basePath = NodePath.join(dir, "base.json");
    const oursPath = NodePath.join(dir, "ours.json");
    const theirsPath = NodePath.join(dir, "theirs.json");
    const outPath = NodePath.join(dir, "out.json");
    NodeFS.writeFileSync(basePath, formatI18nCatalog({ k: "base" }));
    NodeFS.writeFileSync(oursPath, formatI18nCatalog({ k: "ours" }));
    NodeFS.writeFileSync(theirsPath, formatI18nCatalog({ k: "theirs" }));

    expect(
      main(["--base", basePath, "--ours", oursPath, "--theirs", theirsPath, "--out", outPath]),
    ).toBe(1);
    expect(NodeFS.existsSync(outPath)).toBe(false);

    expect(
      main([
        "--base",
        basePath,
        "--ours",
        oursPath,
        "--theirs",
        theirsPath,
        "--out",
        outPath,
        "--prefer",
        "theirs",
      ]),
    ).toBe(0);
    expect(parseI18nCatalog(NodeFS.readFileSync(outPath, "utf8"), "out")).toEqual({ k: "theirs" });
  });

  it("resolves clean unmerged catalogs with --resolve-git --stage while leaving true collisions unstaged", () => {
    const repo = initTempRepo();
    const cleanPath = "apps/web/src/i18n/translations/en.json";
    const collisionPath = "apps/mobile/src/i18n/translations/de.json";

    writeCatalog(repo, cleanPath, { a: "A", b: "B" });
    writeCatalog(repo, collisionPath, { greeting: "Hallo" });
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "base"]);

    git(repo, ["checkout", "-b", "upstream"]);
    writeCatalog(repo, cleanPath, { zUpstream: "Z", a: "A", b: "B2" });
    writeCatalog(repo, collisionPath, { greeting: "Hallo Welt" });
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "upstream edits"]);

    git(repo, ["checkout", "main"]);
    writeCatalog(repo, cleanPath, { a: "A", b: "B", forkKey: "Hub" });
    writeCatalog(repo, collisionPath, { greeting: "Servus" });
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "fork edits"]);

    // Trigger real git merge conflicts on both catalogs.
    git(repo, ["merge", "--no-commit", "--no-ff", "upstream"], true);

    const exitCode = main(["--resolve-git", "--stage", "--repo", repo]);
    expect(exitCode).toBe(1);

    const mergedClean = parseI18nCatalog(
      NodeFS.readFileSync(NodePath.join(repo, cleanPath), "utf8"),
      cleanPath,
    );
    expect(Object.keys(mergedClean)).toEqual(["zUpstream", "a", "b", "forkKey"]);
    expect(mergedClean).toEqual({ zUpstream: "Z", a: "A", b: "B2", forkKey: "Hub" });

    // Clean file was formatted and staged; collision file stays unmerged in git index.
    expect(vpFmtCheck(NodePath.join(repo, cleanPath)).status).toBe(0);
    const remainingUnmerged = git(repo, ["diff", "--name-only", "--diff-filter=U"])
      .trim()
      .split("\n")
      .filter(Boolean);
    expect(remainingUnmerged).toEqual([collisionPath]);

    // Fails closed before staging if formatting fails.
    expect(() =>
      resolveGitUnmergedI18n({
        repoRoot: repo,
        stage: true,
        check: false,
        prefer: "theirs",
        formatFiles: () => {
          throw new Error("formatter unavailable");
        },
      }),
    ).toThrow("formatter unavailable");
    expect(git(repo, ["diff", "--name-only", "--diff-filter=U"]).trim()).toBe(collisionPath);

    // Passing --prefer resolves the remaining collision cleanly.
    const secondSummary = resolveGitUnmergedI18n({
      repoRoot: repo,
      stage: true,
      check: false,
      prefer: "theirs",
    });
    expect(secondSummary.resolvedWithPreferCount).toBe(1);
    expect(secondSummary.collisionFileCount).toBe(0);
    expect(
      parseI18nCatalog(
        NodeFS.readFileSync(NodePath.join(repo, collisionPath), "utf8"),
        collisionPath,
      ),
    ).toEqual({ greeting: "Hallo Welt" });
    expect(git(repo, ["diff", "--name-only", "--diff-filter=U"]).trim()).toBe("");
  });
});
