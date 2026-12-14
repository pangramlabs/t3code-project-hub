/** Wire & framing constants matching Program B1 (16 kHz mono signed PCM16). */
export const HUB_VOICE_AUDIO = {
  sampleRateHz: 16_000,
  channels: 1,
  bytesPerSample: 2,
  frameMs: 20,
  frameSamples: 320,
  frameBytes: 640,
  preRollMs: 200,
  preRollFrames: 10,
  preRollBytes: 6_400,
  maxUplinkBatchMs: 80,
  maxUplinkBatchFrames: 4,
  maxUplinkBatchSamples: 1_280,
  maxUplinkBatchBytes: 2_560,
  defaultEndpointQuietMs: 360,
  maxUtteranceMs: 45_000,
  defaultBargeInConfirmMs: 100,
  minBargeInConfirmMs: 80,
  maxBargeInConfirmMs: 120,
  defaultDuckGain: 0.15,
  defaultVadThresholdDbfs: -38,
} as const;

export type HubVoiceSuspendReason = "route" | "interruption";
export type HubVoicePlayoutFormat = "pcm16" | "mp3";
export type HubVoiceRouteKind =
  | "bluetoothHfp"
  | "bluetoothBle"
  | "wiredHeadset"
  | "earpiece"
  | "speaker"
  | "unknown";

export interface HubVoiceRouteInfo {
  readonly inputName: string;
  readonly outputName: string;
  readonly kind: HubVoiceRouteKind;
  readonly isPrivateRoute: boolean;
  readonly voiceProcessingActive: boolean;
}

export type HubVoiceSessionState =
  | { readonly phase: "idle" }
  | { readonly phase: "starting" }
  | { readonly phase: "live" }
  | { readonly phase: "suspended"; readonly reason: HubVoiceSuspendReason };

export type HubVoiceCaptureState =
  | { readonly kind: "muted" }
  | { readonly kind: "listening" }
  | {
      readonly kind: "utterance";
      readonly utteranceId: string;
      readonly durationMs: number;
      readonly quietMs: number;
    };

export type HubVoicePlayoutState =
  | { readonly kind: "quiet" }
  | { readonly kind: "playing"; readonly generation: number }
  | {
      readonly kind: "ducked";
      readonly generation: number;
      readonly candidateMs: number;
      readonly startedAtMs: number;
    };

export interface HubVoiceConfig {
  readonly vadThresholdDbfs?: number;
  readonly bargeInConfirmMs?: number;
  readonly endpointQuietMs?: number;
  readonly maxUtteranceMs?: number;
  readonly duckGain?: number;
  readonly preferSpeaker?: boolean;
  readonly allowBluetoothHfp?: boolean;
}

export interface HubVoicePlayoutChunk {
  readonly generation: number;
  readonly seq: number;
  readonly format: HubVoicePlayoutFormat;
  readonly data: Uint8Array;
}

export interface HubVoiceCaptureFrameEvent {
  readonly utteranceId: string;
  readonly seq: number;
  readonly pcm16: Uint8Array;
  readonly durationMs: number;
  readonly rmsDbfs: number;
  readonly isPreRoll: boolean;
}

export interface HubVoiceUtteranceEvent {
  readonly utteranceId: string;
  readonly reason: "started" | "endpoint" | "cap" | "muted" | "suspended" | "stopped";
  readonly durationMs: number;
}

export interface HubVoiceBargeInEvent {
  readonly kind: "ducked" | "confirmed" | "restored";
  readonly generation: number;
  readonly cutoffLatencyMs: number;
}

export interface HubVoicePlayoutDrainedEvent {
  readonly generation: number;
  readonly playedMs: number;
}

export interface HubVoiceSuspendedEvent {
  readonly reason: HubVoiceSuspendReason;
  readonly detail: string;
  readonly route?: HubVoiceRouteInfo;
}

export interface HubVoiceCapabilities {
  readonly available: boolean;
  readonly platform: "ios" | "android" | "unsupported";
  readonly voiceProcessing: boolean;
  readonly hardwareAec: boolean;
  readonly hardwareNs: boolean;
  readonly bluetoothHfp: boolean;
  readonly bluetoothBle: boolean;
}

export interface HubVoiceNativeEvents {
  readonly captureFrame: HubVoiceCaptureFrameEvent;
  readonly utterance: HubVoiceUtteranceEvent;
  readonly bargeIn: HubVoiceBargeInEvent;
  readonly playoutDrained: HubVoicePlayoutDrainedEvent;
  readonly routeChange: HubVoiceRouteInfo;
  readonly suspended: HubVoiceSuspendedEvent;
  readonly error: { readonly code: string; readonly message: string };
}

export interface HubVoiceNativeSubscription {
  remove(): void;
}

export interface HubVoiceNativeBridge {
  getCapabilities(): HubVoiceCapabilities;
  start(config: Required<HubVoiceConfig>): Promise<HubVoiceRouteInfo>;
  stop(): Promise<void>;
  setMuted(muted: boolean): Promise<void>;
  enqueuePlayout(
    generation: number,
    seq: number,
    format: HubVoicePlayoutFormat,
    data: Uint8Array,
  ): Promise<boolean>;
  cancelPlayout(generation: number): Promise<number>;
  getRouteInfo(): Promise<HubVoiceRouteInfo>;
  addListener<K extends keyof HubVoiceNativeEvents>(
    event: K,
    listener: (payload: HubVoiceNativeEvents[K]) => void,
  ): HubVoiceNativeSubscription;
}
