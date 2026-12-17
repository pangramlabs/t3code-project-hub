import { expect, it } from "vite-plus/test";
import { feedbackImages, feedbackMarkdown } from "./feedbackBrief.ts";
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
