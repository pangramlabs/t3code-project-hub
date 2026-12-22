import * as NodeServices from "@effect/platform-node/NodeServices";
import { PGlite } from "@electric-sql/pglite";
import { DEFAULT_MAX_LINKED_ENVIRONMENTS } from "@t3tools/contracts/relay";
import { drizzle } from "drizzle-orm/pglite";
import * as Context from "effect/Context";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import * as RelayDb from "../db.ts";
import {
  relayEnvironmentLinks,
  relayManagedEndpointAllocations,
  relaySlackInstallations,
  relaySlackOAuthStates,
} from "../persistence/schema.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";

describe("EnvironmentLinks", () => {
  it.effect("carries the webhook-hold opt-in over only from links with the same key", () => {
    const inserted: Array<Record<string, unknown>> = [];
    const revoked: Array<{ values: Record<string, unknown>; condition: unknown }> = [];
    const fakeDb = {
      $client: {
        withTransaction: (effect: Effect.Effect<unknown>) => effect,
      },
      execute: () => Effect.void,
      select: () => ({
        from: () => ({
          where: () =>
            Object.assign(Effect.succeed([{ activeEnvironments: 0, storedEnvironments: 0 }]), {
              limit: () => Effect.succeed([]),
            }),
        }),
      }),
      delete: () => ({
        where: () => Effect.void,
      }),
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: (condition: unknown) => {
            const run = Effect.sync(() => {
              revoked.push({ values, condition });
              return [];
            });
            return Object.assign(run, { returning: () => run });
          },
        }),
      }),
      insert: () => ({
        values: (values: Record<string, unknown>) => {
          inserted.push(values);
          return { onConflictDoUpdate: () => Effect.void };
        },
      }),
    } as unknown as RelayDb.RelayDb["Service"];

    return Effect.gen(function* () {
      const links = yield* EnvironmentLinks.EnvironmentLinks;
      yield* links.upsert({
        userId: "user-1",
        request: {
          notificationsEnabled: false,
          liveActivitiesEnabled: false,
          managedTunnelsEnabled: true,
        } as never,
        proof: {
          environmentId: "env-1",
          environmentPublicKey: "public-key-1",
          descriptor: { label: "Laptop" },
        } as never,
        endpoint: { httpBaseUrl: "https://a.example", wsBaseUrl: "wss://a.example" } as never,
      });
      const query = new PgDialect().sqlToQuery(inserted[0]?.holdWebhooksWhileOffline as never);
      expect(query.sql).toContain("environment_public_key");
      expect(query.params).toEqual(["env-1", "public-key-1"]);
      expect(revoked).toHaveLength(1);
      expect(revoked[0]?.values.revokedAt).toEqual(inserted[0]?.updatedAt);
      const priorLinks = new PgDialect().sqlToQuery(revoked[0]?.condition as never);
      expect(priorLinks.sql).toContain('"user_id" <>');
      expect(priorLinks.sql).toContain('"revoked_at" is null');
      expect(priorLinks.params).toEqual(["env-1", "public-key-1", "user-1"]);
    }).pipe(
      Effect.provide(
        EnvironmentLinks.layer.pipe(Layer.provide(Layer.succeed(RelayDb.RelayDb, fakeDb))),
      ),
    );
  });

  it.effect("revokes only the active link owned by the requesting user", () => {
    const deleteConditions: Array<unknown> = [];
    const updateValues: Array<Record<string, unknown>> = [];
    const whereConditions: Array<unknown> = [];
    const fakeDb = {
      $client: {
        withTransaction: (effect: Effect.Effect<unknown>) => effect,
      },
      delete: (table: unknown) => {
        if (table === relaySlackOAuthStates) {
          return { where: () => Effect.void };
        }
        expect(table).toBe(relayEnvironmentLinks);
        return {
          where: (condition: unknown) => {
            deleteConditions.push(condition);
            return {
              returning: () => Effect.succeed([]),
            };
          },
        };
      },
      update: (table: unknown) => {
        if (table === relaySlackInstallations) {
          return {
            set: () => ({
              where: () => ({
                returning: () => Effect.succeed([]),
              }),
            }),
          };
        }
        expect(table).toBe(relayEnvironmentLinks);
        return {
          set: (values: Record<string, unknown>) => {
            updateValues.push(values);
            return {
              where: (condition: unknown) => {
                whereConditions.push(condition);
                return {
                  returning: () => {
                    return Effect.succeed([
                      { environmentId: "env-1", environmentPublicKey: "key-1" },
                    ]);
                  },
                };
              },
            };
          },
        };
      },
    } as unknown as RelayDb.RelayDb["Service"];

    return Effect.gen(function* () {
      const links = yield* EnvironmentLinks.EnvironmentLinks;
      const revoked = yield* links.revokeForUser({
        userId: "user-1",
        environmentId: "env-1",
      });

      expect(revoked).toBe(true);
      expect(deleteConditions).toHaveLength(1);
      expect(updateValues).toHaveLength(1);
      expect(updateValues[0]?.revokedAt).toEqual(updateValues[0]?.updatedAt);
      expect(typeof updateValues[0]?.revokedAt).toBe("string");
      expect(whereConditions).toHaveLength(1);

      const dialect = new PgDialect();
      const deleteQuery = dialect.sqlToQuery(deleteConditions[0] as never);
      expect(deleteQuery.sql).toContain("not exists");
      expect(deleteQuery.sql).toContain('"relay_managed_endpoint_allocations"');
      const query = dialect.sqlToQuery(whereConditions[0] as never);
      expect(query.sql).toContain('"relay_environment_links"."user_id" = $1');
      expect(query.sql).toContain('"relay_environment_links"."environment_id" = $2');
      expect(query.sql).toContain('"relay_environment_links"."revoked_at" is null');
      expect(query.params).toEqual(["user-1", "env-1"]);
    }).pipe(
      Effect.provide(
        EnvironmentLinks.layer.pipe(Layer.provide(Layer.succeed(RelayDb.RelayDb, fakeDb))),
      ),
    );
  });

  it.effect(
    "enforces the per-user active environment link cap while allowing active relinks and ignoring revoked links",
    () =>
      Effect.gen(function* () {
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

        const db = drizzle({ client: pg });
        const effectDb = {
          $client: {
            withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
          },
          execute: (query: SQL) => Effect.promise(() => db.execute(query)),
          select: (fields?: Record<string, unknown>) => ({
            from: (table: typeof relayEnvironmentLinks) => ({
              where: (condition: SQL | undefined) => {
                const base = db
                  .select(fields as never)
                  .from(table)
                  .where(condition);
                const run = Effect.promise(() => base);
                return Object.assign(run, {
                  limit: (n: number) => Effect.promise(() => base.limit(n)),
                });
              },
            }),
          }),
          insert: (table: typeof relayEnvironmentLinks) => ({
            values: (values: typeof relayEnvironmentLinks.$inferInsert) => ({
              onConflictDoUpdate: (config: {
                target: unknown;
                set: Partial<typeof relayEnvironmentLinks.$inferInsert>;
              }) =>
                Effect.promise(() =>
                  db
                    .insert(table)
                    .values(values)
                    .onConflictDoUpdate(config as never),
                ),
            }),
          }),
          delete: (table: typeof relayEnvironmentLinks) => ({
            where: (condition: SQL | undefined) => {
              const base = db.delete(table).where(condition);
              return Object.assign(
                Effect.promise(() => base),
                {
                  returning: (fields: Record<string, unknown>) =>
                    Effect.promise(() => base.returning(fields as never)),
                },
              );
            },
          }),
          update: (table: typeof relayEnvironmentLinks) => ({
            set: (values: Partial<typeof relayEnvironmentLinks.$inferInsert>) => ({
              where: (condition: SQL | undefined) => {
                const base = db.update(table).set(values).where(condition);
                return Object.assign(
                  Effect.promise(() => base),
                  {
                    returning: (fields: Record<string, unknown>) =>
                      Effect.promise(() => base.returning(fields as never)),
                  },
                );
              },
            }),
          }),
        } as unknown as RelayDb.RelayDb["Service"];

        const links = yield* Effect.service(EnvironmentLinks.EnvironmentLinks).pipe(
          Effect.provide(
            EnvironmentLinks.layer.pipe(Layer.provide(Layer.succeed(RelayDb.RelayDb, effectDb))),
          ),
        );

        const upsertEnv = (environmentId: string, label = "Host") =>
          links.upsert({
            userId: "user-1",
            request: {
              notificationsEnabled: true,
              liveActivitiesEnabled: false,
              managedTunnelsEnabled: false,
            } as never,
            proof: {
              environmentId,
              environmentPublicKey: `key-${environmentId}`,
              descriptor: { label },
            } as never,
            endpoint: {
              httpBaseUrl: "http://127.0.0.1:3773/",
              wsBaseUrl: "ws://127.0.0.1:3773/",
              providerKind: "manual",
            },
          });

        // Fill up to DEFAULT_MAX_LINKED_ENVIRONMENTS - 1 active links, plus 2 revoked links.
        for (let i = 0; i < DEFAULT_MAX_LINKED_ENVIRONMENTS - 1; i++) {
          yield* upsertEnv(`env-${i}`);
        }
        yield* upsertEnv("revoked-a");
        expect(yield* links.revokeForUser({ userId: "user-1", environmentId: "revoked-a" })).toBe(
          true,
        );
        yield* upsertEnv("revoked-b");
        expect(yield* links.revokeForUser({ userId: "user-1", environmentId: "revoked-b" })).toBe(
          true,
        );

        // Revoked links do not count toward the cap, so the Nth active link succeeds.
        yield* upsertEnv(`env-${DEFAULT_MAX_LINKED_ENVIRONMENTS - 1}`);

        // At the cap: a new environment link is rejected.
        const newError = yield* Effect.flip(upsertEnv("env-over-cap"));
        expect(newError).toMatchObject({
          _tag: "EnvironmentLinkLimitExceeded",
          userId: "user-1",
          environmentId: "env-over-cap",
          maxEnvironments: DEFAULT_MAX_LINKED_ENVIRONMENTS,
          activeEnvironments: DEFAULT_MAX_LINKED_ENVIRONMENTS,
        });

        // At the cap: re-linking a previously revoked environment is also rejected.
        const relinkRevokedError = yield* Effect.flip(upsertEnv("revoked-a"));
        expect(relinkRevokedError).toMatchObject({
          _tag: "EnvironmentLinkLimitExceeded",
          environmentId: "revoked-a",
        });

        // At the cap: relinking an already-active environment succeeds.
        yield* upsertEnv("env-0", "Updated Label");
        expect((yield* links.getForUser({ userId: "user-1", environmentId: "env-0" }))?.label).toBe(
          "Updated Label",
        );

        // Revoking one active link frees room for a new one.
        expect(yield* links.revokeForUser({ userId: "user-1", environmentId: "env-0" })).toBe(true);
        yield* upsertEnv("env-after-revoke");
        expect(yield* links.listForUser({ userId: "user-1" })).toHaveLength(
          DEFAULT_MAX_LINKED_ENVIRONMENTS,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("serializes concurrent link attempts per user so they cannot bypass the cap", () => {
    class FakeTx extends Context.Service<FakeTx, { holdsUserLock: boolean }>()(
      "t3code-relay/environments/EnvironmentLinks.projectHub.test/FakeTx",
    ) {}
    const userLock = Semaphore.makeUnsafe(1);
    const activeEnvs = new Set<string>(
      Array.from({ length: DEFAULT_MAX_LINKED_ENVIRONMENTS - 2 }, (_, i) => `existing-${i}`),
    );
    const dialect = new PgDialect();
    const fakeDb = {
      $client: {
        withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => {
          const tx = { holdsUserLock: false };
          return effect.pipe(
            Effect.provideService(FakeTx, tx),
            Effect.ensuring(
              Effect.suspend(() => (tx.holdsUserLock ? userLock.release(1) : Effect.void)),
            ),
          );
        },
      },
      execute: (query: SQL) =>
        Effect.gen(function* () {
          const tx = yield* Effect.serviceOption(FakeTx);
          if (tx._tag === "None") return yield* Effect.die("advisory lock outside tx");
          const rendered = dialect.sqlToQuery(query);
          if (rendered.sql.includes("hashtextextended")) {
            yield* userLock.take(1);
            tx.value.holdsUserLock = true;
          }
          return [];
        }),
      select: () => ({
        from: () => ({
          where: (condition: SQL) => {
            const rendered = dialect.sqlToQuery(condition);
            const envId = String(rendered.params[1] ?? "");
            const isOtherCount = rendered.sql.includes(
              '"relay_environment_links"."environment_id" <>',
            );
            if (isOtherCount) {
              return Effect.yieldNow.pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    const count = [...activeEnvs].filter((id) => id !== envId).length;
                    return [
                      {
                        activeEnvironments: count,
                        storedEnvironments: count,
                      },
                    ];
                  }),
                ),
              );
            }
            return {
              limit: () =>
                Effect.sync(() =>
                  activeEnvs.has(envId) ? [{ environmentId: envId, revokedAt: null }] : [],
                ),
            };
          },
        }),
      }),
      delete: () => ({
        where: () => Effect.void,
      }),
      insert: () => ({
        values: (values: { readonly environmentId: string }) => ({
          onConflictDoUpdate: () =>
            Effect.yieldNow.pipe(
              Effect.andThen(Effect.sync(() => void activeEnvs.add(values.environmentId))),
            ),
        }),
      }),
      update: () => ({
        set: () => ({
          where: () => Object.assign(Effect.void, { returning: () => Effect.succeed([]) }),
        }),
      }),
    } as unknown as RelayDb.RelayDb["Service"];

    return Effect.gen(function* () {
      const links = yield* EnvironmentLinks.EnvironmentLinks;
      const results = yield* Effect.forEach(
        ["race-0", "race-1", "race-2", "race-3"],
        (environmentId) =>
          links
            .upsert({
              userId: "user-1",
              request: {
                notificationsEnabled: false,
                liveActivitiesEnabled: false,
                managedTunnelsEnabled: false,
              } as never,
              proof: {
                environmentId,
                environmentPublicKey: `key-${environmentId}`,
                descriptor: { label: environmentId },
              } as never,
              endpoint: {
                httpBaseUrl: "http://127.0.0.1:3773/",
                wsBaseUrl: "ws://127.0.0.1:3773/",
                providerKind: "manual",
              },
            })
            .pipe(Effect.result),
        { concurrency: "unbounded" },
      );

      expect(activeEnvs.size).toBe(DEFAULT_MAX_LINKED_ENVIRONMENTS);
      expect(results.filter((result) => result._tag === "Success")).toHaveLength(2);
      expect(
        results.filter(
          (result) =>
            result._tag === "Failure" && result.failure._tag === "EnvironmentLinkLimitExceeded",
        ),
      ).toHaveLength(2);
    }).pipe(
      Effect.provide(
        EnvironmentLinks.layer.pipe(Layer.provide(Layer.succeed(RelayDb.RelayDb, fakeDb))),
      ),
    );
  });

  it.effect(
    "bounds stored rows across link/unlink churn while preserving revoked rows that still owe managed-tunnel teardown",
    () =>
      Effect.gen(function* () {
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

        const db = drizzle({ client: pg });
        const effectDb = {
          $client: {
            withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
          },
          execute: (query: SQL) => Effect.promise(() => db.execute(query)),
          select: (fields?: Record<string, unknown>) => ({
            from: (table: typeof relayEnvironmentLinks) => ({
              where: (condition: SQL | undefined) => {
                const base = db
                  .select(fields as never)
                  .from(table)
                  .where(condition);
                const run = Effect.promise(() => base);
                return Object.assign(run, {
                  limit: (n: number) => Effect.promise(() => base.limit(n)),
                });
              },
            }),
          }),
          insert: (table: typeof relayEnvironmentLinks) => ({
            values: (values: typeof relayEnvironmentLinks.$inferInsert) => ({
              onConflictDoUpdate: (config: {
                target: unknown;
                set: Partial<typeof relayEnvironmentLinks.$inferInsert>;
              }) =>
                Effect.promise(() =>
                  db
                    .insert(table)
                    .values(values)
                    .onConflictDoUpdate(config as never),
                ),
            }),
          }),
          delete: (table: typeof relayEnvironmentLinks) => ({
            where: (condition: SQL | undefined) => {
              const base = db.delete(table).where(condition);
              return Object.assign(
                Effect.promise(() => base),
                {
                  returning: (fields: Record<string, unknown>) =>
                    Effect.promise(() => base.returning(fields as never)),
                },
              );
            },
          }),
          update: (table: typeof relayEnvironmentLinks) => ({
            set: (values: Partial<typeof relayEnvironmentLinks.$inferInsert>) => ({
              where: (condition: SQL | undefined) => {
                const base = db.update(table).set(values).where(condition);
                return Object.assign(
                  Effect.promise(() => base),
                  {
                    returning: (fields: Record<string, unknown>) =>
                      Effect.promise(() => base.returning(fields as never)),
                  },
                );
              },
            }),
          }),
        } as unknown as RelayDb.RelayDb["Service"];

        const links = yield* Effect.service(EnvironmentLinks.EnvironmentLinks).pipe(
          Effect.provide(
            EnvironmentLinks.layer.pipe(Layer.provide(Layer.succeed(RelayDb.RelayDb, effectDb))),
          ),
        );

        const upsertEnv = (environmentId: string, managedTunnelsEnabled: boolean) =>
          links.upsert({
            userId: "user-churn",
            request: {
              notificationsEnabled: true,
              liveActivitiesEnabled: false,
              managedTunnelsEnabled,
            } as never,
            proof: {
              environmentId,
              environmentPublicKey: `key-${environmentId}`,
              descriptor: { label: environmentId },
            } as never,
            endpoint: managedTunnelsEnabled
              ? {
                  httpBaseUrl: `https://${environmentId}.b3tunnels.dev/`,
                  wsBaseUrl: `wss://${environmentId}.b3tunnels.dev/ws`,
                  providerKind: "cloudflare_tunnel",
                }
              : {
                  httpBaseUrl: "http://127.0.0.1:3773/",
                  wsBaseUrl: "ws://127.0.0.1:3773/",
                  providerKind: "manual",
                },
          });

        // 1. Repeated publish-only link/unlink churn leaves zero stale rows.
        for (let i = 0; i < 35; i++) {
          yield* upsertEnv(`publish-churn-${i}`, false);
          expect(
            yield* links.revokeForUser({
              userId: "user-churn",
              environmentId: `publish-churn-${i}`,
            }),
          ).toBe(true);
        }
        expect(yield* Effect.promise(() => db.select().from(relayEnvironmentLinks))).toHaveLength(
          0,
        );

        // 2. Managed link with an unreleased allocation keeps its revoked row so ManagedTunnelLimits
        //    still recognizes teardown is owed.
        yield* upsertEnv("managed-teardown", true);
        yield* Effect.promise(() =>
          db.insert(relayManagedEndpointAllocations).values({
            userId: "user-churn",
            environmentId: "managed-teardown",
            hostname: "prod-managed-teardown.b3tunnels.dev",
            tunnelId: "tunnel-1",
            tunnelName: "t3coderelay-managedendpoint-prod-0000000000000001",
            dnsRecordId: "dns-1",
            readyAt: "2026-08-25T12:00:00.000Z",
            origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
            generation: 1,
            createdAt: "2026-08-25T12:00:00.000Z",
            updatedAt: "2026-08-25T12:00:00.000Z",
          }),
        );
        expect(
          yield* links.revokeForUser({ userId: "user-churn", environmentId: "managed-teardown" }),
        ).toBe(true);
        const retained = yield* Effect.promise(() => db.select().from(relayEnvironmentLinks));
        expect(retained).toHaveLength(1);
        expect(retained[0]?.environmentId).toBe("managed-teardown");
        expect(retained[0]?.revokedAt).not.toBeNull();

        // Even after another link upsert, the revoked row with an unreleased allocation stays preserved.
        yield* upsertEnv("active-other", false);
        expect(yield* Effect.promise(() => db.select().from(relayEnvironmentLinks))).toHaveLength(
          2,
        );

        // 3. Once the allocation is removed (deprovision completed), pruneRevokedForUser/upsert deletes it.
        yield* Effect.promise(() => db.delete(relayManagedEndpointAllocations));
        yield* links.pruneRevokedForUser({
          userId: "user-churn",
          environmentId: "managed-teardown",
        });
        const afterCleanup = yield* Effect.promise(() => db.select().from(relayEnvironmentLinks));
        expect(afterCleanup.map((row) => row.environmentId)).toEqual(["active-other"]);

        // 4. Hard cap on total stored rows bounds even unreleased-teardown churn.
        for (let i = 0; i < EnvironmentLinks.MAX_STORED_ENVIRONMENT_LINKS - 1; i++) {
          const envId = `stuck-${i}`;
          yield* upsertEnv(envId, true);
          yield* Effect.promise(() =>
            db.insert(relayManagedEndpointAllocations).values({
              userId: "user-churn",
              environmentId: envId,
              hostname: `prod-${envId}.b3tunnels.dev`,
              tunnelId: `tunnel-${i}`,
              tunnelName: `t3coderelay-managedendpoint-prod-${i.toString(16).padStart(16, "0")}`,
              dnsRecordId: `dns-${i}`,
              readyAt: "2026-08-25T12:00:00.000Z",
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
              generation: 1,
              createdAt: "2026-08-25T12:00:00.000Z",
              updatedAt: "2026-08-25T12:00:00.000Z",
            }),
          );
          yield* links.revokeForUser({ userId: "user-churn", environmentId: envId });
        }
        const storedBeforeCap = yield* Effect.promise(() =>
          db.select().from(relayEnvironmentLinks),
        );
        expect(storedBeforeCap).toHaveLength(EnvironmentLinks.MAX_STORED_ENVIRONMENT_LINKS);
        const overStoredCap = yield* Effect.flip(upsertEnv("over-stored-cap", false));
        expect(overStoredCap).toMatchObject({
          _tag: "EnvironmentLinkLimitExceeded",
          environmentId: "over-stored-cap",
        });

        // 3. Re-upserting an active link with a different public key fails under the upsert lock
        //    without overwriting the active key.
        const mismatch = yield* Effect.flip(
          links.upsert({
            userId: "user-churn",
            request: {
              notificationsEnabled: true,
              liveActivitiesEnabled: false,
              managedTunnelsEnabled: false,
            } as never,
            proof: {
              environmentId: "active-other",
              environmentPublicKey: "key-different",
              descriptor: { label: "active-other" },
            } as never,
            endpoint: {
              httpBaseUrl: "http://127.0.0.1:3773/",
              wsBaseUrl: "ws://127.0.0.1:3773/",
              providerKind: "manual",
            },
          }),
        );
        expect(mismatch).toMatchObject({
          _tag: "EnvironmentLinkKeyMismatch",
          userId: "user-churn",
          environmentId: "active-other",
        });
        const preservedActive = yield* links.getForUser({
          userId: "user-churn",
          environmentId: "active-other",
        });
        expect(preservedActive?.environmentPublicKey).toBe("key-active-other");
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
