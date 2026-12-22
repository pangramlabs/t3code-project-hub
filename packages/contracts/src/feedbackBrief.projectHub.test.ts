import { expect, it } from "vite-plus/test";
import {
  feedbackImages,
  feedbackMarkdown,
  recordingMarkdown,
  recordingTime,
} from "./feedbackBrief.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

it("keeps transport references and source paths out of saved Markdown", () => {
  const manifest = feedbackMarkdown({
    change: "Fix ![x](https://example.org/signed?token=secret)",
    notes: "/home/ben/file.png C:\\private\\image.png pending-12345",
    expected: "No data:image/jpeg;base64,secret",
    caption: "Blue button",
    width: 80,
    height: 60,
    marks: [],
  });
  expect(manifest).not.toMatch(/secret|private|pending|https|home|base64/);
  expect(manifest).toContain("Blue button");
  expect(manifest).toContain("[removed]");
});

it("fences the original text even when the notes include a code block", () => {
  const notes =
    "Fix the header on /settings/general and/or the sidebar\n```\n1/2 snake_case #315 `x`";
  const brief = {
    notes,
    change: "/settings",
    caption: "A",
    expected: "B",
    width: 80,
    height: 60,
    marks: [],
  };
  expect(feedbackMarkdown(brief, "image")).toContain("\n````\n" + notes + "\n````");
});
it("uses caption-only review for an unknown provider", () => {
  expect(feedbackImages({ instanceId: ProviderInstanceId.make("custom"), model: "local" })).toBe(
    false,
  );
});
it("does not infer vision for a text-only model on a mixed provider", () => {
  expect(
    feedbackImages({ instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.3-codex-spark" }),
  ).toBe(false);
});
it("keeps narration and evidence in one chronological fence even without images", () => {
  const text = recordingMarkdown(
    {
      version: 2,
      duration: 3000,
      modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model: "showcase" },
      phrases: [{ start: 1000, end: 2000, text: "look\n```" }],
      clicks: [{ at: 1500, x: 0.2, y: 0.5 }],
      frames: [{ at: 0, width: 100, height: 100, sizeBytes: 100 }],
    },
    false,
  );
  expect(text).toContain("Images omitted");
  expect(text.split("\n````")).toHaveLength(3);
  expect(text).toMatch(/F01 .*\n.*quote 1 .*look.*\n.*click 1/);
});
it("formats sub-hour times as MM:SS and hour-plus times as H:MM:SS", () => {
  expect(recordingTime(0)).toBe("00:00");
  expect(recordingTime(300_000)).toBe("05:00");
  expect(recordingTime(3_599_999)).toBe("59:59");
  expect(recordingTime(3_600_000)).toBe("1:00:00");
  expect(recordingTime(3_661_500)).toBe("1:01:01");
  expect(recordingTime(36_000_000)).toBe("10:00:00");
});
it("formats multi-hour timestamps cleanly inside recordingMarkdown", () => {
  const text = recordingMarkdown(
    {
      version: 2,
      duration: 3_725_500,
      modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model: "showcase" },
      phrases: [{ start: 3_601_250, end: 3_665_000, text: "past one hour" }],
      clicks: [{ at: 3_662_100, x: 0.4, y: 0.6 }],
      frames: [{ at: 3_600_000, width: 100, height: 100, sizeBytes: 100 }],
    },
    true,
  );
  expect(text).toContain("1:00:00.000 · F01.jpg");
  expect(text).toContain('1:00:01.250 · quote 1 (until 1:01:05) "past one hour"');
  expect(text).toContain("1:01:02.100 · click 1");
});
