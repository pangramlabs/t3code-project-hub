import { msg, type M } from "gt-i18n";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import {
  type ProjectHubVoiceFallbackReason,
  PROJECT_HUB_VOICE_MEDIA_PATH,
  decodeProjectHubVoiceBinaryFrame,
  encodeProjectHubVoiceBinaryFrame,
  type ProjectHubVoiceCallEvent,
  type ProjectHubVoiceCapabilities,
  type ProjectHubVoiceHubRef,
  type ProjectHubVoiceSuspendReason,
} from "@t3tools/contracts/projectHub";
import * as Cause from "effect/Cause";
import type { AtomCommandResult } from "./state/runtime.ts";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import * as RemoteEnvironmentAuthorization from "./authorization/service.ts";
import type { PreparedConnection } from "./connection/model.ts";
import * as ManagedRelay from "./relay/managedRelay.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "./state/environmentHttpAuth.ts";

export { decodeProjectHubVoiceBinaryFrame, encodeProjectHubVoiceBinaryFrame };

export function supportsProjectHubVoice(caps?: ExecutionEnvironmentCapabilities): boolean {
  return caps?.projectHub === true && caps.projectHubVoiceV1 === true;
}

export type ProjectHubCallEndReason =
  | "user_ended"
  | "access_revoked"
  | "epoch_superseded"
  | "suspended_expired"
  | "protocol_error"
  | "disconnected";

export type ProjectHubCallLifecycleState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "connecting";
      readonly callId: string;
      readonly epoch: number;
      readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
    }
  | {
      readonly kind: "live";
      readonly callId: string;
      readonly epoch: number;
      readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
      readonly capabilities: ProjectHubVoiceCapabilities;
      readonly actionsSupported?: boolean | undefined;
    }
  | {
      readonly kind: "suspended";
      readonly callId: string;
      readonly epoch: number;
      readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
      readonly capabilities: ProjectHubVoiceCapabilities;
      readonly actionsSupported?: boolean | undefined;
      readonly reason: ProjectHubVoiceSuspendReason;
    }
  | {
      readonly kind: "ended";
      readonly callId: string | null;
      readonly epoch: number | null;
      readonly reason: ProjectHubCallEndReason;
    };

export type ProjectHubCallCaptureState =
  | { readonly kind: "muted" }
  | { readonly kind: "listening" }
  | { readonly kind: "utterance"; readonly utteranceId: number };

export type ProjectHubCallPlaybackState =
  | { readonly kind: "quiet" }
  | {
      readonly kind: "playing";
      readonly turnId: string;
      readonly generation: number;
      readonly speaker: ProjectHubVoiceHubRef;
    };

export interface ProjectHubCallState {
  readonly fallbackReason?: ProjectHubVoiceFallbackReason;
  readonly lifecycle: ProjectHubCallLifecycleState;
  readonly localMuted: boolean;
  readonly capture: ProjectHubCallCaptureState;
  readonly playback: ProjectHubCallPlaybackState;
  readonly cancelledGeneration: number;
  readonly lastServerSeq: number;
  readonly lastDownlinkAudioSeq: number;
}

export const INITIAL_PROJECT_HUB_CALL_STATE: ProjectHubCallState = {
  lifecycle: { kind: "idle" },
  localMuted: true,
  capture: { kind: "muted" },
  playback: { kind: "quiet" },
  cancelledGeneration: 0,
  lastServerSeq: 0,
  lastDownlinkAudioSeq: 0,
};

export type ProjectHubCallEffect =
  | { readonly type: "flush_input_buffer" }
  | { readonly type: "flush_output_buffer" }
  | { readonly type: "send_cancel"; readonly generation: number; readonly playedMs: number }
  | { readonly type: "close_media" };

