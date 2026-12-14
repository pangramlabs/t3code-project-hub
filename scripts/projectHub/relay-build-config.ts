#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot CI step helper; synchronous Node APIs keep it small.
//
// Picks the relay and Clerk identifiers each hub-release / hub-web-deploy build bakes in. The Plan
// job resolves them once and pins them in its outputs; every build job applies its pinned entry,
// so a rerun of failed jobs never rebuilds one part of a release against changed repository vars.
//
//   node scripts/projectHub/relay-build-config.ts resolve --entries desktop,ios --github-output <file>
//   RELAY_CONFIG=<pinned json> node scripts/projectHub/relay-build-config.ts apply --entry desktop|ios --github-env <file>
//
// Every build targets our self-hosted relay (mode "hub"):
// - All HUB_* vars set: use those overrides (HUB_RELAY_URL, HUB_CLERK_PUBLISHABLE_KEY,
//   HUB_CLERK_JWT_TEMPLATE, HUB_CLERK_CLI_OAUTH_CLIENT_ID, HUB_HOSTED_APP_URL).
// - No HUB_* vars set: fall back to our non-secret defaults in .env.example.
// - Some HUB_* vars set: fail closed so a build never mixes endpoints from two deployments.
// Every resolved value is checked against T3's official identifiers in fork-safety.ts, failing
// closed if any T3 domain, Clerk instance, or OAuth client is supplied.
//
// Desktop/CLI builds also bake in our product analytics destination from HUB_TELEMETRY_KEY and
// HUB_TELEMETRY_HOST: both or neither, never T3's. Without them the build sends no analytics or
// agent feedback. Web, hosted web and mobile load no analytics SDK; they report through the
// server, so they need neither.
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

import { normalizeHostedAppOrigin } from "@t3tools/shared/connectAuth";

import {
  OFFICIAL_T3_CLERK_CLI_OAUTH_CLIENT_ID,
  OFFICIAL_T3_TELEMETRY_KEY,
  T3_CONNECT_ENV_VARS,
  validateSelfHostedClerkKey,
  validateSelfHostedRelayUrl,
} from "./fork-safety.ts";

type Env = Readonly<Record<string, string | undefined>>;

export const HUB_RELAY_ENV_MAP = {
  HUB_RELAY_URL: "T3CODE_RELAY_URL",
  HUB_CLERK_PUBLISHABLE_KEY: "T3CODE_CLERK_PUBLISHABLE_KEY",
  HUB_CLERK_JWT_TEMPLATE: "T3CODE_CLERK_JWT_TEMPLATE",
  HUB_CLERK_CLI_OAUTH_CLIENT_ID: "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
  HUB_HOSTED_APP_URL: "T3CODE_HOSTED_APP_URL",
} as const;

export type RelayBuildTarget = "desktop" | "ios";
export type RelayBuildMode = "hub";

const RELAY_BUILD_ENTRIES = {
  desktop: { target: "desktop" },
  ios: { target: "ios" },
} as const satisfies Record<string, { readonly target: RelayBuildTarget }>;
export type RelayBuildEntry = keyof typeof RELAY_BUILD_ENTRIES;
const isRelayBuildEntry = (value: string): value is RelayBuildEntry =>
  Object.hasOwn(RELAY_BUILD_ENTRIES, value);

export interface PinnedRelayBuildConfig {
  readonly mode: RelayBuildMode;
  readonly env: Readonly<Record<string, string>>;
}

export interface RelayBuildConfig extends PinnedRelayBuildConfig {
  readonly notices: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
  readonly errors: ReadonlyArray<string>;
}

const isSingleLine = (value: string) => !/[\r\n]/u.test(value);

/** A bare https origin off T3's domain, or why it is not. */
function validateHubOrigin(value: string, t3Error: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: `(${value}) is not a URL.` } as const;
  }
  const origin = normalizeHostedAppOrigin(value);
  if (origin === null) {
    return { ok: false, error: `(${value}) must be a bare https origin.` } as const;
  }
  const host = url.hostname.toLowerCase().replace(/\.+$/u, "");
  if (host === "t3.codes" || host.endsWith(".t3.codes")) {
    return { ok: false, error: `(${value}) ${t3Error}` } as const;
  }
  return { ok: true, origin } as const;
}

