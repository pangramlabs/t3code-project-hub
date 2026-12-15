import * as Schema from "effect/Schema";
import { requireOptionalNativeModule } from "expo";
import { AppState, type AppStateStatus } from "react-native";

import {
  acquireAudioSession,
  activateAudioSession,
  releaseAudioSession,
  type AudioSessionToken,
} from "../../../src/lib/audioSession.ts";
import { resolveHubVoiceConfig } from "./duplexStateMachine.ts";
import type {
  HubVoiceCapabilities,
  HubVoiceConfig,
  HubVoiceNativeBridge,
  HubVoiceNativeEvents,
  HubVoiceNativeSubscription,
  HubVoicePlayoutChunk,
  HubVoiceRouteInfo,
  HubVoiceSessionState,
  HubVoiceSuspendedEvent,
  HubVoiceSuspendReason,
} from "./T3HubVoice.types.ts";

const UNAVAILABLE_CAPABILITIES: HubVoiceCapabilities = {
  available: false,
  platform: "unsupported",
  voiceProcessing: false,
  hardwareAec: false,
  hardwareNs: false,
  bluetoothHfp: false,
  bluetoothBle: false,
};

export interface HubVoiceAudioSessionArbiter {
  acquire(
    onCancel: () => void | Promise<void>,
    onRelease: () => void | Promise<void>,
  ): AudioSessionToken | { readonly released: boolean };
  activate(token: unknown): Promise<boolean>;
  release(token: unknown): Promise<void>;
}

const defaultArbiter: HubVoiceAudioSessionArbiter = {
  acquire: (onCancel, onRelease) => acquireAudioSession("duplex", onCancel, onRelease),
  activate: (token) => activateAudioSession(token as AudioSessionToken),
  release: (token) => releaseAudioSession(token as AudioSessionToken),
};

export class HubVoiceUnavailableError extends Schema.TaggedError<HubVoiceUnavailableError>()(
  "HubVoiceUnavailableError",
  { detail: Schema.optional(Schema.String) },
) {
  readonly code = "HUB_VOICE_UNAVAILABLE";
  override get message(): string {
    return this.detail ?? "Native T3HubVoice module is unavailable on this platform or build.";
  }
}

export class HubVoiceBackgroundStartError extends Schema.TaggedError<HubVoiceBackgroundStartError>()(
  "HubVoiceBackgroundStartError",
  {},
) {
  readonly code = "HUB_VOICE_BACKGROUND_START_FORBIDDEN";
  override get message(): string {
    return "Cannot start hub voice microphone from the background; foreground opt-in is required.";
  }
}

function defaultNativeBridge(): HubVoiceNativeBridge | null {
  return typeof requireOptionalNativeModule === "function"
    ? requireOptionalNativeModule<HubVoiceNativeBridge>("T3HubVoice")
    : null;
}

export function getHubVoiceCapabilities(
  bridge: HubVoiceNativeBridge | null = defaultNativeBridge(),
): HubVoiceCapabilities {
  if (!bridge) return UNAVAILABLE_CAPABILITIES;
  try {
    return bridge.getCapabilities();
  } catch {
    return UNAVAILABLE_CAPABILITIES;
  }
}

export function isHubVoiceAvailable(
  bridge: HubVoiceNativeBridge | null = defaultNativeBridge(),
): boolean {
  return getHubVoiceCapabilities(bridge).available;
}

export interface HubVoiceController {
  readonly isAvailable: boolean;
  readonly capabilities: HubVoiceCapabilities;
  getState(): HubVoiceSessionState;
  getRouteInfo(): Promise<HubVoiceRouteInfo | null>;
  start(config?: HubVoiceConfig): Promise<HubVoiceRouteInfo>;
  stop(): Promise<void>;
  setMuted(muted: boolean): Promise<void>;
  enqueuePlayout(chunk: HubVoicePlayoutChunk): Promise<boolean>;
  cancelPlayout(generation: number): Promise<number>;
  addListener<K extends keyof HubVoiceNativeEvents>(
    event: K,
    listener: (payload: HubVoiceNativeEvents[K]) => void,
  ): HubVoiceNativeSubscription;
}

function isTerminalNativeError(code: string): boolean {
  return (
    code === "CAPTURE_READ_ERROR" ||
    code.startsWith("CAPTURE_") ||
    code.startsWith("SESSION_") ||
    code.startsWith("ENGINE_") ||
    code.startsWith("FATAL")
  );
}

