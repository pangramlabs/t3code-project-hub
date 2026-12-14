// oxlint-disable effecttsgo/node-builtin-import -- Runs the CLI against a scratch .env.example, $GITHUB_OUTPUT and $GITHUB_ENV.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { describe, expect, it } from "vite-plus/test";

import { OFFICIAL_T3_CLERK_CLI_OAUTH_CLIENT_ID } from "./fork-safety.ts";
import { formatGithubEnv, resolveRelayBuildConfig } from "./relay-build-config.ts";

const SCRIPT = NodePath.join(import.meta.dirname, "relay-build-config.ts");
const ENV_EXAMPLE_TEXT = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "../../.env.example"),
  "utf8",
);
const envExample = NodeUtil.parseEnv(ENV_EXAMPLE_TEXT);

const clerkKey = (frontendApi: string) => `pk_live_${btoa(`${frontendApi}$`)}`;
const HUB_KEY = clerkKey("clerk.relay.example.dev");
const T3_KEY = clerkKey("clerk.t3.codes");
const HUB = {
  HUB_RELAY_URL: "https://relay.example.dev/",
  HUB_CLERK_PUBLISHABLE_KEY: HUB_KEY,
  HUB_CLERK_JWT_TEMPLATE: "t3-relay",
  HUB_CLERK_CLI_OAUTH_CLIENT_ID: "ourClientId",
  HUB_HOSTED_APP_URL: "https://app.example.dev/",
};
const HUB_ENV = {
  T3CODE_RELAY_URL: "https://relay.example.dev",
  T3CODE_CLERK_PUBLISHABLE_KEY: HUB_KEY,
  T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
  T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "ourClientId",
  T3CODE_HOSTED_APP_URL: "https://app.example.dev",
};
const DEFAULT_HUB_ENV = {
  T3CODE_RELAY_URL: "https://relay.b3hub.dev",
  T3CODE_CLERK_PUBLISHABLE_KEY: "pk_live_Y2xlcmsuYjNodWIuZGV2JA",
  T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
  T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "tcEQtgT1bQtW6QSl",
  T3CODE_HOSTED_APP_URL: "https://app.b3hub.dev",
};

const desktop = (vars: Record<string, string>, example = envExample) =>
  resolveRelayBuildConfig({ target: "desktop", vars, envExample: example });
const ios = (vars: Record<string, string>, example = envExample) =>
  resolveRelayBuildConfig({ target: "ios", vars, envExample: example });

