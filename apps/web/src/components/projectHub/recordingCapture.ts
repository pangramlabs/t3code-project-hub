import { reserveRecorder } from "../../speech/recordingOwner";
import worklet from "./recordingAudio.ts?worker&url";
import {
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

type Devices = MediaDevices & {
  setCaptureHandleConfig?: (config: { handle: string; permittedOrigins: string[] }) => void;
};
type Track = MediaStreamTrack & { getCaptureHandle?: () => { handle: string } | null };
export type Meter = {
  seconds: number;
  level: number;
  mode: "viewport" | "display" | "frames";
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
  if (!reserveRecorder(signal)) throw new Error();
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
    const mic = own(await devices.getUserMedia({ audio: { channelCount: 1 }, video: false }));
    const video = document.createElement("video");
    video.muted = true;
    video.srcObject = display;
    cleanup.push(() => {
      video.srcObject = null;
    });
    const audio = new AudioContext({ sampleRate: 16000 });
    cleanup.push(() => void audio.close());
    await Promise.all([video.play(), audio.resume(), audio.audioWorklet.addModule(worklet)]);
    signal.throwIfAborted();
    if ([...mic.getTracks(), track].some((t) => t.readyState === "ended")) throw new Error();
    const worker = new Worker(new URL("./recordingSampler.ts", import.meta.url), {
      type: "module",
    });
    cleanup.push(() => worker.terminate());
    const start = performance.now(),
      epoch = Date.now();
    const elapsed = () => Math.min(300000, Math.round(performance.now() - start));
    const pcm = new Int16Array(4800000);
    let count = 0,
      level = 0,
      limited = false,
      failed = false;
    const node = new AudioWorkletNode(audio, "feedback-pcm");
    node.port.onmessage = ({ data }: MessageEvent<Int16Array>) => {
      if (count + data.length > pcm.length) {
        ended();
        return;
      }
      pcm.set(data, count);
      count += data.length;
      for (const x of data) level = Math.max(level, Math.abs(x) / 8192);
    };
    audio.createMediaStreamSource(mic).connect(node);
    node.connect(audio.destination);
    cleanup.push(() => node.port.close());
    const chunks: Blob[] = [];
    let total = 0;
    const done = Promise.withResolvers<void>();
    let movie: MediaRecorder | undefined;
    try {
      movie = new MediaRecorder(new MediaStream([track, ...mic.getAudioTracks()]), {
        mimeType: "video/webm",
        videoBitsPerSecond: 3500000,
      });
      movie.ondataavailable = (e) => {
        total += e.data.size;
        if (total <= 200 * 1024 * 1024) chunks.push(e.data);
        else {
          limited = true;
          if (movie?.state === "recording") movie.stop();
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
      const index = candidates.findIndex((f) => f.at === frame.at);
      if (index >= 0) {
        if (frame.before) candidates[index] = frame;
        return;
      }
      candidates.push(frame);
      if (candidates.length > 24)
        candidates.splice(
          Math.max(
            1,
            candidates.findIndex((f, i) => i > 0 && !f.before && !f.after),
          ),
          1,
        );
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
        clicks.length >= 40 ||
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
    const timeout = setTimeout(ended, 300000 - elapsed());
    cleanup.push(() => clearTimeout(timeout));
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
        mode: native ? "display" : viewport() ? "viewport" : "frames",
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
      const duration = elapsed();
      controller.abort();
      if (current) add(current);
      await done.promise;
      const frames = selectFrames(candidates);
      return {
        duration,
        frames,
        clicks,
        segments: segments(pcm.subarray(0, count), duration),
        failed:
          failed ||
          !frames.length ||
          limited ||
          duration >= 300000 ||
          Math.abs(count / 16 - duration) > 1000,
        limited,
        video: chunks.length ? new Blob(chunks, { type: "video/webm" }) : undefined,
      };
    };
  } catch (e) {
    controller.abort();
    throw e;
  }
}
