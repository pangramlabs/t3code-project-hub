CREATE TABLE "relay_slack_alias_routes" (
	"team_id" varchar(64),
	"alias_type" varchar(32),
	"alias_key" varchar(64),
	"installation_id" varchar(36) NOT NULL,
	"environment_id" varchar(191) NOT NULL,
	"project_id" varchar(191),
	"updated_at" varchar(64) NOT NULL,
	CONSTRAINT "relay_slack_alias_routes_pkey" PRIMARY KEY("team_id","alias_type","alias_key")
);
--> statement-breakpoint
CREATE TABLE "relay_slack_channel_routes" (
	"team_id" varchar(64),
	"channel_id" varchar(64),
	"installation_id" varchar(36) NOT NULL,
	"environment_id" varchar(191) NOT NULL,
	"updated_at" varchar(64) NOT NULL,
	CONSTRAINT "relay_slack_channel_routes_pkey" PRIMARY KEY("team_id","channel_id")
);
--> statement-breakpoint
CREATE TABLE "relay_slack_thread_grants" (
	"team_id" varchar(64),
	"channel_id" varchar(64),
	"thread_ts" varchar(64),
	"installation_id" varchar(36),
	"authorized_message_ts_json" jsonb DEFAULT '[]' NOT NULL,
	"last_inbound_at" varchar(64) NOT NULL,
	"expires_at" varchar(64) NOT NULL,
	CONSTRAINT "relay_slack_thread_grants_pkey" PRIMARY KEY("team_id","channel_id","thread_ts","installation_id")
);
--> statement-breakpoint
ALTER TABLE "relay_slack_installations" ADD COLUMN "has_enabled_hubs" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "relay_slack_thread_routes" ADD COLUMN "confirmed_at" varchar(64);--> statement-breakpoint
CREATE INDEX "idx_relay_slack_alias_routes_installation" ON "relay_slack_alias_routes" ("installation_id");--> statement-breakpoint
CREATE INDEX "idx_relay_slack_channel_routes_installation" ON "relay_slack_channel_routes" ("installation_id");--> statement-breakpoint
CREATE INDEX "idx_relay_slack_thread_grants_installation" ON "relay_slack_thread_grants" ("installation_id");--> statement-breakpoint
CREATE INDEX "idx_relay_slack_thread_grants_expires" ON "relay_slack_thread_grants" ("expires_at");--> statement-breakpoint
ALTER TABLE "relay_slack_alias_routes" ADD CONSTRAINT "relay_slack_alias_routes_hPdy9rGm7LTv_fkey" FOREIGN KEY ("installation_id") REFERENCES "relay_slack_installations"("installation_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "relay_slack_channel_routes" ADD CONSTRAINT "relay_slack_channel_routes_KyeHLnSUsv2s_fkey" FOREIGN KEY ("installation_id") REFERENCES "relay_slack_installations"("installation_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "relay_slack_thread_grants" ADD CONSTRAINT "relay_slack_thread_grants_g1rw9UcWTtlu_fkey" FOREIGN KEY ("installation_id") REFERENCES "relay_slack_installations"("installation_id") ON DELETE CASCADE;--> statement-breakpoint
UPDATE "relay_slack_thread_routes" SET "confirmed_at" = COALESCE("last_inbound_at", to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) WHERE "confirmed_at" IS NULL;--> statement-breakpoint
UPDATE "relay_slack_installations" SET "has_enabled_hubs" = true WHERE jsonb_typeof("home_channels_json") = 'array' AND jsonb_array_length("home_channels_json") > 0;