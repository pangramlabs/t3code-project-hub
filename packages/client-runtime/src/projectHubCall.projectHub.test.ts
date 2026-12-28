import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource } from "gt-i18n";
import { it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ProjectHubVoiceFallbackReason,
  PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES,
  PROJECT_HUB_VOICE_MAX_UPLINK_AUDIO_BYTES,
  type ProjectHubVoiceCapabilities,
  type ProjectHubVoiceHubRef,
} from "@t3tools/contracts/projectHub";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { describe, expect, vi } from "vite-plus/test";

import { PrimaryConnectionTarget, type PreparedConnection } from "./connection/model.ts";
import {
  createCallConsentStore,
  callConsentGate,
  callEngineDetail,
  voiceFallbackCopy,
  saveCallLimits,
  voiceCallCopy,
  INITIAL_PROJECT_HUB_CALL_STATE,
  acceptProjectHubCallDownlinkChunk,
  buildProjectHubVoiceMediaUrl,
  canProjectHubCallTransmitAudio,
  decodeProjectHubVoiceBinaryFrame,
  encodeProjectHubVoiceBinaryFrame,
  getProjectHubVoiceMediaUrl,
  shouldAcceptProjectHubCallDownlinkChunk,
  supportsProjectHubVoice,
  transitionProjectHubCallState,
} from "./projectHubCall.ts";

const ENV_ID = EnvironmentId.make("env-1");
const HUB_A: ProjectHubVoiceHubRef = {
  environmentId: ENV_ID,
  projectId: ProjectId.make("proj-a"),
  coordinatorThreadId: ThreadId.make("thread-a"),
};
const CAPABILITIES: ProjectHubVoiceCapabilities = {
  nativeTurnDetection: false,
  nativeBargeIn: false,
  voices: "per-speaker",
};

