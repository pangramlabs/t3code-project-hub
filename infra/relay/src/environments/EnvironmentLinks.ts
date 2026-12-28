import {
  DEFAULT_MAX_LINKED_ENVIRONMENTS,
  type RelayClientEnvironmentRecord,
  type RelayEnvironmentLinkProofPayload,
  type RelayEnvironmentLinkRequest,
  type RelayManagedEndpoint,
} from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import {
  and,
  count,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";

import * as RelayDb from "../db.ts";
import {
  relayDpopProofs,
  relayEnvironmentLinks,
  relayManagedEndpointAllocations,
  relaySlackAliasRoutes,
  relaySlackChannelRoutes,
  relaySlackInstallations,
  relaySlackOAuthStates,
} from "../persistence/schema.ts";
import {
  allocationSelection,
  type ManagedEndpointAllocation,
} from "./ManagedEndpointAllocations.ts";

/** Hard bound on total stored rows (active + pending-teardown revoked) per user. */
export const MAX_STORED_ENVIRONMENT_LINKS = DEFAULT_MAX_LINKED_ENVIRONMENTS * 2;

export interface RelayLinkedEnvironmentRecord extends RelayClientEnvironmentRecord {
  readonly environmentPublicKey: string;
}

export interface EnvironmentDeliveryPreferences {
  readonly notificationsEnabled: boolean;
  readonly liveActivitiesEnabled: boolean;
}

export interface AgentAwarenessDeliveryUserRecord extends EnvironmentDeliveryPreferences {
  readonly userId: string;
}

export class EnvironmentLinkLimitExceeded extends Schema.TaggedError<EnvironmentLinkLimitExceeded>()(
  "EnvironmentLinkLimitExceeded",
  {
    userId: Schema.String,
    environmentId: Schema.String,
    maxEnvironments: Schema.Number,
    activeEnvironments: Schema.Number,
  },
) {
  override get message(): string {
    return `Environment link limit reached for user '${this.userId}': ${this.activeEnvironments} of ${this.maxEnvironments} linked environments active`;
  }
}

const isEnvironmentLinkLimitExceeded = Schema.is(EnvironmentLinkLimitExceeded);

export class EnvironmentLinkKeyMismatch extends Schema.TaggedError<EnvironmentLinkKeyMismatch>()(
  "EnvironmentLinkKeyMismatch",
  {
    userId: Schema.String,
    environmentId: Schema.String,
  },
) {
  override get message(): string {
    return `Environment '${this.environmentId}' is already actively linked under a different public key for user '${this.userId}'`;
  }
}

const isEnvironmentLinkKeyMismatch = Schema.is(EnvironmentLinkKeyMismatch);
export class EnvironmentLinkUpsertPersistenceError extends Schema.TaggedError<EnvironmentLinkUpsertPersistenceError>()(
  "EnvironmentLinkUpsertPersistenceError",
  {
    userId: Schema.String,
    environmentId: Schema.String,
    deviceId: Schema.optionalKey(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to persist environment link for user '${this.userId}', environment '${this.environmentId}'`;
  }
}

export class EnvironmentLinkListPersistenceError extends Schema.TaggedError<EnvironmentLinkListPersistenceError>()(
  "EnvironmentLinkListPersistenceError",
  {
    userId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to list environment links for user '${this.userId}'`;
  }
}

export class EnvironmentLinkUserListPersistenceError extends Schema.TaggedError<EnvironmentLinkUserListPersistenceError>()(
  "EnvironmentLinkUserListPersistenceError",
  {
    environmentId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Environment link user query 'list-delivery-users' failed for environment '${this.environmentId}'`;
  }
}

export class EnvironmentLinkLookupPersistenceError extends Schema.TaggedError<EnvironmentLinkLookupPersistenceError>()(
  "EnvironmentLinkLookupPersistenceError",
  {
    userId: Schema.String,
    environmentId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to look up environment link for user '${this.userId}', environment '${this.environmentId}'`;
  }
}

export class EnvironmentLinkEnvironmentLookupPersistenceError extends Schema.TaggedError<EnvironmentLinkEnvironmentLookupPersistenceError>()(
  "EnvironmentLinkEnvironmentLookupPersistenceError",
  {
    environmentId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to look up active managed links for environment '${this.environmentId}'`;
  }
}

export class EnvironmentLinkRevokePersistenceError extends Schema.TaggedError<EnvironmentLinkRevokePersistenceError>()(
  "EnvironmentLinkRevokePersistenceError",
  {
    userId: Schema.String,
    environmentId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to revoke environment link for user '${this.userId}', environment '${this.environmentId}'`;
  }
}

export class EnvironmentLinkPrunePersistenceError extends Schema.TaggedError<EnvironmentLinkPrunePersistenceError>()(
  "EnvironmentLinkPrunePersistenceError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to prune revoked environment links";
  }
}

export const REVOKED_ENVIRONMENT_LINK_RETENTION_DAYS = 30;
const ENVIRONMENT_LINK_PRUNE_BATCH_SIZE = 1_000;

export class EnvironmentLinks extends Context.Service<
  EnvironmentLinks,
  {
    readonly upsert: (input: {
      readonly userId: string;
      readonly request: RelayEnvironmentLinkRequest;
      readonly proof: RelayEnvironmentLinkProofPayload;
      readonly endpoint: RelayManagedEndpoint;
    }) => Effect.Effect<
      void,
      | EnvironmentLinkUpsertPersistenceError
      | EnvironmentLinkLimitExceeded
      | EnvironmentLinkKeyMismatch
    >;
    readonly listDeliveryUsersForEnvironment: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
    }) => Effect.Effect<
      ReadonlyArray<AgentAwarenessDeliveryUserRecord>,
      EnvironmentLinkUserListPersistenceError
    >;
    /** What each of these environments may deliver to the user, by environment id; unlinked ones are absent. */
    readonly listDeliveryPreferences: (input: {
      readonly userId: string;
      readonly environmentIds: ReadonlyArray<string>;
    }) => Effect.Effect<
      ReadonlyMap<string, EnvironmentDeliveryPreferences>,
      EnvironmentLinkListPersistenceError
    >;
    readonly listForUser: (input: {
      readonly userId: string;
    }) => Effect.Effect<
      ReadonlyArray<RelayClientEnvironmentRecord>,
      EnvironmentLinkListPersistenceError
    >;
    readonly getForUser: (input: {
      readonly userId: string;
      readonly environmentId: string;
    }) => Effect.Effect<RelayLinkedEnvironmentRecord | null, EnvironmentLinkLookupPersistenceError>;
    /**
     * One query for connect and status, which need both rows on every call. `proofSpent` says
     * whether `unspentProof` was used before, and is false without one.
     */
    readonly getWithAllocationForUser: (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly unspentProof?: { readonly thumbprint: string; readonly jti: string };
    }) => Effect.Effect<
      {
        readonly link: RelayLinkedEnvironmentRecord;
        readonly allocation: ManagedEndpointAllocation | null;
        readonly proofSpent: boolean;
      } | null,
      EnvironmentLinkLookupPersistenceError
    >;
    /** Narrow by user or proven key: a public environment id alone does not authorize access to its links. */
    readonly findActiveManagedForEnvironment: (input: {
      readonly environmentId: string;
      readonly userId?: string;
      readonly environmentPublicKey?: string;
    }) => Effect.Effect<
      ReadonlyArray<
        RelayLinkedEnvironmentRecord & {
          readonly userId: string;
          readonly holdWebhooksWhileOffline: boolean;
        }
      >,
      EnvironmentLinkEnvironmentLookupPersistenceError
    >;
    readonly setHoldWebhooksWhileOffline: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly holdWebhooksWhileOffline: boolean;
    }) => Effect.Effect<void, EnvironmentLinkEnvironmentLookupPersistenceError>;
    readonly updateLiveActivityPreference: (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly liveActivitiesEnabled: boolean;
    }) => Effect.Effect<boolean, EnvironmentLinkEnvironmentLookupPersistenceError>;
    readonly updateManagedEndpoint: (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly endpoint: RelayManagedEndpoint;
    }) => Effect.Effect<boolean, EnvironmentLinkEnvironmentLookupPersistenceError>;
    readonly revokeForUser: (input: {
      readonly userId: string;
      readonly environmentId: string;
    }) => Effect.Effect<boolean, EnvironmentLinkRevokePersistenceError>;
    readonly pruneRevokedForUser: (input: {
      readonly userId: string;
      readonly environmentId: string;
    }) => Effect.Effect<void, EnvironmentLinkRevokePersistenceError>;
    /** Deletes links revoked before the retention period; returns how many were removed. */
    readonly pruneRevoked: Effect.Effect<number, EnvironmentLinkPrunePersistenceError>;
  }