/** Our hosted app's https origin, or why it cannot be: T3's app signs in against T3's relay. */
export const validateHubHostedAppUrl = (value: string) =>
  validateHubOrigin(value, "is T3's hosted app, which cannot reach hosts on our relay.");

export const HUB_TELEMETRY_ENV_MAP = {
  HUB_TELEMETRY_KEY: "T3CODE_TELEMETRY_KEY",
  HUB_TELEMETRY_HOST: "T3CODE_TELEMETRY_HOST",
} as const;

/** Validate a telemetry key + host pair for a Hub build: both or neither, never T3's. */
export function resolveHubTelemetryEnv(input: {
  readonly key: string | undefined;
  readonly host: string | undefined;
  readonly keyName: string;
  readonly hostName: string;
  readonly groupLabel: string;
}): {
  readonly env: Readonly<Record<string, string>>;
  readonly notices: ReadonlyArray<string>;
  readonly errors: ReadonlyArray<string>;
} {
  const key = input.key?.trim() || undefined;
  const host = input.host?.trim() || undefined;
  if (!key && !host) {
    return {
      env: {},
      notices: [
        `${input.groupLabel} is unset, so this build sends no analytics or agent feedback.`,
      ],
      errors: [],
    };
  }
  const errors: Array<string> = [];
  if (!key || !host) {
    errors.push(
      `${input.groupLabel} is partly set; missing ${!key ? input.keyName : input.hostName}. Set both or neither.`,
    );
  }
  if (key !== undefined) {
    if (!isSingleLine(key)) {
      errors.push(`${input.keyName} must be a single line.`);
    } else if (!/^phc_[A-Za-z0-9]+$/u.test(key)) {
      errors.push(`${input.keyName} is not a PostHog project key (phc_...).`);
    } else if (key === OFFICIAL_T3_TELEMETRY_KEY) {
      errors.push(`${input.keyName} is T3's ingest key. Use our PostHog project's key.`);
    }
  }
  let validOrigin: string | undefined;
  if (host !== undefined) {
    if (!isSingleLine(host)) {
      errors.push(`${input.hostName} must be a single line.`);
    } else {
      const origin = validateHubOrigin(
        host,
        "is T3's ingest, which must never receive our analytics.",
      );
      if (!origin.ok) errors.push(`${input.hostName} ${origin.error}`);
      else validOrigin = origin.origin;
    }
  }
  if (errors.length > 0 || !key || !validOrigin) return { env: {}, notices: [], errors };
  return {
    env: { T3CODE_TELEMETRY_KEY: key, T3CODE_TELEMETRY_HOST: validOrigin },
    notices: [`Analytics and agent feedback go to ${validOrigin}.`],
    errors: [],
  };
}

