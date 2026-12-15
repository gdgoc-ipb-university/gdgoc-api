CREATE TABLE "league_documents" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"team_id" text NOT NULL,
	"season" text NOT NULL,
	"owner_id" text NOT NULL,
	"kind" text NOT NULL,
	"format" text NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"size" double precision NOT NULL,
	"status" text NOT NULL,
	"sha256" text,
	"error" text,
	"review" text,
	"reason" text,
	"reviewed_by" text,
	"reviewed_at" double precision,
	"created_by" text NOT NULL,
	"created_at" double precision NOT NULL,
	"checked_at" double precision,
	CONSTRAINT "league_documents_status_values" CHECK ("league_documents"."status" in ('pending', 'stored', 'rejected', 'replaced')),
	CONSTRAINT "league_documents_review_values" CHECK ("league_documents"."review" in ('waiting', 'accepted', 'again'))
);
--> statement-breakpoint
CREATE TABLE "league_participants" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"owner_id" text NOT NULL,
	"season" text NOT NULL,
	"full_name" text NOT NULL,
	"institution_kind" text NOT NULL,
	"campus" text NOT NULL,
	"study_program" text NOT NULL,
	"completed_at" double precision NOT NULL,
	"updated_at" double precision NOT NULL,
	"removal" jsonb,
	CONSTRAINT "league_participants_institution_kind_values" CHECK ("league_participants"."institution_kind" in ('campus', 'school'))
);
--> statement-breakpoint
CREATE TABLE "league_payment_events" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"payment_transaction_id" text NOT NULL,
	"received_at" double precision NOT NULL,
	"outcome" text NOT NULL,
	"payment_id" text,
	"amount" double precision,
	"paid_at" double precision,
	"order_id" text,
	"read_status" text,
	"read_amount" double precision,
	CONSTRAINT "league_payment_events_outcome_values" CHECK ("league_payment_events"."outcome" in ('received', 'paid', 'unconfirmed', 'mismatch', 'unmatched', 'ignored'))
);
--> statement-breakpoint
CREATE TABLE "league_payment_log" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"season" text NOT NULL,
	"team_id" text,
	"payment_id" text,
	"kind" text NOT NULL,
	"at" double precision NOT NULL,
	"actor" text NOT NULL,
	"actor_id" text,
	"source" text NOT NULL,
	"status_before" text,
	"status_after" text,
	"amount" double precision,
	"price" double precision,
	"fee" double precision,
	"amount_read" double precision,
	"read_status" text,
	"method" text,
	"bank" text,
	"wave" text,
	"reference" text,
	"transaction_id" text,
	"request_id" text,
	"va_number" text,
	"expires_at" double precision,
	"pay_by" double precision,
	"pay_by_before" double precision,
	"reason" text,
	"webhook_outcome" text,
	"problem" text,
	"rebuilt" boolean NOT NULL,
	"key" text,
	CONSTRAINT "league_payment_log_kind_values" CHECK ("league_payment_log"."kind" in ('locked', 'claimed', 'created', 'failed', 'timedOut', 'webhook', 'paid', 'expired', 'markedPaid', 'payByExtended', 'withdrawn')),
	CONSTRAINT "league_payment_log_actor_values" CHECK ("league_payment_log"."actor" in ('captain', 'staff', 'ngonlenin', 'system')),
	CONSTRAINT "league_payment_log_source_values" CHECK ("league_payment_log"."source" in ('captain', 'staff', 'api', 'webhook', 'poll', 'backfill')),
	CONSTRAINT "league_payment_log_status_before_values" CHECK ("league_payment_log"."status_before" in ('claimed', 'pending', 'paid', 'expired', 'failed')),
	CONSTRAINT "league_payment_log_status_after_values" CHECK ("league_payment_log"."status_after" in ('claimed', 'pending', 'paid', 'expired', 'failed')),
	CONSTRAINT "league_payment_log_method_values" CHECK ("league_payment_log"."method" in ('qris', 'va', 'transfer')),
	CONSTRAINT "league_payment_log_wave_values" CHECK ("league_payment_log"."wave" in ('early', 'regular', 'extension')),
	CONSTRAINT "league_payment_log_webhook_outcome_values" CHECK ("league_payment_log"."webhook_outcome" in ('received', 'paid', 'unconfirmed', 'mismatch', 'unmatched', 'ignored', 'duplicate')),
	CONSTRAINT "league_payment_log_problem_values" CHECK ("league_payment_log"."problem" in ('failed', 'mismatch', 'unmatched', 'twice'))
);
--> statement-breakpoint
CREATE TABLE "league_payment_log_teams" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"team_id" text NOT NULL,
	"season" text NOT NULL,
	"events" double precision NOT NULL,
	"kinds" jsonb NOT NULL,
	"attempts" double precision NOT NULL,
	"paid" double precision NOT NULL,
	"paid_at" double precision,
	"status" text NOT NULL,
	"amount" double precision,
	"failures" double precision NOT NULL,
	"mismatches" double precision NOT NULL,
	"first_at" double precision NOT NULL,
	"last_at" double precision NOT NULL,
	"last_kind" text NOT NULL,
	CONSTRAINT "league_payment_log_teams_status_values" CHECK ("league_payment_log_teams"."status" in ('claimed', 'pending', 'paid', 'expired', 'failed', 'none')),
	CONSTRAINT "league_payment_log_teams_last_kind_values" CHECK ("league_payment_log_teams"."last_kind" in ('locked', 'claimed', 'created', 'failed', 'timedOut', 'webhook', 'paid', 'expired', 'markedPaid', 'payByExtended', 'withdrawn'))
);
--> statement-breakpoint
CREATE TABLE "league_payments" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"team_id" text NOT NULL,
	"season" text NOT NULL,
	"reference" text NOT NULL,
	"status" text NOT NULL,
	"method" text NOT NULL,
	"bank" text,
	"amount" double precision NOT NULL,
	"price" double precision,
	"fee" double precision,
	"wave" text NOT NULL,
	"payment_transaction_id" text,
	"qr_code" text,
	"va_number" text,
	"payment_url" text,
	"expires_at" double precision,
	"started_by" text NOT NULL,
	"created_at" double precision NOT NULL,
	"updated_at" double precision NOT NULL,
	"checked_at" double precision,
	"error" text,
	"paid_at" double precision,
	"confirmed_via" text,
	"confirmed_by" text,
	"reason" text,
	CONSTRAINT "league_payments_status_values" CHECK ("league_payments"."status" in ('claimed', 'pending', 'paid', 'expired', 'failed')),
	CONSTRAINT "league_payments_method_values" CHECK ("league_payments"."method" in ('qris', 'va', 'transfer')),
	CONSTRAINT "league_payments_wave_values" CHECK ("league_payments"."wave" in ('early', 'regular', 'extension')),
	CONSTRAINT "league_payments_confirmed_via_values" CHECK ("league_payments"."confirmed_via" in ('webhook', 'poll', 'staff'))
);
--> statement-breakpoint
CREATE TABLE "league_submission_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"team_id" text NOT NULL,
	"season" text NOT NULL,
	"track" text NOT NULL,
	"version" double precision NOT NULL,
	"draft_revision" double precision NOT NULL,
	"receipt" text NOT NULL,
	"links" jsonb NOT NULL,
	"files" jsonb NOT NULL,
	"submitted_at" double precision NOT NULL,
	"submitted_by" text NOT NULL,
	"guidebook_accepted" boolean NOT NULL,
	CONSTRAINT "league_submission_versions_track_values" CHECK ("league_submission_versions"."track" in ('software', 'uiux', 'business'))
);
--> statement-breakpoint
CREATE TABLE "league_submissions" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"team_id" text NOT NULL,
	"season" text NOT NULL,
	"revision" double precision NOT NULL,
	"links" jsonb NOT NULL,
	"files" jsonb NOT NULL,
	"updated_at" double precision NOT NULL,
	"updated_by" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "league_team_members" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"team_id" text NOT NULL,
	"season" text NOT NULL,
	"owner_id" text NOT NULL,
	"joined_at" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "league_teams" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"season" text NOT NULL,
	"name" text NOT NULL,
	"track" text NOT NULL,
	"code" text NOT NULL,
	"invite_token" text NOT NULL,
	"captain_id" text,
	"submitted_at" double precision,
	"created_by" text NOT NULL,
	"created_at" double precision NOT NULL,
	"updated_at" double precision NOT NULL,
	"withdrawn_at" double precision,
	"registration" jsonb,
	"registration_lock" jsonb,
	CONSTRAINT "league_teams_track_values" CHECK ("league_teams"."track" in ('software', 'uiux', 'business'))
);
--> statement-breakpoint
CREATE TABLE "league_uploads" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"team_id" text NOT NULL,
	"season" text NOT NULL,
	"field" text NOT NULL,
	"format" text NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"size" double precision NOT NULL,
	"status" text NOT NULL,
	"sha256" text,
	"error" text,
	"created_by" text NOT NULL,
	"created_at" double precision NOT NULL,
	"checked_at" double precision,
	CONSTRAINT "league_uploads_status_values" CHECK ("league_uploads"."status" in ('pending', 'stored', 'rejected'))
);
--> statement-breakpoint
CREATE TABLE "league_withdrawals" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_time" double precision NOT NULL,
	"team_id" text NOT NULL,
	"season" text NOT NULL,
	"owner_id" text NOT NULL,
	"kind" text NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"size" double precision NOT NULL,
	"target_id" text,
	"captain_reason" text,
	"state" text NOT NULL,
	"sha256" text,
	"error" text,
	"reason" text,
	"decided_by" text,
	"decided_at" double precision,
	"created_at" double precision NOT NULL,
	"checked_at" double precision,
	CONSTRAINT "league_withdrawals_kind_values" CHECK ("league_withdrawals"."kind" in ('member', 'team', 'removal')),
	CONSTRAINT "league_withdrawals_state_values" CHECK ("league_withdrawals"."state" in ('pending', 'rejected', 'waiting', 'confirmed', 'refused', 'cancelled'))
);
--> statement-breakpoint
CREATE INDEX "league_documents_by_team" ON "league_documents" USING btree ("team_id","created_at","creation_time");--> statement-breakpoint
CREATE INDEX "league_documents_by_review" ON "league_documents" USING btree ("season","review" NULLS FIRST,"checked_at" NULLS FIRST,"creation_time");--> statement-breakpoint
CREATE INDEX "league_participants_by_owner" ON "league_participants" USING btree ("owner_id","season","creation_time");--> statement-breakpoint
CREATE INDEX "league_participants_search_name" ON "league_participants" USING gin (to_tsvector('simple', "full_name"));--> statement-breakpoint
CREATE INDEX "league_payment_events_by_transaction" ON "league_payment_events" USING btree ("payment_transaction_id","creation_time");--> statement-breakpoint
CREATE INDEX "league_payment_events_by_outcome" ON "league_payment_events" USING btree ("outcome","received_at","creation_time");--> statement-breakpoint
CREATE INDEX "league_payment_log_by_team" ON "league_payment_log" USING btree ("team_id" NULLS FIRST,"at","creation_time");--> statement-breakpoint
CREATE INDEX "league_payment_log_by_season" ON "league_payment_log" USING btree ("season","at","creation_time");--> statement-breakpoint
CREATE INDEX "league_payment_log_by_kind" ON "league_payment_log" USING btree ("season","kind","at","creation_time");--> statement-breakpoint
CREATE INDEX "league_payment_log_by_payment" ON "league_payment_log" USING btree ("payment_id" NULLS FIRST,"at","creation_time");--> statement-breakpoint
CREATE INDEX "league_payment_log_by_key" ON "league_payment_log" USING btree ("key" NULLS FIRST,"creation_time");--> statement-breakpoint
CREATE INDEX "league_payment_log_by_transaction" ON "league_payment_log" USING btree ("transaction_id" NULLS FIRST,"creation_time");--> statement-breakpoint
CREATE INDEX "league_payment_log_teams_by_team" ON "league_payment_log_teams" USING btree ("team_id","creation_time");--> statement-breakpoint
CREATE INDEX "league_payment_log_teams_by_season" ON "league_payment_log_teams" USING btree ("season","last_at","creation_time");--> statement-breakpoint
CREATE INDEX "league_payments_by_team" ON "league_payments" USING btree ("team_id","created_at","creation_time");--> statement-breakpoint
CREATE INDEX "league_payments_by_transaction" ON "league_payments" USING btree ("payment_transaction_id" NULLS FIRST,"creation_time");--> statement-breakpoint
CREATE INDEX "league_payments_by_reference" ON "league_payments" USING btree ("reference","creation_time");--> statement-breakpoint
CREATE INDEX "league_payments_by_status" ON "league_payments" USING btree ("status","expires_at" NULLS FIRST,"creation_time");--> statement-breakpoint
CREATE INDEX "league_payments_by_season" ON "league_payments" USING btree ("season","created_at","creation_time");--> statement-breakpoint
CREATE INDEX "league_submission_versions_by_team" ON "league_submission_versions" USING btree ("team_id","version","creation_time");--> statement-breakpoint
CREATE INDEX "league_submission_versions_by_season" ON "league_submission_versions" USING btree ("season","submitted_at","creation_time");--> statement-breakpoint
CREATE INDEX "league_submissions_by_team" ON "league_submissions" USING btree ("team_id","creation_time");--> statement-breakpoint
CREATE INDEX "league_team_members_by_team" ON "league_team_members" USING btree ("team_id","joined_at","creation_time");--> statement-breakpoint
CREATE INDEX "league_team_members_by_owner" ON "league_team_members" USING btree ("owner_id","season","creation_time");--> statement-breakpoint
CREATE INDEX "league_team_members_by_season" ON "league_team_members" USING btree ("season","creation_time");--> statement-breakpoint
CREATE INDEX "league_teams_by_code" ON "league_teams" USING btree ("code","creation_time");--> statement-breakpoint
CREATE INDEX "league_teams_by_invite" ON "league_teams" USING btree ("invite_token","creation_time");--> statement-breakpoint
CREATE INDEX "league_teams_by_season" ON "league_teams" USING btree ("season","creation_time");--> statement-breakpoint
CREATE INDEX "league_uploads_by_team" ON "league_uploads" USING btree ("team_id","created_at","creation_time");--> statement-breakpoint
CREATE INDEX "league_withdrawals_by_team" ON "league_withdrawals" USING btree ("team_id","created_at","creation_time");--> statement-breakpoint
CREATE INDEX "league_withdrawals_by_state" ON "league_withdrawals" USING btree ("season","state","created_at","creation_time");