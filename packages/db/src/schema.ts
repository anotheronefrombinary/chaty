/**
 * SPEC §3 DDL (v1.1) + §16.1 business_facts — implemented verbatim.
 *
 * Iron rules (SPEC §3 / CLAUDE.md):
 *  - Every tenant-owned table carries tenant_id — including child tables
 *    (messages, handoffs) — and gets an RLS policy keyed to the
 *    per-transaction GUC `app.tenant_id`. ENABLE ROW LEVEL SECURITY is
 *    emitted by drizzle-kit from the pgPolicy definitions below;
 *    FORCE ROW LEVEL SECURITY is applied by the hand-written migration
 *    (drizzle 0.45 / kit 0.31 has no FORCE support).
 *  - Money is numeric(12,2) — surfaced as strings, never floats.
 *  - `currency` has NO default anywhere: every write path must stamp it
 *    (v1.1: nothing silently becomes USD).
 */
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgPolicy,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";
import { user } from "./auth-schema";

/**
 * Embedding dimensions — the single source of truth (SPEC §3: parameterize;
 * dims = whatever model the §17.1 benchmark freezes; bge-m3 is 1024).
 * Do not hardcode 1536 anywhere else. Changing this requires a migration
 * that rebuilds chunks.embedding and its HNSW index.
 */
export const EMBEDDING_DIMS = 1536;

/** Postgres tsvector — used only for generated, stored search columns. */
const tsvector = customType<{ data: string }>({
  dataType() {
    return "tsvector";
  },
});

/** SPEC §3 RLS policy — identical USING and WITH CHECK on every tenant-owned table. */
const tenantIsolation = () =>
  pgPolicy("tenant_isolation", {
    as: "permissive",
    for: "all",
    using: sql`tenant_id = current_setting('app.tenant_id')::uuid`,
    withCheck: sql`tenant_id = current_setting('app.tenant_id')::uuid`,
  });

export const tenants = pgTable("tenants", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  slug: text("slug").unique().notNull(),
  /** pk_live_xxx, used by the widget */
  publicKey: text("public_key").unique().notNull(),
  /** LiteLLM virtual key for this tenant */
  litellmKey: text("litellm_key"),
  /** cached; credit_ledger is the source of truth */
  creditBalance: integer("credit_balance").notNull().default(0),
  /** §17.3 kill switch; widget degrades to contact form */
  agentPaused: boolean("agent_paused").notNull().default(false),
  /**
   * brand color, welcome msg, tone, default currency, handoff_email,
   * model override (allowlisted, §5.4), language hints
   */
  settings: jsonb("settings").notNull().default(sql`'{}'::jsonb`),
  // ---- §11.5 subscription plans (phase 4) — the ACCESS layer on top of the
  // prepaid credit meter. The plan gates features/limits (see packages/core
  // plans config, the single source of truth) AND carries a monthly credit
  // allowance; top-up packs (§5.1) still apply on top.
  /**
   * The tenant's subscription plan — one of PLAN_IDS (trial|starter|pro).
   * NOT NULL default 'trial' so EVERY tenant (including rows predating phase 4)
   * always has a definite entitlement; the entitlement middleware never has to
   * cope with a null plan. The plan STRING is the only thing stored here — what
   * each plan allows lives in the PLANS config, not the DB.
   */
  plan: text("plan").notNull().default("trial"),
  /**
   * External subscription id from the merchant-of-record gateway
   * (Paddle / Lemon Squeezy / regional — NOT Stripe Billing). NULL until a real
   * gateway is wired: manual/pilot plan sets carry no charge and leave this NULL.
   */
  subscriptionId: text("subscription_id"),
  /**
   * Gateway-reported subscription standing: active | past_due | canceled |
   * trialing. NOT NULL default 'active' (strengthened from the brief's bare
   * default — a status is always meaningful, and the default backfills existing
   * rows). The monthly-allowance sweep only credits tenants whose status is
   * active|trialing.
   */
  subscriptionStatus: text("subscription_status").notNull().default("active"),
  /**
   * When the current plan period / trial ends. For a manual/pilot set this is
   * now + trialDays (trial) or ~now + 1 month (paid); a real gateway overwrites
   * it on each renewal webhook. NULL when never set. Used for trial-expiry
   * checks (the allowance sweep stops crediting an expired trial).
   */
  planPeriodEnd: timestamp("plan_period_end", { withTimezone: true }),
  /**
   * Idempotency marker for the monthly credit-allowance grant: the 'YYYY-MM'
   * (UTC) period whose allowance has already been granted. grantMonthlyAllowance
   * claims a period by atomically moving this column forward, so a tenant is
   * credited its plan allowance exactly once per calendar month. NULL = no
   * allowance granted yet.
   */
  allowanceGrantedPeriod: text("allowance_granted_period"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});
// Note: tenants itself is the tenant root — it has no tenant_id column and no
// RLS policy (the widget/auth paths must resolve a tenant by public_key/slug
// before any GUC exists).

export const tenantMembers = pgTable(
  "tenant_members",
  {
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    // better-auth user id (text) — supersedes SPEC §3 users(id uuid)
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("owner"),
    /**
     * §11.3 Telegram button auth. Set by the `/start` deep-link ritual: the
     * admin panel mints a one-time nonce (telegram_link_nonces), the member
     * opens t.me/YourPlatformBot?start=<nonce>, and the webhook resolves the
     * nonce and stamps the tapping Telegram account's id here. The
     * callback_query handler then requires callback.from.id to resolve to a
     * linked member OF THE ORDER'S TENANT (checked inside withTenant) before
     * any status write — one bot serves all tenants, so this binding is the
     * authorization. NULL until linked. Not globally unique on purpose: the
     * same person may be staff of several tenants and link the same Telegram
     * account in each.
     */
    telegramUserId: text("telegram_user_id"),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.userId] }),
    // v1.2 multi-workspace: one user may belong to MANY tenants (PK is
    // (tenant_id, user_id)). Plain index for membership discovery. The
    // double-provision race backstop the old UNIQUE index provided moved into
    // createTenantForUser (per-user advisory lock + in-tx membership count —
    // see @chaty/core/tenants).
    index("tenant_members_user_idx").on(t.userId),
    // NULL-SAFE variant of the shared tenant_isolation policy — this table
    // only. Permissive policies OR together at evaluation time, so the
    // membership-discovery SELECT below (withUser: app.user_id set,
    // app.tenant_id NOT set) must not blow up evaluating this policy's
    // current_setting. missing_ok + nullif make an unset/empty GUC read as
    // NULL: `tenant_id = NULL` is never true, so isolation stays fail-closed —
    // but the no-GUC failure mode for THIS table is "0 rows", not "error"
    // (pinned in tests/isolation). Every other tenant-owned table keeps the
    // erroring tenantIsolation() helper on purpose.
    pgPolicy("tenant_isolation", {
      as: "permissive",
      for: "all",
      using: sql`tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid`,
      withCheck: sql`tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid`,
    }),
    // Membership discovery (auth-hardening backlog): a session user may SELECT
    // exactly their own membership rows under the app.user_id GUC set by
    // @chaty/db withUser — the pre-tenant lookup no longer touches the
    // BYPASSRLS ops pool. SELECT-only: it grants no INSERT/UPDATE/DELETE
    // (writes still require the tenant GUC via the policy above). The GUC
    // value always comes from the server-side session, never client input.
    pgPolicy("tenant_members_self_select", {
      as: "permissive",
      for: "select",
      using: sql`user_id = current_setting('app.user_id', true)`,
    }),
  ],
);

