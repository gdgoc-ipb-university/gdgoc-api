CREATE TABLE "assignment_tutorials" (
	"assignment_id" text PRIMARY KEY NOT NULL,
	"text" text NOT NULL,
	"doc" text,
	"updated_at" double precision NOT NULL,
	"updated_by" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "flag_tutorial_opens" (
	"assignment_id" text NOT NULL,
	"owner_id" text NOT NULL,
	"opened_at" double precision NOT NULL,
	CONSTRAINT "flag_tutorial_opens_assignment_id_owner_id_pk" PRIMARY KEY("assignment_id","owner_id")
);
--> statement-breakpoint
ALTER TABLE "flag_solves" ADD COLUMN "with_tutorial" boolean;--> statement-breakpoint
CREATE INDEX "flag_tutorial_opens_by_owner" ON "flag_tutorial_opens" USING btree ("owner_id");