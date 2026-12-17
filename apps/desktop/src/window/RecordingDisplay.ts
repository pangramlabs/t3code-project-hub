import {
  BrowserWindow,
  desktopCapturer,
  screen,
  webContents,
  type Session,
  type WebContents,
} from "electron";

type Handler = NonNullable<Parameters<Session["setDisplayMediaRequestHandler"]>[0]>;
const owners = new WeakMap<WebContents, () => boolean>();
const sources = new WeakMap<WebContents, { displayId?: string; viewport?: boolean }>();
const installed = new WeakSet<Session>();

export function installRecordingDisplay(window: BrowserWindow, trusted: () => boolean) {
  const wc = window.webContents;
  owners.set(wc, trusted);
  wc.ipc.handle("recording-display", (event) =>
    event.senderFrame === wc.mainFrame && trusted() ? sources.get(wc) : undefined,
  );
  if (!installed.has(wc.session)) {
    installed.add(wc.session);
    wc.session.setDisplayMediaRequestHandler(requestRecordingDisplay);
  }
}

// Records the whole display the requesting window is on, with no chooser.
export const requestRecordingDisplay: Handler = (request, callback) => {
  const frame = request.frame;
  const wc = frame && webContents.fromFrame(frame);
  if (
    !wc ||
    !frame ||
    !request.userGesture ||
    request.audioRequested ||
    frame !== wc.mainFrame ||
    !owners.get(wc)?.()
  ) {
    callback({});
    return;
  }
  sources.delete(wc);
  const pick = async () => {
    const screens = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: { width: 0, height: 0 },
    });
    if (wc.isDestroyed() || wc.mainFrame !== frame || !owners.get(wc)?.()) return {};
    const window = BrowserWindow.fromWebContents(wc);
    const display = String(
      (window ? screen.getDisplayMatching(window.getBounds()) : screen.getPrimaryDisplay()).id,
    );
    const source = screens.find((s) => s.display_id === display) ?? screens[0];
    if (!source) return {};
    sources.set(wc, source.display_id ? { displayId: source.display_id } : {});
    return { video: source };
  };
  void pick().then(callback, () => callback({}));
};
