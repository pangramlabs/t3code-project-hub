import { it } from "@effect/vitest";
import {
  EnvironmentId,
  PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES,
  ProjectId,
  ThreadId,
  type ProjectHubVoiceCallEventBody,
  type ProjectHubVoiceHubRef,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import * as VoiceSessionEngine from "./VoiceSessionEngine.ts";

const ENV_ID = EnvironmentId.make("env-voice-test");
const HUB_A: ProjectHubVoiceHubRef = {
  environmentId: ENV_ID,
  projectId: ProjectId.make("proj-a"),
  coordinatorThreadId: ThreadId.make("thread-a"),
};
const HUB_B: ProjectHubVoiceHubRef = {
  environmentId: ENV_ID,
  projectId: ProjectId.make("proj-b"),
  coordinatorThreadId: ThreadId.make("thread-b"),
};

const GRANT: VoiceSessionEngine.VoiceSessionGrant = {
  callId: "voice-call-contract",
  epoch: 1,
  environmentId: ENV_ID,
  roster: [HUB_A, HUB_B],
};

const PCM_FRAME = new Uint8Array(640);

function collectEvents(session: VoiceSessionEngine.VoiceSession, scope: Scope.Scope) {
  return Effect.gen(function* () {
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

    const waitForEvent = (predicate: (event: ProjectHubVoiceCallEventBody) => boolean) =>
      Effect.gen(function* () {
        while (true) {
          const next = yield* Queue.take(eventGate);
          if (predicate(next)) return next;
        }
      });

    const waitForAudio = () => Queue.take(audioGate);

    return { events, audio, waitForEvent, waitForAudio };
  });
}

function runVoiceSessionEngineContractSuite(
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
          const session = yield* createEngine().open(GRANT);
          const collector = yield* collectEvents(session, scope);

          yield* session.feed({ epoch: 1, utteranceId: 1, seq: 1, pcm16: PCM_FRAME });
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
            pcm16: PCM_FRAME,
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
        }).open(GRANT);
        const collector = yield* collectEvents(session, scope);

        yield* session.mute(true);
        yield* collector.waitForEvent((e) => e.type === "capture" && e.state === "muted");

        yield* session.feed({ epoch: 1, utteranceId: 1, seq: 1, pcm16: PCM_FRAME });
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
        yield* session.feed({ epoch: 1, utteranceId: 2, seq: 3, pcm16: PCM_FRAME });
        yield* collector.waitForEvent((e) => e.type === "heard" && e.utteranceId === "2");
        expect(fedCount).toBe(1);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "attributes speaker strictly from say and emits bounded audio plus one done terminal after playoutDrained",
      () =>
        Effect.gen(function* () {
          const scope = yield* Scope.Scope;
          const session = yield* createEngine().open(GRANT);
          const collector = yield* collectEvents(session, scope);

          yield* session.say({
            turnId: "turn-1",
            speaker: HUB_A,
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
            { type: "turn.started", turnId: "turn-1", generation: 1, speaker: HUB_A },
          ]);
        }).pipe(Effect.scoped),
    );

    it.effect(
      "cancelling twice emits one interrupted terminal and zero subsequent old audio/text",
      () =>
        Effect.gen(function* () {
          const scope = yield* Scope.Scope;
          const session = yield* createEngine().open(GRANT);
          const collector = yield* collectEvents(session, scope);
          const gate = yield* Deferred.make<void>();

          yield* session.say({
            turnId: "turn-cancel",
            speaker: HUB_A,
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
            speaker: HUB_A,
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
          const session = yield* createEngine().open(GRANT);
          const collector = yield* collectEvents(session, scope);
          const holdA = yield* Deferred.make<void>();

          yield* session.say({
            turnId: "turn-a",
            speaker: HUB_A,
            generation: 1,
            textStream: Stream.concat(
              Stream.succeed("Hub A speaking."),
              Stream.fromEffect(Deferred.await(holdA).pipe(Effect.as("Late A text."))),
            ),
          });
          yield* collector.waitForEvent((e) => e.type === "turn.text" && e.turnId === "turn-a");

          yield* session.say({
            turnId: "turn-b",
            speaker: HUB_B,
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
          .open(GRANT)
          .pipe(Scope.provide(innerScope));

        const eventsFiber = yield* Stream.runCollect(session.events).pipe(Effect.forkChild);
        const audioFiber = yield* Stream.runCollect(session.audio).pipe(Effect.forkChild);

        yield* session.say({
          turnId: "turn-dispose",
          speaker: HUB_A,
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

runVoiceSessionEngineContractSuite("loopback cascade defaults", (hooks) =>
  VoiceSessionEngine.makeLoopbackVoiceSessionEngine({
    capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
    ...hooks,
  }),
);

runVoiceSessionEngineContractSuite("loopback S2S-style native barge-in", (hooks) =>
  VoiceSessionEngine.makeLoopbackVoiceSessionEngine({
    capabilities: { nativeTurnDetection: true, nativeBargeIn: true, voices: "single" },
    ...hooks,
  }),
);

it.effect("nativeBargeIn interrupts an active speaking turn on incoming user audio", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.Scope;
    const engine = VoiceSessionEngine.makeLoopbackVoiceSessionEngine({
      capabilities: { nativeTurnDetection: true, nativeBargeIn: true, voices: "single" },
    });
    const session = yield* engine.open(GRANT);
    const collector = yield* collectEvents(session, scope);

    yield* session.say({
      turnId: "turn-barge",
      speaker: HUB_A,
      generation: 1,
      textStream: Stream.concat(Stream.succeed("Speaking..."), Stream.fromEffect(Effect.never)),
    });
    yield* collector.waitForEvent((e) => e.type === "turn.text" && e.turnId === "turn-barge");

    yield* session.feed({ epoch: 1, utteranceId: 1, seq: 1, pcm16: PCM_FRAME });
    const ended = yield* collector.waitForEvent(
      (e) => e.type === "turn.ended" && e.turnId === "turn-barge",
    );
    expect(ended).toEqual({
      type: "turn.ended",
      turnId: "turn-barge",
      generation: 1,
      reason: "interrupted",
    });
  }).pipe(Effect.scoped),
);

it.effect("abortUtterance discards in-flight and partial capture without emitting heard", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.Scope;
    const blockFeed = yield* Deferred.make<void>();
    const feedEntered = yield* Deferred.make<void>();
    const engine = VoiceSessionEngine.makeLoopbackVoiceSessionEngine({
      onFeed: () =>
        Deferred.succeed(feedEntered, undefined).pipe(Effect.andThen(Deferred.await(blockFeed))),
    });
    const session = yield* engine.open(GRANT);
    const collector = yield* collectEvents(session, scope);

    const feedFiber = yield* session
      .feed({ epoch: 1, utteranceId: 9, seq: 1, pcm16: PCM_FRAME })
      .pipe(Effect.forkChild);
    yield* Deferred.await(feedEntered);

    yield* session.abortUtterance(9);
    yield* Deferred.succeed(blockFeed, undefined);
    yield* Fiber.await(feedFiber);

    yield* session.feed({
      epoch: 1,
      utteranceId: 9,
      seq: 2,
      pcm16: new Uint8Array(0),
      endOfUtterance: true,
    });
    yield* Effect.yieldNow;
    expect(collector.events.filter((e) => e.type === "heard")).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect("enforces a strict 1-clause-ahead synthesis bound before audio is consumed", () =>
  Effect.gen(function* () {
    const synthesized: Array<string> = [];
    const engine = VoiceSessionEngine.makeLoopbackVoiceSessionEngine({
      synthesizeClause: (_turnId, _generation, text) => {
        synthesized.push(text);
        return [new TextEncoder().encode(text)];
      },
    });
    const session = yield* engine.open(GRANT);

    yield* session.say({
      turnId: "turn-bounded",
      speaker: HUB_A,
      generation: 1,
      textStream: Stream.fromIterable(["Clause 1.", "Clause 2.", "Clause 3.", "Clause 4."]),
    });

    // Without consuming session.audio, at most 1 clause may be synthesized ahead.
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;
    expect(synthesized).toEqual(["Clause 1."]);

    // Pulling 1 chunk unblocks only the next single clause.
    const firstChunks = yield* session.audio.pipe(Stream.take(1), Stream.runCollect);
    expect(Array.from(firstChunks)).toHaveLength(1);
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;
    expect(synthesized).toEqual(["Clause 1.", "Clause 2."]);

    yield* session.cancel(1, 0);
  }).pipe(Effect.scoped),
);

it.effect(
  "does not let an early clause-1 playoutDrained ack complete a later clause before clause-2 drain",
  () =>
    Effect.gen(function* () {
      const scope = yield* Scope.Scope;
      const releaseClause2 = yield* Deferred.make<void>();
      const session = yield* VoiceSessionEngine.makeLoopbackVoiceSessionEngine().open(GRANT);
      const collector = yield* collectEvents(session, scope);

      yield* session.say({
        turnId: "turn-two-clause",
        speaker: HUB_A,
        generation: 1,
        textStream: Stream.concat(
          Stream.succeed("Clause one."),
          Stream.fromEffect(Deferred.await(releaseClause2).pipe(Effect.as("Clause two."))),
        ),
      });

      const chunk1 = yield* collector.waitForAudio();
      expect(chunk1.turnId).toBe("turn-two-clause");

      // Acknowledge playback drain of clause 1 before clause 2 is synthesized.
      yield* session.playoutDrained("turn-two-clause", 1);

      // Now release clause 2 and pull its audio chunk.
      yield* Deferred.succeed(releaseClause2, undefined);
      const chunk2 = yield* collector.waitForAudio();
      expect(chunk2.seq).toBeGreaterThan(chunk1.seq);

      // turn.ended(done) MUST NOT fire until clause 2's playout is acknowledged.
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      expect(
        collector.events.some((e) => e.type === "turn.ended" && e.turnId === "turn-two-clause"),
      ).toBe(false);

      // Acknowledge clause 2 -> turn.ended(done) now fires cleanly.
      yield* session.playoutDrained("turn-two-clause", 1);
      const ended = yield* collector.waitForEvent(
        (e) => e.type === "turn.ended" && e.turnId === "turn-two-clause",
      );
      expect(ended).toEqual({
        type: "turn.ended",
        turnId: "turn-two-clause",
        generation: 1,
        reason: "done",
      });
    }).pipe(Effect.scoped),
);

it.effect(
  "nativeBargeIn rechecks captureEpoch and mute after async interruption cleanup without resurrecting aborted capture",
  () =>
    Effect.gen(function* () {
      const scope = yield* Scope.Scope;
      const interruptionEntered = yield* Deferred.make<void>();
      const releaseInterruption = yield* Deferred.make<void>();
      const engine = VoiceSessionEngine.makeLoopbackVoiceSessionEngine({
        capabilities: { nativeTurnDetection: true, nativeBargeIn: true, voices: "single" },
      });
      const session = yield* engine.open(GRANT);
      const collector = yield* collectEvents(session, scope);

      yield* session.say({
        turnId: "turn-barge-abort",
        speaker: HUB_A,
        generation: 1,
        textStream: Stream.concat(
          Stream.succeed("Assistant speaking."),
          Stream.fromEffect(
            Effect.never.pipe(
              Effect.onInterrupt(() =>
                Deferred.succeed(interruptionEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseInterruption)),
                ),
              ),
            ),
          ),
        ),
      });
      yield* collector.waitForEvent(
        (e) => e.type === "turn.text" && e.turnId === "turn-barge-abort",
      );

      // Incoming speech triggers native barge-in and suspends inside async interruption cleanup.
      const feedFiber = yield* session
        .feed({
          epoch: 1,
          utteranceId: 42,
          seq: 1,
          pcm16: PCM_FRAME,
          endOfUtterance: true,
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(interruptionEntered);

      // While interruption cleanup is pending, abort the utterance and mute capture.
      yield* session.abortUtterance(42);
      yield* session.mute(true);
      yield* Deferred.succeed(releaseInterruption, undefined);
      yield* Fiber.await(feedFiber);

      yield* collector.waitForEvent(
        (e) => e.type === "turn.ended" && e.turnId === "turn-barge-abort",
      );
      yield* collector.waitForEvent((e) => e.type === "capture" && e.state === "muted");

      // Subsequent frame while still muted must also be dropped (capture was not resurrected).
      yield* session.feed({
        epoch: 1,
        utteranceId: 43,
        seq: 2,
        pcm16: PCM_FRAME,
        endOfUtterance: true,
      });
      yield* Effect.yieldNow;

      expect(collector.events.filter((e) => e.type === "heard")).toEqual([]);
      expect(
        collector.events.filter((e) => e.type === "capture" && e.state === "speaking"),
      ).toEqual([]);
    }).pipe(Effect.scoped),
);
