import { useAtomValue } from "@effect/atom-react";
import { supportsProjectHubPrStacksConfig } from "@t3tools/client-runtime/project-hub-pr-stacks";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_PROJECT_HUB_PR_STACKS_CONFIG,
  PROJECT_HUB_PR_STACKS_MAX_INSTRUCTIONS_CHARS,
  type ProjectHubPrStacksConfig,
  type ProjectHubPrStacksConfigUpdateInput,
} from "@t3tools/contracts/projectHub";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { buildModelOptions, groupByProvider, type ProviderGroup } from "../../lib/modelOptions";
import { resolveProviderOptionDescriptors } from "../../lib/providerOptions";
import { useEnvironmentServerConfig } from "../../state/entities";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderIcon } from "../ProviderIcon";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../ui/AppText";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import { SelectionRow } from "../ui/SelectionRow";
import { Sheet } from "../ui/Sheet";
import { SheetScrollView } from "../ui/SheetScrollView";
import {
  applyCoordinatorModelOptionChange,
  formatMobileCoordinatorModelLabel,
  pickCoordinatorModelSelection,
} from "./projectHubCoordinatorModel";

export interface HubPrStacksSettingsHost {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export interface HubPrStacksSettingsSheetProps {
  readonly open: boolean;
  readonly hosts: ReadonlyArray<HubPrStacksSettingsHost>;
  readonly onClose: () => void;
}

const MAX_AGE_PRESETS: ReadonlyArray<{ readonly days: number | null; readonly key: string }> = [
  { days: null, key: "all" },
  { days: 7, key: "7" },
  { days: 14, key: "14" },
  { days: 30, key: "30" },
  { days: 60, key: "60" },
];

function CategorizerModelPickerSheet(props: {
  readonly defaultModelLabel: string | null;
  readonly selection: ModelSelection | null;
  readonly providerGroups: ReadonlyArray<ProviderGroup>;
  readonly saving: boolean;
  readonly disabled: boolean;
  readonly onClose: () => void;
  readonly onSelect: (nextSelection: ModelSelection | null) => void;
}) {
  const gt = useGT();
  return (
    <Sheet title={gt`Categorizer model`} dismissDisabled={props.saving} onClose={props.onClose}>
      <SheetScrollView className="flex-1 bg-sheet" contentContainerClassName="gap-4 px-4 py-4">
        <View>
          <SelectionRow
            title={gt`Follow Text Generation model`}
            subtitle={
              props.defaultModelLabel
                ? gt`Currently ${{ model: props.defaultModelLabel }}`
                : gt`Uses the environment's default Text Generation model.`
            }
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
      </SheetScrollView>
    </Sheet>
  );
}

function HubPrStacksSettingsBody({
  environmentId,
  onBusyChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly onBusyChange: (busy: boolean) => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const serverConfig = useEnvironmentServerConfig(environmentId);
  const serverSettings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const prStacks = useAtomValue(serverEnvironment.projectHubPrStacks);
  const canRead = useAtomValue(
    serverEnvironment.projectHubPrStacksConfigGet.permissionAtom(environmentId),
  );
  const canEdit = useAtomValue(
    serverEnvironment.projectHubPrStacksConfigUpdate.permissionAtom(environmentId),
  );
  const supported = supportsProjectHubPrStacksConfig(serverConfig?.environment.capabilities);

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
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [instructionsDraft, setInstructionsDraft] = useState("");
  const [syncedInstructions, setSyncedInstructions] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads PR Stacks settings from the selected host when the sheet opens
  useEffect(() => {
    if (!supported || !canRead) return;
    let active = true;
    void (async () => {
      const result = await runGetConfig({ environmentId, input: {} });
      if (!active) return;
      if (result._tag === "Success") {
        setConfig(result.value);
        setInstructionsDraft(result.value.groupingInstructions ?? "");
        setSyncedInstructions(result.value.groupingInstructions);
        setError(null);
      } else {
        setError(
          formatEnvironmentQueryError(result.cause, resolveMessage) ??
            gt`Could not load PR Stacks settings.`,
        );
      }
      setLoaded(true);
    })();
    return () => {
      active = false;
    };
  }, [canRead, environmentId, gt, resolveMessage, runGetConfig, supported]);

  if (!supported || !canRead) {
    return (
      <Text textRole="footnote" className="text-foreground-muted">
        <T>PR Stacks settings are not available on this host.</T>
      </Text>
    );
  }

  const defaultSelection = serverSettings?.textGenerationModelSelection ?? null;
  const modelOptions = buildModelOptions(
    serverConfig,
    config.modelSelection ?? defaultSelection,
    undefined,
    null,
  );
  const providerGroups = groupByProvider(modelOptions);
  const selectedOption =
    modelOptions.find(
      (option) =>
        config.modelSelection !== null &&
        option.selection.instanceId === config.modelSelection.instanceId &&
        option.selection.model === config.modelSelection.model,
    ) ?? null;
  const optionDescriptors = resolveProviderOptionDescriptors({
    capabilities: selectedOption?.capabilities,
    selections: config.modelSelection?.options,
  });
  const defaultModelLabel = formatMobileCoordinatorModelLabel(defaultSelection, modelOptions);
  const configuredModelLabel = formatMobileCoordinatorModelLabel(
    config.modelSelection,
    modelOptions,
  );
  const hasProviders = providerGroups.length > 0;
  const controlsDisabled = !canEdit || saving || !loaded;

  const normalizedDraft = instructionsDraft.trim() || null;
  const instructionsDirty = normalizedDraft !== (syncedInstructions ?? null);
  const hasAnyInstructions =
    instructionsDraft.trim().length > 0 || (config.groupingInstructions ?? "").length > 0;

  const savePatch = async (patch: ProjectHubPrStacksConfigUpdateInput) => {
    if (!canEdit || saving) return;
    setSaving(true);
    onBusyChange(true);
    setError(null);
    setNotice(null);
    const result = await runUpdateConfig({ environmentId, input: patch });
    setSaving(false);
    onBusyChange(false);
    if (result._tag === "Success") {
      setConfig(result.value);
      if (patch.groupingInstructions !== undefined) {
        setInstructionsDraft(result.value.groupingInstructions ?? "");
        setSyncedInstructions(result.value.groupingInstructions);
      }
      setNotice(gt`Saved`);
      prStacks.invalidateHost(environmentId);
      return;
    }
    setError(
      formatEnvironmentQueryError(result.cause, resolveMessage) ??
        gt`Could not save PR Stacks settings.`,
    );
  };

  const formatAgeChipLabel = (days: number | null) => {
    if (days === null) return gt({ context: "PR Stacks stale filter preset" })`All`;
    return gt`${{ days }}d`;
  };

  return (
    <>
      {error ? (
        <Text textRole="caption" className="text-danger-foreground">
          {error}
        </Text>
      ) : null}

      {notice ? (
        <Text textRole="caption" className="text-foreground-muted">
          {notice}
        </Text>
      ) : null}

      {!canEdit ? (
        <Text textRole="caption" className="text-foreground-muted">
          <T>Read-only access. Operator permission is required to change PR Stacks settings.</T>
        </Text>
      ) : null}

      <View
        className="gap-2.5 border-border-subtle pb-4"
        style={{ borderBottomWidth: StyleSheet.hairlineWidth }}
      >
        <View className="gap-0.5">
          <Text textRole="footnote" className="font-t3-semibold text-foreground">
            {gt`Categorizer model`}
          </Text>
          <Text textRole="caption" className="text-foreground-muted">
            {config.modelSelection === null && defaultModelLabel ? (
              <T>
                Follows the Text Generation model (<Var>{defaultModelLabel}</Var>).
              </T>
            ) : (
              <T>Model used to group open PR stacks into workstreams.</T>
            )}
          </Text>
        </View>

        <Pressable
          testID="pr-stacks-model-picker-trigger"
          accessibilityRole="button"
          accessibilityLabel={gt`Categorizer model`}
          disabled={controlsDisabled || !hasProviders}
          onPress={() => setPickerOpen(true)}
          className="flex-row items-center justify-between gap-2 rounded-xl border-border-subtle bg-card px-3 py-2.5 active:opacity-70 disabled:opacity-50"
          style={{ borderWidth: StyleSheet.hairlineWidth }}
        >
          <View className="min-w-0 flex-1 flex-row items-center gap-2.5">
            {selectedOption ? (
              <ProviderIcon
                iconUrl={selectedOption.providerIconUrl}
                provider={selectedOption.providerDriver}
                size={16}
              />
            ) : (
              <SymbolView name="robot" size={16} tintColorClassName="accent-foreground-muted" />
            )}
            <Text
              textRole="footnote"
              numberOfLines={1}
              className="min-w-0 flex-1 font-t3-medium text-foreground"
            >
              {configuredModelLabel ?? gt`Follow Text Generation model`}
            </Text>
          </View>
          {canEdit && hasProviders ? (
            <SymbolView
              name="chevron.right"
              size={14}
              tintColorClassName="accent-foreground-muted"
            />
          ) : null}
        </Pressable>

        {config.modelSelection !== null && optionDescriptors.length > 0 ? (
          <View className="gap-2">
            {optionDescriptors.map((descriptor) => (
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
                        disabled={controlsDisabled}
                        onPress={() => {
                          if (!config.modelSelection) return;
                          const nextSelection = applyCoordinatorModelOptionChange({
                            selection: config.modelSelection,
                            descriptors: optionDescriptors,
                            change: { id: descriptor.id, value: option.id },
                          });
                          if (!nextSelection) return;
                          void savePatch({ modelSelection: nextSelection });
                        }}
                      />
                    ))}
                  </View>
                ) : (
                  <View className="flex-row flex-wrap gap-1.5">
                    <Chip
                      label={descriptor.currentValue ? gt`Enabled` : gt`Disabled`}
                      size="small"
                      selected={descriptor.currentValue === true}
                      disabled={controlsDisabled}
                      onPress={() => {
                        if (!config.modelSelection) return;
                        const nextSelection = applyCoordinatorModelOptionChange({
                          selection: config.modelSelection,
                          descriptors: optionDescriptors,
                          change: { id: descriptor.id, value: !descriptor.currentValue },
                        });
                        if (!nextSelection) return;
                        void savePatch({ modelSelection: nextSelection });
                      }}
                    />
                  </View>
                )}
              </View>
            ))}
          </View>
        ) : null}

        {config.modelSelection !== null && canEdit ? (
          <View className="flex-row flex-wrap gap-2">
            <Chip
              label={gt`Follow default`}
              accessibilityLabel={gt`Follow Text Generation model`}
              icon="arrow.uturn.backward"
              size="small"
              disabled={controlsDisabled}
              onPress={() => void savePatch({ modelSelection: null })}
            />
          </View>
        ) : null}
      </View>

      <View
        className="gap-2.5 border-border-subtle pb-4"
        style={{ borderBottomWidth: StyleSheet.hairlineWidth }}
      >
        <View className="gap-0.5">
          <Text textRole="footnote" className="font-t3-semibold text-foreground">
            {gt`Grouping instructions`}
          </Text>
          <Text textRole="caption" className="text-foreground-muted">
            {gt`Optional instructions to steer semantic workstream buckets and naming.`}
          </Text>
        </View>

        <AppTextInput
          testID="pr-stacks-grouping-instructions-input"
          accessibilityLabel={gt`Grouping instructions`}
          multiline
          textAlignVertical="top"
          maxLength={PROJECT_HUB_PR_STACKS_MAX_INSTRUCTIONS_CHARS}
          editable={!controlsDisabled}
          value={instructionsDraft}
          onChangeText={setInstructionsDraft}
          placeholder={gt`e.g. Prefer buckets: evals, verify, web, misc / cleanup.`}
          className="min-h-24 rounded-xl border-border-subtle bg-card px-3 py-2.5 text-sm text-foreground"
          style={{ borderWidth: StyleSheet.hairlineWidth }}
        />

        <View className="flex-row items-center justify-between gap-2">
          <Text textRole="micro" className="text-foreground-muted">
            {gt`${{ count: instructionsDraft.length }} / ${{ limit: PROJECT_HUB_PR_STACKS_MAX_INSTRUCTIONS_CHARS }}`}
          </Text>
          {canEdit ? (
            <View className="flex-row items-center gap-2">
              {hasAnyInstructions ? (
                <Chip
                  label={gt({ context: "clear grouping instructions" })`Clear`}
                  size="small"
                  disabled={controlsDisabled}
                  onPress={() => {
                    setInstructionsDraft("");
                    if (config.groupingInstructions !== null) {
                      void savePatch({ groupingInstructions: null });
                    }
                  }}
                />
              ) : null}
              <Button
                label={gt`Save`}
                size="compact"
                tone="primary"
                disabled={controlsDisabled || !instructionsDirty}
                loading={saving}
                onPress={() => void savePatch({ groupingInstructions: normalizedDraft })}
              />
            </View>
          ) : null}
        </View>
      </View>

      <View className="gap-2.5">
        <View className="gap-0.5">
          <Text textRole="footnote" className="font-t3-semibold text-foreground">
            {gt`Hide stale PRs`}
          </Text>
          <Text textRole="caption" className="text-foreground-muted">
            {gt`Hide open PR stacks that have not been updated within the selected window.`}
          </Text>
        </View>

        <View className="flex-row flex-wrap gap-1.5">
          {MAX_AGE_PRESETS.map((preset) => (
            <Chip
              key={preset.key}
              size="small"
              selected={config.maxPrAgeDays === preset.days}
              disabled={controlsDisabled}
              label={formatAgeChipLabel(preset.days)}
              onPress={() => {
                if (config.maxPrAgeDays === preset.days) return;
                void savePatch({ maxPrAgeDays: preset.days });
              }}
            />
          ))}
        </View>
      </View>

      {pickerOpen ? (
        <CategorizerModelPickerSheet
          defaultModelLabel={defaultModelLabel}
          selection={config.modelSelection}
          providerGroups={providerGroups}
          saving={saving}
          disabled={controlsDisabled}
          onClose={() => setPickerOpen(false)}
          onSelect={(nextSelection) => {
            setPickerOpen(false);
            void savePatch({ modelSelection: nextSelection });
          }}
        />
      ) : null}
    </>
  );
}

