import { ANOTHER_ADDRESS } from "@t3tools/client-runtime/link-request";
import {
  buildFleetGraph,
  type FleetEnvironmentInput,
  fleetEnvironmentNodeId,
  fleetStacks,
} from "@t3tools/client-runtime/environments-map";
import { AuthAccessReadScope, type AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PeerLinkCreateInput,
  PeerLinkSummary,
  PeerLinkTestResult,
} from "@t3tools/contracts/peerLink";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { confirmDialogsFor, resetConfirmDialogForTests } from "~/confirmDialog";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironments } from "~/state/environments";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { environmentSession } from "~/state/session";
import {
  ENVIRONMENT_ID,
  answerRpc,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import { FleetDetails } from "./EnvironmentsMapDetails";
import { LinkEnvironmentDialog, LinkedEnvironmentsSettings } from "./LinkedEnvironmentsSettings";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Replaces only the WebSocket ConnectionDriver layer with fakeEnvironment's in-process driver so real client-runtime RPC commands and permissions run end-to-end.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

const macId = EnvironmentId.make("environment-macbook");
const now = DateTime.makeUnsafe("2026-12-30T12:00:00.000Z");

const makeLink = (overrides: Partial<PeerLinkSummary> = {}): PeerLinkSummary => ({
  environmentId: macId,
  label: "MacBook Air",
  urls: ["https://macbook.tail.ts.net"],
  access: "full-access",
  linkedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
  expiresAt: DateTime.makeUnsafe("2027-01-25T00:00:00.000Z"),
  lastReachedAt: now,
  lastError: null,
  status: "reachable",
  ...overrides,
});

function ConnectedHarness({ children }: { readonly children: ReactNode }) {
  useEnvironments();
  return <>{children}</>;
}

function withRegistry(ui: ReactNode) {
  return (
    <AppAtomRegistryProvider>
      <ConnectedHarness>{ui}</ConnectedHarness>
    </AppAtomRegistryProvider>
  );
}

function overrideSessionScopes(scopes: ReadonlyArray<AuthEnvironmentScope>): Disposable {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.pathname === "/api/auth/session") {
      return new Response(
        JSON.stringify({
          authenticated: true,
          auth: {
            policy: "loopback-browser",
            bootstrapMethods: ["one-time-token"],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "t3_session",
          },
          scopes,
          sessionMethod: "browser-session-cookie",
          expiresAt: "2099-01-01T00:00:00.000Z",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return previousFetch(input, init);
  };
  appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
  return {
    [Symbol.dispose]: () => {
      globalThis.fetch = previousFetch;
      appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
    },
  };
}

function captureConfirmDialogs(): {
  readonly messages: string[];
  [Symbol.dispose]: () => void;
} {
  const messages: string[] = [];
  const queue = confirmDialogsFor(window);
  const unsubscribe = queue.subscribe(() => {
    const current = queue.read();
    if (current.status === "confirming") {
      messages.push(current.message);
      queue.respond(current, false);
      queue.completeClose(queue.read());
    }
  });
  return {
    messages,
    [Symbol.dispose]: () => {
      unsubscribe();
      resetConfirmDialogForTests();
    },
  };
}

describe("PeerLink diagnostic actions & repair UI (web)", () => {
  it("preserves prefill.access in LinkEnvironmentDialog instead of resetting to approval-required", async () => {
    using _env = installFakeEnvironment([]);
    const linkInputs: PeerLinkCreateInput[] = [];
    using _list = answerRpc(WS_METHODS.peerLinksList, () => Effect.succeed({ links: [] }));
    using _link = answerRpc(WS_METHODS.peerLinksLink, (input) => {
      linkInputs.push(input as PeerLinkCreateInput);
      return Effect.succeed(makeLink());
    });

    await using _screen = await render(
      withRegistry(
        <LinkEnvironmentDialog
          environmentId={ENVIRONMENT_ID}
          open
          onOpenChange={() => {}}
          prefill={{
            choice: ANOTHER_ADDRESS,
            address: "https://macbook.tail.ts.net",
            expected: { environmentId: macId, label: "MacBook Air" },
            access: "full-access",
          }}
        />,
      ),
    );

    await userEvent.fill(page.getByPlaceholder("From Sharing & access there, or t3 pair"), "CODE");
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));

    await vi.waitFor(() => expect(linkInputs).toHaveLength(1));
    expect(linkInputs[0]).toMatchObject({
      url: "https://macbook.tail.ts.net",
      access: "full-access",
      pairingCode: "CODE",
    });
  });

  it("omits troubleshooting noise on healthy links, runs live Test reconciliation, and preserves access on Re-link", async () => {
    using _env = installFakeEnvironment([]);
    using confirms = captureConfirmDialogs();
    let currentLinks: ReadonlyArray<PeerLinkSummary> = [makeLink()];
    const testCalls: unknown[] = [];
    const linkInputs: PeerLinkCreateInput[] = [];

    using _list = answerRpc(WS_METHODS.peerLinksList, () =>
      Effect.succeed({ links: currentLinks }),
    );
    using _names = answerRpc(WS_METHODS.peerLinksNames, () => Effect.succeed({ links: [] }));
    using _test = answerRpc(WS_METHODS.peerLinksTest, (input) => {
      testCalls.push(input);
      currentLinks = [makeLink({ lastError: null })];
      const result: PeerLinkTestResult = {
        ok: true,
        kind: "ok",
        message: "Connected to MacBook Air and verified authenticated MCP access.",
        nextStep: "This link is healthy and ready to use.",
      };
      return Effect.succeed(result);
    });
    using _link = answerRpc(WS_METHODS.peerLinksLink, (input) => {
      linkInputs.push(input as PeerLinkCreateInput);
      return Effect.succeed(makeLink());
    });

    // Healthy link: Re-link + Test present, zero troubleshooting alert noise.
    {
      await using screen = await render(
        withRegistry(
          <LinkedEnvironmentsSettings
            environmentId={ENVIRONMENT_ID}
            environmentLabel="devbox"
            isSearchTarget={false}
          />,
        ),
      );

      await expect.element(screen.getByRole("button", { name: "Re-link" })).toBeVisible();
      await expect.element(screen.getByRole("button", { name: "Test" })).toBeVisible();
      expect(screen.container.querySelector('[role="alert"]')).toBeNull();
    }

    // Failing legacy link: troubleshooting callout shown, Forget copy clarified, Test clears failure, Re-link preserves access.
    currentLinks = [
      makeLink({
        lastError:
          "This link to MacBook Air predates verified machine identity and must be refreshed. Click Re-link (no need to forget first).",
      }),
    ];
    appAtomRegistry.refresh(peerLinkEnvironment.list({ environmentId: ENVIRONMENT_ID, input: {} }));
    {
      await using screen = await render(
        withRegistry(
          <LinkedEnvironmentsSettings
            environmentId={ENVIRONMENT_ID}
            environmentLabel="devbox"
            isSearchTarget={false}
          />,
        ),
      );

      await expect
        .element(
          screen.getByText(
            "Click Re-link to refresh this link with verified machine identity (no need to forget first).",
          ),
        )
        .toBeVisible();

      await userEvent.click(screen.getByRole("button", { name: "Forget" }));
      await vi.waitFor(() => expect(confirms.messages).toHaveLength(1));
      expect(confirms.messages[0]).toContain(
        "Only use Forget to permanently remove this link; use Re-link to refresh credentials.",
      );

      await userEvent.click(screen.getByRole("button", { name: "Test" }));
      await vi.waitFor(() => expect(testCalls).toEqual([{ environmentId: macId }]));
      await expect
        .element(
          screen.getByText("Connected to MacBook Air and verified authenticated MCP access."),
        )
        .toBeVisible();

      await userEvent.click(screen.getByRole("button", { name: "Re-link" }));
      await userEvent.fill(
        page.getByPlaceholder("From Sharing & access there, or t3 pair"),
        "FRESH-CODE",
      );
      await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));

      await vi.waitFor(() => expect(linkInputs).toHaveLength(1));
      expect(linkInputs[0]).toMatchObject({
        access: "full-access",
        expectedEnvironmentId: macId,
        pairingCode: "FRESH-CODE",
      });
    }
  });

  it("hides Re-link, Test, and Forget actions when write access is denied", async () => {
    using _env = installFakeEnvironment([]);
    using _readOnly = overrideSessionScopes([AuthAccessReadScope]);
    using _list = answerRpc(WS_METHODS.peerLinksList, () =>
      Effect.succeed({
        links: [
          makeLink({
            lastError: "The linked environment no longer accepts this link.",
          }),
        ],
      }),
    );
    appAtomRegistry.refresh(peerLinkEnvironment.list({ environmentId: ENVIRONMENT_ID, input: {} }));

    await using screen = await render(
      withRegistry(
        <LinkedEnvironmentsSettings
          environmentId={ENVIRONMENT_ID}
          environmentLabel="devbox"
          isSearchTarget={false}
        />,
      ),
    );

    await expect
      .element(
        screen.getByText("Click Re-link to issue a fresh credential without forgetting this link."),
      )
      .toBeVisible();

    await vi.waitFor(() => {
      const buttonTexts = [...screen.container.querySelectorAll("button")].map((b) =>
        b.textContent?.trim(),
      );
      expect(buttonTexts).not.toContain("Re-link");
      expect(buttonTexts).not.toContain("Test");
      expect(buttonTexts).not.toContain("Forget");
    });
  });

  it("renders troubleshooting guidance under Status and wires Re-link & Test in Map LinkDetails", async () => {
    using _env = installFakeEnvironment([]);
    const testCalls: unknown[] = [];
    using _list = answerRpc(WS_METHODS.peerLinksList, () => Effect.succeed({ links: [] }));
    using _names = answerRpc(WS_METHODS.peerLinksNames, () => Effect.succeed({ links: [] }));
    using _test = answerRpc(WS_METHODS.peerLinksTest, (input) => {
      testCalls.push(input);
      const result: PeerLinkTestResult = {
        ok: false,
        kind: "revoked",
        message: "MacBook Air no longer accepts this link.",
        nextStep: "Click Re-link to issue a fresh credential without forgetting this link.",
      };
      return Effect.succeed(result);
    });

    const failingLink = makeLink({
      access: "auto",
      lastError: "The linked environment no longer accepts this link.",
    });
    const hostInput: FleetEnvironmentInput = {
      environmentId: ENVIRONMENT_ID,
      label: "devbox",
      machine: "server",
      phase: "connected",
      enabled: true,
      routes: [],
      activeRouteId: null,
      refusedRouteIds: [],
      offersLinks: true,
      canWriteAccess: true,
      hasLinkAddress: true,
      outgoing: { state: "loaded", links: [failingLink] },
    };
    const graph = buildFleetGraph({
      clientLabel: "This browser",
      environments: [hostInput],
      connectMachines: [],
      now,
    });
    const edgeId = `link:${fleetEnvironmentNodeId(ENVIRONMENT_ID)}>${fleetEnvironmentNodeId(macId)}`;
    const onRelink = vi.fn();

    await using screen = await render(
      withRegistry(
        <FleetDetails
          graph={graph}
          stacks={fleetStacks(graph, new Set())}
          environments={[]}
          connectProblem={null}
          selection={{ kind: "edge", id: edgeId }}
          found={null}
          onSelect={() => {}}
          onLinkFrom={() => {}}
          onLinkBack={() => {}}
          onRelink={onRelink}
          onToggleStack={() => {}}
          renderSavedEnvironment={() => null}
          renderConnectMachine={() => null}
          onAddEnvironment={() => {}}
        />,
      ),
    );

    await expect
      .element(
        screen.getByText("Click Re-link to issue a fresh credential without forgetting this link."),
      )
      .toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Re-link" }));
    expect(onRelink).toHaveBeenCalledOnce();
    expect(onRelink.mock.calls[0]?.[0]).toMatchObject({
      sourceEnvironmentId: ENVIRONMENT_ID,
      link: { environmentId: macId, access: "auto" },
    });

    await userEvent.click(screen.getByRole("button", { name: "Test" }));
    await vi.waitFor(() => expect(testCalls).toEqual([{ environmentId: macId }]));
  });

  it("resets prefilled access to approval-required when switching target address and restores it when returning", async () => {
    using _env = installFakeEnvironment([]);
    const linkInputs: PeerLinkCreateInput[] = [];
    using _list = answerRpc(WS_METHODS.peerLinksList, () => Effect.succeed({ links: [] }));
    using _link = answerRpc(WS_METHODS.peerLinksLink, (input) => {
      linkInputs.push(input as PeerLinkCreateInput);
      return Effect.succeed(makeLink());
    });

    await using _screen = await render(
      withRegistry(
        <LinkEnvironmentDialog
          environmentId={ENVIRONMENT_ID}
          open
          onOpenChange={() => {}}
          prefill={{
            choice: ANOTHER_ADDRESS,
            address: "https://macbook.tail.ts.net",
            expected: { environmentId: macId, label: "MacBook Air" },
            access: "full-access",
          }}
        />,
      ),
    );

    const addressInput = page.getByPlaceholder("https://box.example.ts.net");
    await userEvent.fill(addressInput, "https://other-box.example.ts.net");
    await userEvent.fill(page.getByPlaceholder("From Sharing & access there, or t3 pair"), "CODE");
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));

    await vi.waitFor(() => expect(linkInputs).toHaveLength(1));
    expect(linkInputs[0]).toMatchObject({
      url: "https://other-box.example.ts.net",
      access: "approval-required",
    });
  });

  it("updates Map LinkDetails status away from Reachable when a transient Test fails on a reachable link", async () => {
    using _env = installFakeEnvironment([]);
    using _list = answerRpc(WS_METHODS.peerLinksList, () => Effect.succeed({ links: [] }));
    using _names = answerRpc(WS_METHODS.peerLinksNames, () => Effect.succeed({ links: [] }));
    using _test = answerRpc(WS_METHODS.peerLinksTest, () => {
      const result: PeerLinkTestResult = {
        ok: false,
        kind: "unreachable",
        message: "MacBook Air did not answer on /mcp.",
        nextStep:
          "Make sure MacBook Air is online and reachable from this machine, then click Test.",
      };
      return Effect.succeed(result);
    });

    const reachableLink = makeLink();
    const hostInput: FleetEnvironmentInput = {
      environmentId: ENVIRONMENT_ID,
      label: "devbox",
      machine: "server",
      phase: "connected",
      enabled: true,
      routes: [],
      activeRouteId: null,
      refusedRouteIds: [],
      offersLinks: true,
      canWriteAccess: true,
      hasLinkAddress: true,
      outgoing: { state: "loaded", links: [reachableLink] },
    };
    const graph = buildFleetGraph({
      clientLabel: "This browser",
      environments: [hostInput],
      connectMachines: [],
      now,
    });
    const edgeId = `link:${fleetEnvironmentNodeId(ENVIRONMENT_ID)}>${fleetEnvironmentNodeId(macId)}`;

    await using screen = await render(
      withRegistry(
        <FleetDetails
          graph={graph}
          stacks={fleetStacks(graph, new Set())}
          environments={[]}
          connectProblem={null}
          selection={{ kind: "edge", id: edgeId }}
          found={null}
          onSelect={() => {}}
          onLinkFrom={() => {}}
          onLinkBack={() => {}}
          onRelink={() => {}}
          onToggleStack={() => {}}
          renderSavedEnvironment={() => null}
          renderConnectMachine={() => null}
          onAddEnvironment={() => {}}
        />,
      ),
    );

    await expect.element(screen.getByText("Reachable")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Test" }));
    await expect.element(screen.getByText("MacBook Air did not answer on /mcp.")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Reachable");
  });
});
