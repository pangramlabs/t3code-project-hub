import {
  makeCapturingCodexAdapter,
  type CapturedTurn,
} from "../../testkit/CapturingCodexAdapter.ts";
import * as Ref from "effect/Ref";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import {
  makeThread,
  threadCreatedEvent,
  TEST_MODEL_SELECTION,
} from "../../testkit/PersistenceFixtures.ts";
import { layerWithRegistry } from "../../testkit/ProviderReplayHarness.ts";
import { recordPendingUploadOwner } from "../assets/AttachmentUpload.ts";
import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { createPendingAttachmentId } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { layerFromAdapters } from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { layerMemory } from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import { deliverFeedback } from "./FeedbackService.ts";

const runtime = layerWithRegistry(
  { name: "feedback" },
  layerFromAdapters([
    makeCapturingCodexAdapter(Ref.makeUnsafe<ReadonlyArray<CapturedTurn>>([]), {
      response: "ok",
      modelSelection: TEST_MODEL_SELECTION,
    }),
  ]),
  { databaseLayer: layerMemory, runEffectWorker: false },
).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "feedback-" })),
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
);
const setup = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const threadId = ThreadId.make("target");
  const thread = makeThread(threadId, now);
  const sink = yield* EventSinkV2;
  yield* sink.write({ events: [threadCreatedEvent("feedback:created", thread, now)] });
  const deliver = (action: "check" | "send", projectId = thread.projectId) =>
    deliverFeedback(
      {
        threadId,
        projectId,
        action,
        deliveryId: "7f2c9644-feb5-409e-ad33-da686e322502",
        images: false,
        brief: {
          change: "Align",
          notes: "Off centre",
          expected: "Centred",
          caption: "Blue button",
          width: 50,
          height: 50,
          marks: [],
        },
      },
      { isEnabled: () => Effect.succeed(true) },
      "session",
      "unused",
    );
  const threads = yield* ThreadManagementService;
  return { thread, deliver, read: threads.getThreadRecords(threadId, ["messages"]) };
});
it.effect("reconciles a lost acknowledgement before a retry", () =>
  Effect.gen(function* () {
    const { deliver, read } = yield* setup;
    expect(yield* deliver("check")).toBe(false);
    yield* deliver("send");
    expect(yield* deliver("check")).toBe(true);
    yield* deliver("send");
    expect((yield* read).messages).toHaveLength(1);
  }).pipe(Effect.provide(runtime)),
);
it.effect("rejects another project's thread before dispatch", () =>
  Effect.gen(function* () {
    const { deliver, read } = yield* setup;
    expect(yield* Effect.isFailure(deliver("send", ProjectId.make("other")))).toBe(true);
    expect((yield* read).messages).toHaveLength(0);
  }).pipe(Effect.provide(runtime)),
);
it.effect("sends captions without attachments to text recipients", () =>
  Effect.gen(function* () {
    const { deliver, read } = yield* setup;
    yield* deliver("send");
    const message = (yield* read).messages[0];
    expect(message?.text).toContain("(not attached)");
    expect(message).toMatchObject({
      text: expect.stringContaining("Blue button"),
      attachments: [],
    });
  }).pipe(Effect.provide(runtime)),
);

it.effect("queues concurrent recording retries only once", () =>
  Effect.gen(function* () {
    const { thread, read } = yield* setup;
    const send = deliverFeedback(
      {
        threadId: thread.id,
        projectId: thread.projectId,
        action: "send",
        deliveryId: "7f2c9644-feb5-409e-ad33-da686e322503",
        images: false,
        brief: {
          version: 2,
          modelSelection: thread.modelSelection,
          duration: 1000,
          phrases: [{ start: 0, end: 1000, text: "Please keep this row still." }],
          frames: [],
          clicks: [],
        },
      },
      { isEnabled: () => Effect.succeed(true) },
      "session",
      "unused",
    );
    yield* Effect.all([send, send], { concurrency: 2 });
    expect((yield* read).messages).toHaveLength(1);
  }).pipe(Effect.provide(runtime)),
);

it.effect("accepts long recordings over one hour with >16 KB transcript markdown", () =>
  Effect.gen(function* () {
    const { thread, read } = yield* setup;
    const phrases = Array.from({ length: 120 }, (_, i) => ({
      start: i * 32_000,
      end: i * 32_000 + 20_000,
      text: `Spoken segment ${i + 1}: ${"feedback ".repeat(25)}`.trim(),
    }));
    const clicks = Array.from({ length: 80 }, (_, i) => ({
      at: i * 45_000 + 5_000,
      x: 0.25,
      y: 0.75,
    }));
    const accepted = yield* deliverFeedback(
      {
        threadId: thread.id,
        projectId: thread.projectId,
        action: "send",
        deliveryId: "7f2c9644-feb5-409e-ad33-da686e322504",
        images: false,
        brief: {
          version: 2,
          modelSelection: thread.modelSelection,
          duration: 3_900_000,
          phrases,
          clicks,
          frames: [],
        },
      },
      { isEnabled: () => Effect.succeed(true) },
      "session",
      "unused",
    );
    expect(accepted).toBe(true);
    const messages = (yield* read).messages;
    expect(messages).toHaveLength(1);
    expect(new TextEncoder().encode(messages[0]!.text).length).toBeGreaterThan(16_384);
    expect(messages[0]!.text).toContain("1:03:28.000");
  }).pipe(Effect.provide(runtime)),
);

