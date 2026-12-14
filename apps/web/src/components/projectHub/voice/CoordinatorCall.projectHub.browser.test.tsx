import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../../test/render";
import { HubCallCaptureError, type HubCallCapture } from "../../../speech/hubCall/capture";
import type { HubCallPlayout } from "../../../speech/hubCall/playout";
import { environmentPresentations } from "../../../state/presentation";
import { serverEnvironment } from "../../../state/server";
import { CoordinatorCallHost, CoordinatorTalkButton } from "./CoordinatorCall";
import {
  appendBoundedCaption,
  MAX_COORDINATOR_CALL_CAPTION_BYTES,
  MAX_COORDINATOR_CALL_CAPTIONS,
  resetCoordinatorCallStoreForTests,
  setCoordinatorCallTestAdapters,
  type CoordinatorCallSocketLike,
} from "./coordinatorCallStore";

const ENV_ID = EnvironmentId.make("env-voice");
const PROJ_ID = ProjectId.make("proj-alpha");
const THREAD_ID = ThreadId.make("thread-coord");

function seed<A>(atom: object, value: A) {
  return vi.spyOn(atom as { read: () => A }, "read").mockReturnValue(value);
}

function makeFakeVoiceEnv(capabilities: {
  readonly projectHub?: boolean;
  readonly projectHubVoiceV1?: boolean;
  readonly voiceTranscription?: boolean;
  readonly cloudVoiceTranscription?: boolean;
}) {
  const stack = new DisposableStack();
  const registry = AtomRegistry.make();
  stack.use(
    seed(environmentPresentations.presentationAtom(ENV_ID), {
      environmentId: ENV_ID,
      entry: {
        enabled: true,
        target: { _tag: "PrimaryConnectionTarget", label: "Devbox" },
      },
      connection: { phase: "connected" },
      serverConfig: {
        environment: {
          environmentId: ENV_ID,
          label: "Devbox",
          capabilities: {
            projectHub: capabilities.projectHub ?? true,
            ...(capabilities.projectHubVoiceV1 ? { projectHubVoiceV1: true } : {}),
            ...(capabilities.voiceTranscription ? { voiceTranscription: true } : {}),
            ...(capabilities.cloudVoiceTranscription ? { cloudVoiceTranscription: true } : {}),
          },
        },
      },
    }),
  );
  stack.use(seed(serverEnvironment.projectHubVoiceOpen.permissionAtom(ENV_ID), true));
  return {
    registry,
    [Symbol.dispose]: () => {
      stack.dispose();
    },
  };
}

function makeFakeSocket() {
  const sent: Array<string | Uint8Array> = [];
  const socket: CoordinatorCallSocketLike = {
    binaryType: "arraybuffer",
    readyState: 1,
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send: (data) => sent.push(data),
    close: vi.fn(),
  };
  return {
    socket,
    sent,
    emitOpen: () => socket.onopen?.(new Event("open")),
    emitServerJson: (payload: unknown) =>
      socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify(payload) })),
  };
}

function makeFakeAudioAdapters(options?: { readonly failMicDenied?: boolean }) {
  const start = vi.fn(async () => {
    if (options?.failMicDenied) {
      throw new HubCallCaptureError({
        code: "mic_permission_denied",
        reason: "Microphone permission was denied.",
      });
    }
  });
  const setMuted = vi.fn();
  const setPlayoutActive = vi.fn();
  const suspend = vi.fn(async () => {});
  const resume = vi.fn(async () => {});
  const dispose = vi.fn(async () => {});
  const flushPlayout = vi.fn(() => 180);
  const closePlayout = vi.fn(async () => {});

  const capture: HubCallCapture = {
    start,
    setMuted,
    setPlayoutActive,
    suspend,
    resume,
    dispose,
  };
  const playout: HubCallPlayout = {
    enqueue: async () => {},
    duck: () => {},
    restore: () => {},
    flush: flushPlayout,
    isPlaying: () => false,
    getActiveTurn: () => null,
    getPlayedMs: () => 180,
    getGain: () => 1,
    suspend: async () => {},
    resume: async () => {},
    close: closePlayout,
  };
  return { capture, playout, start, setMuted, dispose, flushPlayout, closePlayout };
}

