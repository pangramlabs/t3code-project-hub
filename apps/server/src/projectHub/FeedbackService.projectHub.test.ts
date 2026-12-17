import {
  makeCapturingCodexAdapter,
  type CapturedTurn,
} from "../../testkit/CapturingCodexAdapter.ts";
import * as Ref from "effect/Ref";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  makeThread,
  threadCreatedEvent,
  TEST_MODEL_SELECTION,
} from "../../testkit/PersistenceFixtures.ts";
import { layerWithRegistry } from "../../testkit/ProviderReplayHarness.ts";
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
