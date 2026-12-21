import { describe, expect, it } from "@effect/vitest";
import { getTableName, type SQL, type Table } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import * as EnvironmentCredentials from "../environments/EnvironmentCredentials.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as ManagedEndpointProvider from "../environments/ManagedEndpointProvider.ts";
import * as HookInbox from "../hooks/HookInbox.ts";
import * as RelayRateLimiter from "../http/RelayRateLimiter.ts";
import * as SharedArtifactObjects from "../shares/SharedArtifactObjects.ts";
import * as T3ChatAccounts from "../t3chat/T3ChatAccounts.ts";
import * as AccountDeletion from "./AccountDeletion.ts";
import * as AccountEmails from "./AccountEmails.ts";

const signingKey = new TextEncoder().encode("clerk-webhook-test-signing-key");
const signingSecret = `whsec_${Base64.encode(signingKey)}`;

const config = {
  clerkWebhookSigningSecret: Redacted.make(signingSecret),
  managedEndpointNamespace: "dev",
} as unknown as RelayConfiguration.RelayConfiguration["Service"];

const SIGNED_AT_SECONDS = 1_800_000_000;

const clerkRequest = Effect.fn(function* (
  event: unknown,
  options: { readonly key?: Uint8Array } = {},
) {
  const body = JSON.stringify(event);
  const id = "msg_test";
  const timestamp = String(SIGNED_AT_SECONDS);
  const mac = yield* Mac.Mac;
  const key = yield* Mac.key(Mac.hmacSha256, options.key ?? signingKey);
  const signature = yield* mac.sign(key, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
  return HttpServerRequest.fromWeb(
    new Request("https://relay.test/v1/webhooks/clerk", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "svix-id": id,
        "svix-timestamp": timestamp,
        "svix-signature": `v1,${Base64.encode(signature)}`,
      },
      body,
    }),
  );
});

describe("Clerk webhook", () => {
  it.effect("returns 429 when rate limited and 413 for oversized webhook payloads", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(SIGNED_AT_SECONDS * 1_000);
      const req = yield* clerkRequest({ type: "user.deleted", data: { id: "user_1" } });

      const rateLimited = yield* AccountDeletion.handleClerkWebhook(req).pipe(
        Effect.provideService(RelayRateLimiter.RelayRateLimiter, {
          allowAuth: () => Effect.succeed(false),
          allowLink: () => Effect.succeed(true),
          allowConnect: () => Effect.succeed(true),
          allowShareView: () => Effect.succeed(true),
          allowSharePublish: () => Effect.succeed(true),
          allowShareReport: () => Effect.succeed(true),
          allowShareComment: () => Effect.succeed(true),
          allowShareCommentShare: () => Effect.succeed(true),
        }),
      );
      expect(rateLimited.status).toBe(429);
      expect(rateLimited.headers["retry-after"]).toBe(
        String(RelayRateLimiter.RELAY_AUTH_RATE_LIMIT.periodSeconds),
      );

      const oversized = HttpServerRequest.fromWeb(
        new Request("https://relay.test/v1/webhooks/clerk", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": String(300 * 1024),
          },
          body: "x",
        }),
      );
      const rejected = yield* AccountDeletion.handleClerkWebhook(oversized).pipe(
        Effect.provide(RelayRateLimiter.layerAllowAll),
      );
      expect(rejected.status).toBe(413);

      // Streamed/chunked body without Content-Length must abort reading as soon as 256 KiB is exceeded.
      let chunksPulled = 0;
      let streamCanceled = false;
      const chunk = new Uint8Array(64 * 1024);
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksPulled += 1;
          if (chunksPulled > 20) {
            controller.close();
            return;
          }
          controller.enqueue(chunk);
        },
        cancel() {
          streamCanceled = true;
        },
      });
      const streamedOversized = HttpServerRequest.fromWeb(
        new Request("https://relay.test/v1/webhooks/clerk", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: stream,
          duplex: "half",
        } as RequestInit),
      );
      const rejectedStream = yield* AccountDeletion.handleClerkWebhook(streamedOversized).pipe(
        Effect.provide(RelayRateLimiter.layerAllowAll),
      );
      expect(rejectedStream.status).toBe(413);
      // 4 * 64 KiB = 256 KiB, 5th chunk crosses the limit; must stop well before all 20 chunks.
      expect(chunksPulled).toBeLessThanOrEqual(6);
      expect(streamCanceled).toBe(true);
    }).pipe(
      Effect.provideService(RelayConfiguration.RelayConfiguration, config),
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(AccountDeletion.AccountDeletion, {}),
          Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
        ),
      ),
    ),
  );
});

