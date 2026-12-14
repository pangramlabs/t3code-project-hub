import { useAtomValue } from "@effect/atom-react";
import { supportsProjectHubVoice } from "@t3tools/client-runtime/project-hub-call";
import {
  CLOUD_SPEECH_LABELS,
  READ_ALOUD_LABELS,
  type EnvironmentId,
  type ProjectHubVoiceSpeechConfig,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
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
import { useSyncExternalStore } from "react";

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
import { useAudioChoice } from "~/speech/voiceConsent";
import { useEnvironment } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  clearCoordinatorCallError,
  dismissCoordinatorCallConsent,
  endCoordinatorCall,
  getCoordinatorCallSnapshot,
  interruptCoordinatorCallSpeaking,
  isCoordinatorCallActive,
  repeatCoordinatorCallLastClause,
  requestCoordinatorCall,
  resumeCoordinatorCall,
  setCoordinatorCallExpanded,
  startConsentedCoordinatorCall,
  subscribeCoordinatorCall,
  toggleCoordinatorCallMute,
  type CoordinatorCallTarget,
} from "./coordinatorCallStore";

interface ResolvedSpeechDestinations {
  readonly ready: boolean;
  readonly speech: ProjectHubVoiceSpeechConfig | null;
  readonly micDestination: string;
  readonly ttsDestination: string;
  readonly setupMessage: string | null;
}

function useResolvedCallDestinations(
  target: CoordinatorCallTarget | null,
): ResolvedSpeechDestinations {
  const gt = useGT();
  const environment = useEnvironment(target?.hubRef.environmentId ?? null);
  const audioChoice = useAudioChoice();
  const readAloud = useClientSettings((settings) => settings.readAloud);

  if (target === null) {
    return {
      ready: false,
      speech: null,
      micDestination: "",
      ttsDestination: "",
      setupMessage: null,
    };
  }

  const caps = environment?.serverConfig?.environment.capabilities;
  const envLabel = target.environmentLabel;
  const localSupported = caps?.voiceTranscription === true;
  const cloudSupported = caps?.cloudVoiceTranscription === true;

  // Determine explicitly consented STT destination (never silently switch providers).
  const activeGrant = audioChoice && audioChoice !== "off" ? audioChoice : null;
  let stt: ProjectHubVoiceSpeechConfig["stt"] | undefined;
  let micDestination = "";

  if (
    activeGrant?.destination.kind === "cloud" &&
    activeGrant.destination.environmentId === target.hubRef.environmentId &&
    cloudSupported
  ) {
    stt =
      activeGrant.destination.provider === "openrouter"
        ? {
            kind: "cloud",
            provider: "openrouter",
            model: activeGrant.destination.model,
          }
        : {
            kind: "cloud",
            provider: activeGrant.destination.provider,
          };
    micDestination = gt`${{ provider: CLOUD_SPEECH_LABELS[activeGrant.destination.provider] }} via ${{ environment: envLabel }}`;
  } else if (localSupported) {
    stt = { kind: "local" };
    micDestination = gt`Local speech on ${{ environment: envLabel }}`;
  }

  // Determine explicitly configured TTS destination (never silently switch providers).
  let tts: ProjectHubVoiceSpeechConfig["tts"] | undefined;
  let ttsDestination = "";
  if (
    readAloud.provider === "xai" ||
    readAloud.provider === "openrouter" ||
    readAloud.provider === "elevenlabs"
  ) {
    if (cloudSupported) {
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
  } else if (localSupported) {
    tts = {
      kind: "local",
      ...(readAloud.model ? { model: readAloud.model } : {}),
      ...(readAloud.voice ? { voice: readAloud.voice } : {}),
      speed: readAloud.speed,
      language: readAloud.language,
    };
    ttsDestination = gt`Local speech on ${{ environment: envLabel }}`;
  }

  if (!stt || !tts) {
    return {
      ready: false,
      speech: null,
      micDestination: micDestination || gt`Not configured`,
      ttsDestination: ttsDestination || gt`Not configured`,
      setupMessage: gt`Configure local or cloud speech in Settings → Voice before starting a call. Dictation and read-aloud stay available in the composer.`,
    };
  }

  return {
    ready: true,
    speech: { stt, tts },
    micDestination,
    ttsDestination,
    setupMessage: null,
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
 * Persistent one-Hub voice call host mounted once as a sibling in `AppSidebarLayout`.
 * Never remounts route children when starting, docking, suspending, or ending a call.
 */
export function CoordinatorCallHost() {
  const gt = useGT();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const voiceOpen = useAtomCommand(serverEnvironment.projectHubVoiceOpen, {
    reportFailure: false,
  });

  const snapshot = useSyncExternalStore(
    subscribeCoordinatorCall,
    getCoordinatorCallSnapshot,
    getCoordinatorCallSnapshot,
  );
  const consentTarget = snapshot.consentRequest;
  const destinations = useResolvedCallDestinations(consentTarget);

  const activeTarget = snapshot.target;
  const isActive = isCoordinatorCallActive(snapshot.call);
  const onActiveHubRoute =
    activeTarget !== null &&
    pathname ===
      `/project-hub/${encodeURIComponent(activeTarget.hubRef.environmentId)}/${encodeURIComponent(activeTarget.hubRef.projectId)}`;
  const showExpanded = isActive && (onActiveHubRoute || snapshot.expandedOverride);
  const showCompactDock = isActive && !showExpanded;

  const handleStartConsented = () => {
    if (consentTarget === null || !destinations.ready || destinations.speech === null) return;
    const speech = destinations.speech;
    const target = consentTarget;
    void startConsentedCoordinatorCall({
      target,
      speech,
      deps: {
        voiceOpen: async (envId, input) => {
          const result = await voiceOpen({ environmentId: envId, input });
          if (result._tag === "Failure") {
            throw new Error(gt`Could not open Coordinator voice call.`);
          }
          return result.value;
        },
      },
    });
  };

  const handleOpenVoiceSettings = () => {
    dismissCoordinatorCallConsent();
    void navigate({ to: "/settings" });
  };

  const handleReturnToHub = () => {
    if (activeTarget === null) return;
    setCoordinatorCallExpanded(true);
    void navigate({
      to: "/project-hub/$environmentId/$projectId",
      params: {
        environmentId: activeTarget.hubRef.environmentId,
        projectId: activeTarget.hubRef.projectId,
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
                Talk to <Var>{consentTarget?.hubName ?? ""}</Var>
              </T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Read-only status call. Confirm where your audio and spoken replies go before opening
                the microphone.
              </T>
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
                  <T>
                    Read-only status from <Var>{consentTarget?.hubName ?? ""}</Var> on{" "}
                    <Var>{consentTarget?.environmentLabel ?? ""}</Var>
                  </T>
                </dd>
              </div>
            </dl>
            <p className="text-muted-foreground text-xs">
              <T>
                Live captions stay in memory for this call and clear when you end it. Nothing is
                edited or run on your Hub during a status call.
              </T>
            </p>
            {destinations.setupMessage !== null ? (
              <p
                className="text-warning-foreground text-xs"
                data-testid="coordinator-call-setup-guidance"
              >
                {destinations.setupMessage}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={dismissCoordinatorCallConsent}>
              <T>Cancel</T>
            </Button>
            {destinations.ready ? (
              <Button
                data-slot="dialog-action"
                data-testid="coordinator-call-consent-start"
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
            <p className="truncate text-muted-foreground text-xs">{snapshot.error.message}</p>
          </div>
          <Button size="xs" variant="outline" onClick={clearCoordinatorCallError}>
            <T>Dismiss</T>
          </Button>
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
