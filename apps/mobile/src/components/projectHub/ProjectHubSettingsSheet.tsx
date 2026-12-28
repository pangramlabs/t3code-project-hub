import {
  voiceCallCopy,
  saveCallLimits,
  parseCallLimits,
} from "@t3tools/client-runtime/project-hub-call";
import { useAtomValue } from "@effect/atom-react";
import { newHubTrackedFolders } from "@t3tools/client-runtime/project-hub-new-hub";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderOptionDescriptor, ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  computeNextAttentionTransitionMs,
  DEFAULT_PROJECT_HUB_PR_STACK_CLI,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  evaluateAttentionSuppression,
  isValidIanaTimezone,
  MAX_PROJECT_HUB_REVIEW_ROUNDS,
  type ProjectHubAttentionMode,
  type ProjectHubAttentionPolicy,
  type ProjectHubAttentionPolicyPatch,
  type ProjectHubPrStackCli,
  type ProjectHubReviewPolicyPatch,
  type ProjectHubSnapshot,
  type ProjectHubWorkerModelPreferences,
} from "@t3tools/contracts/projectHub";
import { msg, type Msg, T, useGT, useMessages, Var } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { ProjectRepositoriesSection } from "../../features/settings/ProjectRepositoriesSection";
import {
  buildModelOptions,
  groupByProvider,
  type ModelOption,
  type ProviderGroup,
} from "../../lib/modelOptions";
import { resolveProviderOptionDescriptors } from "../../lib/providerOptions";
import { useEnvironmentServerConfig } from "../../state/entities";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderIcon } from "../ProviderIcon";
import { StatusPill } from "../StatusPill";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../ui/AppText";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import * as Dialog from "../ui/Dialog";
import { SelectionRow } from "../ui/SelectionRow";
import { Sheet } from "../ui/Sheet";
import { ThemedSwitch } from "../ui/ThemedSwitch";
import { ProjectHubAutomationsSection } from "./ProjectHubAutomationsSection";
import {
  applyCoordinatorModelOptionChange,
  buildCoordinatorModelUpdateInput,
  buildWorkerModelUpdateInput,
  formatMobileCoordinatorModelLabel,
  pickCoordinatorModelSelection,
  resolveCoordinatorModelStatus,
  shouldSkipCoordinatorModelSave,
  shouldSkipWorkerModelSave,
  type WorkerModelRole,
} from "./projectHubCoordinatorModel";
import { requestDisableProjectHub } from "./projectHubLifecycle";
import { ProjectHubMarkdown } from "./ProjectHubMarkdown";
import {
  buildMobileQuietHoursPatch,
  formatQuietHour,
  serializeQuietHours,
  stepQuietHour,
} from "./projectHubQuietHours";

const ATTENTION_MODES: ReadonlyArray<{
  readonly value: ProjectHubAttentionMode;
  readonly label: string | Msg;
}> = [
  { value: "quiet", label: msg({ context: "Project Hub attention mode" })`Quiet` },
  { value: "balanced", label: msg({ context: "Project Hub attention mode" })`Balanced` },
  { value: "active", label: msg({ context: "Project Hub attention mode" })`Active` },
];

const PR_STACK_CLI_OPTIONS: ReadonlyArray<{
  readonly value: ProjectHubPrStackCli;
  readonly label: string | Msg;
}> = [
  {
    value: "default",
    label: msg({ context: "Project Hub PR stack CLI" })`Default (GitHub / forge)`,
  },
  { value: "graphite", label: msg({ context: "Project Hub PR stack CLI" })`Graphite (gt)` },
];

const DEFAULT_WORKER_MODEL_PREFERENCES: ProjectHubWorkerModelPreferences = {
  implementation: null,
  review: null,
};

const WORKER_MODEL_ROLES: ReadonlyArray<{
  readonly role: WorkerModelRole;
  readonly title: string | Msg;
  readonly description: string | Msg;
  readonly pickerAccessibilityLabel: string | Msg;
  readonly resetAccessibilityLabel: string | Msg;
  readonly inheritSubtitle: string | Msg;
}> = [
  {
    role: "implementation",
    title: msg("Implementation Worker"),
    description: msg(
      "Default for implementation, research, design & testing workers. Leave unset to inherit the Coordinator or project default.",
    ),
    pickerAccessibilityLabel: msg("Implementation worker model"),
    resetAccessibilityLabel: msg("Reset implementation worker model to default"),
    inheritSubtitle: msg("Inherit the Coordinator or project default model."),
  },
  {
    role: "review",
    title: msg("Code Review Worker"),
    description: msg(
      "Model for independent code review workers. Leave unset to inherit the default model.",
    ),
    pickerAccessibilityLabel: msg("Code review worker model"),
    resetAccessibilityLabel: msg("Reset code review worker model to default"),
    inheritSubtitle: msg("Inherit the Coordinator or project default model."),
  },
];

type ActiveModelPicker = "coordinator" | WorkerModelRole | null;

function ModelPreferenceControl(props: {
  readonly title?: string | undefined;
  readonly description: string;
  readonly pickerAccessibilityLabel: string;
  readonly resetAccessibilityLabel: string;
  readonly unsetLabel: string;
  readonly selection: ModelSelection | null;
  readonly selectedOption: ModelOption | null;
  readonly configuredLabel: string | null;
  readonly optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly hasProviders: boolean;
  readonly canUpdateConfig: boolean;
  readonly disabled: boolean;
  readonly onOpenPicker: () => void;
  readonly onOptionChange: (change: ProviderOptionSelection) => void;
  readonly onClear: () => void;
}) {
  const gt = useGT();

  return (
    <View className="gap-3">
      <View className="gap-0.5">
        {props.title ? (
          <Text textRole="footnote" className="font-t3-medium text-foreground">
            {props.title}
          </Text>
        ) : null}
        <Text textRole="caption" className="text-foreground-muted">
          {props.description}
        </Text>
      </View>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.pickerAccessibilityLabel}
        disabled={props.disabled || !props.hasProviders}
        onPress={props.onOpenPicker}
        className="flex-row items-center justify-between gap-2 rounded-xl border border-border-subtle bg-screen px-3 py-2.5 active:opacity-70"
      >
        <View className="min-w-0 flex-1 flex-row items-center gap-2.5">
          {props.selectedOption ? (
            <ProviderIcon
              iconUrl={props.selectedOption.providerIconUrl}
              provider={props.selectedOption.providerDriver}
              size={16}
            />
          ) : (
            <SymbolView name="robot" size={16} tintColorClassName="accent-foreground-muted" />
          )}
          <View className="min-w-0 flex-1 gap-0.5">
            <Text textRole="footnote" numberOfLines={1} className="font-t3-medium text-foreground">
              {props.configuredLabel ?? props.unsetLabel}
            </Text>
            {!props.hasProviders ? (
              <Text textRole="caption" className="text-foreground-muted">
                <T>No providers available</T>
              </Text>
            ) : null}
          </View>
        </View>
        {props.canUpdateConfig && props.hasProviders ? (
          <SymbolView name="chevron.right" size={14} tintColorClassName="accent-foreground-muted" />
        ) : null}
      </Pressable>

      {props.selection !== null && props.optionDescriptors.length > 0 ? (
        <View className="gap-2">
          {props.optionDescriptors.map((descriptor) => (
            <View key={descriptor.id} className="gap-1.5">
              <Text textRole="caption" className="text-foreground-muted">
                {descriptor.label}
              </Text>
              {descriptor.type === "select" ? (
                <View className="flex-row flex-wrap gap-1.5">
                  {descriptor.options.map((option) => (
                    <Chip
                      key={option.id}
                      label={option.label}
                      size="small"
                      selected={descriptor.currentValue === option.id}
                      disabled={props.disabled}
                      onPress={() =>
                        props.onOptionChange({
                          id: descriptor.id,
                          value: option.id,
                        })
                      }
                    />
                  ))}
                </View>
              ) : (
                <View className="flex-row flex-wrap gap-1.5">
                  <Chip
                    label={descriptor.currentValue ? gt`Enabled` : gt`Disabled`}
                    size="small"
                    selected={descriptor.currentValue === true}
                    disabled={props.disabled}
                    onPress={() =>
                      props.onOptionChange({
                        id: descriptor.id,
                        value: !descriptor.currentValue,
                      })
                    }
                  />
                </View>
              )}
            </View>
          ))}
        </View>
      ) : null}

      {props.selection !== null && props.canUpdateConfig ? (
        <View className="flex-row flex-wrap gap-2">
          <Chip
            label={gt({ context: "clear model override" })`Clear`}
            accessibilityLabel={props.resetAccessibilityLabel}
            icon="arrow.uturn.backward"
            size="small"
            disabled={props.disabled}
            onPress={props.onClear}
          />
        </View>
      ) : null}
    </View>
  );
}

