#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot maintainer check around `gh`; synchronous Node APIs keep it small.
//
// Keeps every upstream workflow disabled on the fork, so outside PRs, issues, comments and
// schedules never run upstream's workflows against our secrets and tokens. Upstream's files stay
// in the tree untouched (deleting them would conflict on almost every upstream rebase); GitHub's
// per-workflow disabled state is what stops them. Fork workflows are named hub-*.yml and stay
// enabled. Run it after every `sync-upstream --push`: a workflow upstream added arrives enabled.
//
//   node scripts/projectHub/workflow-lockdown.ts [--repo owner/name] [--ref main] [--check | --apply]
//
// Without --apply it changes nothing and exits 1 while any upstream workflow is enabled.
import * as NodeChildProcess from "node:child_process";

import { PERSONAL_FORK_DEFAULT_REPO } from "./fork-safety.ts";

const WORKFLOW_DIR = ".github/workflows/";

export interface RepoWorkflow {
  readonly id: string;
  readonly path: string;
  readonly state: string;
}

export interface WorkflowLockdownPlan {
  readonly toDisable: ReadonlyArray<RepoWorkflow>;
  /** Upstream workflow files on the ref that GitHub has not registered yet, so cannot be disabled yet. */
  readonly unregistered: ReadonlyArray<string>;
}

export function isForkWorkflowPath(path: string): boolean {
  return /^\.github\/workflows\/hub-[^/]+\.ya?ml$/u.test(path);
}

function isUpstreamWorkflowPath(path: string): boolean {
  return /^\.github\/workflows\/[^/]+\.ya?ml$/u.test(path) && !isForkWorkflowPath(path);
}

export function planWorkflowLockdown(
  workflows: ReadonlyArray<RepoWorkflow>,
  treePaths: ReadonlyArray<string>,
): WorkflowLockdownPlan {
  const registered = new Set(workflows.map((workflow) => workflow.path));
  return {
    toDisable: workflows.filter(
      (workflow) => workflow.state === "active" && isUpstreamWorkflowPath(workflow.path),
    ),
    unregistered: treePaths.filter((path) => isUpstreamWorkflowPath(path) && !registered.has(path)),
  };
}

/** Upstream workflow files a rebase added or renamed in, from `git diff --name-status -z`. */
export function parseArrivedUpstreamWorkflows(nameStatusZ: string): ReadonlyArray<string> {
  const fields = nameStatusZ.split("\0").filter((field) => field.length > 0);
  const arrived: Array<string> = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index] ?? "";
    // Renames and copies carry the old path before the new one.
    const pathCount = status.startsWith("R") || status.startsWith("C") ? 2 : 1;
    const path = fields[index + pathCount] ?? "";
    if (/^[ARC]/u.test(status) && isUpstreamWorkflowPath(path)) arrived.push(path);
    index += pathCount + 1;
  }
  return arrived;
}

function parseArgs(
  argv: ReadonlyArray<string>,
): { readonly repo: string; readonly ref: string; readonly apply: boolean } | { error: string } {
  let repo = PERSONAL_FORK_DEFAULT_REPO;
  let ref = "main";
  let apply = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--check") continue;
    if (arg === "--apply") apply = true;
    else if (arg === "--repo" || arg === "--ref") {
      const value = argv[index + 1];
      if (!value || value.startsWith("-")) return { error: `Missing value for ${arg}.` };
      if (arg === "--repo") repo = value;
      else ref = value;
      index += 1;
    } else return { error: `Unknown argument ${arg}.` };
  }
  if (!/^[\w.-]+\/[\w.-]+$/u.test(repo))
    return { error: `--repo must be owner/name, got ${repo}.` };
  if (apply && argv.includes("--check")) return { error: "Choose either --check or --apply." };
  return { repo, ref, apply };
}

function gh(args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("gh", args, { encoding: "utf8" });
}

function main(argv: ReadonlyArray<string>): number {
  const args = parseArgs(argv);
  if ("error" in args) {
    console.error(`workflow-lockdown: ${args.error}`);
    return 2;
  }
  const workflows = gh([
    "api",
    "--paginate",
    `repos/${args.repo}/actions/workflows?per_page=100`,
    "--jq",
    ".workflows[] | [.id, .state, .path] | @tsv",
  ])
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const [id = "", state = "", path = ""] = line.split("\t");
      return { id, state, path };
    });
  const treePaths = gh([
    "api",
    `repos/${args.repo}/contents/${WORKFLOW_DIR}?ref=${encodeURIComponent(args.ref)}`,
    "--jq",
    '.[] | select(.type == "file") | .path',
  ])
    .split("\n")
    .filter((line) => line.length > 0);

  const plan = planWorkflowLockdown(workflows, treePaths);
  for (const workflow of plan.toDisable) {
    if (args.apply) {
      gh(["api", "-X", "PUT", `repos/${args.repo}/actions/workflows/${workflow.id}/disable`]);
      console.log(`Disabled ${workflow.path}`);
    } else {
      console.log(`Enabled upstream workflow ${workflow.path}`);
      console.log(`  gh workflow disable ${workflow.id} -R ${args.repo}`);
    }
  }
  for (const path of plan.unregistered) {
    console.log(`${path} is on ${args.ref} but GitHub has not registered it yet; rerun shortly.`);
  }
  const ok = (args.apply || plan.toDisable.length === 0) && plan.unregistered.length === 0;
  if (ok) console.log(`Only hub-* workflows are enabled on ${args.repo}.`);
  return ok ? 0 : 1;
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
