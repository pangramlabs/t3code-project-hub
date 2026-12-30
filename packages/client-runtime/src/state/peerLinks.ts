import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isMovedThreadId,
  linkOriginIsFenced,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  PeerLinkError,
  type PeerLinkSummary,
  type PeerLinkTestResult,
  type PeerLinkThreadInput,
} from "@t3tools/contracts/peerLink";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource, msg, type M } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  lazyScopedThreadKeySet,
  parseScopedThreadKey,
  scopeThreadRef,
} from "../environment/scoped.ts";
import { errorDisplayMessage } from "../errors/translatable.ts";
import {
  followLinkedThread,
  keepLinkedThreadView,
  type LinkedThreadView,
} from "../linkedThread.ts";
import { isRpcClientError, request, subscribe } from "../rpc/client.ts";
import { type EnvironmentCatalogState, environmentTurnedOff } from "./connections.ts";
import { type EnvironmentThreadShell, threadRuntimeIsActive } from "./models.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  followStreamInEnvironment,
  isEnvironmentRpcUnavailable,
  squashAtomCommandFailure,
} from "./runtime.ts";

/** The environment a client reads through, and the linked environment's thread it reads. */
export interface LinkedThreadViewTarget {
  readonly environmentId: EnvironmentId;
  readonly input: PeerLinkThreadInput;
}

const threadViewKey = ({ environmentId, input }: LinkedThreadViewTarget) =>
  JSON.stringify({
    environmentId,
    input: { environmentId: input.environmentId, threadId: input.threadId },
  });

/** Explicit per-link state machine for on-demand `peerLinks.test` probes. */
export type PeerLinkTestState =
  | { readonly status: "idle" }
  | { readonly status: "testing"; readonly attempt: number }
  | { readonly status: "done"; readonly result: PeerLinkTestResult }
  | {
      readonly status: "error";
      readonly unsupported: boolean;
      readonly error: unknown;
    };

const IDLE_PEER_LINK_TEST_STATE: PeerLinkTestState = { status: "idle" };

const peerLinkTestStateKey = (environmentId: EnvironmentId, targetEnvironmentId: EnvironmentId) =>
  JSON.stringify([environmentId, targetEnvironmentId]);

const isPeerLinkError = Schema.is(PeerLinkError);
const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);

function extractErrorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    return error.message;
  }
  return String(error);
}

/**
 * Detects RPC failures from older servers that do not implement `peerLinks.test`, while leaving
 * transport drops, auth failures, and real `PeerLinkError`s classified as normal errors.
 */
export function isPeerLinkTestUnsupportedCause(cause: Cause.Cause<unknown>): boolean {
  if (Cause.hasInterruptsOnly(cause)) return false;
  const error = squashAtomCommandFailure({ cause });
  if (
    isPeerLinkError(error) ||
    isEnvironmentAuthorizationError(error) ||
    isEnvironmentRpcUnavailable(error)
  ) {
    return false;
  }
  if (isRpcClientError(error)) {
    if (error.reason._tag !== "RpcClientDefect") return false;
    const reason = error.reason as { readonly message?: unknown; readonly cause?: unknown };
    const detail =
      `${extractErrorText(error.message)} ${extractErrorText(reason.message ?? "")} ${extractErrorText(reason.cause ?? "")}`.toLowerCase();
    return (
      detail.includes("peerlinks.test") ||
      detail.includes("unknown request tag") ||
      detail.includes("unknown method") ||
      detail.includes("unknown rpc") ||
      detail.includes("method not found") ||
      detail.includes("no handler") ||
      detail.includes("not supported") ||
      detail.includes("unsupported") ||
      detail.includes("not implemented")
    );
  }
  if (Schema.isSchemaError(error)) return true;
  const text = extractErrorText(error).toLowerCase();
  return (
    text.includes("peerlinks.test") ||
    text.includes("unknown request tag") ||
    text.includes("unknown method") ||
    text.includes("unknown rpc") ||
    text.includes("method not found") ||
    text.includes("no handler") ||
    text.includes("not supported") ||
    text.includes("unsupported") ||
    text.includes("not implemented")
  );
}

