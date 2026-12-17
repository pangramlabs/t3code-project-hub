let recording = false;
const calls = new Set<object>();
export const recordingActive = () => recording;
export function reserveRecorder(signal: AbortSignal) {
  if (recording || calls.size) return false;
  recording = true;
  signal.addEventListener(
    "abort",
    () => {
      recording = false;
    },
    { once: true },
  );
  return true;
}
export function reserveCall(owner: object) {
  if (recording) return false;
  calls.add(owner);
  return true;
}
export function releaseCall(owner: object) {
  calls.delete(owner);
}
