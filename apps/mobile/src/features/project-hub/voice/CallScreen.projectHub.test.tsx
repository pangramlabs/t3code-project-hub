import {
  DEFAULT_READ_ALOUD_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-call-screen");
const PROJECT_ID = ProjectId.make("proj-call-screen");
const COORD_THREAD_ID = ThreadId.make("thread-call-coord");

let mockNativeAvailable = true;
let mockCanOpenVoice = true;
let mockHasScope = true;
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
const startCallSpy = vi.fn(async (_input?: unknown) => {});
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
};

/* oxlint-disable t3code/no-mock-soup-in-tests -- React Native jsdom tests stub Flow-typed RN/Expo native modules unavailable in Node. */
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
  useEnvironmentServerConfig: () => ({ environment: { capabilities: mockCapabilities } }),
  useProject: () => ({ title: "Pangram Hub" }),
}));

vi.mock("../../../state/preferences", () => ({
  mobilePreferencesAtom: Atom.make(AsyncResult.success({ dictationEnabled: true })),
}));

vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: null }),
}));

vi.mock("../../../state/server", () => ({
  serverEnvironment: {
    projectHubLive: () => null,
    projectHubVoiceOpen: { permissionAtom: () => Atom.make(mockCanOpenVoice) },
    projectHubVoiceConfirm: { permissionAtom: () => Atom.make(true) },
  },
}));

vi.mock("../../../state/session", () => ({
  useEnvironmentScope: () => mockHasScope,
}));

vi.mock("../../../state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(),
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
  startConsentedHubCall: (input: unknown) => startCallSpy(input),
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

async function renderCallScreen() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ProjectHubVoiceCallScreen
        route={{
          params: {
            environmentId: String(ENV_ID),
            projectId: String(PROJECT_ID),
            coordinatorThreadId: String(COORD_THREAD_ID),
            projectName: "Pangram Hub",
          },
        }}
      />,
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
  return {
    container,
    unmount: () => {
      act(() => root.unmount());
    },
  };
}

describe("Mobile CallScreen & CallHost", () => {
  afterEach(() => {
    mockNativeAvailable = true;
    mockCanOpenVoice = true;
    mockHasScope = true;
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
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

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
});
