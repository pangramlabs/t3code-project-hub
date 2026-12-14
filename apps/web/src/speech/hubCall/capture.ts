import type { ProjectHubVoiceSuspendReason } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { chooseRecordingMicrophone } from "../browserMicrophones";
import type { HubCallPlayout } from "./playout";
import workletUrl from "./worklet.ts?worker&url";
import type { HubCallVadOptions, HubCallWorkletCommand, HubCallWorkletEvent } from "./worklet";

const HubCallCaptureErrorCodeSchema = Schema.Literals([
  "mic_permission_denied",
  "mic_unavailable",
  "audio_worklet_failed",
]);
export type HubCallCaptureErrorCode = typeof HubCallCaptureErrorCodeSchema.Type;

export class HubCallCaptureError extends Schema.TaggedError<HubCallCaptureError>()(
  "HubCallCaptureError",
  {
    code: HubCallCaptureErrorCodeSchema,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export const isHubCallCaptureError = Schema.is(HubCallCaptureError);

export interface HubCallCaptureCallbacks {
  readonly onUtteranceStart: (utteranceId: number) => void;
  readonly onPcm16Frame: (utteranceId: number, bytes: Uint8Array) => void;
  readonly onUtteranceEnd: (utteranceId: number, reason: "endpoint" | "max_duration") => void;
  readonly onUtteranceAborted?: ((utteranceId: number) => void) | undefined;
  readonly onBargeInConfirmed: (generation: number, playedMs: number) => void;
  readonly onLevel?: ((rms: number, speech: boolean) => void) | undefined;
  readonly onSuspend: (reason: ProjectHubVoiceSuspendReason) => void;
  readonly onError: (error: HubCallCaptureError) => void;
}

export interface HubCallCaptureOptions {
  readonly playout: HubCallPlayout;
  readonly callbacks: HubCallCaptureCallbacks;
  readonly vadOptions?: HubCallVadOptions | undefined;
  readonly getMicrophoneId?: (() => Promise<string>) | undefined;
  readonly getUserMedia?:
    | ((constraints: MediaStreamConstraints) => Promise<MediaStream>)
    | undefined;
  readonly createAudioContext?: (() => AudioContext) | undefined;
  readonly workletModuleUrl?: string | undefined;
}

export interface HubCallCapture {
  readonly start: (startMuted?: boolean) => Promise<void>;
  readonly setMuted: (muted: boolean) => void;
  readonly setPlayoutActive: (active: boolean) => void;
  readonly suspend: (reason: ProjectHubVoiceSuspendReason) => Promise<void>;
  readonly resume: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}

function classifyMicError(error: unknown): HubCallCaptureError {
  if (isHubCallCaptureError(error)) return error;
  const name =
    typeof error === "object" && error !== null && "name" in error
      ? String((error as { readonly name?: unknown }).name)
      : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return new HubCallCaptureError({
      code: "mic_permission_denied",
      reason: "Microphone permission was denied. Allow microphone access to start a voice call.",
      cause: error,
    });
  }
  return new HubCallCaptureError({
    code: "mic_unavailable",
    reason: "Could not open the microphone for this voice call.",
    cause: error,
  });
}

async function openEchoCancelledMicrophone(
  microphoneId: string,
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>,
): Promise<MediaStream> {
  const baseAudio: MediaTrackConstraints = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: 1,
  };
  try {
    return await getUserMedia({
      audio: microphoneId ? { ...baseAudio, deviceId: { exact: microphoneId } } : baseAudio,
    });
  } catch (error) {
    const name =
      typeof error === "object" && error !== null && "name" in error
        ? String((error as { readonly name?: unknown }).name)
        : "";
    if (!microphoneId || (name !== "OverconstrainedError" && name !== "NotFoundError")) {
      throw classifyMicError(error);
    }
    try {
      return await getUserMedia({ audio: baseAudio });
    } catch (fallbackError) {
      throw classifyMicError(fallbackError);
    }
  }
}

