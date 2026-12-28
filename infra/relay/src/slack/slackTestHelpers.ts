// oxlint-disable-next-line effecttsgo/node-builtin-import -- generateKeyPairSync has no Effect equivalent.
import * as NodeCrypto from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import * as Base64 from "effect/encoding/Base64";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as RelayConfiguration from "../Config.ts";
import * as WebCrypto from "../WebCrypto.ts";
import * as CloudMintSigner from "../auth/CloudMintSigner.ts";
import * as UserAdmission from "../auth/UserAdmission.ts";
import * as RelayDb from "../db.ts";
import {
  relayEnvironmentLinks,
  relaySlackInstallations,
  relaySlackWorkspaces,
} from "../persistence/schema.ts";
import { bytesToHex, encryptBotToken } from "./SlackCrypto.ts";

export const TEST_SLACK_APP_ID = "A0TESTAPP1";
export const TEST_SLACK_CLIENT_ID = "client-test-1";
export const TEST_SLACK_CLIENT_SECRET = "client-secret-test-1";
export const TEST_SLACK_SIGNING_SECRET = "signing-secret-test-1";
export const TEST_SLACK_ENCRYPTION_KEY = Base64.encode(
  new Uint8Array(32).map((_, idx) => (idx * 7 + 13) & 0xff),
);
export const TEST_RELAY_ISSUER = "https://relay.b3hub.dev";
export const TEST_TUNNEL_BASE_DOMAIN = "tunnels.b3hub.dev";

export function makeTestEd25519KeyPair() {
  const pair = NodeCrypto.generateKeyPairSync("ed25519");
  return {
    privateKeyPem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

export function makeTestRelayConfig(overrides?: {
  readonly cloudMintPrivateKey?: string;
  readonly cloudMintPublicKey?: string;
  readonly slack?: RelayConfiguration.SlackRelaySettings | undefined;
}): RelayConfiguration.RelayConfiguration["Service"] {
  const keys =
    overrides?.cloudMintPrivateKey && overrides?.cloudMintPublicKey
      ? {
          privateKeyPem: overrides.cloudMintPrivateKey,
          publicKeyPem: overrides.cloudMintPublicKey,
        }
      : makeTestEd25519KeyPair();
  return RelayConfiguration.RelayConfiguration.of({
    relayIssuer: TEST_RELAY_ISSUER,
    apns: null,
    apnsDeliveryJobSigningSecret: Redacted.make("apns-test-secret"),
    clerkSecretKey: Redacted.make("sk_test_relay"),
    clerkPublishableKey: "pk_test_relay",
    clerkJwtAudience: "t3-code-relay",
    cloudMintPrivateKey: Redacted.make(keys.privateKeyPem),
    cloudMintPublicKey: keys.publicKeyPem,
    managedEndpointBaseDomain: TEST_TUNNEL_BASE_DOMAIN,
    managedEndpointNamespace: "test",
    managedEndpointConnectorTokenKey: Redacted.make("unused"),
    ...(overrides && "slack" in overrides
      ? overrides.slack !== undefined
        ? { slack: overrides.slack }
        : {}
      : {
          slack: {
            appId: TEST_SLACK_APP_ID,
            clientId: TEST_SLACK_CLIENT_ID,
            clientSecret: Redacted.make(TEST_SLACK_CLIENT_SECRET),
            signingSecret: Redacted.make(TEST_SLACK_SIGNING_SECRET),
            tokenEncryptionKey: Redacted.make(TEST_SLACK_ENCRYPTION_KEY),
          },
        }),
  });
}

export const layerTestCrypto = Layer.mergeAll(
  Digest.layerWebCrypto,
  Mac.layerWebCrypto,
  Signature.layerWebCrypto,
  Layer.succeed(WebCrypto.WebCrypto, { subtle: globalThis.crypto.subtle }),
).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));

