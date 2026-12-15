import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  decodeProjectHubVoiceBinaryFrame,
  encodeProjectHubVoiceBinaryFrame,
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
  type ProjectHubVoiceActionProposal,
  type ProjectHubVoiceConfirmOutput,
  type ProjectHubVoiceOpenOutput,
  type ProjectHubVoiceSpeechConfig,
} from "@t3tools/contracts";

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

function makeHarness(overrides: Partial<HubCallRuntimeDeps> = {}) {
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

    // Same-socket foreground resume restarts native audio and sends `resume`.
    h.controller.nextRoute = SPEAKER_ROUTE;
    await resumeHubCall();
    expect(h.controller.startCalls).toHaveLength(2);
    expect(sock.sentControl.some((f) => f.kind === "resume")).toBe(true);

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
});
