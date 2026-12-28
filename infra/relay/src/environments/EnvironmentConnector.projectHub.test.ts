// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync or sign.
import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "@effect/vitest";
import * as Result from "effect/Result";

import * as EnvironmentLinks from "./EnvironmentLinks.ts";
import * as EnvironmentConnector from "./EnvironmentConnector.ts";
import * as ManagedEndpointAllocations from "./ManagedEndpointAllocations.ts";

const environmentKeyPair = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});

describe("EnvironmentConnector", () => {
  it("allows legacy-zone managed endpoints only when listed in legacyBaseDomains", () => {
    const link: EnvironmentLinks.RelayLinkedEnvironmentRecord = {
      environmentId: "env-legacy" as EnvironmentLinks.RelayLinkedEnvironmentRecord["environmentId"],
      label: "Legacy Host",
      environmentPublicKey: environmentKeyPair.publicKey,
      linkedAt: "2026-01-01T00:00:00.000Z",
      endpoint: {
        httpBaseUrl: "https://prod-0123456789abcdef.b3hub.dev/",
        wsBaseUrl: "wss://prod-0123456789abcdef.b3hub.dev/ws",
        providerKind: "cloudflare_tunnel",
      },
    };
    const allocation: ManagedEndpointAllocations.ManagedEndpointAllocation = {
      userId: "user_123",
      environmentId: "env-legacy",
      hostname: "prod-0123456789abcdef.b3hub.dev",
      tunnelId: "tunnel-1",
      tunnelName: "t3coderelay-managedendpoint-prod-0123456789abcdef",
      dnsRecordId: "dns-1",
      readyAt: "2026-01-01T00:00:00.000Z",
      origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      updatedAt: "2026-01-01T00:00:00.000Z",
      generation: 1,
      connectorToken: null,
      tunnelReleasedAt: null,
    };

    const rejected = EnvironmentConnector.validateManagedEndpoint({
      link,
      allocation,
      baseDomain: "b3tunnels.dev",
    });
    expect(Result.isFailure(rejected)).toBe(true);
    if (Result.isFailure(rejected)) {
      expect(rejected.failure.reason).toBe("managed_endpoint_hostname_invalid");
    }

    const allowed = EnvironmentConnector.validateManagedEndpoint({
      link,
      allocation,
      baseDomain: "b3tunnels.dev",
      legacyBaseDomains: ["b3hub.dev"],
    });
    expect(Result.isSuccess(allowed)).toBe(true);
    if (Result.isSuccess(allowed)) {
      expect(allowed.success).toEqual(link.endpoint);
    }
  });
});
