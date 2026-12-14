import {
  acceptProjectHubCallDownlinkChunk,
  canProjectHubCallTransmitAudio,
  decodeProjectHubVoiceBinaryFrame,
  encodeProjectHubVoiceBinaryFrame,
  getProjectHubVoiceMediaUrl,
  INITIAL_PROJECT_HUB_CALL_STATE,
  transitionProjectHubCallState,
  type ProjectHubCallEndReason,
  type ProjectHubCallState,
} from "@t3tools/client-runtime/project-hub-call";
import {
  ProjectHubVoiceServerControlFrame,
  type EnvironmentId,
  type ProjectHubVoiceClientControlFrame,
  type ProjectHubVoiceHubRef,
  type ProjectHubVoiceOpenInput,
  type ProjectHubVoiceOpenOutput,
  type ProjectHubVoiceSpeechConfig,
  type ProjectHubVoiceSuspendReason,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import { randomUUID } from "~/lib/utils";
import {
  createHubCallCapture,
  isHubCallCaptureError,
  type HubCallCapture,
  type HubCallCaptureError,
  type HubCallCaptureOptions,
} from "~/speech/hubCall/capture";
import {
  createHubCallPlayout,
  type HubCallPlayout,
  type HubCallPlayoutOptions,
} from "~/speech/hubCall/playout";
import { runEnvironmentSpeech } from "~/speech/runEnvironmentSpeech";
import { readPreparedConnection } from "~/state/session";

export const MAX_COORDINATOR_CALL_CAPTIONS = 100;
export const MAX_COORDINATOR_CALL_CAPTION_BYTES = 512;

export interface CoordinatorCallTarget {
  readonly hubRef: ProjectHubVoiceHubRef;
  readonly hubName: string;
  readonly environmentLabel: string;
}

export interface CoordinatorCallCaption {
  readonly id: string;
  readonly speaker: "user" | "hub";
  readonly speakerLabel: string;
  readonly text: string;
  readonly final: boolean;
}

export interface CoordinatorCallError {
  readonly code: string;
  readonly message: string;
}

export interface CoordinatorCallSnapshot {
  readonly consentRequest: CoordinatorCallTarget | null;
  readonly target: CoordinatorCallTarget | null;
  readonly call: ProjectHubCallState;
  readonly captions: ReadonlyArray<CoordinatorCallCaption>;
  readonly error: CoordinatorCallError | null;
  readonly hasRepeatableClause: boolean;
  readonly expandedOverride: boolean;
}

export interface CoordinatorCallSocketLike {
  binaryType: BinaryType;
  readonly readyState: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  send: (data: string | Uint8Array) => void;
  close: (code?: number, reason?: string) => void;
}

function wrapBrowserWebSocket(ws: WebSocket): CoordinatorCallSocketLike {
  return {
    get binaryType() {
      return ws.binaryType;
    },
    set binaryType(value) {
      ws.binaryType = value;
    },
    get readyState() {
      return ws.readyState;
    },
    get onopen() {
      return ws.onopen as ((event: Event) => void) | null;
    },
    set onopen(handler) {
      ws.onopen = handler ? (event) => handler(event) : null;
    },
    get onmessage() {
      return ws.onmessage as ((event: MessageEvent) => void) | null;
    },
    set onmessage(handler) {
      ws.onmessage = handler ? (event) => handler(event) : null;
    },
    get onerror() {
      return ws.onerror as ((event: Event) => void) | null;
    },
    set onerror(handler) {
      ws.onerror = handler ? (event) => handler(event) : null;
    },
    get onclose() {
      return ws.onclose as ((event: CloseEvent) => void) | null;
    },
    set onclose(handler) {
      ws.onclose = handler ? (event) => handler(event) : null;
    },
    send: (data) => {
      if (typeof data === "string") {
        ws.send(data);
      } else {
        ws.send(new Uint8Array(data));
      }
    },
    close: (code, reason) => ws.close(code, reason),
  };
}

export interface CoordinatorCallRuntimeDeps {
  readonly voiceOpen: (
    environmentId: EnvironmentId,
    input: ProjectHubVoiceOpenInput,
  ) => Promise<ProjectHubVoiceOpenOutput>;
  readonly getMediaUrl?: ((environmentId: EnvironmentId) => Promise<string>) | undefined;
  readonly createWebSocket?: ((url: string) => CoordinatorCallSocketLike) | undefined;
  readonly createCapture?: ((options: HubCallCaptureOptions) => HubCallCapture) | undefined;
  readonly createPlayout?: ((options: HubCallPlayoutOptions) => HubCallPlayout) | undefined;
}

const WS_OPEN = 1;
const textEncoder = new TextEncoder();
const decodeServerFrame = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProjectHubVoiceServerControlFrame),
);

