ALTER TABLE "schedule_runs" ADD COLUMN "wdk_run_id" text;--> statement-breakpoint
ALTER TABLE "schedule_runs" ADD COLUMN "input" jsonb;--> statement-breakpoint
ALTER TABLE "schedule_runs" ADD COLUMN "restarts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "subagent_links" ADD COLUMN "input" jsonb;--> statement-breakpoint
ALTER TABLE "subagent_links" ADD COLUMN "restarts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "subagent_links" ADD COLUMN "nudged_at" timestamp with time zone;