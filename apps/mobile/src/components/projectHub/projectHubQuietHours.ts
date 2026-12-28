import {
  buildQuietHoursPatch,
  type ProjectHubAttentionPolicyPatch,
  type ProjectHubQuietHours,
} from "@t3tools/contracts/projectHub";

export function formatQuietHour(hour: number): string {
  return `${String(Math.max(0, Math.min(23, Math.trunc(hour)))).padStart(2, "0")}:00`;
}

export function stepQuietHour(hour: number, delta: number): number {
  return (hour + delta + 24) % 24;
}

export function serializeQuietHours(quietHours: ProjectHubQuietHours | null | undefined): string {
  return JSON.stringify({
    enabled: quietHours?.enabled ?? false,
    startHour: quietHours?.startHour ?? 22,
    endHour: quietHours?.endHour ?? 7,
    timezone: quietHours?.timezone ?? "",
  });
}

export function buildMobileQuietHoursPatch(input: {
  readonly baseline?: ProjectHubQuietHours | null | undefined;
  readonly enabled: boolean;
  readonly startHour: number;
  readonly endHour: number;
  readonly timezoneDraft: string;
}): ProjectHubAttentionPolicyPatch | null {
  const quietHoursPatch = buildQuietHoursPatch({
    baseline: input.baseline,
    enabled: input.enabled,
    startHour: input.startHour,
    endHour: input.endHour,
    timezoneDraft: input.timezoneDraft,
  });
  if (quietHoursPatch === null || Object.keys(quietHoursPatch).length === 0) {
    return null;
  }
  return {
    quietHours: quietHoursPatch,
  };
}