export const products = pgTable(
  "products",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    brand: text("brand"),
    category: text("category"),
    /** simple | variable */
    productType: text("product_type").notNull().default("simple"),
    /** [{"name":"Size","values":["S","M","L"]},{"name":"Color","values":["Red","Black"]}] */
    options: jsonb("options").notNull().default(sql`'[]'::jsonb`),
    /**
     * descriptive + custom fields; keys AND values normalized on ingest
     * (§11.2): {"material":"leather","gender":"men","warranty":"2y"}
     */
    attributes: jsonb("attributes").notNull().default(sql`'{}'::jsonb`),
    imageUrl: text("image_url"),
    url: text("url"),
    active: boolean("active").notNull().default(true),
    /**
     * v1.3 §1 status semantics: draft = invisible to agent/search/widget/orders
     * (MANUAL-ONLY state — sync never writes it); active = live; archived =
     * soft-deleted (hidden everywhere, retained for order history). `active`
     * REMAINS as a derived column == (status = 'active'); the products service
     * is the ONLY writer of both, always in one UPDATE (dedicated test).
     */
    status: text("status").notNull().default("active"),
    brandId: uuid("brand_id").references((): AnyPgColumn => brands.id, {
      onDelete: "set null",
    }),
    minOrderQty: integer("min_order_qty"),
    maxOrderQty: integer("max_order_qty"),
    qtyStep: integer("qty_step"),
    soldIndividually: boolean("sold_individually").notNull().default(false),
    requiresShipping: boolean("requires_shipping").notNull().default(true),
    virtual: boolean("virtual").notNull().default(false),
    /** product_type='external' (affiliate): the offsite buy link + button label */
    externalUrl: text("external_url"),
    externalButtonText: text("external_button_text"),
    slug: text("slug"),
    metaTitle: text("meta_title"),
    metaDescription: text("meta_description"),
    /** sync read-only rating mirror (Woo average_rating / CS-Cart) */
    ratingAvg: numeric("rating_avg", { precision: 3, scale: 2 }),
    ratingCount: integer("rating_count"),
    /** manual | csv | woocommerce | shopify | cscart */
    source: text("source").notNull().default("manual"),
    externalId: text("external_id"),
    /** denormalized from active variants on write/sync; range-FILTERING only, never displayed (§4) */
    priceMin: numeric("price_min", { precision: 12, scale: 2 }),
    priceMax: numeric("price_max", { precision: 12, scale: 2 }),
    /** stamped by every write path (§11.2) — no default: nothing silently becomes USD */
    currency: text("currency").notNull(),
    search: tsvector("search").generatedAlwaysAs(
      sql`to_tsvector('simple', coalesce(name,'') || ' ' || coalesce(brand,'') || ' ' || coalesce(description,'') || ' ' || coalesce(category,''))`,
    ),
    /**
     * v1.4 §0 Georgian↔latin transliteration search: the SAME source text run
     * through chaty_romanize, so a customer typing the latin of a
     * Georgian-script name matches. Generated STORED; migration 0019 creates
     * chaty_romanize BEFORE this column. Kept ALONGSIDE `search`, never replaces it.
     */
    searchLatin: tsvector("search_latin").generatedAlwaysAs(
      sql`to_tsvector('simple', chaty_romanize(coalesce(name,'') || ' ' || coalesce(brand,'') || ' ' || coalesce(description,'') || ' ' || coalesce(category,'')))`,
    ),
    /** sync mark-and-sweep stamp (§11.2) */
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("products_tenant_idx").on(t.tenantId).where(sql`active`),
    index("products_search_idx").using("gin", t.search),
    index("products_search_latin_idx").using("gin", t.searchLatin),
    index("products_name_trgm").using("gin", t.name.op("gin_trgm_ops")),
    index("products_name_latin_trgm").using("gin", sql`chaty_romanize(name) gin_trgm_ops`),
    index("products_attrs_idx").using("gin", t.attributes.op("jsonb_path_ops")),
    uniqueIndex("products_external_idx")
      .on(t.tenantId, t.source, t.externalId)
      .where(sql`external_id is not null`),
    check("products_min_order_qty_check", sql`min_order_qty is null or min_order_qty >= 1`),
    check("products_qty_step_check", sql`qty_step is null or qty_step >= 1`),
    index("products_brand_idx").on(t.brandId),
    index("products_status_idx").on(t.tenantId, t.status),
    tenantIsolation(),
  ],
);

// Invariant (SPEC §3): every product has ≥1 variant. Simple products get one
// default variant (empty option_values). Price and stock live ONLY on
// variants. Enforced by the createProduct/updateProduct service
// (packages/core), which inserts the default '{}' variant in the same
// transaction and recomputes price_min/price_max from active variants on
// every variant write.
export const productVariants = pgTable(
  "product_variants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    sku: text("sku"),
    /** {"Size":"M","Color":"Red"}; {} for the default variant of simple products */
    optionValues: jsonb("option_values").notNull().default(sql`'{}'::jsonb`),
    price: numeric("price", { precision: 12, scale: 2 }).notNull(),
    /** pre-sale price when discounted */
    compareAtPrice: numeric("compare_at_price", { precision: 12, scale: 2 }),
    /** §1/§2 sale window: sale lives ONLY here — price stays the REGULAR price */
    salePrice: numeric("sale_price", { precision: 12, scale: 2 }),
    saleStartsAt: timestamp("sale_starts_at", { withTimezone: true }),
    saleEndsAt: timestamp("sale_ends_at", { withTimezone: true }),
    barcode: text("barcode"),
    /** adapters convert store units → integer grams / millimetres */
    weightG: integer("weight_g"),
    lengthMm: integer("length_mm"),
    widthMm: integer("width_mm"),
    heightMm: integer("height_mm"),
    /**
     * deny | allow | NULL. NULLABLE, NO DEFAULT on purpose: NULL = inherit the
     * tenant allow_backorders setting, so the additive migration cannot flip
     * live tenants running allow_backorders=true (§1). Resolution rule in §4.
     */
    backorderPolicy: text("backorder_policy"),
    /** stamped by the write path (§11.2); no silent USD */
    currency: text("currency").notNull(),
    /** in_stock | out_of_stock | unknown */
    stockStatus: text("stock_status").notNull().default("unknown"),
    stockQty: integer("stock_qty"),
    imageUrl: text("image_url"),
    externalId: text("external_id"),
    active: boolean("active").notNull().default(true),
    /** sync mark-and-sweep stamp (§11.2) */
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("variants_product_idx").on(t.productId).where(sql`active`),
    index("variants_tenant_idx").on(t.tenantId),
    index("variants_options_idx").using(
      "gin",
      t.optionValues.op("jsonb_path_ops"),
    ),
    uniqueIndex("variants_external_idx")
      .on(t.productId, t.externalId)
      .where(sql`external_id is not null`),
    tenantIsolation(),
  ],
);

// ===========================================================================
// v1.3 CATALOG PARITY (docs/superpowers/specs/2026-07-14-catalog-parity-v13-design.md §1).
// Every table: tenant_id + ENABLE (drizzle) + FORCE (hand-appended migration
// statement) RLS + tenantIsolation(). Tree/primary invariants are SERVICE-owned
// (@chaty/core taxonomy/products) — the DB carries only the structural belts.
// ===========================================================================

/**
 * §1 categories — per-tenant tree, depth cap 6 (service-enforced under the
 * per-tenant advisory lock claimCategoryTree; see @chaty/db below). parent_id is
 * ON DELETE RESTRICT: the DB never performs tree surgery — every delete goes
 * through core deleteCategory. Slug uniqueness needs TWO partial unique indexes
 * because parent_id is nullable and Postgres unique indexes treat NULLs as
 * distinct (same trap as products_external_idx).
 */
export const categories = pgTable(
  "categories",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** service-generated (slugify + deterministic -2/-3 suffixing), never client-trusted */
    slug: text("slug").notNull(),
    parentId: uuid("parent_id").references((): AnyPgColumn => categories.id, {
      onDelete: "restrict",
    }),
    position: integer("position").notNull().default(0),
    description: text("description"),
    imageUrl: text("image_url"),
    /** manual | woocommerce | shopify | cscart */
    source: text("source").notNull().default("manual"),
    externalId: text("external_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("categories_external_idx")
      .on(t.tenantId, t.source, t.externalId)
      .where(sql`external_id is not null`),
    // Sibling-slug uniqueness: NULL parents compare distinct, so a single
    // 3-column unique index would NOT stop duplicate root slugs.
    uniqueIndex("categories_slug_child_idx")
      .on(t.tenantId, t.parentId, t.slug)
      .where(sql`parent_id is not null`),
    uniqueIndex("categories_slug_root_idx")
      .on(t.tenantId, t.slug)
      .where(sql`parent_id is null`),
    index("categories_parent_idx").on(t.tenantId, t.parentId),
    tenantIsolation(),
  ],
);

/**
 * §1 product↔category links. The partial unique product_categories_one_primary
 * makes "at most one primary per product" STRUCTURAL (same belt class as
 * ledger_expiry_ref); "exactly one when any link exists" stays service-owned.
 */
export const productCategories = pgTable(
  "product_categories",
  {
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    categoryId: uuid("category_id")
      .notNull()
      .references(() => categories.id, { onDelete: "cascade" }),
    isPrimary: boolean("is_primary").notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.productId, t.categoryId] }),
    uniqueIndex("product_categories_one_primary").on(t.productId).where(sql`is_primary`),
    index("product_categories_category_idx").on(t.categoryId),
    tenantIsolation(),
  ],
);

/** §1 brands. unique (tenant_id, lower(name)); products.brand_id SET NULL on delete. */
export const brands = pgTable(
  "brands",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    logoUrl: text("logo_url"),
    description: text("description"),
    source: text("source").notNull().default("manual"),
    externalId: text("external_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("brands_name_idx").on(t.tenantId, sql`lower(${t.name})`),
    uniqueIndex("brands_external_idx")
      .on(t.tenantId, t.source, t.externalId)
      .where(sql`external_id is not null`),
    tenantIsolation(),
  ],
);

/**
 * §1 product_images. NO unique on (product_id, variant_id, position) — NULL
 * variant_id makes it unenforceable (NULLs compare distinct); ordering integrity
 * is SERVICE-owned (reorder rewrites positions 0..n-1 in one transaction).
 * Gallery = variant_id IS NULL ordered by position; featured = position 0.
 */
export const productImages = pgTable(
  "product_images",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    variantId: uuid("variant_id").references(() => productVariants.id, {
      onDelete: "cascade",
    }),
    url: text("url").notNull(),
    alt: text("alt"),
    position: integer("position").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("product_images_product_idx").on(t.productId, t.position),
    tenantIsolation(),
  ],
);

