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
  classifyVoiceConfirmError,
  extractLiveActionScope,
  INITIAL_PROJECT_HUB_CALL_ACTION_STATE,
  transitionProjectHubCallActionState,
  type ProjectHubCallActionEffect,
  type ProjectHubCallActionState,
} from "@t3tools/client-runtime/project-hub-call-actions";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PROJECT_HUB_VOICE_MAX_UNSENT_INPUT_BYTES,
  ProjectHubVoiceServerControlFrame,
  type ProjectHubVoiceClientControlFrame,
  type ProjectHubVoiceConfirmInput,
  type ProjectHubVoiceConfirmOutput,
  type ProjectHubVoiceHubRef,
  type ProjectHubVoiceOpenInput,
  type ProjectHubVoiceOpenOutput,
  type ProjectHubVoiceSpeechConfig,
  type ProjectHubVoiceSuspendReason,
  type ProjectHubVoiceVisibilityState,
} from "@t3tools/contracts/projectHub";
import type { CloudSpeechKeys } from "@t3tools/contracts/speech";
import * as Schema from "effect/Schema";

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

export interface StandupMember {
  readonly hubRef: ProjectHubVoiceHubRef;
  readonly hubName: string;
  readonly goal: string;
}
export interface CoordinatorCallTarget {
  readonly members?: readonly StandupMember[];
  readonly excluded?: readonly ProjectHubVoiceHubRef["projectId"][];
  readonly pinned?: ProjectHubVoiceHubRef["projectId"] | undefined;
  readonly addressed?: ProjectHubVoiceHubRef["projectId"] | undefined;
  readonly hubRef: ProjectHubVoiceHubRef;
  readonly hubName: string;
  readonly environmentLabel: string;
}

export interface CoordinatorCallCaption {
  readonly id: string;
  readonly speaker: "user" | "hub";
  readonly projectId?: ProjectHubVoiceHubRef["projectId"];
  readonly speakerLabel: string;
  readonly text: string;
  readonly final: boolean;
}

export interface CoordinatorCallError {
  readonly code: string;
  readonly message?: string | undefined;
}

export interface CoordinatorCallSpeechReadiness {
  readonly localSttReady: boolean;
  readonly localTtsInstalledModels: ReadonlyArray<string>;
  readonly voices?: ReadonlyMap<string, readonly string[]>;
  readonly localTtsDefaultModel: string;
  readonly cloudKeys: CloudSpeechKeys | null;
}

export interface CoordinatorCallSnapshot {
  readonly consentRequest: CoordinatorCallTarget | null;
  readonly target: CoordinatorCallTarget | null;
  readonly call: ProjectHubCallState;
  readonly action: ProjectHubCallActionState;
  readonly captions: ReadonlyArray<CoordinatorCallCaption>;
  readonly error: CoordinatorCallError | null;
  readonly hasRepeatableClause: boolean;
  readonly expandedOverride: boolean;
}

export interface CoordinatorCallSocketLike {
  binaryType: BinaryType;
  readonly readyState: number;
  readonly bufferedAmount?: number | undefined;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  send: (data: string | Uint8Array<ArrayBuffer>) => void;
  close: (code?: number, reason?: string) => void;
}

export interface CoordinatorCallRuntimeDeps {
  readonly consentGrant?: (envId: string) => { readonly consentOpenAIRealtimeAndCascade?: boolean };
  readonly voiceOpen: (
    environmentId: EnvironmentId,
    input: ProjectHubVoiceOpenInput,
  ) => Promise<ProjectHubVoiceOpenOutput>;
  readonly voiceConfirm?:
    | ((
        environmentId: EnvironmentId,
        input: ProjectHubVoiceConfirmInput,
      ) => Promise<ProjectHubVoiceConfirmOutput>)
    | undefined;
  readonly probeSpeechReadiness?:
    | ((environmentId: EnvironmentId) => Promise<CoordinatorCallSpeechReadiness>)
    | undefined;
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
  readonly attemptId: number;
  readonly sessionToken: symbol;
  readonly deviceId: string;
  readonly socket: CoordinatorCallSocketLike;
  readonly playout: HubCallPlayout;
  readonly capture: HubCallCapture;
  readonly segmentedGenerations: Set<number>;
  readonly cleanupVisibilityListeners: () => void;
  actionsSupported: boolean;
  abortedUtteranceId: number | null;
  controlSeq: number;
  audioSeq: number;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
}

