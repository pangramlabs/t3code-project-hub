import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  PREVIEW_VIDEO_BITS_PER_SECOND,
  PREVIEW_VIDEO_MAX_BYTES,
  capture,
} from "./recordingCapture";
import type { Sample } from "./recording";

type MockCaptureHarness = {
  now: number;
  advanceMs: (ms: number) => void;
  pushAudio: (samples: Int16Array) => void;
  pushVideoChunk: (bytes: number) => void;
  emitFrame: () => void;
  movieStopped: () => boolean;
  movieOptions: () => MediaRecorderOptions | undefined;
};

function installMockCaptureEnvironment(): MockCaptureHarness {
  let now = 1000;
  let audioHandler: ((event: MessageEvent<Int16Array>) => void) | null = null;
  let workerHandler: ((event: MessageEvent<Sample | "unchanged" | null>) => void) | null = null;
  let activeMovie: FakeMediaRecorder | undefined;
  let movieOpts: MediaRecorderOptions | undefined;

  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.spyOn(Date, "now").mockImplementation(() => 1_700_000_000_000 + now);

  class FakeTrack extends EventTarget {
    readyState = "live";
    stop = vi.fn(() => {
      this.readyState = "ended";
    });
  }
  class FakeMediaStream {
    constructor(private readonly tracks: FakeTrack[] = [new FakeTrack()]) {}
    getTracks = () => this.tracks;
    getVideoTracks = () => this.tracks;
    getAudioTracks = () => this.tracks;
  }
  class FakeAudioContext {
    destination = {};
    audioWorklet = { addModule: vi.fn(async () => {}) };
    resume = vi.fn(async () => {});
    close = vi.fn(async () => {});
    createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
  }
  class FakeAudioWorkletNode {
    port = {
      set onmessage(fn: ((event: MessageEvent<Int16Array>) => void) | null) {
        audioHandler = fn;
      },
      close: vi.fn(),
    };
    connect = vi.fn();
  }
  class FakeWorker {
    onerror: (() => void) | null = null;
    set onmessage(fn: ((event: MessageEvent<Sample | "unchanged" | null>) => void) | null) {
      workerHandler = fn;
    }
    postMessage = vi.fn(() => {});
    terminate = vi.fn();
  }
  class FakeMediaRecorder {
    state: "inactive" | "recording" = "inactive";
    ondataavailable: ((e: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: (() => void) | null = null;
    stopped = false;
    constructor(_stream: unknown, options?: MediaRecorderOptions) {
      movieOpts = options;
      activeMovie = this;
    }
    start = vi.fn(() => {
      this.state = "recording";
    });
    stop = vi.fn(() => {
      this.stopped = true;
      this.state = "inactive";
      this.onstop?.();
    });
  }

  vi.stubGlobal("MediaStream", FakeMediaStream);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => ({ close: vi.fn() })),
  );

  const fakeVideo = {
    muted: false,
    srcObject: null as unknown,
    readyState: 4,
    videoWidth: 1280,
    videoHeight: 720,
    play: vi.fn(async () => {}),
  };
  const fakeWindow = Object.assign(new EventTarget(), {
    innerWidth: 1280,
    innerHeight: 720,
    desktopBridge: undefined,
  });
  vi.stubGlobal("window", fakeWindow);
  vi.stubGlobal("location", { origin: "https://example.test" });
  vi.stubGlobal("document", {
    createElement: vi.fn((tag: string) =>
      tag === "video" ? (fakeVideo as unknown as HTMLVideoElement) : {},
    ),
  });
  vi.stubGlobal("navigator", {
    mediaDevices: {
      getDisplayMedia: vi.fn(async () => new FakeMediaStream()),
      getUserMedia: vi.fn(async () => new FakeMediaStream()),
    },
  });

  return {
    get now() {
      return now;
    },
    advanceMs(ms: number) {
      now += ms;
    },
    pushAudio(samples: Int16Array) {
      audioHandler?.({ data: samples } as MessageEvent<Int16Array>);
    },
    pushVideoChunk(bytes: number) {
      const fakeBlob = { size: bytes } as Blob;
      activeMovie?.ondataavailable?.({ data: fakeBlob });
    },
    emitFrame() {
      workerHandler?.({
        data: {
          at: 0,
          width: 1280,
          height: 720,
          pixels: new Uint8ClampedArray([255, 0, 0, 255]),
          file: new File(["jpg"], "frame.jpg", { type: "image/jpeg" }),
        },
      } as MessageEvent<Sample>);
    },
    movieStopped: () => activeMovie?.stopped === true,
    movieOptions: () => movieOpts,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps recording past 5 minutes and stops only preview video when preview RAM cap is hit", async () => {
  const harness = installMockCaptureEnvironment();
  const controller = new AbortController();
  const ended = vi.fn();
  const meters: Array<{ seconds: number; limited: boolean }> = [];

  const stop = await capture(
    controller,
    false,
    (m) => meters.push({ seconds: m.seconds, limited: m.limited }),
    ended,
  );
  expect(harness.movieOptions()?.videoBitsPerSecond).toBe(PREVIEW_VIDEO_BITS_PER_SECOND);

  // Initial frame
  harness.emitFrame();

  // Record 10 minutes (600,000 ms) — double the old 5-minute hard cap
  const voiceChunk = new Int16Array(16_000).fill(500);
  const silentChunk = new Int16Array(16_000);
  for (let sec = 0; sec < 600; sec++) {
    harness.advanceMs(1000);
    harness.pushAudio(sec === 5 || sec === 420 ? voiceChunk : silentChunk);
    if (sec === 120) {
      // Preview MediaRecorder hits its RAM ceiling at 2 minutes
      harness.pushVideoChunk(PREVIEW_VIDEO_MAX_BYTES - 1024);
      harness.pushVideoChunk(4096);
    }
  }

  // Preview video stopped early, but capture itself never aborted or called ended()
  expect(harness.movieStopped()).toBe(true);
  expect(ended).not.toHaveBeenCalled();

  const result = await stop();
  expect(result.duration).toBe(600_000);
  expect(result.limited).toBe(true);
  expect(result.audioLimited).toBe(false);
  expect(result.failed).toBe(false);
  expect(result.frames).toHaveLength(1);
  // Voice at 7:00 (420s) was captured cleanly past the old 5:00 cap
  expect(result.segments).toHaveLength(2);
  expect(result.segments[1]!.start).toBeGreaterThanOrEqual(419_000);
});