/** §1 product tag definitions — SEPARATE from the CRM `tags` table (do not merge namespaces). */
export const productTagDefs = pgTable(
  "product_tag_defs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("product_tag_defs_name_idx").on(t.tenantId, sql`lower(${t.name})`),
    tenantIsolation(),
  ],
);

export const productTagLinks = pgTable(
  "product_tag_links",
  {
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    tagId: uuid("tag_id")
      .notNull()
      .references(() => productTagDefs.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.productId, t.tagId] }),
    index("product_tag_links_tag_idx").on(t.tagId),
    tenantIsolation(),
  ],
);

/**
 * §1 product_relations — upsell|cross_sell|related|grouped_child|bundle_item.
 * source + sync_run_id enable the §3 per-run mark-and-sweep of SYNCED relations
 * without ever touching manual curation (source='manual', sync_run_id NULL).
 */
export const productRelations = pgTable(
  "product_relations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    relatedProductId: uuid("related_product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    /** upsell | cross_sell | related | grouped_child | bundle_item */
    relation: text("relation").notNull(),
    position: integer("position").notNull().default(0),
    /** bundle_item only */
    qty: integer("qty"),
    /** manual | woocommerce | shopify | cscart */
    source: text("source").notNull().default("manual"),
    /** stamped by the §3 relations second pass; NULL on manual rows */
    syncRunId: uuid("sync_run_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("product_relations_unique_idx").on(t.productId, t.relatedProductId, t.relation),
    check("product_relations_no_self", sql`product_id <> related_product_id`),
    index("product_relations_product_idx").on(t.productId),
    index("product_relations_sweep_idx").on(t.tenantId, t.source, t.syncRunId),
    tenantIsolation(),
  ],
);

/**
 * §1 price_tiers. min_qty >= 1 (qty-1 tiers are LEGAL — CS-Cart emits them;
 * effective price at qty 1 includes them). INVARIANT: currency must equal the
 * owning variant's — the SERVICE stamps it from the variant on every write
 * (tier input shape is {minQty, unitPrice} everywhere, never a client currency).
 */
export const priceTiers = pgTable(
  "price_tiers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    variantId: uuid("variant_id")
      .notNull()
      .references(() => productVariants.id, { onDelete: "cascade" }),
    minQty: integer("min_qty").notNull(),
    unitPrice: numeric("unit_price", { precision: 12, scale: 2 }).notNull(),
    currency: text("currency").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("price_tiers_variant_qty_idx").on(t.variantId, t.minQty),
    check("price_tiers_min_qty_check", sql`min_qty >= 1`),
    index("price_tiers_tenant_idx").on(t.tenantId),
    tenantIsolation(),
  ],
);

/**
 * §1/§2 promotions. config is a zod discriminated union per type (@chaty/core
 * pricing/promotions.ts); every money-bearing config carries a REQUIRED
 * uppercase ISO-4217 currency. code is stored UPPERCASED; unique per tenant.
 */
export const promotions = pgTable(
  "promotions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** uppercased coupon code; NULL = automatic promotion */
    code: text("code"),
    /** percent_off | amount_off | bxgy | cart_percent | cart_amount | free_shipping */
    type: text("type").notNull(),
    config: jsonb("config").notNull().default(sql`'{}'::jsonb`),
    /** {scope:"all"} | {scope:"products"|"categories"|"brands", ids:[]} */
    appliesTo: jsonb("applies_to").notNull().default(sql`'{"scope":"all"}'::jsonb`),
    startsAt: timestamp("starts_at", { withTimezone: true }),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    active: boolean("active").notNull().default(true),
    source: text("source").notNull().default("manual"),
    externalId: text("external_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("promotions_code_idx").on(t.tenantId, t.code).where(sql`code is not null`),
    uniqueIndex("promotions_external_idx")
      .on(t.tenantId, t.source, t.externalId)
      .where(sql`external_id is not null`),
    index("promotions_applies_idx").using("gin", t.appliesTo.op("jsonb_path_ops")),
    tenantIsolation(),
  ],
);

/**
 * §1/§5 catalog_translations. Polymorphic (no FK on entity_id — service-side
 * cleanup prunes orphans; RLS still fences by tenant). text_tsv is a GENERATED
 * tsvector so substituted names are findable back (§5 query-side parity).
 */
export const catalogTranslations = pgTable(
  "catalog_translations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    /** product | category | brand | promotion */
    entityType: text("entity_type").notNull(),
    entityId: uuid("entity_id").notNull(),
    /** BCP-47 lowercase, 2-8 chars primary subtag */
    locale: text("locale").notNull(),
    /** name | description */
    field: text("field").notNull(),
    text: text("text").notNull(),
    /** machine | manual — manual overrides are never clobbered by the job */
    source: text("source").notNull().default("machine"),
    /** sha256 hex of the SOURCE-language text this row was translated from */
    sourceHash: text("source_hash").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    textTsv: tsvector("text_tsv").generatedAlwaysAs(sql`to_tsvector('simple', "text")`),
  },
  (t) => [
    uniqueIndex("catalog_translations_key_idx").on(
      t.tenantId,
      t.entityType,
      t.entityId,
      t.locale,
      t.field,
    ),
    index("catalog_translations_tsv_idx")
      .using("gin", t.textTsv)
      .where(sql`field = 'name'`),
    tenantIsolation(),
  ],
);

export const documents = pgTable(
  "documents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    /**
     * url | pdf | text | faq | catalog
     * 'catalog' is the synthetic per-tenant document that product pointer
     * chunks hang off (SPEC §7.1) — one per tenant, owned by the catalog
     * write path, never listed as user content.
     */
    type: text("type").notNull(),
    title: text("title"),
    sourceUrl: text("source_url"),
    /** uploaded-PDF path under UPLOADS_DIR (server-generated, never client-supplied; §7.1) */
    storagePath: text("storage_path"),
    /** pending | syncing | synced | failed */
    status: text("status").notNull().default("pending"),
    /** failure hint shown to the admin when status = 'failed' (SPEC §7.1, e.g. scanned PDF → "no extractable text — OCR not supported in v1") */
    error: text("error"),
    /** stamp of the last successful ingest/re-sync (§7.1 weekly re-crawl + manual Refresh bookkeeping) */
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [tenantIsolation()],
);

export const chunks = pgTable(
  "chunks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    content: text("content").notNull(),
    /**
     * hash of `content` (hex) — SPEC §7.1: on re-sync, chunks whose hash is
     * already present for the document are skipped, so refreshes cost ~zero
     * embedding spend. Computed by the ingestion pipeline, never null.
     */
    contentHash: text("content_hash").notNull(),
    /** dims frozen by the §17.1 benchmark — see EMBEDDING_DIMS */
    embedding: vector("embedding", { dimensions: EMBEDDING_DIMS }),
    tokenCount: integer("token_count"),
    metadata: jsonb("metadata").notNull().default(sql`'{}'::jsonb`),
    search: tsvector("search").generatedAlwaysAs(
      sql`to_tsvector('simple', content)`,
    ),
    searchLatin: tsvector("search_latin").generatedAlwaysAs(
      sql`to_tsvector('simple', chaty_romanize(content))`,
    ),
  },
  (t) => [
    index("chunks_tenant_idx").on(t.tenantId),
    // §7.1 skip-unchanged re-sync: "does this document already have a chunk
    // with this hash?" must be an index hit.
    index("chunks_doc_hash_idx").on(t.documentId, t.contentHash),
    index("chunks_search_idx").using("gin", t.search),
    index("chunks_search_latin_idx").using("gin", t.searchLatin),
    // pgvector 0.8+: hnsw.iterative_scan = 'relaxed_order' is set at the
    // database level in the hand-written RLS/FORCE migration so
    // tenant-filtered scans keep recall as tenant count grows.
    index("chunks_embedding_idx").using(
      "hnsw",
      t.embedding.op("vector_cosine_ops"),
    ),
    tenantIsolation(),
  ],
);

export const endUsers = pgTable(
  "end_users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    /** claim inside the server-minted signed token (§17.2/§14.1) */
    anonId: text("anon_id").notNull(),
    email: text("email"),
    name: text("name"),
    /**
     * §11.4 free-form CRM notes on the customer profile ("Marking customers …
     * free-form notes on customer profiles"). Deferred out of the phase-2
     * migration; adding the column now activates the inbox notes UI with zero
     * code change. Wiped on §14.6 erasure with the rest of the row (cascade).
     */
    notes: text("notes"),
    /** ≤150-token rolling summary (§14.3); wiped on delete */
    memorySummary: text("memory_summary"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex("end_users_tenant_anon_idx").on(t.tenantId, t.anonId),
    tenantIsolation(),
  ],
);

