import {
  supportsProjectHubVoice,
  voiceCallCopy,
  callEngineDetail,
  realtimeConsentCapability,
} from "@t3tools/client-runtime/project-hub-call";
import { callConsent, useCallConsent } from "../../../callConsent";
import { useAtomValue } from "@effect/atom-react";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import {
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CLOUD_SPEECH_LABELS,
  EnvironmentId,
  ProjectId,
  READ_ALOUD_LABELS,
  ThreadId,
  type ProjectHubVoiceSpeechConfig,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Linking, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { isHubVoiceAvailable, type HubVoiceRouteInfo } from "../../../../modules/t3-hub-voice";
import { AppBar } from "../../../components/ui/AppBar";
import { SymbolView, type AppSymbolName } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { useBarOverlap } from "../../../components/ui/useBarInset";
import { useEnvironments } from "../../../state/environments";
import { useEnvironmentServerConfig, useProject } from "../../../state/entities";
import { mobilePreferencesAtom } from "../../../state/preferences";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import {
  useAndroidWorkspaceBack,
  useWorkspaceBackNavigation,
} from "../../layout/workspace/useAndroidWorkspaceNavigation";
import { useReadAloudSettings } from "../../read-aloud/useReadAloudSettings";
import { openSettings } from "../../settings/settings-navigation";
import { voiceGrantAtom } from "../../voice-input/voiceDestination";
import { ActionStrip } from "./ActionStrip";
import {
  clearHubCallError,
  confirmHubCallAction,
  dismissHubCallAction,
  EMPTY_HUB_CALL_SPEECH_READINESS,
  endHubCall,
  getHubCallSnapshot,
  interruptHubCallSpeaking,
  isHubCallActive,
  probeMobileEnvironmentSpeechReadiness,
  repeatHubCallLastClause,
  resumeHubCall,
  setHubCallOnScreen,
  setHubCallPreferSpeaker,
  startConsentedHubCall,
  subscribeHubCall,
  toggleHubCallMute,
  undoDismissHubCallAction,
  type HubCallError,
  type HubCallSpeechReadiness,
  type HubCallTarget,
} from "./hubCallStore";

export type ProjectHubVoiceCallRouteProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly projectId: string;
  readonly coordinatorThreadId?: string;
}>;

interface ResolvedMobileSpeechDestinations {
  readonly loading: boolean;
  readonly ready: boolean;
  readonly realtime?: boolean;
  readonly speech: ProjectHubVoiceSpeechConfig | null;
  readonly micDestination: string;
  readonly ttsDestination: string;
  readonly setupMessage: string | null;
  readonly missing: "none" | "stt" | "tts" | "both";
}

