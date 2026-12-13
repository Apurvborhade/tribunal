CREATE TABLE "app"."audit_log" (
	"id" text PRIMARY KEY,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"agreement_id" bigint,
	"evidence_id" text,
	"ip" text,
	"request_id" text,
	"details" jsonb
);
--> statement-breakpoint
ALTER TABLE "app"."evidence" ADD COLUMN "filename" text NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."evidence" ADD COLUMN "iv" text;--> statement-breakpoint
ALTER TABLE "app"."evidence" ADD COLUMN "tag" text;--> statement-breakpoint
ALTER TABLE "app"."evidence" ADD COLUMN "uploaded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."evidence" ADD COLUMN "reject_reason" text;--> statement-breakpoint
ALTER TABLE "app"."evidence" ADD COLUMN "upload_expires_at" timestamp with time zone NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."evidence" ALTER COLUMN "sha256" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."evidence" ALTER COLUMN "wrapped_key" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "audit_agreement" ON "app"."audit_log" ("agreement_id","at");--> statement-breakpoint
CREATE INDEX "evidence_agreement_party" ON "app"."evidence" ("agreement_id","submitted_by");