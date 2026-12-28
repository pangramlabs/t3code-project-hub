import { callConsent } from "../../../callConsent";
import { StandupRoom } from "./StandupRoom";
import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { getClientSettings, updateClientSettings } from "../../../hooks/useSettings";
import { chooseAudioDestination } from "../../../speech/voiceConsent";
import { render } from "../../../../test/render";
import {
  createHubCallCapture,
  HubCallCaptureError,
  type HubCallCapture,
  type HubCallCaptureCallbacks,
} from "../../../speech/hubCall/capture";
import type { HubCallPlayout, HubCallPlayoutFlushResult } from "../../../speech/hubCall/playout";
import { environmentPresentations } from "../../../state/presentation";
import { serverEnvironment } from "../../../state/server";
import { CoordinatorCallHost, CoordinatorTalkButton } from "./CoordinatorCall";
import {
  appendBoundedCaption,
  endCoordinatorCall,
  getCoordinatorCallSnapshot,
  MAX_COORDINATOR_CALL_CAPTION_BYTES,
  MAX_COORDINATOR_CALL_CAPTIONS,
  resetCoordinatorCallStoreForTests,
  resumeCoordinatorCall,
  setCoordinatorCallTestAdapters,
  startConsentedCoordinatorCall,
  type CoordinatorCallSocketLike,
  type CoordinatorCallSpeechReadiness,
} from "./coordinatorCallStore";

const READY_LOCAL_SPEECH: CoordinatorCallSpeechReadiness = {
  localSttReady: true,
  localTtsInstalledModels: ["kokoro-82m"],
  localTtsDefaultModel: "kokoro-82m",
  cloudKeys: null,
};

const UNCONFIGURED_SPEECH: CoordinatorCallSpeechReadiness = {
  localSttReady: false,
  localTtsInstalledModels: [],
  localTtsDefaultModel: "kokoro-82m",
  cloudKeys: { openai: false, xai: false, openrouter: false, elevenlabs: false },
};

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
  readonly realtime?: boolean;
  readonly voiceAutoRun?: boolean;
  readonly canConfirm?: boolean;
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
        settings: { voiceCallEngine: capabilities.realtime ? "openai-realtime" : "cascade" },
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
  stack.use(
    seed(
      serverEnvironment.projectHubLive({ environmentId: ENV_ID, input: { projectId: PROJ_ID } }),
      AsyncResult.success({
        status: "supported",
        snapshot: { config: { voiceAutoRun: capabilities.voiceAutoRun ?? false } },
      }),
    ),
  );
  stack.use(seed(serverEnvironment.projectHubUpdateConfig.permissionAtom(ENV_ID), true));
  stack.use(seed(serverEnvironment.projectHubVoiceOpen.permissionAtom(ENV_ID), true));
  stack.use(
    vi
      .spyOn(serverEnvironment.projectHubVoiceConfirm, "permissionAtom")
      .mockReturnValue(Atom.make(capabilities.canConfirm ?? true)),
  );
  return {
    registry,
    [Symbol.dispose]: () => {
      stack.dispose();
    },
  };
}

function makeFakeSocket() {
  const sent: Array<string | Uint8Array> = [];
  let bufferedAmount = 0;
  const socket: CoordinatorCallSocketLike = {
    binaryType: "arraybuffer",
    readyState: 1,
    get bufferedAmount() {
      return bufferedAmount;
    },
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
    setBufferedAmount: (bytes: number) => {
      bufferedAmount = bytes;
    },
    emitOpen: () => socket.onopen?.(new Event("open")),
    emitServerJson: (payload: unknown) =>
      socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify(payload) })),
  };
}

