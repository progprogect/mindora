ALTER TABLE "subscriptions" ADD COLUMN IF NOT EXISTS "retention_offer_used_at" timestamp with time zone;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "subscription_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
	"subscription_id" text,
	"event" text NOT NULL,
	"state" text,
	"price_before" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "subscription_events_event_idx" ON "subscription_events" ("event", "created_at");
