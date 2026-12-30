import { reserveRecorder } from "../../speech/recordingOwner";
import { flushSync } from "react-dom";
import { useEffectEvent, useImperativeHandle, type Ref } from "react";
import * as Schema from "effect/Schema";
import { translatableMessage } from "@t3tools/client-runtime/errors";
import {
  AudioChoice,
  VOICE_AUDIO_GRANT_STORAGE_KEY,
  VoiceTranscriptionError,
  activeAudioChoice,
  pendingAudioGrant,
  transcribeCloudPcm,
  transcribeEnvironmentPcm,
  voiceAudioGrantSavedKey,
} from "@t3tools/client-runtime/voice-input";
import { speechPcm16ToFloat32 } from "@t3tools/shared/speech";
import {
  readAppleSpeechLocales,
  resolveAppleSpeechLocale,
  useAppleSpeechLocales,
} from "../../speech/appleSpeech";
import { bindAudioGrant, useAudioChoice } from "../../speech/voiceConsent";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import { voiceBusy } from "../../speech/voiceInputSession";
import { getClientSettings } from "../../hooks/useSettings";
import { useIsClientHostEnvironment } from "../../state/clientHostEnvironment";
import { readPreparedConnection } from "../../state/session";
import { useEnvironment, usePrimaryEnvironmentId } from "../../state/environments";
import { capture, type Meter } from "./recordingCapture";
import {
  advance,
  clickBridge,
  formatRecordingConnectionNotReadyError,
  formatRecordingTranscriptionError,
  resolveRecordingTranscriptionTarget,
  runWithConcurrency,
  seedReviewPhrases,
  type DeliveryState,
  type RecordingTranscriptionTarget,
  type Sample,
  type Segment,
} from "./recording";

