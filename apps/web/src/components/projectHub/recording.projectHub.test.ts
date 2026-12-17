import { expect, it, vi } from "vite-plus/test";
import {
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
it("retains the click pair before unrelated scenes", () => {
  const pair = [
    { ...frame(70), before: 1 },
    { ...frame(110), after: 1 },
  ];
  expect(selectFrames([frame(0), ...pair, frame(200)], 2)).toEqual(pair);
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
