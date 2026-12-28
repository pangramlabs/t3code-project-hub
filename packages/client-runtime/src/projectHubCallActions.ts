import type {
  ProjectHubVoiceActionProposal,
  ProjectHubVoiceCallEvent,
  ProjectHubVoiceConfirmInput,
  ProjectHubVoiceConfirmOutput,
  ProjectHubVoiceProposalClearReason,
} from "@t3tools/contracts/projectHub";

import type { ProjectHubCallLifecycleState } from "./projectHubCall.ts";

export interface ProjectHubCallActionScope {
  readonly callId: string;
  readonly epoch: number;
}

export type ProjectHubCallActionInvalidReason = "expired" | "rotated" | "revoked" | "superseded";

export type ProjectHubCallActionState =
  | { readonly kind: "empty" }
  | {
      readonly kind: "staged";
      readonly callId: string;
      readonly epoch: number;
      readonly proposal: ProjectHubVoiceActionProposal;
      readonly locked: boolean;
    }
  | {
      readonly kind: "confirming";
      readonly callId: string;
      readonly epoch: number;
      readonly proposal: ProjectHubVoiceActionProposal;
    }
  | {
      readonly kind: "confirmed";
      readonly callId: string;
      readonly epoch: number;
      readonly proposal: ProjectHubVoiceActionProposal;
      readonly receipt: ProjectHubVoiceConfirmOutput;
    }
  | {
      readonly kind: "dismissed";
      readonly callId: string;
      readonly epoch: number;
      readonly proposal: ProjectHubVoiceActionProposal;
      readonly canUndo: boolean;
    }
  | {
      readonly kind: "expired";
      readonly callId: string;
      readonly epoch: number;
      readonly proposal: ProjectHubVoiceActionProposal;
      readonly reason: ProjectHubCallActionInvalidReason;
    }
  | {
      readonly kind: "uncertain";
      readonly callId: string;
      readonly epoch: number;
      readonly proposal: ProjectHubVoiceActionProposal;
      readonly message?: string;
    }
  | {
      readonly kind: "failed";
      readonly callId: string;
      readonly epoch: number;
      readonly proposal: ProjectHubVoiceActionProposal;
      readonly code: string;
      readonly message: string;
    };

export const INITIAL_PROJECT_HUB_CALL_ACTION_STATE: ProjectHubCallActionState = {
  kind: "empty",
};

export type ProjectHubCallActionEffect =
  | {
      readonly type: "send_dismiss";
      readonly callId: string;
      readonly epoch: number;
      readonly proposalId: string;
    }
  | {
      readonly type: "send_restore";
      readonly callId: string;
      readonly epoch: number;
      readonly proposalId: string;
    };

export type ProjectHubCallConfirmFailure =
  | { readonly kind: "dropped"; readonly message: string }
  | {
      readonly kind: ProjectHubCallActionInvalidReason;
      readonly message: string;
    }
  | { readonly kind: "failed"; readonly code: string; readonly message: string };

export type ProjectHubCallActionInput =
  | { readonly type: "scope_sync"; readonly lifecycle: ProjectHubCallLifecycleState }
  | {
      readonly type: "server_event";
      readonly scope: ProjectHubCallActionScope | null;
      readonly event: ProjectHubVoiceCallEvent;
      readonly locked?: boolean | undefined;
    }
  | { readonly type: "visibility_changed"; readonly locked: boolean }
  | {
      readonly type: "confirm_requested";
      readonly proposalId: string;
      readonly deviceId: string;
      readonly nowMs: number;
    }
  | {
      readonly type: "confirm_succeeded";
      readonly proposalId: string;
      readonly receipt: ProjectHubVoiceConfirmOutput;
    }
  | {
      readonly type: "confirm_failed";
      readonly proposalId: string;
      readonly failure: ProjectHubCallConfirmFailure;
    }
  | { readonly type: "dismiss"; readonly proposalId: string; readonly nowMs: number }
  | {
      readonly type: "undo_dismiss";
      readonly proposalId: string;
      readonly nowMs: number;
      readonly locked?: boolean | undefined;
    }
  | { readonly type: "tick_expiry"; readonly nowMs: number }
  | { readonly type: "reset" };

export interface ProjectHubCallActionTransition {
  readonly state: ProjectHubCallActionState;
  readonly accepted: boolean;
  readonly confirmInput?: ProjectHubVoiceConfirmInput | undefined;
  readonly effects: ReadonlyArray<ProjectHubCallActionEffect>;
}

