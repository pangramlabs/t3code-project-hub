import { describe, expect, it, vi } from "vite-plus/test";

const expoAudio = vi.hoisted(() => ({
  setAudioSessionOwner: vi.fn(),
  setAudioModeAsync: vi.fn(async () => {}),
  setIsAudioActiveAsync: vi.fn(async () => {}),
}));

vi.mock("expo-audio", () => ({
  AudioModule: { setAudioSessionOwner: expoAudio.setAudioSessionOwner },
  setAudioModeAsync: expoAudio.setAudioModeAsync,
  setIsAudioActiveAsync: expoAudio.setIsAudioActiveAsync,
}));

import {
  acquireAudioSession,
  activateAudioSession,
  getAudioSessionOwnerKind,
  isAudioSessionOwner,
  releaseAudioSession,
} from "./audioSession.ts";

describe("audioSession duplex arbitration", () => {
  it("gives duplex exclusive ownership over playback and restores cleanly for subsequent dictation", async () => {
    vi.clearAllMocks();
    const cancelPlayback = vi.fn();
    const playback = acquireAudioSession("playback", cancelPlayback);
    expect(await activateAudioSession(playback)).toBe(true);

    const onRelease = vi.fn(async () => {});
    const duplex = acquireAudioSession("duplex", undefined, onRelease);
    expect(cancelPlayback).toHaveBeenCalledOnce();
    expect(getAudioSessionOwnerKind()).toBe("duplex");
    expect(isAudioSessionOwner(duplex)).toBe(true);

    // Duplex configures its own native session without overwriting via expo-audio.
    expoAudio.setAudioModeAsync.mockClear();
    expect(await activateAudioSession(duplex)).toBe(true);
    expect(expoAudio.setAudioModeAsync).not.toHaveBeenCalled();

    // Inline playback is blocked while duplex owns the session.
    const blockedPlayback = acquireAudioSession("playback");
    expect(isAudioSessionOwner(blockedPlayback)).toBe(false);
    expect(await activateAudioSession(blockedPlayback)).toBe(false);

    // Release runs duplex teardown and restores ownership so dictation works normally.
    await releaseAudioSession(duplex);
    expect(onRelease).toHaveBeenCalledOnce();
    expect(getAudioSessionOwnerKind()).toBeNull();
    expect(expoAudio.setAudioSessionOwner).toHaveBeenLastCalledWith(false);

    const recording = acquireAudioSession("recording");
    expect(await activateAudioSession(recording)).toBe(true);
    expect(expoAudio.setAudioModeAsync).toHaveBeenCalledWith(
      expect.objectContaining({ allowsRecording: true }),
    );
    await releaseAudioSession(recording);
  });

  it("rejects duplex acquisition while dictation recording owns the session", async () => {
    vi.clearAllMocks();
    const recording = acquireAudioSession("recording");
    expect(await activateAudioSession(recording)).toBe(true);

    const onRelease = vi.fn(async () => {});
    const duplex = acquireAudioSession("duplex", undefined, onRelease);
    expect(isAudioSessionOwner(duplex)).toBe(false);
    expect(isAudioSessionOwner(recording)).toBe(true);
    expect(getAudioSessionOwnerKind()).toBe("recording");
    expect(await activateAudioSession(duplex)).toBe(false);

    // Releasing a rejected duplex token never runs native teardown or disturbs recording.
    await releaseAudioSession(duplex);
    expect(onRelease).not.toHaveBeenCalled();
    expect(isAudioSessionOwner(recording)).toBe(true);

    await releaseAudioSession(recording);
    expect(getAudioSessionOwnerKind()).toBeNull();
  });

  it("awaits duplex cancellation and native teardown before activating a recording takeover", async () => {
    vi.clearAllMocks();
    const order: Array<string> = [];
    const finishNativeStop = Promise.withResolvers<void>();

    let duplexToken!: ReturnType<typeof acquireAudioSession>;
    const onRelease = vi.fn(async () => {
      order.push("duplex:stop:start");
      await finishNativeStop.promise;
      order.push("duplex:stop:done");
    });
    const onCancel = vi.fn(() => {
      order.push("duplex:cancel");
      return releaseAudioSession(duplexToken);
    });

    duplexToken = acquireAudioSession("duplex", onCancel, onRelease);
    expect(await activateAudioSession(duplexToken)).toBe(true);

    expoAudio.setAudioModeAsync.mockImplementationOnce(async () => {
      order.push("recording:setAudioMode");
    });
    expoAudio.setIsAudioActiveAsync.mockImplementationOnce(async () => {
      order.push("recording:setActive");
    });

    const recording = acquireAudioSession("recording");
    expect(onCancel).toHaveBeenCalledOnce();
    const activatePromise = activateAudioSession(recording);

    // Yield microtasks: recording must not configure expo-audio before native duplex stop finishes.
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(["duplex:cancel", "duplex:stop:start"]);
    expect(expoAudio.setAudioModeAsync).not.toHaveBeenCalled();

    finishNativeStop.resolve();
    expect(await activatePromise).toBe(true);
    expect(onRelease).toHaveBeenCalledOnce();
    expect(order).toEqual([
      "duplex:cancel",
      "duplex:stop:start",
      "duplex:stop:done",
      "recording:setAudioMode",
      "recording:setActive",
    ]);

    await releaseAudioSession(recording);
  });

  it("awaits in-flight duplex teardown before activating a subsequent playback takeover", async () => {
    vi.clearAllMocks();
    const order: Array<string> = [];
    const finishNativeStop = Promise.withResolvers<void>();

    const onRelease = vi.fn(async () => {
      order.push("duplex:stop:start");
      await finishNativeStop.promise;
      order.push("duplex:stop:done");
    });

    const duplex = acquireAudioSession("duplex", undefined, onRelease);
    expect(await activateAudioSession(duplex)).toBe(true);

    const releasePromise = releaseAudioSession(duplex);

    expoAudio.setAudioModeAsync.mockImplementationOnce(async () => {
      order.push("playback:setAudioMode");
    });
    expoAudio.setIsAudioActiveAsync.mockImplementationOnce(async () => {
      order.push("playback:setActive");
    });

    // Playback acquires while duplex teardown is still pending; ownership moves, but teardown must finish first.
    const playback = acquireAudioSession("playback");
    expect(isAudioSessionOwner(playback)).toBe(true);
    const activatePromise = activateAudioSession(playback);

    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(["duplex:stop:start"]);
    expect(expoAudio.setAudioModeAsync).not.toHaveBeenCalled();

    finishNativeStop.resolve();
    await releasePromise;
    expect(await activatePromise).toBe(true);
    expect(onRelease).toHaveBeenCalledOnce();
    expect(order).toEqual([
      "duplex:stop:start",
      "duplex:stop:done",
      "playback:setAudioMode",
      "playback:setActive",
    ]);

    await releaseAudioSession(playback);
  });
});
