// oxlint-disable effecttsgo/node-builtin-import -- CLI integration tests use local Node HTTP fixtures.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthRelayConfigureScope, AuthRelayWriteScope } from "@t3tools/contracts/auth";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";

import packageJson from "../../package.json" with { type: "json" };
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BootService from "../cloud/bootService.ts";
import * as CliState from "../cloud/CliState.ts";
import * as CliTokenManager from "../cloud/CliTokenManager.ts";
import * as ServerConfig from "../config.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { resolveCliAuthConfig } from "./config.ts";
import { applyLiveCloudLink } from "./connect.ts";
import { connectCommand, UpConnectHooks, upCommand } from "./up.ts";

describe("CLI live B3 Connect application for SSH-launched servers", () => {
  it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
    "applyLiveCloudLink",
    (it) => {
      it.effect("links a running unmanaged server live via link-proof and relay-config", () =>
        Effect.gen(function* () {
          const requests: Array<{
            readonly target: "relay" | "server";
            readonly method: string;
            readonly url: string;
            readonly body: unknown;
          }> = [];
          const issuedScopes: Array<ReadonlyArray<string>> = [];
          const revokedSessions: Array<string> = [];

          const server = yield* Effect.acquireRelease(
            Effect.callback<NodeHttp.Server>((resume) => {
              const listening = NodeHttp.createServer((request, response) => {
                let raw = "";
                request.on("data", (chunk: Buffer) => {
                  raw += chunk.toString("utf8");
                });
                request.on("end", () => {
                  const body = raw.length > 0 ? JSON.parse(raw) : null;
                  requests.push({
                    target: "server",
                    method: request.method ?? "",
                    url: request.url ?? "",
                    body,
                  });
                  response.writeHead(200, { "content-type": "application/json" });
                  if (request.url === "/api/connect/link-proof") {
                    response.end(JSON.stringify("signed-link-proof-jwt"));
                    return;
                  }
                  if (request.url === "/api/connect/relay-config") {
                    response.end(
                      JSON.stringify({
                        ok: true,
                        endpointRuntimeStatus: {
                          status: "running",
                          providerKind: "cloudflare_tunnel",
                          pid: 4242,
                        },
                      }),
                    );
                    return;
                  }
                  if (request.url === "/api/connect/preferences") {
                    response.end(
                      JSON.stringify({
                        linked: true,
                        linkRevoked: false,
                        cloudUserId: "user_123",
                        relayUrl: "https://relay.b3hub.test",
                        relayIssuer: "https://relay.b3hub.test",
                        managedTunnelActive: false,
                        publishAgentActivity: true,
                        holdWebhooksWhileOffline: false,
                      }),
                    );
                    return;
                  }
                  response.end(JSON.stringify({ ok: true }));
                });
              });
              listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
            }),
            (listening) => Effect.sync(() => listening.close()),
          );
          const address = server.address();
          if (address === null || typeof address === "string") {
            return yield* Effect.die(new Error("Expected TCP address"));
          }

          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-live-link-test-" });
          const state = yield* makePersistedServerRuntimeState({
            config: { host: "127.0.0.1", devUrl: undefined },
            port: address.port,
          });
          yield* persistServerRuntimeState({
            path: `${baseDir}/userdata/server-runtime.json`,
            state: { ...state, pid: process.pid },
          });

          const config = yield* resolveCliAuthConfig(
            { baseDir: Option.some(baseDir) },
            Option.none(),
          ).pipe(
            Effect.provide(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({ env: { T3CODE_RELAY_URL: "https://relay.b3hub.test" } }),
              ),
            ),
          );

          const fetchClient = yield* HttpClient.HttpClient.pipe(
            Effect.provide(FetchHttpClient.layer),
          );
          const routedHttpClient = HttpClient.make((request) => {
            if (request.url.startsWith("https://relay.b3hub.test/")) {
              const bodyText =
                request.body._tag === "Uint8Array"
                  ? new TextDecoder().decode(request.body.body)
                  : "";
              const parsedBody = bodyText.length > 0 ? JSON.parse(bodyText) : null;
              const pathname = new URL(request.url).pathname;
              requests.push({
                target: "relay",
                method: request.method,
                url: pathname,
                body: parsedBody,
              });
              const responseJson =
                pathname === "/v1/client/environment-link-challenges"
                  ? {
                      challenge: "relay-challenge-token",
                      expiresAt: "2026-12-22T20:00:00.000Z",
                    }
                  : {
                      ok: true,
                      environmentId: "env-devbox",
                      relayIssuer: "https://relay.b3hub.test",
                      cloudUserId: "user_123",
                      environmentCredential: "env-relay-secret",
                      cloudMintPublicKey:
                        "-----BEGIN PUBLIC KEY-----\nTEST\n-----END PUBLIC KEY-----",
                      endpoint: {
                        httpBaseUrl: "https://devbox.b3tunnels.test",
                        wsBaseUrl: "wss://devbox.b3tunnels.test",
                        providerKind: "cloudflare_tunnel",
                      },
                      endpointRuntime: {
                        providerKind: "cloudflare_tunnel",
                        connectorToken: "cf-connector-token",
                        tunnelId: "tunnel-1",
                        tunnelName: "devbox-tunnel",
                      },
                    };
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(JSON.stringify(responseJson), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  }),
                ),
              );
            }
            return fetchClient.execute(request);
          });

          const result = yield* applyLiveCloudLink({ publishOnly: false }).pipe(
            Effect.provide(
              Layer.mergeAll(
                ServerConfig.layer(config),
                Layer.succeed(HttpClient.HttpClient, routedHttpClient),
                Layer.succeed(
                  CliTokenManager.CloudCliTokenManager,
                  CliTokenManager.CloudCliTokenManager.of({
                    get: Effect.die("unused"),
                    getExisting: Effect.succeedSome({
                      accessToken: "cli-oauth-access-token",
                      refreshToken: "cli-oauth-refresh-token",
                      expiresAtEpochMs: 1_900_000_000_000,
                      identity: "bradley@example.com",
                    }),
                    hasCredential: Effect.succeed(true),
                    store: () => Effect.void,
                    clear: Effect.void,
                  }),
                ),
                Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
                  issueSession: (input: { readonly scopes?: ReadonlyArray<string> }) => {
                    issuedScopes.push(input.scopes ?? []);
                    return Effect.succeed({
                      sessionId: "cli-session-1",
                      token: "cli-bearer-token",
                    });
                  },
                  revokeSession: (sessionId: string) =>
                    Effect.sync(() => {
                      revokedSessions.push(sessionId);
                      return true;
                    }),
                } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]),
                ConfigProvider.layer(
                  ConfigProvider.fromEnv({ env: { T3CODE_RELAY_URL: "https://relay.b3hub.test" } }),
                ),
              ),
            ),
          );

          assert.deepEqual(result, { status: "succeeded", serviceManaged: false });
          assert.deepEqual(issuedScopes, [[AuthRelayConfigureScope, AuthRelayWriteScope]]);
          assert.deepEqual(revokedSessions, ["cli-session-1"]);
          assert.deepEqual(
            requests.map((entry) => `${entry.target}:${entry.method} ${entry.url}`),
            [
              "relay:POST /v1/client/environment-link-challenges",
              "server:POST /api/connect/link-proof",
              "relay:POST /v1/client/environment-links",
              "server:POST /api/connect/relay-config",
            ],
          );
        }).pipe(Effect.scoped),
      );
    },
  );

  it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
    "t3 up --connect with a running SSH-launched server",
    (it) => {
      it.effect(
        "applies T3 Connect live to an unmanaged running server instead of leaving it unlinked behind an idling service",
        () =>
          Effect.gen(function* () {
            const events: Array<string> = [];
            const fs = yield* FileSystem.FileSystem;
            const baseDir = yield* fs.makeTempDirectoryScoped({
              prefix: "t3-up-ssh-live-link-test-",
            });
            const server = yield* Effect.acquireRelease(
              Effect.callback<NodeHttp.Server>((resume) => {
                const listening = NodeHttp.createServer((request, response) => {
                  response.writeHead(200, { "content-type": "application/json" });
                  if (request.url === "/api/connect/reachability") {
                    events.push("reachability");
                    response.end(
                      JSON.stringify({
                        status: "reachable",
                        checkedAt: "2026-12-22T19:30:00.000Z",
                        readyConnections: 4,
                        protocol: "quic",
                      }),
                    );
                    return;
                  }
                  response.end(JSON.stringify({ ok: true }));
                });
                listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
              }),
              (listening) => Effect.sync(() => listening.close()),
            );
            const address = server.address();
            if (address === null || typeof address === "string") {
              return yield* Effect.die(new Error("Expected TCP address"));
            }

            // Unmanaged (SSH-launched) running server: no serviceManaged flag.
            const runtimeState = yield* makePersistedServerRuntimeState({
              config: { host: "127.0.0.1", devUrl: undefined },
              port: address.port,
            });
            yield* persistServerRuntimeState({
              path: `${baseDir}/userdata/server-runtime.json`,
              state: { ...runtimeState, pid: process.pid },
            });

            const bootService = BootService.BootService.of({
              status: Effect.succeed({
                supported: true,
                installed: false,
                current: false,
                unitPath: "/home/me/.config/systemd/user/t3code.service",
                logPath: "/home/me/.t3/userdata/logs/boot-service.log",
              }),
              withStopped: (operation) => operation,
              restart: Effect.succeed("skipped" as const),
              install: () =>
                Effect.sync(() => {
                  events.push("service-install");
                  return {
                    program: ["t3", "__service-launcher"],
                    baseDir,
                    logPath: "/home/me/.t3/userdata/logs/boot-service.log",
                    unitPath: "/home/me/.config/systemd/user/t3code.service",
                  };
                }),
              uninstall: Effect.succeed(false),
            });

            const output = yield* Command.runWith(upCommand, { version: packageJson.version })([
              "--base-dir",
              baseDir,
              "--connect",
            ]).pipe(
              Effect.andThen(TestConsole.logLines),
              Effect.map((lines) => lines.join("\n")),
              Effect.provideService(BootService.BootService, bootService),
              Effect.provideService(UpConnectHooks, {
                hasCloudPublicConfig: true,
                linkEnvironmentForConnect: () =>
                  CliState.setCliDesiredCloudLink(true, "managed").pipe(
                    Effect.tap(() => Effect.sync(() => events.push("link"))),
                    Effect.as({ identity: "bradley@example.com" } as const),
                  ),
                applyLiveCloudLink: () =>
                  Effect.sync(() => {
                    events.push("apply-live");
                    return { status: "succeeded" as const, serviceManaged: false };
                  }),
                disconnectCloud: () => Effect.succeed({ status: "succeeded" as const }),
              }),
              Effect.provideService(HostProcess.Environment, {}),
              Effect.provide(
                Layer.mergeAll(
                  ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
                  Layer.fresh(TestConsole.layer),
                  FetchHttpClient.layer,
                ),
              ),
            );

            expect(events).toEqual(["link", "service-install", "apply-live", "reachability"]);
            expect(output).toContain(
              "Applied T3 Connect to the running server (no restart needed).",
            );
            expect(output).toContain("T3 Connect is reachable.");
          }).pipe(Effect.scoped),
      );

      it.effect(
        "retries live-apply and reachability on subsequent `t3 connect` after a failed first live-apply, then preserves a healthy link",
        () =>
          Effect.gen(function* () {
            const events: Array<string> = [];
            let liveTunnelActive = false;
            let liveApplyAttempt = 0;
            let serviceInstalled = false;
            const fs = yield* FileSystem.FileSystem;
            const baseDir = yield* fs.makeTempDirectoryScoped({
              prefix: "t3-connect-retry-live-apply-",
            });
            const server = yield* Effect.acquireRelease(
              Effect.callback<NodeHttp.Server>((resume) => {
                const listening = NodeHttp.createServer((request, response) => {
                  response.writeHead(200, { "content-type": "application/json" });
                  if (request.url === "/api/connect/link-state") {
                    events.push(`link-state:${liveTunnelActive ? "active" : "inactive"}`);
                    response.end(
                      JSON.stringify({
                        linked: liveTunnelActive,
                        linkRevoked: false,
                        cloudUserId: liveTunnelActive ? "user_123" : null,
                        relayUrl: liveTunnelActive ? "https://relay.b3hub.test" : null,
                        relayIssuer: liveTunnelActive ? "https://relay.b3hub.test" : null,
                        managedTunnelActive: liveTunnelActive,
                        publishAgentActivity: false,
                        holdWebhooksWhileOffline: false,
                        ...(liveTunnelActive
                          ? {
                              tunnelHostname: "devbox.b3tunnels.test",
                              reachability: {
                                status: "reachable",
                                checkedAt: "2026-12-22T19:30:00.000Z",
                                readyConnections: 4,
                                protocol: "quic",
                              },
                            }
                          : {}),
                      }),
                    );
                    return;
                  }
                  if (request.url === "/api/connect/reachability") {
                    events.push("reachability");
                    response.end(
                      JSON.stringify({
                        status: "reachable",
                        checkedAt: "2026-12-22T19:30:00.000Z",
                        readyConnections: 4,
                        protocol: "quic",
                      }),
                    );
                    return;
                  }
                  response.end(JSON.stringify({ ok: true }));
                });
                listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
              }),
              (listening) => Effect.sync(() => listening.close()),
            );
            const address = server.address();
            if (address === null || typeof address === "string") {
              return yield* Effect.die(new Error("Expected TCP address"));
            }

            const runtimeState = yield* makePersistedServerRuntimeState({
              config: { host: "127.0.0.1", devUrl: undefined },
              port: address.port,
            });
            yield* persistServerRuntimeState({
              path: `${baseDir}/userdata/server-runtime.json`,
              state: { ...runtimeState, pid: process.pid },
            });

            const bootService = BootService.BootService.of({
              status: Effect.sync(() => ({
                supported: true,
                installed: serviceInstalled,
                current: serviceInstalled,
                unitPath: "/home/me/.config/systemd/user/t3code.service",
                logPath: "/home/me/.t3/userdata/logs/boot-service.log",
              })),
              withStopped: (operation) => operation,
              restart: Effect.succeed("restarted" as const),
              install: () =>
                Effect.sync(() => {
                  serviceInstalled = true;
                  events.push("service-install");
                  return {
                    program: ["t3", "__service-launcher"],
                    baseDir,
                    logPath: "/home/me/.t3/userdata/logs/boot-service.log",
                    unitPath: "/home/me/.config/systemd/user/t3code.service",
                  };
                }),
              uninstall: Effect.succeed(false),
            });

            const runConnectOnce = () =>
              Effect.gen(function* () {
                const previousExitCode = process.exitCode;
                process.exitCode = 0;
                return yield* Command.runWith(connectCommand, { version: packageJson.version })([
                  "--base-dir",
                  baseDir,
                ]).pipe(
                  Effect.andThen(TestConsole.logLines),
                  Effect.map((lines) => ({
                    output: lines.join("\n"),
                    exitCode: Number(process.exitCode ?? 0),
                  })),
                  Effect.ensuring(
                    Effect.sync(() => {
                      process.exitCode = previousExitCode;
                    }),
                  ),
                  Effect.provideService(BootService.BootService, bootService),
                  Effect.provideService(UpConnectHooks, {
                    hasCloudPublicConfig: true,
                    linkEnvironmentForConnect: () =>
                      CliState.setCliDesiredCloudLink(true, "managed").pipe(
                        Effect.tap(() => Effect.sync(() => events.push("link"))),
                        Effect.as({ identity: "bradley@example.com" } as const),
                      ),
                    applyLiveCloudLink: () =>
                      Effect.sync(() => {
                        liveApplyAttempt += 1;
                        if (liveApplyAttempt === 1) {
                          events.push("apply-live:fail");
                          return {
                            status: "failed" as const,
                            serviceManaged: false,
                            pid: process.pid,
                            cause: Cause.die(new Error("transient relay outage")),
                          };
                        }
                        events.push("apply-live:ok");
                        liveTunnelActive = true;
                        return { status: "succeeded" as const, serviceManaged: false };
                      }),
                    disconnectCloud: () => Effect.succeed({ status: "succeeded" as const }),
                  }),
                  Effect.provideService(HostProcess.Environment, {}),
                  Effect.provide(
                    Layer.mergeAll(
                      ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
                      Layer.fresh(TestConsole.layer),
                      FetchHttpClient.layer,
                    ),
                  ),
                );
              });

            // 1. First attempt persists cli-desired-cloud-link, installs service, then fails live-apply.
            const first = yield* runConnectOnce();
            expect(first.exitCode).toBe(1);
            expect(events).toEqual(["link", "service-install", "apply-live:fail"]);

            // 2. Retry checks the unmanaged server's live state, reconciles live, and checks reachability.
            events.length = 0;
            const second = yield* runConnectOnce();
            expect(second.exitCode).toBe(0);
            expect(events).toEqual([
              "link-state:inactive",
              "link",
              "apply-live:ok",
              "reachability",
            ]);
            expect(second.output).toContain(
              "Applied T3 Connect to the running server (no restart needed).",
            );
            expect(second.output).toContain("T3 Connect is reachable.");

            // 3. Subsequent run sees the healthy active managed tunnel and preserves it untouched.
            events.length = 0;
            const third = yield* runConnectOnce();
            expect(third.exitCode).toBe(0);
            expect(events).toEqual(["link-state:active"]);
          }).pipe(Effect.scoped),
      );

      it.effect(
        "reconciles an unmanaged server when managedTunnelActive is persisted but connector_not_running",
        () =>
          Effect.gen(function* () {
            const events: Array<string> = [];
            let connectorRunning = false;
            const fs = yield* FileSystem.FileSystem;
            const baseDir = yield* fs.makeTempDirectoryScoped({
              prefix: "t3-connect-connector-not-running-",
            });

            const config = yield* resolveCliAuthConfig(
              { baseDir: Option.some(baseDir) },
              Option.none(),
            ).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))));
            yield* CliState.setCliDesiredCloudLink(true, "managed").pipe(
              Effect.provide(
                ServerSecretStore.layer.pipe(Layer.provide(ServerConfig.layer(config))),
              ),
            );

            const server = yield* Effect.acquireRelease(
              Effect.callback<NodeHttp.Server>((resume) => {
                const listening = NodeHttp.createServer((request, response) => {
                  response.writeHead(200, { "content-type": "application/json" });
                  if (request.url === "/api/connect/link-state") {
                    events.push(`link-state:${connectorRunning ? "running" : "down"}`);
                    response.end(
                      JSON.stringify({
                        linked: true,
                        linkRevoked: false,
                        cloudUserId: "user_123",
                        relayUrl: "https://relay.b3hub.test",
                        relayIssuer: "https://relay.b3hub.test",
                        managedTunnelActive: true,
                        publishAgentActivity: false,
                        holdWebhooksWhileOffline: false,
                        reachability: connectorRunning
                          ? {
                              status: "reachable",
                              checkedAt: "2026-12-22T19:30:00.000Z",
                              readyConnections: 4,
                              protocol: "quic",
                            }
                          : {
                              status: "unreachable",
                              checkedAt: "2026-12-22T19:30:00.000Z",
                              cause: "connector_not_running",
                              reason: "The tunnel client (cloudflared) is not running.",
                              hint: null,
                              fix: "Restart T3 Code. If it stays down, check the server log for relay client errors.",
                            },
                        ...(connectorRunning ? { tunnelHostname: "devbox.b3tunnels.test" } : {}),
                      }),
                    );
                    return;
                  }
                  if (request.url === "/api/connect/reachability") {
                    events.push("reachability");
                    response.end(
                      JSON.stringify({
                        status: "reachable",
                        checkedAt: "2026-12-22T19:30:00.000Z",
                        readyConnections: 4,
                        protocol: "quic",
                      }),
                    );
                    return;
                  }
                  response.end(JSON.stringify({ ok: true }));
                });
                listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
              }),
              (listening) => Effect.sync(() => listening.close()),
            );
            const address = server.address();
            if (address === null || typeof address === "string") {
              return yield* Effect.die(new Error("Expected TCP address"));
            }

            // Unmanaged running server with no live connectTunnel PID in server-runtime.json.
            const runtimeState = yield* makePersistedServerRuntimeState({
              config: { host: "127.0.0.1", devUrl: undefined },
              port: address.port,
            });
            yield* persistServerRuntimeState({
              path: `${baseDir}/userdata/server-runtime.json`,
              state: { ...runtimeState, pid: process.pid },
            });

            const bootService = BootService.BootService.of({
              status: Effect.succeed({
                supported: true,
                installed: true,
                current: true,
                unitPath: "/home/me/.config/systemd/user/t3code.service",
                logPath: "/home/me/.t3/userdata/logs/boot-service.log",
              }),
              withStopped: (operation) => operation,
              restart: Effect.succeed("restarted" as const),
              install: () => Effect.die("unused"),
              uninstall: Effect.succeed(false),
            });

            const previousExitCode = process.exitCode;
            process.exitCode = 0;
            const output = yield* Command.runWith(connectCommand, { version: packageJson.version })(
              ["--base-dir", baseDir],
            ).pipe(
              Effect.andThen(TestConsole.logLines),
              Effect.map((lines) => lines.join("\n")),
              Effect.ensuring(
                Effect.sync(() => {
                  process.exitCode = previousExitCode;
                }),
              ),
              Effect.provideService(BootService.BootService, bootService),
              Effect.provideService(UpConnectHooks, {
                hasCloudPublicConfig: true,
                linkEnvironmentForConnect: () =>
                  CliState.setCliDesiredCloudLink(true, "managed").pipe(
                    Effect.tap(() => Effect.sync(() => events.push("link"))),
                    Effect.as({ identity: "bradley@example.com" } as const),
                  ),
                applyLiveCloudLink: () =>
                  Effect.sync(() => {
                    events.push("apply-live");
                    connectorRunning = true;
                    return { status: "succeeded" as const, serviceManaged: false };
                  }),
                disconnectCloud: () => Effect.succeed({ status: "succeeded" as const }),
              }),
              Effect.provideService(HostProcess.Environment, {}),
              Effect.provide(
                Layer.mergeAll(
                  ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
                  Layer.fresh(TestConsole.layer),
                  FetchHttpClient.layer,
                ),
              ),
            );

            expect(events).toEqual(["link-state:down", "link", "apply-live", "reachability"]);
            expect(output).toContain(
              "Applied T3 Connect to the running server (no restart needed).",
            );
            expect(output).toContain("T3 Connect is reachable.");
          }).pipe(Effect.scoped),
      );

      it.effect(
        "does not expose an unmanaged server via applyLiveCloudLink when service reconciliation fails from publish_only",
        () =>
          Effect.gen(function* () {
            const events: Array<string> = [];
            const fs = yield* FileSystem.FileSystem;
            const baseDir = yield* fs.makeTempDirectoryScoped({
              prefix: "t3-up-publish-only-rollback-",
            });
            yield* fs.writeFileString(`${baseDir}/service.env`, "T3CODE_LAN=false\n");

            const config = yield* resolveCliAuthConfig(
              { baseDir: Option.some(baseDir) },
              Option.none(),
            ).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))));
            yield* CliState.setCliDesiredCloudLink(true, "publish_only").pipe(
              Effect.provide(
                ServerSecretStore.layer.pipe(Layer.provide(ServerConfig.layer(config))),
              ),
            );

            const runtimeState = yield* makePersistedServerRuntimeState({
              config: { host: "127.0.0.1", devUrl: undefined },
              port: 43210,
            });
            yield* persistServerRuntimeState({
              path: `${baseDir}/userdata/server-runtime.json`,
              state: { ...runtimeState, pid: process.pid },
            });

            const bootService = BootService.BootService.of({
              status: Effect.succeed({
                supported: true,
                installed: true,
                current: false,
                unitPath: "/home/me/.config/systemd/user/t3code.service",
                logPath: "/home/me/.t3/userdata/logs/boot-service.log",
              }),
              withStopped: (operation) => operation,
              restart: Effect.succeed("skipped" as const),
              install: () =>
                Effect.sync(() => events.push("service-install:fail")).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new BootService.BootServicePrerequisiteError({
                        problem: "user-manager-unavailable",
                      }),
                    ),
                  ),
                ),
              uninstall: Effect.succeed(false),
            });

            yield* Command.runWith(upCommand, { version: packageJson.version })([
              "--base-dir",
              baseDir,
              "--connect",
            ]).pipe(
              Effect.provideService(BootService.BootService, bootService),
              Effect.provideService(UpConnectHooks, {
                hasCloudPublicConfig: true,
                linkEnvironmentForConnect: () =>
                  CliState.setCliDesiredCloudLink(true, "managed").pipe(
                    Effect.tap(() => Effect.sync(() => events.push("link"))),
                    Effect.as({ identity: "bradley@example.com" } as const),
                  ),
                applyLiveCloudLink: () =>
                  Effect.sync(() => {
                    events.push("apply-live");
                    return { status: "succeeded" as const, serviceManaged: false };
                  }),
                disconnectCloud: () => Effect.succeed({ status: "succeeded" as const }),
              }),
              Effect.provideService(HostProcess.Environment, {}),
              Effect.provide(
                Layer.mergeAll(
                  ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
                  Layer.fresh(TestConsole.layer),
                  FetchHttpClient.layer,
                ),
              ),
            );

            expect(events).toEqual(["link", "service-install:fail"]);
            const persisted = yield* Effect.all({
              desired: CliState.readCliDesiredCloudLink,
              mode: CliState.readCliDesiredLinkMode,
            }).pipe(
              Effect.provide(
                ServerSecretStore.layer.pipe(Layer.provide(ServerConfig.layer(config))),
              ),
            );
            expect(persisted).toEqual({ desired: true, mode: "publish_only" });
          }).pipe(Effect.scoped),
      );
    },
  );
});
