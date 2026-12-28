import type { ProjectHubCatchUpBrief } from "@t3tools/contracts/projectHub";

export interface ProjectHubCatchUpState {
  readonly brief: ProjectHubCatchUpBrief | null;
  readonly autoFocusedGeneratedAt: string | null;
}

export type ProjectHubVisitAckOutcome =
  | { readonly ok: true; readonly brief: ProjectHubCatchUpBrief | null }
  | { readonly ok: false };

export interface ProjectHubBriefDismissOutcome {
  readonly ok: boolean;
}

const EMPTY_STATE: ProjectHubCatchUpState = {
  brief: null,
  autoFocusedGeneratedAt: null,
};

interface ActiveDismissState {
  readonly version: number;
  readonly previousState: ProjectHubCatchUpState;
  skippedVisitBrief: ProjectHubCatchUpBrief | null;
}

interface CatchUpEntry {
  state: ProjectHubCatchUpState;
  version: number;
  pendingVisits: number;
  inFlightVisit: Promise<ProjectHubVisitAckOutcome> | null;
  inFlightDismiss: Promise<ProjectHubBriefDismissOutcome> | null;
  activeDismiss: ActiveDismissState | null;
  listeners: Set<() => void>;
}

const entries = new Map<string, CatchUpEntry>();

function getOrCreateEntry(visitKey: string): CatchUpEntry {
  let entry = entries.get(visitKey);
  if (entry === undefined) {
    entry = {
      state: EMPTY_STATE,
      version: 0,
      pendingVisits: 0,
      inFlightVisit: null,
      inFlightDismiss: null,
      activeDismiss: null,
      listeners: new Set(),
    };
    entries.set(visitKey, entry);
  }
  return entry;
}

function notify(entry: CatchUpEntry): void {
  for (const listener of entry.listeners) {
    listener();
  }
}

function cleanupIfIdle(visitKey: string, entry: CatchUpEntry): void {
  if (
    entry.listeners.size === 0 &&
    entry.pendingVisits === 0 &&
    entry.inFlightVisit === null &&
    entry.inFlightDismiss === null &&
    entry.state.brief === null &&
    entry.state.autoFocusedGeneratedAt === null
  ) {
    entries.delete(visitKey);
  }
}

export function getProjectHubCatchUpState(visitKey: string): ProjectHubCatchUpState {
  return entries.get(visitKey)?.state ?? EMPTY_STATE;
}

export function subscribeProjectHubCatchUp(visitKey: string, listener: () => void): () => void {
  const entry = getOrCreateEntry(visitKey);
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
    cleanupIfIdle(visitKey, entry);
  };
}

export function acknowledgeProjectHubVisit(
  visitKey: string,
  runAcknowledge: () => Promise<ProjectHubVisitAckOutcome>,
): Promise<ProjectHubVisitAckOutcome> {
  const entry = getOrCreateEntry(visitKey);
  if (entry.inFlightVisit !== null) {
    return entry.inFlightVisit;
  }

  entry.pendingVisits += 1;

  const runVisit = async (): Promise<ProjectHubVisitAckOutcome> => {
    while (entry.inFlightDismiss !== null) {
      await entry.inFlightDismiss;
    }
    const startVersion = entry.version;
    let outcome: ProjectHubVisitAckOutcome;
    try {
      outcome = await runAcknowledge();
    } catch {
      outcome = { ok: false };
    }

    if (entry.version === startVersion) {
      if (outcome.ok) {
        if (outcome.brief !== null) {
          const sameBrief =
            entry.state.brief !== null &&
            entry.state.brief.generatedAt === outcome.brief.generatedAt;
          const nextAutoFocused =
            entry.state.autoFocusedGeneratedAt === outcome.brief.generatedAt
              ? entry.state.autoFocusedGeneratedAt
              : null;
          if (!sameBrief || entry.state.autoFocusedGeneratedAt !== nextAutoFocused) {
            entry.state = {
              brief: outcome.brief,
              autoFocusedGeneratedAt: nextAutoFocused,
            };
            notify(entry);
          }
        } else if (entry.state.brief !== null || entry.state.autoFocusedGeneratedAt !== null) {
          entry.state = EMPTY_STATE;
          notify(entry);
        }
      }
    } else if (
      outcome.ok &&
      outcome.brief !== null &&
      entry.activeDismiss !== null &&
      entry.activeDismiss.previousState.brief === null
    ) {
      entry.activeDismiss.skippedVisitBrief = outcome.brief;
    }

    return outcome;
  };

  const promise = runVisit().finally(() => {
    entry.pendingVisits -= 1;
    if (entry.inFlightVisit === promise) {
      entry.inFlightVisit = null;
    }
    cleanupIfIdle(visitKey, entry);
  });

  entry.inFlightVisit = promise;
  return promise;
}

