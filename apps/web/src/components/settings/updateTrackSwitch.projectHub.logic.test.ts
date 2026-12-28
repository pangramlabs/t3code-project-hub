import type { DesktopUpdateChannel, DesktopUpdateState } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "vite-plus/test";

import { offeredLocalSwitchRelease, prepareLocalTrackSwitch } from "./updateTrackSwitch.logic";

const STABLE = "0.1.3";

/** Like the desktop app, saving a track re-checks the feed and reports what it offers. */
function fakeBridge(offer: string | null | Error, own: Partial<DesktopUpdateState> = {}) {
  const saved: DesktopUpdateChannel[] = [];
  const base: DesktopUpdateState = {
    enabled: true,
    status: "up-to-date",
    channel: "nightly",
    currentVersion: "0.1.4-nightly.20261027.3796",
    hostArch: "x64",
    appArch: "x64",
    runningUnderArm64Translation: false,
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
    ...own,
  };
  return {
    saved,
    bridge: {
      setUpdateChannel: async (channel: DesktopUpdateChannel) => {
        saved.push(channel);
        if (offer instanceof Error) throw offer;
        return {
          ...base,
          channel,
          status: offer === null ? ("up-to-date" as const) : ("available" as const),
          availableVersion: offer,
        };
      },
    },
  };
}

const prepare = (bridge: ReturnType<typeof fakeBridge>["bridge"], reinstall = true) =>
  prepareLocalTrackSwitch(bridge, { channel: "latest", version: STABLE, reinstall });

describe("prepareLocalTrackSwitch", () => {
  it("installs whatever a fork's own feed offers on the track, though npm's release sorts above it", async () => {
    expect(await prepare(fakeBridge("0.1.3-hub.2", { ownReleases: true }).bridge)).toMatchObject({
      ok: true,
    });
    expect(await prepare(fakeBridge("0.1.3-hub.2").bridge)).toMatchObject({ ok: false });
    // Still only a build on the track being switched to.
    expect(
      await prepare(fakeBridge("0.1.4-nightly.20261028.3797", { ownReleases: true }).bridge),
    ).toMatchObject({ ok: false });
  });
});

describe("offeredLocalSwitchRelease", () => {
  const state = (offer: Partial<DesktopUpdateState>) =>
    ({ availableVersion: null, downloadedVersion: null, ...offer }) as DesktopUpdateState;

  it("names a build the switch would install, never the npm release it checked", () => {
    expect(offeredLocalSwitchRelease(state({ availableVersion: "0.1.4" }), "latest", STABLE)).toBe(
      "0.1.4",
    );
    expect(
      offeredLocalSwitchRelease(
        state({ downloadedVersion: "0.1.3-hub.2", ownReleases: true }),
        "latest",
        STABLE,
      ),
    ).toBe("0.1.3-hub.2");
    // Nothing offered on the new track yet: no version to show.
    expect(
      offeredLocalSwitchRelease(
        state({ availableVersion: "0.1.4-nightly.20261028.3797" }),
        "latest",
        STABLE,
      ),
    ).toBeNull();
    expect(offeredLocalSwitchRelease(state({}), "latest", STABLE)).toBeNull();
    expect(offeredLocalSwitchRelease(null, "latest", STABLE)).toBeNull();
  });
});
