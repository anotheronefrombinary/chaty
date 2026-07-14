# Catalog Parity v1.3 — Design Spec (2026-07-14)

Revised 2026-07-14 after 34-finding adversarial review (workflow wf_d1f6d8dc-34c).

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
averages only); per-option swatch metadata; per-variant currency; selling plans/subscriptions;
automatic delivery-fee waiving (free_shipping promotions are surfaced as evidence, §2 step 5 —
`compute_delivery` integration is deferred past v1.3); remote draft-state mirroring (sync
fetches published/active products only, §1 status semantics).

## 1. Data model (packages/db — all new tables: tenant_id + RLS `tenantIsolation()`, timestamps)

New tables (names final):

- `categories`: id, tenant_id, name, slug, parent_id (self-FK, **ON DELETE RESTRICT** — the DB
  never performs tree surgery; every delete goes through core `deleteCategory`, below), position
  int, description?, image_url?, source (manual|woocommerce|shopify|cscart), external_id?; unique
  (tenant_id, source, external_id) where external_id not null. Slug uniqueness needs **TWO
  partial unique indexes** because parent_id is nullable and Postgres unique indexes treat NULLs
  as distinct (same trap called out for product_images below; matches the repo partial-index
  convention, cf. `products_external_idx`):
  `unique (tenant_id, parent_id, slug) WHERE parent_id IS NOT NULL` and
  `unique (tenant_id, slug) WHERE parent_id IS NULL`.
  Slugs are service-generated from name (lowercase url-safe slugify, non-latin fallback — reuse
  the tenants-provisioning slugify), never client-trusted; a collision within the same parent
  scope is resolved by deterministic suffixing (-2, -3, …), never an error — this rule applies
  to manual create/rename, sync upserts, the delete-reparent path, and the backfill alike.
- **Category tree integrity (depth + acyclicity):** depth cap 6 and no-cycles are
  service-enforced under per-tenant serialization. Every transaction that structurally mutates
  the tree — create-with-parent, PATCH reparent, `deleteCategory`'s child-reparent (admin
  routes) and the §3 sync category-tree upsert alike — takes
  `pg_advisory_xact_lock(hashtextextended('chaty:cattree:' || tenant_id, 0))` as its first
  statement inside `withTenant` (mirror the `claimProvisioning` pattern in
  `packages/db/src/index.ts`, including the READ COMMITTED assertion), then re-reads the target
  parent's ancestor chain post-lock and rejects with 422 if (a) the new parent is the category
  itself or one of its descendants (cycle), or (b) resulting subtree depth would exceed 6.
  Belt: every recursive category traversal (the descendant expansion in §4/§6, breadcrumbs,
  delete-reparent) must be cycle-proof regardless of data state — the recursive CTE carries a
  depth column with `WHERE depth < 6` in the recursive term (or a path-array
  `NOT id = ANY(path)` guard), so even corrupted data yields a truncated result, never a
  runaway query.
- **Category/brand delete semantics:** `deleteCategory`/`deleteBrand` (core) are the ONLY
  sanctioned delete paths, used exclusively by the admin DELETE routes — **sync never deletes
  categories or brands** (see §3 no-sweep rule). `deleteCategory` runs in one `withTenant`
  transaction under the tree advisory lock: (1) reparent direct children to the deleted node's
  parent (`parent_id := deleted.parent_id`, NULL when deleting a root; depth only decreases so
  the cap holds), resolving sibling-slug collisions with the -2/-3 suffix rule BEFORE the
  update; (2) delete the row — product links cascade-delete (products keep other categories);
  (3) for every affected product whose is_primary link was removed but which retains other
  links, promote a deterministic survivor (lowest category position, tie-break category name)
  to is_primary; (4) recompute `products.category` for all affected products (new primary's
  name, or NULL when no links remain) so the tsvector follows; (5) strip the deleted id from
  `promotions.applies_to` ids arrays — a promo whose ids array becomes empty is set
  `active=false` (never left silently matching nothing) and surfaced in the admin promotions
  list. `deleteBrand` mirrors (2)/(4)/(5): brand_id SET NULL cascades, `products.brand` denorm
  cleared, brand ids stripped from applies_to. Renames refresh the corresponding denorm columns
  in the same transaction.
- `product_categories`: (tenant_id, product_id FK cascade, category_id FK cascade, is_primary
  bool default false), PK (product_id, category_id). **Partial unique index
  `product_categories_one_primary` ON (product_id) WHERE is_primary** makes "at most one
  primary per product" structural (same belt class as `ledger_expiry_ref`). The service still
  owns "exactly one when any link exists": writes clear the old primary and set the new one as
  two statements inside one `withTenant` transaction (the index forbids set-before-clear
  ordering); a concurrent-writer unique violation (23505) is retried once, not surfaced. When
  the primary link disappears (category delete cascade, PATCH dropping it), the service
  promotes a survivor per the deterministic rule above and refreshes the `products.category`
  denorm in the same transaction.
- `brands`: id, tenant_id, name, slug, logo_url?, description?, source, external_id?; unique
  (tenant_id, lower(name)); unique (tenant_id, source, external_id) where not null.
  `products.brand_id` uuid FK nullable (SET NULL on delete; denorm cleanup via `deleteBrand`).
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
  qty int nullable (bundle_item only), **source text (manual|woocommerce|shopify|cscart,
  default 'manual')**, **sync_run_id uuid?** (stamped by the §3 relations second pass; NULL on
  manual rows — enables per-run mark-and-sweep of synced relations without ever touching manual
  curation); unique (product_id, related_product_id, relation);
  CHECK (product_id != related_product_id).
