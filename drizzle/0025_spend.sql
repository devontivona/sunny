CREATE TABLE "model_calls" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"cost_usd" double precision,
	"generation_id" text,
	"model" text NOT NULL,
	"feature" text NOT NULL,
	"kind" text,
	"thread_id" text,
	"person" text,
	"task_id" text,
	"label" text
);
--> statement-breakpoint
CREATE TABLE "spend_readings" (
	"at" timestamp with time zone PRIMARY KEY NOT NULL,
	"total_usd" double precision NOT NULL
);
--> statement-breakpoint
CREATE INDEX "model_calls_at_idx" ON "model_calls" USING btree ("at");