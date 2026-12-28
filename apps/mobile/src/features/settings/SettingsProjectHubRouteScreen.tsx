import { useAtomValue } from "@effect/atom-react";
import { supportsProjectHubPrStacksConfig } from "@t3tools/client-runtime/project-hub-pr-stacks";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_PR_STACKS_CONFIG,
  type ProjectHubPrStacksConfig,
} from "@t3tools/contracts/projectHub";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { HubPrStacksSettingsSheet } from "../../components/projectHub/HubPrStacksSettingsSheet";
import { isProjectHubSupportedByConfig } from "../../components/projectHub/projectHubCapabilities";
import { formatMobileCoordinatorModelLabel } from "../../components/projectHub/projectHubCoordinatorModel";
import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { buildModelOptions } from "../../lib/modelOptions";
import { useEnvironmentServerConfig } from "../../state/entities";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";
import { settingsTargetsForProject } from "./settings-environment-filter.logic";
import { SettingsProjectHubSlackSection } from "./SettingsProjectHubSlackSection";

function PrStacksSummaryRow(props: {
  readonly label: string;
  readonly value: string;
  readonly borderTop?: boolean;
}) {
  return (
    <View
      className="flex-row items-start justify-between gap-3 border-border-subtle px-4 py-3"
      style={props.borderTop ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined}
    >
      <Text textRole="footnote" className="text-foreground-muted">
        {props.label}
      </Text>
      <Text
        textRole="footnote"
        numberOfLines={2}
        className="min-w-0 flex-1 text-right font-t3-medium text-foreground"
      >
        {props.value}
      </Text>
    </View>
  );
}

function ProjectHubPrStacksSummarySection(props: { readonly environment: SettingsTarget }) {
  const { environment } = props;
  const environmentId: EnvironmentId = environment.environmentId;
  const gt = useGT();
  const resolveMessage = useMessages();
  const serverConfig = useEnvironmentServerConfig(environmentId);
  const serverSettings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const canRead = useAtomValue(
    serverEnvironment.projectHubPrStacksConfigGet.permissionAtom(environmentId),
  );
  const canEdit = useAtomValue(
    serverEnvironment.projectHubPrStacksConfigUpdate.permissionAtom(environmentId),
  );
  const runGetConfig = useAtomCommand(serverEnvironment.projectHubPrStacksConfigGet, {
    reportFailure: false,
  });

  const [config, setConfig] = useState<ProjectHubPrStacksConfig>(
    DEFAULT_PROJECT_HUB_PR_STACKS_CONFIG,
  );
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);

  const refreshConfig = async () => {
    if (!canRead) return;
    const result = await runGetConfig({ environmentId, input: {} });
    if (result._tag === "Success") {
      setConfig(result.value);
      setLoadError(null);
    } else {
      setLoadError(
        formatEnvironmentQueryError(result.cause, resolveMessage) ??
          gt`Could not load PR Stacks settings.`,
      );
    }
    setLoaded(true);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads PR Stacks summary from the selected host
  useEffect(() => {
    if (!canRead) return;
    let active = true;
    void (async () => {
      const result = await runGetConfig({ environmentId, input: {} });
      if (!active) return;
      if (result._tag === "Success") {
        setConfig(result.value);
        setLoadError(null);
      } else {
        setLoadError(
          formatEnvironmentQueryError(result.cause, resolveMessage) ??
            gt`Could not load PR Stacks settings.`,
        );
      }
      setLoaded(true);
    })();
    return () => {
      active = false;
    };
  }, [canRead, environmentId, gt, resolveMessage, runGetConfig]);

  if (!canRead) return null;

  const defaultSelection = serverSettings?.textGenerationModelSelection ?? null;
  const modelOptions = buildModelOptions(
    serverConfig,
    config.modelSelection ?? defaultSelection,
    undefined,
    null,
  );
  const defaultModelLabel = formatMobileCoordinatorModelLabel(defaultSelection, modelOptions);
  const configuredModelLabel = formatMobileCoordinatorModelLabel(
    config.modelSelection,
    modelOptions,
  );

  const modelSummary = !loaded
    ? gt`Loading…`
    : configuredModelLabel
      ? configuredModelLabel
      : defaultModelLabel
        ? gt`Default (${{ model: defaultModelLabel }})`
        : gt`Follow Text Generation model`;

  const instructionsSummary = !loaded
    ? gt`Loading…`
    : config.groupingInstructions
      ? config.groupingInstructions
      : gt`None`;

  const staleSummary = !loaded
    ? gt`Loading…`
    : config.maxPrAgeDays === null
      ? gt`Show all open PRs`
      : gt`${plural(
          { days: config.maxPrAgeDays },
          {
            one: part`Older than ${{ days: config.maxPrAgeDays }} day`,
            other: part`Older than ${{ days: config.maxPrAgeDays }} days`,
          },
        )}`;

  return (
    <>
      <SettingsSection
        title={gt`PR Stacks`}
        footer={gt`Customize how open pull request stacks are grouped and filtered on All Hubs.`}
      >
        {loadError ? (
          <View className="px-4 py-3">
            <Text textRole="caption" className="text-danger-foreground">
              {loadError}
            </Text>
          </View>
        ) : null}
        <PrStacksSummaryRow
          label={gt`Categorizer model`}
          value={modelSummary}
          borderTop={loadError !== null}
        />
        <PrStacksSummaryRow
          label={gt`Grouping instructions`}
          value={instructionsSummary}
          borderTop
        />
        <PrStacksSummaryRow label={gt`Hide stale PRs`} value={staleSummary} borderTop />
        <ListActionRow
          icon="slider.horizontal.3"
          label={canEdit ? gt`Edit PR Stacks settings` : gt`View PR Stacks settings`}
          onPress={() => setSheetOpen(true)}
        />
      </SettingsSection>

      <HubPrStacksSettingsSheet
        open={sheetOpen}
        hosts={[{ environmentId, label: environment.label }]}
        onClose={() => {
          setSheetOpen(false);
          void refreshConfig();
        }}
      />
    </>
  );
}