export const conversations = pgTable(
  "conversations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    /** cascade: GDPR erasure (§14.6) */
    endUserId: uuid("end_user_id").references(() => endUsers.id, {
      onDelete: "cascade",
    }),
    channel: text("channel").notNull().default("widget"),
    /** ai | human | handoff | closed */
    status: text("status").notNull().default("ai"),
    /** set on human takeover (§11.4) — better-auth user id (text) */
    assignedUserId: text("assigned_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    /**
     * §11.4 AI analysis — written by the async idle-analysis worker job
     * (~10 min after the last message) on the platform's own dime (0 credits).
     * All NULL until analyzed; the job runs inside withTenant(tenantId), so
     * these are plain UPDATEs on the RLS-bound path.
     */
    summary: text("summary"),
    intent: text("intent"),
    /** positive | neutral | negative (free text; the job labels it) */
    sentiment: text("sentiment"),
    /** [{product_id, name}] the model detected in the thread; powers dashboards */
    productsMentioned: jsonb("products_mentioned"),
    analyzedAt: timestamp("analyzed_at", { withTimezone: true }),
    /**
     * §11.4/§14.7 DENORMALIZED last-activity cursor: the created_at of the most
     * recent message in this conversation, maintained on EVERY message insert
     * (the widget/channel/inbox message writers stamp it). It exists so the two
     * hot activity-ordered scans stop aggregating max(messages.created_at) per
     * conversation (O(all conversations × their messages)) and become
     * index-driven:
     *   - the §15.2 inbox list  → `order by last_message_at desc`
     *     (conversations_tenant_last_msg_idx);
     *   - the §11.4 idle-analysis sweep → `where channel <> 'playground' and
     *     last_message_at <= now() - interval '10 min'`
     *     (conversations_idle_sweep_idx).
     * NULLABLE by construction — a just-created conversation with no message yet
     * has none — and backfilled once from max(messages.created_at) in its
     * migration. It is a CACHE for ordering/sweeping only: never trust it for
     * anything money- or isolation-related; the authoritative per-message order
     * is (conversation_id, messages.seq).
     */
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }),
    /**
     * v1.3 §5: BCP-47 lowercase locale of the agent's per-reply language
     * decision (surfaced by the run loop, persisted by the chat handler when it
     * changes). NULL until the first factual reply; fallback = tenant default.
     */
    detectedLocale: text("detected_locale"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    // §15.2 inbox list: `where tenant_id = $ and channel <> 'playground'
    // order by last_message_at desc limit N`. NULLS LAST so message-less
    // conversations sink to the bottom of a descending activity list rather
    // than floating to the top (Postgres defaults NULLS FIRST for DESC).
    index("conversations_tenant_last_msg_idx").on(
      t.tenantId,
      t.lastMessageAt.desc().nullsLast(),
    ),
    // §14.6 retention: indexes BOTH the orphan-sweep anti-join
    // (`not exists (select 1 from conversations c where c.end_user_id = e.id)`)
    // AND the end_users ON DELETE CASCADE fan-out — the audit flagged this FK as
    // unindexed, so each deleted end_user forced a seq scan of conversations.
    index("conversations_end_user_idx").on(t.endUserId),
    // §11.4 idle-analysis sweep — the CROSS-TENANT discovery (BYPASSRLS ops role,
    // ids only) scans `where channel <> 'playground' and last_message_at <=
    // cutoff order by last_message_at asc limit 500`. tenant_id is unconstrained
    // there, so the tenant-leading composite index above cannot serve it; this
    // partial index (playground rows are never analyzed, so they are excluded to
    // keep it small) drives that range scan + ordering directly.
    index("conversations_idle_sweep_idx")
      .on(t.lastMessageAt)
      .where(sql`channel <> 'playground'`),
    tenantIsolation(),
  ],
);

/**
 * SPEC §14.3 — a customer image upload persisted on a message. The widget
 * uploads to the R2 bucket (5 MB, jpeg/png/webp, EXIF stripped), and the stored
 * object's URL + metadata ride here; the agent passes each as an image part to a
 * vision-capable model via LiteLLM. Field names are the frozen punch-list
 * contract ({type, url, mime, bytes}) — distinct from the channel-adapter
 * `InboundAttachment` (@chaty/core), which is the inbound-parse shape, not the
 * persisted one. v1 only mints `type:'image'`; the union stays open for future
 * media types.
 */
export interface MessageAttachment {
  type: "image";
  /** the stored R2 object URL (server-generated; never client-supplied raw) */
  url: string;
  /** image/jpeg | image/png | image/webp */
  mime: string;
  /** stored object size in bytes */
  bytes: number;
}

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** child table still carries tenant_id — reading PII must never require a join to be safe */
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    /** user | assistant | tool */
    role: text("role").notNull(),
    content: text("content"),
    toolCalls: jsonb("tool_calls"),
    /**
     * §14.3 customer image uploads: [{type:'image', url, mime, bytes}]. NOT NULL
     * default '[]' so every existing row backfills to the empty array and no
     * reader ever special-cases null. $type pins the frozen contract above so
     * the widget upload handler and the vision agent can't write a bad shape.
     */
    attachments: jsonb("attachments")
      .$type<MessageAttachment[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** §14.2; excluded from client analytics */
    isPlayground: boolean("is_playground").notNull().default(false),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    costUsd: numeric("cost_usd", { precision: 10, scale: 6 }),
    /**
     * §11.4 monotonic replay cursor for the takeover SSE `Last-Event-ID`
     * resume. `messages.id` is a random UUID (unorderable), so NOTIFY-woken
     * reconnects need a strictly-increasing per-message sequence to replay the
     * gap. Per-table identity sequence — GENERATED ALWAYS AS IDENTITY, so it
     * backfills existing rows on ALTER (never null) and clients cannot forge
     * it. Ordering for the resume is (conversation_id, seq); see the composite
     * index below. Not globally gap-free across conversations (fine — resume
     * is scoped to one conversation), just monotonic per insert.
     */
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("messages_conv_idx").on(t.conversationId, t.createdAt),
    index("messages_tenant_idx").on(t.tenantId, t.createdAt),
    // §11.4 Last-Event-ID resume: replay `where conversation_id = $c and seq > $last order by seq`.
    index("messages_conv_seq_idx").on(t.conversationId, t.seq),
    tenantIsolation(),
  ],
);

/**
 * §14.7 / observability — the per-reply GROUNDING TRACE store. When "the AI gave
 * a wrong price" is reported, this table is what makes it debuggable: it captures
 * the agent run's `debug` payload (packages/agent AgentRunDebug) for a persisted
 * NON-playground assistant turn — what the model retrieved, what the tools
 * returned, whether the §16.4 guards fired, and which model produced it.
 *
 * A SEPARATE CHILD TABLE (not a messages.trace column) on purpose: messages is
 * the hottest table in the schema (inbox lists, SSE resume, analysis/metrics
 * aggregates all scan it), and a trace is a fat, write-once, rarely-read jsonb
 * blob — folding it into messages would bloat every hot row read and its TOAST
 * churn. As a child it also retention-sweeps for free: the message → conversation
 * cascade carries the trace with it (ON DELETE CASCADE below), so §14.6 erasure
 * and the nightly retention sweep wipe traces with their message, no extra step.
 *
 * ONE trace per assistant message: message_id is UNIQUE, and the writer upserts
 * ON CONFLICT (message_id) so a retried persist never duplicates.
 *
 * TENANT-OWNED — tenant_id + ENABLE + FORCE RLS + tenant_isolation, the same
 * universal invariant as every other tenant table. The reply writer already runs
 * inside withTenant(tenantId) (it is the same unit that inserts the assistant
 * message), so the GUC is naturally present and WITH CHECK passes with no bypass.
 * A trace holds a customer's retrieved content + tool outputs, so it is exactly
 * as tenant-private as the message it explains.
 */
export const replyTraces = pgTable(
  "reply_traces",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** child table still carries tenant_id — a trace is PII and must be safe to read without a join */
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    /** the assistant message this trace explains (= the reservation replyId). UNIQUE: one trace per reply. */
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    /** debug.retrievedChunks — [{content, title, url, score}] the §7.2 retrieval surfaced this turn */
    retrievedChunks: jsonb("retrieved_chunks").notNull().default(sql`'[]'::jsonb`),
    /** debug.toolResults — [{toolName, output}] every tool call's result (the price the tool actually returned) */
    toolResults: jsonb("tool_results").notNull().default(sql`'[]'::jsonb`),
    /**
     * debug.guard — {violated, regenerated, violations[]} on a factual turn;
     * NULL on a smalltalk turn where the §16.4 battery never ran.
     */
    guard: jsonb("guard"),
    /**
     * debug.model — {provider, modelId} that produced the reply. jsonb (not two
     * columns) so the writer can widen it (e.g. add rewrittenQuery/smalltalk/
     * usage) without a migration; the four columns above are the frozen contract.
     */
    model: jsonb("model").notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    // One trace per assistant message; also the ON CONFLICT target for the
    // idempotent upsert AND the index the messages ON DELETE CASCADE needs to
    // find a message's trace without a seq scan.
    uniqueIndex("reply_traces_message_idx").on(t.messageId),
    tenantIsolation(),
  ],
);

