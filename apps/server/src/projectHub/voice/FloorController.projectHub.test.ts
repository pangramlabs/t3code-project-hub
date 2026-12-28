import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect } from "vite-plus/test";
import {
  readRoundLines,
  INITIAL_FLOOR_STATE,
  reduceFloorState as step,
} from "./FloorController.ts";
const hub = (id: string) => ({
  environmentId: EnvironmentId.make("host"),
  projectId: ProjectId.make(id),
  coordinatorThreadId: ThreadId.make(id),
});
const a = hub("a"),
  b = hub("b");
const roster = [a, b];
const speech = (text: string) => ({
  type: "user_utterance" as const,
  utteranceId: "1",
  text,
  roster,
  actionsEnabled: true,
  names: new Map([
    [a.projectId, "Blue Sky"],
    [b.projectId, "Blue Sea"],
  ]),
});
const round = step(INITIAL_FLOOR_STATE, speech("All of you"));
const drain = { type: "turn_ended", turnId: "turn-1", generation: 1, reason: "done" } as const;
it("snapshots the roster and never proposes an action for a round", () => {
  expect(round.effects).toEqual([
    expect.objectContaining({ type: "round_line", roster, speaker: a }),
  ]);
});
it("ignores duplicate drains after advancing", () => {
  const next = step(round.state, drain);
  expect(next.state).toMatchObject({ kind: "round", speaker: b, generation: 2 });
  expect(step(next.state, drain).effects).toEqual([]);
});
it("drops late completion after skip", () => {
  const next = step(round.state, { type: "skip", generation: 1 });
  expect(next.effects.map((e) => e.type)).toEqual(["cancel", "round_line"]);
  expect(step(next.state, drain).state).toBe(next.state);
});
it("advances on failure", () =>
  expect(step(round.state, { ...drain, reason: "failed" }).state).toMatchObject({ speaker: b }));
it("drops pending speakers muted before drain", () => {
  const next = step(round.state, { type: "exclude", projectId: b.projectId });
  expect(step(next.state, drain).state.kind).toBe("open");
});
it("advances when the speaker leaves", () =>
  expect(step(round.state, { type: "exclude", projectId: a.projectId }).state).toMatchObject({
    speaker: b,
  }));
it("does not restart after interruption", () => {
  const next = step(round.state, { type: "interrupt" });
  expect(step(next.state, drain).state.kind).toBe("open");
});
it("cancels before dispatch to a uniquely addressed Hub", () => {
  const next = step(round.state, speech("Blue Sea, status"));
  expect(next.effects.map((e) => e.type)).toEqual(["cancel", "fetch_hub_status"]);
  expect(next.state).toMatchObject({ kind: "answering", speaker: b });
});
it("clarifies a shared alias without dispatch", () =>
  expect(step(INITIAL_FLOOR_STATE, speech("Blue, run tests")).effects.map((e) => e.type)).toEqual([
    "speak_text",
  ]));

it.effect("bounds concurrent reads by one deadline and discards a late result", () =>
  Effect.gen(function* () {
    const batch = yield* readRoundLines(roster, new Map([[a.projectId, "Sky"]]), (speaker) =>
      Effect.sleep(speaker === a ? "3 seconds" : "1 second").pipe(
        Effect.as({
          asOfIso: "2026-12-16T12:00:00Z",
          hubName: "Sea",
          readyCount: 1,
          inProgressCount: 2,
          unreadOutboxCount: 9,
          readyTitles: [],
          inProgressTitles: [],
        }),
      ),
    ).pipe(Effect.forkChild);
    yield* TestClock.adjust("2 seconds");
    const lines = yield* Fiber.join(batch);
    expect([...lines.keys()]).toEqual([a.projectId, b.projectId]);
    expect(lines.get(a.projectId)).toContain("unavailable");
    expect(lines.get(b.projectId)).toBe("Sea, 2026-12-16: 2 in progress, 1 ready.");
  }),
);

it("routes bare status to the only unmuted Hub", () => {
  expect(step(INITIAL_FLOOR_STATE, { ...speech("status"), roster: [b] }).effects).toMatchObject([
    { type: "fetch_hub_status", speaker: b },
  ]);
});

it("requires the full name when a Hub starts with a function word", () => {
  const names = new Map([
    [a.projectId, "The Board"],
    [b.projectId, "My App"],
  ]);
  const ask = (text: string) => step(INITIAL_FLOOR_STATE, { ...speech(text), names }).effects;
  for (const text of ["the latest status", "my work"]) {
    expect(ask(text)).toMatchObject([
      { type: "speak_text", text: expect.stringContaining("Which Hub?") },
    ]);
  }
  expect(ask("My App, status")).toMatchObject([{ type: "fetch_hub_status", speaker: b }]);
});
