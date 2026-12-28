import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { clerkFrontendApiHostnameFromPublishableKey } from "@t3tools/shared/relayAuth";
import { isT3RelayUrl, normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";

export { isT3RelayUrl } from "@t3tools/shared/relayUrl";

export const UPSTREAM_REPO_SLUG = "pingdotgg/t3code";
export const PERSONAL_FORK_DEFAULT_REPO = "pangramlabs/t3code-project-hub";
export const OFFICIAL_T3_RELAY_URL = "https://relay.t3.codes";
export const OFFICIAL_T3_HOSTED_APP_URL = "https://app.t3.codes";
/** T3 Connect's official production Clerk Frontend API and CLI OAuth client. */
export const OFFICIAL_T3_CLERK_FRONTEND_API = "clerk.t3.codes";
export const OFFICIAL_T3_CLERK_CLI_OAUTH_CLIENT_ID = "hzxSgY2cH10sDU2r";
export const OFFICIAL_T3_APPLE_TEAM_ID = "ARK85ZXQ4Z";
export const OFFICIAL_T3_TELEMETRY_KEY = "phc_XOWci4oZP4VvLiEyrFqkFjP4CZn55mjYYBMREK5Wd6m";
export const REQUIRED_DISABLED_REMOTE = "origin";

export const SENSITIVE_CHECK_ENV_VARS = [
  "T3CODE_PORT",
  "T3CODE_DEV_AUTH_TOKEN",
  "VITE_DEV_SERVER_URL",
] as const;

export const T3_CONNECT_ENV_VARS = [
  "T3CODE_CLERK_PUBLISHABLE_KEY",
  "T3CODE_CLERK_JWT_TEMPLATE",
  "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
  "T3CODE_RELAY_URL",
] as const;

const canonicalHost = (host: string) => host.toLowerCase().replace(/\.+$/u, "");

/**
 * The Clerk Frontend API host a publishable key encodes (`pk_<env>_<base64(host + "$")>`),
 * decoded with the clients' own parser so a port, case or trailing dot cannot hide T3's host.
 */
export function clerkPublishableKeyHost(key: string): string | undefined {
  const trimmed = key.trim();
  if (!/^pk_(?:live|test)_[A-Za-z0-9+/]+={0,2}$/u.test(trimmed)) return undefined;
  let host: string;
  try {
    host = canonicalHost(clerkFrontendApiHostnameFromPublishableKey(trimmed));
  } catch {
    return undefined;
  }
  return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(host) ? host : undefined;
}

export function isT3ClerkPublishableKey(
  key: string,
  extraKeys: ReadonlyArray<string | undefined> = [],
): boolean {
  const host = clerkPublishableKeyHost(key);
  if (host === undefined) return false;
  if (
    host === OFFICIAL_T3_CLERK_FRONTEND_API ||
    host === "t3.codes" ||
    host.endsWith(".t3.codes")
  ) {
    return true;
  }
  return extraKeys.some((other) => other !== undefined && clerkPublishableKeyHost(other) === host);
}

/** A self-hosted relay's Clerk key must decode to a Frontend API host, and not to T3's. */
export function validateSelfHostedClerkKey(
  key: string,
  extraT3Keys: ReadonlyArray<string | undefined> = [],
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  if (clerkPublishableKeyHost(key) === undefined) {
    return { ok: false, error: "is not a Clerk publishable key." };
  }
  if (isT3ClerkPublishableKey(key, extraT3Keys)) {
    return { ok: false, error: "is T3's Clerk instance. Use our relay's Clerk application." };
  }
  return { ok: true };
}

/** A self-hosted relay must be an https origin the clients accept, and not T3's relay. */
export function validateSelfHostedRelayUrl(
  value: string,
  extraT3RelayUrls: ReadonlyArray<string | undefined> = [],
): { readonly ok: true; readonly origin: string } | { readonly ok: false; readonly error: string } {
  if (isT3RelayUrl(value, extraT3RelayUrls)) {
    return {
      ok: false,
      error: `"${value}" is T3's relay (${OFFICIAL_T3_RELAY_URL}), not a self-hosted one.`,
    };
  }
  const origin = normalizeSecureRelayUrl(value);
  if (origin === null) {
    return {
      ok: false,
      error: `"${value}" is not an https origin. Use https://host[:port] with no path, query, fragment or credentials.`,
    };
  }
  return { ok: true, origin };
}

const GITHUB_HOSTS: ReadonlySet<string> = new Set(["github.com", "ssh.github.com"]);
const APPROVED_GITHUB_SCHEMES: ReadonlySet<string> = new Set(["https:", "http:", "ssh:", "git:"]);
const REPO_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/u;
const BARE_OWNER_REPO_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u;

export interface PlannedCommand {
  readonly label: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly unsetEnv?: ReadonlyArray<string>;
  readonly setEnv?: Readonly<Record<string, string>>;
}

export interface GitUrlRewriteRule {
  readonly kind: "insteadOf" | "pushInsteadOf";
  readonly base: string;
  readonly prefix: string;
}

export interface RemoteSafetyInput {
  readonly upstreamRemote: string;
  readonly upstreamFetchUrl: string | undefined;
  readonly upstreamPushUrls: ReadonlyArray<string>;
  readonly upstreamExplicitPushUrls?: ReadonlyArray<string>;
  readonly originPushUrls?: ReadonlyArray<string>;
  readonly originExplicitPushUrls?: ReadonlyArray<string>;
  readonly forkRemote: string;
  readonly forkPushUrls: ReadonlyArray<string>;
  readonly requireForkRemote: boolean;
  readonly requireSingleForkPushUrl?: boolean;
  readonly approvedForkRepo?: string;
  readonly approvedForkPushUrls?: ReadonlyArray<string>;
  readonly urlRewriteRules?: ReadonlyArray<GitUrlRewriteRule>;
  readonly urlRewriteInspectionError?: string;
}

export interface RemoteSafetyReport {
  readonly ok: boolean;
  readonly errors: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
}

export interface InspectedGitRemotes {
  readonly upstreamFetchUrl: string | undefined;
  readonly upstreamPushUrls: ReadonlyArray<string>;
  readonly upstreamExplicitPushUrls: ReadonlyArray<string>;
  readonly originPushUrls: ReadonlyArray<string>;
  readonly originExplicitPushUrls: ReadonlyArray<string>;
  readonly forkPushUrls: ReadonlyArray<string>;
  readonly urlRewriteRules: ReadonlyArray<GitUrlRewriteRule>;
  readonly urlRewriteInspectionError?: string;
}

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function parseOwnerRepoPath(rawPath: string): string | undefined {
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    decoded = rawPath;
  }
  const segments = decoded
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (segments.length !== 2) return undefined;
  const owner = segments[0]!;
  const repo = segments[1]!.replace(/\.git$/iu, "");
  if (!owner || !repo) return undefined;
  if (!REPO_SEGMENT_PATTERN.test(owner) || !REPO_SEGMENT_PATTERN.test(repo)) return undefined;
  return `${owner}/${repo}`.toLowerCase();
}

