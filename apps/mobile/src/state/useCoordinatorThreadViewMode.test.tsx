import { RegistryContext } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type * as Atom from "effect/reactivity/Atom";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { Preferences } from "../persistence/mobile-preferences";

const mocks = vi.hoisted(() => ({
  savePreferencesSpy: vi.fn(),
  writablePreferencesAtom: null as Atom.Writable<
    AsyncResult.AsyncResult<Preferences, unknown>
  > | null,
}));

vi.mock("./preferences", async () => {
  const { AsyncResult: AR, Atom: A } = await import("effect/reactivity");
  const preferencesAtom = A.make<AsyncResult.AsyncResult<Preferences, unknown>>(AR.initial());
  mocks.writablePreferencesAtom = preferencesAtom;
  return {
    mobilePreferencesAtom: preferencesAtom,
    saveMobilePreferences: "mock-save-mobile-preferences",
  };
});

vi.mock("./use-atom-command", () => ({
  useAtomCommand: () => mocks.savePreferencesSpy,
}));

import { useCoordinatorThreadViewMode } from "./useCoordinatorThreadViewMode";

describe("useCoordinatorThreadViewMode", () => {
  afterEach(() => {
    mocks.savePreferencesSpy.mockClear();
  });

  it("defaults to For me when unset, preserves an explicit All activity preference, and persists changes", () => {
    const registry = AtomRegistry.make();
    const preferencesAtom = mocks.writablePreferencesAtom;
    expect(preferencesAtom).not.toBeNull();

    let capturedMode: "all" | "for_me" | undefined;
    let capturedSetMode: ((mode: "all" | "for_me") => void) | undefined;

    function Probe() {
      const [mode, setMode] = useCoordinatorThreadViewMode();
      capturedMode = mode;
      capturedSetMode = setMode;
      return createElement("span", null, mode);
    }

    const renderProbe = () =>
      renderToString(
        createElement(RegistryContext.Provider, { value: registry }, createElement(Probe)),
      );

    // Initial / loading state defaults to For me.
    registry.set(preferencesAtom!, AsyncResult.initial());
    renderProbe();
    expect(capturedMode).toBe("for_me");

    // Fresh persisted preferences without coordinatorThreadViewMode still default to For me.
    registry.set(preferencesAtom!, AsyncResult.success({}));
    renderProbe();
    expect(capturedMode).toBe("for_me");

    // Re-selecting the active mode does not trigger a redundant save.
    capturedSetMode?.("for_me");
    expect(mocks.savePreferencesSpy).not.toHaveBeenCalled();

    // Switching to All activity saves the explicit user choice.
    capturedSetMode?.("all");
    expect(mocks.savePreferencesSpy).toHaveBeenCalledWith({ coordinatorThreadViewMode: "all" });

    // Explicit saved All activity preference is preserved.
    registry.set(preferencesAtom!, AsyncResult.success({ coordinatorThreadViewMode: "all" }));
    renderProbe();
    expect(capturedMode).toBe("all");
  });
});
