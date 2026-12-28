import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { supportsProjectHubPrStacksConfig } from "@t3tools/client-runtime/project-hub-pr-stacks";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_PR_STACKS_CONFIG,
  PROJECT_HUB_PR_STACKS_MAX_INSTRUCTIONS_CHARS,
  type ProjectHubPrStacksConfig,
  type ProjectHubPrStacksConfigUpdateInput,
} from "@t3tools/contracts/projectHub";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { part, plural, T, useGT, Var } from "gt-react";
import { AlertTriangleIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { m as resolveMessage } from "../../i18n/messages";
import {
  getTextGenerationModelOptionsByInstance,
  resolveAppModelSelectionState,
  selectsPlanAgent,
} from "../../modelSelection";
import { useServerConfigs } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useTextGenerationTargets } from "../../textGenerators";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

const MAX_AGE_ALL_VALUE = "all";
const MAX_AGE_PRESET_DAYS = [7, 14, 30, 60] as const;

function formatSelectionLabel(
  selection: { readonly instanceId: ProviderInstanceId; readonly model: string },
  entries: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly displayName: string;
    readonly models: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
  }>,
): string {
  const entry = entries.find((candidate) => candidate.instanceId === selection.instanceId);
  const modelName =
    entry?.models.find((candidate) => candidate.slug === selection.model)?.name ?? selection.model;
  if (entry?.displayName) {
    return `${entry.displayName} · ${modelName}`;
  }
  return modelName;
}

