import * as NodeEvents from "node:events";
import { RECORDING_MAX_DURATION_MS } from "@t3tools/contracts/projectHub";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { createSessions, normalize } from "./session.ts";
import { channels } from "./bridge.ts";

const display = {
  bounds: { x: -800, y: -200, width: 800, height: 1200 },
  nativeOrigin: { x: -1200, y: -300 },
  scaleFactor: 1.5,
  rotation: 90,
};
const windowsBounds = () => ({ x: -1200, y: -300, width: 1200, height: 1800 });

it("uses rotated desktop extents and the selected monitor's own origin and scale", () => {
  for (const rotation of [0, 90, 180, 270]) {
    for (const platform of ["linux", "win32", "darwin"] as const) {
      const mac = platform === "darwin";
      const position = (x: number, y: number) =>
        normalize(
          { ...display, rotation, scaleFactor: mac ? 2 : 1.5 },
          { x, y },
          platform,
          windowsBounds,
        );
      expect(mac ? position(-600, 400) : position(-900, 600)).toEqual({ x: 0.25, y: 0.5 });
      expect(mac ? position(-800, -200) : position(-1200, -300)).toEqual({ x: 0, y: 0 });
      expect(position(0, 0)).toBeUndefined();
      expect(position(-1, 1500)).toBeUndefined();
      expect(position(-1201, 0)).toBeUndefined();
    }
  }
});

function fixture() {
  vi.useFakeTimers();
  const frame = { send: vi.fn() } as unknown as Electron.WebFrameMain;
  const owner = Object.assign(new NodeEvents.EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
  }) as unknown as Electron.WebContents;
  const app = new NodeEvents.EventEmitter() as unknown as Electron.App;
  let line: (value: string) => void = () => {};
  let exit = () => {};
  const stop = vi.fn();
  const hook = vi.fn((next: typeof line, end: () => void) => {
    line = next;
    exit = end;
    return stop;
  });
  const sessions = createSessions(
    app,
    hook,
    (id) => (id === "7" ? display : undefined),
    (d, p) => normalize(d, p, "linux", windowsBounds),
  );
  const start = (source = frame, id = "7") => sessions.start(owner, source, id, "failed");
  return {
    owner,
    frame,
    app,
    hook,
    stop,
    start,
    sessions,
    emit: (value: string) => line(value),
    exit: () => exit(),
  };
}
afterEach(() => {
  vi.useRealTimers();
});

it("rejects foreign frames and unknown displays before installing the hook", async () => {
  const f = fixture();
  expect(await f.start({} as Electron.WebFrameMain)).toMatchObject({ ok: false });
  expect(await f.start(f.frame, "8")).toMatchObject({ ok: false });
  expect(f.hook).not.toHaveBeenCalled();
});

it("reserves the session during startup, filters adjacent displays and ignores stale stops", async () => {
  const f = fixture();
  const pending = f.start();
  expect(await f.start()).toMatchObject({ ok: false });
  f.emit("ready");
  const result = await pending;
  if (!result.ok) throw new Error(result.reason);
  f.sessions.stop("stale");
  f.owner.emit("did-start-navigation", { isMainFrame: false });
  f.owner.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
  f.emit("123 0 40 right");
  f.emit("124 -900 600 middle");
  expect(f.frame.send).toHaveBeenCalledExactlyOnceWith(channels.click, {
    sessionId: result.sessionId,
    atEpochMs: 124,
    x: 0.25,
    y: 0.5,
    button: "middle",
  });
  f.sessions.stop(result.sessionId);
  f.emit("125 -900 600 left");
  expect(f.frame.send).toHaveBeenCalledTimes(1);
  expect(f.stop).toHaveBeenCalledTimes(1);
});

it.each(["quit", "reload", "render-process-gone", "destroyed", "timeout", "exit"])(
  "releases the hook on %s",
  async (event) => {
    const f = fixture();
    const pending = f.start();
    f.emit("ready");
    expect(await pending).toMatchObject({ ok: true });
    switch (event) {
      case "quit":
        f.app.emit("before-quit");
        break;
      case "reload":
        f.owner.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
        break;
      case "timeout":
        vi.advanceTimersByTime(3_600_000);
        expect(f.stop).not.toHaveBeenCalled();
        vi.advanceTimersByTime(RECORDING_MAX_DURATION_MS - 3_600_000);
        break;
      case "exit":
        f.exit();
        break;
      default:
        f.owner.emit(event);
    }
    expect(f.stop).toHaveBeenCalledTimes(1);
    expect(f.owner.eventNames()).toEqual([]);
    expect(f.app.eventNames()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  },
);
it("cancels pending startup on renderer loss or a stalled helper", async () => {
  const f = fixture();
  const first = f.start();
  f.owner.emit("destroyed");
  expect(await first).toMatchObject({ ok: false });
  const second = f.start();
  vi.advanceTimersByTime(5000);
  expect(await second).toMatchObject({ ok: false });
  expect(f.stop).toHaveBeenCalledTimes(2);
});
