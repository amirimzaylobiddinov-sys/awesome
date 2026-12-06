CREATE TABLE "ave_documents" (
	"collection" text,
	"id" text,
	"owner" text NOT NULL,
	"data" jsonb NOT NULL,
	"updated" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ave_documents_pkey" PRIMARY KEY("collection","id")
);
--> statement-breakpoint
CREATE TABLE "ave_sessions" (
	"id" text PRIMARY KEY,
	"owner" text NOT NULL,
	"device" text NOT NULL,
	"created" timestamp with time zone DEFAULT now() NOT NULL,
	"seen" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "ave_documents_collection_updated" ON "ave_documents" ("collection","updated");--> statement-breakpoint
CREATE INDEX "ave_documents_collection_owner" ON "ave_documents" ("collection","owner");--> statement-breakpoint
CREATE INDEX "ave_sessions_owner" ON "ave_sessions" ("owner");