function ProjectHubPrStacksEnvironmentSection({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const searchableSetting = useSearchableSetting();
  const settings = useEnvironmentSettings(environmentId);
  const providersByEnvironment = useEnvironmentProviders();
  const prStacks = useAtomValue(serverEnvironment.projectHubPrStacks);

  const canEdit = useAtomValue(
    serverEnvironment.projectHubPrStacksConfigUpdate.permissionAtom(environmentId),
  );

  const runGetConfig = useAtomCommand(serverEnvironment.projectHubPrStacksConfigGet, {
    reportFailure: false,
  });
  const runUpdateConfig = useAtomCommand(serverEnvironment.projectHubPrStacksConfigUpdate, {
    reportFailure: false,
  });

  const [config, setConfig] = useState<ProjectHubPrStacksConfig>(
    DEFAULT_PROJECT_HUB_PR_STACKS_CONFIG,
  );
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [instructionsDraft, setInstructionsDraft] = useState("");
  const [syncedInstructions, setSyncedInstructions] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads PR Stacks settings from the selected server environment
  useEffect(() => {
    let active = true;
    void (async () => {
      const result = await runGetConfig({ environmentId, input: {} });
      if (!active) return;
      if (result._tag === "Success") {
        setConfig(result.value);
        setInstructionsDraft(result.value.groupingInstructions ?? "");
        setSyncedInstructions(result.value.groupingInstructions);
        setLoadError(null);
      } else {
        setLoadError(
          thrownErrorMessage(squashAtomCommandFailure(result), resolveMessage) ??
            gt`Could not load PR Stacks settings.`,
        );
      }
      setLoaded(true);
    })();
    return () => {
      active = false;
    };
  }, [environmentId, gt, runGetConfig]);

  const serverProviders = providersByEnvironment.get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const textGenerationProviders = serverProviders.filter(
    (provider) => provider.supportsTextGeneration !== false,
  );
  const targets = useTextGenerationTargets({
    environmentId,
    settings,
    providers: textGenerationProviders,
    projectId: null,
    selections: [config.modelSelection, settings.textGenerationModelSelection],
  });
  const enabledInstanceIds = new Set(
    targets.entries
      .filter((entry) => entry.enabled && entry.isAvailable)
      .map((entry) => entry.instanceId),
  );
  const effectiveProviders = targets.providers.filter((provider) =>
    enabledInstanceIds.has(provider.instanceId),
  );
  const defaultSelection = resolveAppModelSelectionState(settings, effectiveProviders);
  const activeSelection =
    config.modelSelection !== null
      ? resolveAppModelSelectionState(
          { ...settings, textGenerationModelSelection: config.modelSelection },
          effectiveProviders,
        )
      : defaultSelection;
  const modelOptionsByInstance = getTextGenerationModelOptionsByInstance(
    settings,
    effectiveProviders,
    activeSelection.instanceId,
    activeSelection.model,
  );
  const activeInstanceEntry = targets.entries.find(
    (entry) => entry.instanceId === activeSelection.instanceId,
  );
  const hasAvailableProvider = targets.entries.some((entry) => entry.enabled && entry.isAvailable);

  const defaultModelLabel = formatSelectionLabel(defaultSelection, targets.entries);
  const activeModelLabel = formatSelectionLabel(activeSelection, targets.entries);

  const normalizedDraft = instructionsDraft.trim() || null;
  const instructionsDirty = normalizedDraft !== (syncedInstructions ?? null);
  const hasAnyInstructions =
    instructionsDraft.trim().length > 0 || (config.groupingInstructions ?? "").length > 0;

  const currentMaxAgeValue =
    config.maxPrAgeDays === null ? MAX_AGE_ALL_VALUE : String(config.maxPrAgeDays);
  const maxAgeValues: ReadonlyArray<string> = [
    MAX_AGE_ALL_VALUE,
    ...MAX_AGE_PRESET_DAYS.map(String),
    ...(config.maxPrAgeDays !== null &&
    !(MAX_AGE_PRESET_DAYS as ReadonlyArray<number>).includes(config.maxPrAgeDays)
      ? [String(config.maxPrAgeDays)]
      : []),
  ];

  const formatMaxAgeLabel = (value: string | null) => {
    if (value === null || value === MAX_AGE_ALL_VALUE) return gt`Show all open PRs`;
    const days = Number(value);
    if (!Number.isFinite(days) || days < 1) return gt`Show all open PRs`;
    return gt`${plural(
      { days },
      {
        one: part`Older than ${{ days }} day`,
        other: part`Older than ${{ days }} days`,
      },
    )}`;
  };

  const savePatch = async (patch: ProjectHubPrStacksConfigUpdateInput) => {
    if (!canEdit || saving) return;
    setSaving(true);
    const result = await runUpdateConfig({ environmentId, input: patch });
    setSaving(false);
    if (result._tag === "Success") {
      setConfig(result.value);
      if (patch.groupingInstructions !== undefined) {
        setInstructionsDraft(result.value.groupingInstructions ?? "");
        setSyncedInstructions(result.value.groupingInstructions);
      }
      setLoadError(null);
      prStacks.invalidateHost(environmentId);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: gt`PR Stacks settings saved`,
        }),
      );
      return;
    }
    const detail =
      thrownErrorMessage(squashAtomCommandFailure(result), resolveMessage) ??
      gt`Could not save PR Stacks settings.`;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not save PR Stacks settings`,
        description: detail,
      }),
    );
  };

  return (
    <SettingsSection
      {...searchableSetting("project-hub-pr-stacks")}
      description={gt`Customize how open pull request stacks are grouped and filtered on All Hubs.`}
    >
      {loadError ? (
        <div className="px-3 py-3 sm:px-4">
          <Alert variant="error">
            <AlertTriangleIcon />
            <AlertTitle>
              <T>Could not load PR Stacks settings</T>
            </AlertTitle>
            <AlertDescription>{loadError}</AlertDescription>
          </Alert>
        </div>
      ) : null}

      <SettingsRow
        {...searchableSetting("project-hub-pr-stacks-model")}
        description={
          config.modelSelection === null ? (
            <T>
              Follows the Text Generation model (<Var>{defaultModelLabel}</Var>).
            </T>
          ) : (
            <T>Model used to group open PR stacks into workstreams.</T>
          )
        }
        resetAction={
          config.modelSelection !== null && canEdit ? (
            <SettingResetButton
              ariaLabel={gt`Follow Text Generation model`}
              tooltip={gt`Follow Text Generation model`}
              disabled={saving || !loaded}
              onClick={() => void savePatch({ modelSelection: null })}
            />
          ) : null
        }
        control={
          !canEdit ? (
            <span className="text-sm text-muted-foreground">
              {config.modelSelection === null ? gt`Follow Text Generation model` : activeModelLabel}
            </span>
          ) : !hasAvailableProvider ? (
            <span className="text-sm text-muted-foreground">
              <T>No text generation providers available.</T>
            </span>
          ) : (
            <div className="flex flex-wrap items-center justify-end gap-2">
              <ProviderModelPicker
                environmentId={environmentId}
                activeInstanceId={activeSelection.instanceId}
                model={activeSelection.model}
                lockedProvider={null}
                instanceEntries={targets.entries}
                modelOptionsByInstance={modelOptionsByInstance}
                disabled={saving || !loaded}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                settingLabel={gt`Categorizer model`}
                {...(config.modelSelection === null
                  ? { triggerLabel: gt`Follow Text Generation model` }
                  : {})}
                onOpenProviderSetup={(instanceId: ProviderInstanceId) => {
                  void navigate({
                    to: "/settings/providers",
                    search: { environmentId, instanceId },
                  });
                }}
                onInstanceModelChange={(instanceId, model) =>
                  void savePatch({
                    modelSelection: pickModelSelection(
                      config.modelSelection ?? activeSelection,
                      instanceId,
                      model,
                    ),
                  })
                }
              />
              {config.modelSelection !== null && activeInstanceEntry ? (
                <TraitsPicker
                  provider={activeInstanceEntry.driverKind}
                  models={activeInstanceEntry.models}
                  model={activeSelection.model}
                  modelOptions={activeSelection.options ?? []}
                  allowPromptInjectedEffort={false}
                  includePlanAgent={selectsPlanAgent(activeSelection.options)}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onModelOptionsChange={(options) =>
                    void savePatch({
                      modelSelection: createModelSelection(
                        activeSelection.instanceId,
                        activeSelection.model,
                        options,
                      ),
                    })
                  }
                />
              ) : null}
            </div>
          )
        }
      />

      <SettingsRow
        {...searchableSetting("project-hub-pr-stacks-instructions")}
        description={gt`Optional instructions to steer semantic workstream buckets and naming.`}
      >
        <div className="mt-3 max-w-2xl space-y-2 pb-3.5">
          <Textarea
            dir="auto"
            rows={3}
            value={instructionsDraft}
            maxLength={PROJECT_HUB_PR_STACKS_MAX_INSTRUCTIONS_CHARS}
            disabled={!canEdit || saving || !loaded}
            aria-label={gt`Grouping instructions`}
            placeholder={gt`e.g. Prefer buckets: evals, verify, web, misc / cleanup. Group cross-repo model rollout PRs together.`}
            onChange={(event) => setInstructionsDraft(event.currentTarget.value)}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs tabular-nums text-muted-foreground">
              {gt`${{ count: instructionsDraft.length }} / ${{ limit: PROJECT_HUB_PR_STACKS_MAX_INSTRUCTIONS_CHARS }}`}
            </span>
            {canEdit ? (
              <div className="flex items-center gap-2">
                {hasAnyInstructions ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={saving || !loaded}
                    onClick={() => {
                      setInstructionsDraft("");
                      if (config.groupingInstructions !== null) {
                        void savePatch({ groupingInstructions: null });
                      }
                    }}
                  >
                    <T>Clear</T>
                  </Button>
                ) : null}
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!instructionsDirty || saving || !loaded}
                  onClick={() => void savePatch({ groupingInstructions: normalizedDraft })}
                >
                  <T>Save</T>
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      </SettingsRow>

      <SettingsRow
        {...searchableSetting("project-hub-pr-stacks-max-age")}
        description={gt`Hide open PR stacks that have not been updated within the selected window.`}
        control={
          <Select
            value={currentMaxAgeValue}
            disabled={!canEdit || saving || !loaded}
            onValueChange={(value) => {
              if (!value) return;
              const nextDays = value === MAX_AGE_ALL_VALUE ? null : Number(value);
              if (nextDays === config.maxPrAgeDays) return;
              void savePatch({ maxPrAgeDays: nextDays });
            }}
          >
            <SelectTrigger size="sm" className="w-full sm:w-52" aria-label={gt`Hide stale PRs`}>
              <SelectValue>{(value: string | null) => formatMaxAgeLabel(value)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {maxAgeValues.map((value) => (
                <SelectItem key={value} hideIndicator value={value}>
                  {formatMaxAgeLabel(value)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    </SettingsSection>
  );
}

function ProjectHubPrStacksEnvironmentGate({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const configs = useServerConfigs();
  const canRead = useAtomValue(
    serverEnvironment.projectHubPrStacksConfigGet.permissionAtom(environmentId),
  );
  const supported = supportsProjectHubPrStacksConfig(
    configs.get(environmentId)?.environment.capabilities,
  );
  if (!supported || !canRead) return null;
  return <ProjectHubPrStacksEnvironmentSection environmentId={environmentId} />;
}

export function ProjectHubPrStacksSettings() {
  const { environment } = useSettingsScope();
  if (!environment) return null;
  return (
    <ProjectHubPrStacksEnvironmentGate
      key={environment.environmentId}
      environmentId={environment.environmentId}
    />
  );
}
