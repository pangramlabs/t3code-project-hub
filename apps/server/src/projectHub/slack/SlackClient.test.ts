// oxlint-disable-next-line effecttsgo/node-builtin-import -- loopback HTTP/TCP test doubles for Slack API & Socket Mode
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- loopback HTTP test double for Slack Web API
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as SlackClient from "./SlackClient.ts";

const startLoopbackSlackFixture = () =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      let postAttempts = 0;
      const postedPayloads: Array<Record<string, unknown>> = [];
      const updatedPayloads: Array<Record<string, unknown>> = [];
      const postedTexts: Array<string> = [];
      const readRequests: Array<{ readonly path: string; readonly query: Record<string, string> }> =
        [];
      const receivedAcks: Array<string> = [];
      const ackWaiters = new Map<string, () => void>();
      const connectedSockets: Array<NodeWS.WebSocket> = [];
      const pendingSocketResolvers: Array<(ws: NodeWS.WebSocket) => void> = [];

      const nextWsConnected = (): Promise<NodeWS.WebSocket> => {
        const queued = connectedSockets.shift();
        if (queued !== undefined) return Promise.resolve(queued);
        return new Promise<NodeWS.WebSocket>((resolve) => {
          pendingSocketResolvers.push(resolve);
        });
      };

      const waitForAck = (envelopeId: string): Promise<void> => {
        if (receivedAcks.includes(envelopeId)) return Promise.resolve();
        return new Promise<void>((resolve) => {
          ackWaiters.set(envelopeId, resolve);
        });
      };

      const server = NodeHttp.createServer((req, res) => {
        const chunks: Array<Buffer> = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
          if (parsedUrl.pathname === "/auth.test") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                ok: true,
                team_id: "T01LOOP",
                team: "Loopback Team",
                user_id: "U01BOT",
                bot_id: "B01BOT",
              }),
            );
            return;
          }
          if (parsedUrl.pathname === "/bots.info") {
            const botId = parsedUrl.searchParams.get("bot") ?? "B01BOT";
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                ok: true,
                bot: { id: botId, app_id: "A01APP" },
              }),
            );
            return;
          }
          if (parsedUrl.pathname === "/conversations.history") {
            readRequests.push({
              path: parsedUrl.pathname,
              query: Object.fromEntries(parsedUrl.searchParams.entries()),
            });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                ok: true,
                messages: [
                  {
                    ts: "1733659100.000200",
                    user: "U02BOB",
                    text: "deploy failed",
                    team: "T01LOOP",
                    attachments: [{ title: "Alert", text: "500 on /api" }],
                  },
                  {
                    ts: "1733659100.000100",
                    bot_id: "B02CI",
                    bot_profile: { name: "CI Bot" },
                    text: "",
                    attachments: [{ fallback: "Build #42 failed" }],
                  },
                ],
              }),
            );
            return;
          }
          if (parsedUrl.pathname === "/conversations.replies") {
            const cursor = parsedUrl.searchParams.get("cursor");
            readRequests.push({
              path: parsedUrl.pathname,
              query: Object.fromEntries(parsedUrl.searchParams.entries()),
            });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify(
                cursor === "page-2"
                  ? {
                      ok: true,
                      messages: [{ ts: "1733659010.000100", user: "U02BOB", text: "page 2 reply" }],
                      response_metadata: { next_cursor: "" },
                    }
                  : {
                      ok: true,
                      messages: [
                        { ts: "1733659000.000100", user: "U01ALICE", text: "root thread message" },
                        {
                          ts: "1733659005.000100",
                          user: "U03EXT",
                          user_team: "T99EXT",
                          text: "foreign team reply",
                        },
                      ],
                      response_metadata: { next_cursor: "page-2" },
                    },
              ),
            );
            return;
          }
          if (parsedUrl.pathname === "/users.info") {
            const user = parsedUrl.searchParams.get("user") ?? "";
            readRequests.push({
              path: parsedUrl.pathname,
              query: Object.fromEntries(parsedUrl.searchParams.entries()),
            });
            const users: Record<string, unknown> = {
              U01DISPLAY: {
                id: "U01DISPLAY",
                name: "login",
                real_name: "Real Name",
                profile: { display_name: "Display Name", real_name: "Profile Real" },
              },
              U02REAL: {
                id: "U02REAL",
                name: "login2",
                real_name: "Fallback Real",
                profile: { display_name: "  ", real_name: "Profile Real" },
              },
              U03USER: {
                id: "U03USER",
                name: "handle_only",
                profile: {},
              },
            };
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, user: users[user] ?? { id: user } }));
            return;
          }
          if (parsedUrl.pathname === "/apps.connections.open") {
            const address = server.address();
            const port = typeof address === "object" && address !== null ? address.port : 0;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                ok: true,
                url: `ws://127.0.0.1:${port}/socket?ticket=secret-ticket-never-log`,
              }),
            );
            return;
          }
          if (parsedUrl.pathname === "/chat.postMessage") {
            postAttempts += 1;
            const rawBody = Buffer.concat(chunks).toString("utf8");
            try {
              const body = JSON.parse(rawBody) as Record<string, unknown>;
              postedPayloads.push(body);
              if (typeof body.text === "string") {
                postedTexts.push(body.text);
              }
            } catch {
              // ignore
            }
            if (postAttempts === 1) {
              res.writeHead(429, { "retry-after": "1" });
              res.end("ratelimited");
              return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, channel: "C01TEST", ts: "1733659200.999999" }));
            return;
          }
          if (parsedUrl.pathname === "/chat.update") {
            const rawBody = Buffer.concat(chunks).toString("utf8");
            try {
              const body = JSON.parse(rawBody) as Record<string, unknown>;
              updatedPayloads.push(body);
            } catch {
              // ignore
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, channel: "C01TEST", ts: "1733659200.999999" }));
            return;
          }
          if (parsedUrl.pathname === "/reactions.add") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "already_reacted" }));
            return;
          }
          res.writeHead(404);
          res.end();
        });
      });

      const wss = new NodeWS.WebSocketServer({ server, path: "/socket" });
      const allSockets = new Set<NodeWS.WebSocket>();
      wss.on("connection", (ws) => {
        allSockets.add(ws);
        ws.on("close", () => allSockets.delete(ws));
        ws.on("message", (data) => {
          const text = data.toString("utf8");
          try {
            const parsed = JSON.parse(text) as { envelope_id?: string };
            if (parsed.envelope_id) {
              receivedAcks.push(parsed.envelope_id);
              const waiter = ackWaiters.get(parsed.envelope_id);
              if (waiter !== undefined) {
                ackWaiters.delete(parsed.envelope_id);
                waiter();
              }
            }
          } catch {
            // ignore non-json
          }
        });
        const resolver = pendingSocketResolvers.shift();
        if (resolver !== undefined) {
          resolver(ws);
        } else {
          connectedSockets.push(ws);
        }
      });

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;

      return {
        apiBaseUrl: `http://127.0.0.1:${port}`,
        socketUrl: `ws://127.0.0.1:${port}/socket`,
        getPostAttempts: () => postAttempts,
        postedTexts,
        postedPayloads,
        updatedPayloads,
        readRequests,
        receivedAcks,
        nextWsConnected,
        waitForAck,
        close: async () => {
          for (const ws of allSockets) {
            ws.terminate();
          }
          await new Promise<void>((resolve) => wss.close(() => resolve()));
          await new Promise<void>((resolve) => server.close(() => resolve()));
        },
      };
    }),
    (fixture) => Effect.promise(() => fixture.close()),
  );