/** Resolves a human-readable message for an RPC-level failure during `peerLinks.test`. */
export function peerLinkTestErrorMessage(
  state: Extract<PeerLinkTestState, { readonly status: "error" }>,
  resolve: M = mSource,
): string {
  if (state.unsupported) {
    return resolve(
      msg(
        "This environment runs an older version of T3 Code that does not support link testing. Update it, or use Re-link to refresh credentials.",
      ),
    );
  }
  return (
    errorDisplayMessage(state.error, resolve) ??
    resolve(msg("Could not test this link right now. Try again."))
  );
}

export function createPeerLinkEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  let nextTestAttempt = 0;
  const testStates = Atom.family((key: string) =>
    Atom.make<PeerLinkTestState>(IDLE_PEER_LINK_TEST_STATE).pipe(
      Atom.setIdleTTL(5 * 60_000),
      Atom.withLabel(`environment-data:peer-links:test-state:${key}`),
    ),
  );
  const resetTestState = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    targetEnvironmentId: EnvironmentId,
  ) => {
    const atom = testStates(peerLinkTestStateKey(environmentId, targetEnvironmentId));
    if (registry.getNodes().has(atom)) {
      registry.set(atom, IDLE_PEER_LINK_TEST_STATE);
    }
  };
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:peer-links:list",
    tag: WS_METHODS.peerLinksList,
    // Listing probes every linked environment, so a list stays fresh briefly.
    staleTimeMs: 10_000,
    onAnswer: ({ environmentId }, value, registry) =>
      Effect.sync(() => {
        for (const link of value.links) {
          if (link.lastError === null && link.status === "reachable") continue;
          const atom = testStates(peerLinkTestStateKey(environmentId, link.environmentId));
          const current = registry.getNodes().get(atom)?.valueOption();
          if (
            current !== undefined &&
            current._tag === "Some" &&
            current.value.status === "done" &&
            current.value.result.ok
          ) {
            registry.set(atom, IDLE_PEER_LINK_TEST_STATE);
          }
        }
      }),
  });
  // Names only, for opening linked threads with thread read access; it probes nothing.
  const names = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:peer-links:names",
    tag: WS_METHODS.peerLinksNames,
    staleTimeMs: 10_000,
  });
  const refreshLinks = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(list({ environmentId, input: {} }));
      registry.refresh(names({ environmentId, input: {} }));
    });
  /**
   * What a view of the thread last showed. It outlives the subscription for a while, so coming
   * back to the view shows the thread at once while the stream starts again.
   */
  const lastThreadView = Atom.family((key: string) =>
    Atom.make<LinkedThreadView | null>(null).pipe(
      Atom.setIdleTTL(5 * 60_000),
      Atom.withLabel(`environment-data:peer-links:last-thread-view:${key}`),
    ),
  );
  /**
   * A linked environment's thread, streamed while a view reads it. The subscription ends with its
   * last reader, which closes the stream at the linked environment too.
   */
  const threadView = Atom.family((key: string) => {
    const { environmentId, input } = JSON.parse(key) as LinkedThreadViewTarget;
    const kept = lastThreadView(key);
    const stream = runtime
      .atom(({ registry }) =>
        followStreamInEnvironment(
          environmentId,
          Stream.suspend(() =>
            followLinkedThread({
              items: ({ acceptTextDeltas, ifSnapshotMatches }) =>
                subscribe(WS_METHODS.peerLinksSubscribeThread, {
                  ...input,
                  ifSnapshotMatches,
                  acceptCompactTurnItems: true,
                  acceptDedupedBodies: true,
                  ...(acceptTextDeltas ? { acceptTextDeltas: true } : {}),
                  acceptCompactItemBodies: true,
                }),
              historyPage: (cursor) =>
                request(WS_METHODS.peerLinksThreadHistoryPage, { ...input, cursor }),
              previous: registry.get(kept),
            }),
          ),
        ),
      )
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:peer-links:thread-stream:${key}`));
    return Atom.readable(
      (get) => {
        const live = get(stream);
        if (AsyncResult.isSuccess(live)) {
          get.set(kept, keepLinkedThreadView(get.once(kept), live.value));
        }
        return live;
      },
      (refresh) => refresh(stream),
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:peer-links:thread-view:${key}`));
  });
  return {
    list,
    names,
    /**
     * Rereads `environmentId`'s link names when they lack one of `wanted`, however fresh they
     * are. Links made elsewhere (the CLI, another client, a batch) are not pushed, so a reader
     * that meets a machine the names lack asks once more; a read under way already answers it.
     */
    refreshNamesLacking: (
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
      wanted: ReadonlyArray<EnvironmentId>,
    ) => {
      const atom = names({ environmentId, input: {} });
      const result = registry.get(atom);
      if (!AsyncResult.isSuccess(result) || result.waiting) return;
      const known = new Set(result.value.links.map((link) => link.environmentId));
      if (wanted.every((id) => known.has(id))) return;
      registry.refresh(atom);
    },
    link: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:link",
      tag: WS_METHODS.peerLinksLink,
      onSuccess: ({ environmentId }, registry, result) =>
        Effect.sync(() => {
          resetTestState(registry, environmentId, result.environmentId);
        }).pipe(Effect.andThen(refreshLinks(registry, environmentId))),
    }),
    // Leaves the list alone: a batch refreshes it once, when it ends (`runLinkBatch`).
    linkInBatch: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:link-in-batch",
      tag: WS_METHODS.peerLinksLink,
      onSuccess: ({ environmentId }, registry, result) =>
        Effect.sync(() => {
          resetTestState(registry, environmentId, result.environmentId);
        }),
    }),
    unlink: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:unlink",
      tag: WS_METHODS.peerLinksUnlink,
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          resetTestState(registry, environmentId, input.environmentId);
        }).pipe(Effect.andThen(refreshLinks(registry, environmentId))),
    }),
    /** Runs an on-demand authenticated probe of a linked peer and reconciles the list afterward. */
    testPeerLink: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:test",
      tag: WS_METHODS.peerLinksTest,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => peerLinkTestStateKey(environmentId, input.environmentId),
      },
      onStart: ({ environmentId, input }, registry) => {
        const attempt = ++nextTestAttempt;
        registry.set(testStates(peerLinkTestStateKey(environmentId, input.environmentId)), {
          status: "testing",
          attempt,
        });
        return attempt;
      },
      onSuccess: ({ environmentId, input }, registry, result, started) =>
        Effect.sync(() => {
          const atom = testStates(peerLinkTestStateKey(environmentId, input.environmentId));
          const current = registry.get(atom);
          if (current.status !== "testing" || current.attempt !== started) return false;
          registry.set(atom, {
            status: "done",
            result,
          });
          return true;
        }).pipe(
          Effect.flatMap((applied) =>
            applied ? refreshLinks(registry, environmentId) : Effect.void,
          ),
        ),
      onSettled: ({ environmentId, input }, registry, exit) =>
        Exit.isFailure(exit)
          ? Effect.sync(() => {
              const atom = testStates(peerLinkTestStateKey(environmentId, input.environmentId));
              const current = registry.get(atom);
              if (current.status !== "testing") return;
              if (Cause.hasInterruptsOnly(exit.cause)) {
                registry.set(atom, IDLE_PEER_LINK_TEST_STATE);
              } else {
                registry.set(atom, {
                  status: "error",
                  unsupported: isPeerLinkTestUnsupportedCause(exit.cause),
                  error: squashAtomCommandFailure({ cause: exit.cause }),
                });
              }
            })
          : Effect.void,
    }),
    testState: (target: {
      readonly environmentId: EnvironmentId;
      readonly targetEnvironmentId: EnvironmentId;
    }): Atom.Atom<PeerLinkTestState> =>
      testStates(peerLinkTestStateKey(target.environmentId, target.targetEnvironmentId)),
    threadView: (target: LinkedThreadViewTarget) => threadView(threadViewKey(target)),
    lastThreadView: (target: LinkedThreadViewTarget) => lastThreadView(threadViewKey(target)),
    /** One item of a linked environment's thread in full, for a row the reader opened. */
    threadItem: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:peer-links:thread-item",
      tag: WS_METHODS.peerLinksThreadItem,
      idleTtlMs: 0,
    }),
    /** Asks for a one-time pairing with a linked environment. Its answer is a credential: never cached. */
    pairClient: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:pair-client",
      tag: WS_METHODS.peerLinksPairClient,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.environmentId]),
      },
    }),
    /** Asks for a pairing code from a linked environment, to link another one there. Never cached. */
    pairLink: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:pair-link",
      tag: WS_METHODS.peerLinksPairLink,
    }),
    // An agent's link card. One answer per card at a time.
    answerRequest: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:answer-request",
      tag: WS_METHODS.peerLinksAnswerRequest,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.turnItemId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          if (input.answer.type === "link" && input.answer.environmentId !== undefined) {
            resetTestState(registry, environmentId, input.answer.environmentId);
          }
        }).pipe(Effect.andThen(refreshLinks(registry, environmentId))),
    }),
  };
}

