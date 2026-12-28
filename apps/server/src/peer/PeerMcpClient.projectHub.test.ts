import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import { OrchestrationV2LinkedSender } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

/** One `probe` call to a linked peer at a remote address, answered by `http`. */

const senderToolkit = Toolkit.make(
  Tool.make("sender", {
    description: "Returns the thread this request is made for.",
    success: Schema.Struct({ senderThread: Schema.NullOr(OrchestrationV2LinkedSender) }),
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
);

it.effect(
  "HTTP ingress rejects spoofed T3-Sender-Thread environmentId on an authenticated peer link session",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const handlers = McpToolAccess.toLayer(senderToolkit, {
          sender: McpToolAccess.reads(() =>
            McpInvocationContext.McpInvocationContext.pipe(
              Effect.map((scope) => ({ senderThread: scope.client?.senderThread ?? null })),
            ),
          ),
        });
        const box = descriptorOf("environment-box", "Box");
        const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(senderToolkit, handlers));
        const context = yield* Layer.build(
          layerLinkingEnvironment(descriptorOf("environment-a", "A")),
        );
        const links = Context.get(context, PeerLinks.PeerLinks);
        const http = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
        yield* linkTo(links, b);
        const resolved = yield* links.resolve(box.environmentId);

        const postMcp = (senderHeader: string) =>
          http.execute(
            HttpClientRequest.post(`${resolved.url}/mcp`).pipe(
              HttpClientRequest.setHeaders({
                accept: "application/json, text/event-stream",
                authorization: `Bearer ${resolved.token}`,
                [McpInvocationContext.SENDER_THREAD_HEADER]: senderHeader,
              }),
              HttpClientRequest.setBody(
                HttpBody.text(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "initialize",
                    params: {
                      protocolVersion: "2025-06-18",
                      capabilities: {},
                      clientInfo: { name: "t3code-peer-spoof-test", version: "1" },
                    },
                  }),
                  "application/json",
                ),
              ),
            ),
          );

        // Matching the peer link's bound environmentId is accepted.
        const okRes = yield* postMcp("environment-a/thread-1/Worker");
        expect(okRes.status).toBe(200);

        // Spoofing another remote environmentId is rejected at HTTP ingress with 403.
        const spoofedOther = yield* postMcp("environment-other/thread-1/Spoofed");
        expect(spoofedOther.status).toBe(403);
        expect(yield* spoofedOther.text).toContain("invalid_sender_thread");

        // Spoofing the receiving server's own local environmentId is also rejected with 403.
        const spoofedLocal = yield* postMcp("environment-box/thread-1/SpoofedLocal");
        expect(spoofedLocal.status).toBe(403);
        expect(yield* spoofedLocal.text).toContain("invalid_sender_thread");

        // Malformed T3-Sender-Thread headers fail closed with 403 rather than dropping identity.
        for (const badHeader of [
          "malformed",
          "environment-a/thread-1",
          "environment-a/thread-1/Title/extra",
          "%E0%A4%A/thread-1/Title",
        ]) {
          const badSender = yield* postMcp(badHeader);
          expect(badSender.status, badHeader).toBe(403);
          expect(yield* badSender.text).toContain("invalid_sender_thread");
        }

        // Malformed T3-Peer-Delivery header on a peer link is rejected with 400.
        const badPeerDelivery = yield* http.execute(
          HttpClientRequest.post(`${resolved.url}/mcp`).pipe(
            HttpClientRequest.setHeaders({
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${resolved.token}`,
              [McpInvocationContext.PEER_DELIVERY_HEADER]: "malformed",
            }),
            HttpClientRequest.setBody(
              HttpBody.text(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "initialize",
                  params: {
                    protocolVersion: "2025-06-18",
                    capabilities: {},
                    clientInfo: { name: "t3code-peer-delivery-test", version: "1" },
                  },
                }),
                "application/json",
              ),
            ),
          ),
        );
        expect(badPeerDelivery.status).toBe(400);
        expect(yield* badPeerDelivery.text).toContain("invalid_peer_delivery");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** Answers each request in order with a status, or drops the connection for "drop". */
