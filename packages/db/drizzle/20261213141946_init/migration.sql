CREATE SCHEMA "app";
--> statement-breakpoint
CREATE TABLE "app"."auth_nonces" (
	"nonce" text PRIMARY KEY,
	"address" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."evidence" (
	"id" text PRIMARY KEY,
	"agreement_id" bigint NOT NULL,
	"submitted_by" text NOT NULL,
	"kind" text NOT NULL,
	"r2_key" text NOT NULL,
	"sha256" text NOT NULL,
	"size" integer NOT NULL,
	"mime" text NOT NULL,
	"wrapped_key" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"committed_tx" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."offers" (
	"id" text PRIMARY KEY,
	"provider" text NOT NULL,
	"client" text NOT NULL,
	"amount" bigint NOT NULL,
	"deadline" timestamp with time zone NOT NULL,
	"terms_hash" text NOT NULL,
	"nonce" text NOT NULL,
	"signature" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."outbox" (
	"id" text PRIMARY KEY,
	"kind" text NOT NULL,
	"agreement_id" bigint NOT NULL,
	"dedupe_key" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"tx_hash" text,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."sessions" (
	"id" text PRIMARY KEY,
	"address" text NOT NULL,
	"chain_id" integer NOT NULL,
	"csrf_token" text NOT NULL,
	"user_agent" text,
	"ip" text,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "auth_nonces_expires" ON "app"."auth_nonces" ("expires_at");--> statement-breakpoint
CREATE INDEX "evidence_agreement" ON "app"."evidence" ("agreement_id");--> statement-breakpoint
CREATE UNIQUE INDEX "offers_provider_nonce" ON "app"."offers" ("provider","nonce");--> statement-breakpoint
CREATE INDEX "offers_client_status" ON "app"."offers" ("client","status");--> statement-breakpoint
CREATE UNIQUE INDEX "outbox_dedupe" ON "app"."outbox" ("dedupe_key");--> statement-breakpoint
CREATE INDEX "sessions_address" ON "app"."sessions" ("address");