export function parseGitHubRepoSlug(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;

  if (trimmed.includes("://")) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return undefined;
    }
    if (!APPROVED_GITHUB_SCHEMES.has(parsed.protocol.toLowerCase())) {
      return undefined;
    }
    const hostname = parsed.hostname.toLowerCase().replace(/\.$/u, "");
    if (!GITHUB_HOSTS.has(hostname)) return undefined;
    return parseOwnerRepoPath(parsed.pathname);
  }

  // Reject git remote helper syntax like `ext::...` before checking SCP syntax.
  if (trimmed.includes("::")) return undefined;

  const scpMatch = /^(?:[^@:/\s]+@)?([^:/\s]{2,}):(.+)$/u.exec(trimmed);
  if (!scpMatch) return undefined;
  const hostname = scpMatch[1]!.toLowerCase().replace(/\.$/u, "");
  if (!GITHUB_HOSTS.has(hostname)) return undefined;
  return parseOwnerRepoPath(scpMatch[2]!);
}

export function isBareOwnerRepoSlug(rawSlug: string): boolean {
  const trimmed = rawSlug.trim();
  if (!trimmed || /\.git$/iu.test(trimmed)) return false;
  if (!BARE_OWNER_REPO_PATTERN.test(trimmed)) return false;
  const [owner, repo] = trimmed.split("/");
  return (
    owner !== undefined &&
    repo !== undefined &&
    owner !== "." &&
    owner !== ".." &&
    repo !== "." &&
    repo !== ".."
  );
}

export function normalizeRepositorySlug(rawSlug: string): string | undefined {
  const trimmed = rawSlug.trim();
  if (!trimmed) return undefined;
  const fromUrl = parseGitHubRepoSlug(trimmed);
  if (fromUrl) return fromUrl;
  if (trimmed.includes("://") || trimmed.includes(":")) return undefined;
  return parseOwnerRepoPath(trimmed);
}

export function isUpstreamRepositoryUrl(rawUrl: string): boolean {
  return parseGitHubRepoSlug(rawUrl) === UPSTREAM_REPO_SLUG;
}

