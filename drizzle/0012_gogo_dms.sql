CREATE TABLE "gogo_dm_conversations" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" double precision NOT NULL,
	"discord_id" text NOT NULL,
	"name" text NOT NULL,
	"username" text NOT NULL,
	"last_message_at" double precision NOT NULL,
	"taken_over_until" double precision,
	"taken_over_by" text,
	"version" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gogo_dm_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" double precision NOT NULL,
	"conversation_id" text NOT NULL,
	"discord_message_id" text,
	"author" text NOT NULL,
	"text" text NOT NULL,
	"attachments" jsonb NOT NULL,
	"sent_at" double precision NOT NULL,
	"edited_at" double precision,
	"deleted_at" double precision,
	"staff_id" text,
	"client_id" text,
	"state" text,
	"failure" text,
	"version" double precision NOT NULL,
	CONSTRAINT "gogo_dm_messages_author_values" CHECK ("gogo_dm_messages"."author" in ('person', 'gogo', 'staff')),
	CONSTRAINT "gogo_dm_messages_state_values" CHECK ("gogo_dm_messages"."state" in ('waiting', 'sent', 'failed')),
	CONSTRAINT "gogo_dm_messages_failure_values" CHECK ("gogo_dm_messages"."failure" in ('closed', 'gone', 'refused', 'expired'))
);
--> statement-breakpoint
ALTER TABLE "gogo_dm_messages" ADD CONSTRAINT "gogo_dm_messages_conversation_id_gogo_dm_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."gogo_dm_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "gogo_dm_conversations_by_discord" ON "gogo_dm_conversations" USING btree ("discord_id");--> statement-breakpoint
CREATE INDEX "gogo_dm_conversations_by_last" ON "gogo_dm_conversations" USING btree ("last_message_at","id");--> statement-breakpoint
CREATE INDEX "gogo_dm_conversations_by_taken_over" ON "gogo_dm_conversations" USING btree ("taken_over_until");--> statement-breakpoint
CREATE UNIQUE INDEX "gogo_dm_messages_by_discord" ON "gogo_dm_messages" USING btree ("discord_message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "gogo_dm_messages_by_client" ON "gogo_dm_messages" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "gogo_dm_messages_by_conversation" ON "gogo_dm_messages" USING btree ("conversation_id","sent_at","id");--> statement-breakpoint
CREATE INDEX "gogo_dm_messages_by_version" ON "gogo_dm_messages" USING btree ("conversation_id","version");--> statement-breakpoint
CREATE INDEX "gogo_dm_messages_by_sent" ON "gogo_dm_messages" USING btree ("sent_at");--> statement-breakpoint
CREATE INDEX "gogo_dm_messages_waiting" ON "gogo_dm_messages" USING btree ("created_at") WHERE "gogo_dm_messages"."state" = 'waiting';