const startBlackholedWebSocketServer = () =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const sockets = new Set<NodeNet.Socket>();
      const server = NodeNet.createServer((socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        let upgraded = false;
        let buffer = "";
        socket.on("data", (chunk) => {
          if (upgraded) {
            // Blackhole all subsequent frames (including WebSocket pings): never send pong!
            return;
          }
          buffer += chunk.toString("utf8");
          if (!buffer.includes("\r\n\r\n")) return;
          const keyMatch = /Sec-WebSocket-Key:\s*([^\r\n]+)/i.exec(buffer);
          const key = keyMatch?.[1]?.trim() ?? "";
          const accept = NodeCrypto.createHash("sha1")
            .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
            .digest("base64");
          upgraded = true;
          socket.write(
            [
              "HTTP/1.1 101 Switching Protocols",
              "Upgrade: websocket",
              "Connection: Upgrade",
              `Sec-WebSocket-Accept: ${accept}`,
              "",
              "",
            ].join("\r\n"),
          );
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      return {
        socketUrl: `ws://127.0.0.1:${port}/blackhole`,
        close: async () => {
          for (const s of sockets) s.destroy();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        },
      };
    }),
    (fixture) => Effect.promise(() => fixture.close()),
  );

it.live(
  "handles auth.test, bots.info, 429 Retry-After, secret scrubbing, idempotent reactions, immediate envelope ACK, and refresh_requested disconnect",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* startLoopbackSlackFixture();
        const client = yield* SlackClient.makeSlackClient({
          apiBaseUrl: fixture.apiBaseUrl,
          allowCustomSocketHost: true,
        }).pipe(Effect.provide(FetchHttpClient.layer));

        const auth = yield* client.authTest("xoxb-test-token");
        expect(auth).toEqual({
          teamId: "T01LOOP",
          teamName: "Loopback Team",
          botUserId: "U01BOT",
          botId: "B01BOT",
        });

        const botInfo = yield* client.botsInfo({
          botToken: "xoxb-test-token",
          botId: "B01BOT",
        });
        expect(botInfo).toEqual({
          botId: "B01BOT",
          appId: "A01APP",
        });

        // 429 Retry-After retries automatically and scrubs inline secrets at the postMessage boundary.
        const posted = yield* client.chatPostMessage({
          botToken: "xoxb-test-token",
          channel: "C01TEST",
          text: "hello xoxb-1234567890-secretvalue and Bearer superSecretToken123",
        });
        expect(posted).toEqual({ channel: "C01TEST", ts: "1733659200.999999" });
        expect(fixture.getPostAttempts()).toBe(2);
        expect(fixture.postedTexts.at(-1)).not.toContain("xoxb-1234567890");
        expect(fixture.postedTexts.at(-1)).not.toContain("superSecretToken123");
        expect(fixture.postedTexts.at(-1)).toContain("[redacted]");

        // `already_reacted` is treated as idempotent success.
        yield* client.addReaction({
          botToken: "xoxb-test-token",
          channel: "C01TEST",
          timestamp: "1733659200.000100",
          name: "eyes",
        });

        // Default production host check rejects non-slack socket URLs (SSRF / ticket guard).
        const strictClient = yield* SlackClient.makeSlackClient({
          apiBaseUrl: fixture.apiBaseUrl,
          allowCustomSocketHost: false,
        }).pipe(Effect.provide(FetchHttpClient.layer));
        const strictErr = yield* strictClient
          .openSocketConnection("xapp-1-A01-test")
          .pipe(Effect.flip);
        expect(strictErr.slackError).toBe("disallowed_socket_url");

        // Socket Mode session: hello -> events_api (immediate ACK) -> disconnect (refresh_requested).
        const opened = yield* client.openSocketConnection("xapp-1-A01-test");
        const helloSeen = yield* Deferred.make<number>();
        const eventSeen = yield* Deferred.make<string>();
        const disconnectReasonRef = yield* Ref.make<string | null>(null);

        const sessionFiber = yield* Effect.forkChild(
          client.runSocketSession({
            socketUrl: opened.url,
            handlers: {
              onHello: (info) =>
                Deferred.succeed(helloSeen, info.numConnections).pipe(Effect.asVoid),
              onDisconnect: (reason) => Ref.set(disconnectReasonRef, reason),
              tryEnqueueEventsApi: (envelope) => {
                Deferred.doneUnsafe(eventSeen, Exit.succeed(envelope.event_id ?? ""));
                return true;
              },
            },
          }),
        );

        const serverWs = yield* Effect.promise(() => fixture.nextWsConnected());
        serverWs.send(
          JSON.stringify({
            type: "hello",
            num_connections: 2,
            connection_info: { app_id: "A01APP" },
          }),
        );
        expect(yield* Deferred.await(helloSeen)).toBe(2);

        serverWs.send(
          JSON.stringify({
            envelope_id: "env-42",
            type: "events_api",
            payload: {
              team_id: "T01LOOP",
              api_app_id: "A01APP",
              event_id: "Ev42",
              event: {
                type: "app_mention",
                user: "U01ALICE",
                channel: "C01TEST",
                ts: "1.1",
                text: "hi",
              },
            },
          }),
        );
        expect(yield* Deferred.await(eventSeen)).toBe("Ev42");

        serverWs.send(JSON.stringify({ type: "disconnect", reason: "refresh_requested" }));
        const outcome = yield* Fiber.join(sessionFiber);
        expect(outcome.reason).toBe("refresh_requested");
        expect(yield* Ref.get(disconnectReasonRef)).toBe("refresh_requested");
        expect(fixture.receivedAcks).toContain("env-42");
      }),
    ),
);