// Minimal valid JPEG header (SOI + SOF0 1280x720 + EOI) for frame attachment verification.
const MINIMAL_JPEG_1280x720 = new Uint8Array([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0xd0, 0x05, 0x00, 0xff, 0xd9,
]);

it.effect("accepts a frame-only recording brief with images when narration is empty", () =>
  Effect.gen(function* () {
    const { thread, read } = yield* setup;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const attachmentId = createPendingAttachmentId(".jpg");
    const attachmentPath = resolveAttachmentRelativePath({
      attachmentsDir,
      relativePath: `${attachmentId}.jpg`,
    })!;
    yield* fs.makeDirectory(attachmentsDir, { recursive: true });
    yield* fs.writeFile(attachmentPath, MINIMAL_JPEG_1280x720);
    recordPendingUploadOwner({
      attachmentsDir,
      attachmentId,
      owner: "session",
      nowMs: yield* Clock.currentTimeMillis,
    });

    const accepted = yield* deliverFeedback(
      {
        threadId: thread.id,
        projectId: thread.projectId,
        action: "send",
        deliveryId: "7f2c9644-feb5-409e-ad33-da686e322506",
        images: true,
        brief: {
          version: 2,
          modelSelection: thread.modelSelection,
          duration: 3_000,
          phrases: [{ start: 0, end: 3_000, text: "" }],
          clicks: [{ at: 1_500, x: 0.4, y: 0.6 }],
          frames: [
            {
              at: 1_000,
              width: 1280,
              height: 720,
              sizeBytes: MINIMAL_JPEG_1280x720.byteLength,
              attachmentId,
            },
          ],
        },
      },
      { isEnabled: () => Effect.succeed(true) },
      "session",
      attachmentsDir,
    );
    expect(accepted).toBe(true);
    const messages = (yield* read).messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]!.text).toContain("(no audio transcript)");
    expect(messages[0]!.text).toContain("00:01.000 · F01.jpg · scene");
    expect(messages[0]!.text).toContain("00:01.500 · click 1 at (0.400, 0.600)");
    expect(messages[0]!.text).not.toContain("quote 1");
    expect(messages[0]!.attachments).toHaveLength(1);
  }).pipe(Effect.provide(runtime)),
);

it.effect("rejects a frame-only recording brief without text when images is false", () =>
  Effect.gen(function* () {
    const { thread, read } = yield* setup;
    const failed = yield* Effect.isFailure(
      deliverFeedback(
        {
          threadId: thread.id,
          projectId: thread.projectId,
          action: "check",
          deliveryId: "7f2c9644-feb5-409e-ad33-da686e322508",
          images: false,
          brief: {
            version: 2,
            modelSelection: thread.modelSelection,
            duration: 3_000,
            phrases: [{ start: 0, end: 3_000, text: "   " }],
            clicks: [{ at: 1_500, x: 0.4, y: 0.6 }],
            frames: [{ at: 1_000, width: 1280, height: 720, sizeBytes: 12_345 }],
          },
        },
        { isEnabled: () => Effect.succeed(true) },
        "session",
        "unused",
      ),
    );
    expect(failed).toBe(true);
    expect((yield* read).messages).toHaveLength(0);
  }).pipe(Effect.provide(runtime)),
);

it.effect("rejects a completely empty recording brief with 0 frames and no text", () =>
  Effect.gen(function* () {
    const { thread, read } = yield* setup;
    const failed = yield* Effect.isFailure(
      deliverFeedback(
        {
          threadId: thread.id,
          projectId: thread.projectId,
          action: "check",
          deliveryId: "7f2c9644-feb5-409e-ad33-da686e322507",
          images: false,
          brief: {
            version: 2,
            modelSelection: thread.modelSelection,
            duration: 3_000,
            phrases: [{ start: 0, end: 3_000, text: "   " }],
            clicks: [],
            frames: [],
          },
        },
        { isEnabled: () => Effect.succeed(true) },
        "session",
        "unused",
      ),
    );
    expect(failed).toBe(true);
    expect((yield* read).messages).toHaveLength(0);
  }).pipe(Effect.provide(runtime)),
);

it.effect("rejects recordings whose rendered markdown exceeds the turn input limit on check", () =>
  Effect.gen(function* () {
    const { thread, read } = yield* setup;
    const phrases = Array.from({ length: 12 }, (_, i) => ({
      start: i * 10_000,
      end: i * 10_000 + 9_000,
      text: "x".repeat(10_000),
    }));
    const failed = yield* Effect.isFailure(
      deliverFeedback(
        {
          threadId: thread.id,
          projectId: thread.projectId,
          action: "check",
          deliveryId: "7f2c9644-feb5-409e-ad33-da686e322505",
          images: false,
          brief: {
            version: 2,
            modelSelection: thread.modelSelection,
            duration: 120_000,
            phrases,
            clicks: [],
            frames: [],
          },
        },
        { isEnabled: () => Effect.succeed(true) },
        "session",
        "unused",
      ),
    );
    expect(failed).toBe(true);
    expect((yield* read).messages).toHaveLength(0);
  }).pipe(Effect.provide(runtime)),
);
