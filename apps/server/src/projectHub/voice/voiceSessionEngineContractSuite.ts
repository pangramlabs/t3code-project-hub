import { it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES,
  type ProjectHubVoiceCallEventBody,
  type ProjectHubVoiceHubRef,
} from "@t3tools/contracts/projectHub";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import type * as VoiceSessionEngine from "./VoiceSessionEngine.ts";

const CONTRACT_ENV_ID = EnvironmentId.make("env-voice-test");
export const CONTRACT_HUB_A: ProjectHubVoiceHubRef = {
  environmentId: CONTRACT_ENV_ID,
  projectId: ProjectId.make("proj-a"),
  coordinatorThreadId: ThreadId.make("thread-a"),
};
const CONTRACT_HUB_B: ProjectHubVoiceHubRef = {
  environmentId: CONTRACT_ENV_ID,
  projectId: ProjectId.make("proj-b"),
  coordinatorThreadId: ThreadId.make("thread-b"),
};

export const CONTRACT_GRANT: VoiceSessionEngine.VoiceSessionGrant = {
  callId: "voice-call-contract",
  epoch: 1,
  environmentId: CONTRACT_ENV_ID,
  roster: [CONTRACT_HUB_A, CONTRACT_HUB_B],
};

export const CONTRACT_PCM_FRAME = new Uint8Array(640);

export const collectVoiceSessionEvents = Effect.fnUntraced(function* (
  session: VoiceSessionEngine.VoiceSession,
  scope: Scope.Scope,
) {
  const events: Array<ProjectHubVoiceCallEventBody> = [];
  const audio: Array<VoiceSessionEngine.VoiceDownlinkAudioChunk> = [];
  const eventGate = yield* Queue.unbounded<ProjectHubVoiceCallEventBody>();
  const audioGate = yield* Queue.unbounded<VoiceSessionEngine.VoiceDownlinkAudioChunk>();

  yield* session.events.pipe(
    Stream.runForEach((event) =>
      Effect.sync(() => {
        events.push(event);
      }).pipe(Effect.andThen(Queue.offer(eventGate, event))),
    ),
    Effect.forkIn(scope),
  );
  yield* session.audio.pipe(
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        audio.push(chunk);
      }).pipe(Effect.andThen(Queue.offer(audioGate, chunk))),
    ),
    Effect.forkIn(scope),
  );

  const waitForEvent = Effect.fnUntraced(function* (
    predicate: (event: ProjectHubVoiceCallEventBody) => boolean,
  ) {
    while (true) {
      const next = yield* Queue.take(eventGate);
      if (predicate(next)) return next;
    }
  });

  const waitForAudio = () => Queue.take(audioGate);

  return { events, audio, waitForEvent, waitForAudio };
});

