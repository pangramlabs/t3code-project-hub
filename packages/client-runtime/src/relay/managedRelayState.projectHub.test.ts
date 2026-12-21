import { DEFAULT_MANAGED_TUNNEL_LIMIT, T3CHAT_PLAN_TUNNEL_LIMITS } from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import { resolveManagedTunnelLimit } from "./managedRelayState.ts";

describe("resolveManagedTunnelLimit", () => {
  it("reflects manual overrides and linked relay plan caps instead of hardcoding the default", () => {
    expect(resolveManagedTunnelLimit({ available: false, link: null })).toBe(
      DEFAULT_MANAGED_TUNNEL_LIMIT,
    );
    expect(
      resolveManagedTunnelLimit({
        available: true,
        link: { email: "a@example.com", plan: "free" },
      }),
    ).toBe(DEFAULT_MANAGED_TUNNEL_LIMIT);
    expect(
      resolveManagedTunnelLimit({
        available: true,
        link: { email: "a@example.com", plan: "pro" },
      }),
    ).toBe(T3CHAT_PLAN_TUNNEL_LIMITS.pro);
    expect(
      resolveManagedTunnelLimit({
        available: true,
        link: { email: "a@example.com", plan: "premier" },
      }),
    ).toBe(T3CHAT_PLAN_TUNNEL_LIMITS.premier);
    expect(
      resolveManagedTunnelLimit({
        available: true,
        link: { email: "a@example.com", plan: "premier" },
        maxTunnelsOverride: 25,
      }),
    ).toBe(25);
    expect(
      resolveManagedTunnelLimit({
        available: false,
        link: null,
        maxTunnelsOverride: 12,
      }),
    ).toBe(12);
  });
});
