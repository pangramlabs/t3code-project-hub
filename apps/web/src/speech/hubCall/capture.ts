import { reserveCall, releaseCall } from "../recordingOwner";
import type { ProjectHubVoiceSuspendReason } from "@t3tools/contracts/projectHub";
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
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.code;
  }
}

export const isHubCallCaptureError = Schema.is(HubCallCaptureError);

export interface HubCallCaptureCallbacks {
  readonly onUtteranceStart: (utteranceId: number) => void;
  readonly onPcm16Frame: (utteranceId: number, bytes: Uint8Array) => void;
  readonly onUtteranceEnd: (utteranceId: number, reason: "endpoint" | "max_duration") => void;
  readonly onUtteranceAborted?: ((utteranceId: number) => void) | undefined;
  readonly onBargeInConfirmed: (generation: number, playedMs: number, clauseSeq?: number) => void;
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
  readonly flushUtterance?: (() => void) | undefined;
  readonly suspend: (reason: ProjectHubVoiceSuspendReason) => Promise<void>;
  readonly resume: () => Promise<boolean>;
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
      cause: error,
    });
  }
  return new HubCallCaptureError({
    code: "mic_unavailable",
    cause: error,
  });
}

function isDocumentHidden(): boolean {
  return (
    typeof document !== "undefined" &&
    (document.hidden === true || document.visibilityState === "hidden")
  );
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
  let lifecycleListeners: Array<() => void> = [];
  let trackListeners: Array<() => void> = [];
  let lifecycleRegistered = false;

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

  const detachTrackListeners = () => {
    for (const detach of trackListeners) {
      detach();
    }
    trackListeners = [];
  };

  const detachLifecycleListeners = () => {
    for (const detach of lifecycleListeners) {
      detach();
    }
    lifecycleListeners = [];
    lifecycleRegistered = false;
  };

  const stopMediaStream = (target: MediaStream | null) => {
    if (target === null) return;
    for (const track of target.getTracks()) {
      track.stop();
    }
  };

  const stopStream = () => {
    detachTrackListeners();
    sourceNode?.disconnect();
    sourceNode = null;
    if (stream) {
      stopMediaStream(stream);
      stream = null;
    }
  };

  const getUserMedia =
    options.getUserMedia ??
    ((constraints: MediaStreamConstraints) => {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new HubCallCaptureError({ code: "mic_unavailable" });
      }
      return navigator.mediaDevices.getUserMedia(constraints);
    });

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

  const registerLifecycleListeners = () => {
    if (lifecycleRegistered) return;
    lifecycleRegistered = true;

    if (typeof navigator !== "undefined" && navigator.mediaDevices?.addEventListener) {
      const onDeviceChange = () => {
        void suspend("route");
      };
      navigator.mediaDevices.addEventListener("devicechange", onDeviceChange);
      lifecycleListeners.push(() =>
        navigator.mediaDevices.removeEventListener("devicechange", onDeviceChange),
      );
    }

    if (typeof document !== "undefined") {
      const onVisibilityChange = () => {
        if (isDocumentHidden()) {
          void suspend("interruption");
        }
      };
      document.addEventListener("visibilitychange", onVisibilityChange);
      lifecycleListeners.push(() =>
        document.removeEventListener("visibilitychange", onVisibilityChange),
      );
    }

    if (typeof window !== "undefined") {
      const onPageHide = () => {
        void suspend("interruption");
      };
      window.addEventListener("pagehide", onPageHide);
      lifecycleListeners.push(() => window.removeEventListener("pagehide", onPageHide));
    }
  };

  const needsFreshStream = (): boolean => {
    if (stream === null) return true;
    const tracks = stream.getTracks();
    if (tracks.length === 0) return true;
    return tracks.some((track) => track.readyState === "ended");
  };

  const attachStreamToWorklet = (
    captured: MediaStream,
    ctx: AudioContext,
    node: AudioWorkletNode,
  ) => {
    stopStream();
    stream = captured;
    applyTrackEnabled();
    const source = ctx.createMediaStreamSource(captured);
    sourceNode = source;
    source.connect(node);
    for (const track of captured.getTracks()) {
      const onTrackEnded = () => {
        void suspend("route");
      };
      track.addEventListener("ended", onTrackEnded, { once: true });
      trackListeners.push(() => track.removeEventListener("ended", onTrackEnded));
    }
  };

  const acquireFreshMic = async (): Promise<MediaStream | null> => {
    const microphoneId = await (options.getMicrophoneId ?? chooseRecordingMicrophone)().catch(
      () => "",
    );
    if (disposed || suspended || isDocumentHidden()) {
      return null;
    }
    const captured = await openEchoCancelledMicrophone(microphoneId, getUserMedia);
    if (disposed || suspended || isDocumentHidden()) {
      for (const track of captured.getTracks()) track.stop();
      return null;
    }
    return captured;
  };

  const ensureWorkletContext = async (): Promise<{
    readonly ctx: AudioContext;
    readonly node: AudioWorkletNode;
  } | null> => {
    if (audioContext !== null && workletNode !== null) {
      return { ctx: audioContext, node: workletNode };
    }
    const ctx = options.createAudioContext ? options.createAudioContext() : new AudioContext();
    audioContext = ctx;
    try {
      await ctx.audioWorklet.addModule(options.workletModuleUrl ?? workletUrl);
      if (disposed) {
        return null;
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
        callbacks.onError(new HubCallCaptureError({ code: "audio_worklet_failed" }));
      };
      // Processor outputs silence so connecting keeps the worklet graph scheduled without feedback.
      node.connect(ctx.destination);
      return { ctx, node };
    } catch (error) {
      if (audioContext === ctx) {
        audioContext = null;
      }
      if (ctx.state !== "closed") {
        await ctx.close().catch(() => {});
      }
      throw error;
    }
  };

  const resume = async (): Promise<boolean> => {
    if (disposed) return false;
    if (isDocumentHidden()) {
      throw new HubCallCaptureError({ code: "mic_unavailable" });
    }
    const priorSuspended = suspended;
    // Temporarily clear suspended while reacquiring; any abort or failure restores suspended = true.
    suspended = false;
    let fresh: MediaStream | null = null;
    try {
      const needsFresh = needsFreshStream();
      fresh = needsFresh ? await acquireFreshMic() : null;
      if (disposed) {
        stopMediaStream(fresh);
        return false;
      }
      if (suspended || isDocumentHidden()) {
        stopMediaStream(fresh);
        suspended = true;
        applyTrackEnabled();
        return false;
      }
      if (needsFresh && fresh === null) {
        suspended = true;
        applyTrackEnabled();
        return false;
      }
      const pipeline = await ensureWorkletContext();
      if (disposed || pipeline === null) {
        stopMediaStream(fresh);
        return false;
      }
      if (suspended || isDocumentHidden()) {
        stopMediaStream(fresh);
        suspended = true;
        applyTrackEnabled();
        if (pipeline.ctx.state === "running") {
          await pipeline.ctx.suspend().catch(() => {});
        }
        return false;
      }
      if (fresh !== null) {
        attachStreamToWorklet(fresh, pipeline.ctx, pipeline.node);
        fresh = null;
      }
      if (pipeline.ctx.state === "suspended") {
        await pipeline.ctx.resume();
      }
      if (disposed || suspended || isDocumentHidden()) {
        if (!disposed && isDocumentHidden()) {
          suspended = true;
          applyTrackEnabled();
          if (pipeline.ctx.state === "running") {
            await pipeline.ctx.suspend().catch(() => {});
          }
        }
        return false;
      }
      applyTrackEnabled();
      postWorklet({ type: "mute", muted });
      postWorklet({ type: "playout", active: playout.isPlaying() });
      await playout.resume();
      if (disposed || suspended || isDocumentHidden()) {
        if (!disposed && isDocumentHidden()) {
          suspended = true;
          applyTrackEnabled();
          if (pipeline.ctx.state === "running") {
            await pipeline.ctx.suspend().catch(() => {});
          }
        }
        return false;
      }
      return true;
    } catch (error) {
      if (fresh !== null && fresh !== stream) {
        stopMediaStream(fresh);
      }
      suspended = priorSuspended || true;
      applyTrackEnabled();
      throw isHubCallCaptureError(error)
        ? error
        : new HubCallCaptureError({ code: "mic_unavailable", cause: error });
    }
  };

  const resetPipeline = async () => {
    suspended = false;
    detachLifecycleListeners();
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
    stopStream();
    if (audioContext) {
      const closing = audioContext;
      audioContext = null;
      if (closing.state !== "closed") {
        await closing.close().catch(() => {});
      }
    }
  };

  const dispose = async () => {
    releaseCall(options);
    if (disposed) return;
    disposed = true;
    await resetPipeline();
  };

  const handleWorkletEvent = (event: HubCallWorkletEvent) => {
    if (disposed || suspended) return;
    switch (event.type) {
      case "barge_in_duck":
        playout.duck();
        return;
      case "barge_in_restore":
        playout.restore();
        return;
      case "barge_in_confirmed": {
        const activeTurn = playout.getActiveTurn();
        if (activeTurn !== null) {
          const { playedMs, clauseSeq } = playout.flush(activeTurn.generation);
          callbacks.onBargeInConfirmed(activeTurn.generation, playedMs, clauseSeq);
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
    if (disposed || !reserveCall(options)) {
      throw new HubCallCaptureError({ code: "mic_unavailable" });
    }
    muted = startMuted;
    suspended = false;

    // Register visibility & device listeners BEFORE any async mic/worklet setup so hiding during startup suspends cleanly.
    registerLifecycleListeners();
    if (isDocumentHidden()) {
      await suspend("interruption");
      return;
    }

    let acquired: MediaStream | null = null;
    try {
      acquired = await acquireFreshMic();
      if (disposed) {
        stopMediaStream(acquired);
        return;
      }
      if (acquired === null || suspended || isDocumentHidden()) {
        stopMediaStream(acquired);
        if (!suspended) await suspend("interruption");
        return;
      }

      const pipeline = await ensureWorkletContext();
      if (disposed) {
        stopMediaStream(acquired);
        await dispose();
        return;
      }
      if (pipeline === null || suspended || isDocumentHidden()) {
        stopMediaStream(acquired);
        if (!suspended) await suspend("interruption");
        return;
      }

      attachStreamToWorklet(acquired, pipeline.ctx, pipeline.node);
      acquired = null;
      if (pipeline.ctx.state === "suspended") {
        await pipeline.ctx.resume();
      }
      if (disposed) {
        await dispose();
        return;
      }
      if (suspended || isDocumentHidden()) {
        if (!suspended) {
          await suspend("interruption");
        } else {
          applyTrackEnabled();
          if (pipeline.ctx.state === "running") {
            await pipeline.ctx.suspend().catch(() => {});
          }
        }
        return;
      }

      if (muted) {
        postWorklet({ type: "mute", muted: true });
      }
      postWorklet({ type: "playout", active: playout.isPlaying() });
    } catch (error) {
      if (acquired !== null && acquired !== stream) {
        stopMediaStream(acquired);
      }
      await resetPipeline();
      releaseCall(options);
      throw isHubCallCaptureError(error)
        ? error
        : new HubCallCaptureError({ code: "audio_worklet_failed", cause: error });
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
    flushUtterance: () => {
      postWorklet({ type: "flush" });
    },
    suspend,
    resume,
    dispose,
  };
}
