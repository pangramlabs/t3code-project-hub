import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  applyCoordinatorModelOptionChange,
  buildCoordinatorModelUpdateInput,
  buildWorkerModelUpdateInput,
  formatMobileCoordinatorModelLabel,
  pickCoordinatorModelSelection,
  resolveCoordinatorModelStatus,
  shouldSkipCoordinatorModelSave,
  shouldSkipWorkerModelSave,
} from "./projectHubCoordinatorModel";

const OPUS: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-5-5",
  options: [{ id: "effort", value: "medium" }],
};

const NEON: ModelSelection = {
  instanceId: ProviderInstanceId.make("antigravity"),
  model: "gemini-4-neon",
  options: [{ id: "effort", value: "high" }],
};

describe("projectHubCoordinatorModel", () => {
  it("resolves fallback_active, fallback_pending, switch_pending, aligned, and inherited states", () => {
    expect(
      resolveCoordinatorModelStatus({
        configModelSelection: NEON,
        coordinatorSession: { activeModel: OPUS, fallbackFor: NEON },
      }),
    ).toEqual({
      mode: "fallback_active",
      configuredModel: NEON,
      activeModel: OPUS,
      fallbackFor: NEON,
      returnToPrimaryTarget: NEON,
    });

    // When config is null (inherited) on fallback, returnToPrimaryTarget falls back to fallbackFor.
    expect(
      resolveCoordinatorModelStatus({
        configModelSelection: null,
        coordinatorSession: { activeModel: OPUS, fallbackFor: NEON },
      }),
    ).toEqual({
      mode: "fallback_active",
      configuredModel: null,
      activeModel: OPUS,
      fallbackFor: NEON,
      returnToPrimaryTarget: NEON,
    });

    expect(
      resolveCoordinatorModelStatus({
        configModelSelection: NEON,
        coordinatorSession: { activeModel: NEON, fallbackFor: null, fallbackPending: true },
      }).mode,
    ).toBe("fallback_pending");

    expect(
      resolveCoordinatorModelStatus({
        configModelSelection: NEON,
        coordinatorSession: { activeModel: OPUS, fallbackFor: null },
      }).mode,
    ).toBe("switch_pending");

    expect(
      resolveCoordinatorModelStatus({
        configModelSelection: NEON,
        coordinatorSession: { activeModel: NEON, fallbackFor: null },
      }).mode,
    ).toBe("aligned");

    expect(
      resolveCoordinatorModelStatus({
        configModelSelection: null,
        coordinatorSession: null,
      }).mode,
    ).toBe("inherited");
  });

  it("formats catalog hits cleanly and falls back to instanceId/model", () => {
    const catalog = [
      {
        label: "Gemini 4 Neon",
        providerLabel: "Antigravity",
        selection: NEON,
      },
    ];
    expect(formatMobileCoordinatorModelLabel(NEON, catalog)).toBe("Antigravity · Gemini 4 Neon");
    expect(formatMobileCoordinatorModelLabel(OPUS, catalog)).toBe("claudeAgent/claude-opus-5-5");
    expect(formatMobileCoordinatorModelLabel(null, catalog)).toBeNull();
  });

  it("skips no-op saves when aligned, but never skips re-saving primary during fallback", () => {
    expect(
      shouldSkipCoordinatorModelSave({
        currentSelection: NEON,
        nextSelection: { ...NEON },
        statusMode: "aligned",
      }),
    ).toBe(true);
    expect(
      shouldSkipCoordinatorModelSave({
        currentSelection: NEON,
        nextSelection: { ...NEON },
        statusMode: "fallback_active",
      }),
    ).toBe(false);
    expect(
      shouldSkipCoordinatorModelSave({
        currentSelection: NEON,
        nextSelection: { ...NEON },
        statusMode: "fallback_pending",
      }),
    ).toBe(false);
    expect(
      shouldSkipCoordinatorModelSave({
        currentSelection: null,
        nextSelection: null,
        statusMode: "inherited",
      }),
    ).toBe(true);
    expect(
      shouldSkipCoordinatorModelSave({
        currentSelection: NEON,
        nextSelection: null,
        statusMode: "aligned",
      }),
    ).toBe(false);
  });

  it("builds updateConfig input for set and clear", () => {
    const projectId = ProjectId.make("proj-1");
    expect(buildCoordinatorModelUpdateInput({ projectId, nextSelection: NEON })).toEqual({
      projectId,
      coordinatorModelSelection: NEON,
    });
    expect(buildCoordinatorModelUpdateInput({ projectId, nextSelection: null })).toEqual({
      projectId,
      coordinatorModelSelection: null,
    });
  });

  it("updates model option selections cleanly via descriptors", () => {
    const updated = applyCoordinatorModelOptionChange({
      selection: OPUS,
      descriptors: [
        {
          id: "effort",
          label: "Effort",
          type: "select",
          currentValue: "medium",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
      ],
      change: { id: "effort", value: "high" },
    });
    expect(updated).toEqual({
      instanceId: OPUS.instanceId,
      model: OPUS.model,
      options: [{ id: "effort", value: "high" }],
    });
  });

  it("reselecting the same instanceId/model preserves saved custom options and skips redundant save when aligned", () => {
    const bareSheetOption: ModelSelection = {
      instanceId: OPUS.instanceId,
      model: OPUS.model,
    };
    const repicked = pickCoordinatorModelSelection(OPUS, bareSheetOption);
    expect(repicked).toBe(OPUS);
    expect(repicked.options).toEqual([{ id: "effort", value: "medium" }]);
    expect(
      shouldSkipCoordinatorModelSave({
        currentSelection: OPUS,
        nextSelection: repicked,
        statusMode: "aligned",
      }),
    ).toBe(true);
    // During active fallback, re-tapping the primary model still saves (to exit fallback) WITH custom options preserved.
    expect(
      shouldSkipCoordinatorModelSave({
        currentSelection: OPUS,
        nextSelection: repicked,
        statusMode: "fallback_active",
      }),
    ).toBe(false);

    // Selecting a different model starts fresh without carrying over old options.
    const switched = pickCoordinatorModelSelection(OPUS, {
      instanceId: NEON.instanceId,
      model: NEON.model,
    });
    expect(switched).toEqual({
      instanceId: NEON.instanceId,
      model: NEON.model,
    });
  });

  it("builds partial worker model patches per role and skips no-op worker saves", () => {
    const projectId = ProjectId.make("proj-1");
    expect(
      buildWorkerModelUpdateInput({
        projectId,
        role: "implementation",
        nextSelection: NEON,
      }),
    ).toEqual({
      projectId,
      workerModelPreferences: { implementation: NEON },
    });
    expect(
      buildWorkerModelUpdateInput({
        projectId,
        role: "review",
        nextSelection: null,
      }),
    ).toEqual({
      projectId,
      workerModelPreferences: { review: null },
    });

    expect(shouldSkipWorkerModelSave({ currentSelection: null, nextSelection: null })).toBe(true);
    expect(shouldSkipWorkerModelSave({ currentSelection: OPUS, nextSelection: { ...OPUS } })).toBe(
      true,
    );
    expect(shouldSkipWorkerModelSave({ currentSelection: OPUS, nextSelection: NEON })).toBe(false);
    expect(shouldSkipWorkerModelSave({ currentSelection: OPUS, nextSelection: null })).toBe(false);
  });
});
