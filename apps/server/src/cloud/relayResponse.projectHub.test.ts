import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { filterRelayResponse, shouldRetryRelayRequest } from "./relayResponse.ts";

const response = (
  status: number,
  body: string | Record<string, unknown>,
  headers?: Record<string, string>,
) =>
  HttpClientResponse.fromWeb(
    HttpClientRequest.post("https://relay.example.test/v1/client/environment-links"),
    typeof body === "string"
      ? new Response(body, { status, ...(headers ? { headers } : {}) })
      : Response.json(body, { status, ...(headers ? { headers } : {}) }),
  );

it.effect("returns neutral recovery guidance when a relay restricts account access", () =>
  Effect.gen(function* () {
    const error = yield* filterRelayResponse(
      HttpClientResponse.fromWeb(
        HttpClientRequest.post("https://relay.b3hub.dev/v1/client/environment-links"),
        Response.json(
          {
            _tag: "RelayUserNotAllowedError",
            code: "user_not_allowed",
            traceId: "trace-deny",
          },
          { status: 403 },
        ),
      ),
    ).pipe(Effect.flip);

    expect(error).toMatchObject({ _tag: "RelayRequestError", rejection: "forbidden" });
    expect(error.message).toContain("restricts access to approved accounts");
    expect(error.message).toContain("local network or Tailscale");
    expect(error.message).toContain("contact the relay's operator");
    expect(error.message).toContain("Trace ID: trace-deny");
    expect(error.message).not.toContain("waitlist");
    expect(error.message).not.toContain("invite-only");
    expect(shouldRetryRelayRequest(error)).toBe(false);
  }),
);

it.effect(
  "treats environment link cap 429 as non-retryable rejected and rate-limit 429 as retryable",
  () =>
    Effect.gen(function* () {
      const linkCap = yield* filterRelayResponse(
        response(429, {
          _tag: "RelayEnvironmentLinksLimitExceededError",
          code: "environment_links_limit_exceeded",
          maxEnvironments: 20,
          traceId: "trace-cap",
        }),
      ).pipe(Effect.flip);
      expect(linkCap).toMatchObject({ rejection: "rejected" });
      expect(linkCap.message).toContain("at most 20 linked environments");
      expect(shouldRetryRelayRequest(linkCap)).toBe(false);

      const rateLimited = yield* filterRelayResponse(
        response(
          429,
          {
            _tag: "RelayRateLimitedError",
            code: "rate_limited",
            traceId: "trace-rl",
          },
          { "retry-after": "60" },
        ),
      ).pipe(Effect.flip);
      expect(rateLimited).toMatchObject({ rejection: "unavailable", retryAfterMillis: 60_000 });
      expect(shouldRetryRelayRequest(rateLimited)).toBe(true);
    }),
);
