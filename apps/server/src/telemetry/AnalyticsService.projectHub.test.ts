import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "./AnalyticsService.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "AnalyticsService (Project Hub)",
  (it) => {
    it.effect(
      "sends nothing when telemetry host is unset and uses PostHog /batch/ when host + key are set",
      () =>
        Effect.gen(function* () {
          const requests: Array<string> = [];
          const client = HttpClient.make((request) => {
            requests.push(request.url);
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(null, { status: 204 })),
            );
          });
          const recordWith = (env: Readonly<Record<string, unknown>>) =>
            Effect.gen(function* () {
              const analytics = yield* AnalyticsService.AnalyticsService;
              const queued = yield* analytics.record("provider.turn.completed", {
                provider: "codex",
              });
              yield* analytics.flush;
              return queued;
            }).pipe(
              Effect.provide(
                AnalyticsService.layer.pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      ServerConfig.ServerConfig.layerTest(process.cwd(), {
                        prefix: "t3-telemetry-hub-default-",
                      }),
                      ConfigProvider.layer(ConfigProvider.fromUnknown(env)),
                      Layer.succeed(HostProcess.Environment, {}),
                      Layer.succeed(HostProcess.Platform, "linux"),
                      Layer.succeed(HostProcess.Architecture, "x64"),
                      Layer.succeed(HttpClient.HttpClient, client),
                      ManagedPolicy.layerTest(),
                      ServerSettings.layerTest(),
                    ),
                  ),
                ),
              ),
            );

          assert.equal(yield* recordWith({}), false);
          assert.equal(yield* recordWith({ T3CODE_TELEMETRY_KEY: "phc_test_key" }), false);
          assert.deepEqual(requests, []);

          assert.equal(
            yield* recordWith({
              T3CODE_TELEMETRY_HOST: "http://ingest",
              T3CODE_TELEMETRY_KEY: "phc_k",
            }),
            true,
          );
          assert.deepEqual(requests, ["http://ingest/batch/"]);
        }),
    );
  },
);
