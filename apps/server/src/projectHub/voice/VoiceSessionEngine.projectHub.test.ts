import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { expect } from "vite-plus/test";

import * as VoiceSessionEngine from "./VoiceSessionEngine.ts";
import {
  CONTRACT_GRANT as GRANT,
  CONTRACT_HUB_A as HUB_A,
  CONTRACT_PCM_FRAME as PCM_FRAME,
  collectVoiceSessionEvents as collectEvents,
  runVoiceSessionEngineContractSuite,
} from "./voiceSessionEngineContractSuite.ts";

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
