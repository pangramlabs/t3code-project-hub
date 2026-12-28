import * as ManagedEndpointReleaseQueue from "./ManagedEndpointReleaseQueue.ts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as RelayConfiguration from "../Config.ts";
import * as ManagedEndpointAllocations from "./ManagedEndpointAllocations.ts";
import * as ManagedEndpointProvider from "./ManagedEndpointProvider.ts";
import * as ManagedEndpointReaper from "./ManagedEndpointReaper.ts";

const NOW = "2026-08-25T12:00:00.000Z";
const NOW_MILLIS = DateTime.makeUnsafe(NOW).epochMilliseconds;
const PREFIX = "t3coderelay-managedendpoint-prod-";

function tunnel(input: {
  readonly id: string;
  readonly suffix: string;
  readonly status: "down" | "inactive" | "healthy" | "degraded";
  readonly timestamp?: string | null;
  readonly prefix?: string;
}): ManagedEndpointProvider.ManagedEndpointTunnel {
  return {
    id: input.id,
    name: `${input.prefix ?? PREFIX}${input.suffix}`,
    status: input.status,
    ...(input.timestamp === undefined
      ? {}
      : input.status === "inactive"
        ? { createdAt: input.timestamp }
        : { connsInactiveAt: input.timestamp }),
  };
}

function allocation(input: {
  readonly tunnelId: string | null;
  readonly recoveryEnabled: boolean;
}): ManagedEndpointAllocations.ManagedEndpointTunnelAllocation {
  return {
    userId: "user-1",
    environmentId: `environment-${input.tunnelId ?? "pending"}`,
    hostname: `${input.tunnelId ?? "pending"}.example.test`,
    tunnelId: input.tunnelId,
    tunnelName: `${PREFIX}aaaaaaaaaaaaaaaa`,
    dnsRecordId: "dns-1",
    readyAt: "2026-08-25T11:00:00.000Z",
    origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
    updatedAt: "2026-08-25T11:00:00.000Z",
    generation: 1,
    connectorToken: null,
    tunnelReleasedAt: null,
    recoveryEnabled: input.recoveryEnabled,
  };
}

