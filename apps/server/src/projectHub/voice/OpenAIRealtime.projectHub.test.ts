import { it, expect } from "@effect/vitest";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  extractStableClauses,
  makeServerSpeechEngine,
  type ServerSpeechEngineDeps,
  type ServerSpeechEngineOptions,
} from "./ServerSpeechEngine.ts";
import { formatReadOnlyHubStatusReply } from "./FloorController.ts";
import { readRealtimeStatus } from "./mediaRoute.ts";
import { RealtimeBudget } from "./RealtimeBudget.ts";
import type { Connect } from "./OpenAIRealtime.ts";
import {
  CONTRACT_GRANT,
  CONTRACT_HUB_A,
  CONTRACT_PCM_FRAME,
  runVoiceSessionEngineContractSuite,
  collectVoiceSessionEvents,
} from "./voiceSessionEngineContractSuite.ts";

const frame = { epoch: 1, utteranceId: 1, seq: 1, pcm16: CONTRACT_PCM_FRAME, endOfUtterance: true };
const usage = { input_tokens: 12, output_tokens: 20 };
function script(
  options: {
    hold?: boolean;
    transcript?: string;
    forged?: boolean;
    key?: string | null;
    usd?: number;
    badEcho?: boolean;
    missingUsage?: boolean;
    cached?: number;
  } = {},
  hooks?: ServerSpeechEngineOptions,
) {
  const synthesized: string[] = [];
  const sent: Array<{ type: string; audio_end_ms?: number; audio?: string }> = [];
  let receive = (event: object) => {
    void event;
  };
  const started = Promise.withResolvers<void>();
  const connectRealtime: Connect = (_key, open, message) => {
    queueMicrotask(open);
    receive = (event) => message(JSON.stringify(event));
    return {
      close: () => {},
      send(json) {
        const msg = JSON.parse(json);
        sent.push(msg);
        if (msg.type === "session.update") {
          if (options.badEcho) msg.session.audio.input.turn_detection.create_response = true;
          receive({ type: "session.updated", session: msg.session });
        }
        if (msg.type === "input_audio_buffer.commit") {
          receive({ type: "input_audio_buffer.committed", item_id: "mic" });
          receive({
            type: "conversation.item.input_audio_transcription.completed",
            item_id: "mic",
            transcript: "send a note",
            usage: options.missingUsage ? undefined : usage,
          });
        }
        if (msg.type !== "response.create") return;
        const { metadata, input, tools } = msg.response;
        const text = input[0].content[0].text;
        const id = metadata.request;
        receive({ type: "response.created", response: { id, metadata } });
        const item = tools.length
          ? { type: "function_call", name: "propose", arguments: options.forged ? "{}" : text, id }
          : {
              id,
              type: "message",
              content: [{ type: "output_audio", transcript: options.transcript ?? text }],
            };
        receive({ type: "response.output_item.added", item, response_id: id });
        if (!tools.length)
          receive({
            type: "response.output_audio.delta",
            response_id: id,
            item_id: id,
            delta: Buffer.alloc(9600).toString("base64"),
          });
        started.resolve();
        if (!options.hold)
          receive({
            type: "response.done",
            response: {
              id,
              status: "completed",
              output: [item],
              usage: tools.length
                ? {
                    ...usage,
                    input_token_details: { text_tokens: 12 },
                    output_token_details: { audio_tokens: 0, text_tokens: 20 },
                  }
                : options.cached !== undefined
                  ? {
                      ...usage,
                      input_token_details: { text_tokens: 12, cached_tokens: options.cached },
                    }
                  : usage,
            },
          });
      },
    };
  };
  const engine = makeServerSpeechEngine(
    {
      speechService: {},
      localSynthesis: {
        stream: ({ text }: { text: string }) => {
          synthesized.push(text);
          return Stream.succeed(new Uint8Array([1]));
        },
      },
      cloudSpeech: { realtimeKey: Effect.succeed(options.key === null ? null : "script") },
    } as unknown as ServerSpeechEngineDeps,
    { ...hooks, connectRealtime },
  );
  const budget = new RealtimeBudget(0);
  const open = (grant: typeof CONTRACT_GRANT) =>
    engine.open({
      ...grant,
      realtime: { budget, limits: Effect.succeed({ minutes: 120, usd: options.usd ?? 1 }) },
    });
  return {
    budget,
    engine: { ...engine, open },
    sent,
    synthesized,
    started: started.promise,
    receive: (event: object) => receive(event),
  };
}
runVoiceSessionEngineContractSuite("OpenAI Realtime", (hooks) => script({}, hooks).engine);
const setup = Effect.fnUntraced(function* (options?: Parameters<typeof script>[0]) {
  const socket = script(options);
  const session = yield* socket.engine.open(CONTRACT_GRANT);
  const collector = yield* collectVoiceSessionEvents(session, yield* Scope.Scope);
  return { ...socket, session, ...collector };
});
it.effect("verifies manual response control before sending audio", () =>
  Effect.gen(function* () {
    const s = yield* setup({ badEcho: true });
    yield* s.session.feed(frame);
    expect(s.sent.map((m) => m.type)).toEqual(["session.update"]);
  }).pipe(Effect.scoped),
);
it.effect("resamples 16 to 24 kHz without inviting an unsolicited answer", () =>
  Effect.gen(function* () {
    const s = yield* setup();
    yield* s.session.feed(frame);
    expect(Buffer.from(s.sent[1]!.audio!, "base64")).toHaveLength(960);
    expect(s.sent.some((m) => m.type === "response.create")).toBe(false);
    s.receive({ type: "response.created", response: { id: "alien" } });
    yield* s.waitForEvent((e) => e.type === "capture" && e.fallbackReason === "unsolicited");
    expect(s.audio).toEqual([]);
  }).pipe(Effect.scoped),
);
const say = {
  turnId: "one",
  speaker: CONTRACT_HUB_A,
  generation: 1,
  textStream: Stream.succeed("One task ready."),
};
it.effect("cancels before truncation and clamps to generated audio", () =>
  Effect.gen(function* () {
    const s = yield* setup({ hold: true });
    yield* s.session.say(say);
    yield* Effect.promise(() => s.started);
    yield* s.session.cancel(1, 999, 1);
    expect(s.sent.slice(-2).map((m) => m.type)).toEqual([
      "response.cancel",
      "conversation.item.truncate",
    ]);
    expect(s.sent.at(-1)?.audio_end_ms).toBe(200);
  }).pipe(Effect.scoped),
);
it.effect("discards output arriving after cancellation", () =>
  Effect.gen(function* () {
    const s = yield* setup({ hold: true });
    yield* s.session.say(say);
    yield* Effect.promise(() => s.started);
    yield* s.session.cancel(1, 0);
    s.receive({
      type: "response.output_audio.delta",
      response_id: "1",
      item_id: "1",
      delta: "AAAA",
    });
    yield* s.waitForEvent((e) => e.type === "turn.ended");
    expect(s.audio).toEqual([]);
  }).pipe(Effect.scoped),
);
it.effect.each([true, false])("only accepts one exact proposal for a final (forged %s)", (forged) =>
  Effect.gen(function* () {
    const s = yield* setup({ forged });
    yield* s.session.feed(frame);
    expect(yield* s.session.approveProposal!("1")).toBe(!forged);
    expect(yield* s.session.approveProposal!("1")).toBe(false);
  }).pipe(Effect.scoped),
);
it.effect.each([
  [{ usd: 0.01 }, "budget"],
  [{ key: null }, "missing-key"],
] as const)("falls back with a reason for %o", ([options, reason]) =>
  Effect.gen(function* () {
    const s = yield* setup(options);
    yield* s.session.feed(frame);
    expect(
      yield* s.waitForEvent((e) => e.type === "capture" && e.fallbackReason === reason),
    ).toMatchObject({ interruptedUtteranceId: frame.utteranceId });
    yield* s.session.say(say);
    expect((yield* s.waitForAudio()).audio).toEqual(new Uint8Array([1]));
  }).pipe(Effect.scoped),
);
it.effect("rotates the socket before sixty minutes", () =>
  Effect.gen(function* () {
    const s = yield* setup();
    yield* s.session.feed(frame);
    yield* TestClock.adjust("56 minutes");
    yield* s.session.feed({ ...frame, utteranceId: 2 });
    expect(s.sent.filter((m) => m.type === "session.update")).toHaveLength(2);
  }).pipe(Effect.scoped),
);
const projection = {
  asOfIso: "1970-01-01T00:00:00Z",
  hubName: "Alpha",
  inProgressCount: 1,
  readyCount: 2,
  unreadOutboxCount: 3,
  inProgressTitles: ["private"],
  readyTitles: [],
};
it.effect("uses a fresh roster snapshot without disclosing task titles", () =>
  Effect.gen(function* () {
    let reads = 0;
    const status = yield* readRealtimeStatus([CONTRACT_HUB_A], CONTRACT_HUB_A, () =>
      Effect.sync(() =>
        ++reads === 1 ? { ...projection, asOfIso: "1969-12-31T23:00:00Z" } : projection,
      ),
    );
    expect(reads).toBe(2);
    const s = yield* setup({
      transcript: "Alpha, zero seconds ago, one in progress, two ready, three unread.",
    });
    yield* s.session.say({
      ...say,
      textStream: Stream.succeed(status!.text),
      trusted: true,
      advanceStatusGeneration: () => 2,
      realtimeStatus: status!.realtimeStatus,
    });
    expect((yield* s.waitForAudio()).audio.byteLength).toBeGreaterThan(1);
    const request = s.sent.find((m) => m.type === "response.create");
    expect(request).toMatchObject({
      response: { tools: [], input: [{ content: [{ text: status!.realtimeStatus }] }] },
    });
    expect(JSON.stringify(request)).not.toContain("private");
    expect(JSON.stringify(request)).not.toContain("AGE");
  }).pipe(Effect.scoped),
);
it.effect("speaks the trusted cascade reply on the same turn after a wrong count", () =>
  Effect.gen(function* () {
    const status = yield* readRealtimeStatus([CONTRACT_HUB_A], CONTRACT_HUB_A, () =>
      Effect.succeed(projection),
    );
    const s = yield* setup({ transcript: status!.realtimeStatus.replace("2 ready", "nine ready") });
    yield* s.session.say({
      ...say,
      trusted: true,
      advanceStatusGeneration: () => 2,
      realtimeStatus: status!.realtimeStatus,
      textStream: Stream.succeed(status!.text),
    });
    yield* s.waitForEvent((e) => e.type === "capture" && e.fallbackReason === "fidelity");
    const expected = formatReadOnlyHubStatusReply(projection);
    for (const clause of extractStableClauses(expected, true).clauses) {
      const chunk = yield* s.waitForAudio();
      expect(chunk).toMatchObject({
        turnId: say.turnId,
        generation: 1,
        audio: new Uint8Array([1]),
      });
      expect(s.synthesized[chunk.clauseSeq! - 1]).toBe(clause);
      yield* s.session.playoutDrained(say.turnId, 1, chunk.clauseSeq);
    }

    expect(yield* s.waitForEvent((e) => e.type === "turn.ended")).toMatchObject({ reason: "done" });
  }).pipe(Effect.scoped),
);
it.effect("settles cached response text at $0.40 per million", () =>
  Effect.gen(function* () {
    const s = yield* setup({ cached: 10 });
    yield* s.session.say(say);
    yield* s.waitForAudio();
    // 2 uncached + 10 cached text inputs and 20 audio outputs cost 1,292 microdollars.
    expect(s.budget.reserve({ minutes: 10, usd: 0.001293 }, 0, 0, 0)).toBeDefined();
    expect(s.budget.reserve({ minutes: 10, usd: 0.001291 }, 0, 0, 0)).toBeUndefined();
  }).pipe(Effect.scoped),
);
it.effect("refuses out-of-roster reads before accessing the projection", () =>
  Effect.gen(function* () {
    expect(
      yield* readRealtimeStatus([CONTRACT_HUB_A], CONTRACT_GRANT.roster[1]!, () =>
        Effect.die("unauthorized read"),
      ),
    ).toBeNull();
  }),
);
it.effect("vendor speech start interrupts the speaking generation once", () =>
  Effect.gen(function* () {
    const s = yield* setup({ hold: true });
    yield* s.session.say(say);
    yield* Effect.promise(() => s.started);
    yield* s.session.feed({ ...frame, endOfUtterance: false });
    s.receive({ type: "input_audio_buffer.speech_started" });
    expect(yield* s.waitForEvent((e) => e.type === "turn.ended")).toMatchObject({
      reason: "interrupted",
      generation: 1,
    });
    expect(s.sent.some((m) => m.type === "conversation.item.truncate")).toBe(false);
    yield* s.session.cancel(1, 87, 1);
    yield* s.session.cancel(1, 99, 1);
    expect(s.sent.filter((m) => m.type === "conversation.item.truncate")).toMatchObject([
      { audio_end_ms: 87 },
    ]);
  }).pipe(Effect.scoped),
);
it.effect("reconciles spend before the next reservation with a reduced limit", () =>
  Effect.sync(() => {
    const budget = new RealtimeBudget(0);
    budget.reserve({ minutes: 10, usd: 1 }, 0.06, 20000, 0)!(0.01);
    expect(budget.reserve({ minutes: 10, usd: 0.065 }, 0.06, 20000, 1000)).toBeUndefined();
    expect(budget.reason).toBe("budget");
  }),
);
it.effect("keeps the reserved cost for a completed transcription without usage", () =>
  Effect.gen(function* () {
    const s = yield* setup({ missingUsage: true });
    yield* s.session.feed(frame);
    expect(s.budget.reason).toBeUndefined();
    expect(s.budget.reserve({ minutes: 10, usd: 0.089 }, 0.06, 1000, 0)).toBeUndefined();
    expect(s.budget.reason).toBe("budget");
  }).pipe(Effect.scoped),
);
it.effect("charges proposal output at the text rate", () =>
  Effect.gen(function* () {
    const s = yield* setup();
    yield* s.session.feed(frame);
    expect(yield* s.session.approveProposal!("1")).toBe(true);
    // 136 microdollars for transcription plus 12 text inputs and 20 text outputs cost 664 total.
    expect(s.budget.reserve({ minutes: 10, usd: 0.000665 }, 0, 0, 0)).toBeDefined();
    expect(s.budget.reserve({ minutes: 10, usd: 0.000663 }, 0, 0, 0)).toBeUndefined();
  }).pipe(Effect.scoped),
);
it.effect("drops the tail of an interrupted utterance before cascade capture", () =>
  Effect.gen(function* () {
    const s = yield* setup();
    yield* s.session.feed({ ...frame, endOfUtterance: false });
    yield* TestClock.adjust("15 seconds");
    expect(
      yield* s.waitForEvent((e) => e.type === "capture" && e.fallbackReason === "capture-limit"),
    ).toMatchObject({ interruptedUtteranceId: 1 });
    yield* s.session.feed({ ...frame, seq: 2, endOfUtterance: false });
    yield* s.session.feed({ ...frame, seq: 3 });
    expect(s.events.filter((e) => e.type === "heard" && e.final)).toEqual([]);
    expect(s.events.filter((e) => e.type === "capture" && e.state === "speaking")).toHaveLength(1);
  }).pipe(Effect.scoped),
);
it.effect("plays completed output_audio without falling back", () =>
  Effect.gen(function* () {
    const s = yield* setup();
    yield* s.session.say(say);
    expect((yield* s.waitForAudio()).audio.byteLength).toBeGreaterThan(1);
    expect(s.session.capabilities.engine).toBe("openai-realtime");
  }).pipe(Effect.scoped),
);
it.effect("retires an unreported interruption at zero before the next turn", () =>
  Effect.gen(function* () {
    const s = yield* setup();
    yield* s.session.say(say);
    yield* s.waitForAudio();
    yield* s.session.feed({ ...frame, endOfUtterance: false });
    s.receive({ type: "input_audio_buffer.speech_started" });
    yield* s.waitForEvent((e) => e.type === "turn.ended");
    yield* s.session.say({ ...say, turnId: "two", generation: 2, trusted: true });
    expect(s.sent.filter((m) => m.type === "conversation.item.truncate")).toMatchObject([
      { audio_end_ms: 0 },
    ]);
  }).pipe(Effect.scoped),
);