export function isUpstreamRepositorySlug(rawSlug: string): boolean {
  return normalizeRepositorySlug(rawSlug) === UPSTREAM_REPO_SLUG;
}

export function isApprovedForkUrl(
  rawUrl: string,
  approvedForkRepo: string = PERSONAL_FORK_DEFAULT_REPO,
  approvedForkPushUrls?: ReadonlyArray<string>,
): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || isUpstreamRepositoryUrl(trimmed)) return false;
  if (approvedForkPushUrls?.some((candidate) => candidate.trim() === trimmed)) {
    return true;
  }
  const actualSlug = parseGitHubRepoSlug(trimmed);
  const expectedSlug = normalizeRepositorySlug(approvedForkRepo);
  if (!actualSlug || !expectedSlug || expectedSlug === UPSTREAM_REPO_SLUG) {
    return false;
  }
  return actualSlug === expectedSlug;
}

export function parseGitUrlRewriteRules(stdout: string): ReadonlyArray<GitUrlRewriteRule> {
  const rules: Array<GitUrlRewriteRule> = [];
  for (const record of stdout.split("\0")) {
    if (record.length === 0) continue;
    const newlineIndex = record.indexOf("\n");
    if (newlineIndex === -1) continue;
    const key = record.slice(0, newlineIndex);
    const prefix = record.slice(newlineIndex + 1);
    const match = /^url\.([\s\S]*)\.(push)?insteadof$/iu.exec(key);
    if (!match) continue;
    rules.push({
      kind: match[2] ? "pushInsteadOf" : "insteadOf",
      base: match[1]!,
      prefix,
    });
  }
  return rules;
}

export function findMatchingUrlRewriteRules(
  rawUrl: string,
  rules: ReadonlyArray<GitUrlRewriteRule>,
): ReadonlyArray<GitUrlRewriteRule> {
  return rules.filter((rule) => rawUrl.startsWith(rule.prefix));
}

function normalizeUrlList(urls: ReadonlyArray<string> | undefined): ReadonlyArray<string> {
  if (!urls) return [];
  return urls.map((url) => url.trim()).filter((url) => url.length > 0);
}

function isSingleDisabledPushUrl(urls: ReadonlyArray<string>): boolean {
  return urls.length === 1 && urls[0] === "DISABLED";
}

function formatDisabledPushFix(remoteName: string): string {
  const quoted = shellQuote(remoteName);
  return `git config --unset-all ${shellQuote(`remote.${remoteName}.pushurl`)} ; git remote set-url --push ${quoted} DISABLED`;
}