export type ProjectHubCallAction =
  | {
      readonly type: "connect";
      readonly callId: string;
      readonly epoch: number;
      readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
      readonly fallbackReason?: ProjectHubVoiceFallbackReason | undefined;
      readonly startMuted?: boolean;
    }
  | {
      readonly type: "ready";
      readonly callId: string;
      readonly epoch: number;
      readonly capabilities: ProjectHubVoiceCapabilities;
      readonly roster: ReadonlyArray<ProjectHubVoiceHubRef>;
      readonly seq: number;
      readonly actionsSupported?: boolean | undefined;
    }
  | { readonly type: "server_event"; readonly event: ProjectHubVoiceCallEvent }
  | { readonly type: "capture.mute"; readonly muted: boolean }
  | { readonly type: "capture.utterance_started"; readonly utteranceId: number }
  | { readonly type: "capture.utterance_ended"; readonly utteranceId: number }
  | { readonly type: "playback.cancel"; readonly generation: number; readonly playedMs: number }
  | { readonly type: "suspend"; readonly reason: ProjectHubVoiceSuspendReason }
  | { readonly type: "resume" }
  | { readonly type: "end"; readonly reason: ProjectHubCallEndReason }
  | { readonly type: "reset" };

export interface ProjectHubCallTransition {
  readonly state: ProjectHubCallState;
  readonly effects: ReadonlyArray<ProjectHubCallEffect>;
}

const NO_EFFECTS: ReadonlyArray<ProjectHubCallEffect> = [];
const FLUSH_BOTH_EFFECTS: ReadonlyArray<ProjectHubCallEffect> = [
  { type: "flush_input_buffer" },
  { type: "flush_output_buffer" },
];
const END_EFFECTS: ReadonlyArray<ProjectHubCallEffect> = [
  { type: "flush_input_buffer" },
  { type: "flush_output_buffer" },
  { type: "close_media" },
];

export function canProjectHubCallTransmitAudio(state: ProjectHubCallState): boolean {
  return state.lifecycle.kind === "live" && !state.localMuted;
}

export function shouldAcceptProjectHubCallDownlinkChunk(
  state: ProjectHubCallState,
  epoch: number,
  generation: number,
  seq?: number,
): boolean {
  return (
    state.lifecycle.kind === "live" &&
    state.lifecycle.epoch === epoch &&
    generation > state.cancelledGeneration &&
    (seq === undefined || (Number.isInteger(seq) && seq > state.lastDownlinkAudioSeq))
  );
}

export function acceptProjectHubCallDownlinkChunk(
  state: ProjectHubCallState,
  chunk: {
    readonly epoch: number;
    readonly generation: number;
    readonly seq: number;
  },
): { readonly accepted: boolean; readonly state: ProjectHubCallState } {
  if (!shouldAcceptProjectHubCallDownlinkChunk(state, chunk.epoch, chunk.generation, chunk.seq)) {
    return { accepted: false, state };
  }
  return {
    accepted: true,
    state: {
      ...state,
      lastDownlinkAudioSeq: chunk.seq,
    },
  };
}

function suspendState(
  state: ProjectHubCallState,
  reason: ProjectHubVoiceSuspendReason,
  lastServerSeq: number,
): ProjectHubCallTransition {
  if (state.lifecycle.kind !== "live") {
    return { state, effects: NO_EFFECTS };
  }
  const cancelledGeneration =
    state.playback.kind === "playing"
      ? Math.max(state.cancelledGeneration, state.playback.generation)
      : state.cancelledGeneration;
  return {
    state: {
      lifecycle: {
        kind: "suspended",
        callId: state.lifecycle.callId,
        epoch: state.lifecycle.epoch,
        roster: state.lifecycle.roster,
        capabilities: state.lifecycle.capabilities,
        ...(state.lifecycle.actionsSupported === undefined
          ? {}
          : { actionsSupported: state.lifecycle.actionsSupported }),
        reason,
      },
      localMuted: state.localMuted,
      capture: state.localMuted ? { kind: "muted" } : { kind: "listening" },
      playback: { kind: "quiet" },
      cancelledGeneration,
      lastServerSeq,
      lastDownlinkAudioSeq: state.lastDownlinkAudioSeq,
    },
    effects: FLUSH_BOTH_EFFECTS,
  };
}