it.live(
  "keeps healthy idle sockets alive via WebSocket ping/pong while disconnecting blackholed sockets",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* startLoopbackSlackFixture();
        const blackhole = yield* startBlackholedWebSocketServer();
        const client = yield* SlackClient.makeSlackClient({
          apiBaseUrl: fixture.apiBaseUrl,
          allowCustomSocketHost: true,
        }).pipe(Effect.provide(FetchHttpClient.layer));

        // 1. Healthy idle socket sending zero JSON frames stays alive past livenessTimeoutMs via ping/pong.
        const fivePingsReceived = yield* Deferred.make<number>();
        const healthyFiber = yield* Effect.forkChild(
          client.runSocketSession({
            socketUrl: fixture.socketUrl,
            livenessTimeoutMs: 250,
            pingIntervalMs: 60,
            handlers: {},
          }),
        );
        const healthyWs = yield* Effect.promise(() => fixture.nextWsConnected());
        let pingCount = 0;
        healthyWs.on("ping", () => {
          pingCount += 1;
          if (pingCount >= 5) {
            Deferred.doneUnsafe(fivePingsReceived, Exit.succeed(pingCount));
          }
        });
        expect(yield* Deferred.await(fivePingsReceived)).toBeGreaterThanOrEqual(5);
        expect(healthyFiber.pollUnsafe()).toBeUndefined();

        healthyWs.send(JSON.stringify({ type: "disconnect", reason: "refresh_requested" }));
        const healthyOutcome = yield* Fiber.join(healthyFiber);
        expect(healthyOutcome.reason).toBe("refresh_requested");

        // 2. Blackholed socket that ignores pings disconnects with liveness_timeout.
        const deadOutcome = yield* client.runSocketSession({
          socketUrl: blackhole.socketUrl,
          livenessTimeoutMs: 220,
          pingIntervalMs: 55,
          handlers: {},
        });
        expect(deadOutcome.reason).toBe("liveness_timeout");
      }),
    ),
);

