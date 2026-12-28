import {
  acceptProjectHubCallDownlinkChunk,
  canProjectHubCallTransmitAudio,
  decodeProjectHubVoiceBinaryFrame,
  encodeProjectHubVoiceBinaryFrame,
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
  PROJECT_HUB_VOICE_HEARTBEAT_MAX_MISSES,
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

import {
  HUB_VOICE_AUDIO,
  type HubVoiceNativeSubscription,
  type HubVoiceRouteInfo,
} from "../../../../modules/t3-hub-voice/src/T3HubVoice.types.ts";
import {
  transitionDuplexContinuity,
  type DuplexContinuity,
} from "../../../../modules/t3-hub-voice/src/duplexStateMachine.ts";
import type { HubVoiceController } from "../../../../modules/t3-hub-voice/src/T3HubVoiceModule.ts";

export const MAX_HUB_CALL_CAPTIONS = 100;
export const MAX_HUB_CALL_CAPTION_BYTES = 512;

export type HubCallAppStateStatus = "active" | "background" | "inactive" | "unknown" | "extension";

export interface HubCallTarget {
  readonly hubRef: ProjectHubVoiceHubRef;
  readonly hubName: string;
  readonly environmentLabel: string;
}

export interface HubCallCaption {
  readonly id: string;
  readonly speaker: "user" | "hub";
  readonly speakerLabel: string;
  readonly text: string;
  readonly final: boolean;
}

export interface HubCallError {
  readonly code: string;
  readonly message?: string | undefined;
}

export interface HubCallSpeechReadiness {
  readonly localSttReady: boolean;
  readonly localTtsInstalledModels: ReadonlyArray<string>;
  readonly localTtsDefaultModel: string;
  readonly cloudKeys: CloudSpeechKeys | null;
}

export const EMPTY_HUB_CALL_SPEECH_READINESS: HubCallSpeechReadiness = {
  localSttReady: false,
  localTtsInstalledModels: [],
  localTtsDefaultModel: "",
  cloudKeys: null,
};

export interface HubCallSnapshot {
  readonly target: HubCallTarget | null;
  readonly call: ProjectHubCallState;
  readonly action: ProjectHubCallActionState;
  readonly captions: ReadonlyArray<HubCallCaption>;
  readonly routeInfo: HubVoiceRouteInfo | null;
  readonly preferSpeaker: boolean;
  readonly error: HubCallError | null;
  readonly hasRepeatableClause: boolean;
  readonly socketDisconnected: boolean;
  readonly onCallScreen: boolean;
}

export type NativeCallEvent =
  | "armed"
  | "disarmed"
  | "muted"
  | "ended"
  | "suspended"
  | "capture"
  | "captureEnd"
  | "drained";

export interface HubCallSocketLike {
  readonly native?: {
    arm(): void;
    onState: ((state: NativeCallEvent, data: string) => void) | null;
  };
  binaryType: string;
  readonly readyState: number;
  readonly bufferedAmount?: number | undefined;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  send: (data: string | Uint8Array | ArrayBuffer) => void;
  close: (code?: number, reason?: string) => void;
}

export interface HubCallMicPermissionResult {
  readonly granted: boolean;
  readonly canAskAgain?: boolean | undefined;
}

export interface HubCallPlatformBindings {
  readonly createLockedMedia?: (
    url: string,
    hubName: string,
    isCurrent: () => boolean,
  ) => Promise<HubCallSocketLike | null>;
  readonly createVoiceController: () => HubVoiceController;
  readonly requestMicPermission: () => Promise<HubCallMicPermissionResult>;
  readonly getMediaUrl: (environmentId: EnvironmentId) => Promise<string>;
  readonly getAppState: () => HubCallAppStateStatus | string | null | undefined;
  readonly subscribeAppState: (listener: (state: string) => void) => { remove(): void };
  readonly generateId: () => string;
}

export interface HubCallRuntimeDeps {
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
    | ((environmentId: EnvironmentId) => Promise<HubCallSpeechReadiness>)
    | undefined;
  readonly getMediaUrl?: ((environmentId: EnvironmentId) => Promise<string>) | undefined;
  readonly createWebSocket?: ((url: string) => HubCallSocketLike) | undefined;
  readonly createVoiceController?: (() => HubVoiceController) | undefined;
  readonly requestMicPermission?: (() => Promise<HubCallMicPermissionResult>) | undefined;
  readonly getAppState?: (() => HubCallAppStateStatus | string | null | undefined) | undefined;
  readonly subscribeAppState?:
    | ((listener: (state: string) => void) => { remove(): void })
    | undefined;
  readonly now?: (() => number) | undefined;
  readonly generateId?: (() => string) | undefined;
}

const WS_OPEN = 1;
const textEncoder = new TextEncoder();
const decodeServerFrame = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProjectHubVoiceServerControlFrame),
);

let defaultPlatformBindings: HubCallPlatformBindings | null = null;

export function registerHubCallPlatformBindings(bindings: HubCallPlatformBindings): void {
  defaultPlatformBindings = bindings;
}