describe("resolveRelayBuildConfig", () => {
  it("maps every HUB_* var onto desktop and iOS", () => {
    for (const config of [desktop(HUB), ios(HUB)]) {
      expect(config.errors).toEqual([]);
      expect(config.mode).toBe("hub");
      expect(config.env).toEqual(HUB_ENV);
    }
  });

  it("falls back to our non-secret .env.example defaults when HUB_* vars are unset", () => {
    for (const config of [desktop({}), ios({ HUB_RELAY_URL: "   " })]) {
      expect(config.errors).toEqual([]);
      expect(config.mode).toBe("hub");
      expect(config.env).toEqual(DEFAULT_HUB_ENV);
      expect(config.notices.join("\n")).toContain(".env.example defaults");
    }
  });

  it("fails closed when HUB_* is unset and .env.example is incomplete or names T3", () => {
    expect(
      desktop({}, { T3CODE_RELAY_URL: "https://relay.b3hub.dev" }).errors.join("\n"),
    ).toContain(".env.example is missing");
    expect(
      desktop({}, { ...envExample, T3CODE_RELAY_URL: "https://relay.t3.codes" }).errors.join("\n"),
    ).toContain("is T3's relay");
    expect(
      desktop({}, { ...envExample, T3CODE_CLERK_PUBLISHABLE_KEY: T3_KEY }).errors.join("\n"),
    ).toContain("is T3's Clerk instance");
    expect(
      desktop(
        {},
        { ...envExample, T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: OFFICIAL_T3_CLERK_CLI_OAUTH_CLIENT_ID },
      ).errors.join("\n"),
    ).toContain("is T3's OAuth client");
    expect(
      desktop({}, { ...envExample, T3CODE_HOSTED_APP_URL: "https://app.t3.codes" }).errors.join(
        "\n",
      ),
    ).toContain("T3's hosted app");
  });

  it("fails when only some HUB_* are set", () => {
    for (const config of [
      desktop({ HUB_RELAY_URL: HUB.HUB_RELAY_URL, HUB_CLERK_JWT_TEMPLATE: "t3-relay" }),
      ios({ HUB_RELAY_URL: HUB.HUB_RELAY_URL, HUB_CLERK_JWT_TEMPLATE: "t3-relay" }),
    ]) {
      expect(config.errors.join("\n")).toContain(
        "missing HUB_CLERK_PUBLISHABLE_KEY, HUB_CLERK_CLI_OAUTH_CLIENT_ID, HUB_HOSTED_APP_URL",
      );
      expect(config.env).toEqual({});
    }
  });

  it("rejects every spelling of T3's relay in HUB_RELAY_URL", () => {
    for (const url of [
      "https://relay.t3.codes",
      "https://RELAY.T3.CODES",
      "https://relay.t3.codes/",
      "https://relay.t3.codes.",
      "https://relay.t3.codes.:443/",
      "https://relay.t3.codes:443",
      "https://relay.t3.codes/v1/",
      "https://user:pass@relay.t3.codes",
      "https://relay%2Et3.codes",
      "  https://Relay.T3.Codes//  ",
      "https://nightly-relay.t3.codes",
      "https://t3.codes",
    ]) {
      for (const config of [
        desktop({ ...HUB, HUB_RELAY_URL: url }),
        ios({ ...HUB, HUB_RELAY_URL: url }),
      ]) {
        expect(config.errors.join("\n"), url).toContain("is T3's relay");
      }
    }
  });

  it("requires our own hosted app as a bare https origin, never T3's", () => {
    for (const url of [
      "https://app.t3.codes",
      "https://nightly.app.t3.codes/",
      "https://T3.CODES.",
      "http://app.example.dev",
      "https://user:pass@app.example.dev",
      "https://@app.example.dev",
      "https://app.example.dev/approve-agent",
      "https://app.example.dev/?x=1",
      "https://app.example.dev?",
      "https://app.example.dev#",
      "app.example.dev",
    ]) {
      const config = desktop({ ...HUB, HUB_HOSTED_APP_URL: url });
      expect(config.errors.join("\n"), url).toContain("HUB_HOSTED_APP_URL");
      expect(config.env, url).toEqual({});
    }
    const canonical = desktop({
      ...HUB,
      HUB_HOSTED_APP_URL: "https://App.Example.dev:443",
    });
    expect(canonical.env.T3CODE_HOSTED_APP_URL).toBe("https://app.example.dev");
  });

  it("rejects a relay URL the clients would refuse", () => {
    for (const url of [
      "http://relay.example.dev",
      "relay.example.dev",
      "https://relay.example.dev/v1",
      "https://relay.example.dev/?x=1",
      "https://relay.example.dev/#x",
      "https://me@relay.example.dev",
    ]) {
      expect(desktop({ ...HUB, HUB_RELAY_URL: url }).errors.join("\n"), url).toContain(
        "is not an https origin",
      );
    }
    const canonical = desktop({ ...HUB, HUB_RELAY_URL: "https://Relay.Example.dev:443/" });
    expect(canonical.errors).toEqual([]);
    expect(canonical.env.T3CODE_RELAY_URL).toBe("https://relay.example.dev");
  });

  it("rejects T3's Clerk instance and OAuth client in HUB_*, however the key is spelled", () => {
    for (const key of [
      T3_KEY,
      clerkKey("CLERK.T3.CODES"),
      clerkKey("clerk.t3.codes."),
      clerkKey("clerk.t3.codes:443"),
      clerkKey("nightly-clerk.t3.codes"),
    ]) {
      expect(desktop({ ...HUB, HUB_CLERK_PUBLISHABLE_KEY: key }).errors.join("\n")).toContain(
        "is T3's Clerk instance",
      );
    }
    expect(
      desktop({ ...HUB, HUB_CLERK_PUBLISHABLE_KEY: "pk_live_notbase64!" }).errors.join("\n"),
    ).toContain("is not a Clerk publishable key");
    expect(
      desktop({
        ...HUB,
        HUB_CLERK_CLI_OAUTH_CLIENT_ID: OFFICIAL_T3_CLERK_CLI_OAUTH_CLIENT_ID,
      }).errors.join("\n"),
    ).toContain("is T3's OAuth client");
  });

  it("rejects a multi-line value on every path", () => {
    const injection = "\nNODE_OPTIONS=--require=/tmp/x";
    const configs = [
      desktop({ ...HUB, HUB_CLERK_JWT_TEMPLATE: `t3-relay${injection}` }),
      ios({ ...HUB, HUB_CLERK_CLI_OAUTH_CLIENT_ID: `ourClientId\r${injection}` }),
      desktop({}, { ...envExample, T3CODE_CLERK_JWT_TEMPLATE: `t3-relay${injection}` }),
      desktop({}, { ...envExample, T3CODE_CLERK_PUBLISHABLE_KEY: `${HUB_KEY}${injection}` }),
    ];
    for (const config of configs) {
      expect(config.errors.join("\n")).toMatch(/must be a single line/u);
    }
  });

  it("bakes our analytics destination into desktop builds only", () => {
    const TELEMETRY = {
      HUB_TELEMETRY_KEY: "phc_ourProjectKey123",
      HUB_TELEMETRY_HOST: "https://US.i.posthog.com/",
    };
    const ours = {
      T3CODE_TELEMETRY_KEY: "phc_ourProjectKey123",
      T3CODE_TELEMETRY_HOST: "https://us.i.posthog.com",
    };
    for (const config of [desktop({ ...HUB, ...TELEMETRY }), desktop(TELEMETRY)]) {
      expect(config.errors).toEqual([]);
      expect(config.env).toMatchObject(ours);
    }
    expect(ios({ ...HUB, ...TELEMETRY }).env).toEqual(HUB_ENV);

    const off = desktop(HUB);
    expect(off.errors).toEqual([]);
    expect(off.env).toEqual(HUB_ENV);
    expect(off.notices.join("\n")).toContain("sends no analytics");
  });

  it("refuses a partial, malformed or T3 analytics destination", () => {
    const cases: ReadonlyArray<readonly [Record<string, string>, string]> = [
      [{ HUB_TELEMETRY_KEY: "phc_ourKey" }, "missing HUB_TELEMETRY_HOST"],
      [{ HUB_TELEMETRY_HOST: "https://us.i.posthog.com" }, "missing HUB_TELEMETRY_KEY"],
      [
        { HUB_TELEMETRY_KEY: "phx_secret", HUB_TELEMETRY_HOST: "https://us.i.posthog.com" },
        "not a PostHog project key",
      ],
      [
        {
          HUB_TELEMETRY_KEY: "phc_XOWci4oZP4VvLiEyrFqkFjP4CZn55mjYYBMREK5Wd6m",
          HUB_TELEMETRY_HOST: "https://us.i.posthog.com",
        },
        "is T3's ingest key",
      ],
      [
        { HUB_TELEMETRY_KEY: "phc_ourKey", HUB_TELEMETRY_HOST: "http://us.i.posthog.com" },
        "bare https origin",
      ],
      [
        { HUB_TELEMETRY_KEY: "phc_ourKey", HUB_TELEMETRY_HOST: "https://us.i.posthog.com/batch" },
        "bare https origin",
      ],
      [
        { HUB_TELEMETRY_KEY: "phc_ourKey", HUB_TELEMETRY_HOST: "https://Ingest.T3.codes." },
        "is T3's ingest",
      ],
      [
        { HUB_TELEMETRY_KEY: "phc_ourKey", HUB_TELEMETRY_HOST: "https://t3.codes" },
        "is T3's ingest",
      ],
    ];
    for (const [vars, error] of cases) {
      const config = desktop({ ...HUB, ...vars });
      expect(config.errors.join("\n"), JSON.stringify(vars)).toContain(error);
      expect(config.env).toEqual({});
    }
  });

  it("formats $GITHUB_ENV lines with the mode last, and refuses a multi-line value", () => {
    const config = { mode: "hub", env: { T3CODE_RELAY_URL: "https://relay.example.dev" } } as const;
    expect(formatGithubEnv(config)).toBe(
      "T3CODE_RELAY_URL=https://relay.example.dev\nHUB_RELAY_MODE=hub\n",
    );
    expect(() =>
      formatGithubEnv({ mode: "hub", env: { T3CODE_RELAY_URL: "https://a\nX=1" } }),
    ).toThrow(/single line/u);
    expect(() => formatGithubEnv({ mode: "hub", env: { "X\nY": "1" } })).toThrow(/name/u);
  });
});