function getCurrentDocumentVisibility(): ProjectHubVoiceVisibilityState {
  if (typeof document === "undefined") return "background";
  return document.visibilityState === "visible" && document.hidden !== true
    ? "foreground"
    : "background";
}

const INITIAL_SNAPSHOT: CoordinatorCallSnapshot = {
  consentRequest: null,
  target: null,
  call: INITIAL_PROJECT_HUB_CALL_STATE,
  action: INITIAL_PROJECT_HUB_CALL_ACTION_STATE,
  captions: [],
  error: null,
  hasRepeatableClause: false,
  expandedOverride: false,
};

let snapshot: CoordinatorCallSnapshot = INITIAL_SNAPSHOT;
let activeSession: ActiveMediaSession | null = null;
let actionExpiryTimer: ReturnType<typeof setTimeout> | null = null;
let nextAttemptId = 0;
let currentAttemptId = 0;
let testAdapters: Partial<CoordinatorCallRuntimeDeps> | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function clearActionExpiryTimer() {
  if (actionExpiryTimer !== null) {
    clearTimeout(actionExpiryTimer);
    actionExpiryTimer = null;
  }
}

function syncActionExpiryTimer(nextAction: ProjectHubCallActionState) {
  clearActionExpiryTimer();
  const shouldSchedule =
    nextAction.kind === "staged" || (nextAction.kind === "dismissed" && nextAction.canUndo);
  if (!shouldSchedule) return;
  const expiresAtMs = Date.parse(nextAction.proposal.expiresAt);
  if (!Number.isFinite(expiresAtMs)) return;
  const delayMs = Math.max(0, expiresAtMs - Date.now());
  actionExpiryTimer = setTimeout(() => {
    actionExpiryTimer = null;
    const ticked = transitionProjectHubCallActionState(snapshot.action, {
      type: "tick_expiry",
      nowMs: Date.now(),
    });
    if (ticked.state !== snapshot.action) {
      updateSnapshot({ action: ticked.state });
    }
  }, delayMs);
}

