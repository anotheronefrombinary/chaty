-- Hand-adjusted (like 0001): a bare ADD COLUMN ... NOT NULL fails on any
-- database that already has chunk rows (chaty_test keeps fixture rows between
-- runs). Add nullable → backfill from content (md5 is only a placeholder for
-- pre-existing rows; the ingestion pipeline owns the real hash) → SET NOT NULL.
ALTER TABLE "chunks" ADD COLUMN "content_hash" text;--> statement-breakpoint
UPDATE "chunks" SET "content_hash" = md5("content") WHERE "content_hash" IS NULL;--> statement-breakpoint
ALTER TABLE "chunks" ALTER COLUMN "content_hash" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "storage_path" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "error" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "last_synced_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "chunks_doc_hash_idx" ON "chunks" USING btree ("document_id","content_hash");--> statement-breakpoint
CREATE POLICY "tenant_members_self_select" ON "tenant_members" AS PERMISSIVE FOR SELECT TO public USING (user_id = current_setting('app.user_id', true));--> statement-breakpoint
ALTER POLICY "tenant_isolation" ON "tenant_members" TO public USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);