/** Validate any present Hub relay/Clerk/hosted-app build values, failing closed on T3 identifiers. */
export function validateHubConnectValues(input: {
  readonly relayUrl?: string | undefined;
  readonly clerkPublishableKey?: string | undefined;
  readonly clerkJwtTemplate?: string | undefined;
  readonly clerkCliOAuthClientId?: string | undefined;
  readonly hostedAppUrl?: string | undefined;
  readonly labels?: {
    readonly relayUrl?: string;
    readonly clerkPublishableKey?: string;
    readonly clerkJwtTemplate?: string;
    readonly clerkCliOAuthClientId?: string;
    readonly hostedAppUrl?: string;
  };
}): {
  readonly normalizedRelayUrl: string | undefined;
  readonly normalizedHostedAppUrl: string | undefined;
  readonly errors: ReadonlyArray<string>;
} {
  const errors: Array<string> = [];
  const relayLabel = input.labels?.relayUrl ?? "T3CODE_RELAY_URL";
  const clerkLabel = input.labels?.clerkPublishableKey ?? "T3CODE_CLERK_PUBLISHABLE_KEY";
  const jwtTemplateLabel = input.labels?.clerkJwtTemplate ?? "T3CODE_CLERK_JWT_TEMPLATE";
  const clientIdLabel = input.labels?.clerkCliOAuthClientId ?? "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID";
  const hostedAppLabel = input.labels?.hostedAppUrl ?? "T3CODE_HOSTED_APP_URL";

  let normalizedRelayUrl: string | undefined;
  const relayUrl = input.relayUrl?.trim();
  if (relayUrl) {
    if (!isSingleLine(relayUrl)) {
      errors.push(`${relayLabel} must be a single line.`);
    } else {
      const relay = validateSelfHostedRelayUrl(relayUrl);
      if (relay.ok) normalizedRelayUrl = relay.origin;
      else errors.push(`${relayLabel}: ${relay.error}`);
    }
  }

  const clerkKey = input.clerkPublishableKey?.trim();
  if (clerkKey) {
    if (!isSingleLine(clerkKey)) {
      errors.push(`${clerkLabel} must be a single line.`);
    } else {
      const clerk = validateSelfHostedClerkKey(clerkKey);
      if (!clerk.ok) errors.push(`${clerkLabel} ${clerk.error}`);
    }
  }

  const jwtTemplate = input.clerkJwtTemplate?.trim();
  if (jwtTemplate && !isSingleLine(jwtTemplate)) {
    errors.push(`${jwtTemplateLabel} must be a single line.`);
  }

  let normalizedHostedAppUrl: string | undefined;
  const hostedAppUrl = input.hostedAppUrl?.trim();
  if (hostedAppUrl) {
    if (!isSingleLine(hostedAppUrl)) {
      errors.push(`${hostedAppLabel} must be a single line.`);
    } else {
      const hostedApp = validateHubHostedAppUrl(hostedAppUrl);
      if (hostedApp.ok) normalizedHostedAppUrl = hostedApp.origin;
      else errors.push(`${hostedAppLabel} ${hostedApp.error}`);
    }
  }

  const clientId = input.clerkCliOAuthClientId?.trim();
  if (clientId) {
    if (!isSingleLine(clientId)) {
      errors.push(`${clientIdLabel} must be a single line.`);
    } else if (clientId === OFFICIAL_T3_CLERK_CLI_OAUTH_CLIENT_ID) {
      errors.push(`${clientIdLabel} is T3's OAuth client. Use our Clerk application's client ID.`);
    }
  }

  return { normalizedRelayUrl, normalizedHostedAppUrl, errors };
}

/** Our analytics destination for a desktop/CLI build: both HUB_TELEMETRY_* or neither. */
const resolveHubTelemetry = (vars: Env) =>
  resolveHubTelemetryEnv({
    key: vars.HUB_TELEMETRY_KEY,
    host: vars.HUB_TELEMETRY_HOST,
    keyName: "HUB_TELEMETRY_KEY",
    hostName: "HUB_TELEMETRY_HOST",
    groupLabel: "HUB_TELEMETRY_*",
  });

