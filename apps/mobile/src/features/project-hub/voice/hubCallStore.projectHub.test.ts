import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  decodeProjectHubVoiceBinaryFrame,
  encodeProjectHubVoiceBinaryFrame,
  type ProjectHubVoiceActionProposal,
  type ProjectHubVoiceConfirmOutput,
  type ProjectHubVoiceOpenOutput,
  type ProjectHubVoiceSpeechConfig,
} from "@t3tools/contracts/projectHub";

import type {
  HubVoiceNativeEvents,
  HubVoiceRouteInfo,
} from "../../../../modules/t3-hub-voice/src/T3HubVoice.types.ts";
import type { HubVoiceController } from "../../../../modules/t3-hub-voice/src/T3HubVoiceModule.ts";
import {
  appendBoundedHubCallCaption,
  confirmHubCallAction,
  dismissHubCallAction,
  endHubCall,
  getHubCallSnapshot,
  interruptHubCallSpeaking,
  MAX_HUB_CALL_CAPTION_BYTES,
  MAX_HUB_CALL_CAPTIONS,
  repeatHubCallLastClause,
  resetHubCallStoreForTests,
  resumeHubCall,
  setHubCallPreferSpeaker,
  startConsentedHubCall,
  toggleHubCallMute,
  undoDismissHubCallAction,
  type HubCallAppStateStatus,
  type HubCallRuntimeDeps,
  type HubCallSocketLike,
  type HubCallTarget,
} from "./hubCallRuntime";

const ENV_ID = EnvironmentId.make("env-mobile-voice");
const PROJECT_ID = ProjectId.make("proj-mobile-voice");
const COORD_THREAD_ID = ThreadId.make("thread-mobile-coord");

const TEST_TARGET: HubCallTarget = {
  hubRef: {
    environmentId: ENV_ID,
    projectId: PROJECT_ID,
    coordinatorThreadId: COORD_THREAD_ID,
  },
  hubName: "T3 Code Hub",
  environmentLabel: "Devbox",
};

const TEST_SPEECH: ProjectHubVoiceSpeechConfig = {
  stt: { kind: "local" },
  tts: { kind: "local", model: "kokoro" },
};

const SPEAKER_ROUTE: HubVoiceRouteInfo = {
  inputName: "Built-in Mic",
  outputName: "Speaker",
  kind: "speaker",
  isPrivateRoute: false,
  voiceProcessingActive: true,
};

const EARPIECE_ROUTE: HubVoiceRouteInfo = {
  inputName: "Built-in Mic",
  outputName: "Earpiece",
  kind: "earpiece",
  isPrivateRoute: true,
  voiceProcessingActive: true,
};

const AIRPODS_ROUTE: HubVoiceRouteInfo = {
  inputName: "AirPods Pro",
  outputName: "AirPods Pro",
  kind: "bluetoothHfp",
  isPrivateRoute: true,
  voiceProcessingActive: true,
};

class FakeSocket implements HubCallSocketLike {
  native?: NonNullable<HubCallSocketLike["native"]>;
  binaryType = "arraybuffer";
  readyState = 0;
  bufferedAmount = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  readonly sentControl: Array<Record<string, unknown>> = [];
  readonly sentBinary: Array<Uint8Array> = [];
  closeCalls = 0;

  send(data: string | Uint8Array | ArrayBuffer): void {
    if (typeof data === "string") {
      this.sentControl.push(JSON.parse(data) as Record<string, unknown>);
    } else if (data instanceof Uint8Array) {
      this.sentBinary.push(new Uint8Array(data));
    } else {
      this.sentBinary.push(new Uint8Array(data));
    }
  }

  close(): void {
    this.closeCalls += 1;
    this.readyState = 3;
  }

  triggerOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  triggerServerJson(frame: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  triggerServerBinary(bytes: Uint8Array): void {
    this.onmessage?.({ data: bytes });
  }

  triggerClose(): void {
    this.readyState = 3;
    this.onclose?.({});
  }
}

class FakeNativeController implements HubVoiceController {
  isAvailable = true;
  capabilities = {
    available: true,
    platform: "ios" as const,
    voiceProcessing: true,
    hardwareAec: true,
    hardwareNs: true,
    bluetoothHfp: true,
    bluetoothBle: false,
  };
  private listeners = new Map<keyof HubVoiceNativeEvents, Set<(payload: unknown) => void>>();
  readonly startCalls: Array<{ preferSpeaker?: boolean | undefined }> = [];
  stopCount = 0;
  readonly mutedCalls: boolean[] = [];
  readonly enqueuedChunks: Array<{
    generation: number;
    seq: number;
    format: string;
    bytes: number;
  }> = [];
  readonly cancelCalls: number[] = [];
  nextRoute: HubVoiceRouteInfo = SPEAKER_ROUTE;
  nextCancelPlayedMs = 420;
  private phase: "idle" | "live" | "suspended" = "idle";

  getState() {
    return this.phase === "suspended"
      ? ({ phase: "suspended", reason: "route" } as const)
      : ({ phase: this.phase } as const);
  }

  async getRouteInfo() {
    return this.nextRoute;
  }

  async start(config?: { readonly preferSpeaker?: boolean }) {
    this.startCalls.push({ preferSpeaker: config?.preferSpeaker });
    this.phase = "live";
    return config?.preferSpeaker === false ? EARPIECE_ROUTE : this.nextRoute;
  }

  async stop() {
    this.stopCount += 1;
    this.phase = "idle";
  }

  async setMuted(muted: boolean) {
    this.mutedCalls.push(muted);
  }

  async enqueuePlayout(chunk: {
    readonly generation: number;
    readonly seq: number;
    readonly format: "pcm16" | "mp3";
    readonly data: Uint8Array;
  }) {
    this.enqueuedChunks.push({
      generation: chunk.generation,
      seq: chunk.seq,
      format: chunk.format,
      bytes: chunk.data.byteLength,
    });
    return true;
  }

  async cancelPlayout(generation: number) {
    this.cancelCalls.push(generation);
    return this.nextCancelPlayedMs;
  }

  addListener<K extends keyof HubVoiceNativeEvents>(
    event: K,
    listener: (payload: HubVoiceNativeEvents[K]) => void,
  ) {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener as (payload: unknown) => void);
    return {
      remove: () => {
        set?.delete(listener as (payload: unknown) => void);
      },
    };
  }

  emit<K extends keyof HubVoiceNativeEvents>(event: K, payload: HubVoiceNativeEvents[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const listener of Array.from(set)) {
      listener(payload);
    }
  }
}

function makeHarness(
  overrides: Partial<HubCallRuntimeDeps> = {},
  native?: HubCallSocketLike["native"],
) {
  const sockets: FakeSocket[] = [];
  const controller = new FakeNativeController();
  let appState: HubCallAppStateStatus = "active";
  const appStateListeners = new Set<(state: string) => void>();
  let nowMs = 1_700_000_000_000;
  let openEpoch = 0;

  const voiceOpen = vi.fn(
    async (
      _envId: EnvironmentId,
      input: { readonly callId?: string },
    ): Promise<ProjectHubVoiceOpenOutput> => {
      openEpoch += 1;
      return {
        callId: input.callId ?? "voice-call-1",
        epoch: openEpoch,
        grantToken: `grant-${openEpoch}`,
        expiresAt: new Date(nowMs + 30_000).toISOString(),
        roster: [TEST_TARGET.hubRef],
        capabilities: {
          nativeTurnDetection: true,
          nativeBargeIn: true,
          voices: "per-speaker",
        },
      };
    },
  );

  const voiceConfirm = vi.fn(
    async (
      _envId: EnvironmentId,
      input: { readonly callId: string; readonly epoch: number; readonly proposalId: string },
    ): Promise<ProjectHubVoiceConfirmOutput> => ({
      callId: input.callId,
      epoch: input.epoch,
      proposalId: input.proposalId,
      target: TEST_TARGET.hubRef,
      status: "started",
      deliveryId: "delivery-1",
      runId: RunId.make("run-1"),
    }),
  );

  const getMediaUrl = vi.fn(async () => "wss://devbox.ts.net/ws/project-hub/voice?wsTicket=t1");
  const requestMicPermission = vi.fn(async () => ({ granted: true, canAskAgain: true }));

  const deps: HubCallRuntimeDeps = {
    voiceOpen,
    voiceConfirm,
    getMediaUrl,
    requestMicPermission,
    createWebSocket: () => {
      const sock = new FakeSocket();
      if (native) sock.native = native;
      sockets.push(sock);
      return sock;
    },
    createVoiceController: () => controller,
    getAppState: () => appState,
    subscribeAppState: (listener) => {
      appStateListeners.add(listener);
      return {
        remove: () => {
          appStateListeners.delete(listener);
        },
      };
    },
    now: () => nowMs,
    generateId: () => "dev-uuid-1",
    ...overrides,
  };

  const setAppState = (next: HubCallAppStateStatus) => {
    appState = next;
    for (const listener of Array.from(appStateListeners)) {
      listener(next);
    }
  };

  const advanceNow = (deltaMs: number) => {
    nowMs += deltaMs;
  };

  const bringLive = async (actionsSupported = true, heartbeatIntervalMs = 10_000) => {
    await startConsentedHubCall({ target: TEST_TARGET, speech: TEST_SPEECH, deps });
    const sock = sockets.at(-1)!;
    sock.triggerOpen();
    sock.triggerServerJson({
      kind: "ready",
      callId: "voice-call-1",
      epoch: openEpoch,
      seq: 1,
      capabilities: {
        nativeTurnDetection: true,
        nativeBargeIn: true,
        voices: "per-speaker",
      },
      roster: [TEST_TARGET.hubRef],
      heartbeatIntervalMs,
      actionsSupported,
    });
    await Promise.resolve();
    await Promise.resolve();
    return sock;
  };

  return {
    deps,
    sockets,
    controller,
    voiceOpen,
    voiceConfirm,
    getMediaUrl,
    requestMicPermission,
    setAppState,
    advanceNow,
    bringLive,
  };
}