export function transitionProjectHubCallState(
  state: ProjectHubCallState,
  action: ProjectHubCallAction,
): ProjectHubCallTransition {
  switch (action.type) {
    case "reset": {
      if (state.lifecycle.kind === "idle") {
        return { state, effects: NO_EFFECTS };
      }
      return {
        state: INITIAL_PROJECT_HUB_CALL_STATE,
        effects: state.lifecycle.kind === "ended" ? NO_EFFECTS : END_EFFECTS,
      };
    }

    case "connect": {
      const hasPriorActiveMedia =
        state.lifecycle.kind === "connecting" ||
        state.lifecycle.kind === "live" ||
        state.lifecycle.kind === "suspended";
      return {
        state: {
          lifecycle: {
            kind: "connecting",
            callId: action.callId,
            epoch: action.epoch,
            roster: [...action.roster],
          },
          ...(action.fallbackReason ? { fallbackReason: action.fallbackReason } : {}),
          localMuted: action.startMuted === true,
          capture: action.startMuted ? { kind: "muted" } : { kind: "listening" },
          playback: { kind: "quiet" },
          cancelledGeneration: 0,
          lastServerSeq: 0,
          lastDownlinkAudioSeq: 0,
        },
        effects: hasPriorActiveMedia ? FLUSH_BOTH_EFFECTS : NO_EFFECTS,
      };
    }

    case "ready": {
      if (
        state.lifecycle.kind !== "connecting" ||
        state.lifecycle.callId !== action.callId ||
        state.lifecycle.epoch !== action.epoch
      ) {
        return { state, effects: NO_EFFECTS };
      }
      return {
        state: {
          ...state,
          lifecycle: {
            kind: "live",
            callId: action.callId,
            epoch: action.epoch,
            roster: [...action.roster],
            capabilities: action.capabilities,
            ...(action.actionsSupported === undefined
              ? {}
              : { actionsSupported: action.actionsSupported }),
          },
          lastServerSeq: Math.max(state.lastServerSeq, action.seq),
        },
        effects: NO_EFFECTS,
      };
    }

    case "capture.mute": {
      if (
        state.lifecycle.kind !== "connecting" &&
        state.lifecycle.kind !== "live" &&
        state.lifecycle.kind !== "suspended"
      ) {
        return { state, effects: NO_EFFECTS };
      }
      if (action.muted) {
        return {
          state: {
            ...state,
            localMuted: true,
            capture: { kind: "muted" },
          },
          effects: [{ type: "flush_input_buffer" }],
        };
      }
      if (!state.localMuted && state.capture.kind !== "muted") {
        return { state, effects: NO_EFFECTS };
      }
      return {
        state: {
          ...state,
          localMuted: false,
          capture: { kind: "listening" },
        },
        effects: NO_EFFECTS,
      };
    }

    case "capture.utterance_started": {
      if (state.lifecycle.kind !== "live" || state.localMuted) {
        return { state, effects: NO_EFFECTS };
      }
      return {
        state: {
          ...state,
          capture: { kind: "utterance", utteranceId: action.utteranceId },
        },
        effects: NO_EFFECTS,
      };
    }

    case "capture.utterance_ended": {
      if (state.capture.kind !== "utterance" || state.capture.utteranceId !== action.utteranceId) {
        return { state, effects: NO_EFFECTS };
      }
      return {
        state: {
          ...state,
          capture: { kind: "listening" },
        },
        effects: NO_EFFECTS,
      };
    }

    case "playback.cancel": {
      if (state.lifecycle.kind !== "live") {
        return { state, effects: NO_EFFECTS };
      }
      const nextCancelled = Math.max(state.cancelledGeneration, action.generation);
      const nextPlayback =
        state.playback.kind === "playing" && state.playback.generation <= nextCancelled
          ? ({ kind: "quiet" } as const)
          : state.playback;
      return {
        state: {
          ...state,
          playback: nextPlayback,
          cancelledGeneration: nextCancelled,
        },
        effects: [
          { type: "flush_output_buffer" },
          { type: "send_cancel", generation: action.generation, playedMs: action.playedMs },
        ],
      };
    }

    case "suspend": {
      return suspendState(state, action.reason, state.lastServerSeq);
    }

    case "resume": {
      if (state.lifecycle.kind !== "suspended") {
        return { state, effects: NO_EFFECTS };
      }
      return {
        state: {
          ...state,
          lifecycle: {
            kind: "live",
            callId: state.lifecycle.callId,
            epoch: state.lifecycle.epoch,
            roster: state.lifecycle.roster,
            capabilities: state.lifecycle.capabilities,
            ...(state.lifecycle.actionsSupported === undefined
              ? {}
              : { actionsSupported: state.lifecycle.actionsSupported }),
          },
        },
        effects: NO_EFFECTS,
      };
    }

    case "end": {
      if (state.lifecycle.kind === "ended") {
        return { state, effects: NO_EFFECTS };
      }
      const callId = state.lifecycle.kind === "idle" ? null : state.lifecycle.callId;
      const epoch = state.lifecycle.kind === "idle" ? null : state.lifecycle.epoch;
      return {
        state: {
          lifecycle: {
            kind: "ended",
            callId,
            epoch,
            reason: action.reason,
          },
          localMuted: true,
          capture: { kind: "muted" },
          playback: { kind: "quiet" },
          cancelledGeneration: state.cancelledGeneration,
          lastServerSeq: state.lastServerSeq,
          lastDownlinkAudioSeq: state.lastDownlinkAudioSeq,
        },
        effects: END_EFFECTS,
      };
    }

    case "server_event": {
      const event = action.event;
      if (state.lifecycle.kind !== "live" && state.lifecycle.kind !== "suspended") {
        return { state, effects: NO_EFFECTS };
      }
      if (event.callId !== state.lifecycle.callId || event.epoch !== state.lifecycle.epoch) {
        return { state, effects: NO_EFFECTS };
      }
      if (event.seq <= state.lastServerSeq) {
        return { state, effects: NO_EFFECTS };
      }

      switch (event.type) {
        case "suspended":
          return suspendState(state, event.reason, event.seq);

        case "resumed": {
          if (state.lifecycle.kind !== "suspended") {
            return { state: { ...state, lastServerSeq: event.seq }, effects: NO_EFFECTS };
          }
          const nextActionsSupported = event.actionsSupported ?? state.lifecycle.actionsSupported;
          return {
            state: {
              ...state,
              lifecycle: {
                kind: "live",
                callId: state.lifecycle.callId,
                epoch: state.lifecycle.epoch,
                roster: state.lifecycle.roster,
                capabilities: state.lifecycle.capabilities,
                ...(nextActionsSupported === undefined
                  ? {}
                  : { actionsSupported: nextActionsSupported }),
              },
              lastServerSeq: event.seq,
            },
            effects: NO_EFFECTS,
          };
        }

        case "capture": {
          const current = event.fallbackReason
            ? { ...state, fallbackReason: event.fallbackReason }
            : state;
          // Local mute intent is authoritative: delayed server capture events never override it.
          if (state.localMuted) {
            return {
              state: { ...current, lastServerSeq: event.seq },
              effects: NO_EFFECTS,
            };
          }
          const nextCapture: ProjectHubCallCaptureState =
            event.state === "muted"
              ? state.capture.kind === "utterance"
                ? state.capture
                : { kind: "muted" }
              : event.state === "listening"
                ? { kind: "listening" }
                : state.capture.kind === "utterance"
                  ? state.capture
                  : { kind: "listening" };
          return {
            state: {
              ...current,
              capture: nextCapture,
              lastServerSeq: event.seq,
            },
            effects: NO_EFFECTS,
          };
        }

        case "heard": {
          return {
            state: { ...state, lastServerSeq: event.seq },
            effects: NO_EFFECTS,
          };
        }

        case "turn.started": {
          if (state.lifecycle.kind !== "live" || event.generation <= state.cancelledGeneration) {
            return {
              state: { ...state, lastServerSeq: event.seq },
              effects: NO_EFFECTS,
            };
          }
          return {
            state: {
              ...state,
              playback: {
                kind: "playing",
                turnId: event.turnId,
                generation: event.generation,
                speaker: event.speaker,
              },
              lastServerSeq: event.seq,
            },
            effects: NO_EFFECTS,
          };
        }

        case "turn.text":
        case "turn.audio_end":
        case "action.proposed":
        case "action.cleared": {
          return {
            state: { ...state, lastServerSeq: event.seq },
            effects: NO_EFFECTS,
          };
        }

        case "turn.ended": {
          const nextCancelled =
            event.reason === "interrupted"
              ? Math.max(state.cancelledGeneration, event.generation)
              : state.cancelledGeneration;
          const clearsPlayback =
            state.playback.kind === "playing" &&
            ((state.playback.generation === event.generation &&
              state.playback.turnId === event.turnId) ||
              state.playback.generation <= nextCancelled);
          return {
            state: {
              ...state,
              playback: clearsPlayback ? { kind: "quiet" } : state.playback,
              cancelledGeneration: nextCancelled,
              lastServerSeq: event.seq,
            },
            effects:
              event.reason === "interrupted" &&
              (clearsPlayback || nextCancelled > state.cancelledGeneration)
                ? [{ type: "flush_output_buffer" }]
                : NO_EFFECTS,
          };
        }
      }
    }
  }
}