describe("projectHubCall", () => {
  it("gates voice support on both projectHub and projectHubVoiceV1 capabilities", () => {
    expect(supportsProjectHubVoice(undefined)).toBe(false);
    expect(supportsProjectHubVoice({ repositoryIdentity: false, projectHub: true })).toBe(false);
    expect(supportsProjectHubVoice({ repositoryIdentity: false, projectHubVoiceV1: true })).toBe(
      false,
    );
    expect(
      supportsProjectHubVoice({
        repositoryIdentity: false,
        projectHub: true,
        projectHubVoiceV1: true,
      }),
    ).toBe(true);
  });

  it("round-trips uplink PCM16 and downlink MP3 frames and rejects malformed or oversize frames", () => {
    const uplinkPayload = new Uint8Array(PROJECT_HUB_VOICE_MAX_UPLINK_AUDIO_BYTES);
    uplinkPayload[0] = 0x12;
    uplinkPayload[1] = 0x34;
    const encodedUplink = encodeProjectHubVoiceBinaryFrame({
      direction: "uplink_pcm16",
      epoch: 2,
      streamId: 7,
      seq: 11,
      payload: uplinkPayload,
    });
    const decodedUplink = decodeProjectHubVoiceBinaryFrame(encodedUplink, "uplink_pcm16");
    expect(decodedUplink).toEqual({
      ok: true,
      frame: {
        direction: "uplink_pcm16",
        epoch: 2,
        streamId: 7,
        seq: 11,
        payload: uplinkPayload,
      },
    });

    const downlinkPayload = new Uint8Array([0xff, 0xfb, 0x90, 0x64]);
    const encodedDownlink = encodeProjectHubVoiceBinaryFrame({
      direction: "downlink_mp3",
      epoch: 2,
      streamId: 3,
      seq: 1,
      payload: downlinkPayload,
    });
    expect(decodeProjectHubVoiceBinaryFrame(encodedDownlink, "downlink_mp3")).toEqual({
      ok: true,
      frame: {
        direction: "downlink_mp3",
        epoch: 2,
        streamId: 3,
        seq: 1,
        payload: downlinkPayload,
      },
    });

    // Reject direction mismatch, truncated header, odd PCM16 payload, and oversize payload.
    expect(decodeProjectHubVoiceBinaryFrame(encodedDownlink, "uplink_pcm16")).toEqual({
      ok: false,
      reason: "direction_mismatch",
    });
    expect(decodeProjectHubVoiceBinaryFrame(new Uint8Array(8))).toEqual({
      ok: false,
      reason: "truncated_header",
    });

    const oddPcm = new Uint8Array(16 + 3);
    oddPcm.set(encodedUplink.subarray(0, 16), 0);
    expect(decodeProjectHubVoiceBinaryFrame(oddPcm, "uplink_pcm16")).toEqual({
      ok: false,
      reason: "odd_pcm16_length",
    });

    const oversizeUplink = new Uint8Array(16 + PROJECT_HUB_VOICE_MAX_UPLINK_AUDIO_BYTES + 2);
    oversizeUplink.set(encodedUplink.subarray(0, 16), 0);
    expect(decodeProjectHubVoiceBinaryFrame(oversizeUplink, "uplink_pcm16")).toEqual({
      ok: false,
      reason: "payload_too_large",
    });

    const oversizeDownlink = new Uint8Array(16 + PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES + 1);
    oversizeDownlink.set(encodedDownlink.subarray(0, 16), 0);
    expect(decodeProjectHubVoiceBinaryFrame(oversizeDownlink, "downlink_mp3")).toEqual({
      ok: false,
      reason: "payload_too_large",
    });
  });

  it("enforces idle -> connecting -> live <-> suspended -> ended and transmits only when live", () => {
    expect(canProjectHubCallTransmitAudio(INITIAL_PROJECT_HUB_CALL_STATE)).toBe(false);

    const connecting = transitionProjectHubCallState(INITIAL_PROJECT_HUB_CALL_STATE, {
      type: "connect",
      callId: "call-1",
      epoch: 1,
      roster: [HUB_A],
    });
    expect(connecting.state.lifecycle.kind).toBe("connecting");
    expect(canProjectHubCallTransmitAudio(connecting.state)).toBe(false);

    const live = transitionProjectHubCallState(connecting.state, {
      type: "ready",
      callId: "call-1",
      epoch: 1,
      capabilities: CAPABILITIES,
      roster: [HUB_A],
      seq: 1,
    });
    expect(live.state.lifecycle.kind).toBe("live");
    expect(canProjectHubCallTransmitAudio(live.state)).toBe(true);

    const suspended = transitionProjectHubCallState(live.state, {
      type: "suspend",
      reason: "route",
    });
    expect(suspended.state.lifecycle).toMatchObject({ kind: "suspended", reason: "route" });
    expect(suspended.effects).toEqual([
      { type: "flush_input_buffer" },
      { type: "flush_output_buffer" },
    ]);
    expect(canProjectHubCallTransmitAudio(suspended.state)).toBe(false);

    const resumed = transitionProjectHubCallState(suspended.state, { type: "resume" });
    expect(resumed.state.lifecycle.kind).toBe("live");
    expect(canProjectHubCallTransmitAudio(resumed.state)).toBe(true);

    const ended = transitionProjectHubCallState(resumed.state, {
      type: "end",
      reason: "user_ended",
    });
    expect(ended.state.lifecycle).toMatchObject({ kind: "ended", reason: "user_ended" });
    expect(ended.state.capture).toEqual({ kind: "muted" });
    expect(ended.state.playback).toEqual({ kind: "quiet" });
    expect(ended.effects).toEqual([
      { type: "flush_input_buffer" },
      { type: "flush_output_buffer" },
      { type: "close_media" },
    ]);
    expect(canProjectHubCallTransmitAudio(ended.state)).toBe(false);

    // Resume after end is ignored.
    expect(
      transitionProjectHubCallState(ended.state, { type: "resume" }).state.lifecycle.kind,
    ).toBe("ended");
  });

  it("keeps capture and playback independent for barge-in and drops cancelled or stale-epoch audio", () => {
    const connecting = transitionProjectHubCallState(INITIAL_PROJECT_HUB_CALL_STATE, {
      type: "connect",
      callId: "call-1",
      epoch: 2,
      roster: [HUB_A],
    }).state;
    const live = transitionProjectHubCallState(connecting, {
      type: "ready",
      callId: "call-1",
      epoch: 2,
      capabilities: CAPABILITIES,
      roster: [HUB_A],
      seq: 1,
    }).state;

    const playing = transitionProjectHubCallState(live, {
      type: "server_event",
      event: {
        callId: "call-1",
        epoch: 2,
        seq: 2,
        type: "turn.started",
        turnId: "turn-1",
        generation: 1,
        speaker: HUB_A,
      },
    }).state;
    expect(playing.playback).toEqual({
      kind: "playing",
      turnId: "turn-1",
      generation: 1,
      speaker: HUB_A,
    });

    // User starts speaking while playback is active (duplex barge-in).
    const barging = transitionProjectHubCallState(playing, {
      type: "capture.utterance_started",
      utteranceId: 5,
    }).state;
    expect(barging.capture).toEqual({ kind: "utterance", utteranceId: 5 });
    expect(barging.playback.kind).toBe("playing");
    expect(shouldAcceptProjectHubCallDownlinkChunk(barging, 2, 1)).toBe(true);
    expect(shouldAcceptProjectHubCallDownlinkChunk(barging, 1, 1)).toBe(false);

    // Local cancel flushes output, clears playback, and blocks late chunks for generation 1.
    const cancelled = transitionProjectHubCallState(barging, {
      type: "playback.cancel",
      generation: 1,
      playedMs: 140,
    });
    expect(cancelled.state.playback).toEqual({ kind: "quiet" });
    expect(cancelled.state.capture).toEqual({ kind: "utterance", utteranceId: 5 });
    expect(cancelled.effects).toEqual([
      { type: "flush_output_buffer" },
      { type: "send_cancel", generation: 1, playedMs: 140 },
    ]);
    expect(shouldAcceptProjectHubCallDownlinkChunk(cancelled.state, 2, 1)).toBe(false);
    expect(shouldAcceptProjectHubCallDownlinkChunk(cancelled.state, 2, 2)).toBe(true);

    // Stale epoch and replayed seq server events are ignored.
    const staleEpoch = transitionProjectHubCallState(cancelled.state, {
      type: "server_event",
      event: {
        callId: "call-1",
        epoch: 1,
        seq: 99,
        type: "turn.started",
        turnId: "stale",
        generation: 5,
        speaker: HUB_A,
      },
    });
    expect(staleEpoch.state.playback).toEqual({ kind: "quiet" });
    const replayedSeq = transitionProjectHubCallState(cancelled.state, {
      type: "server_event",
      event: {
        callId: "call-1",
        epoch: 2,
        seq: 2,
        type: "turn.started",
        turnId: "replayed",
        generation: 5,
        speaker: HUB_A,
      },
    });
    expect(replayedSeq.state.playback).toEqual({ kind: "quiet" });
  });

  it("keeps local mute authoritative against delayed server capture events until explicit unmute", () => {
    const connecting = transitionProjectHubCallState(INITIAL_PROJECT_HUB_CALL_STATE, {
      type: "connect",
      callId: "call-mute",
      epoch: 1,
      roster: [HUB_A],
    }).state;
    const live = transitionProjectHubCallState(connecting, {
      type: "ready",
      callId: "call-mute",
      epoch: 1,
      capabilities: CAPABILITIES,
      roster: [HUB_A],
      seq: 1,
    }).state;

    const muted = transitionProjectHubCallState(live, {
      type: "capture.mute",
      muted: true,
    });
    expect(muted.state.capture).toEqual({ kind: "muted" });
    expect(canProjectHubCallTransmitAudio(muted.state)).toBe(false);

    // Delayed server listening/speaking events must NEVER flip local mute back to transmitting.
    const afterListening = transitionProjectHubCallState(muted.state, {
      type: "server_event",
      event: {
        callId: "call-mute",
        epoch: 1,
        seq: 2,
        type: "capture",
        state: "listening",
        fallbackReason: "quota",
      },
    });
    expect(afterListening.state.capture).toEqual({ kind: "muted" });
    expect(canProjectHubCallTransmitAudio(afterListening.state)).toBe(false);

    const afterSpeaking = transitionProjectHubCallState(afterListening.state, {
      type: "server_event",
      event: { callId: "call-mute", epoch: 1, seq: 3, type: "capture", state: "speaking" },
    });
    expect(afterSpeaking.state.fallbackReason).toBe("quota");
    expect(afterSpeaking.state.capture).toEqual({ kind: "muted" });
    expect(canProjectHubCallTransmitAudio(afterSpeaking.state)).toBe(false);

    // Explicit local unmute restores transmission.
    const unmuted = transitionProjectHubCallState(afterSpeaking.state, {
      type: "capture.mute",
      muted: false,
    });
    expect(unmuted.state.capture).toEqual({ kind: "listening" });
    expect(canProjectHubCallTransmitAudio(unmuted.state)).toBe(true);
  });

  it("does not leave capture stuck muted when a delayed server muted ack arrives after local unmute", () => {
    const connecting = transitionProjectHubCallState(INITIAL_PROJECT_HUB_CALL_STATE, {
      type: "connect",
      callId: "call-delayed-mute",
      epoch: 1,
      roster: [HUB_A],
    }).state;
    const live = transitionProjectHubCallState(connecting, {
      type: "ready",
      callId: "call-delayed-mute",
      epoch: 1,
      capabilities: CAPABILITIES,
      roster: [HUB_A],
      seq: 1,
    }).state;

    // Local mute then quick local unmute before server acks arrive.
    const muted = transitionProjectHubCallState(live, {
      type: "capture.mute",
      muted: true,
    });
    expect(muted.state.localMuted).toBe(true);
    expect(canProjectHubCallTransmitAudio(muted.state)).toBe(false);

    const unmuted = transitionProjectHubCallState(muted.state, {
      type: "capture.mute",
      muted: false,
    });
    expect(unmuted.state.localMuted).toBe(false);
    expect(unmuted.state.capture).toEqual({ kind: "listening" });
    expect(canProjectHubCallTransmitAudio(unmuted.state)).toBe(true);

    // Delayed server "muted" ack cannot override unmuted local intent or disable transmission.
    const afterDelayedMuted = transitionProjectHubCallState(unmuted.state, {
      type: "server_event",
      event: {
        callId: "call-delayed-mute",
        epoch: 1,
        seq: 2,
        type: "capture",
        state: "muted",
      },
    });
    expect(afterDelayedMuted.state.localMuted).toBe(false);
    expect(canProjectHubCallTransmitAudio(afterDelayedMuted.state)).toBe(true);
    expect(afterDelayedMuted.effects).toEqual([]);

    // Subsequent server "listening" ack cleanly updates capture while transmission stays enabled.
    const afterListening = transitionProjectHubCallState(afterDelayedMuted.state, {
      type: "server_event",
      event: {
        callId: "call-delayed-mute",
        epoch: 1,
        seq: 3,
        type: "capture",
        state: "listening",
      },
    });
    expect(afterListening.state.localMuted).toBe(false);
    expect(afterListening.state.capture).toEqual({ kind: "listening" });
    expect(canProjectHubCallTransmitAudio(afterListening.state)).toBe(true);
  });

  it("invalidates late audio on engine-originated interruption and rejects non-monotonic downlink seq", () => {
    const connecting = transitionProjectHubCallState(INITIAL_PROJECT_HUB_CALL_STATE, {
      type: "connect",
      callId: "call-dl",
      epoch: 1,
      roster: [HUB_A],
    }).state;
    const live = transitionProjectHubCallState(connecting, {
      type: "ready",
      callId: "call-dl",
      epoch: 1,
      capabilities: CAPABILITIES,
      roster: [HUB_A],
      seq: 1,
    }).state;
    const playing = transitionProjectHubCallState(live, {
      type: "server_event",
      event: {
        callId: "call-dl",
        epoch: 1,
        seq: 2,
        type: "turn.started",
        turnId: "turn-1",
        generation: 1,
        speaker: HUB_A,
      },
    }).state;

    // Monotonic downlink seq accepted; replayed/regressed seq rejected.
    const firstChunk = acceptProjectHubCallDownlinkChunk(playing, {
      epoch: 1,
      generation: 1,
      seq: 10,
    });
    expect(firstChunk.accepted).toBe(true);
    expect(firstChunk.state.lastDownlinkAudioSeq).toBe(10);

    const replayedChunk = acceptProjectHubCallDownlinkChunk(firstChunk.state, {
      epoch: 1,
      generation: 1,
      seq: 10,
    });
    expect(replayedChunk.accepted).toBe(false);

    const outOfOrderChunk = acceptProjectHubCallDownlinkChunk(firstChunk.state, {
      epoch: 1,
      generation: 1,
      seq: 9,
    });
    expect(outOfOrderChunk.accepted).toBe(false);

    // Engine-originated interruption advances cancelledGeneration and flushes output.
    const interrupted = transitionProjectHubCallState(firstChunk.state, {
      type: "server_event",
      event: {
        callId: "call-dl",
        epoch: 1,
        seq: 3,
        type: "turn.ended",
        turnId: "turn-1",
        generation: 1,
        reason: "interrupted",
      },
    });
    expect(interrupted.state.playback).toEqual({ kind: "quiet" });
    expect(interrupted.state.cancelledGeneration).toBe(1);
    expect(interrupted.effects).toEqual([{ type: "flush_output_buffer" }]);
    expect(shouldAcceptProjectHubCallDownlinkChunk(interrupted.state, 1, 1, 11)).toBe(false);

    // Newer generation with higher monotonic seq is accepted.
    const nextGenChunk = acceptProjectHubCallDownlinkChunk(interrupted.state, {
      epoch: 1,
      generation: 2,
      seq: 11,
    });
    expect(nextGenChunk.accepted).toBe(true);
  });

  it("builds direct, Tailscale Serve, and T3 Connect media URLs without baking any host", () => {
    expect(
      buildProjectHubVoiceMediaUrl("http://127.0.0.1:3773/api/auth/ws-ticket/media", "tok-1"),
    ).toBe("ws://127.0.0.1:3773/ws/project-hub/voice?wsTicket=tok-1");
    expect(
      buildProjectHubVoiceMediaUrl(
        "https://devbox-ben.tail112bae.ts.net/api/auth/ws-ticket/media",
        "tok-2",
      ),
    ).toBe("wss://devbox-ben.tail112bae.ts.net/ws/project-hub/voice?wsTicket=tok-2");
    expect(
      buildProjectHubVoiceMediaUrl(
        "https://env-abc.connect.b3hub.dev/api/auth/ws-ticket/media",
        "tok-3",
      ),
    ).toBe("wss://env-abc.connect.b3hub.dev/ws/project-hub/voice?wsTicket=tok-3");
  });

  it.effect(
    "mints a fresh media WS ticket via authenticated HTTP for the prepared connection",
    () =>
      Effect.gen(function* () {
        const requests: Array<{
          readonly url: string;
          readonly redirect: RequestRedirect | undefined;
        }> = [];
        const fetchMock: typeof globalThis.fetch = vi.fn(async (input, init) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          const redirect = input instanceof Request ? input.redirect : init?.redirect;
          requests.push({ url, redirect });
          return new Response(
            JSON.stringify({
              ticket: "media-ticket-xyz",
              expiresAt: "2026-12-14T02:00:00.000Z",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        });
        const prepared: PreparedConnection = {
          environmentId: ENV_ID,
          label: "Tailscale Host",
          httpBaseUrl: "https://devbox-ben.tail112bae.ts.net/",
          socketUrl: "wss://devbox-ben.tail112bae.ts.net/ws",
          httpAuthorization: { _tag: "Bearer", token: "session-token-1" },
          target: new PrimaryConnectionTarget({
            environmentId: ENV_ID,
            label: "Tailscale Host",
            httpBaseUrl: "https://devbox-ben.tail112bae.ts.net/",
            wsBaseUrl: "wss://devbox-ben.tail112bae.ts.net/",
          }),
        };

        const url = yield* getProjectHubVoiceMediaUrl(prepared).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.Fetch, fetchMock),
        );

        expect(url).toBe(
          "wss://devbox-ben.tail112bae.ts.net/ws/project-hub/voice?wsTicket=media-ticket-xyz",
        );
        expect(requests).toHaveLength(1);
        expect(requests[0]?.url).toContain("/api/auth/websocket-ticket/media");
        expect(requests[0]?.redirect).toBe("error");
      }),
  );
});

