CREATE TABLE "game_bests" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"owner_id" text NOT NULL,
	"period" text NOT NULL,
	"score" double precision NOT NULL,
	"name" text NOT NULL,
	"achieved_at" double precision NOT NULL,
	"hidden" boolean NOT NULL,
	"end_tick" double precision
);
--> statement-breakpoint
CREATE TABLE "game_players" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"owner_id" text NOT NULL,
	"hidden_at" double precision,
	"hidden_by" text,
	"hidden_by_role" text,
	"restored_at" double precision,
	"restored_by" text,
	CONSTRAINT "game_players_hidden_by_role_values" CHECK ("game_players"."hidden_by_role" in ('owner', 'admin'))
);
--> statement-breakpoint
CREATE TABLE "game_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"owner_id" text NOT NULL,
	"nonce" text NOT NULL,
	"seed" double precision NOT NULL,
	"issued_at" double precision NOT NULL,
	"end_tick" double precision NOT NULL,
	"score" double precision NOT NULL,
	"week" text NOT NULL,
	"submitted_at" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "game_stats" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"period" text NOT NULL,
	"players" double precision NOT NULL,
	"runs" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "appreciation_reviews" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"appreciation_id" text NOT NULL,
	"reviewer_id" text NOT NULL,
	"status" text NOT NULL,
	"note" text NOT NULL,
	"note_doc" text,
	"post_url" text NOT NULL,
	"created_at" double precision NOT NULL,
	CONSTRAINT "appreciation_reviews_status_values" CHECK ("appreciation_reviews"."status" in ('draft', 'submitted', 'reviewing', 'revision', 'published'))
);
--> statement-breakpoint
CREATE TABLE "appreciations" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"owner_id" text NOT NULL,
	"owner_name" text NOT NULL,
	"owner_email" text NOT NULL,
	"client_id" text NOT NULL,
	"values" jsonb NOT NULL,
	"status" text NOT NULL,
	"revision" double precision NOT NULL,
	"updated_at" double precision NOT NULL,
	"submitted_at" double precision,
	"review_note" text,
	"review_note_doc" text,
	"post_url" text,
	"reviewed_at" double precision,
	"reviewed_by" text,
	CONSTRAINT "appreciations_status_values" CHECK ("appreciations"."status" in ('draft', 'submitted', 'reviewing', 'revision', 'published'))
);
--> statement-breakpoint
CREATE TABLE "assignment_flags" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"assignment_id" text NOT NULL,
	"flag" text NOT NULL,
	"updated_at" double precision NOT NULL,
	"updated_by" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "assignment_slugs" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"slug" text NOT NULL,
	"assignment_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "assignment_submissions" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"assignment_id" text NOT NULL,
	"owner_id" text NOT NULL,
	"answer" text NOT NULL,
	"answer_doc" text,
	"revision" double precision NOT NULL,
	"submitted_at" double precision NOT NULL,
	"score" double precision,
	"feedback" text,
	"feedback_doc" text,
	"reviewed_at" double precision,
	"reviewed_by" text,
	"breakdown" jsonb,
	"revision_requested_at" double precision
);
--> statement-breakpoint
CREATE TABLE "assignments" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"title" text NOT NULL,
	"slug" text,
	"description" text NOT NULL,
	"description_doc" text,
	"due_at" double precision,
	"status" text NOT NULL,
	"revision" double precision NOT NULL,
	"created_by" text NOT NULL,
	"created_at" double precision NOT NULL,
	"updated_at" double precision NOT NULL,
	"published_at" double precision,
	"max_score" double precision,
	"rubric" jsonb,
	"reviewers" text[],
	"audience" text[],
	"cohort_id" text,
	"cohort_roles" text[],
	"kind" text,
	"max_points" double precision,
	"min_points" double precision,
	"decrement" double precision,
	CONSTRAINT "assignments_status_values" CHECK ("assignments"."status" in ('draft', 'published', 'closed')),
	CONSTRAINT "assignments_kind_values" CHECK ("assignments"."kind" in ('flag')),
	CONSTRAINT "assignments_audience_values" CHECK ("assignments"."audience" <@ array['member', 'core', 'bod']::text[])
);
--> statement-breakpoint
CREATE TABLE "check_ins" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"gathering_id" text NOT NULL,
	"owner_id" text NOT NULL,
	"checked_in_at" double precision NOT NULL,
	"checked_in_by" text NOT NULL,
	"method" text NOT NULL,
	"outside_audience" boolean NOT NULL,
	CONSTRAINT "check_ins_method_values" CHECK ("check_ins"."method" in ('scan', 'manual'))
);
--> statement-breakpoint
CREATE TABLE "cohort_mentors" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"cohort_id" text NOT NULL,
	"owner_id" text NOT NULL,
	"role" text NOT NULL,
	"added_by" text NOT NULL,
	"added_at" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cohorts" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"roles" jsonb NOT NULL,
	"status" text NOT NULL,
	"attendance_target" double precision,
	"created_by" text NOT NULL,
	"created_at" double precision NOT NULL,
	"updated_at" double precision NOT NULL,
	CONSTRAINT "cohorts_status_values" CHECK ("cohorts"."status" in ('setup', 'active', 'ended'))
);
--> statement-breakpoint
CREATE TABLE "enrolments" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"cohort_id" text NOT NULL,
	"email" text NOT NULL,
	"name" text NOT NULL,
	"role" text NOT NULL,
	"owner_id" text,
	"claimed_at" double precision,
	"status" text NOT NULL,
	"team_id" text,
	"imported_at" double precision NOT NULL,
	"imported_by" text NOT NULL,
	"withdrawn_at" double precision,
	"withdrawn_by" text,
	CONSTRAINT "enrolments_status_values" CHECK ("enrolments"."status" in ('active', 'withdrawn'))
);
--> statement-breakpoint
CREATE TABLE "flag_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"assignment_id" text NOT NULL,
	"owner_id" text NOT NULL,
	"wrong" double precision NOT NULL,
	"last_wrong_at" double precision NOT NULL,
	"tokens" double precision NOT NULL,
	"tokens_at" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "flag_board" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"players" double precision NOT NULL,
	"solves" double precision NOT NULL,
	"built_at" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "flag_board_ranks" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"owner_id" text NOT NULL,
	"rank" double precision NOT NULL,
	"name" text NOT NULL,
	"points" double precision NOT NULL,
	"tasks" double precision NOT NULL,
	"first_bloods" double precision NOT NULL,
	"reached_at" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "flag_board_state" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"pending_at" double precision
);
--> statement-breakpoint
CREATE TABLE "flag_solves" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"assignment_id" text NOT NULL,
	"owner_id" text NOT NULL,
	"points" double precision NOT NULL,
	"place" double precision NOT NULL,
	"solved_at" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "flag_task_stats" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"assignment_id" text NOT NULL,
	"solves" double precision NOT NULL,
	"first_blood" jsonb
);
--> statement-breakpoint
CREATE TABLE "gatherings" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"title" text NOT NULL,
	"starts_at" double precision NOT NULL,
	"ends_at" double precision NOT NULL,
	"venue" text NOT NULL,
	"audience" text[] NOT NULL,
	"status" text NOT NULL,
	"helpers" text[] NOT NULL,
	"created_by" text NOT NULL,
	"created_at" double precision NOT NULL,
	"updated_at" double precision NOT NULL,
	CONSTRAINT "gatherings_status_values" CHECK ("gatherings"."status" in ('draft', 'open', 'closed')),
	CONSTRAINT "gatherings_audience_values" CHECK ("gatherings"."audience" <@ array['member', 'core', 'bod']::text[])
);
--> statement-breakpoint
CREATE TABLE "submission_files" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"assignment_id" text NOT NULL,
	"owner_id" text NOT NULL,
	"storage_id" text NOT NULL,
	"name" text NOT NULL,
	"content_type" text NOT NULL,
	"size" double precision NOT NULL,
	"created_at" double precision NOT NULL,
	"submission_id" text
);
--> statement-breakpoint
CREATE TABLE "submission_reviews" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"submission_id" text NOT NULL,
	"assignment_id" text NOT NULL,
	"reviewer_id" text NOT NULL,
	"score" double precision,
	"breakdown" jsonb,
	"feedback" text NOT NULL,
	"feedback_doc" text,
	"created_at" double precision NOT NULL,
	"revision_requested" boolean
);
--> statement-breakpoint
CREATE TABLE "teams" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"cohort_id" text NOT NULL,
	"name" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" double precision NOT NULL,
	"updated_at" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tech_support_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"owner_id" text NOT NULL,
	"competition" text NOT NULL,
	"competition_url" text NOT NULL,
	"deadline" text NOT NULL,
	"participation" text NOT NULL,
	"team_name" text,
	"help_kinds" text[] NOT NULL,
	"progress" text NOT NULL,
	"progress_doc" text,
	"status" text NOT NULL,
	"whatsapp" text,
	"discord" text,
	"mentor_name" text,
	"note" text,
	"submitted_at" double precision NOT NULL,
	"updated_at" double precision NOT NULL,
	"matched_at" double precision,
	"closed_at" double precision,
	"handled_by" text,
	CONSTRAINT "tech_support_requests_participation_values" CHECK ("tech_support_requests"."participation" in ('team', 'solo')),
	CONSTRAINT "tech_support_requests_status_values" CHECK ("tech_support_requests"."status" in ('new', 'matched', 'inProgress', 'closed'))
);
--> statement-breakpoint
CREATE INDEX "game_bests_by_owner_period" ON "game_bests" USING btree ("owner_id","period","creation_time");--> statement-breakpoint
CREATE INDEX "game_bests_by_period_hidden_score" ON "game_bests" USING btree ("period","hidden","score","creation_time");--> statement-breakpoint
CREATE INDEX "game_players_by_owner" ON "game_players" USING btree ("owner_id","creation_time");--> statement-breakpoint
CREATE INDEX "game_runs_by_nonce" ON "game_runs" USING btree ("nonce","creation_time");--> statement-breakpoint
CREATE INDEX "game_runs_by_owner" ON "game_runs" USING btree ("owner_id","submitted_at","creation_time");--> statement-breakpoint
CREATE INDEX "game_runs_by_submitted" ON "game_runs" USING btree ("submitted_at","creation_time");--> statement-breakpoint
CREATE INDEX "game_stats_by_period" ON "game_stats" USING btree ("period","creation_time");--> statement-breakpoint
CREATE INDEX "appreciation_reviews_by_appreciation" ON "appreciation_reviews" USING btree ("appreciation_id","creation_time");--> statement-breakpoint
CREATE INDEX "appreciations_by_owner_updated" ON "appreciations" USING btree ("owner_id","updated_at","creation_time");--> statement-breakpoint
CREATE INDEX "appreciations_by_owner_client" ON "appreciations" USING btree ("owner_id","client_id","creation_time");--> statement-breakpoint
CREATE INDEX "appreciations_by_status_updated" ON "appreciations" USING btree ("status","updated_at","creation_time");--> statement-breakpoint
CREATE INDEX "assignment_flags_by_assignment" ON "assignment_flags" USING btree ("assignment_id","creation_time");--> statement-breakpoint
CREATE INDEX "assignment_slugs_by_slug" ON "assignment_slugs" USING btree ("slug","creation_time");--> statement-breakpoint
CREATE INDEX "assignment_slugs_by_assignment" ON "assignment_slugs" USING btree ("assignment_id","creation_time");--> statement-breakpoint
CREATE INDEX "assignment_submissions_by_assignment_owner" ON "assignment_submissions" USING btree ("assignment_id","owner_id","creation_time");--> statement-breakpoint
CREATE INDEX "assignment_submissions_by_assignment_submitted" ON "assignment_submissions" USING btree ("assignment_id","submitted_at","creation_time");--> statement-breakpoint
CREATE INDEX "assignment_submissions_by_owner" ON "assignment_submissions" USING btree ("owner_id","creation_time");--> statement-breakpoint
CREATE INDEX "assignments_by_status_due" ON "assignments" USING btree ("status","due_at" NULLS FIRST,"creation_time");--> statement-breakpoint
CREATE INDEX "assignments_by_updated" ON "assignments" USING btree ("updated_at","creation_time");--> statement-breakpoint
CREATE INDEX "assignments_by_cohort" ON "assignments" USING btree ("cohort_id" NULLS FIRST,"creation_time");--> statement-breakpoint
CREATE INDEX "check_ins_by_gathering_owner" ON "check_ins" USING btree ("gathering_id","owner_id","creation_time");--> statement-breakpoint
CREATE INDEX "check_ins_by_owner" ON "check_ins" USING btree ("owner_id","checked_in_at","creation_time");--> statement-breakpoint
CREATE INDEX "cohort_mentors_by_owner_cohort" ON "cohort_mentors" USING btree ("owner_id","cohort_id","creation_time");--> statement-breakpoint
CREATE INDEX "cohort_mentors_by_cohort_role" ON "cohort_mentors" USING btree ("cohort_id","role","creation_time");--> statement-breakpoint
CREATE INDEX "cohorts_by_slug" ON "cohorts" USING btree ("slug","creation_time");--> statement-breakpoint
CREATE INDEX "enrolments_by_cohort_email" ON "enrolments" USING btree ("cohort_id","email","creation_time");--> statement-breakpoint
CREATE INDEX "enrolments_by_email" ON "enrolments" USING btree ("email","creation_time");--> statement-breakpoint
CREATE INDEX "enrolments_by_owner" ON "enrolments" USING btree ("owner_id" NULLS FIRST,"creation_time");--> statement-breakpoint
CREATE INDEX "enrolments_by_cohort_role" ON "enrolments" USING btree ("cohort_id","role","creation_time");--> statement-breakpoint
CREATE INDEX "enrolments_by_team" ON "enrolments" USING btree ("team_id" NULLS FIRST,"creation_time");--> statement-breakpoint
CREATE INDEX "flag_attempts_by_assignment_owner" ON "flag_attempts" USING btree ("assignment_id","owner_id","creation_time");--> statement-breakpoint
CREATE INDEX "flag_attempts_by_owner" ON "flag_attempts" USING btree ("owner_id","creation_time");--> statement-breakpoint
CREATE INDEX "flag_board_ranks_by_owner" ON "flag_board_ranks" USING btree ("owner_id","creation_time");--> statement-breakpoint
CREATE INDEX "flag_board_ranks_by_rank" ON "flag_board_ranks" USING btree ("rank","creation_time");--> statement-breakpoint
CREATE INDEX "flag_solves_by_assignment" ON "flag_solves" USING btree ("assignment_id","solved_at","creation_time");--> statement-breakpoint
CREATE INDEX "flag_solves_by_assignment_owner" ON "flag_solves" USING btree ("assignment_id","owner_id","creation_time");--> statement-breakpoint
CREATE INDEX "flag_solves_by_owner" ON "flag_solves" USING btree ("owner_id","creation_time");--> statement-breakpoint
CREATE INDEX "flag_task_stats_by_assignment" ON "flag_task_stats" USING btree ("assignment_id","creation_time");--> statement-breakpoint
CREATE INDEX "gatherings_by_starts" ON "gatherings" USING btree ("starts_at","creation_time");--> statement-breakpoint
CREATE INDEX "gatherings_by_status" ON "gatherings" USING btree ("status","starts_at","creation_time");--> statement-breakpoint
CREATE INDEX "submission_files_by_storage" ON "submission_files" USING btree ("storage_id","creation_time");--> statement-breakpoint
CREATE INDEX "submission_files_by_submission" ON "submission_files" USING btree ("submission_id" NULLS FIRST,"created_at","creation_time");--> statement-breakpoint
CREATE INDEX "submission_files_by_owner_assignment" ON "submission_files" USING btree ("owner_id","assignment_id","creation_time");--> statement-breakpoint
CREATE INDEX "submission_files_by_assignment" ON "submission_files" USING btree ("assignment_id","creation_time");--> statement-breakpoint
CREATE INDEX "submission_reviews_by_submission" ON "submission_reviews" USING btree ("submission_id","created_at","creation_time");--> statement-breakpoint
CREATE INDEX "teams_by_cohort" ON "teams" USING btree ("cohort_id","creation_time");--> statement-breakpoint
CREATE INDEX "tech_support_requests_by_owner" ON "tech_support_requests" USING btree ("owner_id","submitted_at","creation_time");--> statement-breakpoint
CREATE INDEX "tech_support_requests_by_submitted" ON "tech_support_requests" USING btree ("submitted_at","creation_time");