/** Resolves `/ws/project-hub/voice` relative to the prepared endpoint without baking any host. */
export function buildProjectHubVoiceMediaUrl(endpoint: string, wsTicket: string): string {
  const url = new URL(PROJECT_HUB_VOICE_MEDIA_PATH, endpoint);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("wsTicket", wsTicket);
  return url.toString();
}

/**
 * Mints a fresh `"media"` WebSocket ticket over authenticated HTTP and builds the voice media URL,
 * working uniformly across direct origin, Tailscale Serve, and T3 Connect tunnel.
 */
export const getProjectHubVoiceMediaUrl = Effect.fn("clientRuntime.projectHubCall.getMediaUrl")(
  function* (prepared: PreparedConnection) {
    let endpoint = prepared.httpBaseUrl;
    const { ticket } = yield* executeAuthenticatedEnvironmentHttpRequest({
      group: "auth",
      prepared,
      signer: yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner),
      remoteAuthorization: yield* Effect.serviceOption(
        RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
      ),
      method: "POST",
      url: (urls) => {
        endpoint = urls.webSocketTicketFor({ params: { use: "media" } });
        return endpoint;
      },
      timeoutMs: 30_000,
      // Media credentials never follow a redirect to another host.
      requestInit: { redirect: "error" },
      request: ({ client, headers }) =>
        client.webSocketTicketFor({ headers, params: { use: "media" } }),
    });
    return buildProjectHubVoiceMediaUrl(endpoint, Redacted.value(ticket));
  },
);

