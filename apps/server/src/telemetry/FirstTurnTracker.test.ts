import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import { RunId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import * as FirstTurnTracker from "./FirstTurnTracker.ts";
import * as ProviderUsageAnalytics from "./ProviderUsageAnalytics.ts";

interface RecordedEvent {
  readonly event: string;
  readonly properties: Readonly<Record<string, unknown>> | undefined;
}

const makeTestLayer = (
  recorded: Array<RecordedEvent>,
  options?: {
    readonly isEnabled?: () => boolean;
    readonly sqlLayer?: Layer.Layer<SqlClient.SqlClient>;
  },
) => {
  const analyticsLayer = Layer.succeed(
    AnalyticsService.AnalyticsService,
    makeTestAnalytics((event, properties) =>
      Effect.sync(() => {
        if (options?.isEnabled && !options.isEnabled()) {
          return false;
        }
        recorded.push({ event, properties });
        return true;
      }),
    ),
  );
  const baseDeps = Layer.mergeAll(
    analyticsLayer,
    ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-first-turn-" }),
  );
  const deps = options?.sqlLayer ? Layer.merge(baseDeps, options.sqlLayer) : baseDeps;
  return FirstTurnTracker.layer.pipe(Layer.provide(deps));
};

const makeStubSqlLayer = (
  handler: () => Effect.Effect<
    ReadonlyArray<{ readonly count: number }>,
    { readonly _tag: string }
  >,
) => Layer.succeed(SqlClient.SqlClient, (() => handler()) as unknown as SqlClient.SqlClient);

it.layer(NodeServices.layer)("FirstTurnTracker", (it) => {
  it.effect(
    "tracks the exact started runId through completion and strips non-enum keys and values",
    () =>
      Effect.gen(function* () {
        const recorded: Array<RecordedEvent> = [];
        const run1 = RunId.make("run-first-1");
        const run2 = RunId.make("run-later-2");
        const layer = makeTestLayer(recorded);
        yield* Effect.gen(function* () {
          const tracker = yield* FirstTurnTracker.FirstTurnTracker;
          yield* tracker.recordTurnStarted({
            runId: run1,
            properties: {
              surface: "desktop",
              connectionMethod: "ssh",
              clientOs: "alice@example.com",
              threadId: "secret-thread-id",
              prompt: "do not leak",
            },
          });
          // Second run start is ignored.
          yield* tracker.recordTurnStarted({
            runId: run2,
            properties: { surface: "web", connectionMethod: "relay" },
          });
          // Completion of a different runId is ignored.
          yield* tracker.recordTurnCompleted({
            runId: run2,
            terminalStatus: "completed",
            provider: "codex",
          });
          // Completion of the tracked runId records once.
          yield* tracker.recordTurnCompleted({
            runId: run1,
            terminalStatus: "completed",
            provider: "claudeAgent",
          });
          // Duplicate settlement of the same runId is ignored.
          yield* tracker.recordTurnCompleted({
            runId: run1,
            terminalStatus: "failed",
            provider: "claudeAgent",
          });
        }).pipe(Effect.provide(layer));

        assert.deepEqual(recorded, [
          {
            event: "onboarding.first_turn.started",
            properties: { surface: "desktop", connectionMethod: "ssh" },
          },
          {
            event: "onboarding.first_turn.completed",
            properties: { terminalStatus: "completed", provider: "claudeAgent" },
          },
        ]);
      }),
  );

  it.effect(
    "settles first_turn.completed via ProviderTurnAnalytics even when the run fails before provider startup",
    () =>
      Effect.gen(function* () {
        const recorded: Array<RecordedEvent> = [];
        const run1 = RunId.make("run-prestart-fail");
        const run2 = RunId.make("run-later-ok");
        const analyticsLayer = Layer.succeed(
          AnalyticsService.AnalyticsService,
          makeTestAnalytics((event, properties) =>
            Effect.sync(() => {
              recorded.push({ event, properties });
              return true;
            }),
          ),
        );
        const firstTurnLayer = FirstTurnTracker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              analyticsLayer,
              ServerConfig.ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-first-turn-prestart-",
              }),
            ),
          ),
        );
        const providerRegistryLayer = Layer.succeed(
          ProviderRegistry.ProviderRegistry,
          ProviderRegistry.ProviderRegistry.of({
            getProviders: Effect.succeed([]),
            refresh: () => Effect.succeed([]),
            streamChanges: undefined as never,
          } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
        );
        const providerTurnLayer = ProviderUsageAnalytics.layer.pipe(
          Layer.provide(Layer.mergeAll(analyticsLayer, firstTurnLayer, providerRegistryLayer)),
        );

        yield* Effect.gen(function* () {
          const tracker = yield* FirstTurnTracker.FirstTurnTracker;
          const turnAnalytics = yield* ProviderUsageAnalytics.ProviderTurnAnalytics;
          yield* tracker.recordTurnStarted({
            runId: run1,
            properties: { surface: "web", connectionMethod: "direct" },
          });
          // Pre-provider failure: `runStarted` was never called, only `runSettled`.
          yield* turnAnalytics.runSettled({
            runId: run1,
            status: "failed",
            completedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
            childrenRunning: false,
          });
          // Later run settling must not emit a second first_turn.completed.
          yield* turnAnalytics.runSettled({
            runId: run2,
            status: "completed",
            completedAt: DateTime.makeUnsafe("2026-12-01T00:01:00.000Z"),
            childrenRunning: false,
          });
        }).pipe(Effect.provide(Layer.mergeAll(firstTurnLayer, providerTurnLayer)));

        expect(recorded).toEqual([
          {
            event: "onboarding.first_turn.started",
            properties: { surface: "web", connectionMethod: "direct" },
          },
          {
            event: "onboarding.first_turn.completed",
            properties: { terminalStatus: "failed", provider: "unknown" },
          },
        ]);
      }),
  );

  it.effect("fails closed when prior run history cannot be read or already contains runs", () =>
    Effect.gen(function* () {
      const failedReadRecorded: Array<RecordedEvent> = [];
      const failedSqlLayer = makeStubSqlLayer(() =>
        Effect.fail({ _tag: "SqliteCorruptError" } as const),
      );
      yield* Effect.gen(function* () {
        const tracker = yield* FirstTurnTracker.FirstTurnTracker;
        const runId = RunId.make("run-after-error");
        yield* tracker.recordTurnStarted({ runId, properties: { surface: "desktop" } });
        yield* tracker.recordTurnCompleted({
          runId,
          terminalStatus: "completed",
          provider: "codex",
        });
      }).pipe(Effect.provide(makeTestLayer(failedReadRecorded, { sqlLayer: failedSqlLayer })));
      expect(failedReadRecorded).toEqual([]);

      const upgradedRecorded: Array<RecordedEvent> = [];
      const existingRunsSqlLayer = makeStubSqlLayer(() => Effect.succeed([{ count: 1 }]));
      yield* Effect.gen(function* () {
        const tracker = yield* FirstTurnTracker.FirstTurnTracker;
        const runId = RunId.make("run-after-upgrade");
        yield* tracker.recordTurnStarted({ runId, properties: { surface: "desktop" } });
        yield* tracker.recordTurnCompleted({
          runId,
          terminalStatus: "completed",
          provider: "codex",
        });
      }).pipe(Effect.provide(makeTestLayer(upgradedRecorded, { sqlLayer: existingRunsSqlLayer })));
      expect(upgradedRecorded).toEqual([]);
    }),
  );

  it.effect("does not consume the milestone marker when telemetry is disabled", () =>
    Effect.gen(function* () {
      let enabled = false;
      const recorded: Array<RecordedEvent> = [];
      const layer = makeTestLayer(recorded, { isEnabled: () => enabled });
      const runDisabled = RunId.make("run-while-disabled");
      const runEnabled = RunId.make("run-while-enabled");

      yield* Effect.gen(function* () {
        const tracker = yield* FirstTurnTracker.FirstTurnTracker;
        yield* tracker.recordTurnStarted({
          runId: runDisabled,
          properties: { surface: "desktop" },
        });
        expect(recorded).toEqual([]);

        enabled = true;
        yield* tracker.recordTurnStarted({
          runId: runEnabled,
          properties: { surface: "desktop" },
        });
        yield* tracker.recordTurnCompleted({
          runId: runEnabled,
          terminalStatus: "completed",
          provider: "claudeAgent",
        });
      }).pipe(Effect.provide(layer));

      expect(recorded).toEqual([
        { event: "onboarding.first_turn.started", properties: { surface: "desktop" } },
        {
          event: "onboarding.first_turn.completed",
          properties: { terminalStatus: "completed", provider: "claudeAgent" },
        },
      ]);
    }),
  );

  it.effect(
    "buffers a fast settlement that arrives before recordTurnStarted registers the run",
    () =>
      Effect.gen(function* () {
        const recorded: Array<RecordedEvent> = [];
        const layer = makeTestLayer(recorded);
        const fastRunId = RunId.make("run-settled-before-start");

        yield* Effect.gen(function* () {
          const tracker = yield* FirstTurnTracker.FirstTurnTracker;
          yield* tracker.recordTurnCompleted({
            runId: fastRunId,
            terminalStatus: "failed",
            provider: "unknown",
          });
          expect(recorded).toEqual([]);

          yield* tracker.recordTurnStarted({
            runId: fastRunId,
            properties: { surface: "web" },
          });
        }).pipe(Effect.provide(layer));

        expect(recorded).toEqual([
          { event: "onboarding.first_turn.started", properties: { surface: "web" } },
          {
            event: "onboarding.first_turn.completed",
            properties: { terminalStatus: "failed", provider: "unknown" },
          },
        ]);
      }),
  );
});