/** Moving threads to linked environments, as one environment's server does it. */
export function createThreadHandoffEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const sameThread = {
    mode: "singleFlight" as const,
    key: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: { threadId: string };
    }) => JSON.stringify([target.environmentId, target.input.threadId]),
  };
  const adopt = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:thread-handoff:adopt",
    tag: WS_METHODS.threadHandoffAdopt,
    concurrency: sameThread,
  });
  return {
    adopt,
    options: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:thread-handoff:options",
      tag: WS_METHODS.threadHandoffOptions,
      // Each read asks every linked environment for a matching project.
      staleTimeMs: 15_000,
    }),
    start: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-handoff:start",
      tag: WS_METHODS.threadHandoffStart,
      concurrency: sameThread,
      // The user who moved the thread makes it theirs where it landed, when this client has
      // its own connection there. Otherwise the thread offers that itself once they open it.
      onSuccess: (_target, registry, moved) =>
        moved.state === "departed"
          ? adopt
              .run(registry, {
                environmentId: moved.environmentId,
                input: { threadId: moved.threadId },
              })
              .pipe(Effect.ignore)
          : Effect.void,
    }),
    cancel: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-handoff:cancel",
      tag: WS_METHODS.threadHandoffCancel,
      concurrency: sameThread,
    }),
  };
}

