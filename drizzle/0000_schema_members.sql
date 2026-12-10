CREATE TABLE "access_log" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"at" double precision NOT NULL,
	"actor_id" text NOT NULL,
	"target_id" text NOT NULL,
	"change" text NOT NULL,
	"from" text NOT NULL,
	"to" text NOT NULL,
	"assignment_id" text,
	"cohort_id" text,
	"enrolment_id" text,
	"gathering_id" text,
	"role_id" text,
	"detail" text,
	"view_as" jsonb,
	CONSTRAINT "access_log_change_values" CHECK ("access_log"."change" in ('role', 'reviewer', 'active', 'memberType', 'assignmentReviewer', 'deleted', 'tagConfirmed', 'tagSelfChanged', 'enrolmentRole', 'enrolmentStatus', 'enrolmentEmail', 'card', 'gatheringHelper', 'techSupportHandler', 'photo', 'cohortMentor', 'cardIssued', 'profile', 'memberOprec', 'memberOprecMessage', 'leaguePaid', 'leaguePaymentsExport', 'leaguePayBy', 'leagueFileDownload', 'leagueDocumentReviewer', 'leagueDocumentReview', 'leagueDocumentDownload', 'leagueWithdrawalDecision', 'leagueWithdrawalDownload', 'gogoModerator', 'roleCreated', 'roleUpdated', 'roleDeleted', 'roleAssigned', 'roleRemoved', 'viewAsStarted', 'viewAsEnded'))
);
--> statement-breakpoint
CREATE TABLE "account_deletions" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"deleted_at" double precision NOT NULL,
	"deleted_by" text NOT NULL,
	"counts" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "card_counters" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"period" text NOT NULL,
	"issued" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "incident_alerts" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"key" text NOT NULL,
	"last_posted_at" double precision NOT NULL,
	"suppressed" double precision NOT NULL,
	"ips" text[]
);
--> statement-breakpoint
CREATE TABLE "member_cards" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"owner_id" text NOT NULL,
	"period" text NOT NULL,
	"number" text NOT NULL,
	"token" text NOT NULL,
	"issued_at" double precision NOT NULL,
	"reissued_at" double precision,
	"revoked_at" double precision,
	"revoked_by" text
);
--> statement-breakpoint
CREATE TABLE "member_oprec" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"open" boolean NOT NULL,
	"message" text,
	"updated_by" text NOT NULL,
	"updated_at" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "member_profiles" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"owner_id" text NOT NULL,
	"full_name" text NOT NULL,
	"campus" text NOT NULL,
	"study_program" text NOT NULL,
	"next_step" double precision NOT NULL,
	"institution_kind" text,
	"instagram" text,
	"instagram_changed_at" double precision,
	"revision" double precision NOT NULL,
	"updated_at" double precision NOT NULL,
	"completed_at" double precision,
	"member_type" text,
	"division" text,
	"deactivated_at" double precision,
	"access_updated_by" text,
	"tag_confirmed_at" double precision,
	"tag_confirmed_by" text,
	"photo_storage_id" text,
	"photo_uploaded_at" double precision,
	"joined_via" text,
	CONSTRAINT "member_profiles_next_step_values" CHECK ("member_profiles"."next_step" in (1, 2, 3, 4, 5, 6)),
	CONSTRAINT "member_profiles_institution_kind_values" CHECK ("member_profiles"."institution_kind" in ('campus', 'school')),
	CONSTRAINT "member_profiles_member_type_values" CHECK ("member_profiles"."member_type" in ('member', 'core', 'bod')),
	CONSTRAINT "member_profiles_joined_via_values" CHECK ("member_profiles"."joined_via" in ('league'))
);
--> statement-breakpoint
CREATE TABLE "member_stats" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"counts" jsonb NOT NULL,
	"rebuilt_at" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "role_assignments" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"owner_id" text NOT NULL,
	"role_id" text NOT NULL,
	"assigned_by" text NOT NULL,
	"assigned_at" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "roles" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"permissions" text[] NOT NULL,
	"tag_division" text,
	"system" text,
	"updated_at" double precision NOT NULL,
	"updated_by" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "view_as" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"session_id" text NOT NULL,
	"actor_id" text NOT NULL,
	"mode" text NOT NULL,
	"target_id" text,
	"role_id" text,
	"detail" text NOT NULL,
	"reason" text NOT NULL,
	"started_at" double precision NOT NULL,
	"expires_at" double precision NOT NULL,
	CONSTRAINT "view_as_mode_values" CHECK ("view_as"."mode" in ('user', 'role'))
);
--> statement-breakpoint
CREATE INDEX "access_log_by_at" ON "access_log" USING btree ("at","creation_time");--> statement-breakpoint
CREATE INDEX "access_log_by_target" ON "access_log" USING btree ("target_id","at","creation_time");--> statement-breakpoint
CREATE INDEX "account_deletions_by_deleted" ON "account_deletions" USING btree ("deleted_at","creation_time");--> statement-breakpoint
CREATE INDEX "card_counters_by_period" ON "card_counters" USING btree ("period","creation_time");--> statement-breakpoint
CREATE INDEX "incident_alerts_by_key" ON "incident_alerts" USING btree ("key","creation_time");--> statement-breakpoint
CREATE INDEX "member_cards_by_owner" ON "member_cards" USING btree ("owner_id","creation_time");--> statement-breakpoint
CREATE INDEX "member_cards_by_token" ON "member_cards" USING btree ("token","creation_time");--> statement-breakpoint
CREATE INDEX "member_cards_by_number" ON "member_cards" USING btree ("number","creation_time");--> statement-breakpoint
CREATE INDEX "member_profiles_by_owner" ON "member_profiles" USING btree ("owner_id","creation_time");--> statement-breakpoint
CREATE INDEX "member_profiles_by_completed" ON "member_profiles" USING btree ("completed_at" NULLS FIRST,"creation_time");--> statement-breakpoint
CREATE INDEX "member_profiles_by_photo" ON "member_profiles" USING btree ("photo_storage_id" NULLS FIRST,"creation_time");--> statement-breakpoint
CREATE INDEX "member_profiles_by_division" ON "member_profiles" USING btree ("division" NULLS FIRST,"creation_time");--> statement-breakpoint
CREATE INDEX "member_profiles_search_name" ON "member_profiles" USING gin (to_tsvector('simple', "full_name"));--> statement-breakpoint
CREATE INDEX "role_assignments_by_owner" ON "role_assignments" USING btree ("owner_id","role_id","creation_time");--> statement-breakpoint
CREATE INDEX "role_assignments_by_role" ON "role_assignments" USING btree ("role_id","creation_time");--> statement-breakpoint
CREATE INDEX "roles_by_system" ON "roles" USING btree ("system" NULLS FIRST,"creation_time");--> statement-breakpoint
CREATE INDEX "roles_by_tag_division" ON "roles" USING btree ("tag_division" NULLS FIRST,"creation_time");--> statement-breakpoint
CREATE INDEX "view_as_by_session" ON "view_as" USING btree ("session_id","creation_time");