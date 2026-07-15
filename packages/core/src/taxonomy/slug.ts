/**
 * v1.3 §1 slug policy — the tenants-provisioning slugify (tenants/index.ts:95),
 * reused for categories/brands/tags with a per-entity fallback. Slugs are
 * SERVICE-generated, never client-trusted; sibling collisions resolve by
 * deterministic -2/-3 suffixing (ensureUniqueSiblingSlugTx), never an error.
 */
export function slugifyCatalogName(name: string, fallback = "category"): string {
  const base = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return base || fallback;
}
