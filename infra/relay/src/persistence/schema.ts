import { sql } from "drizzle-orm";
import type {
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
  RelayAgentAwarenessPreferences,
  RelayHostRequestObserved,
  RelayHostRequestReported,
  RelayHostRequestStatus,
  RelayManagedEndpointOrigin,
} from "@t3tools/contracts/relay";
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgSequence,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";

export const relayMobileDevices = pgTable(
  "relay_mobile_devices",
  {
    userId: varchar("user_id", { length: 255 }).notNull(),
    deviceId: varchar("device_id", { length: 255 }).notNull(),
    label: text("label").notNull().default("iOS device"),
    platform: varchar("platform", { length: 16 }).notNull().$type<"ios" | "android">(),
    iosMajorVersion: integer("ios_major_version"),
    androidApiLevel: integer("android_api_level"),
    appVersion: varchar("app_version", { length: 64 }),
    bundleId: varchar("bundle_id", { length: 255 }),
    apsEnvironment: varchar("aps_environment", { length: 16 }).$type<"sandbox" | "production">(),
    pushToken: text("push_token"),
    pushToStartToken: text("push_to_start_token"),
    preferencesJson: jsonb("preferences_json").notNull().$type<RelayAgentAwarenessPreferences>(),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.deviceId] }),
    uniqueIndex("idx_relay_mobile_devices_push_token").on(table.pushToken),
    uniqueIndex("idx_relay_mobile_devices_push_to_start_token").on(table.pushToStartToken),
  ],
);

export const relayLiveActivities = pgTable(
  "relay_live_activities",
  {
    userId: varchar("user_id", { length: 255 }).notNull(),
    deviceId: varchar("device_id", { length: 255 }).notNull(),
    activityPushToken: text("activity_push_token"),
    remoteStartQueuedAt: varchar("remote_start_queued_at", { length: 64 }),
    remoteStartedAt: varchar("remote_started_at", { length: 64 }),
    endedAt: varchar("ended_at", { length: 64 }),
    lastAggregateJson: jsonb("last_aggregate_json").$type<RelayAgentActivityAggregateState>(),
    lastLiveActivityDeliveryAt: varchar("last_live_activity_delivery_at", { length: 64 }),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.deviceId] }),
    uniqueIndex("idx_relay_live_activities_activity_push_token").on(table.activityPushToken),
  ],
);

export const relayEnvironmentLinks = pgTable(
  "relay_environment_links",
  {
    userId: varchar("user_id", { length: 191 }).notNull(),
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    environmentLabel: text("environment_label").notNull().default("T3 Environment"),
    environmentPublicKey: text("environment_public_key").notNull(),
    endpointHttpBaseUrl: text("endpoint_http_base_url").notNull(),
    endpointWsBaseUrl: text("endpoint_ws_base_url").notNull(),
    endpointProviderKind: varchar("endpoint_provider_kind", { length: 32 }).notNull(),
    notificationsEnabled: boolean("notifications_enabled").notNull().default(true),
    liveActivitiesEnabled: boolean("live_activities_enabled").notNull().default(true),
    managedTunnelsEnabled: boolean("managed_tunnels_enabled").notNull().default(false),
    holdWebhooksWhileOffline: boolean("hold_webhooks_while_offline").notNull().default(false),
    createdByDeviceId: varchar("created_by_device_id", { length: 191 }),
    revokedAt: varchar("revoked_at", { length: 64 }),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.environmentId] }),
    index("idx_relay_environment_links_environment").on(table.environmentId, table.revokedAt),
  ],
);

export const relayManagedEndpointAllocations = pgTable(
  "relay_managed_endpoint_allocations",
  {
    userId: varchar("user_id", { length: 191 }).notNull(),
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    hostname: text("hostname").notNull(),
    tunnelId: varchar("tunnel_id", { length: 191 }),
    tunnelName: text("tunnel_name").notNull(),
    dnsRecordId: varchar("dns_record_id", { length: 191 }),
    readyAt: varchar("ready_at", { length: 64 }),
    recoveryEnabledAt: varchar("recovery_enabled_at", { length: 64 }),
    recoveryEnvironmentPublicKey: text("recovery_environment_public_key"),
    tunnelReleasedAt: varchar("tunnel_released_at", { length: 64 }),
    // Sealed with the Worker's connector token key; see ManagedEndpointConnectorTokens.ts.
    connectorToken: text("connector_token"),
    origin: jsonb("origin").$type<RelayManagedEndpointOrigin>(),
    generation: integer("generation").notNull().default(0),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.environmentId] }),
    uniqueIndex("idx_relay_managed_endpoint_allocations_hostname").on(table.hostname),
    uniqueIndex("idx_relay_managed_endpoint_allocations_tunnel_name").on(table.tunnelName),
  ],
);