export function createHubVoiceController(
  options: {
    readonly nativeBridge?: HubVoiceNativeBridge | null;
    readonly audioSession?: HubVoiceAudioSessionArbiter;
    readonly getAppState?: () => AppStateStatus;
  } = {},
): HubVoiceController {
  const bridge = options.nativeBridge !== undefined ? options.nativeBridge : defaultNativeBridge();
  const audioSession = options.audioSession ?? defaultArbiter;
  const getAppState = options.getAppState ?? (() => AppState.currentState);
  const capabilities = getHubVoiceCapabilities(bridge);

  interface ActiveSession {
    readonly id: number;
    readonly token: unknown;
    suspendedSub: HubVoiceNativeSubscription | null;
    errorSub: HubVoiceNativeSubscription | null;
    suspendedReason: HubVoiceSuspendReason | null;
    cancelled: boolean;
    nativeStarted: boolean;
    nativeStartPromise: Promise<unknown> | null;
    teardownPromise: Promise<void> | null;
  }

  let nextSessionId = 0;
  let activeSession: ActiveSession | null = null;
  let state: HubVoiceSessionState = { phase: "idle" };
  let opChain: Promise<void> = Promise.resolve();
  const suspendedListeners = new Set<(payload: HubVoiceSuspendedEvent) => void>();

  const emitSuspended = (payload: HubVoiceSuspendedEvent) => {
    for (const listener of Array.from(suspendedListeners)) {
      try {
        listener(payload);
      } catch {
        // Listener errors must never break audio session teardown.
      }
    }
  };

  const serialize = <T>(op: () => Promise<T>): Promise<T> => {
    const result = opChain.then(op);
    opChain = result.then(
      () => {},
      () => {},
    );
    return result;
  };

  // Direct per-session teardown avoids re-entering serialize(), preventing deadlocks when
  // audioSession preemption cancels an active/starting session while a restart is queued.
  const teardownSession = (session: ActiveSession, preempted = false): Promise<void> => {
    if (session.teardownPromise) return session.teardownPromise;
    session.cancelled = true;
    session.suspendedSub?.remove();
    session.suspendedSub = null;
    session.errorSub?.remove();
    session.errorSub = null;
    if (preempted && activeSession?.id === session.id) {
      session.suspendedReason = "interruption";
      state = { phase: "suspended", reason: "interruption" };
    }
    const run = (async () => {
      if (session.nativeStartPromise) {
        await session.nativeStartPromise.catch(() => {});
      }
      try {
        await audioSession.release(session.token);
      } finally {
        if (activeSession?.id === session.id) {
          activeSession = null;
          state = preempted ? { phase: "suspended", reason: "interruption" } : { phase: "idle" };
        }
      }
    })();
    session.teardownPromise = run;
    return run;
  };

  const stop = (): Promise<void> => {
    if (activeSession) activeSession.cancelled = true;
    return serialize(async () => {
      if (!activeSession) {
        state = { phase: "idle" };
        return;
      }
      await teardownSession(activeSession);
    });
  };

  return {
    isAvailable: capabilities.available,
    capabilities,
    getState: () => state,
    getRouteInfo: async () => (bridge && capabilities.available ? bridge.getRouteInfo() : null),
    start(config?: HubVoiceConfig) {
      if (!bridge || !capabilities.available) {
        return Promise.reject(new HubVoiceUnavailableError({}));
      }
      if (getAppState() !== "active") {
        return Promise.reject(new HubVoiceBackgroundStartError({}));
      }
      return serialize(async () => {
        if (getAppState() !== "active") throw new HubVoiceBackgroundStartError({});
        if (activeSession) await teardownSession(activeSession);

        const sessionId = ++nextSessionId;
        state = { phase: "starting" };
        let session!: ActiveSession;
        const token = audioSession.acquire(
          () => {
            if (!session || session.cancelled) return Promise.resolve();
            const isPreempted = session.nativeStarted && activeSession?.id === session.id;
            const teardown = teardownSession(session, isPreempted);
            if (isPreempted) {
              emitSuspended({
                reason: "interruption",
                detail: "Audio session preempted by another audio owner.",
              });
            }
            return teardown;
          },
          async () => {
            if (session?.nativeStarted) await bridge.stop().catch(() => {});
          },
        );
        session = {
          id: sessionId,
          token,
          suspendedSub: null,
          errorSub: null,
          suspendedReason: null,
          cancelled: false,
          nativeStarted: false,
          nativeStartPromise: null,
          teardownPromise: null,
        };
        activeSession = session;

        try {
          const activated = await audioSession.activate(token);
          if (!activated || session.cancelled || activeSession?.id !== sessionId) {
            throw new Error("Audio session ownership was preempted before duplex start.");
          }
          if (getAppState() !== "active") {
            throw new HubVoiceBackgroundStartError({});
          }
          session.suspendedSub = bridge.addListener("suspended", (event) => {
            if (activeSession?.id === sessionId && !session.cancelled) {
              session.suspendedReason = event.reason;
              state = { phase: "suspended", reason: event.reason };
            }
          });
          session.errorSub = bridge.addListener("error", (event) => {
            if (
              activeSession?.id === sessionId &&
              !session.cancelled &&
              isTerminalNativeError(event.code)
            ) {
              void teardownSession(session);
            }
          });
          session.nativeStarted = true;
          const startPromise = bridge.start(resolveHubVoiceConfig(config));
          session.nativeStartPromise = startPromise;
          const route = await startPromise.finally(() => {
            session.nativeStartPromise = null;
          });
          if (session.cancelled || activeSession?.id !== sessionId) {
            throw new Error("Duplex session stopped during startup.");
          }
          state = session.suspendedReason
            ? { phase: "suspended", reason: session.suspendedReason }
            : { phase: "live" };
          return route;
        } catch (error) {
          await teardownSession(session);
          throw error;
        }
      });
    },
    stop,
    setMuted: async (muted) => {
      if (bridge && capabilities.available && activeSession !== null && state.phase !== "idle") {
        await bridge.setMuted(muted);
      }
    },
    enqueuePlayout: async (chunk) =>
      bridge && capabilities.available && activeSession !== null && state.phase === "live"
        ? bridge.enqueuePlayout(chunk.generation, chunk.seq, chunk.format, chunk.data)
        : false,
    cancelPlayout: async (generation) =>
      bridge && capabilities.available && activeSession !== null && state.phase !== "idle"
        ? bridge.cancelPlayout(generation)
        : 0,
    addListener: (event, listener) => {
      if (!bridge || !capabilities.available) return { remove() {} };
      const nativeSub = bridge.addListener(event, listener);
      if (event !== "suspended") return nativeSub;
      const suspendedListener = listener as (payload: HubVoiceSuspendedEvent) => void;
      suspendedListeners.add(suspendedListener);
      return {
        remove() {
          suspendedListeners.delete(suspendedListener);
          nativeSub.remove();
        },
      };
    },
  };
}
