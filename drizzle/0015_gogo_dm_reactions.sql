CREATE TABLE "gogo_dm_early_reactions" (
	"discord_message_id" text NOT NULL,
	"at" double precision NOT NULL,
	"user_id" text NOT NULL,
	"event" jsonb NOT NULL,
	"held_at" double precision NOT NULL,
	CONSTRAINT "gogo_dm_early_reactions_discord_message_id_at_pk" PRIMARY KEY("discord_message_id","at")
);
--> statement-breakpoint
ALTER TABLE "gogo_dm_messages" ADD COLUMN "reactions" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "gogo_dm_messages" ADD COLUMN "reactions_at" double precision;--> statement-breakpoint
CREATE INDEX "gogo_dm_early_reactions_by_user" ON "gogo_dm_early_reactions" USING btree ("user_id");