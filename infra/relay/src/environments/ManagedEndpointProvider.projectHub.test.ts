import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as RelayConfiguration from "../Config.ts";
import * as ManagedEndpointAllocations from "./ManagedEndpointAllocations.ts";
import * as ManagedEndpointConnectorTokens from "./ManagedEndpointConnectorTokens.ts";
import * as ManagedEndpointProvider from "./ManagedEndpointProvider.ts";
import * as ManagedTunnelLimits from "./ManagedTunnelLimits.ts";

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
  managedEndpointBaseDomain: "t3code.test",
  managedEndpointNamespace: "dev_julius",
  managedEndpointConnectorTokenKey: Redacted.make("connector-token-key"),
});

interface TunnelCall {
  readonly operation:
    | "get"
    | "list"
    | "create"
    | "putConfiguration"
    | "getConfiguration"
    | "getToken"
    | "delete"
    | "disconnect";
  readonly input: unknown;
}

interface TunnelConfiguration {
  readonly ingress: ReadonlyArray<{
    readonly hostname?: string;
    readonly path?: string;
    readonly service: string;
  }>;
}

interface DnsCall {
  readonly operation: "listRecords" | "createRecord" | "updateRecord" | "deleteRecord";
  readonly input: unknown;
}

interface AllocationCall {
  readonly operation:
    | "get"
    | "reserve"
    | "recordTunnel"
    | "recordDns"
    | "markReady"
    | "claimRelease"
    | "claimDeprovision"
    | "removeClaimed";
  readonly input: unknown;
}

function allocationKey(input: { readonly userId: string; readonly environmentId: string }) {
  return `${input.userId}:${input.environmentId}`;
}

function makeTunnelClient(calls: TunnelCall[] = []) {
  return ManagedEndpointProvider.ManagedEndpointTunnelClient.of({
    get: (tunnelId) =>
      Effect.sync(() => {
        calls.push({ operation: "get", input: tunnelId });
        return {
          id: tunnelId,
          name: "managed-tunnel",
          status: "down",
          connsInactiveAt: "2026-06-01T00:00:00.000Z",
        };
      }),
    list: (request) =>
      Effect.sync(() => {
        calls.push({ operation: "list", input: request });
        return { result: [] };
      }),
    create: (request) =>
      Effect.sync(() => {
        calls.push({ operation: "create", input: request });
        return { id: "tunnel-id", name: request.name };
      }),
    putConfiguration: (tunnelId, tunnelConfig) =>
      Effect.sync(() => {
        calls.push({ operation: "putConfiguration", input: { tunnelId, tunnelConfig } });
      }),
    getConfiguration: (tunnelId) =>
      Effect.sync(() => {
        calls.push({ operation: "getConfiguration", input: tunnelId });
        return { ingress: [] };
      }),
    getToken: (tunnelId) =>
      Effect.sync(() => {
        calls.push({ operation: "getToken", input: tunnelId });
        return "connector-token";
      }),
    delete: (tunnelId) =>
      Effect.sync(() => {
        calls.push({ operation: "delete", input: tunnelId });
      }),
    disconnect: (tunnelId) =>
      Effect.sync(() => {
        calls.push({ operation: "disconnect", input: tunnelId });
      }),
  });
}

function makePersistentTunnelClient(
  calls: TunnelCall[] = [],
  configuration: { current: TunnelConfiguration | null } = { current: null },
) {
  let tunnel: { readonly id: string; readonly name: string } | null = null;
  return ManagedEndpointProvider.ManagedEndpointTunnelClient.of({
    get: (tunnelId) =>
      Effect.suspend(() => {
        calls.push({ operation: "get", input: tunnelId });
        return tunnel === null
          ? Effect.fail(
              new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
                operation: "get",
                tunnelId,
                cause: { _tag: "NotFound" },
              }),
            )
          : Effect.succeed({
              ...tunnel,
              status: "down",
              connsInactiveAt: "2026-06-01T00:00:00.000Z",
            });
      }),
    list: (request) =>
      Effect.sync(() => {
        calls.push({ operation: "list", input: request });
        return { result: tunnel === null ? [] : [tunnel] };
      }),
    create: (request) =>
      Effect.sync(() => {
        calls.push({ operation: "create", input: request });
        tunnel = { id: "tunnel-id", name: request.name };
        return tunnel;
      }),
    putConfiguration: (tunnelId, tunnelConfig) =>
      Effect.sync(() => {
        calls.push({ operation: "putConfiguration", input: { tunnelId, tunnelConfig } });
        configuration.current = tunnelConfig;
      }),
    getConfiguration: (tunnelId: string) =>
      Effect.sync(() => {
        calls.push({ operation: "getConfiguration", input: tunnelId });
        return configuration.current ?? { ingress: [] };
      }),
    getToken: (tunnelId) =>
      Effect.sync(() => {
        calls.push({ operation: "getToken", input: tunnelId });
        return "connector-token";
      }),
    delete: (tunnelId) =>
      Effect.sync(() => {
        calls.push({ operation: "delete", input: tunnelId });
        tunnel = null;
      }),
    disconnect: (tunnelId) =>
      Effect.sync(() => {
        calls.push({ operation: "disconnect", input: tunnelId });
      }),
  });
}

