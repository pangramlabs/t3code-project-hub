import { expect, it, vi } from "vite-plus/test";
import { RECORDING_MAX_DURATION_MS } from "@t3tools/contracts";
import {
  PcmBuffer,
  addCandidate,
  advance,
  audioDriftExceeded,
  listenDisplay,
  normalized,
  runWithConcurrency,
  selectFrames,
  stable,
  segments,
  type ClickBridge,
  type Sample,
} from "./recording";
const frame = (at: number, shade = at): Sample => ({
  at,
  width: 1,
  height: 1,
  pixels: new Uint8ClampedArray([shade, shade, shade, 255]),
  file: new File(["a"], "test.jpg"),
});
it("requires a settled scene", () => expect(stable(frame(0), frame(100), 399)).toBe(false));
it("keeps a new stable scene", () => expect(stable(frame(0), frame(100), 400)).toBe(true));
it("deduplicates unchanged scenes", () =>
  expect(selectFrames([frame(0), frame(1)])).toHaveLength(1));
it("spreads six click pairs across a minute while keeping both endpoints", () => {
  const pairs = Array.from({ length: 6 }, (_, i) => [
    { ...frame(5000 + i * 10000), before: i + 1 },
    { ...frame(5500 + i * 10000), after: i + 1 },
  ]).flat();
  expect(selectFrames([frame(0), ...pairs, frame(60000)]).map((f) => f.at)).toEqual([
    0, 5000, 5500, 25000, 25500, 55000, 55500, 60000,
  ]);
});
it("covers two minutes of changing scenes without clicks", () => {
  const pool: Sample[] = [];
  for (let i = 0; i <= 40; i++) {
    const f = frame(i * 3000);
    f.pixels = new Uint8ClampedArray([
      (i % 4) * 80,
      (Math.floor(i / 4) % 4) * 80,
      Math.floor(i / 16) * 80,
      255,
    ]);
    addCandidate(pool, f);
  }
  const times = selectFrames(pool).map((f) => f.at);
  expect(times).toHaveLength(8);
  times.forEach((at, i) => expect(Math.abs(at - (i * 120000) / 7)).toBeLessThan(6000));
});
it("stops at the byte budget", () =>
  expect(selectFrames([frame(0), frame(100)], 8, 1)).toHaveLength(1));
it("maps viewport coordinates", () =>
  expect(normalized(25, 50, 100, 100)).toEqual({ x: 0.25, y: 0.5 }));
it("rejects out of display clicks", () => expect(normalized(-0.1, 0.5, 1, 1)).toBeNull());
it("aligns native display clicks to the recording epoch", async () => {
  const emit = vi.fn(),
    controller = new AbortController();
  const bridge: ClickBridge = {
    status: async () => ({ kind: "available" }),
    requestPermission: async () => ({ kind: "available" }),
    start: async ({ displayId }) => ({ ok: true, sessionId: displayId }),
    stop: async () => {},
    onClick(cb) {
      cb({ sessionId: "42", atEpochMs: 1200, x: 0.25, y: 0.5, button: "left" });
      return () => {};
    },
  };
  await listenDisplay(bridge, "42", 1000, emit, controller.signal);
  controller.abort();
  expect(emit).toHaveBeenCalledWith({ at: 200, x: 0.25, y: 0.5 });
});
it("holds unsafe sends at expiry", () => expect(advance(0, false).phase).toBe("review"));
it("waits the last second", () => expect(advance(1, true).phase).toBe("countdown"));
it("dispatches on safe expiry", () => expect(advance(0, true).phase).toBe("sending"));
it("splits continuous voice at twenty seconds", () =>
  expect(segments(new Int16Array(336000).fill(500), 21000).map((s) => s.start)).toEqual([
    0, 20000,
  ]));
