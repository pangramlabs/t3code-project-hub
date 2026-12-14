// oxlint-disable effecttsgo/node-builtin-import -- Tests exercise root env file precedence directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { loadRepoEnv, resolveBuildHostedAppUrl } from "./public-config.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

describe("loadRepoEnv", () => {
  it("applies process, root local, and root precedence in that order", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env"),
      "T3CODE_CLERK_PUBLISHABLE_KEY=pk_root\nT3CODE_CLERK_JWT_TEMPLATE=template_root\nT3CODE_CLERK_CLI_OAUTH_CLIENT_ID=oauth_root\nT3CODE_RELAY_URL=https://root.example.test\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.local"),
      "T3CODE_CLERK_PUBLISHABLE_KEY=pk_local\nT3CODE_CLERK_JWT_TEMPLATE=template_local\nT3CODE_CLERK_CLI_OAUTH_CLIENT_ID=oauth_local\nT3CODE_RELAY_URL=https://local.example.test\n",
    );

    expect(loadRepoEnv({ baseEnv: {}, repoRoot }).T3CODE_RELAY_URL).toBe(
      "https://local.example.test",
    );
    expect(
      loadRepoEnv({
        baseEnv: {
          T3CODE_CLERK_PUBLISHABLE_KEY: "pk_ci",
          T3CODE_CLERK_JWT_TEMPLATE: "template_ci",
          T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_ci",
          T3CODE_RELAY_URL: "https://ci.example.test",
        },
        repoRoot,
      }),
    ).toMatchObject({
      T3CODE_CLERK_PUBLISHABLE_KEY: "pk_ci",
      T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_ci",
      VITE_CLERK_PUBLISHABLE_KEY: "pk_ci",
      EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_ci",
      T3CODE_CLERK_JWT_TEMPLATE: "template_ci",
      VITE_CLERK_JWT_TEMPLATE: "template_ci",
      EXPO_PUBLIC_CLERK_JWT_TEMPLATE: "template_ci",
      T3CODE_RELAY_URL: "https://ci.example.test",
      VITE_T3CODE_RELAY_URL: "https://ci.example.test",
    });
  });
});

describe("resolveBuildHostedAppUrl", () => {
  it("normalizes a single configured hosted app origin and ignores malformed values", () => {
    expect(
      resolveBuildHostedAppUrl({ T3CODE_HOSTED_APP_URL: " https://App.Custom.Dev:443/ " }),
    ).toBe("https://app.custom.dev");
    expect(resolveBuildHostedAppUrl({ VITE_HOSTED_APP_URL: "https://app.custom.dev/" })).toBe(
      "https://app.custom.dev",
    );
    expect(
      resolveBuildHostedAppUrl({ T3CODE_HOSTED_APP_URL: "https://user:pass@app.custom.dev" }),
    ).toBeUndefined();
    expect(
      resolveBuildHostedAppUrl({ VITE_HOSTED_APP_URL: "http://app.custom.dev" }),
    ).toBeUndefined();
    expect(
      resolveBuildHostedAppUrl({ T3CODE_HOSTED_APP_URL: "https://app.custom.dev/nested" }),
    ).toBeUndefined();
  });

  it("allows matching T3CODE_HOSTED_APP_URL and VITE_HOSTED_APP_URL and fails closed when they disagree", () => {
    expect(
      resolveBuildHostedAppUrl({
        T3CODE_HOSTED_APP_URL: "https://app.custom.dev/",
        VITE_HOSTED_APP_URL: "https://App.Custom.Dev:443",
      }),
    ).toBe("https://app.custom.dev");
    expect(() =>
      resolveBuildHostedAppUrl({
        T3CODE_HOSTED_APP_URL: "https://app.custom.dev",
        VITE_HOSTED_APP_URL: "https://app.b3hub.dev",
      }),
    ).toThrow(/Conflicting hosted app URLs/u);
    expect(() =>
      resolveBuildHostedAppUrl({
        T3CODE_HOSTED_APP_URL: "https://user:pass@app.custom.dev",
        VITE_HOSTED_APP_URL: "https://app.custom.dev",
      }),
    ).toThrow(/T3CODE_HOSTED_APP_URL must be a bare HTTPS origin/u);
  });

  it("falls back to Vercel deployment URLs only when includeVercel is enabled", () => {
    const vercelEnv = {
      VERCEL_ENV: "production",
      VERCEL_PROJECT_PRODUCTION_URL: "app.example.dev",
      VERCEL_URL: "preview.example.dev",
    };
    expect(resolveBuildHostedAppUrl(vercelEnv)).toBeUndefined();
    expect(resolveBuildHostedAppUrl(vercelEnv, { includeVercel: true })).toBe(
      "https://app.example.dev",
    );
    expect(
      resolveBuildHostedAppUrl({ VERCEL_URL: "preview.example.dev" }, { includeVercel: true }),
    ).toBe("https://preview.example.dev");
  });

  it("pairs official T3 Connect relay builds with https://app.t3.codes when no hosted app URL is set", () => {
    expect(resolveBuildHostedAppUrl({ T3CODE_RELAY_URL: "https://relay.t3.codes" })).toBe(
      "https://app.t3.codes",
    );
    expect(
      resolveBuildHostedAppUrl({ T3CODE_RELAY_URL: "https://relay.b3hub.dev" }),
    ).toBeUndefined();
  });
});

function makeTemporaryDirectory() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-public-config-"));
  temporaryDirectories.push(directory);
  return directory;
}