export const voiceCallCopy = {
  realtime: "OpenAI Realtime",
  engine: msg("Call engine"),
  cascade: msg("Cascade"),
  cost: msg("OpenAI bills your API key for Realtime calls up to the Hub limit."),
  consent: msg(
    "Send call audio to OpenAI and allow the listed destinations for Cascade fallback? Remember this choice on this device.",
  ),
  revoke: msg("Reset call consent"),
  minutes: msg("Realtime minutes per call"),
  usd: msg("Realtime USD per call"),
  invalid: msg("Enter two numbers greater than zero."),
  saveFailed: msg("Could not save limits."),
  allowed: msg("Allowed"),
  declined: msg("Declined"),
  notAsked: msg("Not asked"),
  denied: msg("Could not save limits. Use a signed-in web, desktop or mobile app."),
  storage: msg("Could not save call consent."),
};

export const voiceFallbackCopy = {
  budget: msg("Call budget reached"),
  capture: msg("Audio capture failed"),
  "capture-limit": msg("Audio capture limit reached"),
  configuration: msg("Realtime setup failed"),
  fidelity: msg("Audio quality too low"),
  metering: msg("Usage tracking unavailable"),
  "missing-key": msg("OpenAI key missing"),
  "output-limit": msg("Reply limit reached"),
  "paid-call-active": msg("Another paid call is active"),
  protocol: msg("Invalid Realtime response"),
  quota: msg("OpenAI quota reached"),
  rollover: msg("Session limit reached"),
  timeout: msg("Realtime timed out"),
  transport: msg("Connection lost"),
  unsolicited: msg("Unexpected reply"),
  vendor: msg("OpenAI unavailable"),
} satisfies Record<ProjectHubVoiceFallbackReason, string>;

