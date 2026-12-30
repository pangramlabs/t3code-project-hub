import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  peerLinkLastErrorNeedsRelink,
  type PeerLinkError,
  type PeerLinkTestResult,
} from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";

const MCP_PROTOCOL_VERSION = "2025-06-18";
/** T3 Code JSON refusal bodies are a few hundred bytes; never buffer multi-MB proxy pages. */
const MAX_DIAGNOSTIC_BODY_BYTES = 8 * 1024;
/** Tool catalogs on `tools/list` can be larger than error bodies, but still strictly capped. */
const MAX_PROBE_SUCCESS_BODY_BYTES = 512 * 1024;
const DIAGNOSTIC_BODY_TIMEOUT = Duration.seconds(2);
const SESSION_DELETE_TIMEOUT = Duration.seconds(2);
const PEER_LINK_PROBE_THREAD_ID = "peer-link-probe";
const PEER_LINK_PROBE_THREAD_TITLE = "Peer link check";
const PEER_LINK_PROBE_MODE_LIMIT = "approval-required/plan";

const PeerHttpErrorBody = Schema.Struct({
  error: Schema.String,
  message: Schema.optional(Schema.String),
});
const decodePeerHttpErrorBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(PeerHttpErrorBody),
);

const PeerToolsListEnvelope = Schema.Struct({
  result: Schema.optional(
    Schema.Struct({
      tools: Schema.Array(Schema.Unknown),
    }),
  ),
  error: Schema.optional(Schema.Struct({ code: Schema.Number, message: Schema.String })),
});
const decodeToolsListEnvelope = Schema.decodeUnknownOption(
  Schema.fromJsonString(PeerToolsListEnvelope),
);

export type PeerLinkDiagnostic =
  | {
      readonly ok: true;
      readonly kind: "ok";
      readonly message: string;
      readonly nextStep: string;
      readonly persistLastError: false;
    }
  | {
      readonly ok: false;
      readonly kind: "legacy_unbound_link";
      readonly mcpCode: "capability_denied";
      readonly message: string;
      readonly nextStep: string;
      readonly persistLastError: true;
    }
  | {
      readonly ok: false;
      readonly kind: "linked_environments_off";
      readonly mcpCode: "orchestration_error";
      readonly message: string;
      readonly nextStep: string;
      readonly persistLastError: true;
    }
  | {
      readonly ok: false;
      readonly kind: "revoked";
      readonly mcpCode: "capability_denied";
      readonly message: string;
      readonly nextStep: string;
      readonly persistLastError: true;
    }
  | {
      readonly ok: false;
      readonly kind: "proxy_forbidden";
      readonly mcpCode: "orchestration_error";
      readonly message: string;
      readonly nextStep: string;
      readonly persistLastError: true;
    }
  | {
      readonly ok: false;
      readonly kind: "unreachable";
      readonly mcpCode: "orchestration_error";
      readonly message: string;
      readonly nextStep: string;
      readonly persistLastError: false;
    }
  | {
      readonly ok: false;
      readonly kind: "incompatible";
      readonly mcpCode: "capability_denied";
      readonly message: string;
      readonly nextStep: string;
      readonly persistLastError: true;
    }
  | {
      readonly ok: false;
      readonly kind: "unknown";
      readonly mcpCode: "orchestration_error";
      readonly message: string;
      readonly nextStep: string;
      readonly persistLastError: true;
    };

export type PeerLinkFailureDiagnostic = Extract<PeerLinkDiagnostic, { readonly ok: false }>;

const readCappedText = <E>(
  body: Stream.Stream<Uint8Array, E>,
  maxBytes: number,
  timeout: Duration.Duration,
): Effect.Effect<{ readonly truncated: boolean; readonly text: string | undefined }> =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    let over = false;
    return body.pipe(
      Stream.takeWhile((chunk) => {
        size += chunk.byteLength;
        over = size > maxBytes;
        if (!over) chunks.push(chunk);
        return !over;
      }),
      Stream.runDrain,
      Effect.map(() => {
        if (over) return { truncated: true, text: undefined };
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return { truncated: false, text: new TextDecoder().decode(bytes) };
      }),
      Effect.timeout(timeout),
      Effect.orElseSucceed(() => ({ truncated: false, text: undefined })),
    );
  });

const responseJson = (contentType: string | undefined, text: string): string =>
  contentType?.includes("text/event-stream") === true
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).trim())
        .join("")
    : text;

