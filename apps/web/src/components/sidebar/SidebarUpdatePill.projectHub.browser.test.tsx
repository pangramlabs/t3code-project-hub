import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { APP_VERSION } from "~/branding";
import { SidebarUpdatePill } from "./SidebarUpdatePill";
import type { UpdateEverythingRow } from "./updateEverything.logic";

const mocks = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    revision: 0,
    isElectron: true,
    update: null as DesktopUpdateState | null,
    hasUpdates: false,
    version: null as string | null,
    rows: [] as ReadonlyArray<UpdateEverythingRow>,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify: () => {
      mocks.revision += 1;
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("../../state/desktopUpdate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/desktopUpdate")>()),
  useDesktopUpdateState: (await import("react")).useSyncExternalStore.bind(
    null,
    mocks.subscribe,
    () => mocks.update,
  ),
}));
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  get isElectron() {
    return mocks.isElectron;
  },
}));
vi.mock("./useUpdateEverything", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useUpdateEverything: () => {
      useSyncExternalStore(mocks.subscribe, () => mocks.revision);
      return {
        hasUpdates: mocks.hasUpdates,
        summary: "Update everything",
        version: mocks.version,
        providerCount: 0,
        rows: mocks.rows,
        machines: [],
        restarts: [],
      };
    },
  };
});

function setup(
  update: DesktopUpdateState | null,
  {
    isElectron = true,
    hasUpdates = false,
    version = null,
    rows = [],
  }: {
    isElectron?: boolean;
    hasUpdates?: boolean;
    version?: string | null;
    rows?: ReadonlyArray<UpdateEverythingRow>;
  } = {},
) {
  mocks.isElectron = isElectron;
  mocks.update = update;
  mocks.hasUpdates = hasUpdates;
  mocks.version = version;
  mocks.rows = rows;
}

describe("SidebarUpdatePill update everything", () => {
  it("shows this app's update as its current version and the new one", async () => {
    setup(null, {
      hasUpdates: true,
      version: "9.9.9",
      rows: [
        { environmentId: null, label: "This app", app: "this-app", skipped: null, providers: [] },
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    const row = page.getByRole("table").getByRole("row", { name: /This app/ });
    await expect
      .element(row.getByRole("cell", { name: `${APP_VERSION} → 9.9.9 restarts last`, exact: true }))
      .toBeVisible();
  });
});