function ModelSelectionPickerSheet(props: {
  readonly title: string;
  readonly inheritTitle: string;
  readonly inheritSubtitle: string;
  readonly selection: ModelSelection | null;
  readonly providerGroups: ReadonlyArray<ProviderGroup>;
  readonly saving: boolean;
  readonly disabled: boolean;
  readonly onClose: () => void;
  readonly onSelect: (nextSelection: ModelSelection | null) => void;
}) {
  return (
    <Sheet title={props.title} dismissDisabled={props.saving} onClose={props.onClose}>
      <ScrollView
        className="flex-1 bg-sheet"
        contentContainerClassName="gap-4 px-4 py-4 pb-10"
        contentInsetAdjustmentBehavior="automatic"
      >
        <View>
          <SelectionRow
            title={props.inheritTitle}
            subtitle={props.inheritSubtitle}
            selected={props.selection === null}
            isFirst
            isLast
            disabled={props.disabled}
            onPress={() => props.onSelect(null)}
          />
        </View>

        {props.providerGroups.map((group) => (
          <View key={group.providerKey} className="gap-1.5">
            <Text
              textRole="caption"
              className="px-2 font-t3-semibold uppercase text-foreground-muted"
            >
              {group.providerLabel}
            </Text>
            <View>
              {group.models.map((option, index) => {
                const isSelected =
                  props.selection !== null &&
                  option.selection.instanceId === props.selection.instanceId &&
                  option.selection.model === props.selection.model;
                return (
                  <SelectionRow
                    key={option.key}
                    title={option.label}
                    subtitle={option.subtitle}
                    leading={
                      <ProviderIcon
                        iconUrl={option.providerIconUrl}
                        provider={option.providerDriver}
                        size={18}
                      />
                    }
                    selected={isSelected}
                    isFirst={index === 0}
                    isLast={index === group.models.length - 1}
                    disabled={props.disabled || option.isUnavailable}
                    onPress={() =>
                      props.onSelect(
                        pickCoordinatorModelSelection(props.selection, option.selection),
                      )
                    }
                  />
                );
              })}
            </View>
          </View>
        ))}
      </ScrollView>
    </Sheet>
  );
}

