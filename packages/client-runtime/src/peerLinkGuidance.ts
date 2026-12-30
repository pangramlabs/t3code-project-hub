import {
  classifyPeerLinkErrorMessage,
  type PeerLinkSummary,
  type PeerLinkTestResult,
} from "@t3tools/contracts/peerLink";
import { type M, mSource, msg, part, plural } from "gt-i18n";

import type { PeerLinkHealth } from "./state/peerLinks.ts";

export type PeerLinkPrimaryAction = "relink" | "test" | "check_online" | "update_target" | "none";

export type PeerLinkGuidance =
  | {
      readonly kind: "ok";
      readonly tone: "healthy";
      readonly summary: string;
      readonly nextStep: string;
      readonly primaryAction: "none";
    }
  | {
      readonly kind: "expiring_soon";
      readonly tone: "warning";
      readonly expiresInDays: number;
      readonly summary: string;
      readonly nextStep: string;
      readonly primaryAction: "relink";
    }
  | {
      readonly kind: "expired";
      readonly tone: "error";
      readonly summary: string;
      readonly nextStep: string;
      readonly primaryAction: "relink";
    }
  | {
      readonly kind: "legacy_unbound_link";
      readonly tone: "error";
      readonly summary: string;
      readonly nextStep: string;
      readonly primaryAction: "relink";
    }
  | {
      readonly kind: "revoked";
      readonly tone: "error";
      readonly summary: string;
      readonly nextStep: string;
      readonly primaryAction: "relink";
    }
  | {
      readonly kind: "linked_environments_off";
      readonly tone: "error";
      readonly summary: string;
      readonly nextStep: string;
      readonly primaryAction: "test";
    }
  | {
      readonly kind: "proxy_forbidden";
      readonly tone: "error";
      readonly summary: string;
      readonly nextStep: string;
      readonly primaryAction: "test";
    }
  | {
      readonly kind: "incompatible";
      readonly tone: "error";
      readonly summary: string;
      readonly nextStep: string;
      readonly primaryAction: "update_target";
    }
  | {
      readonly kind: "unreachable";
      readonly tone: "warning";
      readonly summary: string;
      readonly nextStep: string;
      readonly primaryAction: "check_online";
    }
  | {
      readonly kind: "unknown";
      readonly tone: "error";
      readonly summary: string;
      readonly nextStep: string;
      readonly primaryAction: "test";
    };

const guidanceFromTestFailure = (
  testResult: Extract<PeerLinkTestResult, { readonly ok: false }>,
): PeerLinkGuidance => {
  switch (testResult.kind) {
    case "legacy_unbound_link":
      return {
        kind: "legacy_unbound_link",
        tone: "error",
        summary: testResult.message,
        nextStep: testResult.nextStep,
        primaryAction: "relink",
      };
    case "revoked":
      return {
        kind: "revoked",
        tone: "error",
        summary: testResult.message,
        nextStep: testResult.nextStep,
        primaryAction: "relink",
      };
    case "linked_environments_off":
      return {
        kind: "linked_environments_off",
        tone: "error",
        summary: testResult.message,
        nextStep: testResult.nextStep,
        primaryAction: "test",
      };
    case "proxy_forbidden":
      return {
        kind: "proxy_forbidden",
        tone: "error",
        summary: testResult.message,
        nextStep: testResult.nextStep,
        primaryAction: "test",
      };
    case "incompatible":
      return {
        kind: "incompatible",
        tone: "error",
        summary: testResult.message,
        nextStep: testResult.nextStep,
        primaryAction: "update_target",
      };
    case "unreachable":
      return {
        kind: "unreachable",
        tone: "warning",
        summary: testResult.message,
        nextStep: testResult.nextStep,
        primaryAction: "check_online",
      };
    case "unknown":
      return {
        kind: "unknown",
        tone: "error",
        summary: testResult.message,
        nextStep: testResult.nextStep,
        primaryAction: "test",
      };
  }
};

