import { useAtomValue } from "@effect/atom-react";
import { DateTimePicker } from "@expo/ui/community/datetime-picker";
import {
  AUTOMATION_ALL_WEEKDAYS,
  AUTOMATION_BUSINESS_WEEKDAYS,
  AUTOMATION_INTERVAL_UNIT_LABELS,
  AUTOMATION_WEEKDAY_ORDER,
  automationDraftRunAt,
  buildAutomationScheduleFromDraft,
  createEmptyAutomationDraft,
  formatAutomationScheduleError,
  formatAutomationScheduleSummary,
  formatAutomationTime,
  formatAutomationWeekdayShort,
  formatNextFireRelative,
  formatWallClockTime,
  isEveryDaySelection,
  isSystemManagedHubTimer,
  isWeekdaysSelection,
  planAutomationSave,
  timerToAutomationDraft,
  toDateTimeLocalInputValue,
  toggleWeekday,
  type AutomationEditorDraft,
  type AutomationIntervalUnit,
  type AutomationSavePlan,
  type AutomationTimeFormat,
} from "@t3tools/client-runtime/project-hub-automation-schedule";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubSnapshot, ProjectHubTimer } from "@t3tools/contracts/projectHub";
import { T, useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";

import { useSystem24HourClock } from "../../features/threads/useMessageTimeFormatter";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useNowMinuteMs } from "../../lib/clock";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../ui/AppText";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import * as Dialog from "../ui/Dialog";
import { SegmentedControl } from "../ui/SegmentedControl";
import { Sheet } from "../ui/Sheet";
import { ThemedSwitch } from "../ui/ThemedSwitch";

const INTERVAL_UNITS: ReadonlyArray<AutomationIntervalUnit> = ["minutes", "hours", "days"];

type AutomationSaveRequest = Extract<AutomationSavePlan, { readonly type: "create" | "update" }>;

// Native pickers read local hours, and 2000-01-01 has no DST change in any zone, unlike today.
function timePickerValue(timeOfDay: string): Date {
  const [hours, minutes] = timeOfDay.split(":").map(Number);
  const time = new Date(2000, 0, 1);
  time.setHours(Number.isInteger(hours) ? hours! : 9, Number.isInteger(minutes) ? minutes! : 0);
  return time;
}

function Field(props: { readonly label: string; readonly children: ReactNode }) {
  return (
    <View className="gap-1.5">
      <Text textRole="caption" className="font-t3-medium text-foreground-muted">
        {props.label}
      </Text>
      {props.children}
    </View>
  );
}