const classifyPeerHttpStatus = (input: {
  readonly status: number;
  readonly bodyText?: string | undefined;
  readonly label?: string | undefined;
}): PeerLinkFailureDiagnostic => {
  const subject = input.label ?? "The linked environment";
  if (input.status === 401) {
    return {
      ok: false,
      kind: "revoked",
      mcpCode: "capability_denied",
      message:
        input.label === undefined
          ? "The linked environment no longer accepts this link. It may have been revoked there; link it again."
          : `${input.label} no longer accepts this link (it may have been revoked or expired there). Click Re-link to issue a fresh credential.`,
      nextStep: "Click Re-link to issue a fresh credential without forgetting this link.",
      persistLastError: true,
    };
  }
  if (input.status === 403) {
    const parsed =
      input.bodyText === undefined ? Option.none() : decodePeerHttpErrorBody(input.bodyText);
    const code = Option.getOrUndefined(parsed)?.error;
    if (code === "invalid_sender_thread" || code === "invalid_federation_source") {
      return {
        ok: false,
        kind: "legacy_unbound_link",
        mcpCode: "capability_denied",
        message:
          input.label === undefined
            ? "This link predates verified machine identity and must be refreshed. Click Re-link (no need to forget first)."
            : `This link to ${input.label} predates verified machine identity and must be refreshed. Click Re-link (no need to forget first).`,
        nextStep:
          "Click Re-link to refresh this link with verified machine identity (no need to forget first).",
        persistLastError: true,
      };
    }
    if (code === "linked_environments_off") {
      return {
        ok: false,
        kind: "linked_environments_off",
        mcpCode: "orchestration_error",
        message: `${subject} has linked environments turned off by organization policy (or, on an older version, in Settings → Labs).`,
        nextStep: `Enable linked environments on ${subject} (check organization policy, or Settings → Labs on older versions), then click Test again.`,
        persistLastError: true,
      };
    }
    return {
      ok: false,
      kind: "proxy_forbidden",
      mcpCode: "orchestration_error",
      message: `${subject}'s address returned HTTP 403 before reaching T3 Code (check Tailscale Serve, reverse proxy, or firewall rules).`,
      nextStep: `Check Tailscale Serve, reverse proxy, or firewall rules in front of ${subject}, then click Test again.`,
      persistLastError: true,
    };
  }
  if (input.status === 408 || input.status >= 500) {
    return {
      ok: false,
      kind: "unreachable",
      mcpCode: "orchestration_error",
      message:
        input.status === 408
          ? `${subject}'s address timed out (HTTP 408) before T3 Code answered.`
          : `${subject}'s address answered HTTP ${input.status} instead of T3 Code.`,
      nextStep: `Make sure ${subject} is online and T3 Code is running there, then click Test again.`,
      persistLastError: false,
    };
  }
  return {
    ok: false,
    kind: "unknown",
    mcpCode: "orchestration_error",
    message: `${subject} refused the MCP request (HTTP ${input.status}).`,
    nextStep: `Check that ${subject} is running a compatible T3 Code server, or click Re-link.`,
    persistLastError: true,
  };
};

/**
 * Reads a strictly bounded diagnostic body (when relevant) and classifies an HTTP failure from
 * a peer's `/mcp` endpoint into an explicit diagnostic union. Never echoes raw response bodies.
 */
export const diagnosePeerHttpResponse = Effect.fn("PeerLinkDiagnostics.diagnosePeerHttpResponse")(
  function* (response: HttpClientResponse.HttpClientResponse, label?: string) {
    const read = yield* readCappedText(
      response.stream,
      MAX_DIAGNOSTIC_BODY_BYTES,
      DIAGNOSTIC_BODY_TIMEOUT,
    );
    return classifyPeerHttpStatus({
      status: response.status,
      bodyText: response.status === 403 && !read.truncated ? read.text : undefined,
      label,
    });
  },
);

export const failFromPeerHttpResponse = (
  response: HttpClientResponse.HttpClientResponse,
  label?: string,
): Effect.Effect<never, OrchestratorMcpFailure> =>
  diagnosePeerHttpResponse(response, label).pipe(
    Effect.flatMap((diagnostic) =>
      Effect.fail(
        new OrchestratorMcpFailure({
          code: diagnostic.mcpCode,
          message: diagnostic.message,
        }),
      ),
    ),
  );

/** Whether a persisted `last_error` means the link needs to be re-linked with a fresh credential. */
export const peerLinkNeedsRelink = (lastError: string | null): boolean =>
  peerLinkLastErrorNeedsRelink(lastError);

export const toPeerLinkTestResult = (diagnostic: PeerLinkDiagnostic): PeerLinkTestResult =>
  diagnostic.ok
    ? {
        ok: true,
        kind: "ok",
        message: diagnostic.message,
        nextStep: diagnostic.nextStep,
      }
    : {
        ok: false,
        kind: diagnostic.kind,
        message: diagnostic.message,
        nextStep: diagnostic.nextStep,
      };

