import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  PROJECT_HUB_VOICE_HEARTBEAT_INTERVAL_MS,
  PROJECT_HUB_VOICE_MAX_CONTROL_BYTES,
  PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES,
  PROJECT_HUB_VOICE_MAX_UNSENT_INPUT_BYTES,
  PROJECT_HUB_VOICE_MEDIA_PATH,
  ProjectHubVoiceClientControlFrame,
  ProjectHubVoiceServerControlFrame,
  decodeProjectHubVoiceBinaryFrame,
  encodeProjectHubVoiceBinaryFrame,
  isProjectHubMaintainerReviewOutboxMessage,
  type ProjectHubVoiceCallEventBody,
  type ProjectHubVoiceConfirmAction,
  type ProjectHubVoiceHubRef,
  type ProjectHubVoiceMediaErrorCode,
} from "@t3tools/contracts/projectHub";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import { requestUrl } from "../../requestUrl.ts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectHubDb from "../ProjectHubDb.ts";
import * as ProjectOutboxService from "../ProjectOutboxService.ts";
import { nowIso, nowEpochMs } from "../projectHubUtils.ts";
import * as CallService from "./CallService.ts";
import * as FloorController from "./FloorController.ts";
import * as ScopedActionGate from "./ScopedActionGate.ts";
import { sanitizeSpokenText } from "./ServerSpeechEngine.ts";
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

export type VoiceHubStatusReader = (input: {
  readonly speaker: ProjectHubVoiceHubRef;
}) => Effect.Effect<FloorController.VoiceHubReadOnlyStatus | null>;

