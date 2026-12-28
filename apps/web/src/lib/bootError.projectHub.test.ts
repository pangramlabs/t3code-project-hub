import type { DesktopBridge, DesktopCliCommandState } from "@t3tools/contracts/ipc";
import { describe, expect, it, vi } from "vite-plus/test";

import { BOOT_ERROR_DOWNLOAD_URL, BOOT_ERROR_ISSUE_URL, resolveTriageCommand } from "./bootError";

const desktopWith = (getState: () => Promise<DesktopCliCommandState>) =>
  ({ cliCommand: { getState } }) as unknown as DesktopBridge;

const notOnPath = (launcherPath: string | null): DesktopCliCommandState => ({
  supported: launcherPath !== null,
  installedPath: null,
  onPath: false,
  launcherPath,
});

describe("resolveTriageCommand", () => {
  it("falls back to t3 triage without a usable desktop launcher", async () => {
    using _warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(resolveTriageCommand(undefined)).resolves.toBe("t3 triage");
    await expect(resolveTriageCommand({} as DesktopBridge)).resolves.toBe("t3 triage");
    await expect(resolveTriageCommand(desktopWith(async () => notOnPath(null)))).resolves.toBe(
      "t3 triage",
    );
    const staleWindowsPathEntry = { ...notOnPath(null), supported: true, onPath: true };
    await expect(
      resolveTriageCommand(desktopWith(async () => staleWindowsPathEntry)),
    ).resolves.toBe("t3 triage");
    await expect(
      resolveTriageCommand(desktopWith(() => Promise.reject(new Error("ipc closed")))),
    ).resolves.toBe("t3 triage");
  });
});

describe("boot error links", () => {
  it("points download and issue links at the B3 Project Hub repository", () => {
    expect(BOOT_ERROR_DOWNLOAD_URL).toBe(
      "https://github.com/pangramlabs/t3code-project-hub/releases",
    );
    expect(BOOT_ERROR_ISSUE_URL).toBe(
      "https://github.com/pangramlabs/t3code-project-hub/issues/new",
    );
  });
});