function makeDnsClient(
  calls: DnsCall[] = [],
  records: ReadonlyArray<{ readonly id: string }> = [],
) {
  let currentRecords = [...records];
  return ManagedEndpointProvider.ManagedEndpointDnsClient.of({
    listRecords: (hostname) =>
      Effect.sync(() => {
        calls.push({ operation: "listRecords", input: hostname });
        return currentRecords;
      }),
    createRecord: (request) =>
      Effect.sync(() => {
        calls.push({ operation: "createRecord", input: request });
        const record = { id: "created-record-id" };
        currentRecords = [record];
        return record;
      }),
    updateRecord: (dnsRecordId, request) =>
      Effect.gen(function* () {
        calls.push({ operation: "updateRecord", input: { dnsRecordId, request } });
        if (!currentRecords.some((record) => record.id === dnsRecordId)) {
          return yield* new ManagedEndpointProvider.ManagedEndpointDnsClientError({
            operation: "update-record",
            hostname: request.name,
            dnsRecordId,
            cause: { _tag: "NotFound", dnsRecordId },
          });
        }
      }),
    deleteRecord: (dnsRecordId) =>
      Effect.sync(() => {
        calls.push({ operation: "deleteRecord", input: dnsRecordId });
        currentRecords = currentRecords.filter((record) => record.id !== dnsRecordId);
      }),
  });
}

function makeAllocations(calls: AllocationCall[] = []) {
  const allocations = new Map<string, ManagedEndpointAllocations.ManagedEndpointAllocation>();
  const recoveryEnabled = new Set<string>();
  let generation = 0;
  const mutate = (
    key: string,
    change: (
      allocation: ManagedEndpointAllocations.ManagedEndpointAllocation,
    ) => ManagedEndpointAllocations.ManagedEndpointAllocation,
  ) => {
    const allocation = allocations.get(key);
    if (allocation !== undefined) {
      allocations.set(key, {
        ...change(allocation),
        generation: allocation.generation + 1,
        updatedAt: `generation-${++generation}`,
      });
    }
  };
  return ManagedEndpointAllocations.ManagedEndpointAllocations.of({
    getByTunnelName: () => Effect.die("unused getByTunnelName"),
    get: (input) =>
      Effect.sync(() => {
        calls.push({ operation: "get", input });
        return allocations.get(allocationKey(input)) ?? null;
      }),
    reserve: (input) =>
      Effect.sync(() => {
        calls.push({ operation: "reserve", input });
        const existing = allocations.get(allocationKey(input));
        const allocation =
          existing === undefined
            ? {
                userId: input.userId,
                environmentId: input.environmentId,
                hostname: input.hostname,
                tunnelName: input.tunnelName,
                tunnelId: null,
                dnsRecordId: null,
                readyAt: null,
                origin: null,
                updatedAt: `generation-${++generation}`,
                generation: 0,
                connectorToken: null,
                tunnelReleasedAt: null,
              }
            : existing;
        allocations.set(allocationKey(input), allocation);
        return allocation;
      }),
    recordTunnel: (input) =>
      Effect.sync(() => {
        calls.push({ operation: "recordTunnel", input });
        const current = allocations.get(allocationKey(input));
        if (current?.generation !== input.generation) {
          return null;
        }
        mutate(allocationKey(input), (allocation) => ({
          ...allocation,
          tunnelId: input.tunnelId,
          tunnelReleasedAt: null,
          readyAt: allocation.tunnelId === input.tunnelId ? allocation.readyAt : null,
        }));
        return allocations.get(allocationKey(input))?.generation ?? null;
      }),
    recordDns: (input) =>
      Effect.sync(() => {
        calls.push({ operation: "recordDns", input });
        const current = allocations.get(allocationKey(input));
        if (current?.generation !== input.generation || current.tunnelId !== input.tunnelId) {
          return null;
        }
        mutate(allocationKey(input), (allocation) => ({
          ...allocation,
          ...(input.hostname === undefined ? {} : { hostname: input.hostname }),
          dnsRecordId: input.dnsRecordId,
        }));
        return allocations.get(allocationKey(input))?.generation ?? null;
      }),
    recordConnectorToken: (input) =>
      Effect.sync(() => {
        const current = allocations.get(allocationKey(input));
        if (current?.generation !== input.generation || current.tunnelId !== input.tunnelId) {
          return null;
        }
        mutate(allocationKey(input), (allocation) => ({
          ...allocation,
          connectorToken: input.connectorToken,
        }));
        return allocations.get(allocationKey(input))?.generation ?? null;
      }),
    markReady: (input) =>
      Effect.sync(() => {
        calls.push({ operation: "markReady", input });
        const current = allocations.get(allocationKey(input));
        if (current?.generation !== input.generation || current.tunnelId !== input.tunnelId) {
          return false;
        }
        mutate(allocationKey(input), (allocation) => ({
          ...allocation,
          readyAt: "2026-06-02T00:00:00.000Z",
          origin: input.origin,
        }));
        return true;
      }),
    enableRecovery: (input) =>
      Effect.sync(() => {
        const allocation = allocations.get(allocationKey(input));
        if (allocation?.tunnelId !== input.tunnelId) {
          return false;
        }
        recoveryEnabled.add(allocationKey(input));
        return true;
      }),
    listByTunnelNames: (tunnelNames) =>
      Effect.sync(() =>
        [...allocations.values()]
          .filter((allocation) => tunnelNames.includes(allocation.tunnelName))
          .map((allocation) => ({
            ...allocation,
            recoveryEnabled: recoveryEnabled.has(allocationKey(allocation)),
          })),
      ),
    claimRelease: (input) =>
      Effect.sync(() => {
        calls.push({ operation: "claimRelease", input });
        const allocation = allocations.get(allocationKey(input));
        if (
          allocation === undefined ||
          allocation.tunnelId !== input.tunnelId ||
          allocation.generation !== input.generation
        ) {
          return null;
        }
        mutate(allocationKey(input), (current) => ({
          ...current,
          ...(input.markReleased === true ? { tunnelReleasedAt: "2026-06-02T00:00:00.000Z" } : {}),
        }));
        return allocations.get(allocationKey(input))?.generation ?? null;
      }),
    withClaimedTunnel: (input, effect) =>
      Effect.suspend(() => {
        const current = allocations.get(allocationKey(input));
        return current?.tunnelId === input.tunnelId && current.generation === input.generation
          ? effect.pipe(
              Effect.asSome,
              Effect.onError(() =>
                Effect.sync(() => {
                  allocations.set(allocationKey(input), current);
                }),
              ),
            )
          : Effect.succeedNone;
      }),
    claimDeprovision: (input) =>
      Effect.sync(() => {
        calls.push({ operation: "claimDeprovision", input });
        const allocation = allocations.get(allocationKey(input));
        if (allocation === undefined || allocation.generation !== input.generation) {
          return null;
        }
        mutate(allocationKey(input), (current) => current);
        return allocations.get(allocationKey(input))?.generation ?? null;
      }),
    removeClaimed: (input) =>
      Effect.sync(() => {
        calls.push({ operation: "removeClaimed", input });
        const allocation = allocations.get(allocationKey(input));
        if (allocation === undefined || allocation.generation !== input.generation) {
          return false;
        }
        allocations.delete(allocationKey(input));
        return true;
      }),
  });
}