describe("relay-build-config CLI", () => {
  const ENTRIES = "desktop,ios";
  const baseEnv = () => {
    const env: Record<string, string> = {};
    for (const key of ["PATH", "HOME", "NODE_OPTIONS"]) {
      if (process.env[key] !== undefined) env[key] = process.env[key]!;
    }
    return env;
  };
  const withScratch = <A>(body: (dir: string) => A): A => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "relay-build-config-"));
    try {
      NodeFS.writeFileSync(NodePath.join(dir, ".env.example"), ENV_EXAMPLE_TEXT);
      return body(dir);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  };
  const spawn = (dir: string, args: ReadonlyArray<string>, vars: Record<string, string>) =>
    NodeChildProcess.spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: dir,
      env: { ...baseEnv(), ...vars },
      encoding: "utf8",
    });

  const resolve = (vars: Record<string, string>, entries = ENTRIES) =>
    withScratch((dir) => {
      const output = NodePath.join(dir, "github-output");
      NodeFS.writeFileSync(output, "existing=1\n");
      const result = spawn(dir, ["resolve", "--entries", entries, "--github-output", output], vars);
      return {
        status: result.status,
        stdout: result.stdout,
        output: NodeFS.readFileSync(output, "utf8"),
      };
    });

  const apply = (config: string, entry: string) =>
    withScratch((dir) => {
      const githubEnv = NodePath.join(dir, "github-env");
      NodeFS.writeFileSync(githubEnv, "EXISTING=1\n");
      const result = spawn(dir, ["apply", "--entry", entry, "--github-env", githubEnv], {
        RELAY_CONFIG: config,
      });
      return {
        status: result.status,
        stdout: result.stdout,
        githubEnv: NodeFS.readFileSync(githubEnv, "utf8"),
      };
    });

  const pinnedConfig = (output: string) => {
    const line = output.split("\n").find((entry) => entry.startsWith("config="));
    expect(line).toBeDefined();
    return line!.slice("config=".length);
  };

  it("pins every entry in one output line, and apply writes exactly that entry", () => {
    const resolved = resolve(HUB);
    expect(resolved.status).toBe(0);
    expect(resolved.output.split("\n").filter(Boolean)).toHaveLength(2);
    const config = pinnedConfig(resolved.output);
    expect(JSON.parse(config)).toEqual({
      desktop: { mode: "hub", env: HUB_ENV },
      ios: { mode: "hub", env: HUB_ENV },
    });

    const appliedIos = apply(config, "ios");
    expect(appliedIos.status).toBe(0);
    expect(NodeUtil.parseEnv(appliedIos.githubEnv)).toEqual({
      EXISTING: "1",
      ...HUB_ENV,
      HUB_RELAY_MODE: "hub",
    });
  });

  it("resolves only the entries a run builds and falls back to .env.example defaults", () => {
    const resolved = resolve({}, "ios");
    expect(resolved.status).toBe(0);
    const config = pinnedConfig(resolved.output);
    expect(JSON.parse(config)).toEqual({ ios: { mode: "hub", env: DEFAULT_HUB_ENV } });
    expect(NodeUtil.parseEnv(apply(config, "ios").githubEnv)).toEqual({
      EXISTING: "1",
      ...DEFAULT_HUB_ENV,
      HUB_RELAY_MODE: "hub",
    });
    expect(apply(config, "desktop").status).toBe(1);
  });

  it("pins and applies our analytics destination for desktop builds", () => {
    const resolved = resolve(
      { ...HUB, HUB_TELEMETRY_KEY: "phc_ourKey", HUB_TELEMETRY_HOST: "https://us.i.posthog.com" },
      "desktop",
    );
    expect(resolved.status).toBe(0);
    expect(NodeUtil.parseEnv(apply(pinnedConfig(resolved.output), "desktop").githubEnv)).toEqual({
      EXISTING: "1",
      ...HUB_ENV,
      T3CODE_TELEMETRY_KEY: "phc_ourKey",
      T3CODE_TELEMETRY_HOST: "https://us.i.posthog.com",
      HUB_RELAY_MODE: "hub",
    });
  });

  it("fails and writes nothing when any entry is invalid", () => {
    for (const vars of [
      { HUB_RELAY_URL: HUB.HUB_RELAY_URL },
      { ...HUB, HUB_RELAY_URL: "https://RELAY.T3.CODES:443/" },
      { ...HUB, HUB_CLERK_PUBLISHABLE_KEY: T3_KEY },
      { ...HUB, HUB_HOSTED_APP_URL: "https://app.t3.codes" },
    ]) {
      const resolved = resolve(vars);
      expect(resolved.status).toBe(1);
      expect(resolved.stdout).toContain("::error::");
      expect(resolved.output).toBe("existing=1\n");
    }
  });

  it("refuses a pinned config that is malformed, uses a removed mode, or would inject", () => {
    for (const config of [
      "",
      "not json",
      JSON.stringify({ ios: { mode: "t3-connect", env: {} } }),
      JSON.stringify({ ios: { mode: "none", env: {} } }),
      JSON.stringify({ ios: { mode: "cloud", env: {} } }),
      JSON.stringify({ ios: { mode: "hub", env: { NODE_OPTIONS: "--require=/x" } } }),
      JSON.stringify({
        ios: { mode: "hub", env: { T3CODE_RELAY_URL: "https://a\nNODE_OPTIONS=x" } },
      }),
    ]) {
      const applied = apply(config, "ios");
      expect(applied.status, config).toBe(1);
      expect(applied.githubEnv).toBe("EXISTING=1\n");
    }
  });

  it("rejects removed flavor entry names and bad arguments", () => {
    for (const entry of ["public-desktop", "personal-desktop", "personal-ios", "public-ios"]) {
      const result = withScratch((dir) => spawn(dir, ["resolve", "--entries", entry], {}));
      expect(result.status, entry).toBe(2);
      expect(result.stdout, entry).toContain("::error::relay-build-config:");
    }
  });
});