function PickerRow(props: {
  readonly label: string;
  readonly value: string;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${props.label}, ${props.value}`}
      onPress={props.onPress}
      className="min-h-12 flex-row items-center justify-between gap-3 rounded-2xl border border-input-border bg-input px-3.5 py-2.5 active:opacity-70"
    >
      <Text textRole="footnote" className="text-foreground-muted">
        {props.label}
      </Text>
      <Text textRole="footnote" className="font-t3-medium text-foreground">
        {props.value}
      </Text>
    </Pressable>
  );
}

function AutomationEditorSheet(props: {
  readonly timer: ProjectHubTimer | null;
  readonly defaultTimeZone: string;
  readonly timeFormat: AutomationTimeFormat;
  readonly is24Hour: boolean | undefined;
  readonly canSave: boolean;
  readonly saving: boolean;
  readonly onClose: () => void;
  readonly onSave: (plan: AutomationSaveRequest) => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const { timeFormat } = props;
  const locale = timeFormat.locale;
  const [draft, setDraft] = useState<AutomationEditorDraft>(() =>
    props.timer !== null
      ? timerToAutomationDraft(props.timer)
      : createEmptyAutomationDraft({ defaultTimeZone: props.defaultTimeZone }),
  );
  const [openPicker, setOpenPicker] = useState<"time" | "run-date" | "run-time" | null>(null);
  const [pastRunAt, setPastRunAt] = useState<string | null>(null);

  const scheduleResult = buildAutomationScheduleFromDraft(draft);
  const canSubmit =
    props.canSave && !props.saving && draft.title.trim().length > 0 && scheduleResult.ok;
  // The past-time error stays until the date or time it was raised for changes.
  const scheduleError = !scheduleResult.ok
    ? scheduleResult.error
    : scheduleResult.schedule.type === "once" && scheduleResult.schedule.runAt === pastRunAt
      ? "run_at_in_past"
      : null;
  // Opens on the saved instant, so confirming the same minute cannot move it.
  const runAt = automationDraftRunAt(draft);
  // Android's picker draws the clock it is told to; iOS follows the device.
  const pickerClock = props.is24Hour === undefined ? {} : { is24Hour: props.is24Hour };
  const togglePicker = (picker: NonNullable<typeof openPicker>) =>
    setOpenPicker((current) => (current === picker ? null : picker));
  // Android shows a dialog that closes on pick; iOS stays inline.
  const closePickerOnAndroid = () => {
    if (Platform.OS === "android") setOpenPicker(null);
  };

  return (
    <Sheet
      title={props.timer !== null ? gt`Edit automation` : gt`New automation`}
      dismissDisabled={props.saving}
      onClose={props.onClose}
    >
      <ScrollView
        className="flex-1 bg-sheet"
        contentContainerClassName="gap-4 px-4 py-4 pb-12"
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
      >
        <Field label={gt({ context: "automation name field" })`Title`}>
          <AppTextInput
            accessibilityLabel={gt`Automation title`}
            value={draft.title}
            onChangeText={(value) => setDraft((current) => ({ ...current, title: value }))}
            placeholder={gt`e.g. Daily PR triage`}
          />
        </Field>

        <Field label={gt`Prompt instructions`}>
          <AppTextInput
            accessibilityLabel={gt`Automation instructions`}
            multiline
            numberOfLines={3}
            value={draft.promptHint}
            onChangeText={(value) => setDraft((current) => ({ ...current, promptHint: value }))}
            placeholder={gt`What should the coordinator check or do when this runs?`}
            textAlignVertical="top"
            className="min-h-24"
          />
        </Field>

        <Field label={gt({ context: "noun, section heading" })`Schedule`}>
          <SegmentedControl
            options={[
              { value: "fixed_time", label: gt`At a time` },
              { value: "interval", label: gt`Interval` },
              { value: "once", label: gt({ context: "one-time schedule option" })`Once` },
            ]}
            selected={draft.mode}
            onSelect={(mode) => {
              setOpenPicker(null);
              setDraft((current) => ({ ...current, mode }));
            }}
          />
        </Field>

        {draft.mode === "fixed_time" ? (
          <>
            <PickerRow
              label={gt({ context: "time of day" })`Time`}
              value={formatWallClockTime(draft.timeOfDay, timeFormat)}
              onPress={() => togglePicker("time")}
            />
            {openPicker === "time" ? (
              <DateTimePicker
                value={timePickerValue(draft.timeOfDay)}
                mode="time"
                display={Platform.OS === "ios" ? "spinner" : "default"}
                {...pickerClock}
                onDismiss={() => setOpenPicker(null)}
                onValueChange={(_, selected) => {
                  closePickerOnAndroid();
                  setDraft((current) => ({
                    ...current,
                    timeOfDay: toDateTimeLocalInputValue(selected).slice(11),
                  }));
                }}
              />
            ) : null}

            <Field label={gt({ context: "which days an automation runs" })`Days`}>
              <View className="flex-row flex-wrap gap-1.5">
                <Chip
                  label={gt`Every day`}
                  size="small"
                  selected={isEveryDaySelection(draft.weekdays)}
                  onPress={() =>
                    setDraft((current) => ({ ...current, weekdays: [...AUTOMATION_ALL_WEEKDAYS] }))
                  }
                />
                <Chip
                  label={gt`Weekdays`}
                  size="small"
                  selected={isWeekdaysSelection(draft.weekdays)}
                  onPress={() =>
                    setDraft((current) => ({
                      ...current,
                      weekdays: [...AUTOMATION_BUSINESS_WEEKDAYS],
                    }))
                  }
                />
              </View>
              <View className="flex-row flex-wrap gap-1.5">
                {AUTOMATION_WEEKDAY_ORDER.map((day) => (
                  <Chip
                    key={day}
                    label={formatAutomationWeekdayShort(day, locale)}
                    size="small"
                    selected={draft.weekdays.includes(day)}
                    onPress={() =>
                      setDraft((current) => {
                        const weekdays = toggleWeekday(current.weekdays, day);
                        return weekdays.length === 0 ? current : { ...current, weekdays };
                      })
                    }
                  />
                ))}
              </View>
            </Field>

            <Field label={gt`Timezone`}>
              <AppTextInput
                accessibilityLabel={gt`Timezone`}
                value={draft.timezone}
                onChangeText={(value) => setDraft((current) => ({ ...current, timezone: value }))}
                placeholder={props.defaultTimeZone || gt`Server local`}
                autoCapitalize="none"
                autoCorrect={false}
              />
            </Field>
          </>
        ) : draft.mode === "interval" ? (
          <Field label={gt`Run every`}>
            <View className="flex-row flex-wrap items-center gap-2">
              <AppTextInput
                accessibilityLabel={gt`Interval count`}
                value={draft.intervalValue}
                onChangeText={(value) =>
                  setDraft((current) => ({ ...current, intervalValue: value }))
                }
                keyboardType="number-pad"
                className="w-24"
              />
              {INTERVAL_UNITS.map((unit) => (
                <Chip
                  key={unit}
                  label={resolveMessage(AUTOMATION_INTERVAL_UNIT_LABELS[unit])}
                  size="small"
                  selected={draft.intervalUnit === unit}
                  onPress={() => setDraft((current) => ({ ...current, intervalUnit: unit }))}
                />
              ))}
            </View>
          </Field>
        ) : (
          (["run-date", "run-time"] as const).map((picker) => (
            <View key={picker} className="gap-2">
              <PickerRow
                label={picker === "run-date" ? gt`Date` : gt({ context: "time of day" })`Time`}
                value={
                  runAt === null
                    ? ""
                    : picker === "run-date"
                      ? runAt.toLocaleDateString(locale, {
                          month: "short",
                          day: "numeric",
                          year: "numeric",
                        })
                      : formatAutomationTime(runAt, timeFormat)
                }
                onPress={() => togglePicker(picker)}
              />
              {openPicker === picker ? (
                <DateTimePicker
                  value={runAt ?? new Date()}
                  mode={picker === "run-date" ? "date" : "time"}
                  display={Platform.OS === "ios" ? "spinner" : "default"}
                  {...pickerClock}
                  onDismiss={() => setOpenPicker(null)}
                  onValueChange={(_, selected) => {
                    closePickerOnAndroid();
                    setDraft((current) => ({
                      ...current,
                      runAtLocal: toDateTimeLocalInputValue(selected),
                    }));
                  }}
                />
              ) : null}
            </View>
          ))
        )}

        <Text
          textRole="caption"
          className={scheduleError === null ? "text-foreground-muted" : "text-danger-foreground"}
        >
          {scheduleError !== null
            ? formatAutomationScheduleError(scheduleError, resolveMessage)
            : scheduleResult.ok
              ? formatAutomationScheduleSummary(scheduleResult.schedule, {
                  ...timeFormat,
                  resolve: resolveMessage,
                })
              : null}
        </Text>

        <Button
          label={props.timer !== null ? gt`Save automation` : gt`Create automation`}
          tone="primary"
          fullWidth
          disabled={!canSubmit}
          loading={props.saving}
          onPress={() => {
            if (!canSubmit || !scheduleResult.ok) return;
            const { schedule } = scheduleResult;
            const plan = planAutomationSave({ timer: props.timer, draft, schedule });
            if (plan.type === "rejected") {
              setPastRunAt(schedule.type === "once" ? schedule.runAt : null);
            } else if (plan.type === "unchanged") {
              props.onClose();
            } else {
              props.onSave(plan);
            }
          }}
        />
      </ScrollView>
    </Sheet>
  );
}

export function ProjectHubAutomationsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly snapshot: ProjectHubSnapshot;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const locale = useFormattingLocale();
  const is24Hour = useSystem24HourClock();
  const timeFormat: AutomationTimeFormat = {
    locale,
    hour12: is24Hour === undefined ? undefined : !is24Hour,
  };
  const nowMs = useNowMinuteMs();
  const { environmentId, projectId, snapshot } = props;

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

  const [editor, setEditor] = useState<{ readonly timer: ProjectHubTimer | null } | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyTimerId, setBusyTimerId] = useState<string | null>(null);

  // Dream timers belong to Dreaming, and a one-time automation that fired or was canceled is done.
  const timers = snapshot.timers.filter(
    (timer) => timer.kind !== "dream" && (timer.enabled || timer.schedule.type !== "once"),
  );
  const defaultTimeZone =
    snapshot.config?.attentionPolicy.quietHours?.timezone ?? snapshot.serverTimeZone ?? "";

  const handleSetEnabled = async (timer: ProjectHubTimer, enabled: boolean) => {
    if (enabled ? !canResumeTimer : !canCancelTimer) return;
    setBusyTimerId(timer.id);
    const input = { projectId, timerId: timer.id };
    const result = enabled
      ? await resumeTimer({ environmentId, input })
      : await cancelTimer({ environmentId, input });
    setBusyTimerId(null);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Could not update automation`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleSave = async (plan: AutomationSaveRequest) => {
    if (plan.type === "create" ? !canCreateTimer : !canUpdateTimer) return;
    setSaving(true);
    const result =
      plan.type === "create"
        ? await createTimer({ environmentId, input: { projectId, ...plan.input } })
        : await updateTimer({
            environmentId,
            input: { projectId, timerId: plan.timerId, ...plan.changes },
          });
    setSaving(false);
    if (result._tag === "Success") {
      setEditor(null);
    } else {
      Dialog.alert(
        plan.type === "create"
          ? gt`Failed to schedule automation`
          : gt`Failed to update automation`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  return (
    <View className="gap-3 rounded-2xl border border-border-subtle bg-card p-4">
      <View className="flex-row items-center justify-between gap-2">
        <View className="flex-row items-center gap-2">
          <SymbolView name="clock" size={16} tintColorClassName="accent-foreground" />
          <Text textRole="footnote" className="font-t3-semibold text-foreground">
            <T>Scheduled Automations</T>
          </Text>
        </View>
        {canCreateTimer && snapshot.config !== null ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`New automation`}
            onPress={() => setEditor({ timer: null })}
            className="flex-row items-center gap-1 rounded-full bg-subtle px-2.5 py-1 active:opacity-70"
          >
            <SymbolView name="plus" size={12} tintColorClassName="accent-foreground-muted" />
            <Text textRole="caption" className="font-t3-medium text-foreground-muted">
              <T context="button, creates an automation">New</T>
            </Text>
          </Pressable>
        ) : null}
      </View>

      {timers.length === 0 ? (
        <Text textRole="footnote" className="text-foreground-muted">
          <T>
            Schedule recurring checks, daily summaries, or one-time follow-ups for this project.
          </T>
        </Text>
      ) : (
        <View className="rounded-xl border border-border-subtle bg-screen">
          {timers.map((timer, index) => {
            const busy = busyTimerId === timer.id;
            const editable = timer.enabled && canUpdateTimer && !isSystemManagedHubTimer(timer);
            const summary = formatAutomationScheduleSummary(timer.schedule, {
              ...timeFormat,
              resolve: resolveMessage,
            });
            const status = !timer.enabled
              ? gt({ context: "automation status" })`Paused`
              : timer.nextFireAt
                ? gt`Next run ${{ when: formatNextFireRelative(timer.nextFireAt, nowMs, resolveMessage) }}`
                : gt`Not scheduled`;
            return (
              <View
                key={timer.id}
                className={
                  index > 0
                    ? "flex-row items-center gap-3 border-t border-border-subtle px-3 py-2.5"
                    : "flex-row items-center gap-3 px-3 py-2.5"
                }
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Edit automation ${{ title: timer.title }}`}
                  disabled={!editable || busy}
                  onPress={() => setEditor({ timer })}
                  className="min-w-0 flex-1 gap-0.5 active:opacity-70"
                >
                  <Text
                    textRole="footnote"
                    numberOfLines={1}
                    className={
                      timer.enabled
                        ? "font-t3-medium text-foreground"
                        : "font-t3-medium text-foreground-muted"
                    }
                  >
                    {timer.title}
                  </Text>
                  <Text textRole="caption" className="text-foreground-muted">
                    {`${summary} · ${status}`}
                  </Text>
                </Pressable>
                {timer.schedule.type === "once" ? (
                  // A canceled one-time automation cannot resume, so it gets no switch.
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Cancel automation ${{ title: timer.title }}`}
                    disabled={!canCancelTimer || busy}
                    onPress={() => void handleSetEnabled(timer, false)}
                    className="rounded-full bg-subtle p-1.5 active:opacity-70"
                  >
                    <SymbolView
                      name="xmark"
                      size={12}
                      tintColorClassName="accent-foreground-muted"
                    />
                  </Pressable>
                ) : (
                  <ThemedSwitch
                    accessibilityLabel={gt`Enable ${{ title: timer.title }}`}
                    value={timer.enabled}
                    disabled={busy || (timer.enabled ? !canCancelTimer : !canResumeTimer)}
                    onValueChange={(enabled) => void handleSetEnabled(timer, enabled)}
                  />
                )}
              </View>
            );
          })}
        </View>
      )}

      {editor !== null ? (
        <AutomationEditorSheet
          key={editor.timer?.id ?? "new"}
          timer={editor.timer}
          defaultTimeZone={defaultTimeZone}
          timeFormat={timeFormat}
          is24Hour={is24Hour}
          canSave={editor.timer !== null ? canUpdateTimer : canCreateTimer}
          saving={saving}
          onClose={() => setEditor(null)}
          onSave={(plan) => void handleSave(plan)}
        />
      ) : null}
    </View>
  );
}
