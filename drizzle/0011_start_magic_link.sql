ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "last_login_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "funnel_activation_emails" ADD COLUMN IF NOT EXISTS "seq" integer NOT NULL DEFAULT 1;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "funnel_activation_emails_sid_seq_idx" ON "funnel_activation_emails" ("sid", "seq");
--> statement-breakpoint
DROP INDEX IF EXISTS "funnel_activation_emails_sid_idx";