it("gates the Talk button strictly on projectHubVoiceV1 capability", async () => {
  await resetCoordinatorCallStoreForTests();
  using unsupported = makeFakeVoiceEnv({ projectHub: true, projectHubVoiceV1: false });
  await using screen1 = await render(
    <RegistryContext.Provider value={unsupported.registry}>
      <CoordinatorTalkButton
        environmentId={ENV_ID}
        projectId={PROJ_ID}
        coordinatorThreadId={THREAD_ID}
        projectName="Alpha Hub"
      />
    </RegistryContext.Provider>,
    { router: `/project-hub/${ENV_ID}/${PROJ_ID}` },
  );
  expect(screen1.getByTestId("project-hub-talk-button").query()).toBeNull();

  using supported = makeFakeVoiceEnv({
    projectHub: true,
    projectHubVoiceV1: true,
    voiceTranscription: true,
  });
  await using screen2 = await render(
    <RegistryContext.Provider value={supported.registry}>
      <CoordinatorTalkButton
        environmentId={ENV_ID}
        projectId={PROJ_ID}
        coordinatorThreadId={THREAD_ID}
        projectName="Alpha Hub"
      />
    </RegistryContext.Provider>,
    { router: `/project-hub/${ENV_ID}/${PROJ_ID}` },
  );
  await expect.element(screen2.getByTestId("project-hub-talk-button")).toBeInTheDocument();
});

it("shows setup guidance instead of opening the mic when speech is unconfigured", async () => {
  await resetCoordinatorCallStoreForTests();
  using env = makeFakeVoiceEnv({
    projectHub: true,
    projectHubVoiceV1: true,
    voiceTranscription: false,
    cloudVoiceTranscription: false,
  });
  await using screen = await render(
    <RegistryContext.Provider value={env.registry}>
      <CoordinatorTalkButton
        environmentId={ENV_ID}
        projectId={PROJ_ID}
        coordinatorThreadId={THREAD_ID}
        projectName="Alpha Hub"
      />
      <CoordinatorCallHost />
    </RegistryContext.Provider>,
    { router: `/project-hub/${ENV_ID}/${PROJ_ID}` },
  );

  await userEvent.click(screen.getByTestId("project-hub-talk-button"));
  await expect.element(page.getByTestId("coordinator-call-consent-dialog")).toBeInTheDocument();
  await expect.element(page.getByTestId("coordinator-call-setup-guidance")).toBeInTheDocument();
  await expect.element(page.getByTestId("coordinator-call-open-settings")).toBeInTheDocument();
  expect(page.getByTestId("coordinator-call-consent-start").query()).toBeNull();
  await resetCoordinatorCallStoreForTests();
});

