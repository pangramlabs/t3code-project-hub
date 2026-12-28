import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  AnalyticsBoardTaskAction,
  AnalyticsConnectMode,
  AnalyticsCoordinatorRotationTrigger,
  AnalyticsEnvironmentKind,
  AnalyticsMcpToolErrorCode,
  AnalyticsRelayLinkErrorCategory,
  ClientAnalyticsEventInput,
  bucketAnalyticsCount,
  bucketAnalyticsReviewRound,
  bucketAnalyticsZeroCount,
} from "./analytics.ts";
import { ProjectOutboxAnswerChannel } from "./projectHub.ts";

const decodeClientEvent = Schema.decodeUnknownSync(ClientAnalyticsEventInput);
const isAnalyticsEnvironmentKind = Schema.is(AnalyticsEnvironmentKind);
const isAnalyticsConnectMode = Schema.is(AnalyticsConnectMode);
const isAnalyticsRelayLinkErrorCategory = Schema.is(AnalyticsRelayLinkErrorCategory);
const isAnalyticsCoordinatorRotationTrigger = Schema.is(AnalyticsCoordinatorRotationTrigger);
const isAnalyticsBoardTaskAction = Schema.is(AnalyticsBoardTaskAction);
const isProjectOutboxAnswerChannel = Schema.is(ProjectOutboxAnswerChannel);
const isAnalyticsMcpToolErrorCode = Schema.is(AnalyticsMcpToolErrorCode);

describe("analytics contracts", () => {
  it("buckets counts into coarse closed-enum ranges", () => {
    expect(bucketAnalyticsCount(0)).toBe("1");
    expect(bucketAnalyticsCount(1)).toBe("1");
    expect(bucketAnalyticsCount(2)).toBe("2_5");
    expect(bucketAnalyticsCount(5)).toBe("2_5");
    expect(bucketAnalyticsCount(6)).toBe("6_20");
    expect(bucketAnalyticsCount(20)).toBe("6_20");
    expect(bucketAnalyticsCount(21)).toBe("21_plus");

    expect(bucketAnalyticsZeroCount(-1)).toBe("0");
    expect(bucketAnalyticsZeroCount(0)).toBe("0");
    expect(bucketAnalyticsZeroCount(1)).toBe("1");
    expect(bucketAnalyticsZeroCount(4)).toBe("2_5");
    expect(bucketAnalyticsZeroCount(12)).toBe("6_20");
    expect(bucketAnalyticsZeroCount(50)).toBe("21_plus");

    expect(bucketAnalyticsReviewRound(0)).toBe("0");
    expect(bucketAnalyticsReviewRound(1)).toBe("1");
    expect(bucketAnalyticsReviewRound(2)).toBe("2");
    expect(bucketAnalyticsReviewRound(3)).toBe("3_plus");
    expect(bucketAnalyticsReviewRound(9)).toBe("3_plus");
  });

  it("accepts valid closed-enum client analytics events", () => {
    expect(
      decodeClientEvent({
        event: "client.session.started",
        connectionMethod: "ssh",
        environmentKind: "ssh",
      }),
    ).toEqual({
      event: "client.session.started",
      connectionMethod: "ssh",
      environmentKind: "ssh",
    });

    expect(
      decodeClientEvent({
        event: "onboarding.signed_in",
        isAccountSwitch: false,
      }),
    ).toEqual({
      event: "onboarding.signed_in",
      isAccountSwitch: false,
    });

    expect(
      decodeClientEvent({
        event: "onboarding.environment.added",
        kind: "relay",
      }),
    ).toEqual({
      event: "onboarding.environment.added",
      kind: "relay",
    });

    expect(
      decodeClientEvent({
        event: "onboarding.relay_link.completed",
        outcome: "failed",
        mode: "managed_tunnel",
        errorCategory: "tunnel_limit",
      }),
    ).toEqual({
      event: "onboarding.relay_link.completed",
      outcome: "failed",
      mode: "managed_tunnel",
      errorCategory: "tunnel_limit",
    });
  });

  it("rejects free text, paths, and arbitrary error strings in closed enums", () => {
    expect(() =>
      decodeClientEvent({
        event: "client.session.started",
        connectionMethod: "https://my-host.internal",
        environmentKind: "ssh",
      }),
    ).toThrow();

    expect(() =>
      decodeClientEvent({
        event: "onboarding.environment.added",
        kind: "/Users/ben/secret",
      }),
    ).toThrow();

    expect(() =>
      decodeClientEvent({
        event: "onboarding.relay_link.completed",
        outcome: "failed",
        mode: "managed_tunnel",
        errorCategory: "ECONNREFUSED 10.0.0.5:443",
      }),
    ).toThrow();

    expect(() => decodeClientEvent({ event: "custom.user_email", email: "a@b.com" })).toThrow();

    expect(isAnalyticsEnvironmentKind("local")).toBe(true);
    expect(isAnalyticsEnvironmentKind("my-devbox")).toBe(false);
    expect(isAnalyticsConnectMode("managed_tunnel")).toBe(true);
    expect(isAnalyticsRelayLinkErrorCategory("relay_unreachable")).toBe(true);
    expect(isAnalyticsCoordinatorRotationTrigger("max_turns")).toBe(true);
    expect(isAnalyticsBoardTaskAction("completed")).toBe(true);
    expect(isProjectOutboxAnswerChannel("push_button")).toBe(true);
    expect(isProjectOutboxAnswerChannel("email")).toBe(false);
    expect(isAnalyticsMcpToolErrorCode("capability_denied")).toBe(true);
    expect(isAnalyticsMcpToolErrorCode("invalid_request")).toBe(true);
    expect(isAnalyticsMcpToolErrorCode("ENOENT: /tmp/secret")).toBe(false);
  });

  it("strips unknown extra fields when decoding client analytics events so PII cannot leak", () => {
    const decoded = decodeClientEvent({
      event: "onboarding.signed_in",
      isAccountSwitch: true,
      userId: "user_secret_123",
      email: "person@example.com",
      hostname: "macbook.local",
    });
    expect(decoded).toEqual({
      event: "onboarding.signed_in",
      isAccountSwitch: true,
    });
  });
});
