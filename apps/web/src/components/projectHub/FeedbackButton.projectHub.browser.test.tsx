import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import {
  VOICE_AUDIO_GRANT_STORAGE_KEY,
  VoiceTranscriptionError,
} from "@t3tools/client-runtime/voice-input";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentRequestInvalidError } from "@t3tools/contracts/environmentHttp";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProjectHubFeedbackInput } from "@t3tools/contracts/projectHub";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { CloudSpeechError } from "@t3tools/contracts/speech";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { environmentCatalog } from "../../connection/catalog";
import { chooseAudioDestination } from "../../speech/voiceConsent";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { FeedbackButton, FeedbackHost, type FeedbackRecorderDeps } from "./FeedbackButton";
import { hubDiscoveryAtom } from "./hubDiscovery";
import type { Sample } from "./recording";
import type { Meter } from "./recordingCapture";

const envId = EnvironmentId.make("env-1");
const macEnvId = EnvironmentId.make("env-mac");
const projectId = ProjectId.make("project-1");
const threadId = ThreadId.make("thread-1");
const target = { environmentId: envId, projectId, threadId };

function seed<A>(atom: Atom.Atom<A>, value: unknown) {
  return vi.spyOn(atom, "read").mockReturnValue(value as A);
}

function makeSampleFrame(at = 1000): Sample {
  return {
    at,
    width: 1280,
    height: 720,
    pixels: new Uint8ClampedArray([255, 255, 255, 255]),
    file: new File([new Uint8Array([255, 216, 255, 217])], "frame.jpg", { type: "image/jpeg" }),
  };
}

function makeCaptureResult(options?: {
  frames?: Sample[];
  segments?: number;
  audioSamples?: number;
  s16le?: Uint8Array<ArrayBuffer>;
}) {
  const segmentCount = options?.segments ?? 1;
  return {
    duration: 4_000,
    frames: options?.frames ?? [makeSampleFrame()],
    clicks: [{ at: 1_500, x: 0.5, y: 0.25 }],
    segments: Array.from({ length: segmentCount }, (_, i) => ({
      start: i * 1_000,
      end: (i + 1) * 1_000,
      s16le: options?.s16le ? new Uint8Array(options.s16le) : new Uint8Array(320),
    })),
    audioSamples: options?.audioSamples ?? (segmentCount > 0 ? 16_000 : 0),
    failed: false,
    limited: false,
    audioLimited: false,
    video: undefined,
  };
}