it("accepts native display clicks past five minutes and past one hour", async () => {
  const emit = vi.fn(),
    controller = new AbortController();
  const bridge: ClickBridge = {
    status: async () => ({ kind: "available" }),
    requestPermission: async () => ({ kind: "available" }),
    start: async ({ displayId }) => ({ ok: true, sessionId: displayId }),
    stop: async () => {},
    onClick(cb) {
      cb({ sessionId: "42", atEpochMs: 1000 + 360_000, x: 0.2, y: 0.3, button: "left" });
      cb({ sessionId: "42", atEpochMs: 1000 + 3_700_000, x: 0.8, y: 0.7, button: "left" });
      cb({
        sessionId: "42",
        atEpochMs: 1000 + RECORDING_MAX_DURATION_MS + 1,
        x: 0.5,
        y: 0.5,
        button: "left",
      });
      return () => {};
    },
  };
  await listenDisplay(bridge, "42", 1000, emit, controller.signal);
  controller.abort();
  expect(emit).toHaveBeenCalledTimes(2);
  expect(emit).toHaveBeenNthCalledWith(1, { at: 360_000, x: 0.2, y: 0.3 });
  expect(emit).toHaveBeenNthCalledWith(2, { at: 3_700_000, x: 0.8, y: 0.7 });
});
it("buffers and segments growable PCM past five minutes without truncation", () => {
  const pcm = new PcmBuffer(16_000 * 60);
  const silentMinute = new Int16Array(16_000 * 60);
  const voiceSecond = new Int16Array(16_000).fill(500);
  // 5 minutes of silence + 1 second of voice at 5:00 + 1 minute of silence + 1 second of voice at 6:01
  for (let m = 0; m < 5; m++) expect(pcm.append(silentMinute)).toBe(true);
  expect(pcm.append(voiceSecond)).toBe(true);
  expect(pcm.append(silentMinute)).toBe(true);
  expect(pcm.append(voiceSecond)).toBe(true);
  const duration = Math.round((pcm.length / 16_000) * 1000);
  const out = segments(pcm, duration);
  expect(out).toHaveLength(2);
  expect(out[0]!.start).toBeGreaterThanOrEqual(299_500);
  expect(out[1]!.start).toBeGreaterThanOrEqual(360_500);
  expect(out[1]!.end).toBeLessThanOrEqual(duration);
});
it("enforces the PcmBuffer safety ceiling without throwing", () => {
  const pcm = new PcmBuffer(100, 250);
  expect(pcm.append(new Int16Array(150))).toBe(true);
  expect(pcm.append(new Int16Array(100))).toBe(true);
  expect(pcm.append(new Int16Array(1))).toBe(false);
  expect(pcm.length).toBe(250);
});
it("clamps segment bounds monotonically when sample clock runs slightly ahead of duration", () => {
  const pcm = new PcmBuffer(16_000);
  pcm.append(new Int16Array(352_000).fill(500)); // 22s of audio vs 21s duration
  const out = segments(pcm, 21_000);
  expect(out.length).toBeGreaterThanOrEqual(2);
  for (let i = 0; i < out.length; i++) {
    expect(out[i]!.start).toBeGreaterThanOrEqual(i > 0 ? out[i - 1]!.end : 0);
    expect(out[i]!.end).toBeGreaterThanOrEqual(out[i]!.start);
    expect(out[i]!.end).toBeLessThanOrEqual(21_000);
  }
});
it("tolerates slight clock drift on hour-long recordings while flagging stalled audio", () => {
  // 60 minutes with 2 seconds of clock drift (~555 ppm): healthy
  expect(audioDriftExceeded(3_598_000 * 16, 3_600_000)).toBe(false);
  // 60 minutes where audio stopped at 45 minutes: failed
  expect(audioDriftExceeded(2_700_000 * 16, 3_600_000)).toBe(true);
  // Short 10-second clip with stalled audio (0 samples): failed
  expect(audioDriftExceeded(0, 10_000)).toBe(true);
  // Short 10-second clip with 500ms jitter: healthy
  expect(audioDriftExceeded(9_500 * 16, 10_000)).toBe(false);
});
it("distributes frames evenly across an hour-long recording", () => {
  const pool: Sample[] = [];
  for (let i = 0; i <= 120; i++) {
    const f = frame(i * 30_000);
    f.pixels = new Uint8ClampedArray([
      (i % 4) * 80,
      (Math.floor(i / 4) % 4) * 80,
      Math.floor(i / 16) * 80,
      255,
    ]);
    addCandidate(pool, f);
  }
  const times = selectFrames(pool).map((f) => f.at);
  expect(times).toHaveLength(8);
  expect(times[0]).toBe(0);
  expect(times.at(-1)).toBe(3_600_000);
});
it("bounds concurrent segment transcription and stops launching work on error", async () => {
  let active = 0,
    peak = 0,
    started = 0;
  const gates = Array.from({ length: 7 }, () => Promise.withResolvers<void>());
  const run = runWithConcurrency([0, 1, 2, 3, 4, 5, 6], 3, async (index) => {
    active++;
    peak = Math.max(peak, active);
    started++;
    await gates[index]!.promise;
    active--;
  });
  await Promise.resolve();
  expect(peak).toBe(3);
  expect(started).toBe(3);
  for (const gate of gates) gate.resolve();
  await run;
  expect(peak).toBe(3);
  expect(started).toBe(7);

  let afterError = 0;
  const errorGate = Promise.withResolvers<void>();
  const failing = runWithConcurrency([0, 1, 2, 3, 4, 5], 2, async (item) => {
    afterError++;
    if (item === 0) throw new Error("boom");
    await errorGate.promise;
  });
  await Promise.resolve();
  errorGate.resolve();
  await expect(failing).rejects.toThrow("boom");
  expect(afterError).toBeLessThan(6);
});
