CREATE TABLE "intent_assignees" (
	"id" serial PRIMARY KEY NOT NULL,
	"intent_id" integer NOT NULL,
	"user_id" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "intent_assignees" ADD CONSTRAINT "intent_assignees_intent_id_intents_id_fk" FOREIGN KEY ("intent_id") REFERENCES "public"."intents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intent_assignees" ADD CONSTRAINT "intent_assignees_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "intent_assignees_idx" ON "intent_assignees" USING btree ("intent_id","user_id");--> statement-breakpoint
CREATE INDEX "intent_assignees_user_idx" ON "intent_assignees" USING btree ("user_id");