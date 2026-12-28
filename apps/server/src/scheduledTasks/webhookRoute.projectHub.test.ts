import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { describe, expect, it } from "@effect/vitest";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import {
  ScheduledTaskWebhookDeliveryId,
  ScheduledTaskError,
} from "@t3tools/contracts/scheduledTask";
import {
  ScheduledTaskService,
  type WebhookTriggerRequest,
  type WebhookTriggerResult,
} from "./ScheduledTaskService.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CLOUD_MINT_PUBLIC_KEY, RELAY_ISSUER_SECRET } from "../cloud/config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as StateOwnership from "../environment/StateOwnership.ts";
import * as RelayDeliveryProof from "./RelayDeliveryProof.ts";
import * as WebhookRoute from "./webhookRoute.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as Workflows from "../workflows/Workflows.ts";

class WebhookTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.webhooks) {}

const environmentId = EnvironmentId.make("env-1");
const relayIssuer = "https://relay.example.test";
const mintKeys = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const linkedSecrets: ReadonlyMap<string, string> = new Map([
  [CLOUD_MINT_PUBLIC_KEY, mintKeys.publicKey],
  [RELAY_ISSUER_SECRET, relayIssuer],
]);

const workflowDeliveries: Array<Parameters<Workflows.Workflows["Service"]["deliver"]>[0]> = [];
const hooks = Layer.mock(Workflows.Workflows)({
  deliver: (delivery) =>
    Effect.sync(() => {
      workflowDeliveries.push(delivery);
      return delivery.token === "tok" ? Option.some({ runId: "run-1" }) : Option.none();
    }).pipe(
      Effect.filterOrFail(
        () => delivery.token !== "busy",
        () => new Workflows.WorkflowHookBusyError({ hook: "push" }),
      ),
    ),
});

const handlerFor = (
  trigger: (
    request: WebhookTriggerRequest,
  ) => Effect.Effect<WebhookTriggerResult, ScheduledTaskError>,
  secrets: ReadonlyMap<string, string> = linkedSecrets,
  ownership: Layer.Layer<StateOwnership.StateOwnership> = StateOwnership.layerOwned,
) =>
  HttpRouter.toWebHandler(
    HttpApiBuilder.layer(WebhookTestApi).pipe(
      Layer.provide(WebhookRoute.layer),
      Layer.provide(ownership),
      Layer.provide(RelayDeliveryProof.layer),
      Layer.provide(Layer.mock(ScheduledTaskService)({ triggerWebhook: trigger })),
      Layer.provide([hooks, ManagedPolicy.layerTest()]),
      Layer.provide(
        Layer.mock(ServerSecretStore.ServerSecretStore)({
          get: (name) =>
            Effect.succeed(
              Option.map(Option.fromUndefinedOr(secrets.get(name)), (value) =>
                new TextEncoder().encode(value),
              ),
            ),
        }),
      ),
      Layer.provide(
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
      Layer.provide(
        HttpPlatform.layer.pipe(
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(Etag.layerWeak),
        ),
      ),
      Layer.provide([NodeServices.layer, PlatformNodeCrypto.layer, FetchHttpClient.layer]),
    ),
    { disableLogger: true },
  );

const post = (
  path: string,
  body: string | Uint8Array<ArrayBuffer>,
  headers: Record<string, string> = {},
) => new Request(`http://env.local${path}`, { method: "POST", body, headers });

describe("webhook route", () => {
  it.live(
    "a server booted on a copied database leaves a bound task's deliveries for the owner",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-webhook-copy-" });
        const live = path.join(directory, "live.sqlite");
        const copy = path.join(directory, "copy.sqlite");
        // Booted as `bootedAs`, a new database names it as owner; a copy keeps that row.
        const boot = (filename: string, bootedAs: EnvironmentId) =>
          StateOwnership.layer.pipe(
            Layer.provide(NodeSqliteClient.layer({ filename })),
            Layer.provide(
              Layer.succeed(
                ServerEnvironment.ServerEnvironmentIdentity,
                ServerEnvironment.ServerEnvironmentIdentity.of({
                  getEnvironmentId: Effect.succeed(bootedAs),
                }),
              ),
            ),
            Layer.orDie,
          );
        // Building the layer is the boot: it records the owner.
        yield* Effect.provide(Effect.void, boot(live, environmentId));
        yield* fs.copyFile(live, copy);
        for (const [filename, bootedAs, expected] of [
          [copy, EnvironmentId.make("env-copy"), { status: 503, calls: 0 }],
          [live, environmentId, { status: 202, calls: 1 }],
        ] as const) {
          let calls = 0;
          const { handler, dispose } = handlerFor(
            () => {
              calls += 1;
              return Effect.succeed({
                _tag: "accepted",
                deliveryId: ScheduledTaskWebhookDeliveryId.make("delivery:bound"),
                outcome: "accepted",
              });
            },
            linkedSecrets,
            boot(filename, bootedAs),
          );
          const response = yield* Effect.promise(() =>
            handler(post("/api/hooks/bound-task/tok", "{}")),
          ).pipe(Effect.ensuring(Effect.promise(dispose)));
          expect({ status: response.status, calls }).toEqual(expected);
          if (expected.status === 503) {
            // T3 Connect holds a 503 and delivers it again later, so nothing is lost.
            expect(response.headers.get("x-t3-hook-outcome")).toBe("copied_state");
          }
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
