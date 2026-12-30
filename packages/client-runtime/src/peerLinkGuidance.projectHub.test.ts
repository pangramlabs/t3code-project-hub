import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary, PeerLinkTestResult } from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";

import { peerLinkGuidance } from "./peerLinkGuidance.ts";
import { peerLinkHealth } from "./state/peerLinks.ts";

const now = DateTime.makeUnsafe("2026-12-30T00:00:00.000Z");

const makeLink = (overrides: Partial<PeerLinkSummary> = {}): PeerLinkSummary => ({
  environmentId: EnvironmentId.make("environment-mac"),
  label: "MacBook Air",
  urls: ["https://macbook.tail.ts.net"],
  access: "full-access",
  linkedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
  expiresAt: DateTime.makeUnsafe("2027-01-25T00:00:00.000Z"),
  lastReachedAt: now,
  lastError: null,
  status: "reachable",
  ...overrides,
});

describe("peerLinkGuidance", () => {
  it("maps healthy, expiring, expired, and unreachable links to exact primary actions", () => {
    const healthyLink = makeLink();
    expect(peerLinkGuidance(healthyLink, peerLinkHealth(healthyLink, now))).toMatchObject({
      kind: "ok",
      tone: "healthy",
      primaryAction: "none",
    });

    const expiringLink = makeLink({ expiresAt: DateTime.makeUnsafe("2027-01-02T00:00:00.000Z") });
    expect(peerLinkGuidance(expiringLink, peerLinkHealth(expiringLink, now))).toMatchObject({
      kind: "expiring_soon",
      tone: "warning",
      expiresInDays: 3,
      primaryAction: "relink",
    });

    const expiredLink = makeLink({ status: "expired" });
    expect(peerLinkGuidance(expiredLink, peerLinkHealth(expiredLink, now))).toMatchObject({
      kind: "expired",
      tone: "error",
      primaryAction: "relink",
    });

    const unreachableLink = makeLink({ status: "unreachable" });
    expect(peerLinkGuidance(unreachableLink, peerLinkHealth(unreachableLink, now))).toMatchObject({
      kind: "unreachable",
      tone: "warning",
      primaryAction: "check_online",
    });
  });

  it("classifies persisted failing lastError messages into exact causes and CTAs", () => {
    const cases: ReadonlyArray<{
      readonly lastError: string;
      readonly kind: string;
      readonly primaryAction: string;
    }> = [
      {
        lastError:
          "This link to MacBook Air predates verified machine identity and must be refreshed. Click Re-link (no need to forget first).",
        kind: "legacy_unbound_link",
        primaryAction: "relink",
      },
      {
        lastError:
          "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
        kind: "revoked",
        primaryAction: "relink",
      },
      {
        lastError:
          "MacBook Air has linked environments turned off by organization policy (or, on an older version, in Settings → Labs).",
        kind: "linked_environments_off",
        primaryAction: "test",
      },
      {
        lastError:
          "MacBook Air's address returned HTTP 403 before reaching T3 Code (check Tailscale Serve, reverse proxy, or firewall rules).",
        kind: "proxy_forbidden",
        primaryAction: "test",
      },
      {
        lastError:
          "MacBook Air runs a T3 Code version that cannot keep a linked agent's limits. Update it, then link again.",
        kind: "incompatible",
        primaryAction: "update_target",
      },
      {
        lastError: "MacBook Air returned an unexpected status 418.",
        kind: "unknown",
        primaryAction: "test",
      },
    ];

    for (const entry of cases) {
      const link = makeLink({ lastError: entry.lastError });
      const guidance = peerLinkGuidance(link, peerLinkHealth(link, now));
      expect(guidance.kind, entry.lastError).toBe(entry.kind);
      expect(guidance.primaryAction, entry.lastError).toBe(entry.primaryAction);
    }
  });

  it("prefers an on-demand test result over stale failing health and maps every failure kind", () => {
    const staleFailing = makeLink({
      lastError: "MacBook Air has linked environments turned off.",
    });
    const passed: PeerLinkTestResult = {
      ok: true,
      kind: "ok",
      message: "Connected to MacBook Air and verified authenticated MCP access.",
      nextStep: "This link is healthy and ready to use.",
    };
    expect(peerLinkGuidance(staleFailing, peerLinkHealth(staleFailing, now), passed)).toMatchObject(
      {
        kind: "ok",
        tone: "healthy",
        primaryAction: "none",
      },
    );

    const failureKinds: ReadonlyArray<{
      readonly kind: Extract<PeerLinkTestResult, { readonly ok: false }>["kind"];
      readonly primaryAction: string;
    }> = [
      { kind: "legacy_unbound_link", primaryAction: "relink" },
      { kind: "revoked", primaryAction: "relink" },
      { kind: "linked_environments_off", primaryAction: "test" },
      { kind: "proxy_forbidden", primaryAction: "test" },
      { kind: "incompatible", primaryAction: "update_target" },
      { kind: "unreachable", primaryAction: "check_online" },
      { kind: "unknown", primaryAction: "test" },
    ];

    const healthyLink = makeLink();
    for (const entry of failureKinds) {
      const result: PeerLinkTestResult = {
        ok: false,
        kind: entry.kind,
        message: `Failure ${entry.kind}`,
        nextStep: `Fix ${entry.kind}`,
      };
      const guidance = peerLinkGuidance(healthyLink, peerLinkHealth(healthyLink, now), result);
      expect(guidance.kind).toBe(entry.kind);
      expect(guidance.primaryAction).toBe(entry.primaryAction);
      expect(guidance.summary).toBe(result.message);
      expect(guidance.nextStep).toBe(result.nextStep);
    }
  });
});
