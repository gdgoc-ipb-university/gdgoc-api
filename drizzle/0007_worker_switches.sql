CREATE TABLE "worker_switches" (
	"name" text PRIMARY KEY NOT NULL,
	"on" boolean NOT NULL,
	"reason" text,
	"changed_by" text NOT NULL,
	"changed_at" double precision NOT NULL
);
