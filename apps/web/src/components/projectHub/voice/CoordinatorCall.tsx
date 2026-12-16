import {
  supportsProjectHubVoice,
  voiceCallCopy,
  callEngineDetail,
  realtimeConsentCapability,
} from "@t3tools/client-runtime/project-hub-call";
import { callConsent, useCallConsent } from "../../../callConsent";
import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  getCloudSpeechKeys,
  getEnvironmentSpeechStatus,
  getSpeechSynthesisModels,
} from "@t3tools/client-runtime/voice-input";
import {
  CLOUD_SPEECH_LABELS,
  READ_ALOUD_LABELS,
  type EnvironmentId,
  type ProjectHubVoiceSpeechConfig,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowUpRightIcon,
  MicIcon,
  MicOffIcon,
  PhoneIcon,
  PhoneOffIcon,
  PlayIcon,
  RotateCcwIcon,
  SquareIcon,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { useClientSettings } from "~/hooks/useSettings";
import { runEnvironmentSpeech } from "~/speech/runEnvironmentSpeech";
import { useAudioChoice } from "~/speech/voiceConsent";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { readPreparedConnection } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { CallDock, VoiceAutoRunControl, StandupAutoRunControls } from "./CallDock";
import { ActionStrip } from "./ActionStrip";
import {
  clearCoordinatorCallError,
  confirmCoordinatorCallAction,
  dismissCoordinatorCallAction,
  dismissCoordinatorCallConsent,
  endCoordinatorCall,
  getCoordinatorCallSnapshot,
  getCoordinatorCallTestAdapters,
  interruptCoordinatorCallSpeaking,
  isCoordinatorCallActive,
  repeatCoordinatorCallLastClause,
  requestCoordinatorCall,
  resumeCoordinatorCall,
  setCoordinatorCallExpanded,
  startConsentedCoordinatorCall,
  subscribeCoordinatorCall,
  toggleCoordinatorCallMute,
  undoDismissCoordinatorCallAction,
  type CoordinatorCallError,
  type CoordinatorCallSpeechReadiness,
  type CoordinatorCallTarget,
} from "./coordinatorCallStore";

interface ResolvedSpeechDestinations {
  readonly voices?: readonly string[] | undefined;
  readonly loading: boolean;
  readonly ready: boolean;
  readonly realtime?: boolean;
  readonly speech: ProjectHubVoiceSpeechConfig | null;
  readonly micDestination: string;
  readonly ttsDestination: string;
  readonly setupMessage: string | null;
  readonly missing: "none" | "stt" | "tts" | "both";
}

const EMPTY_SPEECH_READINESS: CoordinatorCallSpeechReadiness = {
  localSttReady: false,
  localTtsInstalledModels: [],
  localTtsDefaultModel: "",
  cloudKeys: null,
};

async function probeEnvironmentSpeechReadiness(
  environmentId: EnvironmentId,
  localSupported: boolean,
  cloudSupported: boolean,
): Promise<CoordinatorCallSpeechReadiness> {
  const override = getCoordinatorCallTestAdapters()?.probeSpeechReadiness;
  if (override !== undefined) {
    return override(environmentId);
  }
  const prepared = readPreparedConnection(environmentId);
  if (prepared === null) {
    return EMPTY_SPEECH_READINESS;
  }
  const [sttStatus, localCatalog, cloudKeys] = await Promise.all([
    localSupported
      ? runEnvironmentSpeech(getEnvironmentSpeechStatus(prepared)).catch(() => null)
      : Promise.resolve(null),
    localSupported
      ? runEnvironmentSpeech(getSpeechSynthesisModels(prepared, "local")).catch(() => null)
      : Promise.resolve(null),
    cloudSupported
      ? runEnvironmentSpeech(getCloudSpeechKeys(prepared)).catch(() => null)
      : Promise.resolve(null),
  ]);
  return {
    localSttReady: sttStatus?.supported === true && sttStatus.state !== "missing-model",
    localTtsInstalledModels:
      localCatalog && !localCatalog.error
        ? localCatalog.models
            .filter((model) => model.install?.state === "installed")
            .map((model) => model.id)
        : [],
    voices: new Map(localCatalog?.models.map((m) => [m.id, m.voices ?? []])),
    localTtsDefaultModel: localCatalog?.defaultModel ?? "",
    cloudKeys,
  };
}

function useEnvironmentSpeechReadiness(
  environmentId: EnvironmentId | null,
  localSupported: boolean,
  cloudSupported: boolean,
): { readonly loading: boolean; readonly readiness: CoordinatorCallSpeechReadiness } {
  const [state, setState] = useState<{
    readonly environmentId: EnvironmentId;
    readonly readiness: CoordinatorCallSpeechReadiness;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Probe target environment speech model and cloud API key readiness while the consent dialog is open.
  useEffect(() => {
    if (environmentId === null) return;
    let cancelled = false;
    void probeEnvironmentSpeechReadiness(environmentId, localSupported, cloudSupported)
      .then((readiness) => {
        if (!cancelled) setState({ environmentId, readiness });
      })
      .catch(() => {
        if (!cancelled) setState({ environmentId, readiness: EMPTY_SPEECH_READINESS });
      });
    return () => {
      cancelled = true;
    };
  }, [environmentId, localSupported, cloudSupported]);

  if (environmentId === null) {
    return { loading: false, readiness: EMPTY_SPEECH_READINESS };
  }
  if (state === null || state.environmentId !== environmentId) {
    return { loading: true, readiness: EMPTY_SPEECH_READINESS };
  }
  return { loading: false, readiness: state.readiness };
}

function formatCoordinatorCallErrorMessage(
  error: CoordinatorCallError,
  gt: ReturnType<typeof useGT>,
): string {
  switch (error.code) {
    case "mic_permission_denied":
      return gt`Microphone permission was denied. Allow microphone access to start a voice call.`;
    case "mic_unavailable":
      return gt`Could not open the microphone for this voice call.`;
    case "audio_worklet_failed":
      return gt`Could not initialize call audio capture.`;
    case "repeat_requested":
      return gt`Audio upload fell behind. Please repeat what you just said.`;
    case "repeat_requested_decode":
      return gt`Couldn’t catch that. Please repeat what you just said.`;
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

function useResolvedCallDestinations(
  target: CoordinatorCallTarget | null,
): ResolvedSpeechDestinations {
  const gt = useGT();
  const environment = useEnvironment(target?.hubRef.environmentId ?? null);
  const audioChoice = useAudioChoice();
  const readAloud = useClientSettings((settings) => settings.readAloud);
  const caps = environment?.serverConfig?.environment.capabilities;
  const localSupported = caps?.voiceTranscription === true;
  const cloudSupported = caps?.cloudVoiceTranscription === true;
  const { loading, readiness } = useEnvironmentSpeechReadiness(
    target?.hubRef.environmentId ?? null,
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

  // Determine explicitly consented & actually ready STT destination on the target Hub's environment.
  const activeGrant = audioChoice && audioChoice !== "off" ? audioChoice : null;
  const grantTargetsThisEnv =
    activeGrant !== null &&
    activeGrant.destination.kind !== "device" &&
    activeGrant.destination.environmentId === envId;
  let stt: ProjectHubVoiceSpeechConfig["stt"] | undefined;
  let micDestination = "";

  if (audioChoice === "off") {
    micDestination = gt`Off in Voice Settings`;
  } else if (grantTargetsThisEnv && activeGrant.destination.kind === "cloud") {
    const provider = activeGrant.destination.provider;
    if (cloudSupported && readiness.cloudKeys?.[provider] === true) {
      stt =
        provider === "openrouter"
          ? { kind: "cloud", provider: "openrouter", model: activeGrant.destination.model }
          : { kind: "cloud", provider };
      micDestination = gt`${{ provider: CLOUD_SPEECH_LABELS[provider] }} via ${{ environment: envLabel }}`;
    }
  } else if (localSupported && readiness.localSttReady) {
    // Covers an explicit environment grant on envId, an unset dictation choice, or a global
    // dictation grant pointing at Apple Speech ("device") or another environment. Starting the
    // call still requires explicitly clicking "Start call" in this consent dialog.
    stt = { kind: "local" };
    micDestination = gt`Local speech on ${{ environment: envLabel }}`;
  }

  // Determine explicitly configured & actually ready TTS destination on the target Hub's environment.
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
    // Only offer local TTS when read-aloud is off/system if a local synthesis model is actually installed on this environment.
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
          ? audioChoice === "off"
            ? gt`Voice transcription is turned off in Settings → Voice. Choose a speech destination for ${{ environment: envLabel }} to start a call.`
            : gt`Microphone speech recognition isn’t configured on ${{ environment: envLabel }}. Download a local speech model or configure cloud speech for ${{ environment: envLabel }} in Settings → Voice.`
          : audioChoice === "off"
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
    voices: tts.kind === "local" ? readiness.voices?.get(tts.model ?? "") : undefined,
    speech: { stt, tts },
    realtime:
      environment?.serverConfig?.settings?.voiceCallEngine === "openai-realtime" &&
      readiness.cloudKeys?.openai !== false,
    micDestination,
    ttsDestination,
    setupMessage: null,
    missing: "none",
  };
}

export function CoordinatorTalkButton({
  environmentId,
  projectId,
  coordinatorThreadId,
  projectName,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly coordinatorThreadId: ThreadId | null;
  readonly projectName: string;
}) {
  const gt = useGT();
  const environment = useEnvironment(environmentId);
  const canOpenVoice = useAtomValue(
    serverEnvironment.projectHubVoiceOpen.permissionAtom(environmentId),
  );
  const snapshot = useSyncExternalStore(
    subscribeCoordinatorCall,
    getCoordinatorCallSnapshot,
    getCoordinatorCallSnapshot,
  );

  if (
    coordinatorThreadId === null ||
    !supportsProjectHubVoice(environment?.serverConfig?.environment.capabilities) ||
    !canOpenVoice
  ) {
    return null;
  }

  const isThisHubActive =
    !snapshot.target?.members &&
    isCoordinatorCallActive(snapshot.call) &&
    snapshot.target?.hubRef.environmentId === environmentId &&
    snapshot.target.hubRef.projectId === projectId;

  const environmentLabel = environment?.label ?? environmentId;

  const handleClick = () => {
    requestCoordinatorCall({
      hubRef: {
        environmentId,
        projectId,
        coordinatorThreadId,
      },
      hubName: projectName,
      environmentLabel,
    });
  };

  return (
    <Button
      size="xs"
      variant={isThisHubActive ? "secondary" : "ghost"}
      onClick={handleClick}
      aria-label={gt`Talk to Coordinator`}
      title={gt`Talk to Coordinator`}
      data-testid="project-hub-talk-button"
    >
      <PhoneIcon className="size-3.5" aria-hidden="true" />
      <span>
        <T>Talk</T>
      </span>
    </Button>
  );
}

/**
 * Persistent voice call host mounted once as a sibling in `AppSidebarLayout`.
 * Never remounts route children when starting, docking, suspending, or ending a call.
 */
export function CoordinatorCallHost() {
  const gt = useGT();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const voiceOpen = useAtomCommand(serverEnvironment.projectHubVoiceOpen, {
    reportFailure: false,
  });
  const voiceConfirm = useAtomCommand(serverEnvironment.projectHubVoiceConfirm, {
    reportFailure: false,
  });

  const snapshot = useSyncExternalStore(
    subscribeCoordinatorCall,
    getCoordinatorCallSnapshot,
    getCoordinatorCallSnapshot,
  );
  const consentTarget = snapshot.consentRequest;
  const consentName =
    consentTarget?.members?.map((m) => m.hubName).join(", ") ?? consentTarget?.hubName;
  const destinations = useResolvedCallDestinations(consentTarget);

  const activeTarget = snapshot.target;
  const hub = (activeTarget ?? consentTarget)?.hubRef;
  const live = useEnvironmentQuery(
    hub
      ? serverEnvironment.projectHubLive({
          environmentId: hub.environmentId,
          input: { projectId: hub.projectId },
        })
      : null,
  );
  const config = live.data?.status === "supported" ? live.data.snapshot.config : null;
  const legacyCall = config != null && config.voiceAutoRun === undefined;
  const autoRunControl = hub && config?.voiceAutoRun ? <VoiceAutoRunControl {...hub} /> : null;
  const isActive = isCoordinatorCallActive(snapshot.call);
  const onActiveHubRoute =
    activeTarget !== null &&
    pathname ===
      `/project-hub/${encodeURIComponent(activeTarget.hubRef.environmentId)}/${encodeURIComponent(activeTarget.hubRef.projectId)}`;
  const standup = isActive && activeTarget?.members;
  const showExpanded = !standup && isActive && (onActiveHubRoute || snapshot.expandedOverride);
  const showCompactDock = !standup && isActive && !showExpanded;

  const resolve = useMessages();
  const consentId = destinations.realtime ? (consentTarget?.hubRef.environmentId ?? null) : null;
  const decision = useCallConsent(consentId);
  const [failedConsent, setFailedConsent] = useState<string | null>(null);
  const storageError = consentId !== null && failedConsent === consentId && decision === null;
  const chooseRealtime = (allow: boolean) => {
    if (consentId) setFailedConsent(callConsent.set(consentId, allow) ? null : consentId);
  };
  const needsChoice = consentId !== null && decision === null && !storageError;
  const voiceForm = useRef<HTMLFormElement>(null);
  const handleStartConsented = () => {
    if (consentTarget === null || !destinations.ready || destinations.speech === null) return;
    const data = voiceForm.current ? new FormData(voiceForm.current) : null;
    const speakerVoices = consentTarget.members?.flatMap((m) => {
      const voice = data?.get(m.hubRef.projectId);
      return typeof voice === "string" && voice ? [{ projectId: m.hubRef.projectId, voice }] : [];
    });
    if (needsChoice) return;
    const speech = {
      ...destinations.speech,
      ...(speakerVoices?.length ? { speakerVoices } : {}),
    };
    const target = consentTarget;
    if (pathname === "/standup" && !target.members)
      void navigate({
        to: "/project-hub/$environmentId/$projectId",
        params: { environmentId: target.hubRef.environmentId, projectId: target.hubRef.projectId },
      });
    void startConsentedCoordinatorCall({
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
    const targetEnvId = consentTarget?.hubRef.environmentId;
    const settingsHash = destinations.missing === "tts" ? "read-aloud" : undefined;
    dismissCoordinatorCallConsent();
    void navigate({
      to: "/settings/voice",
      ...(targetEnvId ? { search: { machine: targetEnvId } } : {}),
      ...(settingsHash ? { hash: settingsHash } : {}),
    });
  };

  const actionProjectId =
    snapshot.action.kind === "empty" ? undefined : snapshot.action.proposal.target.projectId;
  const handleReturnToHub = () => {
    if (activeTarget === null) return;
    setCoordinatorCallExpanded(true);
    void navigate({
      to: "/project-hub/$environmentId/$projectId",
      params: {
        environmentId: activeTarget.hubRef.environmentId,
        projectId: actionProjectId ?? activeTarget.hubRef.projectId,
      },
    });
  };

  const handleConfirmAction = (proposalId: string) => {
    void confirmCoordinatorCallAction({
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
  const suspendReason =
    snapshot.call.lifecycle.kind === "suspended" ? snapshot.call.lifecycle.reason : null;

  return (
    <>
      <Dialog
        open={consentTarget !== null}
        onOpenChange={(open) => {
          if (!open) dismissCoordinatorCallConsent();
        }}
      >
        <DialogPopup data-testid="coordinator-call-consent-dialog">
          <DialogHeader>
            <DialogTitle>
              <T>
                Talk to <Var>{consentName ?? ""}</Var>
              </T>
            </DialogTitle>
            <DialogDescription>
              {legacyCall ? (
                <T>
                  Read-only status call. Confirm where your audio and spoken replies go before
                  opening the microphone.
                </T>
              ) : (
                <T>Confirm where your audio and spoken replies go before opening the microphone.</T>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <dl className="divide-y border-y text-sm">
              <div className="flex items-start justify-between gap-4 py-2.5">
                <dt className="text-muted-foreground">
                  <T>Microphone audio</T>
                </dt>
                <dd className="text-right font-medium text-foreground">
                  {destinations.micDestination}
                </dd>
              </div>
              <div className="flex items-start justify-between gap-4 py-2.5">
                <dt className="text-muted-foreground">
                  <T>Spoken replies</T>
                </dt>
                <dd className="text-right font-medium text-foreground">
                  {destinations.ttsDestination}
                </dd>
              </div>
              <div className="flex items-start justify-between gap-4 py-2.5">
                <dt className="text-muted-foreground">
                  <T>Hub context</T>
                </dt>
                <dd className="text-right font-medium text-foreground">
                  {legacyCall ? (
                    <T>
                      Read-only status from <Var>{consentName ?? ""}</Var> on{" "}
                      <Var>{consentTarget?.environmentLabel ?? ""}</Var>
                    </T>
                  ) : (
                    <T>
                      <Var>{consentName ?? ""}</Var> ·{" "}
                      <Var>{consentTarget?.environmentLabel ?? ""}</Var>
                    </T>
                  )}
                </dd>
              </div>
            </dl>
            <p className="text-muted-foreground text-xs">
              {legacyCall ? (
                <T>
                  Live captions stay in memory for this call and clear when you end it. Nothing is
                  edited or run on your Hub during a status call.
                </T>
              ) : (
                <T>
                  Captions clear when the call ends. Voice actions require confirmation unless
                  auto-run is on.
                </T>
              )}
            </p>
            {consentTarget?.members ? (
              <StandupAutoRunControls members={consentTarget.members} />
            ) : (
              autoRunControl
            )}
            {needsChoice ? (
              <div className="space-y-2 py-2 text-sm">
                <p>
                  {resolve(voiceCallCopy.cost)} {resolve(voiceCallCopy.consent)}
                </p>
                <div className="flex gap-2">
                  <Button onClick={() => chooseRealtime(true)}>{voiceCallCopy.realtime}</Button>
                  <Button variant="outline" onClick={() => chooseRealtime(false)}>
                    {resolve(voiceCallCopy.cascade)}
                  </Button>
                </div>
              </div>
            ) : consentId ? (
              <p className="py-2 text-sm">
                {storageError ? resolve(voiceCallCopy.storage) + " · " : null}
                {decision ? voiceCallCopy.realtime : resolve(voiceCallCopy.cascade)}
              </p>
            ) : null}
            {destinations.setupMessage !== null ? (
              <p
                className="text-warning-foreground text-xs"
                data-testid="coordinator-call-setup-guidance"
              >
                {destinations.setupMessage}
              </p>
            ) : null}
            {consentTarget?.members && destinations.voices?.length ? (
              <form ref={voiceForm} className="divide-y text-sm">
                {consentTarget.members.map((m) => (
                  <label
                    key={m.hubRef.projectId}
                    className="flex items-center justify-between gap-2 py-2"
                  >
                    {m.hubName}
                    <select name={m.hubRef.projectId} className="max-w-1/2 bg-background">
                      <option value="">{gt`Default`}</option>
                      {destinations.voices?.map((v) => (
                        <option key={v} value={v}>
                          {v}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
              </form>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={dismissCoordinatorCallConsent}>
              <T>Cancel</T>
            </Button>
            {destinations.loading ? (
              <Button disabled>
                <T>Start call</T>
              </Button>
            ) : destinations.ready ? (
              <Button
                data-slot="dialog-action"
                data-testid="coordinator-call-consent-start"
                disabled={needsChoice}
                onClick={handleStartConsented}
              >
                <PhoneIcon className="size-3.5" aria-hidden="true" />
                <T>Start call</T>
              </Button>
            ) : (
              <Button
                data-slot="dialog-action"
                data-testid="coordinator-call-open-settings"
                onClick={handleOpenVoiceSettings}
              >
                <T>Open Voice Settings</T>
              </Button>
            )}
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      {snapshot.error !== null && !isActive ? (
        <div
          role="alert"
          data-testid="coordinator-call-error-banner"
          className="fixed inset-x-4 bottom-3 z-40 mx-auto flex max-w-xl items-center justify-between gap-3 rounded-lg border bg-background px-3 py-2 text-sm shadow-sm"
        >
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium text-foreground">
              {snapshot.error.code === "mic_permission_denied"
                ? gt`Microphone access blocked`
                : gt`Voice call ended`}
            </p>
            <p className="truncate text-muted-foreground text-xs">
              {formatCoordinatorCallErrorMessage(snapshot.error, gt)}
            </p>
          </div>
          <Button size="xs" variant="outline" onClick={clearCoordinatorCallError}>
            <T>Dismiss</T>
          </Button>
        </div>
      ) : null}

      {standup && pathname !== "/standup" ? <CallDock snapshot={snapshot} /> : null}
      {standup && snapshot.action.kind !== "empty" ? (
        <div className="fixed bottom-16 right-4 z-40 max-w-sm bg-background">
          <ActionStrip
            environmentId={activeTarget.hubRef.environmentId}
            hubName={
              standup.find((m) => m.hubRef.projectId === actionProjectId)?.hubName ??
              activeTarget.hubName
            }
            action={snapshot.action}
            onConfirm={handleConfirmAction}
            onDismiss={dismissCoordinatorCallAction}
            onUndoDismiss={undoDismissCoordinatorCallAction}
            onReviewInHub={handleReturnToHub}
          />
        </div>
      ) : null}
      {showCompactDock && activeTarget !== null ? (
        <aside
          aria-label={gt`Active voice call dock`}
          data-testid="coordinator-call-dock"
          className="fixed right-4 bottom-3 z-40 flex h-10 max-w-md items-center gap-2 rounded-lg border bg-background px-3 shadow-sm"
        >
          <PhoneIcon className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate font-medium text-xs text-foreground">
            {activeTarget.hubName} · {callEngineDetail(snapshot.call, resolve)}
          </span>
          {autoRunControl}
          {isSuspended ? (
            <Badge variant="warning" size="sm">
              <T>Paused</T>
            </Badge>
          ) : snapshot.action.kind === "staged" ? (
            <Button
              size="xs"
              variant="secondary"
              onClick={() => setCoordinatorCallExpanded(true)}
              data-testid="coordinator-call-dock-action-chip"
            >
              <T>Review action</T>
            </Button>
          ) : isMuted ? (
            <Badge variant="outline" size="sm">
              <T>Muted</T>
            </Badge>
          ) : null}
          <Button
            size="xs"
            variant="ghost"
            onClick={handleReturnToHub}
            aria-label={gt`Return to call`}
            data-testid="coordinator-call-dock-return"
          >
            <ArrowUpRightIcon className="size-3.5" aria-hidden="true" />
            <T>Return</T>
          </Button>
          <Button
            size="icon-xs"
            variant={isMuted ? "secondary" : "ghost"}
            onClick={toggleCoordinatorCallMute}
            aria-label={isMuted ? gt`Unmute microphone` : gt`Mute microphone`}
            aria-pressed={isMuted}
            data-testid="coordinator-call-dock-mute"
          >
            {isMuted ? <MicOffIcon className="size-3.5" /> : <MicIcon className="size-3.5" />}
          </Button>
          <Button
            size="icon-xs"
            variant="ghost-destructive"
            onClick={() => void endCoordinatorCall("user_ended")}
            aria-label={gt`End voice call`}
            data-testid="coordinator-call-dock-end"
          >
            <PhoneOffIcon className="size-3.5" />
          </Button>
        </aside>
      ) : null}

      {showExpanded && activeTarget !== null ? (
        <section
          aria-label={gt`Coordinator voice call`}
          data-testid="coordinator-call-panel"
          className="fixed right-4 bottom-3 z-40 flex w-96 max-w-[calc(100vw-2rem)] flex-col rounded-lg border bg-background shadow-md"
        >
          <header className="flex items-center justify-between gap-2 border-b px-3 py-2">
            <div className="flex min-w-0 items-center gap-2">
              <PhoneIcon className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />
              <span className="truncate font-medium text-sm text-foreground">
                {activeTarget.hubName}
              </span>
              {isSuspended ? (
                <Badge variant="warning" size="sm">
                  <T>Paused</T>
                </Badge>
              ) : isMuted ? (
                <Badge variant="outline" size="sm">
                  <T>Muted</T>
                </Badge>
              ) : null}
            </div>
            {!onActiveHubRoute ? (
              <Button size="xs" variant="ghost" onClick={() => setCoordinatorCallExpanded(false)}>
                <T>Dock</T>
              </Button>
            ) : null}
          </header>
          <p className="px-3 py-1 text-xs">{callEngineDetail(snapshot.call, resolve)}</p>

          {isSuspended ? (
            <div
              className="border-b px-3 py-2 text-muted-foreground text-xs"
              data-testid="coordinator-call-suspended-notice"
            >
              {suspendReason === "route" ? (
                <T>Audio device changed. Resume when your microphone is ready.</T>
              ) : suspendReason === "network" ? (
                <T>Connection paused. Resume when the environment is reachable.</T>
              ) : (
                <T>Call paused while this window was hidden. Resume to continue listening.</T>
              )}
            </div>
          ) : null}

          {snapshot.error !== null ? (
            <div
              role="status"
              data-testid="coordinator-call-inline-notice"
              className="flex items-center justify-between gap-2 border-b px-3 py-2 text-warning-foreground text-xs"
            >
              <span className="min-w-0 flex-1">
                {formatCoordinatorCallErrorMessage(snapshot.error, gt)}
              </span>
              <Button size="xs" variant="ghost" onClick={clearCoordinatorCallError}>
                <T>Dismiss</T>
              </Button>
            </div>
          ) : null}

          {autoRunControl}
          {snapshot.action.kind !== "empty" ? (
            <ActionStrip
              environmentId={activeTarget.hubRef.environmentId}
              hubName={activeTarget.hubName}
              action={snapshot.action}
              onConfirm={handleConfirmAction}
              onDismiss={dismissCoordinatorCallAction}
              onUndoDismiss={undoDismissCoordinatorCallAction}
              onReviewInHub={handleReturnToHub}
            />
          ) : null}

          <div
            className="max-h-48 min-h-20 divide-y overflow-y-auto px-3 py-1.5 text-xs"
            data-testid="coordinator-call-captions"
          >
            {snapshot.captions.length === 0 ? (
              <p className="py-4 text-center text-muted-foreground">
                <T>Ask for a status update or unread inbox count.</T>
              </p>
            ) : (
              snapshot.captions.map((caption) => (
                <div key={caption.id} className="py-1.5">
                  <span className="mr-1.5 font-medium text-foreground">
                    {caption.speaker === "user" ? gt`You` : caption.speakerLabel}:
                  </span>
                  <span className={caption.final ? "text-foreground" : "text-muted-foreground"}>
                    {caption.text}
                  </span>
                </div>
              ))
            )}
          </div>

          <footer className="flex items-center justify-between gap-1.5 border-t px-3 py-2">
            <div className="flex items-center gap-1.5">
              {isSuspended ? (
                <Button
                  size="xs"
                  variant="default"
                  onClick={() => void resumeCoordinatorCall()}
                  data-testid="coordinator-call-resume"
                >
                  <PlayIcon className="size-3.5" aria-hidden="true" />
                  <T>Resume</T>
                </Button>
              ) : (
                <Button
                  size="xs"
                  variant={isMuted ? "secondary" : "outline"}
                  onClick={toggleCoordinatorCallMute}
                  aria-pressed={isMuted}
                  data-testid="coordinator-call-mute"
                >
                  {isMuted ? (
                    <MicOffIcon className="size-3.5" aria-hidden="true" />
                  ) : (
                    <MicIcon className="size-3.5" aria-hidden="true" />
                  )}
                  {isMuted ? <T>Unmute</T> : <T>Mute</T>}
                </Button>
              )}
              {isSpeaking ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={interruptCoordinatorCallSpeaking}
                  title={gt`Stop speaking without cancelling any Hub tasks`}
                  data-testid="coordinator-call-interrupt"
                >
                  <SquareIcon className="size-3" aria-hidden="true" />
                  <T>Stop speaking</T>
                </Button>
              ) : null}
              <Button
                size="xs"
                variant="ghost"
                disabled={!snapshot.hasRepeatableClause || isSuspended}
                onClick={repeatCoordinatorCallLastClause}
                aria-label={gt`Repeat last line`}
                title={gt`Repeat last line`}
                data-testid="coordinator-call-repeat"
              >
                <RotateCcwIcon className="size-3.5" aria-hidden="true" />
                <T>Repeat</T>
              </Button>
            </div>
            <Button
              size="xs"
              variant="destructive"
              onClick={() => void endCoordinatorCall("user_ended")}
              data-testid="coordinator-call-end"
            >
              <PhoneOffIcon className="size-3.5" aria-hidden="true" />
              <T>End</T>
            </Button>
          </footer>
        </section>
      ) : null}
    </>
  );
}
