-- v1.3 catalog-parity backfill (idempotent, additive — spec §1 "Backfill migration").
-- Slug policy: slugify each distinct source string (lower, non-alnum → '-', trim,
-- 48-char cap, 'category'/'brand' non-latin fallback); when two DISTINCT strings
-- collide on (tenant_id, NULL parent, slug) keep the first and suffix the rest
-- -2, -3, … deterministically ORDERED BY the source string, so this migration can
-- never violate its own unique index. Root upsert keys on the parent-NULL partial
-- index (ON CONFLICT ... WHERE parent_id IS NULL DO NOTHING) so re-runs never
-- duplicate roots. Both colliding source strings still map their own products.

-- 1. Distinct products.category strings → root categories.
WITH src AS (
  SELECT DISTINCT tenant_id, category AS name
    FROM products
   WHERE category IS NOT NULL AND btrim(category) <> ''
), slugged AS (
  SELECT tenant_id, name,
         COALESCE(
           NULLIF(left(btrim(regexp_replace(lower(name), '[^a-z0-9]+', '-', 'g'), '-'), 48), ''),
           'category'
         ) AS base_slug
    FROM src
), dedup AS (
  SELECT tenant_id, name, base_slug,
         row_number() OVER (PARTITION BY tenant_id, base_slug ORDER BY name COLLATE "C") AS rn
    FROM slugged
)
INSERT INTO categories (tenant_id, name, slug, source)
SELECT tenant_id, name,
       CASE WHEN rn = 1 THEN base_slug ELSE base_slug || '-' || rn END,
       'manual'
  FROM dedup
ON CONFLICT (tenant_id, slug) WHERE parent_id IS NULL DO NOTHING;--> statement-breakpoint

-- 2. Link each product to its category row (primary iff it has no primary yet).
INSERT INTO product_categories (tenant_id, product_id, category_id, is_primary)
SELECT p.tenant_id, p.id, c.id,
       NOT EXISTS (SELECT 1 FROM product_categories pc
                    WHERE pc.product_id = p.id AND pc.is_primary)
  FROM products p
  JOIN categories c
    ON c.tenant_id = p.tenant_id AND c.parent_id IS NULL AND c.name = p.category
 WHERE p.category IS NOT NULL AND btrim(p.category) <> ''
ON CONFLICT (product_id, category_id) DO NOTHING;--> statement-breakpoint

-- 3. Distinct products.brand strings → brands (unique on (tenant, lower(name)):
--    case-variant duplicates keep the first ORDERED BY the source string).
WITH src AS (
  SELECT DISTINCT tenant_id, brand AS name
    FROM products
   WHERE brand IS NOT NULL AND btrim(brand) <> ''
), slugged AS (
  SELECT tenant_id, name,
         COALESCE(
           NULLIF(left(btrim(regexp_replace(lower(name), '[^a-z0-9]+', '-', 'g'), '-'), 48), ''),
           'brand'
         ) AS slug,
         row_number() OVER (PARTITION BY tenant_id, lower(name) ORDER BY name COLLATE "C") AS rn
    FROM src
)
INSERT INTO brands (tenant_id, name, slug, source)
SELECT tenant_id, name, slug, 'manual'
  FROM slugged
 WHERE rn = 1
ON CONFLICT (tenant_id, lower(name)) DO NOTHING;--> statement-breakpoint

-- 4. products.brand_id from the brand string (idempotent: only NULL brand_id).
UPDATE products p
   SET brand_id = b.id
  FROM brands b
 WHERE b.tenant_id = p.tenant_id
   AND lower(b.name) = lower(p.brand)
   AND p.brand IS NOT NULL
   AND p.brand_id IS NULL;--> statement-breakpoint

-- 5. image_url → position-0 gallery image (products), guarded for re-runs.
INSERT INTO product_images (tenant_id, product_id, url, position)
SELECT p.tenant_id, p.id, p.image_url, 0
  FROM products p
 WHERE p.image_url IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM product_images pi
                    WHERE pi.product_id = p.id AND pi.variant_id IS NULL);--> statement-breakpoint

-- 6. variants.image_url → position-0 variant image, guarded for re-runs.
INSERT INTO product_images (tenant_id, product_id, variant_id, url, position)
SELECT v.tenant_id, v.product_id, v.id, v.image_url, 0
  FROM product_variants v
 WHERE v.image_url IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM product_images pi
                    WHERE pi.variant_id = v.id);--> statement-breakpoint

-- 7. status backfill: active=false → archived; everything else stays 'active'
--    (the column default). Idempotent: re-runs match zero rows.
UPDATE products
   SET status = 'archived'
 WHERE active = false
   AND status = 'active';
