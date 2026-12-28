import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { it, expect, vi } from "vite-plus/test";
import { deliverReviewedFeedback } from "./feedbackDelivery";
const input = {
  projectId: ProjectId.make("p"),
  threadId: ThreadId.make("t"),
  deliveryId: "retry",
  images: true,
  brief: {
    change: "align",
    notes: "off",
    expected: "straight",
    caption: "row",
    width: 1,
    height: 1,
    marks: [],
  },
};
it("returns failed uploads to editable review with the same ID", async () => {
  const request = vi.fn(async () => false);
  const result = await deliverReviewedFeedback(input, request, async () => {
    throw new Error();
  });
  expect(result).toEqual({ phase: "failed", id: input.deliveryId });
  expect(request).toHaveBeenCalledTimes(1);
});
it("reconciles an accepted send before uploading again", async () => {
  const upload = vi.fn();
  expect(await deliverReviewedFeedback(input, async () => true, upload)).toEqual({
    phase: "sent",
    id: input.deliveryId,
  });
  expect(upload).not.toHaveBeenCalled();
});