export function evaluateRemoteSafety(input: RemoteSafetyInput): RemoteSafetyReport {
  const errors: Array<string> = [];
  const warnings: Array<string> = [];

  const upstreamRemote = input.upstreamRemote.trim();
  const forkRemote = input.forkRemote.trim();
  const upstreamFetchUrl = input.upstreamFetchUrl?.trim();
  const approvedForkRepo = (input.approvedForkRepo ?? PERSONAL_FORK_DEFAULT_REPO).trim();

  const upstreamEffective = normalizeUrlList(input.upstreamPushUrls);
  const upstreamExplicit =
    input.upstreamExplicitPushUrls !== undefined
      ? normalizeUrlList(input.upstreamExplicitPushUrls)
      : upstreamEffective;

  const originEffective =
    input.originPushUrls !== undefined
      ? normalizeUrlList(input.originPushUrls)
      : upstreamRemote === REQUIRED_DISABLED_REMOTE
        ? upstreamEffective
        : [];
  const originExplicit =
    input.originExplicitPushUrls !== undefined
      ? normalizeUrlList(input.originExplicitPushUrls)
      : upstreamRemote === REQUIRED_DISABLED_REMOTE
        ? upstreamExplicit
        : originEffective;

  const forkPushUrls = normalizeUrlList(input.forkPushUrls);
  const urlRewriteRules = input.urlRewriteRules ?? [];

  if (input.urlRewriteInspectionError) {
    errors.push(
      `Failed to inspect Git url.*.insteadOf / url.*.pushInsteadOf rewrite rules: ${input.urlRewriteInspectionError}`,
    );
  }

  const requireDisabled = (
    remoteName: string,
    effective: ReadonlyArray<string>,
    explicit: ReadonlyArray<string>,
  ) => {
    if (!isSingleDisabledPushUrl(effective) || !isSingleDisabledPushUrl(explicit)) {
      const effectiveSummary = effective.length > 0 ? JSON.stringify(effective) : "unset";
      const explicitSummary = explicit.length > 0 ? JSON.stringify(explicit) : "unset";
      errors.push(
        `Remote "${remoteName}" must have exactly one explicit, effective pushurl set to "DISABLED" (effective=${effectiveSummary}, explicit=${explicitSummary}). Fix with: ${formatDisabledPushFix(remoteName)}`,
      );
      return;
    }
    for (const rule of findMatchingUrlRewriteRules("DISABLED", urlRewriteRules)) {
      const rewrittenUrl = `${rule.base}${"DISABLED".slice(rule.prefix.length)}`;
      errors.push(
        `Git config rule url.${rule.base}.${rule.kind}=${JSON.stringify(rule.prefix)} matches disabled push sentinel "DISABLED" on remote "${remoteName}" (would rewrite to "${rewrittenUrl}"). Remove that rewrite rule.`,
      );
    }
  };

  requireDisabled(REQUIRED_DISABLED_REMOTE, originEffective, originExplicit);
  if (upstreamRemote !== REQUIRED_DISABLED_REMOTE) {
    requireDisabled(upstreamRemote, upstreamEffective, upstreamExplicit);
  }

  if (forkRemote === REQUIRED_DISABLED_REMOTE) {
    errors.push(
      `Fork remote "${forkRemote}" cannot be "${REQUIRED_DISABLED_REMOTE}"; "${REQUIRED_DISABLED_REMOTE}" must remain a disabled read-only upstream remote.`,
    );
  } else if (forkRemote === upstreamRemote) {
    errors.push(
      `Fork remote "${forkRemote}" must be distinct from upstream remote "${upstreamRemote}".`,
    );
  }

  if (isUpstreamRepositorySlug(approvedForkRepo)) {
    errors.push(`Approved fork repository cannot be upstream "${UPSTREAM_REPO_SLUG}".`);
  }

  if (input.requireForkRemote && forkPushUrls.length === 0) {
    errors.push(
      `Fork remote "${forkRemote}" is not configured. Add it with: git remote add ${shellQuote(forkRemote)} https://github.com/${PERSONAL_FORK_DEFAULT_REPO}.git`,
    );
  }

  for (const pushUrl of forkPushUrls) {
    if (isUpstreamRepositoryUrl(pushUrl)) {
      errors.push(
        `Refusing to target upstream repository ${UPSTREAM_REPO_SLUG} via remote "${forkRemote}" (${pushUrl}). Point "${forkRemote}" at your private fork (for example https://github.com/${PERSONAL_FORK_DEFAULT_REPO}.git).`,
      );
    } else if (!isApprovedForkUrl(pushUrl, approvedForkRepo, input.approvedForkPushUrls)) {
      errors.push(
        `Refusing unapproved push destination on remote "${forkRemote}" (${pushUrl}). Every push destination must target approved fork "${approvedForkRepo}".`,
      );
    }
    for (const rule of findMatchingUrlRewriteRules(pushUrl, urlRewriteRules)) {
      const rewrittenUrl = `${rule.base}${pushUrl.slice(rule.prefix.length)}`;
      errors.push(
        `Git config rule url.${rule.base}.${rule.kind}=${JSON.stringify(rule.prefix)} matches fork push destination "${pushUrl}" on remote "${forkRemote}" (would rewrite to "${rewrittenUrl}"). Remove or narrow that rewrite rule so \`git ls-remote\` and \`git push\` cannot redirect the approved push URL.`,
      );
    }
  }

  if (input.requireSingleForkPushUrl && forkPushUrls.length > 1) {
    errors.push(
      `Fork remote "${forkRemote}" must have exactly one push destination for atomic sync (found ${forkPushUrls.length}: ${JSON.stringify(forkPushUrls)}). Remove extra remote.${forkRemote}.pushurl entries so tip verification and --atomic push target a single repository.`,
    );
  }

  if (upstreamFetchUrl && !isUpstreamRepositoryUrl(upstreamFetchUrl)) {
    warnings.push(
      `Upstream remote "${upstreamRemote}" fetch URL (${upstreamFetchUrl}) does not match ${UPSTREAM_REPO_SLUG}.`,
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
  };
}

export function buildSanitizedCheckEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  extraUnset: ReadonlyArray<string> = [],
): Record<string, string> {
  const blocked = new Set<string>([...SENSITIVE_CHECK_ENV_VARS, ...extraUnset]);
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && !blocked.has(key)) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

export function shellQuote(arg: string): string {
  if (arg.length === 0) return "''";
  if (/^[A-Za-z0-9_./:=,@+-]+$/u.test(arg)) return arg;
  return `'${arg.replace(/'/gu, "'\\''")}'`;
}

