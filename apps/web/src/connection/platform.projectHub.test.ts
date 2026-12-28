import { AuthAdministrativeClientScopes, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopBridge, DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { prepareDesktopSshEnvironment } from "./platform.ts";

const TARGET: DesktopSshEnvironmentTarget = {
  alias: "devbox",
  hostname: "devbox.example.test",
  username: "developer",
  port: 22,
};

function makeHubBridge(
  calls: string[],
  options: {
    readonly environmentId?: EnvironmentId;
    readonly savedTokenPermissions: ReadonlyArray<string>;
    readonly pairedTokenScopes?: ReadonlyArray<string>;
    readonly projectHub: boolean;
  },
): DesktopBridge {
  const environmentId = options.environmentId ?? EnvironmentId.make("environment-hub-ssh");
  const pairedTokenScopes = options.pairedTokenScopes ?? AuthAdministrativeClientScopes;
  return {
    getClientPlatform: () => "linux",
    getLocalEnvironmentEnabled: () => true,
    ensureSshEnvironment: async (
      target: DesktopSshEnvironmentTarget,
      ensureOptions?: { issuePairingToken?: boolean; claimTunnel?: boolean },
    ) => {
      calls.push(ensureOptions?.issuePairingToken ? "ensure:pair" : "ensure:reuse");
      return {
        target,
        httpBaseUrl: "http://127.0.0.1:3201/",
        wsBaseUrl: "ws://127.0.0.1:3201/",
        pairingToken: ensureOptions?.issuePairingToken === true ? "pairing-token" : null,
      };
    },
    releaseSshTunnelClaim: async () => {},
    disconnectSshEnvironment: async () => {},
    fetchSshSessionState: async () => {
      calls.push("session");
      return {
        authenticated: true,
        permissions: options.savedTokenPermissions,
      };
    },
    fetchSshEnvironmentDescriptor: async () => {
      calls.push("descriptor");
      return {
        environmentId,
        label: "devbox",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.1.16-nightly.20261222.51",
        capabilities: {
          repositoryIdentity: true,
          ...(options.projectHub ? { projectHub: true } : {}),
        },
      };
    },
    bootstrapSshBearerSession: async () => {
      calls.push("token");
      return {
        access_token: "upgraded-admin-bearer-token",
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        token_type: "Bearer",
        expires_in: 3_600,
        scope: pairedTokenScopes.join(" "),
      };
    },
  } as unknown as DesktopBridge;
}

describe("prepareDesktopSshEnvironment relay:configure upgrade", () => {
  it.effect(
    "re-pairs a cached SSH token missing relay:configure when connecting to a Project Hub host",
    () =>
      Effect.gen(function* () {
        const calls: string[] = [];
        const prepared = yield* prepareDesktopSshEnvironment(
          makeHubBridge(calls, {
            savedTokenPermissions: AuthStandardClientScopes,
            projectHub: true,
          }),
          {
            target: TARGET,
            expectedEnvironmentId: EnvironmentId.make("environment-hub-ssh"),
            bearerToken: "legacy-ssh-token",
          },
        );

        expect(prepared.bearerToken).toBe("upgraded-admin-bearer-token");
        expect(calls).toEqual([
          "ensure:reuse",
          "descriptor",
          "session",
          "ensure:pair",
          "descriptor",
          "token",
        ]);
      }),
  );

  it.effect(
    "reuses the cached SSH token on a Project Hub host once it includes relay:configure",
    () =>
      Effect.gen(function* () {
        const calls: string[] = [];
        const prepared = yield* prepareDesktopSshEnvironment(
          makeHubBridge(calls, {
            savedTokenPermissions: AuthAdministrativeClientScopes,
            projectHub: true,
          }),
          {
            target: TARGET,
            expectedEnvironmentId: EnvironmentId.make("environment-hub-ssh"),
            bearerToken: "admin-ssh-token",
          },
        );

        expect(prepared.bearerToken).toBe("admin-ssh-token");
        expect(calls).toEqual(["ensure:reuse", "descriptor", "session"]);
      }),
  );

  it.effect(
    "does not repeatedly re-pair on reconnect after a Project Hub host returns a standard token without relay:configure",
    () =>
      Effect.gen(function* () {
        const environmentId = EnvironmentId.make("environment-hub-ssh-no-relay-configure");
        const firstCalls: string[] = [];
        const first = yield* prepareDesktopSshEnvironment(
          makeHubBridge(firstCalls, {
            environmentId,
            savedTokenPermissions: AuthStandardClientScopes,
            pairedTokenScopes: AuthStandardClientScopes,
            projectHub: true,
          }),
          {
            target: TARGET,
            expectedEnvironmentId: environmentId,
            bearerToken: "legacy-ssh-token",
          },
        );

        expect(first.bearerToken).toBe("upgraded-admin-bearer-token");
        expect(firstCalls).toEqual([
          "ensure:reuse",
          "descriptor",
          "session",
          "ensure:pair",
          "descriptor",
          "token",
        ]);

        const reconnectCalls: string[] = [];
        const second = yield* prepareDesktopSshEnvironment(
          makeHubBridge(reconnectCalls, {
            environmentId,
            savedTokenPermissions: AuthStandardClientScopes,
            pairedTokenScopes: AuthStandardClientScopes,
            projectHub: true,
          }),
          {
            target: TARGET,
            expectedEnvironmentId: environmentId,
            bearerToken: first.bearerToken,
          },
        );

        expect(second.bearerToken).toBe(first.bearerToken);
        expect(reconnectCalls).toEqual(["ensure:reuse", "descriptor", "session"]);
      }),
  );
});
