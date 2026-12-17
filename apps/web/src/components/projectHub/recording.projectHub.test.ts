import { expect, it, vi } from "vite-plus/test";
import {
  addCandidate,
  advance,
  listenDisplay,
  normalized,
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
