import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-call-screen");
const PROJECT_ID = ProjectId.make("proj-call-screen");
const COORD_THREAD_ID = ThreadId.make("thread-call-coord");

let realtime = false;
const stored = new Map<string, string>();
let mockAutoRun = false;
const updateConfig = vi.fn();
let mockNativeAvailable = true;
let mockCanOpenVoice = true;
let mockHasScope = true;
let mockIsFocused = true;
let mockProject: { readonly title: string } | null = { title: "Pangram Hub" };
let mockNavState: {
  readonly index: number;
  readonly routes: ReadonlyArray<{ readonly name: string; readonly params?: object }>;
} = {
  index: 1,
  routes: [
    {
      name: "ProjectHub",
      params: { environmentId: String(ENV_ID), projectId: String(PROJECT_ID) },
    },
    { name: "ProjectHubVoiceCall" },
  ],
};
let mockCapabilities: Record<string, boolean> = {
  projectHub: true,
  projectHubVoiceV1: true,
  voiceTranscription: true,
  cloudVoiceTranscription: true,
};
let mockReadiness = {
  localSttReady: true,
  localTtsInstalledModels: ["kokoro"],
  localTtsDefaultModel: "kokoro",
  cloudKeys: null as Record<string, boolean> | null,
};

const openSettingsSpy = vi.fn();
type CallStart = Parameters<typeof import("./hubCallRuntime").startConsentedHubCall>[0];
const startCallSpy = vi.fn(async (_input: CallStart) => {});
const endCallSpy = vi.fn(async (_reason?: unknown) => {});
const resumeCallSpy = vi.fn(async () => {});
const toggleMuteSpy = vi.fn();
const interruptSpy = vi.fn(async () => {});
const repeatSpy = vi.fn();
const setPreferSpeakerSpy = vi.fn(async (_prefer?: boolean) => {});
const setOnScreenSpy = vi.fn((_onScreen?: boolean) => {});

const mockNavigation = {
  canGoBack: () => true,
  goBack: vi.fn(),
  navigate: vi.fn(),
  dispatch: vi.fn(),
  getState: () => mockNavState,
};

/* oxlint-disable t3code/no-mock-soup-in-tests -- React Native jsdom tests stub Flow-typed RN/Expo native modules unavailable in Node. */
vi.mock("expo-file-system", () => ({
  Paths: { document: "test" },
  File: class {
    constructor(
      _root: string,
      readonly key: string,
    ) {}
    textSync() {
      return stored.get(this.key) ?? "";
    }
    writeSync(value: string) {
      stored.set(this.key, value);
    }
  },
}));
vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
  Linking: { openSettings: vi.fn() },
  Platform: { OS: "ios" },
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
  ScrollView: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
    testID,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
    testID?: string;
  }) => (
    <button type="button" data-testid={testID} aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock("react-native-screens", () => ({
  FullWindowOverlay: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

vi.mock("@react-navigation/native", () => ({
  StackActions: {
    replace: (name: string, params?: object) => ({ type: "REPLACE", payload: { name, params } }),
  },
  useIsFocused: () => mockIsFocused,
  useNavigation: () => mockNavigation,
}));

vi.mock("../../../../modules/t3-hub-voice", () => ({
  isHubVoiceAvailable: () => mockNativeAvailable,
}));

vi.mock("../../../components/ui/AppBar", () => ({
  AppBar: ({ title, subtitle }: { title: string; subtitle?: string }) => (
    <header data-testid="call-app-bar">
      <span>{title}</span>
      <span>{subtitle}</span>
    </header>
  ),
}));
vi.mock("../../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <span data-testid={testID}>{children}</span>
  ),
}));
vi.mock("../../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../../components/ui/useBarInset", () => ({ useBarOverlap: () => 0 }));
vi.mock("../../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ fabClearance: 0 }),
}));

vi.mock("../../../lib/rootNavigation", () => ({
  rootNavigationRef: { navigate: vi.fn() },
  whenRootNavigationReady: (fn: () => void) => fn(),
}));

