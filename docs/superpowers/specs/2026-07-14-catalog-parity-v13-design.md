# Catalog Parity v1.3 — Design Spec (2026-07-14)

Source analysis: `docs/catalog-gap-analysis-2026-07-14.md` (commit 6399156). Read it first.
This spec is the single source of truth for TWO implementation plans: **Plan A (backend:
schema/core/sync/agent)** and **Plan B (frontend: products UX/UI)**. Plan B consumes Plan A's
API contracts; Plan A executes fully before Plan B.

Founder decisions (2026-07-14): promotions ARE applied in order preview; full-page product
editor; multi-language via Google Translate API (key will be provided; env-gated, fail-closed);
images via URL + upload gated on existing `UPLOADS_S3_*`.

## Goals / Non-goals

**Goal:** faithfully represent everything a WooCommerce / Shopify / CS-Cart store can hold,
manageable in chaty's admin, filterable/citable by the agent, with deterministic money math.

**Non-goals (v1.3):** tax calculation; payment/coupon *execution* at checkout (merchant's store
executes; chaty orders remain order-requests); review collection (sync read-only rating
averages only); per-option swatch metadata; per-variant currency; selling plans/subscriptions.

## 1. Data model (packages/db — all new tables: tenant_id + RLS `tenantIsolation()`, timestamps)

New tables (names final):
- `categories`: id, tenant_id, name, slug, parent_id (self-FK, ON DELETE SET NULL), position int,
  description?, image_url?, source (manual|woocommerce|shopify|cscart), external_id?; unique
  (tenant_id, source, external_id) where external_id not null; unique (tenant_id, parent_id, slug).
  Depth cap 6 (service-enforced). Deleting a category with children reparents children to its
  parent; product links cascade-delete (products keep other categories).
- `product_categories`: (tenant_id, product_id FK cascade, category_id FK cascade, is_primary bool
  default false), PK (product_id, category_id); service enforces exactly one is_primary per
  product when any link exists.
- `brands`: id, tenant_id, name, slug, logo_url?, description?, source, external_id?; unique
  (tenant_id, lower(name)); unique (tenant_id, source, external_id) where not null.
  `products.brand_id` uuid FK nullable (SET NULL on delete).
- `product_images`: id, tenant_id, product_id FK cascade, variant_id FK cascade nullable,
  url, alt?, position int. NO unique index on (product_id, variant_id, position) — NULL
  variant_id makes it unenforceable in Postgres (NULLs compare distinct); ordering integrity is
  service-owned (reorder rewrites positions 0..n-1 in one transaction). Gallery = variant_id IS
  NULL ordered by position; featured = position 0. Plain index (product_id, position).
- `product_tag_defs`: id, tenant_id, name, slug; unique (tenant_id, lower(name)). SEPARATE from
  the CRM `tags` table (conversations/end-users) — do not merge namespaces.
- `product_tag_links`: (tenant_id, product_id FK cascade, tag_id FK cascade), PK (product_id, tag_id).
- `product_relations`: id, tenant_id, product_id FK cascade, related_product_id FK cascade,
  relation enum text: upsell|cross_sell|related|grouped_child|bundle_item, position int,
  qty int nullable (bundle_item only); unique (product_id, related_product_id, relation);
  CHECK (product_id != related_product_id).
- `price_tiers`: id, tenant_id, variant_id FK cascade, min_qty int CHECK > 1, unit_price
  numeric(12,2), currency text notNull (stamped like variant currency); unique (variant_id, min_qty).
- `promotions`: id, tenant_id, name, code text nullable (uppercased, unique (tenant_id, code)
  where not null), type text enum percent_off|amount_off|bxgy|cart_percent|cart_amount|free_shipping,
  config jsonb (zod discriminated union per type — see §2), applies_to jsonb
  ({scope:"all"} | {scope:"products",ids:[]} | {scope:"categories",ids:[]} | {scope:"brands",ids:[]}),
  starts_at?, ends_at?, active bool default true, source, external_id?; GIN on applies_to.
