CREATE TABLE IF NOT EXISTS "guide_orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" text NOT NULL,
	"email" text,
	"lang" text DEFAULT 'en' NOT NULL,
	"items" text NOT NULL,
	"amount_cents" integer DEFAULT 0 NOT NULL,
	"utm" jsonb,
	"mail_claim_at" timestamp with time zone,
	"mail_sent_at" timestamp with time zone,
	"resend_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "guide_orders_session_idx" ON "guide_orders" USING btree ("session_id");
