CREATE TABLE "reply_traces" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"retrieved_chunks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"tool_results" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"guard" jsonb,
	"model" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "reply_traces" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
-- Online-safe (audit: migration 0005 took an unbounded ACCESS EXCLUSIVE lock):
-- adding a NULLABLE column is a metadata-only change; migrate.ts caps this whole
-- transaction with lock_timeout + statement_timeout so any DDL that CANNOT get
-- its lock fails fast instead of freezing the app behind the queue.
ALTER TABLE "conversations" ADD COLUMN "last_message_at" timestamp with time zone;--> statement-breakpoint
-- Backfill the denormalized cursor from the true last message per conversation
-- (one aggregate pass over messages via messages_conv_idx, then a join-update).
-- Conversations with no messages keep NULL on purpose — that is exactly what a
-- freshly-created conversation looks like, and the maintenance path stamps it on
-- the first message insert. Runs before the CREATE INDEXes below so they build
-- over populated data.
UPDATE "conversations" c
   SET "last_message_at" = m.max_created
  FROM (
    SELECT "conversation_id", max("created_at") AS max_created
      FROM "messages"
     GROUP BY "conversation_id"
  ) m
 WHERE m."conversation_id" = c."id";--> statement-breakpoint
ALTER TABLE "reply_traces" ADD CONSTRAINT "reply_traces_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reply_traces" ADD CONSTRAINT "reply_traces_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "reply_traces_message_idx" ON "reply_traces" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "conversations_tenant_last_msg_idx" ON "conversations" USING btree ("tenant_id","last_message_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "conversations_end_user_idx" ON "conversations" USING btree ("end_user_id");--> statement-breakpoint
CREATE INDEX "conversations_idle_sweep_idx" ON "conversations" USING btree ("last_message_at") WHERE channel <> 'playground';--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "reply_traces" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);--> statement-breakpoint
-- SPEC §3: FORCE ROW LEVEL SECURITY binds the table owner too (drizzle-kit 0.31
-- emits ENABLE only — see 0001/0005/0009/0010). reply_traces carries tenant_id
-- and is tenant-owned; it is NOT exempt from the universal isolation invariant.
-- The reply writer inserts it inside withTenant(tenantId) (the same unit that
-- writes the assistant message), so FORCE keeps read AND write fail-closed to
-- one tenant even though the table owner (chaty_admin) created it.
ALTER TABLE "reply_traces" FORCE ROW LEVEL SECURITY;