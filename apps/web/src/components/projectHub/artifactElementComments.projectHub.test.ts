import { ARTIFACT_FRAME_COMMENTS_MESSAGE_TYPE } from "@t3tools/shared/artifactFrame";
import { expect, it, vi } from "vite-plus/test";
import { handleElementMessage, isCommentHandshake } from "./artifactElementComments";

it("binds only the current opaque frame with its own token and a transferred port", () => {
  const frame = { contentWindow: {} } as HTMLIFrameElement;
  const event = {
    source: frame.contentWindow,
    origin: "null",
    data: { type: ARTIFACT_FRAME_COMMENTS_MESSAGE_TYPE, bridgeToken: "secret" },
    ports: [{}],
  } as unknown as MessageEvent;
  expect(isCommentHandshake(event, frame, "secret")).toBe(true);
  expect(isCommentHandshake(event, frame, "different")).toBe(false);
  expect(isCommentHandshake({ ...event, source: null }, frame, "secret")).toBe(false);
  expect(isCommentHandshake({ ...event, origin: "https://other.example" }, frame, "secret")).toBe(
    false,
  );
  expect(isCommentHandshake({ ...event, ports: [] }, frame, "secret")).toBe(false);
});
it("accepts a bounded pick only while explicitly picking and never dispatches a submit", () => {
  const comments = {
    mode: "commenting",
    pins: [],
    focused: null,
    scrollTarget: null,
    onPick: vi.fn(),
    onSelect: vi.fn(),
    onCancel: vi.fn(),
    onMissing: vi.fn(),
  } as const;
  const pick = { type: "pick", selector: "#go", quote: "button Go" };
  handleElementMessage(pick, { ...comments, mode: "interact" });
  handleElementMessage(pick, { ...comments, mode: "draft" });
  handleElementMessage({ ...pick, selector: "q".repeat(513) }, comments);
  handleElementMessage({ ...pick, type: "submit" }, comments);
  expect(comments.onPick).not.toHaveBeenCalled();
  handleElementMessage(pick, comments);
  expect(comments.onPick).toHaveBeenCalledWith("#go", "button Go");
});
