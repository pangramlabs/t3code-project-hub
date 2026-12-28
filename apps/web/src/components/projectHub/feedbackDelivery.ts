import type { ProjectHubFeedbackInput } from "@t3tools/contracts/projectHub";

export async function deliverReviewedFeedback(
  input: Omit<ProjectHubFeedbackInput, "action" | "attachmentId" | "sizeBytes">,
  request: (input: ProjectHubFeedbackInput) => Promise<boolean>,
  upload: () => Promise<
    Pick<ProjectHubFeedbackInput, "brief"> | { attachmentId: string; sizeBytes: number }
  >,
) {
  const id = input.deliveryId;
  try {
    if (!(await request({ ...input, action: "check" }))) {
      const attachment = input.images ? await upload() : {};
      if (!(await request({ ...input, ...attachment, action: "send" })))
        return { phase: "failed", id } as const;
    }
    return { phase: "sent", id } as const;
  } catch {
    return { phase: "failed", id } as const;
  }
}
