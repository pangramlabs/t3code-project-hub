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
});
