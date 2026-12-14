CREATE TABLE "app"."feed_cursor" (
	"name" text PRIMARY KEY,
	"block_number" bigint NOT NULL,
	"log_index" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."offers" ADD COLUMN "agreement_id" bigint;--> statement-breakpoint
ALTER TABLE "app"."offers" ADD COLUMN "funded_tx" text;--> statement-breakpoint
ALTER TABLE "app"."offers" ADD COLUMN "funded_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "offers_agreement" ON "app"."offers" ("agreement_id");