import { useOwnerWindow } from "../../lib/ownerWindow";
import { registerCommands } from "../../shortcuts/dispatcher";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useProjectHubRouteRef } from "../../hooks/useProjectHubRouteKey";
import { Checkbox } from "../ui/checkbox";
import { deliverReviewedFeedback } from "./feedbackDelivery";
import { randomUUID } from "../../lib/utils";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubFeedbackInput, RecordingBrief } from "@t3tools/contracts/projectHub";
import { feedbackImages, recordingMarkdown, recordingTime } from "@t3tools/contracts/feedbackBrief";
import {
  RECORDING_MAX_MARKDOWN_BYTES,
  RECORDING_MAX_PHRASES,
  RECORDING_MAX_PHRASE_BYTES,
} from "@t3tools/contracts/projectHub";
import {
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts/speech";
import { msg, useGT, useMessages } from "gt-react";
import { ScreenShareIcon } from "lucide-react";
import {
  createContext,
  use,
  type ReactNode,
  useEffect,
  useRef,
  useState,
  type PointerEvent,
} from "react";
import { uploadFeedbackFrame } from "../../lib/attachmentUploadQueue";
import { useQuietThreadShell, useVisibleThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogPopup,
  DialogPanel,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "../ui/dialog";

import { Textarea } from "../ui/textarea";
import { Select, SelectTrigger, SelectValue, SelectPopup, SelectItem } from "../ui/select";
import { useHubDiscovery } from "./hubDiscovery";
import { prepareFrame } from "./feedbackFrame";

const decodeAudioChoice = Schema.decodeSync(Schema.fromJsonString(AudioChoice));

function isAudioChoiceUnset(): boolean {
  try {
    const raw = window.localStorage.getItem(VOICE_AUDIO_GRANT_STORAGE_KEY);
    if (!raw) return true;
    const choice = decodeAudioChoice(raw);
    const id = pendingAudioGrant(choice)?.id;
    const marker = id ? window.localStorage.getItem(voiceAudioGrantSavedKey(id)) : null;
    return activeAudioChoice(choice, marker) === null;
  } catch {
    return false;
  }
}

type Props = { environmentId: EnvironmentId; projectId: ProjectId; threadId: ThreadId | null };
export type FeedbackRecorderDeps = {
  readonly capture?: typeof capture;
  readonly prepareFrame?: typeof prepareFrame;
  readonly readPreparedConnection?: typeof readPreparedConnection;
  readonly runEnvironmentSpeech?: typeof runEnvironmentSpeech;
  readonly uploadFeedbackFrame?: typeof uploadFeedbackFrame;
  readonly sendFeedback?: (
    payload: { readonly environmentId: EnvironmentId; readonly input: ProjectHubFeedbackInput },
    options?: { readonly signal?: AbortSignal },
  ) => Promise<
    { readonly _tag: "Success"; readonly value: boolean } | { readonly _tag: "Failure" }
  >;
};
export const FeedbackContext = createContext<(target: Props) => void>(() => {});

export function MainFeedbackHost({ children }: { children: ReactNode }) {
  const hub = useProjectHubRouteRef();
  const route = useThreadRouteTarget();
  const activeThread = useQuietThreadShell(route?.kind === "server" ? route.threadRef : null);
  const activeDraftThread = useComposerDraftStore((store) =>
    route?.kind === "draft" ? store.getDraftSession(route.draftId) : null,
  );
  const project = hub ?? activeThread ?? activeDraftThread;
  return (
    <FeedbackHost
      target={
        project && {
          environmentId: project.environmentId,
          projectId: project.projectId,
          threadId: hub ? null : (activeThread?.id ?? null),
        }
      }
    >
      {children}
    </FeedbackHost>
  );
}

function useFeedbackEnabled(target: Props | null) {
  const view = useOwnerWindow();
  const permitted = useAtomValue(
    serverEnvironment.projectHubFeedback.permissionAtom(target?.environmentId ?? null),
  );
  const { hubs } = useHubDiscovery();
  return (
    view === window &&
    permitted &&
    target &&
    hubs.some(
      ({ project }) =>
        project.id === target.projectId && project.environmentId === target.environmentId,
    )
  );
}

export function FeedbackHost({
  target,
  deps,
  children,
}: {
  target: Props | null;
  deps?: FeedbackRecorderDeps | undefined;
  children: ReactNode;
}) {
  const view = useOwnerWindow();
  const enabled = useFeedbackEnabled(target);
  const [review, setReview] = useState<Props | null>(null);
  const control = useRef<Control>(null);
  const open = (destination: Props, shortcut = false) => {
    const current = control.current;
    if (current && !current.sent) {
      current.toggle();
      return;
    }
    if (current) flushSync(() => setReview(null));
    flushSync(() => setReview(destination));
    if (shortcut || current) (control.current as Control | null)?.quickStart();
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Register once per window, independent of the number of composers.
  useEffect(() => {
    if ((!enabled || !target) && !review) return;
    return registerCommands(
      {
        "chat.recordFeedback": (event) => {
          event.preventDefault();
          if (!event.repeat && (review || target)) open((target ?? review)!, true);
        },
      },
      { view },
    );
  }, [enabled, target, view, open, review]);
  return (
    <FeedbackContext value={open}>
      {children}
      {review && (
        <Recorder {...review} deps={deps} control={control} close={() => setReview(null)} />
      )}
    </FeedbackContext>
  );
}

export function FeedbackButton(props: Props) {
  const gt = useGT();
  const open = use(FeedbackContext);
  if (!useFeedbackEnabled(props)) return null;
  return (
    <Button
      data-recorder=""
      type="button"
      size="icon-sm"
      variant="ghost"
      title={gt`Record for agent`}
      aria-label={gt`Record for agent`}
      onClick={() => open(props)}
    >
      <ScreenShareIcon />
    </Button>
  );
}

function point(event: PointerEvent<HTMLImageElement>) {
  const r = event.currentTarget.getBoundingClientRect();
  const clamp = (n: number) => Math.max(0, Math.min(1, n));
  return {
    x: clamp((event.clientX - r.left) / r.width),
    y: clamp((event.clientY - r.top) / r.height),
  };
}

function savedPreference(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function rememberPreference(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Private windows can disable persistence. */
  }
}
async function waitForAbort<T>(request: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    return await Promise.race([request, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function appleSpeechError(
  code: "unavailable" | "unsupported-locale" | "failed",
  action: "prepare" | "transcribe",
) {
  if (code === "unsupported-locale") {
    return new VoiceTranscriptionError({
      code,
      ...translatableMessage(msg("Apple Speech does not support this language.")),
    });
  }
  if (code === "unavailable") {
    return new VoiceTranscriptionError({
      code,
      ...translatableMessage(msg("Apple Speech is not available on this Mac.")),
    });
  }
  return new VoiceTranscriptionError({
    code: "transcription-failed",
    ...translatableMessage(
      action === "prepare"
        ? msg("Apple Speech could not prepare.")
        : msg("Apple Speech could not transcribe."),
    ),
  });
}

function destinationChangedError() {
  return new VoiceTranscriptionError({
    code: "cancelled",
    ...translatableMessage(
      msg("Voice destination changed during transcription. Retry to use the updated destination."),
    ),
  });
}

async function createAppleSpeechSegmentTranscriber(
  speechLanguage: string,
  canSend: () => boolean,
  signal: AbortSignal,
): Promise<(seg: Segment) => Promise<string>> {
  const appleSpeech = window.desktopBridge?.appleSpeech;
  if (!appleSpeech) throw appleSpeechError("unavailable", "prepare");
  if (!canSend()) throw destinationChangedError();
  let availableLocales = readAppleSpeechLocales();
  if (availableLocales.length === 0) {
    availableLocales = await waitForAbort(appleSpeech.supportedLocales(), signal);
  }
  signal.throwIfAborted();
  const system = window.desktopBridge?.getPreferredSystemLanguages?.() ?? [];
  const requestedLocale =
    resolveAppleSpeechLocale(availableLocales, speechLanguage, system) ?? navigator.language;
  const preparedLocale = await waitForAbort(appleSpeech.prepare(requestedLocale), signal);
  signal.throwIfAborted();
  if (!preparedLocale.ok) throw appleSpeechError(preparedLocale.code, "prepare");
  return async (seg) => {
    const pcm = speechPcm16ToFloat32(seg.s16le);
    const transcribed = await waitForAbort(
      appleSpeech.transcribe({ locale: preparedLocale.value, pcm }),
      signal,
    );
    signal.throwIfAborted();
    if (!transcribed.ok) throw appleSpeechError(transcribed.code, "transcribe");
    return transcribed.value;
  };
}

type Control = { sent: boolean; toggle: () => void; quickStart: () => void };
type Phase =
  | DeliveryState
  | { phase: "setup" | "starting" | "recording" | "sent" }
  | { phase: "processing"; host?: string | undefined; apple?: boolean | undefined };
type Result = Awaited<ReturnType<Awaited<ReturnType<typeof capture>>>>;
type Frame = Sample & { url: string };
function Recorder({
  environmentId,
  projectId,
  threadId,
  deps,
  control,
  close,
}: Props & {
  deps?: FeedbackRecorderDeps | undefined;
  control: Ref<Control>;
  close: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const env = useEnvironment(environmentId);
  const hub = useHubDiscovery().hubs.find(
    (h) => h.project.id === projectId && h.project.environmentId === environmentId,
  );
  const threads = useVisibleThreadShells().filter(
    (t) => t.environmentId === environmentId && t.projectId === projectId && !t.archivedAt,
  );
  const [target, choose] = useState(threadId ?? hub?.summary.coordinatorThreadId ?? null);
  const recipient = threads.find((t) => t.id === target);
  const allowed = useFeedbackEnabled({ environmentId, projectId, threadId: target });
  const supported = env?.serverConfig?.environment.capabilities.feedbackV2;
  const activeChoice = useAudioChoice();
  const appleSpeechLocales = useAppleSpeechLocales();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryIsClientHost = useIsClientHostEnvironment(primaryEnvironmentId);
  const primaryEnv = useEnvironment(primaryIsClientHost ? primaryEnvironmentId : null);
  const localDefaultEnvironmentId =
    primaryIsClientHost &&
    primaryEnv?.serverConfig?.environment.capabilities.voiceTranscription === true
      ? primaryEnvironmentId
      : null;
  const chosenEnvironmentId =
    activeChoice && activeChoice !== "off" && activeChoice.destination.kind !== "device"
      ? activeChoice.destination.environmentId
      : null;
  const chosenEnv = useEnvironment(chosenEnvironmentId);
  const activeTarget = resolveRecordingTranscriptionTarget({
    choice: activeChoice,
    targetEnvironmentId: environmentId,
    targetEnvironmentLabel: env?.label ?? gt`unavailable environment`,
    targetLocalVoiceSupported: env?.serverConfig?.environment.capabilities.voiceTranscription,
    resolveEnvironment: (id) => {
      const match =
        id === environmentId
          ? env
          : id === chosenEnvironmentId
            ? chosenEnv
            : id === localDefaultEnvironmentId
              ? primaryEnv
              : null;
      if (!match) return null;
      return {
        label: match.label,
        localVoiceSupported: match.serverConfig?.environment.capabilities.voiceTranscription,
      };
    },
    localDefaultEnvironmentId,
    appleSpeechAvailable: appleSpeechLocales.length > 0,
    formatCloudLabel: (provider, environment) => gt`${{ provider }} via ${{ environment }}`,
    unavailableEnvironmentLabel: gt`unavailable environment`,
  });
  const recordedTarget = useRef<RecordingTranscriptionTarget | null>(null);
  const key = "feedback:mode:" + environmentId + ":" + activeTarget.preferenceKey;
  const [auto, setAuto] = useState(() => savedPreference(key) === "auto");
  const [state, set] = useState<Phase>({ phase: "setup" });
  const [id] = useState(randomUUID);
  const [meter, show] = useState<Meter>();
  const [error, fail] = useState("");
  const [frames, replace] = useState<Frame[]>([]);
  const [phrases, edit] = useState<RecordingBrief["phrases"]>([]);
  const [video, movie] = useState<Blob>();
  const [limited, limit] = useState(false);
  const [mask, paint] = useState(false);
  const [encoding, busy] = useState(false);
  const clicksKey = "feedback:clicks:" + environmentId;
  const [globalClicks, enableClicks] = useState(() => savedPreference(clicksKey) === "on");
  const [status, statusChanged] =
    useState<Awaited<ReturnType<NonNullable<ReturnType<typeof clickBridge>>["status"]>>>();
  const [abort] = useState(() => new AbortController());
  const media = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const [urls] = useState(() => new Set<string>());
  const finish = useRef<Awaited<ReturnType<typeof capture>> | null>(null);
  const [result, recorded] = useState<Result>();
  const [frozen, freeze] = useState("");
  const identity = JSON.stringify([
    target,
    recipient?.modelSelection,
    key,
    activeChoice,
    allowed,
    supported,
  ]);
  const [changed, hold] = useState(false);
  if (frozen && frozen !== identity && !changed) hold(true);
  const [retry, retrySpeech] = useState(false);
  const [transcriptionProgress, setTranscriptionProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const transcribedSegments = useRef<WeakMap<Segment, string>>(new WeakMap());
  const sendCommand = useAtomCommand(serverEnvironment.projectHubFeedback, {
    reportFailure: false,
  });
  const captureImpl = deps?.capture ?? capture;
  const prepareFrameImpl = deps?.prepareFrame ?? prepareFrame;
  const readPreparedConnectionImpl = deps?.readPreparedConnection ?? readPreparedConnection;
  const runEnvironmentSpeechImpl = deps?.runEnvironmentSpeech ?? runEnvironmentSpeech;
  const uploadFeedbackFrameImpl = deps?.uploadFeedbackFrame ?? uploadFeedbackFrame;
  const send = deps?.sendFeedback ?? sendCommand;
  const images = !!recipient && feedbackImages(recipient.modelSelection) && frames.length > 0;
  const scope = env?.label + " / " + hub?.project.title;
  const sending = state.phase === "sending";
  const startPoint = useRef<ReturnType<typeof point> | null>(null);
  const [outline, draw] = useState<{
    index: number;
    x: number;
    y: number;
    width: number;
    height: number;
  }>();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own stream lifetime and release all review URLs on window close.
  useEffect(() => {
    mounted.current = true;
    void clickBridge()
      ?.status()
      .then(statusChanged, () => {});
    function release() {
      abort.abort();
      media.current?.abort();
      urls.forEach((url) => URL.revokeObjectURL(url));
    }
    window.addEventListener("pagehide", release);
    return () => {
      window.removeEventListener("pagehide", release);
      mounted.current = false;
      queueMicrotask(() => {
        if (!mounted.current) release();
      });
    };
  }, [abort, urls]);
  function discard() {
    abort.abort();
    media.current?.abort();
    close();
  }
  function preview(f: Sample) {
    const url = URL.createObjectURL(f.file);
    urls.add(url);
    return { ...f, url };
  }
  async function transcribe(r: Result, review: boolean, useActiveChoice = false) {
    const effectiveTarget = useActiveChoice
      ? activeTarget
      : (recordedTarget.current ?? activeTarget);
    set({
      phase: "processing",
      host: effectiveTarget.kind === "off" ? undefined : effectiveTarget.label,
      apple: effectiveTarget.kind === "apple",
    });
    fail(
      r.audioLimited
        ? gt`Recording stopped because the audio buffer reached its memory limit.`
        : "",
    );
    retrySpeech(false);
    const total = r.segments.length;
    const initialDone = r.segments.filter((s) =>
      Boolean(transcribedSegments.current.get(s)?.trim()),
    ).length;
    setTranscriptionProgress(total > 0 ? { done: initialDone, total } : null);
    const quotes: RecordingBrief["phrases"][number][] = [];
    const clientSettings = getClientSettings();
    const options: SpeechTranscriptionOptions = {
      ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      speechLanguage: clientSettings.speechLanguage,
      speechTranslateToEnglish: clientSettings.speechTranslateToEnglish,
      speechCustomWords: clientSettings.speechCustomWords,
      speechSilenceFiltering: clientSettings.speechSilenceFiltering,
      speechRemoveFillerWords: false,
    };
    const collectTranscribed = () => {
      for (const seg of r.segments) {
        const text = transcribedSegments.current.get(seg);
        if (text?.trim()) quotes.push({ start: seg.start, end: seg.end, text });
      }
    };
    if (effectiveTarget.kind === "off") {
      collectTranscribed();
      review = true;
      retrySpeech(r.segments.length > 0);
      if (!r.audioLimited) {
        fail(gt`Voice transcription is turned off in Settings → Voice.`);
      }
    } else if (r.segments.length === 0) {
      review = true;
      if (!r.audioLimited) {
        fail(
          r.audioSamples === 0
            ? gt`No microphone audio was captured. Check microphone access and Settings → Voice.`
            : gt`No speech was detected in this recording. Check your microphone in Settings → Voice, or add a note.`,
        );
      }
    } else {
      const grantValid = effectiveTarget.grantId
        ? bindAudioGrant(effectiveTarget.grantId)
        : isAudioChoiceUnset;
      const canSend = () => !abort.signal.aborted && grantValid();
      const prepared =
        effectiveTarget.kind === "apple"
          ? null
          : readPreparedConnectionImpl(effectiveTarget.environmentId);
      if (effectiveTarget.kind !== "apple" && !prepared) {
        collectTranscribed();
        review = true;
        retrySpeech(true);
        fail(
          formatRecordingConnectionNotReadyError(
            m,
            effectiveTarget.environmentId === environmentId
              ? undefined
              : effectiveTarget.environmentLabel,
          ),
        );
      } else {
        try {
          let transcribeSegment: (seg: Segment) => Promise<string>;
          let concurrency = 1;
          if (effectiveTarget.kind === "apple") {
            transcribeSegment = await createAppleSpeechSegmentTranscriber(
              options.speechLanguage,
              canSend,
              abort.signal,
            );
          } else {
            concurrency = effectiveTarget.kind === "cloud" ? 3 : 1;
            const activeConnection = prepared!;
            transcribeSegment = async (seg) => {
              const { text } = await runEnvironmentSpeechImpl(
                effectiveTarget.kind === "cloud"
                  ? transcribeCloudPcm(
                      activeConnection,
                      effectiveTarget.provider,
                      { s16le: seg.s16le },
                      options,
                      canSend,
                      effectiveTarget.model,
                    )
                  : transcribeEnvironmentPcm(
                      activeConnection,
                      { s16le: seg.s16le },
                      options,
                      canSend,
                    ),
                { signal: abort.signal },
              );
              return text;
            };
          }
          await runWithConcurrency(r.segments, concurrency, async (seg) => {
            if (transcribedSegments.current.get(seg)?.trim()) return;
            abort.signal.throwIfAborted();
            if (!canSend()) throw destinationChangedError();
            const text = await transcribeSegment(seg);
            transcribedSegments.current.set(seg, text);
            setTranscriptionProgress((prev) =>
              prev ? { done: prev.done + 1, total: prev.total } : null,
            );
          });
          for (const seg of r.segments) {
            const text = transcribedSegments.current.get(seg) ?? "";
            if (text.trim()) quotes.push({ start: seg.start, end: seg.end, text });
            else review = true;
          }
          if (quotes.length > 0) {
            r.segments.length = 0;
          } else {
            review = true;
            retrySpeech(true);
            if (!r.audioLimited) {
              fail(
                gt`Transcription returned no words. Check your microphone or voice destination in Settings → Voice, or retry.`,
              );
            }
          }
        } catch (err) {
          if (abort.signal.aborted) return;
          collectTranscribed();
          review = true;
          retrySpeech(true);
          fail(
            formatRecordingTranscriptionError(
              !grantValid() ? destinationChangedError() : err,
              {
                cloud: effectiveTarget.kind === "cloud",
                localVoiceSupported:
                  effectiveTarget.kind === "environment"
                    ? effectiveTarget.localVoiceSupported
                    : undefined,
              },
              m,
            ),
          );
        }
      }
    }
    if (abort.signal.aborted) return;
    setTranscriptionProgress(null);
    if (!quotes.length) review = true;
    edit((current) => seedReviewPhrases(current, quotes, r.duration));
    set(advance(5, auto && !review && !r.failed));
  }
  async function stopRecording(review: boolean) {
    const stop = finish.current;
    if (!stop) return;
    finish.current = null;
    const effective = recordedTarget.current ?? activeTarget;
    set({
      phase: "processing",
      host: effective.kind === "off" ? undefined : effective.label,
      apple: effective.kind === "apple",
    });
    const r = await stop();
    if (abort.signal.aborted) return;
    movie(r.video);
    limit(r.limited);
    const list: Frame[] = [];
    for (const f of r.frames) {
      const c = f.before && r.clicks[f.before - 1];
      try {
        const prepared =
          c && f.before
            ? await prepareFrameImpl({
                source: f.file,
                marks: [],
                ring: { ...c, number: f.before },
              })
            : {};
        if (abort.signal.aborted) return;
        list.push(preview({ ...f, ...prepared }));
      } catch {
        review = true;
        fail(gt`A frame could not be prepared.`);
      }
    }
    r.frames.length = 0;
    r.video = undefined;
    replace(list);
    recorded(r);
    await transcribe(r, review);
  }
  async function begin() {
    if (!recipient || !supported || !allowed || state.phase !== "setup") return;
    const controller = new AbortController();
    if (voiceBusy() || !reserveRecorder(controller.signal)) {
      fail(gt`End the voice call or stop dictation before recording.`);
      return;
    }
    media.current = controller;
    recordedTarget.current = activeTarget;
    fail("");
    hold(false);
    freeze(identity);
    set({ phase: "starting" });
    try {
      const stop = await captureImpl(controller, globalClicks, show, () => {
        if (finish.current) void stopRecording(true);
        else controller.abort();
      });
      finish.current = stop;
      rememberPreference(key, auto ? "auto" : "review");
      set({ phase: "recording" });
    } catch {
      controller.abort();
      freeze("");
      fail(gt`Could not start. Allow screen and microphone access, then try again.`);
      set({ phase: "setup" });
    }
  }
  useImperativeHandle(control, () => ({
    sent: state.phase === "sent",
    toggle: () => {
      if (state.phase === "recording") void stopRecording(false);
    },
    quickStart: () => {
      if (savedPreference(key) && recipient && feedbackImages(recipient.modelSelection))
        void begin();
    },
  }));
  const brief: RecordingBrief | undefined =
    result && recipient
      ? {
          version: 2,
          duration: result.duration,
          modelSelection: recipient.modelSelection,
          phrases,
          clicks: result.clicks,
          frames: frames.map(({ at, width, height, file, before, after }) => ({
            at,
            width,
            height,
            sizeBytes: file.size,
            ...(before ? { before } : {}),
            ...(after ? { after } : {}),
          })),
        }
      : undefined;
  const over =
    !!brief &&
    (new TextEncoder().encode(recordingMarkdown(brief, images)).length >
      RECORDING_MAX_MARKDOWN_BYTES ||
      brief.phrases.length > RECORDING_MAX_PHRASES ||
      brief.phrases.reduce((n, p) => n + new TextEncoder().encode(p.text).length, 0) >
        RECORDING_MAX_PHRASE_BYTES ||
      brief.frames.reduce((n, f) => n + f.sizeBytes, 0) > 2097152);
  const ready = !!(
    allowed &&
    supported &&
    brief &&
    !over &&
    !encoding &&
    (phrases.some((p) => p.text.trim()) || images)
  );
  async function deliver() {
    if (!brief || !recipient || !ready) return;
    set({ phase: "sending", fromReview: state.phase === "review" });
    const delivered = await deliverReviewedFeedback(
      { brief, images, threadId: recipient.id, projectId, deliveryId: id },
      async (input) => {
        const response = await send({ environmentId, input }, { signal: abort.signal });
        if (response._tag !== "Success") throw new Error();
        return response.value;
      },
      async () => {
        const uploaded = [];
        for (const [i, f] of frames.entries()) {
          abort.signal.throwIfAborted();
          uploaded.push({
            ...brief.frames[i]!,
            attachmentId: await uploadFeedbackFrameImpl(
              environmentId,
              new File([f.file], "F0" + (i + 1) + ".jpg", { type: "image/jpeg" }),
              id,
            ),
          });
        }
        return { brief: { ...brief, frames: uploaded } };
      },
    );
    if (delivered.phase === "sent") {
      set({ phase: "sent" });
      replace([]);
      urls.forEach((url) => URL.revokeObjectURL(url));
      recorded(undefined);
      edit([]);
    } else {
      fail(gt`Check the destination and try again. We’ll check for delivery first.`);
      set({ phase: "review" });
    }
  }
  if (state.phase === "countdown" && (changed || !ready)) set({ phase: "review" });
  const sendAtExpiry = useEffectEvent(deliver);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel the pending send whenever the destination or eligibility changes.
  useEffect(() => {
    if (state.phase !== "countdown") return;
    if (changed || !ready) return;
    const timer = setTimeout(() => {
      const next = advance(state.seconds - 1, true);
      if (next.phase === "sending") void sendAtExpiry();
      else set(next);
    }, 1000);
    return () => clearTimeout(timer);
  }, [state, changed, ready]);
  function save() {
    if (!video) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(video);
    a.download = "recording.webm";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    movie(undefined);
  }
  const saveButton = video && <Button variant="outline" onClick={save}>{gt`Save video`}</Button>;
  const cancel = (
    <Button variant="ghost" disabled={sending} onClick={discard}>
      {state.phase === "sent"
        ? gt`Close`
        : state.phase === "countdown" || state.phase === "processing"
          ? gt`Cancel`
          : gt`Discard`}
    </Button>
  );
  const reviewButton = (
    <Button
      variant="outline"
      onClick={() =>
        state.phase === "recording" ? void stopRecording(true) : set({ phase: "review" })
      }
    >{gt`Review`}</Button>
  );
  const mode = auto ? gt`Send on stop` : gt`Review first`;
  const destination = (
    <Select
      value={target}
      onValueChange={choose}
      items={threads.map((t) => ({ value: t.id, label: t.title }))}
      disabled={sending}
    >
      <SelectTrigger aria-label={gt`Send to`}>
        <SelectValue placeholder={gt`Destination thread`} />
      </SelectTrigger>
      <SelectPopup>
        {threads.map((t) => (
          <SelectItem key={t.id} value={t.id}>
            {t.title}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
  const omitted = recipient && !feedbackImages(recipient.modelSelection) && (
    <p>{gt`Images omitted for this model.`}</p>
  );
  const transcription = activeTarget.kind === "off" ? undefined : activeTarget.label;
  const processingHost = state.phase === "processing" ? state.host : transcription;
  const processingApple =
    state.phase === "processing" ? state.apple === true : activeTarget.kind === "apple";
  const dot = <span className="inline-block size-2.5 shrink-0 rounded-full bg-destructive" />;
  if (state.phase !== "setup" && state.phase !== "review" && !(sending && state.fromReview))
    return (
      <div
        data-recorder=""
        className="fixed top-10 left-1/2 z-[100] flex max-w-[96vw] -translate-x-1/2 flex-wrap items-center gap-3 rounded-2xl border bg-popover px-4 py-3 text-sm text-popover-foreground shadow-xl"
      >
        {state.phase === "recording" && meter ? (
          <>
            {dot}
            <time className="font-mono">{recordingTime(meter.seconds * 1000)}</time>
            <meter max={1} value={meter.level} className="w-12" />
            <div className="max-w-60">
              <b className="block truncate">→ {recipient?.title}</b>
              <small>
                {scope} · {mode}
              </small>
              <br />
              <small>
                {meter.mode === "display"
                  ? gt`Display clicks`
                  : meter.mode === "viewport"
                    ? gt`T3 clicks`
                    : meter.mode === "unmarked"
                      ? gt`Clicks are not being marked.`
                      : gt`Record your full screen to mark clicks in other apps.`}
              </small>
              {meter.limited && (
                <p className="text-muted-foreground">
                  {gt`Preview video paused to save memory. Still recording audio, frames, and clicks.`}
                </p>
              )}
            </div>
            <Button
              variant="destructive"
              onClick={() => void stopRecording(false)}
            >{gt`Stop`}</Button>
            {reviewButton}
          </>
        ) : state.phase === "countdown" ? (
          <>
            <b>{gt`Sending to ${{ thread: recipient?.title ?? "" }} in ${{ seconds: state.seconds }}…`}</b>
            {reviewButton}
          </>
        ) : state.phase === "sent" ? (
          <>
            <b>{gt`Sent`}</b>
            {saveButton}
          </>
        ) : sending ? (
          gt`Sending…`
        ) : state.phase === "starting" ? (
          window.desktopBridge ? (
            gt`Starting…`
          ) : (
            gt`Choose a screen or window`
          )
        ) : (
          <span>
            {processingApple
              ? gt`Transcribing with Apple Speech…`
              : gt`Transcribing on ${{ host: processingHost ?? "" }}…`}
            {transcriptionProgress && transcriptionProgress.total > 1 && (
              <span className="ml-1 font-mono text-muted-foreground">
                {transcriptionProgress.done}/{transcriptionProgress.total}
              </span>
            )}
          </span>
        )}
        {cancel}
      </div>
    );
  const setup = state.phase === "setup";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !sending) discard();
      }}
    >
      <DialogPopup className={setup ? "sm:max-w-lg" : "sm:max-w-4xl"}>
        <DialogHeader>
          <DialogTitle>{setup ? gt`Record for agent` : gt`Review recording`}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-3 text-sm">
            {setup ? (
              <>
                {!supported && <p>{gt`Update this environment to record for agent.`}</p>}
                {activeTarget.kind === "off" ? (
                  <p>{gt`Voice transcription is turned off in Settings → Voice. Only frames and clicks will be captured unless you turn it on or add a note in review.`}</p>
                ) : activeTarget.kind === "apple" ? (
                  <p>{gt`After you stop, mic audio is transcribed on this Mac with Apple Speech. The agent gets timed words and selected frames. Video stays here. Anything visible or spoken may be included.`}</p>
                ) : (
                  <p>{gt`After you stop, mic audio goes to ${{ host: transcription ?? "" }} for transcription. The agent gets timed words and selected frames. Video stays here. Anything visible or spoken may be included.`}</p>
                )}
                <p>{gt`T3 clicks are marked on verified tabs. Record a full display with desktop click access to mark clicks in other apps. Otherwise only frames are captured.`}</p>
                {status?.kind === "available" && (
                  <label className="flex gap-2">
                    <Checkbox
                      checked={globalClicks}
                      onCheckedChange={(v) => {
                        enableClicks(v === true);
                        rememberPreference(clicksKey, v ? "on" : "off");
                      }}
                    />
                    {gt`Mark clicks on the selected display`}
                  </label>
                )}
                {status?.kind === "needs-permission" && (
                  <Button
                    variant="outline"
                    onClick={() => void clickBridge()?.requestPermission().then(statusChanged)}
                  >{gt`Allow display clicks`}</Button>
                )}
                <div>
                  {scope}
                  {destination}
                </div>
                {omitted}
                {[true, false].map((v) => (
                  <label key={String(v)} className="flex gap-3 rounded-lg border p-3">
                    <input type="radio" checked={auto === v} onChange={() => setAuto(v)} />
                    <span>
                      <b>{v ? gt`Send on stop` : gt`Review first`}</b>
                      <br />
                      {v
                        ? gt`You have 5 seconds to review or cancel.`
                        : gt`Check frames and words before sending.`}
                    </span>
                  </label>
                ))}
                <p>{gt`Sending starts work in this thread.`}</p>
              </>
            ) : (
              <>
                {limited && (
                  <p className="text-muted-foreground">
                    {gt`Local preview video stopped early to save memory. Narration, frames, and clicks kept recording.`}
                  </p>
                )}
                <p>{gt`Masks apply only to the selected frame. The local video is unedited.`}</p>
                <div className="grid gap-5 sm:grid-cols-[3fr_2fr]">
                  <div>
                    <div className="flex items-center justify-between">
                      <b>
                        {gt`Selected frames`} · {frames.length}
                      </b>
                      <Button size="xs" variant="outline" onClick={() => paint(!mask)}>
                        {mask ? gt`Done` : gt`Mask`}
                      </Button>
                    </div>
                    <div className="mt-2 grid max-h-[50vh] grid-cols-2 gap-2 overflow-auto">
                      {frames.map((f, i) => (
                        <div key={f.url}>
                          <div className="relative">
                            <img
                              draggable={false}
                              alt={"F0" + (i + 1)}
                              src={f.url}
                              className={mask ? "touch-none cursor-crosshair" : ""}
                              onPointerDown={(e) => {
                                if (mask && !encoding && !sending) {
                                  e.currentTarget.setPointerCapture(e.pointerId);
                                  startPoint.current = point(e);
                                }
                              }}
                              onPointerMove={(e) => {
                                const a = startPoint.current;
                                if (!a) return;
                                const b = point(e);
                                draw({
                                  index: i,
                                  x: Math.min(a.x, b.x),
                                  y: Math.min(a.y, b.y),
                                  width: Math.abs(a.x - b.x),
                                  height: Math.abs(a.y - b.y),
                                });
                              }}
                              onPointerCancel={() => {
                                startPoint.current = null;
                                draw(undefined);
                              }}
                              onPointerUp={async () => {
                                if (!startPoint.current || sending) return;
                                startPoint.current = null;
                                draw(undefined);
                                if (!outline || outline.index !== i) return;
                                busy(true);
                                try {
                                  const next = await prepareFrameImpl({
                                    source: f.file,
                                    marks: [{ kind: "mask", ...outline }],
                                  });
                                  if (!abort.signal.aborted) {
                                    URL.revokeObjectURL(f.url);
                                    replace(
                                      frames.map((x) => (x === f ? preview({ ...f, ...next }) : x)),
                                    );
                                  }
                                } catch {
                                  fail(gt`A frame could not be prepared.`);
                                }
                                busy(false);
                              }}
                            />
                            {outline?.index === i && (
                              <span
                                className="pointer-events-none absolute bg-black"
                                style={{
                                  left: outline.x * 100 + "%",
                                  top: outline.y * 100 + "%",
                                  width: outline.width * 100 + "%",
                                  height: outline.height * 100 + "%",
                                }}
                              />
                            )}
                          </div>
                          <div className="flex items-center justify-between text-xs">
                            F0{i + 1} · {recordingTime(f.at)}
                            <Button
                              variant="ghost"
                              size="xs"
                              aria-label={gt`Remove`}
                              disabled={encoding || sending}
                              onClick={() => {
                                URL.revokeObjectURL(f.url);
                                replace(frames.filter((x) => x !== f));
                              }}
                            >
                              ×
                            </Button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                  <div className="grid max-h-[50vh] content-start gap-2 overflow-auto">
                    <b>{gt`Transcript`}</b>
                    {phrases.map((p, i) => (
                      <label key={`${p.start}-${p.end}`} className="text-xs text-muted-foreground">
                        {recordingTime(p.start)}–{recordingTime(p.end)}
                        <Textarea
                          disabled={sending}
                          placeholder={retry ? gt`Add an optional note for the agent…` : undefined}
                          value={p.text}
                          onChange={(e) =>
                            edit(
                              phrases.map((q, j) => (i === j ? { ...q, text: e.target.value } : q)),
                            )
                          }
                        />
                      </label>
                    ))}
                  </div>
                </div>
                {omitted}
                <div>
                  {scope}
                  {destination}
                </div>
              </>
            )}
            {over && <p>{gt`Shorten the transcript or remove a frame before sending.`}</p>}
            {error && <p role="alert">{error}</p>}
            {retry && result && (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  disabled={sending}
                  onClick={() => void transcribe(result, true, true)}
                >{gt`Retry transcription`}</Button>
                <span className="text-xs text-muted-foreground">
                  {images
                    ? gt`Check Settings → Voice, type a note above, or send the captured frames as-is.`
                    : gt`Check Settings → Voice or type a note above before sending.`}
                </span>
              </div>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          {saveButton}
          {cancel}
          {setup ? (
            <Button disabled={!recipient || !supported || !allowed} onClick={() => void begin()}>
              {dot}
              {gt`Start recording`}
            </Button>
          ) : (
            <Button disabled={!ready || sending} onClick={() => void deliver()}>
              {sending ? gt`Sending…` : gt`Send`}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
