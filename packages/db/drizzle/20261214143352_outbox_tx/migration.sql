ALTER TABLE "app"."outbox" ADD COLUMN "tx_nonce" integer;--> statement-breakpoint
ALTER TABLE "app"."outbox" ADD COLUMN "raw_tx" text;--> statement-breakpoint
ALTER TABLE "app"."outbox" ADD COLUMN "sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."outbox" ADD COLUMN "confirmed_at" timestamp with time zone;