export const readRealtimeStatus = Effect.fn("voice.readRealtimeStatus")(function* (
  roster: readonly ProjectHubVoiceHubRef[],
  speaker: ProjectHubVoiceHubRef,
  read: VoiceHubStatusReader,
) {
  if (
    !roster.some(
      (h) =>
        h.projectId === speaker.projectId &&
        h.environmentId === speaker.environmentId &&
        h.coordinatorThreadId === speaker.coordinatorThreadId,
    )
  )
    return null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const status = yield* read({ speaker }).pipe(
      Effect.timeout("2 seconds"),
      Effect.orElseSucceed(() => null),
    );
    if (!status) return null;
    const age = (yield* nowEpochMs) - Date.parse(status.asOfIso);
    if (!(age >= 0 && age < 15000)) continue;
    const data = {
      hub:
        sanitizeSpokenText(status.hubName)
          .replace(/[.!?;…]/gu, " ")
          .trim()
          .slice(0, 80) || "Hub",
      ageSeconds: Math.floor(age / 1000),
      inProgress: status.inProgressCount,
      ready: status.readyCount,
      unread: status.unreadOutboxCount,
    };
    return {
      text: FloorController.formatReadOnlyHubStatusReply(status),
      realtimeStatus: `${data.hub}, ${data.ageSeconds} ${data.ageSeconds === 1 ? "second" : "seconds"} ago, ${data.inProgress} in progress, ${data.ready} ready, ${data.unread} unread.`,
    };
  }
  return null;
});
export interface VoiceMediaSocketOptions {
  readonly continuation?: string | undefined;
  readonly handshakeTimeoutMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly maxUnsentInputBytes?: number;
  readonly maxUnsentInputFrames?: number;
  readonly sessionInvalidated?: Effect.Effect<void>;
  readonly hubName?: (speaker: ProjectHubVoiceHubRef) => Effect.Effect<string>;
  readonly readHubStatus?: VoiceHubStatusReader | undefined;
  readonly actionGate?: ScopedActionGate.ScopedActionGate["Service"] | undefined;
  readonly outbox?: ProjectOutboxService.ProjectOutboxService["Service"] | undefined;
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

function hasRequiredMediaScopes(session: CallService.VoiceCallActorSession): boolean {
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
  if (options.continuation && options.continuation !== authFrame.grantToken) {
    return yield* failAndClose("invalid_grant", "Voice continuation mismatch.");
  }
  lastClientControlSeq = authFrame.seq;

  const leaseResult = yield* callService
    .redeemGrant(session, {
      grantToken: authFrame.grantToken,
      nativeReconnect: authFrame.nativeReconnect === true,
      reconnectProof: authFrame.reconnectProof,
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
      realtime: lease.realtime,
      ...(lease.speech === undefined ? {} : { speech: lease.speech }),
    })
    .pipe(Scope.provide(scope), Effect.result);
  if (voiceSessionResult._tag === "Failure") {
    return yield* failAndClose("engine_error", "Failed to open voice session engine.");
  }
  const voiceSession = voiceSessionResult.success;

  // Bounded input queue (enforced by queuedInputBytes + queuedInputFrames) drained 1 frame at a time.
  const inputQueue = yield* Queue.unbounded<QueuedUplinkFrame>();
  type Id = ProjectHubVoiceHubRef["projectId"];
  const names = new Map<Id, string>();
  if (lease.roster.length > 1 && options.hubName) {
    for (const h of lease.roster) names.set(h.projectId, yield* options.hubName(h));
  }
  const excluded = new Set<Id>();
  let pinned: Id | undefined;
  let addressed: Id | undefined;
  const roster = () =>
    lease.roster
      .filter((h) => !excluded.has(h.projectId))
      .sort((a, b) => Number(b.projectId === pinned) - Number(a.projectId === pinned));
  let batch: { id: number; lines: Fiber.Fiber<Map<Id, string>> } | undefined;
  const recentOutput: string[] = [];
  const normalizeSpeech = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  let floorState: FloorController.FloorState = FloorController.INITIAL_FLOOR_STATE;
  let activeStatusFiber: Fiber.Fiber<void, never> | null = null;
  let activeConfirmedRun: ScopedActionGate.ConfirmedCoordinatorRunEvent | null = null;
  let activeTurnGeneration = 0;
  let nextImplicitClauseSeq = 0;
  let highestDeliveredClauseSeq = 0;
  let lastConfirmedClauseSeq = 0;
  const pendingClauses = new Map<
    number,
    { readonly speaker: ProjectHubVoiceHubRef; readonly text: string }
  >();
  const failedClauseSeqs = new Set<number>();

  const interruptStatusFiber = Effect.suspend(() => {
    if (activeStatusFiber === null) return Effect.void;
    const fiber = activeStatusFiber;
    activeStatusFiber = null;
    return Fiber.interrupt(fiber).pipe(Effect.ignore);
  });

  type Dispatch = (input: FloorController.FloorInput) => Effect.Effect<void>;
  const dispatchFloor: Dispatch = Effect.fnUntraced(function* (input: FloorController.FloorInput) {
    const transition = FloorController.reduceFloorState(floorState, input);
    floorState = transition.state;
    for (const effect of transition.effects) {
      if (
        effect.type !== "cancel" &&
        (floorState.kind === "open" || floorState.generation !== effect.generation)
      )
        continue;
      switch (effect.type) {
        case "cancel": {
          cancelledGeneration = Math.max(cancelledGeneration, effect.generation);
          yield* interruptStatusFiber;
          yield* voiceSession
            .cancel(effect.generation, effect.playedMs, effect.clauseSeq)
            .pipe(Effect.ignore);
          break;
        }
        case "speak_text": {
          yield* interruptStatusFiber;
          if (!closed && lease.isLive()) {
            yield* voiceSession
              .say({
                trusted: true,
                turnId: effect.turnId,
                speaker: effect.speaker,
                generation: effect.generation,
                textStream: Stream.succeed(effect.text),
              })
              .pipe(Effect.ignore);
          }
          break;
        }
        case "round_line": {
          const read = options.readHubStatus;
          if (batch?.id !== effect.roundId) {
            const lines = yield* FloorController.readRoundLines(effect.roster, names, (speaker) =>
              read ? read({ speaker }) : Effect.succeed(null),
            ).pipe(Effect.forkIn(scope));
            batch = { id: effect.roundId, lines };
          }
          const lines = batch.lines;
          activeStatusFiber = yield* Effect.gen(function* () {
            const text = (yield* Fiber.join(lines)).get(effect.speaker.projectId);
            if (
              !text ||
              closed ||
              !lease.isLive() ||
              floorState.kind !== "round" ||
              floorState.generation !== effect.generation ||
              effect.generation <= cancelledGeneration
            )
              return;
            yield* voiceSession
              .say({
                trusted: false,
                turnId: effect.turnId,
                speaker: effect.speaker,
                generation: effect.generation,
                textStream: Stream.succeed(text),
              })
              .pipe(Effect.ignore);
          }).pipe(Effect.forkIn(scope));
          break;
        }
        case "fetch_hub_status": {
          if (options.readHubStatus === undefined) break;
          const readHubStatus = options.readHubStatus;
          yield* interruptStatusFiber;
          const fiber = yield* Effect.gen(function* () {
            const realtime = voiceSession.capabilities.engine === "openai-realtime";
            const snapshot = realtime
              ? yield* readRealtimeStatus(roster(), effect.speaker, readHubStatus)
              : null;
            const status = realtime ? null : yield* readHubStatus({ speaker: effect.speaker });
            if (
              closed ||
              !lease.isLive() ||
              floorState.kind !== "answering" ||
              floorState.generation !== effect.generation ||
              effect.generation <= cancelledGeneration
            ) {
              return;
            }
            if (
              realtime &&
              !snapshot &&
              effect.question &&
              effect.utteranceId &&
              options.actionGate
            ) {
              activeStatusFiber = null;
              yield* dispatchFloor({
                type: "user_utterance",
                text: effect.question,
                utteranceId: effect.utteranceId,
                roster: roster(),
                addressed: effect.speaker.projectId,
                actionsEnabled: true,
                statusUnavailable: true,
              });
              return;
            }
            const replyText =
              snapshot?.text ??
              (status
                ? FloorController.formatReadOnlyHubStatusReply(status)
                : "This Hub is currently unavailable.");
            yield* voiceSession
              .say({
                trusted: true,
                ...(snapshot
                  ? {
                      realtimeStatus: snapshot.realtimeStatus,
                      advanceStatusGeneration: () => {
                        if (
                          floorState.kind !== "answering" ||
                          floorState.generation !== effect.generation ||
                          effect.generation <= cancelledGeneration
                        )
                          return;
                        const generation = floorState.nextGeneration;
                        floorState = { ...floorState, generation, nextGeneration: generation + 1 };
                        return generation;
                      },
                    }
                  : {}),
                turnId: effect.turnId,
                speaker: effect.speaker,
                generation: effect.generation,
                textStream: Stream.succeed(replyText),
              })
              .pipe(Effect.ignore);
          }).pipe(Effect.ignore, Effect.forkIn(scope));
          activeStatusFiber = fiber;
          break;
        }
        case "propose_action": {
          const actionGate = options.actionGate;
          if (actionGate === undefined) break;
          yield* interruptStatusFiber;
          const fiber = yield* Effect.gen(function* () {
            const speakCue = Effect.fn("projectHub.voice.speakProposalCue")(function* (
              cue: string,
            ) {
              if (
                closed ||
                !lease.isLive() ||
                floorState.kind !== "answering" ||
                floorState.generation !== effect.generation ||
                effect.generation <= cancelledGeneration
              ) {
                return;
              }
              yield* voiceSession
                .say({
                  trusted: true,
                  turnId: effect.turnId,
                  speaker: effect.speaker,
                  generation: effect.generation,
                  textStream: Stream.succeed(cue),
                })
                .pipe(Effect.ignore);
            });

            let actionToStage: ProjectHubVoiceConfirmAction = { kind: "send", text: effect.text };
            let summaryToStage: string | undefined;
            let answerLabelToStage: string | undefined;

            const outboxDirective = FloorController.parseSpokenOutboxAnswerDirective(effect.text);
            if (outboxDirective !== null) {
              if (options.outbox === undefined) {
                yield* speakCue("There are no waiting questions for this Hub.");
                return;
              }
              const outboxResult = yield* (
                typeof options.outbox.listUnansweredQuestions === "function"
                  ? options.outbox.listUnansweredQuestions(effect.speaker.projectId, 2)
                  : options.outbox
                      .list(effect.speaker.projectId, 200)
                      .pipe(
                        Effect.map((messages) =>
                          messages.filter(
                            (msg) =>
                              (msg.status === "pending" ||
                                msg.status === "delivered" ||
                                msg.status === "read") &&
                              msg.options !== undefined &&
                              msg.options.length > 0 &&
                              msg.answer === null,
                          ),
                        ),
                      )
              ).pipe(Effect.result);
              if (outboxResult._tag === "Failure") {
                yield* speakCue("I could not check waiting questions right now.");
                return;
              }
              const waitingQuestions = outboxResult.success;
              if (waitingQuestions.length === 0) {
                yield* speakCue("There are no waiting questions for this Hub.");
                return;
              }
              if (waitingQuestions.length > 1) {
                yield* speakCue("There are multiple waiting questions; pick one in the Hub.");
                return;
              }
              const targetQuestion = waitingQuestions[0]!;
              if (isProjectHubMaintainerReviewOutboxMessage(targetQuestion)) {
                yield* speakCue("That review item needs to be approved in the Hub.");
                return;
              }
              const resolved = FloorController.resolveSpokenOutboxAnswer(
                outboxDirective,
                targetQuestion,
              );
              if (resolved === null) {
                yield* speakCue(
                  "I didn't match that choice. Pick an option in the Hub or repeat the option name.",
                );
                return;
              }
              actionToStage = resolved.action;
              summaryToStage = resolved.summary;
              answerLabelToStage = resolved.answerLabel;
            }

            if (
              voiceSession.approveProposal &&
              !(yield* voiceSession.approveProposal(effect.utteranceId))
            ) {
              yield* speakCue("Please repeat that request.");
              return;
            }
            if (closed || !lease.isLive() || effect.generation <= cancelledGeneration) return;
            const staged = yield* actionGate
              .stageProposal({
                supportsVoiceAutoRun: lease.supportsVoiceAutoRun,
                isCallLive: lease.isLive,
                session,
                callId: lease.callId,
                epoch: lease.epoch,
                deviceId: lease.deviceId,
                roster: lease.roster,
                utteranceId: effect.utteranceId,
                target: effect.speaker,
                action: actionToStage,
                ...(summaryToStage === undefined ? {} : { summary: summaryToStage }),
                ...(answerLabelToStage === undefined ? {} : { answerLabel: answerLabelToStage }),
              })
              .pipe(Effect.result);
            if (staged._tag === "Success" && staged.success.receipt) {
              // Run followers speak the receipt before the reply in their own floor generation.
              if (staged.success.receipt.runId != null) return;
              yield* speakCue(
                staged.success.receipt.status === "queued" ? "Action queued." : "Action started.",
              );
              return;
            }
            const cue =
              staged._tag === "Success"
                ? staged.success.locked
                  ? "I drafted that action. Unlock to review and confirm it on screen."
                  : "I drafted that action. Confirm or dismiss it on screen."
                : staged.failure._tag === "ProjectHubConflictError"
                  ? staged.failure.reason.toLowerCase().includes("review")
                    ? "That review item needs to be approved in the Hub."
                    : staged.failure.reason.includes("pending")
                      ? "You already have a pending action. Confirm or dismiss it on screen first."
                      : "Check the action in the Hub."
                  : "I could not stage that action right now.";
            yield* speakCue(cue);
          }).pipe(Effect.ignore, Effect.forkIn(scope));
          activeStatusFiber = fiber;
          break;
        }
        case "reject_spoken_confirm": {
          const actionGate = options.actionGate;
          if (actionGate === undefined) break;
          yield* interruptStatusFiber;
          const fiber = yield* Effect.gen(function* () {
            const pending = yield* actionGate
              .getPendingProposal(lease.callId, lease.epoch)
              .pipe(Effect.orElseSucceed(() => null));
            if (
              closed ||
              !lease.isLive() ||
              floorState.kind !== "answering" ||
              floorState.generation !== effect.generation ||
              effect.generation <= cancelledGeneration
            ) {
              return;
            }
            const cue =
              pending === null
                ? "There is no pending action to confirm."
                : "Please confirm or dismiss that action on screen.";
            yield* voiceSession
              .say({
                trusted: true,
                turnId: effect.turnId,
                speaker: effect.speaker,
                generation: effect.generation,
                textStream: Stream.succeed(cue),
              })
              .pipe(Effect.ignore);
          }).pipe(Effect.ignore, Effect.forkIn(scope));
          activeStatusFiber = fiber;
          break;
        }
        case "follow_confirmed_run": {
          const actionGate = options.actionGate;
          const runEvent = activeConfirmedRun;
          if (actionGate === undefined || runEvent === null || runEvent.runId !== effect.runId) {
            break;
          }
          yield* interruptStatusFiber;
          const fiber = yield* Effect.gen(function* () {
            if (
              closed ||
              !lease.isLive() ||
              floorState.kind !== "answering" ||
              floorState.generation !== effect.generation ||
              effect.generation <= cancelledGeneration
            ) {
              return;
            }
            const textStream = actionGate.followConfirmedRun(runEvent);
            yield* voiceSession
              .say({
                trusted: true,
                turnId: effect.turnId,
                speaker: effect.speaker,
                generation: effect.generation,
                textStream,
              })
              .pipe(Effect.ignore);
          }).pipe(Effect.ignore, Effect.forkIn(scope));
          activeStatusFiber = fiber;
          break;
        }
      }
    }
  });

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
      const cancelFloor = dispatchFloor({ type: "interrupt" });
      if (activeSpeakingGeneration <= cancelledGeneration) {
        return cancelFloor;
      }
      const generationToCancel = activeSpeakingGeneration;
      cancelledGeneration = generationToCancel;
      return cancelFloor.pipe(
        Effect.andThen(voiceSession.cancel(generationToCancel, 0).pipe(Effect.ignore)),
      );
    });

  yield* Scope.addFinalizer(
    scope,
    interruptStatusFiber.pipe(Effect.andThen(Queue.shutdown(inputQueue).pipe(Effect.ignore))),
  );

  // Subscribe to ScopedActionGate streams BEFORE sending `ready` so no proposal or confirmed-run event can race startup.
  const actionGateEventsStream =
    options.actionGate === undefined
      ? null
      : yield* options.actionGate.subscribeEvents.pipe(Scope.provide(scope));
  const actionGateConfirmedRunsStream =
    options.actionGate === undefined
      ? null
      : yield* options.actionGate.subscribeConfirmedRuns.pipe(Scope.provide(scope));

  const actionsSupported = options.actionGate !== undefined;

  yield* sendSequencedControl((seq) => ({
    kind: "ready",
    ...(lease.reconnectGrant ? { reconnectGrant: lease.reconnectGrant } : {}),
    callId: lease.callId,
    epoch: lease.epoch,
    seq,
    capabilities: voiceSession.capabilities,
    roster: lease.roster,
    heartbeatIntervalMs,
    actionsSupported,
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
          if (
            lease.roster.length > 1 &&
            entry.frame.pcm16.byteLength > 0 &&
            floorState.kind !== "open"
          ) {
            yield* dispatchFloor({ type: "interrupt" });
            if (entry.inputGeneration !== inputGeneration || !lease.isLive() || muted) return;
          }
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

  const confirmHeardClause = Effect.fnUntraced(function* (generation: number, clauseSeq: number) {
    if (
      generation !== activeTurnGeneration ||
      clauseSeq <= lastConfirmedClauseSeq ||
      failedClauseSeqs.has(clauseSeq)
    ) {
      return;
    }
    let matchedSeq = 0;
    let matchedClause: { readonly speaker: ProjectHubVoiceHubRef; readonly text: string } | null =
      null;
    for (const [seq, clause] of pendingClauses.entries()) {
      if (
        !failedClauseSeqs.has(seq) &&
        seq > lastConfirmedClauseSeq &&
        seq <= clauseSeq &&
        seq > matchedSeq
      ) {
        matchedSeq = seq;
        matchedClause = clause;
      }
    }
    if (matchedClause === null) return;
    lastConfirmedClauseSeq = matchedSeq;
    yield* dispatchFloor({
      type: "clause_spoken",
      generation,
      speaker: matchedClause.speaker,
      text: matchedClause.text,
    });
  });

  // Forward engine events with callId/epoch/seq envelope, advancing cancelledGeneration on engine barge-in.
  yield* voiceSession.events.pipe(
    Stream.runForEach((eventBody) =>
      Effect.gen(function* () {
        if (eventBody.type === "capture" && eventBody.fallbackReason) {
          // The engine retires the interrupted ID before emitting fallback. Later speech may already be queued.
          const speaker = roster()[0];
          if (speaker && eventBody.interruptedUtteranceId !== undefined)
            yield* dispatchFloor({ type: "request_repeat", speaker });
        }
        if (eventBody.type === "turn.started") {
          activeSpeakingGeneration = Math.max(activeSpeakingGeneration, eventBody.generation);
          activeTurnGeneration = eventBody.generation;
          nextImplicitClauseSeq = 0;
          highestDeliveredClauseSeq = 0;
          lastConfirmedClauseSeq = 0;
          pendingClauses.clear();
          failedClauseSeqs.clear();
        } else if (eventBody.type === "turn.ended" && eventBody.reason === "interrupted") {
          cancelledGeneration = Math.max(cancelledGeneration, eventBody.generation);
        }
        if (
          (eventBody.type === "turn.started" ||
            eventBody.type === "turn.text" ||
            eventBody.type === "turn.audio_end" ||
            eventBody.type === "turn.ended") &&
          eventBody.generation <= cancelledGeneration &&
          !(eventBody.type === "turn.ended" && eventBody.reason === "interrupted")
        ) {
          return;
        }
        if (lease.roster.length > 1) {
          if (eventBody.type === "heard" && recentOutput.includes(normalizeSpeech(eventBody.text)))
            return;
          if (eventBody.type === "turn.text") {
            recentOutput.push(normalizeSpeech(eventBody.text));
            if (recentOutput.length > 5) recentOutput.shift();
          }
        }
        yield* sendEvent(eventBody);
        if (eventBody.type === "turn.text") {
          const speaker = floorState.kind !== "open" ? floorState.speaker : lease.roster[0];
          if (speaker !== undefined && eventBody.generation === activeTurnGeneration) {
            const clauseSeq = eventBody.clauseSeq ?? (nextImplicitClauseSeq += 1);
            if (!failedClauseSeqs.has(clauseSeq)) {
              pendingClauses.set(clauseSeq, { speaker, text: eventBody.text });
            }
          }
        } else if (eventBody.type === "turn.ended") {
          if (eventBody.generation === activeTurnGeneration) {
            pendingClauses.clear();
            failedClauseSeqs.clear();
          }
          yield* dispatchFloor({
            type: "turn_ended",
            turnId: eventBody.turnId,
            generation: eventBody.generation,
            reason: eventBody.reason,
          });
        } else if (
          eventBody.type === "heard" &&
          eventBody.final &&
          (options.readHubStatus !== undefined || options.actionGate !== undefined) &&
          !closed &&
          lease.isLive()
        ) {
          yield* dispatchFloor({
            type: "user_utterance",
            utteranceId: eventBody.utteranceId,
            text: eventBody.text,
            roster: roster(),
            names,
            addressed,
            realtime: voiceSession.capabilities.engine === "openai-realtime",
            actionsEnabled: options.actionGate !== undefined,
          });
        }
      }),
    ),
    Effect.catch(() => failAndClose("engine_error", "Voice event stream failed.")),
    Effect.forkIn(scope),
  );

  // Write bounded downlink binary audio frames directly; emit explicit turn.audio_end strictly after a clause's final chunk.
  yield* voiceSession.audio.pipe(
    Stream.runForEach((chunk) =>
      Effect.gen(function* () {
        if (closed || !lease.isLive()) return;
        if (chunk.epoch !== lease.epoch) return;
        if (chunk.generation <= cancelledGeneration) return;
        if (
          chunk.audio.byteLength === 0 ||
          chunk.audio.byteLength > PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES
        ) {
          return;
        }
        const encoded = encodeProjectHubVoiceBinaryFrame({
          direction: "downlink_mp3",
          epoch: chunk.epoch,
          streamId: chunk.generation,
          seq: chunk.seq,
          payload: chunk.audio,
        });
        yield* writer.write(encoded).pipe(Effect.ignore);
        if (chunk.generation === activeTurnGeneration) {
          const deliveredSeq =
            chunk.clauseSeq ?? (highestDeliveredClauseSeq > 0 ? highestDeliveredClauseSeq : 1);
          highestDeliveredClauseSeq = Math.max(highestDeliveredClauseSeq, deliveredSeq);
        }
        if (chunk.isClauseEnd === true && chunk.clauseSeq !== undefined) {
          yield* sendEvent({
            type: "turn.audio_end",
            turnId: chunk.turnId,
            generation: chunk.generation,
            clauseSeq: chunk.clauseSeq,
            lastAudioSeq: chunk.seq,
          });
        }
      }),
    ),
    Effect.catch(() => failAndClose("engine_error", "Voice audio stream failed.")),
    Effect.forkIn(scope),
  );

  // Forward ScopedActionGate proposal lifecycle events and confirmed Coordinator run replies for this epoch.
  if (actionGateEventsStream !== null && actionGateConfirmedRunsStream !== null) {
    yield* actionGateEventsStream.pipe(
      Stream.filter((item) => item.callId === lease.callId && item.epoch === lease.epoch),
      Stream.runForEach((item) => sendEvent(item.event)),
      Effect.ignore,
      Effect.forkIn(scope),
    );
    yield* actionGateConfirmedRunsStream.pipe(
      Stream.filter((run) => run.callId === lease.callId && run.epoch === lease.epoch),
      Stream.runForEach((run) =>
        Effect.gen(function* () {
          if (closed || !lease.isLive()) return;
          activeConfirmedRun = run;
          yield* dispatchFloor({
            type: "confirmed_run_reply",
            speaker: run.target,
            runId: run.runId,
          });
        }),
      ),
      Effect.ignore,
      Effect.forkIn(scope),
    );
  }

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
        // Prioritized cancel: advance repeat history only if the user actually heard audio (playedMs > 0).
        if (frame.playedMs > 0 && frame.generation === activeTurnGeneration) {
          if (frame.clauseSeq !== undefined) {
            if (
              frame.clauseSeq > lastConfirmedClauseSeq &&
              frame.clauseSeq <= highestDeliveredClauseSeq &&
              pendingClauses.has(frame.clauseSeq) &&
              !failedClauseSeqs.has(frame.clauseSeq)
            ) {
              const exactClause = pendingClauses.get(frame.clauseSeq)!;
              lastConfirmedClauseSeq = frame.clauseSeq;
              yield* dispatchFloor({
                type: "clause_spoken",
                generation: frame.generation,
                speaker: exactClause.speaker,
                text: exactClause.text,
              });
            }
          } else if (highestDeliveredClauseSeq > lastConfirmedClauseSeq) {
            let activeSeq = 0;
            for (const seq of pendingClauses.keys()) {
              if (
                !failedClauseSeqs.has(seq) &&
                seq > lastConfirmedClauseSeq &&
                seq <= highestDeliveredClauseSeq
              ) {
                if (activeSeq === 0 || seq < activeSeq) activeSeq = seq;
              }
            }
            if (activeSeq > 0) {
              yield* confirmHeardClause(frame.generation, activeSeq);
            }
          }
        }
        cancelledGeneration = Math.max(cancelledGeneration, frame.generation);
        yield* dispatchFloor({
          type: "interrupt",
          generation: frame.generation,
          playedMs:
            frame.generation === activeTurnGeneration &&
            (frame.clauseSeq === undefined ||
              (frame.clauseSeq <= highestDeliveredClauseSeq &&
                !failedClauseSeqs.has(frame.clauseSeq)))
              ? frame.playedMs
              : 0,
          clauseSeq: frame.clauseSeq,
        });
        return;
      }
      case "standup": {
        if (!lease.isLive() || lease.roster.length < 2) return;
        const cmd = frame.command;
        if (cmd.type === "round" || cmd.type === "skip") {
          yield* dispatchFloor(cmd.type === "round" ? { type: "round", roster: roster() } : cmd);
          return;
        }
        if (!lease.roster.some((h) => h.projectId === cmd.projectId)) return;
        switch (cmd.type) {
          case "mute":
            excluded.add(cmd.projectId);
            if (addressed === cmd.projectId) addressed = undefined;
            yield* dispatchFloor({ type: "exclude", projectId: cmd.projectId });
            break;
          case "unmute":
            excluded.delete(cmd.projectId);
            break;
          case "pin":
            pinned = cmd.projectId;
            break;
          case "unpin":
            pinned = undefined;
            break;
          case "talk":
            if (!excluded.has(cmd.projectId)) {
              addressed = cmd.projectId;
              yield* dispatchFloor({ type: "interrupt" });
            }
            break;
        }
        return;
      }
      case "repeat": {
        if (!lease.isLive()) return;
        yield* dispatchFloor({ type: "repeat", roster: roster() });
        return;
      }
      case "utterance.end": {
        if (frame.aborted === true) {
          abortedUtteranceId = frame.utteranceId;
          yield* flushInputBuffer(frame.utteranceId);
          return;
        }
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
        if (frame.generation === activeTurnGeneration) {
          if (frame.decodeFailed) {
            if (frame.clauseSeq !== undefined) {
              pendingClauses.delete(frame.clauseSeq);
              failedClauseSeqs.add(frame.clauseSeq);
            } else {
              for (const seq of pendingClauses.keys()) {
                if (seq > lastConfirmedClauseSeq) {
                  failedClauseSeqs.add(seq);
                  pendingClauses.delete(seq);
                }
              }
            }
          } else {
            const confirmedSeq =
              frame.clauseSeq !== undefined
                ? Math.min(frame.clauseSeq, highestDeliveredClauseSeq)
                : highestDeliveredClauseSeq;
            if (confirmedSeq > lastConfirmedClauseSeq) {
              yield* confirmHeardClause(frame.generation, confirmedSeq);
            }
          }
        }
        yield* voiceSession
          .playoutDrained(frame.turnId, frame.generation, frame.clauseSeq)
          .pipe(Effect.ignore);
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
        yield* sendEvent({ type: "resumed", actionsSupported });
        return;
      }
      case "action.dismiss": {
        if (options.actionGate !== undefined) {
          yield* options.actionGate
            .dismiss({
              session,
              callId: lease.callId,
              epoch: lease.epoch,
              proposalId: frame.proposalId,
            })
            .pipe(Effect.ignore);
        }
        return;
      }
      case "action.restore": {
        if (options.actionGate !== undefined) {
          yield* options.actionGate
            .restore({
              session,
              callId: lease.callId,
              epoch: lease.epoch,
              proposalId: frame.proposalId,
            })
            .pipe(Effect.ignore);
        }
        return;
      }
      case "visibility": {
        if (options.actionGate !== undefined) {
          yield* options.actionGate
            .setVisibility({
              callId: lease.callId,
              epoch: lease.epoch,
              state: frame.state,
            })
            .pipe(Effect.ignore);
        }
        return;
      }
      case "end": {
        closed = true;
        exitDisposition = "ended";
        yield* dispatchFloor({ type: "interrupt" });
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
          Effect.andThen(callService.revoke(lease.callId, "access_revoked", lease.epoch)),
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
    const actionGateOpt = yield* Effect.serviceOption(ScopedActionGate.ScopedActionGate);
    const outboxOpt = yield* Effect.serviceOption(ProjectOutboxService.ProjectOutboxService);
    const hubDbOpt = yield* Effect.serviceOption(ProjectHubDb.ProjectHubDb);
    const projectStoreOpt = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);

    const readHubStatus: VoiceHubStatusReader | undefined = Option.isSome(hubDbOpt)
      ? ({ speaker }) =>
          Effect.gen(function* () {
            const asOfIso = yield* nowIso;
            const projectTitle = Option.isSome(projectStoreOpt)
              ? yield* projectStoreOpt.value.get(speaker.projectId).pipe(
                  Effect.map((projectOpt) =>
                    Option.isSome(projectOpt) ? projectOpt.value.title : "",
                  ),
                  Effect.orElseSucceed(() => ""),
                )
              : "";
            return yield* FloorController.readVoiceHubReadOnlyStatus(hubDbOpt.value.sql, {
              projectId: speaker.projectId,
              hubName: projectTitle || "This Hub",
              asOfIso,
            }).pipe(Effect.orElseSucceed(() => null));
          })
      : undefined;

    return HttpRouter.add(
      "GET",
      PROJECT_HUB_VOICE_MEDIA_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const ticket = Option.getOrUndefined(requestUrl(request))?.searchParams.get("wsTicket");
        const match = /^voice\.(voice-call-[a-f0-9-]+)\.([A-Za-z0-9_-]{43})$/.exec(ticket ?? "");
        const session =
          match && Option.isSome(callServiceOpt)
            ? yield* callServiceOpt.value.reconnectSession(match[1]!, match[2]!)
            : yield* auth
                .authenticateWebSocketUpgrade(request, "media")
                .pipe(Effect.orElseSucceed(() => undefined));
        if (!session) return HttpServerResponse.empty({ status: 401 });
        if (!hasRequiredMediaScopes(session)) {
          return HttpServerResponse.empty({ status: 403 });
        }
        if (Option.isNone(callServiceOpt) || Option.isNone(voiceEngineOpt)) {
          return HttpServerResponse.empty({ status: 503 });
        }
        const socket = yield* request.upgrade;
        const resolvedProofKeyThumbprint = ScopedActionGate.hasProofKeyThumbprint(
          session.proofKeyThumbprint,
        )
          ? session.proofKeyThumbprint
          : yield* ScopedActionGate.lookupProofKeyThumbprint(sessions, session.sessionId);
        const sessionInvalidated = sessions
          .awaitInvalidation(session.sessionId, resolvedProofKeyThumbprint)
          .pipe(Effect.ignore);
        yield* runVoiceMediaSocket(socket, session, callServiceOpt.value, voiceEngineOpt.value, {
          sessionInvalidated,
          hubName: (speaker) =>
            Option.isSome(projectStoreOpt)
              ? projectStoreOpt.value.get(speaker.projectId).pipe(
                  Effect.map((p) => (Option.isSome(p) ? p.value.title : "")),
                  Effect.orElseSucceed(() => ""),
                )
              : Effect.succeed(""),
          continuation: match?.[2],
          readHubStatus,
          actionGate: Option.getOrUndefined(actionGateOpt),
          outbox: Option.getOrUndefined(outboxOpt),
        }).pipe(Effect.scoped);
        return HttpServerResponse.empty();
      }),
    );
  }),
);
