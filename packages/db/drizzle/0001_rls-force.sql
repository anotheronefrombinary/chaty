-- Custom SQL migration file, put your code below! --

-- SPEC §3: FORCE ROW LEVEL SECURITY binds the table owner too.
-- Hand-written: drizzle-kit 0.31 emits ENABLE but has no FORCE support.
-- Every tenant-owned table (= every table carrying tenant_id) is listed here;
-- new tenant-owned tables must get the same treatment in their own migration
-- at creation time — no table ships without it.
ALTER TABLE "tenant_members" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "products" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "product_variants" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "documents" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "chunks" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "end_users" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "conversations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "messages" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "credit_ledger" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "handoffs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "business_facts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- SPEC §3 (chunks): pgvector 0.8+ iterative scans keep recall on
-- tenant-filtered HNSW queries as tenant count grows — otherwise the
-- smallest tenants silently under-return. Database-level default so every
-- new session gets it.
DO $$
BEGIN
  EXECUTE format(
    'ALTER DATABASE %I SET hnsw.iterative_scan = ''relaxed_order''',
    current_database()
  );
END
$$;
