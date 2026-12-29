CREATE TABLE "outbound_status_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"message_handle" text NOT NULL,
	"status" text NOT NULL,
	"sendblue_sent_at" timestamp with time zone,
	"sendblue_updated_at" timestamp with time zone,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "outbound_status_events_handle_idx" ON "outbound_status_events" USING btree ("message_handle");