vi.mock("../../../state/environments", () => ({
  useEnvironments: () => ({
    isReady: true,
    environments: [{ environmentId: ENV_ID, label: "Devbox" }],
  }),
}));

vi.mock("../../../state/entities", () => ({
  useEnvironmentServerConfig: () => ({
    settings: { voiceCallEngine: realtime ? "openai-realtime" : "cascade" },
    environment: { capabilities: mockCapabilities },
  }),
  useProject: () => mockProject,
}));

vi.mock("../../../state/preferences", () => ({
  mobilePreferencesAtom: Atom.make(AsyncResult.success({ dictationEnabled: true })),
}));

vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: { status: "supported", snapshot: { config: { voiceAutoRun: mockAutoRun } } },
  }),
}));

vi.mock("../../../state/server", () => ({
  serverEnvironment: {
    projectHubLive: () => null,
    projectHubUpdateConfig: { permissionAtom: () => Atom.make(true) },
    projectHubVoiceOpen: { permissionAtom: () => Atom.make(mockCanOpenVoice) },
    projectHubVoiceConfirm: { permissionAtom: () => Atom.make(true) },
  },
}));

vi.mock("../../../state/session", () => ({
  useEnvironmentScope: () => mockHasScope,
}));

vi.mock("../../../state/use-atom-command", () => ({
  useAtomCommand: () => updateConfig,
}));

vi.mock("../../layout/workspace/useAndroidWorkspaceNavigation", () => ({
  useAndroidWorkspaceBack: () => {},
  useWorkspaceBackNavigation: () => vi.fn(),
}));

vi.mock("../../read-aloud/useReadAloudSettings", () => ({
  useReadAloudSettings: () => DEFAULT_READ_ALOUD_SETTINGS,
}));

vi.mock("../../settings/settings-navigation", () => ({
  openSettings: (...args: unknown[]) => openSettingsSpy(...args),
}));

vi.mock("../../voice-input/voiceDestination", () => ({
  voiceGrantAtom: Atom.make(null),
}));

import { INITIAL_PROJECT_HUB_CALL_STATE } from "@t3tools/client-runtime/project-hub-call";
import { INITIAL_PROJECT_HUB_CALL_ACTION_STATE } from "@t3tools/client-runtime/project-hub-call-actions";
import type { HubCallSnapshot } from "./hubCallStore";

let mockSnapshot: HubCallSnapshot = {
  target: null,
  call: INITIAL_PROJECT_HUB_CALL_STATE,
  action: INITIAL_PROJECT_HUB_CALL_ACTION_STATE,
  captions: [],
  routeInfo: null,
  preferSpeaker: true,
  error: null,
  hasRepeatableClause: false,
  socketDisconnected: false,
  onCallScreen: false,
};

vi.mock("./hubCallStore", async () => ({
  EMPTY_HUB_CALL_SPEECH_READINESS: {
    localSttReady: false,
    localTtsInstalledModels: [],
    localTtsDefaultModel: "",
    cloudKeys: null,
  },
  subscribeHubCall: () => () => {},
  getHubCallSnapshot: () => mockSnapshot,
  isHubCallActive: (state: HubCallSnapshot["call"]) =>
    state.lifecycle.kind === "connecting" ||
    state.lifecycle.kind === "live" ||
    state.lifecycle.kind === "suspended",
  probeMobileEnvironmentSpeechReadiness: async () => mockReadiness,
  startConsentedHubCall: (input: CallStart) => startCallSpy(input),
  endHubCall: (reason?: unknown) => endCallSpy(reason),
  resumeHubCall: () => resumeCallSpy(),
  toggleHubCallMute: () => toggleMuteSpy(),
  interruptHubCallSpeaking: () => interruptSpy(),
  repeatHubCallLastClause: () => repeatSpy(),
  setHubCallPreferSpeaker: (prefer: boolean) => setPreferSpeakerSpy(prefer),
  setHubCallOnScreen: (onScreen: boolean) => setOnScreenSpy(onScreen),
  clearHubCallError: vi.fn(),
  confirmHubCallAction: vi.fn(),
  dismissHubCallAction: vi.fn(),
  undoDismissHubCallAction: vi.fn(),
}));
/* oxlint-enable t3code/no-mock-soup-in-tests */

