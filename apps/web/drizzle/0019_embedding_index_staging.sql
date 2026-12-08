CREATE TABLE "embedding_index_staging" (
	"job_id" integer NOT NULL,
	"repo_id" integer NOT NULL,
	"branch" text NOT NULL,
	"path" text NOT NULL,
	"line_start" integer NOT NULL,
	"line_end" integer NOT NULL,
	"symbol" text,
	"kind" text NOT NULL,
	"content" text NOT NULL,
	"embedding" real[] NOT NULL
);
--> statement-breakpoint
ALTER TABLE "embedding_index_staging" ADD CONSTRAINT "embedding_index_staging_repo_id_repositories_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."repositories"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "embedding_index_staging_branch_job_idx" ON "embedding_index_staging" USING btree ("repo_id", "branch", "job_id");
