import * as Clock from "effect/Clock";
import {
  CommandId,
  MessageId,
  ProjectHubRequestError,
  type ProjectHubFeedbackInput,
  type ChatImageAttachment,
} from "@t3tools/contracts";
import { feedbackImages, feedbackMarkdown } from "@t3tools/contracts";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { isPendingUploadOwnedBy } from "../assets/AttachmentUpload.ts";
import { resolveAttachmentPathById } from "../attachmentStore.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { sendToThread } from "../orchestration-v2/ThreadMessageIntake.ts";
import type { ProjectHubService } from "./ProjectHubService.ts";

const invalid = () =>
  new ProjectHubRequestError({
    code: "invalid_request",
    message: "Review the feedback and destination before sending.",
  });

export const deliverFeedback = Effect.fn("FeedbackService.deliver")(function* (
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
  if (messages.some((m) => m.id === messageId)) return true;
  if (yield* threads.hasReceipt(commandId)) return yield* invalid();
  if (input.images && !feedbackImages(thread.modelSelection)) return yield* invalid();
  if (input.action === "check") return false;
  const attachments: ChatImageAttachment[] = [];
  if (input.images) {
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
      dimensions?.width !== brief.width ||
      dimensions.height !== brief.height
    )
      return yield* invalid();
    attachments.push({
      type: "image",
      id: attachmentId,
      name: "F01.jpg",
      mimeType: "image/jpeg",
      sizeBytes,
    });
  }
  yield* sendToThread({
    projectId,
    threadId,
    commandId,
    messageId,
    attachments,
    text: feedbackMarkdown(brief, attachments.length ? "image" : "caption"),
    mode: "queue",
    createdBy: "user",
    creationSource: "web",
  });
  return true;
}, Effect.mapError(invalid));