function truncateCaptionBytes(text: string, maxBytes = MAX_COORDINATOR_CALL_CAPTION_BYTES): string {
  const trimmed = text.trim();
  if (textEncoder.encode(trimmed).byteLength <= maxBytes) return trimmed;
  let result = "";
  let used = 0;
  for (const ch of trimmed) {
    const size = textEncoder.encode(ch).byteLength;
    if (used + size > maxBytes) break;
    result += ch;
    used += size;
  }
  return result.trimEnd();
}

export function appendBoundedCaption(
  captions: ReadonlyArray<CoordinatorCallCaption>,
  next: CoordinatorCallCaption,
): ReadonlyArray<CoordinatorCallCaption> {
  const boundedText = truncateCaptionBytes(next.text);
  if (boundedText.length === 0) return captions;
  const entry: CoordinatorCallCaption = { ...next, text: boundedText };
  const existingIndex = captions.findIndex((item) => item.id === entry.id);
  const updated =
    existingIndex >= 0
      ? captions.map((item, idx) => (idx === existingIndex ? entry : item))
      : [...captions, entry];
  return updated.length > MAX_COORDINATOR_CALL_CAPTIONS
    ? updated.slice(updated.length - MAX_COORDINATOR_CALL_CAPTIONS)
    : updated;
}

interface ActiveMediaSession {
  readonly sessionToken: symbol;
  readonly deviceId: string;
  readonly socket: CoordinatorCallSocketLike;
  readonly playout: HubCallPlayout;
  readonly capture: HubCallCapture;
  controlSeq: number;
  audioSeq: number;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
}

const INITIAL_SNAPSHOT: CoordinatorCallSnapshot = {
  consentRequest: null,
  target: null,
  call: INITIAL_PROJECT_HUB_CALL_STATE,
  captions: [],
  error: null,
  hasRepeatableClause: false,
  expandedOverride: false,
};

let snapshot: CoordinatorCallSnapshot = INITIAL_SNAPSHOT;
let activeSession: ActiveMediaSession | null = null;
let testAdapters: Partial<CoordinatorCallRuntimeDeps> | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function updateSnapshot(patch: Partial<CoordinatorCallSnapshot>) {
  snapshot = { ...snapshot, ...patch };
  notify();
}