function makeProposal(
  overrides: Partial<ProjectHubVoiceActionProposal> = {},
): ProjectHubVoiceActionProposal {
  return {
    proposalId: "prop-1",
    utteranceId: "utt-1",
    target: TEST_TARGET.hubRef,
    action: { kind: "send", text: "Kick off the mobile B5 test run." },
    summary: "Send instruction to Coordinator",
    createdAt: new Date(1_700_000_000_000).toISOString(),
    expiresAt: new Date(1_700_000_060_000).toISOString(),
    locked: false,
    ...overrides,
  };
}

describe("hubCallStore", () => {
  afterEach(async () => {
    vi.useRealTimers();
    await resetHubCallStoreForTests();
  });

  it("refuses to start a voice call from the background without opening RPC or native mic", async () => {
    const h = makeHarness({ getAppState: () => "background" });
    await startConsentedHubCall({ target: TEST_TARGET, speech: TEST_SPEECH, deps: h.deps });

    expect(h.voiceOpen).not.toHaveBeenCalled();
    expect(h.controller.startCalls).toHaveLength(0);
    expect(getHubCallSnapshot().error?.code).toBe("background_start_forbidden");
  });

  it("surfaces mic permission denial without calling voiceOpen", async () => {
    const h = makeHarness({
      requestMicPermission: vi.fn(async () => ({ granted: false, canAskAgain: false })),
    });
    await startConsentedHubCall({ target: TEST_TARGET, speech: TEST_SPEECH, deps: h.deps });

    expect(h.voiceOpen).not.toHaveBeenCalled();
    expect(getHubCallSnapshot().error?.code).toBe("mic_permission_denied_permanent");
  });

  it("completes auth handshake, pumps bounded PCM16 uplink only when live and unmuted, and serializes MP3 downlink", async () => {
    const h = makeHarness();
    const sock = await h.bringLive(true);

    expect(sock.sentControl[0]).toMatchObject({
      kind: "auth",
      callId: "voice-call-1",
      epoch: 1,
      grantToken: "grant-1",
      deviceId: "mobile-dev-uuid-1",
    });
    expect(sock.sentControl[1]).toMatchObject({
      kind: "visibility",
      state: "foreground",
    });
    expect(h.controller.startCalls).toHaveLength(1);
    expect(getHubCallSnapshot().call.lifecycle.kind).toBe("live");

    // Native utterance emits string ID ("utt-1") -> mapped to positive integer wire ID 1.
    h.controller.emit("utterance", { utteranceId: "utt-1", reason: "started", durationMs: 20 });
    h.controller.emit("captureFrame", {
      utteranceId: "utt-1",
      seq: 1,
      pcm16: new Uint8Array(2_560).fill(7),
      durationMs: 80,
      rmsDbfs: -20,
      isPreRoll: false,
    });
    h.controller.emit("utterance", { utteranceId: "utt-1", reason: "endpoint", durationMs: 420 });

    expect(sock.sentBinary).toHaveLength(1);
    const decodedUplink = decodeProjectHubVoiceBinaryFrame(sock.sentBinary[0]!, "uplink_pcm16");
    expect(decodedUplink.ok).toBe(true);
    if (decodedUplink.ok) {
      expect(decodedUplink.frame.streamId).toBe(1);
      expect(decodedUplink.frame.payload.byteLength).toBe(2_560);
    }
    expect(sock.sentControl.some((f) => f.kind === "utterance.end" && f.utteranceId === 1)).toBe(
      true,
    );

    // Muting stops uplink audio transmission immediately.
    toggleHubCallMute();
    expect(h.controller.mutedCalls).toEqual([true]);
    h.controller.emit("captureFrame", {
      utteranceId: "utt-2",
      seq: 2,
      pcm16: new Uint8Array(640).fill(9),
      durationMs: 20,
      rmsDbfs: -18,
      isPreRoll: false,
    });
    expect(sock.sentBinary).toHaveLength(1);

    // Downlink MP3 chunk validates via contract and drains cleanly.
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 2,
        type: "turn.started",
        turnId: "turn-1",
        generation: 1,
        speaker: TEST_TARGET.hubRef,
      },
    });
    sock.triggerServerBinary(
      encodeProjectHubVoiceBinaryFrame({
        direction: "downlink_mp3",
        epoch: 1,
        streamId: 1,
        seq: 1,
        payload: new Uint8Array([0xff, 0xfb, 0x90, 0x00]),
      }),
    );
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 3,
        type: "turn.audio_end",
        turnId: "turn-1",
        generation: 1,
        clauseSeq: 1,
        lastAudioSeq: 1,
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.controller.enqueuedChunks).toEqual([
      { generation: 1, seq: 1, format: "mp3", bytes: 4 },
    ]);

    h.controller.emit("playoutDrained", { generation: 1, playedMs: 650 });
    expect(
      sock.sentControl.some(
        (f) => f.kind === "playout.drained" && f.turnId === "turn-1" && f.generation === 1,
      ),
    ).toBe(true);
    expect(getHubCallSnapshot().hasRepeatableClause).toBe(true);

    repeatHubCallLastClause();
    expect(sock.sentControl.some((f) => f.kind === "repeat")).toBe(true);
  });

  it("handles confirmed barge-in and manual Stop speaking by invalidating generation and sending cancel", async () => {
    const h = makeHarness();
    const sock = await h.bringLive();

    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 2,
        type: "turn.started",
        turnId: "turn-1",
        generation: 1,
        speaker: TEST_TARGET.hubRef,
      },
    });
    sock.triggerServerBinary(
      encodeProjectHubVoiceBinaryFrame({
        direction: "downlink_mp3",
        epoch: 1,
        streamId: 1,
        seq: 1,
        payload: new Uint8Array([1, 2, 3, 4]),
      }),
    );
    h.advanceNow(300);
    h.controller.emit("bargeIn", { kind: "confirmed", generation: 1, cutoffLatencyMs: 95 });

    expect(getHubCallSnapshot().call.cancelledGeneration).toBe(1);
    expect(getHubCallSnapshot().call.playback.kind).toBe("quiet");
    expect(
      sock.sentControl.some(
        (f) => f.kind === "cancel" && f.generation === 1 && Number(f.playedMs) >= 300,
      ),
    ).toBe(true);

    // Start generation 2 and use manual Stop speaking.
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 3,
        type: "turn.started",
        turnId: "turn-2",
        generation: 2,
        speaker: TEST_TARGET.hubRef,
      },
    });
    await interruptHubCallSpeaking();
    expect(h.controller.cancelCalls).toEqual([2]);
    expect(getHubCallSnapshot().call.cancelledGeneration).toBe(2);
    expect(
      sock.sentControl.some((f) => f.kind === "cancel" && f.generation === 2 && f.playedMs === 420),
    ).toBe(true);
  });

  it("stages a locked proposal until unlock without stopping the native owner", async () => {
    const native: NonNullable<HubCallSocketLike["native"]> = { arm: vi.fn(), onState: null };
    const h = makeHarness({}, native);
    const socket = await h.bringLive();
    expect(native.arm).toHaveBeenCalledOnce();
    native.onState?.("armed", "");
    h.setAppState("inactive");
    h.setAppState("background");
    socket.triggerServerJson({
      kind: "event",
      event: {
        type: "action.proposed",
        callId: "voice-call-1",
        epoch: 1,
        seq: 2,
        proposal: makeProposal(),
      },
    });
    expect(getHubCallSnapshot().action).toMatchObject({ kind: "staged", locked: true });
    await confirmHubCallAction({ proposalId: "prop-1", voiceConfirm: h.voiceConfirm });
    expect(h.voiceConfirm).not.toHaveBeenCalled();
    h.setAppState("active");
    expect(getHubCallSnapshot().action).toMatchObject({ kind: "staged", locked: false });
    expect(h.controller.stopCount).toBe(0);
  });

  it("a fresh native media epoch while locked never starts the microphone again", async () => {
    const native: NonNullable<HubCallSocketLike["native"]> = { arm: vi.fn(), onState: null };
    const h = makeHarness({}, native);
    const socket = await h.bringLive();
    native.onState?.("armed", "");
    h.setAppState("background");
    native.onState?.("muted", "true");
    socket.triggerServerJson({
      kind: "ready",
      callId: "voice-call-1",
      epoch: 2,
      seq: 1,
      roster: [TEST_TARGET.hubRef],
      capabilities: { nativeTurnDetection: true, nativeBargeIn: true, voices: "per-speaker" },
      heartbeatIntervalMs: 10000,
      actionsSupported: true,
    });
    expect(getHubCallSnapshot().call).toMatchObject({
      lifecycle: { kind: "live", epoch: 2 },
      localMuted: true,
    });
    expect(h.controller.startCalls).toHaveLength(1);
  });

  it("falls back to suspension when controls have not acknowledged startup", async () => {
    const native: NonNullable<HubCallSocketLike["native"]> = { arm: vi.fn(), onState: null };
    const h = makeHarness({}, native);
    await h.bringLive();
    h.setAppState("background");
    native.onState?.("armed", "");
    expect(getHubCallSnapshot().call.lifecycle.kind).toBe("suspended");
    expect(h.controller.stopCount).toBe(1);
  });

  it("immediately suspends and flushes native buffers when AppState leaves foreground, and re-acquires fresh grant if socket closed", async () => {
    const h = makeHarness();
    const sock1 = await h.bringLive(true);

    // Leaving foreground immediately suspends and stops native audio capture/playout.
    h.setAppState("background");
    expect(getHubCallSnapshot().call.lifecycle.kind).toBe("suspended");
    expect(h.controller.stopCount).toBeGreaterThanOrEqual(1);
    expect(sock1.sentControl.some((f) => f.kind === "visibility" && f.state === "background")).toBe(
      true,
    );
    expect(sock1.sentControl.some((f) => f.kind === "suspend" && f.reason === "interruption")).toBe(
      true,
    );

    // Cannot resume while still backgrounded.
    await resumeHubCall();
    expect(getHubCallSnapshot().error?.code).toBe("background_start_forbidden");

    // Simulate OS closing WebSocket while backgrounded -> stays suspended, marks socketDisconnected.
    sock1.triggerClose();
    expect(getHubCallSnapshot().call.lifecycle.kind).toBe("suspended");
    expect(getHubCallSnapshot().socketDisconnected).toBe(true);

    // Returning to foreground and tapping Resume re-acquires fresh grant (epoch 2) + fresh media WS.
    h.setAppState("active");
    await resumeHubCall();
    expect(h.voiceOpen).toHaveBeenCalledTimes(2);
    expect(h.voiceOpen.mock.calls[1]?.[1]).toMatchObject({ callId: "voice-call-1" });
    expect(h.sockets).toHaveLength(2);

    const sock2 = h.sockets[1]!;
    sock2.triggerOpen();
    sock2.triggerServerJson({
      kind: "ready",
      callId: "voice-call-1",
      epoch: 2,
      seq: 1,
      capabilities: {
        nativeTurnDetection: true,
        nativeBargeIn: true,
        voices: "per-speaker",
      },
      roster: [TEST_TARGET.hubRef],
      heartbeatIntervalMs: 10_000,
      actionsSupported: true,
    });
    await Promise.resolve();
    const resumedLifecycle = getHubCallSnapshot().call.lifecycle;
    expect(resumedLifecycle.kind).toBe("live");
    expect(resumedLifecycle.kind === "live" ? resumedLifecycle.epoch : 0).toBe(2);
  });

  it("suspends on 3 missed heartbeats and resumes cleanly on route loss", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    const sock = await h.bringLive(true, 10_000);

    // 4 ticks: tick 1 sends hb (awaiting=true), ticks 2/3/4 count misses 1/2/3 -> suspend("network").
    vi.advanceTimersByTime(10_000);
    vi.advanceTimersByTime(10_000);
    vi.advanceTimersByTime(10_000);
    expect(getHubCallSnapshot().call.lifecycle.kind).toBe("live");
    vi.advanceTimersByTime(10_000);

    const suspendedLifecycle = getHubCallSnapshot().call.lifecycle;
    expect(suspendedLifecycle.kind).toBe("suspended");
    expect(suspendedLifecycle.kind === "suspended" ? suspendedLifecycle.reason : null).toBe(
      "network",
    );
    expect(sock.sentControl.some((f) => f.kind === "suspend" && f.reason === "network")).toBe(true);
  });

  it("handles headset unplug route suspension and same-socket foreground resume", async () => {
    const h = makeHarness();
    h.controller.nextRoute = AIRPODS_ROUTE;
    const sock = await h.bringLive();

    // Headset unplug emits route suspension.
    h.controller.emit("suspended", {
      reason: "route",
      detail: "oldDeviceUnavailable",
      route: SPEAKER_ROUTE,
    });
    expect(getHubCallSnapshot().call.lifecycle.kind).toBe("suspended");
    expect(getHubCallSnapshot().routeInfo?.kind).toBe("speaker");
    expect(sock.sentControl.some((f) => f.kind === "suspend" && f.reason === "route")).toBe(true);

    // Same-socket foreground resume sends `resume` FIRST while keeping native audio stopped,
    // and only restarts native duplex audio after a matching foreground `resumed` arrives.
    h.controller.nextRoute = SPEAKER_ROUTE;
    await resumeHubCall();
    expect(h.controller.startCalls).toHaveLength(1);
    expect(sock.sentControl.some((f) => f.kind === "resume")).toBe(true);
    expect(getHubCallSnapshot().call.lifecycle.kind).toBe("suspended");

    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 2,
        type: "resumed",
        actionsSupported: true,
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.controller.startCalls).toHaveLength(2);
    expect(getHubCallSnapshot().call.lifecycle.kind).toBe("live");
  });

  it("toggles speaker preference on built-in routes but never overrides private headset routes", async () => {
    const h = makeHarness();
    h.controller.nextRoute = SPEAKER_ROUTE;
    await h.bringLive();

    await setHubCallPreferSpeaker(false);
    expect(getHubCallSnapshot().preferSpeaker).toBe(false);
    expect(getHubCallSnapshot().routeInfo?.kind).toBe("earpiece");
    expect(h.controller.startCalls).toHaveLength(2);

    // Switch to AirPods route -> toggling speaker must NOT restart native session.
    h.controller.emit("routeChange", AIRPODS_ROUTE);
    await setHubCallPreferSpeaker(true);
    expect(h.controller.startCalls).toHaveLength(2);
  });

  it("drives ActionStrip proposals through confirm, dismiss/undo, receipts, and clears on end", async () => {
    const h = makeHarness();
    const sock = await h.bringLive(true);
    const proposal = makeProposal();

    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 2,
        type: "action.proposed",
        proposal,
      },
    });
    expect(getHubCallSnapshot().action.kind).toBe("staged");

    // Dismiss + Undo send wire effects.
    dismissHubCallAction("prop-1");
    expect(getHubCallSnapshot().action.kind).toBe("dismissed");
    expect(
      sock.sentControl.some((f) => f.kind === "action.dismiss" && f.proposalId === "prop-1"),
    ).toBe(true);

    undoDismissHubCallAction("prop-1");
    expect(
      sock.sentControl.some((f) => f.kind === "action.restore" && f.proposalId === "prop-1"),
    ).toBe(true);

    // Server restages proposal -> user confirms via projectHub.voiceConfirm.
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 3,
        type: "action.proposed",
        proposal,
      },
    });
    await confirmHubCallAction({
      proposalId: "prop-1",
      voiceConfirm: h.voiceConfirm,
    });
    expect(h.voiceConfirm).toHaveBeenCalledTimes(1);
    const actionState = getHubCallSnapshot().action;
    expect(actionState.kind).toBe("confirmed");
    if (actionState.kind === "confirmed") {
      expect(actionState.receipt.status).toBe("started");
    }

    // End call tears down WS, stops native controller, and wipes captions + action state.
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 4,
        type: "heard",
        utteranceId: "utt-1",
        text: "Check status",
        final: true,
      },
    });
    expect(getHubCallSnapshot().captions).toHaveLength(1);

    await endHubCall("user_ended");
    expect(sock.sentControl.some((f) => f.kind === "end")).toBe(true);
    expect(sock.closeCalls).toBe(1);
    expect(h.controller.stopCount).toBeGreaterThanOrEqual(1);
    expect(getHubCallSnapshot().captions).toEqual([]);
    expect(getHubCallSnapshot().action.kind).toBe("empty");
    expect(getHubCallSnapshot().call.lifecycle.kind).toBe("idle");
  });

  it("enforces bounded in-memory captions (max 100 lines, max 512 bytes each)", () => {
    let captions = appendBoundedHubCallCaption([], {
      id: "long",
      speaker: "hub",
      speakerLabel: "Hub",
      text: "a".repeat(800),
      final: true,
    });
    expect(new TextEncoder().encode(captions[0]!.text).byteLength).toBeLessThanOrEqual(
      MAX_HUB_CALL_CAPTION_BYTES,
    );

    for (let i = 0; i < MAX_HUB_CALL_CAPTIONS + 25; i += 1) {
      captions = appendBoundedHubCallCaption(captions, {
        id: `cap-${i}`,
        speaker: "user",
        speakerLabel: "",
        text: `Line ${i}`,
        final: true,
      });
    }
    expect(captions).toHaveLength(MAX_HUB_CALL_CAPTIONS);
    expect(captions[0]!.id).toBe("cap-25");
  });

  // P1-1: Mute intent during pending voiceOpen / media setup must persist through ready and block uplink PCM.
  it("preserves mute intent toggled while voiceOpen and media setup are pending", async () => {
    const voiceOpenGate = Promise.withResolvers<ProjectHubVoiceOpenOutput>();
    const h = makeHarness({
      voiceOpen: vi.fn(() => voiceOpenGate.promise),
    });

    const startPromise = startConsentedHubCall({
      target: TEST_TARGET,
      speech: TEST_SPEECH,
      deps: h.deps,
    });
    await Promise.resolve();

    // User taps Mute before voiceOpen / media WS ticket completes.
    toggleHubCallMute();
    expect(getHubCallSnapshot().call.localMuted).toBe(true);

    voiceOpenGate.resolve({
      callId: "voice-call-1",
      epoch: 1,
      grantToken: "grant-1",
      expiresAt: new Date(1_700_000_030_000).toISOString(),
      roster: [TEST_TARGET.hubRef],
      capabilities: {
        nativeTurnDetection: true,
        nativeBargeIn: true,
        voices: "per-speaker",
      },
    });
    await startPromise;

    expect(getHubCallSnapshot().call.localMuted).toBe(true);
    const sock = h.sockets[0]!;
    sock.triggerOpen();
    sock.triggerServerJson({
      kind: "ready",
      callId: "voice-call-1",
      epoch: 1,
      seq: 1,
      capabilities: {
        nativeTurnDetection: true,
        nativeBargeIn: true,
        voices: "per-speaker",
      },
      roster: [TEST_TARGET.hubRef],
      heartbeatIntervalMs: 10_000,
      actionsSupported: true,
    });
    await vi.waitFor(() => {
      expect(getHubCallSnapshot().routeInfo).not.toBeNull();
    });

    expect(getHubCallSnapshot().call.localMuted).toBe(true);
    expect(h.controller.mutedCalls).toEqual([true]);
    expect(sock.sentControl.some((f) => f.kind === "mute" && f.muted === true)).toBe(true);

    // Zero PCM frames may be transmitted while muted.
    h.controller.emit("utterance", { utteranceId: "utt-muted", reason: "started", durationMs: 20 });
    h.controller.emit("captureFrame", {
      utteranceId: "utt-muted",
      seq: 1,
      pcm16: new Uint8Array(640).fill(5),
      durationMs: 20,
      rmsDbfs: -20,
      isPreRoll: false,
    });
    expect(sock.sentBinary).toHaveLength(0);

    // Unmuting enables PCM uplink transmission again.
    toggleHubCallMute();
    expect(getHubCallSnapshot().call.localMuted).toBe(false);
    h.controller.emit("utterance", { utteranceId: "utt-live", reason: "started", durationMs: 20 });
    h.controller.emit("captureFrame", {
      utteranceId: "utt-live",
      seq: 2,
      pcm16: new Uint8Array(640).fill(6),
      durationMs: 20,
      rmsDbfs: -20,
      isPreRoll: false,
    });
    expect(sock.sentBinary).toHaveLength(1);
  });

  // P1-2: Backgrounding and returning during slow voiceOpen / media ticket fetch must invalidate setup.
  it("invalidates setup if app backgrounds and returns during slow voiceOpen or media ticket fetch", async () => {
    const voiceOpenGate = Promise.withResolvers<ProjectHubVoiceOpenOutput>();
    const h = makeHarness({
      voiceOpen: vi.fn(() => voiceOpenGate.promise),
    });

    const startPromise = startConsentedHubCall({
      target: TEST_TARGET,
      speech: TEST_SPEECH,
      deps: h.deps,
    });
    await Promise.resolve();

    // User backgrounds AND returns to foreground before voiceOpen settles.
    h.setAppState("background");
    h.setAppState("active");

    voiceOpenGate.resolve({
      callId: "voice-call-1",
      epoch: 1,
      grantToken: "grant-1",
      expiresAt: new Date(1_700_000_030_000).toISOString(),
      roster: [TEST_TARGET.hubRef],
      capabilities: {
        nativeTurnDetection: true,
        nativeBargeIn: true,
        voices: "per-speaker",
      },
    });
    await startPromise;

    expect(h.getMediaUrl).not.toHaveBeenCalled();
    expect(h.sockets).toHaveLength(0);
    expect(h.controller.startCalls).toHaveLength(0);
    expect(getHubCallSnapshot().error?.code).toBe("background_start_forbidden");
  });

  // P1-2: Tolerate transient "inactive" OS permission sheet flicker during requestMicPermission,
  // but abort if "background" occurs or if AppState is still not "active" after permission resolves.
  it("tolerates transient inactive flicker during OS mic permission sheet but aborts on background or lingering inactive", async () => {
    // 1. Transient inactive -> active during requestMicPermission succeeds.
    const permGate1 = Promise.withResolvers<{ granted: boolean; canAskAgain: boolean }>();
    const h1 = makeHarness({
      requestMicPermission: vi.fn(() => permGate1.promise),
    });
    const start1 = startConsentedHubCall({
      target: TEST_TARGET,
      speech: TEST_SPEECH,
      deps: h1.deps,
    });
    await Promise.resolve();
    h1.setAppState("inactive");
    h1.setAppState("active");
    permGate1.resolve({ granted: true, canAskAgain: true });
    await start1;
    expect(h1.voiceOpen).toHaveBeenCalledOnce();
    await resetHubCallStoreForTests();

    // 2. Background -> active during requestMicPermission aborts setup.
    const permGate2 = Promise.withResolvers<{ granted: boolean; canAskAgain: boolean }>();
    const h2 = makeHarness({
      requestMicPermission: vi.fn(() => permGate2.promise),
    });
    const start2 = startConsentedHubCall({
      target: TEST_TARGET,
      speech: TEST_SPEECH,
      deps: h2.deps,
    });
    await Promise.resolve();
    h2.setAppState("background");
    h2.setAppState("active");
    permGate2.resolve({ granted: true, canAskAgain: true });
    await start2;
    expect(h2.voiceOpen).not.toHaveBeenCalled();
    expect(h2.controller.startCalls).toHaveLength(0);
    expect(getHubCallSnapshot().error?.code).toBe("background_start_forbidden");
    await resetHubCallStoreForTests();

    // 3. Still inactive when requestMicPermission resolves aborts setup.
    const permGate3 = Promise.withResolvers<{ granted: boolean; canAskAgain: boolean }>();
    const h3 = makeHarness({
      requestMicPermission: vi.fn(() => permGate3.promise),
    });
    const start3 = startConsentedHubCall({
      target: TEST_TARGET,
      speech: TEST_SPEECH,
      deps: h3.deps,
    });
    await Promise.resolve();
    h3.setAppState("inactive");
    permGate3.resolve({ granted: true, canAskAgain: true });
    await start3;
    expect(h3.voiceOpen).not.toHaveBeenCalled();
    expect(h3.controller.startCalls).toHaveLength(0);
    expect(getHubCallSnapshot().error?.code).toBe("background_start_forbidden");
  });

  // P1-3: Single-flight resume prevents duplicate resume frames and handles drop-before-resumed & late resumed after suspend.
  it("enforces single-flight same-socket resume and ignores late resumed after socket drop or suspend", async () => {
    const h = makeHarness();
    const sock = await h.bringLive();

    h.controller.emit("suspended", { reason: "route", detail: "headsetRemoved" });
    expect(getHubCallSnapshot().call.lifecycle.kind).toBe("suspended");

    // Concurrent double-tap sends only one `resume` frame and keeps native audio stopped.
    await Promise.all([resumeHubCall(), resumeHubCall()]);
    expect(sock.sentControl.filter((f) => f.kind === "resume")).toHaveLength(1);
    expect(h.controller.startCalls).toHaveLength(1);

    // Backgrounding invalidates the pending resume; a late `resumed` after returning must NOT mark call live or start mic.
    h.setAppState("background");
    h.setAppState("active");
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 2,
        type: "resumed",
        actionsSupported: true,
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(getHubCallSnapshot().call.lifecycle.kind).toBe("suspended");
    expect(h.controller.startCalls).toHaveLength(1);

    // Retry resume, then drop socket before `resumed`: native mic stays stopped and call stays suspended (socketDisconnected).
    await resumeHubCall();
    expect(sock.sentControl.filter((f) => f.kind === "resume")).toHaveLength(2);
    expect(h.controller.startCalls).toHaveLength(1);
    sock.triggerClose();
    expect(getHubCallSnapshot().call.lifecycle.kind).toBe("suspended");
    expect(getHubCallSnapshot().socketDisconnected).toBe(true);
    expect(h.controller.startCalls).toHaveLength(1);
  });

  // P1-3: Backgrounding while native controller.start() is awaiting after `resumed` stops mic and never marks call live.
  it("stops native audio and stays suspended if app backgrounds while resume controller.start() is in flight", async () => {
    const h = makeHarness();
    const sock = await h.bringLive();

    h.controller.emit("suspended", { reason: "route", detail: "headsetRemoved" });
    await resumeHubCall();

    const startGate = Promise.withResolvers<HubVoiceRouteInfo>();
    const startSpy = vi
      .spyOn(h.controller, "start")
      .mockImplementationOnce(() => startGate.promise);

    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 2,
        type: "resumed",
        actionsSupported: true,
      },
    });
    expect(startSpy).toHaveBeenCalledOnce();
    const stopCountBefore = h.controller.stopCount;

    // Background before controller.start() resolves.
    h.setAppState("background");
    startGate.resolve(SPEAKER_ROUTE);
    await Promise.resolve();
    await Promise.resolve();

    expect(getHubCallSnapshot().call.lifecycle.kind).toBe("suspended");
    expect(h.controller.stopCount).toBeGreaterThan(stopCountBefore);
    expect(sock.sentControl.filter((f) => f.kind === "suspend").length).toBeGreaterThanOrEqual(2);
  });

  // P2-1: Speaker toggle while speaking sends cancel and flushes queued playout before restarting native controller.
  it("cancels active playout before restarting native controller on Speaker toggle", async () => {
    const h = makeHarness();
    h.controller.nextRoute = SPEAKER_ROUTE;
    const sock = await h.bringLive();

    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 2,
        type: "turn.started",
        turnId: "turn-1",
        generation: 1,
        speaker: TEST_TARGET.hubRef,
      },
    });
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 3,
        type: "turn.text",
        turnId: "turn-1",
        generation: 1,
        clauseSeq: 1,
        text: "First clause.",
      },
    });
    sock.triggerServerBinary(
      encodeProjectHubVoiceBinaryFrame({
        direction: "downlink_mp3",
        epoch: 1,
        streamId: 1,
        seq: 1,
        payload: new Uint8Array([1, 2, 3, 4]),
      }),
    );
    await Promise.resolve();

    const callOrder: string[] = [];
    const origSend = sock.send.bind(sock);
    sock.send = (data) => {
      if (typeof data === "string") {
        const parsed = JSON.parse(data) as { kind?: string };
        if (parsed.kind === "cancel") callOrder.push("ws:cancel");
      }
      origSend(data);
    };
    const origStart = h.controller.start.bind(h.controller);
    h.controller.start = async (cfg) => {
      callOrder.push("controller:start");
      return origStart(cfg);
    };

    await setHubCallPreferSpeaker(false);
    expect(callOrder).toEqual(["ws:cancel", "controller:start"]);
    expect(getHubCallSnapshot().call.playback.kind).toBe("quiet");
    expect(getHubCallSnapshot().call.cancelledGeneration).toBe(1);
  });

  // P2-1: Rejected enqueuePlayout cancels active generation so neither client nor server sticks in Speaking.
  it("cancels active generation and exits Speaking when enqueuePlayout rejects", async () => {
    const h = makeHarness();
    const sock = await h.bringLive();

    vi.spyOn(h.controller, "enqueuePlayout").mockRejectedValueOnce(new Error("decode failed"));

    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 2,
        type: "turn.started",
        turnId: "turn-1",
        generation: 1,
        speaker: TEST_TARGET.hubRef,
      },
    });
    sock.triggerServerBinary(
      encodeProjectHubVoiceBinaryFrame({
        direction: "downlink_mp3",
        epoch: 1,
        streamId: 1,
        seq: 1,
        payload: new Uint8Array([0xff, 0xfb, 0x00]),
      }),
    );
    await vi.waitFor(() => {
      expect(getHubCallSnapshot().call.playback.kind).toBe("quiet");
    });
    expect(getHubCallSnapshot().call.cancelledGeneration).toBe(1);
    expect(
      sock.sentControl.some((f) => f.kind === "cancel" && f.generation === 1 && f.playedMs === 0),
    ).toBe(true);
    expect(getHubCallSnapshot().hasRepeatableClause).toBe(false);
  });

  // P2-2: 1-active-clause queue holds clause 2 until clause 1 drains, and cancel during clause 1 reports clauseSeq=1.
  it("queues subsequent clauses until active clause drains and reports only playing clauseSeq on cancel", async () => {
    const h = makeHarness();
    const sock = await h.bringLive();

    // Server buffers clause 1 and clause 2 ahead for generation 1.
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 2,
        type: "turn.started",
        turnId: "turn-1",
        generation: 1,
        speaker: TEST_TARGET.hubRef,
      },
    });
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 3,
        type: "turn.text",
        turnId: "turn-1",
        generation: 1,
        clauseSeq: 1,
        text: "Clause one.",
      },
    });
    sock.triggerServerBinary(
      encodeProjectHubVoiceBinaryFrame({
        direction: "downlink_mp3",
        epoch: 1,
        streamId: 1,
        seq: 1,
        payload: new Uint8Array([1, 2, 3, 4]),
      }),
    );
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 4,
        type: "turn.audio_end",
        turnId: "turn-1",
        generation: 1,
        clauseSeq: 1,
        lastAudioSeq: 1,
      },
    });
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 5,
        type: "turn.text",
        turnId: "turn-1",
        generation: 1,
        clauseSeq: 2,
        text: "Clause two.",
      },
    });
    sock.triggerServerBinary(
      encodeProjectHubVoiceBinaryFrame({
        direction: "downlink_mp3",
        epoch: 1,
        streamId: 1,
        seq: 2,
        payload: new Uint8Array([5, 6, 7, 8]),
      }),
    );
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 6,
        type: "turn.audio_end",
        turnId: "turn-1",
        generation: 1,
        clauseSeq: 2,
        lastAudioSeq: 2,
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    // Only clause 1 (seq 1) should be enqueued to native; clause 2 (seq 2) is held in memory.
    expect(h.controller.enqueuedChunks).toEqual([
      { generation: 1, seq: 1, format: "mp3", bytes: 4 },
    ]);

    // Stopping during clause 1 must report clauseSeq: 1 (never 2!) and discard clause 2.
    await interruptHubCallSpeaking();
    const cancelFrame = sock.sentControl.find((f) => f.kind === "cancel" && f.generation === 1);
    expect(cancelFrame).toMatchObject({
      kind: "cancel",
      generation: 1,
      clauseSeq: 1,
    });
    expect(h.controller.enqueuedChunks).toHaveLength(1);

    // Now start generation 2 with 2 clauses and verify sequential drain + pumping.
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 7,
        type: "turn.started",
        turnId: "turn-2",
        generation: 2,
        speaker: TEST_TARGET.hubRef,
      },
    });
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 8,
        type: "turn.text",
        turnId: "turn-2",
        generation: 2,
        clauseSeq: 1,
        text: "Gen 2 clause 1.",
      },
    });
    sock.triggerServerBinary(
      encodeProjectHubVoiceBinaryFrame({
        direction: "downlink_mp3",
        epoch: 1,
        streamId: 2,
        seq: 3,
        payload: new Uint8Array([9, 10]),
      }),
    );
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 9,
        type: "turn.audio_end",
        turnId: "turn-2",
        generation: 2,
        clauseSeq: 1,
        lastAudioSeq: 3,
      },
    });
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 10,
        type: "turn.text",
        turnId: "turn-2",
        generation: 2,
        clauseSeq: 2,
        text: "Gen 2 clause 2.",
      },
    });
    sock.triggerServerBinary(
      encodeProjectHubVoiceBinaryFrame({
        direction: "downlink_mp3",
        epoch: 1,
        streamId: 2,
        seq: 4,
        payload: new Uint8Array([11, 12]),
      }),
    );
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 11,
        type: "turn.audio_end",
        turnId: "turn-2",
        generation: 2,
        clauseSeq: 2,
        lastAudioSeq: 4,
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(h.controller.enqueuedChunks.filter((c) => c.generation === 2)).toEqual([
      { generation: 2, seq: 3, format: "mp3", bytes: 2 },
    ]);

    // Clause 1 drains -> emits playout.drained(clauseSeq: 1) and immediately pumps clause 2!
    h.controller.emit("playoutDrained", { generation: 2, playedMs: 350 });
    await Promise.resolve();
    await Promise.resolve();

    expect(
      sock.sentControl.some(
        (f) => f.kind === "playout.drained" && f.generation === 2 && f.clauseSeq === 1,
      ),
    ).toBe(true);
    expect(h.controller.enqueuedChunks.filter((c) => c.generation === 2)).toEqual([
      { generation: 2, seq: 3, format: "mp3", bytes: 2 },
      { generation: 2, seq: 4, format: "mp3", bytes: 2 },
    ]);

    // Clause 2 drains -> emits playout.drained(clauseSeq: 2).
    h.controller.emit("playoutDrained", { generation: 2, playedMs: 280 });
    expect(
      sock.sentControl.some(
        (f) => f.kind === "playout.drained" && f.generation === 2 && f.clauseSeq === 2,
      ),
    ).toBe(true);
  });

  // P2-3: Audio-session preemption (e.g. composer dictation) suspends the call so Resume is exposed.
  it("suspends the call and notifies server when duplex audio is preempted by dictation", async () => {
    const h = makeHarness();
    const sock = await h.bringLive();

    h.controller.emit("suspended", {
      reason: "interruption",
      detail: "Audio session preempted by another audio owner.",
    });

    const lifecycle = getHubCallSnapshot().call.lifecycle;
    expect(lifecycle.kind).toBe("suspended");
    expect(lifecycle.kind === "suspended" ? lifecycle.reason : null).toBe("interruption");
    expect(sock.sentControl.some((f) => f.kind === "suspend" && f.reason === "interruption")).toBe(
      true,
    );
  });

  // P2-4: Fresh-grant reconnect scopes caption IDs by epoch and resets hasRepeatableClause.
  it("scopes caption IDs by epoch and resets hasRepeatableClause on fresh-grant reconnect", async () => {
    const h = makeHarness();
    const sock1 = await h.bringLive();

    // Epoch 1 captions + played clause -> hasRepeatableClause = true.
    sock1.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 2,
        type: "heard",
        utteranceId: "1",
        text: "Epoch one question",
        final: true,
      },
    });
    sock1.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 3,
        type: "turn.text",
        turnId: "turn-1",
        generation: 1,
        clauseSeq: 1,
        text: "Epoch one reply",
      },
    });
    h.controller.emit("playoutDrained", { generation: 1, playedMs: 400 });
    expect(getHubCallSnapshot().hasRepeatableClause).toBe(true);
    expect(getHubCallSnapshot().captions).toHaveLength(2);

    // Background + socket drop -> reconnect in epoch 2.
    h.setAppState("background");
    sock1.triggerClose();
    h.setAppState("active");
    await resumeHubCall();

    expect(getHubCallSnapshot().hasRepeatableClause).toBe(false);
    const sock2 = h.sockets[1]!;
    sock2.triggerOpen();
    sock2.triggerServerJson({
      kind: "ready",
      callId: "voice-call-1",
      epoch: 2,
      seq: 1,
      capabilities: {
        nativeTurnDetection: true,
        nativeBargeIn: true,
        voices: "per-speaker",
      },
      roster: [TEST_TARGET.hubRef],
      heartbeatIntervalMs: 10_000,
      actionsSupported: true,
    });
    await Promise.resolve();
    await Promise.resolve();

    // Epoch 2 restarts utteranceId "1" and turn-1 seq 2 -> must NOT overwrite epoch 1 captions.
    sock2.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 2,
        seq: 2,
        type: "heard",
        utteranceId: "1",
        text: "Epoch two question",
        final: true,
      },
    });
    sock2.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 2,
        seq: 3,
        type: "turn.text",
        turnId: "turn-1",
        generation: 1,
        clauseSeq: 1,
        text: "Epoch two reply",
      },
    });

    const captions = getHubCallSnapshot().captions;
    expect(captions).toHaveLength(4);
    expect(captions.map((c) => c.text)).toEqual([
      "Epoch one question",
      "Epoch one reply",
      "Epoch two question",
      "Epoch two reply",
    ]);
    expect(getHubCallSnapshot().hasRepeatableClause).toBe(false);
  });

  // P1-3: Fresh-grant reconnect resume enforces single-flight, mute-intent preservation, and foreground invalidation.
  it("enforces single-flight, mute preservation, and foreground invalidation on fresh-grant reconnect resume", async () => {
    const reopenGate = Promise.withResolvers<ProjectHubVoiceOpenOutput>();
    let openCalls = 0;
    const customVoiceOpen = vi.fn(
      async (_envId: EnvironmentId, input: { readonly callId?: string }) => {
        openCalls += 1;
        if (openCalls === 1) {
          return {
            callId: input.callId ?? "voice-call-1",
            epoch: 1,
            grantToken: "grant-1",
            expiresAt: new Date(1_700_000_030_000).toISOString(),
            roster: [TEST_TARGET.hubRef],
            capabilities: {
              nativeTurnDetection: true,
              nativeBargeIn: true,
              voices: "per-speaker" as const,
            },
          };
        }
        return reopenGate.promise;
      },
    );
    const h = makeHarness({
      voiceOpen: customVoiceOpen,
    });

    await startConsentedHubCall({ target: TEST_TARGET, speech: TEST_SPEECH, deps: h.deps });
    const sock1 = h.sockets[0]!;
    sock1.triggerOpen();
    sock1.triggerServerJson({
      kind: "ready",
      callId: "voice-call-1",
      epoch: 1,
      seq: 1,
      capabilities: {
        nativeTurnDetection: true,
        nativeBargeIn: true,
        voices: "per-speaker",
      },
      roster: [TEST_TARGET.hubRef],
      heartbeatIntervalMs: 10_000,
      actionsSupported: true,
    });
    await vi.waitFor(() => {
      expect(getHubCallSnapshot().call.lifecycle.kind).toBe("live");
      expect(getHubCallSnapshot().routeInfo).not.toBeNull();
    });
    toggleHubCallMute();
    expect(getHubCallSnapshot().call.localMuted).toBe(true);

    // Background + socket drop -> suspended with socketDisconnected.
    h.setAppState("background");
    sock1.triggerClose();
    h.setAppState("active");

    // Double-tap Resume during fresh-grant reconnect must only call voiceOpen once (single-flight).
    const r1 = resumeHubCall();
    const r2 = resumeHubCall();
    await vi.waitFor(() => {
      expect(customVoiceOpen).toHaveBeenCalledTimes(2);
    });
    expect(getHubCallSnapshot().call.localMuted).toBe(true);

    // Backgrounding and returning while reconnect voiceOpen is pending invalidates reconnect.
    h.setAppState("background");
    h.setAppState("active");
    reopenGate.resolve({
      callId: "voice-call-1",
      epoch: 2,
      grantToken: "grant-2",
      expiresAt: new Date(1_700_000_060_000).toISOString(),
      roster: [TEST_TARGET.hubRef],
      capabilities: {
        nativeTurnDetection: true,
        nativeBargeIn: true,
        voices: "per-speaker",
      },
    });
    await Promise.all([r1, r2]);

    expect(h.sockets).toHaveLength(1);
    expect(h.controller.startCalls).toHaveLength(1);
    expect(getHubCallSnapshot().error?.code).toBe("background_start_forbidden");
  });

  // R2 P1-1: Backgrounding and returning during fresh-grant reconnect teardown must abort reconnect.
  it("aborts fresh-grant reconnect if app backgrounds and returns while prior session stop() is still awaiting", async () => {
    const h = makeHarness();
    const sock1 = await h.bringLive();

    h.setAppState("background");
    sock1.triggerClose();
    h.setAppState("active");

    const stopGate = Promise.withResolvers<void>();
    const stopSpy = vi.spyOn(h.controller, "stop").mockImplementationOnce(() => stopGate.promise);

    const resumePromise = resumeHubCall();
    expect(stopSpy).toHaveBeenCalledOnce();

    // Background AND return to active while oldSession.controller.stop() is still pending.
    h.setAppState("background");
    h.setAppState("active");

    stopGate.resolve();
    await resumePromise;

    expect(h.voiceOpen).toHaveBeenCalledTimes(1);
    expect(h.sockets).toHaveLength(1);
    expect(h.controller.startCalls).toHaveLength(1);
    expect(getHubCallSnapshot().call.lifecycle.kind).toBe("ended");
    expect(getHubCallSnapshot().error?.code).toBe("background_start_forbidden");
  });

  // R2 P1-2: Unmute via return pill during resume startup defers wire mute, and fail-closed stops native mic if resumedEvent is rejected.
  it("defers wire mute while suspended/resuming and fails closed if deferred resumedEvent is rejected", async () => {
    const h = makeHarness();
    const sock = await h.bringLive();

    // Layer (b): Mute while live, suspend, tap Resume, and unmute via return pill while controller.start() is pending.
    toggleHubCallMute();
    expect(getHubCallSnapshot().call.localMuted).toBe(true);
    const muteFramesBeforeSuspend = sock.sentControl.filter((f) => f.kind === "mute").length;

    h.controller.emit("suspended", { reason: "route", detail: "headsetRemoved" });
    await resumeHubCall();

    const startGate1 = Promise.withResolvers<HubVoiceRouteInfo>();
    vi.spyOn(h.controller, "start").mockImplementationOnce(() => startGate1.promise);

    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 2,
        type: "resumed",
        actionsSupported: true,
      },
    });

    // Toggle unmute during resume startup -> updates local intent only, sends NO wire mute while suspended.
    toggleHubCallMute();
    expect(getHubCallSnapshot().call.localMuted).toBe(false);
    expect(sock.sentControl.filter((f) => f.kind === "mute")).toHaveLength(muteFramesBeforeSuspend);

    startGate1.resolve(SPEAKER_ROUTE);
    await vi.waitFor(() => {
      expect(getHubCallSnapshot().call.lifecycle.kind).toBe("live");
    });
    expect(getHubCallSnapshot().call.localMuted).toBe(false);
    expect(sock.sentControl.filter((f) => f.kind === "mute").at(-1)).toMatchObject({
      kind: "mute",
      muted: false,
    });

    // Layer (a): Fail-closed if a higher-seq server event advances lastServerSeq while controller.start() is pending.
    h.controller.emit("suspended", { reason: "route", detail: "headsetRemoved" });
    await resumeHubCall();

    const startGate2 = Promise.withResolvers<HubVoiceRouteInfo>();
    vi.spyOn(h.controller, "start").mockImplementationOnce(() => startGate2.promise);

    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 3,
        type: "resumed",
        actionsSupported: true,
      },
    });
    // Out-of-order higher-seq event advances lastServerSeq to 4 before startGate2 resolves.
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 4,
        type: "capture",
        state: "listening",
      },
    });

    const stopCountBefore = h.controller.stopCount;
    const suspendCountBefore = sock.sentControl.filter((f) => f.kind === "suspend").length;
    startGate2.resolve(SPEAKER_ROUTE);
    await vi.waitFor(() => {
      expect(h.controller.stopCount).toBeGreaterThan(stopCountBefore);
    });

    expect(getHubCallSnapshot().call.lifecycle.kind).toBe("suspended");
    expect(sock.sentControl.filter((f) => f.kind === "suspend").length).toBeGreaterThan(
      suspendCountBefore,
    );

    const binaryCountBefore = sock.sentBinary.length;
    h.controller.emit("captureFrame", {
      utteranceId: "utt-rejected-resume",
      seq: 1,
      pcm16: new Uint8Array(640).fill(3),
      durationMs: 20,
      rmsDbfs: -20,
      isPreRoll: false,
    });
    expect(sock.sentBinary).toHaveLength(binaryCountBefore);
  });

  // R2 P1-3: Delayed server `suspended` echo must not clear single-flight pendingResumeToken; post-resumed suspend still cancels.
  it("preserves single-flight resume across delayed server suspended echo and still cancels on post-resumed suspension", async () => {
    const h = makeHarness();
    const sock = await h.bringLive();

    h.controller.emit("suspended", { reason: "route", detail: "headsetRemoved" });
    await resumeHubCall();
    expect(sock.sentControl.filter((f) => f.kind === "resume")).toHaveLength(1);

    // Delayed server `suspended` echo arrives before `resumed`.
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 2,
        type: "suspended",
        reason: "route",
      },
    });

    // Second Resume tap must remain blocked by single-flight guard (no duplicate `resume`).
    await resumeHubCall();
    expect(sock.sentControl.filter((f) => f.kind === "resume")).toHaveLength(1);

    // Matching `resumed` still completes cleanly.
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 3,
        type: "resumed",
        actionsSupported: true,
      },
    });
    await vi.waitFor(() => {
      expect(getHubCallSnapshot().call.lifecycle.kind).toBe("live");
    });

    // Post-`resumed` server `suspended` while controller.start() is awaiting MUST still cancel resume and stop mic.
    h.controller.emit("suspended", { reason: "route", detail: "headsetRemoved" });
    await resumeHubCall();
    const startGate = Promise.withResolvers<HubVoiceRouteInfo>();
    vi.spyOn(h.controller, "start").mockImplementationOnce(() => startGate.promise);

    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 4,
        type: "resumed",
        actionsSupported: true,
      },
    });
    const stopCountBefore = h.controller.stopCount;
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 5,
        type: "suspended",
        reason: "interruption",
      },
    });
    startGate.resolve(SPEAKER_ROUTE);
    await Promise.resolve();
    await Promise.resolve();

    expect(getHubCallSnapshot().call.lifecycle.kind).toBe("suspended");
    expect(h.controller.stopCount).toBeGreaterThan(stopCountBefore);
  });

  // R2 P2-1: Early native drain during streaming gap holds clause until chunk 2 plays or turn.audio_end seals it.
  it("holds active clause across streaming gap when native drains before turn.audio_end and finalizes on seal", async () => {
    const h = makeHarness();
    const sock = await h.bringLive();

    // Generation 1: chunk 1 drains during network gap before chunk 2 arrives.
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 2,
        type: "turn.started",
        turnId: "turn-1",
        generation: 1,
        speaker: TEST_TARGET.hubRef,
      },
    });
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 3,
        type: "turn.text",
        turnId: "turn-1",
        generation: 1,
        clauseSeq: 1,
        text: "Streamed clause.",
      },
    });
    sock.triggerServerBinary(
      encodeProjectHubVoiceBinaryFrame({
        direction: "downlink_mp3",
        epoch: 1,
        streamId: 1,
        seq: 1,
        payload: new Uint8Array([1, 2, 3, 4]),
      }),
    );
    await Promise.resolve();
    await Promise.resolve();

    // Native drains chunk 1 before chunk 2 or turn.audio_end arrives -> must NOT emit playout.drained yet.
    h.controller.emit("playoutDrained", { generation: 1, playedMs: 180 });
    expect(sock.sentControl.filter((f) => f.kind === "playout.drained")).toHaveLength(0);

    // Chunk 2 arrives for the same clause -> must pump to native and clear early-drain state.
    sock.triggerServerBinary(
      encodeProjectHubVoiceBinaryFrame({
        direction: "downlink_mp3",
        epoch: 1,
        streamId: 1,
        seq: 2,
        payload: new Uint8Array([5, 6, 7, 8]),
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(h.controller.enqueuedChunks.filter((c) => c.generation === 1)).toEqual([
      { generation: 1, seq: 1, format: "mp3", bytes: 4 },
      { generation: 1, seq: 2, format: "mp3", bytes: 4 },
    ]);

    // turn.audio_end seals the clause while chunk 2 is still playing -> still waits for final native drain.
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 4,
        type: "turn.audio_end",
        turnId: "turn-1",
        generation: 1,
        clauseSeq: 1,
        lastAudioSeq: 2,
      },
    });
    expect(sock.sentControl.filter((f) => f.kind === "playout.drained")).toHaveLength(0);

    h.controller.emit("playoutDrained", { generation: 1, playedMs: 420 });
    expect(
      sock.sentControl.filter(
        (f) => f.kind === "playout.drained" && f.generation === 1 && f.clauseSeq === 1,
      ),
    ).toHaveLength(1);

    // Generation 2: native drains last chunk BEFORE turn.audio_end arrives -> turn.audio_end immediately finalizes.
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 5,
        type: "turn.started",
        turnId: "turn-2",
        generation: 2,
        speaker: TEST_TARGET.hubRef,
      },
    });
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 6,
        type: "turn.text",
        turnId: "turn-2",
        generation: 2,
        clauseSeq: 1,
        text: "Fast drain clause.",
      },
    });
    sock.triggerServerBinary(
      encodeProjectHubVoiceBinaryFrame({
        direction: "downlink_mp3",
        epoch: 1,
        streamId: 2,
        seq: 3,
        payload: new Uint8Array([9, 10]),
      }),
    );
    await Promise.resolve();
    await Promise.resolve();

    h.controller.emit("playoutDrained", { generation: 2, playedMs: 250 });
    expect(
      sock.sentControl.filter((f) => f.kind === "playout.drained" && f.generation === 2),
    ).toHaveLength(0);

    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 7,
        type: "turn.audio_end",
        turnId: "turn-2",
        generation: 2,
        clauseSeq: 1,
        lastAudioSeq: 3,
      },
    });
    expect(
      sock.sentControl.filter(
        (f) => f.kind === "playout.drained" && f.generation === 2 && f.clauseSeq === 1,
      ),
    ).toHaveLength(1);
  });

  // R2 P2-2: Android PLAYOUT_WRITE_ERROR / PLAYOUT_DRAIN_TIMEOUT cancels active generation and flushes queued clause 2.
  it("cancels active generation and flushes buffered clause 2 on native PLAYOUT_WRITE_ERROR", async () => {
    const h = makeHarness();
    const sock = await h.bringLive();

    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 2,
        type: "turn.started",
        turnId: "turn-1",
        generation: 1,
        speaker: TEST_TARGET.hubRef,
      },
    });
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 3,
        type: "turn.text",
        turnId: "turn-1",
        generation: 1,
        clauseSeq: 1,
        text: "Clause one.",
      },
    });
    sock.triggerServerBinary(
      encodeProjectHubVoiceBinaryFrame({
        direction: "downlink_mp3",
        epoch: 1,
        streamId: 1,
        seq: 1,
        payload: new Uint8Array([1, 2, 3, 4]),
      }),
    );
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 4,
        type: "turn.audio_end",
        turnId: "turn-1",
        generation: 1,
        clauseSeq: 1,
        lastAudioSeq: 1,
      },
    });
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 5,
        type: "turn.text",
        turnId: "turn-1",
        generation: 1,
        clauseSeq: 2,
        text: "Buffered clause two.",
      },
    });
    sock.triggerServerBinary(
      encodeProjectHubVoiceBinaryFrame({
        direction: "downlink_mp3",
        epoch: 1,
        streamId: 1,
        seq: 2,
        payload: new Uint8Array([5, 6, 7, 8]),
      }),
    );
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 6,
        type: "turn.audio_end",
        turnId: "turn-1",
        generation: 1,
        clauseSeq: 2,
        lastAudioSeq: 2,
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.controller.enqueuedChunks).toHaveLength(1);

    h.controller.emit("error", {
      code: "PLAYOUT_WRITE_ERROR",
      message: "AudioTrack.write failed for generation 1.",
    });
    await vi.waitFor(() => {
      expect(getHubCallSnapshot().call.playback.kind).toBe("quiet");
    });

    expect(getHubCallSnapshot().call.cancelledGeneration).toBe(1);
    expect(h.controller.cancelCalls).toEqual([1]);
    expect(sock.sentControl.some((f) => f.kind === "cancel" && f.generation === 1)).toBe(true);
    expect(
      sock.sentControl.some((f) => f.kind === "playout.drained" && f.decodeFailed === true),
    ).toBe(false);
    expect(h.controller.enqueuedChunks).toHaveLength(1);
    expect(getHubCallSnapshot().error?.code).toBe("PLAYOUT_WRITE_ERROR");
  });

  // R2 P2-3: Rapid speaker toggles serialize cleanly without a stale start stopping the newer live audio owner.
  it("serializes rapid speaker toggles so an older slow start never stops a newer live audio owner", async () => {
    const h = makeHarness();
    h.controller.nextRoute = SPEAKER_ROUTE;
    const sock = await h.bringLive();

    const gate1 = Promise.withResolvers<HubVoiceRouteInfo>();
    const gate2 = Promise.withResolvers<HubVoiceRouteInfo>();
    const startSpy = vi
      .spyOn(h.controller, "start")
      .mockImplementationOnce(() => gate1.promise)
      .mockImplementationOnce(() => gate2.promise);

    const stopCountBefore = h.controller.stopCount;
    const p1 = setHubCallPreferSpeaker(false);
    await vi.waitFor(() => {
      expect(startSpy).toHaveBeenCalledTimes(1);
    });
    const p2 = setHubCallPreferSpeaker(true);

    gate1.resolve(EARPIECE_ROUTE);
    await vi.waitFor(() => {
      expect(startSpy).toHaveBeenCalledTimes(2);
    });
    gate2.resolve(SPEAKER_ROUTE);
    await Promise.all([p1, p2]);

    expect(h.controller.stopCount).toBe(stopCountBefore);
    expect(getHubCallSnapshot().call.lifecycle.kind).toBe("live");
    expect(getHubCallSnapshot().preferSpeaker).toBe(true);
    expect(getHubCallSnapshot().routeInfo?.kind).toBe("speaker");

    h.controller.emit("utterance", {
      utteranceId: "utt-after-toggle",
      reason: "started",
      durationMs: 20,
    });
    h.controller.emit("captureFrame", {
      utteranceId: "utt-after-toggle",
      seq: 1,
      pcm16: new Uint8Array(640).fill(4),
      durationMs: 20,
      rmsDbfs: -20,
      isPreRoll: false,
    });
    expect(sock.sentBinary).toHaveLength(1);
  });

  // R2 P2-4: Cumulative native playedMs across prior drained clauses must not credit an unheard decode-failed clause 2.
  it("subtracts priorClausesPlayedMs on decode failure so cumulative native playedMs never credits unheard clause 2", async () => {
    const h = makeHarness();
    const sock = await h.bringLive();

    // Clause 1 plays and drains with 500ms cumulative playedMs.
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 2,
        type: "turn.started",
        turnId: "turn-1",
        generation: 1,
        speaker: TEST_TARGET.hubRef,
      },
    });
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 3,
        type: "turn.text",
        turnId: "turn-1",
        generation: 1,
        clauseSeq: 1,
        text: "Heard clause one.",
      },
    });
    sock.triggerServerBinary(
      encodeProjectHubVoiceBinaryFrame({
        direction: "downlink_mp3",
        epoch: 1,
        streamId: 1,
        seq: 1,
        payload: new Uint8Array([1, 2, 3, 4]),
      }),
    );
    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 4,
        type: "turn.audio_end",
        turnId: "turn-1",
        generation: 1,
        clauseSeq: 1,
        lastAudioSeq: 1,
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    h.controller.emit("playoutDrained", { generation: 1, playedMs: 500 });

    // Clause 2 buffers a partial header (enqueuedAny = true), then fails decode on chunk 2 while
    // native cancelPlayout still returns cumulative 500ms from clause 1.
    h.controller.nextCancelPlayedMs = 500;
    const origEnqueue = h.controller.enqueuePlayout.bind(h.controller);
    vi.spyOn(h.controller, "enqueuePlayout").mockImplementation(async (chunk) => {
      if (chunk.seq === 3) return false;
      return origEnqueue(chunk);
    });

    sock.triggerServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 5,
        type: "turn.text",
        turnId: "turn-1",
        generation: 1,
        clauseSeq: 2,
        text: "Unheard clause two.",
      },
    });
    sock.triggerServerBinary(
      encodeProjectHubVoiceBinaryFrame({
        direction: "downlink_mp3",
        epoch: 1,
        streamId: 1,
        seq: 2,
        payload: new Uint8Array([0xff, 0xfb]),
      }),
    );
    sock.triggerServerBinary(
      encodeProjectHubVoiceBinaryFrame({
        direction: "downlink_mp3",
        epoch: 1,
        streamId: 1,
        seq: 3,
        payload: new Uint8Array([0x00, 0x00]),
      }),
    );

    await vi.waitFor(() => {
      expect(getHubCallSnapshot().call.playback.kind).toBe("quiet");
    });

    const cancelFrame = sock.sentControl.find((f) => f.kind === "cancel" && f.generation === 1);
    expect(cancelFrame).toBeDefined();
    expect(cancelFrame?.playedMs).toBe(0);
    expect(cancelFrame?.clauseSeq).toBeUndefined();
  });
});