export const creditLedger = pgTable(
  "credit_ledger",
  {
    id: bigint("id", { mode: "number" })
      .generatedAlwaysAsIdentity()
      .primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    /** +500 purchase, -1 ai_reply */
    delta: integer("delta").notNull(),
    /** purchase | ai_reply | adjustment | refund | expiry */
    reason: text("reason").notNull(),
    /** reply_id (= assistant message id, minted at reservation, §4) or stripe session id */
    ref: text("ref"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("ledger_tenant_idx").on(t.tenantId, t.createdAt),
    // The idempotency §5.2 promises: a retried Stripe webhook cannot
    // double-credit. Partial on purpose — ai_reply refs are per-reply, and a
    // refund may share its reply's ref.
    uniqueIndex("ledger_purchase_ref")
      .on(t.ref)
      .where(sql`reason = 'purchase'`),
    // §5.7 durable double-expiry backstop (mirrors ledger_purchase_ref): at most
    // one FIFO credit-expiry settlement per (tenant, period). The expiry ref is
    // 'expiry:YYYY-MM' — shared across tenants for the same month, so the index
    // MUST lead with tenant_id. expireCreditsForTenant already serializes with a
    // per-(tenant,period) pg_advisory_xact_lock; this index is the belt-and-
    // suspenders that makes a second settlement structurally impossible even if
    // that lock is ever refactored away. Partial on reason='expiry' so ai_reply /
    // refund rows (which legitimately share a ref) are unaffected.
    uniqueIndex("ledger_expiry_ref")
      .on(t.tenantId, t.ref)
      .where(sql`reason = 'expiry'`),
    tenantIsolation(),
  ],
);

export const handoffs = pgTable(
  "handoffs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** child table still carries tenant_id (v1.1) */
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    reason: text("reason"),
    contactEmail: text("contact_email"),
    contactPhone: text("contact_phone"),
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [tenantIsolation()],
);

/**
 * SPEC §16.1 — the truth boundary. The most-asked questions (hours, address,
 * phone, payment methods, delivery zones and fees) never depend on RAG over
 * prose; `get_business_facts` returns these verbatim and `compute_delivery`
 * resolves zones in code.
 */
export const businessFacts = pgTable(
  "business_facts",
  {
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    /** working_hours | address | phone | payment_methods | delivery_zones | custom:* */
    key: text("key").notNull(),
    /** delivery_zones: [{zone:"City center", fee:5, days:"1-2"}] */
    value: jsonb("value").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.key] }),
    tenantIsolation(),
  ],
);

/**
 * SPEC §14.5 — webhook idempotency + audit. Platform-GLOBAL table: it holds
 * provider events (Stripe now; Telegram/Meta/WooCommerce/Shopify in phase 2)
 * whose tenant is resolved from the payload AFTER verification, so the row
 * itself carries NO tenant_id and NO RLS policy (§3 explicitly excepts
 * `webhook_events` from the tenant_id rule; it is on the isolation suite's
 * NON_TENANT_ALLOWLIST). chaty_app/chaty_ops get CRUD via the cluster's ALTER
 * DEFAULT PRIVILEGES, so request/dispatcher code writes it on the app pool
 * without a GUC.
 *
 * Insert-first idempotency: the (provider, event_id) primary key makes a
 * retried delivery a no-op INSERT (ON CONFLICT DO NOTHING). `processed_at`
 * stays NULL until the handler finishes; a crash between "seen" and "granted"
 * leaves it NULL, so the retry re-drives the (independently idempotent, via
 * ledger_purchase_ref) credit grant instead of dropping a paid event.
 */
export const webhookEvents = pgTable(
  "webhook_events",
  {
    /** stripe | telegram | meta | woocommerce | shopify */
    provider: text("provider").notNull(),
    /** the provider's own event id (e.g. Stripe evt_...) — unique per provider */
    eventId: text("event_id").notNull(),
    /** the verified event body, stored so the worker can re-process by id (§14.5) */
    payload: jsonb("payload").notNull(),
    /** NULL until the handler commits its side effects; set once processed */
    processedAt: timestamp("processed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.provider, t.eventId] })],
);

/**
 * SPEC §14.1 — the durable rate-limit counter store that replaces the
 * in-process InMemoryRateLimiter (apps/web/src/lib/chat/rate-limit.ts), so caps
 * hold across processes and survive any single web container restart.
 *
 * PLATFORM INFRA, NOT tenant-owned: buckets are opaque strings the limiter
 * chooses (`chat:ip:1.2.3.4`, `chat:tenant:<uuid>`, `mint:ip:…`, `lowcredits:…`)
 * and are written by the app pool with NO tenant GUC — so this table carries
 * NO tenant_id and NO RLS. It is on the isolation suite's NON_TENANT_ALLOWLIST.
 * chaty_app/chaty_ops get CRUD via the cluster's ALTER DEFAULT PRIVILEGES (same
 * path as webhook_events), so incrementRateCounter() runs on getAppDb() without
 * withTenant.
 *
 * UNLOGGED (applied in the hand-written migration 0005 — drizzle-kit 0.31 has
 * no UNLOGGED DDL and does not diff persistence mode, so the logged snapshot
 * never drifts back): counter state is disposable. On crash recovery Postgres
 * truncates the table, which merely resets in-flight rate windows — acceptable
 * and intended (§14.1 "adequate below ~10 req/s"). Never store anything durable
 * here.
 *
 * Fixed windows aligned to the epoch: `window_start = floor(now/windowSec)*
 * windowSec` and `expires_at = window_start + windowSec`. A bucket's primary
 * key rotates every window; the hourly prune (pruneRateCounters) deletes any
 * row whose window has fully elapsed (`expires_at < now()`), correctly across
 * heterogeneous window sizes (hourly and daily caps coexist). See
 * incrementRateCounter() in @chaty/db for the atomic upsert-increment.
 */
export const rateCounters = pgTable(
  "rate_counters",
  {
    /** opaque limiter key (e.g. `chat:ip:1.2.3.4`) */
    bucket: text("bucket").notNull(),
    /** epoch-aligned start of the fixed window (floor(now/windowSec)*windowSec) */
    windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
    /** window_start + windowSec — the prune boundary */
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    count: integer("count").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.bucket, t.windowStart] }),
    // Hourly prune: DELETE ... WHERE expires_at < now() is an index scan.
    index("rate_counters_expires_idx").on(t.expiresAt),
  ],
);

/**
 * SPEC §17.3 — single-source platform config, incl. the platform-wide kill
 * switch. Key/value store; the reserved key `platform_paused` (a jsonb boolean)
 * is the GLOBAL pause that halts every tenant's agent at once — distinct from
 * the per-tenant tenants.agent_paused. Seeded `platform_paused=false` in
 * migration 0005.
 *
 * PLATFORM-GLOBAL, NOT tenant-owned: no tenant_id, no RLS; on the isolation
 * NON_TENANT_ALLOWLIST. Read on the app pool by the chat handler (no GUC);
 * written by the platform console (authorized via platform_admins — the web
 * layer's concern). Helpers isPlatformPaused()/setPlatformPaused() in @chaty/db.
 */