it("runs destination consent, read-only status captions, mute, interrupt, repeat, dock continuity without remounting children, and End cleanup", async () => {
  await resetCoordinatorCallStoreForTests();
  using env = makeFakeVoiceEnv({
    projectHub: true,
    projectHubVoiceV1: true,
    voiceTranscription: true,
  });
  const fakeSocket = makeFakeSocket();
  const fakeAudio = makeFakeAudioAdapters();
  const voiceOpenMock = vi.fn(async () => ({
    callId: "voice-call-1",
    epoch: 1,
    grantToken: "grant-1",
    expiresAt: "2026-12-14T03:00:00.000Z",
    roster: [{ environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID }],
    capabilities: {
      nativeTurnDetection: false,
      nativeBargeIn: false,
      voices: "per-speaker" as const,
    },
  }));

  setCoordinatorCallTestAdapters({
    voiceOpen: voiceOpenMock,
    getMediaUrl: async () => "ws://localhost/ws/project-hub/voice?wsTicket=t",
    createWebSocket: () => fakeSocket.socket,
    createCapture: () => fakeAudio.capture,
    createPlayout: () => fakeAudio.playout,
  });

  function PersistentRouteChild() {
    const [mountToken] = useState(() => "child-instance-stable");
    return <div data-testid="route-child">{mountToken}</div>;
  }

  try {
    await using screen = await render(
      <RegistryContext.Provider value={env.registry}>
        <PersistentRouteChild />
        <CoordinatorTalkButton
          environmentId={ENV_ID}
          projectId={PROJ_ID}
          coordinatorThreadId={THREAD_ID}
          projectName="Alpha Hub"
        />
        <CoordinatorCallHost />
      </RegistryContext.Provider>,
      { router: `/project-hub/${ENV_ID}/${PROJ_ID}` },
    );

    const initialChildEl = screen.getByTestId("route-child").element();

    // No idle bar before call starts.
    expect(screen.getByTestId("coordinator-call-dock").query()).toBeNull();
    expect(screen.getByTestId("coordinator-call-panel").query()).toBeNull();

    // 1. Fresh gesture opens explicit destination disclosure & consent dialog (no auto-mic).
    await userEvent.click(screen.getByTestId("project-hub-talk-button"));
    await expect.element(page.getByTestId("coordinator-call-consent-dialog")).toBeInTheDocument();
    await expect.element(page.getByText("Local speech on Devbox").first()).toBeInTheDocument();
    expect(fakeAudio.start).not.toHaveBeenCalled();

    // 2. Explicit live consent opens the call.
    await userEvent.click(page.getByTestId("coordinator-call-consent-start"));
    await vi.waitFor(() => expect(voiceOpenMock).toHaveBeenCalledTimes(1));

    fakeSocket.emitOpen();
    fakeSocket.emitServerJson({
      kind: "ready",
      callId: "voice-call-1",
      epoch: 1,
      seq: 1,
      capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
      roster: [{ environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID }],
      heartbeatIntervalMs: 10_000,
    });
    await vi.waitFor(() => expect(fakeAudio.start).toHaveBeenCalledTimes(1));
    await expect.element(screen.getByTestId("coordinator-call-panel")).toBeInTheDocument();

    // 3. Read-only status captions arrive.
    fakeSocket.emitServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 2,
        type: "heard",
        utteranceId: "1",
        text: "What is the status?",
        final: true,
      },
    });
    fakeSocket.emitServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 3,
        type: "turn.started",
        turnId: "turn-1",
        generation: 1,
        speaker: { environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID },
      },
    });
    fakeSocket.emitServerJson({
      kind: "event",
      event: {
        callId: "voice-call-1",
        epoch: 1,
        seq: 4,
        type: "turn.text",
        turnId: "turn-1",
        generation: 1,
        text: "As of 02:15 UTC, Alpha Hub has 1 task in progress.",
      },
    });
    await expect
      .element(screen.getByText("As of 02:15 UTC, Alpha Hub has 1 task in progress."))
      .toBeInTheDocument();

    // 4. Interrupt (Stop speaking) sends cancel & flushes playout without cancelling any task.
    await userEvent.click(screen.getByTestId("coordinator-call-interrupt"));
    expect(fakeAudio.flushPlayout).toHaveBeenCalledWith(1);
    expect(
      fakeSocket.sent.some(
        (raw) =>
          typeof raw === "string" &&
          raw.includes('"kind":"cancel"') &&
          raw.includes('"generation":1'),
      ),
    ).toBe(true);

    // 5. Repeat sends explicit repeat frame.
    await userEvent.click(screen.getByTestId("coordinator-call-repeat"));
    expect(
      fakeSocket.sent.some((raw) => typeof raw === "string" && raw.includes('"kind":"repeat"')),
    ).toBe(true);

    // 6. Mute toggles mic mute at source.
    await userEvent.click(screen.getByTestId("coordinator-call-mute"));
    expect(fakeAudio.setMuted).toHaveBeenCalledWith(true);

    // 7. Navigate away -> compact 1-line dock appears and sibling child was NOT remounted!
    await screen.router!.navigate({ to: "/all-hubs" });
    await expect.element(screen.getByTestId("coordinator-call-dock")).toBeInTheDocument();
    expect(screen.getByTestId("coordinator-call-panel").query()).toBeNull();
    expect(screen.getByTestId("route-child").element()).toBe(initialChildEl);

    // 8. End tears down mic/playout/WS, removes dock, and clears in-memory captions.
    await userEvent.click(screen.getByTestId("coordinator-call-dock-end"));
    await vi.waitFor(() => expect(fakeAudio.dispose).toHaveBeenCalledTimes(1));
    expect(fakeAudio.closePlayout).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("coordinator-call-dock").query()).toBeNull();
    expect(screen.getByTestId("coordinator-call-panel").query()).toBeNull();
  } finally {
    await resetCoordinatorCallStoreForTests();
  }
});

