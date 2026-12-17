import { msg } from "gt-i18n";
import { m } from "../i18n/messages.ts";
import {
  desktopCapturer,
  dialog,
  type BrowserWindow,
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

import { webContents } from "electron";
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
  const choose = async () => {
    const choices = await desktopCapturer.getSources({
      types: ["screen", "window"],
      thumbnailSize: { width: 0, height: 0 },
    });
    let page = 0;
    while (true) {
      const rows = choices.slice(page, page + 5);
      const more = choices.length > 5;
      const { response } = await dialog.showMessageBox({
        title: m(msg("Record for agent")),
        message: m(msg("Choose what to share")),
        detail: m(msg("Choose a full display to mark clicks in other apps.")),
        buttons: [
          m(msg("T3 viewport")),
          ...rows.map((s) => s.name.slice(0, 72)),
          ...(more ? [m(msg("More…"))] : []),
          m(msg("Cancel")),
        ],
        defaultId: 0,
        cancelId: rows.length + (more ? 2 : 1),
        noLink: true,
      });
      if (wc.isDestroyed() || wc.mainFrame !== frame || !owners.get(wc)?.()) return {};
      if (response === 0) {
        sources.set(wc, { viewport: true });
        return { video: frame };
      }
      const source = rows[response - 1];
      if (source) {
        sources.set(
          wc,
          source.id.startsWith("screen:") && source.display_id
            ? { displayId: source.display_id }
            : {},
        );
        return { video: source };
      }
      if (!more || response !== rows.length + 1) return {};
      page = page + 5 >= choices.length ? 0 : page + 5;
    }
  };
  void choose().then(callback, () => callback({}));
};