// One row per upstream API whose rate limit is shared by every Worker
// isolate, so a 429 seen by one isolate pauses the rest.
export const relayUpstreamApiPauses = pgTable("relay_upstream_api_pauses", {
  api: varchar("api", { length: 64 }).primaryKey(),
  pausedUntilMs: bigint("paused_until_ms", { mode: "number" }).notNull(),
});

export const relayManagedTunnelLimits = pgTable("relay_managed_tunnel_limits", {
  userId: varchar("user_id", { length: 191 }).primaryKey(),
  maxTunnels: integer("max_tunnels").notNull(),
  createdAt: varchar("created_at", { length: 64 }).notNull(),
  updatedAt: varchar("updated_at", { length: 64 }).notNull(),
});

export const relayEnvironmentCredentials = pgTable(
  "relay_environment_credentials",
  {
    credentialId: varchar("credential_id", { length: 64 }).primaryKey(),
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    environmentPublicKey: text("environment_public_key").notNull(),
    credentialHash: varchar("credential_hash", { length: 191 }).notNull(),
    revokedAt: varchar("revoked_at", { length: 64 }),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    uniqueIndex("idx_relay_environment_credentials_hash").on(table.credentialHash),
    index("idx_relay_environment_credentials_environment_key").on(
      table.environmentId,
      table.environmentPublicKey,
      table.revokedAt,
    ),
  ],
);