const dialect = new PgDialect();
const params = (condition: SQL | undefined) =>
  condition === undefined ? [] : dialect.sqlToQuery(condition).params;

describe("AccountDeletion", () => {
  it.effect(
    "coordinates artifact share purge under the per-owner advisory lock and fails closed on R2 errors",
    () => {
      const calls: Array<string> = [];
      let failR2Delete = true;
      let shareRows: ReadonlyArray<{ readonly shareId: string; readonly r2ObjectKey: string }> = [
        {
          shareId: "share-del-1",
          r2ObjectKey: "shares/user_shares/share-del-1/1-abc.bin",
        },
      ];
      const fakeDb = {
        execute: (query: SQL) =>
          Effect.sync(() => {
            calls.push(`lock ${params(query).join(",")}`);
          }),
        select: () => ({
          from: (table: Table) => ({
            where: () => {
              const name = getTableName(table);
              const rows = Effect.sync(() => {
                calls.push(`select ${name}`);
                return name === "relay_artifact_shares" ? shareRows : [];
              });
              return Object.assign(rows, { limit: () => Effect.succeed([]) });
            },
          }),
        }),
        update: (table: Table) => ({
          set: () => ({
            where: () =>
              Effect.sync(() => {
                calls.push(`update ${getTableName(table)}`);
              }),
          }),
        }),
        delete: (table: Table) => ({
          where: () => {
            const name = getTableName(table);
            const done = Effect.sync(() => {
              calls.push(`delete ${name}`);
            });
            return Object.assign(done, {
              returning: () =>
                Effect.as(
                  done,
                  name === "relay_artifact_shares"
                    ? shareRows.map((row) => ({ shareId: row.shareId }))
                    : [],
                ),
            });
          },
        }),
      } as unknown as RelayDb.RelayDb["Service"];

      const r2Layer = Layer.succeed(SharedArtifactObjects.SharedArtifactObjects, {
        put: () => Effect.void,
        get: () => Effect.succeed(null),
        delete: () => Effect.void,
        deletePrefix: (prefix) =>
          Effect.suspend(() => {
            calls.push(`r2-delete-prefix ${prefix}`);
            if (failR2Delete) {
              return Effect.fail(
                new SharedArtifactObjects.SharedArtifactObjectError({
                  operation: "delete",
                  key: prefix,
                  cause: new Error("R2 outage"),
                }),
              );
            }
            return Effect.void;
          }),
      });

      return Effect.gen(function* () {
        const accounts = yield* AccountDeletion.AccountDeletion;

        // When R2 purge fails, deletion fails in stage "purge-shared-artifacts" and does NOT delete DB rows.
        const err = yield* Effect.flip(accounts.deleteAccount({ userId: "user_shares" }));
        expect(err.stage).toBe("purge-shared-artifacts");
        expect(calls).toContain("lock artifact-share-owner:user_shares");
        expect(calls).toContain("update relay_artifact_shares");
        expect(calls).toContain("r2-delete-prefix shares/user_shares/");
        expect(calls.some((call) => call.startsWith("delete relay_artifact_shares"))).toBe(false);

        // Once R2 recovers, retrying purges shares/<ownerUserId>/ and deletes the share rows under the per-owner advisory lock.
        calls.length = 0;
        failR2Delete = false;
        yield* accounts.deleteAccount({ userId: "user_shares" });
        expect(
          calls.filter((call) => call === "lock artifact-share-owner:user_shares"),
        ).toHaveLength(2);
        expect(calls).toContain("r2-delete-prefix shares/user_shares/");
        expect(calls).toContain("delete relay_artifact_shares");

        // Even when no DB rows exist, AccountDeletion still sweeps shares/<ownerUserId>/ to purge orphaned R2 objects.
        calls.length = 0;
        shareRows = [];
        yield* accounts.deleteAccount({ userId: "user_orphans" });
        expect(calls).toContain("r2-delete-prefix shares/user_orphans/");
      }).pipe(
        Effect.provide(
          AccountDeletion.layer.pipe(
            Layer.provide(r2Layer),
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(AccountEmails.AccountEmails, {}),
                Layer.succeed(RelayDb.RelayDb, fakeDb),
                Layer.succeed(RelayDb.RelayTransactions, { withTransaction: (effect) => effect }),
                Layer.succeed(RelayConfiguration.RelayConfiguration, config),
                Layer.mock(T3ChatAccounts.T3ChatAccounts, { available: false }),
                Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
                Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
                Layer.mock(HookInbox.HookInbox, {}),
                Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
              ),
            ),
          ),
        ),
      );
    },
  );
});