export const platformFlags = pgTable("platform_flags", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/**
 * SPEC §15.4 — the owner-console identity: the allowlist of better-auth users
 * who may reach /platform (the one god-mode surface). Membership here IS the
 * platform authorization gate, checked before any tenant context via
 * isPlatformAdmin(userId).
 *
 * PLATFORM-GLOBAL, NOT tenant-owned: no tenant_id, no RLS; on the isolation
 * NON_TENANT_ALLOWLIST. FK to better-auth user(id) ON DELETE cascade so a
 * deleted user automatically loses platform access. Bootstrapping the first
 * admin is an ops/seed action (chaty_app can also write it via default
 * privileges — the console adds/removes admins).
 */
export const platformAdmins = pgTable("platform_admins", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/**
 * SPEC §14.5 — audited impersonation ("login as tenant"). One row per
 * impersonation session: which platform admin, which tenant, when it
 * started/ended, and why. A persistent banner shows while impersonating; this
 * table is the tamper record behind it.
 *
 * TENANT-OWNED ON PURPOSE (has tenant_id → full ENABLE+FORCE RLS +
 * tenant_isolation). Decision (documented for the isolation suite): rather than
 * carving a tenant_id-bearing table out of the "every tenant table is
 * RLS-isolated" invariant, admin_impersonations keeps that invariant universal.
 *  - WRITE path: the platform console always knows the target tenant at
 *    impersonation time, so it writes each row under
 *    withTenant(impersonatedTenantId) — the tenant GUC is naturally present and
 *    the WITH CHECK passes. No bypass needed for writes.
 *  - GLOBAL AUDIT read (all admins × all tenants — the console's audit view)
 *    goes through dangerouslyCrossTenantDb(): the sanctioned platform-audit
 *    cross-tenant read ("why read every tenant's rows?" → "it is the audit
 *    log"). Per-tenant reads use withTenant like everything else.
 * platform_admin_user_id is a plain text actor id with NO FK: an audit record
 * is an immutable historical fact and must survive deletion of the acting user.
 */
export const adminImpersonations = pgTable(
  "admin_impersonations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    /** better-auth user id of the impersonating platform admin (no FK — immutable audit) */
    platformAdminUserId: text("platform_admin_user_id").notNull(),
    reason: text("reason"),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** set when "hand back"/session ends; NULL while an impersonation is live */
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (t) => [
    index("admin_impersonations_tenant_idx").on(t.tenantId, t.startedAt),
    tenantIsolation(),
  ],
);

// ===========================================================================
// PHASE 2 — §11.3 orders · §11.4 inbox/tags · §14.4 notification routing.
// Everything below rides the v1 core unchanged: same tenant_id + FORCE RLS
// invariant, same withTenant write path. Every table here is tenant-owned.
// ===========================================================================

/**
 * SPEC §11.3 — orders. Written by the deterministic `create_order` agent tool
 * (two-phase preview→confirm, see order_confirm_tokens), by the admin orders
 * page, and by store webhooks (Woo/Shopify/CS-Cart) in phase 3. The server
 * ALWAYS recomputes `total` and every `unit_price` from product_variants —
 * `items`/`total` here are the recorded result, never trusted from model or
 * client (iron rule 5).
 *
 * FK softness is deliberate (SPEC §11.3 comments):
 *  - conversation_id ON DELETE SET NULL: an order survives the §14.6 retention
 *    purge of its conversation.
 *  - end_user_id ON DELETE SET NULL: GDPR erasure keeps the order for
 *    accounting; the §14.6 "scrub PII" action empties the customer_* columns
 *    (items holds only product identifiers by construction).
 */
export const orders = pgTable(
  "orders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id").references(() => conversations.id, {
      onDelete: "set null",
    }),
    endUserId: uuid("end_user_id").references(() => endUsers.id, {
      onDelete: "set null",
    }),
    /** new | confirmed | shipped | completed | cancelled */
    status: text("status").notNull().default("new"),
    /** [{variant_id, name, option_values, qty, unit_price}] — server-resolved, never model-supplied */
    items: jsonb("items").notNull(),
    /** POST-ADJUSTMENT grand total: resolved line totals minus applyPromotions adjustments, floor 0 — server-recomputed; never trust model/client arithmetic */
    total: numeric("total", { precision: 12, scale: 2 }).notNull(),
    /**
     * v1.3 §2: the applyPromotions output [{promotionId, name, type, amount,
     * lines}] persisted VERBATIM at create_order. NOT NULL '[]' — historical
     * orders keep the empty array. `total` above is the POST-adjustment grand
     * total: sum of resolved line totals (effectiveUnitPrice × qty, in cents)
     * minus all adjustment amounts, floor 0 — server-recomputed, never trusted.
     */
    adjustments: jsonb("adjustments").notNull().default(sql`'[]'::jsonb`),
    /** the validated, UPPERCASED coupon code actually applied; NULL when none */
    couponCode: text("coupon_code"),
    /** derived from the resolved variants' shared currency (mixed-currency lines rejected); no default */
    currency: text("currency").notNull(),
    customerName: text("customer_name"),
    phone: text("phone"),
    email: text("email"),
    address: text("address"),
    comment: text("comment"),
    /** agent | manual | woocommerce | shopify | cscart */
    source: text("source").notNull().default("agent"),
    externalId: text("external_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("orders_tenant_idx").on(t.tenantId, t.createdAt),
    index("orders_conversation_idx").on(t.conversationId),
    // The audit's dedup fix: store-order webhooks are at-least-once, so a
    // Shopify/Woo retry (or a webhook racing the nightly pull) upserts in place
    // on (tenant, source, external_id) instead of duplicating the order.
    // Partial — agent/manual orders carry no external_id.
    uniqueIndex("orders_external_idx")
      .on(t.tenantId, t.source, t.externalId)
      .where(sql`external_id is not null`),
    tenantIsolation(),
  ],
);

/**
 * SPEC §11.3 — order status/audit trail. One row per state change or notable
 * event; status changes record the acting tenant_member in `payload`.
 *
 * RLS decision (task-mandated write-path doc): tenant_id + FORCE RLS +
 * tenant_isolation, no carve-out. It is a CHILD table but still carries
 * tenant_id (the audit fix — reading it must never require a join to be safe).
 * WRITE PATHS, all naturally inside withTenant(tenantId) so the GUC is present
 * and WITH CHECK passes with zero bypass:
 *  - create_order agent tool → withTenant(tenantId) around the insert.
 *  - Telegram callback_query webhook → the dispatcher resolves the order's
 *    tenant via the ops/dispatcher role (§3), then re-enters withTenant(tenant)
 *    to run auth checks (a)+(b) and write the status change + this row.
 *  - Admin orders page status change → withTenant(tenant) via the authed session.
 */
export const orderEvents = pgTable(
  "order_events",
  {
    id: bigint("id", { mode: "number" })
      .generatedAlwaysAsIdentity()
      .primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    /** status_change | note | notified | webhook_upsert | … (writer-defined) */
    type: text("type").notNull(),
    /** e.g. {from, to, by_user_id, by_role} on a status change; {via, chat_id} on a notify */
    payload: jsonb("payload"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("order_events_order_idx").on(t.orderId, t.createdAt),
    tenantIsolation(),
  ],
);

/**
 * Audit M4 — the `create_order` single-use confirmation nonce. Makes the
 * two-phase preview→confirm flow structurally replay-proof (SPEC §11.3).
 *
 * INSERT-FIRST semantics (documented for the agent tool that owns it):
 *  - `preview_order` (inside withTenant(tenantId)) INSERTs one row with
 *    consumed_at NULL, returning `token_id`, then mints the client-facing
 *    confirmation_token = HMAC over {tenant, conversation, resolved lines,
 *    total, currency, expiry, token_id}. The token_id lives inside the MAC, so
 *    it cannot be swapped.
 *  - `create_order` (inside withTenant(tenantId)) verifies the HMAC + the
 *    §11.3 turn boundary, then atomically consumes:
 *        UPDATE order_confirm_tokens
 *           SET consumed_at = now()
 *         WHERE token_id = $1 AND consumed_at IS NULL AND expires_at > now()
 *      RETURNING payload_hash;
 *    Zero rows returned ⇒ replayed / expired / unknown ⇒ reject (no order).
 *    It then re-checks payload_hash against the freshly re-resolved order
 *    (defense in depth beyond the MAC) before inserting the order.
 * Because the consume is a single UPDATE gated on `consumed_at IS NULL`, a
 * looping model that replays the same token updates 0 rows the second time and
 * cannot create a duplicate order.
 *
 * RLS decision (task-mandated): tenant_id + FORCE RLS + tenant_isolation. Both
 * writers (preview/create) run inside withTenant(tenantId), so the GUC is
 * naturally present — no bypass path.
 */
export const orderConfirmTokens = pgTable(
  "order_confirm_tokens",
  {
    /** the nonce; minted here (default) at preview and bound into the HMAC */
    tokenId: uuid("token_id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    /** hash of the previewed resolved payload (lines+total+currency+expiry) — re-checked on consume */
    payloadHash: text("payload_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** NULL while unused; set to now() the instant the token is consumed */
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    // prune elapsed tokens (consumed or expired) cheaply
    index("order_confirm_tokens_expires_idx").on(t.expiresAt),
    tenantIsolation(),
  ],
);

/**
 * SPEC §11.4 — CRM-lite tags. Quick-tag buttons (lead/VIP/complaint/spam) plus
 * free-form custom tags, applied to conversations and/or end users via the two
 * join tables below.
 */
export const tags = pgTable(
  "tags",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** hex swatch for the admin UI; NULL = default chip color */
    color: text("color"),
    /** lead | vip | complaint | spam | custom */
    kind: text("kind").notNull().default("custom"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    // one tag name per tenant — the upsert key for the seeded quick-tags
    uniqueIndex("tags_tenant_name_idx").on(t.tenantId, t.name),
    tenantIsolation(),
  ],
);

/**
 * SPEC §11.4 — conversation↔tag join. tenant_id carried (child table) + FORCE
 * RLS. Composite PK (tenant_id, conversation_id, tag_id) is both the identity
 * and the "one tag per conversation" uniqueness.
 */
export const conversationTags = pgTable(
  "conversation_tags",
  {
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    tagId: uuid("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.conversationId, t.tagId] }),
    index("conversation_tags_tag_idx").on(t.tagId),
    tenantIsolation(),
  ],
);

/**
 * SPEC §11.4 — end-user↔tag join (the CRM profile side). Same shape/rules as
 * conversation_tags.
 */
export const endUserTags = pgTable(
  "end_user_tags",
  {
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    endUserId: uuid("end_user_id")
      .notNull()
      .references(() => endUsers.id, { onDelete: "cascade" }),
    tagId: uuid("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.endUserId, t.tagId] }),
    index("end_user_tags_tag_idx").on(t.tagId),
    tenantIsolation(),
  ],
);

/**
 * SPEC §14.4 — handoff & alert routing. One row per (event, channel) a tenant
 * wants notified. Fanned out by the §14.4 notifier when a handoff/new order
 * fires or credits run low.
 */
export const notificationRoutes = pgTable(
  "notification_routes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    /** handoff | new_order | low_credits */
    event: text("event").notNull(),
    /** telegram | email */
    channel: text("channel").notNull(),
    /** telegram: {chat_id, message_thread_id?}; email: {email} */
    target: jsonb("target").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    // one route per (event, channel) per tenant — the config upsert key
    uniqueIndex("notification_routes_tenant_event_channel_idx").on(
      t.tenantId,
      t.event,
      t.channel,
    ),
    tenantIsolation(),
  ],
);

/**
 * SPEC §11.3 — the member-linking deep link for Telegram button auth. The
 * admin panel mints a one-time nonce and shows t.me/YourPlatformBot?start=
 * <nonce> (Telegram caps the /start payload at 64 chars). On first `/start`
 * the webhook resolves the nonce, stamps tenant_members.telegram_user_id, and
 * consumes it (consumed_at) so a leaked or replayed link cannot rebind.
 *
 * The composite FK (tenant_id, tenant_member_user_id) → tenant_members
 * (tenant_id, user_id) guarantees a nonce always points at a real member of
 * its tenant; ON DELETE CASCADE drops dangling nonces when the membership goes.
 * tenant_id + FORCE RLS; the admin panel mints it inside withTenant(tenantId),
 * and the webhook resolves the nonce cross-tenant via the dispatcher role then
 * re-enters withTenant to consume it.
 */
export const telegramLinkNonces = pgTable(
  "telegram_link_nonces",
  {
    /** random ≤64-char nonce, supplied by the admin panel (no default) */
    nonce: text("nonce").primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    /** the member this link will bind a Telegram account to */
    tenantMemberUserId: text("tenant_member_user_id").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** NULL while unused; set to now() on first /start so replays cannot rebind */
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.tenantId, t.tenantMemberUserId],
      foreignColumns: [tenantMembers.tenantId, tenantMembers.userId],
      name: "telegram_link_nonces_member_fk",
    }).onDelete("cascade"),
    index("telegram_link_nonces_expires_idx").on(t.expiresAt),
    tenantIsolation(),
  ],
);

// ===========================================================================
// PHASE 3 — §11.1 customer channel integrations · §11.2 catalog sync · §14.6
// credential encryption. Everything rides the v1 core unchanged: channels
// normalize inbound into the SAME conversations/messages model and call the
// SAME agent (runAgent) as the widget; catalog sync upserts into
// products/product_variants through the SAME createProduct/updateProduct
// service. Both connection tables are tenant-owned (tenant_id + FORCE RLS).
// ===========================================================================

/**
 * SPEC §11.1 — per-tenant customer channel connections (Telegram bot, WhatsApp
 * number, Messenger page, Instagram account). CREDENTIAL-GATED: each tenant
 * supplies its OWN bot token / Meta OAuth token / phone_number_id — the
 * platform holds none.
 *
 * §14.6 SECURITY: `credentials` holds SECRETS (bot tokens, OAuth tokens). It is
 * ENCRYPTED at rest — the column stores the AES-256-GCM ciphertext blob emitted
 * by encryptCredential() (@chaty/core/crypto), NEVER plaintext. The jsonb type
 * matches the §11.1 DDL; the blob rides it as a single JSON string scalar.
 * $type<string> pins that at the type level so callers can't accidentally write
 * a plaintext object.
 *
 * RLS DECISION (task-mandated, for webhook-written tables): channel_connections
 * is TENANT-OWNED — full ENABLE + FORCE RLS + tenant_isolation, no carve-out.
 * The inbound webhook is UNAUTHENTICATED and only knows the connection id from
 * its URL (/webhooks/<platform>/<connection_id>), so it FIRST resolves the
 * owning tenant with a single cross-tenant read on the BYPASSRLS dispatcher
 * role (dangerouslyCrossTenantDb — exactly the pattern the §11.3 Telegram
 * platform webhook uses to resolve an order's/nonce's tenant), decrypts the
 * credentials, and then does EVERY durable write (end_user, conversation,
 * messages, credit ledger) inside withTenant(resolvedTenantId) so RLS + WITH
 * CHECK apply. The connection row itself is thus never written cross-tenant —
 * the admin panel creates/edits it under withTenant(tenantId), and the webhook
 * only READS it (id → tenant + creds) via the dispatcher role.
 *
 * external_ref carries the platform's stable public handle (Telegram bot
 * username, WhatsApp phone_number_id, Messenger/IG page_id). The partial unique
 * (tenant_id, platform, external_ref) WHERE external_ref IS NOT NULL stops a
 * tenant from wiring the same bot/number/page twice while still allowing a
 * half-configured connection (external_ref NULL) to exist during setup.
 */
export const channelConnections = pgTable(
  "channel_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    /** telegram | whatsapp | messenger | instagram */
    platform: text("platform").notNull(),
    /** ENCRYPTED (§14.6): AES-256-GCM ciphertext blob from encryptCredential — never plaintext */
    credentials: jsonb("credentials").$type<string>().notNull(),
    /** platform public handle: bot username | phone_number_id | page_id (NULL until known) */
    externalRef: text("external_ref"),
    /** active | pending_review | needs_reauth | disabled | failed */
    status: text("status").notNull().default("active"),
    /** null = non-expiring token (WhatsApp / derived Page tokens); set when Meta returns expires_in. Read by the token-refresh job. */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    /** asset display name, waba_id, linked ig business account id, subscribed_at, page name — per-platform, schemaless */
    metadata: jsonb("metadata").notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("channel_connections_tenant_idx").on(t.tenantId),
    // One bot/number/page per (tenant, platform). Partial — a mid-setup
    // connection with a NULL external_ref does not collide.
    uniqueIndex("channel_connections_ref_idx")
      .on(t.tenantId, t.platform, t.externalRef)
      .where(sql`external_ref is not null`),
    tenantIsolation(),
  ],
);

/**
 * SPEC §11.2 — per-tenant store catalog connections (WooCommerce, Shopify,
 * CS-Cart). CREDENTIAL-GATED: each tenant supplies its own consumer key/secret
 * / OAuth token / admin API key.
 *
 * §14.6 SECURITY: `credentials` is ENCRYPTED at rest (AES-256-GCM ciphertext
 * blob from encryptCredential), same posture as channel_connections.
 *
 * UNIQUE (tenant_id, platform) — the audit's one-store-per-platform constraint:
 * products carry (source) not a connection id, so a second same-platform store
 * would collide on products_external_idx and cross-sweep the first (§11.2).
 *
 * RLS DECISION: tenant-owned (ENABLE + FORCE RLS + tenant_isolation). Unlike the
 * channel webhook, catalog sync always KNOWS its tenant — the pg-boss job
 * payload carries { tenantId, connectionId } — so syncCatalog reads this row and
 * upserts every product entirely inside withTenant(tenantId). The only
 * cross-tenant touch is the nightly sweep's ids-only discovery of active
 * connections (dispatcher role, §3 rollup-style exception); the per-connection
 * sync itself never leaves the tenant's RLS context.
 *
 * `currency` is the store currency fetched once per sync and stamped on every
 * synced row (§11.2 — nothing silently becomes USD). NULL until the first sync
 * reads it.
 */
export const catalogConnections = pgTable(
  "catalog_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    /** woocommerce | shopify | cscart */
    platform: text("platform").notNull(),
    /** ENCRYPTED (§14.6): AES-256-GCM ciphertext blob from encryptCredential — never plaintext */
    credentials: jsonb("credentials").$type<string>().notNull(),
    /** store currency, fetched once per sync and stamped on every synced row (§11.2); NULL pre-sync */
    currency: text("currency"),
    /** stamp of the last clean full sync (mark-and-sweep) */
    lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
    /** active | disabled | failed (failed surfaces the §11.2 failed-sync banner) */
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    // §11.2 audit: one store per platform per tenant.
    uniqueIndex("catalog_connections_tenant_platform_idx").on(
      t.tenantId,
      t.platform,
    ),
    tenantIsolation(),
  ],
);

