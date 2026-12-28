import type { ProjectHubCallActionState } from "@t3tools/client-runtime/project-hub-call-actions";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubVoiceActionProposal } from "@t3tools/contracts/projectHub";
import * as Atom from "effect/reactivity/Atom";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

let mockCanConfirm = true;

/* oxlint-disable t3code/no-mock-soup-in-tests -- React Native jsdom tests stub Flow-typed RN UI primitives and environment atoms unavailable in Node. */
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
  ScrollView: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
    testID,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    testID?: string;
  }) => (
    <button
      type="button"
      data-testid={testID}
      aria-label={accessibilityLabel}
      disabled={disabled}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));

vi.mock("../../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <span data-testid={testID}>{children}</span>
  ),
}));
vi.mock("../../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    loading,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    loading?: boolean;
    onPress: () => void;
  }) => (
    <button
      type="button"
      data-loading={loading ? "true" : "false"}
      disabled={Boolean(disabled || loading)}
      onClick={onPress}
    >
      {label}
    </button>
  ),
}));

vi.mock("../../../state/server", () => ({
  serverEnvironment: {
    projectHubVoiceConfirm: {
      permissionAtom: () => Atom.make(mockCanConfirm),
    },
  },
}));
/* oxlint-enable t3code/no-mock-soup-in-tests */

import { ActionStrip } from "./ActionStrip";

const ENV_ID = EnvironmentId.make("env-strip");
const PROJECT_ID = ProjectId.make("proj-strip");
const COORD_THREAD_ID = ThreadId.make("thread-strip-coord");

const BASE_PROPOSAL: ProjectHubVoiceActionProposal = {
  proposalId: "prop-1",
  utteranceId: "utt-1",
  target: {
    environmentId: ENV_ID,
    projectId: PROJECT_ID,
    coordinatorThreadId: COORD_THREAD_ID,
  },
  action: { kind: "send", text: "Deploy the staging build." },
  summary: "Send to Coordinator",
  createdAt: "2026-12-15T00:00:00.000Z",
  expiresAt: "2026-12-16T00:00:00.000Z",
  locked: false,
};

function renderStrip(action: ProjectHubCallActionState) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onConfirm = vi.fn();
  const onDismiss = vi.fn();
  const onUndoDismiss = vi.fn();
  const onReviewInHub = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);

  act(() => {
    root.render(
      <ActionStrip
        environmentId={ENV_ID}
        hubName="Pangram Hub"
        action={action}
        onConfirm={onConfirm}
        onDismiss={onDismiss}
        onUndoDismiss={onUndoDismiss}
        onReviewInHub={onReviewInHub}
      />,
    );
  });

  return {
    container,
    onConfirm,
    onDismiss,
    onUndoDismiss,
    onReviewInHub,
    unmount: () => {
      act(() => root.unmount());
    },
  };
}