it("only grants realtime after local consent for this environment", () => {
  const memory = new Map<string, string>();
  const store = createCallConsentStore(
    (key) => memory.get(key) ?? null,
    (key, value) => memory.set(key, value),
  );
  const capability = callConsentGate("a", true, store, null, vi.fn()).consentGrant;
  expect(capability("a")).toEqual({});
  store.set("a", false);
  expect(capability("a")).toEqual({});
  store.set("a", true);
  expect(capability("a")).toEqual({ consentOpenAIRealtimeAndCascade: true });
  expect(capability("b")).toEqual({});
  expect(callConsentGate("a", false, store, null, vi.fn()).consentGrant("a")).toEqual({});
  store.set("a", null);
  expect(capability("a")).toEqual({});
});
it("has a message for every fallback", () => {
  for (const reason of ProjectHubVoiceFallbackReason.literals)
    expect(voiceFallbackCopy[reason]).toBeTruthy();
});
it("validates call limits before saving and surfaces policy denial", async () => {
  const save = vi.fn(async () =>
    AsyncResult.failure(Cause.fail({ _tag: "ProjectHubValidationError", field: "voiceCallUsd" })),
  );
  for (const bad of ["0", "-1", "Infinity", ""])
    expect(await saveCallLimits("1", bad, save)).toBe(voiceCallCopy.invalid);
  expect(save).not.toHaveBeenCalled();
  expect(await saveCallLimits("10", "0.25", save)).toBe(voiceCallCopy.denied);
  expect(save).toHaveBeenCalledWith({ voiceCallMinutes: 10, voiceCallUsd: 0.25 });
});

it("uses generic copy when a limit save fails in transit", async () => {
  expect(
    await saveCallLimits("10", "1", async () =>
      AsyncResult.failure(Cause.fail(new Error("offline"))),
    ),
  ).toBe(voiceCallCopy.saveFailed);
});

it("keeps the grant fallback reason when the media socket becomes ready", () => {
  const call = { callId: "call", epoch: 1, roster: [HUB_A] };
  const connecting = transitionProjectHubCallState(INITIAL_PROJECT_HUB_CALL_STATE, {
    ...call,
    type: "connect",
    fallbackReason: "missing-key",
  });
  const live = transitionProjectHubCallState(connecting.state, {
    ...call,
    type: "ready",
    seq: 1,
    capabilities: CAPABILITIES,
  });
  expect(callEngineDetail(live.state, mSource)).toContain(voiceFallbackCopy["missing-key"]);
});
