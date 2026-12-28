import type {
  AnalyticsEnvironmentKind,
  AnalyticsRelayLinkErrorCategory,
  ClientAnalyticsEventInput,
} from "@t3tools/contracts/analytics";
import { ClientConnectionMethod, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import type { ConnectionTarget, PreparedConnection } from "./model.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";

const isClientConnectionMethod = Schema.is(ClientConnectionMethod);

const MAX_PENDING_CLIENT_EVENTS = 32;
const DESKTOP_LOCAL_CONNECTION_ID_PREFIX = "local:";

interface PendingClientAnalyticsEntry {
  readonly event: ClientAnalyticsEventInput;
  readonly targetEnvironmentId?: EnvironmentId;
  inFlight: boolean;
}

const reportedSessionEnvironments = new Set<EnvironmentId>();
const pendingClientEvents: Array<PendingClientAnalyticsEntry> = [];

interface ActiveAnalyticsSink {
  readonly environmentId: EnvironmentId;
  readonly isPrimary: boolean;
  readonly wake: () => void;
}

const activeSinks = new Set<ActiveAnalyticsSink>();

export function environmentKindFromTarget(target: ConnectionTarget): AnalyticsEnvironmentKind {
  switch (target._tag) {
    case "PrimaryConnectionTarget":
      return "local";
    case "BearerConnectionTarget":
      return target.connectionId.startsWith(DESKTOP_LOCAL_CONNECTION_ID_PREFIX)
        ? "local"
        : "direct";
    case "SshConnectionTarget":
      return "ssh";
    case "RelayConnectionTarget":
      return "relay";
  }
}

export function connectionMethodFromPrepared(
  prepared: Pick<PreparedConnection, "socketUrl" | "target">,
): ClientConnectionMethod {
  try {
    const param = new URL(prepared.socketUrl).searchParams.get("connectionMethod");
    if (isClientConnectionMethod(param)) {
      return param;
    }
  } catch {
    // Fall back to target-derived method if socketUrl is not a full URL.
  }
  switch (prepared.target._tag) {
    case "SshConnectionTarget":
      return "ssh";
    case "RelayConnectionTarget":
      return "relay";
    case "PrimaryConnectionTarget":
    case "BearerConnectionTarget":
      return "direct";
  }
}

export function classifyClientRelayLinkError(error: unknown): AnalyticsRelayLinkErrorCategory {
  for (
    let current: unknown = error, depth = 0;
    depth < 6 && current !== undefined && current !== null;
    depth += 1
  ) {
    if (typeof current !== "object") break;
    const record = current as {
      readonly _tag?: unknown;
      readonly status?: unknown;
      readonly code?: unknown;
      readonly reason?: unknown;
      readonly cause?: unknown;
    };
    if (record._tag === "ManagedRelayRequestFailedError") {
      if (
        record.code === "environment_link_limit_exceeded" ||
        record.status === 402 ||
        record.status === 409
      ) {
        return "tunnel_limit";
      }
      if (record.status === 401 || record.status === 403) {
        return "relay_unauthorized";
      }
      if (
        record.status === undefined ||
        (typeof record.status === "number" && record.status >= 500)
      ) {
        return "relay_unreachable";
      }
      return "relay_error";
    }
    if (record._tag === "ManagedRelayUnavailableError") {
      return "relay_unreachable";
    }
    if (
      record._tag === "EnvironmentHttpUnauthorizedError" ||
      record._tag === "EnvironmentHttpForbiddenError" ||
      record._tag === "EnvironmentAuthInvalidError" ||
      record._tag === "EnvironmentScopeRequiredError"
    ) {
      return "auth_missing";
    }
    if (record._tag === "EnvironmentCloudEndpointUnavailableError") {
      return "endpoint_unavailable";
    }
    if (record._tag === "EnvironmentHttpBadRequestError") {
      return "invalid_config";
    }
    if (record._tag === "TimeoutError" || record.reason === "timeout") {
      return "timeout";
    }
    current = record.cause;
  }
  return "unknown";
}

function wakeSinkForEntry(targetEnvironmentId: EnvironmentId | undefined): void {
  if (targetEnvironmentId !== undefined) {
    for (const sink of activeSinks) {
      if (sink.environmentId === targetEnvironmentId) {
        sink.wake();
      }
    }
    return;
  }
  let fallback: ActiveAnalyticsSink | undefined;
  for (const sink of activeSinks) {
    if (sink.isPrimary) {
      sink.wake();
      return;
    }
    fallback ??= sink;
  }
  fallback?.wake();
}

/**
 * Enqueues a closed-enum client analytics event to be delivered through a
 * compatible connected T3 server. When `targetEnvironmentId` is provided, only
 * that environment's connection may drain and record the event.
 */
export function enqueueClientAnalyticsEvent(
  event: ClientAnalyticsEventInput,
  options?: { readonly targetEnvironmentId?: EnvironmentId },
): void {
  if (pendingClientEvents.length >= MAX_PENDING_CLIENT_EVENTS) {
    const removableIndex = pendingClientEvents.findIndex((entry) => !entry.inFlight);
    if (removableIndex !== -1) {
      pendingClientEvents.splice(removableIndex, 1);
    }
  }
  pendingClientEvents.push({
    event,
    ...(options?.targetEnvironmentId === undefined
      ? {}
      : { targetEnvironmentId: options.targetEnvironmentId }),
    inFlight: false,
  });
  wakeSinkForEntry(options?.targetEnvironmentId);
}

function claimNextPendingEntry(sink: ActiveAnalyticsSink): PendingClientAnalyticsEntry | undefined {
  if (pendingClientEvents.length === 0) return undefined;
  let anotherPrimaryActive = false;
  if (!sink.isPrimary) {
    for (const candidate of activeSinks) {
      if (candidate !== sink && candidate.isPrimary) {
        anotherPrimaryActive = true;
        break;
      }
    }
  }
  for (const entry of pendingClientEvents) {
    if (entry.inFlight) continue;
    if (entry.targetEnvironmentId !== undefined) {
      if (entry.targetEnvironmentId !== sink.environmentId) continue;
    } else if (anotherPrimaryActive) {
      continue;
    }
    entry.inFlight = true;
    return entry;
  }
  return undefined;
}

/**
 * Emits `client.session.started` once per environment per process and drains queued client
 * analytics events without discarding the shared queue if the server rejects this RPC.
 */
export const runConnectedClientAnalytics = Effect.fn(
  "clientRuntime.connection.runConnectedClientAnalytics",
)(
  function* (input: {
    readonly prepared: Pick<PreparedConnection, "environmentId" | "socketUrl" | "target">;
    readonly client: WsRpcProtocolClient;
  }) {
    const rpc = input.client?.[WS_METHODS.serverRecordClientAnalytics];
    if (typeof rpc !== "function") return;

    const sendEvent = (event: ClientAnalyticsEventInput) =>
      rpc(event).pipe(
        Effect.as("sent" as const),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed("failed" as const),
        ),
      );

    if (!reportedSessionEnvironments.has(input.prepared.environmentId)) {
      const outcome = yield* sendEvent({
        event: "client.session.started",
        connectionMethod: connectionMethodFromPrepared(input.prepared),
        environmentKind: environmentKindFromTarget(input.prepared.target),
      });
      if (outcome !== "sent") {
        // Older servers or read-only tokens reject this RPC; leave queued onboarding events intact.
        return;
      }
      reportedSessionEnvironments.add(input.prepared.environmentId);
    }

    const isPrimary = input.prepared.target._tag === "PrimaryConnectionTarget";
    const wakeQueue = yield* Queue.dropping<void>(1);
    const sink: ActiveAnalyticsSink = {
      environmentId: input.prepared.environmentId,
      isPrimary,
      wake: () => {
        Queue.offerUnsafe(wakeQueue, undefined);
      },
    };
    activeSinks.add(sink);
    const flushNow = Effect.gen(function* () {
      while (true) {
        const entry = claimNextPendingEntry(sink);
        if (entry === undefined) return true;
        const outcome = yield* sendEvent(entry.event).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              entry.inFlight = false;
              activeSinks.delete(sink);
              wakeSinkForEntry(entry.targetEnvironmentId);
            }),
          ),
        );
        if (outcome === "sent") {
          const index = pendingClientEvents.indexOf(entry);
          if (index !== -1) {
            pendingClientEvents.splice(index, 1);
          }
          continue;
        }
        entry.inFlight = false;
        activeSinks.delete(sink);
        if (entry.targetEnvironmentId === undefined) {
          wakeSinkForEntry(undefined);
        }
        return false;
      }
    });

    return yield* Effect.gen(function* () {
      if (!(yield* flushNow)) return;
      while (true) {
        yield* Queue.take(wakeQueue);
        if (!(yield* flushNow)) return;
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          activeSinks.delete(sink);
          for (const entry of pendingClientEvents) {
            if (!entry.inFlight) {
              wakeSinkForEntry(entry.targetEnvironmentId);
            }
          }
        }),
      ),
    );
  },
  (effect) => effect.pipe(Effect.ignoreCause),
);

/** Test-only reset for in-memory session deduplication and queue state. */
export function resetClientAnalyticsStateForTest(): void {
  reportedSessionEnvironments.clear();
  pendingClientEvents.length = 0;
  activeSinks.clear();
}
