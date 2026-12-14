#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot CI step helper; synchronous Node APIs keep it small.
//
// Fails a personal desktop release whose update feed electron-updater could not install from:
//
//   node scripts/projectHub/update-feed-check.ts <release dir> <feed file>
//
// macOS installs the zip the feed names, so a feed listing only the DMG offers an update that
// never installs. Each zip and DMG ships its blockmap, which differential downloads read, and
// every file the feed names matches the sha512 it records.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** The problems that keep `feed` in `dir` from installing; empty when it is complete. */
export function updateFeedProblems(dir: string, feed: string): ReadonlyArray<string> {
  const entries = [
    ...NodeFS.readFileSync(NodePath.join(dir, feed), "utf8").matchAll(
      /^\s*- url: (\S+)\n\s*sha512: (\S+)$/gm,
    ),
  ].map(([, url = "", sha512 = ""]) => ({ url, sha512 }));
  if (entries.length === 0) return [`${feed} lists no files.`];

  const problems: Array<string> = [];
  if (!entries.some(({ url }) => url.endsWith(".zip"))) {
    problems.push(`${feed} lists no .zip, the file electron-updater installs on macOS.`);
  }
  for (const { url, sha512 } of entries) {
    const path = NodePath.join(dir, url);
    if (!NodeFS.existsSync(path)) {
      problems.push(`${url}, listed in ${feed}, is missing.`);
      continue;
    }
    const actual = NodeCrypto.createHash("sha512")
      .update(NodeFS.readFileSync(path))
      .digest("base64");
    if (actual !== sha512) problems.push(`${url} does not match its sha512 in ${feed}.`);
  }
  const installers = NodeFS.readdirSync(dir).filter((file) => /\.(zip|dmg)$/.test(file));
  for (const kind of [".zip", ".dmg"]) {
    if (!installers.some((file) => file.endsWith(kind))) problems.push(`No ${kind} was built.`);
  }
  for (const file of installers) {
    if (!NodeFS.existsSync(NodePath.join(dir, `${file}.blockmap`))) {
      problems.push(`${file}.blockmap is missing.`);
    }
  }
  return problems;
}

if (import.meta.main) {
  const [dir, feed] = process.argv.slice(2);
  if (dir === undefined || feed === undefined) {
    console.log("::error::usage: update-feed-check.ts <release dir> <feed file>");
    process.exitCode = 1;
  } else {
    const problems = updateFeedProblems(dir, feed);
    for (const problem of problems) console.log(`::error::${problem}`);
    if (problems.length === 0) console.log(`${feed}: every listed file, zip and blockmap ships.`);
    process.exitCode = problems.length === 0 ? 0 : 1;
  }
}
