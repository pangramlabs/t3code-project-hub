import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";

export interface NewTaskDraftOriginHub {
  readonly environmentId: string;
  readonly projectId: string;
  readonly remoteEnvironmentLabel?: string;
}

export type NewTaskDraftRouteParams = {
  readonly requestId?: string;
  readonly environmentId?: string | string[];
  readonly projectId?: string | string[];
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
  readonly title?: string | string[];
  readonly cloning?: string | string[];
  readonly draftId?: string | string[];
  readonly incomingShareId?: string | string[];
  /** The group the new thread joins, when the draft starts from a group heading. */
  readonly group?: ThreadGroup;
  /** Originating Project Hub when launched via the Hub `+` remote machine picker. */
  readonly originHub?: NewTaskDraftOriginHub;
};

export function isDraftThreadRoute(
  route:
    | {
        readonly name: string;
        readonly params?: object;
      }
    | undefined,
) {
  return (
    route?.name === "Thread" && Boolean((route.params as { draft?: unknown } | undefined)?.draft)
  );
}

export function submittedThreadParams(environmentId: string, threadId: string) {
  return { draft: undefined, environmentId, threadId };
}

export function draftRouteIdentity(draft: NewTaskDraftRouteParams): string {
  const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
  return JSON.stringify([
    draft.requestId,
    first(draft.draftId),
    first(draft.environmentId),
    first(draft.projectId),
    draft.branch ?? null,
    draft.worktreePath ?? null,
    first(draft.incomingShareId),
    draft.group?.id ?? null,
    draft.originHub ? `${draft.originHub.environmentId}:${draft.originHub.projectId}` : null,
  ]);
}
