// oxlint-disable effecttsgo/node-builtin-import -- The native hook owns a private stdin lifetime pipe and a line-oriented stdout stream.
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Electron from "electron";
import { msg } from "gt-i18n";
import { m } from "../i18n/messages.ts";
import { DesktopEnvironment } from "../app/DesktopEnvironment.ts";
import { DesktopIpc } from "../ipc/DesktopIpc.ts";
import { channels, type RecordingClicksStatus } from "./bridge.ts";
import { createSessions, normalize, type Hook } from "./session.ts";

const unavailable = () => m(msg("Click capture is unavailable on this device."));
const permission = () =>
  m(
    msg(
      "Allow T3 Code in System Settings → Privacy & Security → Input Monitoring, then reopen T3 Code.",
    ),
  );

function nativeHook(binary: string): Hook {
  return (line, end) => {
    const child = NodeChildProcess.spawn(binary, ["start"], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    child.once("error", end);
    child.once("exit", end);
    const lines = NodeReadline.createInterface({ input: child.stdout });
    lines.on("line", line);
    lines.once("error", end);
    return () => {
      lines.close();
      child.stdin.destroy();
      child.kill();
    };
  };
}

export const installRecordingClicks = Effect.fn("desktop.installRecordingClicks")(function* () {
  const ipc = yield* DesktopIpc;
  const env = yield* DesktopEnvironment;
  const vars = yield* HostProcess.Environment;
  const platform = env.platform;
  const wayland =
    platform === "linux" && (vars.XDG_SESSION_TYPE === "wayland" || !!vars.WAYLAND_DISPLAY);
  const binary = env.path.join(
    env.isPackaged
      ? env.resourcesPath
      : env.path.join(env.rootDir, "apps/desktop/node_modules/.cache"),
    "recording-clicks",
    platform === "win32" ? "t3-recording-clicks.exe" : "t3-recording-clicks",
  );
  const sessions = createSessions(
    Electron.app,
    nativeHook(binary),
    (id) => Electron.screen.getAllDisplays().find((display) => String(display.id) === id),
    (display, point) =>
      normalize(display, point, platform, (bounds) =>
        Electron.screen.dipToScreenRect(null, bounds),
      ),
  );
  yield* Effect.addFinalizer(() => Effect.sync(sessions.dispose));
  function status(request: boolean): Promise<RecordingClicksStatus> {
    if (wayland)
      return Promise.resolve({
        kind: "unsupported",
        reason: m(msg("Wayland doesn't allow apps to see clicks in other windows.")),
      });
    return new Promise((resolve) => {
      NodeChildProcess.execFile(
        binary,
        [request ? "request" : "status"],
        { windowsHide: true, timeout: request ? 60000 : 3000 },
        (error, output) => {
          const result = output.trim();
          if (!error && result === "available") return resolve({ kind: "available" });
          if (!error && platform === "darwin" && (result === "permission" || result === "denied")) {
            if (request && result === "denied")
              void Electron.shell
                .openExternal(
                  "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent",
                )
                .catch(() => undefined);
            return resolve({ kind: "needs-permission", hint: permission() });
          }
          resolve({ kind: "unsupported", reason: unavailable() });
        },
      );
    });
  }
  yield* ipc.handle({
    channel: channels.status,
    handler: () => Effect.promise(() => status(false)),
  });
  yield* ipc.handle({
    channel: channels.request,
    handler: () => Effect.promise(() => status(true)),
  });
  yield* ipc.handle({
    channel: channels.stop,
    handler: (id) =>
      Effect.sync(() => {
        if (typeof id === "string") sessions.stop(id);
      }),
  });
  yield* ipc.handle({
    channel: channels.start,
    handler: (input, event) =>
      Effect.promise(async () => {
        if (
          !wayland &&
          event?.senderFrame &&
          input &&
          typeof input === "object" &&
          "displayId" in input &&
          typeof input.displayId === "string"
        ) {
          const owner = Electron.webContents.fromId(event.sender.id);
          if (owner && owner.mainFrame === event.senderFrame)
            return sessions.start(owner, owner.mainFrame, input.displayId, unavailable());
        }
        return { ok: false, reason: unavailable() };
      }),
  });
});