export function resolveRelayBuildConfig(input: {
  readonly target: RelayBuildTarget;
  /** Repository variables as the workflow passes them. */
  readonly vars: Env;
  /** Parsed .env.example: our non-secret relay/Clerk/hosted-app defaults. */
  readonly envExample: Env;
}): RelayBuildConfig {
  const notices: Array<string> = [];
  const warnings: Array<string> = [];
  const errors: Array<string> = [];
  const value = (env: Env, key: string) => env[key]?.trim() || undefined;

  const telemetry =
    input.target === "desktop"
      ? resolveHubTelemetry(input.vars)
      : { env: {}, notices: [], errors: [] };
  notices.push(...telemetry.notices);
  errors.push(...telemetry.errors);

  const finish = (relayEnv: Record<string, string>): RelayBuildConfig => {
    const env = { ...relayEnv, ...telemetry.env };
    for (const [key, val] of Object.entries(env)) {
      if (!isSingleLine(val)) errors.push(`${key} must be a single line.`);
    }
    return { mode: "hub", env: errors.length > 0 ? {} : env, notices, warnings, errors };
  };

  const entries = Object.entries(HUB_RELAY_ENV_MAP) as ReadonlyArray<
    readonly [
      keyof typeof HUB_RELAY_ENV_MAP,
      (typeof HUB_RELAY_ENV_MAP)[keyof typeof HUB_RELAY_ENV_MAP],
    ]
  >;
  const missingVars = entries
    .filter(([hubKey]) => !value(input.vars, hubKey))
    .map(([hubKey]) => hubKey);

  if (missingVars.length > 0 && missingVars.length < entries.length) {
    errors.push(
      `HUB_* relay variables are partly set; missing ${missingVars.join(", ")}. Set all of them or none, so a build never mixes endpoints from two deployments.`,
    );
    return finish({});
  }

  const fromVars = missingVars.length === 0;
  const label = (hubKey: keyof typeof HUB_RELAY_ENV_MAP) =>
    fromVars ? hubKey : `.env.example's ${HUB_RELAY_ENV_MAP[hubKey]}`;

  const env: Record<string, string> = {};
  if (fromVars) {
    for (const [hubKey, buildKey] of entries) {
      const raw = value(input.vars, hubKey);
      if (raw) env[buildKey] = raw;
    }
  } else {
    const missingDefaults: Array<string> = [];
    for (const [, buildKey] of entries) {
      const raw = value(input.envExample, buildKey);
      if (raw) env[buildKey] = raw;
      else missingDefaults.push(buildKey);
    }
    if (missingDefaults.length > 0) {
      errors.push(
        `HUB_* relay variables are unset and .env.example is missing ${missingDefaults.join(", ")}.`,
      );
      return finish({});
    }
  }

  const validated = validateHubConnectValues({
    relayUrl: env.T3CODE_RELAY_URL,
    clerkPublishableKey: env.T3CODE_CLERK_PUBLISHABLE_KEY,
    clerkJwtTemplate: env.T3CODE_CLERK_JWT_TEMPLATE,
    clerkCliOAuthClientId: env.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID,
    hostedAppUrl: env.T3CODE_HOSTED_APP_URL,
    labels: {
      relayUrl: label("HUB_RELAY_URL"),
      clerkPublishableKey: label("HUB_CLERK_PUBLISHABLE_KEY"),
      clerkJwtTemplate: label("HUB_CLERK_JWT_TEMPLATE"),
      clerkCliOAuthClientId: label("HUB_CLERK_CLI_OAUTH_CLIENT_ID"),
      hostedAppUrl: label("HUB_HOSTED_APP_URL"),
    },
  });
  if (validated.normalizedRelayUrl !== undefined) {
    env.T3CODE_RELAY_URL = validated.normalizedRelayUrl;
  }
  if (validated.normalizedHostedAppUrl !== undefined) {
    env.T3CODE_HOSTED_APP_URL = validated.normalizedHostedAppUrl;
  }
  errors.push(...validated.errors);

  if (errors.length === 0) {
    notices.push(
      fromVars
        ? `This ${input.target} build uses our relay at ${env.T3CODE_RELAY_URL}.`
        : `HUB_* relay variables are unset; this ${input.target} build uses .env.example defaults (${env.T3CODE_RELAY_URL}).`,
    );
  }
  return finish(env);
}

/** The only writer of $GITHUB_ENV here: one `KEY=value` line per entry, or it throws. */
export function formatGithubEnv(config: PinnedRelayBuildConfig): string {
  const lines = Object.entries(config.env).map(([key, val]) => {
    if (!/^[A-Z][A-Z0-9_]*$/u.test(key)) throw new Error(`Refusing env name "${key}".`);
    if (!isSingleLine(val)) throw new Error(`${key} must be a single line.`);
    return `${key}=${val}`;
  });
  lines.push(`HUB_RELAY_MODE=${config.mode}`);
  return `${lines.join("\n")}\n`;
}

const ALLOWED_BUILD_ENV: ReadonlySet<string> = new Set([
  ...T3_CONNECT_ENV_VARS,
  "T3CODE_HOSTED_APP_URL",
  ...Object.values(HUB_TELEMETRY_ENV_MAP),
]);
const MODES: ReadonlySet<string> = new Set<RelayBuildMode>(["hub"]);

/** Reads one entry back from the Plan job's pinned JSON, refusing anything resolve never writes. */
export function readPinnedEntry(
  json: string,
  entry: RelayBuildEntry,
): PinnedRelayBuildConfig | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return "RELAY_CONFIG is not JSON; it must come from the Plan job's relay_config output.";
  }
  const pinned =
    typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)[entry]
      : undefined;
  if (typeof pinned !== "object" || pinned === null) {
    return `RELAY_CONFIG has no ${entry} entry; the Plan job resolves only the targets this run builds.`;
  }
  const { mode, env } = pinned as { mode?: unknown; env?: unknown };
  if (typeof mode !== "string" || !MODES.has(mode)) {
    return `RELAY_CONFIG ${entry} has an unknown mode.`;
  }
  if (typeof env !== "object" || env === null || Array.isArray(env)) {
    return `RELAY_CONFIG ${entry} has no env object.`;
  }
  for (const [key, val] of Object.entries(env)) {
    if (!ALLOWED_BUILD_ENV.has(key))
      return `RELAY_CONFIG ${entry} sets ${key}, which it never pins.`;
    if (typeof val !== "string" || !isSingleLine(val)) {
      return `RELAY_CONFIG ${entry} ${key} must be a single-line string.`;
    }
  }
  return { mode: mode as RelayBuildMode, env: env as Record<string, string> };
}

