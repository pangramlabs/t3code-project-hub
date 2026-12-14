import { describe, expect, it, vi } from "vite-plus/test";

import {
  createDuplexLoopbackHarness,
  createHubVoiceController,
  getHubVoiceCapabilities,
  HubVoiceBackgroundStartError,
  HubVoiceUnavailableError,
  isHubVoiceAvailable,
  type HubVoiceAudioSessionArbiter,
  type HubVoiceNativeBridge,
  type HubVoiceNativeEvents,
  type HubVoiceRouteInfo,
} from "../index.ts";

vi.mock("expo", () => ({ requireOptionalNativeModule: () => null }));
vi.mock("react-native", () => ({
  AppState: { currentState: "active" },
}));
vi.mock("expo-audio", () => ({
  AudioModule: { setAudioSessionOwner: vi.fn() },
  setAudioModeAsync: vi.fn(async () => {}),
  setIsAudioActiveAsync: vi.fn(async () => {}),
}));

const AIRPODS_ROUTE: HubVoiceRouteInfo = {
  inputName: "AirPods Pro",
  outputName: "AirPods Pro",
  kind: "bluetoothHfp",
  isPrivateRoute: true,
  voiceProcessingActive: true,
};

function createFakeNativeBridge() {
  const listeners = new Map<keyof HubVoiceNativeEvents, Set<(payload: unknown) => void>>();
  const emit = <K extends keyof HubVoiceNativeEvents>(
    event: K,
    payload: HubVoiceNativeEvents[K],
  ) => {
    for (const listener of listeners.get(event) ?? []) {
      listener(payload);
    }
  };
  const bridge: HubVoiceNativeBridge = {
    getCapabilities: () => ({
      available: true,
      platform: "ios",
      voiceProcessing: true,
      hardwareAec: true,
      hardwareNs: true,
      bluetoothHfp: true,
      bluetoothBle: false,
    }),
    start: vi.fn(async () => AIRPODS_ROUTE),
    stop: vi.fn(async () => {}),
    setMuted: vi.fn(async () => {}),
    enqueuePlayout: vi.fn(async () => true),
    cancelPlayout: vi.fn(async () => 40),
    getRouteInfo: vi.fn(async () => AIRPODS_ROUTE),
    addListener: (event, listener) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener as (payload: unknown) => void);
      listeners.set(event, set);
      return {
        remove() {
          set.delete(listener as (payload: unknown) => void);
        },
      };
    },
  };
  return { bridge, emit };
}

function createFakeArbiter() {
  let onCancelRef: (() => void) | null = null;
  let onReleaseRef: (() => void | Promise<void>) | null = null;
  const arbiter: HubVoiceAudioSessionArbiter = {
    acquire: vi.fn((onCancel, onRelease) => {
      onCancelRef = onCancel;
      onReleaseRef = onRelease;
      return { released: false };
    }),
    activate: vi.fn(async () => true),
    release: vi.fn(async () => {
      await onReleaseRef?.();
    }),
  };
  return {
    arbiter,
    triggerPreemption: () => onCancelRef?.(),
  };
}

describe("T3HubVoiceModule bridge & loopback harness", () => {
  it("gracefully reports unavailable when native module is not linked", async () => {
    expect(isHubVoiceAvailable(null)).toBe(false);
    expect(getHubVoiceCapabilities(null)).toMatchObject({
      available: false,
      platform: "unsupported",
    });

    const controller = createHubVoiceController({ nativeBridge: null });
    expect(controller.isAvailable).toBe(false);
    await expect(controller.start()).rejects.toBeInstanceOf(HubVoiceUnavailableError);
    expect(await controller.getRouteInfo()).toBeNull();
    await expect(controller.stop()).resolves.toBeUndefined();
  });

  it("refuses to start the microphone from the background", async () => {
    const { bridge } = createFakeNativeBridge();
    const { arbiter } = createFakeArbiter();
    const controller = createHubVoiceController({
      nativeBridge: bridge,
      audioSession: arbiter,
      getAppState: () => "background",
    });

    await expect(controller.start()).rejects.toBeInstanceOf(HubVoiceBackgroundStartError);
    expect(bridge.start).not.toHaveBeenCalled();
    expect(arbiter.acquire).not.toHaveBeenCalled();
  });

  it("tracks route/interruption suspension and tears down audio session cleanly", async () => {
    const { bridge, emit } = createFakeNativeBridge();
    const { arbiter } = createFakeArbiter();
    const controller = createHubVoiceController({
      nativeBridge: bridge,
      audioSession: arbiter,
      getAppState: () => "active",
    });

    const route = await controller.start({ bargeInConfirmMs: 100 });
    expect(route).toEqual(AIRPODS_ROUTE);
    expect(controller.getState()).toEqual({ phase: "live" });

    emit("suspended", {
      reason: "route",
      detail: "oldDeviceUnavailable",
      route: { ...AIRPODS_ROUTE, kind: "speaker", isPrivateRoute: false },
    });
    expect(controller.getState()).toEqual({ phase: "suspended", reason: "route" });
    expect(
      await controller.enqueuePlayout({
        generation: 1,
        seq: 1,
        format: "pcm16",
        data: new Uint8Array(640),
      }),
    ).toBe(false);

    await controller.stop();
    expect(controller.getState()).toEqual({ phase: "idle" });
    expect(arbiter.release).toHaveBeenCalledOnce();
    expect(bridge.stop).toHaveBeenCalledOnce();
  });

  it("records barge-in latencies, route changes, and mute isolation in the dev loopback harness", async () => {
    const { bridge, emit } = createFakeNativeBridge();
    const { arbiter } = createFakeArbiter();
    const controller = createHubVoiceController({
      nativeBridge: bridge,
      audioSession: arbiter,
      getAppState: () => "active",
    });
    const harness = createDuplexLoopbackHarness(controller, { echoCapturedFramesToPlayout: true });

    await harness.start();
    const gen = await harness.injectTestPlayoutTone(40);
    expect(gen).toBe(1);

    emit("bargeIn", { kind: "restored", generation: 1, cutoffLatencyMs: 40 });
    emit("bargeIn", { kind: "confirmed", generation: 1, cutoffLatencyMs: 95 });
    emit("captureFrame", {
      utteranceId: "utt-1",
      seq: 1,
      pcm16: new Uint8Array(2_560),
      durationMs: 80,
      rmsDbfs: -18,
      isPreRoll: false,
    });
    await harness.setMuted(true);
    emit("suspended", { reason: "interruption", detail: "began" });

    const report = await harness.stop();
    expect(report.confirmedBargeIns).toBe(1);
    expect(report.falseTriggerRestores).toBe(1);
    expect(report.bargeInCutoffP95Ms).toBe(95);
    expect(report.meetsBargeInTarget).toBe(true);
    expect(report.capturedBatches).toBe(1);
    expect(report.capturedBytes).toBe(2_560);
    expect(report.leakedFramesWhileMuted).toBe(0);
    expect(report.suspendedEvents).toEqual([{ reason: "interruption", detail: "began" }]);
  });
});