function useMobileEnvironmentSpeechReadiness(
  environmentId: EnvironmentId | null,
  localSupported: boolean,
  cloudSupported: boolean,
): { readonly loading: boolean; readonly readiness: HubCallSpeechReadiness } {
  const [state, setState] = useState<{
    readonly environmentId: EnvironmentId;
    readonly readiness: HubCallSpeechReadiness;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Probe target environment speech model and cloud API key readiness while the pre-call disclosure screen is open.
  useEffect(() => {
    if (environmentId === null) return;
    let cancelled = false;
    void probeMobileEnvironmentSpeechReadiness(environmentId, localSupported, cloudSupported)
      .then((readiness) => {
        if (!cancelled) setState({ environmentId, readiness });
      })
      .catch(() => {
        if (!cancelled) setState({ environmentId, readiness: EMPTY_HUB_CALL_SPEECH_READINESS });
      });
    return () => {
      cancelled = true;
    };
  }, [environmentId, localSupported, cloudSupported]);

  if (environmentId === null) {
    return { loading: false, readiness: EMPTY_HUB_CALL_SPEECH_READINESS };
  }
  if (state === null || state.environmentId !== environmentId) {
    return { loading: true, readiness: EMPTY_HUB_CALL_SPEECH_READINESS };
  }
  return { loading: false, readiness: state.readiness };
}

function useResolvedMobileCallDestinations(
  target: HubCallTarget | null,
  shouldProbe: boolean,
): ResolvedMobileSpeechDestinations {
  const gt = useGT();
  const serverConfig = useEnvironmentServerConfig(target?.hubRef.environmentId ?? null);
  const voiceGrant = useAtomValue(voiceGrantAtom);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const dictationOff =
    AsyncResult.isSuccess(preferencesResult) && preferencesResult.value.dictationEnabled === false;
  const readAloud = useReadAloudSettings();
  const caps = serverConfig?.environment.capabilities;
  const localSupported = caps?.voiceTranscription === true;
  const cloudSupported = caps?.cloudVoiceTranscription === true;

  const { loading, readiness } = useMobileEnvironmentSpeechReadiness(
    shouldProbe ? (target?.hubRef.environmentId ?? null) : null,
    localSupported,
    cloudSupported,
  );

  if (target === null) {
    return {
      loading: false,
      ready: false,
      speech: null,
      micDestination: "",
      ttsDestination: "",
      setupMessage: null,
      missing: "none",
    };
  }

  if (loading) {
    return {
      loading: true,
      ready: false,
      speech: null,
      micDestination: gt`Checking…`,
      ttsDestination: gt`Checking…`,
      setupMessage: null,
      missing: "none",
    };
  }

  const envId = target.hubRef.environmentId;
  const envLabel = target.environmentLabel;

  const grantTargetsThisEnv = voiceGrant !== null && voiceGrant.destination.environmentId === envId;
  let stt: ProjectHubVoiceSpeechConfig["stt"] | undefined;
  let micDestination = "";

  if (dictationOff) {
    micDestination = gt`Off in Voice Settings`;
  } else if (grantTargetsThisEnv && voiceGrant.destination.kind === "cloud") {
    const provider = voiceGrant.destination.provider;
    if (cloudSupported && readiness.cloudKeys?.[provider] === true) {
      stt =
        provider === "openrouter"
          ? { kind: "cloud", provider: "openrouter", model: voiceGrant.destination.model }
          : { kind: "cloud", provider };
      micDestination = gt`${{ provider: CLOUD_SPEECH_LABELS[provider] }} via ${{ environment: envLabel }}`;
    }
  } else if (localSupported && readiness.localSttReady) {
    stt = { kind: "local" };
    micDestination = gt`Local speech on ${{ environment: envLabel }}`;
  }

  let tts: ProjectHubVoiceSpeechConfig["tts"] | undefined;
  let ttsDestination = "";
  const readAloudEnvMatches = readAloud.environmentId === envId;

  if (
    readAloud.provider === "xai" ||
    readAloud.provider === "openrouter" ||
    readAloud.provider === "elevenlabs"
  ) {
    const hasModel = readAloud.provider !== "openrouter" || readAloud.model.trim().length > 0;
    if (
      readAloudEnvMatches &&
      cloudSupported &&
      readiness.cloudKeys?.[readAloud.provider] === true &&
      hasModel
    ) {
      tts = {
        kind: "cloud",
        provider: readAloud.provider,
        ...(readAloud.model ? { model: readAloud.model } : {}),
        ...(readAloud.voice ? { voice: readAloud.voice } : {}),
        speed: readAloud.speed,
        language: readAloud.language,
      };
      ttsDestination = gt`${{ provider: READ_ALOUD_LABELS[readAloud.provider] }} via ${{ environment: envLabel }}`;
    }
  } else if (readAloud.provider === "local") {
    const wantedModel = readAloud.model || readiness.localTtsDefaultModel;
    if (
      (readAloud.environmentId === null || readAloudEnvMatches) &&
      localSupported &&
      wantedModel.length > 0 &&
      readiness.localTtsInstalledModels.includes(wantedModel)
    ) {
      tts = {
        kind: "local",
        model: wantedModel,
        ...(readAloud.voice ? { voice: readAloud.voice } : {}),
        speed: readAloud.speed,
        language: readAloud.language,
      };
      ttsDestination = gt`Local speech on ${{ environment: envLabel }}`;
    }
  } else if (localSupported && readiness.localTtsInstalledModels.length > 0) {
    const installedModel = readiness.localTtsInstalledModels.includes(
      readiness.localTtsDefaultModel,
    )
      ? readiness.localTtsDefaultModel
      : readiness.localTtsInstalledModels[0]!;
    tts = {
      kind: "local",
      model: installedModel,
      speed: readAloud.speed,
      language: readAloud.language,
    };
    ttsDestination = gt`Local speech on ${{ environment: envLabel }}`;
  }

  if (!stt || !tts) {
    const missing = !stt && !tts ? "both" : !stt ? "stt" : "tts";
    const setupMessage =
      missing === "tts"
        ? gt`Spoken replies aren’t configured on ${{ environment: envLabel }}. Download a local Read Aloud voice (such as Kokoro or Piper) or add a cloud voice key for ${{ environment: envLabel }} in Settings → Voice.`
        : missing === "stt"
          ? dictationOff
            ? gt`Voice transcription is turned off in Settings → Voice. Enable dictation and choose a speech destination for ${{ environment: envLabel }} to start a call.`
            : gt`Microphone speech recognition isn’t configured on ${{ environment: envLabel }}. Download a local speech model or configure cloud speech for ${{ environment: envLabel }} in Settings → Voice.`
          : dictationOff
            ? gt`Voice transcription is turned off and spoken replies aren’t configured on ${{ environment: envLabel }}. Enable speech transcription and configure a local Read Aloud voice or cloud voice key for ${{ environment: envLabel }} in Settings → Voice.`
            : gt`Speech recognition and spoken replies aren’t configured on ${{ environment: envLabel }}. Download local models or configure cloud speech for ${{ environment: envLabel }} in Settings → Voice.`;

    return {
      loading: false,
      ready: false,
      speech: null,
      micDestination: micDestination || gt`Not configured`,
      ttsDestination: ttsDestination || gt`Not configured`,
      setupMessage,
      missing,
    };
  }

  return {
    loading: false,
    ready: true,
    speech: { stt, tts },
    realtime:
      serverConfig?.settings?.voiceCallEngine === "openai-realtime" &&
      readiness.cloudKeys?.openai !== false,
    micDestination,
    ttsDestination,
    setupMessage: null,
    missing: "none",
  };
}

function formatMobileCallErrorMessage(error: HubCallError, gt: ReturnType<typeof useGT>): string {
  switch (error.code) {
    case "mic_permission_denied":
      return gt`Microphone permission was denied. Allow microphone access to start a voice call.`;
    case "mic_permission_denied_permanent":
      return gt`Microphone permission is blocked in system settings. Enable microphone access to start a voice call.`;
    case "native_voice_unavailable":
      return gt`Native duplex voice is not available in this mobile build. Rebuild the app to enable voice calls.`;
    case "background_start_forbidden":
      return gt`Voice calls can only start or resume while the app is open in the foreground.`;
    case "mic_unavailable":
      return gt`Could not open the microphone for this voice call.`;
    case "repeat_requested":
      return gt`Audio upload fell behind. Please repeat what you just said.`;
    case "repeat_requested_decode":
      return gt`Couldn’t catch that. Please repeat what you just said.`;
    case "suspended_expired":
      return gt`The paused voice call expired. Start a new call to continue.`;
    case "voice_open_failed":
      return error.message || gt`Could not open Coordinator voice call.`;
    case "environment_not_ready":
      return gt`Environment connection is not ready.`;
    case "media_url_failed":
      return error.message || gt`Could not authenticate the voice media stream.`;
    case "network":
      return error.message || gt`Voice media connection interrupted.`;
    default:
      return error.message || gt`Could not open the voice call.`;
  }
}

function formatRouteBadge(
  routeInfo: HubVoiceRouteInfo | null,
  preferSpeaker: boolean,
  gt: ReturnType<typeof useGT>,
): { readonly icon: AppSymbolName; readonly label: string; readonly canToggleSpeaker: boolean } {
  if (routeInfo === null) {
    return {
      icon: preferSpeaker ? "speaker.wave.2" : "iphone",
      label: preferSpeaker ? gt`Speaker` : gt`Earpiece`,
      canToggleSpeaker: true,
    };
  }
  switch (routeInfo.kind) {
    case "bluetoothHfp":
    case "bluetoothBle":
      return {
        icon: "headphones",
        label: routeInfo.outputName || gt`Bluetooth`,
        canToggleSpeaker: false,
      };
    case "wiredHeadset":
      return {
        icon: "headphones",
        label: routeInfo.outputName || gt`Wired headset`,
        canToggleSpeaker: false,
      };
    case "earpiece":
      return {
        icon: "iphone",
        label: gt`Earpiece`,
        canToggleSpeaker: true,
      };
    case "speaker":
      return {
        icon: "speaker.wave.2",
        label: gt`Speaker`,
        canToggleSpeaker: true,
      };
    default:
      return {
        icon: preferSpeaker ? "speaker.wave.2" : "iphone",
        label: routeInfo.outputName || (preferSpeaker ? gt`Speaker` : gt`Earpiece`),
        canToggleSpeaker: true,
      };
  }
}

export function ProjectHubVoiceCallScreen(props: ProjectHubVoiceCallRouteProps) {
  const gt = useGT();
  const navigation = useNavigation();
  const goBack = useWorkspaceBackNavigation();
  useAndroidWorkspaceBack();
  const barOverlap = useBarOverlap();
  const insets = useSafeAreaInsets();

  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const projectId = ProjectId.make(props.route.params.projectId);
  const project = useProject({ environmentId, projectId });
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const serverConfig = useEnvironmentServerConfig(environmentId);

  const live = useEnvironmentQuery(
    serverEnvironment.projectHubLive({ environmentId, input: { projectId } }),
  );
  const canUpdate = useAtomValue(
    serverEnvironment.projectHubUpdateConfig.permissionAtom(environmentId),
  );
  const update = useAtomCommand(serverEnvironment.projectHubUpdateConfig);
  const config = live.data?.status === "supported" ? live.data.snapshot.config : null;
  const legacyCall = config != null && config.voiceAutoRun === undefined;
  const autoRunControl = config?.voiceAutoRun ? (
    <Pressable
      accessibilityRole="button"
      disabled={!canUpdate}
      onPress={() => void update({ environmentId, input: { projectId, voiceAutoRun: false } })}
      className="self-center rounded-lg bg-warning px-3 py-2"
    >
      <Text textRole="caption" className="text-warning-foreground">
        <T>Auto-run on</T> · <T>Turn off</T>
      </Text>
    </Pressable>
  ) : null;
  const resolvedCoordinatorThreadId =
    props.route.params.coordinatorThreadId !== undefined
      ? ThreadId.make(props.route.params.coordinatorThreadId)
      : live.data?.status === "supported"
        ? (live.data.snapshot.config?.coordinatorThreadId ?? null)
        : null;

  const rawProjectId = String(projectId).trim();
  const fallbackHubName =
    rawProjectId.length > 16 ? `${rawProjectId.slice(0, 16)}…` : rawProjectId || gt`Project Hub`;
  // Never trust route query params for consent or ActionStrip identity; always resolve from local project state.
  const projectName = project?.title?.trim() || fallbackHubName;
  const environmentLabel = environment?.label ?? String(environmentId);

  const canOpenVoice = useAtomValue(
    serverEnvironment.projectHubVoiceOpen.permissionAtom(environmentId),
  );
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const voiceSupported = supportsProjectHubVoice(serverConfig?.environment.capabilities);
  const nativeVoiceAvailable = isHubVoiceAvailable();

  const voiceOpen = useAtomCommand(serverEnvironment.projectHubVoiceOpen, {
    reportFailure: false,
  });
  const voiceConfirm = useAtomCommand(serverEnvironment.projectHubVoiceConfirm, {
    reportFailure: false,
  });

  const snapshot = useSyncExternalStore(subscribeHubCall, getHubCallSnapshot, getHubCallSnapshot);

  const isFocused = useIsFocused();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Inform persistent CallHost when CallScreen is focused so pushing another screen over it immediately restores the return pill.
  useEffect(() => {
    setHubCallOnScreen(isFocused);
    return () => {
      setHubCallOnScreen(false);
    };
  }, [isFocused]);

  const isActive = isHubCallActive(snapshot.call);
  const isThisHubActive =
    isActive &&
    snapshot.target?.hubRef.environmentId === environmentId &&
    snapshot.target.hubRef.projectId === projectId;
  const isAnotherHubActive = isActive && !isThisHubActive;

  const target: HubCallTarget | null =
    resolvedCoordinatorThreadId !== null
      ? {
          hubRef: {
            environmentId,
            projectId,
            coordinatorThreadId: resolvedCoordinatorThreadId,
          },
          hubName: projectName,
          environmentLabel,
        }
      : null;

  const destinations = useResolvedMobileCallDestinations(
    target,
    !isThisHubActive && !isAnotherHubActive,
  );

  const resolve = useMessages();
  const consentId = destinations.realtime ? environmentId : null;
  const decision = useCallConsent(consentId);
  const [failedConsent, setFailedConsent] = useState<string | null>(null);
  const storageError = consentId !== null && failedConsent === consentId && decision === null;
  const chooseRealtime = (allow: boolean) => {
    if (consentId) setFailedConsent(callConsent.set(consentId, allow) ? null : consentId);
  };
  const needsChoice = consentId !== null && decision === null && !storageError;
  const canStartCall =
    target !== null &&
    nativeVoiceAvailable &&
    voiceSupported &&
    canOpenVoice &&
    canOperate &&
    canRead &&
    destinations.ready &&
    destinations.speech !== null;

  const handleStartCall = () => {
    if (!canStartCall || target === null || destinations.speech === null) return;
    if (needsChoice) return;
    const speech = destinations.speech;
    void startConsentedHubCall({
      target,
      speech,
      deps: {
        voiceOpen: async (envId, input) => {
          const grant = realtimeConsentCapability(
            consentId === envId && decision === true,
            consentId === envId ? callConsent.get(envId) : null,
          );
          const result = await voiceOpen({
            environmentId: envId,
            input: { ...input, speech: { ...input.speech, ...grant } },
          });
          if (result._tag === "Failure") {
            const reason = Cause.prettyErrors(result.cause)[0]?.message;
            throw new Error(reason || gt`Could not open Coordinator voice call.`);
          }
          return result.value;
        },
      },
    });
  };

  const handleOpenVoiceSettings = () => {
    openSettings(navigation, "SettingsVoice");
  };

  const handleOpenInHub = () => {
    const navState = navigation.getState?.();
    const prevRoute =
      navState && typeof navState.index === "number" && navState.index > 0
        ? navState.routes[navState.index - 1]
        : undefined;
    const prevParams = prevRoute?.params as
      | { readonly environmentId?: string; readonly projectId?: string }
      | undefined;
    if (
      prevRoute?.name === "ProjectHub" &&
      prevParams?.environmentId === String(environmentId) &&
      prevParams?.projectId === String(projectId) &&
      navigation.canGoBack()
    ) {
      navigation.goBack();
      return;
    }
    navigation.navigate("ProjectHub", {
      environmentId: String(environmentId),
      projectId: String(projectId),
    });
  };

  const handleSwitchToActiveCall = () => {
    if (snapshot.target === null) return;
    navigation.dispatch(
      StackActions.replace("ProjectHubVoiceCall", {
        environmentId: String(snapshot.target.hubRef.environmentId),
        projectId: String(snapshot.target.hubRef.projectId),
        coordinatorThreadId: String(snapshot.target.hubRef.coordinatorThreadId),
      }),
    );
  };

  const handleConfirmAction = (proposalId: string) => {
    void confirmHubCallAction({
      proposalId,
      voiceConfirm: async (envId, input) => {
        const result = await voiceConfirm({ environmentId: envId, input });
        if (result._tag === "Failure") {
          const isUnknownOutcome =
            isAtomCommandOutcomeUnknown(result) || isAtomCommandInterrupted(result);
          const squashed = squashAtomCommandFailure(result);
          const firstError = Cause.prettyErrors(result.cause)[0];
          const defect =
            typeof squashed === "object" && squashed !== null
              ? (squashed as {
                  readonly _tag?: string;
                  readonly code?: string;
                  readonly message?: string;
                })
              : undefined;
          const err = new Error(
            defect?.message || firstError?.message || gt`Could not confirm this voice action.`,
          ) as Error & { _tag?: string; code?: string; isTransportDropped?: boolean };
          if (typeof defect?._tag === "string") err._tag = defect._tag;
          if (typeof defect?.code === "string") err.code = defect.code;
          if (isUnknownOutcome) err.isTransportDropped = true;
          throw err;
        }
        return result.value;
      },
    });
  };

  const isMuted = snapshot.call.localMuted;
  const isSpeaking = snapshot.call.playback.kind === "playing";
  const isSuspended = snapshot.call.lifecycle.kind === "suspended";
  const isConnecting = snapshot.call.lifecycle.kind === "connecting";
  const isLive = snapshot.call.lifecycle.kind === "live";
  const suspendReason =
    snapshot.call.lifecycle.kind === "suspended" ? snapshot.call.lifecycle.reason : null;

  const lifecycleBadge = isConnecting
    ? { label: gt`Connecting…`, tone: "neutral" as const }
    : isSuspended
      ? { label: gt`Suspended`, tone: "warning" as const }
      : isMuted
        ? { label: gt`Muted`, tone: "neutral" as const }
        : isSpeaking
          ? { label: gt`Speaking`, tone: "primary" as const }
          : snapshot.call.capture.kind === "utterance"
            ? { label: gt`Listening`, tone: "primary" as const }
            : isLive
              ? { label: gt`Live`, tone: "primary" as const }
              : { label: gt`Ended`, tone: "neutral" as const };

  const routeBadge = formatRouteBadge(snapshot.routeInfo, snapshot.preferSpeaker, gt);
  const micPermissionDenied =
    snapshot.error?.code === "mic_permission_denied" ||
    snapshot.error?.code === "mic_permission_denied_permanent";

  return (
    <View className="flex-1 bg-screen" testID="mobile-call-screen">
      <AppBar title={projectName} subtitle={gt`Coordinator Voice Call`} onBackToList={goBack} />

      <View className="flex-1" style={{ paddingTop: barOverlap }}>
        {isAnotherHubActive && snapshot.target !== null ? (
          <View
            className="flex-1 justify-center gap-4 px-5"
            testID="mobile-call-another-hub-active"
          >
            <View className="gap-2 rounded-xl border border-border bg-card p-4">
              <Text textRole="label" className="font-t3-semibold text-foreground">
                <T>Another voice call is active</T>
              </Text>
              <Text textRole="caption" className="text-foreground-muted">
                <T>
                  You are currently on a voice call with <Var>{snapshot.target.hubName}</Var>. End
                  that call before starting one with <Var>{projectName}</Var>.
                </T>
              </Text>
              <View className="mt-2 flex-row flex-wrap gap-2">
                <Button
                  label={gt`Return to active call`}
                  icon="phone"
                  tone="primary"
                  size="compact"
                  onPress={handleSwitchToActiveCall}
                />
                <Button
                  label={gt`End current call`}
                  icon="phone.down.fill"
                  tone="danger"
                  size="compact"
                  onPress={() => void endHubCall("user_ended")}
                />
              </View>
            </View>
          </View>
        ) : !isThisHubActive ? (
          <ScrollView
            className="flex-1"
            contentContainerClassName="gap-4 px-5 pt-4"
            contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) + 16 }}
          >
            <View
              testID="mobile-call-precall-card"
              className="gap-3 rounded-xl border border-border bg-card p-4"
            >
              <View className="flex-row items-center gap-2.5">
                <View className="size-9 items-center justify-center rounded-full border border-border bg-subtle">
                  <SymbolView name="phone" size={17} tintColorClassName="accent-icon" />
                </View>
                <View className="min-w-0 flex-1">
                  <Text
                    textRole="label"
                    numberOfLines={1}
                    className="font-t3-semibold text-foreground"
                  >
                    <T>
                      Talk to <Var>{projectName}</Var>
                    </T>
                  </Text>
                  <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
                    {environmentLabel}
                  </Text>
                </View>
              </View>

              <Text textRole="caption" className="text-foreground-muted">
                <T>
                  Confirm where your microphone audio and spoken replies go before opening the
                  microphone.
                </T>
              </Text>

              <View className="divide-y divide-border-subtle border-y border-border-subtle">
                <View className="flex-row items-start justify-between gap-3 py-2.5">
                  <Text textRole="caption" className="text-foreground-muted">
                    <T>Microphone audio</T>
                  </Text>
                  <Text
                    testID="mobile-call-mic-destination"
                    textRole="caption"
                    className="min-w-0 flex-1 text-right font-t3-medium text-foreground"
                  >
                    {destinations.micDestination}
                  </Text>
                </View>
                <View className="flex-row items-start justify-between gap-3 py-2.5">
                  <Text textRole="caption" className="text-foreground-muted">
                    <T>Spoken replies</T>
                  </Text>
                  <Text
                    testID="mobile-call-tts-destination"
                    textRole="caption"
                    className="min-w-0 flex-1 text-right font-t3-medium text-foreground"
                  >
                    {destinations.ttsDestination}
                  </Text>
                </View>
                <View className="flex-row items-start justify-between gap-3 py-2.5">
                  <Text textRole="caption" className="text-foreground-muted">
                    <T>Hub context</T>
                  </Text>
                  <Text
                    testID="mobile-call-hub-context"
                    textRole="caption"
                    className="min-w-0 flex-1 text-right font-t3-medium text-foreground"
                  >
                    {legacyCall ? (
                      <T>
                        Read-only status from <Var>{projectName}</Var> on{" "}
                        <Var>{environmentLabel}</Var>
                      </T>
                    ) : (
                      <T>
                        <Var>{projectName}</Var> · <Var>{environmentLabel}</Var>
                      </T>
                    )}
                  </Text>
                </View>
              </View>

              <Text textRole="micro" className="text-foreground-muted">
                {legacyCall ? (
                  <T>
                    Live captions stay in memory for this call and clear when you end it. Leaving
                    the app pauses the call immediately. Proposed actions always require your
                    confirmation on screen.
                  </T>
                ) : (
                  <T>
                    Captions clear when the call ends. Voice actions require confirmation unless
                    auto-run is on.
                  </T>
                )}
              </Text>

              {needsChoice ? (
                <View className="gap-2">
                  <Text textRole="footnote">
                    {resolve(voiceCallCopy.cost)} {resolve(voiceCallCopy.consent)}
                  </Text>
                  <Button label={voiceCallCopy.realtime} onPress={() => chooseRealtime(true)} />
                  <Button
                    tone="secondary"
                    label={resolve(voiceCallCopy.cascade)}
                    onPress={() => chooseRealtime(false)}
                  />
                </View>
              ) : consentId ? (
                <Text textRole="footnote">
                  {storageError ? resolve(voiceCallCopy.storage) + " · " : null}
                  {decision ? voiceCallCopy.realtime : resolve(voiceCallCopy.cascade)}
                </Text>
              ) : null}
              {autoRunControl}
              {!nativeVoiceAvailable ? (
                <View
                  testID="mobile-call-native-unavailable"
                  className="rounded-lg border border-warning-border bg-warning px-3 py-2"
                >
                  <Text textRole="caption" className="text-warning-foreground">
                    <T>
                      Native duplex voice is not available in this mobile build. Rebuild the mobile
                      app to enable voice calls.
                    </T>
                  </Text>
                </View>
              ) : !voiceSupported || !canOpenVoice || !canOperate || !canRead ? (
                <View
                  testID="mobile-call-permission-unavailable"
                  className="rounded-lg border border-warning-border bg-warning px-3 py-2"
                >
                  <Text textRole="caption" className="text-warning-foreground">
                    <T>
                      Coordinator voice calls aren’t available with your current permissions on this
                      environment.
                    </T>
                  </Text>
                </View>
              ) : target === null ? (
                <View
                  testID="mobile-call-no-coordinator"
                  className="rounded-lg border border-warning-border bg-warning px-3 py-2"
                >
                  <Text textRole="caption" className="text-warning-foreground">
                    <T>This Hub does not have an active Coordinator thread yet.</T>
                  </Text>
                </View>
              ) : destinations.setupMessage !== null ? (
                <View
                  testID="mobile-call-setup-guidance"
                  className="rounded-lg border border-warning-border bg-warning px-3 py-2"
                >
                  <Text textRole="caption" className="text-warning-foreground">
                    {destinations.setupMessage}
                  </Text>
                </View>
              ) : null}

              {snapshot.error !== null ? (
                <View
                  testID="mobile-call-error-banner"
                  className="gap-2 rounded-lg border border-danger-border bg-danger px-3 py-2.5"
                >
                  <Text textRole="caption" className="text-danger-foreground">
                    {formatMobileCallErrorMessage(snapshot.error, gt)}
                  </Text>
                  <View className="flex-row flex-wrap items-center gap-2">
                    {micPermissionDenied ? (
                      <Button
                        label={gt`Open Settings`}
                        icon="gearshape"
                        tone="secondary"
                        size="compact"
                        onPress={() => void Linking.openSettings()}
                      />
                    ) : null}
                    <Button
                      label={gt`Dismiss`}
                      tone="text"
                      size="compact"
                      onPress={clearHubCallError}
                    />
                  </View>
                </View>
              ) : null}

              <View className="mt-1 gap-2">
                {destinations.loading ? (
                  <Button
                    label={gt`Start call`}
                    icon="phone"
                    tone="primary"
                    fullWidth
                    disabled
                    onPress={() => {}}
                  />
                ) : destinations.ready ? (
                  <Button
                    label={gt`Start call`}
                    icon="phone"
                    tone="primary"
                    fullWidth
                    disabled={!canStartCall || needsChoice}
                    onPress={handleStartCall}
                  />
                ) : (
                  <Button
                    label={gt`Open Voice Settings`}
                    icon="gearshape"
                    tone="primary"
                    fullWidth
                    onPress={handleOpenVoiceSettings}
                  />
                )}
              </View>
            </View>
          </ScrollView>
        ) : (
          <View className="flex-1" testID="mobile-call-active-view">
            <Text textRole="footnote" className="px-4 pt-2">
              {callEngineDetail(snapshot.call, resolve)}
            </Text>
            <View className="flex-row items-center justify-between gap-2 border-b border-border-subtle px-4 py-2.5">
              <View className="flex-row items-center gap-2">
                <View
                  testID="mobile-call-status-pill"
                  className={
                    lifecycleBadge.tone === "primary"
                      ? "rounded-full border border-border bg-primary px-2.5 py-1"
                      : lifecycleBadge.tone === "warning"
                        ? "rounded-full border border-warning-border bg-warning px-2.5 py-1"
                        : "rounded-full border border-border bg-subtle px-2.5 py-1"
                  }
                >
                  <Text
                    textRole="micro"
                    className={
                      lifecycleBadge.tone === "primary"
                        ? "font-t3-semibold text-primary-foreground"
                        : lifecycleBadge.tone === "warning"
                          ? "font-t3-semibold text-warning-foreground"
                          : "font-t3-semibold text-foreground-muted"
                    }
                  >
                    {lifecycleBadge.label}
                  </Text>
                </View>

                <View
                  testID="mobile-call-route-badge"
                  className="flex-row items-center gap-1.5 rounded-full border border-border-subtle bg-card px-2.5 py-1"
                >
                  <SymbolView
                    name={routeBadge.icon}
                    size={13}
                    tintColorClassName="accent-foreground-muted"
                  />
                  <Text
                    textRole="micro"
                    numberOfLines={1}
                    className="font-t3-medium text-foreground-muted"
                  >
                    {routeBadge.label}
                  </Text>
                </View>
              </View>

              {routeBadge.canToggleSpeaker ? (
                <Pressable
                  testID="mobile-call-speaker-toggle"
                  accessibilityRole="button"
                  accessibilityLabel={
                    snapshot.preferSpeaker ? gt`Switch to earpiece` : gt`Switch to speaker`
                  }
                  accessibilityState={{ selected: snapshot.preferSpeaker }}
                  onPress={() => void setHubCallPreferSpeaker(!snapshot.preferSpeaker)}
                  className={
                    snapshot.preferSpeaker
                      ? "flex-row items-center gap-1 rounded-full border border-border bg-secondary px-2.5 py-1 active:opacity-70"
                      : "flex-row items-center gap-1 rounded-full border border-border-subtle bg-card px-2.5 py-1 active:opacity-70"
                  }
                >
                  <SymbolView
                    name="speaker.wave.2"
                    size={13}
                    tintColorClassName={
                      snapshot.preferSpeaker ? "accent-foreground" : "accent-foreground-muted"
                    }
                  />
                  <Text
                    textRole="micro"
                    className={
                      snapshot.preferSpeaker
                        ? "font-t3-semibold text-foreground"
                        : "font-t3-medium text-foreground-muted"
                    }
                  >
                    <T>Speaker</T>
                  </Text>
                </Pressable>
              ) : null}
            </View>

            {/* Suspended & Inline Notice Banners */}
            {isSuspended ? (
              <View
                testID="mobile-call-suspended-notice"
                className="border-b border-warning-border bg-warning px-4 py-2.5"
              >
                <Text textRole="caption" className="text-warning-foreground">
                  {suspendReason === "route" ? (
                    <T>Audio device changed. Resume when your microphone is ready.</T>
                  ) : suspendReason === "network" ? (
                    <T>Connection paused. Resume when the environment is reachable.</T>
                  ) : (
                    <T>Call paused while the app was inactive. Resume to continue listening.</T>
                  )}
                </Text>
              </View>
            ) : null}

            {snapshot.error !== null ? (
              <View
                testID="mobile-call-inline-notice"
                className="flex-row items-center justify-between gap-2 border-b border-warning-border bg-warning px-4 py-2"
              >
                <Text textRole="caption" className="min-w-0 flex-1 text-warning-foreground">
                  {formatMobileCallErrorMessage(snapshot.error, gt)}
                </Text>
                {micPermissionDenied ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Open Settings`}
                    onPress={() => void Linking.openSettings()}
                    className="rounded-full px-2 py-1 active:opacity-70"
                  >
                    <Text textRole="caption" className="font-t3-semibold text-primary-text">
                      <T>Settings</T>
                    </Text>
                  </Pressable>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Dismiss`}
                  onPress={clearHubCallError}
                  className="rounded-full px-2 py-1 active:opacity-70"
                >
                  <Text textRole="caption" className="font-t3-semibold text-foreground">
                    <T>Dismiss</T>
                  </Text>
                </Pressable>
              </View>
            ) : null}

            {autoRunControl}
            {/* ActionStrip for confirmed Coordinator actions */}
            {snapshot.action.kind !== "empty" ? (
              <View className="px-4 pt-3">
                <ActionStrip
                  environmentId={environmentId}
                  hubName={projectName}
                  action={snapshot.action}
                  onConfirm={handleConfirmAction}
                  onDismiss={dismissHubCallAction}
                  onUndoDismiss={undoDismissHubCallAction}
                  onReviewInHub={handleOpenInHub}
                />
              </View>
            ) : null}

            {/* Bounded Live Captions */}
            <ScrollView
              testID="mobile-call-captions"
              className="flex-1 px-4"
              contentContainerClassName="gap-2.5 py-4"
            >
              {snapshot.captions.length === 0 ? (
                <View className="items-center py-10">
                  <Text textRole="caption" className="text-center text-foreground-muted">
                    <T>
                      Ask for a status update, unread inbox count, or draft a Coordinator action.
                    </T>
                  </Text>
                </View>
              ) : (
                snapshot.captions.map((caption) => (
                  <View
                    key={caption.id}
                    className="gap-0.5 rounded-lg border border-border-subtle bg-card px-3 py-2"
                  >
                    <Text textRole="micro" className="font-t3-semibold text-foreground-muted">
                      {caption.speaker === "user" ? gt`You` : caption.speakerLabel}
                    </Text>
                    <Text
                      textRole="body"
                      className={caption.final ? "text-foreground" : "text-foreground-muted"}
                    >
                      {caption.text}
                    </Text>
                  </View>
                ))
              )}
            </ScrollView>

            {/* Bottom Call Control Dock */}
            <View
              testID="mobile-call-controls"
              className="gap-2.5 border-t border-border-subtle bg-card px-4 pt-3"
              style={{ paddingBottom: Math.max(insets.bottom, 16) }}
            >
              <View className="flex-row flex-wrap items-center justify-between gap-2">
                <View className="flex-row flex-wrap items-center gap-2">
                  {isSuspended ? (
                    <Button
                      label={gt`Resume`}
                      icon="play.fill"
                      tone="primary"
                      size="compact"
                      onPress={() => void resumeHubCall()}
                    />
                  ) : (
                    <Button
                      label={isMuted ? gt`Unmute` : gt`Mute`}
                      accessibilityLabel={isMuted ? gt`Unmute microphone` : gt`Mute microphone`}
                      icon={isMuted ? "mic.slash" : "mic"}
                      tone={isMuted ? "contrast" : "secondary"}
                      size="compact"
                      onPress={toggleHubCallMute}
                    />
                  )}

                  {isSpeaking ? (
                    <Button
                      label={gt`Stop speaking`}
                      icon="stop.fill"
                      tone="secondary"
                      size="compact"
                      onPress={() => void interruptHubCallSpeaking()}
                    />
                  ) : null}

                  <Button
                    label={gt`Repeat`}
                    accessibilityLabel={gt`Repeat last line`}
                    icon="arrow.uturn.backward"
                    tone="secondary"
                    size="compact"
                    disabled={!snapshot.hasRepeatableClause || !isLive}
                    onPress={repeatHubCallLastClause}
                  />
                </View>

                <Button
                  label={gt`End`}
                  accessibilityLabel={gt`End voice call`}
                  icon="phone.down.fill"
                  tone="danger"
                  size="compact"
                  onPress={() => void endHubCall("user_ended")}
                />
              </View>
            </View>
          </View>
        )}
      </View>
    </View>
  );
}
