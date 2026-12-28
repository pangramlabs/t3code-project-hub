import {
  voiceCallCopy,
  saveCallLimits,
  parseCallLimits,
} from "@t3tools/client-runtime/project-hub-call";
import { useAtomValue } from "@effect/atom-react";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  buildQuietHoursPatch,
  computeNextAttentionTransitionMs,
  DEFAULT_PROJECT_HUB_PR_STACK_CLI,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  evaluateAttentionSuppression,
  isValidIanaTimezone,
  MAX_PROJECT_HUB_REVIEW_ROUNDS,
  type ProjectBoardTaskDisplayStatus,
  type ProjectHubAttentionMode,
  type ProjectHubAttentionPolicy,
  type ProjectHubAttentionPolicyPatch,
  type ProjectHubPrStackCli,
  type ProjectHubQuietHours,
  type ProjectHubSnapshot,
  type ProjectHubWorkerModelPreferences,
} from "@t3tools/contracts/projectHub";
import {
  createModelSelection,
  modelSelectionsEqual,
  pickModelSelection,
} from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { msg, type Msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import { AlertTriangleIcon, BellOffIcon, PowerIcon, RotateCcwIcon, XIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
} from "../../providerInstances";
import { useProject, useServerConfigs } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { formatEnvironmentQueryError } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { CheckoutRepositories } from "../settings/ProjectRepositoriesSettings";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "../settings/settingsLayout";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Sheet, SheetDescription, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  DEFAULT_ATTENTION_POLICY,
  formatCoordinatorModelLabel,
  formatHourLabel,
  formatQuietHoursWindow,
  isQuietHoursRangeValid,
  resolveInboxStatusCounts,
  serializeAttentionPolicy,
} from "./projectHubAutomationLogic";
import { formatHubTimestamp, type ProjectHubTab } from "./projectHubUtils";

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

type WorkerModelRole = keyof ProjectHubWorkerModelPreferences;

const WORKER_MODEL_ROLES: ReadonlyArray<{
  readonly role: WorkerModelRole;
  readonly title: string;
  readonly description: string;
  readonly pickerAriaLabel: string;
  readonly resetAriaLabel: string;
}> = [
  {
    role: "implementation",
    title: msg("Engineering / Implementation"),
    description: msg("Preferred model and reasoning level for delegated implementation workers."),
    pickerAriaLabel: msg("Implementation worker model"),
    resetAriaLabel: msg("Reset implementation worker model to default"),
  },
  {
    role: "review",
    title: msg("Code Review"),
    description: msg("Preferred model and reasoning level for delegated code review workers."),
    pickerAriaLabel: msg("Code review worker model"),
    resetAriaLabel: msg("Reset code review worker model to default"),
  },
];

const DEFAULT_WORKER_MODEL_PREFERENCES: ProjectHubWorkerModelPreferences = {
  implementation: null,
  review: null,
};

const QUIET_HOURS_OPTIONS: ReadonlyArray<number> = Array.from({ length: 24 }, (_, hour) => hour);

function parseBoundedReviewRounds(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_PROJECT_HUB_REVIEW_ROUNDS) {
    return null;
  }
  return parsed;
}

function RepositoryRow({
  title,
  description,
  control,
}: {
  title: ReactNode;
  description?: ReactNode;
  control?: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-3 py-2">
      <div className="min-w-0 space-y-1">
        <div className="text-sm font-medium">{title}</div>
        <div className="text-xs wrap-anywhere text-muted-foreground">{description}</div>
      </div>
      {control}
    </div>
  );
}

function HubRepositories({ environmentId, projectId }: ScopedProjectRef) {
  const gt = useGT();
  const project = useProject({ environmentId, projectId });
  if (!project || project.isScratch) return null;
  return (
    <section aria-label={gt`Repositories`} data-overview-section="repositories" className="py-4">
      <h3 className="text-sm font-semibold text-foreground">{gt`Repositories`}</h3>
      <div className="divide-y divide-border/60">
        <CheckoutRepositories
          member={{ ...project, environmentLabel: null }}
          rootTitle={gt`Project folder`}
          Row={RepositoryRow}
        />
      </div>
    </section>
  );
}

