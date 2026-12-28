import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubSummary, ProjectOutboxUrgentAlert } from "@t3tools/contracts/projectHub";

export type ProjectHubAlertLevel = "attention" | "urgent";

export interface ProjectHubAlertEntry {
  readonly environmentId: EnvironmentId;
  readonly key: string;
  readonly projectId: ProjectId;
  readonly level: ProjectHubAlertLevel;
  readonly alert: ProjectOutboxUrgentAlert;
  /** Stands in for unread alerts of this level the server did not preview; `alert` is synthetic. */
  readonly overflow: boolean;
}

export interface ProjectHubAlertObservation {
  /** Alerts delivered since this client last looked; notify these. */
  readonly fresh: ReadonlyArray<ProjectHubAlertEntry>;
  /** Alerts this client can no longer confirm unread; clear these. */
  readonly retired: ReadonlyArray<ProjectHubAlertEntry>;
}

interface AlertPosition {
  readonly ms: number;
  readonly seq: number | null;
  readonly id: string;
}

interface EnvironmentAlertState {
  /** Preview keys per Hub from its last enabled summary. */
  readonly seen: Map<ProjectId, ReadonlySet<string>>;
  /** Oldest preview of a list the server truncated; anything at or below it was hidden, not new. */
  readonly floors: Map<string, AlertPosition>;
  readonly unreadCounts: Map<string, number>;
  active: Map<string, ProjectHubAlertEntry>;
}

export const projectHubAlertKey = (projectId: ProjectId, alertId: string): string =>
  `${projectId}:${alertId}`;

const position = (alert: ProjectOutboxUrgentAlert): AlertPosition => {
  const delivered = alert.deliveredAt === null ? Number.NaN : Date.parse(alert.deliveredAt);
  const created = Date.parse(alert.createdAt);
  return {
    ms: Number.isFinite(delivered) ? delivered : Number.isFinite(created) ? created : 0,
    seq: typeof alert.seq === "number" && Number.isFinite(alert.seq) ? alert.seq : null,
    id: alert.id,
  };
};

/** The server's preview order: delivery time, then insert order. */
const compareServerOrder = (a: AlertPosition, b: AlertPosition): number => {
  if (a.ms !== b.ms) return a.ms - b.ms;
  if (a.seq !== null && b.seq !== null && a.seq !== b.seq) return a.seq - b.seq;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

const summaryLists = (summary: ProjectHubSummary) =>
  [
    {
      level: "urgent" as const,
      alerts: summary.unreadUrgentOutbox,
      unreadCount: summary.urgentUnreadCount,
    },
    {
      level: "attention" as const,
      alerts: summary.unreadAttentionOutbox ?? [],
      unreadCount: summary.attentionUnreadCount ?? summary.unreadAttentionOutbox?.length ?? 0,
    },
  ] as const;

/**
 * New means its Hub's last summary did not preview it, so timestamps never suppress across Hubs.
 * An alert clears once it leaves the preview (early beats stale); one overflow entry per list
 * stands in for unread alerts that may hide past the cap. A disconnect keeps what was seen.
 */
export function createProjectHubAlertTracker() {
  const stateByEnvironment = new Map<EnvironmentId, EnvironmentAlertState>();

  return {
    observe(
      environmentId: EnvironmentId,
      summaries: ReadonlyArray<ProjectHubSummary>,
    ): ProjectHubAlertObservation {
      const existing = stateByEnvironment.get(environmentId);
      const state: EnvironmentAlertState = existing ?? {
        seen: new Map(),
        floors: new Map(),
        unreadCounts: new Map(),
        active: new Map(),
      };

      const fresh: Array<ProjectHubAlertEntry> = [];
      const nextActive = new Map<string, ProjectHubAlertEntry>();

      for (const summary of summaries) {
        if (!summary.enabled) continue;
        const { projectId } = summary;
        const seen = state.seen.get(projectId) ?? new Set<string>();
        const previewed = new Set<string>();
        for (const { level, alerts, unreadCount } of summaryLists(summary)) {
          const listKey = `${projectId}:${level}`;
          const floor = state.floors.get(listKey);
          let oldest: { at: AlertPosition; fresh: boolean } | undefined;
          let freshInList = 0;
          for (const alert of alerts) {
            const key = projectHubAlertKey(projectId, alert.id);
            if (nextActive.has(key)) continue;
            const entry: ProjectHubAlertEntry = {
              environmentId,
              key,
              projectId,
              level,
              alert,
              overflow: false,
            };
            const at = position(alert);
            const isFresh =
              existing !== undefined &&
              !seen.has(key) &&
              (floor === undefined || compareServerOrder(at, floor) > 0);
            nextActive.set(key, entry);
            previewed.add(key);
            if (isFresh) {
              fresh.push(entry);
              freshInList += 1;
            }
            if (oldest === undefined || compareServerOrder(at, oldest.at) < 0) {
              oldest = { at, fresh: isFresh };
            }
          }

          const previousCount = state.unreadCounts.get(listKey);
          state.unreadCounts.set(listKey, unreadCount);
          if (oldest === undefined || unreadCount <= alerts.length) continue;
          if (floor === undefined || compareServerOrder(oldest.at, floor) > 0) {
            state.floors.set(listKey, oldest.at);
          }
          const overflowKey = projectHubAlertKey(projectId, `overflow:${level}`);
          const previousOverflow = state.active.get(overflowKey);
          const newest = alerts.reduce((a, b) =>
            compareServerOrder(position(a), position(b)) >= 0 ? a : b,
          );
          const overflow: ProjectHubAlertEntry = {
            environmentId,
            key: overflowKey,
            projectId,
            level,
            alert: { ...newest, id: `overflow:${level}`, title: "", body: "" },
            overflow: true,
          };
          // The window turned over at once, or the count grew by more than what is previewed.
          const mayHideNew =
            existing !== undefined &&
            (oldest.fresh ||
              (previousCount !== undefined && unreadCount - previousCount > freshInList));
          if (mayHideNew) {
            nextActive.set(overflowKey, overflow);
            fresh.push(overflow);
          } else if (previousOverflow !== undefined) {
            nextActive.set(overflowKey, previousOverflow);
          }
        }
        state.seen.set(projectId, previewed);
      }

      const retired = [...state.active].flatMap(([key, entry]) =>
        nextActive.has(key) ? [] : [entry],
      );
      state.active = nextActive;
      stateByEnvironment.set(environmentId, state);
      return { fresh, retired };
    },

    isActive(environmentId: EnvironmentId, key: string): boolean {
      return stateByEnvironment.get(environmentId)?.active.has(key) ?? false;
    },

    /** Forgets what is on screen for an environment but keeps what it saw for the reconnect. */
    disconnect(environmentId: EnvironmentId): ReadonlyArray<ProjectHubAlertEntry> {
      const state = stateByEnvironment.get(environmentId);
      if (!state) return [];
      const active = [...state.active.values()];
      state.active = new Map();
      return active;
    },

    clear(): ReadonlyArray<ProjectHubAlertEntry> {
      const active = [...stateByEnvironment.values()].flatMap((state) => [
        ...state.active.values(),
      ]);
      stateByEnvironment.clear();
      return active;
    },
  };
}
