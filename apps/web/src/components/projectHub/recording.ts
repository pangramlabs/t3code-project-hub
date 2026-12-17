import type { RecordingBrief } from "@t3tools/contracts";

export type Click = RecordingBrief["clicks"][number];
export type Sample = {
  at: number;
  pixels: Uint8ClampedArray;
  file: File;
  width: number;
  height: number;
  before?: number;
  after?: number;
};
export function changed(a: Uint8ClampedArray, b: Uint8ClampedArray) {
  let n = 0;
  for (let i = 0; i < a.length; i += 4)
    if (
      Math.abs(a[i]! - b[i]!) + Math.abs(a[i + 1]! - b[i + 1]!) + Math.abs(a[i + 2]! - b[i + 2]!) >
      65
    )
      n++;
  return n > a.length / 400;
}
export function stable(previous: Sample | undefined, current: Sample, at: number) {
  return at - current.at >= 300 && (!previous || changed(previous.pixels, current.pixels));
}
export function addCandidate(candidates: Sample[], frame: Sample) {
  const index = candidates.findIndex((f) => f.at === frame.at);
  if (index >= 0) {
    if (frame.before) candidates[index] = frame;
    return;
  }
  candidates.push(frame);
  if (candidates.length <= 24) return;
  let closest = 1;
  const span = (i: number) => candidates[i + 1]!.at - candidates[i - 1]!.at;
  for (let i = 2; i < candidates.length - 1; i++) {
    if (span(i) < span(closest)) closest = i;
  }
  candidates.splice(closest, 1);
}

export function selectFrames(candidates: Sample[], limit = 8, bytes = 2097152) {
  const picked: Sample[] = [];
  function take(f: Sample) {
    if (picked.includes(f) || picked.length >= limit || f.file.size > bytes) return;
    picked.push(f);
    bytes -= f.file.size;
  }
  const first = candidates[0],
    last = candidates.at(-1);
  if (!first || !last) return picked;
  take(first);
  if (candidates.length > 2 || last.before || last.after || changed(first.pixels, last.pixels))
    take(last);

  const pairs = candidates.filter((f) => f.before && candidates.some((r) => r.after === f.before));
  function nearest(pool: Sample[], at: number) {
    return pool.reduce((a, b) => (Math.abs(a.at - at) <= Math.abs(b.at - at) ? a : b));
  }
  const count = Math.min(pairs.length, Math.floor((limit - picked.length) / 2));
  const start = pairs[0]?.at ?? 0,
    end = pairs.at(-1)?.at ?? 0;
  for (let i = 0; i < count; i++) {
    const before = nearest(pairs, start + (end - start) * (count === 1 ? 0.5 : i / (count - 1)));
    pairs.splice(pairs.indexOf(before), 1);
    take(before);
    take(candidates.find((f) => f.after === before.before)!);
  }
  const slots = limit - picked.length;
  for (let i = 1; i <= slots; i++) {
    const available = candidates.filter(
      (f) =>
        !picked.includes(f) &&
        f.file.size <= bytes &&
        (f.before || f.after || picked.every((p) => changed(f.pixels, p.pixels))),
    );
    if (!available.length) break;
    take(nearest(available, first.at + ((last.at - first.at) * i) / (slots + 1)));
  }
  return picked.sort((a, b) => a.at - b.at);
}
export function normalized(x: number, y: number, width: number, height: number) {
  const point = { x: x / width, y: y / height };
  return point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1 ? point : null;
}
type Status =
  | { kind: "available" }
  | { kind: "needs-permission"; hint: string }
  | { kind: "unsupported"; reason: string };
export interface ClickBridge {
  status(): Promise<Status>;
  requestPermission(): Promise<Status>;
  start(input: {
    displayId: string;
  }): Promise<{ ok: true; sessionId: string } | { ok: false; reason: string }>;
  stop(sessionId: string): Promise<void>;
  onClick(
    cb: (e: {
      sessionId: string;
      atEpochMs: number;
      x: number;
      y: number;
      button: "left" | "right" | "middle";
    }) => void,
  ): () => void;
}
export const clickBridge = () =>
  (window.desktopBridge as { recordingClicks?: ClickBridge } | undefined)?.recordingClicks;
export async function listenDisplay(
  bridge: ClickBridge,
  displayId: string,
  epoch: number,
  emit: (click: Click) => void,
  signal: AbortSignal,
) {
  const session = await bridge.start({ displayId });
  if (!session.ok) return false;
  const stop = () => void bridge.stop(session.sessionId).catch(() => {});
  if (signal.aborted) {
    stop();
    return false;
  }
  signal.addEventListener("abort", stop, { once: true });
  const remove = bridge.onClick((e) => {
    const point = normalized(e.x, e.y, 1, 1);
    const at = Math.round(e.atEpochMs - epoch);
    if (point && e.sessionId === session.sessionId && at >= 0 && at <= 300000)
      emit({ ...point, at });
  });
  signal.addEventListener("abort", remove, { once: true });
  return true;
}
export type DeliveryState =
  | { phase: "review" }
  | { phase: "countdown"; seconds: number }
  | { phase: "sending"; fromReview?: boolean };
export function advance(seconds: number, safe: boolean): DeliveryState {
  return !safe
    ? { phase: "review" }
    : seconds <= 0
      ? { phase: "sending" }
      : { phase: "countdown", seconds };
}
export type Segment = { start: number; end: number; s16le: Uint8Array<ArrayBuffer> };
export function segments(samples: Int16Array, duration: number) {
  const chunks: Segment[] = [];
  let start = -1,
    last = 0;
  for (let i = 0; i < samples.length; i += 1600) {
    const end = Math.min(i + 1600, samples.length);
    let power = 0;
    for (let j = i; j < end; j++) power += samples[j]! ** 2;
    if (power / (end - i) > 160 ** 2) {
      if (start < 0) start = Math.max(0, i - 3200, (chunks.at(-1)?.end ?? 0) * 16);
      last = end;
    }
    if (
      start >= 0 &&
      (end - start >= 320000 ||
        end === samples.length ||
        (end - start >= 80000 && end - last >= 6400))
    ) {
      const until = Math.min(end, last + 3200);
      chunks.push({
        start: Math.floor(start / 16),
        end: Math.min(duration, Math.floor(until / 16)),
        s16le: new Uint8Array(samples.slice(start, until).buffer),
      });
      start = -1;
    }
  }
  return chunks;
}
