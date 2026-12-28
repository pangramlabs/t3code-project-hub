import { useAtomValue } from "@effect/atom-react";
import {
  AUTOMATION_ALL_WEEKDAYS,
  AUTOMATION_BUSINESS_WEEKDAYS,
  AUTOMATION_INTERVAL_UNIT_LABELS,
  AUTOMATION_WEEKDAY_ORDER,
  AUTOMATION_WEEKDAY_SHORT_LABELS,
  buildAutomationScheduleFromDraft,
  createEmptyAutomationDraft,
  formatAutomationScheduleError,
  formatAutomationScheduleSummary,
  formatAutomationWeekdayShort,
  formatNextFireRelative,
  isEveryDaySelection,
  isSystemManagedHubTimer,
  isWeekdaysSelection,
  planAutomationSave,
  timerToAutomationDraft,
  type AutomationEditorDraft,
  type AutomationIntervalUnit,
  type AutomationSavePlan,
} from "@t3tools/client-runtime/project-hub-automation-schedule";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  buildQuietHoursPatch,
  computeNextAttentionTransitionMs,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  evaluateAttentionSuppression,
  isValidIanaTimezone,
  MAX_ATTENTION_WINDOW_MINUTES,
  MAX_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  MAX_PROJECT_HUB_REVIEW_ROUNDS,
  MIN_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  PROJECT_HUB_NIGHTLY_DREAM_TIME,
  projectHubTimerStatus,
  type ProjectDreamErrorCategory,
  type ProjectDreamErrorDiagnostic,
  type ProjectDreamRun,
  type ProjectDreamRunStatus,
  type ProjectDreamTrigger,
  type ProjectHubAttentionMode,
  type ProjectHubAttentionPolicyPatch,
  type ProjectHubCircuitBreakerState,
  type ProjectHubDreamConfig,
  type ProjectHubDreamConfigPatch,
  type ProjectHubSnapshot,
  type ProjectHubTimer,
  type ProjectInboxEventStatus,
  type ProjectMemoryRevision,
} from "@t3tools/contracts/projectHub";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { Link, useNavigate } from "@tanstack/react-router";
import { msg, type Msg, part, plural, T, useGT, useLocale, useMessages, Var } from "gt-react";
import {
  BellIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  InboxIcon,
  MessageSquareIcon,
  MoonIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RotateCcwIcon,
  Settings2Icon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  XIcon,
} from "lucide-react";
import { Fragment, useEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";

import { useNowAfter } from "../../hooks/useDeadline";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useNowSecond } from "../../hooks/useNowSecond";
import { useClientSettings, useEnvironmentSettings } from "../../hooks/useSettings";
import { resolveHour12 } from "../../timestampFormat";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
} from "../../providerInstances";
import { useEnvironmentProviders } from "../../state/environments";
import { formatEnvironmentQueryError } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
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
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  DEFAULT_ATTENTION_POLICY,
  formatCircuitBreakerAutoResumeEta,
  formatCoordinatorModelLabel,
  formatHourLabel,
  formatInboxPayloadPreview,
  isCircuitBreakerActivelyTripped,
  isQuietHoursRangeValid,
  isValidTimeOfDay,
  parseMaxWakesPerHourDraft,
  resolveDreamRevisionDiff,
  resolveInboxStatusCounts,
  serializeAttentionPolicy,
  totalInboxCount,
  type MemoryDiffLine,
} from "./projectHubAutomationLogic";
import {
  dreamRunStatusBadgeVariant,
  formatHubTimestamp,
  inboxStatusBadgeVariant,
} from "./projectHubUtils";

type InboxStatusFilter = "all" | ProjectInboxEventStatus;
type TimerStatusFilter = "all" | "active" | "paused" | "ended";

const INBOX_STATUS_FILTERS: ReadonlyArray<{
  readonly value: InboxStatusFilter;
  readonly label: string | Msg;
}> = [
  { value: "all", label: msg({ context: "inbox event filter" })`All` },
  { value: "pending", label: msg({ context: "inbox event status" })`Pending` },
  { value: "processing", label: msg({ context: "inbox event status" })`Processing` },
  { value: "completed", label: msg({ context: "inbox event status" })`Completed` },
  { value: "failed", label: msg({ context: "inbox event status" })`Failed` },
  { value: "superseded", label: msg({ context: "inbox event status" })`Superseded` },
];

const DREAM_TRIGGER_LABELS: Readonly<Record<ProjectDreamTrigger, string | Msg>> = {
  manual: msg({ context: "dream run trigger" })`Manual`,
  idle: msg({ context: "dream run trigger" })`Idle`,
  scheduled: msg({ context: "dream run trigger" })`Scheduled`,
};

const DREAM_STATUS_LABELS: Readonly<Record<ProjectDreamRunStatus, string | Msg>> = {
  queued: msg({ context: "dream run status" })`Queued`,
  running: msg({ context: "dream run status" })`Running`,
  completed: msg({ context: "dream run status" })`Completed`,
  partial: msg({ context: "dream run status" })`Partial`,
  failed: msg({ context: "dream run status" })`Failed`,
  reverted: msg({ context: "dream run status" })`Reverted`,
};

const DREAM_ERROR_CATEGORY_LABELS: Readonly<Record<ProjectDreamErrorCategory, string | Msg>> = {
  auth: msg({ context: "dream error category" })`Authentication`,
  schema: msg({ context: "dream error category" })`Invalid output`,
  timeout: msg({ context: "dream error category" })`Timeout`,
  rate_limit: msg({ context: "dream error category" })`Rate limit`,
  model_unavailable: msg({ context: "dream error category" })`Model unavailable`,
  provider_unavailable: msg({ context: "dream error category" })`Provider unavailable`,
  network: msg({ context: "dream error category" })`Network error`,
  write_conflict: msg({ context: "dream error category" })`Write conflict`,
  validation: msg({ context: "dream error category" })`Validation error`,
  interrupted: msg({ context: "dream error category" })`Interrupted`,
  unknown: msg({ context: "dream error category" })`Unknown error`,
};

const DREAM_ERROR_STAGE_LABELS: Readonly<Record<string, string | Msg>> = {
  llm_generation: msg({ context: "dream error stage" })`Model generation`,
  worker: msg({ context: "dream error stage" })`Dream worker`,
  memory_write: msg({ context: "dream error stage" })`Memory write`,
  path_validation: msg({ context: "dream error stage" })`Path validation`,
  interrupted: msg({ context: "dream error stage" })`Interrupted`,
  consolidation: msg({ context: "dream error stage" })`Consolidation`,
};

const DREAM_ERROR_HINT_LABELS: Readonly<Record<ProjectDreamErrorCategory, string | Msg>> = {
  auth: msg({
    context: "dream error hint",
  })`Authentication failed. Re-authenticate or check API credentials in Settings -> Providers.`,
  schema: msg({
    context: "dream error hint",
  })`Model output failed the strict consolidation JSON schema. Try a model with structured output support or switch to Deterministic mode.`,
  timeout: msg({
    context: "dream error hint",
  })`Provider request timed out. Retry manually or choose a faster consolidation model.`,
  rate_limit: msg({
    context: "dream error hint",
  })`Provider rate limit or quota reached. Wait for the window to reset or pick another model.`,
  model_unavailable: msg({
    context: "dream error hint",
  })`Selected model is unavailable for this provider. Pick an active model in Dreaming settings.`,
  provider_unavailable: msg({
    context: "dream error hint",
  })`Configured provider is unavailable or turned off. Enable it in Settings -> Providers or clear the Dream model override.`,
  network: msg({
    context: "dream error hint",
  })`Network or upstream provider outage. Retry when connectivity recovers.`,
  write_conflict: msg({
    context: "dream error hint",
  })`Memory changed while the dream ran. Dream Now to retry against the latest revision.`,
  validation: msg({ context: "dream error hint" })`The dream tried an invalid memory path.`,
  interrupted: msg({
    context: "dream error hint",
  })`The dream stopped before finishing. Any edits it made were kept; revert the run if you don't want them, or Dream Now to continue.`,
  unknown: msg({
    context: "dream error hint",
  })`The dream failed. Inspect the error detail and the dream's thread.`,
};

const formatDreamErrorCategory = (
  category: ProjectDreamErrorCategory,
  resolveMessage: ReturnType<typeof useMessages>,
): string => resolveMessage(DREAM_ERROR_CATEGORY_LABELS[category]);

const formatDreamErrorStage = (
  stage: string,
  resolveMessage: ReturnType<typeof useMessages>,
): string => {
  const message = DREAM_ERROR_STAGE_LABELS[stage];
  return message !== undefined ? resolveMessage(message) : stage;
};

const formatDreamErrorHint = (
  diagnostic: ProjectDreamErrorDiagnostic,
  resolveMessage: ReturnType<typeof useMessages>,
): string => resolveMessage(DREAM_ERROR_HINT_LABELS[diagnostic.category]);

const TIMER_STATUS_FILTERS: ReadonlyArray<{
  readonly value: TimerStatusFilter;
  readonly label: string | Msg;
}> = [
  { value: "all", label: msg({ context: "timer status filter" })`All` },
  { value: "active", label: msg({ context: "timer status filter" })`Active` },
  { value: "paused", label: msg({ context: "timer status filter" })`Paused` },
  { value: "ended", label: msg({ context: "timer status filter" })`Ended` },
];

const INTERVAL_UNITS: ReadonlyArray<AutomationIntervalUnit> = ["minutes", "hours", "days"];

const ATTENTION_MODES: ReadonlyArray<{
  readonly value: ProjectHubAttentionMode;
  readonly label: string | Msg;
  readonly description: string | Msg;
}> = [
  {
    value: "quiet",
    label: msg({ context: "Project Hub attention mode" })`Quiet`,
    description: msg("Deliver urgent and attention alerts only; suppress digest rollups."),
  },
  {
    value: "balanced",
    label: msg({ context: "Project Hub attention mode" })`Balanced`,
    description: msg("Batch digest updates on schedule while surfacing attention alerts promptly."),
  },
  {
    value: "active",
    label: msg({ context: "Project Hub attention mode" })`Active`,
    description: msg("Proactive updates with full digest and attention notifications."),
  },
];

const QUIET_HOURS_OPTIONS: ReadonlyArray<number> = Array.from({ length: 24 }, (_, hour) => hour);

const DEFAULT_DREAM_CONFIG: ProjectHubDreamConfig = {
  enabled: false,
  modelSelection: null,
  idleMinutes: 30,
  minEvents: 5,
  lastDreamAt: null,
};

interface DreamRevisionDiffEntry {
  readonly relPath: string;
  readonly revisionId: string;
  readonly beforeRevision: number | null;
  readonly afterRevision: number;
  readonly lines: ReadonlyArray<MemoryDiffLine>;
  readonly unavailableReason: "missing_history" | "missing_after" | "missing_before" | null;
}

interface DreamDiffState {
  readonly loading: boolean;
  readonly error: string | null;
  readonly entries: ReadonlyArray<DreamRevisionDiffEntry>;
}

function serializeDreamTuning(dreamConfig: ProjectHubDreamConfigPatch): string {
  return JSON.stringify({
    modelSelection: dreamConfig.modelSelection,
    idleMinutes: dreamConfig.idleMinutes,
    minEvents: dreamConfig.minEvents,
  });
}