type ThreadHandoff = NonNullable<OrchestrationV2ThreadShell["handoff"]>;

/**
 * Whether a thread was moved here over a link below full access and nobody here has taken it
 * over yet: its agent may still change only what that link started.
 */
export const threadAwaitsAdoption = (thread: {
  readonly id: string;
  readonly linkOrigin?: OrchestrationV2ThreadShell["linkOrigin"] | null;
}): boolean =>
  isMovedThreadId(thread.id) && thread.linkOrigin != null && linkOriginIsFenced(thread.linkOrigin);

/**
 * Takes unsent drafts along when their thread moves to another machine. The thread continues
 * under a new key there and the copy left behind redirects to it, so a draft that stayed could
 * not be reached. A machine the user switched off is not followed, so its draft stays too.
 */
export function subscribeMovedThreadDrafts(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  /** Keys of drafts holding something the user wrote. */
  readonly draftKeysAtom: Atom.Atom<ReadonlyArray<string>>;
  readonly threadRefsAtom: Atom.Atom<ReadonlyArray<ScopedThreadRef>>;
  readonly threadShellAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<Pick<EnvironmentThreadShell, "handoff"> | null>;
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  /** Leaves both drafts alone when `to` already has one of its own. */
  readonly move: (from: ScopedThreadRef, to: ScopedThreadRef) => void;
}): () => void {
  const threadKeysAtom = Atom.map(input.threadRefsAtom, lazyScopedThreadKeySet);
  const movesAtom = Atom.make((get) => {
    const threadKeys = get(threadKeysAtom);
    const moves: Array<readonly [ScopedThreadRef, ScopedThreadRef]> = [];
    for (const key of get(input.draftKeysAtom)) {
      const ref = parseScopedThreadKey(key);
      if (!ref || !threadKeys.has(key)) continue;
      const handoff = get(input.threadShellAtom(ref))?.handoff;
      if (
        handoff?.state !== "departed" ||
        environmentTurnedOff(get(input.catalogValueAtom), handoff.environmentId)
      ) {
        continue;
      }
      moves.push([ref, scopeThreadRef(handoff.environmentId, handoff.threadId)]);
    }
    return moves;
  });
  return input.registry.subscribe(
    movesAtom,
    (moves) => {
      for (const [from, to] of moves) input.move(from, to);
    },
    { immediate: true },
  );
}

/** A thread can start a move unless one is waiting, under way or done. */
export const threadCanStartHandoff = (handoff: ThreadHandoff | null | undefined): boolean =>
  handoff == null || handoff.state === "failed";

export const threadCanChangeProject = (
  thread: Pick<EnvironmentThreadShell, "lineage" | "handoff">,
): boolean =>
  thread.lineage.sideChat !== true &&
  thread.lineage.relationshipToParent !== "subagent" &&
  threadCanStartHandoff(thread.handoff);