export function formatPlannedCommand(step: PlannedCommand): string {
  const unsetArgs = step.unsetEnv ? step.unsetEnv.flatMap((name) => ["-u", name]) : [];
  const setArgs = step.setEnv
    ? Object.entries(step.setEnv).map(([key, value]) => `${key}=${value}`)
    : [];
  const envPrefix =
    unsetArgs.length > 0 || setArgs.length > 0 ? ["env", ...unsetArgs, ...setArgs] : [];
  return [...envPrefix, step.command, ...step.args].map(shellQuote).join(" ");
}

export const resolveRepoRoot = Effect.fn("projectHub.resolveRepoRoot")(function* () {
  const path = yield* Path.Path;
  return yield* path.fromFileUrl(new URL("../..", import.meta.url));
});

const collectStreamText = <E>(stream: Stream.Stream<Uint8Array, E>): Effect.Effect<string, E> =>
  Stream.mkString(Stream.decodeText(stream));

export const runCommandCapture = Effect.fn("projectHub.runCommandCapture")(function* (options: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(options.command, [...options.args], {
          cwd: options.cwd,
          ...(options.env ? { env: options.env, extendEnv: false } : { extendEnv: true }),
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectStreamText(handle.stdout), collectStreamText(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return { exitCode, stdout, stderr } satisfies CommandResult;
    }),
  );
});

export const runGitCapture = Effect.fn("projectHub.runGitCapture")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  return yield* runCommandCapture({
    command: "git",
    args: ["-c", "core.quotePath=false", ...args],
    cwd,
  });
});

function parseNonEmptyLines(result: CommandResult): ReadonlyArray<string> {
  if (result.exitCode !== 0) return [];
  return result.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export const inspectGitRemotes = Effect.fn("projectHub.inspectGitRemotes")(function* (
  cwd: string,
  upstreamRemote: string,
  forkRemote: string,
) {
  const inspectOriginSeparately = upstreamRemote !== REQUIRED_DISABLED_REMOTE;
  const [
    upstreamFetch,
    upstreamPushAll,
    upstreamExplicitPushAll,
    forkPushAll,
    originPushAll,
    originExplicitPushAll,
    urlRewritesResult,
  ] = yield* Effect.all(
    [
      runGitCapture(cwd, ["remote", "get-url", upstreamRemote]),
      runGitCapture(cwd, ["remote", "get-url", "--push", "--all", upstreamRemote]),
      runGitCapture(cwd, ["config", "--get-all", `remote.${upstreamRemote}.pushurl`]),
      runGitCapture(cwd, ["remote", "get-url", "--push", "--all", forkRemote]),
      inspectOriginSeparately
        ? runGitCapture(cwd, ["remote", "get-url", "--push", "--all", REQUIRED_DISABLED_REMOTE])
        : Effect.succeed<CommandResult | undefined>(undefined),
      inspectOriginSeparately
        ? runGitCapture(cwd, ["config", "--get-all", `remote.${REQUIRED_DISABLED_REMOTE}.pushurl`])
        : Effect.succeed<CommandResult | undefined>(undefined),
      runGitCapture(cwd, ["config", "--null", "--get-regexp", "^url\\..*\\.(push)?insteadOf$"]),
    ],
    { concurrency: 7 },
  );

  const upstreamPushUrls = parseNonEmptyLines(upstreamPushAll);
  const upstreamExplicitPushUrls = parseNonEmptyLines(upstreamExplicitPushAll);
  const urlRewriteRules =
    urlRewritesResult.exitCode === 0 ? parseGitUrlRewriteRules(urlRewritesResult.stdout) : [];
  const urlRewriteInspectionError =
    urlRewritesResult.exitCode === 0 || urlRewritesResult.exitCode === 1
      ? undefined
      : urlRewritesResult.stderr.trim() ||
        `git config --null --get-regexp failed (exit ${urlRewritesResult.exitCode}).`;

  return {
    upstreamFetchUrl: upstreamFetch.exitCode === 0 ? upstreamFetch.stdout.trim() : undefined,
    upstreamPushUrls,
    upstreamExplicitPushUrls,
    originPushUrls: originPushAll ? parseNonEmptyLines(originPushAll) : upstreamPushUrls,
    originExplicitPushUrls: originExplicitPushAll
      ? parseNonEmptyLines(originExplicitPushAll)
      : upstreamExplicitPushUrls,
    forkPushUrls: parseNonEmptyLines(forkPushAll),
    urlRewriteRules,
    ...(urlRewriteInspectionError ? { urlRewriteInspectionError } : {}),
  } satisfies InspectedGitRemotes;
});
