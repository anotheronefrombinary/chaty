# Catalog gap analysis vs WooCommerce / Shopify / CS-Cart — 2026-07-14

Five-surface audit (db schema, core services + CSV, sync adapters, admin UI, agent tools)
of the product model against the three platforms we sync from. Every claim below was
verified against code; the full evidence dump with file:line cites lives in the audit
transcripts (workflow `wf_d4a1f5d2-810`). Framing: **chaty's catalog is grounding data
for the agent, not a store backend** — the bar is "faithfully represent whatever a
Woo/Shopify/CS-Cart store contains so the agent never answers wrong," not "reimplement
commerce."

## What we HAVE (solid)

- **Variable products**: `product_type` simple|variable, `options` (name+values), variants
  with `option_values`, per-variant price/compare-at/SKU/stock/image. Every product ≥1
  variant; price/stock live only on variants (service-enforced invariant).
- **Attributes**: normalized string→string jsonb, GIN-indexed, agent-filterable.
- **Search**: generated tsvector (name+brand+description+category) + trigram + attribute GIN.
- **Sync identity**: `source` + `external_id` upsert keys, mark-and-sweep `last_seen_at`,
  encrypted per-platform `catalog_connections`, adapter scaffolding for all three platforms.
- **Money discipline**: numeric(12,2) strings, no default currency, price_min/max
  denormalized for filtering only.
- CSV import with header-guess mapping; soft-delete; per-tenant currency stamping.

## PARTIAL (exists but limited) — the "not well" list

| Capability | Current state | Limit |
|---|---|---|
| Categories | one flat nullable text column | no tree, no multi-assign, ilike filter only; Woo maps `categories[0].name`, rest dropped |
| Brand | free-text column in tsvector | not an entity; not a declared agent filter; not in search results |
| Attributes | flat string→string, ≤500 chars, lowercased | no types/units/lists/namespaces; **values not included in agent search results** |
| Sale price | `compare_at_price` snapshot | **no sale start/end window** — Woo `date_on_sale_from/to` not even in wire types; expired sales linger until next sync |
| Status | boolean `active` | no draft/published/archived; sync conflates unpublished with deleted |
| Stock | tri-state + qty | no track-flag, no backorder policy — Woo `onbackorder` collapsed to `in_stock`; Shopify `inventoryPolicy` never fetched |
| Images | 1 per product + 1 per variant | **Woo fetches the full gallery then keeps only the first**; Shopify queries `featuredImage` only; CS-Cart emits no variant images at all |
| Shopify metafields | first 10 only | `hasNextPage` selected but never paginated |
| Sync currency | store currency fetched per product | products stamped with TENANT currency (flagged gap in sync.ts:24-29) |
| Admin UI | ~10 product fields, 3 variant fields | attributes/compareAt/stockStatus/variant-image invisible & uneditable; no inactive filter; no list sorting |
| Shopify handle | fetched in query | never mapped (dropped) |

## ABSENT (verified zero hits)

- **Taxonomy**: multi-category + hierarchy, product tags (the `tags` table is CRM-only:
  conversations/end-users), per-option swatches.
- **Media**: galleries/media table, alt text.
- **Pricing/promotions**: tiered/quantity pricing (CS-Cart's native qty-discounts never
  fetched), buy-X-get-Y, cart discounts, coupons. NOTE: deliberate v1 anti-goal — the
  §16.4 guard layer actively blocks unbacked discount/promo phrasing (checks.ts:199-208);
  building promo support means extending the guard contract, not just the schema.
- **Logistics**: weight, dimensions, shipping class/free-shipping flag, min/max order
  qty + step, sold-individually. (Woo weight/dimensions are TOP-LEVEL API fields — the
  meta_data→attributes rule never catches them.)
- **Identity/SEO**: barcode/GTIN/EAN (Shopify `barcode` not in VARIANT_FIELDS), slug,
  meta title/description.
- **Merchandising**: up-sells/cross-sells/related (Woo `upsell_ids` etc. not read),
  grouped/bundle (Woo type=grouped skipped with warning), external/affiliate (skipped),
  downloadable/virtual, purchase notes, reviews/ratings.
- **i18n**: single-language content, no locale dimension on any adapter request.
- **Typed metafields** (Shopify-style namespaced/typed values).

## Per-adapter silent drops (what a merchant's store has that we lose on sync)

- **WooCommerce**: gallery images, tags, categories beyond the first, sale-date windows,
  weight/dimensions, backorders flag, tax class, shipping class, upsell/cross-sell ids,
  sold_individually, purchase_note, slug, GTIN (`global_unique_id`), reviews; grouped /
  external / bundle products skipped entirely (warning rows).
- **Shopify**: collections, tags, barcode, inventoryPolicy/tracked, weight, taxable,
  requiresShipping, media beyond featuredImage, metafields beyond the first 10,
  handle (fetched-then-dropped), selling plans, price lists.
- **CS-Cart**: category tree (single name only), features beyond brand-lift, native
  quantity-discount tiers, promotions, min/max/step qty, variant images, shipping
  params, taxes.

## Agent-side ceiling (why this matters)

`search_products` returns only name+url+one image+currency+per-variant options/price/
stock — description, brand, category, and attributes are stored but **dropped from the
result shape** (index.ts:79-86), so answer texture leans on the one-line RAG pointer.
The agent cannot answer today: "any discount if I buy 3?", "what are the shipping
dimensions?", "show me everything in Kids > Shoes", "do you have the blue one in the
gallery?", "what do reviews say?" — and the §16.4 guards will correctly refuse to
improvise on the pricing ones.

## Recommended build order (v1.3 "catalog parity" candidate)

**Tier 1 — agent answers wrong or blind today (do first):**
categories as a real tree + multi-assign (+ agent filter + UI picker); image galleries
(product_images table, adapters read full arrays); sale windows (sale_price +
starts/ends, effective-price resolution at read time); product tags; barcode/GTIN;
weight/dimensions (typed columns, not attribute strings); per-product backorder state;
include description/brand/category/attributes in agent search results; Shopify
metafield pagination; fix the sync currency stamp.

**Tier 2 — sales quality:**
tiered/quantity pricing + a representable promotions model (requires §16.4 guard
extension so the agent may cite only *stored* promotions); up-sell/cross-sell/related
links (merchant-curated alternatives beat search-again); min/max qty + step enforced in
preview_order; map grouped/bundles as relations instead of skipping.

**Tier 3 — parity, low agent value (defer):**
SEO fields, reviews/ratings ingestion, downloadable/virtual, swatch metadata,
sold-individually, purchase notes, multi-language catalog content (own initiative).

**Do not build**: tax calculation, coupon redemption/checkout mechanics — we represent
store data; the store executes commerce.
