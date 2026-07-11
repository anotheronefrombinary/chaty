CREATE TABLE "tenant_daily" (
	"tenant_id" uuid NOT NULL,
	"day" date NOT NULL,
	"replies" integer DEFAULT 0 NOT NULL,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"cost_usd" numeric(12, 6) DEFAULT '0' NOT NULL,
	"credits_used" integer DEFAULT 0 NOT NULL,
	"credits_purchased" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "tenant_daily_tenant_id_day_pk" PRIMARY KEY("tenant_id","day")
);
--> statement-breakpoint
ALTER TABLE "tenant_daily" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "attachments" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_daily" ADD CONSTRAINT "tenant_daily_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tenant_daily" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);--> statement-breakpoint
-- SPEC §3 / §14.7: FORCE ROW LEVEL SECURITY binds the table owner too
-- (drizzle-kit 0.31 emits ENABLE only — see 0001/0006/0007/0008). tenant_daily
-- carries tenant_id and is tenant-owned; it is NOT exempt from the universal
-- isolation invariant. The nightly rollup WRITES it on the BYPASSRLS chaty_ops
-- role (sanctioned §3 cross-tenant rollup writer); the owner dashboard READS it
-- inside withTenant(tenantId), so FORCE keeps the read path fail-closed to one
-- tenant even though the table owner (chaty_admin) created it.
ALTER TABLE "tenant_daily" FORCE ROW LEVEL SECURITY;