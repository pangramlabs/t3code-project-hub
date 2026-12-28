import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { ADOPT_COPIED_STATE_ENV, CopiedStateError } from "@t3tools/contracts/server";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "./ServerEnvironment.ts";

export { ADOPT_COPIED_STATE_ENV, CopiedStateError };

const adoptCopiedState = Config.Boolean(ADOPT_COPIED_STATE_ENV).pipe(Config.withDefault(false));

/**
 * Whether this server's database was written by another server, found by the environment ID the
 * database records against this server's own. A copy shares the original's worktrees and provider
 * sessions, so it starts no work by itself. It also changes nothing it inherited: the same check
 * fires when a real server lost its environment-id, and adopting must find that work intact.
 */
export class StateOwnership extends Context.Service<
  StateOwnership,
  {
    /** The environment that owns the copied state, or null when this server owns it. */
    readonly copiedFrom: EnvironmentId | null;
    /**
     * Whether the provider thread's native conversation is this server's to change: always when it
     * owns the state, and on a copy only when this process started that conversation.
     */
    readonly ownsConversation: (providerThreadId: string) => boolean;
    /**
     * `ownsConversation` for a turn about to start: on a copy, a provider thread with no native
     * conversation yet gets one from this process, so it becomes this server's.
     */
    readonly claimConversation: (
      providerThread: Pick<OrchestrationV2ProviderThread, "id" | "nativeThreadRef">,
    ) => boolean;
  }
>()("t3/environment/StateOwnership") {}

const makeOwnership = (copiedFrom: EnvironmentId | null) => {
  // Per provider thread, not per session: one live Codex session serves many threads.
  const startedHere = new Set<string>();
  return StateOwnership.of({
    copiedFrom,
    ownsConversation: (providerThreadId) =>
      copiedFrom === null || startedHere.has(providerThreadId),
    claimConversation: (providerThread) => {
      if (copiedFrom === null) return true;
      if (providerThread.nativeThreadRef === null) startedHere.add(providerThread.id);
      return startedHere.has(providerThread.id);
    },
  });
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const adopt = yield* adoptCopiedState;
  // Created here, not in Migrations.ts: upstream T3 Code shares this database and its migrations.
  yield* sql`
    CREATE TABLE IF NOT EXISTS server_state_owner (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      environment_id TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    )
  `;
  const [owner] = yield* sql<{ readonly environment_id: string }>`
    SELECT environment_id FROM server_state_owner WHERE id = 1
  `;
  if (owner !== undefined && owner.environment_id !== environmentId && !adopt) {
    yield* Effect.logWarning(
      `This server is running on state copied from environment ${owner.environment_id}; automatic work is paused. Unfinished runs and effects stay as they are without resuming, and Project Hubs, scheduled tasks, webhooks, workflows, pull request watches, settlement, auto-pull and worktree cleanup stay off. If this is the real server (its environment-id was lost or restored), restart it once with ${ADOPT_COPIED_STATE_ENV}=1 to adopt the state and resume that work. Never adopt a copy while the original server can still run.`,
      { environmentId, copiedFrom: owner.environment_id },
    );
    return makeOwnership(EnvironmentId.make(owner.environment_id));
  }
  if (owner?.environment_id !== environmentId) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO server_state_owner (id, environment_id, recorded_at)
      VALUES (1, ${environmentId}, ${now})
      ON CONFLICT (id) DO UPDATE SET
        environment_id = excluded.environment_id,
        recorded_at = excluded.recorded_at
    `;
    if (owner !== undefined) {
      yield* Effect.logWarning(
        `Adopted a database copied from environment ${owner.environment_id}.`,
        {
          environmentId,
        },
      );
    }
  }
  return makeOwnership(null);
}).pipe(Effect.withSpan("StateOwnership.make"));

export const layer = Layer.effect(StateOwnership, make);

export const layerOwned = Layer.sync(StateOwnership, () => makeOwnership(null));

/** For tests: a server on state copied from `copiedFrom`, or the owner when null. */
export const layerCopiedFrom = (copiedFrom: EnvironmentId | null) =>
  Layer.sync(StateOwnership, () => makeOwnership(copiedFrom));
