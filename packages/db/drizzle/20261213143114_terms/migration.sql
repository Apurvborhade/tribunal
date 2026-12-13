CREATE TABLE "app"."terms" (
	"hash" text PRIMARY KEY,
	"canonical" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