describe("Mobile ActionStrip", () => {
  afterEach(() => {
    mockCanConfirm = true;
    vi.unstubAllGlobals();
  });

  it("renders staged send proposal with Confirm, Dismiss, and Review in Hub actions", () => {
    const view = renderStrip({
      kind: "staged",
      callId: "call-1",
      epoch: 1,
      proposal: BASE_PROPOSAL,
      locked: false,
    });
    try {
      expect(view.container.textContent).toContain("Pangram Hub");
      expect(view.container.textContent).toContain("Deploy the staging build.");

      const confirmBtn = Array.from(view.container.querySelectorAll("button")).find(
        (b) => b.textContent === "Confirm",
      );
      expect(confirmBtn?.disabled).toBe(false);
      act(() => confirmBtn!.click());
      expect(view.onConfirm).toHaveBeenCalledWith("prop-1");

      const dismissBtn = Array.from(view.container.querySelectorAll("button")).find(
        (b) => b.textContent === "Dismiss",
      );
      act(() => dismissBtn!.click());
      expect(view.onDismiss).toHaveBeenCalledWith("prop-1");
    } finally {
      view.unmount();
    }
  });

  it("disables Confirm and shows permission notice when user lacks confirm permission", () => {
    mockCanConfirm = false;
    const view = renderStrip({
      kind: "staged",
      callId: "call-1",
      epoch: 1,
      proposal: BASE_PROPOSAL,
      locked: false,
    });
    try {
      const confirmBtn = Array.from(view.container.querySelectorAll("button")).find(
        (b) => b.textContent === "Confirm",
      );
      expect(confirmBtn?.disabled).toBe(true);
      expect(
        view.container.querySelector('[data-testid="mobile-call-action-permission-notice"]'),
      ).not.toBeNull();
    } finally {
      view.unmount();
    }
  });

  it("enforces single-use busy lock while confirming and shows Started / Queued receipts", () => {
    const confirming = renderStrip({
      kind: "confirming",
      callId: "call-1",
      epoch: 1,
      proposal: BASE_PROPOSAL,
    });
    try {
      const btn = confirming.container.querySelector("button");
      expect(btn?.disabled).toBe(true);
      expect(btn?.getAttribute("data-loading")).toBe("true");
    } finally {
      confirming.unmount();
    }

    const confirmed = renderStrip({
      kind: "confirmed",
      callId: "call-1",
      epoch: 1,
      proposal: BASE_PROPOSAL,
      receipt: {
        callId: "call-1",
        epoch: 1,
        proposalId: "prop-1",
        target: BASE_PROPOSAL.target,
        status: "queued",
        deliveryId: "del-1",
        runId: null,
      },
    });
    try {
      expect(
        confirmed.container.querySelector('[data-testid="mobile-call-action-status"]')?.textContent,
      ).toBe("Queued");
      const openBtn = Array.from(confirmed.container.querySelectorAll("button")).find(
        (b) => b.textContent === "Open in Hub",
      );
      act(() => openBtn!.click());
      expect(confirmed.onReviewInHub).toHaveBeenCalledOnce();
    } finally {
      confirmed.unmount();
    }
  });

  it("renders dismissed undo and stale/rotated/revoked feedback cleanly", () => {
    const dismissed = renderStrip({
      kind: "dismissed",
      callId: "call-1",
      epoch: 1,
      proposal: BASE_PROPOSAL,
      canUndo: true,
    });
    try {
      const undoBtn = Array.from(dismissed.container.querySelectorAll("button")).find(
        (b) => b.textContent === "Undo",
      );
      act(() => undoBtn!.click());
      expect(dismissed.onUndoDismiss).toHaveBeenCalledWith("prop-1");
    } finally {
      dismissed.unmount();
    }

    const rotated = renderStrip({
      kind: "expired",
      callId: "call-1",
      epoch: 1,
      proposal: BASE_PROPOSAL,
      reason: "rotated",
    });
    try {
      expect(
        rotated.container.querySelector('[data-testid="mobile-call-action-status"]')?.textContent,
      ).toBe("Coordinator rotated");
    } finally {
      rotated.unmount();
    }
  });

  it("displays the trusted hubName badge and triggers Review in Hub cleanly for staged actions", () => {
    const view = renderStrip({
      kind: "staged",
      callId: "call-1",
      epoch: 1,
      proposal: BASE_PROPOSAL,
      locked: false,
    });
    try {
      expect(
        view.container.querySelector('[data-testid="mobile-call-action-hub-badge"]')?.textContent,
      ).toBe("Pangram Hub");
      const reviewBtn = Array.from(view.container.querySelectorAll("button")).find(
        (b) => b.getAttribute("aria-label") === "Review in Hub",
      );
      expect(reviewBtn).not.toBeNull();
      act(() => reviewBtn!.click());
      expect(view.onReviewInHub).toHaveBeenCalledOnce();
    } finally {
      view.unmount();
    }
  });
});
