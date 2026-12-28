import * as Equal from "effect/Equal";
import * as Semaphore from "effect/Semaphore";
import * as Clock from "effect/Clock";
import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import {
  ProjectHubRequestError,
  RECORDING_MAX_MARKDOWN_BYTES,
  type ProjectHubFeedbackInput,
} from "@t3tools/contracts/projectHub";
import {
  feedbackImages,
  feedbackMarkdown,
  recordingMarkdown,
} from "@t3tools/contracts/feedbackBrief";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { isPendingUploadOwnedBy } from "../assets/AttachmentUpload.ts";
import { resolveAttachmentPathById } from "../attachmentStore.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { makeAttachmentSender } from "../orchestration-v2/ThreadMessageIntake.ts";
import type { ProjectHubService } from "./ProjectHubService.ts";

const invalid = () =>
  new ProjectHubRequestError({
    code: "invalid_request",
    message: "Review the feedback and destination before sending.",
  });

const dispatch = Semaphore.makeUnsafe(1);
export const deliverFeedback = Effect.fn("FeedbackService.deliver")(
  function* (
    input: ProjectHubFeedbackInput,
    hub: Pick<ProjectHubService["Service"], "isEnabled">,
    owner: string,
    attachmentsDir: string,
  ) {
    const { projectId, threadId, brief, attachmentId, sizeBytes } = input;
    if (!(yield* hub.isEnabled(projectId))) return yield* invalid();
    const threads = yield* ThreadManagementService;
    const commandId = CommandId.make("feedback:" + input.deliveryId);
    const messageId = MessageId.make("feedback:" + input.deliveryId);
    const { thread, messages } = yield* threads.getProjectThreadRecords(
      { projectId, threadId },
      ["messages"],
      { messageIds: [messageId] },
    );
    const recording = "version" in brief ? brief : null;
    if (
      recording &&
      !recording.phrases.some((p) => p.text.trim()) &&
      (!input.images || recording.frames.length === 0)
    )
      return yield* invalid();
    const text =
      "version" in brief
        ? recordingMarkdown(brief, input.images)
        : feedbackMarkdown(brief, input.images ? "image" : "caption");
    if (recording && new TextEncoder().encode(text).length > RECORDING_MAX_MARKDOWN_BYTES)
      return yield* invalid();
    const existing = messages.find((m) => m.id === messageId);
    if (existing) {
      if (existing.text !== text) return yield* invalid();
      return true;
    }
    if (thread.archivedAt !== null) return yield* invalid();
    if (recording && !Equal.equals(recording.modelSelection, thread.modelSelection))
      return yield* invalid();
    if (yield* threads.hasReceipt(commandId)) return yield* invalid();
    if (input.images && !feedbackImages(thread.modelSelection)) return yield* invalid();
    if (input.action === "check") return false;
    const attachments: ChatImageAttachment[] = [];
    const frames =
      "version" in brief
        ? brief.frames
        : [{ attachmentId, sizeBytes, width: brief.width, height: brief.height }];
    for (const frame of input.images ? frames : []) {
      const { attachmentId, sizeBytes } = frame;
      if (
        !attachmentId ||
        !sizeBytes ||
        !isPendingUploadOwnedBy({
          owner,
          attachmentsDir,
          attachmentId,
          nowMs: yield* Clock.currentTimeMillis,
        })
      )
        return yield* invalid();
      const path = resolveAttachmentPathById({ attachmentsDir, attachmentId });
      if (!path) return yield* invalid();
      const fs = yield* FileSystem.FileSystem;
      if (Number((yield* fs.stat(path)).size) !== sizeBytes) return yield* invalid();
      const bytes = yield* fs.readFile(path);
      const dimensions = readImageDimensions(bytes);
      if (
        bytes[0] !== 255 ||
        bytes[1] !== 216 ||
        dimensions?.width !== frame.width ||
        dimensions.height !== frame.height
      )
        return yield* invalid();
      attachments.push({
        type: "image",
        id: attachmentId,
        name: "F0" + (attachments.length + 1) + ".jpg",
        mimeType: "image/jpeg",
        sizeBytes,
      });
    }
    const sendToThread = yield* makeAttachmentSender;
    yield* sendToThread({
      retryable: false,
      projectId,
      threadId,
      commandId,
      messageId,
      attachments,
      text,
      mode: "queue",
      createdBy: "user",
      creationSource: "web",
    });
    return true;
  },
  Effect.mapError(invalid),
  dispatch.withPermits(1),
);
