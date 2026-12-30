import type { PeerLinkTestState } from "@t3tools/client-runtime/state/peerLinks";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    canRead: true,
    canWrite: true,
    writableTargets: new Set<string>(),
    links: [] as PeerLinkSummary[],
    machines: [] as Array<{
      readonly environmentId: EnvironmentId;
      readonly label: string;
      readonly connected: boolean;
      readonly urls: ReadonlyArray<string>;
    }>,
    testStateByTarget: new Map<string, PeerLinkTestState>(),
    linkCommand: vi.fn(async (_request: unknown): Promise<unknown> => undefined),
    testCommand: vi.fn(async (_request: unknown): Promise<unknown> => undefined),
    mintPairingCodeOn: vi.fn(
      async (_envId: EnvironmentId, _access: string): Promise<Result.Result<string, unknown>> =>
        Result.succeed("MINTED-MOBILE-CODE"),
    ),
  },
}));

/* oxlint-disable t3code/no-mock-soup-in-tests -- React Native jsdom tests stub Flow-typed RN/Expo native modules unavailable in Node. */
vi.mock("react-native", () => ({
  AppState: { addEventListener: () => ({ remove: () => {} }) },
  Platform: { OS: "ios" },
  Modal: ({
    children,
    visible,
    presentationStyle,
  }: {
    children?: ReactNode;
    visible?: boolean;
    presentationStyle?: string;
  }) =>
    visible ? (
      <div data-testid="detail-modal" data-presentation-style={presentationStyle}>
        {children}
      </div>
    ) : null,
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
    disabled,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
    disabled?: boolean;
  }) => (
    <button type="button" aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
  ScrollView: ({
    children,
    automaticallyAdjustKeyboardInsets,
    keyboardShouldPersistTaps,
  }: {
    children?: ReactNode;
    automaticallyAdjustKeyboardInsets?: boolean;
    keyboardShouldPersistTaps?: string;
  }) => (
    <div
      data-testid="modal-scroll"
      data-keyboard-insets={automaticallyAdjustKeyboardInsets ? "true" : "false"}
      data-persist-taps={keyboardShouldPersistTaps}
    >
      {children}
    </div>
  ),
  View: ({
    children,
    className,
    style,
  }: {
    children?: ReactNode;
    className?: string;
    style?: Record<string, unknown>;
  }) => (
    <div data-class={className} data-padding-top={style?.paddingTop}>
      {children}
    </div>
  ),
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));

vi.mock("@react-navigation/native", () => ({
  useFocusEffect: () => {},
}));

vi.mock("@effect/atom-react", async (original) => ({
  ...(await original()),
  useAtomValue: (atom: unknown) => {
    if (typeof atom === "object" && atom !== null && "__kind" in atom) {
      const tagged = atom as { readonly __kind: string; readonly targetId?: string };
      if (tagged.__kind === "write") return mocks.canWrite;
      if (tagged.__kind === "testState") {
        return (
          mocks.testStateByTarget.get(tagged.targetId ?? "") ??
          ({ status: "idle" } satisfies PeerLinkTestState)
        );
      }
    }
    return false;
  },
}));

vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: () => null,
}));

vi.mock("../../components/ui/AppText", () => ({
  AppText: ({
    children,
    className,
    numberOfLines,
  }: {
    children?: ReactNode;
    className?: string;
    numberOfLines?: number;
  }) => (
    <span data-class={className} data-lines={numberOfLines}>
      {children}
    </span>
  ),
  AppTextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
  }: {
    accessibilityLabel?: string;
    value?: string;
    onChangeText?: (value: string) => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value ?? ""}
      onChange={(event) => onChangeText?.(event.currentTarget.value)}
    />
  ),
}));

vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    onPress,
    disabled,
    loading,
    tone,
  }: {
    label: string;
    onPress: () => void;
    disabled?: boolean;
    loading?: boolean;
    tone?: string;
  }) => (
    <button
      type="button"
      data-tone={tone}
      data-loading={loading ? "true" : "false"}
      disabled={Boolean(disabled || loading)}
      onClick={onPress}
    >
      {label}
    </button>
  ),
}));

vi.mock("../settings/components/SettingsSection", () => ({
  SettingsSection: ({ title, children }: { title?: string; children?: ReactNode }) => (
    <section aria-label={title}>{children}</section>
  ),
}));

vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => ({
    environment: {
      capabilities: { peerLinks: true },
    },
  }),
}));

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: { links: mocks.links },
    error: null,
    isPending: false,
    refresh: vi.fn(),
  }),
}));

vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => mocks.canRead,
  useEnvironmentsWithScope: () => mocks.writableTargets,
}));

vi.mock("../../state/peerLinks", () => ({
  peerLinkEnvironment: {
    list: () => ({ __kind: "list" }),
    link: { permissionAtom: () => ({ __kind: "write" }) },
    testPeerLink: { permissionAtom: () => ({ __kind: "write" }) },
    testState: ({ targetEnvironmentId }: { readonly targetEnvironmentId: EnvironmentId }) => ({
      __kind: "testState",
      targetId: targetEnvironmentId,
    }),
  },
  useLinkableMachines: () => mocks.machines,
}));

