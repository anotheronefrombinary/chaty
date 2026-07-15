/**
 * Client contract for the v1.3 catalog taxonomy routes (SPEC v1.3 §6):
 *   GET/POST   /api/admin/categories        PATCH/DELETE /api/admin/categories/:id
 *   GET/POST   /api/admin/brands            PATCH/DELETE /api/admin/brands/:id
 *   GET/POST   /api/admin/product-tags      DELETE       /api/admin/product-tags/:id
 * Components consume ONLY this module — wire-shape drift is fixed here.
 */
import { apiFetch } from "@/lib/api";

export type CatalogSource = "manual" | "woocommerce" | "shopify" | "cscart";

export interface CategoryNode {
  id: string;
  name: string;
  slug: string;
  parentId: string | null;
  position: number;
  description: string | null;
  imageUrl: string | null;
  source: CatalogSource;
  /** RECONCILE: products linked to THIS node (not the subtree) — §7 tree manager. */
  productCount: number;
  children: CategoryNode[];
}

export interface CategoryInput {
  name: string;
  parentId?: string | null;
  description?: string | null;
  imageUrl?: string | null;
}

export interface CategoryPatch {
  name?: string;
  parentId?: string | null;
  position?: number;
  description?: string | null;
  imageUrl?: string | null;
}

export function listCategories(): Promise<{ tree: CategoryNode[] }> {
  // RECONCILE: envelope key `tree` per Plan A's GET (tree) route.
  return apiFetch<{ tree: CategoryNode[] }>("/api/admin/categories");
}

export function createCategory(input: CategoryInput): Promise<CategoryNode> {
  return apiFetch<CategoryNode>("/api/admin/categories", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function patchCategory(
  id: string,
  patch: CategoryPatch,
): Promise<CategoryNode> {
  return apiFetch<CategoryNode>(
    `/api/admin/categories/${encodeURIComponent(id)}`,
    { method: "PATCH", body: JSON.stringify(patch) },
  );
}

/** Runs the full §1 delete semantics server-side (reparent children, re-elect primaries…). */
export function deleteCategory(id: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(
    `/api/admin/categories/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

export interface Brand {
  id: string;
  name: string;
  slug: string;
  logoUrl: string | null;
  description: string | null;
  source: CatalogSource;
}

export interface BrandInput {
  name: string;
  logoUrl?: string | null;
  description?: string | null;
}

export function listBrands(): Promise<{ items: Brand[] }> {
  return apiFetch<{ items: Brand[] }>("/api/admin/brands");
}

export function createBrand(input: BrandInput): Promise<Brand> {
  return apiFetch<Brand>("/api/admin/brands", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function patchBrand(id: string, patch: BrandInput): Promise<Brand> {
  return apiFetch<Brand>(`/api/admin/brands/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function deleteBrand(id: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(
    `/api/admin/brands/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

export interface ProductTag {
  id: string;
  name: string;
  slug: string;
}

export function listProductTags(): Promise<{ items: ProductTag[] }> {
  return apiFetch<{ items: ProductTag[] }>("/api/admin/product-tags");
}

export function createProductTag(name: string): Promise<ProductTag> {
  return apiFetch<ProductTag>("/api/admin/product-tags", {
    method: "POST",
    body: JSON.stringify({ name }),
  });
}

export function deleteProductTag(id: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(
    `/api/admin/product-tags/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

/**
 * §6 catalog image upload — POST /api/admin/products/images (multipart).
 * Routed through `apiFetch` so the `X-Chaty-Workspace` stale-tab assert header
 * rides along like every other admin write (and a `workspace_changed` 409
 * triggers apiFetch's reload). `apiFetch` skips the JSON Content-Type for
 * FormData, so the browser sets the multipart boundary itself.
 */
export async function uploadProductImage(file: File): Promise<{ url: string }> {
  const body = new FormData();
  body.append("file", file);
  return apiFetch<{ url: string }>("/api/admin/products/images", {
    method: "POST",
    body,
  });
}

/**
 * Uploads-gate probe — Plan A canonical §6: GET /api/admin/uploads/config →
 * { productImages }. Side-effect-free (no rate-limit consumption, unlike a
 * POST), so it is safe on every editor mount. Fail-open to "enabled" on a
 * network error — a real upload attempt still surfaces the 503 hint.
 */
export async function probeUploadsGate(): Promise<boolean> {
  try {
    const { productImages } = await apiFetch<{ productImages: boolean }>(
      "/api/admin/uploads/config",
    );
    return productImages;
  } catch {
    return true;
  }
}