export function callEngineDetail(call: ProjectHubCallState, resolve: M) {
  const { lifecycle, fallbackReason } = call;
  if (lifecycle.kind !== "live" && lifecycle.kind !== "suspended") return null;
  if (fallbackReason)
    return resolve(voiceCallCopy.cascade) + " · " + resolve(voiceFallbackCopy[fallbackReason]);
  return lifecycle.capabilities.engine === "openai-realtime"
    ? voiceCallCopy.realtime
    : resolve(voiceCallCopy.cascade);
}

export function consentChoiceCopy(choice: boolean | null) {
  return choice === null
    ? voiceCallCopy.notAsked
    : choice
      ? voiceCallCopy.allowed
      : voiceCallCopy.declined;
}

export function callConsentGate(
  consentId: string | null,
  decision: boolean | null,
  store: ReturnType<typeof createCallConsentStore>,
  failedConsent: string | null,
  setFailedConsent: (id: string | null) => void,
) {
  const storageError = consentId !== null && failedConsent === consentId && decision === null;
  return {
    storageError,
    needsChoice: consentId !== null && decision === null && !storageError,
    chooseRealtime(allow: boolean) {
      if (consentId) setFailedConsent(store.set(consentId, allow) ? null : consentId);
    },
    consentGrant(envId: string) {
      return decision === true && consentId === envId && store.get(envId) === true
        ? { consentOpenAIRealtimeAndCascade: true }
        : {};
    },
  };
}

export function createCallConsentStore(
  read: (key: string) => string | null,
  write: (key: string, value: string) => void,
) {
  const listeners = new Set<() => void>();
  const keyFor = (id: string) => "t3.call.v1." + encodeURIComponent(id);
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get(id: string) {
      try {
        const value = read(keyFor(id));
        return value === "allow" ? true : value === "deny" ? false : null;
      } catch {
        return null;
      }
    },
    set(id: string, choice: boolean | null) {
      try {
        write(keyFor(id), choice === null ? "" : choice ? "allow" : "deny");
      } catch {
        return false;
      }
      for (const listener of listeners) listener();
      return true;
    },
  };
}

export function parseCallLimits(minutes: string, usd: string) {
  const voiceCallMinutes = Number(minutes.replace(",", "."));
  const voiceCallUsd = Number(usd.replace(",", "."));
  return [voiceCallMinutes, voiceCallUsd].every((n) => Number.isFinite(n) && n > 0)
    ? { voiceCallMinutes, voiceCallUsd }
    : null;
}

export async function saveCallLimits(
  minutes: string,
  usd: string,
  save: (
    limits: NonNullable<ReturnType<typeof parseCallLimits>>,
  ) => Promise<AtomCommandResult<unknown, unknown>>,
) {
  const limits = parseCallLimits(minutes, usd);
  if (!limits) return voiceCallCopy.invalid;
  const result = await save(limits);
  if (result._tag === "Success") return null;
  const error = Cause.squash(result.cause);
  return typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    (error._tag === "ProjectHubValidationError" || error._tag === "ProjectHubRequestError") &&
    "field" in error &&
    (error.field === "voiceCallMinutes" || error.field === "voiceCallUsd")
    ? voiceCallCopy.denied
    : voiceCallCopy.saveFailed;
}