export const relayAgentActivityRows = pgTable(
  "relay_agent_activity_rows",
  {
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    environmentPublicKey: text("environment_public_key").notNull(),
    threadId: varchar("thread_id", { length: 512 }).notNull(),
    // JSON null is a tombstone, kept so a replayed older publish cannot recreate the thread.
    stateJson: jsonb("state_json").notNull().$type<RelayAgentActivityState | null>(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    // Every publish proof `jti` applied in the current and previous window, by the relay's clock.
    // Null on rows last written before these columns existed.
    proofWindowStart: integer("proof_window_start"),
    proofJtis: text("proof_jtis").array(),
    previousProofJtis: text("previous_proof_jtis").array(),
  },
  (table) => [
    primaryKey({ columns: [table.environmentId, table.environmentPublicKey, table.threadId] }),
  ],
);

export const relayDeliveryAttempts = pgTable(
  "relay_delivery_attempts",
  {
    id: varchar("id", { length: 36 }).notNull(),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    userId: varchar("user_id", { length: 255 }),
    environmentId: varchar("environment_id", { length: 191 }),
    threadId: varchar("thread_id", { length: 512 }),
    deviceId: varchar("device_id", { length: 255 }),
    kind: varchar("kind", { length: 64 }).notNull(),
    sourceJobId: varchar("source_job_id", { length: 64 }).primaryKey(),
    tokenSuffix: varchar("token_suffix", { length: 16 }),
    apnsStatus: integer("apns_status"),
    apnsReason: text("apns_reason"),
    apnsId: varchar("apns_id", { length: 128 }),
    transportError: text("transport_error"),
  },
  // No other index: rows live for minutes, so pruning and account deletion scan the table.
);

export const relayDpopProofs = pgTable(
  "relay_dpop_proofs",
  {
    thumbprint: varchar("thumbprint", { length: 128 }).notNull(),
    jti: varchar("jti", { length: 255 }).notNull(),
    iat: integer("iat").notNull(),
    expiresAt: varchar("expires_at", { length: 64 }).notNull(),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
  },
  (table) => [
    // No index on expires_at: pruning a few minutes of proofs is cheaper as a scan than
    // maintaining a second index on every request's insert.
    primaryKey({ columns: [table.thumbprint, table.jti] }),
  ],
);

// Clerk account deletions: pending until a pass succeeds after every relay token issued before
// the request has expired, then kept as the record of what was deleted and when. Re-run after a
// backup restore by clearing completed_at.
export const relayAccountDeletions = pgTable(
  "relay_account_deletions",
  {
    userId: varchar("user_id", { length: 255 }).primaryKey(),
    requestedAt: varchar("requested_at", { length: 64 }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    completedAt: varchar("completed_at", { length: 64 }),
    // Where to send the deletion notice. Cleared once it is sent, or given up on.
    notifyEmail: varchar("notify_email", { length: 320 }),
    // When sending the notice last failed, so the next sweep tries untried notices first.
    notifyFailedAt: varchar("notify_failed_at", { length: 64 }),
  },
  (table) => [
    index("idx_relay_account_deletions_pending")
      .on(table.attempts, table.requestedAt)
      .where(sql`${table.completedAt} is null`),
  ],
);

export const relayArtifactShares = pgTable(
  "relay_artifact_shares",
  {
    shareId: varchar("share_id", { length: 36 }).primaryKey(),
    shareTokenHash: varchar("share_token_hash", { length: 64 }).notNull(),
    ownerUserId: varchar("owner_user_id", { length: 191 }).notNull(),
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    environmentPublicKey: text("environment_public_key").notNull(),
    sourceProjectHash: varchar("source_project_hash", { length: 64 }).notNull(),
    sourceArtifactId: varchar("source_artifact_id", { length: 191 }).notNull(),
    slug: varchar("slug", { length: 128 }).notNull(),
    title: varchar("title", { length: 256 }).notNull(),
    kind: varchar("kind", { length: 32 })
      .notNull()
      .$type<"markdown" | "html" | "json" | "code_ref" | "image" | "canvas">(),
    mimeType: varchar("mime_type", { length: 128 }).notNull(),
    summary: text("summary").notNull(),
    tagsJson: jsonb("tags_json").notNull().$type<ReadonlyArray<string>>(),
    ownerDisplayName: varchar("owner_display_name", { length: 128 }),
    accessMode: varchar("access_mode", { length: 16 }).notNull().$type<"email_list" | "public">(),
    defaultRole: varchar("default_role", { length: 16 })
      .notNull()
      .$type<"viewer" | "commenter" | "editor">(),
    publishedVersion: integer("published_version").notNull(),
    snapshotSeq: integer("snapshot_seq").notNull(),
    contentSha256: varchar("content_sha256", { length: 64 }).notNull(),
    contentByteSize: integer("content_byte_size").notNull(),
    r2ObjectKey: text("r2_object_key").notNull(),
    commentsSyncCursor: bigint("comments_sync_cursor", { mode: "number" }).notNull().default(0),
    revokedAt: varchar("revoked_at", { length: 64 }),
    takedownAt: varchar("takedown_at", { length: 64 }),
    takedownReason: text("takedown_reason"),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    uniqueIndex("idx_relay_artifact_shares_token_hash").on(table.shareTokenHash),
    uniqueIndex("idx_relay_artifact_shares_active_source")
      .on(
        table.ownerUserId,
        table.environmentId,
        table.environmentPublicKey,
        table.sourceArtifactId,
      )
      .where(sql`${table.revokedAt} is null`),
    index("idx_relay_artifact_shares_owner").on(table.ownerUserId, table.revokedAt),
    index("idx_relay_artifact_shares_env").on(
      table.environmentId,
      table.environmentPublicKey,
      table.revokedAt,
    ),
  ],
);

export const relayArtifactShareGrants = pgTable(
  "relay_artifact_share_grants",
  {
    id: varchar("id", { length: 36 }).primaryKey(),
    shareId: varchar("share_id", { length: 36 })
      .notNull()
      .references(() => relayArtifactShares.shareId, { onDelete: "cascade" }),
    grantType: varchar("grant_type", { length: 16 }).notNull().$type<"email" | "domain">(),
    principalNormalized: varchar("principal_normalized", { length: 320 }).notNull(),
    role: varchar("role", { length: 16 }).notNull().$type<"viewer" | "commenter" | "editor">(),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
  },
  (table) => [
    uniqueIndex("idx_relay_artifact_share_grants_unique").on(
      table.shareId,
      table.grantType,
      table.principalNormalized,
    ),
    index("idx_relay_artifact_share_grants_share").on(table.shareId),
  ],
);

export const relayArtifactShareReports = pgTable(
  "relay_artifact_share_reports",
  {
    id: varchar("id", { length: 36 }).primaryKey(),
    shareId: varchar("share_id", { length: 36 })
      .notNull()
      .references(() => relayArtifactShares.shareId, { onDelete: "cascade" }),
    reporterUserId: varchar("reporter_user_id", { length: 191 }),
    reporterIpHash: varchar("reporter_ip_hash", { length: 64 }).notNull(),
    reason: varchar("reason", { length: 32 }).notNull(),
    details: text("details").notNull(),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
  },
  (table) => [index("idx_relay_artifact_share_reports_share").on(table.shareId, table.createdAt)],
);

export const relayArtifactShareCommentsSeq = pgSequence("relay_artifact_share_comments_seq");

export const relayArtifactShareComments = pgTable(
  "relay_artifact_share_comments",
  {
    id: varchar("id", { length: 36 }).primaryKey(),
    shareId: varchar("share_id", { length: 36 })
      .notNull()
      .references(() => relayArtifactShares.shareId, { onDelete: "cascade" }),
    seq: bigint("seq", { mode: "number" }).notNull(),
    parentCommentId: varchar("parent_comment_id", { length: 36 }),
    origin: varchar("origin", { length: 16 }).notNull().$type<"external" | "hub">(),
    artifactVersion: integer("artifact_version").notNull(),
    anchorKind: varchar("anchor_kind", { length: 16 })
      .notNull()
      .$type<"text_range" | "document" | "element">(),
    elementSelector: varchar("element_selector", { length: 512 }),
    anchorQuote: text("anchor_quote").notNull().default(""),
    anchorPrefixContext: text("anchor_prefix_context").notNull().default(""),
    anchorSuffixContext: text("anchor_suffix_context").notNull().default(""),
    anchorStartOffset: integer("anchor_start_offset").notNull().default(0),
    anchorEndOffset: integer("anchor_end_offset").notNull().default(0),
    authorUserId: varchar("author_user_id", { length: 191 }).notNull(),
    authorDisplayName: varchar("author_display_name", { length: 128 }).notNull(),
    authorEmail: varchar("author_email", { length: 320 }),
    body: text("body").notNull(),
    resolvedAt: varchar("resolved_at", { length: 64 }),
    resolvedBy: varchar("resolved_by", { length: 128 }),
    hiddenAt: varchar("hidden_at", { length: 64 }),
    hiddenBy: varchar("hidden_by", { length: 191 }),
    deletedAt: varchar("deleted_at", { length: 64 }),
    deletedBy: varchar("deleted_by", { length: 191 }),
    hubSyncedAt: varchar("hub_synced_at", { length: 64 }),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    index("idx_relay_artifact_share_comments_share_seq").on(table.shareId, table.seq),
    index("idx_relay_artifact_share_comments_share_created").on(table.shareId, table.createdAt),
    index("idx_relay_artifact_share_comments_seq").on(table.seq),
    index("idx_relay_artifact_share_comments_author").on(table.authorUserId),
  ],
);

export const relaySlackWorkspaces = pgTable("relay_slack_workspaces", {
  teamId: varchar("team_id", { length: 64 }).primaryKey(),
  teamName: text("team_name").notNull(),
  appId: varchar("app_id", { length: 64 }).notNull(),
  botUserId: varchar("bot_user_id", { length: 64 }).notNull(),
  botTokenCiphertext: text("bot_token_ciphertext"),
  botTokenIv: varchar("bot_token_iv", { length: 64 }),
  tokenKeyVersion: integer("token_key_version").notNull().default(1),
  scopes: text("scopes").notNull(),
  status: varchar("status", { length: 32 }).notNull().$type<"active" | "revoked">(),
  installedAt: varchar("installed_at", { length: 64 }).notNull(),
  revokedAt: varchar("revoked_at", { length: 64 }),
  updatedAt: varchar("updated_at", { length: 64 }).notNull(),
});

export const relaySlackInstallations = pgTable(
  "relay_slack_installations",
  {
    installationId: varchar("installation_id", { length: 36 }).primaryKey(),
    teamId: varchar("team_id", { length: 64 })
      .notNull()
      .references(() => relaySlackWorkspaces.teamId, { onDelete: "cascade" }),
    slackUserId: varchar("slack_user_id", { length: 64 }).notNull(),
    ownerUserId: varchar("owner_user_id", { length: 191 }).notNull(),
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    environmentPublicKey: text("environment_public_key").notNull(),
    status: varchar("status", { length: 32 }).notNull().$type<"active" | "reauth_required">(),
    dmChannelId: varchar("dm_channel_id", { length: 64 }),
    homeChannelsJson: jsonb("home_channels_json")
      .notNull()
      .default([])
      .$type<ReadonlyArray<string>>(),
    hasEnabledHubs: boolean("has_enabled_hubs"),
    completedAttemptId: varchar("completed_attempt_id", { length: 128 }),
    lastOfflineNoticeAt: varchar("last_offline_notice_at", { length: 64 }),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    uniqueIndex("idx_relay_slack_installations_active_team_user")
      .on(table.teamId, table.slackUserId)
      .where(sql`${table.status} = 'active'`),
    uniqueIndex("idx_relay_slack_installations_env").on(
      table.environmentId,
      table.environmentPublicKey,
    ),
    index("idx_relay_slack_installations_owner").on(table.ownerUserId),
    index("idx_relay_slack_installations_team").on(table.teamId),
  ],
);

export const relaySlackThreadRoutes = pgTable(
  "relay_slack_thread_routes",
  {
    teamId: varchar("team_id", { length: 64 }).notNull(),
    channelId: varchar("channel_id", { length: 64 }).notNull(),
    threadTs: varchar("thread_ts", { length: 64 }).notNull(),
    installationId: varchar("installation_id", { length: 36 })
      .notNull()
      .references(() => relaySlackInstallations.installationId, { onDelete: "cascade" }),
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    authorizedMessageTsJson: jsonb("authorized_message_ts_json")
      .notNull()
      .default([])
      .$type<ReadonlyArray<string>>(),
    confirmedAt: varchar("confirmed_at", { length: 64 }),
    lastInboundAt: varchar("last_inbound_at", { length: 64 }),
    lastOfflineNoticeAt: varchar("last_offline_notice_at", { length: 64 }),
    expiresAt: varchar("expires_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.teamId, table.channelId, table.threadTs] }),
    index("idx_relay_slack_thread_routes_installation").on(table.installationId),
    index("idx_relay_slack_thread_routes_expires").on(table.expiresAt),
  ],
);

export const relaySlackChannelRoutes = pgTable(
  "relay_slack_channel_routes",
  {
    teamId: varchar("team_id", { length: 64 }).notNull(),
    channelId: varchar("channel_id", { length: 64 }).notNull(),
    installationId: varchar("installation_id", { length: 36 })
      .notNull()
      .references(() => relaySlackInstallations.installationId, { onDelete: "cascade" }),
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.teamId, table.channelId] }),
    index("idx_relay_slack_channel_routes_installation").on(table.installationId),
  ],
);

