/**
 * Emits `onboarding.first_turn.started` and `onboarding.first_turn.completed` at most once
 * per install without requiring any database schema migration.
 *
 * @module FirstTurnTracker
 */
import type { AnalyticsTurnTerminalStatus } from "@t3tools/contracts/analytics";
import {
  ClientConnectionMethod,
  ClientDeviceType,
  ClientOs,
  ClientSurface,
  ClientWebDeployment,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as AnalyticsService from "./AnalyticsService.ts";

const MILESTONES_FILENAME = "telemetry-milestones.json";

const MilestoneStateSchema = Schema.Struct({
  firstTurnStarted: Schema.Boolean,
  firstTurnCompleted: Schema.Boolean,
  trackedRunId: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
interface MilestoneState {
  readonly firstTurnStarted: boolean;
  readonly firstTurnCompleted: boolean;
  readonly trackedRunId: string | null;
}

const decodeMilestones = Schema.decodeUnknownOption(Schema.fromJsonString(MilestoneStateSchema));
const encodeMilestones = Schema.encodeSync(Schema.fromJsonString(MilestoneStateSchema));

const isClientSurface = Schema.is(ClientSurface);
const isClientConnectionMethod = Schema.is(ClientConnectionMethod);
const isClientOs = Schema.is(ClientOs);
const isClientDeviceType = Schema.is(ClientDeviceType);
const isClientWebDeployment = Schema.is(ClientWebDeployment);

function sanitizeStartProperties(
  properties: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> {
  if (properties === undefined) return {};
  return {
    ...(isClientSurface(properties.surface) ? { surface: properties.surface } : {}),
    ...(isClientConnectionMethod(properties.connectionMethod)
      ? { connectionMethod: properties.connectionMethod }
      : {}),
    ...(isClientOs(properties.clientOs) ? { clientOs: properties.clientOs } : {}),
    ...(isClientDeviceType(properties.clientDeviceType)
      ? { clientDeviceType: properties.clientDeviceType }
      : {}),
    ...(isClientWebDeployment(properties.webDeployment)
      ? { webDeployment: properties.webDeployment }
      : {}),
  };
}

export class FirstTurnTracker extends Context.Reference<{
  readonly recordTurnStarted: (input: {
    readonly runId: RunId;
    readonly properties?: Readonly<Record<string, unknown>>;
  }) => Effect.Effect<void>;
  readonly recordTurnCompleted: (input: {
    readonly runId: RunId;
    readonly terminalStatus: AnalyticsTurnTerminalStatus;
    readonly provider: string;
  }) => Effect.Effect<void>;
}>("t3/telemetry/FirstTurnTracker", {
  defaultValue: () => ({
    recordTurnStarted: () => Effect.void,
    recordTurnCompleted: () => Effect.void,
  }),
}) {}

const make = Effect.gen(function* () {
  const analytics = yield* AnalyticsService.AnalyticsService;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  const filePath = path.join(serverConfig.stateDir, MILESTONES_FILENAME);
  const lock = yield* Semaphore.make(1);
  const persistQueue = yield* Queue.sliding<MilestoneState>(1);

  const writeStateToDisk = (state: MilestoneState) =>
    writeFileStringAtomically({
      filePath,
      contents: encodeMilestones({
        firstTurnStarted: state.firstTurnStarted,
        firstTurnCompleted: state.firstTurnCompleted,
        trackedRunId: state.trackedRunId,
      }),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.ignoreCause,
    );

  // Persist marker updates off the hot RPC and settlement paths.
  yield* Effect.forever(Queue.take(persistQueue).pipe(Effect.flatMap(writeStateToDisk))).pipe(
    Effect.forkScoped,
  );

  const schedulePersist = (state: MilestoneState) => {
    Queue.offerUnsafe(persistQueue, state);
  };

  // Resolve prior run history once at startup before accepting work. A history read error fails
  // closed so upgraded installs never emit a spurious first-turn milestone.
  const loadInitialState = Effect.gen(function* (): Effect.fn.Return<MilestoneState> {
    const raw = yield* fileSystem.readFileString(filePath).pipe(
      Effect.asSome,
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    if (Option.isSome(raw)) {
      const decoded = decodeMilestones(raw.value);
      if (Option.isSome(decoded)) {
        return {
          firstTurnStarted: decoded.value.firstTurnStarted,
          firstTurnCompleted: decoded.value.firstTurnCompleted,
          trackedRunId: decoded.value.trackedRunId ?? null,
        };
      }
    }

    if (Option.isNone(sqlOpt)) {
      return { firstTurnStarted: false, firstTurnCompleted: false, trackedRunId: null };
    }

    const existingRuns = yield* sqlOpt.value<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_v2_projection_runs
    `.pipe(
      Effect.map((rows) => Option.some(Number(rows[0]?.count ?? 0))),
      Effect.orElseSucceed(() => Option.none<number>()),
    );

    if (Option.isNone(existingRuns)) {
      return { firstTurnStarted: true, firstTurnCompleted: true, trackedRunId: null };
    }
    if (existingRuns.value > 0) {
      const migrated: MilestoneState = {
        firstTurnStarted: true,
        firstTurnCompleted: true,
        trackedRunId: null,
      };
      schedulePersist(migrated);
      return migrated;
    }
    return { firstTurnStarted: false, firstTurnCompleted: false, trackedRunId: null };
  });

  const stateRef = yield* Ref.make<MilestoneState>(yield* loadInitialState);
  const earlyCompletions = new Map<
    RunId,
    { readonly terminalStatus: AnalyticsTurnTerminalStatus; readonly provider: string }
  >();
  const MAX_EARLY_COMPLETIONS = 32;

  const recordTurnStarted = Effect.fn("FirstTurnTracker.recordTurnStarted")(function* (input: {
    readonly runId: RunId;
    readonly properties?: Readonly<Record<string, unknown>>;
  }) {
    if ((yield* Ref.get(stateRef)).firstTurnStarted) return;
    yield* lock
      .withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(stateRef);
          if (current.firstTurnStarted) return;
          const recorded = yield* analytics.record(
            "onboarding.first_turn.started",
            sanitizeStartProperties(input.properties),
          );
          if (!recorded) return;
          const earlyCompletion = earlyCompletions.get(input.runId);
          earlyCompletions.clear();
          let firstTurnCompleted = false;
          if (earlyCompletion !== undefined) {
            firstTurnCompleted = yield* analytics.record("onboarding.first_turn.completed", {
              terminalStatus: earlyCompletion.terminalStatus,
              provider: earlyCompletion.provider,
            });
          }
          const next: MilestoneState = {
            firstTurnStarted: true,
            firstTurnCompleted,
            trackedRunId: input.runId,
          };
          yield* Ref.set(stateRef, next);
          schedulePersist(next);
        }),
      )
      .pipe(Effect.ignoreCause);
  });

  const recordTurnCompleted = Effect.fn("FirstTurnTracker.recordTurnCompleted")(function* (input: {
    readonly runId: RunId;
    readonly terminalStatus: AnalyticsTurnTerminalStatus;
    readonly provider: string;
  }) {
    const cached = yield* Ref.get(stateRef);
    if (
      cached.firstTurnCompleted ||
      (cached.firstTurnStarted && cached.trackedRunId !== input.runId)
    ) {
      return;
    }
    yield* lock
      .withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(stateRef);
          if (current.firstTurnCompleted) return;
          if (!current.firstTurnStarted) {
            // Buffer fast settlements that finish before the WebSocket dispatch handler registers the run.
            if (
              earlyCompletions.size >= MAX_EARLY_COMPLETIONS &&
              !earlyCompletions.has(input.runId)
            ) {
              const oldestKey = earlyCompletions.keys().next().value;
              if (oldestKey !== undefined) earlyCompletions.delete(oldestKey);
            }
            earlyCompletions.set(input.runId, {
              terminalStatus: input.terminalStatus,
              provider: input.provider,
            });
            return;
          }
          if (current.trackedRunId !== input.runId) {
            return;
          }
          const recorded = yield* analytics.record("onboarding.first_turn.completed", {
            terminalStatus: input.terminalStatus,
            provider: input.provider,
          });
          if (!recorded) return;
          const next: MilestoneState = {
            firstTurnStarted: true,
            firstTurnCompleted: true,
            trackedRunId: current.trackedRunId,
          };
          yield* Ref.set(stateRef, next);
          schedulePersist(next);
        }),
      )
      .pipe(Effect.ignoreCause);
  });

  return { recordTurnStarted, recordTurnCompleted };
});

export const layer = Layer.effect(FirstTurnTracker, make);