it("handles denied microphone permission cleanly with an actionable banner", async () => {
  await resetCoordinatorCallStoreForTests();
  using env = makeFakeVoiceEnv({
    projectHub: true,
    projectHubVoiceV1: true,
    voiceTranscription: true,
  });
  const fakeSocket = makeFakeSocket();
  const fakeAudio = makeFakeAudioAdapters({ failMicDenied: true });
  setCoordinatorCallTestAdapters({
    voiceOpen: async () => ({
      callId: "voice-call-denied",
      epoch: 1,
      grantToken: "grant-denied",
      expiresAt: "2026-12-14T03:00:00.000Z",
      roster: [{ environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID }],
      capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
    }),
    getMediaUrl: async () => "ws://localhost/ws/project-hub/voice?wsTicket=t",
    createWebSocket: () => fakeSocket.socket,
    createCapture: () => fakeAudio.capture,
    createPlayout: () => fakeAudio.playout,
  });

  try {
    await using screen = await render(
      <RegistryContext.Provider value={env.registry}>
        <CoordinatorTalkButton
          environmentId={ENV_ID}
          projectId={PROJ_ID}
          coordinatorThreadId={THREAD_ID}
          projectName="Alpha Hub"
        />
        <CoordinatorCallHost />
      </RegistryContext.Provider>,
      { router: `/project-hub/${ENV_ID}/${PROJ_ID}` },
    );

    await userEvent.click(screen.getByTestId("project-hub-talk-button"));
    await userEvent.click(page.getByTestId("coordinator-call-consent-start"));
    await vi.waitFor(() => expect(fakeSocket.socket.onopen).not.toBeNull());
    fakeSocket.emitOpen();
    fakeSocket.emitServerJson({
      kind: "ready",
      callId: "voice-call-denied",
      epoch: 1,
      seq: 1,
      capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
      roster: [{ environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID }],
      heartbeatIntervalMs: 10_000,
    });

    await expect.element(screen.getByTestId("coordinator-call-error-banner")).toBeInTheDocument();
    await expect.element(screen.getByText("Microphone access blocked")).toBeInTheDocument();
    expect(fakeAudio.dispose).toHaveBeenCalledTimes(1);
  } finally {
    await resetCoordinatorCallStoreForTests();
  }
});

it("bounds in-memory captions to 100 lines and 512 UTF-8 bytes per line", () => {
  let captions = appendBoundedCaption([], {
    id: "oversize",
    speaker: "hub",
    speakerLabel: "Alpha Hub",
    text: "é".repeat(400),
    final: true,
  });
  expect(new TextEncoder().encode(captions[0]!.text).byteLength).toBeLessThanOrEqual(
    MAX_COORDINATOR_CALL_CAPTION_BYTES,
  );
  for (let i = 0; i < 120; i += 1) {
    captions = appendBoundedCaption(captions, {
      id: `line-${i}`,
      speaker: "hub",
      speakerLabel: "Alpha Hub",
      text: `Line ${i}`,
      final: true,
    });
  }
  expect(captions).toHaveLength(MAX_COORDINATOR_CALL_CAPTIONS);
  expect(captions[0]!.id).toBe("line-20");
  expect(captions.at(-1)!.id).toBe("line-119");
});
