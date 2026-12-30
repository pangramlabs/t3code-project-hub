import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubRegisterRemoteThreadInput } from "@t3tools/contracts/projectHub";

import type { DraftOriginHub } from "../../composerDraftStore";

/**
 * Registers a newly sent remote thread with its originating Project Hub.
 * Skips registration when no origin Hub is attached or when the thread ended up on
 * the Hub's own environment (e.g. user switched machines before sending).
 */
export async function registerRemoteHubThreadAfterSend(params: {
  readonly originHub: DraftOriginHub | null | undefined;
  readonly targetEnvironmentId: EnvironmentId;
  readonly targetProjectId: ProjectId;
  readonly remoteThreadId: ThreadId;
  readonly remoteEnvironmentLabel: string;
  readonly title: string;
  readonly registerRemoteThread: (input: {
    readonly environmentId: EnvironmentId;
    readonly input: ProjectHubRegisterRemoteThreadInput;
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly onRegistrationFailure: (error: unknown) => void;
}): Promise<boolean> {
  if (!params.originHub || params.targetEnvironmentId === params.originHub.environmentId) {
    return false;
  }
  const result = await params.registerRemoteThread({
    environmentId: params.originHub.environmentId,
    input: {
      projectId: params.originHub.projectId,
      remoteEnvironmentId: params.targetEnvironmentId,
      remoteThreadId: params.remoteThreadId,
      remoteProjectId: params.targetProjectId,
      remoteEnvironmentLabel: params.remoteEnvironmentLabel,
      title: params.title,
    },
  });
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    params.onRegistrationFailure(squashAtomCommandFailure(result));
    return false;
  }
  return result._tag === "Success";
}