/** Maps a `PeerLinks.resolve` failure for an existing link into a structured test diagnostic. */
export const diagnosePeerLinkResolveError = (
  error: PeerLinkError,
  label: string,
): PeerLinkFailureDiagnostic | undefined => {
  switch (error.reason) {
    case "unreachable":
    case "not_a_t3_environment":
      return {
        ok: false,
        kind: "unreachable",
        mcpCode: "orchestration_error",
        message: error.message,
        nextStep: `Make sure ${label} is online and reachable from this machine, then click Test again.`,
        persistLastError: false,
      };
    case "incompatible":
      return {
        ok: false,
        kind: "incompatible",
        mcpCode: "capability_denied",
        message: error.message,
        nextStep: `Update T3 Code on ${label}, then click Re-link.`,
        persistLastError: true,
      };
    case "expired":
      return {
        ok: false,
        kind: "revoked",
        mcpCode: "capability_denied",
        message: error.message,
        nextStep: `Click Re-link to issue a fresh credential for ${label}.`,
        persistLastError: true,
      };
    case "unknown_link":
      return error.message.includes("lost its credential")
        ? {
            ok: false,
            kind: "revoked",
            mcpCode: "capability_denied",
            message: error.message,
            nextStep: `Click Re-link to issue a fresh credential for ${label}.`,
            persistLastError: true,
          }
        : undefined;
    default:
      return undefined;
  }
};

/**
 * Runs an on-demand authenticated `/mcp` `initialize` + `tools/list` probe carrying a synthetic
 * `T3-Sender-Thread` header so receiver-side `withSenderThread` binding is verified end-to-end.
 */