export function markProjectHubCatchUpBriefAutoFocused(visitKey: string, generatedAt: string): void {
  const entry = entries.get(visitKey);
  if (
    entry === undefined ||
    entry.state.brief === null ||
    entry.state.brief.generatedAt !== generatedAt ||
    entry.state.autoFocusedGeneratedAt === generatedAt
  ) {
    return;
  }
  entry.state = {
    ...entry.state,
    autoFocusedGeneratedAt: generatedAt,
  };
  notify(entry);
}

export function dismissProjectHubCatchUpBrief(
  visitKey: string,
  runDismiss?: () => Promise<ProjectHubBriefDismissOutcome>,
): Promise<ProjectHubBriefDismissOutcome> {
  if (runDismiss === undefined) {
    const entry = entries.get(visitKey);
    if (entry === undefined) {
      return Promise.resolve({ ok: true });
    }
    entry.version += 1;
    entry.inFlightVisit = null;
    const hadState = entry.state.brief !== null || entry.state.autoFocusedGeneratedAt !== null;
    entry.state = EMPTY_STATE;
    if (hadState) {
      notify(entry);
    }
    cleanupIfIdle(visitKey, entry);
    return Promise.resolve({ ok: true });
  }

  const entry = getOrCreateEntry(visitKey);
  if (entry.inFlightDismiss !== null) {
    return entry.inFlightDismiss;
  }

  const previousState = entry.state;
  const dismissVersion = entry.version + 1;
  entry.version = dismissVersion;
  entry.inFlightVisit = null;
  const activeDismiss: ActiveDismissState = {
    version: dismissVersion,
    previousState,
    skippedVisitBrief: null,
  };
  entry.activeDismiss = activeDismiss;

  const hadState = entry.state.brief !== null || entry.state.autoFocusedGeneratedAt !== null;
  entry.state = EMPTY_STATE;
  if (hadState) {
    notify(entry);
  }

  const executeDismiss = async (): Promise<ProjectHubBriefDismissOutcome> => {
    let outcome: ProjectHubBriefDismissOutcome;
    try {
      outcome = await runDismiss();
    } catch {
      outcome = { ok: false };
    }

    if (!outcome.ok && entry.version === dismissVersion) {
      const restoredState: ProjectHubCatchUpState =
        activeDismiss.previousState.brief !== null
          ? activeDismiss.previousState
          : activeDismiss.skippedVisitBrief !== null
            ? { brief: activeDismiss.skippedVisitBrief, autoFocusedGeneratedAt: null }
            : EMPTY_STATE;
      if (
        restoredState.brief !== entry.state.brief ||
        restoredState.autoFocusedGeneratedAt !== entry.state.autoFocusedGeneratedAt
      ) {
        entry.state = restoredState;
        notify(entry);
      }
    }

    return outcome;
  };

  const promise = executeDismiss().finally(() => {
    if (entry.inFlightDismiss === promise) {
      entry.inFlightDismiss = null;
    }
    if (entry.activeDismiss === activeDismiss) {
      entry.activeDismiss = null;
    }
    cleanupIfIdle(visitKey, entry);
  });

  entry.inFlightDismiss = promise;
  return promise;
}

export function resetProjectHubCatchUpStoreForTests(): void {
  entries.clear();
}