// ===========================================================================
// PHASE 4 — §11.5 subscription plans + entitlements. tenants gains the
// plan / subscription_* / allowance columns above; this table is the audit
// trail of plan CHANGES. Tenant-owned (tenant_id + ENABLE+FORCE RLS +
// tenant_isolation), same universal isolation invariant as the rest of the
// schema — no exceptions.
// ===========================================================================

/**
 * SPEC §11.5 — plan-change audit trail. One append-only row per plan
 * transition, written by setTenantPlan (the privileged plan-set) inside
 * withTenant(tenantId). Records the prior plan (NULL for the first assignment),
 * the new plan, WHO changed it (a platform-admin user id for a manual pilot
 * set, 'gateway:<provider>' when the merchant-of-record webhook drives it, or
 * 'system'), and an optional reason. Never updated or deleted except by tenant
 * cascade.
 */
export const planEvents = pgTable(
  "plan_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    /** prior plan — NULL for the first recorded assignment */
    fromPlan: text("from_plan"),
    /** new plan (one of PLAN_IDS) */
    toPlan: text("to_plan").notNull(),
    /** who changed it: platform-admin user id | 'gateway:<provider>' | 'system' */
    actor: text("actor").notNull(),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("plan_events_tenant_idx").on(t.tenantId, t.createdAt),
    tenantIsolation(),
  ],
);