it.live(
  "gates Socket Mode ACKs on non-blocking bounded admission and withholds ACK when full",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* startLoopbackSlackFixture();
        const client = yield* SlackClient.makeSlackClient({
          apiBaseUrl: fixture.apiBaseUrl,
          allowCustomSocketHost: true,
        }).pipe(Effect.provide(FetchHttpClient.layer));

        const bounded = yield* Queue.bounded<{ readonly event_id?: string | undefined }>(2);

        const sessionFiber = yield* Effect.forkChild(
          client.runSocketSession({
            socketUrl: fixture.socketUrl,
            handlers: {
              tryEnqueueEventsApi: (envelope) => Queue.offerUnsafe(bounded, envelope),
            },
          }),
        );

        const serverWs = yield* Effect.promise(() => fixture.nextWsConnected());
        const sendEnvelope = (envelopeId: string, eventId: string) => {
          serverWs.send(
            JSON.stringify({
              envelope_id: envelopeId,
              type: "events_api",
              payload: {
                team_id: "T01LOOP",
                api_app_id: "A01APP",
                event_id: eventId,
                event: {
                  type: "app_mention",
                  user: "U01ALICE",
                  channel: "C01TEST",
                  ts: `3.${eventId}`,
                  text: "hello",
                },
              },
            }),
          );
        };

        // First two envelopes fit in the 2-slot bounded queue and are ACKed immediately.
        sendEnvelope("env-cap-1", "EvCap1");
        sendEnvelope("env-cap-2", "EvCap2");
        yield* Effect.promise(() => fixture.waitForAck("env-cap-1"));
        yield* Effect.promise(() => fixture.waitForAck("env-cap-2"));

        // Third envelope overflows the full bounded queue: ACK MUST be withheld (no suspended fiber).
        sendEnvelope("env-cap-3-overflow", "EvCap3");
        // Follow with disconnect so the pump processes env-cap-3-overflow before returning.
        serverWs.send(JSON.stringify({ type: "disconnect", reason: "refresh_requested" }));

        const outcome = yield* Fiber.join(sessionFiber);
        expect(outcome.reason).toBe("refresh_requested");
        expect(fixture.receivedAcks).toContain("env-cap-1");
        expect(fixture.receivedAcks).toContain("env-cap-2");
        expect(fixture.receivedAcks).not.toContain("env-cap-3-overflow");
        expect(Queue.sizeUnsafe(bounded)).toBe(2);
      }),
    ),
);