vi.mock("../../state/peerPairingCode", () => ({
  mintPairingCodeOn: (envId: EnvironmentId, access: string) =>
    mocks.mintPairingCodeOn(envId, access),
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (_command: unknown, options?: { readonly label?: string }) =>
    options?.label === "test peer link" ? mocks.testCommand : mocks.linkCommand,
}));

vi.mock("../threads/LinkRequestCard", () => ({
  LINK_ACCESS_CHOICES: [
    { access: "read-only", label: "Read only", description: "" },
    { access: "approval-required", label: "Supervised", description: "" },
    { access: "auto-accept-edits", label: "Auto-accept edits", description: "" },
    { access: "auto", label: "Auto", description: "" },
    { access: "full-access", label: "Full access", description: "" },
  ],
}));
/* oxlint-enable t3code/no-mock-soup-in-tests */

import { LinkedEnvironmentsSection } from "./LinkedEnvironmentsSection";

const sourceId = EnvironmentId.make("devbox");
const macId = EnvironmentId.make("macbook");
const now = DateTime.makeUnsafe("2026-12-30T12:00:00.000Z");

const makeLink = (overrides: Partial<PeerLinkSummary> = {}): PeerLinkSummary => ({
  environmentId: macId,
  label: "MacBook Air",
  urls: ["https://macbook.tail.ts.net", "http://100.80.1.2:3773"],
  access: "full-access",
  linkedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
  expiresAt: DateTime.makeUnsafe("2027-01-25T00:00:00.000Z"),
  lastReachedAt: now,
  lastError: null,
  status: "reachable",
  ...overrides,
});

function mountSection() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => {
    root.render(<LinkedEnvironmentsSection environmentId={sourceId} environmentLabel="devbox" />);
  });
  return {
    container,
    unmount: () => act(() => root.unmount()),
  };
}

