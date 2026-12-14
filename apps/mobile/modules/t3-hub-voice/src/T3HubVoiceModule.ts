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
    onCancel: () => void,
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

  let state: HubVoiceSessionState = { phase: "idle" };
  let sessionToken: unknown = null;
  let suspendedSub: HubVoiceNativeSubscription | null = null;
  let stopping: Promise<void> | null = null;

  const stop = async (): Promise<void> => {
    if (stopping) return stopping;
    const token = sessionToken;
    sessionToken = null;
    suspendedSub?.remove();
    suspendedSub = null;
    state = { phase: "idle" };
    const run = token
      ? audioSession.release(token)
      : bridge
        ? bridge.stop().catch(() => {})
        : Promise.resolve();
    stopping = run;
    try {
      await run;
    } finally {
      if (stopping === run) stopping = null;
    }
  };

  return {
    isAvailable: capabilities.available,
    capabilities,
    getState: () => state,
    getRouteInfo: async () => (bridge && capabilities.available ? bridge.getRouteInfo() : null),
    async start(config?: HubVoiceConfig) {
      if (!bridge || !capabilities.available) throw new HubVoiceUnavailableError({});
      if (getAppState() === "background") throw new HubVoiceBackgroundStartError({});
      if (state.phase === "starting" || state.phase === "live") await stop();

      state = { phase: "starting" };
      const token = audioSession.acquire(
        () => void stop(),
        async () => {
          await bridge.stop().catch(() => {});
        },
      );
      sessionToken = token;
      try {
        if (!(await audioSession.activate(token)) || sessionToken !== token) {
          throw new Error("Audio session ownership was preempted before duplex start.");
        }
        suspendedSub = bridge.addListener("suspended", (event) => {
          if (sessionToken === token) state = { phase: "suspended", reason: event.reason };
        });
        const route = await bridge.start(resolveHubVoiceConfig(config));
        if (sessionToken !== token) {
          await bridge.stop().catch(() => {});
          throw new Error("Duplex session stopped during startup.");
        }
        state = { phase: "live" };
        return route;
      } catch (error) {
        await stop();
        throw error;
      }
    },
    stop,
    setMuted: async (muted) => {
      if (bridge && capabilities.available && state.phase !== "idle") await bridge.setMuted(muted);
    },
    enqueuePlayout: async (chunk) =>
      bridge && capabilities.available && state.phase === "live"
        ? bridge.enqueuePlayout(chunk.generation, chunk.seq, chunk.format, chunk.data)
        : false,
    cancelPlayout: async (generation) =>
      bridge && capabilities.available && state.phase !== "idle"
        ? bridge.cancelPlayout(generation)
        : 0,
    addListener: (event, listener) =>
      bridge && capabilities.available ? bridge.addListener(event, listener) : { remove() {} },
  };
}