export const relaySlackAliasRoutes = pgTable(
  "relay_slack_alias_routes",
  {
    teamId: varchar("team_id", { length: 64 }).notNull(),
    aliasType: varchar("alias_type", { length: 32 }).notNull().$type<"subteam">(),
    aliasKey: varchar("alias_key", { length: 64 }).notNull(),
    installationId: varchar("installation_id", { length: 36 })
      .notNull()
      .references(() => relaySlackInstallations.installationId, { onDelete: "cascade" }),
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    projectId: varchar("project_id", { length: 191 }),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.teamId, table.aliasType, table.aliasKey] }),
    index("idx_relay_slack_alias_routes_installation").on(table.installationId),
  ],
);

// Per-installation read/reply grants when an explicit Hub tag (`<!subteam^>` / `<#C...>`)
// targets another installation inside a thread already owned by a different installation.
export const relaySlackThreadGrants = pgTable(
  "relay_slack_thread_grants",
  {
    teamId: varchar("team_id", { length: 64 }).notNull(),
    channelId: varchar("channel_id", { length: 64 }).notNull(),
    threadTs: varchar("thread_ts", { length: 64 }).notNull(),
    installationId: varchar("installation_id", { length: 36 })
      .notNull()
      .references(() => relaySlackInstallations.installationId, { onDelete: "cascade" }),
    authorizedMessageTsJson: jsonb("authorized_message_ts_json")
      .notNull()
      .default([])
      .$type<ReadonlyArray<string>>(),
    lastInboundAt: varchar("last_inbound_at", { length: 64 }).notNull(),
    expiresAt: varchar("expires_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.teamId, table.channelId, table.threadTs, table.installationId],
    }),
    index("idx_relay_slack_thread_grants_installation").on(table.installationId),
    index("idx_relay_slack_thread_grants_expires").on(table.expiresAt),
  ],
);