type ParsedArgs =
  | {
      readonly command: "resolve";
      readonly entries: ReadonlyArray<RelayBuildEntry>;
      readonly file: string;
    }
  | { readonly command: "apply"; readonly entry: RelayBuildEntry; readonly file: string }
  | { readonly error: string };

function parseArgs(argv: ReadonlyArray<string>): ParsedArgs {
  const [command, ...rest] = argv;
  const flags: Record<string, string> = {};
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index]!;
    const next = rest[index + 1];
    if (!flag.startsWith("--") || next === undefined) {
      return { error: `Unknown or incomplete argument: ${flag}` };
    }
    flags[flag] = next;
  }
  if (command === "resolve") {
    const entries = (flags["--entries"] ?? "").split(",").filter(Boolean);
    const unknown = entries.filter((entry) => !isRelayBuildEntry(entry));
    if (entries.length === 0 || unknown.length > 0) {
      return {
        error: `--entries takes a comma-separated list of ${Object.keys(RELAY_BUILD_ENTRIES).join(", ")}.`,
      };
    }
    const file = flags["--github-output"];
    if (!file) return { error: "--github-output is required." };
    return { command, entries: entries as Array<RelayBuildEntry>, file };
  }
  if (command === "apply") {
    const entry = flags["--entry"] ?? "";
    if (!isRelayBuildEntry(entry)) {
      return { error: `--entry must be one of ${Object.keys(RELAY_BUILD_ENTRIES).join(", ")}.` };
    }
    const file = flags["--github-env"];
    if (!file) return { error: "--github-env is required." };
    return { command, entry, file };
  }
  return { error: "Usage: relay-build-config.ts resolve|apply ..." };
}

function main(argv: ReadonlyArray<string>): number {
  const args = parseArgs(argv);
  if ("error" in args) {
    console.log(`::error::relay-build-config: ${args.error}`);
    return 2;
  }

  if (args.command === "apply") {
    const pinned = readPinnedEntry(process.env.RELAY_CONFIG ?? "", args.entry);
    if (typeof pinned === "string") {
      console.log(`::error::${pinned}`);
      return 1;
    }
    NodeFS.appendFileSync(args.file, formatGithubEnv(pinned));
    console.log(
      `Relay config (${args.entry}): ${pinned.mode} (${Object.keys(pinned.env).join(", ") || "no cloud vars"}).`,
    );
    return 0;
  }

  const envExample = NodeUtil.parseEnv(NodeFS.readFileSync(".env.example", "utf8"));
  const pinned: Record<string, PinnedRelayBuildConfig> = {};
  let failed = false;
  for (const entry of args.entries) {
    const config = resolveRelayBuildConfig({
      ...RELAY_BUILD_ENTRIES[entry],
      vars: process.env,
      envExample,
    });
    for (const notice of config.notices) console.log(`::notice::${entry}: ${notice}`);
    for (const warning of config.warnings) console.log(`::warning::${entry}: ${warning}`);
    for (const error of config.errors) console.log(`::error::${entry}: ${error}`);
    if (config.errors.length > 0) failed = true;
    pinned[entry] = { mode: config.mode, env: config.env };
  }
  if (failed) return 1;
  // JSON.stringify escapes newlines, and every value was checked single-line, so this is one line.
  NodeFS.appendFileSync(args.file, `config=${JSON.stringify(pinned)}\n`);
  for (const [entry, config] of Object.entries(pinned)) {
    console.log(
      `${entry}: ${config.mode}${config.env.T3CODE_RELAY_URL ? ` (${config.env.T3CODE_RELAY_URL})` : ""}`,
    );
  }
  return 0;
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
