ALTER TABLE "webhook_deliveries" ADD COLUMN "dedupe_key" text;
CREATE UNIQUE INDEX "webhook_deliveries_hook_dedupe_idx" ON "webhook_deliveries" USING btree ("webhook_id", "dedupe_key");