export const relaySlackOAuthStates = pgTable(
  "relay_slack_oauth_states",
  {
    stateId: varchar("state_id", { length: 36 }).primaryKey(),
    launchTokenHash: varchar("launch_token_hash", { length: 64 }).notNull(),
    stateHash: varchar("state_hash", { length: 64 }),
    csrfNonceHash: varchar("csrf_nonce_hash", { length: 64 }),
    ownerUserId: varchar("owner_user_id", { length: 191 }).notNull(),
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    environmentPublicKey: text("environment_public_key").notNull(),
    clientAttemptId: varchar("client_attempt_id", { length: 128 }).notNull(),
    returnSurface: varchar("return_surface", { length: 16 })
      .notNull()
      .$type<"web" | "desktop" | "mobile">(),
    launchConsumedAt: varchar("launch_consumed_at", { length: 64 }),
    expiresAt: varchar("expires_at", { length: 64 }).notNull(),
    consumedAt: varchar("consumed_at", { length: 64 }),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
  },
  (table) => [
    uniqueIndex("idx_relay_slack_oauth_states_launch_token_hash").on(table.launchTokenHash),
    uniqueIndex("idx_relay_slack_oauth_states_state_hash").on(table.stateHash),
    index("idx_relay_slack_oauth_states_owner").on(table.ownerUserId),
    index("idx_relay_slack_oauth_states_expires").on(table.expiresAt),
  ],
);