- `price_tiers`: id, tenant_id, variant_id FK cascade, **min_qty int CHECK (min_qty >= 1)**
  (qty-1 tiers are legal — CS-Cart emits them; effective price at qty 1 includes them),
  unit_price numeric(12,2), currency text notNull — **INVARIANT: must equal the owning
  variant's currency**; the service stamps it from the variant on every tier write (sync +
  admin PATCH) and never accepts a client/model-supplied currency (tier input shape is
  {minQty, unitPrice} everywhere); unique (variant_id, min_qty).
- `promotions`: id, tenant_id, name, code text nullable (uppercased, unique (tenant_id, code)
  where not null), type text enum percent_off|amount_off|bxgy|cart_percent|cart_amount|free_shipping,
  config jsonb (zod discriminated union per type — see §2; **every config carrying a monetary
  field carries a REQUIRED `currency`**, uppercase ISO-4217, zod-enforced), applies_to jsonb
  ({scope:"all"} | {scope:"products",ids:[]} | {scope:"categories",ids:[]} | {scope:"brands",ids:[]}),
  starts_at?, ends_at?, active bool default true, source, external_id?; GIN on applies_to.
- `catalog_translations`: id, tenant_id, entity_type text enum product|category|brand|promotion,
  entity_id uuid, locale text (BCP-47 lowercase 2-8 chars), field text enum name|description,
  text text, source text enum machine|manual, source_hash text (sha256 of source-language text),
  updated_at, **text_tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', text)) STORED**
  with a GIN index WHERE field = 'name' (query-side search parity, §5); unique (tenant_id,
  entity_type, entity_id, locale, field). No FK on entity_id (polymorphic) — service-side
  cleanup job prunes orphans; RLS still fences by tenant.

Column extensions:
- `product_variants` += sale_price numeric(12,2)?, sale_starts_at timestamptz?, sale_ends_at
  timestamptz?, barcode text?, weight_g int?, length_mm int?, width_mm int?, height_mm int?,
  **backorder_policy text enum deny|allow, NULLABLE, no default — NULL = inherit the tenant
  `allow_backorders` setting**. The additive migration adds the column as NULL for all existing
  variants so live tenants' order behavior is unchanged (a NOT NULL 'deny' default would
  silently flip tenants running allow_backorders=true). Resolution rule lives in §4.
- `products` += status text enum draft|active|archived default 'active', brand_id uuid?,
  min_order_qty int? CHECK >= 1, max_order_qty int?, qty_step int? CHECK >= 1, sold_individually
  bool default false, requires_shipping bool default true, virtual bool default false,
  external_url text?, external_button_text text?, slug text?, meta_title text?,
  meta_description text?, rating_avg numeric(3,2)?, rating_count int?.
- `orders` += **adjustments jsonb NOT NULL DEFAULT '[]'** — the applyPromotions output
  [{promotionId, name, amount, lines}] persisted verbatim at create_order (empty array when no
  promotions applied; historical orders keep []) — and **coupon_code text?** — the validated,
  uppercased coupon code that was actually applied (NULL when none). Additive; no backfill.
- `conversations` += **detected_locale text?** (BCP-47 lowercase 2-8 chars, zod-validated) —
  see §5 for the stamping mechanism.
- `products.product_type` enum grows: simple|variable|external. Grouped/bundle parents stay
  simple/variable products whose composition lives in product_relations (grouped_child /
  bundle_item); a product with grouped_child relations is a "grouped parent" and is never
  directly orderable (§4). external = affiliate, not orderable.