export const probePeerMcpLink = Effect.fn("PeerLinkDiagnostics.probePeerMcpLink")(
  function* (input: {
    readonly httpClient: HttpClient.HttpClient;
    readonly url: string;
    readonly token: string;
    readonly label: string;
    readonly selfEnvironmentId: EnvironmentId;
    readonly timeout: Duration.Duration;
    readonly onLinkExpiresAt: (expiresAt: DateTime.Utc) => Effect.Effect<void>;
  }): Effect.fn.Return<PeerLinkDiagnostic> {
    const endpoint = `${input.url}/mcp`;
    const limitHeader = { [McpInvocationContext.MODE_LIMIT_HEADER]: PEER_LINK_PROBE_MODE_LIMIT };
    const senderHeader = {
      [McpInvocationContext.SENDER_THREAD_HEADER]: [
        input.selfEnvironmentId,
        PEER_LINK_PROBE_THREAD_ID,
        PEER_LINK_PROBE_THREAD_TITLE,
      ]
        .map((part) => encodeURIComponent(part.toWellFormed()))
        .join("/"),
    };

    const recordExpiryFromHeaders = (headers: Readonly<Record<string, string>>) =>
      Option.match(
        Option.flatMap(
          Option.fromNullishOr(headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
          DateTime.make,
        ),
        {
          onNone: () => Effect.void,
          onSome: input.onLinkExpiresAt,
        },
      );

    const post = (body: unknown, headers: Record<string, string>) =>
      input.httpClient
        .execute(
          HttpClientRequest.post(endpoint).pipe(
            HttpClientRequest.setHeaders({
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${input.token}`,
              ...headers,
            }),
            HttpClientRequest.setBody(HttpBody.text(JSON.stringify(body), "application/json")),
          ),
        )
        .pipe(Effect.timeout(input.timeout));

    const closeSession = (sessionId: string) =>
      input.httpClient
        .execute(
          HttpClientRequest.delete(endpoint).pipe(
            HttpClientRequest.setHeaders({
              authorization: `Bearer ${input.token}`,
              "mcp-session-id": sessionId,
              "mcp-protocol-version": MCP_PROTOCOL_VERSION,
            }),
          ),
        )
        .pipe(
          Effect.flatMap((response) =>
            readCappedText(response.stream, MAX_DIAGNOSTIC_BODY_BYTES, SESSION_DELETE_TIMEOUT),
          ),
          Effect.timeout(SESSION_DELETE_TIMEOUT),
          Effect.ignore,
        );

    const runProbe = Effect.gen(function* () {
      const initialized = yield* post(
        {
          jsonrpc: "2.0",
          id: 0,
          method: "initialize",
          params: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "t3code-peer-probe", version: "1" },
          },
        },
        limitHeader,
      );
      if (initialized.status !== 200) {
        return yield* diagnosePeerHttpResponse(initialized, input.label);
      }
      const sessionId = initialized.headers["mcp-session-id"];
      yield* readCappedText(initialized.stream, MAX_DIAGNOSTIC_BODY_BYTES, DIAGNOSTIC_BODY_TIMEOUT);
      if (sessionId === undefined) {
        return {
          ok: false,
          kind: "unknown",
          mcpCode: "orchestration_error",
          message: `${input.label} refused to start an MCP session (missing session header).`,
          nextStep: `Check that ${input.label} is running a compatible T3 Code server, or click Re-link.`,
          persistLastError: true,
        } satisfies PeerLinkDiagnostic;
      }
      yield* recordExpiryFromHeaders(initialized.headers);

      return yield* Effect.gen(function* () {
        const notified = yield* post(
          { jsonrpc: "2.0", method: "notifications/initialized" },
          {
            ...limitHeader,
            "mcp-session-id": sessionId,
            "mcp-protocol-version": MCP_PROTOCOL_VERSION,
          },
        );
        if (notified.status !== 200 && notified.status !== 202 && notified.status !== 204) {
          return yield* diagnosePeerHttpResponse(notified, input.label);
        }
        yield* readCappedText(notified.stream, MAX_DIAGNOSTIC_BODY_BYTES, DIAGNOSTIC_BODY_TIMEOUT);

        const listed = yield* post(
          { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
          {
            ...limitHeader,
            ...senderHeader,
            "mcp-session-id": sessionId,
            "mcp-protocol-version": MCP_PROTOCOL_VERSION,
          },
        );
        if (listed.status !== 200) {
          return yield* diagnosePeerHttpResponse(listed, input.label);
        }
        yield* recordExpiryFromHeaders(listed.headers);

        const contentType = listed.headers["content-type"];
        const validContentType =
          contentType === undefined ||
          contentType.includes("application/json") ||
          contentType.includes("text/event-stream");
        const body = yield* readCappedText(
          listed.stream,
          MAX_PROBE_SUCCESS_BODY_BYTES,
          input.timeout,
        );
        if (!validContentType) {
          return {
            ok: false,
            kind: "unknown",
            mcpCode: "orchestration_error",
            message: `${input.label} answered in an unexpected shape.`,
            nextStep: `Check proxies in front of ${input.label}, or click Re-link.`,
            persistLastError: true,
          } satisfies PeerLinkDiagnostic;
        }
        if (body.truncated) {
          return {
            ok: false,
            kind: "unknown",
            mcpCode: "orchestration_error",
            message: `${input.label} returned an oversized MCP response while testing the link.`,
            nextStep: `Check proxies in front of ${input.label}, or click Re-link.`,
            persistLastError: true,
          } satisfies PeerLinkDiagnostic;
        }
        if (body.text === undefined) {
          return {
            ok: false,
            kind: "unreachable",
            mcpCode: "orchestration_error",
            message: `${input.label} dropped the connection while answering the MCP health check.`,
            nextStep: `Make sure ${input.label} is online and reachable from this machine, then click Test again.`,
            persistLastError: false,
          } satisfies PeerLinkDiagnostic;
        }
        const envelope = decodeToolsListEnvelope(responseJson(contentType, body.text));
        if (
          Option.isNone(envelope) ||
          envelope.value.error !== undefined ||
          envelope.value.result === undefined
        ) {
          return {
            ok: false,
            kind: "unknown",
            mcpCode: "orchestration_error",
            message: `${input.label} returned an unexpected MCP response while testing the link.`,
            nextStep: `Check that ${input.label} is running a compatible T3 Code server, or click Re-link.`,
            persistLastError: true,
          } satisfies PeerLinkDiagnostic;
        }
        return {
          ok: true,
          kind: "ok",
          message: `Connected to ${input.label} and verified authenticated MCP access.`,
          nextStep: "This link is healthy and ready to use.",
          persistLastError: false,
        } satisfies PeerLinkDiagnostic;
      }).pipe(Effect.ensuring(closeSession(sessionId)));
    });

    return yield* runProbe.pipe(
      Effect.catchTags({
        HttpClientError: () =>
          Effect.succeed<PeerLinkDiagnostic>({
            ok: false,
            kind: "unreachable",
            mcpCode: "orchestration_error",
            message: `${input.label} dropped the connection during the MCP health check.`,
            nextStep: `Make sure ${input.label} is online and reachable from this machine, then click Test again.`,
            persistLastError: false,
          }),
        TimeoutError: () =>
          Effect.succeed<PeerLinkDiagnostic>({
            ok: false,
            kind: "unreachable",
            mcpCode: "orchestration_error",
            message: `${input.label} did not answer the MCP health check in time.`,
            nextStep: `Make sure ${input.label} is online and reachable from this machine, then click Test again.`,
            persistLastError: false,
          }),
      }),
    );
  },
);
