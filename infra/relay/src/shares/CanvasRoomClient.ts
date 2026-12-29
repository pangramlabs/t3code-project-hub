import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Schema from "effect/Schema";

import type {
  CanvasRoomAccessPolicy,
  CanvasRoomConnectRequest,
  CanvasRoomEnforceResult,
  CanvasRoomGetStateOptions,
  CanvasRoomPullStateResult,
  CanvasRoomSeedInput,
  CanvasRoomSeedResult,
} from "./CanvasRoomStore.ts";

export class CanvasRoomClientError extends Schema.TaggedError<CanvasRoomClientError>()(
  "CanvasRoomClientError",
  {
    operation: Schema.Literals([
      "getGrantEpoch",
      "getState",
      "seedOrSync",
      "enforceAccessUpdate",
      "evictActor",
      "terminate",
      "upgradeWebSocket",
    ]),
    shareId: Schema.String,
    reason: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Canvas room '${this.operation}' failed for share '${this.shareId}'${
      this.reason ? `: ${this.reason}` : ""
    }`;
  }
}

export class CanvasRoomValidationClientError extends Schema.TaggedError<CanvasRoomValidationClientError>()(
  "CanvasRoomValidationClientError",
  {
    shareId: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class CanvasRoomProofReplayClientError extends Schema.TaggedError<CanvasRoomProofReplayClientError>()(
  "CanvasRoomProofReplayClientError",
  {
    shareId: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class CanvasRoomClient extends Context.Service<
  CanvasRoomClient,
  {
    readonly getGrantEpoch: (
      shareId: string,
    ) => Effect.Effect<number | null, CanvasRoomClientError>;
    readonly getState: (
      shareId: string,
      options?: CanvasRoomGetStateOptions,
    ) => Effect.Effect<
      CanvasRoomPullStateResult,
      CanvasRoomClientError | CanvasRoomProofReplayClientError
    >;
    readonly seedOrSync: (
      input: CanvasRoomSeedInput,
    ) => Effect.Effect<
      CanvasRoomSeedResult,
      CanvasRoomClientError | CanvasRoomValidationClientError | CanvasRoomProofReplayClientError
    >;
    readonly enforceAccessUpdate: (
      shareId: string,
      policy: CanvasRoomAccessPolicy,
    ) => Effect.Effect<CanvasRoomEnforceResult, CanvasRoomClientError>;
    readonly evictActor: (
      shareId: string,
      actorId: string,
      reason: string,
    ) => Effect.Effect<number, CanvasRoomClientError>;
    readonly terminate: (
      shareId: string,
      reason: string,
    ) => Effect.Effect<void, CanvasRoomClientError>;
    readonly upgradeWebSocket: (input: {
      readonly shareId: string;
      readonly request: HttpServerRequest.HttpServerRequest;
      readonly connect: CanvasRoomConnectRequest;
      readonly selectedSubprotocol?: string | undefined;
    }) => Effect.Effect<HttpServerResponse.HttpServerResponse, CanvasRoomClientError>;
  }
>()("t3code-relay/shares/CanvasRoomClient") {}