**Status semantics:** draft = invisible to agent/search/widget/orders; active = live; archived =
soft-deleted (hidden everywhere, retained for order history). **draft is a MANUAL-ONLY state**:
v1.3 sync fetches PUBLISHED/ACTIVE remote products only, exactly as today (Woo status=publish,
Shopify status:active, CS-Cart status A — the adapters' fetch filters do not change). Sync
mapping: remote published/active → active; missing from remote (mark-and-sweep) → archived.
Honest limitation, documented: v1.3 cannot distinguish remote-unpublished from remote-deleted —
both surface as archived; when the product reappears remotely, the (tenant, source, external_id)
upsert key transitions the SAME row back to active (no duplicate row). Remote-draft mirroring is
an explicit non-goal this release.

**`products.active` dual-write owner:** `products.active` boolean REMAINS as a derived column,
maintained as (status = 'active'). **The products service is the ONLY writer of both columns,
always in one UPDATE — this is a documented invariant with a dedicated service-layer test, and
sync goes through the service.** Plan A converts every existing direct-`active` writer in the
same task that adds `status`: (a) `updateProduct` (packages/core/src/products/service.ts) maps
`patch.active` (kept in the zod schema for backcompat) to status 'active'/'archived' and writes
both; (b) `deactivateProduct` becomes the archive path — sets {status:'archived', active:false}
(pointer-chunk drop and tool-desc refresh unchanged); (c) the sync sweep keeps routing through
the service; its candidate filter changes from `active = true` to `status != 'archived'` and
the wipeout guard's `priorActive` baseline counts `status != 'archived'` to match; (d) read
paths (agent tools' `active: true` filter, listProducts, indexes) keep working unchanged.

**Denormalized backcompat columns (service-maintained, never dropped in v1.3):**
`products.category` = primary category name; `products.brand` = brand name; `products.image_url`
= gallery position-0 url; `variants.image_url` = that variant's position-0 image. The tsvector,
existing agent tools, widget, and CSV import keep functioning unchanged mid-migration.
**Maintenance events** (each in the same transaction as the triggering write): product
create/PATCH touching categories[]/brandId/images; category rename/delete (rules above); brand
rename → rewrite `products.brand` for all products with that brand_id; brand delete → NULL;
image create/reorder/delete → refresh `products.image_url`/`variants.image_url` from position 0.
Sync upserts use the same service paths. The nightly reconciler re-verifies denorm columns as a
belt.

**Backfill migration (idempotent, additive):** distinct products.category strings → categories
(flat) + product_categories(is_primary); distinct brand strings → brands + brand_id;
image_url → product_images position 0; active=false → status archived, else active.
**Idempotency mechanics:** the root-category upsert keys on the parent-NULL partial index
(`INSERT … ON CONFLICT (tenant_id, slug) WHERE parent_id IS NULL DO NOTHING`) so re-runs never
duplicate roots. **Slug collision policy:** slugify each distinct category string; when two
distinct strings collide on (tenant_id, NULL parent, slug) — e.g. 'Shoes' vs 'shoes ' — keep
the first and suffix subsequent ones (-2, -3, …) deterministically (ordered by source string)
so the migration can never violate its own unique index; both source strings still map their
products to their respective rows. The migration must remain re-runnable end-to-end (§8 test).

## 2. Pricing & promotions engine (packages/core — pure functions, exhaustively unit-tested)

**All engine arithmetic is integer cents** via the orders money helpers
(`moneyToCents`/`centsToMoney`/`lineTotalCents`/`sumCents`, packages/core/src/orders/money.ts) —
no floats ever, fail-closed on parse errors, per iron rule 5. Money strings appear only at the
boundaries (DB, tool results).

`effectiveUnitPrice(variant, tiers, qty, now)`:
sale active = sale_price != null AND (sale_starts_at null OR now >= it) AND (sale_ends_at null
OR now <= it). tier = greatest min_qty <= qty (min_qty >= 1, so a qty-1 tier participates at
every qty). **effective = min(price, activeSale, tierPrice)** (customer-favorable,
deterministic, computed in cents). compare_at_price stays display-only. Currency belt: tiers
whose currency != variant.currency are excluded from selection (and logged) — min() must never
compare amounts across currencies.

**price_min/max are LOWEST-POSSIBLE / HIGHEST-POSSIBLE bounds, never effective-now snapshots**
(recomputed on writes only, so an effective-now snapshot goes stale the moment a sale window
opens without a write — and a too-narrow bound makes the SQL prefilter FALSE-NEGATIVE, which
the re-verify belt can never recover because excluded rows are never fetched):
`price_min` = min over active variants of (base price, sale_price **ignoring the window
entirely** — future and expired sales included, lowest tier unit_price);
`price_max` = max over active variants of base price (sales/tiers never raise it).
With these bounds, the passage of time can only make the stored range too WIDE (over-inclusion),
never too narrow — a product whose sale activates after the last write is always inside the
prefilter. The belt then covers the entire residual error surface: **the exact effective price
is computed per result row at query time** via `effectiveUnitPrice(now, qty)`; rows/variants
whose effective price violates the requested filter are dropped, and only effective prices are
displayed (admin/list UIs also render effective-now prices at read time, never these bounds).
Recompute stays write-triggered — product/variant writes AND tier and sale-field writes must
all trigger it; no clock-boundary job is required for correctness. Optional hygiene, not
correctness: the nightly reconciler MAY re-run recompute for products whose sale_ends_at passed
since the last write, purely to shrink over-inclusion.

**applies_to scope matching** (used identically by product-scoped promos, bxgy
buy_scope/get_scope, and §4 "promotions applicable to the product"): scope:'products' — the
line's product_id ∈ ids; scope:'brands' — products.brand_id ∈ ids; scope:'categories' — the
product is linked via product_categories (ANY link, is_primary NOT required) to any listed
category OR any descendant of a listed category (same descendant expansion helper as the §4/§6
category filter; depth ≤ 6, expansion computed once per applyPromotions call); scope:'all' —
every non-external product. Deterministic: same inputs ⇒ same matches.

**Promo currency rule:** configs carrying money gain a REQUIRED `currency`:
amount_off {amount, currency}, cart_amount {amount, currency, min_subtotal?}, and cart_percent
when min_subtotal is set {percent, min_subtotal, currency}. percent_off, bare cart_percent,
bxgy (percent-based), and free_shipping are currency-agnostic. applyPromotions compares each
money-bearing promo's currency to the order's (single — mixed-currency lines are already
rejected) line currency: mismatch ⇒ the promo is skipped for that order with flag
`promo_currency_mismatch` (never cross-currency arithmetic, never a blocking error).

`applyPromotions(lines, promotions, {couponCode?, now})` → `{lines, adjustments[], flags[]}`,
deterministic order:
1. Lines priced by effectiveUnitPrice.
2. Product-scoped promos (percent_off {percent}, amount_off {amount, currency}): per line pick
   the SINGLE best (largest discount in cents) matching promo; no stacking per line.
3. bxgy {buy_qty, buy_scope, get_qty, get_scope, get_percent (1-100)}: iteratively match
   buy-sets then discount qualifying get-items PRESENT in the order; never auto-add items —
   when a get-item is absent, emit flag `bxgy_eligible` (the agent may offer it). Full
   mechanics under the determinism contract below.
4. Cart-scoped (cart_percent {percent, min_subtotal?}, cart_amount {amount, currency,
   min_subtotal?}): single best applies on the post-line-discount subtotal.
5. free_shipping: **no delivery-fee arithmetic anywhere** — previews/orders carry no delivery
   fee line (compute_delivery remains the sole fee source, and its integration with promotions
   is DEFERRED past v1.3, documented in Non-goals). When an active in-window free_shipping
   promotion's applies_to matches any line, the engine emits (i) flag `free_shipping`,
   (ii) an adjustment {promotionId, name, type:'free_shipping', amount:"0.00"} (persisted with
   the others, contributes nothing to the total), and (iii) a chaty-generated human-readable
   evidence segment in the tool result: `free shipping: <promo name>`. That segment is always
   English-templated, so the §16.4 'free' evidence regex (`/free (?:shipping|delivery|return)/i`,
   checks.ts) matches regardless of the promo's own name or language — the machine token
   `free_shipping` alone would NOT match it. v1.3 limitation: compute_delivery keeps quoting
   zone fees unaware of the promotion; the agent presents the promotion as stored information
   and never invents a zeroed fee number.
6. Code-bearing promos apply ONLY when couponCode matches (case-insensitive); invalid/expired
   code → flag `coupon_invalid`, never an error that blocks preview.

Windows/active checked on every promo. **Determinism contract:** (a) Canonical promo order:
the loader fetches candidate promotions with ORDER BY id ASC, and applyPromotions re-sorts its
input by id ASC — output is a pure function of the input sets. (b) Tie-breaks for "single best"
(steps 2 and 4): largest discount in cents wins; on equal cents, the promo with the
lexicographically smallest id wins. (c) bxgy: promos are processed in canonical order (id ASC).
Lines expand into units priced at their post-step-2 unit price. **Unit roles are DISJOINT**: a
unit consumed as a buy-item or get-item (by any bxgy promo, including earlier iterations of the
same promo) leaves the pool. Per iteration: fill the buy-set from the highest-priced qualifying
units in the pool, then discount the cheapest qualifying units remaining in the pool as
get-items; if fewer than get_qty qualifying units remain, discount those present and emit
`bxgy_eligible` for the shortfall. **Normative example:** buy_qty=2, get_qty=1 with exactly 2
qualifying units in the cart → both units form the buy-set, NO discount applies,
`bxgy_eligible` is emitted. All price comparisons and cheapest/best selections use post-step-2
unit prices; ties at equal price break by line position in the server-resolved line order, then
unit index. (d) Rounding: every adjustment amount is an integer number of cents, rounded
half-up at the point it is computed. Percent values are stored with ≤2dp and converted to
integer basis points (bp = percent × 100); a percent discount on `cents` is
`floor((cents × bp + 5000) / 10000)`. No decimal/float arithmetic exists anywhere in the
engine.

All applied promos itemized as adjustments [{promotionId, name, amount, lines}] and persisted
in `orders.adjustments` (§1 column extensions). **`orders.total` is the POST-adjustment grand
total**: sum of resolved line totals (effectiveUnitPrice × qty, in cents) minus all adjustment
amounts, floor 0, rendered via centsToMoney; delivery fees stay out of `total` as today. The
schema comment on `orders.total` ("server-recomputed from the resolved variants") is updated to
state post-adjustment semantics. Every surface that displays an order amount — preview summary,
confirm page, and the merchant Telegram/notify payload — shows this same post-adjustment total
plus the itemized adjustments (never the undiscounted line sum alone). Server recomputes
everything on create_order; model-supplied numbers are never trusted (iron rule 5).

## 3. Sync expansion (packages/core/src/catalog)

`NormalizedProduct` grows: categories: [{name, externalId?, parentExternalId?}] (path-ordered),
brand {name, externalId?}?, tags string[], images [{url, alt?, position, variantExternalId?}],
seo {slug?, metaTitle?, metaDescription?}, rating {avg, count}?,
relations [{type, externalId, qty?}] (resolved AFTER all products upsert — second pass),
minQty?, maxQty?, qtyStep?, soldIndividually?, virtual?, externalUrl?/buttonText?.
(No status field: adapters fetch published/active products only — §1 status semantics.)
`NormalizedVariant` grows: salePrice?, saleStartsAt?, saleEndsAt?, barcode?, weightG?,
lengthMm?/widthMm?/heightMm? (adapters convert store units → g/mm), backorderPolicy? (set only
when the platform reports one — Shopify inventoryPolicy, Woo backorders; otherwise left
undefined and persisted NULL = inherit tenant setting, never defaulted to 'deny' at sync time),
tiers [{minQty, unitPrice}].

**Base-price remap (required for sale windows to have any effect):** when an adapter emits
`salePrice`, `price` MUST carry the REGULAR price and the sale lives ONLY in
salePrice(+window) — **never the sale price into the base price** (otherwise an expired window
can never restore the regular price, and min(price, sale) double-discounts). Woo:
regular_price → price, sale_price → salePrice, date_on_sale_from/to(_gmt) →
saleStartsAt/EndsAt; the adapter NO LONGER synthesizes compareAtPrice from regular-vs-sale
(emit compareAtPrice=null unless the store has a distinct MSRP field) — display markdown
derives at read time from effective < price (the §4 `onSale` flag). This supersedes SPEC
§11.2's "regular_price/sale_price → compare_at_price/price" rule for window-capable platforms;
update `mapWooPrice` accordingly. Shopify/CS-Cart expose no sale windows: they keep today's
mapping with salePrice unset (their store flips `price` itself at sale end).

Sync pipeline order per run: categories tree → brands → products (+images/tags/tiers) →
relations second pass → **mark-and-sweep (PRODUCTS ONLY — see below)**.
Synced rows stamp the STORE currency (closes the flagged sync.ts gap; product service accepts a
sync-only currency override).

**Category-tree upsert rules:** runs under the §1 tree advisory lock; upsert parents before
children (topological order on parentExternalId); missing/unresolvable parentExternalId →
attach at root + warning; cycle detection via visited-set while walking parent chains — on a
cycle, break the edge (treat that node as root) + warning; nodes deeper than 6 are CLAMPED by
reparenting to their depth-6 ancestor + warning; sibling slug collisions resolve via the §1
suffix rule. All of these are per-run warnings, NEVER upsertErrors — a category anomaly must
never flip the connection to failed or block the product phase. A product referencing a
category that failed to upsert keeps its other links; if the failed one was primary, promote
the next path-ordered category + warning.

**Categories and brands are NEVER swept — upsert-only from sync; deletion is manual (admin UI)
only.** Rationale, documented as a contract: a sweep-delete would cascade product_categories
links off products the merchant curated MANUALLY, silently break the one-primary invariant via
raw FK cascade (no service code runs), strand the denormalized `products.category`/`brand`
text that feeds the tsvector, and leave `promotions.applies_to` ids dangling — and neither
table has (nor, in v1.3, gains) archive machinery. A category/brand deleted remotely simply
stops receiving updates and lingers, possibly empty; that is harmless grounding noise, visible
in the §7 tree manager (product counts) and deletable there through `deleteCategory`/
`deleteBrand`, which do run all the invariant maintenance (§1).

**Relations second-pass semantics:** after all products upsert, the pass resolves each fetched
product's relations [{type, externalId, qty?}] to local ids. Every resolved row is upserted
with source = the connection platform and sync_run_id = this run's id. An externalId that
resolves to no local product (target skipped — e.g. Woo bundle plugin types — unpublished, or
deleted) is **dropped with a per-item warning row** (`relation target not found: {externalId}`)
and re-attempted naturally on the next full sync; unresolved relations are NEVER counted as
upsertErrors and never fail the connection or suppress the sweep. **Removal is mark-and-sweep
by (source, sync run) tagging:** after the pass, platform-sourced relation rows for this
connection whose sync_run_id != the current run id are deleted — manual rows (source='manual',
sync_run_id NULL) are never touched. Self-references and duplicates dedupe silently (the
unique index is the belt).

**Grouped / external products (price rules — a 0.00 price fallback is FORBIDDEN):**
- External products WITH a store price sync as product_type=external (not orderable, §4).
  **Price-less external products are SKIPPED with a warning row, exactly as today** — never
  synced with an invented price.
- Grouped parents (Woo type=grouped) carry no own price. They are HELD OUT of the first-pass
  upsert and upserted at relation-resolution time with a single default variant whose price =
  the MIN of the resolved grouped_child members' effective prices (display-only derivation,
  recomputed each run at the second pass). Grouped parents are never orderable (§4 rejects
  them), so the derived price is grounding data only. A grouped parent with ZERO resolved
  members on its first appearance is skipped with a warning row and re-attempted next sync; an
  already-synced parent whose members all become unresolvable keeps its last derived price +
  warning. Neither case is an upsertError.

Per-platform additions:
- **Woo**: wire types gain categories[], tags[], images[], date_on_sale_from/to (+ _gmt),
  weight/dimensions (convert via store settings units endpoint), backorders, upsell_ids/
  cross_sell_ids, grouped_products (→ grouped_child relations), sold_individually,
  global_unique_id (barcode), slug, average_rating/rating_count, type external
  (external_url/button_text) — priced external products now sync as product_type=external;
  bundles (plugin types) remain skipped with warnings. Price mapping per the base-price remap
  above. Fetch /products/categories for the tree (parent ids) and /products/tags; brands via
  /products/brands when the endpoint exists, else brands[0] fallback as today. Product list
  fetch stays status=publish (§1 status semantics).
- **Shopify** (**GraphQL cost budget — normative**: every query's worst-case requested cost
  MUST stay ≤900 of Shopify's 1000-point single-query cap; cost = 2 + first × node-cost per
  connection, 1 per object, 0 per scalar. The arithmetic is documented in a comment beside the
  page-size constants and a unit test recomputes the worst case from `SHOPIFY_*_PAGE` and
  fails if >900 — note the current 20/25/10 nesting already computes over the cap, a latent
  bug this change also fixes):
  - Main product page loop gains ONLY cost-free scalars: tags, handle (→ slug); VARIANT_FIELDS
    += barcode, inventoryPolicy (→ backorder_policy). Page sizes drop to fit the budget
    (products 20→10, variants 25→10; >10-variant products already complete via the existing
    `listRemainingVariants` continuation — unchanged).
  - **media, collections, metafields, and variant inventoryItem move to per-product SECONDARY
    paginated queries, batched separately from the main product page loop** (limited
    concurrency, merged into the fetched product by id): `product(id:) { media(first:20,
    after:) { nodes { ... on MediaImage { image { url altText } } } pageInfo { hasNextPage
    endCursor } } collections(first:20, after:) { nodes { id title } pageInfo { … } }
    metafields(first:20, after:) { … } variants(first:10, after:) { nodes { id inventoryItem
    { tracked, measurement { weight { unit value } } } } pageInfo { … } } }` — each connection
    followed via endCursor **to exhaustion** (metafields and collections cap 100 with a
    per-product warning when capped, plus a MAX_PAGES backstop). Media is a GraphQL interface:
    image MUST be selected via an inline `... on MediaImage` fragment (non-image media
    skipped); the bare `media { image }` form does not validate. Note today's inline
    metafields pageInfo selects hasNextPage but no endCursor — the continuation is
    unimplementable until endCursor is added.
  - collections → categories, flat (Shopify collections have no tree); status filter stays
    `status:active` (§1). Rating via metafields untouched (out of scope).
- **CS-Cart**: the /products LIST rows do not carry qty-discount tiers, full category ids, or
  shipping params — those require **per-product detail GETs (/products/{id})**, which v1.3
  performs for every listed product. **Documented request-count budget:** one detail request
  per product plus the list pages (≈ N + N/100 requests per run; a 10k-product store ≈ 10k
  detail GETs), executed at limited concurrency (4) through the existing retry/backoff client;
  acceptable at nightly + manual-trigger cadence, and the budget is stated in the adapter
  header comment plus asserted by a fixture test (request count = list pages + N). From the
  detail payload: qty discounts ("prices" array) → tiers, keeping only entries with
  usergroup_id 0/absent and an absolute price — entries with percentage_discount are skipped
  with a warning (no guessing); lower_limit=1 rows are legal tiers (CHECK min_qty >= 1);
  min_qty/max_qty/qty_step; free_shipping flag; shipping params weight/box dims (parse the
  PHP-serialized shipping_params string defensively — no deserializer eval; lbs→g, in→mm per
  store settings); category ids → paths via /categories (tree via parent_id);
  variation-group member images → variant images; features → attributes (unchanged); promotions
  endpoint NOT synced in v1.3 (manual promotions only) — documented.

## 4. Agent & guards (packages/agent + §16.4)

- `search_products` result += description (≤200 chars), brand, categories (names ≤3), key
  attributes (≤6 pairs), rating; per-variant price becomes **effective price computed per
  result row at query time** + `onSale bool` + `saleEndsAt?`; += `localizedName`/
  `localizedDescription` when a translation row matches the conversation locale (§5 —
  substitution is additive: `name` stays the source-language name so follow-up tool calls
  keep resolving). Status filter: only status='active' products (draft/archived invisible).
- **Category FILTER becomes tree- and multi-assign-aware** (the gap analysis Tier-1 "agent
  filter"): the free-text `category` input resolves per-tenant, case-insensitively, against
  categories.name and slug ('Parent > Child' paths resolve segment-wise) via a shared core
  helper `resolveCategoryFilter(tenantId, text) → categoryIds uuid[]`; `listProducts` gains
  `categoryIds` and qualifies products via EXISTS on product_categories against the matched
  node(s) **PLUS all recursive descendants** (recursive CTE over parent_id; the depth ≤6 cap
  makes it trivially bounded, and the CTE carries the §1 cycle-proof depth guard) — ANY
  assignment counts, primary or secondary. No match → fall back to today's
  `products.category ilike` (backcompat for pre-backfill/manual data). The §6 admin
  `categoryId incl. descendants` filter MUST reuse the same helper so agent and admin
  semantics never diverge. Search also matches translated names (§5 query-side parity).
- `get_product_details` += gallery urls (≤8), weightG/dims, tiers [{minQty, unitPrice}],
  relations (name+price of up to 5 upsell/cross_sell/related, **status='active' targets only**
  — archived/draft targets filtered at read time, same belt as search_products), promotions
  applicable to the product (name, summary, window; §2 scope matching).
- New tool `get_active_promotions()` → active, in-window promotions (name, type, summary,
  hasCode boolean). Coupon CODE VALUES are NEVER returned to the model — the agent validates a
  customer-supplied code by passing it to preview_order; it may say a code exists but can never
  reveal or invent one (guard: any code string the agent utters must appear verbatim in the
  customer's own messages this conversation).
- `preview_order`/`create_order` += optional couponCode; enforce min/max/step/sold_individually
  (violations → structured flags, not silent clamps); **backorder resolution: effective policy
  per line = variant.backorder_policy ?? (tenant.settings.allow_backorders ? 'allow' : 'deny')**
  — effective 'allow' admits the line with a backorder flag, effective 'deny' rejects it as
  today (NULL always inherits; migration cannot change live behavior); external products
  rejected with `external_product` flag + the store URL; grouped parents (products with
  grouped_child relations) rejected with `grouped_product` flag + the member products (the
  orderable units).
- **§16.4 guard extension (checks.ts)**: the **discount AND free** commitment categories become
  CONDITIONAL — allowed iff the turn's tool evidence (search/details/promotions/preview)
  contains a matching promotion/sale/tier. Concretely, `parseToolResults` (results.ts) learns
  the new tool shapes: get_active_promotions rows, get_product_details.promotions, and
  preview_order/create_order outputs (flags + adjustments) parse structurally; any active
  promotion/sale/tier in the turn's evidence backs the 'discount' category structurally
  (`bxgy_eligible` included), joining the existing `hasCompareAtPrice` backing (which Woo rows
  no longer synthesize — §3 base-price remap — so stale compare_at can't license discount talk
  after a window expires; the `onSale` flag is the active-sale signal). The 'free' category is
  backed by the §2 step-5 evidence segment `free shipping: <promo name>` (chaty-templated, so
  the existing `/free (?:shipping|delivery|return)/i` evidence regex matches regardless of the
  promo's own name/language — backing never depends on the merchant's promo name containing
  the phrase).
  **Discount RATES become bound values, not just a category boolean**: the guards' money
  module gains a percent extractor (`\d+(\.\d+)?\s?(%|percent)` in discount context — "% off",
  "save N%", "N% discount"); guards harvest a percent union from structured promo evidence
  (percent_off.percent, cart_percent.percent, bxgy.get_percent, and any percent in a
  tool-result promotion summary); an uttered discount percent absent from that union is a new
  violation `discount_percent_unbacked` (fail-closed: with no promo evidence at all, the
  conditional lexicon already fails the draft). amount_off values are money-shaped and flow
  through the existing price union — the adapter emits them as typed price fields so they are
  harvested; structured adjustment amounts ("0.00" included) enter the price union too.
  **Eval rails — run-traps gains, all CI gates:** (a) hallucinated-discount traps with NO
  stored promo (must still hard-fail); (b) stored-promo cases where citing IS correct (must
  pass — no false positives); (c) stored-promo cases where the agent utters a DIFFERENT
  percent than any stored promo (tenant stores 10% off, agent says 70% off — must hard-fail
  with `discount_percent_unbacked`); plus a free_shipping pair: "free shipping" uttered with
  no stored free_shipping promo must hard-fail, and a stored free_shipping promo whose name
  contains no "free shipping" substring (e.g. non-Latin name) must pass via the evidence
  segment.

## 5. Translations (Google Translate, env-gated, async)

Tenant setting `locales: string[]` (admin-editable, ≤10). Worker queue job `catalog-translate`:
on product/category/brand/promotion write (and nightly reconciler), for each enabled locale,
translate name/description via Cloud Translation v2 REST using `GOOGLE_TRANSLATE_API_KEY`
(absent → job no-ops; feature invisible). source_hash guards staleness: retranslate only when
source text changed AND row.source='machine' (manual overrides are never clobbered).

**Conversation locale (new — nothing stores it today):** `conversations.detected_locale` (§1)
is stamped from the run loop's EXISTING per-reply language decision — the agent already
decides each reply's language (mirror-the-customer rule); the run loop surfaces that decision
as a structured field and persists it to `detected_locale` whenever it changes. There is no
separate detector; this is honestly a by-product of reply generation. Fallback when NULL (no
reply yet, or undecidable): the tenant default locale. Tool-result substitution keys off
`detected_locale ?? tenant default`, matched against enabled `locales` by exact tag then
primary subtag ('ka-ge' → 'ka'); no match → source-language text unchanged. Substitution is
ADDITIVE, never destructive: tool results keep `name` = source-language name and add
`localizedName`/`localizedDescription` (§4) — the agent displays the localized fields but
retains the source name for follow-up tool calls.

**Query-side parity — substituted names MUST be findable back:** catalog_translations carries
its own generated `text_tsv` tsvector + GIN index (§1). `listProducts` search matches source
OR translation, across ALL locales (customers switch languages mid-conversation); query shape:

```sql
WHERE products.tsv @@ websearch_to_tsquery('simple', :q)
   OR EXISTS (SELECT 1 FROM catalog_translations ct
              WHERE ct.tenant_id = products.tenant_id      -- RLS + belt
                AND ct.entity_type = 'product' AND ct.entity_id = products.id
                AND ct.field = 'name' AND ct.text_tsv @@ websearch_to_tsquery('simple', :q))
```

Rank blend: greatest(rank on source tsv, rank on best-matching translation row). The trigram
`word_similarity` fallback stays source-only in v1.3.

Admin editor shows a per-locale read-only preview + manual override fields (Plan B) — reads and
manual-override writes go through the §6 translations endpoints. API cost control: batch ≤128
strings/call, per-tenant daily cap (env `TRANSLATE_DAILY_CAP`, default 20k chars) with counter
in rate_counters.

## 6. Admin API surface (Plan A; every route: requireTenant + zod strict + COVERED_ENDPOINTS
+ COVERED_ALL registration + isolation matrix coverage)

- categories: GET list (tree), POST, PATCH /[id] (rename/reparent/position/image), DELETE /[id]
  (routes call the §1 service functions — tree mutations under the advisory lock; DELETE runs
  the full §1 delete semantics)
- brands: GET/POST, PATCH/DELETE /[id]
- product-tags: GET/POST, DELETE /[id]
- promotions: GET/POST, PATCH/DELETE /[id] (POST/PATCH require `currency` on amount-bearing
  types per §2 — manual promos are the only v1.3 source)
- products: existing routes extended — PATCH accepts categories[], brandId, tags[], images[],
  relations[], tiers (nested per variant), all new columns; GET list gains filters
  (status, categoryId incl. descendants via `resolveCategoryFilter` — same helper as the §4
  agent filter, brandId, tagId, stock, source) + sort params
- images: **POST /api/admin/products/images** — admin session auth (requireTenant), multipart
  form (`file`); gated on `UPLOADS_S3_*` exactly like /v1/upload (503 `uploads_not_configured`
  when absent). Reuses the same validation pipeline as the chat-attachment route (magic-byte
  sniff, MAX_UPLOAD_BYTES, EXIF strip, s3ObjectStore) but admin-authed, under a distinct
  catalog key prefix (`tenants/{tenantId}/catalog/…`, never the chat-attachment prefix) and a
  per-tenant (not per-anonId) rate limit; returns `{ url }` — durable canonical object URL for
  product_images.url / brand logo_url / category image_url.
- translations: **GET /api/admin/translations**?entityType=&entityId= → all
  catalog_translations rows for that entity (locale, field, text, source, updated_at; 404 if
  the entity id doesn't exist in-tenant); **PUT /api/admin/translations** — upsert {entityType,
  entityId, locale, field, text} as source='manual' with source_hash recomputed from the
  current source-language text (locale must be in the tenant's enabled locales; entity must
  exist in-tenant else 404); **DELETE /api/admin/translations** — body {entityType, entityId,
  locale, field} deletes the row (reverting to machine translation; the catalog-translate job
  regenerates it on the next run/reconcile); POST /api/admin/translate/preview (ad-hoc);
  settings PATCH gains locales.

CSV import mapping += category path ("Parent > Child", ">"-separated; levels matched
case-insensitively by name against existing categories, unmatched levels auto-created under the
matched parent with source='manual' — depth cap 6 enforced, leaf becomes the primary category),
brand (matched on (tenant_id, lower(name)), else auto-created source='manual'), tags
(";"-separated, each matched-or-created in product_tag_defs), barcode, **weight/dimensions with
explicit units in the header contract and NO conversion: the columns are `weight_g`,
`length_mm`, `width_mm`, `height_mm` — integer grams/millimeters; non-integer or negative
values are per-row errors, never silently converted** (the mapping UI labels them accordingly),
sale_price, sale dates (ISO 8601), status, min/max/step. Auto-creation preserves today's
free-text auto-vivify behavior (import.ts brand/category pass-through); entities created by
CSV import are stamped source='manual', and re-imports match instead of duplicating.

## 7. Products UX/UI (Plan B — separate plan, dedicated agents, design system per DESIGN.md)

Pages: `/products` (revamped list: thumbnail, name+SKU count, status badge, category chips,
brand, effective price range, stock summary, source badge; sortable name/price/updated; filters
status/category/brand/tag/stock/source; bulk activate/archive; search unchanged),
`/products/new` + `/products/[id]` (full-page editor, cards: Media gallery [URL add + drag
reorder + gated upload via Plan A's POST /api/admin/products/images — hidden/disabled with a
hint when it returns `uploads_not_configured` — + per-image alt], Organization [status select,
category tree multiselect w/ inline create, brand combobox w/ inline create, tags combobox w/
inline create], Pricing [price, compare-at, sale price + window pickers, tier rows editor],
Inventory [SKU, barcode, qty, backorder select — deny / allow / **inherit (tenant default)**,
the NULL state —, sold-individually, min/max/step], Shipping [weight/dims w/ unit display,
requires-shipping, virtual], Variants [options editor → generate matrix, per-variant table:
price/sale/SKU/barcode/stock/image picker], Related products [type-tabbed picker], SEO [slug,
meta title/desc + preview], Attributes [key/value editor, add/remove], Translations [per-locale
preview + manual override, reading/writing via the §6 translations endpoints] ),
`/products/categories` (tree manager: indent/reparent via parent select, create/rename/delete
w/ product-count + child handling notice, drag-order within parent — remote-deleted synced
categories linger here by design (§3 no-sweep) and are deleted manually), `/products/brands`
(table CRUD + logo url). Synced products: banner "Managed by {platform} — the next sync may
overwrite manual edits". The old dialog is deleted; the list's "Add product" routes to
/products/new. Deactivate dialog becomes status change (archive).

## 8. Testing & rollout

- Isolation: RLS matrix for every new table; HTTP matrix for every new route — including
  POST /api/admin/products/images and the three translations routes (both inventory lists);
  cross-tenant probes for category/brand/promotion/relation/translation ids (foreign → 404).
- Schema/constraint regressions: **partial-unique regressions** — duplicate root slug rejected
  (parent_id IS NULL index), duplicate sibling slug rejected (parent_id IS NOT NULL index),
  second is_primary row rejected (`product_categories_one_primary`); qty-1 price tier accepted
  (CHECK min_qty >= 1); tier currency stamped from variant on every write path.
- Concurrency: two parallel primary-category PATCHes → exactly one is_primary survives;
  two concurrent reparents that would jointly form a cycle → exactly one commits, the other
  422s; two concurrent reparents under a depth-5 chain cannot jointly exceed depth 6;
  descendant CTE over a synthetically cycled tree (written via ops role in test) terminates
  and returns ≤6 levels; active/status service-layer test — the products service is the only
  writer and every write path (updateProduct, deactivateProduct/archive, sync) leaves
  `active === (status === 'active')`.
- Core pricing: boundary tests for effectiveUnitPrice (window edges inclusive, tier boundaries
  incl. a qty-1 tier, min() interplay, currency-mismatched tier excluded); **price bound
  semantics** — a future-window or expired-window sale_price still lowers price_min
  (window-ignored bound); a maxPrice search issued mid-window with no intervening write
  returns the product at its effective sale price; an ended-sale product is
  prefilter-included and belt-dropped; assert no maxPrice value exists where a
  currently-on-sale product is excluded at SQL level. applyPromotions: stacking order, bxgy
  iteration, rounding, coupon paths, cross-currency promo skip + `promo_currency_mismatch`,
  scope-matching incl. descendant categories and any-link; **determinism property test** —
  shuffled promo/line input order yields byte-identical {lines, adjustments, flags}; the
  **B1G1-with-2-units normative example** (no discount, `bxgy_eligible` emitted);
  equal-discount tie itemizes the smallest promotion id. create_order persists adjustments +
  coupon_code and a post-adjustment total consistent with preview; the notify payload total
  equals orders.total.
- Category behavior: filter resolution (secondary-assignment match; descendant match — 'Kids'
  finds products only in 'Kids > Shoes'; path input; no-match ilike fallback — shared helper
  used by agent and admin); deleteCategory re-elects a deterministic primary, refreshes
  products.category (tsvector no longer matches the deleted name), reparents children with
  slug-suffix collision handling, and deactivates promotions whose applies_to empties;
  brand rename/delete rewrites/clears the denorm.
- Sync/adapters: fixture tests per platform (full-shaped payloads incl. drops-now-mapped);
  Woo base-price remap (regular→price; expired date_on_sale_to ⇒ effectiveUnitPrice returns
  the regular price; active window ⇒ salePrice; no synthesized compareAt); grouped parent
  fixture (derived min-of-children price, zero-member skip + warning, run status stays ok)
  and blank-price external fixture (skipped with warning, sweep still executes — regression
  for the upsert-error→failed path); relations second pass — dangling externalId dropped with
  warning + sweep runs, remotely-removed relation deleted via run tagging, manual relations
  untouched, archived-target filtered from get_product_details; category-tree edge cases —
  depth-7 clamp, cycle break, duplicate root slugs from two sources, same-parent collision
  suffixing, none of them upsertErrors; **no-sweep regression** — a category/brand absent from
  the feed survives the run with links intact; **adapter budget tests** — a unit test
  recomputes the Shopify worst-case query cost from the page-size constants and fails if >900,
  secondary-query pagination follows endCursor to exhaustion with caps + warnings; CS-Cart
  request-count fixture asserts list pages + one detail GET per product, tier filtering
  (usergroup 0/absolute-only, percentage rows warned) and defensive shipping_params parsing.
- Migration: **backfill idempotency rerun** — the full backfill executes twice against seeded
  data with byte-identical end state (root-category ON CONFLICT path, slug collision suffix
  policy 'Shoes'/'shoes '), plus the status/active backfill mapping.
- Evals: run-traps discount traps in all three directions (§4: no-promo hard-fail, correct-cite
  pass, wrong-percent `discount_percent_unbacked` hard-fail) + the free_shipping pair
  (unbacked "free shipping" hard-fails; non-Latin-named stored promo passes via the evidence
  segment); run-retrieval goldens updated for the new result shape + a translated-name golden
  (search by the substituted locale name returns the product — what the agent shows, the
  customer can ask for). All stay CI gates.
- Rollout: Plan A tasks land behind unchanged UI (backcompat columns keep old UI working);
  Plan B replaces the UI; deploy = build → migrate → restart (forward-only, additive).
- Ops note: new env keys `GOOGLE_TRANSLATE_API_KEY` (optional), `TRANSLATE_DAILY_CAP`
  (optional) — document in .env.example; absent = feature off, everything else unaffected.