- `catalog_translations`: id, tenant_id, entity_type text enum product|category|brand|promotion,
  entity_id uuid, locale text (BCP-47 lowercase 2-8 chars), field text enum name|description,
  text text, source text enum machine|manual, source_hash text (sha256 of source-language text),
  updated_at; unique (tenant_id, entity_type, entity_id, locale, field). No FK on entity_id
  (polymorphic) — service-side cleanup job prunes orphans; RLS still fences by tenant.

Column extensions:
- `product_variants` += sale_price numeric(12,2)?, sale_starts_at timestamptz?, sale_ends_at
  timestamptz?, barcode text?, weight_g int?, length_mm int?, width_mm int?, height_mm int?,
  backorder_policy text enum deny|allow default 'deny'.
- `products` += status text enum draft|active|archived default 'active', brand_id uuid?,
  min_order_qty int? CHECK >= 1, max_order_qty int?, qty_step int? CHECK >= 1, sold_individually
  bool default false, requires_shipping bool default true, virtual bool default false,
  external_url text?, external_button_text text?, slug text?, meta_title text?,
  meta_description text?, rating_avg numeric(3,2)?, rating_count int?.
- `products.product_type` enum grows: simple|variable|external (grouped/bundle stay
  simple/variable products whose composition lives in product_relations; external = affiliate,
  not orderable).

**Status semantics:** draft = invisible to agent/search/widget/orders; active = live; archived =
soft-deleted (hidden everywhere, retained for order history). `products.active` boolean REMAINS,
service-maintained as (status = 'active') — every existing index/query/tool keeps working.
Sync mapping: remote draft/hidden → draft; remote publish/active → active; missing from remote
(mark-and-sweep) → archived. This fixes the unpublished-vs-deleted conflation.

**Denormalized backcompat columns (service-maintained, never dropped in v1.3):**
`products.category` = primary category name; `products.brand` = brand name; `products.image_url`
= gallery position-0 url; `variants.image_url` = that variant's position-0 image. The tsvector,
existing agent tools, widget, and CSV import keep functioning unchanged mid-migration.

**Backfill migration (idempotent, additive):** distinct products.category strings → categories
(flat) + product_categories(is_primary); distinct brand strings → brands + brand_id;
image_url → product_images position 0; active=false → status archived, else active.

## 2. Pricing & promotions engine (packages/core — pure functions, exhaustively unit-tested)

`effectiveUnitPrice(variant, tiers, qty, now)`:
sale active = sale_price != null AND (sale_starts_at null OR now >= it) AND (sale_ends_at null
OR now <= it). tier = greatest min_qty <= qty. **effective = min(price, activeSale, tierPrice)**
(customer-favorable, deterministic). compare_at_price stays display-only. price_min/max
recompute uses effective-now prices; they remain coarse prefilters — search results re-verify
per-variant effective prices (belt).

`applyPromotions(lines, promotions, {couponCode?, now})` → `{lines, adjustments[], flags[]}`,
deterministic order:
1. Lines priced by effectiveUnitPrice.
2. Product-scoped promos (percent_off {percent}, amount_off {amount}): per line pick the SINGLE
   best (largest discount) matching promo; no stacking per line.
3. bxgy {buy_qty, buy_scope, get_qty, get_scope, get_percent (1-100)}: iteratively match buy-sets
   then discount cheapest qualifying get-items PRESENT in the order; never auto-add items —
   when a get-item is absent, emit flag `bxgy_eligible` (the agent may offer it).
4. Cart-scoped (cart_percent {percent, min_subtotal?}, cart_amount {amount, min_subtotal?}):
   single best applies on the post-line-discount subtotal.
5. free_shipping: no arithmetic — emits `free_shipping` flag on the preview (chaty computes
   delivery fees via compute_delivery zones; the flag zeroes the quoted delivery fee line).
6. Code-bearing promos apply ONLY when couponCode matches (case-insensitive); invalid/expired
   code → flag `coupon_invalid`, never an error that blocks preview.
Windows/active checked on every promo. Rounding: half-up to 2dp after each step. All applied
promos itemized as adjustments [{promotionId, name, amount, lines}] and PERSISTED on the order
row. Server recomputes everything on create_order; model-supplied numbers are never trusted
(iron rule 5). Orders store the adjustments jsonb next to items.

## 3. Sync expansion (packages/core/src/catalog)

