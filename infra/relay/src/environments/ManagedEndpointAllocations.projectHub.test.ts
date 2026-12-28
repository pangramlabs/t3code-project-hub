import * as NodeServices from "@effect/platform-node/NodeServices";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as RelayDb from "../db.ts";
import { relayManagedEndpointAllocations } from "../persistence/schema.ts";
import * as ManagedEndpointAllocations from "./ManagedEndpointAllocations.ts";

const layerWithDb = (db: RelayDb.RelayDb["Service"]) =>
  ManagedEndpointAllocations.layer.pipe(Layer.provide(Layer.succeed(RelayDb.RelayDb, db)));

describe("ManagedEndpointAllocations", () => {
  it("allows legacy tunnel base domains in resolveReadyManagedEndpoint only when configured", () => {
    const legacyAllocation: ManagedEndpointAllocations.ManagedEndpointAllocation = {
      userId: "user-1",
      environmentId: "env-1",
      hostname: "prod-0123456789abcdef.b3hub.dev",
      tunnelId: "tunnel-1",
      tunnelName: "t3coderelay-managedendpoint-prod-0123456789abcdef",
      dnsRecordId: "dns-1",
      readyAt: "2026-08-25T12:00:00.000Z",
      origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      updatedAt: "2026-08-25T12:00:00.000Z",
      generation: 1,
      connectorToken: null,
      tunnelReleasedAt: null,
    };

    expect(
      ManagedEndpointAllocations.resolveReadyManagedEndpoint({
        allocation: legacyAllocation,
        baseDomain: "b3tunnels.dev",
      }),
    ).toBeNull();

    expect(
      ManagedEndpointAllocations.resolveReadyManagedEndpoint({
        allocation: legacyAllocation,
        baseDomain: "b3tunnels.dev",
        legacyBaseDomains: ["b3hub.dev"],
      }),
    ).toEqual({
      httpBaseUrl: "https://prod-0123456789abcdef.b3hub.dev/",
      wsBaseUrl: "wss://prod-0123456789abcdef.b3hub.dev/ws",
      providerKind: "cloudflare_tunnel",
    });
  });

  it.effect(
    "preserves existing legacy-zone state on reserve and commits cross-zone hostname atomically on recordDns",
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
          insert: (table: typeof relayManagedEndpointAllocations) => ({
            values: (values: typeof relayManagedEndpointAllocations.$inferInsert) => ({
              onConflictDoUpdate: (config: { target: unknown; set: Record<string, unknown> }) => ({
                returning: (fields: Record<string, unknown>) =>
                  Effect.promise(() =>
                    db
                      .insert(table)
                      .values(values)
                      .onConflictDoUpdate(config as never)
                      .returning(fields as never),
                  ),
              }),
            }),
          }),
          update: (table: typeof relayManagedEndpointAllocations) => ({
            set: (values: Record<string, unknown>) => ({
              where: (condition: unknown) => ({
                returning: (fields: Record<string, unknown>) =>
                  Effect.promise(() =>
                    db
                      .update(table)
                      .set(values as never)
                      .where(condition as never)
                      .returning(fields as never),
                  ),
              }),
            }),
          }),
          select: (fields: Record<string, unknown>) => ({
            from: (table: typeof relayManagedEndpointAllocations) => ({
              where: (condition: unknown) => ({
                limit: (n: number) =>
                  Effect.promise(() =>
                    db
                      .select(fields as never)
                      .from(table)
                      .where(condition as never)
                      .limit(n),
                  ),
              }),
            }),
          }),
        } as unknown as RelayDb.RelayDb["Service"];

        yield* Effect.promise(() =>
          db.insert(relayManagedEndpointAllocations).values({
            userId: "user-1",
            environmentId: "env-1",
            hostname: "prod-0123456789abcdef.b3hub.dev",
            tunnelId: "tunnel-1",
            tunnelName: "t3coderelay-managedendpoint-prod-0123456789abcdef",
            dnsRecordId: "old-zone-dns-id",
            readyAt: "2026-08-25T11:00:00.000Z",
            origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
            generation: 4,
            createdAt: "2026-08-25T11:00:00.000Z",
            updatedAt: "2026-08-25T11:00:00.000Z",
          }),
        );

        const allocations = yield* Effect.service(
          ManagedEndpointAllocations.ManagedEndpointAllocations,
        ).pipe(Effect.provide(layerWithDb(effectDb)));

        // Reserve must leave existing legacy hostname, DNS id, readyAt, and generation intact.
        const kept = yield* allocations.reserve({
          userId: "user-1",
          environmentId: "env-1",
          hostname: "prod-0123456789abcdef.b3tunnels.dev",
          tunnelName: "t3coderelay-managedendpoint-prod-0123456789abcdef",
        });
        expect(kept).toMatchObject({
          hostname: "prod-0123456789abcdef.b3hub.dev",
          dnsRecordId: "old-zone-dns-id",
          readyAt: "2026-08-25T11:00:00.000Z",
          generation: 4,
        });

        // recordDns commits the new-zone hostname + DNS record id atomically without dropping readyAt.
        const dnsGeneration = yield* allocations.recordDns({
          userId: "user-1",
          environmentId: "env-1",
          hostname: "prod-0123456789abcdef.b3tunnels.dev",
          dnsRecordId: "new-zone-dns-id",
          tunnelId: "tunnel-1",
          generation: 4,
        });
        expect(dnsGeneration).toBe(5);

        const committed = yield* allocations.get({ userId: "user-1", environmentId: "env-1" });
        expect(committed).toMatchObject({
          hostname: "prod-0123456789abcdef.b3tunnels.dev",
          tunnelId: "tunnel-1",
          dnsRecordId: "new-zone-dns-id",
          readyAt: "2026-08-25T11:00:00.000Z",
          generation: 5,
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
