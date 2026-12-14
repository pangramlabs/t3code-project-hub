// oxlint-disable effecttsgo/node-builtin-import -- Builds release directories on disk for the check to read.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { updateFeedProblems } from "./update-feed-check.ts";

const ZIP = "B3-Project-Hub-0.1.13-hub.2-arm64-mac.zip";
const DMG = "B3-Project-Hub-0.1.13-hub.2-arm64.dmg";
const dirs: Array<string> = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

/** A release directory holding `files`, with a feed listing `listed` by their real hashes. */
function release(files: ReadonlyArray<string>, listed: ReadonlyArray<string>): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "update-feed-check-"));
  dirs.push(dir);
  for (const file of files) NodeFS.writeFileSync(NodePath.join(dir, file), file);
  const sha512 = (file: string) =>
    NodeCrypto.createHash("sha512")
      .update(NodeFS.existsSync(NodePath.join(dir, file)) ? file : "")
      .digest("base64");
  NodeFS.writeFileSync(
    NodePath.join(dir, "latest-mac.yml"),
    [
      "version: 0.1.13-hub.2",
      "files:",
      ...listed.flatMap((file) => [
        `  - url: ${file}`,
        `    sha512: ${sha512(file)}`,
        "    size: 1",
      ]),
      `path: ${listed[0] ?? ""}`,
      "",
    ].join("\n"),
  );
  return dir;
}

describe("updateFeedProblems", () => {
  it("passes a feed with its zip, DMG and both blockmaps", () => {
    const dir = release([ZIP, DMG, `${ZIP}.blockmap`, `${DMG}.blockmap`], [ZIP, DMG]);
    expect(updateFeedProblems(dir, "latest-mac.yml")).toEqual([]);
  });

  it("fails a feed that lists only the DMG", () => {
    const dir = release([ZIP, DMG, `${ZIP}.blockmap`, `${DMG}.blockmap`], [DMG]);
    expect(updateFeedProblems(dir, "latest-mac.yml")).toEqual([
      "latest-mac.yml lists no .zip, the file electron-updater installs on macOS.",
    ]);
  });

  it("fails a release missing either blockmap", () => {
    expect(
      updateFeedProblems(release([ZIP, DMG, `${DMG}.blockmap`], [ZIP, DMG]), "latest-mac.yml"),
    ).toEqual([`${ZIP}.blockmap is missing.`]);
    expect(
      updateFeedProblems(release([ZIP, DMG, `${ZIP}.blockmap`], [ZIP, DMG]), "latest-mac.yml"),
    ).toEqual([`${DMG}.blockmap is missing.`]);
  });

  it("fails a release with no DMG or a listed file that did not ship", () => {
    expect(updateFeedProblems(release([ZIP, `${ZIP}.blockmap`], [ZIP]), "latest-mac.yml")).toEqual([
      "No .dmg was built.",
    ]);
    expect(
      updateFeedProblems(release([DMG, `${DMG}.blockmap`], [ZIP, DMG]), "latest-mac.yml"),
    ).toEqual([`${ZIP}, listed in latest-mac.yml, is missing.`, "No .zip was built."]);
  });

  it("fails a file whose hash differs from the feed's", () => {
    const dir = release([ZIP, DMG, `${ZIP}.blockmap`, `${DMG}.blockmap`], [ZIP, DMG]);
    NodeFS.writeFileSync(NodePath.join(dir, ZIP), "changed");
    expect(updateFeedProblems(dir, "latest-mac.yml")).toEqual([
      `${ZIP} does not match its sha512 in latest-mac.yml.`,
    ]);
  });
});
