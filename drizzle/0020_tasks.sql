CREATE TABLE "tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"person" text NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"status" text NOT NULL,
	"source" text DEFAULT '' NOT NULL,
	"source_url" text,
	"due" date,
	"updates" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app_messages" ADD COLUMN "task" jsonb;--> statement-breakpoint
CREATE INDEX "tasks_person_idx" ON "tasks" USING btree ("person","status");