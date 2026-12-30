import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { registerRemoteHubThreadAfterSend } from "./registerRemoteHubThread";

const HUB_ENV = EnvironmentId.make("env-devbox");
const MAC_ENV = EnvironmentId.make("env-macbook");
const HUB_PROJECT = ProjectId.make("proj-hub");
const MAC_PROJECT = ProjectId.make("proj-mac");

describe("Web remote Hub thread draft originHub & send registration", () => {
  afterEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    });
  });

  it("stores originHub on remote draft creation and clears it when the draft is reused locally", () => {
    const draftId = DraftId.make("draft-remote-1");
    const threadId = ThreadId.make("t-remote-1");
    const store = useComposerDraftStore.getState();

    store.setLogicalProjectDraftThreadId(
      "repo:t3code",
      scopeProjectRef(MAC_ENV, MAC_PROJECT),
      draftId,
      {
        threadId,
        environmentSelection: "manual",
        originHub: { environmentId: HUB_ENV, projectId: HUB_PROJECT },
      },
    );

    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.originHub).toEqual({
      environmentId: HUB_ENV,
      projectId: HUB_PROJECT,
    });

    // Reusing the same draft for a local launch clears originHub.
    store.setLogicalProjectDraftThreadId(
      "repo:t3code",
      scopeProjectRef(HUB_ENV, HUB_PROJECT),
      draftId,
      {
        threadId,
        originHub: null,
      },
    );

    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.originHub).toBeUndefined();
  });

  it("registers on send with the actual sent environment, skips same-env sends, and surfaces failure", async () => {
    const registerRemoteThread = vi.fn().mockResolvedValue(AsyncResult.success({}));
    const onRegistrationFailure = vi.fn();
    const threadId = ThreadId.make("t-sent-mac");

    const registered = await registerRemoteHubThreadAfterSend({
      originHub: { environmentId: HUB_ENV, projectId: HUB_PROJECT },
      targetEnvironmentId: MAC_ENV,
      targetProjectId: MAC_PROJECT,
      remoteThreadId: threadId,
      remoteEnvironmentLabel: "MacBook Pro",
      title: "Run iOS simulator pass",
      registerRemoteThread,
      onRegistrationFailure,
    });

    expect(registered).toBe(true);
    expect(registerRemoteThread).toHaveBeenCalledWith({
      environmentId: HUB_ENV,
      input: {
        projectId: HUB_PROJECT,
        remoteEnvironmentId: MAC_ENV,
        remoteThreadId: threadId,
        remoteProjectId: MAC_PROJECT,
        remoteEnvironmentLabel: "MacBook Pro",
        title: "Run iOS simulator pass",
      },
    });
    expect(onRegistrationFailure).not.toHaveBeenCalled();

    // Switching back to the Hub's own environment skips remote registration.
    registerRemoteThread.mockClear();
    const skipped = await registerRemoteHubThreadAfterSend({
      originHub: { environmentId: HUB_ENV, projectId: HUB_PROJECT },
      targetEnvironmentId: HUB_ENV,
      targetProjectId: HUB_PROJECT,
      remoteThreadId: threadId,
      remoteEnvironmentLabel: "Devbox",
      title: "Local thread",
      registerRemoteThread,
      onRegistrationFailure,
    });
    expect(skipped).toBe(false);
    expect(registerRemoteThread).not.toHaveBeenCalled();

    // Registration failure after send triggers failure feedback.
    const err = new Error("hub offline");
    registerRemoteThread.mockResolvedValueOnce(AsyncResult.fail(err));
    const failed = await registerRemoteHubThreadAfterSend({
      originHub: { environmentId: HUB_ENV, projectId: HUB_PROJECT },
      targetEnvironmentId: MAC_ENV,
      targetProjectId: MAC_PROJECT,
      remoteThreadId: threadId,
      remoteEnvironmentLabel: "MacBook Pro",
      title: "Run iOS simulator pass",
      registerRemoteThread,
      onRegistrationFailure,
    });
    expect(failed).toBe(false);
    expect(onRegistrationFailure).toHaveBeenCalledWith(err);
  });
});
