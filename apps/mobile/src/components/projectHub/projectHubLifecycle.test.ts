import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubConfig } from "@t3tools/contracts/projectHub";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  canTriggerProjectHubDisable,
  requestDisableProjectHub,
  resolveProjectHubOnboardingMode,
} from "./projectHubLifecycle";

const ENV_ID = EnvironmentId.make("env-mobile-hub");
const PROJECT_ID = ProjectId.make("proj-mobile-hub");

describe("projectHubLifecycle", () => {
  it("distinguishes new, turned-off, and handed-off onboarding modes", () => {
    expect(
      resolveProjectHubOnboardingMode({
        hasExistingHub: false,
        handoffTombstone: null,
      }),
    ).toBe("new");

    expect(
      resolveProjectHubOnboardingMode({
        hasExistingHub: true,
        handoffTombstone: null,
      }),
    ).toBe("disabled");

    expect(
      resolveProjectHubOnboardingMode({
        hasExistingHub: true,
        handoffTombstone: {
          movedTo: "devbox",
          movedAt: "2026-11-30T12:00:00.000Z",
          wasEnabled: true,
        },
      }),
    ).toBe("handed_off");
  });

  it("gates disable actions on permission, idle state, and enabled Hub config", () => {
    expect(
      canTriggerProjectHubDisable({
        canDisable: true,
        disabling: false,
        config: { enabled: true },
      }),
    ).toBe(true);

    expect(
      canTriggerProjectHubDisable({
        canDisable: false,
        disabling: false,
        config: { enabled: true },
      }),
    ).toBe(false);

    expect(
      canTriggerProjectHubDisable({
        canDisable: true,
        disabling: true,
        config: { enabled: true },
      }),
    ).toBe(false);

    expect(
      canTriggerProjectHubDisable({
        canDisable: true,
        disabling: false,
        config: { enabled: false },
      }),
    ).toBe(false);

    expect(
      canTriggerProjectHubDisable({
        canDisable: true,
        disabling: false,
        config: null,
      }),
    ).toBe(false);
  });

  it("confirms before calling projectHubDisable and surfaces failures cleanly", async () => {
    const confirmCallbacks: Array<() => void> = [];
    const disablingStates: Array<boolean> = [];
    const disableHub = vi.fn(async () => ({
      _tag: "Success" as const,
      value: { projectId: PROJECT_ID, enabled: false } as ProjectHubConfig,
    }));
    const onError = vi.fn();

    // Denied permission skips confirmation entirely.
    expect(
      requestDisableProjectHub({
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        canDisable: false,
        disabling: false,
        config: { enabled: true },
        confirm: (cb) => confirmCallbacks.push(cb),
        setDisabling: (next) => disablingStates.push(next),
        disableHub,
        onError,
      }),
    ).toBe(false);
    expect(confirmCallbacks).toHaveLength(0);
    expect(disableHub).not.toHaveBeenCalled();

    // Allowed permission asks for confirmation first and does not call RPC until confirmed.
    expect(
      requestDisableProjectHub({
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        canDisable: true,
        disabling: false,
        config: { enabled: true },
        confirm: (cb) => confirmCallbacks.push(cb),
        setDisabling: (next) => disablingStates.push(next),
        disableHub,
        onError,
      }),
    ).toBe(true);
    expect(confirmCallbacks).toHaveLength(1);
    expect(disableHub).not.toHaveBeenCalled();

    // Confirming invokes projectHubDisable and resets busy state.
    confirmCallbacks[0]!();
    await Promise.resolve();
    await Promise.resolve();
    expect(disableHub).toHaveBeenCalledTimes(1);
    expect(disableHub).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { projectId: PROJECT_ID },
    });
    expect(disablingStates).toEqual([true, false]);
    expect(onError).not.toHaveBeenCalled();

    // Failures reset busy state and report the cause via onError.
    const failingDisable = vi.fn(async () => ({
      _tag: "Failure" as const,
      cause: "disable failed",
    }));
    disablingStates.length = 0;
    confirmCallbacks.length = 0;
    requestDisableProjectHub({
      environmentId: ENV_ID,
      projectId: PROJECT_ID,
      canDisable: true,
      disabling: false,
      config: { enabled: true },
      confirm: (cb) => confirmCallbacks.push(cb),
      setDisabling: (next) => disablingStates.push(next),
      disableHub: failingDisable,
      onError,
    });
    confirmCallbacks[0]!();
    await Promise.resolve();
    await Promise.resolve();
    expect(disablingStates).toEqual([true, false]);
    expect(onError).toHaveBeenCalledWith("disable failed");
  });
});
