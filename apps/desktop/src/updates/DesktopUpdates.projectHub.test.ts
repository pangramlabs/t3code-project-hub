import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import { ReleaseFeedProvider, UPDATE_FEED_EMPTY_CODE } from "./ReleaseFeedProvider.ts";
import { flushCallbacks, makeHarness } from "./updatesTestHarness.ts";

describe("DesktopUpdates (Project Hub)", () => {
  it.effect("offers nothing, without an error, when the feed has nothing published", () => {
    const harness = makeHarness({
      checkForUpdates: Effect.fail(
        new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
          channel: "nightly",
          cause: Object.assign(new Error("nothing published"), { code: UPDATE_FEED_EMPTY_CODE }),
        }),
      ),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        assert.isTrue((yield* updates.check("manual")).checked);

        const state = yield* updates.getState;
        assert.equal(state.status, "up-to-date");
        assert.isNull(state.message);
        assert.isNull(state.availableVersion);
        assert.isNull(state.errorContext);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("keeps an undownloaded offer when a check's connection fails", () => {
    let failNextCheck = false;
    const harness = makeHarness({
      checkForUpdates: Effect.suspend(() =>
        failNextCheck
          ? Effect.fail(
              new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
                channel: "nightly",
                cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
              }),
            )
          : Effect.void,
      ),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;
        assert.equal((yield* updates.getState).availableVersion, "1.2.4");

        failNextCheck = true;
        yield* updates.check("manual");

        const state = yield* updates.getState;
        assert.equal(state.status, "available");
        assert.equal(state.availableVersion, "1.2.4");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("reads a GitHub feed through ReleaseFeedProvider", () => {
    const harness = makeHarness({
      env: { T3CODE_DESKTOP_MOCK_UPDATES: "false" },
      appUpdateYml: "provider: github\nowner: pingdotgg\nrepo: t3code\n",
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        assert.deepEqual(harness.feedUrls(), [
          {
            provider: "custom",
            owner: "pingdotgg",
            repo: "t3code",
            updateProvider: ReleaseFeedProvider,
          } as ElectronUpdater.ElectronUpdaterFeedUrl,
        ]);
        assert.isUndefined((yield* updates.getState).ownReleases);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("switches a fork's own build to Stable at whatever its feed offers", () => {
    const harness = makeHarness({
      appVersion: "0.1.13-nightly.20261129.3",
      beforeSetUpdateChannel: Effect.void,
      env: { T3CODE_DESKTOP_MOCK_UPDATES: "false" },
      appUpdateYml: "provider: github\nowner: pangramlabs\nrepo: t3code-project-hub\n",
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        assert.isTrue((yield* updates.getState).ownReleases);

        yield* updates.setChannel("latest", { minimumVersion: "0.1.13" });
        harness.emit("update-available", { version: "0.1.13-nightly.20261130.5" });
        yield* flushCallbacks;
        assert.isNull((yield* updates.getState).availableVersion);

        harness.emit("update-available", { version: "0.1.13-hub.2" });
        yield* flushCallbacks;
        const state = yield* updates.getState;
        assert.equal(state.availableVersion, "0.1.13-hub.2");
        assert.isTrue(state.ownReleases);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });
});