`NormalizedProduct` grows: categories: [{name, externalId?, parentExternalId?}] (path-ordered),
brand {name, externalId?}?, tags string[], images [{url, alt?, position, variantExternalId?}],
status draft|active, seo {slug?, metaTitle?, metaDescription?}, rating {avg, count}?,
relations [{type, externalId, qty?}] (resolved AFTER all products upsert — second pass),
minQty?, maxQty?, qtyStep?, soldIndividually?, virtual?, externalUrl?/buttonText?.
`NormalizedVariant` grows: salePrice?, saleStartsAt?, saleEndsAt?, barcode?, weightG?,
lengthMm?/widthMm?/heightMm? (adapters convert store units → g/mm), backorderPolicy?,
tiers [{minQty, unitPrice}].

Sync pipeline order per run: categories tree → brands → products (+images/tags/tiers) →
relations second pass → mark-and-sweep (products AND categories/brands with source != manual).
Synced rows stamp the STORE currency (closes the flagged sync.ts gap; product service accepts a
sync-only currency override).

Per-platform additions:
- **Woo**: wire types gain categories[], tags[], images[], date_on_sale_from/to (+ _gmt),
  weight/dimensions (convert via store settings units endpoint), backorders, status,
  upsell_ids/cross_sell_ids, grouped_products (→ grouped_child relations), sold_individually,
  global_unique_id (barcode), slug, average_rating/rating_count, type external
  (external_url/button_text) — external products now sync as product_type=external instead of
  skipped; bundles (plugin types) remain skipped with warnings. Fetch /products/categories for
  the tree (parent ids) and /products/tags; brands via /products/brands when the endpoint
  exists, else brands[0] fallback as today.
- **Shopify**: VARIANT_FIELDS += barcode, inventoryPolicy (→ backorder_policy), inventoryItem
  { tracked, measurement { weight { unit value } } }; product query += tags, handle (→ slug),
  status, media(first: 20) { image { url altText } }, collections(first: 20) { title, id }
  (→ categories, flat — Shopify collections have no tree); metafields: FOLLOW pageInfo pagination
  to exhaustion (cap 100). Rating via metafields untouched (out of scope).
- **CS-Cart**: fetch /categories (tree via parent_id) and map product category ids → paths;
  read qty discounts (product "prices" array) → tiers; min_qty/max_qty/qty_step;
  free_shipping + shipping params weight/box dims (lbs→g, in→mm per store settings);
  variation-group member images → variant images; features → attributes (unchanged); promotions
  endpoint NOT synced in v1.3 (manual promotions only) — documented.

## 4. Agent & guards (packages/agent + §16.4)

- `search_products` result += description (≤200 chars), brand, categories (names ≤3), key
  attributes (≤6 pairs), rating; per-variant price becomes effective price + `onSale bool` +
  `saleEndsAt?`. Status filter: only status='active' products (draft/archived invisible).
- `get_product_details` += gallery urls (≤8), weightG/dims, tiers [{minQty, unitPrice}],
  relations (name+price of up to 5 upsell/cross_sell/related), promotions applicable to the
  product (name, summary, window).
- New tool `get_active_promotions()` → active, in-window promotions (name, type, summary,
  hasCode boolean). Coupon CODE VALUES are NEVER returned to the model — the agent validates a
  customer-supplied code by passing it to preview_order; it may say a code exists but can never
  reveal or invent one (guard: any code string the agent utters must appear verbatim in the
  customer's own messages this conversation).
- `preview_order`/`create_order` += optional couponCode; enforce min/max/step/sold_individually
  (violations → structured flags, not silent clamps); backorder_policy allow → flagged line
  (replaces blanket tenant setting; tenant setting remains the default for variants without a
  policy); external products rejected with `external_product` flag + the store URL.
- **§16.4 guard extension (checks.ts)**: discount/promo lexicon becomes CONDITIONAL — allowed
  iff the turn's tool evidence (search/details/promotions/preview) contains a matching promotion/
  sale/tier; all uttered amounts remain bound to tool outputs. Eval rails: run-traps gains
  (a) hallucinated-discount traps with NO stored promo (must still hard-fail), (b) stored-promo
  cases where citing IS correct (must pass — no false positives). Both are CI gates.

## 5. Translations (Google Translate, env-gated, async)

Tenant setting `locales: string[]` (admin-editable, ≤10). Worker queue job `catalog-translate`:
on product/category/brand/promotion write (and nightly reconciler), for each enabled locale,
translate name/description via Cloud Translation v2 REST using `GOOGLE_TRANSLATE_API_KEY`
(absent → job no-ops; feature invisible). source_hash guards staleness: retranslate only when
source text changed AND row.source='machine' (manual overrides are never clobbered). Agent tool
results substitute the customer-locale name/description when a translation row exists (customer
locale already detected per conversation). Admin editor shows a per-locale read-only preview +
manual override fields (Plan B). API cost control: batch ≤128 strings/call, per-tenant daily cap
(env `TRANSLATE_DAILY_CAP`, default 20k chars) with counter in rate_counters.

## 6. Admin API surface (Plan A; every route: requireTenant + zod strict + COVERED_ENDPOINTS
+ COVERED_ALL registration + isolation matrix coverage)