const NO_EFFECTS: ReadonlyArray<ProjectHubCallActionEffect> = [];

function isExpiredAt(proposal: ProjectHubVoiceActionProposal, nowMs: number): boolean {
  const expiresMs = Date.parse(proposal.expiresAt);
  return !Number.isFinite(expiresMs) || nowMs >= expiresMs;
}

function isUnresolved(state: ProjectHubCallActionState): boolean {
  return state.kind === "staged" || state.kind === "confirming";
}

function toInvalidReason(
  reason: ProjectHubVoiceProposalClearReason,
): ProjectHubCallActionInvalidReason | null {
  switch (reason) {
    case "expired":
    case "rotated":
    case "revoked":
    case "superseded":
      return reason;
    default:
      return null;
  }
}

function buildProjectHubVoiceConfirmInput(input: {
  readonly callId: string;
  readonly epoch: number;
  readonly deviceId: string;
  readonly proposal: ProjectHubVoiceActionProposal;
}): ProjectHubVoiceConfirmInput {
  return {
    callId: input.callId,
    epoch: input.epoch,
    deviceId: input.deviceId,
    proposalId: input.proposal.proposalId,
    utteranceId: input.proposal.utteranceId,
    target: input.proposal.target,
    action: input.proposal.action,
  };
}

export function extractLiveActionScope(
  lifecycle: ProjectHubCallLifecycleState,
): ProjectHubCallActionScope | null {
  if (lifecycle.kind !== "live") return null;
  return { callId: lifecycle.callId, epoch: lifecycle.epoch };
}

export function classifyVoiceConfirmError(input: {
  readonly tag?: string | undefined;
  readonly code?: string | undefined;
  readonly message?: string | undefined;
  readonly isTransportDropped?: boolean | undefined;
}): ProjectHubCallConfirmFailure {
  const rawMessage = input.message?.trim() || "Could not confirm this voice action.";
  const lower = rawMessage.toLowerCase();

  if (
    input.isTransportDropped === true ||
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("connection closed") ||
    lower.includes("socket closed") ||
    lower.includes("disconnected") ||
    lower.includes("network")
  ) {
    return {
      kind: "dropped",
      message: rawMessage,
    };
  }

  if (
    input.tag === "EnvironmentAuthorizationError" ||
    lower.includes("scope") ||
    lower.includes("revoked")
  ) {
    return { kind: "revoked", message: rawMessage };
  }
  if (lower.includes("rotated")) {
    return { kind: "rotated", message: rawMessage };
  }
  if (lower.includes("expired")) {
    return { kind: "expired", message: rawMessage };
  }
  if (lower.includes("epoch") || lower.includes("superseded") || lower.includes("revision")) {
    return { kind: "superseded", message: rawMessage };
  }

  return {
    kind: "failed",
    code: input.code ?? input.tag ?? "confirm_failed",
    message: rawMessage,
  };
}

/**
 * Pure discriminated-union reducer for confirmed Coordinator voice proposals scoped to `(callId, epoch)`.
 * Enforces single unresolved proposal, duplicate-confirm prevention, lock gating, expiry, and
 * immediate invalidation on epoch change, suspension, rotation, or call end.
 */
