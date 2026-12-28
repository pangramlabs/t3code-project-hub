import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectHubVoiceActionProposal,
  ProjectHubVoiceCallEvent,
} from "@t3tools/contracts/projectHub";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyVoiceConfirmError,
  INITIAL_PROJECT_HUB_CALL_ACTION_STATE,
  transitionProjectHubCallActionState,
} from "./projectHubCallActions.ts";

const ENV_ID = EnvironmentId.make("env-voice");
const PROJ_ID = ProjectId.make("proj-alpha");
const THREAD_ID = ThreadId.make("thread-coord");

const HUB_REF = {
  environmentId: ENV_ID,
  projectId: PROJ_ID,
  coordinatorThreadId: THREAD_ID,
} as const;

const LIVE_SCOPE = { callId: "call-1", epoch: 1 } as const;

function makeProposal(
  overrides?: Partial<ProjectHubVoiceActionProposal>,
): ProjectHubVoiceActionProposal {
  return {
    proposalId: "prop-1",
    utteranceId: "u-1",
    target: HUB_REF,
    action: { kind: "send", text: "Run the CI checks" },
    summary: "Run the CI checks",
    createdAt: "2026-12-15T00:00:00.000Z",
    expiresAt: "2026-12-15T00:02:00.000Z",
    ...overrides,
  };
}

function makeProposedEvent(
  proposal: ProjectHubVoiceActionProposal,
  callId = "call-1",
  epoch = 1,
): ProjectHubVoiceCallEvent {
  return {
    callId,
    epoch,
    seq: 5,
    type: "action.proposed",
    proposal,
  };
}

