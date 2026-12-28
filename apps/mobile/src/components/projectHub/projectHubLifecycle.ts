import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubConfig, ProjectHubHandoffTombstone } from "@t3tools/contracts/projectHub";

export type ProjectHubOnboardingMode = "new" | "disabled" | "handed_off";

export function resolveProjectHubOnboardingMode(input: {
  readonly hasExistingHub: boolean;
  readonly handoffTombstone: ProjectHubHandoffTombstone | null;
}): ProjectHubOnboardingMode {
  if (input.handoffTombstone !== null) {
    return "handed_off";
  }
  return input.hasExistingHub ? "disabled" : "new";
}

export function canTriggerProjectHubDisable(input: {
  readonly canDisable: boolean;
  readonly disabling: boolean;
  readonly config: Pick<ProjectHubConfig, "enabled"> | null;
}): boolean {
  return input.canDisable && !input.disabling && input.config?.enabled === true;
}

export function requestDisableProjectHub<TError>(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly canDisable: boolean;
  readonly disabling: boolean;
  readonly config: Pick<ProjectHubConfig, "enabled"> | null;
  readonly confirm: (onConfirm: () => void) => void;
  readonly setDisabling: (disabling: boolean) => void;
  readonly disableHub: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly projectId: ProjectId };
  }) => Promise<
    | { readonly _tag: "Success"; readonly value: ProjectHubConfig }
    | { readonly _tag: "Failure"; readonly cause: TError }
  >;
  readonly onError: (cause: TError) => void;
}): boolean {
  if (
    !canTriggerProjectHubDisable({
      canDisable: input.canDisable,
      disabling: input.disabling,
      config: input.config,
    })
  ) {
    return false;
  }

  input.confirm(() => {
    void (async () => {
      input.setDisabling(true);
      const result = await input.disableHub({
        environmentId: input.environmentId,
        input: { projectId: input.projectId },
      });
      input.setDisabling(false);
      if (result._tag !== "Success") {
        input.onError(result.cause);
      }
    })();
  });
  return true;
}