function setupHarness(options?: {
  localVoiceSupported?: boolean;
  macLocalVoiceSupported?: boolean;
  modelSelection?: ModelSelection;
  audioChoice?:
    | "off"
    | {
        readonly id: string;
        readonly destination:
          | { readonly kind: "device" }
          | { readonly kind: "environment"; readonly environmentId: EnvironmentId }
          | {
              readonly kind: "cloud";
              readonly environmentId: EnvironmentId;
              readonly provider: "openai";
            };
      }
    | null;
  audioGrant?: {
    readonly id: string;
    readonly destination: {
      readonly kind: "cloud";
      readonly environmentId: EnvironmentId;
      readonly provider: "openai";
    };
  } | null;
  appleSpeech?: {
    readonly supportedLocales: () => Promise<readonly string[]>;
    readonly prepare: (
      locale: string,
    ) => Promise<
      | { readonly ok: true; readonly value: string }
      | { readonly ok: false; readonly code: "unavailable" | "unsupported-locale" | "failed" }
    >;
    readonly transcribe: (input: {
      readonly locale: string;
      readonly pcm: Uint8Array;
    }) => Promise<
      | { readonly ok: true; readonly value: string }
      | { readonly ok: false; readonly code: "unavailable" | "unsupported-locale" | "failed" }
    >;
  };
}) {
  const stack = new DisposableStack();
  const registry = AtomRegistry.make();
  window.localStorage.clear();
  const initialChoice = options?.audioChoice ?? options?.audioGrant ?? null;
  if (initialChoice) {
    window.localStorage.setItem(VOICE_AUDIO_GRANT_STORAGE_KEY, JSON.stringify(initialChoice));
  }
  stack.defer(() => window.localStorage.clear());

  if (options?.appleSpeech) {
    const previousDescriptor = Object.getOwnPropertyDescriptor(window, "desktopBridge");
    const previousBridge = window.desktopBridge;
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      writable: true,
      value: {
        ...previousBridge,
        appleSpeech: options.appleSpeech,
        getPreferredSystemLanguages: () => ["en-US"],
      },
    });
    stack.defer(() => {
      if (previousDescriptor) {
        Object.defineProperty(window, "desktopBridge", previousDescriptor);
      } else {
        Reflect.deleteProperty(window, "desktopBridge");
      }
    });
  }

  const permittedAtom = Atom.make(true);
  stack.use(
    vi.spyOn(serverEnvironment.projectHubFeedback, "permissionAtom").mockReturnValue(permittedAtom),
  );
  stack.use(
    seed(environmentCatalog.catalogValueAtom, {
      isReady: true,
      entries: new Map([
        [envId, { enabled: true, target: { _tag: "PrimaryConnectionTarget", label: "Devbox" } }],
        [
          macEnvId,
          { enabled: true, target: { _tag: "PrimaryConnectionTarget", label: "MacBook Pro" } },
        ],
      ]),
    }),
  );
  stack.use(
    seed(hubDiscoveryAtom, {
      shell: { kind: "one", ref: { environmentId: envId, projectId } },
      hubs: [
        {
          project: { id: projectId, environmentId: envId, title: "Project Hub" },
          summary: { projectId, enabled: true, coordinatorThreadId: threadId },
        },
      ],
      hubFirst: true,
      failed: [],
    }),
  );
  stack.use(
    seed(environmentPresentations.presentationAtom(envId), {
      environmentId: envId,
      connection: { phase: "connected" },
      entry: { target: { _tag: "PrimaryConnectionTarget", label: "Devbox" } },
      serverConfig: {
        environment: {
          capabilities: {
            feedbackV2: true,
            voiceTranscription: options?.localVoiceSupported ?? true,
          },
        },
      },
    }),
  );
  stack.use(
    seed(environmentPresentations.presentationAtom(macEnvId), {
      environmentId: macEnvId,
      connection: { phase: "connected" },
      entry: { target: { _tag: "PrimaryConnectionTarget", label: "MacBook Pro" } },
      serverConfig: {
        environment: {
          capabilities: {
            feedbackV2: true,
            voiceTranscription: options?.macLocalVoiceSupported ?? true,
            cloudVoiceTranscription: true,
          },
        },
      },
    }),
  );
  stack.use(
    seed(environmentThreadShells.visibleThreadShellsAtom, [
      {
        id: threadId,
        environmentId: envId,
        projectId,
        title: "Coordinator",
        archivedAt: null,
        modelSelection: options?.modelSelection ?? {
          instanceId: ProviderInstanceId.make("devReplay"),
          model: "showcase",
        },
      },
    ]),
  );

  const capture = vi.fn<NonNullable<FeedbackRecorderDeps["capture"]>>();
  const readPreparedConnection =
    vi.fn<NonNullable<FeedbackRecorderDeps["readPreparedConnection"]>>();
  const runEnvironmentSpeech = vi.fn<() => Promise<{ readonly text: string }>>();
  const uploadFeedbackFrame = vi
    .fn<NonNullable<FeedbackRecorderDeps["uploadFeedbackFrame"]>>()
    .mockResolvedValue("pending-frame-1.jpg");
  const sendFeedback = vi
    .fn<NonNullable<FeedbackRecorderDeps["sendFeedback"]>>()
    .mockImplementation(async ({ input }: { input: ProjectHubFeedbackInput }) => ({
      _tag: "Success" as const,
      value: input.action === "send",
    }));

  const deps: FeedbackRecorderDeps = {
    capture,
    readPreparedConnection,
    runEnvironmentSpeech: (() => runEnvironmentSpeech()) as NonNullable<
      FeedbackRecorderDeps["runEnvironmentSpeech"]
    >,
    uploadFeedbackFrame,
    sendFeedback,
  };

  return {
    registry,
    deps,
    capture,
    readPreparedConnection,
    runEnvironmentSpeech,
    uploadFeedbackFrame,
    sendFeedback,
    [Symbol.dispose]: () => stack.dispose(),
  };
}

