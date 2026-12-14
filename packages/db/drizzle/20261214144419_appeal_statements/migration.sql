CREATE TABLE "app"."appeal_statements" (
	"agreement_id" bigint,
	"round" integer DEFAULT 2,
	"party" text,
	"text" text NOT NULL,
	"sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "appeal_statements_pkey" PRIMARY KEY("agreement_id","round","party")
);
