import { RECORDING_MAX_CLICKS, RECORDING_MAX_DURATION_MS } from "@t3tools/contracts/projectHub";
import worklet from "../../speech/pcmWorklet.ts?worker&url";
import { chooseRecordingMicrophone } from "../../speech/browserMicrophones";
import { requestMicrophone } from "../../speech/requestMicrophone";
import {
  PcmBuffer,
  addCandidate,
  audioDriftExceeded,
  stable,
  normalized,
  selectFrames,
  clickBridge,
  listenDisplay,
  segments,
  type Sample,
  type Click,
} from "./recording";
import { randomUUID } from "../../lib/utils";

export const PREVIEW_VIDEO_BITS_PER_SECOND = 1_500_000;
export const PREVIEW_VIDEO_MAX_BYTES = 300 * 1024 * 1024;

type Devices = MediaDevices & {
  setCaptureHandleConfig?: (config: { handle: string; permittedOrigins: string[] }) => void;
};
type Track = MediaStreamTrack & { getCaptureHandle?: () => { handle: string } | null };
export type Meter = {
  seconds: number;
  level: number;
  mode: "viewport" | "display" | "frames" | "unmarked";
  limited: boolean;
};
export async function capture(
  controller: AbortController,
  globalClicks: boolean,
  update: (m: Meter) => void,
  ended: () => void,
) {
  controller.signal.throwIfAborted();
  const { signal } = controller;
  const cleanup: Array<() => void> = [];
  signal.addEventListener(
    "abort",
    () => {
      for (const release of cleanup.reverse()) release();
    },
    { once: true },
  );
  const devices: Devices = navigator.mediaDevices;
  const handle = randomUUID();
  function own(stream: MediaStream) {
    const release = () => stream.getTracks().forEach((t) => t.stop());
    if (signal.aborted) {
      release();
      signal.throwIfAborted();
    }
    cleanup.push(release);
    for (const t of stream.getTracks()) t.addEventListener("ended", ended, { signal });
    return stream;
  }
  try {
    devices.setCaptureHandleConfig?.({ handle, permittedOrigins: [location.origin] });
    cleanup.push(() => devices.setCaptureHandleConfig?.({ handle: "", permittedOrigins: [] }));
    const display = own(
      await devices.getDisplayMedia({ video: { frameRate: { ideal: 12, max: 20 } }, audio: false }),
    );
    const track = display.getVideoTracks()[0] as Track;
    const source = await window.desktopBridge?.recordingDisplay?.();
    signal.throwIfAborted();
    const microphoneId = await chooseRecordingMicrophone();
    signal.throwIfAborted();
    const mic = own(await requestMicrophone(microphoneId, signal));
    const video = document.createElement("video");
    video.muted = true;
    video.srcObject = display;
    cleanup.push(() => {
      video.srcObject = null;
    });
    // Use native hardware sample rate; pcmWorklet downmixes to mono and resamples cleanly to 16 kHz.
    const audio = new AudioContext();
    cleanup.push(() => void audio.close());
    await Promise.all([video.play(), audio.audioWorklet.addModule(worklet)]);
    signal.throwIfAborted();
    if ([...mic.getTracks(), track].some((t) => t.readyState === "ended")) throw new Error();
    const worker = new Worker(new URL("./recordingSampler.ts", import.meta.url), {
      type: "module",
    });
    cleanup.push(() => worker.terminate());
    const start = performance.now(),
      epoch = Date.now();
    const elapsed = () =>
      Math.min(RECORDING_MAX_DURATION_MS, Math.round(performance.now() - start));
    const pcm = new PcmBuffer();
    let level = 0,
      limited = false,
      audioLimited = false,
      failed = false;
    const audioStopped = Promise.withResolvers<void>();
    let stoppedAudio = false;
    const finishAudio = () => {
      if (stoppedAudio) return;
      stoppedAudio = true;
      audioStopped.resolve();
    };
    const node = new AudioWorkletNode(audio, "t3-pcm-capture", { channelCount: 1 });
    node.port.onmessage = ({
      data,
    }: MessageEvent<Float32Array | Int16Array | number | "stopped" | "sound" | "silence">) => {
      if (data === "stopped") {
        finishAudio();
        return;
      }
      if (data === "sound" || data === "silence") return;
      if (typeof data === "number") {
        level = Math.max(level, data);
        return;
      }
      let appended = false;
      try {
        appended = data instanceof Float32Array ? pcm.appendFloat32(data) : pcm.append(data);
      } catch {
        appended = false;
      }
      if (!appended) {
        if (!audioLimited) {
          audioLimited = true;
          failed = true;
          ended();
        }
        return;
      }
      if (data instanceof Int16Array) {
        for (const x of data) level = Math.max(level, Math.abs(x) / 8192);
      }
    };
    node.onprocessorerror = () => {
      failed = true;
      finishAudio();
    };
    audio.createMediaStreamSource(mic).connect(node);
    node.connect(audio.destination);
    cleanup.push(() => {
      finishAudio();
      node.disconnect?.();
      node.port.close();
    });
    await audio.resume();
    signal.throwIfAborted();
    audio.addEventListener?.("statechange", () => {
      if (signal.aborted || stoppedAudio || audio.state === "running") return;
      failed = true;
      finishAudio();
    });
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
    node.port.postMessage("start");
    const chunks: Blob[] = [];
    let total = 0;
    const done = Promise.withResolvers<void>();
    let movie: MediaRecorder | undefined;
    try {
      movie = new MediaRecorder(new MediaStream([track, ...mic.getAudioTracks()]), {
        mimeType: "video/webm",
        videoBitsPerSecond: PREVIEW_VIDEO_BITS_PER_SECOND,
      });
      movie.ondataavailable = (e) => {
        if (limited || !e.data.size) return;
        if (total + e.data.size <= PREVIEW_VIDEO_MAX_BYTES) {
          total += e.data.size;
          chunks.push(e.data);
        } else {
          limited = true;
          if (movie?.state === "recording") {
            try {
              movie.stop();
            } catch {
              done.resolve();
            }
          }
        }
      };
      movie.onstop = () => done.resolve();
      movie.onerror = () => {
        limited = true;
        done.resolve();
      };
      movie.start(1000);
      cleanup.push(() => {
        if (movie?.state === "recording") movie.stop();
      });
    } catch {
      limited = true;
      done.resolve();
    }
    const clicks: Click[] = [],
      candidates: Sample[] = [];
    let current: Sample | undefined, previous: Sample | undefined, pending: number | undefined;
    track.addEventListener(
      "mute",
      () => {
        failed = true;
      },
      { signal },
    );
    mic.getAudioTracks()[0]?.addEventListener(
      "mute",
      () => {
        failed = true;
      },
      { signal },
    );
    function add(frame: Sample) {
      addCandidate(candidates, frame);
    }
    let sampling = false,
      at = 0;
    worker.onerror = () => {
      failed = true;
      sampling = false;
    };
    worker.onmessage = ({ data }: MessageEvent<Sample | "unchanged" | null>) => {
      sampling = false;
      if (!data) {
        failed = true;
        return;
      }
      if (data !== "unchanged") {
        current = { ...data, at };
        if (!previous) {
          add(current);
          previous = current;
        }
      } else if (current && stable(previous, current, at)) {
        add(
          pending && current.at >= clicks[pending - 1]!.at
            ? { ...current, after: pending }
            : current,
        );
        previous = current;
        pending = undefined;
      }
    };
    function sample() {
      if (sampling || signal.aborted || video.readyState < 2) return;
      sampling = true;
      at = elapsed();
      void createImageBitmap(video).then(
        (bitmap) => {
          if (signal.aborted) bitmap.close();
          else worker.postMessage(bitmap, [bitmap]);
        },
        () => {
          sampling = false;
          failed = true;
        },
      );
    }
    sample();
    const timer = setInterval(sample, 250);
    cleanup.push(() => clearInterval(timer));
    function click(c: Click, pre = current) {
      const last = clicks.at(-1);
      if (
        clicks.length >= RECORDING_MAX_CLICKS ||
        c.at > elapsed() + 20 ||
        (last &&
          (c.at < last.at ||
            (c.at - last.at < 400 && Math.hypot(c.x - last.x, c.y - last.y) < 0.025)))
      )
        return;
      clicks.push(c);
      pending = clicks.length;
      if (pre && pre.at <= c.at) add({ ...pre, before: pending });
    }
    const viewport = () =>
      (source?.viewport || track.getCaptureHandle?.()?.handle === handle) &&
      Math.abs(video.videoWidth / video.videoHeight - innerWidth / innerHeight) < 0.005;
    let down: { event: PointerEvent; at: number; pre: Sample | undefined } | undefined;
    window.addEventListener(
      "resize",
      () => {
        down = undefined;
        current = undefined;
      },
      { signal },
    );
    window.addEventListener(
      "pointercancel",
      () => {
        down = undefined;
      },
      { signal },
    );
    let control = -1000;
    window.addEventListener(
      "pointerdown",
      (event) => {
        down = undefined;
        if (!event.isTrusted) return;
        if (
          event.composedPath().some((e) => e instanceof Element && e.hasAttribute("data-recorder"))
        ) {
          control = elapsed();
          return;
        }
        if (viewport()) down = { event, at: elapsed(), pre: current };
      },
      { capture: true, signal },
    );
    window.addEventListener(
      "click",
      (e) => {
        const start = down;
        down = undefined;
        if (
          !start ||
          !e.isTrusted ||
          !viewport() ||
          Math.hypot(e.clientX - start.event.clientX, e.clientY - start.event.clientY) > 5
        )
          return;
        const point = normalized(start.event.clientX, start.event.clientY, innerWidth, innerHeight);
        if (point) click({ ...point, at: start.at }, start.pre);
      },
      { capture: true, signal },
    );
    const bridge = clickBridge();
    let native = false;
    if (globalClicks && source?.displayId && bridge) {
      native = await listenDisplay(
        bridge,
        source.displayId,
        epoch,
        (c) => {
          const pre = current;
          setTimeout(() => {
            if (!signal.aborted && Math.abs(control - c.at) > 150) click(c, pre);
          }, 100);
        },
        signal,
      ).catch(() => false);
    }
    signal.throwIfAborted();
    function tick() {
      update({
        seconds: Math.floor(elapsed() / 1000),
        level: Math.min(1, level),
        mode: native
          ? "display"
          : viewport()
            ? "viewport"
            : source?.displayId
              ? "unmarked"
              : "frames",
        limited,
      });
      level = 0;
    }
    tick();
    const meter = setInterval(tick, 250);
    cleanup.push(() => {
      clearInterval(meter);
    });
    return async () => {
      const duration = Math.min(
        RECORDING_MAX_DURATION_MS,
        Math.max(elapsed(), clicks.at(-1)?.at ?? 0, current?.at ?? 0),
      );
      if (!signal.aborted && !stoppedAudio) {
        const flushTimer = setTimeout(finishAudio, 500);
        try {
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
          node.port.postMessage("stop");
          await audioStopped.promise;
        } catch {
          finishAudio();
        } finally {
          clearTimeout(flushTimer);
        }
      }
      controller.abort();
      if (current) add(current);
      await done.promise;
      const frames = selectFrames(candidates);
      const sampleCount = pcm.length;
      const audioSegments = segments(pcm, duration);
      pcm.clear();
      return {
        duration,
        frames,
        clicks,
        segments: audioSegments,
        audioSamples: sampleCount,
        failed:
          failed || audioLimited || !frames.length || audioDriftExceeded(sampleCount, duration),
        limited,
        audioLimited,
        video: chunks.length ? new Blob(chunks, { type: "video/webm" }) : undefined,
      };
    };
  } catch (e) {
    controller.abort();
    throw e;
  }
}
