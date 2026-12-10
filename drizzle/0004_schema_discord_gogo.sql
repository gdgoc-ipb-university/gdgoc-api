CREATE TABLE "bot_event_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"event_id" text NOT NULL,
	"content" text NOT NULL,
	"updated_at" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bot_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"tokens" double precision NOT NULL,
	"tokens_at" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "discord_link_tries" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"owner_id" text NOT NULL,
	"tokens" double precision NOT NULL,
	"tokens_at" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "discord_links" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"owner_id" text NOT NULL,
	"discord_id" text NOT NULL,
	"username" text,
	"linked_at" double precision NOT NULL,
	"join_status" text NOT NULL,
	"attempts" double precision NOT NULL,
	"last_synced_at" double precision,
	"last_error" text,
	"roles" text[],
	"roles_synced_at" double precision,
	"role_error" text,
	"role_job_id" text,
	"role_rerun" boolean,
	CONSTRAINT "discord_links_join_status_values" CHECK ("discord_links"."join_status" in ('pending', 'joined', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "discord_role_removals" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"discord_id" text NOT NULL,
	"requested_at" double precision NOT NULL,
	"attempts" double precision NOT NULL,
	"last_error" text,
	"job_id" text
);
--> statement-breakpoint
CREATE TABLE "gogo_activity" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"day" text NOT NULL,
	"channel_id" text NOT NULL,
	"answers" double precision NOT NULL,
	"chime_ins" double precision NOT NULL,
	"reactions" double precision NOT NULL,
	"requests" double precision NOT NULL,
	"limited" double precision NOT NULL,
	"learned" double precision NOT NULL,
	"cost_micro_usd" double precision NOT NULL,
	"updated_at" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gogo_audit" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"at" double precision NOT NULL,
	"via" text NOT NULL,
	"actor_id" text,
	"discord_id" text,
	"action" text NOT NULL,
	"target" text NOT NULL,
	"detail" text,
	CONSTRAINT "gogo_audit_via_values" CHECK ("gogo_audit"."via" in ('dashboard', 'discord', 'chat', 'gogo')),
	CONSTRAINT "gogo_audit_action_values" CHECK ("gogo_audit"."action" in ('factAdded', 'factEdited', 'factPinned', 'factUnpinned', 'factDeleted', 'teacherAllowed', 'teacherRemoved', 'channelChanged', 'channelsReset', 'imported'))
);
--> statement-breakpoint
CREATE TABLE "gogo_channels" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"channel_id" text NOT NULL,
	"name" text NOT NULL,
	"category" text,
	"position" double precision NOT NULL,
	"env_chat" boolean NOT NULL,
	"gone" boolean NOT NULL,
	"gone_at" double precision,
	"reads" boolean NOT NULL,
	"chimes" boolean NOT NULL,
	"liveliness" text NOT NULL,
	"paused" boolean NOT NULL,
	"paused_until" double precision,
	"version" double precision NOT NULL,
	"updated_at" double precision NOT NULL,
	CONSTRAINT "gogo_channels_liveliness_values" CHECK ("gogo_channels"."liveliness" in ('quiet', 'normal', 'lively'))
);
--> statement-breakpoint
CREATE TABLE "gogo_days" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"day" text NOT NULL,
	"limits" jsonb NOT NULL,
	"updated_at" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gogo_fact_vectors" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"fact_id" text NOT NULL,
	"text" text NOT NULL,
	"embedding" vector(1024) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gogo_facts" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"kind" text NOT NULL,
	"text" text NOT NULL,
	"topic" text NOT NULL,
	"source" text NOT NULL,
	"teacher_id" text,
	"triggers" text[] NOT NULL,
	"pinned" boolean NOT NULL,
	"created_at" double precision NOT NULL,
	"last_used_at" double precision NOT NULL,
	"version" double precision NOT NULL,
	"ref" text,
	"added_by" text,
	"deleted_at" double precision,
	CONSTRAINT "gogo_facts_kind_values" CHECK ("gogo_facts"."kind" in ('fact', 'rule')),
	CONSTRAINT "gogo_facts_source_values" CHECK ("gogo_facts"."source" in ('staff', 'trusted', 'member'))
);
--> statement-breakpoint
CREATE TABLE "gogo_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"tokens" double precision NOT NULL,
	"tokens_at" double precision NOT NULL,
	"last_seen_at" double precision
);
--> statement-breakpoint
CREATE TABLE "gogo_state" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"version" double precision NOT NULL,
	"floor" double precision NOT NULL,
	"channels_configured" boolean NOT NULL,
	"imported_at" double precision,
	"store_id" text
);
--> statement-breakpoint
CREATE TABLE "gogo_teachers" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"discord_id" text NOT NULL,
	"name" text,
	"allowed_at" double precision NOT NULL,
	"allowed_by" text NOT NULL,
	"version" double precision NOT NULL,
	"removed_at" double precision
);
--> statement-breakpoint
CREATE INDEX "bot_event_versions_by_event" ON "bot_event_versions" USING btree ("event_id","creation_time");--> statement-breakpoint
CREATE INDEX "discord_link_tries_by_owner" ON "discord_link_tries" USING btree ("owner_id","creation_time");--> statement-breakpoint
CREATE INDEX "discord_links_by_owner" ON "discord_links" USING btree ("owner_id","creation_time");--> statement-breakpoint
CREATE INDEX "discord_links_by_discord" ON "discord_links" USING btree ("discord_id","creation_time");--> statement-breakpoint
CREATE INDEX "discord_links_search_username" ON "discord_links" USING gin (to_tsvector('simple', "username"));--> statement-breakpoint
CREATE INDEX "discord_role_removals_by_discord" ON "discord_role_removals" USING btree ("discord_id","creation_time");--> statement-breakpoint
CREATE INDEX "gogo_activity_by_day" ON "gogo_activity" USING btree ("day","channel_id","creation_time");--> statement-breakpoint
CREATE INDEX "gogo_audit_by_at" ON "gogo_audit" USING btree ("at","creation_time");--> statement-breakpoint
CREATE INDEX "gogo_channels_by_channel" ON "gogo_channels" USING btree ("channel_id","creation_time");--> statement-breakpoint
CREATE INDEX "gogo_channels_by_version" ON "gogo_channels" USING btree ("version","creation_time");--> statement-breakpoint
CREATE INDEX "gogo_days_by_day" ON "gogo_days" USING btree ("day","creation_time");--> statement-breakpoint
CREATE INDEX "gogo_fact_vectors_by_fact" ON "gogo_fact_vectors" USING btree ("fact_id","creation_time");--> statement-breakpoint
CREATE INDEX "gogo_fact_vectors_by_embedding" ON "gogo_fact_vectors" USING hnsw ("embedding" vector_cosine_ops);--> statement-breakpoint
CREATE INDEX "gogo_facts_by_version" ON "gogo_facts" USING btree ("version","creation_time");--> statement-breakpoint
CREATE INDEX "gogo_facts_by_ref" ON "gogo_facts" USING btree ("ref" NULLS FIRST,"creation_time");--> statement-breakpoint
CREATE INDEX "gogo_facts_by_deleted" ON "gogo_facts" USING btree ("deleted_at" NULLS FIRST,"creation_time");--> statement-breakpoint
CREATE INDEX "gogo_facts_search_text" ON "gogo_facts" USING gin (to_tsvector('simple', "text"));--> statement-breakpoint
CREATE INDEX "gogo_teachers_by_discord" ON "gogo_teachers" USING btree ("discord_id","creation_time");--> statement-breakpoint
CREATE INDEX "gogo_teachers_by_version" ON "gogo_teachers" USING btree ("version","creation_time");--> statement-breakpoint
CREATE INDEX "gogo_teachers_by_removed" ON "gogo_teachers" USING btree ("removed_at" NULLS FIRST,"creation_time");