import type * as NodeWorkerThreads from "node:worker_threads";
import { assert, it } from "@effect/vitest";
import { CommandId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import { vi } from "vite-plus/test";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionReplay from "../../testkit/ProjectionReplay.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const workerStatements = vi.hoisted(
  (): Array<{ readonly readOnly: boolean; readonly sql: string }> => [],
);

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class RecordedWorker extends actual.Worker {
    readonly #readOnly: boolean;
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args);
      this.#readOnly = args[1]?.workerData?.readOnly === true;
    }
    override postMessage(...args: Parameters<NodeWorkerThreads.Worker["postMessage"]>) {
      const [message] = args;
      if (typeof message === "object" && message !== null && typeof message.sql === "string") {
        workerStatements.push({ readOnly: this.#readOnly, sql: message.sql });
      }
      return super.postMessage(...args);
    }
  }
  return { ...actual, Worker: RecordedWorker };
});

const layerDatabase = SqlitePersistence.layerMemory;
const layerEventStoreProvided = EventStore.layer.pipe(Layer.provideMerge(layerDatabase));
const layerProjectionStoreProvided = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(layerDatabase),
);
const layerStoresProvided = Layer.mergeAll(
  layerDatabase,
  layerEventStoreProvided,
  layerProjectionStoreProvided,
);
const layerEventSinkProvided = EventSink.layer.pipe(Layer.provide(layerStoresProvided));
const layerEffectOutboxProvided = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
const layerCommandReceiptStoreProvided = CommandReceiptStore.layer.pipe(
  Layer.provide(layerDatabase),
);
const layerProjectionMaintenanceProvided = ProjectionMaintenance.layer.pipe(
  Layer.provide(layerDatabase),
);
const layerProjectionReplayProvided = ProjectionReplay.layer.pipe(
  Layer.provide(layerStoresProvided),
);
const layerTest = Layer.mergeAll(
  layerStoresProvided,
  layerEventSinkProvided,
  layerEffectOutboxProvided,
  layerCommandReceiptStoreProvided,
  IdAllocator.layer,
  layerProjectionMaintenanceProvided,
  layerProjectionReplayProvided,
).pipe(Layer.provide(NodeCrypto.layer));

it.layer(layerTest)("orchestration V2 foundation persistence", (it) => {
  it.effect("a copied server claims only the effects its own process enqueued", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const outboxWithBootId = (bootId: string) =>
        Effect.service(EffectOutbox.EffectOutboxV2).pipe(
          Effect.provide(EffectOutbox.layerWithBootId(bootId)),
        );
      const original = yield* outboxWithBootId("boot:original");
      const copy = yield* outboxWithBootId("boot:copy");
      const runId = RunId.make("run:foundation-copied-state");
      // The original's clock ran ahead of the copy's, so its effects look newer than the copy.
      yield* TestClock.adjust("1 minute");
      yield* original.enqueue([
        {
          id: "effect:foundation-copied-state:inherited",
          commandId: CommandId.make("command:foundation-copied-state:inherited"),
          threadId: ThreadId.make("thread:foundation-copied-state:a"),
          request: { type: "provider-runtime.continue", sourceRunId: runId, processLossCount: 0 },
        },
        {
          id: "effect:foundation-copied-state:legacy",
          commandId: CommandId.make("command:foundation-copied-state:legacy"),
          threadId: ThreadId.make("thread:foundation-copied-state:c"),
          request: { type: "provider-turn.start", runId },
        },
      ]);
      // Enqueued before effects carried a boot id.
      yield* sql`
        UPDATE orchestration_v2_effect_outbox
        SET boot_id = NULL
        WHERE effect_id = 'effect:foundation-copied-state:legacy'
      `;
      yield* copy.enqueue([
        {
          id: "effect:foundation-copied-state:own",
          commandId: CommandId.make("command:foundation-copied-state:own"),
          threadId: ThreadId.make("thread:foundation-copied-state:b"),
          request: { type: "provider-turn.start", runId },
        },
      ]);

      const claimed = yield* copy.claimNext({ workerId: "copy", ownBootOnly: true });
      assert.equal(Option.getOrUndefined(claimed)?.id, "effect:foundation-copied-state:own");
      assert.isTrue(Option.isNone(yield* copy.claimNext({ workerId: "copy", ownBootOnly: true })));
      assert.isTrue(Option.isNone(yield* copy.nextClaimableAt({ ownBootOnly: true })));
      for (const id of ["inherited", "legacy"]) {
        const inherited = yield* copy.get(`effect:foundation-copied-state:${id}`);
        assert.equal(Option.getOrUndefined(inherited)?.status, "pending");
      }
      // The owner claims everything, whichever process enqueued it.
      const adopted = [
        yield* original.claimNext({ workerId: "owner" }),
        yield* original.claimNext({ workerId: "owner" }),
      ].map((effect) => Option.getOrUndefined(effect)?.id);
      assert.sameMembers(adopted, [
        "effect:foundation-copied-state:inherited",
        "effect:foundation-copied-state:legacy",
      ]);
    }).pipe(Effect.provide(Layer.fresh(layerDatabase))),
  );
});
