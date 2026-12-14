import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  PROJECT_HUB_VOICE_HEARTBEAT_INTERVAL_MS,
  PROJECT_HUB_VOICE_MAX_CONTROL_BYTES,
  PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES,
  PROJECT_HUB_VOICE_MAX_UNSENT_INPUT_BYTES,
  PROJECT_HUB_VOICE_MEDIA_PATH,
  ProjectHubVoiceClientControlFrame,
  ProjectHubVoiceServerControlFrame,
  decodeProjectHubVoiceBinaryFrame,
  encodeProjectHubVoiceBinaryFrame,
  type ProjectHubVoiceCallEventBody,
  type ProjectHubVoiceMediaErrorCode,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as CallService from "./CallService.ts";
import * as VoiceSessionEngine from "./VoiceSessionEngine.ts";

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_UNSENT_INPUT_FRAMES = 64;
const EMPTY_PCM = new Uint8Array(0);

const textEncoder = new TextEncoder();
const decodeClientControlFrame = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ProjectHubVoiceClientControlFrame),
);
const encodeServerControlFrame = Schema.encodeSync(
  Schema.fromJsonString(ProjectHubVoiceServerControlFrame),
);

export interface VoiceMediaSocketOptions {
  readonly handshakeTimeoutMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly maxUnsentInputBytes?: number;
  readonly maxUnsentInputFrames?: number;
  readonly sessionInvalidated?: Effect.Effect<void>;
}

interface QueuedUplinkFrame {
  readonly inputGeneration: number;
  readonly frame: VoiceSessionEngine.VoiceUplinkAudioFrame;
}

function isForbiddenMediaSubject(subject: string): boolean {
  const normalized = subject.trim().toLowerCase();
  return (
    normalized.length === 0 ||
    normalized === "guest" ||
    normalized.startsWith("guest:") ||
    normalized === "mcp-client"
  );
}

function hasRequiredMediaScopes(session: EnvironmentAuth.AuthenticatedSession): boolean {
  return (
    !isForbiddenMediaSubject(session.subject) &&
    session.scopes.includes(AuthOrchestrationOperateScope) &&
    session.scopes.includes(AuthOrchestrationReadScope)
  );
}

function toRevocationErrorCode(
  reason: CallService.VoiceCallRevocationReason,
): ProjectHubVoiceMediaErrorCode {
  switch (reason) {
    case "access_revoked":
      return "access_revoked";
    case "epoch_superseded":
      return "epoch_superseded";
    case "suspended_expired":
      return "suspended_expired";
    case "revoked":
    case "shutdown":
      return "access_revoked";
  }
}