/** Whether the host's thread shells say when a move is blocked, so `threadCanMoveNow` can be trusted. */
export const hostReportsMoveBlockers = (
  config: Pick<ServerConfig, "environment"> | null | undefined,
): boolean => config?.environment.capabilities.threadHandoffBlocked === true;

/** Whether ThreadHandoff.start would accept a move the user starts now; mirror its refusals. */
export const threadCanMoveNow = (
  thread: Pick<
    EnvironmentThreadShell,
    "handoff" | "runtime" | "source" | "archivedAt" | "pendingBackgroundTasks"
  >,
): boolean =>
  thread.archivedAt === null &&
  (thread.source.linkOrigin === undefined || !linkOriginIsFenced(thread.source.linkOrigin)) &&
  threadCanStartHandoff(thread.handoff) &&
  !threadRuntimeIsActive(thread.runtime) &&
  thread.source.handoffBlocked !== true &&
  !thread.pendingBackgroundTasks.some((task) => task.kind === "subagent");

/**
 * The machine a move starts on before the user picks: `preferred` while it can take the thread,
 * else the only one that can. Several with no preference leave the choice blank.
 */
export const defaultHandoffTarget = <
  Option extends {
    readonly environmentId: EnvironmentId;
    readonly reason: string | null;
    readonly projectSelectionRequired?: boolean;
  },
>(
  options: ReadonlyArray<Option>,
  preferred: EnvironmentId | null | undefined,
): Option | undefined => {
  const movable = options.filter(
    (option) => option.reason === null || option.projectSelectionRequired,
  );
  return (
    movable.find((option) => option.environmentId === preferred) ??
    (movable.length === 1 ? movable[0] : undefined)
  );
};

/** The copy left behind takes no messages once the move is under way. */
export const threadHandoffClosesComposer = (
  handoff: ThreadHandoff | null | undefined,
): handoff is Extract<ThreadHandoff, { state: "departing" | "departed" }> =>
  handoff?.state === "departing" || handoff?.state === "departed";

const EXPIRY_WARNING_DAYS = 5;

export type PeerLinkHealth =
  | { readonly kind: "reachable"; readonly expiresInDays: number | null }
  | { readonly kind: "unreachable"; readonly detail: string | null }
  | { readonly kind: "failing"; readonly detail: string }
  | { readonly kind: "expired" };

/**
 * Listing only checks that the peer answers, so a link whose last call failed
 * (the peer revoked it, say) is `failing` with the recorded reason; the next
 * successful call clears it.
 */
export function peerLinkHealth(link: PeerLinkSummary, now: DateTime.Utc): PeerLinkHealth {
  if (link.status === "expired" || DateTime.isLessThanOrEqualTo(link.expiresAt, now)) {
    return { kind: "expired" };
  }
  if (link.status === "unreachable") return { kind: "unreachable", detail: link.lastError };
  if (link.lastError !== null) return { kind: "failing", detail: link.lastError };
  const days = Math.ceil(Duration.toDays(DateTime.distance(now, link.expiresAt)));
  return { kind: "reachable", expiresInDays: days <= EXPIRY_WARNING_DAYS ? days : null };
}

/** A linked machine, and the environment that can get a pairing code from it. */
export interface LinkThroughRoute {
  readonly viaEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly urls: ReadonlyArray<string>;
}

/**
 * The machines `sourceEnvironmentId` can link to without a pasted code: those another of the
 * client's environments reaches over a full-access link that answers. `hosts` are environments
 * the client is connected to and manages access on, the only ones it may ask.
 */
export function linkThroughRoutes(input: {
  readonly sourceEnvironmentId: EnvironmentId;
  readonly hosts: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly links: ReadonlyArray<PeerLinkSummary>;
  }>;
  readonly now: DateTime.Utc;
}): ReadonlyMap<EnvironmentId, LinkThroughRoute> {
  const routes = new Map<EnvironmentId, LinkThroughRoute>();
  for (const host of input.hosts) {
    if (host.environmentId === input.sourceEnvironmentId) continue;
    for (const link of host.links) {
      if (
        link.environmentId === input.sourceEnvironmentId ||
        link.access !== "full-access" ||
        routes.has(link.environmentId) ||
        peerLinkHealth(link, input.now).kind !== "reachable"
      ) {
        continue;
      }
      routes.set(link.environmentId, {
        viaEnvironmentId: host.environmentId,
        environmentId: link.environmentId,
        label: link.label,
        urls: link.urls,
      });
    }
  }
  return routes;
}
