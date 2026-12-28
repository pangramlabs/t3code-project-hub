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

function makeCaptureResult(options?: { frames?: Sample[]; segments?: number }) {
  const segmentCount = options?.segments ?? 1;
  return {
    duration: 4_000,
    frames: options?.frames ?? [makeSampleFrame()],
    clicks: [{ at: 1_500, x: 0.5, y: 0.25 }],
    segments: Array.from({ length: segmentCount }, (_, i) => ({
      start: i * 1_000,
      end: (i + 1) * 1_000,
      s16le: new Uint8Array(320),
    })),
    failed: false,
    limited: false,
    audioLimited: false,
    video: undefined,
  };
}

function setupHarness(options?: {
  localVoiceSupported?: boolean;
  modelSelection?: ModelSelection;
  audioGrant?: {
    readonly id: string;
    readonly destination: {
      readonly kind: "cloud";
      readonly environmentId: EnvironmentId;
      readonly provider: "openai";
    };
  } | null;
}) {
  const stack = new DisposableStack();
  const registry = AtomRegistry.make();
  window.localStorage.clear();
  if (options?.audioGrant) {
    window.localStorage.setItem(VOICE_AUDIO_GRANT_STORAGE_KEY, JSON.stringify(options.audioGrant));
  }
  stack.defer(() => window.localStorage.clear());

  const permittedAtom = Atom.make(true);
  stack.use(
    vi.spyOn(serverEnvironment.projectHubFeedback, "permissionAtom").mockReturnValue(permittedAtom),
  );
  stack.use(
    seed(environmentCatalog.catalogValueAtom, {
      isReady: true,
      entries: new Map([
        [envId, { enabled: true, target: { _tag: "PrimaryConnectionTarget", label: "Devbox" } }],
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
    await expect.element(page.getByText("Transcribing on openai via Devbox…")).toBeVisible();

    pendingRetry.resolve({ text: "Spoken retry transcript" });
    await expect.element(page.getByRole("heading", { name: "Review recording" })).toBeVisible();
    await expect
      .element(page.getByRole("textbox"))
      .toHaveValue("Keep this manual note\nSpoken retry transcript");
    expect(page.getByRole("alert").query()).toBeNull();
  });
});