export function HubPrStacksSettingsSheet({ open, hosts, onClose }: HubPrStacksSettingsSheetProps) {
  const gt = useGT();
  const [selectedHostId, setSelectedHostId] = useState<EnvironmentId | null>(
    hosts[0]?.environmentId ?? null,
  );
  const [busy, setBusy] = useState(false);

  if (!open || hosts.length === 0) return null;

  const activeHost = hosts.find((host) => host.environmentId === selectedHostId) ?? hosts[0]!;

  return (
    <Sheet title={gt`PR Stacks settings`} dismissDisabled={busy} onClose={onClose}>
      <SheetScrollView className="flex-1 bg-sheet" contentContainerClassName="gap-4 px-4 py-3">
        {hosts.length > 1 ? (
          <View
            className="gap-2 border-border-subtle pb-3"
            style={{ borderBottomWidth: StyleSheet.hairlineWidth }}
          >
            <Text textRole="caption" className="text-foreground-muted">
              {gt`Environment`}
            </Text>
            <View className="flex-row flex-wrap gap-1.5">
              {hosts.map((host) => (
                <Chip
                  key={host.environmentId}
                  size="small"
                  selected={host.environmentId === activeHost.environmentId}
                  disabled={busy}
                  label={host.label || host.environmentId}
                  onPress={() => setSelectedHostId(host.environmentId)}
                />
              ))}
            </View>
          </View>
        ) : null}

        <HubPrStacksSettingsBody
          key={activeHost.environmentId}
          environmentId={activeHost.environmentId}
          onBusyChange={setBusy}
        />
      </SheetScrollView>
    </Sheet>
  );
}
