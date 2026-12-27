ALTER TABLE "gogo_dm_audit" DROP CONSTRAINT "gogo_dm_audit_action_values";--> statement-breakpoint
ALTER TABLE "gogo_dm_conversations" ADD COLUMN "needs_notice" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "gogo_requests" ADD COLUMN "starts_dms" boolean;--> statement-breakpoint
ALTER TABLE "gogo_dm_audit" ADD CONSTRAINT "gogo_dm_audit_action_values" CHECK ("gogo_dm_audit"."action" in ('opened', 'started', 'replied', 'takenOver', 'handedBack', 'deleted'));