// Machines asking to join an account without holding its credentials. Rows store a digest of the
// intended address, never the address. `linked` means the approval was claimed once; it is terminal.
// The cron deletes rows a week after they expire.
export const relayHostRequests = pgTable(
  "relay_host_requests",
  {
    requestId: varchar("request_id", { length: 64 }).primaryKey(),
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    environmentPublicKey: text("environment_public_key").notNull(),
    hostKeyThumbprint: varchar("host_key_thumbprint", { length: 64 }).notNull(),
    addressDigest: varchar("address_digest", { length: 64 }).notNull(),
    networkDigest: varchar("network_digest", { length: 64 }),
    managedTunnelsEnabled: boolean("managed_tunnels_enabled").notNull(),
    reportedJson: jsonb("reported_json").notNull().$type<RelayHostRequestReported>(),
    observedJson: jsonb("observed_json").$type<RelayHostRequestObserved>(),
    status: varchar("status", { length: 16 }).notNull().$type<RelayHostRequestStatus>(),
    approverUserId: varchar("approver_user_id", { length: 255 }),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    lastSeenAt: varchar("last_seen_at", { length: 64 }).notNull(),
    expiresAt: varchar("expires_at", { length: 64 }).notNull(),
    decidedAt: varchar("decided_at", { length: 64 }),
  },
  (table) => [
    index("idx_relay_host_requests_address").on(table.addressDigest, table.createdAt),
    uniqueIndex("idx_relay_host_requests_active_key")
      .on(table.environmentId, table.hostKeyThumbprint)
      .where(sql`${table.status} in ('pending', 'approved')`),
    index("idx_relay_host_requests_expires").on(table.expiresAt),
    index("idx_relay_host_requests_approver")
      .on(table.approverUserId)
      .where(sql`${table.status} = 'approved'`),
  ],
);

export const relayHostRequestAddresses = pgTable("relay_host_request_addresses", {
  userId: varchar("user_id", { length: 255 }).primaryKey(),
  digests: jsonb("digests").notNull().$type<string[]>(),
  expiresAt: varchar("expires_at", { length: 64 }).notNull(),
});
