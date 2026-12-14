CREATE TABLE "app"."opinions" (
	"reasoning_hash" text PRIMARY KEY,
	"agreement_id" bigint NOT NULL,
	"round" integer NOT NULL,
	"client_pct" integer NOT NULL,
	"canonical" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "opinions_agreement_round" ON "app"."opinions" ("agreement_id","round");