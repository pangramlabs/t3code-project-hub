import { describe, expect, it, vi } from "vite-plus/test";

const expoAudio = vi.hoisted(() => ({
  setAudioSessionOwner: vi.fn(),
  setAudioModeAsync: vi.fn(async () => {}),
  setIsAudioActiveAsync: vi.fn(async () => {}),
}));

vi.mock("expo", () => ({ requireOptionalNativeModule: () => null }));
vi.mock("react-native", () => ({
  AppState: { currentState: "active" },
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
} from "../../../src/lib/audioSession.ts";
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

  it.each(["background", "inactive", "unknown"] as const)(
    "refuses to start the microphone when app state is %s",
    async (appState) => {
      const { bridge } = createFakeNativeBridge();
      const { arbiter } = createFakeArbiter();
      const controller = createHubVoiceController({
        nativeBridge: bridge,
        audioSession: arbiter,
        getAppState: () => appState,
      });

      await expect(controller.start()).rejects.toBeInstanceOf(HubVoiceBackgroundStartError);
      expect(bridge.start).not.toHaveBeenCalled();
      expect(arbiter.acquire).not.toHaveBeenCalled();
    },
  );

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
    // Confirmed barge-in on gen 1 advances echo generation to 2 for subsequent captured frames.
    expect(bridge.enqueuePlayout).toHaveBeenLastCalledWith(2, 1, "pcm16", expect.any(Uint8Array));
  });

  it("never passes loopback target with zero confirmed barge-ins", async () => {
    const { bridge } = createFakeNativeBridge();
    const { arbiter } = createFakeArbiter();
    const controller = createHubVoiceController({
      nativeBridge: bridge,
      audioSession: arbiter,
      getAppState: () => "active",
    });
    const harness = createDuplexLoopbackHarness(controller);

    await harness.start();
    const report = await harness.stop();
    expect(report.confirmedBargeIns).toBe(0);
    expect(report.bargeInCutoffP95Ms).toBeNull();
    expect(report.meetsBargeInTarget).toBe(false);
  });

  it("serializes overlapping stop, restart, stop, and failed-start races cleanly", async () => {
    const { bridge } = createFakeNativeBridge();
    const { arbiter } = createFakeArbiter();
    const controller = createHubVoiceController({
      nativeBridge: bridge,
      audioSession: arbiter,
      getAppState: () => "active",
    });

    await controller.start();

    // Slow first stop: state must not flip to idle before teardown resolves, and a
    // subsequent start + stop must never lose the second stop to the stale first stop promise.
    const firstStopGate = Promise.withResolvers<void>();
    vi.mocked(bridge.stop).mockImplementationOnce(() => firstStopGate.promise);

    const stop1 = controller.stop();
    await Promise.resolve();
    expect(controller.getState()).not.toEqual({ phase: "idle" });

    const start2 = controller.start();
    const stop2 = controller.stop();

    firstStopGate.resolve();
    await stop1;
    await start2;
    await stop2;

    expect(controller.getState()).toEqual({ phase: "idle" });
    expect(bridge.start).toHaveBeenCalledTimes(2);
    expect(bridge.stop).toHaveBeenCalledTimes(2);
    expect(arbiter.release).toHaveBeenCalledTimes(2);

    // Failed start followed immediately by a healthy queued start: stale error cleanup
    // must tear down only the failed session and leave the newer session live.
    const failStartGate = Promise.withResolvers<HubVoiceRouteInfo>();
    vi.mocked(bridge.start).mockImplementationOnce(() => failStartGate.promise);

    const failedStart = controller.start();
    const healthyStart = controller.start();
    failStartGate.reject(new Error("native start failed"));

    await expect(failedStart).rejects.toThrow("native start failed");
    await expect(healthyStart).resolves.toEqual(AIRPODS_ROUTE);
    expect(controller.getState()).toEqual({ phase: "live" });

    await controller.stop();
    expect(controller.getState()).toEqual({ phase: "idle" });
  });

  it("integrates with the real audioSession for dictation rejection and takeover teardown", async () => {
    vi.clearAllMocks();
    const { bridge } = createFakeNativeBridge();
    const controller = createHubVoiceController({
      nativeBridge: bridge,
      getAppState: () => "active",
    });

    // 1. Active dictation rejects concurrent duplex start without calling native start/stop.
    const dictation = acquireAudioSession("recording");
    expect(await activateAudioSession(dictation)).toBe(true);
    await expect(controller.start()).rejects.toThrow("preempted");
    expect(controller.getState()).toEqual({ phase: "idle" });
    expect(bridge.start).not.toHaveBeenCalled();
    expect(bridge.stop).not.toHaveBeenCalled();
    expect(isAudioSessionOwner(dictation)).toBe(true);
    await releaseAudioSession(dictation);

    // 2. Live duplex taken over by dictation awaits native bridge.stop() before expo-audio activates.
    expoAudio.setAudioModeAsync.mockClear();
    await controller.start();
    expect(controller.getState()).toEqual({ phase: "live" });

    const order: Array<string> = [];
    const nativeStopGate = Promise.withResolvers<void>();
    vi.mocked(bridge.stop).mockImplementationOnce(async () => {
      order.push("native:stop:start");
      await nativeStopGate.promise;
      order.push("native:stop:done");
    });
    expoAudio.setAudioModeAsync.mockImplementationOnce(async () => {
      order.push("dictation:setAudioMode");
    });

    const takeover = acquireAudioSession("recording");
    const activateTakeover = activateAudioSession(takeover);

    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(["native:stop:start"]);
    expect(expoAudio.setAudioModeAsync).not.toHaveBeenCalled();

    nativeStopGate.resolve();
    expect(await activateTakeover).toBe(true);
    expect(order).toEqual(["native:stop:start", "native:stop:done", "dictation:setAudioMode"]);
    expect(controller.getState()).toEqual({ phase: "suspended", reason: "interruption" });

    await releaseAudioSession(takeover);
  });

  it("does not deadlock when dictation takes over a live session with a queued restart", async () => {
    vi.clearAllMocks();
    const { bridge } = createFakeNativeBridge();
    const controller = createHubVoiceController({
      nativeBridge: bridge,
      getAppState: () => "active",
    });

    await controller.start();
    expect(controller.getState()).toEqual({ phase: "live" });

    const order: Array<string> = [];
    const nativeStopGate = Promise.withResolvers<void>();
    vi.mocked(bridge.stop).mockImplementationOnce(async () => {
      order.push("native:stop:start");
      await nativeStopGate.promise;
      order.push("native:stop:done");
    });
    expoAudio.setAudioModeAsync.mockImplementationOnce(async () => {
      order.push("dictation:setAudioMode");
    });

    // Queue a restart, then immediately preempt with dictation before the restart microtask runs.
    const restart = controller.start();
    const dictation = acquireAudioSession("recording");
    const activateDictation = activateAudioSession(dictation);

    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(["native:stop:start"]);
    expect(expoAudio.setAudioModeAsync).not.toHaveBeenCalled();

    nativeStopGate.resolve();
    expect(await activateDictation).toBe(true);
    await expect(restart).rejects.toThrow("preempted");
    expect(order).toEqual(["native:stop:start", "native:stop:done", "dictation:setAudioMode"]);
    expect(bridge.stop).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toEqual({ phase: "idle" });
    expect(isAudioSessionOwner(dictation)).toBe(true);

    await releaseAudioSession(dictation);
  });

  it("does not deadlock when dictation takes over during a pending native start with a queued restart", async () => {
    vi.clearAllMocks();
    const { bridge } = createFakeNativeBridge();
    const controller = createHubVoiceController({
      nativeBridge: bridge,
      getAppState: () => "active",
    });

    const order: Array<string> = [];
    const startGate = Promise.withResolvers<HubVoiceRouteInfo>();
    const startInvoked = Promise.withResolvers<void>();
    vi.mocked(bridge.start).mockImplementationOnce(() => {
      order.push("native:start:invoked");
      startInvoked.resolve();
      return startGate.promise;
    });
    vi.mocked(bridge.stop).mockImplementationOnce(async () => {
      order.push("native:stop");
    });
    expoAudio.setAudioModeAsync.mockImplementationOnce(async () => {
      order.push("dictation:setAudioMode");
    });

    const firstStart = controller.start();
    await startInvoked.promise;

    const queuedRestart = controller.start();
    const dictation = acquireAudioSession("recording");
    const activateDictation = activateAudioSession(dictation);

    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(["native:start:invoked"]);
    expect(expoAudio.setAudioModeAsync).not.toHaveBeenCalled();

    startGate.resolve(AIRPODS_ROUTE);

    await expect(firstStart).rejects.toThrow("stopped during startup");
    await expect(queuedRestart).rejects.toThrow("preempted");
    expect(await activateDictation).toBe(true);
    expect(order).toEqual(["native:start:invoked", "native:stop", "dictation:setAudioMode"]);
    expect(bridge.start).toHaveBeenCalledTimes(1);
    expect(bridge.stop).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toEqual({ phase: "idle" });
    expect(isAudioSessionOwner(dictation)).toBe(true);

    await releaseAudioSession(dictation);
  });

  it("makes idle controller stop() a no-op so A.start -> B.start -> A.stop never stops B", async () => {
    vi.clearAllMocks();
    const { bridge } = createFakeNativeBridge();
    const controllerA = createHubVoiceController({
      nativeBridge: bridge,
      getAppState: () => "active",
    });
    const controllerB = createHubVoiceController({
      nativeBridge: bridge,
      getAppState: () => "active",
    });

    // Stopping a never-started controller never calls native stop.
    await controllerA.stop();
    expect(bridge.stop).not.toHaveBeenCalled();

    await controllerA.start();
    expect(controllerA.getState()).toEqual({ phase: "live" });
    expect(bridge.start).toHaveBeenCalledTimes(1);
    expect(bridge.stop).toHaveBeenCalledTimes(0);

    await controllerB.start();
    expect(controllerA.getState()).toEqual({ phase: "suspended", reason: "interruption" });
    expect(controllerB.getState()).toEqual({ phase: "live" });
    expect(bridge.start).toHaveBeenCalledTimes(2);
    expect(bridge.stop).toHaveBeenCalledTimes(1);

    // Stale controller A calling stop() must NOT stop controller B's native engine.
    await controllerA.stop();
    expect(controllerA.getState()).toEqual({ phase: "idle" });
    expect(bridge.stop).toHaveBeenCalledTimes(1);
    expect(controllerB.getState()).toEqual({ phase: "live" });
    expect(getAudioSessionOwnerKind()).toBe("duplex");

    await controllerB.stop();
    expect(bridge.stop).toHaveBeenCalledTimes(2);
    expect(controllerB.getState()).toEqual({ phase: "idle" });
    expect(getAudioSessionOwnerKind()).toBeNull();
  });

  it("tears down and releases duplex ownership on terminal capture errors while ignoring non-terminal playout errors", async () => {
    vi.clearAllMocks();
    const { bridge, emit } = createFakeNativeBridge();
    const controller = createHubVoiceController({
      nativeBridge: bridge,
      getAppState: () => "active",
    });

    await controller.start();
    expect(controller.getState()).toEqual({ phase: "live" });
    expect(getAudioSessionOwnerKind()).toBe("duplex");

    // Non-terminal playout drain timeout leaves the duplex capture session live.
    emit("error", { code: "PLAYOUT_DRAIN_TIMEOUT", message: "drain timed out" });
    await Promise.resolve();
    expect(controller.getState()).toEqual({ phase: "live" });
    expect(getAudioSessionOwnerKind()).toBe("duplex");
    expect(bridge.stop).not.toHaveBeenCalled();

    // Terminal capture read error tears down the session and releases duplex ownership.
    emit("error", { code: "CAPTURE_READ_ERROR", message: "AudioRecord.read: -3" });
    await vi.waitFor(() => {
      expect(controller.getState()).toEqual({ phase: "idle" });
      expect(getAudioSessionOwnerKind()).toBeNull();
    });
    expect(bridge.stop).toHaveBeenCalledTimes(1);
  });

  it("preserves a suspension event emitted during native start instead of overwriting with live", async () => {
    vi.clearAllMocks();
    const { bridge, emit } = createFakeNativeBridge();
    const controller = createHubVoiceController({
      nativeBridge: bridge,
      getAppState: () => "active",
    });

    const startGate = Promise.withResolvers<HubVoiceRouteInfo>();
    const startInvoked = Promise.withResolvers<void>();
    vi.mocked(bridge.start).mockImplementationOnce(() => {
      startInvoked.resolve();
      return startGate.promise;
    });

    const startPromise = controller.start();
    await startInvoked.promise;

    emit("suspended", { reason: "route", detail: "headsetRemoved" });
    startGate.resolve(AIRPODS_ROUTE);

    await expect(startPromise).resolves.toEqual(AIRPODS_ROUTE);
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
    expect(getAudioSessionOwnerKind()).toBeNull();
  });

  it("resets loopback harness counters and latency samples on restart", async () => {
    const { bridge, emit } = createFakeNativeBridge();
    const { arbiter } = createFakeArbiter();
    const controller = createHubVoiceController({
      nativeBridge: bridge,
      audioSession: arbiter,
      getAppState: () => "active",
    });
    const harness = createDuplexLoopbackHarness(controller, { echoCapturedFramesToPlayout: true });

    await harness.start();
    await harness.injectTestPlayoutTone(20);
    emit("bargeIn", { kind: "restored", generation: 1, cutoffLatencyMs: 30 });
    emit("bargeIn", { kind: "confirmed", generation: 1, cutoffLatencyMs: 90 });
    emit("captureFrame", {
      utteranceId: "utt-1",
      seq: 1,
      pcm16: new Uint8Array(640),
      durationMs: 20,
      rmsDbfs: -20,
      isPreRoll: false,
    });
    emit("suspended", { reason: "interruption", detail: "began" });
    const firstReport = await harness.stop();
    expect(firstReport.meetsBargeInTarget).toBe(true);
    expect(firstReport.confirmedBargeIns).toBe(1);
    expect(firstReport.capturedBatches).toBe(1);

    // Second run with zero trials must start completely clean and never inherit meetsBargeInTarget.
    await harness.start();
    const secondReport = await harness.stop();
    expect(secondReport.capturedBatches).toBe(0);
    expect(secondReport.capturedBytes).toBe(0);
    expect(secondReport.playoutEnqueued).toBe(0);
    expect(secondReport.confirmedBargeIns).toBe(0);
    expect(secondReport.falseTriggerRestores).toBe(0);
    expect(secondReport.bargeInCutoffLatenciesMs).toEqual([]);
    expect(secondReport.bargeInCutoffP50Ms).toBeNull();
    expect(secondReport.bargeInCutoffP95Ms).toBeNull();
    expect(secondReport.meetsBargeInTarget).toBe(false);
    expect(secondReport.suspendedEvents).toEqual([]);
    expect(secondReport.routeTransitions).toEqual([AIRPODS_ROUTE]);
    expect(secondReport.leakedFramesWhileMuted).toBe(0);
  });

  it("emits suspended to JS listeners when composer dictation preempts a live duplex session, but not on self-initiated stop", async () => {
    vi.clearAllMocks();
    const { bridge } = createFakeNativeBridge();
    const controller = createHubVoiceController({
      nativeBridge: bridge,
      getAppState: () => "active",
    });

    const suspendedEvents: Array<{ reason: string; detail: string }> = [];
    const sub = controller.addListener("suspended", (event) => {
      suspendedEvents.push({ reason: event.reason, detail: event.detail });
    });

    try {
      await controller.start();
      expect(controller.getState()).toEqual({ phase: "live" });

      // Composer dictation acquires the shared audioSession and preempts duplex audio.
      const dictation = acquireAudioSession("recording");
      expect(await activateAudioSession(dictation)).toBe(true);

      expect(controller.getState()).toEqual({ phase: "suspended", reason: "interruption" });
      expect(suspendedEvents).toEqual([
        {
          reason: "interruption",
          detail: "Audio session preempted by another audio owner.",
        },
      ]);

      await releaseAudioSession(dictation);

      // Restarting duplex and calling our own stop() must NOT emit a spurious suspended event.
      suspendedEvents.length = 0;
      await controller.start();
      expect(controller.getState()).toEqual({ phase: "live" });
      await controller.stop();
      expect(controller.getState()).toEqual({ phase: "idle" });
      expect(suspendedEvents).toEqual([]);
    } finally {
      sub.remove();
    }
  });
});
