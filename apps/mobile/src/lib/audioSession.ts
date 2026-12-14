import { AudioModule, setAudioModeAsync, setIsAudioActiveAsync } from "expo-audio";

export type AudioSessionKind = "playback" | "recording" | "duplex";

export type AudioSessionToken = {
  readonly kind: AudioSessionKind;
  readonly onCancel?: () => void | Promise<void>;
  readonly onRelease?: () => void | Promise<void>;
  released: boolean;
};

let owner: AudioSessionToken | null = null;
let pending = Promise.resolve();
const grantedTokens = new WeakSet<AudioSessionToken>();
const duplexTeardowns = new WeakMap<AudioSessionToken, Promise<void>>();

function teardownDuplexOnce(token: AudioSessionToken): Promise<void> {
  if (!grantedTokens.has(token)) return Promise.resolve();
  const existing = duplexTeardowns.get(token);
  if (existing) return existing;
  token.released = true;
  const run = Promise.resolve()
    .then(() => token.onRelease?.())
    .catch(() => {});
  duplexTeardowns.set(token, run);
  return run;
}

// Native session calls are async. Finish an old activation before releasing it
// or configuring its successor, so it cannot reactivate a released session.
function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = pending.then(operation);
  pending = result.then(
    () => {},
    () => {},
  );
  return result;
}

export function pauseAudioPlayer(player: { pause(deactivateSession?: boolean): void }): void {
  // Expo Audio otherwise deactivates iOS's shared session 100 ms after pause,
  // even when a video or recorder has already taken ownership.
  if (owner && !owner.released) player.pause(false);
  else player.pause();
}

export function disposeAudioPlayer(player: {
  pause(deactivateSession?: boolean): void;
  release(): void;
}): void {
  void enqueue(async () => {
    try {
      pauseAudioPlayer(player);
    } finally {
      player.release();
    }
  }).catch(() => {});
}

export function acquireAudioSession(
  kind: AudioSessionKind,
  onCancel?: () => void | Promise<void>,
  onRelease?: () => void | Promise<void>,
) {
  const token: AudioSessionToken = { kind, onCancel, onRelease, released: false };
  if (
    owner &&
    !owner.released &&
    ((kind === "playback" && (owner.kind === "recording" || owner.kind === "duplex")) ||
      (kind === "duplex" && owner.kind === "recording"))
  ) {
    return token;
  }
  const previous = owner;
  // Publish before cancelling the old player, including callbacks already queued by Expo.
  AudioModule.setAudioSessionOwner?.(true);
  owner = token;
  grantedTokens.add(token);
  if (previous?.kind === "duplex") {
    const wasActive = !previous.released;
    previous.released = true;
    let cancelPromise: Promise<unknown> = Promise.resolve();
    if (wasActive && previous.onCancel) {
      try {
        cancelPromise = Promise.resolve(previous.onCancel()).catch(() => {});
      } catch {}
    }
    void enqueue(async () => {
      await cancelPromise;
      await teardownDuplexOnce(previous);
    });
  } else if (previous && !previous.released) {
    void previous.onCancel?.();
  }
  return token;
}

export function getAudioSessionOwnerKind(): AudioSessionKind | null {
  return owner && !owner.released ? owner.kind : null;
}

export function isAudioSessionOwner(token: AudioSessionToken): boolean {
  return owner === token && !token.released;
}

export function activateAudioSession(
  token: AudioSessionToken,
  options: {
    readonly nativePlayback?: boolean;
    readonly allowBluetoothRecording?: boolean;
    readonly backgroundPlayback?: boolean;
    readonly mixWithOthers?: boolean;
  } = {},
): Promise<boolean> {
  return enqueue(async () => {
    if (!isAudioSessionOwner(token)) return false;
    // Video and native duplex calls configure and activate their own native audio sessions.
    if (options.nativePlayback || token.kind === "duplex") return true;
    await setAudioModeAsync({
      allowsRecording: token.kind === "recording",
      ...(token.kind === "recording" && options.allowBluetoothRecording === false
        ? { allowBluetoothRecording: false }
        : {}),
      interruptionMode: options.mixWithOthers ? "mixWithOthers" : "doNotMix",
      playsInSilentMode: true,
      shouldPlayInBackground: options.backgroundPlayback ?? false,
    });
    if (!isAudioSessionOwner(token)) return false;
    await setIsAudioActiveAsync(true);
    return isAudioSessionOwner(token);
  });
}

export function releaseAudioSession(token: AudioSessionToken): Promise<void> {
  token.released = true;
  if (token.kind === "duplex") {
    if (!grantedTokens.has(token)) return Promise.resolve();
    // Ownership already transferred: run teardown directly so a queued successor awaiting us cannot deadlock.
    if (owner !== token) return teardownDuplexOnce(token);
    return enqueue(async () => {
      await teardownDuplexOnce(token);
      if (owner === token) {
        AudioModule.setAudioSessionOwner?.(false);
        owner = null;
      }
    });
  }
  return enqueue(async () => {
    if (owner !== token) return;
    try {
      if (token.kind === "recording") await setAudioModeAsync({ allowsRecording: false });
    } finally {
      if (owner === token) {
        if (token.kind === "recording") await setIsAudioActiveAsync(false);
        // Expo pause releases the native session without disabling its global playback gate.
        // Repeat it after any pending activation, even if playback never started.
        await token.onRelease?.();
        if (owner === token) {
          AudioModule.setAudioSessionOwner?.(false);
          owner = null;
        }
      }
    }
  });
}

export function createAudioPlaybackSession(
  player: { play(): void; pause(deactivateSession?: boolean): void },
  nativePlayback = false,
  onRequestedChange?: (requested: boolean, reason?: "pause" | "focus-loss" | "stop") => void,
  backgroundPlayback = false,
  retainSessionOnPause = false,
) {
  let token: AudioSessionToken | null = null;
  const stopPlayer = () => {
    // useAudioPlayer/useVideoPlayer may have disposed the native ref during unmount.
    try {
      if (nativePlayback) player.pause();
      else pauseAudioPlayer(player);
    } catch {}
  };
  const pause = (reason: "pause" | "focus-loss" | "stop" = "pause") => {
    const previous = token;
    const retain = reason === "pause" && retainSessionOnPause;
    if (!retain) token = null;
    onRequestedChange?.(false, reason);
    stopPlayer();
    if (previous && !retain) void releaseAudioSession(previous).catch(() => {});
  };
  const acquire = () => {
    const next = acquireAudioSession("playback", () => pause("focus-loss"), stopPlayer);
    if (!isAudioSessionOwner(next)) {
      stopPlayer();
      return null;
    }
    token = next;
    onRequestedChange?.(true);
    return next;
  };
  return {
    pause: () => pause(),
    stop: () => pause("stop"),
    get requested() {
      return token !== null;
    },
    /** False when another owner refused playback; losing focus later pauses instead. */
    async play(prepare?: () => Promise<void>) {
      const current = token ?? acquire();
      if (!current) return false;
      try {
        await prepare?.();
        if (!(await activateAudioSession(current, { nativePlayback, backgroundPlayback })))
          return true;
        if (token !== current || !isAudioSessionOwner(current)) return true;
        player.play();
        return true;
      } catch (error) {
        if (token === current) pause("stop");
        throw error;
      }
    },
    // A stopped clock is also reported during buffering and seeks. Native
    // pause intent must call pause() separately from playingChange.
    playingChanged(playing: boolean) {
      if (playing && token === null) acquire();
    },
  };
}
