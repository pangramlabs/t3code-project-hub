import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const sourceId = EnvironmentId.make("mac");
const vmId = EnvironmentId.make("vm");
const viaId = EnvironmentId.make("nucbox");

const mocks = vi.hoisted(() => ({
  link: vi.fn(async (_request: unknown): Promise<unknown> => undefined),
  pairThrough: vi.fn(async (_request: unknown): Promise<unknown> => undefined),
}));

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Mirrors upstream LinkEnvironmentDialog.browser.test.tsx to test a 3-machine through-route that single-host fakeEnvironment cannot construct
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((_command: unknown, options?: { readonly label?: string }) =>
    options?.label === "pair link through a linked environment"
      ? mocks.pairThrough
      : mocks.link) as never,
}));
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Mirrors upstream LinkEnvironmentDialog.browser.test.tsx to supply a 3-machine through-route and saved machine list
vi.mock(import("~/state/peerLinks"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    ...actual,
    peerLinkEnvironment: {
      ...actual.peerLinkEnvironment,
      pairLink: {
        ...actual.peerLinkEnvironment.pairLink,
        permissionAtom: () => allowed,
      },
    },
    useLinkableMachines: (() => [
      {
        environmentId: EnvironmentId.make("vm"),
        label: "vm",
        machine: "server",
        urls: ["https://vm.lan"],
        linked: false,
      },
    ]) as never,
    useLinkThroughRoutes: (() =>
      new Map([
        [
          EnvironmentId.make("vm"),
          {
            viaEnvironmentId: EnvironmentId.make("nucbox"),
            environmentId: EnvironmentId.make("vm"),
            label: "vm",
          },
        ],
      ])) as never,
    useLinkBackOffers: (() => ({ source: null, offerFor: () => ({ kind: "none" }) })) as never,
  };
});
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Mirrors upstream LinkEnvironmentDialog.browser.test.tsx to resolve the third relay environment
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: ((environmentId: string | null) =>
    environmentId === "nucbox"
      ? { environmentId, label: "nucbox", machine: "server" }
      : null) as never,
}));
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Mirrors upstream LinkEnvironmentDialog.browser.test.tsx so the target cannot direct-mint and routes through the third machine
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  usePreparedConnection: (() => Option.none()) as never,
  useEnvironmentScope: (() => false) as never,
  useEnvironmentScopeDenied: (() => true) as never,
}));

import { LinkEnvironmentDialog } from "./LinkedEnvironmentsSettings";

describe("LinkEnvironmentDialog (project hub)", () => {
  it("preserves saved link URLs when re-linking a machine-ID prefill through a third machine", async () => {
    mocks.link.mockReset();
    mocks.link.mockResolvedValue(AsyncResult.failure(Cause.interrupt()));
    mocks.pairThrough.mockReset();
    mocks.pairThrough.mockResolvedValue(
      AsyncResult.success({
        type: "credential",
        urls: ["https://vm.other.example"],
        environmentId: vmId,
        label: "vm",
        credential: "MINTED",
      }),
    );

    await using _screen = await render(
      <AppAtomRegistryProvider>
        <LinkEnvironmentDialog
          environmentId={sourceId}
          open
          onOpenChange={() => {}}
          prefill={{
            choice: vmId,
            urls: ["https://vm.custom.example"],
            access: "full-access",
          }}
        />
      </AppAtomRegistryProvider>,
    );

    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
    await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());

    expect(mocks.pairThrough).toHaveBeenCalledWith({
      environmentId: viaId,
      input: { environmentId: vmId, access: "full-access" },
    });
    expect(
      (mocks.link.mock.calls[0]![0] as { readonly input: Record<string, unknown> }).input,
    ).toMatchObject({
      url: "https://vm.custom.example",
      alternateUrls: ["https://vm.lan"],
      expectedEnvironmentId: vmId,
      pairingCode: "MINTED",
      access: "full-access",
    });
  });
});