async function startAndStopRecording(
  screen: Awaited<ReturnType<typeof render>>,
  capture: ReturnType<typeof vi.fn<NonNullable<FeedbackRecorderDeps["capture"]>>>,
  result = makeCaptureResult(),
) {
  capture.mockImplementationOnce(
    async (_controller: AbortController, _globalClicks: boolean, update: (m: Meter) => void) => {
      update({ seconds: 1, level: 0.4, mode: "viewport", limited: false });
      return async () => result;
    },
  );
  await userEvent.click(screen.getByRole("button", { name: "Record for agent" }));
  await userEvent.click(page.getByRole("button", { name: "Start recording" }));
  await userEvent.click(screen.getByRole("button", { name: "Stop" }));
  await expect.element(page.getByRole("heading", { name: "Review recording" })).toBeVisible();
}

describe("FeedbackButton transcription failure recovery", () => {
  it("seeds an editable note box, surfaces the connection error, and enables Send when prepared connection is missing", async () => {
    using app = setupHarness();
    app.readPreparedConnection.mockReturnValue(null);

    await using screen = await render(
      <RegistryContext.Provider value={app.registry}>
        <FeedbackHost target={target} deps={app.deps}>
          <FeedbackButton {...target} />
        </FeedbackHost>
      </RegistryContext.Provider>,
    );

    await startAndStopRecording(screen, app.capture);

    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Transcription failed: Connection to this environment is not ready.");
    await expect
      .element(page.getByRole("button", { name: "Retry transcription" }))
      .toBeInTheDocument();
    await expect
      .element(
        page.getByText(
          "Check Settings → Voice, type a note above, or send the captured frames as-is.",
        ),
      )
      .toBeInTheDocument();

    const noteBox = page.getByRole("textbox");
    await expect.element(noteBox).toBeVisible();
    await expect.element(noteBox).toHaveValue("");

    const sendButton = page.getByRole("button", { name: "Send" });
    await expect.element(sendButton).toBeEnabled();

    await userEvent.click(sendButton);
    await expect.element(page.getByText("Sent")).toBeVisible();

    expect(app.uploadFeedbackFrame).toHaveBeenCalledOnce();
    expect(app.sendFeedback).toHaveBeenCalledTimes(2);
    const sendPayload = app.sendFeedback.mock.calls[1]![0].input;
    expect(sendPayload.action).toBe("send");
    expect(sendPayload.images).toBe(true);
    expect("version" in sendPayload.brief && sendPayload.brief.frames).toHaveLength(1);
  });

  it("surfaces the real thrown STT error, enables Send with frames, and supports Retry transcription", async () => {
    using app = setupHarness({
      audioGrant: {
        id: "grant-1",
        destination: { kind: "cloud", environmentId: envId, provider: "openai" },
      },
    });
    app.readPreparedConnection.mockReturnValue({
      environmentId: envId,
      httpBaseUrl: "http://127.0.0.1:3773",
      target: { _tag: "PrimaryConnectionTarget" },
    } as never);
    app.runEnvironmentSpeech.mockRejectedValueOnce(
      new VoiceTranscriptionError({
        code: "transcription-failed",
        message: new CloudSpeechError({ provider: "openai", reason: "missing-key" }).message,
      }),
    );

    await using screen = await render(
      <RegistryContext.Provider value={app.registry}>
        <FeedbackHost target={target} deps={app.deps}>
          <FeedbackButton {...target} />
        </FeedbackHost>
      </RegistryContext.Provider>,
    );

    await startAndStopRecording(screen, app.capture);

    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Transcription failed: Add your OpenAI API key in Settings → Voice.");
    await expect.element(page.getByRole("textbox")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Send" })).toBeEnabled();

    app.runEnvironmentSpeech.mockResolvedValueOnce({ text: "Align the header controls" });
    await userEvent.click(page.getByRole("button", { name: "Retry transcription" }));

    await expect.element(page.getByRole("textbox")).toHaveValue("Align the header controls");
    expect(page.getByRole("alert").query()).toBeNull();

    await userEvent.click(page.getByRole("button", { name: "Send" }));
    await expect.element(page.getByText("Sent")).toBeVisible();
  });

  it("surfaces local speech unavailability and allows sending frames as-is", async () => {
    using app = setupHarness({ localVoiceSupported: false });
    app.readPreparedConnection.mockReturnValue({
      environmentId: envId,
      httpBaseUrl: "http://127.0.0.1:3773",
      target: { _tag: "PrimaryConnectionTarget" },
    } as never);
    app.runEnvironmentSpeech.mockRejectedValueOnce(
      new EnvironmentRequestInvalidError({
        code: "invalid_request",
        reason: "speech_unavailable",
        traceId: "trace-unavail",
      }),
    );

    await using screen = await render(
      <RegistryContext.Provider value={app.registry}>
        <FeedbackHost target={target} deps={app.deps}>
          <FeedbackButton {...target} />
        </FeedbackHost>
      </RegistryContext.Provider>,
    );

    await startAndStopRecording(screen, app.capture);

    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent(
        "Transcription failed: Local speech transcription is not available on this environment. Configure a cloud provider in Settings → Voice.",
      );
    await expect.element(page.getByRole("button", { name: "Send" })).toBeEnabled();

    await userEvent.click(page.getByRole("button", { name: "Send" }));
    await expect.element(page.getByText("Sent")).toBeVisible();
  });

  it("disables Send when all frames are removed and transcript is empty, then re-enables when a note is typed", async () => {
    using app = setupHarness();
    app.readPreparedConnection.mockReturnValue(null);

    await using screen = await render(
      <RegistryContext.Provider value={app.registry}>
        <FeedbackHost target={target} deps={app.deps}>
          <FeedbackButton {...target} />
        </FeedbackHost>
      </RegistryContext.Provider>,
    );

    await startAndStopRecording(screen, app.capture);

    const sendButton = page.getByRole("button", { name: "Send" });
    await expect.element(sendButton).toBeEnabled();

    await userEvent.click(page.getByRole("button", { name: "Remove" }));
    await expect.element(sendButton).toBeDisabled();
    await expect
      .element(page.getByText("Check Settings → Voice or type a note above before sending."))
      .toBeInTheDocument();

    await userEvent.type(page.getByRole("textbox"), "Button stays grayed out after failure");
    await expect.element(sendButton).toBeEnabled();

    await userEvent.click(sendButton);
    await expect.element(page.getByText("Sent")).toBeVisible();
    expect(app.uploadFeedbackFrame).not.toHaveBeenCalled();
  });

  it("keeps Send disabled and shows the text-only hint for non-image models even when frames exist", async () => {
    using app = setupHarness({
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.3-codex-spark",
      },
    });
    app.readPreparedConnection.mockReturnValue(null);

    await using screen = await render(
      <RegistryContext.Provider value={app.registry}>
        <FeedbackHost target={target} deps={app.deps}>
          <FeedbackButton {...target} />
        </FeedbackHost>
      </RegistryContext.Provider>,
    );

    await startAndStopRecording(screen, app.capture);

    await expect.element(page.getByText("Images omitted for this model.")).toBeVisible();
    await expect
      .element(page.getByText("Check Settings → Voice or type a note above before sending."))
      .toBeInTheDocument();
    const sendButton = page.getByRole("button", { name: "Send" });
    await expect.element(sendButton).toBeDisabled();

    await userEvent.type(page.getByRole("textbox"), "Fix the text-only model flow");
    await expect.element(sendButton).toBeEnabled();

    await userEvent.click(sendButton);
    await expect.element(page.getByText("Sent")).toBeVisible();
    expect(app.uploadFeedbackFrame).not.toHaveBeenCalled();
    const sendPayload = app.sendFeedback.mock.calls[1]![0].input;
    expect(sendPayload.images).toBe(false);
  });

  it("preserves user-typed notes when Retry succeeds and shows the updated retry destination", async () => {
    using app = setupHarness({ localVoiceSupported: false });
    app.readPreparedConnection.mockReturnValue({
      environmentId: envId,
      httpBaseUrl: "http://127.0.0.1:3773",
      target: { _tag: "PrimaryConnectionTarget" },
    } as never);
    app.runEnvironmentSpeech.mockRejectedValueOnce(
      new EnvironmentRequestInvalidError({
        code: "invalid_request",
        reason: "speech_unavailable",
        traceId: "trace-retry-preserve",
      }),
    );

    await using screen = await render(
      <RegistryContext.Provider value={app.registry}>
        <FeedbackHost target={target} deps={app.deps}>
          <FeedbackButton {...target} />
        </FeedbackHost>
      </RegistryContext.Provider>,
    );

    await startAndStopRecording(screen, app.capture);

    await userEvent.type(page.getByRole("textbox"), "Keep this manual note");

    chooseAudioDestination({ kind: "cloud", environmentId: envId, provider: "openai" });
    const pendingRetry = Promise.withResolvers<{ readonly text: string }>();
    app.runEnvironmentSpeech.mockImplementationOnce(() => pendingRetry.promise);

    await userEvent.click(page.getByRole("button", { name: "Retry transcription" }));
    await expect.element(page.getByText("Transcribing on OpenAI via Devbox…")).toBeVisible();

    pendingRetry.resolve({ text: "Spoken retry transcript" });
    await expect.element(page.getByRole("heading", { name: "Review recording" })).toBeVisible();
    await expect
      .element(page.getByRole("textbox"))
      .toHaveValue("Keep this manual note\nSpoken retry transcript");
    expect(page.getByRole("alert").query()).toBeNull();
  });

  it("transcribes with Apple Speech on Desktop when recording for a remote Hub", async () => {
    const s16 = new Int16Array([0, 16384, -16384, 32767]);
    const supportedLocales = vi.fn(async () => ["en-US"]);
    const prepare = vi.fn(async (locale: string) => ({ ok: true as const, value: locale }));
    const transcribe = vi.fn(
      async (_input: { readonly locale: string; readonly pcm: Uint8Array }) => ({
        ok: true as const,
        value: "Transcribed on Mac via Apple Speech",
      }),
    );

    using app = setupHarness({
      localVoiceSupported: false,
      audioChoice: { id: "grant-apple", destination: { kind: "device" } },
      appleSpeech: { supportedLocales, prepare, transcribe },
    });

    await using screen = await render(
      <RegistryContext.Provider value={app.registry}>
        <FeedbackHost target={target} deps={app.deps}>
          <FeedbackButton {...target} />
        </FeedbackHost>
      </RegistryContext.Provider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Record for agent" }));
    await expect
      .element(page.getByText(/mic audio is transcribed on this Mac with Apple Speech/))
      .toBeVisible();

    app.capture.mockImplementationOnce(
      async (_controller: AbortController, _globalClicks: boolean, update: (m: Meter) => void) => {
        update({ seconds: 1, level: 0.4, mode: "display", limited: false });
        return async () => makeCaptureResult({ s16le: new Uint8Array(s16.buffer) });
      },
    );
    await userEvent.click(page.getByRole("button", { name: "Start recording" }));
    await userEvent.click(page.getByRole("button", { name: "Stop" }));

    await expect.element(page.getByRole("heading", { name: "Review recording" })).toBeVisible();
    await expect
      .element(page.getByRole("textbox"))
      .toHaveValue("Transcribed on Mac via Apple Speech");
    expect(page.getByRole("alert").query()).toBeNull();
    expect(app.readPreparedConnection).not.toHaveBeenCalled();
    expect(app.runEnvironmentSpeech).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledWith("en-US");
    expect(transcribe).toHaveBeenCalledOnce();
    const sent = transcribe.mock.calls[0]![0];
    expect(sent.locale).toBe("en-US");
    // 16-bit PCM (8 bytes) widened to Float32 PCM (16 bytes) for Apple Speech.
    expect(sent.pcm.byteLength).toBe(16);
    const floats = new Float32Array(sent.pcm.buffer, sent.pcm.byteOffset, 4);
    expect(floats[0]).toBe(0);
    expect(floats[1]).toBeCloseTo(0.5, 4);
    expect(floats[2]).toBeCloseTo(-0.5, 4);
  });

  it("routes cloud transcription to the configured environment when different from the target Hub", async () => {
    using app = setupHarness({
      localVoiceSupported: false,
      audioChoice: {
        id: "grant-cloud-mac",
        destination: { kind: "cloud", environmentId: macEnvId, provider: "openai" },
      },
    });
    app.readPreparedConnection.mockImplementation((id) =>
      id === macEnvId
        ? ({
            environmentId: macEnvId,
            httpBaseUrl: "http://127.0.0.1:3773",
            target: { _tag: "PrimaryConnectionTarget" },
          } as never)
        : null,
    );
    app.runEnvironmentSpeech.mockResolvedValueOnce({ text: "Transcribed via Mac OpenAI" });

    await using screen = await render(
      <RegistryContext.Provider value={app.registry}>
        <FeedbackHost target={target} deps={app.deps}>
          <FeedbackButton {...target} />
        </FeedbackHost>
      </RegistryContext.Provider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Record for agent" }));
    await expect
      .element(page.getByText(/mic audio goes to OpenAI via MacBook Pro for transcription/))
      .toBeVisible();

    app.capture.mockImplementationOnce(
      async (_controller: AbortController, _globalClicks: boolean, update: (m: Meter) => void) => {
        update({ seconds: 1, level: 0.4, mode: "display", limited: false });
        return async () => makeCaptureResult();
      },
    );
    await userEvent.click(page.getByRole("button", { name: "Start recording" }));
    await userEvent.click(page.getByRole("button", { name: "Stop" }));

    await expect.element(page.getByRole("heading", { name: "Review recording" })).toBeVisible();
    await expect.element(page.getByRole("textbox")).toHaveValue("Transcribed via Mac OpenAI");
    expect(app.readPreparedConnection).toHaveBeenCalledWith(macEnvId);
    expect(app.readPreparedConnection).not.toHaveBeenCalledWith(envId);
  });

  it("routes local transcription to the configured environment when different from the target Hub", async () => {
    using app = setupHarness({
      localVoiceSupported: false,
      audioChoice: {
        id: "grant-local-mac",
        destination: { kind: "environment", environmentId: macEnvId },
      },
    });
    app.readPreparedConnection.mockReturnValue(null);

    await using screen = await render(
      <RegistryContext.Provider value={app.registry}>
        <FeedbackHost target={target} deps={app.deps}>
          <FeedbackButton {...target} />
        </FeedbackHost>
      </RegistryContext.Provider>,
    );

    await startAndStopRecording(screen, app.capture);

    expect(app.readPreparedConnection).toHaveBeenCalledWith(macEnvId);
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Transcription failed: Connection to MacBook Pro is not ready.");
  });

  it("does not transmit audio when voice transcription is turned off and allows retry after enabling", async () => {
    using app = setupHarness({ audioChoice: "off" });
    app.readPreparedConnection.mockReturnValue({
      environmentId: envId,
      httpBaseUrl: "http://127.0.0.1:3773",
      target: { _tag: "PrimaryConnectionTarget" },
    } as never);

    await using screen = await render(
      <RegistryContext.Provider value={app.registry}>
        <FeedbackHost target={target} deps={app.deps}>
          <FeedbackButton {...target} />
        </FeedbackHost>
      </RegistryContext.Provider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Record for agent" }));
    await expect
      .element(page.getByText(/Voice transcription is turned off in Settings → Voice\./))
      .toBeVisible();

    app.capture.mockImplementationOnce(
      async (_controller: AbortController, _globalClicks: boolean, update: (m: Meter) => void) => {
        update({ seconds: 1, level: 0.4, mode: "viewport", limited: false });
        return async () => makeCaptureResult();
      },
    );
    await userEvent.click(page.getByRole("button", { name: "Start recording" }));
    await userEvent.click(page.getByRole("button", { name: "Stop" }));

    await expect.element(page.getByRole("heading", { name: "Review recording" })).toBeVisible();
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Voice transcription is turned off in Settings → Voice.");
    expect(app.runEnvironmentSpeech).not.toHaveBeenCalled();

    chooseAudioDestination({ kind: "cloud", environmentId: envId, provider: "openai" });
    app.runEnvironmentSpeech.mockResolvedValueOnce({ text: "Now enabled" });
    await userEvent.click(page.getByRole("button", { name: "Retry transcription" }));

    await expect.element(page.getByRole("textbox")).toHaveValue("Now enabled");
    expect(page.getByRole("alert").query()).toBeNull();
  });

  it("shows actionable alerts for missing mic audio, silent recording, and empty STT response with retry", async () => {
    using app = setupHarness();
    app.readPreparedConnection.mockReturnValue({
      environmentId: envId,
      httpBaseUrl: "http://127.0.0.1:3773",
      target: { _tag: "PrimaryConnectionTarget" },
    } as never);

    await using screen = await render(
      <RegistryContext.Provider value={app.registry}>
        <FeedbackHost target={target} deps={app.deps}>
          <FeedbackButton {...target} />
        </FeedbackHost>
      </RegistryContext.Provider>,
    );

    // 1. 0 samples captured from microphone
    await startAndStopRecording(
      screen,
      app.capture,
      makeCaptureResult({ segments: 0, audioSamples: 0 }),
    );
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent(
        "No microphone audio was captured. Check microphone access and Settings → Voice.",
      );
    await userEvent.click(page.getByRole("button", { name: "Discard" }));

    // 2. Audio samples captured but silent (0 speech segments)
    await startAndStopRecording(
      screen,
      app.capture,
      makeCaptureResult({ segments: 0, audioSamples: 16_000 }),
    );
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent(
        "No speech was detected in this recording. Check your microphone in Settings → Voice, or add a note.",
      );
    await userEvent.click(page.getByRole("button", { name: "Discard" }));

    // 3. Segment sent to STT but returned empty text -> keeps segments for Retry
    app.runEnvironmentSpeech.mockResolvedValueOnce({ text: "   " });
    await startAndStopRecording(screen, app.capture, makeCaptureResult({ segments: 1 }));
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent(
        "Transcription returned no words. Check your microphone or voice destination in Settings → Voice, or retry.",
      );
    app.runEnvironmentSpeech.mockResolvedValueOnce({ text: "Recovered transcript" });
    await userEvent.click(page.getByRole("button", { name: "Retry transcription" }));
    await expect.element(page.getByRole("textbox")).toHaveValue("Recovered transcript");
    expect(page.getByRole("alert").query()).toBeNull();
  });

  it("blocks audio upload when voice transcription is switched Off mid-recording from an unset choice", async () => {
    using app = setupHarness({ audioChoice: null });
    app.readPreparedConnection.mockReturnValue({
      environmentId: envId,
      httpBaseUrl: "http://127.0.0.1:3773",
      target: { _tag: "PrimaryConnectionTarget" },
    } as never);

    await using screen = await render(
      <RegistryContext.Provider value={app.registry}>
        <FeedbackHost target={target} deps={app.deps}>
          <FeedbackButton {...target} />
        </FeedbackHost>
      </RegistryContext.Provider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Record for agent" }));
    app.capture.mockImplementationOnce(
      async (_controller: AbortController, _globalClicks: boolean, update: (m: Meter) => void) => {
        update({ seconds: 1, level: 0.4, mode: "viewport", limited: false });
        return async () => makeCaptureResult();
      },
    );
    await userEvent.click(page.getByRole("button", { name: "Start recording" }));

    chooseAudioDestination(null);
    await userEvent.click(page.getByRole("button", { name: "Stop" }));

    await expect.element(page.getByRole("heading", { name: "Review recording" })).toBeVisible();
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent(
        "Transcription failed: Voice destination changed during transcription. Retry to use the updated destination.",
      );
    expect(app.runEnvironmentSpeech).not.toHaveBeenCalled();
  });
});
