import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderOptionDescriptor, ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  ProjectHubCoordinatorSessionState,
  ProjectHubUpdateConfigInput,
  ProjectHubWorkerModelPreferences,
} from "@t3tools/contracts/projectHub";
import {
  createModelSelection,
  modelSelectionsEqual,
  pickModelSelection,
} from "@t3tools/shared/model";

import type { ModelOption } from "../../lib/modelOptions";
import { applyProviderOptionSelection } from "../../lib/providerOptions";

export type CoordinatorModelStatusMode =
  | "fallback_active"
  | "fallback_pending"
  | "switch_pending"
  | "aligned"
  | "inherited";

export interface CoordinatorModelStatus {
  readonly mode: CoordinatorModelStatusMode;
  readonly configuredModel: ModelSelection | null;
  readonly activeModel: ModelSelection | null;
  readonly fallbackFor: ModelSelection | null;
  readonly returnToPrimaryTarget: ModelSelection | null;
}

export function resolveCoordinatorModelStatus(input: {
  readonly configModelSelection: ModelSelection | null | undefined;
  readonly coordinatorSession: ProjectHubCoordinatorSessionState | null | undefined;
}): CoordinatorModelStatus {
  const configuredModel = input.configModelSelection ?? null;
  const activeModel = input.coordinatorSession?.activeModel ?? null;
  const fallbackFor = input.coordinatorSession?.fallbackFor ?? null;
  const returnToPrimaryTarget = configuredModel ?? fallbackFor;

  if (fallbackFor !== null) {
    return {
      mode: "fallback_active",
      configuredModel,
      activeModel,
      fallbackFor,
      returnToPrimaryTarget,
    };
  }
  if (input.coordinatorSession?.fallbackPending === true) {
    return {
      mode: "fallback_pending",
      configuredModel,
      activeModel,
      fallbackFor: null,
      returnToPrimaryTarget,
    };
  }
  if (
    activeModel !== null &&
    configuredModel !== null &&
    !modelSelectionsEqual(activeModel, configuredModel)
  ) {
    return {
      mode: "switch_pending",
      configuredModel,
      activeModel,
      fallbackFor: null,
      returnToPrimaryTarget,
    };
  }
  return {
    mode: configuredModel === null ? "inherited" : "aligned",
    configuredModel,
    activeModel,
    fallbackFor: null,
    returnToPrimaryTarget,
  };
}

export function formatMobileCoordinatorModelLabel(
  selection: ModelSelection | null | undefined,
  modelOptions: ReadonlyArray<Pick<ModelOption, "label" | "providerLabel" | "selection">>,
): string | null {
  if (selection == null) return null;
  const matched = modelOptions.find(
    (option) =>
      option.selection.instanceId === selection.instanceId &&
      option.selection.model === selection.model,
  );
  if (matched) {
    return `${matched.providerLabel} · ${matched.label}`;
  }
  return `${selection.instanceId}/${selection.model}`;
}

export function pickCoordinatorModelSelection(
  currentSelection: ModelSelection | null,
  pickedSelection: Pick<ModelSelection, "instanceId" | "model">,
): ModelSelection {
  return pickModelSelection(currentSelection, pickedSelection.instanceId, pickedSelection.model);
}

export function shouldSkipCoordinatorModelSave(input: {
  readonly currentSelection: ModelSelection | null;
  readonly nextSelection: ModelSelection | null;
  readonly statusMode: CoordinatorModelStatusMode;
}): boolean {
  if (input.statusMode === "fallback_active" || input.statusMode === "fallback_pending") {
    return false;
  }
  if (input.currentSelection === null && input.nextSelection === null) {
    return true;
  }
  if (input.currentSelection === null || input.nextSelection === null) {
    return false;
  }
  return modelSelectionsEqual(input.currentSelection, input.nextSelection);
}

export function buildCoordinatorModelUpdateInput(input: {
  readonly projectId: ProjectId;
  readonly nextSelection: ModelSelection | null;
}): ProjectHubUpdateConfigInput {
  return {
    projectId: input.projectId,
    coordinatorModelSelection: input.nextSelection,
  };
}

export type WorkerModelRole = keyof ProjectHubWorkerModelPreferences;

export function shouldSkipWorkerModelSave(input: {
  readonly currentSelection: ModelSelection | null;
  readonly nextSelection: ModelSelection | null;
}): boolean {
  if (input.currentSelection === null && input.nextSelection === null) {
    return true;
  }
  if (input.currentSelection === null || input.nextSelection === null) {
    return false;
  }
  return modelSelectionsEqual(input.currentSelection, input.nextSelection);
}

export function buildWorkerModelUpdateInput(input: {
  readonly projectId: ProjectId;
  readonly role: WorkerModelRole;
  readonly nextSelection: ModelSelection | null;
}): ProjectHubUpdateConfigInput {
  return {
    projectId: input.projectId,
    workerModelPreferences: {
      [input.role]: input.nextSelection,
    },
  };
}

export function applyCoordinatorModelOptionChange(input: {
  readonly selection: ModelSelection;
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly change: ProviderOptionSelection;
}): ModelSelection | null {
  const nextOptions = applyProviderOptionSelection(input.descriptors, input.change);
  if (nextOptions === null) {
    return null;
  }
  return createModelSelection(input.selection.instanceId, input.selection.model, nextOptions);
}
