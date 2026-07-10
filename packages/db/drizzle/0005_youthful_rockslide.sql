CREATE TABLE "admin_impersonations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"platform_admin_user_id" text NOT NULL,
	"reason" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "admin_impersonations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "platform_admins" (
	"user_id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "platform_flags" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- §14.1 durable limiter: UNLOGGED (hand-edited — drizzle-kit 0.31 has no
-- UNLOGGED DDL and does not diff persistence mode, so the logged snapshot never
-- regenerates this back to a logged table). Counter state is disposable; a
-- crash truncates it, merely resetting in-flight rate windows.
CREATE UNLOGGED TABLE "rate_counters" (
	"bucket" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "rate_counters_bucket_window_start_pk" PRIMARY KEY("bucket","window_start")
);
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "seq" bigint NOT NULL GENERATED ALWAYS AS IDENTITY (sequence name "messages_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1);--> statement-breakpoint
ALTER TABLE "admin_impersonations" ADD CONSTRAINT "admin_impersonations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_admins" ADD CONSTRAINT "platform_admins_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "admin_impersonations_tenant_idx" ON "admin_impersonations" USING btree ("tenant_id","started_at");--> statement-breakpoint
CREATE INDEX "rate_counters_expires_idx" ON "rate_counters" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "messages_conv_seq_idx" ON "messages" USING btree ("conversation_id","seq");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "admin_impersonations" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);--> statement-breakpoint
-- SPEC §3: FORCE ROW LEVEL SECURITY binds the owner too (drizzle-kit emits
-- ENABLE only). admin_impersonations is tenant-owned like every other tenant_id
-- table — no carve-out from the isolation invariant.
ALTER TABLE "admin_impersonations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- §17.3 seed: the platform-wide kill switch starts OFF. Idempotent so re-running
-- migrations (dev + chaty_test) never clobbers an operator's later pause state.
INSERT INTO "platform_flags" ("key", "value") VALUES ('platform_paused', 'false'::jsonb) ON CONFLICT ("key") DO NOTHING;