export function transitionProjectHubCallActionState(
  state: ProjectHubCallActionState,
  input: ProjectHubCallActionInput,
): ProjectHubCallActionTransition {
  switch (input.type) {
    case "reset": {
      return {
        state: INITIAL_PROJECT_HUB_CALL_ACTION_STATE,
        accepted: state.kind !== "empty",
        effects: NO_EFFECTS,
      };
    }

    case "scope_sync": {
      if (state.kind === "empty") {
        return { state, accepted: false, effects: NO_EFFECTS };
      }
      const lifecycle = input.lifecycle;
      if (lifecycle.kind !== "live") {
        // Immediately clear stale proposals on call end, suspension, disconnect, or reconnect.
        return {
          state: INITIAL_PROJECT_HUB_CALL_ACTION_STATE,
          accepted: true,
          effects: NO_EFFECTS,
        };
      }
      if (lifecycle.callId !== state.callId || lifecycle.epoch !== state.epoch) {
        return {
          state: INITIAL_PROJECT_HUB_CALL_ACTION_STATE,
          accepted: true,
          effects: NO_EFFECTS,
        };
      }
      return { state, accepted: false, effects: NO_EFFECTS };
    }

    case "server_event": {
      const { scope, event } = input;
      if (scope === null || event.callId !== scope.callId || event.epoch !== scope.epoch) {
        return { state, accepted: false, effects: NO_EFFECTS };
      }
      if (event.type === "action.proposed") {
        // Never allow a second proposal to replace an unresolved staged or confirming proposal.
        if (
          isUnresolved(state) &&
          state.kind !== "empty" &&
          state.proposal.proposalId !== event.proposal.proposalId
        ) {
          return { state, accepted: false, effects: NO_EFFECTS };
        }
        if (
          state.kind === "confirming" &&
          state.proposal.proposalId === event.proposal.proposalId
        ) {
          return { state, accepted: false, effects: NO_EFFECTS };
        }
        return {
          state: {
            kind: event.proposal.trigger === "policy" ? "confirming" : "staged",
            callId: event.callId,
            epoch: event.epoch,
            proposal: event.proposal,
            locked: event.proposal.locked === true || input.locked === true,
          },
          accepted: true,
          effects: NO_EFFECTS,
        };
      }

      if (event.type === "action.cleared") {
        if (
          state.kind === "empty" ||
          state.callId !== event.callId ||
          state.epoch !== event.epoch ||
          state.proposal.proposalId !== event.proposalId
        ) {
          return { state, accepted: false, effects: NO_EFFECTS };
        }
        if (state.kind === "confirmed") {
          // Preserve the confirmed receipt badge in-call; server cleared only the staging slot.
          return { state, accepted: false, effects: NO_EFFECTS };
        }
        if (event.reason === "uncertain") {
          return {
            state: {
              kind: "uncertain",
              callId: state.callId,
              epoch: state.epoch,
              proposal: state.proposal,
            },
            accepted: true,
            effects: NO_EFFECTS,
          };
        }
        if (event.reason === "confirmed") {
          // Reconcile confirming/uncertain/staged states to confirmed when server confirms the proposal.
          return {
            state: {
              kind: "confirmed",
              callId: state.callId,
              epoch: state.epoch,
              proposal: state.proposal,
              receipt: event.receipt ?? {
                callId: state.callId,
                epoch: state.epoch,
                proposalId: state.proposal.proposalId,
                target: state.proposal.target,
                status: "queued",
                deliveryId: null,
                runId: null,
              },
            },
            accepted: true,
            effects: NO_EFFECTS,
          };
        }
        if (event.reason === "ended" || event.reason === "suspended") {
          return {
            state: INITIAL_PROJECT_HUB_CALL_ACTION_STATE,
            accepted: true,
            effects: NO_EFFECTS,
          };
        }
        if (event.reason === "dismissed") {
          return {
            state: {
              kind: "dismissed",
              callId: state.callId,
              epoch: state.epoch,
              proposal: state.proposal,
              canUndo: true,
            },
            accepted: true,
            effects: NO_EFFECTS,
          };
        }
        const invalidReason = toInvalidReason(event.reason);
        if (invalidReason !== null) {
          return {
            state: {
              kind: "expired",
              callId: state.callId,
              epoch: state.epoch,
              proposal: state.proposal,
              reason: invalidReason,
            },
            accepted: true,
            effects: NO_EFFECTS,
          };
        }
      }
      return { state, accepted: false, effects: NO_EFFECTS };
    }

    case "visibility_changed": {
      if (state.kind !== "staged" || state.locked === input.locked) {
        return { state, accepted: false, effects: NO_EFFECTS };
      }
      return {
        state: {
          ...state,
          locked: input.locked,
        },
        accepted: true,
        effects: NO_EFFECTS,
      };
    }

    case "confirm_requested": {
      if (
        state.kind !== "staged" ||
        state.proposal.proposalId !== input.proposalId ||
        state.locked
      ) {
        return { state, accepted: false, effects: NO_EFFECTS };
      }
      if (isExpiredAt(state.proposal, input.nowMs)) {
        return {
          state: {
            kind: "expired",
            callId: state.callId,
            epoch: state.epoch,
            proposal: state.proposal,
            reason: "expired",
          },
          accepted: false,
          effects: NO_EFFECTS,
        };
      }
      const confirmInput = buildProjectHubVoiceConfirmInput({
        callId: state.callId,
        epoch: state.epoch,
        deviceId: input.deviceId,
        proposal: state.proposal,
      });
      return {
        state: {
          kind: "confirming",
          callId: state.callId,
          epoch: state.epoch,
          proposal: state.proposal,
        },
        accepted: true,
        confirmInput,
        effects: NO_EFFECTS,
      };
    }

    case "confirm_succeeded": {
      if (
        (state.kind !== "confirming" &&
          !(state.kind === "confirmed" && state.receipt.deliveryId === null)) ||
        state.proposal.proposalId !== input.proposalId ||
        input.receipt.callId !== state.callId ||
        input.receipt.epoch !== state.epoch
      ) {
        return { state, accepted: false, effects: NO_EFFECTS };
      }
      return {
        state: {
          kind: "confirmed",
          callId: state.callId,
          epoch: state.epoch,
          proposal: state.proposal,
          receipt: input.receipt,
        },
        accepted: true,
        effects: NO_EFFECTS,
      };
    }

    case "confirm_failed": {
      if (state.kind !== "confirming" || state.proposal.proposalId !== input.proposalId) {
        return { state, accepted: false, effects: NO_EFFECTS };
      }
      if (input.failure.kind === "dropped") {
        return {
          state: {
            kind: "uncertain",
            callId: state.callId,
            epoch: state.epoch,
            proposal: state.proposal,
            message: input.failure.message,
          },
          accepted: true,
          effects: NO_EFFECTS,
        };
      }
      if (input.failure.kind === "failed") {
        return {
          state: {
            kind: "failed",
            callId: state.callId,
            epoch: state.epoch,
            proposal: state.proposal,
            code: input.failure.code,
            message: input.failure.message,
          },
          accepted: true,
          effects: NO_EFFECTS,
        };
      }
      return {
        state: {
          kind: "expired",
          callId: state.callId,
          epoch: state.epoch,
          proposal: state.proposal,
          reason: input.failure.kind,
        },
        accepted: true,
        effects: NO_EFFECTS,
      };
    }

    case "dismiss": {
      if (state.kind === "empty") {
        return { state, accepted: false, effects: NO_EFFECTS };
      }
      if (state.kind === "confirming") {
        // Wait for the in-flight confirm to settle rather than hiding an active mutation.
        return { state, accepted: false, effects: NO_EFFECTS };
      }
      if (state.proposal.proposalId !== input.proposalId) {
        return { state, accepted: false, effects: NO_EFFECTS };
      }
      if (state.kind === "staged") {
        return {
          state: {
            kind: "dismissed",
            callId: state.callId,
            epoch: state.epoch,
            proposal: state.proposal,
            canUndo: !isExpiredAt(state.proposal, input.nowMs),
          },
          accepted: true,
          effects: [
            {
              type: "send_dismiss",
              callId: state.callId,
              epoch: state.epoch,
              proposalId: state.proposal.proposalId,
            },
          ],
        };
      }
      return {
        state: INITIAL_PROJECT_HUB_CALL_ACTION_STATE,
        accepted: true,
        effects: NO_EFFECTS,
      };
    }

    case "undo_dismiss": {
      if (
        state.kind !== "dismissed" ||
        !state.canUndo ||
        state.proposal.proposalId !== input.proposalId
      ) {
        return { state, accepted: false, effects: NO_EFFECTS };
      }
      if (isExpiredAt(state.proposal, input.nowMs)) {
        return {
          state: {
            kind: "expired",
            callId: state.callId,
            epoch: state.epoch,
            proposal: state.proposal,
            reason: "expired",
          },
          accepted: false,
          effects: NO_EFFECTS,
        };
      }
      // Do NOT optimistically restage A: wait for the server's authoritative `action.proposed`
      // event so an in-flight newer proposal B is never rejected or hidden on the client.
      return {
        state: {
          ...state,
          canUndo: false,
        },
        accepted: true,
        effects: [
          {
            type: "send_restore",
            callId: state.callId,
            epoch: state.epoch,
            proposalId: state.proposal.proposalId,
          },
        ],
      };
    }

    case "tick_expiry": {
      if (state.kind === "staged" && isExpiredAt(state.proposal, input.nowMs)) {
        return {
          state: {
            kind: "expired",
            callId: state.callId,
            epoch: state.epoch,
            proposal: state.proposal,
            reason: "expired",
          },
          accepted: true,
          effects: NO_EFFECTS,
        };
      }
      if (state.kind === "dismissed" && state.canUndo && isExpiredAt(state.proposal, input.nowMs)) {
        return {
          state: {
            ...state,
            canUndo: false,
          },
          accepted: true,
          effects: NO_EFFECTS,
        };
      }
      return { state, accepted: false, effects: NO_EFFECTS };
    }
  }
}