function makeFakeAudioAdapters(options?: {
  readonly failMicDenied?: boolean;
  readonly failResume?: boolean;
  readonly resumeResult?: boolean;
  readonly disposePromise?: Promise<void>;
}) {
  let failResume = options?.failResume ?? false;
  let resumeResult = options?.resumeResult ?? true;
  let capturedCallbacks: HubCallCaptureCallbacks | null = null;
  const start = vi.fn(async () => {
    if (options?.failMicDenied) {
      throw new HubCallCaptureError({ code: "mic_permission_denied" });
    }
  });
  const setMuted = vi.fn();
  const setPlayoutActive = vi.fn();
  const flushUtterance = vi.fn();
  const suspend = vi.fn(async () => {});
  const resume = vi.fn(async (): Promise<boolean> => {
    if (failResume) {
      throw new HubCallCaptureError({ code: "mic_unavailable" });
    }
    return resumeResult;
  });
  const dispose = vi.fn(async () => {
    if (options?.disposePromise) {
      await options.disposePromise;
    }
  });
  const flushPlayout = vi.fn((): HubCallPlayoutFlushResult => ({
    playedMs: 180,
    clauseSeq: undefined,
  }));
  const closePlayout = vi.fn(async () => {});

  const capture: HubCallCapture = {
    start,
    setMuted,
    setPlayoutActive,
    flushUtterance,
    suspend,
    resume,
    dispose,
  };
  const playout: HubCallPlayout = {
    enqueue: async () => {},
    appendChunk: () => {},
    commitClause: async () => {},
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
  return {
    capture,
    playout,
    start,
    setMuted,
    flushUtterance,
    resume,
    dispose,
    flushPlayout,
    closePlayout,
    setFailResume: (next: boolean) => {
      failResume = next;
    },
    setResumeResult: (next: boolean) => {
      resumeResult = next;
    },
    bindCaptureCallbacks: (callbacks: HubCallCaptureCallbacks) => {
      capturedCallbacks = callbacks;
      return capture;
    },
    getCaptureCallbacks: () => capturedCallbacks,
  };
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

it("shows setup guidance with real production capabilities when no models or keys are configured and navigates to /settings/voice", async () => {
  await resetCoordinatorCallStoreForTests();
  using env = makeFakeVoiceEnv({
    projectHub: true,
    projectHubVoiceV1: true,
    voiceTranscription: true,
    cloudVoiceTranscription: true,
  });
  setCoordinatorCallTestAdapters({
    probeSpeechReadiness: async () => UNCONFIGURED_SPEECH,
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
    await expect.element(page.getByTestId("coordinator-call-consent-dialog")).toBeInTheDocument();
    await expect.element(page.getByTestId("coordinator-call-setup-guidance")).toBeInTheDocument();
    await expect.element(page.getByTestId("coordinator-call-open-settings")).toBeInTheDocument();
    expect(page.getByTestId("coordinator-call-consent-start").query()).toBeNull();

    await userEvent.click(page.getByTestId("coordinator-call-open-settings"));
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe("/settings/voice");
      expect(screen.router?.state.location.search).toMatchObject({ machine: ENV_ID });
    });
  } finally {
    await resetCoordinatorCallStoreForTests();
  }
});

it("resolves Hub local STT when global dictation targets Apple Speech or another environment, and respects explicit Off", async () => {
  await resetCoordinatorCallStoreForTests();
  const clearAudioGrant = () => {
    window.localStorage.removeItem("t3code:voice-audio-grant:v1");
  };
  using env = makeFakeVoiceEnv({
    projectHub: true,
    projectHubVoiceV1: true,
    voiceTranscription: true,
    cloudVoiceTranscription: true,
  });
  setCoordinatorCallTestAdapters({
    probeSpeechReadiness: async () => READY_LOCAL_SPEECH,
  });
  try {
    chooseAudioDestination({ kind: "device" });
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

    // 1. Apple Speech ("device") global dictation still uses the Hub's ready local STT.
    await userEvent.click(screen.getByTestId("project-hub-talk-button"));
    await expect.element(page.getByTestId("coordinator-call-consent-start")).toBeInTheDocument();
    await expect.element(page.getByText("Local speech on Devbox").first()).toBeInTheDocument();

    // 2. Global dictation targeting a different environment still uses the Hub's ready local STT.
    chooseAudioDestination({
      kind: "environment",
      environmentId: EnvironmentId.make("env-other"),
    });
    await expect.element(page.getByTestId("coordinator-call-consent-start")).toBeInTheDocument();
    await expect.element(page.getByText("Local speech on Devbox").first()).toBeInTheDocument();

    // 3. Explicit "off" in Voice Settings keeps STT disabled with clear copy.
    chooseAudioDestination(null);
    await expect.element(page.getByText("Off in Voice Settings")).toBeInTheDocument();
    await expect
      .element(page.getByTestId("coordinator-call-setup-guidance"))
      .toHaveTextContent(
        "Voice transcription is turned off in Settings → Voice. Choose a speech destination for Devbox to start a call.",
      );
    expect(page.getByTestId("coordinator-call-consent-start").query()).toBeNull();
  } finally {
    clearAudioGrant();
    await resetCoordinatorCallStoreForTests();
  }
});

it("shows environment-scoped guidance for missing TTS and scopes Voice Settings to the Hub environment", async () => {
  await resetCoordinatorCallStoreForTests();
  const clearAudioGrant = () => {
    window.localStorage.removeItem("t3code:voice-audio-grant:v1");
  };
  using env = makeFakeVoiceEnv({
    projectHub: true,
    projectHubVoiceV1: true,
    voiceTranscription: true,
    cloudVoiceTranscription: true,
  });
  try {
    chooseAudioDestination({ kind: "device" });
    setCoordinatorCallTestAdapters({
      probeSpeechReadiness: async () => ({
        localSttReady: true,
        localTtsInstalledModels: [],
        localTtsDefaultModel: "kokoro-82m",
        cloudKeys: { openai: false, xai: false, openrouter: false, elevenlabs: false },
      }),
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
    await expect.element(page.getByText("Local speech on Devbox")).toBeInTheDocument();
    await expect.element(page.getByText("Not configured")).toBeInTheDocument();
    await expect
      .element(page.getByTestId("coordinator-call-setup-guidance"))
      .toHaveTextContent(
        "Spoken replies aren’t configured on Devbox. Download a local Read Aloud voice (such as Kokoro or Piper) or add a cloud voice key for Devbox in Settings → Voice.",
      );

    await userEvent.click(page.getByTestId("coordinator-call-open-settings"));
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe("/settings/voice");
      expect(screen.router?.state.location.search).toMatchObject({ machine: ENV_ID });
      expect(screen.router?.state.location.hash).toBe("read-aloud");
    });
  } finally {
    clearAudioGrant();
    await resetCoordinatorCallStoreForTests();
  }
});

it("shows environment-scoped guidance for missing STT and scopes Voice Settings to the Hub environment", async () => {
  await resetCoordinatorCallStoreForTests();
  const clearAudioGrant = () => {
    window.localStorage.removeItem("t3code:voice-audio-grant:v1");
  };
  using env = makeFakeVoiceEnv({
    projectHub: true,
    projectHubVoiceV1: true,
    voiceTranscription: true,
    cloudVoiceTranscription: true,
  });
  try {
    clearAudioGrant();
    setCoordinatorCallTestAdapters({
      probeSpeechReadiness: async () => ({
        localSttReady: false,
        localTtsInstalledModels: ["kokoro-82m"],
        localTtsDefaultModel: "kokoro-82m",
        cloudKeys: { openai: false, xai: false, openrouter: false, elevenlabs: false },
      }),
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
    await expect
      .element(page.getByTestId("coordinator-call-setup-guidance"))
      .toHaveTextContent(
        "Microphone speech recognition isn’t configured on Devbox. Download a local speech model or configure cloud speech for Devbox in Settings → Voice.",
      );

    await userEvent.click(page.getByTestId("coordinator-call-open-settings"));
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe("/settings/voice");
      expect(screen.router?.state.location.search).toMatchObject({ machine: ENV_ID });
      expect(screen.router?.state.location.hash).toBe("");
    });
  } finally {
    clearAudioGrant();
    await resetCoordinatorCallStoreForTests();
  }
});

it("respects readAloud.environmentId matching target Hub environment when resolving TTS readiness", async () => {
  await resetCoordinatorCallStoreForTests();
  const previousReadAloud = getClientSettings().readAloud;
  await updateClientSettings({
    readAloud: {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "xai",
      environmentId: EnvironmentId.make("env-other"),
    },
  });
  using env = makeFakeVoiceEnv({
    projectHub: true,
    projectHubVoiceV1: true,
    voiceTranscription: true,
    cloudVoiceTranscription: true,
  });
  setCoordinatorCallTestAdapters({
    probeSpeechReadiness: async () => ({
      localSttReady: true,
      localTtsInstalledModels: [],
      localTtsDefaultModel: "kokoro-82m",
      cloudKeys: { openai: false, xai: true, openrouter: false, elevenlabs: false },
    }),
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
    await expect.element(page.getByTestId("coordinator-call-setup-guidance")).toBeInTheDocument();
    expect(page.getByTestId("coordinator-call-consent-start").query()).toBeNull();
  } finally {
    await updateClientSettings({ readAloud: previousReadAloud });
    await resetCoordinatorCallStoreForTests();
  }
});

it("runs destination consent, read-only status captions, mute, interrupt, repeat, dock continuity without remounting children, and End cleanup", async () => {
  await resetCoordinatorCallStoreForTests();
  using env = makeFakeVoiceEnv({
    voiceAutoRun: true,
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
    probeSpeechReadiness: async () => READY_LOCAL_SPEECH,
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

    await expect
      .element(screen.getByRole("button", { name: /Auto-run on.*Turn off/ }))
      .toBeVisible();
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
    probeSpeechReadiness: async () => READY_LOCAL_SPEECH,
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
    await expect.element(page.getByTestId("coordinator-call-consent-dialog")).toBeInTheDocument();
    await userEvent.click(page.getByTestId("coordinator-call-consent-start"));
    await vi.waitFor(() => expect(fakeSocket.socket.onopen).not.toBeNull());
    await expect
      .element(page.getByTestId("coordinator-call-consent-dialog"))
      .not.toBeInTheDocument();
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

it("supersedes overlapping call starts cleanly with zero leaked mics and exclusive session ownership for B", async () => {
  await resetCoordinatorCallStoreForTests();
  const openA = Promise.withResolvers<{
    callId: string;
    epoch: number;
    grantToken: string;
    expiresAt: string;
    roster: Array<{
      environmentId: EnvironmentId;
      projectId: ProjectId;
      coordinatorThreadId: ThreadId;
    }>;
    capabilities: { nativeTurnDetection: false; nativeBargeIn: false; voices: "per-speaker" };
  }>();
  const socketB = makeFakeSocket();
  const audioB = makeFakeAudioAdapters();
  const createdSockets: Array<string> = [];
  const createdCaptures: Array<HubCallCapture> = [];

  const targetA = {
    hubRef: { environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID },
    hubName: "Hub A",
    environmentLabel: "Devbox",
  };
  const targetB = {
    hubRef: {
      environmentId: ENV_ID,
      projectId: ProjectId.make("proj-beta"),
      coordinatorThreadId: ThreadId.make("thread-beta"),
    },
    hubName: "Hub B",
    environmentLabel: "Devbox",
  };
  const speech = { stt: { kind: "local" as const }, tts: { kind: "local" as const } };

  try {
    const startA = startConsentedCoordinatorCall({
      target: targetA,
      speech,
      deps: {
        voiceOpen: () => openA.promise,
        getMediaUrl: async () => "ws://localhost/hub-a",
        createWebSocket: (url) => {
          createdSockets.push(url);
          return makeFakeSocket().socket;
        },
        createCapture: () => {
          const a = makeFakeAudioAdapters().capture;
          createdCaptures.push(a);
          return a;
        },
        createPlayout: () => makeFakeAudioAdapters().playout,
      },
    });

    // Synchronously in connecting state before voiceOpen A settles.
    expect(getCoordinatorCallSnapshot().call.lifecycle.kind).toBe("connecting");
    expect(getCoordinatorCallSnapshot().target?.hubName).toBe("Hub A");

    // Start B concurrently while A is still awaiting voiceOpen.
    const startB = startConsentedCoordinatorCall({
      target: targetB,
      speech,
      deps: {
        voiceOpen: async () => ({
          callId: "voice-call-b",
          epoch: 1,
          grantToken: "grant-b",
          expiresAt: "2026-12-14T03:00:00.000Z",
          roster: [targetB.hubRef],
          capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
        }),
        getMediaUrl: async () => "ws://localhost/hub-b",
        createWebSocket: (url) => {
          createdSockets.push(url);
          return socketB.socket;
        },
        createCapture: () => {
          createdCaptures.push(audioB.capture);
          return audioB.capture;
        },
        createPlayout: () => audioB.playout,
      },
    });

    await startB;
    socketB.emitOpen();
    socketB.emitServerJson({
      kind: "ready",
      callId: "voice-call-b",
      epoch: 1,
      seq: 1,
      capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
      roster: [targetB.hubRef],
      heartbeatIntervalMs: 10_000,
    });
    await vi.waitFor(() => expect(audioB.start).toHaveBeenCalledTimes(1));

    // Late resolution of start A must NOT open any socket/mic or overwrite B.
    openA.resolve({
      callId: "voice-call-a",
      epoch: 1,
      grantToken: "grant-a",
      expiresAt: "2026-12-14T03:00:00.000Z",
      roster: [targetA.hubRef],
      capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
    });
    await startA;

    expect(createdSockets).toEqual(["ws://localhost/hub-b"]);
    expect(createdCaptures).toHaveLength(1);
    expect(getCoordinatorCallSnapshot().target?.hubName).toBe("Hub B");
    expect(getCoordinatorCallSnapshot().call.lifecycle).toMatchObject({
      kind: "live",
      callId: "voice-call-b",
    });

    await endCoordinatorCall("user_ended");
    expect(audioB.dispose).toHaveBeenCalledTimes(1);
    expect(audioB.closePlayout).toHaveBeenCalledTimes(1);
    expect(getCoordinatorCallSnapshot().call.lifecycle.kind).toBe("idle");
  } finally {
    await resetCoordinatorCallStoreForTests();
  }
});

it("keeps call suspended on resume failure, waits for server resumed ack before transmitting, and handles bufferedAmount overflow + repeat_requested", async () => {
  await resetCoordinatorCallStoreForTests();
  const fakeSocket = makeFakeSocket();
  const fakeAudio = makeFakeAudioAdapters({ failResume: true });
  const target = {
    hubRef: { environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID },
    hubName: "Alpha Hub",
    environmentLabel: "Devbox",
  };

  try {
    await startConsentedCoordinatorCall({
      target,
      speech: { stt: { kind: "local" }, tts: { kind: "local" } },
      deps: {
        voiceOpen: async () => ({
          callId: "voice-call-res",
          epoch: 1,
          grantToken: "grant-res",
          expiresAt: "2026-12-14T03:00:00.000Z",
          roster: [target.hubRef],
          capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
        }),
        getMediaUrl: async () => "ws://localhost/ws/project-hub/voice?wsTicket=t",
        createWebSocket: () => fakeSocket.socket,
        createCapture: (opts) => fakeAudio.bindCaptureCallbacks(opts.callbacks),
        createPlayout: () => fakeAudio.playout,
      },
    });
    fakeSocket.emitOpen();
    fakeSocket.emitServerJson({
      kind: "ready",
      callId: "voice-call-res",
      epoch: 1,
      seq: 1,
      capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
      roster: [target.hubRef],
      heartbeatIntervalMs: 10_000,
      actionsSupported: true,
    });
    await vi.waitFor(() => expect(fakeAudio.start).toHaveBeenCalledTimes(1));

    // 1. Network bufferedAmount overflow aborts utterance cleanly, notifies server via utterance.end(aborted: true), and sets localized retry prompt.
    const callbacks = fakeAudio.getCaptureCallbacks()!;
    callbacks.onUtteranceStart(1);
    fakeSocket.setBufferedAmount(32_000);
    const sentBeforeOverflow = fakeSocket.sent.length;
    callbacks.onPcm16Frame(1, new Uint8Array(640));
    callbacks.onUtteranceEnd(1, "endpoint");
    const sentAfterOverflow = fakeSocket.sent.slice(sentBeforeOverflow);
    expect(sentAfterOverflow).toHaveLength(1);
    expect(typeof sentAfterOverflow[0]).toBe("string");
    expect(JSON.parse(sentAfterOverflow[0] as string)).toMatchObject({
      kind: "utterance.end",
      callId: "voice-call-res",
      epoch: 1,
      utteranceId: 1,
      aborted: true,
    });
    expect(fakeAudio.flushUtterance).toHaveBeenCalledTimes(1);
    expect(getCoordinatorCallSnapshot().error?.code).toBe("repeat_requested");

    // 2. Server repeat_requested frame surfaces retry prompt without dropping call.
    fakeSocket.setBufferedAmount(0);
    callbacks.onUtteranceStart(2);
    expect(getCoordinatorCallSnapshot().error).toBeNull();
    fakeSocket.emitServerJson({
      kind: "repeat_requested",
      callId: "voice-call-res",
      epoch: 1,
      seq: 2,
      utteranceId: 2,
      reason: "decode_error",
    });
    expect(getCoordinatorCallSnapshot().error?.code).toBe("repeat_requested_decode");

    // 3. Suspend -> failed resume keeps call suspended with error.
    callbacks.onSuspend("route");
    expect(getCoordinatorCallSnapshot().call.lifecycle.kind).toBe("suspended");
    await resumeCoordinatorCall();
    expect(getCoordinatorCallSnapshot().call.lifecycle.kind).toBe("suspended");
    expect(getCoordinatorCallSnapshot().error?.code).toBe("mic_unavailable");

    // 4. Successful mic resume sends resume control frame but does NOT transmit uplink audio until server sends resumed!
    fakeAudio.setFailResume(false);
    await resumeCoordinatorCall();
    expect(getCoordinatorCallSnapshot().call.lifecycle.kind).toBe("suspended");
    expect(
      fakeSocket.sent.some((raw) => typeof raw === "string" && raw.includes('"kind":"resume"')),
    ).toBe(true);
    const sentBeforeServerResumed = fakeSocket.sent.length;
    callbacks.onPcm16Frame(3, new Uint8Array(640));
    expect(fakeSocket.sent.length).toBe(sentBeforeServerResumed);

    // Server confirms resumed -> call becomes live and uplink audio transmits.
    fakeSocket.emitServerJson({
      kind: "event",
      event: {
        callId: "voice-call-res",
        epoch: 1,
        seq: 3,
        type: "resumed",
      },
    });
    expect(getCoordinatorCallSnapshot().call.lifecycle.kind).toBe("live");
    // P1-3: Server resumed immediately re-syncs explicit visibility frame before uplink audio resumes.
    expect(fakeSocket.sent[sentBeforeServerResumed]).toContain('"kind":"visibility"');
    const binaryBeforeResume = fakeSocket.sent.filter((item) => item instanceof Uint8Array).length;
    callbacks.onPcm16Frame(3, new Uint8Array(640));
    expect(fakeSocket.sent.filter((item) => item instanceof Uint8Array).length).toBe(
      binaryBeforeResume + 1,
    );
  } finally {
    await resetCoordinatorCallStoreForTests();
  }
});

it("does not let stale End disposal of Call A overwrite newly started Call B", async () => {
  await resetCoordinatorCallStoreForTests();
  using env = makeFakeVoiceEnv({
    projectHub: true,
    projectHubVoiceV1: true,
    voiceTranscription: true,
  });

  const disposeA = Promise.withResolvers<void>();
  const socketA = makeFakeSocket();
  const audioA = makeFakeAudioAdapters({ disposePromise: disposeA.promise });
  const socketB = makeFakeSocket();
  const audioB = makeFakeAudioAdapters();

  const targetA = {
    hubRef: { environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID },
    hubName: "Hub A",
    environmentLabel: "Devbox",
  };
  const targetB = {
    hubRef: {
      environmentId: ENV_ID,
      projectId: ProjectId.make("proj-beta"),
      coordinatorThreadId: ThreadId.make("thread-beta"),
    },
    hubName: "Hub B",
    environmentLabel: "Devbox",
  };
  const speech = { stt: { kind: "local" as const }, tts: { kind: "local" as const } };

  try {
    await using screen = await render(
      <RegistryContext.Provider value={env.registry}>
        <CoordinatorCallHost />
      </RegistryContext.Provider>,
      { router: `/project-hub/${ENV_ID}/${targetB.hubRef.projectId}` },
    );

    // Start Call A and bring it live.
    await startConsentedCoordinatorCall({
      target: targetA,
      speech,
      deps: {
        voiceOpen: async () => ({
          callId: "voice-call-a",
          epoch: 1,
          grantToken: "grant-a",
          expiresAt: "2026-12-14T03:00:00.000Z",
          roster: [targetA.hubRef],
          capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
        }),
        getMediaUrl: async () => "ws://localhost/hub-a",
        createWebSocket: () => socketA.socket,
        createCapture: () => audioA.capture,
        createPlayout: () => audioA.playout,
      },
    });
    socketA.emitOpen();
    socketA.emitServerJson({
      kind: "ready",
      callId: "voice-call-a",
      epoch: 1,
      seq: 1,
      capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
      roster: [targetA.hubRef],
      heartbeatIntervalMs: 10_000,
    });
    await vi.waitFor(() => expect(audioA.start).toHaveBeenCalledTimes(1));

    // Begin ending Call A while its mic disposal is still pending.
    const endAPromise = endCoordinatorCall("user_ended");
    expect(audioA.dispose).toHaveBeenCalledTimes(1);

    // Start Call B before Call A's disposal resolves.
    await startConsentedCoordinatorCall({
      target: targetB,
      speech,
      deps: {
        voiceOpen: async () => ({
          callId: "voice-call-b",
          epoch: 1,
          grantToken: "grant-b",
          expiresAt: "2026-12-14T03:00:00.000Z",
          roster: [targetB.hubRef],
          capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
        }),
        getMediaUrl: async () => "ws://localhost/hub-b",
        createWebSocket: () => socketB.socket,
        createCapture: () => audioB.capture,
        createPlayout: () => audioB.playout,
      },
    });
    socketB.emitOpen();
    socketB.emitServerJson({
      kind: "ready",
      callId: "voice-call-b",
      epoch: 1,
      seq: 1,
      capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
      roster: [targetB.hubRef],
      heartbeatIntervalMs: 10_000,
    });
    await vi.waitFor(() => expect(audioB.start).toHaveBeenCalledTimes(1));

    // Now resolve Call A's stale disposal: Call B must remain live with intact UI controls and session ownership!
    disposeA.resolve();
    await endAPromise;

    expect(audioA.closePlayout).toHaveBeenCalledTimes(1);
    expect(audioB.dispose).not.toHaveBeenCalled();
    expect(getCoordinatorCallSnapshot().target?.hubName).toBe("Hub B");
    expect(getCoordinatorCallSnapshot().call.lifecycle).toMatchObject({
      kind: "live",
      callId: "voice-call-b",
    });
    await expect.element(screen.getByTestId("coordinator-call-panel")).toBeInTheDocument();

    // Ending Call B still disposes B's active session cleanly.
    await endCoordinatorCall("user_ended");
    expect(audioB.dispose).toHaveBeenCalledTimes(1);
    expect(audioB.closePlayout).toHaveBeenCalledTimes(1);
    expect(getCoordinatorCallSnapshot().call.lifecycle.kind).toBe("idle");
  } finally {
    disposeA.resolve();
    await resetCoordinatorCallStoreForTests();
  }
});

it("stops reacquired mic track and omits { kind: 'resume' } if document hides while acquireFreshMic is pending", async () => {
  await resetCoordinatorCallStoreForTests();
  const fakeSocket = makeFakeSocket();
  const target = {
    hubRef: { environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID },
    hubName: "Alpha Hub",
    environmentLabel: "Devbox",
  };

  let hidden = false;
  const hiddenSpy = vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  const visibilitySpy = vi
    .spyOn(document, "visibilityState", "get")
    .mockImplementation(() => (hidden ? "hidden" : "visible"));

  const track1Listeners = new Map<string, () => void>();
  const track1 = {
    enabled: true,
    readyState: "live" as "live" | "ended",
    stop: vi.fn(() => {
      track1.readyState = "ended";
    }),
    addEventListener: (event: string, listener: () => void) => {
      track1Listeners.set(event, listener);
    },
    removeEventListener: (event: string) => {
      track1Listeners.delete(event);
    },
  };
  const track2 = {
    enabled: true,
    readyState: "live" as "live" | "ended",
    stop: vi.fn(() => {
      track2.readyState = "ended";
    }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };

  let micCall = 0;
  const enteredSecondMic = Promise.withResolvers<void>();
  const releaseSecondMic = Promise.withResolvers<MediaStream>();

  const origWorkletNode = globalThis.AudioWorkletNode;
  class FakeAudioWorkletNode {
    readonly port = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      postMessage: vi.fn(),
      close: vi.fn(),
    };
    onprocessorerror: (() => void) | null = null;
    connect = vi.fn();
    disconnect = vi.fn();
  }
  Object.defineProperty(globalThis, "AudioWorkletNode", {
    value: FakeAudioWorkletNode,
    configurable: true,
    writable: true,
  });

  const fakeCtx = {
    state: "running",
    destination: {},
    audioWorklet: { addModule: vi.fn(async () => {}) },
    createMediaStreamSource: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
    suspend: vi.fn(async () => {}),
    resume: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  } as unknown as AudioContext;

  try {
    await startConsentedCoordinatorCall({
      target,
      speech: { stt: { kind: "local" }, tts: { kind: "local" } },
      deps: {
        voiceOpen: async () => ({
          callId: "voice-call-hide-resume",
          epoch: 1,
          grantToken: "grant-hide",
          expiresAt: "2026-12-14T03:00:00.000Z",
          roster: [target.hubRef],
          capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
        }),
        getMediaUrl: async () => "ws://localhost/ws/project-hub/voice?wsTicket=t",
        createWebSocket: () => fakeSocket.socket,
        createCapture: (opts) =>
          createHubCallCapture({
            ...opts,
            getMicrophoneId: async () => "",
            getUserMedia: () => {
              micCall += 1;
              if (micCall === 1) {
                return Promise.resolve({ getTracks: () => [track1] } as unknown as MediaStream);
              }
              enteredSecondMic.resolve();
              return releaseSecondMic.promise;
            },
            createAudioContext: () => fakeCtx,
            workletModuleUrl: "mock://worklet",
          }),
        createPlayout: () => makeFakeAudioAdapters().playout,
      },
    });

    fakeSocket.emitOpen();
    fakeSocket.emitServerJson({
      kind: "ready",
      callId: "voice-call-hide-resume",
      epoch: 1,
      seq: 1,
      capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
      roster: [target.hubRef],
      heartbeatIntervalMs: 10_000,
    });
    await vi.waitFor(() => expect(micCall).toBe(1));

    // End initial track -> call suspends on route change.
    track1.readyState = "ended";
    track1Listeners.get("ended")?.();
    await vi.waitFor(() =>
      expect(getCoordinatorCallSnapshot().call.lifecycle.kind).toBe("suspended"),
    );

    // Start resuming (which reacquires mic) and hide document while getUserMedia is still pending.
    const resumePromise = resumeCoordinatorCall();
    await enteredSecondMic.promise;
    hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    releaseSecondMic.resolve({ getTracks: () => [track2] } as unknown as MediaStream);
    await resumePromise;

    expect(track2.stop).toHaveBeenCalledTimes(1);
    expect(
      fakeSocket.sent.some((raw) => typeof raw === "string" && raw.includes('"kind":"resume"')),
    ).toBe(false);
    expect(getCoordinatorCallSnapshot().call.lifecycle.kind).toBe("suspended");
  } finally {
    hiddenSpy.mockRestore();
    visibilitySpy.mockRestore();
    Object.defineProperty(globalThis, "AudioWorkletNode", {
      value: origWorkletNode,
      configurable: true,
      writable: true,
    });
    await resetCoordinatorCallStoreForTests();
  }
});

it("ActionStrip renders proposed Coordinator action, confirms with Queued receipt, and supports Dismiss/Undo", async () => {
  using env = makeFakeVoiceEnv({
    projectHub: true,
    projectHubVoiceV1: true,
    voiceTranscription: true,
    canConfirm: true,
  });
  const fakeSocket = makeFakeSocket();
  const fakeAudio = makeFakeAudioAdapters();
  const voiceConfirmMock = vi.fn(async (_envId, input) => ({
    callId: input.callId,
    epoch: input.epoch,
    proposalId: input.proposalId,
    target: input.target,
    status: "queued" as const,
    deliveryId: "voice-msg-confirm-1",
    runId: RunId.make("run-queued-1"),
  }));

  setCoordinatorCallTestAdapters({
    probeSpeechReadiness: async () => READY_LOCAL_SPEECH,
    voiceOpen: async () => ({
      callId: "voice-call-actions",
      epoch: 1,
      grantToken: "grant-actions",
      expiresAt: "2026-12-31T00:00:00.000Z",
      roster: [{ environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID }],
      capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
    }),
    voiceConfirm: voiceConfirmMock,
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
    await expect.element(page.getByTestId("coordinator-call-consent-dialog")).toBeInTheDocument();
    await userEvent.click(page.getByTestId("coordinator-call-consent-start"));
    await vi.waitFor(() => expect(fakeSocket.socket.onopen).not.toBeNull());
    await expect
      .element(page.getByTestId("coordinator-call-consent-dialog"))
      .not.toBeInTheDocument();

    fakeSocket.emitOpen();
    fakeSocket.emitServerJson({
      kind: "ready",
      callId: "voice-call-actions",
      epoch: 1,
      seq: 1,
      capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
      roster: [{ environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID }],
      heartbeatIntervalMs: 10_000,
      actionsSupported: true,
    });
    await expect.element(screen.getByTestId("coordinator-call-panel")).toBeInTheDocument();

    const futureExpiry = "2099-01-01T00:00:00.000Z";
    fakeSocket.emitServerJson({
      kind: "event",
      event: {
        callId: "voice-call-actions",
        epoch: 1,
        seq: 2,
        type: "action.proposed",
        proposal: {
          proposalId: "prop-ui-1",
          utteranceId: "u-1",
          target: { environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID },
          action: { kind: "send", text: "Run the server smoke tests" },
          summary: "Run the server smoke tests",
          createdAt: "2026-12-15T00:00:00.000Z",
          expiresAt: futureExpiry,
        },
      },
    });

    await expect.element(screen.getByTestId("coordinator-call-action-strip")).toBeInTheDocument();
    await expect
      .element(screen.getByTestId("coordinator-call-action-hub-badge"))
      .toHaveTextContent("Alpha Hub");
    await expect
      .element(screen.getByTestId("coordinator-call-action-summary"))
      .toHaveTextContent("Run the server smoke tests");

    await userEvent.click(screen.getByTestId("coordinator-call-action-dismiss"));
    await expect
      .element(screen.getByTestId("coordinator-call-action-status"))
      .toHaveTextContent("Dismissed");
    expect(
      fakeSocket.sent.some(
        (raw) => typeof raw === "string" && raw.includes('"kind":"action.dismiss"'),
      ),
    ).toBe(true);

    await userEvent.click(screen.getByTestId("coordinator-call-action-undo"));
    expect(
      fakeSocket.sent.some(
        (raw) => typeof raw === "string" && raw.includes('"kind":"action.restore"'),
      ),
    ).toBe(true);
    // P2-10: Undo waits for the server's authoritative action.proposed before re-enabling Confirm.
    expect(screen.getByTestId("coordinator-call-action-confirm").query()).toBeNull();
    fakeSocket.emitServerJson({
      kind: "event",
      event: {
        callId: "voice-call-actions",
        epoch: 1,
        seq: 3,
        type: "action.proposed",
        proposal: {
          proposalId: "prop-ui-1",
          utteranceId: "u-1",
          target: { environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID },
          action: { kind: "send", text: "Run the server smoke tests" },
          summary: "Run the server smoke tests",
          createdAt: "2026-12-15T00:00:00.000Z",
          expiresAt: futureExpiry,
        },
      },
    });
    await expect.element(screen.getByTestId("coordinator-call-action-confirm")).toBeInTheDocument();

    await userEvent.click(screen.getByTestId("coordinator-call-action-confirm"));
    await vi.waitFor(() => expect(voiceConfirmMock).toHaveBeenCalledTimes(1));
    expect(voiceConfirmMock.mock.calls[0]?.[1]?.deviceId).toMatch(/^web-/);
    await expect
      .element(screen.getByTestId("coordinator-call-action-status"))
      .toHaveTextContent("Queued");
  } finally {
    await resetCoordinatorCallStoreForTests();
  }
});

it("ActionStrip disables Confirm when permissionAtom denies voiceConfirm and shows rotated state cleanly", async () => {
  using deniedEnv = makeFakeVoiceEnv({
    projectHub: true,
    projectHubVoiceV1: true,
    voiceTranscription: true,
    canConfirm: false,
  });
  const fakeSocket = makeFakeSocket();
  const fakeAudio = makeFakeAudioAdapters();
  const voiceConfirmMock = vi.fn();

  setCoordinatorCallTestAdapters({
    probeSpeechReadiness: async () => READY_LOCAL_SPEECH,
    voiceOpen: async () => ({
      callId: "voice-call-perm",
      epoch: 1,
      grantToken: "grant-perm",
      expiresAt: "2026-12-31T00:00:00.000Z",
      roster: [{ environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID }],
      capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
    }),
    voiceConfirm: voiceConfirmMock,
    getMediaUrl: async () => "ws://localhost/ws/project-hub/voice?wsTicket=t",
    createWebSocket: () => fakeSocket.socket,
    createCapture: () => fakeAudio.capture,
    createPlayout: () => fakeAudio.playout,
  });

  try {
    await using screen = await render(
      <RegistryContext.Provider value={deniedEnv.registry}>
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
    await userEvent.click(page.getByTestId("coordinator-call-consent-start"));
    await vi.waitFor(() => expect(fakeSocket.socket.onopen).not.toBeNull());
    await expect
      .element(page.getByTestId("coordinator-call-consent-dialog"))
      .not.toBeInTheDocument();

    fakeSocket.emitOpen();
    fakeSocket.emitServerJson({
      kind: "ready",
      callId: "voice-call-perm",
      epoch: 1,
      seq: 1,
      capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
      roster: [{ environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID }],
      heartbeatIntervalMs: 10_000,
      actionsSupported: true,
    });
    await expect.element(screen.getByTestId("coordinator-call-panel")).toBeInTheDocument();

    fakeSocket.emitServerJson({
      kind: "event",
      event: {
        callId: "voice-call-perm",
        epoch: 1,
        seq: 2,
        type: "action.proposed",
        proposal: {
          proposalId: "prop-perm-1",
          utteranceId: "u-perm",
          target: { environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID },
          action: { kind: "send", text: "Deploy release" },
          summary: "Deploy release",
          createdAt: "2026-12-15T00:00:00.000Z",
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
      },
    });

    await expect
      .element(screen.getByTestId("coordinator-call-action-permission-notice"))
      .toBeInTheDocument();
    await expect.element(screen.getByTestId("coordinator-call-action-confirm")).toBeDisabled();
    expect(voiceConfirmMock).not.toHaveBeenCalled();

    fakeSocket.emitServerJson({
      kind: "event",
      event: {
        callId: "voice-call-perm",
        epoch: 1,
        seq: 3,
        type: "action.cleared",
        proposalId: "prop-perm-1",
        reason: "rotated",
      },
    });
    await expect
      .element(screen.getByTestId("coordinator-call-action-status"))
      .toHaveTextContent("Coordinator rotated");
  } finally {
    await resetCoordinatorCallStoreForTests();
  }
});

// P1-3, P1-4, P1-6: Explicit visibility frames on ready/visibilitychange/resume, full staged text inspection, and dropped-transport reconciliation.
it("sends explicit visibility frames, renders full untruncated staged payload text, and reconciles uncertain confirm via server action.cleared(confirmed)", async () => {
  using env = makeFakeVoiceEnv({
    projectHub: true,
    projectHubVoiceV1: true,
    voiceTranscription: true,
    canConfirm: true,
  });
  const fakeSocket = makeFakeSocket();
  const fakeAudio = makeFakeAudioAdapters();
  let visibilityState: DocumentVisibilityState = "visible";
  const visibilitySpy = vi
    .spyOn(document, "visibilityState", "get")
    .mockImplementation(() => visibilityState);
  const hiddenSpy = vi
    .spyOn(document, "hidden", "get")
    .mockImplementation(() => visibilityState !== "visible");

  const longFullText = `${"Inspect every word of this long Coordinator directive before confirming. ".repeat(6)}TRAILING_EXACT_PAYLOAD_SENTINEL_99`;
  const truncatedSummary = `${longFullText.slice(0, 319)}…`;

  const voiceConfirmMock = vi.fn(async () => {
    const err = new Error("socket dropped before confirm reply") as Error & {
      isTransportDropped?: boolean;
    };
    err.isTransportDropped = true;
    throw err;
  });

  setCoordinatorCallTestAdapters({
    probeSpeechReadiness: async () => READY_LOCAL_SPEECH,
    voiceOpen: async () => ({
      callId: "voice-call-r1",
      epoch: 1,
      grantToken: "grant-r1",
      expiresAt: "2026-12-31T00:00:00.000Z",
      roster: [{ environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID }],
      capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
    }),
    voiceConfirm: voiceConfirmMock,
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
      callId: "voice-call-r1",
      epoch: 1,
      seq: 1,
      capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
      roster: [{ environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID }],
      heartbeatIntervalMs: 10_000,
      actionsSupported: true,
    });
    await expect.element(screen.getByTestId("coordinator-call-panel")).toBeInTheDocument();

    // P1-3: Explicit foreground visibility frame sent on call ready.
    const parsedVisibilityFrames = () =>
      fakeSocket.sent
        .filter((raw): raw is string => typeof raw === "string")
        .map((raw) => JSON.parse(raw) as { readonly kind: string; readonly state?: string })
        .filter((frame) => frame.kind === "visibility");
    expect(parsedVisibilityFrames().map((f) => f.state)).toEqual(["foreground"]);

    // P1-3: Visibility transitions send explicit background/foreground control frames.
    visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(parsedVisibilityFrames().map((f) => f.state)).toEqual([
      "foreground",
      "background",
      "foreground",
    ]);

    // P1-4: ActionStrip renders 100% of exact staged action.text even when summary is truncated.
    fakeSocket.emitServerJson({
      kind: "event",
      event: {
        callId: "voice-call-r1",
        epoch: 1,
        seq: 2,
        type: "action.proposed",
        proposal: {
          proposalId: "prop-long-1",
          utteranceId: "u-long",
          target: { environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID },
          action: { kind: "send", text: longFullText },
          summary: truncatedSummary,
          createdAt: "2026-12-15T00:00:00.000Z",
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
      },
    });
    await expect
      .element(screen.getByTestId("coordinator-call-action-summary"))
      .toHaveTextContent(longFullText);

    // P1-6: Dropped confirm -> uncertain ("Check in Hub"), then server action.cleared(confirmed) reconciles to Started.
    await userEvent.click(screen.getByTestId("coordinator-call-action-confirm"));
    await expect
      .element(screen.getByTestId("coordinator-call-action-status"))
      .toHaveTextContent("Check in Hub");

    fakeSocket.emitServerJson({
      kind: "event",
      event: {
        callId: "voice-call-r1",
        epoch: 1,
        seq: 3,
        type: "action.cleared",
        proposalId: "prop-long-1",
        reason: "confirmed",
        receipt: {
          callId: "voice-call-r1",
          epoch: 1,
          proposalId: "prop-long-1",
          target: { environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID },
          status: "started",
          deliveryId: "voice-msg-long-1",
          runId: RunId.make("run-long-1"),
        },
      },
    });
    await expect
      .element(screen.getByTestId("coordinator-call-action-status"))
      .toHaveTextContent("Started");
  } finally {
    hiddenSpy.mockRestore();
    visibilitySpy.mockRestore();
    await resetCoordinatorCallStoreForTests();
  }
});

it("ActionStrip renders full untruncated Outbox answerLabel separately so long options differing only at the end are distinguishable", async () => {
  using env = makeFakeVoiceEnv({
    projectHub: true,
    projectHubVoiceV1: true,
    voiceTranscription: true,
    canConfirm: true,
  });
  const fakeSocket = makeFakeSocket();
  const fakeAudio = makeFakeAudioAdapters();

  setCoordinatorCallTestAdapters({
    probeSpeechReadiness: async () => READY_LOCAL_SPEECH,
    voiceOpen: async () => ({
      callId: "voice-call-outbox-label",
      epoch: 1,
      grantToken: "grant-outbox-label",
      expiresAt: "2099-01-01T00:00:00.000Z",
      roster: [{ environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID }],
      capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
    }),
    getMediaUrl: async () => "ws://127.0.0.1/api/project-hub/voice/media?wsTicket=t-ob",
    createWebSocket: () => fakeSocket.socket,
    createCapture: () => fakeAudio.capture,
    createPlayout: () => fakeAudio.playout,
  });

  const longTitle =
    "Choose the rollout plan for the production database connection pooler migration across regional clusters";
  const optionEndSuffix = "promote to ap-northeast-1 primary cluster ONLY";
  const fullSelectedOptionLabel = `Roll out gradually starting with eu-west-1 canary traffic, verify error budget for 30 minutes, and ${optionEndSuffix}`;
  const truncatedSummary = `${`${longTitle}: ${fullSelectedOptionLabel}`.slice(0, 239)}…`;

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
      callId: "voice-call-outbox-label",
      epoch: 1,
      seq: 1,
      capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
      roster: [{ environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID }],
      heartbeatIntervalMs: 10_000,
      actionsSupported: true,
    });
    await expect.element(screen.getByTestId("coordinator-call-panel")).toBeInTheDocument();

    fakeSocket.emitServerJson({
      kind: "event",
      event: {
        callId: "voice-call-outbox-label",
        epoch: 1,
        seq: 2,
        type: "action.proposed",
        proposal: {
          proposalId: "prop-outbox-long-1",
          utteranceId: "u-outbox-long",
          target: { environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID },
          action: {
            kind: "outbox_answer",
            messageId: "outbox-msg-1",
            optionId: "opt-ap",
            expectedRevision: 0,
          },
          summary: truncatedSummary,
          answerLabel: fullSelectedOptionLabel,
          createdAt: "2026-12-15T00:00:00.000Z",
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
      },
    });

    // Even though summary was truncated before the end of the option label, the dedicated block renders the full option label.
    expect(truncatedSummary).not.toContain(optionEndSuffix);
    expect(fullSelectedOptionLabel.endsWith(optionEndSuffix)).toBe(true);
    await expect
      .element(screen.getByTestId("coordinator-call-action-answer-label"))
      .toHaveTextContent(fullSelectedOptionLabel);
    await expect
      .element(screen.getByTestId("coordinator-call-action-payload"))
      .toHaveTextContent(fullSelectedOptionLabel);
  } finally {
    await resetCoordinatorCallStoreForTests();
  }
});

it("legacy .43 voice servers (ready without actionsSupported) receive zero B4 visibility or action control frames", async () => {
  using env = makeFakeVoiceEnv({
    projectHub: true,
    projectHubVoiceV1: true,
    voiceTranscription: true,
    canConfirm: true,
  });
  const fakeSocket = makeFakeSocket();
  const fakeAudio = makeFakeAudioAdapters();

  let visibilityState: DocumentVisibilityState = "visible";
  const visibilitySpy = vi
    .spyOn(document, "visibilityState", "get")
    .mockImplementation(() => visibilityState);
  const hiddenSpy = vi
    .spyOn(document, "hidden", "get")
    .mockImplementation(() => visibilityState !== "visible");

  setCoordinatorCallTestAdapters({
    probeSpeechReadiness: async () => READY_LOCAL_SPEECH,
    voiceOpen: async () => ({
      callId: "voice-call-legacy-43",
      epoch: 1,
      grantToken: "grant-legacy-43",
      expiresAt: "2099-01-01T00:00:00.000Z",
      roster: [{ environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID }],
      capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
    }),
    getMediaUrl: async () => "ws://127.0.0.1/api/project-hub/voice/media?wsTicket=t-43",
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
    // Legacy .43 server omits `actionsSupported` on `ready`.
    fakeSocket.emitServerJson({
      kind: "ready",
      callId: "voice-call-legacy-43",
      epoch: 1,
      seq: 1,
      capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
      roster: [{ environmentId: ENV_ID, projectId: PROJ_ID, coordinatorThreadId: THREAD_ID }],
      heartbeatIntervalMs: 10_000,
    });
    await expect.element(screen.getByTestId("coordinator-call-panel")).toBeInTheDocument();

    // Trigger visibility & page lifecycle transitions that would emit B4 control frames on new servers.
    visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pagehide"));
    visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pageshow"));

    const sentKinds = fakeSocket.sent
      .filter((raw): raw is string => typeof raw === "string")
      .map((raw) => (JSON.parse(raw) as { readonly kind: string }).kind);
    expect(sentKinds).toContain("auth");
    expect(sentKinds).not.toContain("visibility");
    expect(sentKinds).not.toContain("action.dismiss");
    expect(sentKinds).not.toContain("action.restore");
  } finally {
    hiddenSpy.mockRestore();
    visibilitySpy.mockRestore();
    await resetCoordinatorCallStoreForTests();
  }
});

it("keeps a staged Standup proposal visible after navigating away", async () => {
  using env = makeFakeVoiceEnv({
    projectHub: true,
    projectHubVoiceV1: true,
    voiceTranscription: true,
    canConfirm: true,
    voiceAutoRun: true,
  });
  const socket = makeFakeSocket();
  const audio = makeFakeAudioAdapters();
  const members = ["Alpha", "Beta"].map((hubName) => ({
    goal: hubName + " focus",
    hubName,
    environmentLabel: "Devbox",
    hubRef: {
      environmentId: ENV_ID,
      projectId: hubName === "Beta" ? PROJ_ID : ProjectId.make(hubName),
      coordinatorThreadId: ThreadId.make(hubName),
    },
  }));
  const call = { callId: "standup", epoch: 1 };
  const session = {
    ...call,
    roster: members.map((m) => m.hubRef),
    capabilities: {
      nativeTurnDetection: false,
      nativeBargeIn: false,
      voices: "per-speaker" as const,
    },
  };
  const expiresAt = "2099-01-01T00:00:00.000Z";
  const voiceOpen = vi.fn(async () => ({ ...session, grantToken: "grant", expiresAt }));
  try {
    await startConsentedCoordinatorCall({
      target: { ...members[0]!, members },
      speech: {},
      deps: {
        voiceOpen,
        getMediaUrl: async () => "ws://localhost/ws/project-hub/voice?wsTicket=t",
        createWebSocket: () => socket.socket,
        createCapture: () => audio.capture,
        createPlayout: () => audio.playout,
      },
    });
    await using screen = await render(
      <RegistryContext.Provider value={env.registry}>
        <CoordinatorCallHost />
        <StandupRoom />
      </RegistryContext.Provider>,
      { router: "/standup" },
    );
    expect(voiceOpen).toHaveBeenCalledWith(
      ENV_ID,
      expect.objectContaining({ roster: session.roster, supportsVoiceAutoRun: true }),
    );
    const off = { name: /Beta.*Auto-run on.*Turn off/ };
    await expect.element(screen.getByRole("main").getByRole("button", off)).toBeVisible();
    socket.emitOpen();
    socket.emitServerJson({
      ...session,
      kind: "ready",
      seq: 1,
      heartbeatIntervalMs: 10000,
      actionsSupported: true,
    });
    socket.emitServerJson({
      kind: "event",
      event: {
        ...call,
        seq: 2,
        type: "action.proposed",
        proposal: {
          proposalId: "proposal",
          utteranceId: "utterance",
          target: members[1]!.hubRef,
          action: { kind: "send", text: "Run tests" },
          summary: "Run tests",
          createdAt: "2026-12-15T00:00:00.000Z",
          expiresAt,
        },
      },
    });
    const confirm = screen.getByTestId("coordinator-call-action-confirm");
    await expect.element(confirm).toBeVisible();
    await screen.router!.navigate({ to: "/all-hubs" });
    await expect
      .element(screen.getByRole("complementary", { name: "Active voice call dock" }))
      .toBeVisible();
    await expect.element(screen.getByRole("complementary").getByRole("button", off)).toBeVisible();
    await expect.element(confirm).toBeVisible();
    await expect
      .element(screen.getByTestId("coordinator-call-action-hub-badge"))
      .toHaveTextContent("Beta");
  } finally {
    await resetCoordinatorCallStoreForTests();
  }
});

it.each(["Cascade", "OpenAI Realtime"])(
  "gates Start and checks %s consent again at open",
  async (choice) => {
    await resetCoordinatorCallStoreForTests();
    using env = makeFakeVoiceEnv({
      realtime: true,
      projectHubVoiceV1: true,
      voiceTranscription: true,
    });
    const grants: (boolean | undefined)[] = [];
    setCoordinatorCallTestAdapters({
      probeSpeechReadiness: async () => READY_LOCAL_SPEECH,
      voiceOpen: async (_, input) => {
        grants.push(input.speech?.consentOpenAIRealtimeAndCascade);
        throw new Error("stop after grant");
      },
    });
    callConsent.set(ENV_ID, null);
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
      const talk = screen.getByTestId("project-hub-talk-button");
      const start = screen.getByTestId("coordinator-call-consent-start");
      await userEvent.click(talk);
      await expect.element(start).toBeDisabled();
      await userEvent.click(screen.getByRole("button", { name: choice, exact: true }));
      await expect.element(start).toBeEnabled();
      await userEvent.click(start);
      await vi.waitFor(() => expect(grants).toEqual([choice === "Cascade" ? undefined : true]));
      if (choice === "OpenAI Realtime") {
        await userEvent.click(talk);
        await expect.element(start).toBeEnabled();
        // A different tab can revoke consent before its storage event reaches this tab.
        localStorage.removeItem("t3.call.v1." + encodeURIComponent(ENV_ID));
        await userEvent.click(start);
        await vi.waitFor(() => expect(grants).toEqual([true, undefined]));
      }
    } finally {
      callConsent.set(ENV_ID, null);
      await resetCoordinatorCallStoreForTests();
    }
  },
);
