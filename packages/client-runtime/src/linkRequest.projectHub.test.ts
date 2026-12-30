import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { BearerConnectionProfile } from "./connection/catalog.ts";
import { BearerConnectionTarget } from "./connection/model.ts";
import type { EnvironmentPresentation } from "./connection/presentation.ts";
import { linkableMachines, linkRequestTarget } from "./linkRequest.ts";

const laptopId = EnvironmentId.make("environment-laptop");
const macId = EnvironmentId.make("environment-mac");
const now = DateTime.makeUnsafe("2026-12-30T00:00:00.000Z");

const makeEnv = (
  environmentId: EnvironmentId,
  label: string,
  httpBaseUrl: string,
): EnvironmentPresentation & { readonly environmentId: EnvironmentId } => ({
  environmentId,
  entry: {
    target: new BearerConnectionTarget({
      environmentId,
      label,
      connectionId: `${environmentId}-0`,
    }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: `${environmentId}-0`,
        environmentId,
        label,
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl,
      }),
    ),
    enabled: true,
  },
  connection: { phase: "connected", error: null, traceId: null },
  serverConfig: {
    environment: { platform: { machine: "laptop" } },
    directEndpoints: [{ kind: "tailnet", httpBaseUrl }],
  } as unknown as ServerConfig,
  refusedRouteIds: [],
});

const makeSummary = (
  overrides: Partial<PeerLinkSummary> = {},
): Pick<PeerLinkSummary, "environmentId" | "status" | "lastError"> => ({
  environmentId: macId,
  status: "reachable",
  lastError: null,
  ...overrides,
});

describe("linkRequest repair preservation", () => {
  it("forces credential replacement instead of use-existing on repair requests for an existing healthy link", () => {
    const machines = linkableMachines({
      environments: [makeEnv(macId, "MacBook Air", "https://mac.tail.ts.net")],
      threadEnvironmentId: laptopId,
      links: [makeSummary({ lastError: null })],
      connect: new Map(),
    });
    expect(machines[0]?.linked).toBe(true);

    // Non-repair request with a healthy link still reuses use-existing.
    const normalTarget = linkRequestTarget({ environmentId: macId }, machines, null);
    expect(normalTarget).toMatchObject({
      kind: "machine",
      environmentId: macId,
      linked: true,
    });

    // Repair request with an existing unexpired link forces fresh pairing/re-link.
    const repairTarget = linkRequestTarget({ environmentId: macId, repair: true }, machines, null);
    expect(repairTarget).toMatchObject({
      kind: "machine",
      environmentId: macId,
      linked: false,
    });
  });

  it("treats unexpired links with legacy_unbound_link or revoked errors as not linked for reuse", () => {
    for (const lastError of [
      "This link to MacBook Air predates verified machine identity and must be refreshed. Click Re-link (no need to forget first).",
      "MacBook Air no longer accepts this link (it may have been revoked or expired there). Click Re-link to issue a fresh credential.",
    ]) {
      const machines = linkableMachines({
        environments: [makeEnv(macId, "MacBook Air", "https://mac.tail.ts.net")],
        threadEnvironmentId: laptopId,
        links: [makeSummary({ lastError })],
        connect: new Map(),
      });
      expect(machines[0]?.linked, lastError).toBe(false);
      expect(linkRequestTarget({ environmentId: macId }, machines, null)).toMatchObject({
        kind: "machine",
        environmentId: macId,
        linked: false,
      });
    }

    // Non-auth errors still leave the existing link reusable unless repair: true is set.
    const policyMachines = linkableMachines({
      environments: [makeEnv(macId, "MacBook Air", "https://mac.tail.ts.net")],
      threadEnvironmentId: laptopId,
      links: [
        makeSummary({
          lastError: `MacBook Air has linked environments turned off (${DateTime.formatIso(now)}).`,
        }),
      ],
      connect: new Map(),
    });
    expect(policyMachines[0]?.linked).toBe(true);
  });
});