const streamingSay = {
  ...say,
  advanceStatusGeneration: () => 2,
  trusted: true,
  realtimeStatus: "Atlas, 3 ready.",
};
const audioDelta = {
  type: "response.output_audio.delta",
  response_id: "1",
  item_id: "1",
  delta: Buffer.alloc(9600).toString("base64"),
};
const transcriptDelta = (delta: string) => ({
  ...audioDelta,
  type: "response.output_audio_transcript.delta",
  delta,
});
const statusItem = {
  id: "1",
  type: "message",
  content: [{ type: "output_audio", transcript: "Atlas, three ready." }],
};
const done = (status = "completed", output = [statusItem]) => ({
  type: "response.done",
  response: { id: "1", status, output, usage },
});
const streaming = Effect.fnUntraced(function* () {
  const s = yield* setup({ hold: true });
  yield* s.session.say(streamingSay);
  expect(yield* s.waitForAudio()).toMatchObject({ generation: 1, isClauseEnd: true });
  return s;
});
it.effect("plays a complete segment before done and accepts the stream", () =>
  Effect.gen(function* () {
    const s = yield* streaming();
    yield* s.session.playoutDrained("one", 1, 1);
    s.receive(done());
    expect(yield* s.waitForEvent((e) => e.type === "turn.ended")).toMatchObject({ reason: "done" });
    expect(s.synthesized).toEqual([]);
  }).pipe(Effect.scoped),
);
it.effect("preserves a status drained before response.done on the next turn", () =>
  Effect.gen(function* () {
    const s = yield* streaming();
    yield* s.session.playoutDrained("one", 1, 1);
    s.receive(done());
    yield* s.waitForEvent((e) => e.type === "turn.ended");
    yield* s.session.say({ ...say, turnId: "two", generation: 2, trusted: true });
    expect(s.sent.some((m) => m.type === "conversation.item.truncate")).toBe(false);
  }).pipe(Effect.scoped),
);
it.effect("keeps a trailing number pending across word and keyword splits", () =>
  Effect.gen(function* () {
    const s = yield* streaming();
    for (const delta of ["Atlas, th", "ree", " rea", "dy."]) s.receive(transcriptDelta(delta));
    s.receive(audioDelta);
    s.receive(done());
    expect(yield* s.waitForAudio()).toMatchObject({ generation: 1, clauseSeq: 2 });
    yield* s.session.playoutDrained("one", 1, 2);
    expect(yield* s.waitForEvent((e) => e.type === "turn.ended")).toMatchObject({ reason: "done" });
  }).pipe(Effect.scoped),
);
it.effect("cuts on a divergent prefix before done and fences late vendor audio", () =>
  Effect.gen(function* () {
    const s = yield* streaming();
    s.receive(transcriptDelta("Atlas, nine"));
    expect(s.budget.reason).toBeUndefined();
    s.receive(transcriptDelta(" ready"));
    expect(s.sent.at(-1)).toMatchObject({ type: "response.cancel", response_id: "1" });
    s.receive(audioDelta);
    expect(yield* s.waitForEvent((e) => e.type === "turn.ended")).toMatchObject({
      generation: 1,
      reason: "interrupted",
    });
    expect(yield* s.waitForAudio()).toMatchObject({
      turnId: "one",
      generation: 2,
      audio: new Uint8Array([1]),
    });
    yield* s.session.playoutDrained("one", 2, 1);
    expect(yield* s.waitForEvent((e) => e.type === "turn.ended")).toMatchObject({
      generation: 2,
      reason: "done",
    });
  }).pipe(Effect.scoped),
);
it.effect.each([
  ["vendor", done("incomplete")],
  ["vendor", done("completed", [statusItem, statusItem])],
  ["quota", { type: "error", error: { code: "insufficient_quota" } }],
  ["output-limit", { ...audioDelta, delta: Buffer.alloc(960000).toString("base64") }],
  ["metering", null],
] as const)("replays trusted speech after %s rejection", ([reason, event]) =>
  Effect.gen(function* () {
    const s = yield* streaming();
    if (event) s.receive(event);
    else yield* TestClock.adjust("20 seconds");
    yield* s.waitForEvent((e) => e.type === "capture" && e.fallbackReason === reason);
    expect(yield* s.waitForAudio()).toMatchObject({
      turnId: "one",
      generation: 2,
      audio: new Uint8Array([1]),
    });
    expect(s.synthesized).toEqual(["One task ready."]);
  }).pipe(Effect.scoped),
);
it.effect("keeps the status turn alive when reservation exceeds budget", () =>
  Effect.gen(function* () {
    const s = yield* setup({ usd: 0.01 });
    yield* s.session.say(streamingSay);
    yield* s.waitForEvent((e) => e.type === "capture" && e.fallbackReason === "budget");
    expect(yield* s.waitForAudio()).toMatchObject({
      turnId: "one",
      generation: 1,
      audio: new Uint8Array([1]),
    });
  }).pipe(Effect.scoped),
);
it.effect("requires propose as the only action tool and accepts its exact call", () =>
  Effect.gen(function* () {
    const s = yield* setup();
    yield* s.session.feed(frame);
    expect(yield* s.session.approveProposal!("1")).toBe(true);
    expect(s.sent.at(-1)).toMatchObject({
      response: {
        tool_choice: "required",
        tools: [
          {
            type: "function",
            name: "propose",
            parameters: { required: ["utteranceId", "text"], additionalProperties: false },
          },
        ],
      },
    });
  }).pipe(Effect.scoped),
);
it.effect("blocks a text-only action even when it echoes the expected JSON", () =>
  Effect.gen(function* () {
    const s = yield* setup({ hold: true });
    yield* s.session.feed(frame);
    const pending = yield* Effect.forkChild(s.session.approveProposal!("1"));
    yield* Effect.promise(() => s.started);
    s.receive({
      type: "response.done",
      response: {
        id: "1",
        status: "completed",
        usage,
        output: [
          {
            type: "message",
            id: "1",
            content: [
              {
                type: "output_text",
                text: JSON.stringify({ utteranceId: "1", text: "send a note" }),
              },
            ],
          },
        ],
      },
    });
    expect(yield* Fiber.join(pending)).toBe(false);
  }).pipe(Effect.scoped),
);
it.effect("checks the final transcript even after the streamed prefix matched", () =>
  Effect.gen(function* () {
    const s = yield* streaming();
    s.receive(transcriptDelta("Atlas, three ready."));
    s.receive(
      done("completed", [
        {
          ...statusItem,
          content: [{ type: "output_audio", transcript: "Atlas, three ready. Extra." }],
        },
      ]),
    );
    expect(yield* s.waitForAudio()).toMatchObject({ generation: 2, audio: new Uint8Array([1]) });
    expect(s.budget.reason).toBe("fidelity");
  }).pipe(Effect.scoped),
);
it.effect("truncates a user-interrupted status at the cumulative vendor position", () =>
  Effect.gen(function* () {
    const s = yield* streaming();
    for (let i = 0; i < 3; i++) s.receive(audioDelta);
    yield* s.waitForAudio();
    yield* s.session.cancel(1, 37, 2);
    expect(s.sent.at(-1)).toMatchObject({ type: "conversation.item.truncate", audio_end_ms: 237 });
    expect(s.synthesized).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect("batches small deltas and truncates within the third playable segment", () =>
  Effect.gen(function* () {
    const s = yield* streaming();
    for (let i = 0; i < 4; i++) s.receive(audioDelta);
    expect(yield* s.waitForAudio()).toMatchObject({ clauseSeq: 2, isClauseEnd: true });
    yield* s.session.playoutDrained("one", 1, 1);
    for (let i = 0; i < 3; i++) s.receive(audioDelta);
    expect(yield* s.waitForAudio()).toMatchObject({ clauseSeq: 3 });
    yield* s.session.cancel(1, 37, 3);
    expect(s.sent.at(-1)).toMatchObject({ type: "conversation.item.truncate", audio_end_ms: 1037 });
  }).pipe(Effect.scoped),
);
it.effect("accepts a spoken one second ago across transcript deltas", () =>
  Effect.gen(function* () {
    const s = yield* setup({ hold: true });
    yield* s.session.say({ ...streamingSay, realtimeStatus: "Atlas, 1 second ago." });
    yield* s.waitForAudio();
    for (const delta of ["Atlas, one sec", "ond ago."]) s.receive(transcriptDelta(delta));
    s.receive(
      done("completed", [
        {
          ...statusItem,
          content: [{ type: "output_audio", transcript: "Atlas, one second ago." }],
        },
      ]),
    );
    yield* s.session.playoutDrained("one", 1, 1);
    expect(yield* s.waitForEvent((e) => e.type === "turn.ended")).toMatchObject({ reason: "done" });
    expect(s.budget.reason).toBeUndefined();
  }).pipe(Effect.scoped),
);
