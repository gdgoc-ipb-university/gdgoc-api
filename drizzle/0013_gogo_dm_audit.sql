CREATE TABLE "gogo_dm_audit" (
	"id" text PRIMARY KEY NOT NULL,
	"at" double precision NOT NULL,
	"actor_id" text NOT NULL,
	"action" text NOT NULL,
	"discord_id" text NOT NULL,
	CONSTRAINT "gogo_dm_audit_action_values" CHECK ("gogo_dm_audit"."action" in ('opened', 'replied', 'takenOver', 'handedBack', 'deleted'))
);
--> statement-breakpoint
CREATE TABLE "gogo_dm_reads" (
	"conversation_id" text NOT NULL,
	"owner_id" text NOT NULL,
	"read_at" double precision NOT NULL,
	CONSTRAINT "gogo_dm_reads_owner_id_conversation_id_pk" PRIMARY KEY("owner_id","conversation_id")
);
--> statement-breakpoint
ALTER TABLE "gogo_dm_reads" ADD CONSTRAINT "gogo_dm_reads_conversation_id_gogo_dm_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."gogo_dm_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gogo_dm_audit_by_at" ON "gogo_dm_audit" USING btree ("at","id");--> statement-breakpoint
CREATE INDEX "gogo_dm_audit_opened" ON "gogo_dm_audit" USING btree ("actor_id","discord_id","at") WHERE "gogo_dm_audit"."action" = 'opened';
--> statement-breakpoint
-- The Moderator Discord role installed before `gogo.dms` existed gets it here, once (gdgoc-web#929). Only this key is
-- added: whatever staff changed on the role stays, and a role they took `gogo.manage` from, which the key needs, is left alone.
UPDATE "roles" SET "permissions" = array_append("permissions", 'gogo.dms')
WHERE "system" = 'gogoModerator' AND 'gogo.manage' = ANY("permissions") AND NOT 'gogo.dms' = ANY("permissions");