function wrapDrizzleBuilderAsEffect(target: unknown): unknown {
  if (target === null || typeof target !== "object") return target;
  const isThenable = typeof (target as { then?: unknown }).then === "function";
  if (isThenable) {
    const effect = Effect.suspend(() => Effect.promise(() => target as Promise<unknown>));
    return new Proxy(effect, {
      get(effTarget, prop) {
        if (prop in effTarget) {
          const val = Reflect.get(effTarget, prop, effTarget);
          return typeof val === "function" ? val.bind(effTarget) : val;
        }
        const builderVal = Reflect.get(target as object, prop);
        if (typeof builderVal === "function") {
          return (...args: Array<unknown>) =>
            wrapDrizzleBuilderAsEffect(
              (builderVal as (...inner: Array<unknown>) => unknown).apply(target, args),
            );
        }
        return builderVal;
      },
    });
  }
  return new Proxy(target as object, {
    get(obj, prop, receiver) {
      const value = Reflect.get(obj, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: Array<unknown>) =>
        wrapDrizzleBuilderAsEffect(
          (value as (...inner: Array<unknown>) => unknown).apply(obj, args),
        );
    },
  });
}

export const makeSlackTestDb = Effect.gen(function* () {
  const pg = yield* Effect.acquireRelease(
    Effect.promise(() => PGlite.create()),
    (client) => Effect.promise(() => client.close()),
  );
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const migrationsDir = yield* path.fromFileUrl(
    new URL("../../migrations/postgres/", import.meta.url),
  );
  for (const name of (yield* fs.readDirectory(migrationsDir)).toSorted()) {
    const migration = yield* fs.readFileString(`${migrationsDir}${name}/migration.sql`);
    yield* Effect.promise(() => pg.exec(migration));
  }
  const pgDrizzle = drizzle({ client: pg });
  let txChain: Promise<void> = Promise.resolve();
  const withTransaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.acquireUseRelease(
        Effect.promise(() => {
          let unlock!: () => void;
          const gate = new Promise<void>((resolve) => {
            unlock = resolve;
          });
          const prev = txChain;
          txChain = prev.then(() => gate);
          return prev.then(() => unlock);
        }),
        () =>
          Effect.promise(() => pg.exec("BEGIN")).pipe(
            Effect.andThen(Effect.exit(restore(effect))),
            Effect.flatMap((exit) =>
              exit._tag === "Success"
                ? Effect.promise(() => pg.exec("COMMIT")).pipe(Effect.as(exit.value))
                : Effect.promise(() => pg.exec("ROLLBACK")).pipe(Effect.andThen(exit)),
            ),
          ),
        (unlock) => Effect.sync(unlock),
      ),
    );
  const effectDb = new Proxy(wrapDrizzleBuilderAsEffect(pgDrizzle) as RelayDb.RelayDb["Service"], {
    get(target, prop, receiver) {
      if (prop === "$client") {
        return { withTransaction };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const dbLayer = Layer.mergeAll(
    Layer.succeed(RelayDb.RelayDb, effectDb),
    Layer.succeed(RelayDb.RelayTransactions, { withTransaction }),
  );
  return { pg, db: effectDb, dbLayer };
});

export const layerAllowAllUsers = Layer.succeed(UserAdmission.UserAdmission, {
  check: Effect.fn("test.UserAdmission.check")(() => Effect.succeed("allowed" as const)),
  checkMany: Effect.fn("test.UserAdmission.checkMany")((userIds: ReadonlyArray<string>) =>
    Effect.succeed(new Map(userIds.map((id) => [id, "allowed" as const]))),
  ),
});

export function makeMockHttpClientLayer(
  handler: (request: {
    readonly method: string;
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly bodyText: string;
  }) => Response | Promise<Response>,
) {
  const client = HttpClient.make((request, url) =>
    Effect.promise(async () => {
      let bodyText = "";
      if (request.body._tag === "Uint8Array") {
        bodyText = new TextDecoder().decode(request.body.body);
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(request.headers)) {
        if (typeof v === "string") headers[k.toLowerCase()] = v;
      }
      const webResponse = await handler({
        method: request.method,
        url: url.toString(),
        headers,
        bodyText,
      });
      return HttpClientResponse.fromWeb(request, webResponse);
    }),
  );
  return Layer.succeed(HttpClient.HttpClient, client);
}

export const signSlackWebhookBody = Effect.fn("test.signSlackWebhookBody")(function* (input: {
  readonly signingSecret?: string;
  readonly timestampSeconds: number;
  readonly rawBody: Uint8Array | string;
}) {
  const mac = yield* Mac.Mac;
  const key = yield* Mac.key(
    Mac.hmacSha256,
    new TextEncoder().encode(input.signingSecret ?? TEST_SLACK_SIGNING_SECRET),
  );
  const prefixBytes = new TextEncoder().encode(`v0:${input.timestampSeconds}:`);
  const bodyBytes =
    typeof input.rawBody === "string" ? new TextEncoder().encode(input.rawBody) : input.rawBody;
  const basestring = new Uint8Array(prefixBytes.byteLength + bodyBytes.byteLength);
  basestring.set(prefixBytes, 0);
  basestring.set(bodyBytes, prefixBytes.byteLength);
  const tag = yield* mac.sign(key, basestring);
  return `v0=${bytesToHex(tag)}`;
});

export const seedEnvironmentLink = Effect.fn("test.seedEnvironmentLink")(function* (
  db: RelayDb.RelayDb["Service"],
  input: {
    readonly userId: string;
    readonly environmentId: string;
    readonly environmentPublicKey: string;
    readonly label?: string;
    readonly hostname?: string;
  },
) {
  const nowIso = "2026-12-08T20:00:00.000Z";
  const host = input.hostname ?? `${input.environmentId}.${TEST_TUNNEL_BASE_DOMAIN}`;
  yield* db.insert(relayEnvironmentLinks).values({
    userId: input.userId,
    environmentId: input.environmentId,
    environmentLabel: input.label ?? input.environmentId,
    environmentPublicKey: input.environmentPublicKey,
    endpointHttpBaseUrl: `https://${host}`,
    endpointWsBaseUrl: `wss://${host}`,
    endpointProviderKind: "cloudflare_tunnel",
    notificationsEnabled: true,
    liveActivitiesEnabled: true,
    managedTunnelsEnabled: true,
    holdWebhooksWhileOffline: false,
    createdByDeviceId: null,
    revokedAt: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
});

export const seedSlackWorkspaceAndInstallation = Effect.fn("test.seedSlackInstallation")(function* (
  db: RelayDb.RelayDb["Service"],
  input: {
    readonly teamId: string;
    readonly teamName?: string;
    readonly botUserId?: string;
    readonly botToken?: string;
    readonly scopes?: string;
    readonly installationId: string;
    readonly slackUserId: string;
    readonly ownerUserId: string;
    readonly environmentId: string;
    readonly environmentPublicKey: string;
    readonly dmChannelId?: string | null;
    readonly homeChannelIds?: ReadonlyArray<string>;
    readonly hasEnabledHubs?: boolean | null;
    readonly status?: "active" | "reauth_required";
  },
) {
  const nowIso = "2026-12-08T20:00:00.000Z";
  const encrypted = yield* encryptBotToken({
    key: Redacted.make(TEST_SLACK_ENCRYPTION_KEY),
    plaintext: input.botToken ?? "xoxb-test-bot-token",
    teamId: input.teamId,
    appId: TEST_SLACK_APP_ID,
  });
  yield* db
    .insert(relaySlackWorkspaces)
    .values({
      teamId: input.teamId,
      teamName: input.teamName ?? "Pangram Labs",
      appId: TEST_SLACK_APP_ID,
      botUserId: input.botUserId ?? "U_BOT_1",
      botTokenCiphertext: encrypted.ciphertextBase64,
      botTokenIv: encrypted.ivBase64,
      tokenKeyVersion: encrypted.keyVersion,
      scopes:
        input.scopes ??
        "app_mentions:read,chat:write,im:history,reactions:write,channels:history,groups:history,users:read",
      status: "active",
      installedAt: nowIso,
      revokedAt: null,
      updatedAt: nowIso,
    })
    .onConflictDoNothing();
  yield* db.insert(relaySlackInstallations).values({
    installationId: input.installationId,
    teamId: input.teamId,
    slackUserId: input.slackUserId,
    ownerUserId: input.ownerUserId,
    environmentId: input.environmentId,
    environmentPublicKey: input.environmentPublicKey,
    status: input.status ?? "active",
    dmChannelId: input.dmChannelId ?? null,
    homeChannelsJson: input.homeChannelIds ?? [],
    hasEnabledHubs: input.hasEnabledHubs === undefined ? true : input.hasEnabledHubs,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
});

export const makeSignerLayer = (config: RelayConfiguration.RelayConfiguration["Service"]) =>
  CloudMintSigner.layer.pipe(
    Layer.provideMerge(RelayConfiguration.layer(config)),
    Layer.provideMerge(layerTestCrypto),
  );
