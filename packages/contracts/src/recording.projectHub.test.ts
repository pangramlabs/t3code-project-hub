import { expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { RecordingBrief } from "./projectHub.ts";
import { nearestPhrase } from "./feedbackBrief.ts";
const valid = Schema.is(RecordingBrief);
const phrases = [
  { start: 0, end: 100, text: "first" },
  { start: 300, end: 400, text: "second" },
];
const frame = { width: 1600, height: 900, sizeBytes: 409600, at: 10 };
const sample = {
  version: 2,
  modelSelection: { instanceId: "devReplay", model: "showcase" },
  duration: 400,
  phrases,
  clicks: [],
  frames: [frame],
};
it("joins to the nearest quote in a gap", () => expect(nearestPhrase(phrases, 280)).toBe(1));
it("accepts a bounded recording", () => expect(valid(sample)).toBe(true));
it("rejects dangling click references", () =>
  expect(valid({ ...sample, frames: [{ ...frame, before: 1 }] })).toBe(false));
it("rejects aggregate oversize", () =>
  expect(
    valid({ ...sample, frames: Array.from({ length: 6 }, (_, at) => ({ ...frame, at })) }),
  ).toBe(false));
it("rejects unordered narration", () =>
  expect(valid({ ...sample, phrases: phrases.toReversed() })).toBe(false));
it("rejects recordings over five minutes", () =>
  expect(valid({ ...sample, duration: 300001 })).toBe(false));
