# `t3-hub-voice`

Native Expo module implementing full-duplex 16 kHz mono PCM16 voice capture, post-echo near-end VAD, 200 ms pre-roll, 80 ms / 2,560 B uplink batching, near-end barge-in ducking/restore/flush, and generation-scoped playout for T3 Project Hub Voice Mode.

Foreground calls suspend on lock by default. For a physical test build, set
`T3CODE_HUB_LOCKED_CALLS=1` before Expo prebuild and rebuild the native app. Keep
`T3CODE_HUB_LOCKED_CALL_NAME` unset for a private display or set it to `1` to show
the Hub name. Allow notifications on Android and Live Activities on iOS. Personal
Team builds lack the widget extension. Without working controls or server support,
keep the call in the foreground.

## Audio & Lifecycle Contract

- **Format:** 16 kHz mono signed 16-bit little-endian PCM (`PCM16`).
- **Framing:** 20 ms analysis frames (320 samples / 640 B), 200 ms circular pre-roll (10 frames / 6,400 B), 80 ms max uplink batch (1,280 samples / 2,560 B), ~360 ms quiet endpointing, 45 s utterance cap.
- **Barge-in:** Immediate output ducking (`0.15` gain) on first near-end voiced frame while playing; confirm over 80–120 ms (default 100 ms) to flush local playout and invalidate generation, or restore volume to `1.0` on false trigger.
- **Privacy & Safety:** Foreground-only mic start, mute discards pre-roll & active capture at source, headset removal (`oldDeviceUnavailable` / `ACTION_AUDIO_BECOMING_NOISY`) immediately flushes playout and emits `suspended(reason: "route")`, OS interruptions emit `suspended(reason: "interruption")`, and teardown restores `AVAudioSession` / `AudioManager` cleanly without breaking existing dictation.

## Physical Device Test Runbook (`#252` B2/B6 Gate)

Run on both **physical iPhone + AirPods** and **physical Android + Bluetooth headset** (Simulator covers layout only; hardware AEC, Bluetooth HFP/BLE SCO, and lock-screen behavior must be measured on real devices).

### 1. Local Loopback Harness Check

Invoke `createDuplexLoopbackHarness(createHubVoiceController())` from a local dev build:

1. Call `harness.start()` in the foreground on speaker, then repeat on AirPods (iOS) / Bluetooth headset (Android).
2. Confirm `routeInfo.voiceProcessingActive === true` (iOS VoiceProcessingIO / Android hardware `AcousticEchoCanceler`).
3. Call `harness.injectTestPlayoutTone(4000, 0.25)` to play a 4 s reference tone:
   - **Speaker echo check:** Stay silent for 4 s; verify `confirmedBargeIns === 0` and zero echo-triggered utterances.
   - **False-trigger check:** Emit a brief (<60 ms) tap/cough during playout; verify `falseTriggerRestores >= 1` and audio returns to full volume without flushing playout.
   - **Barge-in cutoff check:** Speak normally during playout (>= 10 trials); verify `bargeInCutoffP95Ms <= 150` and immediate audible flush.
4. **Mute source discard:** Speak, toggle `setMuted(true)` mid-utterance, speak for 2 s while muted, then `setMuted(false)` and stay silent; verify `leakedFramesWhileMuted === 0` and no pre-mute words appear on unmute.
5. **Headset removal privacy check:** While tone is playing on AirPods/Bluetooth, remove/disconnect the headset; verify playout stops before leaking to speakerphone and `suspendedEvents` includes `{ reason: "route" }`.
6. **OS interruption check:** Trigger Siri / incoming call (iOS) or another voice app (Android) during active loopback; verify `suspendedEvents` includes `{ reason: "interruption" }` and playout flushes cleanly.
7. **Dictation coexistence check:** Call `harness.stop()`, then run normal composer voice dictation and read-aloud playback; verify both succeed without audio session errors.

### 2. Locked walk

Start the call while unlocked. Verify Mute and End on both systems and Skip on iOS.
Walk for 30 minutes per device on both Serve and Connect. Switch from Wi-Fi to
cellular, check for gaps, and verify that partial speech never replays. Check
access revocation, a competing device, denied microphone access and idle expiry.
Review staged actions only after unlocking. Verify that End releases the microphone
and that no notification action can restart it. Record OS, device, route, model,
cold starts, heat, battery drain, bytes per minute and any overlapping speech,
wrong targets or duplicate writes.

### 3. Exit metrics

| Metric / Check                                          | Target        | iPhone + AirPods | Android + Bluetooth |
| ------------------------------------------------------- | ------------- | ---------------- | ------------------- |
| Warm p50 last voiced sample -> audible reply (B5/B6)    | `<= 2.5 s`    | TBD (device run) | TBD (device run)    |
| Barge-in cutoff latency p95 (`bargeInCutoffP95Ms`)      | `<= 150 ms`   | TBD (device run) | TBD (device run)    |
| Speaker echo false triggers during 4 s playout          | `0`           | TBD (device run) | TBD (device run)    |
| Headset removal -> private playout flush before speaker | Pass (0 leak) | TBD (device run) | TBD (device run)    |
| Siri / phone / audio-focus interruption suspend & flush | Pass          | TBD (device run) | TBD (device run)    |
| Mute discards pre-roll & emits zero muted frames        | `0` leaked    | TBD (device run) | TBD (device run)    |
| Teardown -> existing dictation & read-aloud unaffected  | Pass          | TBD (device run) | TBD (device run)    |
| Background start attempt rejected                       | Pass          | TBD (device run) | TBD (device run)    |