export function createHubCallCapture(options: HubCallCaptureOptions): HubCallCapture {
  const { playout, callbacks } = options;
  let disposed = false;
  let suspended = false;
  let muted = false;
  let stream: MediaStream | null = null;
  let audioContext: AudioContext | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let cleanupListeners: Array<() => void> = [];

  const postWorklet = (command: HubCallWorkletCommand) => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
    workletNode?.port.postMessage(command);
  };

  const applyTrackEnabled = () => {
    const enabled = !muted && !suspended && !disposed;
    if (!stream) return;
    for (const track of stream.getTracks()) {
      track.enabled = enabled;
    }
  };

  const detachListeners = () => {
    for (const detach of cleanupListeners) {
      detach();
    }
    cleanupListeners = [];
  };

  const suspend = async (reason: ProjectHubVoiceSuspendReason) => {
    if (disposed || suspended) return;
    suspended = true;
    applyTrackEnabled();
    postWorklet({ type: "flush" });
    await playout.suspend();
    if (audioContext && audioContext.state === "running") {
      await audioContext.suspend().catch(() => {});
    }
    callbacks.onSuspend(reason);
  };

  const resume = async () => {
    if (disposed) return;
    suspended = false;
    applyTrackEnabled();
    postWorklet({ type: "mute", muted });
    if (audioContext && audioContext.state === "suspended") {
      await audioContext.resume().catch(() => {});
    }
    await playout.resume();
  };

  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    suspended = false;
    detachListeners();
    if (workletNode) {
      try {
        postWorklet({ type: "stop" });
      } catch {
        // Port may already be closed.
      }
      workletNode.port.onmessage = null;
      workletNode.disconnect();
      workletNode.port.close();
      workletNode = null;
    }
    sourceNode?.disconnect();
    sourceNode = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        track.stop();
      }
      stream = null;
    }
    if (audioContext) {
      const closing = audioContext;
      audioContext = null;
      if (closing.state !== "closed") {
        await closing.close().catch(() => {});
      }
    }
  };

  const handleWorkletEvent = (event: HubCallWorkletEvent) => {
    if (disposed || suspended) return;
    switch (event.type) {
      case "level":
        callbacks.onLevel?.(event.rms, event.speech);
        return;
      case "barge_in_duck":
        playout.duck();
        return;
      case "barge_in_restore":
        playout.restore();
        return;
      case "barge_in_confirmed": {
        const activeTurn = playout.getActiveTurn();
        if (activeTurn !== null) {
          const playedMs = playout.flush(activeTurn.generation);
          callbacks.onBargeInConfirmed(activeTurn.generation, playedMs);
        } else {
          playout.restore();
        }
        return;
      }
      case "speech_start":
        if (!muted) callbacks.onUtteranceStart(event.utteranceId);
        return;
      case "pcm16":
        if (!muted) callbacks.onPcm16Frame(event.utteranceId, event.bytes);
        return;
      case "speech_end":
        if (!muted) callbacks.onUtteranceEnd(event.utteranceId, event.reason);
        return;
      case "utterance_aborted":
        callbacks.onUtteranceAborted?.(event.utteranceId);
        return;
      case "stopped":
        return;
    }
  };

  const start = async (startMuted = false) => {
    if (disposed) {
      throw new HubCallCaptureError({
        code: "mic_unavailable",
        reason: "Call capture has already been closed.",
      });
    }
    muted = startMuted;
    suspended = false;

    const getUserMedia =
      options.getUserMedia ??
      ((constraints: MediaStreamConstraints) => {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new HubCallCaptureError({
            code: "mic_unavailable",
            reason: "Microphone capture is unavailable in this browser context.",
          });
        }
        return navigator.mediaDevices.getUserMedia(constraints);
      });

    const microphoneId = await (options.getMicrophoneId ?? chooseRecordingMicrophone)().catch(
      () => "",
    );
    const captured = await openEchoCancelledMicrophone(microphoneId, getUserMedia);
    if (disposed) {
      for (const track of captured.getTracks()) track.stop();
      return;
    }
    stream = captured;
    applyTrackEnabled();

    try {
      const ctx = options.createAudioContext ? options.createAudioContext() : new AudioContext();
      audioContext = ctx;
      await ctx.audioWorklet.addModule(options.workletModuleUrl ?? workletUrl);
      if (disposed) {
        await dispose();
        return;
      }
      const node = new AudioWorkletNode(ctx, "t3-hub-call-capture", {
        channelCount: 1,
        processorOptions: options.vadOptions,
      });
      workletNode = node;
      node.port.onmessage = ({ data }: MessageEvent<HubCallWorkletEvent>) => {
        if (data && typeof data === "object" && "type" in data) {
          handleWorkletEvent(data);
        }
      };
      node.onprocessorerror = () => {
        const err = new HubCallCaptureError({
          code: "audio_worklet_failed",
          reason: "Call audio processor encountered an error.",
        });
        callbacks.onError(err);
      };

      const source = ctx.createMediaStreamSource(captured);
      sourceNode = source;
      source.connect(node);
      // Processor outputs silence so connecting keeps the worklet graph scheduled without feedback.
      node.connect(ctx.destination);
      if (ctx.state === "suspended") {
        await ctx.resume();
      }
      if (muted) {
        postWorklet({ type: "mute", muted: true });
      }
      postWorklet({ type: "playout", active: playout.isPlaying() });

      // Watch audio route changes (disconnected mic / device switch) and hidden/minimized windows.
      for (const track of captured.getTracks()) {
        const onTrackEnded = () => {
          void suspend("route");
        };
        track.addEventListener("ended", onTrackEnded, { once: true });
        cleanupListeners.push(() => track.removeEventListener("ended", onTrackEnded));
      }

      if (typeof navigator !== "undefined" && navigator.mediaDevices?.addEventListener) {
        const onDeviceChange = () => {
          void suspend("route");
        };
        navigator.mediaDevices.addEventListener("devicechange", onDeviceChange);
        cleanupListeners.push(() =>
          navigator.mediaDevices.removeEventListener("devicechange", onDeviceChange),
        );
      }

      if (typeof document !== "undefined") {
        const onVisibilityChange = () => {
          if (document.visibilityState === "hidden") {
            void suspend("interruption");
          }
        };
        document.addEventListener("visibilitychange", onVisibilityChange);
        cleanupListeners.push(() =>
          document.removeEventListener("visibilitychange", onVisibilityChange),
        );
      }

      if (typeof window !== "undefined") {
        const onPageHide = () => {
          void suspend("interruption");
        };
        window.addEventListener("pagehide", onPageHide);
        cleanupListeners.push(() => window.removeEventListener("pagehide", onPageHide));
      }
    } catch (error) {
      await dispose();
      throw isHubCallCaptureError(error)
        ? error
        : new HubCallCaptureError({
            code: "audio_worklet_failed",
            reason: "Could not initialize call audio capture.",
            cause: error,
          });
    }
  };

  return {
    start,
    setMuted: (nextMuted) => {
      muted = nextMuted;
      applyTrackEnabled();
      postWorklet({ type: "mute", muted: nextMuted });
    },
    setPlayoutActive: (active) => {
      postWorklet({ type: "playout", active });
    },
    suspend,
    resume,
    dispose,
  };
}