it.live(
  "scrubs inline secrets across Block Kit text fields on chat.postMessage and chat.update while preserving share URLs",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* startLoopbackSlackFixture();
        const client = yield* SlackClient.makeSlackClient({
          apiBaseUrl: fixture.apiBaseUrl,
          allowCustomSocketHost: true,
        }).pipe(Effect.provide(FetchHttpClient.layer));

        const blocks = [
          {
            type: "section" as const,
            text: {
              type: "mrkdwn" as const,
              text: "Secret sk-1234567890abcdef1234567890 in section",
            },
          },
          {
            type: "actions" as const,
            elements: [
              {
                type: "button" as const,
                action_id: "b3_outbox_opt:0",
                text: {
                  type: "plain_text" as const,
                  text: "Use xoxb-9999999999-secretbutton",
                },
                value: "opaque-handle-1",
              },
              {
                type: "button" as const,
                action_id: "b3_artifact_link",
                text: { type: "plain_text" as const, text: "Open artifact" },
                url: "https://app.b3hub.dev/s/share-token-abc",
              },
            ],
          },
          {
            type: "context" as const,
            elements: [
              {
                type: "mrkdwn" as const,
                text: "Context Bearer topSecretToken999",
              },
            ],
          },
        ];

        yield* client.chatPostMessage({
          botToken: "xoxb-test-token",
          channel: "C01TEST",
          text: "Fallback ghp_1234567890abcdef1234567890",
          blocks,
          unfurlLinks: false,
          unfurlMedia: false,
        });

        const postedJson = JSON.stringify(fixture.postedPayloads.at(-1));
        expect(postedJson).not.toContain("sk-1234567890abcdef1234567890");
        expect(postedJson).not.toContain("xoxb-9999999999-secretbutton");
        expect(postedJson).not.toContain("topSecretToken999");
        expect(postedJson).not.toContain("ghp_1234567890abcdef1234567890");
        expect(postedJson).toContain("https://app.b3hub.dev/s/share-token-abc");
        expect(fixture.postedPayloads.at(-1)?.unfurl_links).toBe(false);
        expect(fixture.postedPayloads.at(-1)?.unfurl_media).toBe(false);

        yield* client.chatUpdate({
          botToken: "xoxb-test-token",
          channel: "C01TEST",
          ts: "1733659200.999999",
          text: "Updated Bearer anotherSecretToken999",
          blocks,
        });

        const updatedJson = JSON.stringify(fixture.updatedPayloads.at(-1));
        expect(updatedJson).not.toContain("sk-1234567890abcdef1234567890");
        expect(updatedJson).not.toContain("anotherSecretToken999");
        expect(updatedJson).toContain("[redacted]");
      }),
    ),
);