function dispatchActionEffects(
  session: ActiveMediaSession | null,
  effects: ReadonlyArray<ProjectHubCallActionEffect>,
) {
  if (session === null || !session.actionsSupported || effects.length === 0) return;
  for (const effect of effects) {
    if (effect.type === "send_dismiss") {
      sendControlFrame(session, {
        kind: "action.dismiss",
        callId: effect.callId,
        epoch: effect.epoch,
        proposalId: effect.proposalId,
      } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
    } else if (effect.type === "send_restore") {
      sendControlFrame(session, {
        kind: "action.restore",
        callId: effect.callId,
        epoch: effect.epoch,
        proposalId: effect.proposalId,
      } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
    }
  }
}

function updateSnapshot(patch: Partial<CoordinatorCallSnapshot>) {
  snapshot = { ...snapshot, ...patch };
  if (patch.action !== undefined) {
    syncActionExpiryTimer(snapshot.action);
  }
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

export function getCoordinatorCallTestAdapters(): Partial<CoordinatorCallRuntimeDeps> | null {
  return testAdapters;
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
    !target.members &&
    !snapshot.target?.members &&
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
): boolean {
  if (session.socket.readyState !== WS_OPEN || pcm16.byteLength === 0) return false;
  if (
    (session.socket.bufferedAmount ?? 0) + pcm16.byteLength >
    PROJECT_HUB_VOICE_MAX_UNSENT_INPUT_BYTES
  ) {
    return false;
  }
  session.audioSeq += 1;
  const encoded = encodeProjectHubVoiceBinaryFrame({
    direction: "uplink_pcm16",
    epoch,
    streamId: utteranceId,
    seq: session.audioSeq,
    payload: pcm16,
  });
  session.socket.send(new Uint8Array(encoded));
  return true;
}

function detachActiveSessionSync(sendEnd: boolean): ActiveMediaSession | null {
  const session = activeSession;
  activeSession = null;
  if (session === null) return null;
  if (session.heartbeatTimer !== null) {
    clearInterval(session.heartbeatTimer);
    session.heartbeatTimer = null;
  }
  session.cleanupVisibilityListeners();
  if (
    sendEnd &&
    session.socket.readyState === WS_OPEN &&
    (snapshot.call.lifecycle.kind === "connecting" ||
      snapshot.call.lifecycle.kind === "live" ||
      snapshot.call.lifecycle.kind === "suspended") &&
    !snapshot.call.lifecycle.callId.startsWith("pending-")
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
  return session;
}

async function disposeDetachedSession(session: ActiveMediaSession | null): Promise<void> {
  if (session === null) return;
  await session.capture.dispose().catch(() => {});
  await session.playout.close().catch(() => {});
}

async function teardownActiveSession(sendEnd: boolean): Promise<void> {
  const session = detachActiveSessionSync(sendEnd);
  await disposeDetachedSession(session);
}

export async function endCoordinatorCall(
  reason: ProjectHubCallEndReason = "user_ended",
  error: CoordinatorCallError | null = null,
): Promise<void> {
  // Synchronously supersede any in-flight start attempt before awaiting media teardown.
  nextAttemptId += 1;
  const endAttemptId = nextAttemptId;
  currentAttemptId = endAttemptId;
  await teardownActiveSession(reason === "user_ended");
  if (currentAttemptId !== endAttemptId) return;
  const transition = transitionProjectHubCallState(snapshot.call, { type: "end", reason });
  clearActionExpiryTimer();
  // Captions and pending action proposals are strictly in-memory and cleared when a call ends.
  snapshot = {
    consentRequest: null,
    target: error ? snapshot.target : null,
    call: error ? transition.state : INITIAL_PROJECT_HUB_CALL_STATE,
    action: INITIAL_PROJECT_HUB_CALL_ACTION_STATE,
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

  // Synchronously claim attempt ownership and enter connecting BEFORE any await so concurrent starts cannot leak.
  nextAttemptId += 1;
  const attemptId = nextAttemptId;
  currentAttemptId = attemptId;
  const isCurrentAttempt = () => currentAttemptId === attemptId;

  const priorSession = detachActiveSessionSync(true);
  const deviceId = `web-${randomUUID()}`;
  const sessionToken = Symbol("coordinator-call");
  const pendingConnect = transitionProjectHubCallState(INITIAL_PROJECT_HUB_CALL_STATE, {
    type: "connect",
    callId: `pending-${attemptId}`,
    epoch: 1,
    roster: target.members?.map((m) => m.hubRef) ?? [target.hubRef],
    startMuted: false,
  });

  updateSnapshot({
    consentRequest: null,
    target,
    call: pendingConnect.state,
    action: INITIAL_PROJECT_HUB_CALL_ACTION_STATE,
    captions: [],
    error: null,
    hasRepeatableClause: false,
    expandedOverride: false,
  });

  await disposeDetachedSession(priorSession);
  if (!isCurrentAttempt()) return;

  let opened: ProjectHubVoiceOpenOutput;
  try {
    opened = await mergedDeps.voiceOpen(target.hubRef.environmentId, {
      deviceId,
      roster: target.members?.map((m) => m.hubRef) ?? [target.hubRef],
      supportsVoiceAutoRun: true,
      speech: { ...speech, ...mergedDeps.consentGrant?.(target.hubRef.environmentId) },
    });
  } catch (err) {
    if (!isCurrentAttempt()) return;
    await endCoordinatorCall("protocol_error", {
      code: "voice_open_failed",
      ...(err instanceof Error && err.message ? { message: err.message } : {}),
    });
    return;
  }
  if (!isCurrentAttempt()) return;

  let mediaUrl: string;
  try {
    if (mergedDeps.getMediaUrl) {
      mediaUrl = await mergedDeps.getMediaUrl(target.hubRef.environmentId);
    } else {
      const prepared = readPreparedConnection(target.hubRef.environmentId);
      if (prepared === null) {
        throw new Error("environment_not_ready");
      }
      mediaUrl = await runEnvironmentSpeech(getProjectHubVoiceMediaUrl(prepared));
    }
  } catch (err) {
    if (!isCurrentAttempt()) return;
    const isNotReady = err instanceof Error && err.message === "environment_not_ready";
    await endCoordinatorCall("disconnected", {
      code: isNotReady ? "environment_not_ready" : "media_url_failed",
      ...(!isNotReady && err instanceof Error && err.message ? { message: err.message } : {}),
    });
    return;
  }
  if (!isCurrentAttempt()) return;

  const connectTransition = transitionProjectHubCallState(INITIAL_PROJECT_HUB_CALL_STATE, {
    type: "connect",
    callId: opened.callId,
    epoch: opened.epoch,
    roster: opened.roster,
    fallbackReason: opened.capabilities.fallbackReason,
    startMuted: snapshot.call.localMuted,
  });
  updateSnapshot({ call: connectTransition.state });

  let sessionRef: ActiveMediaSession | null = null;
  const isCurrentSession = () => isCurrentAttempt() && activeSession?.sessionToken === sessionToken;

  const playoutFactory = mergedDeps.createPlayout ?? createHubCallPlayout;
  const captureFactory = mergedDeps.createCapture ?? createHubCallCapture;

  const playout = playoutFactory({
    onPlayoutStateChange: (playing) => {
      if (!isCurrentSession() || sessionRef === null) return;
      sessionRef.capture.setPlayoutActive(playing);
    },
    onPlayoutDrained: (turnId, generation, clauseSeq, meta) => {
      if (!isCurrentSession() || sessionRef === null) return;
      if (snapshot.call.lifecycle.kind !== "live") return;
      if (!meta?.decodeFailed && !snapshot.hasRepeatableClause) {
        updateSnapshot({ hasRepeatableClause: true });
      }
      sendControlFrame(sessionRef, {
        kind: "playout.drained",
        callId: snapshot.call.lifecycle.callId,
        epoch: snapshot.call.lifecycle.epoch,
        turnId,
        generation,
        ...(clauseSeq === undefined ? {} : { clauseSeq }),
        ...(meta?.decodeFailed ? { decodeFailed: true } : {}),
      } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
    },
  });

  const capture = captureFactory({
    playout,
    callbacks: {
      onUtteranceStart: (utteranceId) => {
        if (!isCurrentSession() || sessionRef === null) return;
        if (sessionRef.abortedUtteranceId === utteranceId) {
          sessionRef.abortedUtteranceId = null;
        }
        const next = transitionProjectHubCallState(snapshot.call, {
          type: "capture.utterance_started",
          utteranceId,
        });
        const clearRetryPrompt =
          snapshot.error?.code === "repeat_requested" ||
          snapshot.error?.code === "repeat_requested_decode";
        updateSnapshot({
          call: next.state,
          ...(clearRetryPrompt ? { error: null } : {}),
        });
      },
      onPcm16Frame: (utteranceId, bytes) => {
        if (!isCurrentSession() || sessionRef === null) return;
        if (!canProjectHubCallTransmitAudio(snapshot.call)) return;
        if (snapshot.call.lifecycle.kind !== "live") return;
        if (sessionRef.abortedUtteranceId === utteranceId) return;
        const sent = sendUplinkAudio(sessionRef, snapshot.call.lifecycle.epoch, utteranceId, bytes);
        if (!sent && sessionRef.socket.readyState === WS_OPEN && bytes.byteLength > 0) {
          sessionRef.abortedUtteranceId = utteranceId;
          sessionRef.capture.flushUtterance?.();
          sendControlFrame(sessionRef, {
            kind: "utterance.end",
            callId: snapshot.call.lifecycle.callId,
            epoch: snapshot.call.lifecycle.epoch,
            utteranceId,
            aborted: true,
          } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
          const next = transitionProjectHubCallState(snapshot.call, {
            type: "capture.utterance_ended",
            utteranceId,
          });
          updateSnapshot({
            call: next.state,
            error: { code: "repeat_requested" },
          });
        }
      },
      onUtteranceEnd: (utteranceId) => {
        if (!isCurrentSession() || sessionRef === null) return;
        if (sessionRef.abortedUtteranceId === utteranceId) {
          sessionRef.abortedUtteranceId = null;
          return;
        }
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
      onBargeInConfirmed: (generation, playedMs, clauseSeq) => {
        if (!isCurrentSession() || sessionRef === null) return;
        const next = transitionProjectHubCallState(snapshot.call, {
          type: "playback.cancel",
          generation,
          playedMs,
        });
        updateSnapshot({
          call: next.state,
          ...(playedMs > 0 ? { hasRepeatableClause: true } : {}),
        });
        if (next.state.lifecycle.kind === "live") {
          sendControlFrame(sessionRef, {
            kind: "cancel",
            callId: next.state.lifecycle.callId,
            epoch: next.state.lifecycle.epoch,
            generation,
            playedMs,
            ...(clauseSeq === undefined ? {} : { clauseSeq }),
          } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
        }
      },
      onSuspend: (reason: ProjectHubVoiceSuspendReason) => {
        if (!isCurrentSession() || sessionRef === null) return;
        const next = transitionProjectHubCallState(snapshot.call, { type: "suspend", reason });
        const nextAction = transitionProjectHubCallActionState(snapshot.action, {
          type: "scope_sync",
          lifecycle: next.state.lifecycle,
        });
        updateSnapshot({ call: next.state, action: nextAction.state });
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
        void endCoordinatorCall("protocol_error", { code: err.code });
      },
    },
  });

  const socket: CoordinatorCallSocketLike = mergedDeps.createWebSocket
    ? mergedDeps.createWebSocket(mediaUrl)
    : (new WebSocket(mediaUrl) as unknown as CoordinatorCallSocketLike);
  socket.binaryType = "arraybuffer";

  const handleVisibilitySignal = (forcedState?: ProjectHubVoiceVisibilityState) => {
    if (!isCurrentSession() || sessionRef === null) return;
    const visibility = forcedState ?? getCurrentDocumentVisibility();
    const nextAction = transitionProjectHubCallActionState(snapshot.action, {
      type: "visibility_changed",
      locked: visibility !== "foreground",
    });
    if (nextAction.state !== snapshot.action) {
      updateSnapshot({ action: nextAction.state });
    }
    if (snapshot.call.lifecycle.kind === "live" && sessionRef.actionsSupported) {
      sendControlFrame(sessionRef, {
        kind: "visibility",
        callId: snapshot.call.lifecycle.callId,
        epoch: snapshot.call.lifecycle.epoch,
        state: visibility,
      } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
    }
  };

  const onVisibilityChange = () => handleVisibilitySignal();
  const onPageHide = () => handleVisibilitySignal("background");
  const onPageShow = () => handleVisibilitySignal();

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
  }

  const cleanupVisibilityListeners = () => {
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
    }
  };

  const session: ActiveMediaSession = {
    attemptId,
    sessionToken,
    deviceId,
    socket,
    playout,
    capture,
    segmentedGenerations: new Set(),
    cleanupVisibilityListeners,
    actionsSupported: false,
    abortedUtteranceId: null,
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
          session.actionsSupported = frame.actionsSupported === true;
          const next = transitionProjectHubCallState(snapshot.call, {
            type: "ready",
            callId: frame.callId,
            epoch: frame.epoch,
            capabilities: frame.capabilities,
            roster: frame.roster,
            seq: frame.seq,
            actionsSupported: session.actionsSupported,
          });
          const nextAction = transitionProjectHubCallActionState(snapshot.action, {
            type: "scope_sync",
            lifecycle: next.state.lifecycle,
          });
          updateSnapshot({ call: next.state, action: nextAction.state });
          // Only send B4 visibility control frames when the server explicitly negotiated actionsSupported.
          if (session.actionsSupported) {
            sendControlFrame(session, {
              kind: "visibility",
              callId: frame.callId,
              epoch: frame.epoch,
              state: getCurrentDocumentVisibility(),
            } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
          }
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
          void capture
            .start(next.state.localMuted)
            .then(() => {
              if (!isCurrentSession()) {
                void capture.dispose().catch(() => {});
              }
            })
            .catch((err: unknown) => {
              if (!isCurrentSession()) {
                void capture.dispose().catch(() => {});
                return;
              }
              const code = isHubCallCaptureError(err) ? err.code : "mic_unavailable";
              void endCoordinatorCall("protocol_error", { code });
            });
          return;
        }
        case "heartbeat.ack":
          return;
        case "repeat_requested": {
          session.abortedUtteranceId = frame.utteranceId;
          session.capture.flushUtterance?.();
          const next = transitionProjectHubCallState(snapshot.call, {
            type: "capture.utterance_ended",
            utteranceId: frame.utteranceId,
          });
          updateSnapshot({
            call: next.state,
            error: {
              code:
                frame.reason === "decode_error" ? "repeat_requested_decode" : "repeat_requested",
            },
          });
          return;
        }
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
          let nextAction = transitionProjectHubCallActionState(snapshot.action, {
            type: "scope_sync",
            lifecycle: next.state.lifecycle,
          }).state;
          if (frame.event.type === "action.proposed" || frame.event.type === "action.cleared") {
            nextAction = transitionProjectHubCallActionState(nextAction, {
              type: "server_event",
              scope: extractLiveActionScope(next.state.lifecycle),
              event: frame.event,
              locked: getCurrentDocumentVisibility() !== "foreground",
            }).state;
          }
          let nextCaptions = snapshot.captions;
          if (frame.event.type === "heard") {
            nextCaptions = appendBoundedCaption(nextCaptions, {
              id: `heard:${frame.event.utteranceId}`,
              speaker: "user",
              speakerLabel: "",
              text: frame.event.text,
              final: frame.event.final,
            });
          } else if (
            frame.event.type === "turn.text" &&
            next.state.playback.kind === "playing" &&
            next.state.playback.generation === frame.event.generation
          ) {
            const projectId = next.state.playback.speaker.projectId;
            if (frame.event.clauseSeq !== undefined) {
              session.segmentedGenerations.add(frame.event.generation);
            }
            nextCaptions = appendBoundedCaption(nextCaptions, {
              id: `turn:${frame.event.turnId}:${frame.event.seq}`,
              speaker: "hub",
              projectId,
              speakerLabel:
                target.members?.find((m) => m.hubRef.projectId === projectId)?.hubName ??
                target.hubName,
              text: frame.event.text,
              final: true,
            });
          } else if (frame.event.type === "turn.audio_end") {
            void playout.commitClause?.({
              turnId: frame.event.turnId,
              generation: frame.event.generation,
              clauseSeq: frame.event.clauseSeq,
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
            action: nextAction,
            captions: nextCaptions,
            ...(frame.event.type === "resumed" ? { error: null } : {}),
          });
          if (frame.event.type === "resumed") {
            if (frame.event.actionsSupported !== undefined) {
              session.actionsSupported = frame.event.actionsSupported === true;
            }
            if (next.state.lifecycle.kind === "live" && session.actionsSupported) {
              sendControlFrame(session, {
                kind: "visibility",
                callId: next.state.lifecycle.callId,
                epoch: next.state.lifecycle.epoch,
                state: getCurrentDocumentVisibility(),
              } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
            }
          }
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
      const chunk = {
        turnId,
        generation: decoded.frame.streamId,
        seq: decoded.frame.seq,
        audio: decoded.frame.payload,
      };
      if (session.segmentedGenerations.has(decoded.frame.streamId) && playout.appendChunk) {
        playout.appendChunk(chunk);
      } else {
        void playout.enqueue(chunk);
      }
    }
  };

  socket.onerror = () => {
    if (!isCurrentSession()) return;
    updateSnapshot({
      error: { code: "network" },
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
  const { playedMs, clauseSeq } = activeSession?.playout.flush(generation) ?? {
    playedMs: 0,
    clauseSeq: undefined,
  };
  const next = transitionProjectHubCallState(snapshot.call, {
    type: "playback.cancel",
    generation,
    playedMs,
  });
  updateSnapshot({
    call: next.state,
    ...(playedMs > 0 ? { hasRepeatableClause: true } : {}),
  });
  if (activeSession !== null) {
    sendControlFrame(activeSession, {
      kind: "cancel",
      callId: snapshot.call.lifecycle.callId,
      epoch: snapshot.call.lifecycle.epoch,
      generation,
      playedMs,
      ...(clauseSeq === undefined ? {} : { clauseSeq }),
    } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
  }
}

export function standupCommand(
  command: Extract<ProjectHubVoiceClientControlFrame, { kind: "standup" }>["command"],
) {
  const {
    target,
    call: { lifecycle },
  } = snapshot;
  if (!target?.members || lifecycle.kind !== "live" || !activeSession) return;
  sendControlFrame(activeSession, {
    kind: "standup",
    callId: lifecycle.callId,
    epoch: lifecycle.epoch,
    command,
  } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
  if ("projectId" in command) {
    const id = command.projectId;
    const excluded = new Set(target.excluded);
    if (command.type === "mute") excluded.add(id);
    if (command.type === "unmute") excluded.delete(id);
    updateSnapshot({
      target: {
        ...target,
        excluded: [...excluded],
        pinned: command.type === "pin" ? id : command.type === "unpin" ? undefined : target.pinned,
        addressed:
          command.type === "talk"
            ? id
            : command.type === "mute" && target.addressed === id
              ? undefined
              : target.addressed,
      },
    });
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
  const session = activeSession;
  const token = session.sessionToken;
  const resumeAttemptId = currentAttemptId;
  const { callId, epoch } = snapshot.call.lifecycle;
  let resumed: boolean;
  try {
    resumed = await session.capture.resume();
  } catch (err) {
    if (currentAttemptId !== resumeAttemptId || activeSession?.sessionToken !== token) return;
    const code = isHubCallCaptureError(err) ? err.code : "mic_unavailable";
    updateSnapshot({ error: { code } });
    return;
  }
  if (
    !resumed ||
    currentAttemptId !== resumeAttemptId ||
    activeSession?.sessionToken !== token ||
    snapshot.call.lifecycle.kind !== "suspended"
  ) {
    return;
  }
  // Keep call suspended locally until the server's `resumed` event confirms uplink can resume.
  updateSnapshot({ error: null });
  sendControlFrame(session, {
    kind: "resume",
    callId,
    epoch,
  } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
}

export async function confirmCoordinatorCallAction(input: {
  readonly proposalId: string;
  readonly voiceConfirm: (
    environmentId: EnvironmentId,
    payload: ProjectHubVoiceConfirmInput,
  ) => Promise<ProjectHubVoiceConfirmOutput>;
}): Promise<void> {
  const session = activeSession;
  if (session === null || snapshot.call.lifecycle.kind !== "live") return;
  const token = session.sessionToken;
  const confirmAttemptId = currentAttemptId;
  const transition = transitionProjectHubCallActionState(snapshot.action, {
    type: "confirm_requested",
    proposalId: input.proposalId,
    deviceId: session.deviceId,
    nowMs: Date.now(),
  });
  if (transition.state !== snapshot.action) {
    updateSnapshot({ action: transition.state });
  }
  if (!transition.accepted || transition.confirmInput === undefined) return;

  const confirmFn = testAdapters?.voiceConfirm ?? input.voiceConfirm;
  try {
    const receipt = await confirmFn(
      transition.confirmInput.target.environmentId,
      transition.confirmInput,
    );
    if (currentAttemptId !== confirmAttemptId || activeSession?.sessionToken !== token) return;
    const settled = transitionProjectHubCallActionState(snapshot.action, {
      type: "confirm_succeeded",
      proposalId: input.proposalId,
      receipt,
    });
    if (settled.state !== snapshot.action) {
      updateSnapshot({ action: settled.state });
    }
  } catch (err) {
    if (currentAttemptId !== confirmAttemptId || activeSession?.sessionToken !== token) return;
    const errRecord = err as {
      readonly _tag?: string;
      readonly code?: string;
      readonly message?: string;
      readonly isTransportDropped?: boolean;
    } | null;
    const failure = classifyVoiceConfirmError({
      tag: typeof errRecord?._tag === "string" ? errRecord._tag : undefined,
      code: typeof errRecord?.code === "string" ? errRecord.code : undefined,
      message:
        err instanceof Error
          ? err.message
          : typeof errRecord?.message === "string"
            ? errRecord.message
            : undefined,
      isTransportDropped: errRecord?.isTransportDropped === true,
    });
    const settled = transitionProjectHubCallActionState(snapshot.action, {
      type: "confirm_failed",
      proposalId: input.proposalId,
      failure,
    });
    if (settled.state !== snapshot.action) {
      updateSnapshot({ action: settled.state });
    }
  }
}

export function dismissCoordinatorCallAction(proposalId: string): void {
  const transition = transitionProjectHubCallActionState(snapshot.action, {
    type: "dismiss",
    proposalId,
    nowMs: Date.now(),
  });
  if (transition.state !== snapshot.action) {
    updateSnapshot({ action: transition.state });
  }
  dispatchActionEffects(activeSession, transition.effects);
}

export function undoDismissCoordinatorCallAction(proposalId: string): void {
  const transition = transitionProjectHubCallActionState(snapshot.action, {
    type: "undo_dismiss",
    proposalId,
    nowMs: Date.now(),
  });
  if (transition.state !== snapshot.action) {
    updateSnapshot({ action: transition.state });
  }
  dispatchActionEffects(activeSession, transition.effects);
}

export async function resetCoordinatorCallStoreForTests(): Promise<void> {
  testAdapters = null;
  clearActionExpiryTimer();
  nextAttemptId += 1;
  currentAttemptId = nextAttemptId;
  await teardownActiveSession(false);
  snapshot = INITIAL_SNAPSHOT;
  notify();
}
