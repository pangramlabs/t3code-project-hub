export type RecordingClicksStatus =
  | { kind: "available" }
  | { kind: "needs-permission"; hint: string }
  | { kind: "unsupported"; reason: string };
export interface RecordingClick {
  sessionId: string;
  atEpochMs: number;
  x: number;
  y: number;
  button: "left" | "right" | "middle";
}
export type StartResult = { ok: true; sessionId: string } | { ok: false; reason: string };
export interface RecordingClicksBridge {
  status(): Promise<RecordingClicksStatus>;
  requestPermission(): Promise<RecordingClicksStatus>;
  start(input: { displayId: string }): Promise<StartResult>;
  stop(sessionId: string): Promise<void>;
  onClick(cb: (event: RecordingClick) => void): () => void;
}
export const channels = {
  status: "desktop:recording-clicks:status",
  request: "desktop:recording-clicks:request",
  start: "desktop:recording-clicks:start",
  stop: "desktop:recording-clicks:stop",
  click: "desktop:recording-clicks:click",
};