export function ProjectHubSettingsSheet({
  open,
  onOpenChange,
  environmentId,
  projectId,
  workspaceRoot,
  snapshot,
  onNavigateTab,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly workspaceRoot?: string | undefined;
  readonly snapshot: ProjectHubSnapshot;
  readonly onNavigateTab?:
    | ((
        tab: ProjectHubTab,
        options?: { readonly boardStatus?: "all" | ProjectBoardTaskDisplayStatus | undefined },
      ) => void)
    | undefined;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const navigate = useNavigate();
  const config = snapshot.config;
  const serverGoal = config?.goal ?? "";
  const serverAttention: ProjectHubAttentionPolicy =
    config?.attentionPolicy ?? DEFAULT_ATTENTION_POLICY;
  const serverAttentionMode: ProjectHubAttentionMode = serverAttention.mode;
  const serverAttentionKey = serializeAttentionPolicy(serverAttention);
  const workerModelPreferences: ProjectHubWorkerModelPreferences =
    config?.workerModelPreferences ?? DEFAULT_WORKER_MODEL_PREFERENCES;

  const canUpdateConfig = useAtomValue(
    serverEnvironment.projectHubUpdateConfig.permissionAtom(environmentId),
  );
  const canDisableHub = useAtomValue(
    serverEnvironment.projectHubDisable.permissionAtom(environmentId),
  );
  const supportsProjectHubFederation =
    useServerConfigs().get(environmentId)?.environment.capabilities.projectHubFederation === true;
  const providersByEnvironment = useEnvironmentProviders();
  const rawProviders = providersByEnvironment.get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const providers = resolveProvidersForCwd(rawProviders, workspaceRoot ?? null);
  const environmentSettings = useEnvironmentSettings(environmentId);
  const providerEntries = providerInstanceEntriesFor(providers, environmentSettings, projectId);
  const fallbackWorkerSelection =
    resolveProjectDefaultProviderModelSelection(providers, environmentSettings, projectId) ??
    (providerEntries[0]
      ? {
          instanceId: providerEntries[0].instanceId,
          model: providerEntries[0].models[0]?.slug ?? "",
        }
      : null);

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
  if (syncedGoal !== serverGoal) {
    setSyncedGoal(serverGoal);
    setGoalDraft(serverGoal);
  }

  const serverReviewPolicy = config?.reviewPolicy ?? DEFAULT_PROJECT_HUB_REVIEW_POLICY;
  const serverReviewPolicyKey = `${serverReviewPolicy.maxRounds}:${serverReviewPolicy.escalateUnresolvedP1}`;
  const [syncedReviewPolicyKey, setSyncedReviewPolicyKey] = useState(serverReviewPolicyKey);
  const [maxReviewRoundsDraft, setMaxReviewRoundsDraft] = useState(
    String(serverReviewPolicy.maxRounds),
  );
  const [escalateUnresolvedP1, setEscalateUnresolvedP1] = useState(
    serverReviewPolicy.escalateUnresolvedP1,
  );
  const [savingReviewPolicy, setSavingReviewPolicy] = useState(false);
  if (syncedReviewPolicyKey !== serverReviewPolicyKey) {
    setSyncedReviewPolicyKey(serverReviewPolicyKey);
    setMaxReviewRoundsDraft(String(serverReviewPolicy.maxRounds));
    setEscalateUnresolvedP1(serverReviewPolicy.escalateUnresolvedP1);
  }
  const parsedMaxReviewRounds = parseBoundedReviewRounds(maxReviewRoundsDraft);
  const reviewPolicyDirty =
    parsedMaxReviewRounds !== null
      ? parsedMaxReviewRounds !== serverReviewPolicy.maxRounds ||
        escalateUnresolvedP1 !== serverReviewPolicy.escalateUnresolvedP1
      : true;

  const [syncedAttentionKey, setSyncedAttentionKey] = useState(serverAttentionKey);
  const [quietHoursBaseline, setQuietHoursBaseline] = useState<ProjectHubQuietHours | null>(
    serverAttention.quietHours ?? null,
  );
  const [quietHoursEnabled, setQuietHoursEnabled] = useState(
    serverAttention.quietHours?.enabled ?? false,
  );
  const [quietStartHour, setQuietStartHour] = useState(serverAttention.quietHours?.startHour ?? 22);
  const [quietEndHour, setQuietEndHour] = useState(serverAttention.quietHours?.endHour ?? 7);
  const [quietTimezoneDraft, setQuietTimezoneDraft] = useState(
    serverAttention.quietHours?.timezone ?? "",
  );
  if (syncedAttentionKey !== serverAttentionKey) {
    setSyncedAttentionKey(serverAttentionKey);
    setQuietHoursBaseline(serverAttention.quietHours ?? null);
    setQuietHoursEnabled(serverAttention.quietHours?.enabled ?? false);
    setQuietStartHour(serverAttention.quietHours?.startHour ?? 22);
    setQuietEndHour(serverAttention.quietHours?.endHour ?? 7);
    setQuietTimezoneDraft(serverAttention.quietHours?.timezone ?? "");
  }

  const [policyNowMs, setPolicyNowMs] = useState(() => Date.now());
  const [savingAttention, setSavingAttention] = useState(false);
  const [savingGoal, setSavingGoal] = useState(false);
  const [savingCrossProject, setSavingCrossProject] = useState(false);
  const [savingCoordinatorModel, setSavingCoordinatorModel] = useState(false);
  const [busyWorkerRoles, setBusyWorkerRoles] = useState<ReadonlySet<WorkerModelRole>>(
    () => new Set(),
  );
  const [confirmDisableOpen, setConfirmDisableOpen] = useState(false);
  const [disablingHub, setDisablingHub] = useState(false);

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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one-shot window.setTimeout refreshes live DND / Quiet Hours status at the next quiet-hours boundary or pause expiry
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
      const immediateId = window.setTimeout(() => {
        setPolicyNowMs(Date.now());
      }, 0);
      return () => window.clearTimeout(immediateId);
    }
    const nextTransitionMs = computeNextAttentionTransitionMs(
      nowMs,
      serverAttention,
      snapshot.serverTimeZone,
    );
    if (nextTransitionMs === null) return;
    const remainingMs = nextTransitionMs - nowMs;
    if (remainingMs > 2_147_483_647) return;
    const timeoutId = window.setTimeout(
      () => {
        setPolicyNowMs(Date.now());
      },
      Math.max(0, remainingMs) + 50,
    );
    return () => window.clearTimeout(timeoutId);
  }, [policyNowMs, serverAttention, snapshot.serverTimeZone]);

  const suppression = evaluateAttentionSuppression(
    policyNowMs,
    serverAttention,
    snapshot.serverTimeZone,
  );
  const trimmedTimezone = quietTimezoneDraft.trim();
  const timezoneValid = trimmedTimezone.length === 0 || isValidIanaTimezone(trimmedTimezone);
  const quietHoursRangeValid = isQuietHoursRangeValid(
    quietHoursEnabled,
    quietStartHour,
    quietEndHour,
  );
  const quietHoursPatch = buildQuietHoursPatch({
    baseline: quietHoursBaseline,
    enabled: quietHoursEnabled,
    startHour: quietStartHour,
    endHour: quietEndHour,
    timezoneDraft: quietTimezoneDraft,
  });
  const quietHoursDirty =
    quietHoursEnabled !== (quietHoursBaseline?.enabled ?? false) ||
    quietStartHour !== (quietHoursBaseline?.startHour ?? 22) ||
    quietEndHour !== (quietHoursBaseline?.endHour ?? 7) ||
    trimmedTimezone !== (quietHoursBaseline?.timezone ?? "");

  const pendingInboxCount = resolveInboxStatusCounts(snapshot).pending;
  const activeTimers = snapshot.timers.filter((timer) => timer.enabled);
  const goalDirty = goalDraft !== serverGoal;
  const allowCrossProjectMessages = config?.allowCrossProjectMessages ?? true;
  const serverPrStackCli = config?.prStackCli ?? DEFAULT_PROJECT_HUB_PR_STACK_CLI;
  const [savingPrStackCli, setSavingPrStackCli] = useState(false);

  const currentQuietHoursSummary = formatQuietHoursWindow({
    enabled: quietHoursEnabled,
    startHour: quietStartHour,
    endHour: quietEndHour,
    ...(trimmedTimezone.length > 0 ? { timezone: trimmedTimezone } : {}),
  });

  const coordinatorModelSelection = config?.coordinatorModelSelection ?? null;
  const coordinatorSession = snapshot.coordinatorSession ?? null;
  const coordinatorActiveModel = coordinatorSession?.activeModel ?? null;
  const coordinatorFallbackFor = coordinatorSession?.fallbackFor ?? null;
  const isCoordinatorOnFallback = coordinatorFallbackFor !== null;
  const isCoordinatorFallbackPending =
    !isCoordinatorOnFallback && coordinatorSession?.fallbackPending === true;
  const isCoordinatorSwitchPending =
    !isCoordinatorOnFallback &&
    !isCoordinatorFallbackPending &&
    coordinatorActiveModel !== null &&
    coordinatorModelSelection !== null &&
    !modelSelectionsEqual(coordinatorActiveModel, coordinatorModelSelection);
  const coordinatorPickerSelection = coordinatorModelSelection ?? fallbackWorkerSelection;
  const coordinatorActiveEntry = coordinatorPickerSelection
    ? (providerEntries.find(
        (entry) => entry.instanceId === coordinatorPickerSelection.instanceId,
      ) ?? null)
    : null;
  const coordinatorModelOptionsByInstance = coordinatorPickerSelection
    ? getCustomModelOptionsByInstance(
        environmentSettings,
        providers,
        coordinatorPickerSelection.instanceId,
        coordinatorPickerSelection.model,
      )
    : null;
  const coordinatorControlsDisabled = savingCoordinatorModel || config === null || !canUpdateConfig;
  const coordinatorActiveLabel = coordinatorActiveModel
    ? formatCoordinatorModelLabel(coordinatorActiveModel, providerEntries)
    : null;
  const coordinatorPrimaryTarget = coordinatorModelSelection ?? coordinatorFallbackFor;
  const coordinatorPrimaryLabel = coordinatorPrimaryTarget
    ? formatCoordinatorModelLabel(coordinatorPrimaryTarget, providerEntries)
    : null;
  const coordinatorConfiguredLabel = coordinatorModelSelection
    ? formatCoordinatorModelLabel(coordinatorModelSelection, providerEntries)
    : null;

  const activeTimersSummary = gt`${plural(
    { count: activeTimers.length },
    {
      one: part`${{ count: activeTimers.length }} active timer`,
      other: part`${{ count: activeTimers.length }} active timers`,
    },
  )}`;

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
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title:
          next === "graphite"
            ? gt`PR stack CLI set to Graphite (gt)`
            : gt`PR stack CLI set to default`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to update PR stack CLI`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleCrossProjectMessagesChange = async (checked: boolean) => {
    if (!config || !canUpdateConfig) return;
    setSavingCrossProject(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        allowCrossProjectMessages: checked,
      },
    });
    setSavingCrossProject(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: checked ? gt`Cross-project messages enabled` : gt`Cross-project messages disabled`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to update cross-project messaging`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleSaveGoal = async () => {
    if (!canUpdateConfig) return;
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
      toastManager.add({ type: "success", title: gt`Project goal updated` });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to update goal`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleSaveReviewPolicy = async () => {
    if (!config || !canUpdateConfig || parsedMaxReviewRounds === null) return;
    setSavingReviewPolicy(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        reviewPolicy: {
          maxRounds: parsedMaxReviewRounds,
          escalateUnresolvedP1,
        },
      },
    });
    setSavingReviewPolicy(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Review policy saved`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to save review policy`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleConfirmDisableHub = async () => {
    if (!canDisableHub || disablingHub) return;
    setDisablingHub(true);
    const result = await disableHub({
      environmentId,
      input: { projectId },
    });
    setDisablingHub(false);
    if (result._tag === "Success") {
      setConfirmDisableOpen(false);
      onOpenChange(false);
      toastManager.add({
        type: "success",
        title: gt`Project Hub turned off`,
        description: gt`Your Memory, Board, and Artifacts remain preserved.`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to turn off Project Hub`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const saveAttentionPolicyPatch = async (
    policyPatch: ProjectHubAttentionPolicyPatch,
    successTitle: string,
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
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: successTitle,
      });
      return true;
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to update attention policy`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
      return false;
    }
  };

  const handleAttentionModeChange = async (mode: ProjectHubAttentionMode) => {
    if (!config || mode === serverAttentionMode) return;
    await saveAttentionPolicyPatch({ mode }, gt`Attention policy set to ${{ mode }}`);
  };

  const handleDndToggle = async (checked: boolean) => {
    if (!config || !canUpdateConfig) return;
    await saveAttentionPolicyPatch(
      checked ? { dndEnabled: true, dndPausedUntil: null } : { dndEnabled: false },
      checked ? gt`Do Not Disturb enabled` : gt`Do Not Disturb disabled`,
    );
  };

  const handleResumeSuppression = async () => {
    if (!config || !canUpdateConfig) return;
    await saveAttentionPolicyPatch(
      { dndPausedUntil: null },
      suppression.pausedReason === "quiet_hours"
        ? gt`Quiet hours re-enabled`
        : gt`Do Not Disturb re-enabled`,
    );
  };

  const handleQuietHoursToggle = async (checked: boolean) => {
    setQuietHoursEnabled(checked);
    if (!config || !canUpdateConfig) return;
    if (checked && !isQuietHoursRangeValid(true, quietStartHour, quietEndHour)) {
      return;
    }
    const saved = await saveAttentionPolicyPatch(
      {
        quietHours: {
          enabled: checked,
        },
      },
      checked ? gt`Quiet hours enabled` : gt`Quiet hours disabled`,
    );
    if (saved) {
      setQuietHoursBaseline((prev) => ({
        enabled: checked,
        startHour: prev?.startHour ?? 22,
        endHour: prev?.endHour ?? 7,
        ...(prev?.timezone !== undefined ? { timezone: prev.timezone } : {}),
      }));
    } else {
      setQuietHoursEnabled(quietHoursBaseline?.enabled ?? false);
    }
  };

  const handleSaveQuietHours = async () => {
    if (!config || !canUpdateConfig || !quietHoursRangeValid || !timezoneValid) return;
    if (quietHoursPatch === null || Object.keys(quietHoursPatch).length === 0) return;
    const saved = await saveAttentionPolicyPatch(
      {
        quietHours: quietHoursPatch,
      },
      gt`Quiet hours updated`,
    );
    if (saved) {
      setQuietHoursBaseline((prev) => {
        const nextTimezone =
          quietHoursPatch.timezone === undefined
            ? prev?.timezone
            : (quietHoursPatch.timezone ?? undefined);
        return {
          enabled: quietHoursPatch.enabled ?? prev?.enabled ?? false,
          startHour: quietHoursPatch.startHour ?? prev?.startHour ?? 22,
          endHour: quietHoursPatch.endHour ?? prev?.endHour ?? 7,
          ...(nextTimezone !== undefined ? { timezone: nextTimezone } : {}),
        };
      });
    }
  };

  const handleCoordinatorModelChange = async (
    nextSelection: ModelSelection | null,
    options?: { readonly mode?: "return_primary" | "cancel_fallback" },
  ) => {
    if (!config || !canUpdateConfig) return;
    setSavingCoordinatorModel(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        coordinatorModelSelection: nextSelection,
      },
    });
    setSavingCoordinatorModel(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title:
          options?.mode === "return_primary"
            ? gt`Returning Coordinator to primary model`
            : options?.mode === "cancel_fallback"
              ? gt`Pending fallback switch canceled`
              : nextSelection === null
                ? gt`Coordinator model reset to default`
                : gt`Coordinator model updated`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to update coordinator model`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleWorkerModelChange = async (
    role: WorkerModelRole,
    nextSelection: ModelSelection | null,
  ) => {
    if (!config || !canUpdateConfig) return;
    setBusyWorkerRoles((prev) => {
      const next = new Set(prev);
      next.add(role);
      return next;
    });
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        workerModelPreferences: {
          [role]: nextSelection,
        },
      },
    });
    setBusyWorkerRoles((prev) => {
      const next = new Set(prev);
      next.delete(role);
      return next;
    });
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title:
          nextSelection === null
            ? role === "implementation"
              ? gt`Implementation worker model reset to default`
              : gt`Code review worker model reset to default`
            : role === "implementation"
              ? gt`Implementation worker model updated`
              : gt`Code review worker model updated`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to update worker model preferences`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const renderCoordinatorFallbackBanner = () => {
    if (isCoordinatorOnFallback) {
      return (
        <div
          data-coordinator-fallback-banner="active"
          className="flex flex-col gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex min-w-0 items-start gap-2">
            <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="warning" size="sm">
                  <T>On fallback</T>
                </Badge>
              </div>
              <p className="text-xs text-foreground">
                {coordinatorActiveLabel && coordinatorPrimaryLabel ? (
                  <T>
                    Currently running on fallback model <Var>{coordinatorActiveLabel}</Var> instead
                    of <Var>{coordinatorPrimaryLabel}</Var>.
                  </T>
                ) : coordinatorPrimaryLabel ? (
                  <T>
                    Currently running on a fallback model instead of{" "}
                    <Var>{coordinatorPrimaryLabel}</Var>.
                  </T>
                ) : (
                  <T>Currently running on a fallback model.</T>
                )}
              </p>
            </div>
          </div>
          {canUpdateConfig && coordinatorPrimaryTarget !== null ? (
            <Button
              size="xs"
              variant="outline"
              disabled={coordinatorControlsDisabled}
              onClick={() =>
                void handleCoordinatorModelChange(coordinatorPrimaryTarget, {
                  mode: "return_primary",
                })
              }
            >
              <RotateCcwIcon />
              <T>Return to primary</T>
            </Button>
          ) : null}
        </div>
      );
    }
    if (isCoordinatorFallbackPending) {
      return (
        <div
          data-coordinator-fallback-banner="pending"
          className="flex flex-col gap-2 rounded-md border border-border/70 bg-muted/40 p-3 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="info" size="sm">
                <T>Fallback pending</T>
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              <T>
                A switch to the fallback model is queued and will take effect once the current turn
                finishes.
              </T>
            </p>
          </div>
          {canUpdateConfig ? (
            <Button
              size="xs"
              variant="outline"
              disabled={coordinatorControlsDisabled}
              onClick={() =>
                void handleCoordinatorModelChange(coordinatorModelSelection, {
                  mode: "cancel_fallback",
                })
              }
            >
              <XIcon />
              <T>Cancel fallback</T>
            </Button>
          ) : null}
        </div>
      );
    }
    return null;
  };

  return (
    <>
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetPopup side="right">
          <SheetHeader>
            <SheetTitle>
              <T>Hub Settings</T>
            </SheetTitle>
            <SheetDescription>
              <T>Project goal, notification cadence, model overrides, and project hub lifecycle.</T>
            </SheetDescription>
          </SheetHeader>
          <ScrollArea className="min-h-0 flex-1">
            <div className="flex flex-col divide-y divide-border px-6 pb-6">
              <section
                aria-label={gt`Project Goal`}
                data-overview-section="project-goal"
                className="flex flex-col gap-2.5 py-4 first:pt-2"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h3 className="text-sm font-semibold text-foreground">
                    <T>Project Goal</T>
                  </h3>
                  {config?.updatedAt ? (
                    <span className="text-xs text-muted-foreground">
                      {gt`Updated ${{ when: formatHubTimestamp(config.updatedAt, resolveMessage) }}`}
                    </span>
                  ) : null}
                </div>

                <Textarea
                  rows={3}
                  value={goalDraft}
                  disabled={!canUpdateConfig || config === null}
                  onChange={(event) => setGoalDraft(event.target.value)}
                  placeholder={gt`Describe what this project is aiming to achieve, milestones, and priorities...`}
                  aria-label={gt`Project goal`}
                />

                {goalDirty || savingGoal ? (
                  <div className="flex justify-end">
                    <Button
                      size="xs"
                      disabled={!goalDirty || savingGoal || !canUpdateConfig || config === null}
                      onClick={() => void handleSaveGoal()}
                    >
                      {savingGoal ? <T>Saving...</T> : <T>Save Goal</T>}
                    </Button>
                  </div>
                ) : null}
              </section>

              <HubRepositories
                key={`${environmentId}:${projectId}`}
                environmentId={environmentId}
                projectId={projectId}
              />

              <section
                aria-label={gt`Politeness & Quiet Hours`}
                data-overview-section="politeness-dnd"
                className="flex flex-col gap-3.5 py-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-semibold text-foreground">
                      <T>Politeness & Quiet Hours</T>
                    </h3>
                    {suppression.suppressed ? (
                      <Badge variant="warning" size="sm">
                        {suppression.activeReason === "quiet_hours" ? (
                          <T>Quiet hours active</T>
                        ) : (
                          <T>DND active</T>
                        )}
                      </Badge>
                    ) : suppression.paused ? (
                      <Badge variant="info" size="sm">
                        <T>Paused for session</T>
                      </Badge>
                    ) : null}
                  </div>
                  {suppression.paused && canUpdateConfig ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={savingAttention || config === null}
                      onClick={() => void handleResumeSuppression()}
                    >
                      <BellOffIcon />
                      {suppression.pausedReason === "quiet_hours" ? (
                        <T>Re-enable Quiet Hours</T>
                      ) : (
                        <T>Re-enable DND</T>
                      )}
                    </Button>
                  ) : null}
                </div>

                <div className="flex flex-col gap-2">
                  <div className="flex flex-col gap-0.5">
                    <span className="text-xs font-medium text-foreground">
                      <T>Politeness level</T>
                    </span>
                    <span className="text-xs text-muted-foreground">
                      <T>Controls digest cadence and proactive notifications.</T>
                    </span>
                  </div>
                  <ToggleGroup
                    value={[serverAttentionMode]}
                    onValueChange={(next) => {
                      const picked = next[0];
                      if (picked === "quiet" || picked === "balanced" || picked === "active") {
                        void handleAttentionModeChange(picked);
                      }
                    }}
                    aria-label={gt`Politeness level`}
                  >
                    {ATTENTION_MODES.map((mode) => (
                      <Toggle
                        key={mode.value}
                        value={mode.value}
                        disabled={savingAttention || config === null || !canUpdateConfig}
                      >
                        {resolveMessage(mode.label)}
                      </Toggle>
                    ))}
                  </ToggleGroup>
                </div>

                <div className="flex items-center justify-between gap-3 pt-1">
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-xs font-medium text-foreground">
                      <T>Do Not Disturb</T>
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {suppression.paused && suppression.pausedUntil ? (
                        <T>
                          Paused until{" "}
                          <Var>{formatHubTimestamp(suppression.pausedUntil, resolveMessage)}</Var>{" "}
                          for this session.
                        </T>
                      ) : (
                        <T>
                          Defer non-urgent alerts; auto-pauses with a catch-up brief when you visit.
                        </T>
                      )}
                    </span>
                  </div>
                  <Switch
                    checked={suppression.manualDndEnabled}
                    disabled={savingAttention || config === null || !canUpdateConfig}
                    aria-label={gt`Do Not Disturb`}
                    onCheckedChange={(checked) => void handleDndToggle(Boolean(checked))}
                  />
                </div>

                <div className="flex flex-col gap-2.5 pt-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-col gap-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-medium text-foreground">
                          <T>Quiet hours</T>
                        </span>
                        {quietHoursEnabled ? (
                          <span className="text-xs text-muted-foreground">
                            {currentQuietHoursSummary}
                          </span>
                        ) : null}
                      </div>
                      <span className="text-xs text-muted-foreground">
                        <T>
                          Defer non-urgent alerts outside working hours and summarize on your next
                          visit.
                        </T>
                      </span>
                    </div>
                    <Switch
                      checked={quietHoursEnabled}
                      disabled={savingAttention || config === null || !canUpdateConfig}
                      aria-label={gt`Enable quiet hours`}
                      onCheckedChange={(checked) => void handleQuietHoursToggle(Boolean(checked))}
                    />
                  </div>

                  {quietHoursEnabled ? (
                    <div className="flex flex-col gap-2 pt-1">
                      <div className="grid grid-cols-2 gap-2.5">
                        <div className="flex flex-col gap-1">
                          <span className="text-xs text-muted-foreground">
                            <T>Start hour</T>
                          </span>
                          <Select
                            value={String(quietStartHour)}
                            onValueChange={(value) => {
                              if (value !== null) setQuietStartHour(Number.parseInt(value, 10));
                            }}
                            disabled={savingAttention || config === null || !canUpdateConfig}
                          >
                            <SelectTrigger size="sm" aria-label={gt`Quiet hours start`}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectPopup>
                              {QUIET_HOURS_OPTIONS.map((hour) => (
                                <SelectItem key={hour} value={String(hour)}>
                                  {formatHourLabel(hour)}
                                </SelectItem>
                              ))}
                            </SelectPopup>
                          </Select>
                        </div>
                        <div className="flex flex-col gap-1">
                          <span className="text-xs text-muted-foreground">
                            <T>End hour</T>
                          </span>
                          <Select
                            value={String(quietEndHour)}
                            onValueChange={(value) => {
                              if (value !== null) setQuietEndHour(Number.parseInt(value, 10));
                            }}
                            disabled={savingAttention || config === null || !canUpdateConfig}
                          >
                            <SelectTrigger size="sm" aria-label={gt`Quiet hours end`}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectPopup>
                              {QUIET_HOURS_OPTIONS.map((hour) => (
                                <SelectItem key={hour} value={String(hour)}>
                                  {formatHourLabel(hour)}
                                </SelectItem>
                              ))}
                            </SelectPopup>
                          </Select>
                        </div>
                      </div>
                      <div className="flex flex-col gap-1">
                        <span className="text-xs text-muted-foreground">
                          <T>Timezone (optional)</T>
                        </span>
                        <Input
                          size="sm"
                          value={quietTimezoneDraft}
                          disabled={savingAttention || config === null || !canUpdateConfig}
                          onChange={(event) => setQuietTimezoneDraft(event.target.value)}
                          placeholder={snapshot.serverTimeZone ?? gt`Server local`}
                          aria-label={gt`Quiet hours timezone`}
                        />
                      </div>
                      {!quietHoursRangeValid ? (
                        <p className="text-xs text-destructive-foreground">
                          <T>Start and end hours must be different when quiet hours are enabled.</T>
                        </p>
                      ) : null}
                      {!timezoneValid ? (
                        <p className="text-xs text-destructive-foreground">
                          <T>Enter a valid IANA timezone (for example, America/New_York or UTC).</T>
                        </p>
                      ) : null}
                      {quietHoursDirty ? (
                        <div className="flex justify-end">
                          <Button
                            size="xs"
                            disabled={
                              savingAttention ||
                              !quietHoursRangeValid ||
                              !timezoneValid ||
                              config === null ||
                              !canUpdateConfig
                            }
                            onClick={() => void handleSaveQuietHours()}
                          >
                            {savingAttention ? <T>Saving...</T> : <T>Save quiet hours</T>}
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </section>

              <section
                aria-label={gt`Coordinator Model`}
                data-overview-section="coordinator-model"
                className="flex flex-col gap-3 py-4"
              >
                <div className="flex flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-semibold text-foreground">
                      <T>Coordinator Model</T>
                    </h3>
                    {isCoordinatorSwitchPending ? (
                      <Badge variant="info" size="sm">
                        <T>Switch pending</T>
                      </Badge>
                    ) : null}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Choose the primary model and reasoning level for the Project Coordinator.
                      Saving a change starts a fresh Coordinator session once any active turn
                      finishes. Leave unset to inherit the default model.
                    </T>
                  </p>
                </div>

                <div className="flex flex-col gap-2">
                  <div className="flex flex-col gap-0.5">
                    <span className="text-xs font-medium text-foreground">
                      <T>Primary model</T>
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {coordinatorConfiguredLabel !== null ? (
                        <T>Used for Coordinator sessions and future rotations.</T>
                      ) : (
                        <T>Inherits the default model for this project.</T>
                      )}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {coordinatorPickerSelection && coordinatorModelOptionsByInstance ? (
                      <>
                        <ProviderModelPicker
                          environmentId={environmentId}
                          workspaceCwd={workspaceRoot ?? null}
                          activeInstanceId={coordinatorPickerSelection.instanceId}
                          model={coordinatorPickerSelection.model}
                          lockedProvider={null}
                          instanceEntries={providerEntries}
                          modelOptionsByInstance={coordinatorModelOptionsByInstance}
                          isComposerOwned={false}
                          disabled={coordinatorControlsDisabled}
                          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                          settingLabel={gt`Coordinator model`}
                          {...(coordinatorModelSelection === null
                            ? {
                                triggerLabel: gt({
                                  context: "coordinator model preference unset",
                                })`Inherit default`,
                              }
                            : {})}
                          onOpenProviderSetup={(instanceId) => {
                            void navigate({
                              to: "/settings/providers",
                              search: { environmentId, instanceId },
                            });
                          }}
                          onInstanceModelChange={(instanceId, model) => {
                            const nextSelection = pickModelSelection(
                              coordinatorModelSelection,
                              instanceId,
                              model,
                            );
                            if (
                              !isCoordinatorOnFallback &&
                              !isCoordinatorFallbackPending &&
                              coordinatorModelSelection !== null &&
                              nextSelection === coordinatorModelSelection
                            ) {
                              return;
                            }
                            void handleCoordinatorModelChange(nextSelection);
                          }}
                        />
                        {coordinatorModelSelection !== null && coordinatorActiveEntry !== null ? (
                          <TraitsPicker
                            provider={coordinatorActiveEntry.driverKind}
                            instanceId={coordinatorModelSelection.instanceId}
                            models={coordinatorActiveEntry.models}
                            model={coordinatorModelSelection.model}
                            modelOptions={coordinatorModelSelection.options ?? []}
                            allowPromptInjectedEffort={false}
                            disabled={coordinatorControlsDisabled}
                            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                            onModelOptionsChange={(options) =>
                              void handleCoordinatorModelChange(
                                createModelSelection(
                                  coordinatorModelSelection.instanceId,
                                  coordinatorModelSelection.model,
                                  options,
                                ),
                              )
                            }
                          />
                        ) : null}
                        {coordinatorModelSelection !== null ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={coordinatorControlsDisabled}
                            aria-label={gt`Reset coordinator model to default`}
                            onClick={() => void handleCoordinatorModelChange(null)}
                          >
                            <RotateCcwIcon />
                            <T context="clear model override">Clear</T>
                          </Button>
                        ) : null}
                      </>
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        <T>No providers available</T>
                      </span>
                    )}
                  </div>
                </div>

                {renderCoordinatorFallbackBanner()}
                {isCoordinatorSwitchPending &&
                coordinatorActiveLabel &&
                coordinatorConfiguredLabel ? (
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Active session is running on <Var>{coordinatorActiveLabel}</Var>; switching to{" "}
                      <Var>{coordinatorConfiguredLabel}</Var> after the current turn finishes.
                    </T>
                  </p>
                ) : null}
              </section>

              <section
                aria-label={gt`Worker Model Preferences`}
                data-overview-section="worker-models"
                className="flex flex-col gap-3 py-4"
              >
                <div className="flex flex-col gap-1">
                  <h3 className="text-sm font-semibold text-foreground">
                    <T>Worker Model Preferences</T>
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Choose preferred models and reasoning levels for delegated implementation and
                      code review workers. Leave unset to inherit the default model.
                    </T>
                  </p>
                </div>

                <div className="flex flex-col gap-3">
                  {WORKER_MODEL_ROLES.map((roleItem) => {
                    const selection = workerModelPreferences[roleItem.role];
                    const pickerSelection = selection ?? fallbackWorkerSelection;
                    const activeEntry = pickerSelection
                      ? (providerEntries.find(
                          (entry) => entry.instanceId === pickerSelection.instanceId,
                        ) ?? null)
                      : null;
                    const modelOptionsByInstance = pickerSelection
                      ? getCustomModelOptionsByInstance(
                          environmentSettings,
                          providers,
                          pickerSelection.instanceId,
                          pickerSelection.model,
                        )
                      : null;
                    const isBusy = busyWorkerRoles.has(roleItem.role);
                    const controlsDisabled = isBusy || config === null || !canUpdateConfig;

                    return (
                      <div key={roleItem.role} className="flex flex-col gap-2">
                        <div className="flex flex-col gap-0.5">
                          <span className="text-xs font-medium text-foreground">
                            {resolveMessage(roleItem.title)}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            {resolveMessage(roleItem.description)}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {pickerSelection && modelOptionsByInstance ? (
                            <>
                              <ProviderModelPicker
                                environmentId={environmentId}
                                workspaceCwd={workspaceRoot ?? null}
                                activeInstanceId={pickerSelection.instanceId}
                                model={pickerSelection.model}
                                lockedProvider={null}
                                instanceEntries={providerEntries}
                                modelOptionsByInstance={modelOptionsByInstance}
                                isComposerOwned={false}
                                disabled={controlsDisabled}
                                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                                settingLabel={resolveMessage(roleItem.pickerAriaLabel)}
                                {...(selection === null
                                  ? {
                                      triggerLabel: gt({
                                        context: "worker model preference unset",
                                      })`Inherit default`,
                                    }
                                  : {})}
                                onOpenProviderSetup={(instanceId) => {
                                  void navigate({
                                    to: "/settings/providers",
                                    search: { environmentId, instanceId },
                                  });
                                }}
                                onInstanceModelChange={(instanceId, model) => {
                                  const nextSelection = pickModelSelection(
                                    selection,
                                    instanceId,
                                    model,
                                  );
                                  if (selection !== null && nextSelection === selection) return;
                                  void handleWorkerModelChange(roleItem.role, nextSelection);
                                }}
                              />
                              {selection !== null && activeEntry !== null ? (
                                <TraitsPicker
                                  provider={activeEntry.driverKind}
                                  instanceId={selection.instanceId}
                                  models={activeEntry.models}
                                  model={selection.model}
                                  modelOptions={selection.options ?? []}
                                  allowPromptInjectedEffort={false}
                                  disabled={controlsDisabled}
                                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                                  onModelOptionsChange={(options) =>
                                    void handleWorkerModelChange(
                                      roleItem.role,
                                      createModelSelection(
                                        selection.instanceId,
                                        selection.model,
                                        options,
                                      ),
                                    )
                                  }
                                />
                              ) : null}
                              {selection !== null ? (
                                <Button
                                  size="xs"
                                  variant="ghost"
                                  disabled={controlsDisabled}
                                  aria-label={resolveMessage(roleItem.resetAriaLabel)}
                                  onClick={() => void handleWorkerModelChange(roleItem.role, null)}
                                >
                                  <RotateCcwIcon />
                                  <T context="clear model override">Clear</T>
                                </Button>
                              ) : null}
                            </>
                          ) : (
                            <span className="text-xs text-muted-foreground">
                              <T>No providers available</T>
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>

              <section
                aria-label={gt`Review policy`}
                data-overview-section="review-policy"
                className="flex flex-col gap-3 py-4"
              >
                <div className="flex flex-col gap-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-foreground">
                      <T>Review policy</T>
                    </h3>
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {gt({
                        context: "review policy max rounds badge",
                      })`Max ${{ max: serverReviewPolicy.maxRounds }}`}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Caps automated review rounds per task or PR and marks the final round for
                      blocker verification only.
                    </T>
                  </p>
                </div>

                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor="hub-settings-max-review-rounds"
                    className="text-xs font-medium text-foreground"
                  >
                    <T>Max review rounds</T>
                  </label>
                  <Input
                    id="hub-settings-max-review-rounds"
                    size="sm"
                    type="number"
                    min={1}
                    max={MAX_PROJECT_HUB_REVIEW_ROUNDS}
                    value={maxReviewRoundsDraft}
                    disabled={savingReviewPolicy || !canUpdateConfig || config === null}
                    onChange={(event) => setMaxReviewRoundsDraft(event.target.value)}
                    aria-label={gt`Max review rounds`}
                  />
                  {parsedMaxReviewRounds === null ? (
                    <p className="text-xs text-destructive-foreground">
                      <T>
                        Enter a whole number between 1 and{" "}
                        <Var>{MAX_PROJECT_HUB_REVIEW_ROUNDS}</Var>.
                      </T>
                    </p>
                  ) : null}
                </div>

                <div className="flex items-center justify-between gap-3 pt-1">
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <label
                      htmlFor="hub-settings-escalate-unresolved-p1"
                      className="text-xs font-medium text-foreground"
                    >
                      <T>Escalate unresolved P1</T>
                    </label>
                    <span className="text-xs text-muted-foreground">
                      <T>Send an attention Outbox alert if P0/P1 blockers remain at the cap.</T>
                    </span>
                  </div>
                  <Switch
                    id="hub-settings-escalate-unresolved-p1"
                    checked={escalateUnresolvedP1}
                    disabled={savingReviewPolicy || !canUpdateConfig || config === null}
                    onCheckedChange={(checked) => setEscalateUnresolvedP1(Boolean(checked))}
                    aria-label={gt`Escalate unresolved P1`}
                  />
                </div>

                {reviewPolicyDirty || savingReviewPolicy ? (
                  <div className="flex justify-end">
                    <Button
                      size="xs"
                      disabled={
                        !reviewPolicyDirty ||
                        parsedMaxReviewRounds === null ||
                        savingReviewPolicy ||
                        !canUpdateConfig ||
                        config === null
                      }
                      onClick={() => void handleSaveReviewPolicy()}
                    >
                      {savingReviewPolicy ? <T>Saving...</T> : <T>Save Review Policy</T>}
                    </Button>
                  </div>
                ) : null}
              </section>

              <section
                aria-label={gt`PR stack CLI`}
                data-overview-section="pr-stack-cli"
                className="flex flex-col gap-2.5 py-4"
              >
                <div className="flex flex-col gap-0.5">
                  <h3 className="text-sm font-semibold text-foreground">
                    <T>PR stack CLI</T>
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Choose how pull requests are submitted for this Hub. Graphite preserves stack
                      metadata and comments via the gt CLI.
                    </T>
                  </p>
                </div>
                <ToggleGroup
                  value={[serverPrStackCli]}
                  onValueChange={(next) => {
                    const picked = next[0];
                    if (picked === "default" || picked === "graphite") {
                      void handlePrStackCliChange(picked);
                    }
                  }}
                  aria-label={gt`PR stack CLI`}
                >
                  {PR_STACK_CLI_OPTIONS.map((option) => (
                    <Toggle
                      key={option.value}
                      value={option.value}
                      disabled={savingPrStackCli || config === null || !canUpdateConfig}
                    >
                      {resolveMessage(option.label)}
                    </Toggle>
                  ))}
                </ToggleGroup>
              </section>

              {config?.voiceCallMinutes !== undefined && config.voiceCallUsd !== undefined ? (
                <section className="space-y-2 py-3 text-xs">
                  <div className="grid grid-cols-2 gap-2">
                    <label className="flex flex-col gap-1">
                      {resolveMessage(voiceCallCopy.minutes)}
                      <Input
                        inputMode="decimal"
                        disabled={!canUpdateConfig || savingLimits}
                        value={minutes}
                        onChange={(event) => {
                          setLimitError(null);
                          setMinutes(event.target.value);
                        }}
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      {resolveMessage(voiceCallCopy.usd)}
                      <Input
                        inputMode="decimal"
                        disabled={!canUpdateConfig || savingLimits}
                        value={usd}
                        onChange={(event) => {
                          setLimitError(null);
                          setUsd(event.target.value);
                        }}
                      />
                    </label>
                  </div>
                  {limitMessage ? <p role="alert">{resolveMessage(limitMessage)}</p> : null}
                  <Button
                    size="sm"
                    disabled={
                      !validLimits ||
                      !canUpdateConfig ||
                      savingLimits ||
                      (minutesDraft === null && usdDraft === null)
                    }
                    onClick={() => void saveLimits()}
                  >{gt`Save`}</Button>
                </section>
              ) : null}
              {config?.voiceAutoRun !== undefined ? (
                <section className="flex items-center justify-between gap-3 py-4">
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-xs font-medium text-foreground">
                      <T>Run voice actions without confirming</T>
                    </span>
                    <span className="text-xs text-muted-foreground">
                      <T>Misheard speech can run unintended actions.</T>
                    </span>
                  </div>
                  <Switch
                    checked={config.voiceAutoRun}
                    disabled={!canUpdateConfig}
                    aria-label={gt`Run voice actions without confirming`}
                    onCheckedChange={(voiceAutoRun) =>
                      void updateConfig({ environmentId, input: { projectId, voiceAutoRun } })
                    }
                  />
                </section>
              ) : null}

              {supportsProjectHubFederation ? (
                <section className="flex items-center justify-between gap-3 py-4">
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-xs font-medium text-foreground">
                      <T>Allow cross-project messages</T>
                    </span>
                    <span className="text-xs text-muted-foreground">
                      <T>
                        Let Coordinators from other projects post updates and wake this project's
                        Coordinator.
                      </T>
                    </span>
                  </div>
                  <Switch
                    checked={allowCrossProjectMessages}
                    disabled={savingCrossProject || config === null || !canUpdateConfig}
                    aria-label={gt`Allow cross-project messages`}
                    onCheckedChange={(checked) => void handleCrossProjectMessagesChange(checked)}
                  />
                </section>
              ) : null}

              {onNavigateTab ? (
                <section className="flex items-center justify-between gap-3 py-4">
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-xs font-medium text-foreground">
                      <T>Scheduled Automations & Event Inbox</T>
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {activeTimersSummary}
                      {pendingInboxCount > 0
                        ? ` · ${gt`${{ count: pendingInboxCount }} pending inbox`}`
                        : ""}
                    </span>
                  </div>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      onOpenChange(false);
                      onNavigateTab("automation");
                    }}
                  >
                    <T>Open Automation</T>
                  </Button>
                </section>
              ) : null}

              {canDisableHub ? (
                <section className="flex flex-col gap-3 py-4">
                  <div className="flex flex-col gap-1">
                    <h3 className="text-sm font-semibold text-foreground">
                      <T>Turn off Project Hub</T>
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      <T>
                        Stop Coordinator wakes and scheduled timers for this project. All Memory,
                        Board, Artifacts, and settings stay intact so you can turn it back on
                        anytime.
                      </T>
                    </p>
                  </div>
                  <div className="flex items-center">
                    <Button
                      size="sm"
                      variant="destructive-outline"
                      disabled={disablingHub}
                      onClick={() => setConfirmDisableOpen(true)}
                    >
                      <PowerIcon />
                      <T>Turn off Hub</T>
                    </Button>
                  </div>
                </section>
              ) : null}
            </div>
          </ScrollArea>
        </SheetPopup>
      </Sheet>

      <AlertDialog
        open={confirmDisableOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !disablingHub) {
            setConfirmDisableOpen(false);
          }
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Turn off Project Hub?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                Turning the Hub off stops Coordinator wakes and scheduled timers. All Memory, Board,
                and Artifact data stays intact so you can re-enable the Hub anytime.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              render={
                <Button variant="ghost" disabled={disablingHub}>
                  <T>Cancel</T>
                </Button>
              }
            />
            <Button
              variant="destructive"
              disabled={disablingHub}
              onClick={() => void handleConfirmDisableHub()}
            >
              {disablingHub ? <T>Turning off...</T> : <T>Turn off Hub</T>}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