const guidanceFromRecordedError = (label: string, detail: string, resolve: M): PeerLinkGuidance => {
  switch (classifyPeerLinkErrorMessage(detail)) {
    case "legacy_unbound_link":
      return {
        kind: "legacy_unbound_link",
        tone: "error",
        summary: detail,
        nextStep: resolve(
          msg(
            "Click Re-link to refresh this link with verified machine identity (no need to forget first).",
          ),
        ),
        primaryAction: "relink",
      };
    case "revoked":
      return {
        kind: "revoked",
        tone: "error",
        summary: detail,
        nextStep: resolve(
          msg("Click Re-link to issue a fresh credential without forgetting this link."),
        ),
        primaryAction: "relink",
      };
    case "incompatible":
      return {
        kind: "incompatible",
        tone: "error",
        summary: detail,
        nextStep: resolve(msg`Update T3 Code on ${{ label }}, then click Re-link.`),
        primaryAction: "update_target",
      };
    case "linked_environments_off":
      return {
        kind: "linked_environments_off",
        tone: "error",
        summary: detail,
        nextStep: resolve(
          msg`Enable linked environments on ${{ label }} (check organization policy, or Settings → Labs on older versions), then click Test.`,
        ),
        primaryAction: "test",
      };
    case "proxy_forbidden":
      return {
        kind: "proxy_forbidden",
        tone: "error",
        summary: detail,
        nextStep: resolve(
          msg`Check Tailscale Serve, reverse proxy, or firewall rules in front of ${{ label }}, then click Test.`,
        ),
        primaryAction: "test",
      };
    case "unreachable":
      return {
        kind: "unreachable",
        tone: "warning",
        summary: detail,
        nextStep: resolve(
          msg`Make sure ${{ label }} is online and reachable from this machine, then click Test.`,
        ),
        primaryAction: "check_online",
      };
    case "unknown":
      return {
        kind: "unknown",
        tone: "error",
        summary: detail,
        nextStep: resolve(
          msg("Click Test to re-check this link, or click Re-link to refresh credentials."),
        ),
        primaryAction: "test",
      };
  }
};

/**
 * Maps a peer link's listing summary, derived health, and optional on-demand `peerLinks.test`
 * result into structured troubleshooting copy and a recommended primary CTA for Web, Desktop,
 * and Mobile Settings UIs.
 */
export function peerLinkGuidance(
  link: PeerLinkSummary,
  health: PeerLinkHealth,
  testResult?: PeerLinkTestResult | null,
  resolve: M = mSource,
): PeerLinkGuidance {
  const { label } = link;
  if (testResult != null) {
    if (!testResult.ok) return guidanceFromTestFailure(testResult);
    if (health.kind === "reachable" && health.expiresInDays !== null) {
      const days = health.expiresInDays;
      return {
        kind: "expiring_soon",
        tone: "warning",
        expiresInDays: days,
        summary: resolve(
          msg`The link to ${{ label }} works, but expires in ${plural({ count: days }, { one: part`${{ count: days }} day`, other: part`${{ count: days }} days` })}.`,
        ),
        nextStep: resolve(msg("Click Re-link to renew it before it expires.")),
        primaryAction: "relink",
      };
    }
    return {
      kind: "ok",
      tone: "healthy",
      summary: testResult.message,
      nextStep: testResult.nextStep,
      primaryAction: "none",
    };
  }

  switch (health.kind) {
    case "expired":
      return {
        kind: "expired",
        tone: "error",
        summary: resolve(msg`The link to ${{ label }} has expired.`),
        nextStep: resolve(
          msg("Click Re-link to issue a fresh credential without forgetting this link."),
        ),
        primaryAction: "relink",
      };
    case "unreachable":
      return {
        kind: "unreachable",
        tone: "warning",
        summary: health.detail ?? resolve(msg`${{ label }} is not answering right now.`),
        nextStep: resolve(
          msg`Make sure ${{ label }} is online and reachable from this machine, then click Test.`,
        ),
        primaryAction: "check_online",
      };
    case "failing":
      return guidanceFromRecordedError(label, health.detail, resolve);
    case "reachable":
      if (health.expiresInDays !== null) {
        const days = health.expiresInDays;
        return {
          kind: "expiring_soon",
          tone: "warning",
          expiresInDays: days,
          summary: resolve(
            msg`The link to ${{ label }} expires in ${plural({ count: days }, { one: part`${{ count: days }} day`, other: part`${{ count: days }} days` })}.`,
          ),
          nextStep: resolve(msg("Click Re-link to renew it before it expires.")),
          primaryAction: "relink",
        };
      }
      return {
        kind: "ok",
        tone: "healthy",
        summary: resolve(msg`${{ label }} is reachable.`),
        nextStep: resolve(msg("No action needed.")),
        primaryAction: "none",
      };
  }
}