function makeTunnelLimits(
  calls: Array<{ readonly userId: string; readonly environmentId: string }> = [],
  result: ManagedTunnelLimits.ManagedTunnelLimitExceeded | null = null,
) {
  return ManagedTunnelLimits.ManagedTunnelLimits.of({
    withCapacity: (input, reserve) =>
      Effect.gen(function* () {
        calls.push(input);
        if (result !== null) {
          return yield* result;
        }
        return yield* reserve;
      }),
    getOverride: () => Effect.die("unused"),
  });
}

function layerProvider(
  tunnelClient = makeTunnelClient(),
  dnsClient = makeDnsClient(),
  allocations = makeAllocations(),
  tunnelLimits = makeTunnelLimits(),
  settings = config,
) {
  return ManagedEndpointProvider.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provide(
      ManagedEndpointConnectorTokens.layer.pipe(
        Layer.provide(RelayConfiguration.layer(settings)),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
    Layer.provide(RelayConfiguration.layer(settings)),
    Layer.provide(ManagedEndpointProvider.layerTunnelClient(tunnelClient)),
    Layer.provide(ManagedEndpointProvider.layerDnsClient(dnsClient)),
    Layer.provide(
      Layer.succeed(ManagedEndpointAllocations.ManagedEndpointAllocations, allocations),
    ),
    Layer.provide(Layer.succeed(ManagedTunnelLimits.ManagedTunnelLimits, tunnelLimits)),
  );
}

const MANAGED_ENDPOINT_HASHES: Record<string, string> = {
  "user_ABC:env_ABC": "d101ac68108a423e",
  "user_ABC:env_shared": "d7e6356aaf8863aa",
  "user_DEF:env_shared": "a2fc84ac1b8c1c35",
};

function expectedManagedEndpointHash(environmentId: string, userId: string): string {
  const hash = MANAGED_ENDPOINT_HASHES[`${userId}:${environmentId}`];
  if (hash === undefined) throw new Error(`No pinned hash for ${userId}:${environmentId}`);
  return hash;
}

function expectedManagedHostname(environmentId: string, userId = "user_ABC"): string {
  return `dev-julius-${expectedManagedEndpointHash(environmentId, userId)}.t3code.test`;
}

function expectedManagedTunnelName(environmentId: string, userId = "user_ABC"): string {
  return `t3coderelay-managedendpoint-dev-julius-${expectedManagedEndpointHash(environmentId, userId)}`;
}

describe("ManagedEndpointProvider", () => {
  it.effect("provisions a Cloudflare tunnel endpoint and connector token", () => {
    const tunnelCalls: TunnelCall[] = [];
    const dnsCalls: DnsCall[] = [];
    const allocationCalls: AllocationCall[] = [];

    return Effect.gen(function* () {
      const hostname = expectedManagedHostname("env_ABC");
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const result = yield* provider.provision({
        userId: "user_ABC",
        environmentId: "env_ABC",
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      });

      expect(result).toEqual({
        endpoint: {
          httpBaseUrl: `https://${hostname}/`,
          wsBaseUrl: `wss://${hostname}/ws`,
          providerKind: "cloudflare_tunnel",
        },
        runtime: {
          providerKind: "cloudflare_tunnel",
          connectorToken: "connector-token",
          tunnelId: "tunnel-id",
          tunnelName: expectedManagedTunnelName("env_ABC"),
        },
        allocationGeneration: 3,
      });
      expect(dnsCalls).toEqual([
        {
          operation: "createRecord",
          input: {
            type: "CNAME",
            name: hostname,
            content: "tunnel-id.cfargotunnel.com",
            ttl: 1,
            proxied: true,
          },
        },
      ]);
      expect(tunnelCalls.map((call) => call.operation)).toEqual([
        "list",
        "create",
        "putConfiguration",
        "getToken",
      ]);
      expect(tunnelCalls[2]?.input).toMatchObject({
        tunnelConfig: {
          ingress: [
            {
              hostname,
              service: "http://127.0.0.1:3773",
            },
            { service: "http_status:404" },
          ],
        },
      });
      expect(tunnelCalls[0]?.input).toEqual({
        name: expectedManagedTunnelName("env_ABC"),
        isDeleted: false,
      });
      expect(allocationCalls.map((call) => call.operation)).toEqual([
        "reserve",
        "recordTunnel",
        "recordDns",
        "markReady",
      ]);
    }).pipe(
      Effect.provide(
        layerProvider(
          makeTunnelClient(tunnelCalls),
          makeDnsClient(dnsCalls),
          makeAllocations(allocationCalls),
        ),
      ),
    );
  });

  it.effect("answers a repeat release of a marked tunnel without calling Cloudflare", () => {
    const tunnelCalls: TunnelCall[] = [];
    const allocations = makeAllocations();
    const layer = layerProvider(
      makePersistentTunnelClient(tunnelCalls),
      makeDnsClient(),
      allocations,
    );

    return Effect.gen(function* () {
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const key = { userId: "user_ABC", environmentId: "env_ABC" } as const;
      yield* provider.provision({
        ...key,
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      });
      expect(yield* provider.release({ ...key, markReleased: true })).toBe(true);
      const callsAfterRelease = tunnelCalls.length;
      expect(yield* provider.release({ ...key, markReleased: true })).toBe(true);
      expect(yield* provider.release(key)).toBe(true);
      expect(tunnelCalls.slice(callsAfterRelease)).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "skips cross-zone DNS deletion when deprovisioning an allocation from a previous tunnel zone",
    () => {
      const tunnelCalls: TunnelCall[] = [];
      const dnsCalls: DnsCall[] = [];
      const allocations = makeAllocations();
      const oldZoneConfig: RelayConfiguration.RelayConfiguration["Service"] = {
        ...config,
        managedEndpointBaseDomain: "b3hub.dev",
      };
      const newZoneConfig: RelayConfiguration.RelayConfiguration["Service"] = {
        ...config,
        managedEndpointBaseDomain: "b3tunnels.dev",
        legacyManagedEndpointBaseDomains: ["b3hub.dev"],
      };
      const tunnelClient = makePersistentTunnelClient(tunnelCalls);
      const oldDnsClient = makeDnsClient(dnsCalls);
      const newZoneDnsCalls: DnsCall[] = [];
      const newZoneDnsClient = ManagedEndpointProvider.ManagedEndpointDnsClient.of({
        ...makeDnsClient(newZoneDnsCalls),
        deleteRecord: () => Effect.die("must not delete old-zone DNS record in new zone"),
      });

      return Effect.gen(function* () {
        yield* Effect.flatMap(ManagedEndpointProvider.ManagedEndpointProvider, (provider) =>
          provider.provision({
            userId: "user_ABC",
            environmentId: "env_cutover_deprov",
            origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
          }),
        ).pipe(
          Effect.provide(
            layerProvider(
              tunnelClient,
              oldDnsClient,
              allocations,
              makeTunnelLimits(),
              oldZoneConfig,
            ),
          ),
        );

        const removed = yield* Effect.flatMap(
          ManagedEndpointProvider.ManagedEndpointProvider,
          (provider) =>
            provider.deprovision({
              userId: "user_ABC",
              environmentId: "env_cutover_deprov",
            }),
        ).pipe(
          Effect.provide(
            layerProvider(
              tunnelClient,
              newZoneDnsClient,
              allocations,
              makeTunnelLimits(),
              newZoneConfig,
            ),
          ),
        );

        expect(removed).toBe(true);
        expect(newZoneDnsCalls).toEqual([]);
        expect(tunnelCalls.some((call) => call.operation === "delete")).toBe(true);
        expect(
          yield* allocations.get({ userId: "user_ABC", environmentId: "env_cutover_deprov" }),
        ).toBeNull();
      });
    },
  );

  it.effect(
    "migrates an old-zone allocation to the new tunnel zone on relink without touching old-zone DNS records",
    () => {
      const tunnelCalls: TunnelCall[] = [];
      const configuration = { current: null as TunnelConfiguration | null };
      const tunnelClient = makePersistentTunnelClient(tunnelCalls, configuration);
      const allocations = makeAllocations();
      const oldZoneConfig: RelayConfiguration.RelayConfiguration["Service"] = {
        ...config,
        managedEndpointBaseDomain: "b3hub.dev",
      };
      const newZoneConfig: RelayConfiguration.RelayConfiguration["Service"] = {
        ...config,
        managedEndpointBaseDomain: "b3tunnels.dev",
        legacyManagedEndpointBaseDomains: ["b3hub.dev"],
      };
      const oldZoneDns = makeDnsClient();
      const newZoneDnsCalls: DnsCall[] = [];
      const newZoneDns = makeDnsClient(newZoneDnsCalls);

      return Effect.gen(function* () {
        // 1. Provision initially on old zone (b3hub.dev).
        const initial = yield* Effect.flatMap(
          ManagedEndpointProvider.ManagedEndpointProvider,
          (provider) =>
            provider.provision({
              userId: "user_ABC",
              environmentId: "env_cutover_relink",
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
            }),
        ).pipe(
          Effect.provide(
            layerProvider(tunnelClient, oldZoneDns, allocations, makeTunnelLimits(), oldZoneConfig),
          ),
        );
        expect(initial.endpoint.httpBaseUrl).toContain(".b3hub.dev/");

        // 2. While still on old zone, reconcileOrigin & reuseReadyTunnel recovery keep working.
        const reconciled = yield* Effect.flatMap(
          ManagedEndpointProvider.ManagedEndpointProvider,
          (provider) =>
            provider.reconcileOrigin({
              userId: "user_ABC",
              environmentId: "env_cutover_relink",
              tunnelId: initial.runtime.tunnelId!,
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
              endpoint: initial.endpoint,
            }),
        ).pipe(
          Effect.provide(
            layerProvider(tunnelClient, newZoneDns, allocations, makeTunnelLimits(), newZoneConfig),
          ),
        );
        expect(reconciled).toBe("ready");

        const reused = yield* Effect.flatMap(
          ManagedEndpointProvider.ManagedEndpointProvider,
          (provider) =>
            provider.provision({
              userId: "user_ABC",
              environmentId: "env_cutover_relink",
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
              reuseReadyTunnel: true,
            }),
        ).pipe(
          Effect.provide(
            layerProvider(tunnelClient, newZoneDns, allocations, makeTunnelLimits(), newZoneConfig),
          ),
        );
        expect(reused.endpoint).toEqual(initial.endpoint);
        expect(newZoneDnsCalls).toEqual([]);

        // 3. Re-linking (reuseReadyTunnel omitted) migrates hostname to b3tunnels.dev cleanly.
        const migrated = yield* Effect.flatMap(
          ManagedEndpointProvider.ManagedEndpointProvider,
          (provider) =>
            provider.provision({
              userId: "user_ABC",
              environmentId: "env_cutover_relink",
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
            }),
        ).pipe(
          Effect.provide(
            layerProvider(tunnelClient, newZoneDns, allocations, makeTunnelLimits(), newZoneConfig),
          ),
        );
        expect(migrated.endpoint.httpBaseUrl).toContain(".b3tunnels.dev/");
        expect(migrated.endpoint.wsBaseUrl).toContain(".b3tunnels.dev/ws");
        // Must not attempt updateRecord with the old zone's dnsRecordId.
        expect(newZoneDnsCalls.map((call) => call.operation)).toEqual(["createRecord"]);
        expect(configuration.current?.ingress[0]?.hostname).toMatch(/\.b3tunnels\.dev$/);
      });
    },
  );

  it.effect(
    "recovers reaped or released legacy-zone tunnels seamlessly onto the new tunnel zone",
    () => {
      const tunnelCalls: TunnelCall[] = [];
      const configuration = { current: null as TunnelConfiguration | null };
      let nextTunnelIndex = 0;
      const baseClient = makePersistentTunnelClient(tunnelCalls, configuration);
      const createdTunnels = new Map<string, { id: string; name: string }>();
      const tunnelClient = ManagedEndpointProvider.ManagedEndpointTunnelClient.of({
        ...baseClient,
        get: (tunnelId) =>
          Effect.suspend(() => {
            tunnelCalls.push({ operation: "get", input: tunnelId });
            const existing = [...createdTunnels.values()].find((entry) => entry.id === tunnelId);
            return existing
              ? Effect.succeed({ id: existing.id, name: existing.name, status: "healthy" })
              : Effect.fail(
                  new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
                    operation: "get",
                    tunnelId,
                    cause: { _tag: "NotFound" },
                  }),
                );
          }),
        list: (request) =>
          Effect.sync(() => {
            tunnelCalls.push({ operation: "list", input: request });
            const match = request.name ? createdTunnels.get(request.name) : undefined;
            return { result: match ? [match] : [] };
          }),
        create: (request) =>
          Effect.sync(() => {
            tunnelCalls.push({ operation: "create", input: request });
            const created = { id: `tunnel-${++nextTunnelIndex}`, name: request.name };
            createdTunnels.set(request.name, created);
            return created;
          }),
        delete: (tunnelId) =>
          Effect.sync(() => {
            tunnelCalls.push({ operation: "delete", input: tunnelId });
            for (const [name, entry] of createdTunnels.entries()) {
              if (entry.id === tunnelId) {
                createdTunnels.delete(name);
              }
            }
          }),
      });
      const allocations = makeAllocations();
      const oldZoneConfig: RelayConfiguration.RelayConfiguration["Service"] = {
        ...config,
        managedEndpointBaseDomain: "b3hub.dev",
      };
      const newZoneConfig: RelayConfiguration.RelayConfiguration["Service"] = {
        ...config,
        managedEndpointBaseDomain: "b3tunnels.dev",
        legacyManagedEndpointBaseDomains: ["b3hub.dev"],
      };
      const newZoneDnsCalls: DnsCall[] = [];
      const newZoneDns = makeDnsClient(newZoneDnsCalls);

      return Effect.gen(function* () {
        // Case 1: legacy tunnel deleted externally (e.g. reaped while offline).
        const reapedInitial = yield* Effect.flatMap(
          ManagedEndpointProvider.ManagedEndpointProvider,
          (provider) =>
            provider.provision({
              userId: "user_ABC",
              environmentId: "env_cutover_reaped",
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
            }),
        ).pipe(
          Effect.provide(
            layerProvider(
              tunnelClient,
              makeDnsClient(),
              allocations,
              makeTunnelLimits(),
              oldZoneConfig,
            ),
          ),
        );
        expect(reapedInitial.endpoint.httpBaseUrl).toContain(".b3hub.dev/");

        yield* tunnelClient.delete(reapedInitial.runtime.tunnelId!);

        const recoveredReaped = yield* Effect.flatMap(
          ManagedEndpointProvider.ManagedEndpointProvider,
          (provider) =>
            provider.provision({
              userId: "user_ABC",
              environmentId: "env_cutover_reaped",
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
              reuseReadyTunnel: true,
            }),
        ).pipe(
          Effect.provide(
            layerProvider(tunnelClient, newZoneDns, allocations, makeTunnelLimits(), newZoneConfig),
          ),
        );

        expect(recoveredReaped.endpoint.httpBaseUrl).toContain(".b3tunnels.dev/");
        expect(recoveredReaped.endpoint.wsBaseUrl).toContain(".b3tunnels.dev/ws");
        expect(tunnelCalls.filter((call) => call.operation === "create").length).toBe(2);
        expect(newZoneDnsCalls.map((call) => call.operation)).toEqual(["createRecord"]);
        expect(configuration.current?.ingress).toEqual([
          {
            hostname: new URL(recoveredReaped.endpoint.httpBaseUrl).hostname,
            service: "http://127.0.0.1:3773",
          },
          { service: "http_status:404" },
        ]);
        const reapedAllocation = yield* allocations.get({
          userId: "user_ABC",
          environmentId: "env_cutover_reaped",
        });
        expect(reapedAllocation).toMatchObject({
          hostname: new URL(recoveredReaped.endpoint.httpBaseUrl).hostname,
          tunnelId: recoveredReaped.runtime.tunnelId,
          dnsRecordId: "created-record-id",
          tunnelReleasedAt: null,
        });
        expect(reapedAllocation?.readyAt).not.toBeNull();

        // Case 2: legacy tunnel released cleanly (tunnelReleasedAt set).
        const releasedInitial = yield* Effect.flatMap(
          ManagedEndpointProvider.ManagedEndpointProvider,
          (provider) =>
            provider.provision({
              userId: "user_ABC",
              environmentId: "env_cutover_released",
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
            }),
        ).pipe(
          Effect.provide(
            layerProvider(
              tunnelClient,
              makeDnsClient(),
              allocations,
              makeTunnelLimits(),
              oldZoneConfig,
            ),
          ),
        );
        expect(releasedInitial.endpoint.httpBaseUrl).toContain(".b3hub.dev/");

        const released = yield* Effect.flatMap(
          ManagedEndpointProvider.ManagedEndpointProvider,
          (provider) =>
            provider.release({
              userId: "user_ABC",
              environmentId: "env_cutover_released",
              markReleased: true,
            }),
        ).pipe(
          Effect.provide(
            layerProvider(tunnelClient, newZoneDns, allocations, makeTunnelLimits(), newZoneConfig),
          ),
        );
        expect(released).toBe(true);

        const recoveredReleased = yield* Effect.flatMap(
          ManagedEndpointProvider.ManagedEndpointProvider,
          (provider) =>
            provider.provision({
              userId: "user_ABC",
              environmentId: "env_cutover_released",
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
              reuseReadyTunnel: true,
            }),
        ).pipe(
          Effect.provide(
            layerProvider(tunnelClient, newZoneDns, allocations, makeTunnelLimits(), newZoneConfig),
          ),
        );

        expect(recoveredReleased.endpoint.httpBaseUrl).toContain(".b3tunnels.dev/");
        const releasedAllocation = yield* allocations.get({
          userId: "user_ABC",
          environmentId: "env_cutover_released",
        });
        expect(releasedAllocation).toMatchObject({
          hostname: new URL(recoveredReleased.endpoint.httpBaseUrl).hostname,
          tunnelId: recoveredReleased.runtime.tunnelId,
          dnsRecordId: "created-record-id",
          tunnelReleasedAt: null,
        });
        expect(releasedAllocation?.readyAt).not.toBeNull();
      });
    },
  );

  it.effect(
    "keeps the old-zone allocation ready and old ingress intact if Cloudflare DNS fails during cross-zone relink",
    () => {
      const tunnelCalls: TunnelCall[] = [];
      const configuration = { current: null as TunnelConfiguration | null };
      const tunnelClient = makePersistentTunnelClient(tunnelCalls, configuration);
      const allocations = makeAllocations();
      const oldZoneConfig: RelayConfiguration.RelayConfiguration["Service"] = {
        ...config,
        managedEndpointBaseDomain: "b3hub.dev",
      };
      const newZoneConfig: RelayConfiguration.RelayConfiguration["Service"] = {
        ...config,
        managedEndpointBaseDomain: "b3tunnels.dev",
        legacyManagedEndpointBaseDomains: ["b3hub.dev"],
      };
      const failingNewZoneDns = ManagedEndpointProvider.ManagedEndpointDnsClient.of({
        ...makeDnsClient(),
        createRecord: (request) =>
          Effect.fail(
            new ManagedEndpointProvider.ManagedEndpointDnsClientError({
              operation: "create-record",
              hostname: request.name,
              cause: new Error("Cloudflare DNS create failed"),
            }),
          ),
      });

      return Effect.gen(function* () {
        const key = { userId: "user_ABC", environmentId: "env_cutover_dns_fail" } as const;
        const initial = yield* Effect.flatMap(
          ManagedEndpointProvider.ManagedEndpointProvider,
          (provider) =>
            provider.provision({
              ...key,
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
            }),
        ).pipe(
          Effect.provide(
            layerProvider(
              tunnelClient,
              makeDnsClient(),
              allocations,
              makeTunnelLimits(),
              oldZoneConfig,
            ),
          ),
        );
        const beforeAllocation = yield* allocations.get(key);
        const beforeIngress = configuration.current;
        const putCallsBefore = tunnelCalls.filter(
          (call) => call.operation === "putConfiguration",
        ).length;

        const relinkFiber = yield* Effect.forkChild(
          Effect.flip(
            Effect.flatMap(ManagedEndpointProvider.ManagedEndpointProvider, (provider) =>
              provider.provision({
                ...key,
                origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
              }),
            ).pipe(
              Effect.provide(
                layerProvider(
                  tunnelClient,
                  failingNewZoneDns,
                  allocations,
                  makeTunnelLimits(),
                  newZoneConfig,
                ),
              ),
            ),
          ),
        );
        for (let attempt = 0; attempt < 5; attempt++) {
          yield* TestClock.adjust("250 millis");
        }
        const error = yield* Fiber.join(relinkFiber);

        expect(error).toMatchObject({
          _tag: "ManagedEndpointProvisioningFailed",
          stage: "ensure-dns-record",
        });
        // Old ingress must NOT have been touched before new-zone DNS creation succeeded.
        expect(tunnelCalls.filter((call) => call.operation === "putConfiguration").length).toBe(
          putCallsBefore,
        );
        expect(configuration.current).toEqual(beforeIngress);
        expect(configuration.current?.ingress[0]?.hostname).toBe(
          new URL(initial.endpoint.httpBaseUrl).hostname,
        );
        // Existing old-zone allocation must remain ready with its old hostname & DNS record id.
        const afterAllocation = yield* allocations.get(key);
        expect(afterAllocation).toMatchObject({
          hostname: beforeAllocation?.hostname,
          tunnelId: beforeAllocation?.tunnelId,
          dnsRecordId: beforeAllocation?.dnsRecordId,
          readyAt: beforeAllocation?.readyAt,
        });
        expect(afterAllocation?.readyAt).not.toBeNull();
      });
    },
  );

  it.effect(
    "refuses generation-scoped deprovision when concurrent provisioning has advanced the allocation",
    () => {
      const tunnelCalls: TunnelCall[] = [];
      const dnsCalls: DnsCall[] = [];
      const allocations = makeAllocations();
      const layer = layerProvider(
        makePersistentTunnelClient(tunnelCalls),
        makeDnsClient(dnsCalls),
        allocations,
      );

      return Effect.gen(function* () {
        const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
        const key = { userId: "user_ABC", environmentId: "env_gen_guard" } as const;
        const first = yield* provider.provision({
          ...key,
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        });
        const second = yield* provider.provision({
          ...key,
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 4444 },
        });
        expect(first.allocationGeneration).toBeDefined();
        expect(second.allocationGeneration).toBeGreaterThan(first.allocationGeneration!);

        // Stale rollback targeting first's generation must not touch the winning tunnel or DNS.
        const removed = yield* provider.deprovision({
          ...key,
          expectedGeneration: first.allocationGeneration!,
          forceDisconnect: true,
        });
        expect(removed).toBe(false);
        expect(tunnelCalls.some((call) => call.operation === "delete")).toBe(false);
        expect(dnsCalls.some((call) => call.operation === "deleteRecord")).toBe(false);
        expect((yield* allocations.get(key))?.generation).toBe(second.allocationGeneration);

        // Stale rollback whose generation matches a replacement allocation must still fail on tunnelId mismatch.
        const wrongTunnelRemoved = yield* provider.deprovision({
          ...key,
          expectedGeneration: second.allocationGeneration!,
          expectedTunnelId: "tunnel-from-earlier-attempt",
          forceDisconnect: true,
        });
        expect(wrongTunnelRemoved).toBe(false);
        expect(tunnelCalls.some((call) => call.operation === "delete")).toBe(false);
        expect(dnsCalls.some((call) => call.operation === "deleteRecord")).toBe(false);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "defers committing cross-zone hostname updates until commitStaged runs so callers can commit atomically with the link",
    () => {
      const tunnelCalls: TunnelCall[] = [];
      const configuration = { current: null as TunnelConfiguration | null };
      const tunnelClient = makePersistentTunnelClient(tunnelCalls, configuration);
      const allocations = makeAllocations();
      const oldZoneConfig: RelayConfiguration.RelayConfiguration["Service"] = {
        ...config,
        managedEndpointBaseDomain: "b3hub.dev",
      };
      const newZoneConfig: RelayConfiguration.RelayConfiguration["Service"] = {
        ...config,
        managedEndpointBaseDomain: "b3tunnels.dev",
        legacyManagedEndpointBaseDomains: ["b3hub.dev"],
      };

      return Effect.gen(function* () {
        const key = { userId: "user_ABC", environmentId: "env_defer_commit" } as const;
        const initial = yield* Effect.flatMap(
          ManagedEndpointProvider.ManagedEndpointProvider,
          (provider) =>
            provider.provision({
              ...key,
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
            }),
        ).pipe(
          Effect.provide(
            layerProvider(
              tunnelClient,
              makeDnsClient(),
              allocations,
              makeTunnelLimits(),
              oldZoneConfig,
            ),
          ),
        );
        const beforeAllocation = yield* allocations.get(key);

        const staged = yield* Effect.flatMap(
          ManagedEndpointProvider.ManagedEndpointProvider,
          (provider) =>
            provider.provision({
              ...key,
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
              deferCrossZoneCommit: true,
            }),
        ).pipe(
          Effect.provide(
            layerProvider(
              tunnelClient,
              makeDnsClient(),
              allocations,
              makeTunnelLimits(),
              newZoneConfig,
            ),
          ),
        );
        expect(staged.endpoint.httpBaseUrl).toContain(".b3tunnels.dev/");
        expect(staged.commitStaged).toBeDefined();

        // Before commitStaged runs (e.g. if caller transaction aborts), DB allocation still keeps old hostname.
        const beforeCommit = yield* allocations.get(key);
        expect(beforeCommit?.hostname).toBe(beforeAllocation?.hostname);
        expect(beforeCommit?.readyAt).toBe(beforeAllocation?.readyAt);
        // Tunnel ingress keeps both new and legacy hostnames live during cutover.
        expect(configuration.current?.ingress.map((entry) => entry.hostname)).toEqual([
          new URL(staged.endpoint.httpBaseUrl).hostname,
          new URL(initial.endpoint.httpBaseUrl).hostname,
          undefined,
        ]);

        yield* staged.commitStaged!;
        const afterCommit = yield* allocations.get(key);
        expect(afterCommit?.hostname).toBe(new URL(staged.endpoint.httpBaseUrl).hostname);
        expect(afterCommit?.dnsRecordId).toBe("created-record-id");
        expect(afterCommit?.readyAt).not.toBeNull();
      });
    },
  );
});
