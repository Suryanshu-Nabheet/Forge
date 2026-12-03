CREATE TABLE "embedding_indexes" (
	"repo_id" integer NOT NULL,
	"branch" text NOT NULL,
	"commit_sha" text NOT NULL,
	"provider_key" text NOT NULL,
	"model" text,
	"dimension" integer,
	"status" text DEFAULT 'queued' NOT NULL,
	"error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "embedding_indexes_repo_id_branch_pk" PRIMARY KEY("repo_id","branch")
);
--> statement-breakpoint
ALTER TABLE "embedding_indexes" ADD CONSTRAINT "embedding_indexes_repo_id_repositories_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "embedding_indexes_status_idx" ON "embedding_indexes" USING btree ("status");--> statement-breakpoint
INSERT INTO "embedding_indexes" ("repo_id", "branch", "commit_sha", "provider_key", "model", "status", "updated_at")
SELECT e."repo_id", e."branch", COALESCE(b."commit_sha", ''), 'legacy', NULL, 'stale', now()
FROM "embeddings" e
LEFT JOIN "branches" b ON b."repo_id" = e."repo_id" AND b."name" = e."branch"
GROUP BY e."repo_id", e."branch", b."commit_sha";