/**
 * SPEC §14.7 — owner-analytics nightly rollup. One row per (tenant, day),
 * materializing what the dashboard previously computed on the fly (the audit's
 * missing-table finding). Built from `messages` + `credit_ledger` by the nightly
 * rollup job so the owner dashboard (margin per tenant, 14-day usage slope, model
 * cost mix) and the daily-cost anomaly alert read a cheap pre-aggregated table.
 *
 * TENANT-OWNED — tenant_id + ENABLE + FORCE RLS + tenant_isolation, the same
 * universal invariant as every other tenant table (per-tenant analytics belong
 * to the tenant). Two asymmetric paths:
 *  - WRITE: the nightly rollup is a SANCTIONED §3 cross-tenant writer — it runs
 *    on the BYPASSRLS chaty_ops role (rollups/reconciliation/platform-analytics
 *    are exactly the cross-tenant work §3 carves out for that role), upserting
 *    every tenant's row `ON CONFLICT (tenant_id, day) DO UPDATE`. It is NEVER a
 *    request handler and NEVER a per-tenant job.
 *  - READ: the owner dashboard reads inside withTenant(tenantId), so a tenant
 *    only ever sees its own daily rows through RLS.
 * cost_usd is numeric(12,6) — reconciled against per-tenant LiteLLM spend
 * (§5.6/§14.7); a wider precision than messages.cost_usd's per-row (10,6) so a
 * full day's summed spend can't overflow. Aggregate columns are NOT NULL
 * DEFAULT 0 (a zero-activity day is a real, explicit row, not NULLs).
 * The composite PRIMARY KEY (tenant_id, day) is also the (tenant_id, day) btree
 * index every §14.7 read path uses (`where tenant_id = $1 and day >= …`), and
 * the upsert conflict target.
 */
export const tenantDaily = pgTable(
  "tenant_daily",
  {
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    /** the UTC calendar day this row aggregates */
    day: date("day").notNull(),
    /** billable assistant replies that day (is_playground excluded, §14.2) */
    replies: integer("replies").notNull().default(0),
    /** summed prompt tokens (bigint headroom for a whole day) */
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
    /** summed completion tokens */
    outputTokens: bigint("output_tokens", { mode: "number" })
      .notNull()
      .default(0),
    /** reconciled true spend for the day (§5.6/§14.7); numeric string, not float */
    costUsd: numeric("cost_usd", { precision: 12, scale: 6 })
      .notNull()
      .default("0"),
    /** credits consumed that day (sum of -delta ai_reply ledger rows) */
    creditsUsed: integer("credits_used").notNull().default(0),
    /** credits bought that day (sum of +delta purchase ledger rows) */
    creditsPurchased: integer("credits_purchased").notNull().default(0),
  },
  (t) => [
    // PK (tenant_id, day) IS the (tenant_id, day) index §14.7's per-tenant
    // day-range reads and the rollup upsert's ON CONFLICT target both use.
    primaryKey({ columns: [t.tenantId, t.day] }),
    tenantIsolation(),
  ],
);

/**
 * SPEC §16.6 — the "I don't know is a flywheel" auto-FAQ-draft queue. The nightly
 * flywheel job clusters recurring knowledge-gap misses (found:false / handoff
 * turns) and upserts one pending draft per normalized question for one-click
 * owner approval into a `faq` document. The draft carries NO model-written answer
 * (the docs don't answer it by definition — §16.1); the owner writes it.
 */
export const faqDrafts = pgTable(
  "faq_drafts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    /** normalized clustering key: lower(trim(question)) — the upsert conflict key */
    question: text("question").notNull(),
    /** representative display phrasing */
    questionDisplay: text("question_display").notNull(),
    /** a few example phrasings, jsonb string[] */
    examples: jsonb("examples").notNull().default(sql`'[]'::jsonb`),
    askCount: integer("ask_count").notNull().default(0),
    lastConversationId: uuid("last_conversation_id").references(
      () => conversations.id,
      { onDelete: "set null" },
    ),
    lastAskedAt: timestamp("last_asked_at", { withTimezone: true }),
    /** pending | approved | dismissed */
    status: text("status").notNull().default("pending"),
    approvedDocumentId: uuid("approved_document_id").references(
      () => documents.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex("faq_drafts_tenant_question_idx").on(t.tenantId, t.question),
    index("faq_drafts_tenant_status_idx").on(t.tenantId, t.status),
    tenantIsolation(),
  ],
);

/**
 * Telegram group-inbox pool (SPEC §11.1 extension). The tenant's own bot is
 * added to one or more supergroups; each becomes a capacity slot for
 * conversation topics. A bot cannot enumerate its groups (Telegram has no such
 * API), so a row is created when the bot is added (my_chat_member) and its state
 * (is_forum / admin / manage-topics) is refreshed on demand ("Detect groups").
 * Order alerts land in a pinned "Orders" forum topic (orders_topic_id).
 */
export const telegramGroups = pgTable(
  "telegram_groups",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    /** Telegram supergroup chat id (negative), stored as text. */
    chatId: text("chat_id").notNull(),
    title: text("title"),
    /** forum (topics) enabled on the supergroup */
    isForum: boolean("is_forum").notNull().default(false),
    /** our bot is an administrator in the group */
    botIsAdmin: boolean("bot_is_admin").notNull().default(false),
    /** the bot admin has the Manage Topics right (createForumTopic needs it) */
    canManageTopics: boolean("can_manage_topics").notNull().default(false),
    /** selected into the conversation-topic capacity pool */
    inPool: boolean("in_pool").notNull().default(false),
    /** pool ordering for overflow (0 = primary; order alerts land here) */
    position: integer("position").notNull().default(0),
    /** conversation topics allocated so far (capacity accounting) */
    topicCount: integer("topic_count").notNull().default(0),
    /** per-group topic ceiling before overflow (Telegram caps ~5000) */
    topicCapacity: integer("topic_capacity").notNull().default(5000),
    /** the pinned "Orders" forum topic id (message_thread_id), once created */
    ordersTopicId: integer("orders_topic_id"),
    /** the "AI Agent Helpcenter" forum topic id — where the agent asks the team
     *  for missing info and reads their answer (ask-a-human escalation). */
    helpcenterTopicId: integer("helpcenter_topic_id"),
    /** last time is_forum / admin state was refreshed from Telegram */
    detectedAt: timestamp("detected_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("telegram_groups_tenant_chat_idx").on(t.tenantId, t.chatId),
    index("telegram_groups_tenant_pool_idx").on(t.tenantId, t.inPool, t.position),
    tenantIsolation(),
  ],
);

/**
 * Conversation → Telegram forum-topic mapping (SPEC §11.1 extension). Each
 * customer conversation the team works in Telegram gets ONE topic in one pool
 * group. The (group, topic) reverse index routes an operator's in-topic reply
 * back to the right conversation. Kept off the core `conversations` table so the
 * Telegram concern stays isolated.
 */
export const telegramConversationTopics = pgTable(
  "telegram_conversation_topics",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    groupId: uuid("group_id")
      .notNull()
      .references(() => telegramGroups.id, { onDelete: "cascade" }),
    /** the forum topic id (message_thread_id) for this conversation */
    topicId: integer("topic_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("telegram_conv_topics_tenant_conv_idx").on(t.tenantId, t.conversationId),
    uniqueIndex("telegram_conv_topics_group_topic_idx").on(t.tenantId, t.groupId, t.topicId),
    tenantIsolation(),
  ],
);

/**
 * Ask-a-human escalation (SPEC §11.1 group-inbox / §11.4). When the agent lacks
 * an answer it posts a question into the group's "AI Agent Helpcenter" topic and
 * records it here; a teammate REPLIES to that message, the reply is correlated
 * back via (group_chat_id, question_message_id), and the agent rephrases the
 * answer to the customer. A delayed worker sends one holding message if the team
 * hasn't answered in time.
 */
export const telegramHelpRequests = pgTable(
  "telegram_help_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    /** the question the agent posted to the Helpcenter topic */
    question: text("question").notNull(),
    /** the group + Helpcenter topic the question went to */
    groupChatId: text("group_chat_id").notNull(),
    topicId: integer("topic_id").notNull(),
    /** message_id of the agent's question in Helpcenter — the team replies to it */
    questionMessageId: integer("question_message_id").notNull(),
    /** pending | answered | cancelled */
    status: text("status").notNull().default("pending"),
    /** the team's answer, once given */
    answer: text("answer"),
    /** when the delayed "checking with my team" holding message was sent (once) */
    holdingSentAt: timestamp("holding_sent_at", { withTimezone: true }),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // reply correlation: (tenant, group, the question message) → this request
    uniqueIndex("tg_help_req_msg_idx").on(t.tenantId, t.groupChatId, t.questionMessageId),
    // find the pending request for a conversation
    index("tg_help_req_conv_idx").on(t.tenantId, t.conversationId, t.status),
    tenantIsolation(),
  ],
);
