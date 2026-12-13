CREATE TABLE "sse_redis_epochs" (
	"deployment_id" text PRIMARY KEY NOT NULL,
	"epoch" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