>()("t3code-relay/environments/EnvironmentLinks") {}

export function agentAwarenessDeliveryUserKeyCondition(input: {
  readonly environmentId: string;
  readonly environmentPublicKey: string;
}) {
  return and(
    eq(relayEnvironmentLinks.environmentId, input.environmentId),
    isNull(relayEnvironmentLinks.revokedAt),
    or(
      eq(relayEnvironmentLinks.notificationsEnabled, true),
      eq(relayEnvironmentLinks.liveActivitiesEnabled, true),
    ),
    eq(relayEnvironmentLinks.environmentPublicKey, input.environmentPublicKey),
  );
}

// Keep a revoked link while an unreleased managed tunnel allocation still owes teardown,
// because ManagedTunnelLimits.withdrawnLink reads revoked_at/updated_at to exclude it.
const unreleasedAllocationForLink = () =>
  new QueryBuilder()
    .select({ userId: relayManagedEndpointAllocations.userId })
    .from(relayManagedEndpointAllocations)
    .where(
      and(
        eq(relayManagedEndpointAllocations.userId, relayEnvironmentLinks.userId),
        eq(relayManagedEndpointAllocations.environmentId, relayEnvironmentLinks.environmentId),
        or(
          isNull(relayManagedEndpointAllocations.tunnelReleasedAt),
          gt(
            relayManagedEndpointAllocations.updatedAt,
            relayManagedEndpointAllocations.tunnelReleasedAt,
          ),
        ),
      ),
    );