export function ProjectHubSettingsSheet(props: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly project?: EnvironmentProject | null | undefined;
  readonly snapshot: ProjectHubSnapshot;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
  readonly onOpenProjectSettings?: (() => void) | undefined;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const { snapshot, environmentId, projectId, project } = props;
  const config = snapshot.config;
  const serverGoal = config?.goal ?? "";
  const serverAttention: ProjectHubAttentionPolicy = config?.attentionPolicy ?? {
    mode: "balanced",
    digestIntervalMinutes: 60,
  };
  const serverReviewPolicy = config?.reviewPolicy ?? DEFAULT_PROJECT_HUB_REVIEW_POLICY;
  const serverPrStackCli = config?.prStackCli ?? DEFAULT_PROJECT_HUB_PR_STACK_CLI;
  const [savingPrStackCli, setSavingPrStackCli] = useState(false);

  const canUpdateConfig = useAtomValue(
    serverEnvironment.projectHubUpdateConfig.permissionAtom(environmentId),
  );
  const canDisableHub = useAtomValue(
    serverEnvironment.projectHubDisable.permissionAtom(environmentId),
  );

  const [minutesDraft, setMinutes] = useState<string | null>(null);
  const [usdDraft, setUsd] = useState<string | null>(null);
  const [limitError, setLimitError] = useState<string | null>(null);
  const [savingLimits, setSavingLimits] = useState(false);
  const minutes = minutesDraft ?? String(config?.voiceCallMinutes ?? 10);
  const usd = usdDraft ?? String(config?.voiceCallUsd ?? 1);
  const validLimits = parseCallLimits(minutes, usd);
  const limitMessage = validLimits ? limitError : voiceCallCopy.invalid;
  const [syncedGoal, setSyncedGoal] = useState(serverGoal);
  const [goalDraft, setGoalDraft] = useState(serverGoal);
  const [editingGoal, setEditingGoal] = useState(false);
  if (syncedGoal !== serverGoal) {
    setSyncedGoal(serverGoal);
    setGoalDraft(serverGoal);
  }

  const serverQuietHours = serverAttention.quietHours ?? null;
  const serverQuietHoursKey = serializeQuietHours(serverQuietHours);
  const [syncedQuietHoursKey, setSyncedQuietHoursKey] = useState(serverQuietHoursKey);
  const [quietHoursBaseline, setQuietHoursBaseline] = useState(serverQuietHours);
  const [editingQuietHours, setEditingQuietHours] = useState(false);
  const [quietHoursEnabledDraft, setQuietHoursEnabledDraft] = useState(
    serverQuietHours?.enabled ?? false,
  );
  const [quietStartDraft, setQuietStartDraft] = useState(serverQuietHours?.startHour ?? 22);
  const [quietEndDraft, setQuietEndDraft] = useState(serverQuietHours?.endHour ?? 7);
  const [quietTimezoneDraft, setQuietTimezoneDraft] = useState(serverQuietHours?.timezone ?? "");
  if (syncedQuietHoursKey !== serverQuietHoursKey) {
    setSyncedQuietHoursKey(serverQuietHoursKey);
    setQuietHoursBaseline(serverQuietHours);
    setQuietHoursEnabledDraft(serverQuietHours?.enabled ?? false);
    setQuietStartDraft(serverQuietHours?.startHour ?? 22);
    setQuietEndDraft(serverQuietHours?.endHour ?? 7);
    setQuietTimezoneDraft(serverQuietHours?.timezone ?? "");
  }

  const [savingGoal, setSavingGoal] = useState(false);
  const [savingAttention, setSavingAttention] = useState(false);
  const [savingReviewPolicy, setSavingReviewPolicy] = useState(false);
  const [savingCoordinatorModel, setSavingCoordinatorModel] = useState(false);
  const [busyWorkerRoles, setBusyWorkerRoles] = useState<ReadonlySet<WorkerModelRole>>(
    () => new Set(),
  );
  const [activeModelPicker, setActiveModelPicker] = useState<ActiveModelPicker>(null);
  const [disablingHub, setDisablingHub] = useState(false);
  const [policyNowMs, setPolicyNowMs] = useState(() => Date.now());

  const updateVoicePolicy = useAtomCommand(serverEnvironment.projectHubUpdateConfig);
  const updateConfig = useAtomCommand(serverEnvironment.projectHubUpdateConfig, {
    reportFailure: false,
  });
  const saveLimits = async () => {
    setSavingLimits(true);
    const error = await saveCallLimits(minutes, usd, (limits) =>
      updateConfig({ environmentId, input: { projectId, ...limits } }),
    );
    setSavingLimits(false);
    setLimitError(error);
    if (!error) {
      setMinutes(null);
      setUsd(null);
    }
  };
  const disableHub = useAtomCommand(serverEnvironment.projectHubDisable, {
    reportFailure: false,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes live DND / Quiet Hours status at the next quiet-hours boundary or pause expiry
  useEffect(() => {
    const nowMs = Date.now();
    const stateStatus = evaluateAttentionSuppression(
      policyNowMs,
      serverAttention,
      snapshot.serverTimeZone,
    );
    const liveStatus = evaluateAttentionSuppression(
      nowMs,
      serverAttention,
      snapshot.serverTimeZone,
    );
    if (
      stateStatus.suppressed !== liveStatus.suppressed ||
      stateStatus.activeReason !== liveStatus.activeReason ||
      stateStatus.paused !== liveStatus.paused ||
      stateStatus.pausedReason !== liveStatus.pausedReason ||
      stateStatus.inQuietHoursWindow !== liveStatus.inQuietHoursWindow
    ) {
      const immediateId = setTimeout(() => {
        setPolicyNowMs(Date.now());
      }, 0);
      return () => clearTimeout(immediateId);
    }
    const nextTransitionMs = computeNextAttentionTransitionMs(
      nowMs,
      serverAttention,
      snapshot.serverTimeZone,
    );
    if (nextTransitionMs === null) return;
    const remainingMs = nextTransitionMs - nowMs;
    if (remainingMs > 2_147_483_647) return;
    const timeoutId = setTimeout(
      () => {
        setPolicyNowMs(Date.now());
      },
      Math.max(0, remainingMs) + 50,
    );
    return () => clearTimeout(timeoutId);
  }, [policyNowMs, serverAttention, snapshot.serverTimeZone]);

  const serverConfig = useEnvironmentServerConfig(environmentId);
  const resolveModelSlot = (selection: ModelSelection | null) => {
    const modelOptions = buildModelOptions(serverConfig, selection, undefined, projectId);
    const providerGroups = groupByProvider(modelOptions);
    const selectedOption =
      modelOptions.find(
        (option) =>
          selection !== null &&
          option.selection.instanceId === selection.instanceId &&
          option.selection.model === selection.model,
      ) ?? null;
    const optionDescriptors = resolveProviderOptionDescriptors({
      capabilities: selectedOption?.capabilities,
      selections: selection?.options,
    });
    const configuredLabel = formatMobileCoordinatorModelLabel(selection, modelOptions);
    return {
      modelOptions,
      providerGroups,
      selectedOption,
      optionDescriptors,
      configuredLabel,
    };
  };

  const coordinatorModelSelection = config?.coordinatorModelSelection ?? null;
  const coordinatorSlot = resolveModelSlot(coordinatorModelSelection);
  const coordinatorModelStatus = resolveCoordinatorModelStatus({
    configModelSelection: coordinatorModelSelection,
    coordinatorSession: snapshot.coordinatorSession,
  });
  const coordinatorConfiguredLabel = formatMobileCoordinatorModelLabel(
    coordinatorModelStatus.configuredModel,
    coordinatorSlot.modelOptions,
  );
  const coordinatorActiveLabel = formatMobileCoordinatorModelLabel(
    coordinatorModelStatus.activeModel,
    coordinatorSlot.modelOptions,
  );
  const coordinatorPrimaryLabel = formatMobileCoordinatorModelLabel(
    coordinatorModelStatus.returnToPrimaryTarget,
    coordinatorSlot.modelOptions,
  );
  const coordinatorControlsDisabled = savingCoordinatorModel || config === null || !canUpdateConfig;

  const workerModelPreferences: ProjectHubWorkerModelPreferences =
    config?.workerModelPreferences ?? DEFAULT_WORKER_MODEL_PREFERENCES;
  const workerSlots = {
    implementation: resolveModelSlot(workerModelPreferences.implementation),
    review: resolveModelSlot(workerModelPreferences.review),
  };

  const suppression = evaluateAttentionSuppression(
    policyNowMs,
    serverAttention,
    snapshot.serverTimeZone,
  );
  const suppressionPill = suppression.suppressed
    ? {
        label: suppression.activeReason === "quiet_hours" ? gt`Quiet hours` : gt`DND active`,
        pillClassName: "bg-warning",
        textClassName: "text-warning-foreground",
      }
    : suppression.paused
      ? {
          label: gt`Paused`,
          pillClassName: "bg-update",
          textClassName: "text-update-foreground",
        }
      : null;

  const trimmedQuietTimezone = quietTimezoneDraft.trim();
  const quietTimezoneValid =
    trimmedQuietTimezone.length === 0 || isValidIanaTimezone(trimmedQuietTimezone);
  const quietRangeValid = !quietHoursEnabledDraft || quietStartDraft !== quietEndDraft;
  const quietHoursDirty =
    quietHoursEnabledDraft !== (quietHoursBaseline?.enabled ?? false) ||
    quietStartDraft !== (quietHoursBaseline?.startHour ?? 22) ||
    quietEndDraft !== (quietHoursBaseline?.endHour ?? 7) ||
    trimmedQuietTimezone !== (quietHoursBaseline?.timezone ?? "");
  const quietHoursWindowLabel =
    serverQuietHours?.enabled === true
      ? `${formatQuietHour(serverQuietHours.startHour)} – ${formatQuietHour(serverQuietHours.endHour)}${serverQuietHours.timezone ? ` · ${serverQuietHours.timezone}` : ""}`
      : gt`Off`;

  const handleSaveGoal = async () => {
    setSavingGoal(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        goal: goalDraft,
      },
    });
    setSavingGoal(false);
    if (result._tag === "Success") {
      setEditingGoal(false);
    } else {
      Dialog.alert(
        gt`Failed to update goal`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleSaveAttentionPolicy = async (
    policyPatch: ProjectHubAttentionPolicyPatch,
  ): Promise<boolean> => {
    if (!config || !canUpdateConfig) return false;
    setSavingAttention(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        attentionPolicy: policyPatch,
      },
    });
    setSavingAttention(false);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Failed to update attention policy`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
      return false;
    }
    return true;
  };

  const handleAttentionModeChange = async (mode: ProjectHubAttentionMode) => {
    if (!config || mode === serverAttention.mode) return;
    await handleSaveAttentionPolicy({ mode });
  };

  const handleToggleDnd = async () => {
    if (!config) return;
    const nextEnabled = !suppression.manualDndEnabled;
    await handleSaveAttentionPolicy(
      nextEnabled ? { dndEnabled: true, dndPausedUntil: null } : { dndEnabled: false },
    );
  };

  const handleResumeSuppression = async () => {
    if (!config) return;
    await handleSaveAttentionPolicy({ dndPausedUntil: null });
  };

  const handleToggleQuietHours = async () => {
    if (!config || !canUpdateConfig) return;
    const nextEnabled = !(quietHoursBaseline?.enabled ?? false);
    const startHour = quietHoursBaseline?.startHour ?? 22;
    const endHour = quietHoursBaseline?.endHour ?? 7;
    if (nextEnabled && startHour === endHour) {
      setQuietHoursEnabledDraft(true);
      setEditingQuietHours(true);
      return;
    }
    const saved = await handleSaveAttentionPolicy({
      quietHours: {
        enabled: nextEnabled,
      },
    });
    if (saved) {
      setQuietHoursEnabledDraft(nextEnabled);
      setQuietHoursBaseline((prev) => ({
        enabled: nextEnabled,
        startHour: prev?.startHour ?? 22,
        endHour: prev?.endHour ?? 7,
        ...(prev?.timezone !== undefined ? { timezone: prev.timezone } : {}),
      }));
    }
  };

  const handleSaveQuietHours = async () => {
    if (!config || !canUpdateConfig) return;
    const patch = buildMobileQuietHoursPatch({
      baseline: quietHoursBaseline,
      enabled: quietHoursEnabledDraft,
      startHour: quietStartDraft,
      endHour: quietEndDraft,
      timezoneDraft: quietTimezoneDraft,
    });
    if (patch === null) return;
    const saved = await handleSaveAttentionPolicy(patch);
    if (saved) {
      const quietPatch = patch.quietHours;
      if (quietPatch) {
        setQuietHoursBaseline((prev) => {
          const nextTimezone =
            quietPatch.timezone === undefined ? prev?.timezone : (quietPatch.timezone ?? undefined);
          return {
            enabled: quietPatch.enabled ?? prev?.enabled ?? false,
            startHour: quietPatch.startHour ?? prev?.startHour ?? 22,
            endHour: quietPatch.endHour ?? prev?.endHour ?? 7,
            ...(nextTimezone !== undefined ? { timezone: nextTimezone } : {}),
          };
        });
      }
      setEditingQuietHours(false);
    }
  };

  const handleSaveCoordinatorModel = async (
    nextSelection: ModelSelection | null,
    options?: { readonly closePicker?: boolean },
  ): Promise<boolean> => {
    if (!config || !canUpdateConfig) return false;
    if (
      shouldSkipCoordinatorModelSave({
        currentSelection: coordinatorModelSelection,
        nextSelection,
        statusMode: coordinatorModelStatus.mode,
      })
    ) {
      if (options?.closePicker) {
        setActiveModelPicker(null);
      }
      return true;
    }
    setSavingCoordinatorModel(true);
    const result = await updateConfig({
      environmentId,
      input: buildCoordinatorModelUpdateInput({ projectId, nextSelection }),
    });
    setSavingCoordinatorModel(false);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Failed to update coordinator model`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
      return false;
    }
    if (options?.closePicker) {
      setActiveModelPicker(null);
    }
    return true;
  };

  const handleCoordinatorOptionChange = async (change: ProviderOptionSelection) => {
    if (coordinatorModelSelection === null) return;
    const nextSelection = applyCoordinatorModelOptionChange({
      selection: coordinatorModelSelection,
      descriptors: coordinatorSlot.optionDescriptors,
      change,
    });
    if (nextSelection === null) return;
    await handleSaveCoordinatorModel(nextSelection);
  };

  const handleSaveWorkerModel = async (
    role: WorkerModelRole,
    nextSelection: ModelSelection | null,
    options?: { readonly closePicker?: boolean },
  ): Promise<boolean> => {
    if (!config || !canUpdateConfig) return false;
    if (
      shouldSkipWorkerModelSave({
        currentSelection: workerModelPreferences[role],
        nextSelection,
      })
    ) {
      if (options?.closePicker) {
        setActiveModelPicker(null);
      }
      return true;
    }
    setBusyWorkerRoles((prev) => {
      const next = new Set(prev);
      next.add(role);
      return next;
    });
    const result = await updateConfig({
      environmentId,
      input: buildWorkerModelUpdateInput({ projectId, role, nextSelection }),
    });
    setBusyWorkerRoles((prev) => {
      const next = new Set(prev);
      next.delete(role);
      return next;
    });
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Failed to update worker model preferences`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
      return false;
    }
    if (options?.closePicker) {
      setActiveModelPicker(null);
    }
    return true;
  };

  const handleWorkerOptionChange = async (
    role: WorkerModelRole,
    change: ProviderOptionSelection,
  ) => {
    const selection = workerModelPreferences[role];
    if (selection === null) return;
    const nextSelection = applyCoordinatorModelOptionChange({
      selection,
      descriptors: workerSlots[role].optionDescriptors,
      change,
    });
    if (nextSelection === null) return;
    await handleSaveWorkerModel(role, nextSelection);
  };

  const handlePrStackCliChange = async (next: ProjectHubPrStackCli) => {
    if (!config || !canUpdateConfig || savingPrStackCli || next === serverPrStackCli) return;
    setSavingPrStackCli(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        prStackCli: next,
      },
    });
    setSavingPrStackCli(false);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Failed to update PR stack CLI`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleSaveReviewPolicy = async (patch: ProjectHubReviewPolicyPatch) => {
    if (!config || !canUpdateConfig || savingReviewPolicy) return;
    setSavingReviewPolicy(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        reviewPolicy: patch,
      },
    });
    setSavingReviewPolicy(false);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Failed to update review policy`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleStepMaxReviewRounds = async (delta: -1 | 1) => {
    const next = Math.max(
      1,
      Math.min(MAX_PROJECT_HUB_REVIEW_ROUNDS, serverReviewPolicy.maxRounds + delta),
    );
    if (next === serverReviewPolicy.maxRounds) return;
    await handleSaveReviewPolicy({ maxRounds: next });
  };

  const handleToggleEscalateUnresolvedP1 = async () => {
    await handleSaveReviewPolicy({
      escalateUnresolvedP1: !serverReviewPolicy.escalateUnresolvedP1,
    });
  };

  if (!props.open) return null;

  const activeWorkerRoleItem =
    activeModelPicker !== null && activeModelPicker !== "coordinator"
      ? (WORKER_MODEL_ROLES.find((item) => item.role === activeModelPicker) ?? null)
      : null;

  return (
    <>
      <Sheet
        title={gt`Hub settings`}
        dismissDisabled={
          savingGoal ||
          savingAttention ||
          savingReviewPolicy ||
          savingPrStackCli ||
          savingCoordinatorModel ||
          busyWorkerRoles.size > 0 ||
          disablingHub
        }
        onClose={props.onClose}
      >
        <ScrollView
          className="flex-1 bg-sheet"
          contentContainerClassName="gap-5 px-4 py-4 pb-12"
          contentInsetAdjustmentBehavior="automatic"
          keyboardShouldPersistTaps="handled"
        >
          <View className="gap-2">
            <View className="flex-row items-center justify-between gap-2 px-2">
              <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                <T>Project Goal</T>
              </Text>
              {canUpdateConfig && !editingGoal ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Edit project goal`}
                  onPress={() => setEditingGoal(true)}
                  className="flex-row items-center gap-1 rounded-full bg-subtle px-2.5 py-1 active:opacity-70"
                >
                  <SymbolView
                    name="pencil"
                    size={13}
                    tintColorClassName="accent-foreground-muted"
                  />
                  <Text textRole="caption" className="font-t3-medium text-foreground-muted">
                    <T>Edit</T>
                  </Text>
                </Pressable>
              ) : null}
            </View>

            <View className="gap-2.5 rounded-2xl border border-border-subtle bg-card p-4">
              {editingGoal ? (
                <View className="gap-2.5">
                  <AppTextInput
                    accessibilityLabel={gt`Project Goal`}
                    multiline
                    numberOfLines={3}
                    value={goalDraft}
                    onChangeText={setGoalDraft}
                    placeholder={gt`Describe the project goal for the coordinator and workers…`}
                    textAlignVertical="top"
                    className="min-h-24"
                  />
                  <View className="flex-row justify-end gap-2">
                    <Button
                      label={gt`Cancel`}
                      tone="secondary"
                      size="compact"
                      onPress={() => {
                        setGoalDraft(serverGoal);
                        setEditingGoal(false);
                      }}
                    />
                    <Button
                      label={savingGoal ? gt`Saving…` : gt`Save`}
                      tone="primary"
                      size="compact"
                      disabled={savingGoal || goalDraft === serverGoal}
                      loading={savingGoal}
                      onPress={() => void handleSaveGoal()}
                    />
                  </View>
                </View>
              ) : serverGoal.trim().length > 0 ? (
                <ProjectHubMarkdown
                  environmentId={environmentId}
                  markdown={serverGoal}
                  compact
                  onOpenThreadLink={props.onOpenThread}
                />
              ) : (
                <Text textRole="footnote" className="text-foreground-muted">
                  <T>No project goal set yet.</T>
                </Text>
              )}
            </View>
          </View>

          {project && !project.isScratch ? (
            <ProjectRepositoriesSection
              key={`${environmentId}:${projectId}`}
              member={project}
              title={gt`Repositories`}
              onAddFolder={(add) =>
                Dialog.prompt({
                  title: gt`Add another folder`,
                  message: gt`Enter an absolute path for each additional folder.`,
                  placeholder: gt`Folder path`,
                  initialValue: "",
                  confirmText: gt`Add`,
                  onConfirm: (path) => {
                    const folders = newHubTrackedFolders(
                      project.workspaceRoot,
                      [path],
                      serverConfig?.environment.platform.os ?? "linux",
                    );
                    if (!folders) {
                      Dialog.alert(gt`Enter an absolute path for each additional folder.`);
                    } else if (folders[0]) {
                      add(folders[0]);
                    }
                  },
                })
              }
            />
          ) : null}

          <View className="gap-2">
            <View className="flex-row items-center justify-between gap-2 px-2">
              <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                <T>Politeness & DND</T>
              </Text>
              {suppressionPill !== null ? <StatusPill {...suppressionPill} size="compact" /> : null}
            </View>

            <View className="overflow-hidden rounded-2xl border border-border-subtle bg-card">
              <View className="gap-2.5 px-4 py-3">
                <Text textRole="footnote" className="font-t3-medium text-foreground">
                  <T>Alert cadence</T>
                </Text>
                <View className="flex-row flex-wrap gap-1.5">
                  {ATTENTION_MODES.map((entry) => (
                    <Chip
                      key={entry.value}
                      label={resolveMessage(entry.label)}
                      size="small"
                      selected={serverAttention.mode === entry.value}
                      disabled={!canUpdateConfig || savingAttention || config === null}
                      onPress={() => void handleAttentionModeChange(entry.value)}
                    />
                  ))}
                </View>
              </View>

              <View className="flex-row items-center justify-between gap-3 border-t border-border-subtle px-4 py-3">
                <Text textRole="footnote" className="min-w-0 flex-1 font-t3-medium text-foreground">
                  <T>Do Not Disturb</T>
                </Text>
                <ThemedSwitch
                  accessibilityLabel={gt`Do Not Disturb`}
                  value={suppression.manualDndEnabled}
                  disabled={!canUpdateConfig || savingAttention || config === null}
                  onValueChange={() => void handleToggleDnd()}
                />
              </View>

              {suppression.paused && canUpdateConfig ? (
                <View className="flex-row items-center justify-between gap-3 border-t border-border-subtle px-4 py-2.5">
                  <Chip
                    label={
                      suppression.pausedReason === "quiet_hours"
                        ? gt`Re-enable Quiet Hours`
                        : gt`Re-enable DND`
                    }
                    icon="checkmark.circle"
                    size="small"
                    disabled={savingAttention}
                    onPress={() => void handleResumeSuppression()}
                  />
                </View>
              ) : null}

              <View className="flex-row items-center justify-between gap-3 border-t border-border-subtle px-4 py-3">
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text textRole="footnote" className="font-t3-medium text-foreground">
                    <T>Quiet hours</T>
                  </Text>
                  <Text textRole="caption" className="text-foreground-muted">
                    {quietHoursWindowLabel}
                  </Text>
                </View>
                <ThemedSwitch
                  accessibilityLabel={gt`Quiet hours`}
                  value={serverQuietHours?.enabled === true}
                  disabled={!canUpdateConfig || savingAttention || config === null}
                  onValueChange={() => void handleToggleQuietHours()}
                />
              </View>

              {canUpdateConfig && !editingQuietHours ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Edit quiet hours`}
                  disabled={savingAttention || config === null}
                  onPress={() => setEditingQuietHours(true)}
                  className="flex-row items-center justify-between gap-3 border-t border-border-subtle px-4 py-3 active:bg-subtle/60"
                >
                  <Text textRole="footnote" className="font-t3-medium text-foreground">
                    <T>Schedule</T>
                  </Text>
                  <View className="flex-row items-center gap-1.5">
                    <Text textRole="caption" className="text-foreground-muted">
                      {quietHoursWindowLabel}
                    </Text>
                    <SymbolView
                      name="chevron.right"
                      size={13}
                      tintColorClassName="accent-chevron"
                    />
                  </View>
                </Pressable>
              ) : null}

              {editingQuietHours ? (
                <>
                  <View className="flex-row items-center justify-between gap-3 border-t border-border-subtle px-4 py-2.5">
                    <Text textRole="footnote" className="font-t3-medium text-foreground">
                      <T>Start hour</T>
                    </Text>
                    <View className="flex-row items-center gap-2">
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt`Decrease quiet hours start`}
                        disabled={savingAttention}
                        onPress={() => setQuietStartDraft((prev) => stepQuietHour(prev, -1))}
                        className="rounded-lg bg-subtle px-2.5 py-1 active:opacity-70"
                      >
                        <Text textRole="footnote" className="font-t3-semibold text-foreground">
                          -
                        </Text>
                      </Pressable>
                      <Text
                        textRole="footnote"
                        className="min-w-[54px] text-center font-t3-medium text-foreground"
                      >
                        {formatQuietHour(quietStartDraft)}
                      </Text>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt`Increase quiet hours start`}
                        disabled={savingAttention}
                        onPress={() => setQuietStartDraft((prev) => stepQuietHour(prev, 1))}
                        className="rounded-lg bg-subtle px-2.5 py-1 active:opacity-70"
                      >
                        <Text textRole="footnote" className="font-t3-semibold text-foreground">
                          +
                        </Text>
                      </Pressable>
                    </View>
                  </View>

                  <View className="flex-row items-center justify-between gap-3 border-t border-border-subtle px-4 py-2.5">
                    <Text textRole="footnote" className="font-t3-medium text-foreground">
                      <T>End hour</T>
                    </Text>
                    <View className="flex-row items-center gap-2">
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt`Decrease quiet hours end`}
                        disabled={savingAttention}
                        onPress={() => setQuietEndDraft((prev) => stepQuietHour(prev, -1))}
                        className="rounded-lg bg-subtle px-2.5 py-1 active:opacity-70"
                      >
                        <Text textRole="footnote" className="font-t3-semibold text-foreground">
                          -
                        </Text>
                      </Pressable>
                      <Text
                        textRole="footnote"
                        className="min-w-[54px] text-center font-t3-medium text-foreground"
                      >
                        {formatQuietHour(quietEndDraft)}
                      </Text>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt`Increase quiet hours end`}
                        disabled={savingAttention}
                        onPress={() => setQuietEndDraft((prev) => stepQuietHour(prev, 1))}
                        className="rounded-lg bg-subtle px-2.5 py-1 active:opacity-70"
                      >
                        <Text textRole="footnote" className="font-t3-semibold text-foreground">
                          +
                        </Text>
                      </Pressable>
                    </View>
                  </View>

                  <View className="gap-2 border-t border-border-subtle px-4 py-3">
                    <Text textRole="caption" className="text-foreground-muted">
                      <T>Timezone (optional)</T>
                    </Text>
                    <AppTextInput
                      accessibilityLabel={gt`Quiet hours timezone`}
                      value={quietTimezoneDraft}
                      onChangeText={setQuietTimezoneDraft}
                      placeholder={snapshot.serverTimeZone ?? gt`Server local`}
                      autoCapitalize="none"
                      autoCorrect={false}
                    />

                    {!quietRangeValid ? (
                      <Text textRole="caption" className="text-danger-foreground">
                        <T>Start and end hours must be different.</T>
                      </Text>
                    ) : null}
                    {!quietTimezoneValid ? (
                      <Text textRole="caption" className="text-danger-foreground">
                        <T>Enter a valid IANA timezone (for example, America/New_York or UTC).</T>
                      </Text>
                    ) : null}

                    <View className="flex-row justify-end gap-2 pt-1">
                      <Button
                        label={gt`Cancel`}
                        tone="secondary"
                        size="compact"
                        onPress={() => {
                          setQuietHoursEnabledDraft(quietHoursBaseline?.enabled ?? false);
                          setQuietStartDraft(quietHoursBaseline?.startHour ?? 22);
                          setQuietEndDraft(quietHoursBaseline?.endHour ?? 7);
                          setQuietTimezoneDraft(quietHoursBaseline?.timezone ?? "");
                          setEditingQuietHours(false);
                        }}
                      />
                      <Button
                        label={savingAttention ? gt`Saving…` : gt`Save`}
                        tone="primary"
                        size="compact"
                        disabled={
                          savingAttention ||
                          !quietHoursDirty ||
                          !quietRangeValid ||
                          !quietTimezoneValid
                        }
                        loading={savingAttention}
                        onPress={() => void handleSaveQuietHours()}
                      />
                    </View>
                  </View>
                </>
              ) : null}
            </View>
          </View>

          <View className="gap-2">
            <View className="flex-row items-center justify-between gap-2 px-2">
              <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                <T>Coordinator Model</T>
              </Text>
              {coordinatorModelStatus.mode === "fallback_active" ? (
                <StatusPill
                  label={gt`On fallback`}
                  pillClassName="bg-warning"
                  textClassName="text-warning-foreground"
                  size="compact"
                />
              ) : coordinatorModelStatus.mode === "fallback_pending" ? (
                <StatusPill
                  label={gt`Fallback pending`}
                  pillClassName="bg-update"
                  textClassName="text-update-foreground"
                  size="compact"
                />
              ) : coordinatorModelStatus.mode === "switch_pending" ? (
                <StatusPill
                  label={gt`Switch pending`}
                  pillClassName="bg-update"
                  textClassName="text-update-foreground"
                  size="compact"
                />
              ) : null}
            </View>

            <View className="gap-3 rounded-2xl border border-border-subtle bg-card p-4">
              <ModelPreferenceControl
                description={gt`Primary model for Coordinator sessions and rotations. Leave unset to inherit the project default.`}
                pickerAccessibilityLabel={gt`Coordinator model`}
                resetAccessibilityLabel={gt`Reset coordinator model to default`}
                unsetLabel={gt({ context: "coordinator model preference unset" })`Inherit default`}
                selection={coordinatorModelSelection}
                selectedOption={coordinatorSlot.selectedOption}
                configuredLabel={coordinatorConfiguredLabel}
                optionDescriptors={coordinatorSlot.optionDescriptors}
                hasProviders={coordinatorSlot.providerGroups.length > 0}
                canUpdateConfig={canUpdateConfig}
                disabled={coordinatorControlsDisabled}
                onOpenPicker={() => setActiveModelPicker("coordinator")}
                onOptionChange={(change) => void handleCoordinatorOptionChange(change)}
                onClear={() => void handleSaveCoordinatorModel(null)}
              />

              {coordinatorModelStatus.mode === "fallback_active" ? (
                <View className="gap-2.5 rounded-xl border border-warning bg-warning/15 p-3">
                  <View className="flex-row items-start gap-2">
                    <SymbolView
                      name="exclamationmark.triangle"
                      size={15}
                      tintColorClassName="accent-warning-foreground"
                    />
                    <Text textRole="caption" className="flex-1 text-foreground">
                      {coordinatorActiveLabel && coordinatorPrimaryLabel ? (
                        <T>
                          Currently running on fallback model <Var>{coordinatorActiveLabel}</Var>{" "}
                          instead of <Var>{coordinatorPrimaryLabel}</Var>.
                        </T>
                      ) : coordinatorPrimaryLabel ? (
                        <T>
                          Currently running on a fallback model instead of{" "}
                          <Var>{coordinatorPrimaryLabel}</Var>.
                        </T>
                      ) : (
                        <T>Currently running on a fallback model.</T>
                      )}
                    </Text>
                  </View>
                  {canUpdateConfig && coordinatorModelStatus.returnToPrimaryTarget !== null ? (
                    <View className="flex-row">
                      <Button
                        label={gt`Return to primary`}
                        icon="arrow.uturn.backward"
                        tone="secondary"
                        size="compact"
                        disabled={coordinatorControlsDisabled}
                        loading={savingCoordinatorModel}
                        onPress={() =>
                          void handleSaveCoordinatorModel(
                            coordinatorModelStatus.returnToPrimaryTarget,
                          )
                        }
                      />
                    </View>
                  ) : null}
                </View>
              ) : coordinatorModelStatus.mode === "fallback_pending" ? (
                <View className="gap-2 rounded-xl border border-border-subtle bg-screen p-3">
                  <Text textRole="caption" className="text-foreground-muted">
                    <T>
                      A switch to the fallback model is queued and will take effect once the current
                      turn finishes.
                    </T>
                  </Text>
                  {canUpdateConfig ? (
                    <View className="flex-row">
                      <Button
                        label={gt`Cancel fallback`}
                        icon="xmark"
                        tone="secondary"
                        size="compact"
                        disabled={coordinatorControlsDisabled}
                        loading={savingCoordinatorModel}
                        onPress={() => void handleSaveCoordinatorModel(coordinatorModelSelection)}
                      />
                    </View>
                  ) : null}
                </View>
              ) : coordinatorModelStatus.mode === "switch_pending" &&
                coordinatorActiveLabel &&
                coordinatorConfiguredLabel ? (
                <Text textRole="caption" className="text-foreground-muted">
                  <T>
                    Active session is running on <Var>{coordinatorActiveLabel}</Var>; switching to{" "}
                    <Var>{coordinatorConfiguredLabel}</Var> after the current turn finishes.
                  </T>
                </Text>
              ) : null}
            </View>
          </View>

          <View className="gap-2">
            <View className="flex-row items-center justify-between gap-2 px-2">
              <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                <T>Worker Models</T>
              </Text>
            </View>

            <View className="overflow-hidden rounded-2xl border border-border-subtle bg-card">
              {WORKER_MODEL_ROLES.map((roleItem, index) => {
                const selection = workerModelPreferences[roleItem.role];
                const slot = workerSlots[roleItem.role];
                const roleDisabled =
                  busyWorkerRoles.has(roleItem.role) || config === null || !canUpdateConfig;
                return (
                  <View
                    key={roleItem.role}
                    className={
                      index === 0 ? "px-4 py-3.5" : "border-t border-border-subtle px-4 py-3.5"
                    }
                  >
                    <ModelPreferenceControl
                      title={resolveMessage(roleItem.title)}
                      description={resolveMessage(roleItem.description)}
                      pickerAccessibilityLabel={resolveMessage(roleItem.pickerAccessibilityLabel)}
                      resetAccessibilityLabel={resolveMessage(roleItem.resetAccessibilityLabel)}
                      unsetLabel={gt({ context: "worker model preference unset" })`Inherit default`}
                      selection={selection}
                      selectedOption={slot.selectedOption}
                      configuredLabel={slot.configuredLabel}
                      optionDescriptors={slot.optionDescriptors}
                      hasProviders={slot.providerGroups.length > 0}
                      canUpdateConfig={canUpdateConfig}
                      disabled={roleDisabled}
                      onOpenPicker={() => setActiveModelPicker(roleItem.role)}
                      onOptionChange={(change) =>
                        void handleWorkerOptionChange(roleItem.role, change)
                      }
                      onClear={() => void handleSaveWorkerModel(roleItem.role, null)}
                    />
                  </View>
                );
              })}
            </View>
          </View>

          <ProjectHubAutomationsSection
            environmentId={environmentId}
            projectId={projectId}
            snapshot={snapshot}
          />

          <View className="gap-2">
            <View className="flex-row items-center justify-between gap-2 px-2">
              <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                <T>Review policy</T>
              </Text>
              <Text textRole="caption" className="text-foreground-muted">
                {gt({
                  context: "review policy max rounds badge",
                })`Max ${{ max: serverReviewPolicy.maxRounds }}`}
              </Text>
            </View>

            <View className="overflow-hidden rounded-2xl border border-border-subtle bg-card">
              <View className="flex-row items-center justify-between gap-3 px-4 py-3">
                <Text textRole="footnote" className="font-t3-medium text-foreground">
                  <T>Max review rounds</T>
                </Text>
                <View className="flex-row items-center gap-2">
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Decrease max review rounds`}
                    disabled={
                      !canUpdateConfig ||
                      savingReviewPolicy ||
                      config === null ||
                      serverReviewPolicy.maxRounds <= 1
                    }
                    onPress={() => void handleStepMaxReviewRounds(-1)}
                    className="rounded-lg bg-subtle px-2.5 py-1 active:opacity-70"
                  >
                    <Text textRole="footnote" className="font-t3-semibold text-foreground">
                      -
                    </Text>
                  </Pressable>
                  <Text
                    textRole="footnote"
                    className="min-w-[24px] text-center font-t3-semibold text-foreground"
                  >
                    {serverReviewPolicy.maxRounds}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Increase max review rounds`}
                    disabled={
                      !canUpdateConfig ||
                      savingReviewPolicy ||
                      config === null ||
                      serverReviewPolicy.maxRounds >= MAX_PROJECT_HUB_REVIEW_ROUNDS
                    }
                    onPress={() => void handleStepMaxReviewRounds(1)}
                    className="rounded-lg bg-subtle px-2.5 py-1 active:opacity-70"
                  >
                    <Text textRole="footnote" className="font-t3-semibold text-foreground">
                      +
                    </Text>
                  </Pressable>
                </View>
              </View>

              <View className="flex-row items-center justify-between gap-3 border-t border-border-subtle px-4 py-3">
                <Text textRole="footnote" className="min-w-0 flex-1 font-t3-medium text-foreground">
                  <T>Escalate unresolved P1</T>
                </Text>
                <ThemedSwitch
                  accessibilityLabel={gt`Escalate unresolved P1`}
                  value={serverReviewPolicy.escalateUnresolvedP1}
                  disabled={!canUpdateConfig || savingReviewPolicy || config === null}
                  onValueChange={() => void handleToggleEscalateUnresolvedP1()}
                />
              </View>
            </View>
          </View>

          <View className="gap-2">
            <View className="flex-row items-center justify-between gap-2 px-2">
              <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                <T>PR stack CLI</T>
              </Text>
            </View>

            <View className="gap-2.5 overflow-hidden rounded-2xl border border-border-subtle bg-card px-4 py-3">
              <Text textRole="caption" className="text-foreground-muted">
                <T>
                  Choose how pull requests are submitted for this Hub. Graphite preserves stack
                  metadata and comments via the gt CLI.
                </T>
              </Text>
              <View className="flex-row flex-wrap gap-1.5">
                {PR_STACK_CLI_OPTIONS.map((option) => (
                  <Chip
                    key={option.value}
                    label={resolveMessage(option.label)}
                    size="small"
                    selected={serverPrStackCli === option.value}
                    disabled={!canUpdateConfig || savingPrStackCli || config === null}
                    onPress={() => void handlePrStackCliChange(option.value)}
                  />
                ))}
              </View>
            </View>
          </View>

          {config?.voiceCallMinutes !== undefined && config.voiceCallUsd !== undefined ? (
            <View className="gap-2 px-4 py-3">
              <Text textRole="footnote">{resolveMessage(voiceCallCopy.minutes)}</Text>
              <AppTextInput
                accessibilityLabel={resolveMessage(voiceCallCopy.minutes)}
                keyboardType="decimal-pad"
                editable={canUpdateConfig && !savingLimits}
                value={minutes}
                onChangeText={(value) => {
                  setLimitError(null);
                  setMinutes(value);
                }}
              />
              <Text textRole="footnote">{resolveMessage(voiceCallCopy.usd)}</Text>
              <AppTextInput
                accessibilityLabel={resolveMessage(voiceCallCopy.usd)}
                keyboardType="decimal-pad"
                editable={canUpdateConfig && !savingLimits}
                value={usd}
                onChangeText={(value) => {
                  setLimitError(null);
                  setUsd(value);
                }}
              />
              {limitMessage ? (
                <Text textRole="footnote">{resolveMessage(limitMessage)}</Text>
              ) : null}
              <Button
                label={gt`Save`}
                size="compact"
                disabled={
                  !validLimits ||
                  !canUpdateConfig ||
                  savingLimits ||
                  (minutesDraft === null && usdDraft === null)
                }
                onPress={() => void saveLimits()}
              />
            </View>
          ) : null}
          {config?.voiceAutoRun !== undefined ? (
            <View className="flex-row items-center justify-between gap-3 border-t border-border-subtle px-4 py-3">
              <View className="min-w-0 flex-1 gap-1">
                <Text textRole="footnote" className="font-t3-medium text-foreground">
                  <T>Run voice actions without confirming</T>
                </Text>
                <Text textRole="caption" className="text-foreground-muted">
                  <T>Misheard speech can run unintended actions.</T>
                </Text>
              </View>
              <ThemedSwitch
                accessibilityLabel={gt`Run voice actions without confirming`}
                value={config.voiceAutoRun}
                disabled={!canUpdateConfig}
                onValueChange={(voiceAutoRun) =>
                  void updateVoicePolicy({ environmentId, input: { projectId, voiceAutoRun } })
                }
              />
            </View>
          ) : null}
          {props.onOpenProjectSettings || canDisableHub ? (
            <View className="gap-2">
              <View className="overflow-hidden rounded-2xl border border-border-subtle bg-card">
                {props.onOpenProjectSettings ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      props.project
                        ? gt`Project settings for ${{ project: props.project.title }}`
                        : gt`Project settings`
                    }
                    onPress={() => {
                      props.onClose();
                      props.onOpenProjectSettings?.();
                    }}
                    className="flex-row items-center justify-between gap-3 px-4 py-3 active:bg-subtle/60"
                  >
                    <View className="flex-row items-center gap-2.5">
                      <SymbolView
                        name="gearshape"
                        size={16}
                        tintColorClassName="accent-foreground-muted"
                      />
                      <Text textRole="footnote" className="font-t3-medium text-foreground">
                        <T>Project settings</T>
                      </Text>
                    </View>
                    <SymbolView
                      name="chevron.right"
                      size={13}
                      tintColorClassName="accent-chevron"
                    />
                  </Pressable>
                ) : null}

                {canDisableHub ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={disablingHub ? gt`Turning off…` : gt`Turn off Hub`}
                    disabled={disablingHub}
                    onPress={() => {
                      requestDisableProjectHub({
                        environmentId,
                        projectId,
                        canDisable: canDisableHub,
                        disabling: disablingHub,
                        config,
                        confirm: (onConfirm) => {
                          Dialog.confirm({
                            title: gt`Turn off Project Hub?`,
                            message: gt`Turning the Hub off stops Coordinator wakes and scheduled timers. All Memory, Board, and Artifact data stays intact so you can re-enable the Hub anytime.`,
                            confirmText: gt`Turn off Hub`,
                            destructive: true,
                            onConfirm,
                          });
                        },
                        setDisabling: setDisablingHub,
                        disableHub,
                        onError: (cause) => {
                          Dialog.alert(
                            gt`Failed to turn off Project Hub`,
                            formatEnvironmentQueryError(cause, resolveMessage),
                          );
                        },
                      });
                    }}
                    className={
                      props.onOpenProjectSettings
                        ? "flex-row items-center gap-2.5 border-t border-border-subtle px-4 py-3.5 active:bg-subtle/60"
                        : "flex-row items-center gap-2.5 px-4 py-3.5 active:bg-subtle/60"
                    }
                  >
                    <SymbolView
                      name="slash.circle"
                      size={16}
                      tintColorClassName="accent-danger-foreground"
                    />
                    <Text textRole="footnote" className="font-t3-semibold text-danger-foreground">
                      {disablingHub ? gt`Turning off…` : gt`Turn off Project Hub`}
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              {canDisableHub ? (
                <Text textRole="caption" className="px-2 text-foreground-muted">
                  <T>
                    Stop Coordinator wakes and scheduled timers for this project. All Memory, Board,
                    Artifacts, and settings stay intact so you can turn it back on anytime.
                  </T>
                </Text>
              ) : null}
            </View>
          ) : null}
        </ScrollView>
      </Sheet>

      {activeModelPicker === "coordinator" ? (
        <ModelSelectionPickerSheet
          title={gt`Coordinator Model`}
          inheritTitle={gt({ context: "coordinator model preference unset" })`Inherit default`}
          inheritSubtitle={gt`Use the project default model for Coordinator sessions.`}
          selection={coordinatorModelSelection}
          providerGroups={coordinatorSlot.providerGroups}
          saving={savingCoordinatorModel}
          disabled={coordinatorControlsDisabled}
          onClose={() => setActiveModelPicker(null)}
          onSelect={(nextSelection) =>
            void handleSaveCoordinatorModel(nextSelection, { closePicker: true })
          }
        />
      ) : activeWorkerRoleItem !== null ? (
        <ModelSelectionPickerSheet
          title={resolveMessage(activeWorkerRoleItem.title)}
          inheritTitle={gt({ context: "worker model preference unset" })`Inherit default`}
          inheritSubtitle={resolveMessage(activeWorkerRoleItem.inheritSubtitle)}
          selection={workerModelPreferences[activeWorkerRoleItem.role]}
          providerGroups={workerSlots[activeWorkerRoleItem.role].providerGroups}
          saving={busyWorkerRoles.has(activeWorkerRoleItem.role)}
          disabled={
            busyWorkerRoles.has(activeWorkerRoleItem.role) || config === null || !canUpdateConfig
          }
          onClose={() => setActiveModelPicker(null)}
          onSelect={(nextSelection) =>
            void handleSaveWorkerModel(activeWorkerRoleItem.role, nextSelection, {
              closePicker: true,
            })
          }
        />
      ) : null}
    </>
  );
}