function harness(input?: {
  readonly tunnels?: ReadonlyArray<ManagedEndpointProvider.ManagedEndpointTunnel>;
  readonly allocations?: ReadonlyArray<ManagedEndpointAllocations.ManagedEndpointTunnelAllocation>;
  readonly namespace?: string;
  readonly failTunnelId?: string;
  readonly rateLimitedTunnelId?: string;
  readonly rateLimitCause?: unknown;
  readonly failAllDeletes?: boolean;
  readonly failDeleteWhen?: (tunnelId: string) => boolean;
  readonly missingOnDeleteTunnelId?: string;
  readonly missingOnGetTunnelId?: string;
  readonly reserveOnGetTunnelId?: string;
  readonly refreshedTunnels?: ReadonlyMap<string, ManagedEndpointProvider.ManagedEndpointTunnel>;
  readonly skipTunnelId?: string;
  readonly cleanupMode?: RelayConfiguration.ManagedEndpointCleanupMode;
  readonly legacyCleanupMode?: RelayConfiguration.ManagedEndpointCleanupMode;
  readonly legacyTunnelGraceMinutes?: number;
  readonly releaseDelayMs?: number;
  readonly listDelayMs?: number;
}) {
  const listRequests: ManagedEndpointProvider.ManagedEndpointTunnelListRequest[] = [];
  const deleted: string[] = [];
  const remaining = [...(input?.tunnels ?? [])];
  const recorded = (input?.allocations ?? []).map((entry) => {
    const matching = remaining.find((candidate) => candidate.id === entry.tunnelId);
    return typeof matching?.name === "string" ? { ...entry, tunnelName: matching.name } : entry;
  });
  const tunnelClient = ManagedEndpointProvider.ManagedEndpointTunnelClient.of({
    get: (tunnelId) =>
      Effect.suspend(() => {
        if (tunnelId === input?.missingOnGetTunnelId) {
          return Effect.fail(
            new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
              operation: "get",
              tunnelId,
              cause: { _tag: "NotFound" },
            }),
          );
        }
        const found =
          input?.refreshedTunnels?.get(tunnelId) ??
          remaining.find((candidate) => candidate.id === tunnelId);
        if (found === undefined) {
          return Effect.fail(
            new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
              operation: "get",
              tunnelId,
              cause: { _tag: "NotFound" },
            }),
          );
        }
        if (tunnelId === input?.reserveOnGetTunnelId && typeof found.name === "string") {
          recorded.push({
            ...allocation({ tunnelId, recoveryEnabled: false }),
            tunnelName: found.name,
          });
        }
        return Effect.succeed(found);
      }),
    list: (request) =>
      Effect.gen(function* () {
        if (input?.listDelayMs !== undefined) {
          yield* TestClock.adjust(input.listDelayMs);
        }
        listRequests.push(request);
        const matching = remaining.filter((entry) => entry.status === request.status);
        const start = ((request.page ?? 1) - 1) * (request.perPage ?? 100);
        return {
          result: matching.slice(start, start + (request.perPage ?? 100)),
          resultInfo: {
            page: request.page ?? 1,
            perPage: request.perPage ?? 100,
            totalCount: matching.length,
          },
        };
      }),
    create: () => Effect.die("unused"),
    putConfiguration: () => Effect.die("unused"),
    getConfiguration: () => Effect.die("unused"),
    getToken: () => Effect.die("unused"),
    delete: (tunnelId) =>
      input?.failAllDeletes === true ||
      input?.failDeleteWhen?.(tunnelId) === true ||
      tunnelId === input?.failTunnelId ||
      tunnelId === input?.rateLimitedTunnelId ||
      tunnelId === input?.missingOnDeleteTunnelId
        ? Effect.fail(
            new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
              operation: "delete",
              tunnelId,
              cause:
                tunnelId === input?.missingOnDeleteTunnelId
                  ? { _tag: "NotFound" }
                  : tunnelId === input?.rateLimitedTunnelId
                    ? (input.rateLimitCause ?? {
                        cause: {
                          _tag: "TooManyRequests",
                          message: "Cloudflare rate limit exceeded",
                          retryAfter: 60,
                        },
                      })
                    : "Cloudflare refused the deletion",
            }),
          )
        : Effect.sync(() => {
            deleted.push(tunnelId);
            const index = remaining.findIndex((candidate) => candidate.id === tunnelId);
            if (index !== -1) {
              remaining.splice(index, 1);
            }
          }),
    disconnect: () => Effect.die("the reaper never force-disconnects"),
  });
  const allocationService = ManagedEndpointAllocations.ManagedEndpointAllocations.of({
    getByTunnelName: () => Effect.die("unused"),
    get: () => Effect.die("unused"),
    reserve: () => Effect.die("unused"),
    recordTunnel: () => Effect.die("unused"),
    recordDns: () => Effect.die("unused"),
    recordConnectorToken: () => Effect.die("unused"),
    markReady: () => Effect.die("unused"),
    enableRecovery: () => Effect.die("unused"),
    listByTunnelNames: (tunnelNames) =>
      Effect.succeed(recorded.filter((entry) => tunnelNames.includes(entry.tunnelName))),
    claimRelease: () => Effect.die("unused"),
    withClaimedTunnel: () => Effect.die("unused"),
    claimDeprovision: () => Effect.die("unused"),
    removeClaimed: () => Effect.die("unused"),
  });
  const queued: string[] = [];
  const config = RelayConfiguration.RelayConfiguration.of({
    relayIssuer: "https://relay.example.test",
    apns: {
      environment: "sandbox",
      teamId: "team-id",
      keyId: "key-id",
      privateKey: Redacted.make("private-key"),
      bundleId: "com.t3tools.t3code.dev",
    },
    apnsDeliveryJobSigningSecret: Redacted.make("job-secret"),
    clerkSecretKey: Redacted.make("clerk-secret"),
    clerkPublishableKey: "pk_test_test",
    clerkJwtAudience: "t3-code-relay",
    cloudMintPrivateKey: Redacted.make("cloud-private-key"),
    cloudMintPublicKey: "cloud-public-key",
    managedEndpointBaseDomain: "example.test",
    managedEndpointNamespace: input?.namespace ?? "prod",
    managedEndpointConnectorTokenKey: Redacted.make("unused"),
    managedEndpointCleanupMode: input?.cleanupMode ?? "enabled",
    legacyManagedEndpointCleanupMode: input?.legacyCleanupMode ?? "off",
    ...(input?.legacyTunnelGraceMinutes === undefined
      ? {}
      : { legacyTunnelGraceMinutes: input.legacyTunnelGraceMinutes }),
  });

  return {
    listRequests,
    deleted,
    queued,
    layer: ManagedEndpointReaper.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          RelayConfiguration.layer(config),
          ManagedEndpointProvider.layerTunnelClient(tunnelClient),
          Layer.mock(ManagedEndpointReleaseQueue.ManagedEndpointReleaseQueueSender)({
            sendBatch: (jobs) =>
              Effect.sync(() => {
                for (const job of jobs) queued.push(job.tunnelId);
              }),
          }),
          Layer.succeed(ManagedEndpointAllocations.ManagedEndpointAllocations, allocationService),
        ),
      ),
    ),
  };
}

describe("ManagedEndpointReaper", () => {
  it.effect(
    "reaps expired tunnels from a previous tunnel zone cleanly via tunnel release without DNS calls",
    () => {
      const expiredOldZoneTunnel = tunnel({
        id: "old-zone-tunnel",
        suffix: "1111222233334444",
        status: "down",
        timestamp: "2026-08-25T09:00:00.000Z",
      });
      const state = harness({
        tunnels: [expiredOldZoneTunnel],
        allocations: [
          {
            ...allocation({ tunnelId: "old-zone-tunnel", recoveryEnabled: true }),
            hostname: "prod-1111222233334444.b3hub.dev",
          },
        ],
      });

      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MILLIS);
        const reaper = yield* ManagedEndpointReaper.ManagedEndpointReaper;
        expect(yield* reaper.sweep).toMatchObject({
          scanned: 1,
          enqueued: 1,
        });
        expect(state.queued).toEqual(["old-zone-tunnel"]);
        expect(state.deleted).toEqual([]);
      }).pipe(Effect.provide(state.layer));
    },
  );
});