function EnvironmentProjectHubSettings(props: {
  readonly environment: SettingsTarget;
  readonly showEnvironmentHeader: boolean;
}) {
  const { environment } = props;
  const capabilities = environment.serverConfig.environment.capabilities;
  const prStacksSupported = supportsProjectHubPrStacksConfig(capabilities);
  const slackSupported = isProjectHubSupportedByConfig(environment.serverConfig);

  return (
    <View testID={`project-hub-settings-env-${environment.environmentId}`} className="gap-5">
      {props.showEnvironmentHeader ? (
        <View className="flex-row items-center gap-2 px-2">
          <EnvironmentMachineSymbol
            kind={resolveEnvironmentMachineKind(environment.serverConfig)}
            size={16}
            tintColorClassName="accent-foreground-muted"
          />
          <Text
            textRole="headline"
            numberOfLines={1}
            className="min-w-0 flex-1 font-t3-semibold text-foreground"
          >
            {environment.label}
          </Text>
        </View>
      ) : null}

      {prStacksSupported ? <ProjectHubPrStacksSummarySection environment={environment} /> : null}
      {slackSupported ? (
        <SettingsProjectHubSlackSection environmentId={environment.environmentId} />
      ) : null}
    </View>
  );
}

export function SettingsProjectHubRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { availableTargets, selectedTargets, selectedProjectKey, projectGroups } =
    useSettingsEnvironmentFilter();
  const selectedGroup = projectGroups.find((group) => group.key === selectedProjectKey);
  const visibleEnvironments = settingsTargetsForProject(
    selectedTargets,
    selectedProjectKey === null ? null : selectedGroup,
  );
  const capableEnvironments = visibleEnvironments.filter(
    (environment) =>
      isProjectHubSupportedByConfig(environment.serverConfig) ||
      supportsProjectHubPrStacksConfig(environment.serverConfig.environment.capabilities),
  );
  const showEnvironmentHeader = availableTargets.length > 1 || capableEnvironments.length > 1;

  return (
    <SettingsScreen title={gt`Project Hub`} menus={[environmentMenu]}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {capableEnvironments.length > 0 ? (
          capableEnvironments.map((environment) => (
            <EnvironmentProjectHubSettings
              key={environment.environmentId}
              environment={environment}
              showEnvironmentHeader={showEnvironmentHeader}
            />
          ))
        ) : visibleEnvironments.length > 0 ? (
          <EmptyState
            variant="plain"
            title={gt`Project Hub is not available`}
            detail={gt`None of the selected environments advertise Project Hub support. Upgrade your host or choose another environment.`}
          />
        ) : (
          <EmptyState
            variant="plain"
            title={gt`Project Hub`}
            detail={
              availableTargets.length === 0
                ? gt`Connect an environment to configure Project Hub settings.`
                : gt`No environments match these filters. Change the filter above.`
            }
          />
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