export const runVoiceMediaSocket = Effect.fn("projectHub.voice.runMediaSocket")(function* (
  socket: Socket.Socket,
  session: CallService.VoiceCallActorSession,
  callService: CallService.ProjectHubVoiceCallService["Service"],
  voiceEngine: VoiceSessionEngine.VoiceSessionEngine["Service"],
  options: VoiceMediaSocketOptions = {},
) {
  const scope = yield* Scope.Scope;
  const writer = yield* socket.writer;
  const reader = yield* socket.reader;

  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const heartbeatIntervalMs =
    options.heartbeatIntervalMs ?? PROJECT_HUB_VOICE_HEARTBEAT_INTERVAL_MS;
  const maxUnsentInputBytes =
    options.maxUnsentInputBytes ?? PROJECT_HUB_VOICE_MAX_UNSENT_INPUT_BYTES;
  const maxUnsentInputFrames = options.maxUnsentInputFrames ?? DEFAULT_MAX_UNSENT_INPUT_FRAMES;

  let closed = false;
  let exitDisposition: "disconnect" | "ended" = "disconnect";
  let serverSeq = 0;
  let callId: string | undefined;
  let epoch: number | undefined;
  let lastClientControlSeq = 0;
  let lastUplinkAudioSeq = 0;
  let muted = false;
  let cancelledGeneration = 0;
  let activeSpeakingGeneration = 0;
  let abortedUtteranceId: number | null = null;
  let inputGeneration = 0;
  let queuedInputBytes = 0;
  let queuedInputFrames = 0;

  const controlWriteLock = yield* Semaphore.make(1);

  const nextServerSeq = () => {
    serverSeq += 1;
    return serverSeq;
  };

  const sendSequencedControl = (build: (seq: number) => ProjectHubVoiceServerControlFrame) =>
    controlWriteLock.withPermits(1)(
      Effect.suspend(() =>
        closed
          ? Effect.void
          : writer.write(encodeServerControlFrame(build(nextServerSeq()))).pipe(Effect.ignore),
      ),
    );

  const sendEvent = (body: ProjectHubVoiceCallEventBody) =>
    Effect.suspend(() => {
      if (callId === undefined || epoch === undefined) return Effect.void;
      const activeCallId = callId;
      const activeEpoch = epoch;
      return sendSequencedControl((seq) => ({
        kind: "event",
        event: {
          callId: activeCallId,
          epoch: activeEpoch,
          seq,
          ...body,
        },
      }));
    });

  const failAndClose = Effect.fnUntraced(function* (
    code: ProjectHubVoiceMediaErrorCode,
    message: string,
    closeCode = 1008,
  ) {
    if (closed) return;
    closed = true;
    exitDisposition = "ended";
    yield* writer
      .write(
        encodeServerControlFrame({
          kind: "error",
          ...(callId === undefined ? {} : { callId }),
          ...(epoch === undefined ? {} : { epoch }),
          code,
          message,
          fatal: true,
        }),
      )
      .pipe(Effect.ignore);
    yield* writer.write(new Socket.CloseEvent(closeCode, message)).pipe(Effect.ignore);
  });

  // Buffer incoming frames from reader.pull (which returns a chunk of 1+ frames).
  const bufferedFrames: Array<string | Uint8Array> = [];
  const nextRawFrame = Effect.fnUntraced(function* () {
    if (bufferedFrames.length > 0) {
      return Option.some(bufferedFrames.shift()!);
    }
    const pulled = yield* reader.pull.pipe(
      Effect.map((frames) => {
        for (const frame of frames) bufferedFrames.push(frame);
        return bufferedFrames.length > 0 ? Option.some(bufferedFrames.shift()!) : Option.none();
      }),
      Effect.orElseSucceed(() => Option.none()),
    );
    return pulled;
  });

  // 1. First frame MUST be a bounded JSON "auth" control frame carrying the single-use grant.
  const firstFrameOpt = yield* nextRawFrame().pipe(
    Effect.timeoutOption(Duration.millis(handshakeTimeoutMs)),
  );
  if (Option.isNone(firstFrameOpt)) {
    return yield* failAndClose("handshake_timeout", "Voice call auth handshake timed out.");
  }
  if (Option.isNone(firstFrameOpt.value)) {
    return;
  }
  const firstFrame = firstFrameOpt.value.value;
  if (typeof firstFrame !== "string") {
    return yield* failAndClose(
      "invalid_control_frame",
      "First voice media frame must be a JSON auth control frame.",
    );
  }
  if (textEncoder.encode(firstFrame).byteLength > PROJECT_HUB_VOICE_MAX_CONTROL_BYTES) {
    return yield* failAndClose(
      "control_frame_too_large",
      "Control frame exceeds 8 KiB limit.",
      1009,
    );
  }
  const authFrameResult = yield* decodeClientControlFrame(firstFrame).pipe(Effect.result);
  if (authFrameResult._tag === "Failure" || authFrameResult.success.kind !== "auth") {
    return yield* failAndClose(
      "invalid_control_frame",
      "First voice media frame must be a valid auth command.",
    );
  }
  const authFrame = authFrameResult.success;
  lastClientControlSeq = authFrame.seq;

  const leaseResult = yield* callService
    .redeemGrant(session, {
      grantToken: authFrame.grantToken,
      callId: authFrame.callId,
      epoch: authFrame.epoch,
      deviceId: authFrame.deviceId,
    })
    .pipe(Effect.result);
  if (leaseResult._tag === "Failure") {
    return yield* failAndClose(leaseResult.failure.code, leaseResult.failure.message);
  }
  const lease = leaseResult.success;
  callId = lease.callId;
  epoch = lease.epoch;

  // Unexpected transport EOF suspends the call for the bounded 60s window so the client can
  // reconnect with a fresh grant; explicit end or fatal protocol error terminates the call.
  yield* Scope.addFinalizer(
    scope,
    Effect.suspend(() =>
      exitDisposition === "ended"
        ? lease.end().pipe(Effect.ignore)
        : lease.disconnect().pipe(Effect.ignore),
    ),
  );

  const voiceSessionResult = yield* voiceEngine
    .open({
      callId: lease.callId,
      epoch: lease.epoch,
      environmentId: lease.environmentId,
      roster: lease.roster,
    })
    .pipe(Scope.provide(scope), Effect.result);
  if (voiceSessionResult._tag === "Failure") {
    return yield* failAndClose("engine_error", "Failed to open voice session engine.");
  }
  const voiceSession = voiceSessionResult.success;

  // Bounded input queue (enforced by queuedInputBytes + queuedInputFrames) drained 1 frame at a time.
  const inputQueue = yield* Queue.unbounded<QueuedUplinkFrame>();

  const flushInputBuffer = (utteranceId?: number) =>
    Effect.sync(() => {
      inputGeneration += 1;
      queuedInputBytes = 0;
      queuedInputFrames = 0;
    }).pipe(
      Effect.andThen(Queue.clear(inputQueue)),
      Effect.andThen(voiceSession.abortUtterance(utteranceId).pipe(Effect.ignore)),
    );

  const cancelActiveOutput = () =>
    Effect.suspend(() => {
      if (activeSpeakingGeneration <= cancelledGeneration) {
        return Effect.void;
      }
      const generationToCancel = activeSpeakingGeneration;
      cancelledGeneration = generationToCancel;
      return voiceSession.cancel(generationToCancel, 0).pipe(Effect.ignore);
    });

  yield* Scope.addFinalizer(scope, Queue.shutdown(inputQueue).pipe(Effect.ignore));

  yield* sendSequencedControl((seq) => ({
    kind: "ready",
    callId: lease.callId,
    epoch: lease.epoch,
    seq,
    capabilities: voiceSession.capabilities,
    roster: lease.roster,
    heartbeatIntervalMs,
  }));

  // Drain bounded uplink queue strictly 1 frame at a time so flushed frames never survive in batches.
  yield* Effect.forever(
    Queue.take(inputQueue).pipe(
      Effect.flatMap((entry) =>
        Effect.gen(function* () {
          if (entry.inputGeneration !== inputGeneration) return;
          queuedInputBytes = Math.max(0, queuedInputBytes - entry.frame.pcm16.byteLength);
          queuedInputFrames = Math.max(0, queuedInputFrames - 1);
          if (!lease.isLive() || muted) return;
          if (abortedUtteranceId !== null && entry.frame.utteranceId === abortedUtteranceId) return;
          yield* voiceSession.feed(entry.frame);
        }),
      ),
    ),
  ).pipe(
    Effect.catchTags({
      VoiceSessionEngineError: () => failAndClose("engine_error", "Voice input processing failed."),
    }),
    Effect.ignore,
    Effect.forkIn(scope),
  );

  // Forward engine events with callId/epoch/seq envelope, advancing cancelledGeneration on engine barge-in.
  yield* voiceSession.events.pipe(
    Stream.runForEach((eventBody) => {
      if (eventBody.type === "turn.started") {
        activeSpeakingGeneration = Math.max(activeSpeakingGeneration, eventBody.generation);
      } else if (eventBody.type === "turn.ended" && eventBody.reason === "interrupted") {
        cancelledGeneration = Math.max(cancelledGeneration, eventBody.generation);
      }
      if (
        (eventBody.type === "turn.started" ||
          eventBody.type === "turn.text" ||
          eventBody.type === "turn.ended") &&
        eventBody.generation <= cancelledGeneration &&
        !(eventBody.type === "turn.ended" && eventBody.reason === "interrupted")
      ) {
        return Effect.void;
      }
      return sendEvent(eventBody);
    }),
    Effect.catch(() => failAndClose("engine_error", "Voice event stream failed.")),
    Effect.forkIn(scope),
  );

  // Write bounded downlink binary audio frames directly (1-clause-ahead bound enforced by engine).
  yield* voiceSession.audio.pipe(
    Stream.runForEach((chunk) => {
      if (closed || !lease.isLive()) return Effect.void;
      if (chunk.epoch !== lease.epoch) return Effect.void;
      if (chunk.generation <= cancelledGeneration) return Effect.void;
      if (
        chunk.audio.byteLength === 0 ||
        chunk.audio.byteLength > PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES
      ) {
        return Effect.void;
      }
      const encoded = encodeProjectHubVoiceBinaryFrame({
        direction: "downlink_mp3",
        epoch: chunk.epoch,
        streamId: chunk.generation,
        seq: chunk.seq,
        payload: chunk.audio,
      });
      return writer.write(encoded).pipe(Effect.ignore);
    }),
    Effect.catch(() => failAndClose("engine_error", "Voice audio stream failed.")),
    Effect.forkIn(scope),
  );

  // Heartbeat watchdog: every 10s check misses -> suspend on 3 misses, expire after 60s suspended.
  const heartbeatLoop = Effect.forever(
    Effect.sleep(Duration.millis(heartbeatIntervalMs)).pipe(
      Effect.andThen(lease.checkHeartbeatTick()),
      Effect.flatMap((tick) => {
        if (tick.kind === "suspended") {
          return flushInputBuffer().pipe(
            Effect.andThen(cancelActiveOutput()),
            Effect.andThen(() => sendEvent({ type: "suspended", reason: tick.reason })),
          );
        }
        if (tick.kind === "expired") {
          return failAndClose("suspended_expired", "Voice call expired while suspended.");
        }
        return Effect.void;
      }),
    ),
  );

  const handleControlFrame = Effect.fnUntraced(function* (raw: string) {
    if (textEncoder.encode(raw).byteLength > PROJECT_HUB_VOICE_MAX_CONTROL_BYTES) {
      return yield* failAndClose(
        "control_frame_too_large",
        "Control frame exceeds 8 KiB limit.",
        1009,
      );
    }
    const decoded = yield* decodeClientControlFrame(raw).pipe(Effect.result);
    if (decoded._tag === "Failure") {
      return yield* failAndClose(
        "invalid_control_frame",
        "Unknown or malformed voice control frame.",
      );
    }
    const frame = decoded.success;
    if (frame.kind === "auth") {
      return yield* failAndClose("unexpected_auth", "Voice call is already authenticated.");
    }
    if (frame.callId !== lease.callId || frame.epoch !== lease.epoch) {
      return yield* failAndClose(
        "epoch_mismatch",
        "Control frame callId or epoch does not match active call.",
      );
    }
    if (frame.seq <= lastClientControlSeq) {
      return yield* failAndClose(
        "seq_replay",
        "Control frame sequence number must strictly increase.",
      );
    }
    lastClientControlSeq = frame.seq;

    switch (frame.kind) {
      case "heartbeat": {
        const alive = yield* lease.recordHeartbeat();
        if (!alive) return;
        yield* sendSequencedControl((seq) => ({
          kind: "heartbeat.ack",
          callId: lease.callId,
          epoch: lease.epoch,
          seq,
        }));
        return;
      }
      case "mute": {
        muted = frame.muted;
        if (muted) {
          yield* flushInputBuffer();
        }
        yield* voiceSession.mute(frame.muted).pipe(Effect.ignore);
        return;
      }
      case "cancel": {
        // Prioritized cancel: bypass input audio queue, cancel & flush output immediately.
        cancelledGeneration = Math.max(cancelledGeneration, frame.generation);
        yield* voiceSession.cancel(frame.generation, frame.playedMs).pipe(Effect.ignore);
        return;
      }
      case "utterance.end": {
        if (abortedUtteranceId === frame.utteranceId) {
          abortedUtteranceId = null;
          return;
        }
        if (!lease.isLive() || muted) return;
        if (queuedInputFrames + 1 > maxUnsentInputFrames) {
          abortedUtteranceId = frame.utteranceId;
          yield* flushInputBuffer(frame.utteranceId);
          yield* sendSequencedControl((seq) => ({
            kind: "repeat_requested",
            callId: lease.callId,
            epoch: lease.epoch,
            seq,
            utteranceId: frame.utteranceId,
            reason: "input_overflow",
          }));
          return;
        }
        queuedInputFrames += 1;
        yield* Queue.offer(inputQueue, {
          inputGeneration,
          frame: {
            epoch: lease.epoch,
            utteranceId: frame.utteranceId,
            seq: lastUplinkAudioSeq + 1,
            pcm16: EMPTY_PCM,
            endOfUtterance: true,
          },
        });
        return;
      }
      case "playout.drained": {
        if (!lease.isLive() || frame.generation <= cancelledGeneration) return;
        yield* voiceSession.playoutDrained(frame.turnId, frame.generation).pipe(Effect.ignore);
        return;
      }
      case "suspend": {
        const transitioned = yield* lease.suspend(frame.reason);
        if (transitioned) {
          yield* flushInputBuffer();
          yield* cancelActiveOutput();
          yield* sendEvent({ type: "suspended", reason: frame.reason });
        }
        return;
      }
      case "resume": {
        const resumed = yield* lease.resume(session).pipe(Effect.result);
        if (resumed._tag === "Failure") {
          return yield* failAndClose(resumed.failure.code, resumed.failure.message);
        }
        yield* sendEvent({ type: "resumed" });
        return;
      }
      case "end": {
        closed = true;
        exitDisposition = "ended";
        yield* lease.end();
        yield* writer.write(new Socket.CloseEvent(1000, "Voice call ended")).pipe(Effect.ignore);
        return;
      }
    }
  });

  const handleBinaryFrame = Effect.fnUntraced(function* (raw: Uint8Array) {
    const decoded = decodeProjectHubVoiceBinaryFrame(raw, "uplink_pcm16");
    if (!decoded.ok) {
      if (decoded.reason === "payload_too_large") {
        return yield* failAndClose(
          "audio_frame_too_large",
          "Uplink PCM16 audio frame exceeds 2,560 B limit.",
          1009,
        );
      }
      return yield* failAndClose(
        "invalid_audio_frame",
        `Invalid voice audio frame (${decoded.reason}).`,
      );
    }
    const frame = decoded.frame;
    if (frame.epoch !== lease.epoch) {
      return yield* failAndClose("epoch_mismatch", "Audio frame epoch does not match active call.");
    }
    if (frame.seq <= lastUplinkAudioSeq) {
      return yield* failAndClose(
        "seq_replay",
        "Audio frame sequence number must strictly increase.",
      );
    }
    lastUplinkAudioSeq = frame.seq;

    // Only live unmuted sessions transmit audio to the engine.
    if (!lease.isLive() || muted) return;

    if (abortedUtteranceId !== null) {
      if (frame.streamId === abortedUtteranceId) return;
      abortedUtteranceId = null;
    }

    // Bounded 1s unsent input buffer (bytes + frame count): overflow aborts the utterance.
    if (
      queuedInputBytes + frame.payload.byteLength > maxUnsentInputBytes ||
      queuedInputFrames + 1 > maxUnsentInputFrames
    ) {
      abortedUtteranceId = frame.streamId;
      yield* flushInputBuffer(frame.streamId);
      yield* sendSequencedControl((seq) => ({
        kind: "repeat_requested",
        callId: lease.callId,
        epoch: lease.epoch,
        seq,
        utteranceId: frame.streamId,
        reason: "input_overflow",
      }));
      return;
    }

    queuedInputBytes += frame.payload.byteLength;
    queuedInputFrames += 1;
    yield* Queue.offer(inputQueue, {
      inputGeneration,
      frame: {
        epoch: frame.epoch,
        utteranceId: frame.streamId,
        seq: frame.seq,
        pcm16: frame.payload,
      },
    });
  });

  const readLoop = Effect.gen(function* () {
    while (true) {
      if (closed) return;
      const next = yield* nextRawFrame();
      if (Option.isNone(next)) return;
      const frame = next.value;
      if (typeof frame === "string") {
        yield* handleControlFrame(frame);
      } else {
        yield* handleBinaryFrame(frame);
      }
    }
  });

  const revocationWatcher = Deferred.await(lease.revocation).pipe(
    Effect.flatMap((reason) =>
      failAndClose(toRevocationErrorCode(reason), `Voice call terminated (${reason}).`),
    ),
  );

  const sessionInvalidationWatcher =
    options.sessionInvalidated === undefined
      ? Effect.never
      : options.sessionInvalidated.pipe(
          Effect.andThen(callService.revokeSession(session.sessionId, "access_revoked")),
          Effect.andThen(failAndClose("access_revoked", "Voice call terminated (access_revoked).")),
        );

  yield* Effect.raceFirst(
    readLoop,
    Effect.raceFirst(
      heartbeatLoop,
      Effect.raceFirst(revocationWatcher, sessionInvalidationWatcher),
    ),
  ).pipe(Effect.ignore);
});