import { HubVoiceCallHost } from "./CallHost";
import { ProjectHubVoiceCallScreen } from "./CallScreen";

async function renderCallScreen(routeParams?: Record<string, unknown>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const renderNode = () => (
    <ProjectHubVoiceCallScreen
      route={{
        params: {
          environmentId: String(ENV_ID),
          projectId: String(PROJECT_ID),
          coordinatorThreadId: String(COORD_THREAD_ID),
          ...routeParams,
        },
      }}
    />
  );
  await act(async () => {
    root.render(renderNode());
  });
  await act(async () => {
    await Promise.resolve();
  });
  return {
    container,
    rerender: async () => {
      await act(async () => {
        root.render(renderNode());
      });
    },
    unmount: () => {
      act(() => root.unmount());
    },
  };
}

describe("Mobile CallScreen & CallHost", () => {
  afterEach(() => {
    stored.clear();
    realtime = false;
    mockNativeAvailable = true;
    mockCanOpenVoice = true;
    mockHasScope = true;
    mockIsFocused = true;
    mockProject = { title: "Pangram Hub" };
    mockNavState = {
      index: 1,
      routes: [
        {
          name: "ProjectHub",
          params: { environmentId: String(ENV_ID), projectId: String(PROJECT_ID) },
        },
        { name: "ProjectHubVoiceCall" },
      ],
    };
    mockCapabilities = {
      projectHub: true,
      projectHubVoiceV1: true,
      voiceTranscription: true,
      cloudVoiceTranscription: true,
    };
    mockReadiness = {
      localSttReady: true,
      localTtsInstalledModels: ["kokoro"],
      localTtsDefaultModel: "kokoro",
      cloudKeys: null,
    };
    mockSnapshot = {
      target: null,
      call: INITIAL_PROJECT_HUB_CALL_STATE,
      action: INITIAL_PROJECT_HUB_CALL_ACTION_STATE,
      captions: [],
      routeInfo: null,
      preferSpeaker: true,
      error: null,
      hasRepeatableClause: false,
      socketDisconnected: false,
      onCallScreen: false,
    };
    mockAutoRun = false;
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("can turn off auto-run before opening the microphone", async () => {
    mockAutoRun = true;
    const view = await renderCallScreen();
    try {
      const control = Array.from(view.container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Auto-run on"),
      );
      expect(control).toBeDefined();
      act(() => control!.click());
      expect(updateConfig).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, voiceAutoRun: false },
      });
      expect(startCallSpy).not.toHaveBeenCalled();
    } finally {
      view.unmount();
    }
  });

  it.each(["OpenAI Realtime", "Cascade"])(
    "remembers the %s choice before opening the microphone",
    async (choice) => {
      realtime = true;
      mockReadiness.cloudKeys = { openai: true };
      const view = await renderCallScreen();
      try {
        const button = (label: string) =>
          Array.from(view.container.querySelectorAll("button")).find(
            (b) => b.textContent === label,
          )!;
        expect(button("Start call").disabled).toBe(true);
        act(() => button(choice).click());
        expect(startCallSpy).not.toHaveBeenCalled();
        act(() => button("Start call").click());
        const start = startCallSpy.mock.calls[0]![0];
        const open = () =>
          start.deps.voiceOpen(ENV_ID, {
            deviceId: "test",
            roster: [start.target.hubRef],
            speech: { ...start.speech, ...start.deps.consentGrant?.(ENV_ID) },
          });
        updateConfig.mockResolvedValue({ _tag: "Success", value: {} });
        await open();
        const speech = expect.objectContaining({ consentOpenAIRealtimeAndCascade: true });
        expect(updateConfig).toHaveBeenCalledWith(
          expect.objectContaining({
            input: expect.objectContaining({
              speech:
                choice === "Cascade"
                  ? expect.not.objectContaining({
                      consentOpenAIRealtimeAndCascade: expect.anything(),
                    })
                  : speech,
            }),
          }),
        );
        stored.clear();
        await open();
        expect(updateConfig.mock.lastCall?.[0].input.speech).not.toHaveProperty(
          "consentOpenAIRealtimeAndCascade",
        );
      } finally {
        view.unmount();
      }
    },
  );
  it("never auto-starts the mic on mount and requires an explicit Start call tap after disclosure", async () => {
    const view = await renderCallScreen();
    try {
      expect(startCallSpy).not.toHaveBeenCalled();
      expect(
        view.container.querySelector('[data-testid="mobile-call-mic-destination"]')?.textContent,
      ).toContain("Local speech on Devbox");
      expect(
        view.container.querySelector('[data-testid="mobile-call-tts-destination"]')?.textContent,
      ).toContain("Local speech on Devbox");

      const startBtn = Array.from(view.container.querySelectorAll("button")).find(
        (b) => b.textContent === "Start call",
      );
      expect(startBtn?.disabled).toBe(false);
      act(() => startBtn!.click());
      expect(startCallSpy).toHaveBeenCalledOnce();
    } finally {
      view.unmount();
    }
  });

  it("shows setup guidance and opens Mobile Voice Settings when Hub speech is unconfigured", async () => {
    mockReadiness = {
      localSttReady: false,
      localTtsInstalledModels: [],
      localTtsDefaultModel: "",
      cloudKeys: null,
    };
    const view = await renderCallScreen();
    try {
      expect(
        view.container.querySelector('[data-testid="mobile-call-setup-guidance"]'),
      ).not.toBeNull();
      const settingsBtn = Array.from(view.container.querySelectorAll("button")).find(
        (b) => b.textContent === "Open Voice Settings",
      );
      expect(settingsBtn).not.toBeNull();
      act(() => settingsBtn!.click());
      expect(openSettingsSpy).toHaveBeenCalledWith(mockNavigation, "SettingsVoice");
    } finally {
      view.unmount();
    }
  });

  it("shows rebuild notice and disables Start call when native voice module is unavailable", async () => {
    mockNativeAvailable = false;
    const view = await renderCallScreen();
    try {
      expect(
        view.container.querySelector('[data-testid="mobile-call-native-unavailable"]'),
      ).not.toBeNull();
      const startBtn = Array.from(view.container.querySelectorAll("button")).find(
        (b) => b.textContent === "Start call",
      );
      expect(startBtn?.disabled).toBe(true);
    } finally {
      view.unmount();
    }
  });

  it("renders live call controls, route badge, captions, and Stop speaking when playing", async () => {
    mockSnapshot = {
      ...mockSnapshot,
      target: {
        hubRef: {
          environmentId: ENV_ID,
          projectId: PROJECT_ID,
          coordinatorThreadId: COORD_THREAD_ID,
        },
        hubName: "Pangram Hub",
        environmentLabel: "Devbox",
      },
      call: {
        ...INITIAL_PROJECT_HUB_CALL_STATE,
        localMuted: false,
        capture: { kind: "listening" },
        playback: {
          kind: "playing",
          turnId: "turn-1",
          generation: 1,
          speaker: {
            environmentId: ENV_ID,
            projectId: PROJECT_ID,
            coordinatorThreadId: COORD_THREAD_ID,
          },
        },
        lifecycle: {
          kind: "live",
          callId: "call-1",
          epoch: 1,
          roster: [
            {
              environmentId: ENV_ID,
              projectId: PROJECT_ID,
              coordinatorThreadId: COORD_THREAD_ID,
            },
          ],
          capabilities: {
            nativeTurnDetection: true,
            nativeBargeIn: true,
            voices: "per-speaker",
          },
        },
      },
      routeInfo: {
        inputName: "Built-in Mic",
        outputName: "Speaker",
        kind: "speaker",
        isPrivateRoute: false,
        voiceProcessingActive: true,
      },
      captions: [
        {
          id: "c1",
          speaker: "hub",
          speakerLabel: "Pangram Hub",
          text: "All checks green.",
          final: true,
        },
      ],
      hasRepeatableClause: true,
    };

    const view = await renderCallScreen();
    try {
      expect(
        view.container.querySelector('[data-testid="mobile-call-status-pill"]')?.textContent,
      ).toBe("Speaking");
      expect(
        view.container.querySelector('[data-testid="mobile-call-captions"]')?.textContent,
      ).toContain("All checks green.");

      const stopBtn = Array.from(view.container.querySelectorAll("button")).find(
        (b) => b.textContent === "Stop speaking",
      );
      act(() => stopBtn!.click());
      expect(interruptSpy).toHaveBeenCalledOnce();

      const repeatBtn = Array.from(view.container.querySelectorAll("button")).find(
        (b) => b.textContent === "Repeat",
      );
      expect(repeatBtn?.disabled).toBe(false);
      act(() => repeatBtn!.click());
      expect(repeatSpy).toHaveBeenCalledOnce();
    } finally {
      view.unmount();
    }
  });

  it("renders CallHost return pill only when a call is active and user is off CallScreen", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mockSnapshot = {
      ...mockSnapshot,
      onCallScreen: false,
      target: {
        hubRef: {
          environmentId: ENV_ID,
          projectId: PROJECT_ID,
          coordinatorThreadId: COORD_THREAD_ID,
        },
        hubName: "Pangram Hub",
        environmentLabel: "Devbox",
      },
      call: {
        ...INITIAL_PROJECT_HUB_CALL_STATE,
        localMuted: false,
        lifecycle: {
          kind: "live",
          callId: "call-1",
          epoch: 1,
          roster: [
            {
              environmentId: ENV_ID,
              projectId: PROJECT_ID,
              coordinatorThreadId: COORD_THREAD_ID,
            },
          ],
          capabilities: {
            nativeTurnDetection: true,
            nativeBargeIn: true,
            voices: "per-speaker",
          },
        },
      },
    };

    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() => {
        root.render(<HubVoiceCallHost />);
      });
      expect(container.querySelector('[data-testid="mobile-call-return-pill"]')).not.toBeNull();

      const muteBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="mobile-call-return-pill-mute"]',
      );
      act(() => muteBtn!.click());
      expect(toggleMuteSpy).toHaveBeenCalledOnce();

      const endBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="mobile-call-return-pill-end"]',
      );
      act(() => endBtn!.click());
      expect(endCallSpy).toHaveBeenCalledWith("user_ended");

      // Hidden while on CallScreen.
      mockSnapshot = { ...mockSnapshot, onCallScreen: true };
      act(() => {
        root.render(<HubVoiceCallHost />);
      });
      expect(container.querySelector('[data-testid="mobile-call-return-pill"]')).toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  // P1-4: Ignore spoofed `projectName` route param in pre-call consent and ActionStrip; always use trusted project store.
  it("ignores spoofed projectName query param and falls back safely when project metadata is unloaded", async () => {
    // 1. Loaded project store overrides any spoofed deep-link param.
    const view1 = await renderCallScreen({ projectName: "Spoofed Hub B" });
    try {
      expect(view1.container.textContent).toContain("Pangram Hub");
      expect(view1.container.textContent).not.toContain("Spoofed Hub B");
      const startBtn = Array.from(view1.container.querySelectorAll("button")).find(
        (b) => b.textContent === "Start call",
      );
      act(() => startBtn!.click());
      expect(startCallSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          target: expect.objectContaining({ hubName: "Pangram Hub" }),
        }),
      );
    } finally {
      view1.unmount();
    }

    // 2. Unloaded project store still ignores spoofed param and shows safe fallback label.
    mockProject = null;
    const view2 = await renderCallScreen({ projectName: "Spoofed Hub B" });
    try {
      expect(view2.container.textContent).not.toContain("Spoofed Hub B");
      expect(view2.container.querySelector('[data-testid="call-app-bar"]')?.textContent).toContain(
        "proj-call-screen",
      );
    } finally {
      view2.unmount();
    }
  });

  // P2-5: Open in Hub navigates explicitly to ProjectHub when previous route is an unrelated thread.
  it("navigates explicitly to ProjectHub from ActionStrip when previous route is an unrelated Thread", async () => {
    mockNavState = {
      index: 1,
      routes: [
        { name: "Thread", params: { environmentId: String(ENV_ID), threadId: "other-thread" } },
        { name: "ProjectHubVoiceCall" },
      ],
    };
    mockSnapshot = {
      ...mockSnapshot,
      target: {
        hubRef: {
          environmentId: ENV_ID,
          projectId: PROJECT_ID,
          coordinatorThreadId: COORD_THREAD_ID,
        },
        hubName: "Pangram Hub",
        environmentLabel: "Devbox",
      },
      call: {
        ...INITIAL_PROJECT_HUB_CALL_STATE,
        localMuted: false,
        lifecycle: {
          kind: "live",
          callId: "call-1",
          epoch: 1,
          roster: [
            {
              environmentId: ENV_ID,
              projectId: PROJECT_ID,
              coordinatorThreadId: COORD_THREAD_ID,
            },
          ],
          capabilities: {
            nativeTurnDetection: true,
            nativeBargeIn: true,
            voices: "per-speaker",
          },
        },
      },
      action: {
        kind: "staged",
        callId: "call-1",
        epoch: 1,
        locked: false,
        proposal: {
          proposalId: "prop-open-hub",
          utteranceId: "utt-1",
          target: {
            environmentId: ENV_ID,
            projectId: PROJECT_ID,
            coordinatorThreadId: COORD_THREAD_ID,
          },
          action: { kind: "send", text: "Deploy build" },
          summary: "Send instruction",
          createdAt: "2026-12-15T00:00:00.000Z",
          expiresAt: "2026-12-16T00:00:00.000Z",
          locked: false,
        },
      },
    };

    const view = await renderCallScreen({ projectName: "Spoofed Hub B" });
    try {
      // ActionStrip also displays trusted Hub name, never spoofed route param.
      expect(
        view.container.querySelector('[data-testid="mobile-call-action-hub-badge"]')?.textContent,
      ).toBe("Pangram Hub");

      const reviewBtn = Array.from(view.container.querySelectorAll("button")).find(
        (b) => b.getAttribute("aria-label") === "Review in Hub",
      );
      expect(reviewBtn).not.toBeNull();
      act(() => reviewBtn!.click());

      expect(mockNavigation.goBack).not.toHaveBeenCalled();
      expect(mockNavigation.navigate).toHaveBeenCalledWith("ProjectHub", {
        environmentId: String(ENV_ID),
        projectId: String(PROJECT_ID),
      });
    } finally {
      view.unmount();
    }
  });

  // P2-6: Pushing another screen over CallScreen blurs focus and immediately restores CallHost return pill.
  it("tracks focus via useIsFocused so pushing another screen over CallScreen restores the return pill", async () => {
    mockIsFocused = true;
    const view = await renderCallScreen();
    try {
      expect(setOnScreenSpy).toHaveBeenLastCalledWith(true);

      // Another screen (e.g., Voice Settings) is pushed on top -> CallScreen loses focus while staying mounted.
      mockIsFocused = false;
      await view.rerender();
      expect(setOnScreenSpy).toHaveBeenLastCalledWith(false);

      // Returning to CallScreen hides the return pill again.
      mockIsFocused = true;
      await view.rerender();
      expect(setOnScreenSpy).toHaveBeenLastCalledWith(true);
    } finally {
      view.unmount();
    }
    expect(setOnScreenSpy).toHaveBeenLastCalledWith(false);
  });
});