describe("projectHubCallActions", () => {
  it("stages proposal only for matching (callId, epoch) and ignores stale epochs", () => {
    const proposal = makeProposal();
    const wrongEpoch = transitionProjectHubCallActionState(INITIAL_PROJECT_HUB_CALL_ACTION_STATE, {
      type: "server_event",
      scope: LIVE_SCOPE,
      event: makeProposedEvent(proposal, "call-1", 2),
    });
    expect(wrongEpoch.accepted).toBe(false);
    expect(wrongEpoch.state.kind).toBe("empty");

    const staged = transitionProjectHubCallActionState(INITIAL_PROJECT_HUB_CALL_ACTION_STATE, {
      type: "server_event",
      scope: LIVE_SCOPE,
      event: makeProposedEvent(proposal),
    });
    expect(staged.accepted).toBe(true);
    expect(staged.state.kind).toBe("staged");
  });

  it("refuses to replace an unresolved staged or confirming proposal with a second proposal", () => {
    const first = makeProposal({ proposalId: "prop-1" });
    const second = makeProposal({ proposalId: "prop-2", summary: "Second action" });

    const staged = transitionProjectHubCallActionState(INITIAL_PROJECT_HUB_CALL_ACTION_STATE, {
      type: "server_event",
      scope: LIVE_SCOPE,
      event: makeProposedEvent(first),
    }).state;

    const ignoredSecond = transitionProjectHubCallActionState(staged, {
      type: "server_event",
      scope: LIVE_SCOPE,
      event: makeProposedEvent(second),
    });
    expect(ignoredSecond.accepted).toBe(false);
    expect(ignoredSecond.state.kind).toBe("staged");
    if (ignoredSecond.state.kind === "staged") {
      expect(ignoredSecond.state.proposal.proposalId).toBe("prop-1");
    }
  });

  it("enforces duplicate confirm guard, lock guard, expiry guard, and receipt transitions", () => {
    const nowMs = Date.parse("2026-12-15T00:00:30.000Z");
    const proposal = makeProposal({ locked: true });

    const stagedLocked = transitionProjectHubCallActionState(
      INITIAL_PROJECT_HUB_CALL_ACTION_STATE,
      {
        type: "server_event",
        scope: LIVE_SCOPE,
        event: makeProposedEvent(proposal),
      },
    ).state;

    // Locked proposal cannot confirm.
    const whileLocked = transitionProjectHubCallActionState(stagedLocked, {
      type: "confirm_requested",
      proposalId: "prop-1",
      deviceId: "web-dev-1",
      nowMs,
    });
    expect(whileLocked.accepted).toBe(false);

    // Unlock allows single confirm.
    const unlocked = transitionProjectHubCallActionState(stagedLocked, {
      type: "visibility_changed",
      locked: false,
    }).state;

    const confirming = transitionProjectHubCallActionState(unlocked, {
      type: "confirm_requested",
      proposalId: "prop-1",
      deviceId: "web-dev-1",
      nowMs,
    });
    expect(confirming.accepted).toBe(true);
    expect(confirming.state.kind).toBe("confirming");
    expect(confirming.confirmInput?.deviceId).toBe("web-dev-1");

    // Duplicate confirm while confirming MUST be rejected.
    const duplicate = transitionProjectHubCallActionState(confirming.state, {
      type: "confirm_requested",
      proposalId: "prop-1",
      deviceId: "web-dev-1",
      nowMs,
    });
    expect(duplicate.accepted).toBe(false);

    // Receipt transitions cleanly to confirmed.
    const confirmed = transitionProjectHubCallActionState(confirming.state, {
      type: "confirm_succeeded",
      proposalId: "prop-1",
      receipt: {
        callId: "call-1",
        epoch: 1,
        proposalId: "prop-1",
        target: HUB_REF,
        status: "queued",
        deliveryId: "voice-msg-1",
        runId: RunId.make("run-1"),
      },
    });
    expect(confirmed.state.kind).toBe("confirmed");
    if (confirmed.state.kind === "confirmed") {
      expect(confirmed.state.receipt.status).toBe("queued");
    }
  });

  it("transitions dropped confirm response to uncertain without retrying and classifies rotation/revocation", () => {
    const nowMs = Date.parse("2026-12-15T00:00:30.000Z");
    const staged = transitionProjectHubCallActionState(INITIAL_PROJECT_HUB_CALL_ACTION_STATE, {
      type: "server_event",
      scope: LIVE_SCOPE,
      event: makeProposedEvent(makeProposal()),
    }).state;
    const confirming = transitionProjectHubCallActionState(staged, {
      type: "confirm_requested",
      proposalId: "prop-1",
      deviceId: "web-dev-1",
      nowMs,
    }).state;

    const droppedFailure = classifyVoiceConfirmError({
      message: "WebSocket connection closed before response",
      isTransportDropped: true,
    });
    expect(droppedFailure.kind).toBe("dropped");

    const uncertain = transitionProjectHubCallActionState(confirming, {
      type: "confirm_failed",
      proposalId: "prop-1",
      failure: droppedFailure,
    });
    expect(uncertain.state.kind).toBe("uncertain");

    // Uncertain state cannot blindly retry confirm.
    const retryAttempt = transitionProjectHubCallActionState(uncertain.state, {
      type: "confirm_requested",
      proposalId: "prop-1",
      deviceId: "web-dev-1",
      nowMs,
    });
    expect(retryAttempt.accepted).toBe(false);

    expect(
      classifyVoiceConfirmError({
        message: "Hub Coordinator rotated since this action was proposed.",
      }).kind,
    ).toBe("rotated");
    expect(
      classifyVoiceConfirmError({
        tag: "EnvironmentAuthorizationError",
        message: "Missing scope",
      }).kind,
    ).toBe("revoked");
  });

  it("supports dismiss with server effect and undo only before expiry", () => {
    const beforeExpiry = Date.parse("2026-12-15T00:01:00.000Z");
    const afterExpiry = Date.parse("2026-12-15T00:02:05.000Z");

    const staged = transitionProjectHubCallActionState(INITIAL_PROJECT_HUB_CALL_ACTION_STATE, {
      type: "server_event",
      scope: LIVE_SCOPE,
      event: makeProposedEvent(makeProposal()),
    }).state;

    const dismissed = transitionProjectHubCallActionState(staged, {
      type: "dismiss",
      proposalId: "prop-1",
      nowMs: beforeExpiry,
    });
    expect(dismissed.state.kind).toBe("dismissed");
    expect(dismissed.effects).toEqual([
      { type: "send_dismiss", callId: "call-1", epoch: 1, proposalId: "prop-1" },
    ]);

    const restored = transitionProjectHubCallActionState(dismissed.state, {
      type: "undo_dismiss",
      proposalId: "prop-1",
      nowMs: beforeExpiry,
    });
    // P2-10: Undo sends action.restore without optimistically restaging A; waits for server action.proposed.
    expect(restored.state.kind).toBe("dismissed");
    expect(restored.effects).toEqual([
      { type: "send_restore", callId: "call-1", epoch: 1, proposalId: "prop-1" },
    ]);

    const serverRestored = transitionProjectHubCallActionState(restored.state, {
      type: "server_event",
      scope: LIVE_SCOPE,
      event: makeProposedEvent(makeProposal()),
    });
    expect(serverRestored.state.kind).toBe("staged");

    // Dismiss again, then try undo after expiry -> transitions to expired, zero restore effect.
    const dismissed2 = transitionProjectHubCallActionState(serverRestored.state, {
      type: "dismiss",
      proposalId: "prop-1",
      nowMs: beforeExpiry,
    }).state;
    const expiredUndo = transitionProjectHubCallActionState(dismissed2, {
      type: "undo_dismiss",
      proposalId: "prop-1",
      nowMs: afterExpiry,
    });
    expect(expiredUndo.accepted).toBe(false);
    expect(expiredUndo.state.kind).toBe("expired");
    expect(expiredUndo.effects).toEqual([]);
  });

  // P1-6: Reconciles server action.cleared(reason: "confirmed") from confirming or uncertain without ever flipping to Failed.
  it("reconciles server action.cleared(confirmed) from confirming and uncertain states", () => {
    const nowMs = Date.parse("2026-12-15T00:00:30.000Z");
    const proposal = makeProposal();
    const staged = transitionProjectHubCallActionState(INITIAL_PROJECT_HUB_CALL_ACTION_STATE, {
      type: "server_event",
      scope: LIVE_SCOPE,
      event: makeProposedEvent(proposal),
    }).state;
    const confirming = transitionProjectHubCallActionState(staged, {
      type: "confirm_requested",
      proposalId: "prop-1",
      deviceId: "web-dev-1",
      nowMs,
    }).state;
    const uncertain = transitionProjectHubCallActionState(confirming, {
      type: "confirm_failed",
      proposalId: "prop-1",
      failure: { kind: "dropped", message: "Transport closed" },
    }).state;
    expect(uncertain.kind).toBe("uncertain");

    const receipt = {
      callId: "call-1",
      epoch: 1,
      proposalId: "prop-1",
      target: HUB_REF,
      status: "started" as const,
      deliveryId: "voice-msg-reconciled",
      runId: RunId.make("run-reconciled"),
    };
    const reconciled = transitionProjectHubCallActionState(uncertain, {
      type: "server_event",
      scope: LIVE_SCOPE,
      event: {
        callId: "call-1",
        epoch: 1,
        seq: 8,
        type: "action.cleared",
        proposalId: "prop-1",
        reason: "confirmed",
        receipt,
      },
    });
    expect(reconciled.accepted).toBe(true);
    expect(reconciled.state.kind).toBe("confirmed");
    if (reconciled.state.kind === "confirmed") {
      expect(reconciled.state.receipt).toEqual(receipt);
    }

    // Late RPC failure after server confirmed MUST NOT overwrite confirmed with failed.
    const lateFail = transitionProjectHubCallActionState(reconciled.state, {
      type: "confirm_failed",
      proposalId: "prop-1",
      failure: { kind: "failed", code: "rpc_error", message: "Late error" },
    });
    expect(lateFail.accepted).toBe(false);
    expect(lateFail.state.kind).toBe("confirmed");
  });

  // P2-10: Undo of A must not reject an in-flight newer proposal B from the server.
  it("accepts an in-flight newer proposal B after Undo of dismissed proposal A", () => {
    const beforeExpiry = Date.parse("2026-12-15T00:01:00.000Z");
    const proposalA = makeProposal({ proposalId: "prop-A", summary: "Action A" });
    const proposalB = makeProposal({ proposalId: "prop-B", summary: "Action B" });

    const stagedA = transitionProjectHubCallActionState(INITIAL_PROJECT_HUB_CALL_ACTION_STATE, {
      type: "server_event",
      scope: LIVE_SCOPE,
      event: makeProposedEvent(proposalA),
    }).state;
    const dismissedA = transitionProjectHubCallActionState(stagedA, {
      type: "dismiss",
      proposalId: "prop-A",
      nowMs: beforeExpiry,
    }).state;
    const afterUndoA = transitionProjectHubCallActionState(dismissedA, {
      type: "undo_dismiss",
      proposalId: "prop-A",
      nowMs: beforeExpiry,
    }).state;

    const arrivedB = transitionProjectHubCallActionState(afterUndoA, {
      type: "server_event",
      scope: LIVE_SCOPE,
      event: makeProposedEvent(proposalB),
    });
    expect(arrivedB.accepted).toBe(true);
    expect(arrivedB.state.kind).toBe("staged");
    if (arrivedB.state.kind === "staged") {
      expect(arrivedB.state.proposal.proposalId).toBe("prop-B");
    }
  });

  it("clears proposals immediately on epoch change, suspension, or call end", () => {
    const staged = transitionProjectHubCallActionState(INITIAL_PROJECT_HUB_CALL_ACTION_STATE, {
      type: "server_event",
      scope: LIVE_SCOPE,
      event: makeProposedEvent(makeProposal()),
    }).state;

    const onEpochBump = transitionProjectHubCallActionState(staged, {
      type: "scope_sync",
      lifecycle: {
        kind: "live",
        callId: "call-1",
        epoch: 2,
        roster: [HUB_REF],
        capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "single" },
      },
    });
    expect(onEpochBump.state.kind).toBe("empty");

    const onSuspend = transitionProjectHubCallActionState(staged, {
      type: "scope_sync",
      lifecycle: {
        kind: "suspended",
        callId: "call-1",
        epoch: 1,
        roster: [HUB_REF],
        capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "single" },
        reason: "route",
      },
    });
    expect(onSuspend.state.kind).toBe("empty");

    const onEnd = transitionProjectHubCallActionState(staged, {
      type: "scope_sync",
      lifecycle: { kind: "ended", callId: "call-1", epoch: 1, reason: "user_ended" },
    });
    expect(onEnd.state.kind).toBe("empty");
  });
});

it("shows the policy receipt without offering manual confirmation or dispatching a command", () => {
  const proposal = makeProposal({ trigger: "policy", locked: true });
  const pending = transitionProjectHubCallActionState(INITIAL_PROJECT_HUB_CALL_ACTION_STATE, {
    type: "server_event",
    scope: LIVE_SCOPE,
    event: makeProposedEvent(proposal),
  });
  expect(pending.state.kind).toBe("confirming");
  expect(pending.effects).toHaveLength(0);
  const receipt = {
    ...LIVE_SCOPE,
    proposalId: proposal.proposalId,
    target: HUB_REF,
    status: "queued" as const,
    deliveryId: "voice-msg-auto",
    runId: null,
  };
  const result = transitionProjectHubCallActionState(pending.state, {
    type: "server_event",
    scope: LIVE_SCOPE,
    event: {
      ...LIVE_SCOPE,
      seq: 6,
      type: "action.cleared",
      proposalId: proposal.proposalId,
      reason: "confirmed",
      receipt,
    },
  });
  expect(result.state).toMatchObject({ kind: "confirmed", receipt });
});