const linkSelection = {
  environmentId: relayEnvironmentLinks.environmentId,
  environmentLabel: relayEnvironmentLinks.environmentLabel,
  environmentPublicKey: relayEnvironmentLinks.environmentPublicKey,
  endpointHttpBaseUrl: relayEnvironmentLinks.endpointHttpBaseUrl,
  endpointWsBaseUrl: relayEnvironmentLinks.endpointWsBaseUrl,
  endpointProviderKind: relayEnvironmentLinks.endpointProviderKind,
  createdAt: relayEnvironmentLinks.createdAt,
};

const whereActiveLink = (input: { readonly userId: string; readonly environmentId: string }) =>
  and(
    eq(relayEnvironmentLinks.userId, input.userId),
    eq(relayEnvironmentLinks.environmentId, input.environmentId),
    isNull(relayEnvironmentLinks.revokedAt),
  );

function toLinkedEnvironment(
  row: Pick<typeof relayEnvironmentLinks.$inferSelect, keyof typeof linkSelection>,
): RelayLinkedEnvironmentRecord {
  return {
    environmentId: row.environmentId as RelayClientEnvironmentRecord["environmentId"],
    label: row.environmentLabel.trim().length > 0 ? row.environmentLabel : row.environmentId,
    endpoint: {
      httpBaseUrl: row.endpointHttpBaseUrl,
      wsBaseUrl: row.endpointWsBaseUrl,
      providerKind:
        row.endpointProviderKind as RelayClientEnvironmentRecord["endpoint"]["providerKind"],
    },
    environmentPublicKey: row.environmentPublicKey,
    linkedAt: row.createdAt,
  };
}

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;

  const invalidateSlackGrantForOwnerLink = Effect.fn(
    "relay.environment_links.invalidate_slack_grant",
  )(function* (input: {
    readonly ownerUserId: string;
    readonly environmentId: string;
    readonly environmentPublicKey: string;
    readonly nowIso: string;
  }) {
    yield* db
      .delete(relaySlackOAuthStates)
      .where(
        and(
          eq(relaySlackOAuthStates.ownerUserId, input.ownerUserId),
          eq(relaySlackOAuthStates.environmentId, input.environmentId),
          eq(relaySlackOAuthStates.environmentPublicKey, input.environmentPublicKey),
        ),
      );
    const revoked = yield* db
      .update(relaySlackInstallations)
      .set({
        status: "reauth_required",
        updatedAt: input.nowIso,
      })
      .where(
        and(
          eq(relaySlackInstallations.ownerUserId, input.ownerUserId),
          eq(relaySlackInstallations.environmentId, input.environmentId),
          eq(relaySlackInstallations.environmentPublicKey, input.environmentPublicKey),
          eq(relaySlackInstallations.status, "active"),
        ),
      )
      .returning({ installationId: relaySlackInstallations.installationId });
    if (revoked.length > 0) {
      const revokedIds = revoked.map((row) => row.installationId);
      yield* db
        .delete(relaySlackChannelRoutes)
        .where(inArray(relaySlackChannelRoutes.installationId, revokedIds));
      yield* db
        .delete(relaySlackAliasRoutes)
        .where(inArray(relaySlackAliasRoutes.installationId, revokedIds));
    }
  });

  return EnvironmentLinks.of({
    upsert: Effect.fn("relay.environment_links.upsert")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.environment_id": input.proof.environmentId,
      });
      const now = DateTime.formatIso(yield* DateTime.now);
      const { request, proof } = input;
      const environmentId = proof.environmentId;
      // Inherit opt-in only from links proven by the same key; anyone can claim the public environment id.
      const inheritedHoldWebhooks = sql<boolean>`EXISTS (
        SELECT 1 FROM ${relayEnvironmentLinks} AS other
        WHERE other.environment_id = ${environmentId}
          AND other.environment_public_key = ${proof.environmentPublicKey}
          AND other.revoked_at IS NULL
          AND other.hold_webhooks_while_offline
      )`;
      const { endpoint } = input;
      yield* db.$client
        .withTransaction(
          Effect.gen(function* () {
            // Serialize per-user active link checks so concurrent links cannot bypass the cap.
            yield* db.execute(
              sql`select pg_advisory_xact_lock(hashtextextended(${`environment-link-limit:${input.userId}`}, 0))`,
            );
            // Reclaim revoked rows that no longer owe managed-tunnel teardown before checking caps.
            yield* db
              .delete(relayEnvironmentLinks)
              .where(
                and(
                  eq(relayEnvironmentLinks.userId, input.userId),
                  isNotNull(relayEnvironmentLinks.revokedAt),
                  notExists(unreleasedAllocationForLink()),
                ),
              );
            const existingRow = yield* db
              .select({
                environmentId: relayEnvironmentLinks.environmentId,
                revokedAt: relayEnvironmentLinks.revokedAt,
                environmentPublicKey: relayEnvironmentLinks.environmentPublicKey,
              })
              .from(relayEnvironmentLinks)
              .where(
                and(
                  eq(relayEnvironmentLinks.userId, input.userId),
                  eq(relayEnvironmentLinks.environmentId, environmentId),
                ),
              )
              .limit(1);
            const isActiveRelink =
              existingRow[0] !== undefined && existingRow[0].revokedAt === null;
            if (
              isActiveRelink &&
              existingRow[0]!.environmentPublicKey !== proof.environmentPublicKey
            ) {
              return yield* new EnvironmentLinkKeyMismatch({
                userId: input.userId,
                environmentId,
              });
            }
            const otherCounts = yield* db
              .select({
                activeEnvironments: count(
                  sql`case when ${relayEnvironmentLinks.revokedAt} is null then 1 end`,
                ),
                storedEnvironments: count(),
              })
              .from(relayEnvironmentLinks)
              .where(
                and(
                  eq(relayEnvironmentLinks.userId, input.userId),
                  ne(relayEnvironmentLinks.environmentId, environmentId),
                ),
              );
            const otherActive = otherCounts[0]?.activeEnvironments ?? 0;
            const otherStored = otherCounts[0]?.storedEnvironments ?? 0;
            if (
              otherActive >= DEFAULT_MAX_LINKED_ENVIRONMENTS ||
              otherStored >= MAX_STORED_ENVIRONMENT_LINKS
            ) {
              const violatesActiveCap =
                otherActive >= DEFAULT_MAX_LINKED_ENVIRONMENTS && !isActiveRelink;
              const violatesStoredCap =
                otherStored >= MAX_STORED_ENVIRONMENT_LINKS && existingRow.length === 0;
              if (violatesActiveCap || violatesStoredCap) {
                return yield* new EnvironmentLinkLimitExceeded({
                  userId: input.userId,
                  environmentId,
                  maxEnvironments: DEFAULT_MAX_LINKED_ENVIRONMENTS,
                  activeEnvironments: otherActive,
                });
              }
            }
            // Serialize account switches for the same proven environment identity.
            yield* db.execute(
              sql`select pg_advisory_xact_lock(hashtext(${environmentId}), hashtext(${proof.environmentPublicKey}))`,
            );
            yield* db
              .insert(relayEnvironmentLinks)
              .values({
                userId: input.userId,
                environmentId,
                holdWebhooksWhileOffline: inheritedHoldWebhooks,
                environmentLabel: proof.descriptor.label,
                environmentPublicKey: proof.environmentPublicKey,
                endpointHttpBaseUrl: endpoint.httpBaseUrl,
                endpointWsBaseUrl: endpoint.wsBaseUrl,
                endpointProviderKind: endpoint.providerKind,
                notificationsEnabled: request.notificationsEnabled,
                liveActivitiesEnabled: request.liveActivitiesEnabled,
                managedTunnelsEnabled: request.managedTunnelsEnabled,
                createdByDeviceId: request.deviceId ?? null,
                revokedAt: null,
                createdAt: now,
                updatedAt: now,
              })
              .onConflictDoUpdate({
                target: [relayEnvironmentLinks.userId, relayEnvironmentLinks.environmentId],
                set: {
                  environmentPublicKey: proof.environmentPublicKey,
                  environmentLabel: proof.descriptor.label,
                  endpointHttpBaseUrl: endpoint.httpBaseUrl,
                  endpointWsBaseUrl: endpoint.wsBaseUrl,
                  endpointProviderKind: endpoint.providerKind,
                  notificationsEnabled: request.notificationsEnabled,
                  liveActivitiesEnabled: request.liveActivitiesEnabled,
                  managedTunnelsEnabled: request.managedTunnelsEnabled,
                  createdByDeviceId: request.deviceId ?? null,
                  revokedAt: null,
                  updatedAt: now,
                  holdWebhooksWhileOffline: inheritedHoldWebhooks,
                },
              });
            const revokedOwners = yield* db
              .update(relayEnvironmentLinks)
              .set({ revokedAt: now, updatedAt: now })
              .where(
                and(
                  eq(relayEnvironmentLinks.environmentId, environmentId),
                  eq(relayEnvironmentLinks.environmentPublicKey, proof.environmentPublicKey),
                  ne(relayEnvironmentLinks.userId, input.userId),
                  isNull(relayEnvironmentLinks.revokedAt),
                ),
              )
              .returning({ userId: relayEnvironmentLinks.userId });
            for (const revokedOwner of revokedOwners) {
              yield* invalidateSlackGrantForOwnerLink({
                ownerUserId: revokedOwner.userId,
                environmentId,
                environmentPublicKey: proof.environmentPublicKey,
                nowIso: now,
              });
            }
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isEnvironmentLinkLimitExceeded(cause) || isEnvironmentLinkKeyMismatch(cause)
              ? cause
              : new EnvironmentLinkUpsertPersistenceError({
                  userId: input.userId,
                  environmentId,
                  ...(request.deviceId === undefined ? {} : { deviceId: request.deviceId }),
                  cause,
                }),
          ),
        );
    }),

    listDeliveryPreferences: Effect.fn("relay.environment_links.list_delivery_preferences")(
      function* (input) {
        return yield* db
          .select({
            environmentId: relayEnvironmentLinks.environmentId,
            notificationsEnabled: relayEnvironmentLinks.notificationsEnabled,
            liveActivitiesEnabled: relayEnvironmentLinks.liveActivitiesEnabled,
          })
          .from(relayEnvironmentLinks)
          .where(
            and(
              eq(relayEnvironmentLinks.userId, input.userId),
              inArray(relayEnvironmentLinks.environmentId, [...input.environmentIds]),
              isNull(relayEnvironmentLinks.revokedAt),
            ),
          )
          .pipe(
            Effect.map((rows) => new Map(rows.map((row) => [row.environmentId, row]))),
            Effect.mapError(
              (cause) => new EnvironmentLinkListPersistenceError({ userId: input.userId, cause }),
            ),
          );
      },
    ),

    listDeliveryUsersForEnvironment: Effect.fn(
      "relay.environment_links.list_delivery_users_for_environment",
    )(function* (input) {
      yield* Effect.annotateCurrentSpan({ "relay.environment_id": input.environmentId });
      return yield* db
        .select({
          userId: relayEnvironmentLinks.userId,
          notificationsEnabled: relayEnvironmentLinks.notificationsEnabled,
          liveActivitiesEnabled: relayEnvironmentLinks.liveActivitiesEnabled,
        })
        .from(relayEnvironmentLinks)
        .where(agentAwarenessDeliveryUserKeyCondition(input))
        .pipe(
          Effect.map((rows) =>
            rows.map((row) => ({
              userId: row.userId,
              notificationsEnabled: row.notificationsEnabled,
              liveActivitiesEnabled: row.liveActivitiesEnabled,
            })),
          ),
          Effect.mapError(
            (cause) =>
              new EnvironmentLinkUserListPersistenceError({
                environmentId: input.environmentId,
                cause,
              }),
          ),
        );
    }),

    listForUser: Effect.fn("relay.environment_links.list_for_user")(function* (input) {
      return yield* db
        .select({
          environmentId: relayEnvironmentLinks.environmentId,
          environmentLabel: relayEnvironmentLinks.environmentLabel,
          endpointHttpBaseUrl: relayEnvironmentLinks.endpointHttpBaseUrl,
          endpointWsBaseUrl: relayEnvironmentLinks.endpointWsBaseUrl,
          endpointProviderKind: relayEnvironmentLinks.endpointProviderKind,
          createdAt: relayEnvironmentLinks.createdAt,
        })
        .from(relayEnvironmentLinks)
        .where(
          and(
            eq(relayEnvironmentLinks.userId, input.userId),
            isNull(relayEnvironmentLinks.revokedAt),
          ),
        )
        .pipe(
          Effect.map((rows) =>
            rows.map((row) => ({
              environmentId: row.environmentId as RelayClientEnvironmentRecord["environmentId"],
              label:
                row.environmentLabel.trim().length > 0 ? row.environmentLabel : row.environmentId,
              endpoint: {
                httpBaseUrl: row.endpointHttpBaseUrl,
                wsBaseUrl: row.endpointWsBaseUrl,
                providerKind:
                  row.endpointProviderKind as RelayClientEnvironmentRecord["endpoint"]["providerKind"],
              },
              linkedAt: row.createdAt,
            })),
          ),
          Effect.mapError(
            (cause) =>
              new EnvironmentLinkListPersistenceError({
                userId: input.userId,
                cause,
              }),
          ),
        );
    }),

    getForUser: Effect.fn("relay.environment_links.get_for_user")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.environment_id": input.environmentId,
      });
      return yield* db
        .select(linkSelection)
        .from(relayEnvironmentLinks)
        .where(whereActiveLink(input))
        .limit(1)
        .pipe(
          Effect.map((rows) => (rows[0] ? toLinkedEnvironment(rows[0]) : null)),
          Effect.mapError(
            (cause) =>
              new EnvironmentLinkLookupPersistenceError({
                userId: input.userId,
                environmentId: input.environmentId,
                cause,
              }),
          ),
        );
    }),

    getWithAllocationForUser: Effect.fn("relay.environment_links.get_with_allocation_for_user")(
      function* (input) {
        yield* Effect.annotateCurrentSpan({
          "relay.environment_id": input.environmentId,
        });
        const { unspentProof } = input;
        const proofSpent = unspentProof
          ? exists(
              new QueryBuilder()
                .select({ jti: relayDpopProofs.jti })
                .from(relayDpopProofs)
                .where(
                  and(
                    eq(relayDpopProofs.thumbprint, unspentProof.thumbprint),
                    eq(relayDpopProofs.jti, unspentProof.jti),
                  ),
                ),
            )
          : sql`false`;
        return yield* db
          .select({
            link: linkSelection,
            allocation: allocationSelection,
            proofSpent: sql<boolean>`${proofSpent}`,
          })
          .from(relayEnvironmentLinks)
          .leftJoin(
            relayManagedEndpointAllocations,
            and(
              eq(relayManagedEndpointAllocations.userId, relayEnvironmentLinks.userId),
              eq(
                relayManagedEndpointAllocations.environmentId,
                relayEnvironmentLinks.environmentId,
              ),
            ),
          )
          .where(whereActiveLink(input))
          .limit(1)
          .pipe(
            Effect.map((rows) =>
              rows[0]
                ? {
                    link: toLinkedEnvironment(rows[0].link),
                    allocation: rows[0].allocation,
                    proofSpent: rows[0].proofSpent,
                  }
                : null,
            ),
            Effect.mapError(
              (cause) =>
                new EnvironmentLinkLookupPersistenceError({
                  userId: input.userId,
                  environmentId: input.environmentId,
                  cause,
                }),
            ),
          );
      },
    ),

    findActiveManagedForEnvironment: Effect.fn(
      "relay.environment_links.find_active_managed_for_environment",
    )(function* (input) {
      yield* Effect.annotateCurrentSpan({ "relay.environment_id": input.environmentId });
      return yield* db
        .select({
          userId: relayEnvironmentLinks.userId,
          environmentId: relayEnvironmentLinks.environmentId,
          environmentLabel: relayEnvironmentLinks.environmentLabel,
          environmentPublicKey: relayEnvironmentLinks.environmentPublicKey,
          endpointHttpBaseUrl: relayEnvironmentLinks.endpointHttpBaseUrl,
          endpointWsBaseUrl: relayEnvironmentLinks.endpointWsBaseUrl,
          endpointProviderKind: relayEnvironmentLinks.endpointProviderKind,
          createdAt: relayEnvironmentLinks.createdAt,
          holdWebhooksWhileOffline: relayEnvironmentLinks.holdWebhooksWhileOffline,
        })
        .from(relayEnvironmentLinks)
        .where(
          and(
            eq(relayEnvironmentLinks.environmentId, input.environmentId),
            isNull(relayEnvironmentLinks.revokedAt),
            eq(relayEnvironmentLinks.endpointProviderKind, "cloudflare_tunnel"),
            eq(relayEnvironmentLinks.managedTunnelsEnabled, true),
            input.userId === undefined ? undefined : eq(relayEnvironmentLinks.userId, input.userId),
            input.environmentPublicKey === undefined
              ? undefined
              : eq(relayEnvironmentLinks.environmentPublicKey, input.environmentPublicKey),
          ),
        )
        .pipe(
          Effect.map((rows) =>
            rows.map((row) => ({
              userId: row.userId,
              environmentId: row.environmentId as RelayClientEnvironmentRecord["environmentId"],
              label:
                row.environmentLabel.trim().length > 0 ? row.environmentLabel : row.environmentId,
              endpoint: {
                httpBaseUrl: row.endpointHttpBaseUrl,
                wsBaseUrl: row.endpointWsBaseUrl,
                providerKind:
                  row.endpointProviderKind as RelayClientEnvironmentRecord["endpoint"]["providerKind"],
              },
              environmentPublicKey: row.environmentPublicKey,
              linkedAt: row.createdAt,
              holdWebhooksWhileOffline: row.holdWebhooksWhileOffline,
            })),
          ),
          Effect.mapError(
            (cause) =>
              new EnvironmentLinkEnvironmentLookupPersistenceError({
                environmentId: input.environmentId,
                cause,
              }),
          ),
        );
    }),

    setHoldWebhooksWhileOffline: Effect.fn(
      "relay.environment_links.set_hold_webhooks_while_offline",
    )(function* (input) {
      yield* Effect.annotateCurrentSpan({ "relay.environment_id": input.environmentId });
      yield* db
        .update(relayEnvironmentLinks)
        .set({ holdWebhooksWhileOffline: input.holdWebhooksWhileOffline })
        .where(
          and(
            eq(relayEnvironmentLinks.environmentId, input.environmentId),
            eq(relayEnvironmentLinks.environmentPublicKey, input.environmentPublicKey),
            isNull(relayEnvironmentLinks.revokedAt),
          ),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new EnvironmentLinkEnvironmentLookupPersistenceError({
                environmentId: input.environmentId,
                cause,
              }),
          ),
        );
    }),

    updateLiveActivityPreference: Effect.fn(
      "relay.environment_links.update_live_activity_preference",
    )(function* (input) {
      const rows = yield* db
        .update(relayEnvironmentLinks)
        .set({
          liveActivitiesEnabled: input.liveActivitiesEnabled,
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        })
        .where(
          and(
            eq(relayEnvironmentLinks.userId, input.userId),
            eq(relayEnvironmentLinks.environmentId, input.environmentId),
            eq(relayEnvironmentLinks.environmentPublicKey, input.environmentPublicKey),
            isNull(relayEnvironmentLinks.revokedAt),
          ),
        )
        .returning({ environmentId: relayEnvironmentLinks.environmentId })
        .pipe(
          Effect.mapError(
            (cause) =>
              new EnvironmentLinkEnvironmentLookupPersistenceError({
                environmentId: input.environmentId,
                cause,
              }),
          ),
        );
      return rows.length > 0;
    }),

    updateManagedEndpoint: Effect.fn("relay.environment_links.update_managed_endpoint")(
      function* (input) {
        yield* Effect.annotateCurrentSpan({ "relay.environment_id": input.environmentId });
        const rows = yield* db
          .update(relayEnvironmentLinks)
          .set({
            endpointHttpBaseUrl: input.endpoint.httpBaseUrl,
            endpointWsBaseUrl: input.endpoint.wsBaseUrl,
            endpointProviderKind: input.endpoint.providerKind,
            updatedAt: DateTime.formatIso(yield* DateTime.now),
          })
          .where(
            and(
              eq(relayEnvironmentLinks.userId, input.userId),
              eq(relayEnvironmentLinks.environmentId, input.environmentId),
              eq(relayEnvironmentLinks.environmentPublicKey, input.environmentPublicKey),
              eq(relayEnvironmentLinks.endpointProviderKind, "cloudflare_tunnel"),
              eq(relayEnvironmentLinks.managedTunnelsEnabled, true),
              isNull(relayEnvironmentLinks.revokedAt),
            ),
          )
          .returning({ environmentId: relayEnvironmentLinks.environmentId })
          .pipe(
            Effect.mapError(
              (cause) =>
                new EnvironmentLinkEnvironmentLookupPersistenceError({
                  environmentId: input.environmentId,
                  cause,
                }),
            ),
          );
        return rows.length > 0;
      },
    ),

    revokeForUser: Effect.fn("relay.environment_links.revoke_for_user")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.environment_id": input.environmentId,
      });
      const revokedAt = DateTime.formatIso(yield* DateTime.now);
      return yield* db.$client
        .withTransaction(
          Effect.gen(function* () {
            const deleted = yield* db
              .delete(relayEnvironmentLinks)
              .where(
                and(
                  eq(relayEnvironmentLinks.userId, input.userId),
                  eq(relayEnvironmentLinks.environmentId, input.environmentId),
                  isNull(relayEnvironmentLinks.revokedAt),
                  notExists(unreleasedAllocationForLink()),
                ),
              )
              .returning({
                environmentId: relayEnvironmentLinks.environmentId,
                environmentPublicKey: relayEnvironmentLinks.environmentPublicKey,
              });
            const revokedRows =
              deleted.length > 0
                ? deleted
                : yield* db
                    .update(relayEnvironmentLinks)
                    .set({
                      revokedAt,
                      updatedAt: revokedAt,
                    })
                    .where(
                      and(
                        eq(relayEnvironmentLinks.userId, input.userId),
                        eq(relayEnvironmentLinks.environmentId, input.environmentId),
                        isNull(relayEnvironmentLinks.revokedAt),
                      ),
                    )
                    .returning({
                      environmentId: relayEnvironmentLinks.environmentId,
                      environmentPublicKey: relayEnvironmentLinks.environmentPublicKey,
                    });
            for (const row of revokedRows) {
              yield* invalidateSlackGrantForOwnerLink({
                ownerUserId: input.userId,
                environmentId: row.environmentId,
                environmentPublicKey: row.environmentPublicKey,
                nowIso: revokedAt,
              });
            }
            return revokedRows.length > 0;
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new EnvironmentLinkRevokePersistenceError({
                userId: input.userId,
                environmentId: input.environmentId,
                cause,
              }),
          ),
        );
    }),

    pruneRevokedForUser: Effect.fn("relay.environment_links.prune_revoked_for_user")(
      function* (input) {
        yield* Effect.annotateCurrentSpan({
          "relay.environment_id": input.environmentId,
        });
        yield* db
          .delete(relayEnvironmentLinks)
          .where(
            and(
              eq(relayEnvironmentLinks.userId, input.userId),
              eq(relayEnvironmentLinks.environmentId, input.environmentId),
              isNotNull(relayEnvironmentLinks.revokedAt),
              notExists(unreleasedAllocationForLink()),
            ),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new EnvironmentLinkRevokePersistenceError({
                  userId: input.userId,
                  environmentId: input.environmentId,
                  cause,
                }),
            ),
          );
      },
    ),

    pruneRevoked: Effect.gen(function* () {
      const before = DateTime.formatIso(
        DateTime.subtract(yield* DateTime.now, { days: REVOKED_ENVIRONMENT_LINK_RETENTION_DAYS }),
      );
      yield* Effect.annotateCurrentSpan({ "relay.environment_links_prune.before": before });
      // Tunnel limits read a revoked link to skip an allocation whose teardown is still owed.
      const prunable = and(
        lt(relayEnvironmentLinks.revokedAt, before),
        notExists(
          new QueryBuilder()
            .select({ userId: relayManagedEndpointAllocations.userId })
            .from(relayManagedEndpointAllocations)
            .where(
              and(
                eq(relayManagedEndpointAllocations.userId, relayEnvironmentLinks.userId),
                eq(
                  relayManagedEndpointAllocations.environmentId,
                  relayEnvironmentLinks.environmentId,
                ),
              ),
            ),
        ),
      );
      const keys = yield* db
        .select({
          userId: relayEnvironmentLinks.userId,
          environmentId: relayEnvironmentLinks.environmentId,
        })
        .from(relayEnvironmentLinks)
        .where(prunable)
        .limit(ENVIRONMENT_LINK_PRUNE_BATCH_SIZE);
      if (keys.length === 0) return 0;
      const deleted = yield* db
        .delete(relayEnvironmentLinks)
        .where(
          and(
            prunable,
            or(
              ...keys.map((key) =>
                and(
                  eq(relayEnvironmentLinks.userId, key.userId),
                  eq(relayEnvironmentLinks.environmentId, key.environmentId),
                ),
              ),
            ),
          ),
        )
        .returning({ environmentId: relayEnvironmentLinks.environmentId });
      yield* Effect.annotateCurrentSpan({
        "relay.environment_links_prune.deleted": deleted.length,
      });
      return deleted.length;
    }).pipe(
      Effect.mapError((cause) => new EnvironmentLinkPrunePersistenceError({ cause })),
      Effect.withSpan("relay.environment_links.prune_revoked"),
    ),
  });
});

export const layer = Layer.effect(EnvironmentLinks, make);