export function subscribeCoordinatorCall(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getCoordinatorCallSnapshot(): CoordinatorCallSnapshot {
  return snapshot;
}

export function setCoordinatorCallTestAdapters(
  adapters: Partial<CoordinatorCallRuntimeDeps> | null,
): void {
  testAdapters = adapters;
}

export function isCoordinatorCallActive(state: ProjectHubCallState): boolean {
  return (
    state.lifecycle.kind === "connecting" ||
    state.lifecycle.kind === "live" ||
    state.lifecycle.kind === "suspended"
  );
}

/**
 * Opens the destination disclosure & live consent dialog from a fresh foreground user gesture.
 * Never opens the microphone automatically.
 */
export function requestCoordinatorCall(target: CoordinatorCallTarget): void {
  if (
    isCoordinatorCallActive(snapshot.call) &&
    snapshot.target?.hubRef.environmentId === target.hubRef.environmentId &&
    snapshot.target.hubRef.projectId === target.hubRef.projectId
  ) {
    updateSnapshot({ expandedOverride: true });
    return;
  }
  updateSnapshot({
    consentRequest: target,
    error: null,
  });
}

export function dismissCoordinatorCallConsent(): void {
  if (snapshot.consentRequest === null) return;
  updateSnapshot({ consentRequest: null });
}

export function setCoordinatorCallExpanded(expanded: boolean): void {
  if (snapshot.expandedOverride === expanded) return;
  updateSnapshot({ expandedOverride: expanded });
}

function sendControlFrame(
  session: ActiveMediaSession,
  frame: Omit<ProjectHubVoiceClientControlFrame, "seq">,
): void {
  if (session.socket.readyState !== WS_OPEN) return;
  session.controlSeq += 1;
  const payload = { ...frame, seq: session.controlSeq };
  session.socket.send(JSON.stringify(payload));
}

function sendUplinkAudio(
  session: ActiveMediaSession,
  epoch: number,
  utteranceId: number,
  pcm16: Uint8Array,
): void {
  if (session.socket.readyState !== WS_OPEN || pcm16.byteLength === 0) return;
  session.audioSeq += 1;
  const encoded = encodeProjectHubVoiceBinaryFrame({
    direction: "uplink_pcm16",
    epoch,
    streamId: utteranceId,
    seq: session.audioSeq,
    payload: pcm16,
  });
  session.socket.send(encoded);
}

async function teardownActiveSession(sendEnd: boolean): Promise<void> {
  const session = activeSession;
  activeSession = null;
  if (session === null) return;
  if (session.heartbeatTimer !== null) {
    clearInterval(session.heartbeatTimer);
    session.heartbeatTimer = null;
  }
  if (
    sendEnd &&
    session.socket.readyState === WS_OPEN &&
    (snapshot.call.lifecycle.kind === "connecting" ||
      snapshot.call.lifecycle.kind === "live" ||
      snapshot.call.lifecycle.kind === "suspended")
  ) {
    sendControlFrame(session, {
      kind: "end",
      callId: snapshot.call.lifecycle.callId,
      epoch: snapshot.call.lifecycle.epoch,
    } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
  }
  session.socket.onopen = null;
  session.socket.onmessage = null;
  session.socket.onerror = null;
  session.socket.onclose = null;
  try {
    session.socket.close(1000, "Voice call ended");
  } catch {
    // Socket may already be closing.
  }
  await session.capture.dispose().catch(() => {});
  await session.playout.close().catch(() => {});
}

export async function endCoordinatorCall(
  reason: ProjectHubCallEndReason = "user_ended",
  error: CoordinatorCallError | null = null,
): Promise<void> {
  await teardownActiveSession(reason === "user_ended");
  const transition = transitionProjectHubCallState(snapshot.call, { type: "end", reason });
  // Captions are strictly in-memory and cleared immediately when a call ends.
  snapshot = {
    consentRequest: null,
    target: error ? snapshot.target : null,
    call: error ? transition.state : INITIAL_PROJECT_HUB_CALL_STATE,
    captions: [],
    error,
    hasRepeatableClause: false,
    expandedOverride: false,
  };
  notify();
}

export function clearCoordinatorCallError(): void {
  if (snapshot.error === null) return;
  updateSnapshot({
    target: isCoordinatorCallActive(snapshot.call) ? snapshot.target : null,
    call: isCoordinatorCallActive(snapshot.call) ? snapshot.call : INITIAL_PROJECT_HUB_CALL_STATE,
    error: null,
  });
}

export async function startConsentedCoordinatorCall(input: {
  readonly target: CoordinatorCallTarget;
  readonly speech: ProjectHubVoiceSpeechConfig;
  readonly deps: CoordinatorCallRuntimeDeps;
}): Promise<void> {
  const { target, speech } = input;
  const mergedDeps: CoordinatorCallRuntimeDeps = {
    ...input.deps,
    ...testAdapters,
  };

  await teardownActiveSession(true);

  const deviceId = `web-${randomUUID()}`;
  const sessionToken = Symbol("coordinator-call");

  updateSnapshot({
    consentRequest: null,
    target,
    captions: [],
    error: null,
    hasRepeatableClause: false,
    expandedOverride: false,
  });

  let opened: ProjectHubVoiceOpenOutput;
  try {
    opened = await mergedDeps.voiceOpen(target.hubRef.environmentId, {
      deviceId,
      roster: [target.hubRef],
      speech,
    });
  } catch (err) {
    await endCoordinatorCall("protocol_error", {
      code: "voice_open_failed",
      message: err instanceof Error ? err.message : m(msg("Could not open the voice call.")),
    });
    return;
  }

  let mediaUrl: string;
  try {
    if (mergedDeps.getMediaUrl) {
      mediaUrl = await mergedDeps.getMediaUrl(target.hubRef.environmentId);
    } else {
      const prepared = readPreparedConnection(target.hubRef.environmentId);
      if (prepared === null) {
        throw new Error(m(msg("Environment connection is not ready.")));
      }
      mediaUrl = await runEnvironmentSpeech(getProjectHubVoiceMediaUrl(prepared));
    }
  } catch (err) {
    await endCoordinatorCall("disconnected", {
      code: "media_url_failed",
      message:
        err instanceof Error
          ? err.message
          : m(msg("Could not authenticate the voice media stream.")),
    });
    return;
  }

  const connectTransition = transitionProjectHubCallState(INITIAL_PROJECT_HUB_CALL_STATE, {
    type: "connect",
    callId: opened.callId,
    epoch: opened.epoch,
    roster: opened.roster,
    startMuted: false,
  });
  updateSnapshot({ call: connectTransition.state });

  let sessionRef: ActiveMediaSession | null = null;
  const isCurrentSession = () => activeSession?.sessionToken === sessionToken;

  const playoutFactory = mergedDeps.createPlayout ?? createHubCallPlayout;
  const captureFactory = mergedDeps.createCapture ?? createHubCallCapture;

  const playout = playoutFactory({
    onPlayoutStateChange: (playing) => {
      if (!isCurrentSession() || sessionRef === null) return;
      sessionRef.capture.setPlayoutActive(playing);
    },
    onPlayoutDrained: (turnId, generation) => {
      if (!isCurrentSession() || sessionRef === null) return;
      if (snapshot.call.lifecycle.kind !== "live") return;
      sendControlFrame(sessionRef, {
        kind: "playout.drained",
        callId: snapshot.call.lifecycle.callId,
        epoch: snapshot.call.lifecycle.epoch,
        turnId,
        generation,
      } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
    },
  });

  const capture = captureFactory({
    playout,
    callbacks: {
      onUtteranceStart: (utteranceId) => {
        if (!isCurrentSession()) return;
        const next = transitionProjectHubCallState(snapshot.call, {
          type: "capture.utterance_started",
          utteranceId,
        });
        updateSnapshot({ call: next.state });
      },
      onPcm16Frame: (utteranceId, bytes) => {
        if (!isCurrentSession() || sessionRef === null) return;
        if (!canProjectHubCallTransmitAudio(snapshot.call)) return;
        if (snapshot.call.lifecycle.kind !== "live") return;
        sendUplinkAudio(sessionRef, snapshot.call.lifecycle.epoch, utteranceId, bytes);
      },
      onUtteranceEnd: (utteranceId) => {
        if (!isCurrentSession() || sessionRef === null) return;
        const next = transitionProjectHubCallState(snapshot.call, {
          type: "capture.utterance_ended",
          utteranceId,
        });
        updateSnapshot({ call: next.state });
        if (snapshot.call.lifecycle.kind === "live") {
          sendControlFrame(sessionRef, {
            kind: "utterance.end",
            callId: snapshot.call.lifecycle.callId,
            epoch: snapshot.call.lifecycle.epoch,
            utteranceId,
          } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
        }
      },
      onBargeInConfirmed: (generation, playedMs) => {
        if (!isCurrentSession() || sessionRef === null) return;
        const next = transitionProjectHubCallState(snapshot.call, {
          type: "playback.cancel",
          generation,
          playedMs,
        });
        updateSnapshot({ call: next.state });
        if (next.state.lifecycle.kind === "live") {
          sendControlFrame(sessionRef, {
            kind: "cancel",
            callId: next.state.lifecycle.callId,
            epoch: next.state.lifecycle.epoch,
            generation,
            playedMs,
          } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
        }
      },
      onSuspend: (reason: ProjectHubVoiceSuspendReason) => {
        if (!isCurrentSession() || sessionRef === null) return;
        const next = transitionProjectHubCallState(snapshot.call, { type: "suspend", reason });
        updateSnapshot({ call: next.state });
        if (next.state.lifecycle.kind === "suspended") {
          sendControlFrame(sessionRef, {
            kind: "suspend",
            callId: next.state.lifecycle.callId,
            epoch: next.state.lifecycle.epoch,
            reason,
          } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
        }
      },
      onError: (err: HubCallCaptureError) => {
        if (!isCurrentSession()) return;
        void endCoordinatorCall("protocol_error", { code: err.code, message: err.message });
      },
    },
  });

  const socket: CoordinatorCallSocketLike = mergedDeps.createWebSocket
    ? mergedDeps.createWebSocket(mediaUrl)
    : wrapBrowserWebSocket(new WebSocket(mediaUrl));
  socket.binaryType = "arraybuffer";

  const session: ActiveMediaSession = {
    sessionToken,
    deviceId,
    socket,
    playout,
    capture,
    controlSeq: 0,
    audioSeq: 0,
    heartbeatTimer: null,
  };
  sessionRef = session;
  activeSession = session;

  socket.onopen = () => {
    if (!isCurrentSession()) return;
    sendControlFrame(session, {
      kind: "auth",
      grantToken: opened.grantToken,
      callId: opened.callId,
      epoch: opened.epoch,
      deviceId,
    } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
  };

  socket.onmessage = (event) => {
    if (!isCurrentSession()) return;
    if (typeof event.data === "string") {
      let frame: ProjectHubVoiceServerControlFrame;
      try {
        frame = decodeServerFrame(event.data);
      } catch {
        return;
      }
      switch (frame.kind) {
        case "ready": {
          const next = transitionProjectHubCallState(snapshot.call, {
            type: "ready",
            callId: frame.callId,
            epoch: frame.epoch,
            capabilities: frame.capabilities,
            roster: frame.roster,
            seq: frame.seq,
          });
          updateSnapshot({ call: next.state });
          if (session.heartbeatTimer === null) {
            session.heartbeatTimer = setInterval(() => {
              if (!isCurrentSession()) return;
              if (
                snapshot.call.lifecycle.kind === "live" ||
                snapshot.call.lifecycle.kind === "suspended"
              ) {
                sendControlFrame(session, {
                  kind: "heartbeat",
                  callId: snapshot.call.lifecycle.callId,
                  epoch: snapshot.call.lifecycle.epoch,
                } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
              }
            }, frame.heartbeatIntervalMs);
          }
          void capture.start(next.state.localMuted).catch((err: unknown) => {
            if (!isCurrentSession()) return;
            const code = isHubCallCaptureError(err) ? err.code : "mic_unavailable";
            const message =
              err instanceof Error ? err.message : "Could not start microphone capture.";
            void endCoordinatorCall("protocol_error", { code, message });
          });
          return;
        }
        case "heartbeat.ack":
          return;
        case "repeat_requested":
          return;
        case "error": {
          const endReason: ProjectHubCallEndReason =
            frame.code === "access_revoked"
              ? "access_revoked"
              : frame.code === "epoch_superseded"
                ? "epoch_superseded"
                : frame.code === "suspended_expired"
                  ? "suspended_expired"
                  : "protocol_error";
          if (frame.fatal) {
            void endCoordinatorCall(endReason, { code: frame.code, message: frame.message });
          } else {
            updateSnapshot({ error: { code: frame.code, message: frame.message } });
          }
          return;
        }
        case "event": {
          const next = transitionProjectHubCallState(snapshot.call, {
            type: "server_event",
            event: frame.event,
          });
          let nextCaptions = snapshot.captions;
          let hasRepeatableClause = snapshot.hasRepeatableClause;
          if (frame.event.type === "heard") {
            nextCaptions = appendBoundedCaption(nextCaptions, {
              id: `heard:${frame.event.utteranceId}`,
              speaker: "user",
              speakerLabel: "",
              text: frame.event.text,
              final: frame.event.final,
            });
          } else if (frame.event.type === "turn.text") {
            hasRepeatableClause = true;
            nextCaptions = appendBoundedCaption(nextCaptions, {
              id: `turn:${frame.event.turnId}:${frame.event.seq}`,
              speaker: "hub",
              speakerLabel: target.hubName,
              text: frame.event.text,
              final: true,
            });
          }
          for (const effect of next.effects) {
            if (effect.type === "flush_output_buffer") {
              playout.flush(next.state.cancelledGeneration);
            }
          }
          if (frame.event.type === "suspended") {
            void capture.suspend(frame.event.reason);
          }
          updateSnapshot({
            call: next.state,
            captions: nextCaptions,
            hasRepeatableClause,
          });
          return;
        }
      }
    }

    if (event.data instanceof ArrayBuffer || event.data instanceof Uint8Array) {
      const bytes = event.data instanceof Uint8Array ? event.data : new Uint8Array(event.data);
      const decoded = decodeProjectHubVoiceBinaryFrame(bytes, "downlink_mp3");
      if (!decoded.ok) return;
      const accepted = acceptProjectHubCallDownlinkChunk(snapshot.call, {
        epoch: decoded.frame.epoch,
        generation: decoded.frame.streamId,
        seq: decoded.frame.seq,
      });
      if (!accepted.accepted) return;
      updateSnapshot({ call: accepted.state });
      const turnId =
        accepted.state.playback.kind === "playing" &&
        accepted.state.playback.generation === decoded.frame.streamId
          ? accepted.state.playback.turnId
          : `turn-${decoded.frame.streamId}`;
      void playout.enqueue({
        turnId,
        generation: decoded.frame.streamId,
        seq: decoded.frame.seq,
        audio: decoded.frame.payload,
      });
    }
  };

  socket.onerror = () => {
    if (!isCurrentSession()) return;
    updateSnapshot({
      error: { code: "network", message: m(msg("Voice media connection interrupted.")) },
    });
  };

  socket.onclose = () => {
    if (!isCurrentSession()) return;
    if (snapshot.call.lifecycle.kind !== "ended" && snapshot.call.lifecycle.kind !== "idle") {
      void endCoordinatorCall("disconnected");
    }
  };
}

export function toggleCoordinatorCallMute(): void {
  if (!isCoordinatorCallActive(snapshot.call)) return;
  const nextMuted = !snapshot.call.localMuted;
  const next = transitionProjectHubCallState(snapshot.call, {
    type: "capture.mute",
    muted: nextMuted,
  });
  updateSnapshot({ call: next.state });
  if (activeSession !== null) {
    activeSession.capture.setMuted(nextMuted);
    if (next.state.lifecycle.kind === "live" || next.state.lifecycle.kind === "suspended") {
      sendControlFrame(activeSession, {
        kind: "mute",
        callId: next.state.lifecycle.callId,
        epoch: next.state.lifecycle.epoch,
        muted: nextMuted,
      } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
    }
  }
}

/** Stops spoken audio immediately; never cancels any Coordinator or Board task. */
export function interruptCoordinatorCallSpeaking(): void {
  if (snapshot.call.lifecycle.kind !== "live" || snapshot.call.playback.kind !== "playing") {
    return;
  }
  const generation = snapshot.call.playback.generation;
  const playedMs = activeSession?.playout.flush(generation) ?? 0;
  const next = transitionProjectHubCallState(snapshot.call, {
    type: "playback.cancel",
    generation,
    playedMs,
  });
  updateSnapshot({ call: next.state });
  if (activeSession !== null) {
    sendControlFrame(activeSession, {
      kind: "cancel",
      callId: snapshot.call.lifecycle.callId,
      epoch: snapshot.call.lifecycle.epoch,
      generation,
      playedMs,
    } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
  }
}

export function repeatCoordinatorCallLastClause(): void {
  if (snapshot.call.lifecycle.kind !== "live" || activeSession === null) return;
  sendControlFrame(activeSession, {
    kind: "repeat",
    callId: snapshot.call.lifecycle.callId,
    epoch: snapshot.call.lifecycle.epoch,
  } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
}

export async function resumeCoordinatorCall(): Promise<void> {
  if (snapshot.call.lifecycle.kind !== "suspended" || activeSession === null) return;
  await activeSession.capture.resume();
  const next = transitionProjectHubCallState(snapshot.call, { type: "resume" });
  updateSnapshot({ call: next.state, error: null });
  sendControlFrame(activeSession, {
    kind: "resume",
    callId: snapshot.call.lifecycle.callId,
    epoch: snapshot.call.lifecycle.epoch,
  } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
}

export async function resetCoordinatorCallStoreForTests(): Promise<void> {
  testAdapters = null;
  await teardownActiveSession(false);
  snapshot = INITIAL_SNAPSHOT;
  notify();
}