export function runVoiceSessionEngineContractSuite(
  suiteName: string,
  createEngine: (hooks?: {
    readonly onDispose?: () => Effect.Effect<void>;
    readonly onFeed?: (frame: VoiceSessionEngine.VoiceUplinkAudioFrame) => Effect.Effect<void>;
  }) => VoiceSessionEngine.VoiceSessionEngine["Service"],
) {
  describe(`VoiceSessionEngine contract: ${suiteName}`, () => {
    it.effect(
      "emits tentative then exactly one final heard per utterance (ignoring duplicate finals)",
      () =>
        Effect.gen(function* () {
          const scope = yield* Scope.Scope;
          const session = yield* createEngine().open(CONTRACT_GRANT);
          const collector = yield* collectVoiceSessionEvents(session, scope);

          yield* session.feed({ epoch: 1, utteranceId: 1, seq: 1, pcm16: CONTRACT_PCM_FRAME });
          yield* collector.waitForEvent((e) => e.type === "heard" && !e.final);

          yield* session.feed({
            epoch: 1,
            utteranceId: 1,
            seq: 2,
            pcm16: new Uint8Array(0),
            endOfUtterance: true,
          });
          yield* collector.waitForEvent((e) => e.type === "capture" && e.state === "listening");

          // Duplicate final & late frame for already-finalized utterance must be ignored.
          yield* session.feed({
            epoch: 1,
            utteranceId: 1,
            seq: 3,
            pcm16: CONTRACT_PCM_FRAME,
            endOfUtterance: true,
          });

          const finals = collector.events.filter(
            (e) => e.type === "heard" && e.utteranceId === "1" && e.final,
          );
          expect(finals).toHaveLength(1);
        }).pipe(Effect.scoped),
    );

    it.effect("drops muted frames and clears active capture on mute", () =>
      Effect.gen(function* () {
        const scope = yield* Scope.Scope;
        let fedCount = 0;
        const session = yield* createEngine({
          onFeed: () =>
            Effect.sync(() => {
              fedCount += 1;
            }),
        }).open(CONTRACT_GRANT);
        const collector = yield* collectVoiceSessionEvents(session, scope);

        yield* session.mute(true);
        yield* collector.waitForEvent((e) => e.type === "capture" && e.state === "muted");

        yield* session.feed({ epoch: 1, utteranceId: 1, seq: 1, pcm16: CONTRACT_PCM_FRAME });
        yield* session.feed({
          epoch: 1,
          utteranceId: 1,
          seq: 2,
          pcm16: new Uint8Array(0),
          endOfUtterance: true,
        });
        expect(fedCount).toBe(0);

        yield* session.mute(false);
        yield* collector.waitForEvent((e) => e.type === "capture" && e.state === "listening");
        yield* session.feed({ epoch: 1, utteranceId: 2, seq: 3, pcm16: CONTRACT_PCM_FRAME });
        yield* collector.waitForEvent((e) => e.type === "heard" && e.utteranceId === "2");
        expect(fedCount).toBe(1);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "attributes speaker strictly from say and emits bounded audio plus one done terminal after playoutDrained",
      () =>
        Effect.gen(function* () {
          const scope = yield* Scope.Scope;
          const session = yield* createEngine().open(CONTRACT_GRANT);
          const collector = yield* collectVoiceSessionEvents(session, scope);

          yield* session.say({
            turnId: "turn-1",
            speaker: CONTRACT_HUB_A,
            generation: 1,
            textStream: Stream.fromIterable(["Status is green.", "Two tasks remain."]),
          });

          const chunk1 = yield* collector.waitForAudio();
          const chunk2 = yield* collector.waitForAudio();
          expect(chunk1.generation).toBe(1);
          expect(chunk2.generation).toBe(1);
          expect(chunk1.audio.byteLength).toBeGreaterThan(0);
          expect(chunk1.audio.byteLength).toBeLessThanOrEqual(
            PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES,
          );

          // turn.ended("done") must NOT fire before playoutDrained acknowledges drain.
          yield* Effect.yieldNow;
          expect(
            collector.events.some((e) => e.type === "turn.ended" && e.turnId === "turn-1"),
          ).toBe(false);

          yield* session.playoutDrained("turn-1", 1);

          const ended = yield* collector.waitForEvent(
            (e) => e.type === "turn.ended" && e.turnId === "turn-1",
          );
          expect(ended).toEqual({
            type: "turn.ended",
            turnId: "turn-1",
            generation: 1,
            reason: "done",
          });

          const started = collector.events.filter((e) => e.type === "turn.started");
          expect(started).toEqual([
            { type: "turn.started", turnId: "turn-1", generation: 1, speaker: CONTRACT_HUB_A },
          ]);
        }).pipe(Effect.scoped),
    );

    it.effect(
      "cancelling twice emits one interrupted terminal and zero subsequent old audio/text",
      () =>
        Effect.gen(function* () {
          const scope = yield* Scope.Scope;
          const session = yield* createEngine().open(CONTRACT_GRANT);
          const collector = yield* collectVoiceSessionEvents(session, scope);
          const gate = yield* Deferred.make<void>();

          yield* session.say({
            turnId: "turn-cancel",
            speaker: CONTRACT_HUB_A,
            generation: 1,
            textStream: Stream.concat(
              Stream.succeed("First clause."),
              Stream.fromEffect(Deferred.await(gate).pipe(Effect.as("Should never emit."))),
            ),
          });

          yield* collector.waitForEvent(
            (e) => e.type === "turn.text" && e.turnId === "turn-cancel",
          );

          yield* session.cancel(1, 120);
          yield* session.cancel(1, 120);
          yield* Deferred.succeed(gate, undefined);

          const ended = yield* collector.waitForEvent(
            (e) => e.type === "turn.ended" && e.turnId === "turn-cancel",
          );
          expect(ended).toEqual({
            type: "turn.ended",
            turnId: "turn-cancel",
            generation: 1,
            reason: "interrupted",
          });

          // Verify stale generation say is rejected and no second terminal is emitted.
          yield* session.say({
            turnId: "turn-stale",
            speaker: CONTRACT_HUB_A,
            generation: 1,
            textStream: Stream.succeed("Stale."),
          });

          const terminals = collector.events.filter(
            (e) => e.type === "turn.ended" && e.generation === 1,
          );
          expect(terminals).toHaveLength(1);
          expect(
            collector.events.some(
              (e) => e.type === "turn.text" && e.text.includes("Should never emit"),
            ),
          ).toBe(false);
        }).pipe(Effect.scoped),
    );

    it.effect(
      "superseding turn A with turn B interrupts A before starting B with zero overlap",
      () =>
        Effect.gen(function* () {
          const scope = yield* Scope.Scope;
          const session = yield* createEngine().open(CONTRACT_GRANT);
          const collector = yield* collectVoiceSessionEvents(session, scope);
          const holdA = yield* Deferred.make<void>();

          yield* session.say({
            turnId: "turn-a",
            speaker: CONTRACT_HUB_A,
            generation: 1,
            textStream: Stream.concat(
              Stream.succeed("Hub A speaking."),
              Stream.fromEffect(Deferred.await(holdA).pipe(Effect.as("Late A text."))),
            ),
          });
          yield* collector.waitForEvent((e) => e.type === "turn.text" && e.turnId === "turn-a");

          yield* session.say({
            turnId: "turn-b",
            speaker: CONTRACT_HUB_B,
            generation: 2,
            textStream: Stream.succeed("Hub B taking floor."),
          });

          yield* collector.waitForEvent((e) => e.type === "turn.text" && e.turnId === "turn-b");
          while (true) {
            const chunk = yield* collector.waitForAudio();
            if (chunk.turnId === "turn-b") break;
          }
          yield* session.playoutDrained("turn-b", 2);
          yield* collector.waitForEvent((e) => e.type === "turn.ended" && e.turnId === "turn-b");
          yield* Deferred.succeed(holdA, undefined);

          const lifecycle = collector.events
            .filter((e) => e.type === "turn.started" || e.type === "turn.ended")
            .map((e) =>
              e.type === "turn.started"
                ? `start:${e.turnId}:${e.speaker.projectId}`
                : `end:${e.turnId}:${e.reason}`,
            );
          expect(lifecycle).toEqual([
            "start:turn-a:proj-a",
            "end:turn-a:interrupted",
            "start:turn-b:proj-b",
            "end:turn-b:done",
          ]);
        }).pipe(Effect.scoped),
    );

    it.effect("disposes scope cleanly and terminates event/audio streams without leaking", () =>
      Effect.gen(function* () {
        const disposed = yield* Deferred.make<void>();
        const innerScope = yield* Scope.make();
        const session = yield* createEngine({
          onDispose: () => Deferred.succeed(disposed, undefined).pipe(Effect.asVoid),
        })
          .open(CONTRACT_GRANT)
          .pipe(Scope.provide(innerScope));

        const eventsFiber = yield* Stream.runCollect(session.events).pipe(Effect.forkChild);
        const audioFiber = yield* Stream.runCollect(session.audio).pipe(Effect.forkChild);

        yield* session.say({
          turnId: "turn-dispose",
          speaker: CONTRACT_HUB_A,
          generation: 1,
          textStream: Stream.fromEffect(Effect.never),
        });

        yield* Scope.close(innerScope, Exit.void);
        expect(yield* Deferred.isDone(disposed)).toBe(true);
        const collectedEvents = yield* Fiber.join(eventsFiber);
        const collectedAudio = yield* Fiber.join(audioFiber);
        expect(Array.isArray(collectedEvents)).toBe(true);
        expect(Array.isArray(collectedAudio)).toBe(true);
      }),
    );
  });
}
