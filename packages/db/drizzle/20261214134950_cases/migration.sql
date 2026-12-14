CREATE TABLE "app"."cases" (
	"agreement_id" bigint,
	"round" integer,
	"status" text DEFAULT 'waiting_evidence' NOT NULL,
	"opened_at" timestamp with time zone NOT NULL,
	"opened_tx" text NOT NULL,
	"evidence_deadline" timestamp with time zone NOT NULL,
	"client_ready_at" timestamp with time zone,
	"provider_ready_at" timestamp with time zone,
	"lease_owner" text,
	"lease_until" timestamp with time zone,
	"manifest_hash" text,
	"client_pct" integer,
	"reasoning_hash" text,
	"verdict_valid_until" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"ruling_tx" text,
	"ruled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cases_pkey" PRIMARY KEY("agreement_id","round"),
	CONSTRAINT "cases_round" CHECK ("round" in (1, 2)),
	CONSTRAINT "cases_client_pct" CHECK ("client_pct" between 0 and 100),
	CONSTRAINT "cases_status" CHECK ("status" in ('waiting_evidence','ready','judging','opinion_stored','verdict_queued','ruled','failed','obsolete'))
);
--> statement-breakpoint
CREATE TABLE "app"."judge_runs" (
	"id" text PRIMARY KEY,
	"agreement_id" bigint NOT NULL,
	"round" integer NOT NULL,
	"role" text NOT NULL,
	"seat" integer NOT NULL,
	"attempt" integer NOT NULL,
	"model" text NOT NULL,
	"prompt_version" text NOT NULL,
	"manifest_hash" text NOT NULL,
	"status" text NOT NULL,
	"client_pct" integer,
	"output" jsonb,
	"raw_text" text,
	"error" text,
	"input_tokens" integer,
	"output_tokens" integer,
	"latency_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "judge_runs_client_pct" CHECK ("client_pct" between 0 and 100)
);
--> statement-breakpoint
CREATE INDEX "cases_status_deadline" ON "app"."cases" ("status","evidence_deadline");--> statement-breakpoint
CREATE INDEX "judge_runs_case" ON "app"."judge_runs" ("agreement_id","round","attempt");--> statement-breakpoint
ALTER TABLE "app"."cases" ADD CONSTRAINT "cases_reasoning_hash_opinions_reasoning_hash_fkey" FOREIGN KEY ("reasoning_hash") REFERENCES "app"."opinions"("reasoning_hash");--> statement-breakpoint
ALTER TABLE "app"."judge_runs" ADD CONSTRAINT "judge_runs_agreement_id_round_cases_agreement_id_round_fkey" FOREIGN KEY ("agreement_id","round") REFERENCES "app"."cases"("agreement_id","round");