function parseBoundedInt(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

function AutomationNextFireLabel({ value }: { readonly value: string }) {
  const resolveMessage = useMessages();
  const nowMinute = useNowMinute();
  return <>{formatNextFireRelative(value, Date.parse(`${nowMinute}:00.000Z`), resolveMessage)}</>;
}

function CircuitBreakerTrippedNotice({
  breaker,
  statusNowMs,
}: {
  readonly breaker: ProjectHubCircuitBreakerState;
  readonly statusNowMs: number;
}) {
  const tickNowMs = useNowSecond();
  const breakerAutoResumeEta = formatCircuitBreakerAutoResumeEta(
    breaker.cooldownUntil,
    Math.max(statusNowMs, tickNowMs),
  );
  const displayedRapidWakes =
    breaker.rapidWakesInWindow !== undefined && breaker.rapidWakesInWindow > 0
      ? breaker.rapidWakesInWindow
      : 5;
  const displayedConsecutiveFailures =
    breaker.consecutiveFailures !== undefined && breaker.consecutiveFailures > 0
      ? breaker.consecutiveFailures
      : 5;

  return (
    <p className="pt-1 text-xs text-destructive-foreground">
      {breaker.tripReason === "tight_loop" ? (
        breakerAutoResumeEta !== null ? (
          <T>
            Too many updates messaged the Coordinator in a short burst (
            <Var>{displayedRapidWakes}</Var> rapid repeated wakeups in 3m). Automatic loop
            protection paused background wakeups to prevent a runaway loop from burning usage. If
            this burst looks normal, click Reset &amp; Resume Now. Otherwise, it auto-resumes in{" "}
            <Var>{breakerAutoResumeEta.remainingLabel}</Var> (at{" "}
            <Var>{breakerAutoResumeEta.exactTimeLabel}</Var>).
          </T>
        ) : (
          <T>
            Too many updates messaged the Coordinator in a short burst (
            <Var>{displayedRapidWakes}</Var> rapid repeated wakeups in 3m). Automatic loop
            protection paused background wakeups to prevent a runaway loop from burning usage. If
            this burst looks normal, click Reset &amp; Resume Now.
          </T>
        )
      ) : breaker.tripReason === "consecutive_failures" ? (
        breakerAutoResumeEta !== null ? (
          <T>
            Automatic loop protection paused the Coordinator after{" "}
            <Var>{displayedConsecutiveFailures}</Var> consecutive wakeup failures so a failing run
            does not keep retrying and burning usage. Click Reset &amp; Resume Now when ready, or it
            auto-resumes in <Var>{breakerAutoResumeEta.remainingLabel}</Var> (at{" "}
            <Var>{breakerAutoResumeEta.exactTimeLabel}</Var>).
          </T>
        ) : (
          <T>
            Automatic loop protection paused the Coordinator after{" "}
            <Var>{displayedConsecutiveFailures}</Var> consecutive wakeup failures so a failing run
            does not keep retrying and burning usage.
          </T>
        )
      ) : breakerAutoResumeEta !== null ? (
        <T>
          Too many updates messaged the Coordinator in the last hour. Automatic loop protection
          paused background wakeups to prevent a runaway loop from burning usage. If this burst
          looks normal, click Reset &amp; Resume Now. Otherwise, it auto-resumes in{" "}
          <Var>{breakerAutoResumeEta.remainingLabel}</Var> (at{" "}
          <Var>{breakerAutoResumeEta.exactTimeLabel}</Var>).
        </T>
      ) : (
        <T>
          Too many updates messaged the Coordinator in the last hour. Automatic loop protection
          paused background wakeups to prevent a runaway loop from burning usage. If this burst
          looks normal, click Reset &amp; Resume Now.
        </T>
      )}
    </p>
  );
}

type AutomationSaveRequest = Extract<AutomationSavePlan, { readonly type: "create" | "update" }>;

function AutomationEditorDialog({
  editingTimer,
  defaultTimeZone,
  hour12,
  canSave,
  saving,
  onClose,
  onSave,
}: {
  readonly editingTimer: ProjectHubTimer | null;
  readonly defaultTimeZone: string;
  readonly hour12: boolean;
  readonly canSave: boolean;
  readonly saving: boolean;
  readonly onClose: () => void;
  readonly onSave: (plan: AutomationSaveRequest) => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const locale = useLocale();
  const [draft, setDraft] = useState<AutomationEditorDraft>(() =>
    editingTimer !== null
      ? timerToAutomationDraft(editingTimer)
      : createEmptyAutomationDraft({ defaultTimeZone }),
  );

  const [pastRunAt, setPastRunAt] = useState<string | null>(null);

  const scheduleResult = buildAutomationScheduleFromDraft(draft);
  const canSubmit = canSave && !saving && draft.title.trim().length > 0 && scheduleResult.ok;
  // The past-time error stays until the date or time it was raised for changes.
  const scheduleError = !scheduleResult.ok
    ? scheduleResult.error
    : scheduleResult.schedule.type === "once" && scheduleResult.schedule.runAt === pastRunAt
      ? "run_at_in_past"
      : null;

  const handleSubmit = () => {
    if (!canSubmit || !scheduleResult.ok) return;
    const { schedule } = scheduleResult;
    const plan = planAutomationSave({ timer: editingTimer, draft, schedule });
    if (plan.type === "rejected") {
      setPastRunAt(schedule.type === "once" ? schedule.runAt : null);
    } else if (plan.type === "unchanged") {
      onClose();
    } else {
      onSave(plan);
    }
  };

  return (
    <Dialog
      open
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {editingTimer !== null ? gt`Edit automation` : gt`New automation`}
          </DialogTitle>
          <DialogDescription>
            <T>
              Schedule the coordinator to run automatically at a fixed time, on a repeating
              interval, or once at a chosen date.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <fieldset disabled={saving} className="min-w-0 space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="hub-automation-title">
                <T>Title</T>
              </Label>
              <Input
                id="hub-automation-title"
                value={draft.title}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, title: event.target.value }))
                }
                placeholder={gt`e.g. Daily PR triage`}
                aria-label={gt`Automation title`}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="hub-automation-prompt">
                <T>Prompt instructions</T>
              </Label>
              <Textarea
                id="hub-automation-prompt"
                rows={3}
                value={draft.promptHint}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, promptHint: event.target.value }))
                }
                placeholder={gt`What should the coordinator check or do when this runs?`}
                aria-label={gt`Automation instructions`}
              />
            </div>

            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label>
                  <T>Schedule</T>
                </Label>
                <ToggleGroup
                  aria-label={gt`Schedule type`}
                  value={[draft.mode]}
                  onValueChange={(values) => {
                    const mode = values[0];
                    if (mode === "fixed_time" || mode === "interval" || mode === "once") {
                      setDraft((current) => ({ ...current, mode }));
                    }
                  }}
                >
                  <Toggle value="fixed_time">
                    <T>At a time</T>
                  </Toggle>
                  <Toggle value="interval">
                    <T>Every interval</T>
                  </Toggle>
                  <Toggle value="once">
                    <T>Once</T>
                  </Toggle>
                </ToggleGroup>
              </div>

              {draft.mode === "fixed_time" ? (
                <div className="space-y-3 rounded-md border border-border/70 bg-background/60 p-3">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="hub-automation-time">
                        <T>Run at</T>
                      </Label>
                      <Input
                        id="hub-automation-time"
                        type="time"
                        nativeInput
                        value={draft.timeOfDay}
                        onChange={(event) =>
                          setDraft((current) => ({ ...current, timeOfDay: event.target.value }))
                        }
                        aria-label={gt`Run time`}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="hub-automation-timezone">
                        <T>Timezone</T>
                      </Label>
                      <Input
                        id="hub-automation-timezone"
                        value={draft.timezone}
                        onChange={(event) =>
                          setDraft((current) => ({ ...current, timezone: event.target.value }))
                        }
                        placeholder={defaultTimeZone || gt`Server local`}
                        aria-label={gt`Timezone`}
                      />
                    </div>
                  </div>

                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <Label>
                        <T>Days</T>
                      </Label>
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant={isEveryDaySelection(draft.weekdays) ? "secondary" : "ghost"}
                          onClick={() =>
                            setDraft((current) => ({
                              ...current,
                              weekdays: [...AUTOMATION_ALL_WEEKDAYS],
                            }))
                          }
                        >
                          <T>Every day</T>
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant={isWeekdaysSelection(draft.weekdays) ? "secondary" : "ghost"}
                          onClick={() =>
                            setDraft((current) => ({
                              ...current,
                              weekdays: [...AUTOMATION_BUSINESS_WEEKDAYS],
                            }))
                          }
                        >
                          <T>Weekdays</T>
                        </Button>
                      </div>
                    </div>

                    <ToggleGroup
                      multiple
                      variant="outline"
                      size="sm"
                      aria-label={gt`Days to run`}
                      value={draft.weekdays.map(String)}
                      onValueChange={(values) => {
                        if (values.length === 0) return;
                        setDraft((current) => ({ ...current, weekdays: values.map(Number) }));
                      }}
                    >
                      {AUTOMATION_WEEKDAY_ORDER.map((day) => (
                        <Toggle
                          key={day}
                          value={String(day)}
                          aria-label={formatAutomationWeekdayShort(day, locale)}
                        >
                          {resolveMessage(AUTOMATION_WEEKDAY_SHORT_LABELS[day])}
                        </Toggle>
                      ))}
                    </ToggleGroup>
                  </div>
                </div>
              ) : draft.mode === "interval" ? (
                <div className="flex flex-wrap items-center gap-2 rounded-md border border-border/70 bg-background/60 p-3">
                  <Label htmlFor="hub-automation-interval-value">
                    <T>Run every</T>
                  </Label>
                  <div className="w-24">
                    <Input
                      id="hub-automation-interval-value"
                      type="number"
                      nativeInput
                      min={1}
                      value={draft.intervalValue}
                      onChange={(event) =>
                        setDraft((current) => ({
                          ...current,
                          intervalValue: event.target.value,
                        }))
                      }
                      aria-label={gt`Interval count`}
                    />
                  </div>
                  <div className="w-32">
                    <Select
                      value={draft.intervalUnit}
                      onValueChange={(value) => {
                        if (value === "minutes" || value === "hours" || value === "days") {
                          setDraft((current) => ({ ...current, intervalUnit: value }));
                        }
                      }}
                    >
                      <SelectTrigger size="sm" aria-label={gt`Interval unit`}>
                        <SelectValue>
                          {resolveMessage(AUTOMATION_INTERVAL_UNIT_LABELS[draft.intervalUnit])}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {INTERVAL_UNITS.map((unit) => (
                          <SelectItem key={unit} value={unit}>
                            {resolveMessage(AUTOMATION_INTERVAL_UNIT_LABELS[unit])}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2 rounded-md border border-border/70 bg-background/60 p-3">
                  <Label htmlFor="hub-automation-run-at">
                    <T>Run on</T>
                  </Label>
                  <div className="w-56">
                    <Input
                      id="hub-automation-run-at"
                      type="datetime-local"
                      nativeInput
                      value={draft.runAtLocal}
                      onChange={(event) =>
                        setDraft((current) => ({ ...current, runAtLocal: event.target.value }))
                      }
                      aria-label={gt`Run date and time`}
                    />
                  </div>
                </div>
              )}

              {scheduleResult.ok && scheduleError === null ? (
                <div
                  data-automation-schedule-preview="true"
                  className="flex items-center gap-2 rounded-md border border-border/60 bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                >
                  <ClockIcon className="size-3.5 shrink-0" />
                  <span>
                    <T>
                      Schedule preview:{" "}
                      <Var>
                        <strong className="font-medium text-foreground">
                          {formatAutomationScheduleSummary(scheduleResult.schedule, {
                            hour12,
                            locale,
                            resolve: resolveMessage,
                          })}
                        </strong>
                      </Var>
                    </T>
                  </span>
                </div>
              ) : scheduleError !== null ? (
                <p className="text-xs text-destructive-foreground" role="alert">
                  {formatAutomationScheduleError(scheduleError, resolveMessage)}
                </p>
              ) : null}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="hub-automation-cancel-key">
                <T>Cancel on event key (optional)</T>
              </Label>
              <Input
                id="hub-automation-cancel-key"
                size="sm"
                value={draft.cancelOnEventKey}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, cancelOnEventKey: event.target.value }))
                }
                placeholder={gt`Optional event key (e.g. ci:green)`}
                aria-label={gt`Cancel on event key`}
              />
            </div>
          </fieldset>
        </DialogPanel>

        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" disabled={saving} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button size="sm" disabled={!canSubmit} onClick={handleSubmit}>
            {saving ? (
              <T>Saving...</T>
            ) : editingTimer !== null ? (
              <T>Save automation</T>
            ) : (
              <T>Create automation</T>
            )}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function ProjectHubAutomationTab({
  environmentId,
  projectId,
  workspaceRoot,
  snapshot,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly workspaceRoot?: string | undefined;
  readonly snapshot: ProjectHubSnapshot;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const locale = useLocale();
  const navigate = useNavigate();
  const hour12 = useClientSettings((settings) => resolveHour12(settings.timestampFormat));

  const config = snapshot.config;
  const breaker = snapshot.circuitBreaker;

  const canUpdateConfig = useAtomValue(
    serverEnvironment.projectHubUpdateConfig.permissionAtom(environmentId),
  );
  const canResetBreaker = useAtomValue(
    serverEnvironment.projectHubResetCircuitBreaker.permissionAtom(environmentId),
  );
  const canCreateTimer = useAtomValue(
    serverEnvironment.projectHubTimerCreate.permissionAtom(environmentId),
  );
  const canUpdateTimer = useAtomValue(
    serverEnvironment.projectHubTimerUpdate.permissionAtom(environmentId),
  );
  const canCancelTimer = useAtomValue(
    serverEnvironment.projectHubTimerCancel.permissionAtom(environmentId),
  );
  const canResumeTimer = useAtomValue(
    serverEnvironment.projectHubTimerResume.permissionAtom(environmentId),
  );
  const canTriggerDream = useAtomValue(
    serverEnvironment.projectHubDreamTrigger.permissionAtom(environmentId),
  );
  const canRevertDream = useAtomValue(
    serverEnvironment.projectHubDreamRevert.permissionAtom(environmentId),
  );

  const updateConfig = useAtomCommand(serverEnvironment.projectHubUpdateConfig, {
    reportFailure: false,
  });
  const resetCircuitBreaker = useAtomCommand(serverEnvironment.projectHubResetCircuitBreaker, {
    reportFailure: false,
  });
  const createTimer = useAtomCommand(serverEnvironment.projectHubTimerCreate, {
    reportFailure: false,
  });
  const updateTimer = useAtomCommand(serverEnvironment.projectHubTimerUpdate, {
    reportFailure: false,
  });
  const cancelTimer = useAtomCommand(serverEnvironment.projectHubTimerCancel, {
    reportFailure: false,
  });
  const resumeTimer = useAtomCommand(serverEnvironment.projectHubTimerResume, {
    reportFailure: false,
  });
  const triggerDream = useAtomCommand(serverEnvironment.projectHubDreamTrigger, {
    reportFailure: false,
  });
  const revertDreamRun = useAtomCommand(serverEnvironment.projectHubDreamRevert, {
    reportFailure: false,
  });
  const loadMemoryHistory = useAtomCommand(serverEnvironment.projectHubMemoryHistory, {
    reportFailure: false,
  });

  const providersByEnvironment = useEnvironmentProviders();
  const rawProviders = providersByEnvironment.get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const providers = resolveProvidersForCwd(rawProviders, workspaceRoot ?? null);
  const environmentSettings = useEnvironmentSettings(environmentId);
  const providerEntries = providerInstanceEntriesFor(providers, environmentSettings, projectId);
  const fallbackModelSelection =
    resolveProjectDefaultProviderModelSelection(providers, environmentSettings, projectId) ??
    (providerEntries[0]
      ? {
          instanceId: providerEntries[0].instanceId,
          model: providerEntries[0].models[0]?.slug ?? "",
        }
      : null);

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const breakerSectionRef = useRef<HTMLElement>(null);
  const attentionSectionRef = useRef<HTMLElement>(null);

  const [resettingBreaker, setResettingBreaker] = useState(false);
  const breakerCooldownMs =
    breaker.tripped && breaker.cooldownUntil !== null ? Date.parse(breaker.cooldownUntil) : null;
  const validBreakerCooldownMs =
    breakerCooldownMs !== null && Number.isFinite(breakerCooldownMs) ? breakerCooldownMs : null;
  const breakerStatusNowMs = useNowAfter(validBreakerCooldownMs);
  const breakerTripped = isCircuitBreakerActivelyTripped(breaker, breakerStatusNowMs);

  const serverMaxWakes = config?.maxWakesPerHour ?? breaker.maxWakesPerHour;
  const [syncedMaxWakes, setSyncedMaxWakes] = useState(serverMaxWakes);
  const [maxWakesDraft, setMaxWakesDraft] = useState(String(serverMaxWakes));
  const [savingMaxWakes, setSavingMaxWakes] = useState(false);

  if (syncedMaxWakes !== serverMaxWakes) {
    setSyncedMaxWakes(serverMaxWakes);
    setMaxWakesDraft(String(serverMaxWakes));
  }

  const parsedMaxWakes = parseMaxWakesPerHourDraft(maxWakesDraft);
  const maxWakesDirty = parsedMaxWakes !== null ? parsedMaxWakes !== serverMaxWakes : true;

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

  const parsedMaxReviewRounds = parseBoundedInt(
    maxReviewRoundsDraft,
    1,
    MAX_PROJECT_HUB_REVIEW_ROUNDS,
  );
  const reviewPolicyDirty =
    parsedMaxReviewRounds !== null
      ? parsedMaxReviewRounds !== serverReviewPolicy.maxRounds ||
        escalateUnresolvedP1 !== serverReviewPolicy.escalateUnresolvedP1
      : true;

  const serverAttention = config?.attentionPolicy ?? DEFAULT_ATTENTION_POLICY;
  const serverAttentionKey = serializeAttentionPolicy(serverAttention);
  const [syncedAttentionKey, setSyncedAttentionKey] = useState(serverAttentionKey);
  const [attentionMode, setAttentionMode] = useState<ProjectHubAttentionMode>(serverAttention.mode);
  const [digestIntervalDraft, setDigestIntervalDraft] = useState(
    String(serverAttention.digestIntervalMinutes),
  );
  const [dedupeWindowDraft, setDedupeWindowDraft] = useState(
    String(serverAttention.dedupeWindowMinutes ?? 60),
  );
  const [dndEnabled, setDndEnabled] = useState(serverAttention.dndEnabled === true);
  const [quietHoursEnabled, setQuietHoursEnabled] = useState(
    serverAttention.quietHours?.enabled ?? false,
  );
  const [quietStartHour, setQuietStartHour] = useState(serverAttention.quietHours?.startHour ?? 22);
  const [quietEndHour, setQuietEndHour] = useState(serverAttention.quietHours?.endHour ?? 7);
  const [quietTimezoneDraft, setQuietTimezoneDraft] = useState(
    serverAttention.quietHours?.timezone ?? "",
  );
  const [savingAttention, setSavingAttention] = useState(false);
  const [resumingSuppression, setResumingSuppression] = useState(false);
  const [policyNowMs, setPolicyNowMs] = useState(() => Date.now());

  if (syncedAttentionKey !== serverAttentionKey) {
    setSyncedAttentionKey(serverAttentionKey);
    setAttentionMode(serverAttention.mode);
    setDigestIntervalDraft(String(serverAttention.digestIntervalMinutes));
    setDedupeWindowDraft(String(serverAttention.dedupeWindowMinutes ?? 60));
    setDndEnabled(serverAttention.dndEnabled === true);
    setQuietHoursEnabled(serverAttention.quietHours?.enabled ?? false);
    setQuietStartHour(serverAttention.quietHours?.startHour ?? 22);
    setQuietEndHour(serverAttention.quietHours?.endHour ?? 7);
    setQuietTimezoneDraft(serverAttention.quietHours?.timezone ?? "");
  }

  const attentionSuppression = evaluateAttentionSuppression(
    policyNowMs,
    serverAttention,
    snapshot.serverTimeZone,
  );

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

  const serverDream = config?.dreamConfig ?? DEFAULT_DREAM_CONFIG;
  const serverDreamTuningKey = serializeDreamTuning(serverDream);
  const [syncedDreamTuningKey, setSyncedDreamTuningKey] = useState(serverDreamTuningKey);
  const [dreamModelSelection, setDreamModelSelection] = useState<ModelSelection | null>(
    serverDream.modelSelection,
  );
  const [dreamIdleDraft, setDreamIdleDraft] = useState(String(serverDream.idleMinutes));
  const [dreamMinEventsDraft, setDreamMinEventsDraft] = useState(String(serverDream.minEvents));
  const [savingDreaming, setSavingDreaming] = useState(false);
  const [savingDreamTuning, setSavingDreamTuning] = useState(false);
  const [triggeringDream, setTriggeringDream] = useState(false);
  const [expandedDreamIds, setExpandedDreamIds] = useState<ReadonlySet<string>>(() => new Set());
  const [dreamDiffsById, setDreamDiffsById] = useState<ReadonlyMap<string, DreamDiffState>>(
    () => new Map(),
  );
  const [pendingRevertRun, setPendingRevertRun] = useState<ProjectDreamRun | null>(null);
  const [revertingDreamId, setRevertingDreamId] = useState<string | null>(null);

  if (syncedDreamTuningKey !== serverDreamTuningKey) {
    setSyncedDreamTuningKey(serverDreamTuningKey);
    setDreamModelSelection(serverDream.modelSelection);
    setDreamIdleDraft(String(serverDream.idleMinutes));
    setDreamMinEventsDraft(String(serverDream.minEvents));
  }

  const nightlyDreamTimer =
    snapshot.timers.find((timer) => timer.id === snapshot.nightlyDreamTimerId) ?? null;
  const inheritedTimeZone = serverAttention.quietHours?.timezone ?? snapshot.serverTimeZone ?? "";
  // A stored "3:00" is valid, but a time input shows nothing unless the hour has two digits.
  const serverNightlyTime = (
    nightlyDreamTimer?.schedule.type === "fixed_time"
      ? nightlyDreamTimer.schedule.timeOfDay
      : PROJECT_HUB_NIGHTLY_DREAM_TIME
  )
    .trim()
    .padStart(5, "0");
  const nightlyTimeZone =
    nightlyDreamTimer?.schedule.type === "fixed_time"
      ? (nightlyDreamTimer.schedule.timezone ?? inheritedTimeZone)
      : inheritedTimeZone;
  const [syncedNightlyTime, setSyncedNightlyTime] = useState(serverNightlyTime);
  const [nightlyTimeDraft, setNightlyTimeDraft] = useState(serverNightlyTime);
  if (syncedNightlyTime !== serverNightlyTime) {
    setSyncedNightlyTime(serverNightlyTime);
    setNightlyTimeDraft(serverNightlyTime);
  }

  const [timerFilter, setTimerFilter] = useState<TimerStatusFilter>("all");
  const [editorState, setEditorState] = useState<{
    readonly editingTimer: ProjectHubTimer | null;
  } | null>(null);
  const [savingTimer, setSavingTimer] = useState(false);
  const [busyTimerId, setBusyTimerId] = useState<string | null>(null);

  const [inboxFilter, setInboxFilter] = useState<InboxStatusFilter>("all");
  const [expandedEventIds, setExpandedEventIds] = useState<ReadonlySet<string>>(() => new Set());

  const wakeRatioPercent = Math.min(
    100,
    Math.round((breaker.wakesInWindow / Math.max(1, breaker.maxWakesPerHour)) * 100),
  );

  const parsedDigestInterval = parseBoundedInt(
    digestIntervalDraft,
    1,
    MAX_ATTENTION_WINDOW_MINUTES,
  );
  const parsedDedupeWindow = parseBoundedInt(dedupeWindowDraft, 1, MAX_ATTENTION_WINDOW_MINUTES);
  const trimmedTimezone = quietTimezoneDraft.trim();
  const timezoneValid = trimmedTimezone.length === 0 || isValidIanaTimezone(trimmedTimezone);
  const quietHoursRangeValid = isQuietHoursRangeValid(
    quietHoursEnabled,
    quietStartHour,
    quietEndHour,
  );
  const attentionValid =
    parsedDigestInterval !== null &&
    parsedDedupeWindow !== null &&
    timezoneValid &&
    quietHoursRangeValid;

  const serverDndEnabled = serverAttention.dndEnabled === true;
  const serverDedupeWindow = serverAttention.dedupeWindowMinutes ?? 60;
  const serverQuietHours = serverAttention.quietHours ?? null;
  const quietHoursPatch = buildQuietHoursPatch({
    baseline: serverQuietHours,
    enabled: quietHoursEnabled,
    startHour: quietStartHour,
    endHour: quietEndHour,
    timezoneDraft: quietTimezoneDraft,
  });
  const hasQuietHoursPatch = quietHoursPatch !== null && Object.keys(quietHoursPatch).length > 0;

  const attentionPatch: ProjectHubAttentionPolicyPatch | null =
    parsedDigestInterval !== null &&
    parsedDedupeWindow !== null &&
    timezoneValid &&
    quietHoursRangeValid
      ? {
          ...(attentionMode !== serverAttention.mode ? { mode: attentionMode } : {}),
          ...(parsedDigestInterval !== serverAttention.digestIntervalMinutes
            ? { digestIntervalMinutes: parsedDigestInterval }
            : {}),
          ...(parsedDedupeWindow !== serverDedupeWindow
            ? { dedupeWindowMinutes: parsedDedupeWindow }
            : {}),
          ...(dndEnabled !== serverDndEnabled
            ? dndEnabled
              ? { dndEnabled: true, dndPausedUntil: null }
              : { dndEnabled: false }
            : {}),
          ...(hasQuietHoursPatch ? { quietHours: quietHoursPatch } : {}),
        }
      : null;

  const attentionDirty = attentionPatch !== null ? Object.keys(attentionPatch).length > 0 : true;

  const nightlyTimeValid = isValidTimeOfDay(nightlyTimeDraft);
  const nightlyDirty = nightlyTimeDraft !== serverNightlyTime;

  const parsedDreamIdle = parseBoundedInt(dreamIdleDraft, 1, MAX_ATTENTION_WINDOW_MINUTES);
  const parsedDreamMinEvents = parseBoundedInt(dreamMinEventsDraft, 1, 10_000);
  const dreamTuningValid = parsedDreamIdle !== null && parsedDreamMinEvents !== null;
  const dreamTuningDraft: ProjectHubDreamConfigPatch | null =
    parsedDreamIdle !== null && parsedDreamMinEvents !== null
      ? {
          modelSelection: dreamModelSelection,
          idleMinutes: parsedDreamIdle,
          minEvents: parsedDreamMinEvents,
        }
      : null;
  const dreamTuningDirty =
    dreamTuningDraft !== null
      ? serializeDreamTuning(dreamTuningDraft) !== serverDreamTuningKey
      : true;

  const coordinatorModelSelection = config?.coordinatorModelSelection ?? null;
  const inheritedCoordinatorModelLabel = coordinatorModelSelection
    ? formatCoordinatorModelLabel(coordinatorModelSelection, providerEntries)
    : null;
  const dreamPickerSelection =
    dreamModelSelection ?? coordinatorModelSelection ?? fallbackModelSelection;
  const dreamActiveProviderEntry = dreamPickerSelection
    ? (providerEntries.find((entry) => entry.instanceId === dreamPickerSelection.instanceId) ??
      null)
    : null;
  const dreamModelOptionsByInstance = dreamPickerSelection
    ? getCustomModelOptionsByInstance(
        environmentSettings,
        providers,
        dreamPickerSelection.instanceId,
        dreamPickerSelection.model,
      )
    : null;

  const latestDreamRun = snapshot.recentDreamRuns[0];
  const latestDreamDiagnostics = latestDreamRun?.diagnostics;

  // The nightly dream's timer is managed in the Dreaming card, not listed with custom automations.
  const listedTimers = snapshot.timers.filter((t) => t.id !== nightlyDreamTimer?.id);
  const activeTimersCount = listedTimers.filter((t) => t.enabled).length;
  const pausedTimersCount = listedTimers.filter(
    (t) => projectHubTimerStatus(t) === "paused",
  ).length;
  const visibleTimers =
    timerFilter === "all"
      ? listedTimers
      : timerFilter === "active"
        ? listedTimers.filter((t) => t.enabled)
        : timerFilter === "paused"
          ? listedTimers.filter((t) => projectHubTimerStatus(t) === "paused")
          : listedTimers.filter((t) => {
              const status = projectHubTimerStatus(t);
              return status === "fired" || status === "canceled";
            });

  const inboxCounts = resolveInboxStatusCounts(snapshot);
  const totalInboxEvents = totalInboxCount(inboxCounts);
  const visibleInboxEvents =
    inboxFilter === "all"
      ? snapshot.recentInbox
      : snapshot.recentInbox.filter((ev) => ev.status === inboxFilter);

  const selectedAttentionModeMeta =
    ATTENTION_MODES.find((entry) => entry.value === attentionMode) ?? ATTENTION_MODES[1]!;
  const serverAttentionModeMeta =
    ATTENTION_MODES.find((entry) => entry.value === serverAttention.mode) ?? ATTENTION_MODES[1]!;

  const advancedSummary = gt`${{ mode: resolveMessage(serverAttentionModeMeta.label) }} · ${{ wakes: serverMaxWakes }} wakes/hr · Max ${{ rounds: serverReviewPolicy.maxRounds }} review rounds`;

  const handleResetBreaker = async () => {
    if (!canResetBreaker) return;
    setResettingBreaker(true);
    const result = await resetCircuitBreaker({
      environmentId,
      input: { projectId },
    });
    setResettingBreaker(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: result.value.resumedDrain
          ? gt`Coordinator resumed and inbox drain restarted`
          : gt`Loop protection counters reset`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to resume Coordinator`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleSaveMaxWakes = async () => {
    if (!config || !canUpdateConfig || parsedMaxWakes === null) return;
    setSavingMaxWakes(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        maxWakesPerHour: parsedMaxWakes,
      },
    });
    setSavingMaxWakes(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Loop protection limit saved`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to save loop protection limit`,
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

  const handleResumeSuppression = async () => {
    if (!config || !canUpdateConfig) return;
    setResumingSuppression(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        attentionPolicy: {
          dndPausedUntil: null,
        },
      },
    });
    setResumingSuppression(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title:
          attentionSuppression.pausedReason === "quiet_hours"
            ? gt`Quiet hours re-enabled`
            : gt`Do Not Disturb re-enabled`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to re-enable suppression`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleDisableDndFromBanner = async () => {
    if (!config || !canUpdateConfig) return;
    setResumingSuppression(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        attentionPolicy: {
          dndEnabled: false,
        },
      },
    });
    setResumingSuppression(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Do Not Disturb turned off`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to update attention policy`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleSaveAttentionPolicy = async () => {
    if (
      !config ||
      !canUpdateConfig ||
      attentionPatch === null ||
      Object.keys(attentionPatch).length === 0
    ) {
      return;
    }
    setSavingAttention(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        attentionPolicy: attentionPatch,
      },
    });
    setSavingAttention(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Attention policy saved`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to save attention policy`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleSaveDreaming = async (change: {
    readonly enabled?: boolean;
    readonly nightlyDreamTime?: string;
  }) => {
    if (!config || !canUpdateConfig) return;
    setSavingDreaming(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        ...(change.enabled !== undefined ? { dreamConfig: { enabled: change.enabled } } : {}),
        ...(change.nightlyDreamTime !== undefined
          ? { nightlyDreamTime: change.nightlyDreamTime }
          : {}),
      },
    });
    setSavingDreaming(false);
    if (result._tag !== "Success") {
      toastManager.add({
        type: "error",
        title: gt`Failed to save dreaming configuration`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleSaveDreamTuning = async () => {
    if (!config || !canUpdateConfig || dreamTuningDraft === null || !dreamTuningDirty) return;
    setSavingDreamTuning(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        dreamConfig: dreamTuningDraft,
      },
    });
    setSavingDreamTuning(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Dreaming tuning saved`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to save dreaming tuning`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleTriggerDream = async () => {
    if (!canTriggerDream) return;
    setTriggeringDream(true);
    const result = await triggerDream({
      environmentId,
      input: {
        projectId,
        reason: "Manual Dream trigger from Automation tab",
      },
    });
    setTriggeringDream(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title:
          result.value.status === "running" ? gt`Dream started` : gt`Dream consolidation completed`,
        description:
          result.value.status === "running"
            ? gt`A dream worker is consolidating memory. Its run appears below.`
            : result.value.summary,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Dream consolidation failed`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleToggleDreamDiff = async (run: ProjectDreamRun) => {
    const isExpanded = expandedDreamIds.has(run.id);
    if (isExpanded) {
      setExpandedDreamIds((prev) => {
        const next = new Set(prev);
        next.delete(run.id);
        return next;
      });
      return;
    }

    setExpandedDreamIds((prev) => {
      const next = new Set(prev);
      next.add(run.id);
      return next;
    });

    const cached = dreamDiffsById.get(run.id);
    if (cached && !cached.loading && cached.error === null) {
      return;
    }

    setDreamDiffsById((prev) => {
      const next = new Map(prev);
      next.set(run.id, { loading: true, error: null, entries: [] });
      return next;
    });

    const uniquePaths = Array.from(new Set(run.revisions.map((rev) => rev.relPath)));
    const historyByPath = new Map<string, ReadonlyArray<ProjectMemoryRevision>>();
    let firstError: string | null = null;

    for (const relPath of uniquePaths) {
      const historyResult = await loadMemoryHistory({
        environmentId,
        input: { projectId, relPath, limit: 50 },
      });
      if (historyResult._tag === "Success") {
        historyByPath.set(relPath, historyResult.value.revisions);
      } else if (firstError === null) {
        firstError = formatEnvironmentQueryError(historyResult.cause, resolveMessage);
      }
    }

    const entries: Array<DreamRevisionDiffEntry> = run.revisions.map((rev) => {
      const resolution = resolveDreamRevisionDiff(historyByPath.get(rev.relPath), rev);
      if (resolution.status === "unavailable") {
        return {
          relPath: rev.relPath,
          revisionId: rev.revisionId,
          beforeRevision: rev.beforeRevision,
          afterRevision: rev.afterRevision,
          lines: [],
          unavailableReason: resolution.reason,
        };
      }
      return {
        relPath: rev.relPath,
        revisionId: rev.revisionId,
        beforeRevision: rev.beforeRevision,
        afterRevision: rev.afterRevision,
        lines: resolution.lines,
        unavailableReason: null,
      };
    });

    setDreamDiffsById((prev) => {
      const next = new Map(prev);
      next.set(run.id, {
        loading: false,
        error: entries.every((entry) => entry.unavailableReason !== null) ? firstError : null,
        entries,
      });
      return next;
    });
  };

  const handleConfirmRevertDream = async () => {
    if (!pendingRevertRun || !canRevertDream) return;
    const runId = pendingRevertRun.id;
    setRevertingDreamId(runId);
    const result = await revertDreamRun({
      environmentId,
      input: {
        projectId,
        dreamRunId: runId,
        reason: "Reverted from Automation Inspector UI",
      },
    });
    setRevertingDreamId(null);
    setPendingRevertRun(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Dream run reverted`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to revert dream run`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleSaveAutomation = async (plan: AutomationSaveRequest) => {
    const isEdit = plan.type === "update";
    if (isEdit ? !canUpdateTimer : !canCreateTimer) return;

    setSavingTimer(true);
    const result =
      plan.type === "create"
        ? await createTimer({ environmentId, input: { projectId, ...plan.input } })
        : await updateTimer({
            environmentId,
            input: { projectId, timerId: plan.timerId, ...plan.changes },
          });
    setSavingTimer(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: isEdit ? gt`Automation updated` : gt`Automation scheduled`,
      });
      setEditorState(null);
    } else {
      toastManager.add({
        type: "error",
        title: isEdit ? gt`Failed to update automation` : gt`Failed to schedule automation`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  // Advanced settings are collapsed by default, so a banner's Configure opens them first.
  const handleConfigureSection = (section: RefObject<HTMLElement | null>) => {
    flushSync(() => setAdvancedOpen(true));
    section.current?.scrollIntoView({ block: "start" });
    section.current?.focus({ preventScroll: true });
  };

  const handleSetTimerEnabled = async (timer: ProjectHubTimer, enabled: boolean) => {
    if (enabled ? !canResumeTimer : !canCancelTimer) return;
    setBusyTimerId(timer.id);
    const input = { projectId, timerId: timer.id };
    const result = enabled
      ? await resumeTimer({ environmentId, input })
      : await cancelTimer({ environmentId, input });
    setBusyTimerId(null);
    if (result._tag !== "Success") {
      toastManager.add({
        type: "error",
        title: gt`Could not update automation`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleToggleEventExpanded = (eventId: string) => {
    setExpandedEventIds((prev) => {
      const next = new Set(prev);
      if (next.has(eventId)) {
        next.delete(eventId);
      } else {
        next.add(eventId);
      }
      return next;
    });
  };

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-5 p-6">
        {/* Critical Runtime Banners: surfaced near top even while Advanced settings is collapsed */}
        {breakerTripped ? (
          <div
            role="alert"
            data-automation-banner="circuit-breaker"
            className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/8 p-4"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <ShieldAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive-foreground" />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-sm font-semibold text-foreground">
                    <T>Coordinator Loop Protection</T>
                  </span>
                  <Badge variant="destructive" size="sm">
                    <T>Paused</T>
                  </Badge>
                  {breaker.tripReason === "tight_loop" ? (
                    <Badge variant="warning" size="sm">
                      <T>Rapid burst</T>
                    </Badge>
                  ) : null}
                  {breaker.tripReason === "consecutive_failures" ? (
                    <Badge variant="warning" size="sm">
                      <T>Repeated failures</T>
                    </Badge>
                  ) : null}
                  <span className="font-mono text-xs tabular-nums text-muted-foreground">
                    {breaker.wakesInWindow} / {breaker.maxWakesPerHour}
                  </span>
                </div>
                <CircuitBreakerTrippedNotice breaker={breaker} statusNowMs={breakerStatusNowMs} />
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              <Button
                size="xs"
                variant="outline"
                onClick={() => handleConfigureSection(breakerSectionRef)}
              >
                <T>Configure</T>
              </Button>
              <Button
                size="xs"
                variant="default"
                disabled={resettingBreaker || !canResetBreaker || config === null}
                onClick={() => void handleResetBreaker()}
              >
                <RotateCcwIcon />
                {resettingBreaker ? <T>Resetting...</T> : <T>Reset & Resume Now</T>}
              </Button>
            </div>
          </div>
        ) : null}

        {attentionSuppression.paused || attentionSuppression.suppressed ? (
          <div
            role="status"
            data-automation-banner="attention-suppression"
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warning/40 bg-warning/8 px-4 py-3"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <BellIcon className="size-4 shrink-0 text-warning-foreground" />
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-xs">
                {attentionSuppression.paused ? (
                  <>
                    <Badge variant="info" size="sm">
                      <T>Paused for session</T>
                    </Badge>
                    <span className="text-muted-foreground">
                      {attentionSuppression.pausedUntil ? (
                        <T>
                          Alert suppression is paused until{" "}
                          <Var>
                            {formatHubTimestamp(attentionSuppression.pausedUntil, resolveMessage)}
                          </Var>
                          .
                        </T>
                      ) : (
                        <T>Alert suppression is temporarily paused for this session.</T>
                      )}
                    </span>
                  </>
                ) : (
                  <>
                    <Badge variant="warning" size="sm">
                      {attentionSuppression.activeReason === "quiet_hours" ? (
                        <T>Quiet hours active</T>
                      ) : (
                        <T>DND active</T>
                      )}
                    </Badge>
                    <span className="text-muted-foreground">
                      <T>Non-urgent coordinator alerts are currently suppressed.</T>
                    </span>
                  </>
                )}
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {attentionSuppression.paused ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={resumingSuppression || !canUpdateConfig || config === null}
                  onClick={() => void handleResumeSuppression()}
                >
                  {attentionSuppression.pausedReason === "quiet_hours" ? (
                    <T>Re-enable Quiet Hours</T>
                  ) : (
                    <T>Re-enable DND</T>
                  )}
                </Button>
              ) : attentionSuppression.activeReason === "dnd" ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={resumingSuppression || !canUpdateConfig || config === null}
                  onClick={() => void handleDisableDndFromBanner()}
                >
                  <T>Turn off DND</T>
                </Button>
              ) : null}
              <Button
                size="xs"
                variant="ghost"
                onClick={() => handleConfigureSection(attentionSectionRef)}
              >
                <T>Configure</T>
              </Button>
            </div>
          </div>
        ) : null}

        {/* Surface 1 (Primary): Scheduled Automations */}
        <section
          aria-label={gt`Scheduled Automations`}
          data-automation-section="timers"
          className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <ClockIcon className="size-4 text-muted-foreground" />
              <h2 className="text-sm font-semibold text-foreground">
                <T>Scheduled Automations</T>
              </h2>
              {activeTimersCount > 0 ? (
                <Badge variant="info" size="sm">
                  <T>
                    <Var>{activeTimersCount}</Var> active
                  </T>
                </Badge>
              ) : null}
              {pausedTimersCount > 0 ? (
                <Badge variant="secondary" size="sm">
                  <T>
                    <Var>{pausedTimersCount}</Var> paused
                  </T>
                </Badge>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {listedTimers.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1">
                  {TIMER_STATUS_FILTERS.map((filter) => (
                    <Button
                      key={filter.value}
                      size="micro"
                      variant={timerFilter === filter.value ? "secondary" : "ghost"}
                      onClick={() => setTimerFilter(filter.value)}
                    >
                      {resolveMessage(filter.label)}
                    </Button>
                  ))}
                </div>
              ) : null}
              <Button
                size="xs"
                variant="outline"
                disabled={!canCreateTimer || config === null}
                onClick={() => setEditorState({ editingTimer: null })}
              >
                <PlusIcon />
                <T>New automation</T>
              </Button>
            </div>
          </div>

          {listedTimers.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <ClockIcon />
                </EmptyMedia>
                <EmptyTitle>
                  <T>No scheduled automations</T>
                </EmptyTitle>
                <EmptyDescription>
                  <T>
                    Schedule recurring checks, daily summaries, or one-time follow-ups for this
                    project.
                  </T>
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : visibleTimers.length === 0 ? (
            <p className="py-6 text-center text-xs text-muted-foreground">
              <T>No automations match this filter.</T>
            </p>
          ) : (
            <div className="divide-y divide-border/50 rounded-md border border-border/70 bg-background">
              {visibleTimers.map((timer) => {
                const status = projectHubTimerStatus(timer);
                const isActive = status === "active";
                const busy = busyTimerId === timer.id;
                return (
                  <div
                    key={timer.id}
                    data-timer-id={timer.id}
                    data-timer-status={status}
                    className="flex items-center justify-between gap-3 px-3.5 py-3"
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={
                            isActive
                              ? "truncate text-sm font-medium text-foreground"
                              : "truncate text-sm font-medium text-muted-foreground"
                          }
                        >
                          {timer.title}
                        </span>
                        {timer.kind === "dream" ? (
                          <Badge variant="outline" size="sm">
                            <T context="automation kind">Dream</T>
                          </Badge>
                        ) : null}
                        {timer.cancelOnEventKey ? (
                          <Badge variant="outline" size="sm">
                            <T>
                              cancel on: <Var>{timer.cancelOnEventKey}</Var>
                            </T>
                          </Badge>
                        ) : null}
                      </div>

                      <p className="text-xs text-muted-foreground">
                        {formatAutomationScheduleSummary(timer.schedule, {
                          hour12,
                          locale,
                          resolve: resolveMessage,
                        })}{" "}
                        ·{" "}
                        {isActive ? (
                          timer.nextFireAt ? (
                            <T>
                              Next run{" "}
                              <Var>
                                <AutomationNextFireLabel value={timer.nextFireAt} />
                              </Var>
                            </T>
                          ) : (
                            <T>Not scheduled</T>
                          )
                        ) : status === "paused" ? (
                          <T>Paused</T>
                        ) : status === "fired" ? (
                          <T>Fired</T>
                        ) : (
                          <T>Canceled</T>
                        )}
                      </p>

                      {timer.promptHint.trim().length > 0 ? (
                        <p className="line-clamp-1 text-xs text-muted-foreground">
                          {timer.promptHint}
                        </p>
                      ) : null}
                    </div>

                    {isActive || status === "paused" ? (
                      <div className="flex shrink-0 items-center gap-2">
                        {isActive && !isSystemManagedHubTimer(timer) ? (
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            aria-label={gt`Edit automation ${{ title: timer.title }}`}
                            disabled={!canUpdateTimer || busy}
                            onClick={() => setEditorState({ editingTimer: timer })}
                          >
                            <PencilIcon />
                          </Button>
                        ) : null}
                        {timer.schedule.type === "once" ? (
                          // A canceled one-time automation cannot resume, so it gets no switch.
                          <Button
                            size="icon-xs"
                            variant="ghost-destructive"
                            aria-label={gt`Cancel automation ${{ title: timer.title }}`}
                            disabled={!canCancelTimer || busy}
                            onClick={() => void handleSetTimerEnabled(timer, false)}
                          >
                            <XIcon />
                          </Button>
                        ) : (
                          <Switch
                            checked={timer.enabled}
                            disabled={busy || (timer.enabled ? !canCancelTimer : !canResumeTimer)}
                            aria-label={gt`Enable ${{ title: timer.title }}`}
                            onCheckedChange={(enabled) =>
                              void handleSetTimerEnabled(timer, enabled)
                            }
                          />
                        )}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Surface 2 (Compact): Dreaming */}
        <section
          aria-label={gt`Dreaming`}
          data-automation-section="dreaming"
          className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-col gap-0.5">
              <div className="flex items-center gap-2">
                <MoonIcon className="size-4 text-muted-foreground" />
                <h2 className="text-sm font-semibold text-foreground">
                  <T>Dreaming</T>
                </h2>
                {!serverDream.enabled ? (
                  <Badge variant="secondary" size="sm">
                    <T>Manual only</T>
                  </Badge>
                ) : null}
              </div>
              <p className="text-xs text-muted-foreground">
                <T>
                  Distills recent episodic notes, completed tasks, and artifacts into compact
                  project memory.
                </T>
              </p>
            </div>

            <Button
              size="sm"
              variant="outline"
              disabled={triggeringDream || !canTriggerDream || config === null}
              onClick={() => void handleTriggerDream()}
            >
              {triggeringDream ? <Spinner size="xs" /> : <PlayIcon />}
              {triggeringDream ? <T>Dreaming...</T> : <T>Dream Now</T>}
            </Button>
          </div>

          <div className="flex flex-col gap-3 rounded-md border border-border/70 bg-background p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-col gap-0.5">
                <span className="text-xs font-medium text-foreground">
                  <T>Automatic dreaming</T>
                </span>
                <span className="text-xs text-muted-foreground">
                  {nightlyDreamTimer?.enabled && nightlyDreamTimer.nextFireAt ? (
                    <T>
                      Consolidates once a day. Next:{" "}
                      <Var>{formatHubTimestamp(nightlyDreamTimer.nextFireAt, resolveMessage)}</Var>
                    </T>
                  ) : (
                    <T>Off. Turn on automatic dreaming to consolidate once a day at this time.</T>
                  )}
                </span>
              </div>
              <Switch
                checked={serverDream.enabled}
                disabled={savingDreaming || !canUpdateConfig || config === null}
                onCheckedChange={(enabled) => void handleSaveDreaming({ enabled })}
                aria-label={gt`Enable automatic dreaming`}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <Label htmlFor="automation-nightly-dream-time">
                  <T>Nightly schedule</T>
                </Label>
                <div className="w-32">
                  <Input
                    id="automation-nightly-dream-time"
                    type="time"
                    nativeInput
                    size="sm"
                    value={nightlyTimeDraft}
                    disabled={savingDreaming || !canUpdateConfig || config === null}
                    onChange={(event) => setNightlyTimeDraft(event.target.value)}
                    aria-label={gt`Nightly dream time of day`}
                    aria-invalid={!nightlyTimeValid}
                  />
                </div>
                {nightlyTimeZone ? (
                  <span className="text-xs text-muted-foreground">{nightlyTimeZone}</span>
                ) : null}
                {nightlyDirty ? (
                  <Button
                    size="xs"
                    disabled={
                      !nightlyTimeValid || savingDreaming || !canUpdateConfig || config === null
                    }
                    onClick={() => void handleSaveDreaming({ nightlyDreamTime: nightlyTimeDraft })}
                  >
                    {savingDreaming ? <T>Saving...</T> : <T>Save time</T>}
                  </Button>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-muted-foreground">
                  {serverDream.lastDreamAt ? (
                    <T>
                      Last dream run:{" "}
                      <Var>{formatHubTimestamp(serverDream.lastDreamAt, resolveMessage)}</Var>
                    </T>
                  ) : (
                    <T>No dream runs recorded yet.</T>
                  )}
                </span>
                {latestDreamDiagnostics && latestDreamDiagnostics.codeDriftCount > 0 ? (
                  <Badge variant="warning" size="sm">
                    {gt`${plural(
                      { count: latestDreamDiagnostics.codeDriftCount },
                      {
                        one: part`${{ count: latestDreamDiagnostics.codeDriftCount }} stale path`,
                        other: part`${{ count: latestDreamDiagnostics.codeDriftCount }} stale paths`,
                      },
                    )}`}
                  </Badge>
                ) : null}
                {latestDreamRun?.status === "failed" && latestDreamDiagnostics?.error ? (
                  <Badge variant="error" size="sm">
                    {formatDreamErrorCategory(
                      latestDreamDiagnostics.error.category,
                      resolveMessage,
                    )}
                  </Badge>
                ) : null}
              </div>
            </div>
          </div>

          {/* Compact Recent Dream Runs */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <h3 className="text-xs font-semibold text-foreground">
                <T>Recent Dream Runs</T>
              </h3>
              <Badge variant="secondary" size="sm">
                {snapshot.recentDreamRuns.length}
              </Badge>
            </div>

            {snapshot.recentDreamRuns.length === 0 ? (
              <p className="py-3 text-center text-xs text-muted-foreground">
                <T>No dream runs yet. Click Dream Now to consolidate project memory.</T>
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {snapshot.recentDreamRuns.map((run) => {
                  const isExpanded = expandedDreamIds.has(run.id);
                  const diffState = dreamDiffsById.get(run.id);
                  const diagnostics = run.diagnostics;
                  const canRevertRun =
                    (run.status === "completed" || run.status === "partial") &&
                    (run.revisions.length > 0 || run.changedPaths.length > 0);
                  const metadataItems: Array<{ readonly key: string; readonly label: string }> = [
                    { key: "trigger", label: resolveMessage(DREAM_TRIGGER_LABELS[run.trigger]) },
                  ];
                  if (run.status === "queued" || run.status === "running") {
                    metadataItems.push({
                      key: "status",
                      label: resolveMessage(DREAM_STATUS_LABELS[run.status]),
                    });
                  } else if (run.status === "reverted" && !run.revertedAt) {
                    metadataItems.push({
                      key: "status",
                      label: resolveMessage(DREAM_STATUS_LABELS.reverted),
                    });
                  }
                  if (run.modelSelection) {
                    metadataItems.push({ key: "model", label: run.modelSelection.model });
                  }
                  if (run.changedPaths.length > 0) {
                    metadataItems.push({
                      key: "files",
                      label: gt`${plural(
                        { count: run.changedPaths.length },
                        {
                          one: part`${{ count: run.changedPaths.length }} file consolidated`,
                          other: part`${{ count: run.changedPaths.length }} files consolidated`,
                        },
                      )}`,
                    });
                  }
                  if (diagnostics && diagnostics.weeklyRollupPaths.length > 0) {
                    metadataItems.push({
                      key: "rollups",
                      label: gt`${plural(
                        { count: diagnostics.weeklyRollupPaths.length },
                        {
                          one: part`${{ count: diagnostics.weeklyRollupPaths.length }} weekly rollup`,
                          other: part`${{ count: diagnostics.weeklyRollupPaths.length }} weekly rollups`,
                        },
                      )}`,
                    });
                  }
                  if (diagnostics?.remainingInputCount) {
                    metadataItems.push({
                      key: "remaining",
                      label: gt`${plural(
                        { count: diagnostics.remainingInputCount },
                        {
                          one: part`${{ count: diagnostics.remainingInputCount }} item left`,
                          other: part`${{ count: diagnostics.remainingInputCount }} items left`,
                        },
                      )}`,
                    });
                  }
                  if (diagnostics && diagnostics.proposedTaskCount > 0) {
                    metadataItems.push({
                      key: "proposals",
                      label: gt`${plural(
                        { count: diagnostics.proposedTaskCount },
                        {
                          one: part`${{ count: diagnostics.proposedTaskCount }} proposed task`,
                          other: part`${{ count: diagnostics.proposedTaskCount }} proposed tasks`,
                        },
                      )}`,
                    });
                  }
                  metadataItems.push({
                    key: "started",
                    label: formatHubTimestamp(run.startedAt, resolveMessage),
                  });
                  return (
                    <div
                      key={run.id}
                      data-dream-run-id={run.id}
                      className="flex flex-col gap-2 rounded-md border border-border/70 bg-background p-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="flex min-w-0 flex-1 flex-col gap-1">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            {run.status === "failed" || run.status === "partial" ? (
                              <Badge variant={dreamRunStatusBadgeVariant(run.status)} size="sm">
                                {resolveMessage(DREAM_STATUS_LABELS[run.status])}
                              </Badge>
                            ) : null}
                            <div
                              data-dream-run-meta="true"
                              className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground"
                            >
                              {metadataItems.map((item, idx) => (
                                <Fragment key={item.key}>
                                  {idx > 0 ? <span aria-hidden="true">·</span> : null}
                                  <span>{item.label}</span>
                                </Fragment>
                              ))}
                              {run.revertedAt ? (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span>
                                    <T>
                                      Reverted{" "}
                                      <Var>
                                        {formatHubTimestamp(run.revertedAt, resolveMessage)}
                                      </Var>
                                    </T>
                                  </span>
                                </>
                              ) : null}
                            </div>
                            {diagnostics && diagnostics.codeDriftCount > 0 ? (
                              <Badge variant="warning" size="sm">
                                {gt`${plural(
                                  { count: diagnostics.codeDriftCount },
                                  {
                                    one: part`${{ count: diagnostics.codeDriftCount }} stale path`,
                                    other: part`${{ count: diagnostics.codeDriftCount }} stale paths`,
                                  },
                                )}`}
                              </Badge>
                            ) : null}
                            {diagnostics?.staleRequestIds &&
                            diagnostics.staleRequestIds.length > 0 ? (
                              <Badge variant="warning" size="sm">
                                {gt`Still wanted? ${{ ids: diagnostics.staleRequestIds.join(", ") }}`}
                              </Badge>
                            ) : null}
                          </div>
                          {run.summary ? (
                            <p className="text-xs text-foreground">{run.summary}</p>
                          ) : null}
                          {run.errorMessage ? (
                            <p className="text-xs text-destructive-foreground">
                              {run.errorMessage}
                            </p>
                          ) : null}
                          {diagnostics?.error ? (
                            <div
                              data-dream-error-diagnostic={diagnostics.error.category}
                              data-dream-error-stage={diagnostics.error.stage}
                              className="flex flex-col gap-1 rounded border border-destructive/30 bg-destructive/5 px-2.5 py-2 text-xs"
                            >
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge variant="error" size="sm">
                                  {formatDreamErrorCategory(
                                    diagnostics.error.category,
                                    resolveMessage,
                                  )}
                                </Badge>
                                <Badge variant="outline" size="sm">
                                  {formatDreamErrorStage(diagnostics.error.stage, resolveMessage)}
                                </Badge>
                                {diagnostics.error.provider ? (
                                  <span className="font-mono text-2xs text-muted-foreground">
                                    {diagnostics.error.model
                                      ? `${diagnostics.error.provider}/${diagnostics.error.model}`
                                      : diagnostics.error.provider}
                                  </span>
                                ) : null}
                              </div>
                              <p className="text-xs text-foreground">
                                {formatDreamErrorHint(diagnostics.error, resolveMessage)}
                              </p>
                            </div>
                          ) : null}
                          {run.changedPaths.length > 0 ? (
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 pt-0.5 font-mono text-2xs text-muted-foreground">
                              {run.changedPaths.map((relPath) => (
                                <span key={relPath}>{relPath}</span>
                              ))}
                            </div>
                          ) : null}
                          {diagnostics && diagnostics.codeDriftPaths.length > 0 ? (
                            <div className="flex flex-wrap items-center gap-1 pt-0.5">
                              <span className="text-xs font-medium text-warning-foreground">
                                <T>Stale paths:</T>
                              </span>
                              {diagnostics.codeDriftPaths.map((stalePath) => (
                                <Badge key={stalePath} variant="warning" size="sm">
                                  {stalePath}
                                </Badge>
                              ))}
                            </div>
                          ) : null}
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {run.threadId ? (
                            <Button
                              size="xs"
                              variant="outline"
                              render={
                                <Link
                                  to="/$environmentId/$threadId"
                                  params={{ environmentId, threadId: run.threadId }}
                                />
                              }
                            >
                              <MessageSquareIcon />
                              <T>Transcript</T>
                            </Button>
                          ) : null}
                          {run.revisions.length > 0 ? (
                            <Button
                              size="xs"
                              variant="outline"
                              onClick={() => void handleToggleDreamDiff(run)}
                            >
                              {isExpanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
                              {isExpanded ? <T>Hide Diff</T> : <T>Inspect Diff</T>}
                            </Button>
                          ) : null}
                          {canRevertRun ? (
                            <Button
                              size="xs"
                              variant="ghost-destructive"
                              disabled={!canRevertDream || revertingDreamId === run.id}
                              onClick={() => setPendingRevertRun(run)}
                            >
                              <RotateCcwIcon />
                              <T>Revert</T>
                            </Button>
                          ) : null}
                        </div>
                      </div>

                      {isExpanded ? (
                        <div className="flex flex-col gap-2 border-t border-border/60 pt-2.5">
                          {diffState === undefined || diffState.loading ? (
                            <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
                              <Spinner size="xs" />
                              <T>Loading revision diffs...</T>
                            </div>
                          ) : diffState.error ? (
                            <p className="text-xs text-destructive-foreground">{diffState.error}</p>
                          ) : (
                            diffState.entries.map((entry) => (
                              <div
                                key={`${entry.relPath}:${entry.revisionId}`}
                                className="flex flex-col gap-1 rounded border border-border/70 bg-card/60 p-2.5"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="font-mono text-xs font-medium text-foreground">
                                    {entry.relPath}
                                  </span>
                                  <Badge variant="outline" size="sm">
                                    {entry.beforeRevision !== null
                                      ? `r${entry.beforeRevision} -> r${entry.afterRevision}`
                                      : `r${entry.afterRevision}`}
                                  </Badge>
                                </div>
                                {entry.unavailableReason === "missing_before" ||
                                entry.unavailableReason === "missing_after" ? (
                                  <p className="text-xs text-muted-foreground">
                                    <T>
                                      Diff unavailable (historical revision outside fetched window).
                                    </T>
                                  </p>
                                ) : entry.unavailableReason !== null ? (
                                  <p className="text-xs text-muted-foreground">
                                    <T>Revision snapshot unavailable for diff preview.</T>
                                  </p>
                                ) : entry.lines.length === 0 ? (
                                  <p className="text-xs text-muted-foreground">
                                    <T>No textual changes.</T>
                                  </p>
                                ) : (
                                  <pre className="max-h-56 overflow-auto rounded bg-background p-2 font-mono text-2xs leading-relaxed">
                                    {entry.lines.map((line) => (
                                      <div
                                        key={line.id}
                                        className={
                                          line.kind === "added"
                                            ? "bg-success/12 text-foreground"
                                            : line.kind === "removed"
                                              ? "bg-destructive/12 text-destructive-foreground"
                                              : "text-muted-foreground"
                                        }
                                      >
                                        {line.kind === "added"
                                          ? `+ ${line.text}`
                                          : line.kind === "removed"
                                            ? `- ${line.text}`
                                            : `  ${line.text}`}
                                      </div>
                                    ))}
                                  </pre>
                                )}
                              </div>
                            ))
                          )}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        {/* Surface 3 (Collapsed by default): Advanced settings */}
        <section
          aria-label={gt`Advanced settings`}
          data-automation-section="advanced-settings"
          className="rounded-lg border border-border bg-card"
        >
          <button
            type="button"
            aria-expanded={advancedOpen}
            aria-controls="automation-advanced-panel"
            data-automation-advanced-toggle="true"
            onClick={() => setAdvancedOpen((prev) => !prev)}
            className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-lg px-4 py-3.5 text-left transition-colors hover:bg-accent/40"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              {advancedOpen ? (
                <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground" />
              ) : (
                <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
              )}
              <Settings2Icon className="size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-semibold text-foreground">
                  <T>Advanced settings</T>
                </div>
                <p className="truncate text-xs text-muted-foreground">{advancedSummary}</p>
              </div>
            </div>
            <span className="shrink-0 text-xs text-muted-foreground">
              {advancedOpen ? <T>Hide</T> : <T>Show</T>}
            </span>
          </button>

          {advancedOpen ? (
            <div
              id="automation-advanced-panel"
              className="flex flex-col gap-5 border-t border-border/60 p-4"
            >
              <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
                {/* Coordinator Loop Protection Card */}
                <section
                  aria-label={gt`Coordinator Loop Protection`}
                  data-automation-section="circuit-breaker"
                  ref={breakerSectionRef}
                  tabIndex={-1}
                  className="flex scroll-mt-4 flex-col justify-between gap-4 rounded-lg border border-border bg-background p-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                >
                  <div className="flex flex-col gap-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        {breakerTripped ? (
                          <ShieldAlertIcon className="size-4 text-destructive-foreground" />
                        ) : (
                          <ShieldCheckIcon className="size-4 text-muted-foreground" />
                        )}
                        <h3 className="text-sm font-semibold text-foreground">
                          <T>Coordinator Loop Protection</T>
                        </h3>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={breakerTripped ? "destructive" : "success"} size="sm">
                          {breakerTripped ? <T>Paused</T> : <T>Healthy</T>}
                        </Badge>
                        {breakerTripped && breaker.tripReason === "tight_loop" ? (
                          <Badge variant="warning" size="sm">
                            <T>Rapid burst</T>
                          </Badge>
                        ) : null}
                        {breakerTripped && breaker.tripReason === "consecutive_failures" ? (
                          <Badge variant="warning" size="sm">
                            <T>Repeated failures</T>
                          </Badge>
                        ) : null}
                      </div>
                    </div>

                    <p className="text-xs text-muted-foreground">
                      <T>
                        Limits automatic Coordinator wakeups per rolling hour so a runaway loop
                        cannot burn usage.
                      </T>
                    </p>

                    <div className="flex flex-col gap-1.5 rounded-md border border-border/70 bg-card p-3">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="text-muted-foreground">
                          <T>Hourly wakeup budget</T>
                        </span>
                        <span className="font-mono font-medium tabular-nums text-foreground">
                          {breaker.wakesInWindow} / {breaker.maxWakesPerHour}
                        </span>
                      </div>
                      <div
                        className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                        role="progressbar"
                        aria-label={gt`Hourly wakeup usage`}
                        aria-valuenow={breaker.wakesInWindow}
                        aria-valuemin={0}
                        aria-valuemax={breaker.maxWakesPerHour}
                      >
                        <div
                          className={
                            breakerTripped
                              ? "h-full rounded-full bg-destructive transition-[width]"
                              : wakeRatioPercent >= 75
                                ? "h-full rounded-full bg-warning transition-[width]"
                                : "h-full rounded-full bg-primary transition-[width]"
                          }
                          style={{ width: `${wakeRatioPercent}%` }}
                        />
                      </div>
                      {breakerTripped ? (
                        <CircuitBreakerTrippedNotice
                          breaker={breaker}
                          statusNowMs={breakerStatusNowMs}
                        />
                      ) : (
                        <p className="pt-1 text-xs text-muted-foreground">
                          <T>
                            <Var>
                              {Math.max(0, breaker.maxWakesPerHour - breaker.wakesInWindow)}
                            </Var>{" "}
                            autonomous wakes remaining in the current window.
                          </T>
                        </p>
                      )}
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor="automation-max-wakes-per-hour"
                        className="text-xs font-medium text-foreground"
                      >
                        <T>Max wakes per hour</T>
                      </label>
                      <div className="flex items-center gap-2">
                        <Input
                          id="automation-max-wakes-per-hour"
                          size="sm"
                          type="number"
                          min={MIN_PROJECT_HUB_MAX_WAKES_PER_HOUR}
                          max={MAX_PROJECT_HUB_MAX_WAKES_PER_HOUR}
                          value={maxWakesDraft}
                          disabled={!canUpdateConfig || config === null}
                          onChange={(event) => setMaxWakesDraft(event.target.value)}
                          aria-label={gt`Max wakes per hour`}
                        />
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={
                            savingMaxWakes ||
                            !canUpdateConfig ||
                            config === null ||
                            parsedMaxWakes === null ||
                            !maxWakesDirty
                          }
                          onClick={() => void handleSaveMaxWakes()}
                        >
                          {savingMaxWakes ? <T>Saving...</T> : <T>Save Limit</T>}
                        </Button>
                      </div>
                      {parsedMaxWakes === null ? (
                        <p className="text-xs text-destructive-foreground">
                          <T>
                            Enter a whole number between{" "}
                            <Var>{MIN_PROJECT_HUB_MAX_WAKES_PER_HOUR}</Var> and{" "}
                            <Var>{MAX_PROJECT_HUB_MAX_WAKES_PER_HOUR}</Var>.
                          </T>
                        </p>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
                    <span className="text-xs text-muted-foreground">
                      {breakerTripped ? (
                        <T>Reset clears the window counter and drains pending inbox events.</T>
                      ) : (
                        <T>Reset clears the rolling wakeup counter immediately.</T>
                      )}
                    </span>
                    <Button
                      size="sm"
                      variant={breakerTripped ? "default" : "outline"}
                      disabled={
                        resettingBreaker ||
                        !canResetBreaker ||
                        config === null ||
                        (!breakerTripped &&
                          breaker.wakesInWindow === 0 &&
                          (breaker.consecutiveFailures ?? 0) === 0 &&
                          (breaker.rapidWakesInWindow ?? 0) === 0)
                      }
                      onClick={() => void handleResetBreaker()}
                    >
                      <RotateCcwIcon />
                      {resettingBreaker ? <T>Resetting...</T> : <T>Reset & Resume Now</T>}
                    </Button>
                  </div>
                </section>

                {/* Attention Policy Card */}
                <section
                  aria-label={gt`Attention Policy`}
                  data-automation-section="attention-policy"
                  ref={attentionSectionRef}
                  tabIndex={-1}
                  className="flex scroll-mt-4 flex-col justify-between gap-4 rounded-lg border border-border bg-background p-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                >
                  <div className="flex flex-col gap-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <BellIcon className="size-4 text-muted-foreground" />
                        <h3 className="text-sm font-semibold text-foreground">
                          <T>Attention Policy</T>
                        </h3>
                      </div>
                      {attentionSuppression.paused ? (
                        <div className="flex items-center gap-1.5">
                          <Badge variant="info" size="sm">
                            <T>Paused for session</T>
                          </Badge>
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={resumingSuppression || !canUpdateConfig || config === null}
                            onClick={() => void handleResumeSuppression()}
                          >
                            {attentionSuppression.pausedReason === "quiet_hours" ? (
                              <T>Re-enable Quiet Hours</T>
                            ) : (
                              <T>Re-enable DND</T>
                            )}
                          </Button>
                        </div>
                      ) : attentionSuppression.suppressed ? (
                        <Badge variant="warning" size="sm">
                          {attentionSuppression.activeReason === "quiet_hours" ? (
                            <T>Quiet hours active</T>
                          ) : (
                            <T>DND active</T>
                          )}
                        </Badge>
                      ) : null}
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor="automation-attention-mode"
                        className="text-xs font-medium text-foreground"
                      >
                        <T>Notification Mode</T>
                      </label>
                      <Select
                        value={attentionMode}
                        onValueChange={(value) => {
                          if (value === "quiet" || value === "balanced" || value === "active") {
                            setAttentionMode(value);
                          }
                        }}
                        disabled={!canUpdateConfig || config === null}
                      >
                        <SelectTrigger
                          id="automation-attention-mode"
                          size="sm"
                          aria-label={gt`Attention mode`}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectPopup>
                          {ATTENTION_MODES.map((entry) => (
                            <SelectItem key={entry.value} value={entry.value}>
                              {resolveMessage(entry.label)}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                      <p className="text-xs text-muted-foreground">
                        {resolveMessage(selectedAttentionModeMeta.description)}
                      </p>
                    </div>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="flex flex-col gap-1">
                        <label
                          htmlFor="automation-digest-interval"
                          className="text-xs font-medium text-foreground"
                        >
                          <T>Digest interval (minutes)</T>
                        </label>
                        <Input
                          id="automation-digest-interval"
                          size="sm"
                          type="number"
                          min={1}
                          max={MAX_ATTENTION_WINDOW_MINUTES}
                          value={digestIntervalDraft}
                          disabled={!canUpdateConfig || config === null}
                          onChange={(event) => setDigestIntervalDraft(event.target.value)}
                          aria-label={gt`Digest interval minutes`}
                        />
                      </div>
                      <div className="flex flex-col gap-1">
                        <label
                          htmlFor="automation-dedupe-window"
                          className="text-xs font-medium text-foreground"
                        >
                          <T>Dedupe window (minutes)</T>
                        </label>
                        <Input
                          id="automation-dedupe-window"
                          size="sm"
                          type="number"
                          min={1}
                          max={MAX_ATTENTION_WINDOW_MINUTES}
                          value={dedupeWindowDraft}
                          disabled={!canUpdateConfig || config === null}
                          onChange={(event) => setDedupeWindowDraft(event.target.value)}
                          aria-label={gt`Dedupe window minutes`}
                        />
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-card p-3">
                      <div className="flex flex-col gap-0.5">
                        <span className="text-xs font-medium text-foreground">
                          <T>Do Not Disturb</T>
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {attentionSuppression.paused && attentionSuppression.pausedUntil ? (
                            <T>
                              Paused for this session until{" "}
                              <Var>
                                {formatHubTimestamp(
                                  attentionSuppression.pausedUntil,
                                  resolveMessage,
                                )}
                              </Var>
                              .
                            </T>
                          ) : (
                            <T>Defer non-urgent alerts until turned off or paused on visit.</T>
                          )}
                        </span>
                      </div>
                      <Switch
                        checked={dndEnabled}
                        disabled={!canUpdateConfig || config === null}
                        onCheckedChange={(checked) => setDndEnabled(Boolean(checked))}
                        aria-label={gt`Do Not Disturb`}
                      />
                    </div>

                    <div className="flex flex-col gap-2.5 rounded-md border border-border/70 bg-card p-3">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex flex-col gap-0.5">
                          <span className="text-xs font-medium text-foreground">
                            <T>Quiet hours</T>
                          </span>
                          <span className="text-xs text-muted-foreground">
                            <T>Defer non-urgent alerts until quiet hours end.</T>
                          </span>
                        </div>
                        <Switch
                          checked={quietHoursEnabled}
                          disabled={!canUpdateConfig || config === null}
                          onCheckedChange={(checked) => setQuietHoursEnabled(Boolean(checked))}
                          aria-label={gt`Enable quiet hours`}
                        />
                      </div>

                      {quietHoursEnabled ? (
                        <div className="grid grid-cols-1 gap-2.5 pt-1 sm:grid-cols-3">
                          <div className="flex flex-col gap-1">
                            <span className="text-xs text-muted-foreground">
                              <T>Start hour</T>
                            </span>
                            <Select
                              value={String(quietStartHour)}
                              onValueChange={(value) => {
                                if (value !== null) setQuietStartHour(Number.parseInt(value, 10));
                              }}
                              disabled={!canUpdateConfig || config === null}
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
                              disabled={!canUpdateConfig || config === null}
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
                          <div className="flex flex-col gap-1">
                            <span className="text-xs text-muted-foreground">
                              <T>Timezone (optional)</T>
                            </span>
                            <Input
                              size="sm"
                              value={quietTimezoneDraft}
                              disabled={!canUpdateConfig || config === null}
                              onChange={(event) => setQuietTimezoneDraft(event.target.value)}
                              placeholder={snapshot.serverTimeZone ?? gt`Server local`}
                              aria-label={gt`Quiet hours timezone`}
                            />
                          </div>
                        </div>
                      ) : null}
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
                    </div>
                  </div>

                  <div className="flex justify-end border-t border-border/60 pt-3">
                    <Button
                      size="sm"
                      disabled={
                        !attentionDirty ||
                        !attentionValid ||
                        savingAttention ||
                        !canUpdateConfig ||
                        config === null
                      }
                      onClick={() => void handleSaveAttentionPolicy()}
                    >
                      {savingAttention ? <T>Saving...</T> : <T>Save Attention Policy</T>}
                    </Button>
                  </div>
                </section>
              </div>

              {/* Review Policy Card */}
              <section
                aria-label={gt`Review Policy`}
                data-automation-section="review-policy"
                className="flex flex-col gap-4 rounded-lg border border-border bg-background p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-col gap-0.5">
                    <div className="flex items-center gap-2">
                      <ShieldCheckIcon className="size-4 text-muted-foreground" />
                      <h3 className="text-sm font-semibold text-foreground">
                        <T>Review Policy</T>
                      </h3>
                      <Badge variant="outline" size="sm">
                        {gt({
                          context: "review policy max rounds badge",
                        })`Max ${{ max: serverReviewPolicy.maxRounds }}`}
                      </Badge>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      <T>
                        Caps automated review rounds per task or PR and marks the final round for
                        blocker verification only.
                      </T>
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="flex flex-col gap-1.5">
                    <label
                      htmlFor="automation-max-review-rounds"
                      className="text-xs font-medium text-foreground"
                    >
                      <T>Max review rounds</T>
                    </label>
                    <Input
                      id="automation-max-review-rounds"
                      size="sm"
                      type="number"
                      min={1}
                      max={MAX_PROJECT_HUB_REVIEW_ROUNDS}
                      value={maxReviewRoundsDraft}
                      disabled={!canUpdateConfig || config === null}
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

                  <div className="flex items-center justify-between gap-3 rounded-md border border-border/60 bg-card px-3 py-2">
                    <div className="flex flex-col gap-0.5">
                      <label
                        htmlFor="automation-escalate-unresolved-p1"
                        className="text-xs font-medium text-foreground"
                      >
                        <T>Escalate unresolved P1</T>
                      </label>
                      <span className="text-xs text-muted-foreground">
                        <T>Send an attention Outbox alert if P0/P1 blockers remain at the cap.</T>
                      </span>
                    </div>
                    <Switch
                      id="automation-escalate-unresolved-p1"
                      checked={escalateUnresolvedP1}
                      disabled={!canUpdateConfig || config === null}
                      onCheckedChange={(checked) => setEscalateUnresolvedP1(checked)}
                      aria-label={gt`Escalate unresolved P1`}
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/60 pt-3">
                  <Button
                    size="sm"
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
              </section>

              {/* Dreaming Tuning Card */}
              <section
                aria-label={gt`Dreaming Tuning`}
                data-automation-section="dreaming-tuning"
                className="flex flex-col gap-4 rounded-lg border border-border bg-background p-4"
              >
                <div className="flex flex-col gap-0.5">
                  <div className="flex items-center gap-2">
                    <MoonIcon className="size-4 text-muted-foreground" />
                    <h3 className="text-sm font-semibold text-foreground">
                      <T>Dreaming Tuning</T>
                    </h3>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Configure idle thresholds, event minimums, and optional model override for
                      memory consolidation.
                    </T>
                  </p>
                </div>

                <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                  <div className="flex flex-col gap-1">
                    <span className="text-xs font-medium text-foreground">
                      <T>Consolidation model (optional)</T>
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {dreamPickerSelection && dreamModelOptionsByInstance ? (
                        <>
                          <ProviderModelPicker
                            environmentId={environmentId}
                            workspaceCwd={workspaceRoot ?? null}
                            activeInstanceId={dreamPickerSelection.instanceId}
                            model={dreamPickerSelection.model}
                            lockedProvider={null}
                            instanceEntries={providerEntries}
                            modelOptionsByInstance={dreamModelOptionsByInstance}
                            isComposerOwned={false}
                            disabled={!canUpdateConfig || config === null}
                            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                            settingLabel={gt`Dream consolidation model`}
                            {...(dreamModelSelection === null
                              ? {
                                  triggerLabel:
                                    inheritedCoordinatorModelLabel !== null
                                      ? gt`Inherit Coordinator model (${{ model: inheritedCoordinatorModelLabel }})`
                                      : gt({
                                          context: "dream model unset",
                                        })`Deterministic (no LLM)`,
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
                                dreamModelSelection,
                                instanceId,
                                model,
                              );
                              setDreamModelSelection(nextSelection);
                            }}
                          />
                          {dreamModelSelection !== null && dreamActiveProviderEntry !== null ? (
                            <TraitsPicker
                              provider={dreamActiveProviderEntry.driverKind}
                              instanceId={dreamModelSelection.instanceId}
                              models={dreamActiveProviderEntry.models}
                              model={dreamModelSelection.model}
                              modelOptions={dreamModelSelection.options ?? []}
                              allowPromptInjectedEffort={false}
                              disabled={!canUpdateConfig || config === null}
                              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                              onModelOptionsChange={(options) =>
                                setDreamModelSelection(
                                  createModelSelection(
                                    dreamModelSelection.instanceId,
                                    dreamModelSelection.model,
                                    options,
                                  ),
                                )
                              }
                            />
                          ) : null}
                          {dreamModelSelection !== null ? (
                            <Button
                              size="xs"
                              variant="ghost"
                              disabled={!canUpdateConfig || config === null}
                              aria-label={gt`Clear dream consolidation model`}
                              onClick={() => setDreamModelSelection(null)}
                            >
                              <RotateCcwIcon />
                              <T context="clear model override">Clear</T>
                            </Button>
                          ) : null}
                        </>
                      ) : inheritedCoordinatorModelLabel !== null ? (
                        <span className="text-xs text-muted-foreground">
                          <T>
                            Inherit Coordinator model (<Var>{inheritedCoordinatorModelLabel}</Var>)
                          </T>
                        </span>
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          <T>Deterministic (no LLM)</T>
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-col gap-1">
                    <label
                      htmlFor="automation-dream-idle-minutes"
                      className="text-xs font-medium text-foreground"
                    >
                      <T>Idle window (minutes)</T>
                    </label>
                    <Input
                      id="automation-dream-idle-minutes"
                      size="sm"
                      type="number"
                      min={1}
                      max={MAX_ATTENTION_WINDOW_MINUTES}
                      value={dreamIdleDraft}
                      disabled={!canUpdateConfig || config === null}
                      onChange={(event) => setDreamIdleDraft(event.target.value)}
                      aria-label={gt`Dream idle minutes`}
                    />
                  </div>

                  <div className="flex flex-col gap-1">
                    <label
                      htmlFor="automation-dream-min-events"
                      className="text-xs font-medium text-foreground"
                    >
                      <T>Minimum completed events</T>
                    </label>
                    <Input
                      id="automation-dream-min-events"
                      size="sm"
                      type="number"
                      min={1}
                      max={10000}
                      value={dreamMinEventsDraft}
                      disabled={!canUpdateConfig || config === null}
                      onChange={(event) => setDreamMinEventsDraft(event.target.value)}
                      aria-label={gt`Dream minimum events`}
                    />
                  </div>
                </div>

                <div className="flex justify-end border-t border-border/60 pt-3">
                  <Button
                    size="sm"
                    disabled={
                      !dreamTuningDirty ||
                      !dreamTuningValid ||
                      savingDreamTuning ||
                      !canUpdateConfig ||
                      config === null
                    }
                    onClick={() => void handleSaveDreamTuning()}
                  >
                    {savingDreamTuning ? <T>Saving...</T> : <T>Save Dream Tuning</T>}
                  </Button>
                </div>
              </section>

              {/* Event Inbox Inspector */}
              <section
                aria-label={gt`Event Inbox Inspector`}
                data-automation-section="inbox"
                className="flex flex-col gap-3 rounded-lg border border-border bg-background p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <InboxIcon className="size-4 text-muted-foreground" />
                    <h3 className="text-sm font-semibold text-foreground">
                      <T>Event Inbox Inspector</T>
                    </h3>
                    <Badge variant="secondary" size="sm">
                      {totalInboxEvents}
                    </Badge>
                  </div>

                  <div className="flex flex-wrap items-center gap-1">
                    {INBOX_STATUS_FILTERS.map((filter) => {
                      const count =
                        filter.value === "all" ? totalInboxEvents : inboxCounts[filter.value];
                      return (
                        <Button
                          key={filter.value}
                          size="micro"
                          variant={inboxFilter === filter.value ? "secondary" : "ghost"}
                          onClick={() => setInboxFilter(filter.value)}
                        >
                          {resolveMessage(filter.label)} ({count})
                        </Button>
                      );
                    })}
                  </div>
                </div>

                {visibleInboxEvents.length === 0 ? (
                  <p className="py-6 text-center text-xs text-muted-foreground">
                    {totalInboxEvents === 0 ? (
                      <T>No inbox events recorded yet.</T>
                    ) : inboxFilter !== "all" && inboxCounts[inboxFilter] > 0 ? (
                      <T>Events with this status are outside the recent snapshot window.</T>
                    ) : (
                      <T>No inbox events match this status filter.</T>
                    )}
                  </p>
                ) : (
                  <div className="flex flex-col gap-2">
                    {visibleInboxEvents.map((event) => {
                      const isExpanded = expandedEventIds.has(event.id);
                      const payloadRecord =
                        event.kind === "cross_project_message" &&
                        event.payload !== null &&
                        typeof event.payload === "object" &&
                        !Array.isArray(event.payload)
                          ? (event.payload as Readonly<Record<string, unknown>>)
                          : null;
                      const rawCrossProjectSource = payloadRecord?.sourceProjectTitle;
                      const crossProjectSource =
                        typeof rawCrossProjectSource === "string" &&
                        rawCrossProjectSource.trim().length > 0
                          ? rawCrossProjectSource.trim()
                          : null;
                      return (
                        <div
                          key={event.id}
                          data-inbox-event-id={event.id}
                          className="flex flex-col gap-2 rounded-md border border-border/70 bg-card px-3 py-2.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                              <Badge variant={inboxStatusBadgeVariant(event.status)} size="sm">
                                {event.status}
                              </Badge>
                              {event.kind === "cross_project_message" ? (
                                <>
                                  <Badge variant="info" size="sm">
                                    <T>Cross-project</T>
                                  </Badge>
                                  <span className="font-mono text-xs font-medium text-foreground">
                                    {event.kind}
                                  </span>
                                </>
                              ) : event.kind === "thread_awaiting_input" ? (
                                <Badge variant="warning" size="sm">
                                  {gt`Needs input`}
                                </Badge>
                              ) : (
                                <span className="font-mono text-xs font-medium text-foreground">
                                  {event.kind}
                                </span>
                              )}
                              {crossProjectSource ? (
                                <span className="text-xs text-muted-foreground">
                                  {gt`from ${{ source: crossProjectSource }}`}
                                </span>
                              ) : (
                                <Badge variant="outline" size="sm">
                                  {event.sourceId
                                    ? `${event.sourceType}:${event.sourceId}`
                                    : event.sourceType}
                                </Badge>
                              )}
                              <Badge variant="secondary" size="sm">
                                {`P${event.priority}`}
                              </Badge>
                              {event.coalescedIntoBatchId ? (
                                <Badge variant="info" size="sm" title={event.coalescedIntoBatchId}>
                                  {`batch:${event.coalescedIntoBatchId.slice(0, 8)}`}
                                </Badge>
                              ) : null}
                            </div>

                            <div className="flex shrink-0 items-center gap-2">
                              <span className="text-xs text-muted-foreground">
                                {formatHubTimestamp(event.createdAt, resolveMessage)}
                              </span>
                              <Button
                                size="micro"
                                variant="ghost"
                                onClick={() => handleToggleEventExpanded(event.id)}
                              >
                                {isExpanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
                                <T>Details</T>
                              </Button>
                            </div>
                          </div>

                          {isExpanded ? (
                            <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2 text-xs">
                              <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
                                {event.coalescedIntoBatchId ? (
                                  <span>
                                    <T>
                                      Batch ID:{" "}
                                      <Var>
                                        <code className="font-mono text-foreground">
                                          {event.coalescedIntoBatchId}
                                        </code>
                                      </Var>
                                    </T>
                                  </span>
                                ) : null}
                                {event.coordinatorRunId ? (
                                  <span>
                                    <T>
                                      Coordinator run:{" "}
                                      <Var>
                                        <code className="font-mono text-foreground">
                                          {event.coordinatorRunId}
                                        </code>
                                      </Var>
                                    </T>
                                  </span>
                                ) : null}
                                {event.dedupeKey ? (
                                  <span>
                                    <T>
                                      Dedupe key:{" "}
                                      <Var>
                                        <code className="font-mono text-foreground">
                                          {event.dedupeKey}
                                        </code>
                                      </Var>
                                    </T>
                                  </span>
                                ) : null}
                                {event.processedAt ? (
                                  <span>
                                    <T>
                                      Processed:{" "}
                                      <Var>
                                        {formatHubTimestamp(event.processedAt, resolveMessage)}
                                      </Var>
                                    </T>
                                  </span>
                                ) : null}
                              </div>
                              <pre className="max-h-48 overflow-auto rounded bg-muted/50 p-2 font-mono text-2xs text-foreground">
                                {formatInboxPayloadPreview(event.payload)}
                              </pre>
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            </div>
          ) : null}
        </section>
      </div>

      {/* Rich Manual Schedule Editor Dialog */}
      {editorState !== null ? (
        <AutomationEditorDialog
          key={editorState.editingTimer?.id ?? "new"}
          editingTimer={editorState.editingTimer}
          defaultTimeZone={inheritedTimeZone}
          hour12={hour12}
          canSave={editorState.editingTimer !== null ? canUpdateTimer : canCreateTimer}
          saving={savingTimer}
          onClose={() => setEditorState(null)}
          onSave={handleSaveAutomation}
        />
      ) : null}

      {/* Revert Dream Run Confirmation Dialog */}
      <AlertDialog
        open={pendingRevertRun !== null}
        onOpenChange={(open) => {
          if (!open && revertingDreamId === null) {
            setPendingRevertRun(null);
          }
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Revert Dream Run?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingRevertRun ? (
                <T>
                  This will restore memory files modified by this dream run (
                  <Var>{pendingRevertRun.changedPaths.join(", ") || pendingRevertRun.id}</Var>) to
                  their pre-dream revisions.
                </T>
              ) : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              render={
                <Button variant="ghost" disabled={revertingDreamId !== null}>
                  <T>Cancel</T>
                </Button>
              }
            />
            <Button
              variant="destructive"
              disabled={revertingDreamId !== null}
              onClick={() => void handleConfirmRevertDream()}
            >
              {revertingDreamId !== null ? <T>Reverting...</T> : <T>Revert Dream Run</T>}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </ScrollArea>
  );
}
