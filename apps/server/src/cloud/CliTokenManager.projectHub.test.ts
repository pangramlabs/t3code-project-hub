import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Terminal from "effect/Terminal";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as CliTokenManager from "./CliTokenManager.ts";

const TEST_ENV = {
  T3CODE_CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
  T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_client_test",
};

it.effect(
  "loopback login opens the matching hosted app origin (default Hub, T3-relay override, or custom Hub)",
  () =>
    Effect.gen(function* () {
      const cases = [
        { hostedAppUrl: undefined, expectedOrigin: "https://app.b3hub.dev" },
        { hostedAppUrl: "https://app.t3.codes", expectedOrigin: "https://app.t3.codes" },
        { hostedAppUrl: "https://hub.example.dev/", expectedOrigin: "https://hub.example.dev" },
      ] as const;

      for (const { hostedAppUrl, expectedOrigin } of cases) {
        const launchedUrls: Array<string> = [];
        const inputQueue = yield* Queue.bounded<Terminal.UserInput, Cause.Done>(2);
        yield* Queue.offer(inputQueue, {
          input: Option.none(),
          key: { name: "enter", ctrl: false, meta: false, shift: false },
        });
        yield* Queue.offer(inputQueue, {
          input: Option.some("h"),
          key: { name: "h", ctrl: false, meta: false, shift: false },
        });
        const env: Record<string, string> = {
          T3CODE_CLERK_PUBLISHABLE_KEY: TEST_ENV.T3CODE_CLERK_PUBLISHABLE_KEY,
          T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: TEST_ENV.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID,
          ...(hostedAppUrl !== undefined ? { T3CODE_HOSTED_APP_URL: hostedAppUrl } : {}),
        };

        const result = yield* Effect.gen(function* () {
          const manager = yield* CliTokenManager.CloudCliTokenManager;
          return yield* manager.get;
        }).pipe(
          Effect.provide(
            CliTokenManager.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(
                    HttpClient.HttpClient,
                    HttpClient.make(() => Effect.die("unexpected HTTP request")),
                  ),
                  Layer.mock(ServerSecretStore.ServerSecretStore)({
                    get: () => Effect.succeedNone,
                  }),
                  Layer.mock(ExternalLauncher.ExternalLauncher)({
                    launchBrowser: (url) =>
                      Effect.sync(() => {
                        launchedUrls.push(url);
                      }),
                  }),
                  Layer.succeed(
                    Terminal.Terminal,
                    Terminal.make({
                      columns: Effect.succeed(80),
                      rows: Effect.succeed(24),
                      size: Queue.unbounded<Terminal.Size, Cause.Done>(),
                      readInput: Effect.succeed(inputQueue),
                      readLine: Effect.succeed(""),
                      display: () => Effect.void,
                    }),
                  ),
                  NodeCrypto.layer,
                ),
              ),
              Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
            ),
          ),
        );

        assert.deepEqual(result, { _tag: "HeadlessRequested" });
        assert.lengthOf(launchedUrls, 1);
        const launched = new URL(launchedUrls[0]!);
        assert.equal(launched.origin, expectedOrigin);
        assert.equal(launched.pathname, "/connect");
      }
    }),
);