export const projectHubVoiceMediaRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const callServiceOpt = yield* Effect.serviceOption(CallService.ProjectHubVoiceCallService);
    const voiceEngineOpt = yield* Effect.serviceOption(VoiceSessionEngine.VoiceSessionEngine);

    return HttpRouter.add(
      "GET",
      PROJECT_HUB_VOICE_MEDIA_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const sessionResult = yield* auth
          .authenticateWebSocketUpgrade(request, "media")
          .pipe(Effect.result);
        if (sessionResult._tag === "Failure") {
          return HttpServerResponse.empty({ status: 401 });
        }
        const session = sessionResult.success;
        if (!hasRequiredMediaScopes(session)) {
          return HttpServerResponse.empty({ status: 403 });
        }
        if (Option.isNone(callServiceOpt) || Option.isNone(voiceEngineOpt)) {
          return HttpServerResponse.empty({ status: 503 });
        }
        const socket = yield* request.upgrade;
        const sessionInvalidated = sessions
          .awaitInvalidation(session.sessionId, session.proofKeyThumbprint)
          .pipe(Effect.ignore);
        yield* runVoiceMediaSocket(socket, session, callServiceOpt.value, voiceEngineOpt.value, {
          sessionInvalidated,
        }).pipe(Effect.scoped);
        return HttpServerResponse.empty();
      }),
    );
  }),
);