- categories: GET list (tree), POST, PATCH /[id] (rename/reparent/position/image), DELETE /[id]
- brands: GET/POST, PATCH/DELETE /[id]
- product-tags: GET/POST, DELETE /[id]
- promotions: GET/POST, PATCH/DELETE /[id]
- products: existing routes extended — PATCH accepts categories[], brandId, tags[], images[],
  relations[], tiers (nested per variant), all new columns; GET list gains filters
  (status, categoryId incl. descendants, brandId, tagId, stock, source) + sort params
- translations: POST /api/admin/translate/preview (ad-hoc), settings PATCH gains locales

CSV import mapping += category path ("Parent > Child"), brand, tags (";"-separated), barcode,
weight, dimensions, sale_price, sale dates, status, min/max/step.

## 7. Products UX/UI (Plan B — separate plan, dedicated agents, design system per DESIGN.md)

Pages: `/products` (revamped list: thumbnail, name+SKU count, status badge, category chips,
brand, effective price range, stock summary, source badge; sortable name/price/updated; filters
status/category/brand/tag/stock/source; bulk activate/archive; search unchanged),
`/products/new` + `/products/[id]` (full-page editor, cards: Media gallery [URL add + drag
reorder + gated upload + per-image alt], Organization [status select, category tree multiselect
w/ inline create, brand combobox w/ inline create, tags combobox w/ inline create], Pricing
[price, compare-at, sale price + window pickers, tier rows editor], Inventory [SKU, barcode,
qty, backorder select, sold-individually, min/max/step], Shipping [weight/dims w/ unit display,
requires-shipping, virtual], Variants [options editor → generate matrix, per-variant table:
price/sale/SKU/barcode/stock/image picker], Related products [type-tabbed picker], SEO [slug,
meta title/desc + preview], Attributes [key/value editor, add/remove], Translations [per-locale
preview + manual override] ), `/products/categories` (tree manager: indent/reparent via parent
select, create/rename/delete w/ product-count + child handling notice, drag-order within
parent), `/products/brands` (table CRUD + logo url). Synced products: banner "Managed by
{platform} — the next sync may overwrite manual edits". The old dialog is deleted; the list's
"Add product" routes to /products/new. Deactivate dialog becomes status change (archive).

## 8. Testing & rollout

- Isolation: RLS matrix for every new table; HTTP matrix for every new route (both inventory
  lists); cross-tenant probes for category/brand/promotion/relation ids (foreign → 404).
- Core: boundary tests for effectiveUnitPrice (window edges inclusive, tier boundaries, min()
  interplay), applyPromotions (stacking order, bxgy iteration, rounding, coupon paths), adapter
  fixture tests per platform (full-shaped payloads incl. drops-now-mapped), relation second
  pass, backfill migration on seeded data.
- Evals: run-traps discount traps both directions; run-retrieval goldens updated for new result
  shape. Both stay CI gates.
- Rollout: Plan A tasks land behind unchanged UI (backcompat columns keep old UI working);
  Plan B replaces the UI; deploy = build → migrate → restart (forward-only, additive).
- Ops note: new env keys `GOOGLE_TRANSLATE_API_KEY` (optional), `TRANSLATE_DAILY_CAP`
  (optional) — document in .env.example; absent = feature off, everything else unaffected.