it.live(
  "ACKs Socket Mode interactive envelopes via non-blocking bounded admission and withholds ACK when full",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* startLoopbackSlackFixture();
        const client = yield* SlackClient.makeSlackClient({
          apiBaseUrl: fixture.apiBaseUrl,
          allowCustomSocketHost: true,
        }).pipe(Effect.provide(FetchHttpClient.layer));

        const bounded = yield* Queue.bounded<{ readonly type?: string | undefined }>(1);

        const sessionFiber = yield* Effect.forkChild(
          client.runSocketSession({
            socketUrl: fixture.socketUrl,
            handlers: {
              tryEnqueueInteractive: (envelope) => Queue.offerUnsafe(bounded, envelope),
            },
          }),
        );

        const serverWs = yield* Effect.promise(() => fixture.nextWsConnected());
        serverWs.send(
          JSON.stringify({
            envelope_id: "env-int-1",
            type: "interactive",
            payload: { type: "block_actions", actions: [{ action_id: "b3_outbox_opt:0" }] },
          }),
        );
        yield* Effect.promise(() => fixture.waitForAck("env-int-1"));

        // Second interactive envelope overflows the 1-slot queue -> ACK withheld.
        serverWs.send(
          JSON.stringify({
            envelope_id: "env-int-2-overflow",
            type: "interactive",
            payload: { type: "block_actions", actions: [{ action_id: "b3_outbox_opt:1" }] },
          }),
        );
        serverWs.send(JSON.stringify({ type: "disconnect", reason: "refresh_requested" }));

        const outcome = yield* Fiber.join(sessionFiber);
        expect(outcome.reason).toBe("refresh_requested");
        expect(fixture.receivedAcks).toContain("env-int-1");
        expect(fixture.receivedAcks).not.toContain("env-int-2-overflow");
        expect(Queue.sizeUnsafe(bounded)).toBe(1);
      }),
    ),
);

it.live(
  "reads conversations.history, conversations.replies (inclusive=false), and users.info display-name fallbacks",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* startLoopbackSlackFixture();
        const client = yield* SlackClient.makeSlackClient({
          apiBaseUrl: fixture.apiBaseUrl,
          allowCustomSocketHost: true,
        }).pipe(Effect.provide(FetchHttpClient.layer));

        const history = yield* client.conversationsHistory({
          botToken: "xoxb-test-token",
          channel: "C01TEST",
          latest: "1733659200.000100",
          limit: 15,
        });
        expect(history.messages).toHaveLength(2);
        expect(history.messages[0]).toMatchObject({
          ts: "1733659100.000200",
          user: "U02BOB",
          team: "T01LOOP",
          attachments: [{ title: "Alert", text: "500 on /api" }],
        });
        expect(history.messages[1]).toMatchObject({
          botId: "B02CI",
          username: "CI Bot",
          attachments: [{ fallback: "Build #42 failed" }],
        });

        const replies = yield* client.conversationsReplies({
          botToken: "xoxb-test-token",
          channel: "C01TEST",
          ts: "1733659000.000100",
          latest: "1733659200.000100",
          limit: 25,
        });
        expect(replies.messages).toHaveLength(2);
        expect(replies.messages[1]?.userTeam).toBe("T99EXT");
        expect(replies.nextCursor).toBe("page-2");

        const repliesPage2 = yield* client.conversationsReplies({
          botToken: "xoxb-test-token",
          channel: "C01TEST",
          ts: "1733659000.000100",
          latest: "1733659200.000100",
          limit: 25,
          cursor: "page-2",
        });
        expect(repliesPage2.messages.map((m) => m.text)).toEqual(["page 2 reply"]);
        expect(repliesPage2.nextCursor).toBeUndefined();

        expect(
          yield* client.usersInfo({ botToken: "xoxb-test-token", user: "U01DISPLAY" }),
        ).toMatchObject({ id: "U01DISPLAY", displayName: "Display Name" });
        expect(
          yield* client.usersInfo({ botToken: "xoxb-test-token", user: "U02REAL" }),
        ).toMatchObject({
          id: "U02REAL",
          displayName: "Profile Real",
        });
        expect(
          yield* client.usersInfo({ botToken: "xoxb-test-token", user: "U03USER" }),
        ).toMatchObject({
          id: "U03USER",
          displayName: "handle_only",
        });

        expect(fixture.readRequests[0]).toEqual({
          path: "/conversations.history",
          query: {
            channel: "C01TEST",
            latest: "1733659200.000100",
            limit: "15",
            inclusive: "false",
          },
        });
        expect(fixture.readRequests[1]).toEqual({
          path: "/conversations.replies",
          query: {
            channel: "C01TEST",
            ts: "1733659000.000100",
            latest: "1733659200.000100",
            limit: "25",
            inclusive: "false",
          },
        });
        expect(fixture.readRequests[2]).toEqual({
          path: "/conversations.replies",
          query: {
            channel: "C01TEST",
            ts: "1733659000.000100",
            latest: "1733659200.000100",
            limit: "25",
            inclusive: "false",
            cursor: "page-2",
          },
        });
      }),
    ),
);
