// oxlint-disable effecttsgo/global-timers -- Hook deadlines outlive the start IPC request and end on native or Electron callbacks.
import { RECORDING_MAX_DURATION_MS } from "@t3tools/contracts/projectHub";
import { channels, type RecordingClick, type StartResult } from "./bridge.ts";

type Display = Pick<Electron.Display, "bounds" | "scaleFactor" | "nativeOrigin" | "rotation">;

// All three sources report coordinates in the already rotated desktop. Quartz
// uses points. XRecord and per-monitor-aware WH_MOUSE_LL use physical pixels.
export function normalize(
  display: Display,
  point: Electron.Point,
  platform: NodeJS.Platform,
  windowsBounds: (bounds: Electron.Rectangle) => Electron.Rectangle,
) {
  const { bounds, scaleFactor, nativeOrigin } = display;
  const rect =
    platform === "darwin"
      ? bounds
      : platform === "win32"
        ? windowsBounds(bounds)
        : {
            x: nativeOrigin.x,
            y: nativeOrigin.y,
            width: bounds.width * scaleFactor,
            height: bounds.height * scaleFactor,
          };
  const x = (point.x - rect.x) / rect.width;
  const y = (point.y - rect.y) / rect.height;
  return x >= 0 && x < 1 && y >= 0 && y < 1 ? { x, y } : undefined;
}

export type Hook = (line: (value: string) => void, end: () => void) => () => void;

export function createSessions(
  app: Electron.App,
  hook: Hook,
  find: (id: string) => Display | undefined,
  position: (display: Display, point: Electron.Point) => Electron.Point | undefined,
) {
  let sequence = 0;
  let active: { id: string; close: () => void } | undefined;
  function start(
    owner: Electron.WebContents,
    frame: Electron.WebFrameMain,
    displayId: string,
    reason: string,
  ): Promise<StartResult> {
    const failure = { ok: false, reason } as const;
    if (active || !find(displayId) || owner.isDestroyed() || owner.mainFrame !== frame)
      return Promise.resolve(failure);
    const sessionId = String(++sequence);
    return new Promise((resolve) => {
      let ready = false;
      let terminate: (() => void) | undefined;
      const close = () => {
        if (active?.id !== sessionId) return;
        active = undefined;
        clearTimeout(timeout);
        clearTimeout(startup);
        owner.off("did-start-navigation", navigate);
        owner.off("render-process-gone", close);
        owner.off("destroyed", close);
        app.off("before-quit", close);
        terminate?.();
        resolve(failure);
      };
      function navigate(event: Electron.WebContentsDidStartNavigationEventParams) {
        if (event.isMainFrame && !event.isSameDocument) close();
      }
      const timeout = setTimeout(close, RECORDING_MAX_DURATION_MS);
      const startup = setTimeout(close, 5000);
      active = { id: sessionId, close };
      owner.on("did-start-navigation", navigate);
      owner.once("render-process-gone", close);
      owner.once("destroyed", close);
      app.once("before-quit", close);
      try {
        terminate = hook((line) => {
          if (active?.id !== sessionId) return;
          if (owner.isDestroyed() || owner.mainFrame !== frame || frame.detached) return close();
          if (line === "ready") {
            ready = true;
            clearTimeout(startup);
            resolve({ ok: true, sessionId });
            return;
          }
          if (!ready) return;
          const display = find(displayId);
          if (!display) return close();
          const [time, x, y, button] = line.split(" ");
          if (button !== "left" && button !== "middle" && button !== "right") return;
          const point = position(display, { x: Number(x), y: Number(y) });
          if (point && Number.isSafeInteger(Number(time)))
            frame.send(channels.click, {
              sessionId,
              atEpochMs: Number(time),
              ...point,
              button,
            } satisfies RecordingClick);
        }, close);
      } catch {
        close();
      }
    });
  }
  return {
    start,
    stop: (id: string) => {
      if (active?.id === id) active.close();
    },
    dispose: () => active?.close(),
  };
}