function truncateCaptionBytes(text: string, maxBytes = MAX_HUB_CALL_CAPTION_BYTES): string {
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

export function appendBoundedHubCallCaption(
  captions: ReadonlyArray<HubCallCaption>,
  next: HubCallCaption,
): ReadonlyArray<HubCallCaption> {
  const boundedText = truncateCaptionBytes(next.text);
  if (boundedText.length === 0) return captions;
  const entry: HubCallCaption = { ...next, text: boundedText };
  const existingIndex = captions.findIndex((item) => item.id === entry.id);
  const updated =
    existingIndex >= 0
      ? captions.map((item, idx) => (idx === existingIndex ? entry : item))
      : [...captions, entry];
  return updated.length > MAX_HUB_CALL_CAPTIONS
    ? updated.slice(updated.length - MAX_HUB_CALL_CAPTIONS)
    : updated;
}

function isFatalNativeVoiceError(code: string): boolean {
  return (
    code === "CAPTURE_READ_ERROR" ||
    code.startsWith("CAPTURE_") ||
    code.startsWith("SESSION_") ||
    code.startsWith("ENGINE_") ||
    code.startsWith("FATAL")
  );
}

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

interface PlayoutChunkItem {
  readonly seq: number;
  readonly payload: Uint8Array;
}

interface PlayoutClauseEntry {
  clauseSeq?: number | undefined;
  readonly chunks: Array<PlayoutChunkItem>;
  audioEnded: boolean;
  startedAtMs?: number | undefined;
  enqueuedAny: boolean;
  nativeDrainedWhileStreaming: boolean;
  lastNativePlayedMs?: number | undefined;
}

interface GenerationPlayoutState {
  readonly turnId: string;
  activeClause: PlayoutClauseEntry | null;
  readonly queuedClauses: Array<PlayoutClauseEntry>;
  receivingClause: PlayoutClauseEntry | null;
  readonly knownTextClauseSeqs: Array<number>;
  priorClausesPlayedMs: number;
}

interface ActiveMobileCallSession {
  readonly attemptId: number;
  readonly sessionToken: symbol;
  readonly deviceId: string;
  readonly target: HubCallTarget;
  readonly speech: ProjectHubVoiceSpeechConfig;
  readonly deps: HubCallRuntimeDeps;
  readonly socket: HubCallSocketLike;
  readonly controller: HubVoiceController;
  readonly nativeSubscriptions: Array<HubVoiceNativeSubscription>;
  readonly cleanupAppStateListener: () => void;
  readonly nativeUtteranceIds: Map<string, number>;
  readonly startedWireUtteranceIds: Set<number>;
  readonly generationMeta: Map<number, GenerationPlayoutState>;
  nextWireUtteranceId: number;
  actionsSupported: boolean;
  abortedUtteranceId: number | null;
  controlSeq: number;
  audioSeq: number;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  awaitingHeartbeatAck: boolean;
  missedHeartbeats: number;
  playoutEnqueueChain: Promise<void>;
  speakerRestartChain: Promise<void>;
  continuity: DuplexContinuity;
  captureArmed: boolean;
  nativeStartSeq: number;
  pendingResumeToken: symbol | null;
  awaitingResumedStart: boolean;
  awaitingMicPermission: boolean;
}

const INITIAL_SNAPSHOT: HubCallSnapshot = {
  target: null,
  call: INITIAL_PROJECT_HUB_CALL_STATE,
  action: INITIAL_PROJECT_HUB_CALL_ACTION_STATE,
  captions: [],
  routeInfo: null,
  preferSpeaker: true,
  error: null,
  hasRepeatableClause: false,
  socketDisconnected: false,
  onCallScreen: false,
};

let snapshot: HubCallSnapshot = INITIAL_SNAPSHOT;
let activeSession: ActiveMobileCallSession | null = null;
let cleanupPendingSetup: (() => void) | null = null;
let actionExpiryTimer: ReturnType<typeof setTimeout> | null = null;
let stableDeviceId: string | null = null;
let nextAttemptId = 0;
let currentAttemptId = 0;
let testAdapters: Partial<HubCallRuntimeDeps> | null = null;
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

function getNow(deps?: Pick<HubCallRuntimeDeps, "now">): number {
  return deps?.now ? deps.now() : Date.now();
}

function getStableDeviceId(deps?: Pick<HubCallRuntimeDeps, "generateId">): string {
  if (stableDeviceId === null) {
    const id = deps?.generateId
      ? deps.generateId()
      : defaultPlatformBindings
        ? defaultPlatformBindings.generateId()
        : "device";
    stableDeviceId = `mobile-${id}`;
  }
  return stableDeviceId;
}

function syncActionExpiryTimer(nextAction: ProjectHubCallActionState) {
  clearActionExpiryTimer();
  const shouldSchedule =
    nextAction.kind === "staged" || (nextAction.kind === "dismissed" && nextAction.canUndo);
  if (!shouldSchedule) return;
  const expiresAtMs = Date.parse(nextAction.proposal.expiresAt);
  if (!Number.isFinite(expiresAtMs)) return;
  const nowMs = getNow(activeSession?.deps ?? testAdapters ?? undefined);
  const delayMs = Math.max(0, expiresAtMs - nowMs);
  actionExpiryTimer = setTimeout(() => {
    actionExpiryTimer = null;
    const ticked = transitionProjectHubCallActionState(snapshot.action, {
      type: "tick_expiry",
      nowMs: getNow(activeSession?.deps ?? testAdapters ?? undefined),
    });
    if (ticked.state !== snapshot.action) {
      updateSnapshot({ action: ticked.state });
    }
  }, delayMs);
}

function updateSnapshot(patch: Partial<HubCallSnapshot>) {
  snapshot = { ...snapshot, ...patch };
  if (patch.action !== undefined) {
    syncActionExpiryTimer(snapshot.action);
  }
  notify();
}

export function subscribeHubCall(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getHubCallSnapshot(): HubCallSnapshot {
  return snapshot;
}

export function getHubCallTestAdapters(): Partial<HubCallRuntimeDeps> | null {
  return testAdapters;
}

export function isHubCallActive(state: ProjectHubCallState): boolean {
  return (
    state.lifecycle.kind === "connecting" ||
    state.lifecycle.kind === "live" ||
    state.lifecycle.kind === "suspended"
  );
}

export function setHubCallOnScreen(onCallScreen: boolean): void {
  if (snapshot.onCallScreen === onCallScreen) return;
  updateSnapshot({ onCallScreen });
}

export function clearHubCallError(): void {
  if (snapshot.error === null) return;
  updateSnapshot({
    target: isHubCallActive(snapshot.call) ? snapshot.target : null,
    call: isHubCallActive(snapshot.call) ? snapshot.call : INITIAL_PROJECT_HUB_CALL_STATE,
    error: null,
  });
}

function sendControlFrame(
  session: ActiveMobileCallSession,
  frame: Omit<ProjectHubVoiceClientControlFrame, "seq">,
): void {
  if (session.socket.readyState !== WS_OPEN) return;
  session.controlSeq += 1;
  const payload = { ...frame, seq: session.controlSeq };
  session.socket.send(JSON.stringify(payload));
}

function dispatchActionEffects(
  session: ActiveMobileCallSession | null,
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

function sendUplinkAudio(
  session: ActiveMobileCallSession,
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

function resolveWireUtteranceId(session: ActiveMobileCallSession, nativeId: string): number {
  const existing = session.nativeUtteranceIds.get(nativeId);
  if (existing !== undefined) return existing;
  session.nextWireUtteranceId += 1;
  session.nativeUtteranceIds.set(nativeId, session.nextWireUtteranceId);
  return session.nextWireUtteranceId;
}

function getVisibilityForAppState(
  state: HubCallAppStateStatus | string | null | undefined,
): Extract<ProjectHubVoiceVisibilityState, "foreground" | "background"> {
  return state === "active" ? "foreground" : "background";
}

function clearPendingSetupCleanup() {
  if (cleanupPendingSetup !== null) {
    const cleanup = cleanupPendingSetup;
    cleanupPendingSetup = null;
    cleanup();
  }
}

interface TeardownForegroundGuard {
  readonly isInterrupted: () => boolean;
  readonly waitForAbort: () => Promise<void>;
  readonly dispose: () => void;
}

function createTeardownForegroundGuard(
  attemptId: number,
  deps: HubCallRuntimeDeps,
): TeardownForegroundGuard {
  const subscribeAppState = resolveAppStateSubscriber(deps);
  let interrupted = false;
  let disposed = false;
  let abortPromise: Promise<void> | null = null;
  let sub: { remove(): void } = { remove: () => {} };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    sub.remove();
    if (cleanupPendingSetup === dispose) {
      cleanupPendingSetup = null;
    }
  };

  sub = subscribeAppState((nextAppState) => {
    if (currentAttemptId !== attemptId) {
      dispose();
      return;
    }
    if (nextAppState === "active") return;
    interrupted = true;
    dispose();
    abortPromise = endHubCall("protocol_error", { code: "background_start_forbidden" });
  });

  return {
    isInterrupted: () => interrupted,
    waitForAbort: () => abortPromise ?? Promise.resolve(),
    dispose,
  };
}

function detachActiveSessionSync(sendEnd: boolean): ActiveMobileCallSession | null {
  clearPendingSetupCleanup();
  const session = activeSession;
  activeSession = null;
  if (session === null) return null;
  session.captureArmed = false;
  session.pendingResumeToken = null;
  session.awaitingResumedStart = false;
  session.awaitingMicPermission = false;
  session.nativeStartSeq += 1;
  session.generationMeta.clear();
  if (session.heartbeatTimer !== null) {
    clearInterval(session.heartbeatTimer);
    session.heartbeatTimer = null;
  }
  session.cleanupAppStateListener();
  for (const sub of session.nativeSubscriptions.splice(0)) {
    sub.remove();
  }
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

async function disposeDetachedSession(session: ActiveMobileCallSession | null): Promise<void> {
  if (session === null) return;
  await session.controller.stop().catch(() => {});
}

async function teardownActiveSession(sendEnd: boolean): Promise<void> {
  const session = detachActiveSessionSync(sendEnd);
  await disposeDetachedSession(session);
}

export async function endHubCall(
  reason: ProjectHubCallEndReason = "user_ended",
  error: HubCallError | null = null,
): Promise<void> {
  nextAttemptId += 1;
  const endAttemptId = nextAttemptId;
  currentAttemptId = endAttemptId;
  await teardownActiveSession(reason === "user_ended");
  if (currentAttemptId !== endAttemptId) return;
  const transition = transitionProjectHubCallState(snapshot.call, { type: "end", reason });
  clearActionExpiryTimer();
  // Captions and staged action proposals stay strictly in memory and clear on call end.
  snapshot = {
    target: error ? snapshot.target : null,
    call: error ? transition.state : INITIAL_PROJECT_HUB_CALL_STATE,
    action: INITIAL_PROJECT_HUB_CALL_ACTION_STATE,
    captions: [],
    routeInfo: null,
    preferSpeaker: snapshot.preferSpeaker,
    error,
    hasRepeatableClause: false,
    socketDisconnected: false,
    onCallScreen: snapshot.onCallScreen,
  };
  notify();
}

function classifyStartFailureCode(error: unknown): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { readonly code?: unknown }).code === "string"
  ) {
    const code = (error as { readonly code: string }).code;
    if (code === "HUB_VOICE_UNAVAILABLE") return "native_voice_unavailable";
    if (code === "HUB_VOICE_BACKGROUND_START_FORBIDDEN") return "background_start_forbidden";
  }
  return "mic_unavailable";
}

function resolveAppStateGetter(
  deps: HubCallRuntimeDeps,
): () => HubCallAppStateStatus | string | null | undefined {
  return deps.getAppState ?? defaultPlatformBindings?.getAppState ?? (() => "active");
}

function resolveAppStateSubscriber(
  deps: HubCallRuntimeDeps,
): (listener: (state: string) => void) => { remove(): void } {
  return (
    deps.subscribeAppState ??
    defaultPlatformBindings?.subscribeAppState ??
    (() => ({ remove: () => {} }))
  );
}

function resolveMicPermissionRequester(
  deps: HubCallRuntimeDeps,
): () => Promise<HubCallMicPermissionResult> {
  return (
    deps.requestMicPermission ??
    defaultPlatformBindings?.requestMicPermission ??
    (async () => ({ granted: false, canAskAgain: false }))
  );
}

function getOrCreateGenerationPlayout(
  session: ActiveMobileCallSession,
  generation: number,
  turnId: string,
): GenerationPlayoutState {
  const existing = session.generationMeta.get(generation);
  if (existing !== undefined) return existing;
  const created: GenerationPlayoutState = {
    turnId,
    activeClause: null,
    queuedClauses: [],
    receivingClause: null,
    knownTextClauseSeqs: [],
    priorClausesPlayedMs: 0,
  };
  session.generationMeta.set(generation, created);
  return created;
}

function clearGenerationPlayoutUpTo(session: ActiveMobileCallSession, maxGeneration: number): void {
  for (const gen of Array.from(session.generationMeta.keys())) {
    if (gen <= maxGeneration) {
      session.generationMeta.delete(gen);
    }
  }
}

function findActivePlayoutGeneration(session: ActiveMobileCallSession): number | null {
  if (
    snapshot.call.playback.kind === "playing" &&
    snapshot.call.playback.generation > snapshot.call.cancelledGeneration
  ) {
    return snapshot.call.playback.generation;
  }
  let highest: number | null = null;
  for (const [gen, genState] of session.generationMeta.entries()) {
    if (
      gen > snapshot.call.cancelledGeneration &&
      (genState.activeClause !== null || genState.queuedClauses.length > 0)
    ) {
      if (highest === null || gen > highest) highest = gen;
    }
  }
  return highest;
}

async function cancelPlaybackGeneration(
  session: ActiveMobileCallSession,
  generation: number,
  options: {
    readonly alreadyCancelledNative?: boolean;
    readonly isDecodeFailure?: boolean;
  } = {},
): Promise<void> {
  if (
    activeSession?.sessionToken !== session.sessionToken ||
    snapshot.call.lifecycle.kind !== "live" ||
    generation <= snapshot.call.cancelledGeneration
  ) {
    return;
  }
  const { callId, epoch } = snapshot.call.lifecycle;
  const genState = session.generationMeta.get(generation);
  const activeClause = genState?.activeClause ?? null;
  const activeClauseSeq = activeClause?.clauseSeq;
  const startedAtMs = activeClause?.startedAtMs;
  const hadEnqueuedAudio = activeClause?.enqueuedAny === true;
  const priorClausesPlayedMs = genState?.priorClausesPlayedMs ?? 0;

  // Immediately clear active & queued unheard clauses for this generation before awaiting native cancel.
  clearGenerationPlayoutUpTo(session, generation);

  let playedMs = 0;
  if (session.socket.native) {
    // The transport maps wire generations to local decoder generations across reconnects.
    playedMs = 0;
  } else if (options.alreadyCancelledNative) {
    playedMs = startedAtMs !== undefined ? Math.max(1, getNow(session.deps) - startedAtMs) : 0;
  } else {
    const nativePlayedMs = await session.controller.cancelPlayout(generation).catch(() => 0);
    if (options.isDecodeFailure) {
      playedMs = hadEnqueuedAudio ? Math.max(0, nativePlayedMs - priorClausesPlayedMs) : 0;
    } else {
      playedMs =
        nativePlayedMs > 0
          ? nativePlayedMs
          : startedAtMs !== undefined
            ? Math.max(0, getNow(session.deps) - startedAtMs)
            : 0;
    }
  }

  if (
    activeSession?.sessionToken !== session.sessionToken ||
    snapshot.call.lifecycle.kind !== "live" ||
    generation <= snapshot.call.cancelledGeneration
  ) {
    return;
  }

  const next = transitionProjectHubCallState(snapshot.call, {
    type: "playback.cancel",
    generation,
    playedMs,
  });
  updateSnapshot({
    call: next.state,
    ...(playedMs > 0 ? { hasRepeatableClause: true } : {}),
  });
  const includeClauseSeq =
    activeClauseSeq !== undefined && (!options.isDecodeFailure || playedMs > 0);
  sendControlFrame(session, {
    kind: "cancel",
    callId,
    epoch,
    generation,
    playedMs,
    ...(includeClauseSeq ? { clauseSeq: activeClauseSeq } : {}),
  } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
}

function enqueueChunkToNative(
  session: ActiveMobileCallSession,
  generation: number,
  clause: PlayoutClauseEntry,
  chunk: PlayoutChunkItem,
): void {
  // Serialize native async MP3 decode calls so active-clause chunks always arrive in wire order.
  session.playoutEnqueueChain = session.playoutEnqueueChain.then(async () => {
    if (
      activeSession?.sessionToken !== session.sessionToken ||
      snapshot.call.lifecycle.kind !== "live" ||
      generation <= snapshot.call.cancelledGeneration
    ) {
      return;
    }
    let accepted = false;
    try {
      accepted = await session.controller.enqueuePlayout({
        generation,
        seq: chunk.seq,
        format: "mp3",
        data: chunk.payload,
      });
    } catch {
      accepted = false;
    }
    if (accepted) {
      clause.enqueuedAny = true;
      return;
    }
    if (
      activeSession?.sessionToken === session.sessionToken &&
      snapshot.call.lifecycle.kind === "live" &&
      generation > snapshot.call.cancelledGeneration
    ) {
      await cancelPlaybackGeneration(session, generation, { isDecodeFailure: true });
    }
  });
}

function pumpActiveClauseChunks(
  session: ActiveMobileCallSession,
  generation: number,
  clause: PlayoutClauseEntry,
): void {
  if (clause.chunks.length === 0) return;
  if (clause.startedAtMs === undefined) {
    clause.startedAtMs = getNow(session.deps);
  }
  const toPump = clause.chunks.splice(0);
  for (const chunk of toPump) {
    enqueueChunkToNative(session, generation, clause, chunk);
  }
}

function finalizeDrainedClause(
  session: ActiveMobileCallSession,
  generation: number,
  genState: GenerationPlayoutState | undefined,
  drainedClause: PlayoutClauseEntry | null,
  playedMs: number,
): void {
  if (
    activeSession?.sessionToken !== session.sessionToken ||
    snapshot.call.lifecycle.kind !== "live" ||
    generation <= snapshot.call.cancelledGeneration
  ) {
    return;
  }
  const drainedClauseSeq = drainedClause?.clauseSeq;
  const turnId =
    genState?.turnId ??
    (snapshot.call.playback.kind === "playing" && snapshot.call.playback.generation === generation
      ? snapshot.call.playback.turnId
      : `turn-${generation}`);
  if (genState !== undefined) {
    genState.priorClausesPlayedMs = Math.max(genState.priorClausesPlayedMs, playedMs);
  }
  if (playedMs > 0 && !snapshot.hasRepeatableClause) {
    updateSnapshot({ hasRepeatableClause: true });
  }
  sendControlFrame(session, {
    kind: "playout.drained",
    callId: snapshot.call.lifecycle.callId,
    epoch: snapshot.call.lifecycle.epoch,
    turnId,
    generation,
    ...(drainedClauseSeq === undefined ? {} : { clauseSeq: drainedClauseSeq }),
  } as Omit<ProjectHubVoiceClientControlFrame, "seq">);

  if (genState !== undefined) {
    if (genState.receivingClause === drainedClause && drainedClause?.audioEnded) {
      genState.receivingClause = null;
    }
    const nextClause = genState.queuedClauses.shift() ?? null;
    genState.activeClause = nextClause;
    if (nextClause !== null) {
      pumpActiveClauseChunks(session, generation, nextClause);
    }
  }
}

async function openVoiceMediaSession(input: {
  readonly attemptId: number;
  readonly target: HubCallTarget;
  readonly speech: ProjectHubVoiceSpeechConfig;
  readonly deps: HubCallRuntimeDeps;
  readonly resumeCallId?: string | undefined;
  readonly preserveCaptions: boolean;
}): Promise<void> {
  const { attemptId, target, speech, deps } = input;
  const isCurrentAttempt = () => currentAttemptId === attemptId;
  const getAppState = resolveAppStateGetter(deps);
  const subscribeAppState = resolveAppStateSubscriber(deps);
  const createController =
    deps.createVoiceController ?? defaultPlatformBindings?.createVoiceController;

  if (!createController) {
    await endHubCall("protocol_error", { code: "native_voice_unavailable" });
    return;
  }
  const controller = createController();
  if (!controller.isAvailable) {
    await endHubCall("protocol_error", { code: "native_voice_unavailable" });
    return;
  }

  // Foreground-only in B5: refuse mic permission or media open when not active in foreground.
  if (getAppState() !== "active") {
    await endHubCall("protocol_error", { code: "background_start_forbidden" });
    return;
  }

  let awaitingSetupMicPermission = false;
  let setupInterrupted = false;
  let sessionRef: ActiveMobileCallSession | null = null;
  let appStateSubCleaned = false;
  let appStateSub: { remove(): void } = { remove: () => {} };

  const cleanupAppState = () => {
    if (appStateSubCleaned) return;
    appStateSubCleaned = true;
    appStateSub.remove();
    if (cleanupPendingSetup === cleanupAppState) {
      cleanupPendingSetup = null;
    }
  };
  cleanupPendingSetup = cleanupAppState;

  const suspendSessionLocally = (
    current: ActiveMobileCallSession,
    reason: ProjectHubVoiceSuspendReason,
    notifyServer: boolean,
  ) => {
    if (!isCurrentAttempt() || activeSession?.sessionToken !== current.sessionToken) return;
    current.captureArmed = false;
    current.pendingResumeToken = null;
    current.awaitingResumedStart = false;
    current.nativeStartSeq += 1;
    current.generationMeta.clear();
    const next = transitionProjectHubCallState(snapshot.call, { type: "suspend", reason });
    const nextAction = transitionProjectHubCallActionState(snapshot.action, {
      type: "scope_sync",
      lifecycle: next.state.lifecycle,
    });
    if (next.state.lifecycle.kind === "suspended") {
      updateSnapshot({
        call: next.state,
        action: nextAction.state,
      });
      if (notifyServer && current.socket.readyState === WS_OPEN) {
        sendControlFrame(current, {
          kind: "suspend",
          callId: next.state.lifecycle.callId,
          epoch: next.state.lifecycle.epoch,
          reason,
        } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
      }
    }
    void current.controller.stop().catch(() => {});
  };

  // Install AppState listener BEFORE async mic permission, voiceOpen, and media ticket fetch
  // so leaving and returning during setup never auto-starts capture without explicit Resume.
  appStateSub = subscribeAppState((nextAppState) => {
    if (!isCurrentAttempt()) {
      cleanupAppState();
      return;
    }
    if (sessionRef === null) {
      if (nextAppState === "active") return;
      // Only tolerate transient "inactive" flicker while the OS mic permission sheet is displayed.
      if (awaitingSetupMicPermission && nextAppState === "inactive") return;
      setupInterrupted = true;
      cleanupAppState();
      void endHubCall("protocol_error", { code: "background_start_forbidden" });
      return;
    }
    if (activeSession?.sessionToken !== sessionRef.sessionToken) return;
    const current = sessionRef;
    const visibility = getVisibilityForAppState(nextAppState);
    if (current.socket.native && snapshot.call.lifecycle.kind === "live") {
      current.continuity = transitionDuplexContinuity(current.continuity, visibility);
      if (current.continuity === "locked") {
        const action = transitionProjectHubCallActionState(snapshot.action, {
          type: "visibility_changed",
          locked: true,
        });
        updateSnapshot({ action: action.state });
        return;
      }
    }
    if (nextAppState !== "active") {
      if (current.awaitingMicPermission && nextAppState === "inactive") return;
      const wasAwaitingResumedStart = current.awaitingResumedStart;
      current.captureArmed = false;
      current.pendingResumeToken = null;
      current.awaitingResumedStart = false;
      current.nativeStartSeq += 1;
      // Foreground-only in B5: immediately suspend and flush capture/playout buffers on backgrounding.
      if (snapshot.call.lifecycle.kind === "live") {
        if (current.actionsSupported && current.socket.readyState === WS_OPEN) {
          sendControlFrame(current, {
            kind: "visibility",
            callId: snapshot.call.lifecycle.callId,
            epoch: snapshot.call.lifecycle.epoch,
            state: "background",
          } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
        }
        suspendSessionLocally(current, "interruption", true);
        return;
      }
      if (snapshot.call.lifecycle.kind === "connecting") {
        setupInterrupted = true;
        void endHubCall("protocol_error", { code: "background_start_forbidden" });
        return;
      }
      if (snapshot.call.lifecycle.kind === "suspended") {
        if (wasAwaitingResumedStart && current.socket.readyState === WS_OPEN) {
          if (current.actionsSupported) {
            sendControlFrame(current, {
              kind: "visibility",
              callId: snapshot.call.lifecycle.callId,
              epoch: snapshot.call.lifecycle.epoch,
              state: "background",
            } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
          }
          sendControlFrame(current, {
            kind: "suspend",
            callId: snapshot.call.lifecycle.callId,
            epoch: snapshot.call.lifecycle.epoch,
            reason: "interruption",
          } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
        }
        void current.controller.stop().catch(() => {});
      }
    } else if (snapshot.call.lifecycle.kind === "live" && current.actionsSupported) {
      const nextAction = transitionProjectHubCallActionState(snapshot.action, {
        type: "visibility_changed",
        locked: false,
      });
      if (nextAction.state !== snapshot.action) {
        updateSnapshot({ action: nextAction.state });
      }
      sendControlFrame(current, {
        kind: "visibility",
        callId: snapshot.call.lifecycle.callId,
        epoch: snapshot.call.lifecycle.epoch,
        state: visibility,
      } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
    }
  });

  let permission: HubCallMicPermissionResult;
  awaitingSetupMicPermission = true;
  try {
    permission = await resolveMicPermissionRequester(deps)();
  } catch {
    awaitingSetupMicPermission = false;
    cleanupAppState();
    if (!isCurrentAttempt() || setupInterrupted) return;
    await endHubCall("protocol_error", { code: "mic_unavailable" });
    return;
  }
  awaitingSetupMicPermission = false;
  if (!isCurrentAttempt() || setupInterrupted) {
    cleanupAppState();
    return;
  }
  if (!permission.granted) {
    cleanupAppState();
    await endHubCall("protocol_error", {
      code:
        permission.canAskAgain === false
          ? "mic_permission_denied_permanent"
          : "mic_permission_denied",
    });
    return;
  }
  if (getAppState() !== "active") {
    cleanupAppState();
    await endHubCall("protocol_error", { code: "background_start_forbidden" });
    return;
  }

  const deviceId = getStableDeviceId(deps);
  let opened: ProjectHubVoiceOpenOutput;
  try {
    opened = await deps.voiceOpen(target.hubRef.environmentId, {
      ...(input.resumeCallId === undefined ? {} : { callId: input.resumeCallId }),
      deviceId,
      roster: [target.hubRef],
      supportsVoiceAutoRun: true,
      speech: { ...speech, ...deps.consentGrant?.(target.hubRef.environmentId) },
    });
  } catch (err) {
    cleanupAppState();
    if (!isCurrentAttempt() || setupInterrupted) return;
    const message = err instanceof Error && err.message ? err.message : undefined;
    const expired =
      input.resumeCallId !== undefined &&
      (message?.toLowerCase().includes("not found") === true ||
        message?.toLowerCase().includes("expired") === true);
    await endHubCall(expired ? "suspended_expired" : "protocol_error", {
      code: expired ? "suspended_expired" : "voice_open_failed",
      ...(message ? { message } : {}),
    });
    return;
  }
  if (!isCurrentAttempt() || setupInterrupted) {
    cleanupAppState();
    return;
  }
  if (getAppState() !== "active") {
    cleanupAppState();
    await endHubCall("protocol_error", { code: "background_start_forbidden" });
    return;
  }

  let mediaUrl: string;
  try {
    const getMediaUrl = deps.getMediaUrl ?? defaultPlatformBindings?.getMediaUrl;
    if (!getMediaUrl) {
      throw new Error("environment_not_ready");
    }
    mediaUrl = await getMediaUrl(target.hubRef.environmentId);
  } catch (err) {
    cleanupAppState();
    if (!isCurrentAttempt() || setupInterrupted) return;
    const isNotReady = err instanceof Error && err.message === "environment_not_ready";
    await endHubCall("disconnected", {
      code: isNotReady ? "environment_not_ready" : "media_url_failed",
      ...(!isNotReady && err instanceof Error && err.message ? { message: err.message } : {}),
    });
    return;
  }
  if (!isCurrentAttempt() || setupInterrupted) {
    cleanupAppState();
    return;
  }
  if (getAppState() !== "active") {
    cleanupAppState();
    await endHubCall("protocol_error", { code: "background_start_forbidden" });
    return;
  }

  // Carry forward live mute intent if the user toggled Mute while setup RPCs were pending.
  const desiredMuted = snapshot.call.localMuted;
  const connectTransition = transitionProjectHubCallState(INITIAL_PROJECT_HUB_CALL_STATE, {
    type: "connect",
    callId: opened.callId,
    epoch: opened.epoch,
    roster: opened.roster,
    fallbackReason: opened.capabilities.fallbackReason,
    startMuted: desiredMuted,
  });
  updateSnapshot({
    target,
    call: connectTransition.state,
    action: INITIAL_PROJECT_HUB_CALL_ACTION_STATE,
    ...(input.preserveCaptions ? {} : { captions: [] }),
    hasRepeatableClause: false,
    error: null,
    socketDisconnected: false,
  });

  const sessionToken = Symbol("mobile-hub-call");
  const isCurrentSession = () => isCurrentAttempt() && activeSession?.sessionToken === sessionToken;

  const nativeSocket = deps.createWebSocket
    ? null
    : await defaultPlatformBindings?.createLockedMedia?.(
        mediaUrl,
        target.hubName,
        () => isCurrentAttempt() && !setupInterrupted,
      );

  if (!isCurrentAttempt() || setupInterrupted) {
    nativeSocket?.close();
    cleanupAppState();
    return;
  }
  const socket =
    nativeSocket ??
    deps.createWebSocket?.(mediaUrl) ??
    (new WebSocket(mediaUrl) as unknown as HubCallSocketLike);
  socket.binaryType = "arraybuffer";

  const suspendLocally = (reason: ProjectHubVoiceSuspendReason, notifyServer: boolean) => {
    if (!isCurrentSession() || activeSession === null) return;
    suspendSessionLocally(activeSession, reason, notifyServer);
  };

  const session: ActiveMobileCallSession = {
    attemptId,
    sessionToken,
    deviceId,
    target,
    speech,
    deps,
    socket,
    controller,
    nativeSubscriptions: [],
    cleanupAppStateListener: cleanupAppState,
    nativeUtteranceIds: new Map(),
    startedWireUtteranceIds: new Set(),
    generationMeta: new Map(),
    nextWireUtteranceId: 0,
    actionsSupported: false,
    abortedUtteranceId: null,
    controlSeq: 0,
    audioSeq: 0,
    heartbeatTimer: null,
    awaitingHeartbeatAck: false,
    missedHeartbeats: 0,
    playoutEnqueueChain: Promise.resolve(),
    speakerRestartChain: Promise.resolve(),
    continuity: socket.native ? transitionDuplexContinuity("foreground", "attach") : "foreground",
    captureArmed: false,
    nativeStartSeq: 0,
    pendingResumeToken: null,
    awaitingResumedStart: false,
    awaitingMicPermission: false,
  };
  sessionRef = session;
  if (cleanupPendingSetup === cleanupAppState) {
    cleanupPendingSetup = null;
  }

  session.nativeSubscriptions.push(
    controller.addListener("utterance", (event) => {
      if (!isCurrentSession()) return;
      const wireUtteranceId = resolveWireUtteranceId(session, event.utteranceId);
      if (event.reason === "started") {
        if (!session.captureArmed || !canProjectHubCallTransmitAudio(snapshot.call)) return;
        if (session.abortedUtteranceId === wireUtteranceId) {
          session.abortedUtteranceId = null;
        }
        session.startedWireUtteranceIds.add(wireUtteranceId);
        const next = transitionProjectHubCallState(snapshot.call, {
          type: "capture.utterance_started",
          utteranceId: wireUtteranceId,
        });
        const clearRetryPrompt =
          snapshot.error?.code === "repeat_requested" ||
          snapshot.error?.code === "repeat_requested_decode";
        updateSnapshot({
          call: next.state,
          ...(clearRetryPrompt ? { error: null } : {}),
        });
        return;
      }

      const wasStarted = session.startedWireUtteranceIds.delete(wireUtteranceId);
      const next = transitionProjectHubCallState(snapshot.call, {
        type: "capture.utterance_ended",
        utteranceId: wireUtteranceId,
      });
      if (next.state !== snapshot.call) {
        updateSnapshot({ call: next.state });
      }
      if (session.abortedUtteranceId === wireUtteranceId) {
        session.abortedUtteranceId = null;
        return;
      }
      if (snapshot.call.lifecycle.kind !== "live") return;
      if (event.reason === "endpoint" || event.reason === "cap") {
        if (!wasStarted && !canProjectHubCallTransmitAudio(snapshot.call)) return;
        sendControlFrame(session, {
          kind: "utterance.end",
          callId: snapshot.call.lifecycle.callId,
          epoch: snapshot.call.lifecycle.epoch,
          utteranceId: wireUtteranceId,
        } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
      } else if (event.reason === "muted" || event.reason === "suspended") {
        if (!wasStarted) return;
        sendControlFrame(session, {
          kind: "utterance.end",
          callId: snapshot.call.lifecycle.callId,
          epoch: snapshot.call.lifecycle.epoch,
          utteranceId: wireUtteranceId,
          aborted: true,
        } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
      }
    }),

    controller.addListener("captureFrame", (event) => {
      if (!isCurrentSession()) return;
      if (!session.captureArmed) return;
      if (getAppState() !== "active") return;
      if (!canProjectHubCallTransmitAudio(snapshot.call)) return;
      if (snapshot.call.lifecycle.kind !== "live") return;
      const wireUtteranceId = resolveWireUtteranceId(session, event.utteranceId);
      if (session.abortedUtteranceId === wireUtteranceId) return;
      const pcm = toUint8Array(event.pcm16);
      if (pcm === null || pcm.byteLength === 0) return;

      const maxBatch = HUB_VOICE_AUDIO.maxUplinkBatchBytes;
      for (let offset = 0; offset < pcm.byteLength; offset += maxBatch) {
        const slice =
          offset === 0 && pcm.byteLength <= maxBatch
            ? pcm
            : pcm.subarray(offset, Math.min(pcm.byteLength, offset + maxBatch));
        const sent = sendUplinkAudio(
          session,
          snapshot.call.lifecycle.epoch,
          wireUtteranceId,
          slice,
        );
        if (!sent && session.socket.readyState === WS_OPEN && slice.byteLength > 0) {
          session.abortedUtteranceId = wireUtteranceId;
          sendControlFrame(session, {
            kind: "utterance.end",
            callId: snapshot.call.lifecycle.callId,
            epoch: snapshot.call.lifecycle.epoch,
            utteranceId: wireUtteranceId,
            aborted: true,
          } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
          const next = transitionProjectHubCallState(snapshot.call, {
            type: "capture.utterance_ended",
            utteranceId: wireUtteranceId,
          });
          updateSnapshot({
            call: next.state,
            error: { code: "repeat_requested" },
          });
          return;
        }
      }
    }),

    controller.addListener("bargeIn", (event) => {
      if (!isCurrentSession()) return;
      if (event.kind !== "confirmed") return;
      void cancelPlaybackGeneration(session, event.generation, { alreadyCancelledNative: true });
    }),

    controller.addListener("playoutDrained", (event) => {
      if (!isCurrentSession()) return;
      if (snapshot.call.lifecycle.kind !== "live") return;
      if (event.generation <= snapshot.call.cancelledGeneration) return;
      const genState = session.generationMeta.get(event.generation);
      const drainedClause = genState?.activeClause ?? null;
      if (
        drainedClause !== null &&
        (!drainedClause.audioEnded || drainedClause.chunks.length > 0)
      ) {
        drainedClause.nativeDrainedWhileStreaming = true;
        drainedClause.lastNativePlayedMs = event.playedMs;
        return;
      }
      finalizeDrainedClause(session, event.generation, genState, drainedClause, event.playedMs);
    }),

    controller.addListener("routeChange", (route) => {
      if (!isCurrentSession()) return;
      updateSnapshot({ routeInfo: route });
    }),

    controller.addListener("suspended", (event) => {
      if (!isCurrentSession()) return;
      if (event.route) {
        updateSnapshot({ routeInfo: event.route });
      }
      session.captureArmed = false;
      session.pendingResumeToken = null;
      session.awaitingResumedStart = false;
      session.nativeStartSeq += 1;
      session.generationMeta.clear();
      const next = transitionProjectHubCallState(snapshot.call, {
        type: "suspend",
        reason: event.reason,
      });
      const nextAction = transitionProjectHubCallActionState(snapshot.action, {
        type: "scope_sync",
        lifecycle: next.state.lifecycle,
      });
      updateSnapshot({
        call: next.state,
        action: nextAction.state,
      });
      if (next.state.lifecycle.kind === "suspended") {
        sendControlFrame(session, {
          kind: "suspend",
          callId: next.state.lifecycle.callId,
          epoch: next.state.lifecycle.epoch,
          reason: event.reason,
        } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
      }
    }),

    controller.addListener("error", (event) => {
      if (!isCurrentSession()) return;
      if (isFatalNativeVoiceError(event.code)) {
        void endHubCall("protocol_error", { code: event.code, message: event.message });
        return;
      }
      if (snapshot.call.lifecycle.kind === "live" && event.code.startsWith("PLAYOUT_")) {
        const activeGen = findActivePlayoutGeneration(session);
        if (activeGen !== null) {
          void cancelPlaybackGeneration(session, activeGen, { isDecodeFailure: true });
        }
      }
      updateSnapshot({ error: { code: event.code, message: event.message } });
    }),
  );

  activeSession = session;

  if (socket.native) {
    socket.native.onState = (state, data) => {
      if (!isCurrentSession()) return;
      switch (state) {
        case "capture":
        case "captureEnd":
          updateSnapshot({
            call: transitionProjectHubCallState(snapshot.call, {
              type: state === "capture" ? "capture.utterance_started" : "capture.utterance_ended",
              utteranceId: Number(data),
            }).state,
          });
          break;
        case "drained":
          if (!snapshot.hasRepeatableClause) updateSnapshot({ hasRepeatableClause: true });
          break;
        case "disarmed":
          session.continuity = transitionDuplexContinuity(session.continuity, "controlsLost");
          break;
        case "armed":
          session.continuity = transitionDuplexContinuity(session.continuity, "controlsReady");
          break;
        case "muted":
          updateSnapshot({
            call: transitionProjectHubCallState(snapshot.call, {
              type: "capture.mute",
              muted: data === "true",
            }).state,
          });
          break;
        case "ended":
          void endHubCall();
          break;
        case "suspended":
          session.continuity = "suspended";
          suspendLocally(
            data === "route" ? "route" : data === "interruption" ? "interruption" : "network",
            false,
          );
          break;
      }
    };
  }

  socket.onopen = () => {
    if (!isCurrentSession()) return;
    if (setupInterrupted || getAppState() !== "active") {
      void endHubCall("protocol_error", { code: "background_start_forbidden" });
      return;
    }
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
          const lifecycle = snapshot.call.lifecycle;
          // Native recovery keeps the existing microphone and starts a fresh media epoch.
          if (
            socket.native &&
            lifecycle.kind === "live" &&
            frame.callId === lifecycle.callId &&
            frame.epoch === lifecycle.epoch + 1
          ) {
            const connected = transitionProjectHubCallState(snapshot.call, {
              type: "connect",
              callId: frame.callId,
              epoch: frame.epoch,
              roster: frame.roster,
              startMuted: snapshot.call.localMuted,
            });
            const ready = transitionProjectHubCallState(connected.state, {
              ...frame,
              type: "ready",
            });
            session.actionsSupported = frame.actionsSupported === true;
            session.generationMeta.clear();
            updateSnapshot({
              call: ready.state,
              action: INITIAL_PROJECT_HUB_CALL_ACTION_STATE,
              hasRepeatableClause: false,
            });
            return;
          }
          if (setupInterrupted || getAppState() !== "active") {
            void endHubCall("protocol_error", { code: "background_start_forbidden" });
            return;
          }
          session.actionsSupported = frame.actionsSupported === true;
          session.awaitingHeartbeatAck = false;
          session.missedHeartbeats = 0;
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
          updateSnapshot({
            call: next.state,
            action: nextAction.state,
            socketDisconnected: false,
          });
          if (session.actionsSupported) {
            sendControlFrame(session, {
              kind: "visibility",
              callId: frame.callId,
              epoch: frame.epoch,
              state: getVisibilityForAppState(getAppState()),
            } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
          }
          if (next.state.localMuted && next.state.lifecycle.kind === "live") {
            sendControlFrame(session, {
              kind: "mute",
              callId: next.state.lifecycle.callId,
              epoch: next.state.lifecycle.epoch,
              muted: true,
            } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
          }
          if (!socket.native && session.heartbeatTimer === null) {
            session.heartbeatTimer = setInterval(() => {
              if (!isCurrentSession()) return;
              if (snapshot.call.lifecycle.kind === "live") {
                if (session.awaitingHeartbeatAck) {
                  session.missedHeartbeats += 1;
                  if (session.missedHeartbeats >= PROJECT_HUB_VOICE_HEARTBEAT_MAX_MISSES) {
                    session.awaitingHeartbeatAck = false;
                    suspendLocally("network", true);
                    return;
                  }
                }
                session.awaitingHeartbeatAck = true;
                sendControlFrame(session, {
                  kind: "heartbeat",
                  callId: snapshot.call.lifecycle.callId,
                  epoch: snapshot.call.lifecycle.epoch,
                } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
              } else if (
                snapshot.call.lifecycle.kind === "suspended" &&
                session.socket.readyState === WS_OPEN
              ) {
                sendControlFrame(session, {
                  kind: "heartbeat",
                  callId: snapshot.call.lifecycle.callId,
                  epoch: snapshot.call.lifecycle.epoch,
                } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
              }
            }, frame.heartbeatIntervalMs);
          }
          const startSeq = ++session.nativeStartSeq;
          session.captureArmed = false;
          void controller
            .start({ preferSpeaker: snapshot.preferSpeaker })
            .then(async (route) => {
              const stillLiveInForeground =
                isCurrentSession() &&
                snapshot.call.lifecycle.kind === "live" &&
                getAppState() === "active";
              if (!stillLiveInForeground) {
                await controller.stop().catch(() => {});
                return;
              }
              if (session.nativeStartSeq !== startSeq) {
                return;
              }
              if (snapshot.call.localMuted) {
                await controller.setMuted(true).catch(() => {});
                const stillLiveAfterMute =
                  isCurrentSession() &&
                  snapshot.call.lifecycle.kind === "live" &&
                  getAppState() === "active";
                if (!stillLiveAfterMute) {
                  await controller.stop().catch(() => {});
                  return;
                }
                if (session.nativeStartSeq !== startSeq) {
                  return;
                }
              }
              session.captureArmed = true;
              socket.native?.arm();
              updateSnapshot({ routeInfo: route });
            })
            .catch((err: unknown) => {
              const stillLiveInForeground =
                isCurrentSession() &&
                snapshot.call.lifecycle.kind === "live" &&
                getAppState() === "active";
              if (!stillLiveInForeground) {
                void controller.stop().catch(() => {});
                return;
              }
              if (session.nativeStartSeq !== startSeq) {
                return;
              }
              void endHubCall("protocol_error", {
                code: classifyStartFailureCode(err),
                ...(err instanceof Error && err.message ? { message: err.message } : {}),
              });
            });
          return;
        }
        case "heartbeat.ack": {
          session.awaitingHeartbeatAck = false;
          session.missedHeartbeats = 0;
          return;
        }
        case "repeat_requested": {
          session.abortedUtteranceId = frame.utteranceId;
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
            void endHubCall(endReason, { code: frame.code, message: frame.message });
          } else {
            updateSnapshot({ error: { code: frame.code, message: frame.message } });
          }
          return;
        }
        case "event": {
          session.awaitingHeartbeatAck = false;
          session.missedHeartbeats = 0;

          if (frame.event.type === "resumed") {
            const resumeToken = session.pendingResumeToken;
            if (
              resumeToken === null ||
              session.awaitingResumedStart ||
              snapshot.call.lifecycle.kind !== "suspended" ||
              getAppState() !== "active" ||
              session.socket.readyState !== WS_OPEN
            ) {
              // Late, duplicate, or backgrounded `resumed`: keep call suspended, ensure native audio
              // stays stopped, and notify server to re-suspend so server and client stay aligned.
              session.pendingResumeToken = null;
              session.awaitingResumedStart = false;
              session.captureArmed = false;
              session.nativeStartSeq += 1;
              void session.controller.stop().catch(() => {});
              if (
                (snapshot.call.lifecycle.kind === "suspended" ||
                  snapshot.call.lifecycle.kind === "live") &&
                session.socket.readyState === WS_OPEN
              ) {
                if (getAppState() !== "active" && session.actionsSupported) {
                  sendControlFrame(session, {
                    kind: "visibility",
                    callId: snapshot.call.lifecycle.callId,
                    epoch: snapshot.call.lifecycle.epoch,
                    state: "background",
                  } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
                }
                sendControlFrame(session, {
                  kind: "suspend",
                  callId: snapshot.call.lifecycle.callId,
                  epoch: snapshot.call.lifecycle.epoch,
                  reason:
                    snapshot.call.lifecycle.kind === "suspended"
                      ? snapshot.call.lifecycle.reason
                      : "interruption",
                } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
              }
              return;
            }

            const resumedEvent = frame.event;
            session.awaitingResumedStart = true;
            const startSeq = ++session.nativeStartSeq;
            session.captureArmed = false;
            void session.controller
              .start({ preferSpeaker: snapshot.preferSpeaker })
              .then(async (route) => {
                if (
                  !isCurrentSession() ||
                  session.pendingResumeToken !== resumeToken ||
                  session.nativeStartSeq !== startSeq ||
                  snapshot.call.lifecycle.kind !== "suspended" ||
                  getAppState() !== "active" ||
                  session.socket.readyState !== WS_OPEN
                ) {
                  await session.controller.stop().catch(() => {});
                  return;
                }
                if (snapshot.call.localMuted) {
                  await session.controller.setMuted(true).catch(() => {});
                  if (
                    !isCurrentSession() ||
                    session.pendingResumeToken !== resumeToken ||
                    session.nativeStartSeq !== startSeq ||
                    snapshot.call.lifecycle.kind !== "suspended" ||
                    getAppState() !== "active" ||
                    session.socket.readyState !== WS_OPEN
                  ) {
                    await session.controller.stop().catch(() => {});
                    return;
                  }
                  if (!snapshot.call.localMuted) {
                    await session.controller.setMuted(false).catch(() => {});
                    if (
                      !isCurrentSession() ||
                      session.pendingResumeToken !== resumeToken ||
                      session.nativeStartSeq !== startSeq ||
                      snapshot.call.lifecycle.kind !== "suspended" ||
                      getAppState() !== "active" ||
                      session.socket.readyState !== WS_OPEN
                    ) {
                      await session.controller.stop().catch(() => {});
                      return;
                    }
                  }
                }
                const next = transitionProjectHubCallState(snapshot.call, {
                  type: "server_event",
                  event: resumedEvent,
                });
                if (next.state.lifecycle.kind !== "live") {
                  session.pendingResumeToken = null;
                  session.awaitingResumedStart = false;
                  session.captureArmed = false;
                  session.nativeStartSeq += 1;
                  await session.controller.stop().catch(() => {});
                  if (
                    isCurrentSession() &&
                    snapshot.call.lifecycle.kind === "suspended" &&
                    session.socket.readyState === WS_OPEN
                  ) {
                    sendControlFrame(session, {
                      kind: "suspend",
                      callId: snapshot.call.lifecycle.callId,
                      epoch: snapshot.call.lifecycle.epoch,
                      reason: snapshot.call.lifecycle.reason,
                    } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
                  }
                  return;
                }
                session.pendingResumeToken = null;
                session.awaitingResumedStart = false;
                session.captureArmed = true;
                if (resumedEvent.actionsSupported !== undefined) {
                  session.actionsSupported = resumedEvent.actionsSupported === true;
                }
                const nextAction = transitionProjectHubCallActionState(snapshot.action, {
                  type: "scope_sync",
                  lifecycle: next.state.lifecycle,
                }).state;
                updateSnapshot({
                  call: next.state,
                  action: nextAction,
                  routeInfo: route,
                  error: null,
                });
                if (session.actionsSupported) {
                  sendControlFrame(session, {
                    kind: "visibility",
                    callId: next.state.lifecycle.callId,
                    epoch: next.state.lifecycle.epoch,
                    state: getVisibilityForAppState(getAppState()),
                  } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
                }
                sendControlFrame(session, {
                  kind: "mute",
                  callId: next.state.lifecycle.callId,
                  epoch: next.state.lifecycle.epoch,
                  muted: next.state.localMuted,
                } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
              })
              .catch((err: unknown) => {
                void session.controller.stop().catch(() => {});
                if (
                  !isCurrentSession() ||
                  session.pendingResumeToken !== resumeToken ||
                  session.nativeStartSeq !== startSeq
                ) {
                  return;
                }
                session.pendingResumeToken = null;
                session.awaitingResumedStart = false;
                session.captureArmed = false;
                if (
                  snapshot.call.lifecycle.kind === "suspended" &&
                  session.socket.readyState === WS_OPEN
                ) {
                  sendControlFrame(session, {
                    kind: "suspend",
                    callId: snapshot.call.lifecycle.callId,
                    epoch: snapshot.call.lifecycle.epoch,
                    reason: "interruption",
                  } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
                }
                updateSnapshot({
                  error: {
                    code: classifyStartFailureCode(err),
                    ...(err instanceof Error && err.message ? { message: err.message } : {}),
                  },
                });
              });
            return;
          }

          if (frame.event.type === "suspended") {
            const isDelayedSuspendEcho =
              snapshot.call.lifecycle.kind === "suspended" &&
              session.pendingResumeToken !== null &&
              !session.awaitingResumedStart;
            if (!isDelayedSuspendEcho) {
              session.pendingResumeToken = null;
              session.awaitingResumedStart = false;
              session.captureArmed = false;
              session.nativeStartSeq += 1;
              session.generationMeta.clear();
              void session.controller.stop().catch(() => {});
            }
          }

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
              locked: getAppState() !== "active",
            }).state;
          }

          let nextCaptions = snapshot.captions;
          let sealedActiveClauseToFinalize: {
            readonly generation: number;
            readonly genState: GenerationPlayoutState;
            readonly clause: PlayoutClauseEntry;
          } | null = null;
          if (frame.event.type === "heard") {
            nextCaptions = appendBoundedHubCallCaption(nextCaptions, {
              id: `${frame.event.epoch}:heard:${frame.event.utteranceId}`,
              speaker: "user",
              speakerLabel: "",
              text: frame.event.text,
              final: frame.event.final,
            });
          } else if (frame.event.type === "turn.started" && !socket.native) {
            session.generationMeta.set(frame.event.generation, {
              turnId: frame.event.turnId,
              activeClause: null,
              queuedClauses: [],
              receivingClause: null,
              knownTextClauseSeqs: [],
              priorClausesPlayedMs: 0,
            });
          } else if (frame.event.type === "turn.text") {
            if (!socket.native) {
              const genState = getOrCreateGenerationPlayout(
                session,
                frame.event.generation,
                frame.event.turnId,
              );
              if (frame.event.clauseSeq !== undefined) {
                if (
                  genState.receivingClause !== null &&
                  genState.receivingClause.clauseSeq === undefined
                ) {
                  genState.receivingClause.clauseSeq = frame.event.clauseSeq;
                } else {
                  genState.knownTextClauseSeqs.push(frame.event.clauseSeq);
                }
              }
            }
            nextCaptions = appendBoundedHubCallCaption(nextCaptions, {
              id: `${frame.event.epoch}:turn:${frame.event.turnId}:${frame.event.seq}`,
              speaker: "hub",
              speakerLabel: target.hubName,
              text: frame.event.text,
              final: true,
            });
          } else if (frame.event.type === "turn.audio_end" && !socket.native) {
            const genState = getOrCreateGenerationPlayout(
              session,
              frame.event.generation,
              frame.event.turnId,
            );
            if (genState.receivingClause !== null) {
              const sealedClause = genState.receivingClause;
              sealedClause.clauseSeq = frame.event.clauseSeq;
              sealedClause.audioEnded = true;
              genState.receivingClause = null;
              if (
                genState.activeClause === sealedClause &&
                sealedClause.nativeDrainedWhileStreaming &&
                sealedClause.chunks.length === 0
              ) {
                sealedActiveClauseToFinalize = {
                  generation: frame.event.generation,
                  genState,
                  clause: sealedClause,
                };
              }
            }
            const knownIdx = genState.knownTextClauseSeqs.indexOf(frame.event.clauseSeq);
            if (knownIdx >= 0) {
              genState.knownTextClauseSeqs.splice(knownIdx, 1);
            }
          }

          for (const effect of next.effects) {
            if (!socket.native && effect.type === "flush_output_buffer") {
              clearGenerationPlayoutUpTo(session, Math.max(1, next.state.cancelledGeneration));
              void session.controller
                .cancelPlayout(Math.max(1, next.state.cancelledGeneration))
                .catch(() => {});
            }
          }

          updateSnapshot({
            call: next.state,
            action: nextAction,
            captions: nextCaptions,
          });
          if (
            sealedActiveClauseToFinalize !== null &&
            snapshot.call.lifecycle.kind === "live" &&
            sealedActiveClauseToFinalize.generation > snapshot.call.cancelledGeneration &&
            sealedActiveClauseToFinalize.genState.activeClause ===
              sealedActiveClauseToFinalize.clause
          ) {
            finalizeDrainedClause(
              session,
              sealedActiveClauseToFinalize.generation,
              sealedActiveClauseToFinalize.genState,
              sealedActiveClauseToFinalize.clause,
              sealedActiveClauseToFinalize.clause.lastNativePlayedMs ?? 0,
            );
          }
          return;
        }
      }
    }

    const bytes = toUint8Array(event.data);
    if (bytes !== null) {
      const decoded = decodeProjectHubVoiceBinaryFrame(bytes, "downlink_mp3");
      if (!decoded.ok) return;
      const accepted = acceptProjectHubCallDownlinkChunk(snapshot.call, {
        epoch: decoded.frame.epoch,
        generation: decoded.frame.streamId,
        seq: decoded.frame.seq,
      });
      if (!accepted.accepted) return;
      updateSnapshot({ call: accepted.state });

      const generation = decoded.frame.streamId;
      const turnId =
        accepted.state.playback.kind === "playing" &&
        accepted.state.playback.generation === generation
          ? accepted.state.playback.turnId
          : `turn-${generation}`;
      const genState = getOrCreateGenerationPlayout(session, generation, turnId);
      let clause = genState.receivingClause;
      if (clause === null) {
        const nextKnownSeq = genState.knownTextClauseSeqs.shift();
        clause = {
          clauseSeq: nextKnownSeq,
          chunks: [],
          audioEnded: false,
          enqueuedAny: false,
          nativeDrainedWhileStreaming: false,
        };
        genState.receivingClause = clause;
        if (genState.activeClause === null) {
          genState.activeClause = clause;
        } else {
          genState.queuedClauses.push(clause);
        }
      }
      clause.nativeDrainedWhileStreaming = false;
      clause.chunks.push({ seq: decoded.frame.seq, payload: decoded.frame.payload });
      if (genState.activeClause === clause) {
        pumpActiveClauseChunks(session, generation, clause);
      }
    }
  };

  socket.onerror = () => {
    if (!isCurrentSession()) return;
    updateSnapshot({ error: { code: "network" } });
  };

  socket.onclose = () => {
    if (!isCurrentSession()) return;
    if (snapshot.call.lifecycle.kind === "suspended") {
      // Preserve suspended state so foreground Resume can re-acquire a fresh grant & media WS,
      // while cancelling any in-flight same-socket resume and keeping native audio stopped.
      session.pendingResumeToken = null;
      session.awaitingResumedStart = false;
      session.captureArmed = false;
      session.nativeStartSeq += 1;
      void session.controller.stop().catch(() => {});
      if (session.heartbeatTimer !== null) {
        clearInterval(session.heartbeatTimer);
        session.heartbeatTimer = null;
      }
      updateSnapshot({ socketDisconnected: true });
      return;
    }
    if (snapshot.call.lifecycle.kind !== "ended" && snapshot.call.lifecycle.kind !== "idle") {
      void endHubCall("disconnected");
    }
  };
}

export async function startConsentedHubCall(input: {
  readonly target: HubCallTarget;
  readonly speech: ProjectHubVoiceSpeechConfig;
  readonly deps: HubCallRuntimeDeps;
}): Promise<void> {
  const mergedDeps: HubCallRuntimeDeps = {
    ...input.deps,
    ...testAdapters,
  };

  nextAttemptId += 1;
  const attemptId = nextAttemptId;
  currentAttemptId = attemptId;

  const teardownGuard = createTeardownForegroundGuard(attemptId, mergedDeps);
  const priorSession = detachActiveSessionSync(true);
  cleanupPendingSetup = teardownGuard.dispose;
  const pendingConnect = transitionProjectHubCallState(INITIAL_PROJECT_HUB_CALL_STATE, {
    type: "connect",
    callId: `pending-${attemptId}`,
    epoch: 1,
    roster: [input.target.hubRef],
    startMuted: false,
  });

  updateSnapshot({
    target: input.target,
    call: pendingConnect.state,
    action: INITIAL_PROJECT_HUB_CALL_ACTION_STATE,
    captions: [],
    routeInfo: null,
    error: null,
    hasRepeatableClause: false,
    socketDisconnected: false,
  });

  try {
    await disposeDetachedSession(priorSession);
  } finally {
    teardownGuard.dispose();
  }
  if (teardownGuard.isInterrupted()) {
    await teardownGuard.waitForAbort();
    return;
  }
  if (currentAttemptId !== attemptId) return;

  await openVoiceMediaSession({
    attemptId,
    target: input.target,
    speech: input.speech,
    deps: mergedDeps,
    preserveCaptions: false,
  });
}

export function toggleHubCallMute(): void {
  if (!isHubCallActive(snapshot.call)) return;
  const nextMuted = !snapshot.call.localMuted;
  const next = transitionProjectHubCallState(snapshot.call, {
    type: "capture.mute",
    muted: nextMuted,
  });
  updateSnapshot({ call: next.state });
  if (
    activeSession !== null &&
    next.state.lifecycle.kind === "live" &&
    activeSession.pendingResumeToken === null
  ) {
    if (!activeSession.socket.native)
      void activeSession.controller.setMuted(nextMuted).catch(() => {});
    sendControlFrame(activeSession, {
      kind: "mute",
      callId: next.state.lifecycle.callId,
      epoch: next.state.lifecycle.epoch,
      muted: nextMuted,
    } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
  }
}

/** Stops spoken audio immediately; never cancels any Coordinator or Board task. */
export async function interruptHubCallSpeaking(): Promise<void> {
  if (snapshot.call.lifecycle.kind !== "live" || activeSession === null) {
    return;
  }
  const generation = findActivePlayoutGeneration(activeSession);
  if (generation === null) return;
  await cancelPlaybackGeneration(activeSession, generation);
}

export function repeatHubCallLastClause(): void {
  if (snapshot.call.lifecycle.kind !== "live" || activeSession === null) return;
  sendControlFrame(activeSession, {
    kind: "repeat",
    callId: snapshot.call.lifecycle.callId,
    epoch: snapshot.call.lifecycle.epoch,
  } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
}

export async function setHubCallPreferSpeaker(preferSpeaker: boolean): Promise<void> {
  if (snapshot.preferSpeaker === preferSpeaker) return;
  updateSnapshot({ preferSpeaker });

  const session = activeSession;
  if (session === null || snapshot.call.lifecycle.kind !== "live") return;
  const routeKind = snapshot.routeInfo?.kind;
  // Do not force speaker when the user is on a private headset route (Bluetooth or wired).
  if (
    routeKind === "bluetoothHfp" ||
    routeKind === "bluetoothBle" ||
    routeKind === "wiredHeadset"
  ) {
    return;
  }
  const token = session.sessionToken;
  const attempt = currentAttemptId;
  const getAppState = resolveAppStateGetter(session.deps);

  const runRestart = async () => {
    if (
      currentAttemptId !== attempt ||
      activeSession?.sessionToken !== token ||
      snapshot.call.lifecycle.kind !== "live" ||
      getAppState() !== "active" ||
      snapshot.preferSpeaker !== preferSpeaker
    ) {
      return;
    }
    const currentRouteKind = snapshot.routeInfo?.kind;
    if (
      currentRouteKind === "bluetoothHfp" ||
      currentRouteKind === "bluetoothBle" ||
      currentRouteKind === "wiredHeadset"
    ) {
      return;
    }

    // Cancel any active or queued playout before restarting native duplex audio so ServerSpeechEngine
    // never stalls waiting for playout.drained on discarded audio buffers.
    const activePlayoutGen = findActivePlayoutGeneration(session);
    if (activePlayoutGen !== null) {
      await cancelPlaybackGeneration(session, activePlayoutGen);
      if (
        currentAttemptId !== attempt ||
        activeSession?.sessionToken !== token ||
        snapshot.call.lifecycle.kind !== "live" ||
        getAppState() !== "active" ||
        snapshot.preferSpeaker !== preferSpeaker
      ) {
        return;
      }
    }

    const startSeq = ++session.nativeStartSeq;
    session.captureArmed = false;
    try {
      const nextRoute = await session.controller.start({ preferSpeaker });
      const stillLiveInForeground =
        currentAttemptId === attempt &&
        activeSession?.sessionToken === token &&
        snapshot.call.lifecycle.kind === "live" &&
        getAppState() === "active";
      if (!stillLiveInForeground) {
        await session.controller.stop().catch(() => {});
        return;
      }
      if (session.nativeStartSeq !== startSeq || snapshot.preferSpeaker !== preferSpeaker) {
        return;
      }
      if (snapshot.call.localMuted) {
        await session.controller.setMuted(true).catch(() => {});
        const stillLiveAfterMute =
          currentAttemptId === attempt &&
          activeSession?.sessionToken === token &&
          snapshot.call.lifecycle.kind === "live" &&
          getAppState() === "active";
        if (!stillLiveAfterMute) {
          await session.controller.stop().catch(() => {});
          return;
        }
        if (session.nativeStartSeq !== startSeq || snapshot.preferSpeaker !== preferSpeaker) {
          return;
        }
      }
      session.captureArmed = true;
      updateSnapshot({ routeInfo: nextRoute });
    } catch (err) {
      if (
        currentAttemptId !== attempt ||
        activeSession?.sessionToken !== token ||
        session.nativeStartSeq !== startSeq
      ) {
        return;
      }
      updateSnapshot({
        error: {
          code: classifyStartFailureCode(err),
          ...(err instanceof Error && err.message ? { message: err.message } : {}),
        },
      });
    }
  };

  const chained = session.speakerRestartChain.then(runRestart, runRestart);
  session.speakerRestartChain = chained;
  await chained;
}

export async function resumeHubCall(): Promise<void> {
  if (snapshot.call.lifecycle.kind !== "suspended" || activeSession === null) return;
  const session = activeSession;
  if (session.pendingResumeToken !== null) return;
  const getAppState = resolveAppStateGetter(session.deps);
  if (getAppState() !== "active") {
    updateSnapshot({ error: { code: "background_start_forbidden" } });
    return;
  }

  const token = session.sessionToken;
  const resumeAttemptId = currentAttemptId;
  const { callId, epoch, reason } = snapshot.call.lifecycle;

  // If the WebSocket dropped while suspended (or network suspended), re-acquire a fresh grant + media WS.
  if (
    session.socket.native ||
    snapshot.socketDisconnected ||
    session.socket.readyState !== WS_OPEN ||
    reason === "network"
  ) {
    const target = session.target;
    const speech = session.speech;
    const deps = session.deps;
    const preserveMuted = snapshot.call.localMuted;

    nextAttemptId += 1;
    const reconnectAttemptId = nextAttemptId;
    currentAttemptId = reconnectAttemptId;
    const teardownGuard = createTeardownForegroundGuard(reconnectAttemptId, deps);
    const oldSession = detachActiveSessionSync(false);
    cleanupPendingSetup = teardownGuard.dispose;
    // Transition immediately to connecting (single-flight) while carrying mute intent and clearing stale Repeat.
    const pendingReconnect = transitionProjectHubCallState(INITIAL_PROJECT_HUB_CALL_STATE, {
      type: "connect",
      callId: `pending-${reconnectAttemptId}`,
      epoch: epoch + 1,
      roster: [target.hubRef],
      startMuted: preserveMuted,
    });
    updateSnapshot({
      call: pendingReconnect.state,
      action: INITIAL_PROJECT_HUB_CALL_ACTION_STATE,
      hasRepeatableClause: false,
      error: null,
      socketDisconnected: false,
    });

    try {
      await disposeDetachedSession(oldSession);
    } finally {
      teardownGuard.dispose();
    }
    if (teardownGuard.isInterrupted()) {
      await teardownGuard.waitForAbort();
      return;
    }
    if (currentAttemptId !== reconnectAttemptId) return;

    await openVoiceMediaSession({
      attemptId: reconnectAttemptId,
      target,
      speech,
      deps,
      resumeCallId: callId,
      preserveCaptions: true,
    });
    return;
  }

  // Same-socket foreground resume (single-flight): verify mic permission, send `resume` FIRST while
  // keeping native audio stopped, and start native duplex only after a matching foreground `resumed` arrives.
  const resumeToken = Symbol("hub-call-resume");
  session.pendingResumeToken = resumeToken;
  session.awaitingResumedStart = false;
  session.awaitingMicPermission = true;

  let permission: HubCallMicPermissionResult;
  try {
    permission = await resolveMicPermissionRequester(session.deps)();
  } catch {
    session.awaitingMicPermission = false;
    if (
      currentAttemptId !== resumeAttemptId ||
      activeSession?.sessionToken !== token ||
      session.pendingResumeToken !== resumeToken
    ) {
      return;
    }
    session.pendingResumeToken = null;
    updateSnapshot({ error: { code: "mic_unavailable" } });
    return;
  }
  session.awaitingMicPermission = false;
  if (
    currentAttemptId !== resumeAttemptId ||
    activeSession?.sessionToken !== token ||
    session.pendingResumeToken !== resumeToken
  ) {
    return;
  }
  if (!permission.granted) {
    session.pendingResumeToken = null;
    updateSnapshot({
      error: {
        code:
          permission.canAskAgain === false
            ? "mic_permission_denied_permanent"
            : "mic_permission_denied",
      },
    });
    return;
  }
  if (getAppState() !== "active") {
    session.pendingResumeToken = null;
    updateSnapshot({ error: { code: "background_start_forbidden" } });
    return;
  }
  if (
    snapshot.call.lifecycle.kind !== "suspended" ||
    snapshot.socketDisconnected ||
    session.socket.readyState !== WS_OPEN
  ) {
    session.pendingResumeToken = null;
    return;
  }

  session.awaitingHeartbeatAck = false;
  session.missedHeartbeats = 0;
  updateSnapshot({ error: null });
  sendControlFrame(session, {
    kind: "resume",
    callId,
    epoch,
  } as Omit<ProjectHubVoiceClientControlFrame, "seq">);
}

export async function confirmHubCallAction(input: {
  readonly proposalId: string;
  readonly voiceConfirm: (
    environmentId: EnvironmentId,
    payload: ProjectHubVoiceConfirmInput,
  ) => Promise<ProjectHubVoiceConfirmOutput>;
}): Promise<void> {
  const session = activeSession;
  if (session === null || snapshot.call.lifecycle.kind !== "live") return;
  const token = session.sessionToken;
  if (resolveAppStateGetter(session.deps)() !== "active" || session.continuity === "locked") return;
  const confirmAttemptId = currentAttemptId;
  const transition = transitionProjectHubCallActionState(snapshot.action, {
    type: "confirm_requested",
    proposalId: input.proposalId,
    deviceId: session.deviceId,
    nowMs: getNow(session.deps),
  });
  if (transition.state !== snapshot.action) {
    updateSnapshot({ action: transition.state });
  }
  if (!transition.accepted || transition.confirmInput === undefined) return;

  const confirmFn = testAdapters?.voiceConfirm ?? session.deps.voiceConfirm ?? input.voiceConfirm;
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

export function dismissHubCallAction(proposalId: string): void {
  const transition = transitionProjectHubCallActionState(snapshot.action, {
    type: "dismiss",
    proposalId,
    nowMs: getNow(activeSession?.deps ?? testAdapters ?? undefined),
  });
  if (transition.state !== snapshot.action) {
    updateSnapshot({ action: transition.state });
  }
  dispatchActionEffects(activeSession, transition.effects);
}

export function undoDismissHubCallAction(proposalId: string): void {
  const transition = transitionProjectHubCallActionState(snapshot.action, {
    type: "undo_dismiss",
    proposalId,
    nowMs: getNow(activeSession?.deps ?? testAdapters ?? undefined),
  });
  if (transition.state !== snapshot.action) {
    updateSnapshot({ action: transition.state });
  }
  dispatchActionEffects(activeSession, transition.effects);
}

export async function resetHubCallStoreForTests(): Promise<void> {
  testAdapters = null;
  stableDeviceId = null;
  clearActionExpiryTimer();
  nextAttemptId += 1;
  currentAttemptId = nextAttemptId;
  await teardownActiveSession(false);
  snapshot = INITIAL_SNAPSHOT;
  notify();
}