describe("LinkedEnvironmentsSection (mobile)", () => {
  beforeEach(() => {
    mocks.canRead = true;
    mocks.canWrite = true;
    mocks.writableTargets = new Set([macId]);
    mocks.links = [];
    mocks.machines = [
      {
        environmentId: macId,
        label: "MacBook Air",
        connected: true,
        urls: ["https://macbook.tail.ts.net"],
      },
    ];
    mocks.testStateByTarget.clear();
    mocks.linkCommand.mockReset();
    mocks.linkCommand.mockResolvedValue(AsyncResult.success(makeLink()));
    mocks.testCommand.mockReset();
    mocks.testCommand.mockResolvedValue(
      AsyncResult.success({
        ok: true,
        kind: "ok",
        message: "Connected to MacBook Air and verified authenticated MCP access.",
        nextStep: "No action needed.",
      }),
    );
    mocks.mintPairingCodeOn.mockReset();
    mocks.mintPairingCodeOn.mockResolvedValue(Result.succeed("MINTED-MOBILE-CODE"));
  });

  it("renders untruncated error diagnosis, OLED themed badge only when abnormal, and runs Test & 1-tap Re-link preserving access", async () => {
    const longDiagnosis =
      "This link to MacBook Air predates verified machine identity and must be refreshed. Click Re-link (no need to forget first).";
    mocks.links = [makeLink({ lastError: longDiagnosis })];

    const view = mountSection();
    try {
      expect(view.container.textContent).toContain(longDiagnosis);
      const diagnosisEl = [...view.container.querySelectorAll("span")].find(
        (el) => el.textContent === longDiagnosis,
      );
      expect(diagnosisEl).toBeDefined();
      expect(diagnosisEl?.getAttribute("data-lines")).toBeNull();

      // Themed OLED high-contrast badge present for failing link.
      const dangerBadge = view.container.querySelector(
        '[data-class*="rounded-full"][data-class*="bg-danger"] [data-class*="text-danger-foreground"]',
      );
      expect(dangerBadge?.textContent).toBe("Needs attention");

      const buttons = [...view.container.querySelectorAll("button")];
      const relinkButton = buttons.find((button) => button.textContent === "Re-link")!;
      const testButton = buttons.find((button) => button.textContent === "Test")!;
      expect(relinkButton.getAttribute("data-tone")).toBe("primary");

      await act(async () => {
        testButton.click();
      });
      expect(mocks.testCommand).toHaveBeenCalledWith({
        environmentId: sourceId,
        input: { environmentId: macId },
      });

      await act(async () => {
        relinkButton.click();
      });
      expect(mocks.mintPairingCodeOn).toHaveBeenCalledWith(macId, "full-access");
      expect(mocks.linkCommand).toHaveBeenCalledWith({
        environmentId: sourceId,
        input: {
          url: "https://macbook.tail.ts.net",
          alternateUrls: ["http://100.80.1.2:3773"],
          pairingCode: "MINTED-MOBILE-CODE",
          access: "full-access",
          expectedEnvironmentId: macId,
          expectedLabel: "MacBook Air",
        },
      });
    } finally {
      view.unmount();
    }
  });

  it("preserves custom link.urls merged with machine.urls on Re-link and clears stale relink notice when Test starts", async () => {
    mocks.links = [
      makeLink({
        urls: ["https://custom.macbook.example", "https://macbook.tail.ts.net"],
      }),
    ];
    mocks.machines = [
      {
        environmentId: macId,
        label: "MacBook Air",
        connected: true,
        urls: ["https://macbook.tail.ts.net", "http://100.80.1.2:3773"],
      },
    ];

    const view = mountSection();
    try {
      const buttons = () => [...view.container.querySelectorAll("button")];
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Re-link")!
          .click();
      });
      expect(mocks.linkCommand).toHaveBeenCalledWith({
        environmentId: sourceId,
        input: {
          url: "https://custom.macbook.example",
          alternateUrls: ["https://macbook.tail.ts.net", "http://100.80.1.2:3773"],
          pairingCode: "MINTED-MOBILE-CODE",
          access: "full-access",
          expectedEnvironmentId: macId,
          expectedLabel: "MacBook Air",
        },
      });
      expect(view.container.textContent).toContain("Re-linked MacBook Air");

      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Test")!
          .click();
      });
      expect(view.container.textContent).not.toContain("Re-linked MacBook Air");
    } finally {
      view.unmount();
    }
  });

  it("updates row status away from Reachable with warning tone when transient Test fails", () => {
    mocks.links = [makeLink()];
    mocks.testStateByTarget.set(macId, {
      status: "done",
      result: {
        ok: false,
        kind: "unreachable",
        message: "MacBook Air did not answer on /mcp.",
        nextStep: "Make sure MacBook Air is online, then click Test.",
      },
    });

    const view = mountSection();
    try {
      expect(view.container.textContent).not.toContain("Reachable");
      const statusEl = [...view.container.querySelectorAll("span")].find(
        (el) => el.textContent === "MacBook Air did not answer on /mcp.",
      );
      expect(statusEl).toBeDefined();
      expect(statusEl?.getAttribute("data-class")).toContain("text-warning-foreground");
    } finally {
      view.unmount();
    }
  });

  it("omits status badge on healthy links and gates Test/Re-link behind AuthAccessWriteScope", () => {
    mocks.canWrite = false;
    mocks.links = [makeLink()];

    const view = mountSection();
    try {
      expect(
        view.container.querySelector('[data-class*="rounded-full"][data-class*="bg-danger"]'),
      ).toBeNull();
      expect(
        view.container.querySelector('[data-class*="rounded-full"][data-class*="bg-warning"]'),
      ).toBeNull();
      const actionLabels = [...view.container.querySelectorAll("button")].map(
        (button) => button.textContent,
      );
      expect(actionLabels).not.toContain("Re-link");
      expect(actionLabels).not.toContain("Test");
    } finally {
      view.unmount();
    }
  });

  it("opens the pageSheet detail modal with full addresses, guidance, and iOS top inset = 0", () => {
    mocks.links = [
      makeLink({
        lastError:
          "MacBook Air's address returned HTTP 403 before reaching T3 Code (check Tailscale Serve, reverse proxy, or firewall rules).",
      }),
    ];

    const view = mountSection();
    try {
      const inspectButton = view.container.querySelector<HTMLButtonElement>(
        'button[aria-label="Inspect link to MacBook Air"]',
      )!;
      act(() => {
        inspectButton.click();
      });

      const modal = view.container.querySelector('[data-testid="detail-modal"]');
      expect(modal).not.toBeNull();
      expect(modal?.getAttribute("data-presentation-style")).toBe("pageSheet");
      const sheetRoot = modal?.firstElementChild;
      expect(sheetRoot?.getAttribute("data-padding-top")).toBe("0");
      expect(modal?.textContent).toContain("https://macbook.tail.ts.net");
      expect(modal?.textContent).toContain("http://100.80.1.2:3773");
      expect(modal?.textContent).toContain(
        "Check Tailscale Serve, reverse proxy, or firewall rules in front of MacBook Air, then click Test.",
      );
      const scroll = modal?.querySelector('[data-testid="modal-scroll"]');
      expect(scroll?.getAttribute("data-keyboard-insets")).toBe("true");
      expect(scroll?.getAttribute("data-persist-taps")).toBe("handled");
    } finally {
      view.unmount();
    }
  });

  it("places manual Pairing code section above Link details when target cannot auto-mint", () => {
    mocks.writableTargets = new Set();
    mocks.links = [makeLink()];

    const view = mountSection();
    try {
      const relinkButton = [...view.container.querySelectorAll("button")].find(
        (b) => b.textContent === "Re-link",
      )!;
      act(() => {
        relinkButton.click();
      });

      const modal = view.container.querySelector('[data-testid="detail-modal"]')!;
      const sections = [...modal.querySelectorAll("section")].map((s) =>
        s.getAttribute("aria-label"),
      );
      expect(sections.indexOf("Pairing code")).toBeGreaterThanOrEqual(0);
      expect(sections.indexOf("Pairing code")).toBeLessThan(sections.indexOf("Link details"));
    } finally {
      view.unmount();
    }
  });
});
