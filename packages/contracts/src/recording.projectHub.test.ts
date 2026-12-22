import { expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { ProviderInstanceId } from "./providerInstance.ts";
import {
  RECORDING_MAX_DURATION_MS,
  RECORDING_MAX_PHRASE_BYTES,
  RecordingBrief,
} from "./projectHub.ts";
import { nearestPhrase, recordingMarkdown } from "./feedbackBrief.ts";
const valid = Schema.is(RecordingBrief);
const phrases = [
  { start: 0, end: 100, text: "first" },
  { start: 300, end: 400, text: "second" },
];
const frame = { width: 1600, height: 900, sizeBytes: 409600, at: 10 };
const sample: RecordingBrief = {
  version: 2,
  modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model: "showcase" },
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
it("accepts long recordings over five minutes and over one hour with >80 phrases and >40 clicks", () => {
  const duration = 3_900_000; // 1h 5m
  const longPhrases = Array.from({ length: 120 }, (_, i) => ({
    start: i * 30_000,
    end: i * 30_000 + 20_000,
    text: `Segment ${i + 1}: ${"word ".repeat(40)}`.trim(),
  }));
  const longClicks = Array.from({ length: 100 }, (_, i) => ({
    at: i * 35_000 + 5_000,
    x: 0.5,
    y: 0.5,
  }));
  expect(
    valid({
      ...sample,
      duration,
      phrases: longPhrases,
      clicks: longClicks,
      frames: [{ ...frame, at: 3_600_500 }],
    }),
  ).toBe(true);
});
it("rejects recordings over 24 hours", () =>
  expect(valid({ ...sample, duration: RECORDING_MAX_DURATION_MS + 1 })).toBe(false));
it("accepts a frame-only recording when phrases are empty or blank", () => {
  expect(valid({ ...sample, phrases: [] })).toBe(true);
  expect(valid({ ...sample, phrases: [{ start: 0, end: 400, text: "" }] })).toBe(true);
  expect(valid({ ...sample, phrases: [{ start: 0, end: 400, text: "   " }] })).toBe(true);
});
it("rejects completely empty recordings with no frames and no non-empty text", () => {
  expect(valid({ ...sample, phrases: [], frames: [] })).toBe(false);
  expect(valid({ ...sample, phrases: [{ start: 0, end: 400, text: "   " }], frames: [] })).toBe(
    false,
  );
});
it("renders frame-only recording markdown cleanly without empty quotes or dangling quote refs", () => {
  const md = recordingMarkdown(
    {
      ...sample,
      phrases: [{ start: 0, end: 400, text: "" }],
      clicks: [{ at: 200, x: 0.5, y: 0.25 }],
    },
    true,
  );
  expect(md).toContain("(no audio transcript)");
  expect(md).toContain("00:00.010 · F01.jpg · scene");
  expect(md).toContain("00:00.200 · click 1 at (0.500, 0.250)");
  expect(md).not.toContain("quote 1");
});
it("rejects transcripts exceeding the aggregate phrase byte limit", () =>
  expect(
    valid({
      ...sample,
      phrases: Array.from({ length: 5 }, (_, i) => ({
        start: i * 50,
        end: i * 50 + 40,
        text: "a".repeat(Math.ceil((RECORDING_MAX_PHRASE_BYTES + 1) / 5)),
      })),
    }),
  ).toBe(false));
