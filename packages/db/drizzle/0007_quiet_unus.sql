CREATE TABLE "catalog_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"platform" text NOT NULL,
	"credentials" jsonb NOT NULL,
	"currency" text,
	"last_sync_at" timestamp with time zone,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "catalog_connections" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"platform" text NOT NULL,
	"credentials" jsonb NOT NULL,
	"external_ref" text,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "channel_connections" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "end_users" ADD COLUMN "notes" text;--> statement-breakpoint
ALTER TABLE "catalog_connections" ADD CONSTRAINT "catalog_connections_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_connections" ADD CONSTRAINT "channel_connections_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_connections_tenant_platform_idx" ON "catalog_connections" USING btree ("tenant_id","platform");--> statement-breakpoint
CREATE INDEX "channel_connections_tenant_idx" ON "channel_connections" USING btree ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "channel_connections_ref_idx" ON "channel_connections" USING btree ("tenant_id","platform","external_ref") WHERE external_ref is not null;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "catalog_connections" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "channel_connections" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);--> statement-breakpoint
-- SPEC §3 / §14.6: FORCE ROW LEVEL SECURITY binds the table owner too
-- (drizzle-kit 0.31 emits ENABLE only — see 0001/0005/0006). Both phase-3
-- connection tables carry tenant_id and are tenant-owned; neither is exempt
-- from the isolation invariant. The credential webhook reads these via the
-- BYPASSRLS dispatcher role for id→tenant resolution, then writes everything
-- else inside withTenant — the tables themselves stay fully RLS-isolated.
ALTER TABLE "channel_connections" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "catalog_connections" FORCE ROW LEVEL SECURITY;