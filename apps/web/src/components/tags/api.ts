/**
 * Client contract for the tag palette (SPEC §11.4). The only module in the tag
 * UI that talks to /api/admin/tags. Types are local (not imported from the route)
 * so the client bundle never chains into the pg-backed server modules.
 *
 *   GET    /api/admin/tags            → { items: Tag[] }
 *   POST   /api/admin/tags            → Tag           (body: CreateTagBody)
 *   DELETE /api/admin/tags/:tagId     → { ok: true }
 */
import { apiFetch } from "@/lib/api";

export const TAG_KINDS = ["lead", "vip", "complaint", "spam", "custom"] as const;
export type TagKind = (typeof TAG_KINDS)[number];

export interface Tag {
  id: string;
  name: string;
  color: string | null;
  kind: string;
  createdAt: string | null;
}

export interface CreateTagBody {
  name: string;
  color?: string;
  kind?: TagKind;
}

export function listTags(): Promise<Tag[]> {
  return apiFetch<{ items: Tag[] }>("/api/admin/tags").then((r) => r.items);
}

export function createTag(body: CreateTagBody): Promise<Tag> {
  return apiFetch<Tag>("/api/admin/tags", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function deleteTag(tagId: string): Promise<{ ok: true }> {
  return apiFetch<{ ok: true }>(`/api/admin/tags/${encodeURIComponent(tagId)}`, {
    method: "DELETE",
  });
}

// ---------------------------------------------------------------------------
// Display helpers (pure)
// ---------------------------------------------------------------------------

/** Fallback swatch when a custom tag has no color set. */
export const DEFAULT_TAG_COLOR = "#64748b";

/** A tasteful palette offered in the "create tag" swatch row. */
export const TAG_SWATCHES = [
  "#16a34a",
  "#0ea5e9",
  "#7c3aed",
  "#db2777",
  "#dc2626",
  "#ea580c",
  "#ca8a04",
  "#64748b",
] as const;

/** Readable text color (#000 / #fff) for a chip filled with `hex`. */
export function readableTextColor(hex: string | null): string {
  const c = (hex ?? DEFAULT_TAG_COLOR).replace("#", "");
  const full =
    c.length === 3
      ? c
          .split("")
          .map((ch) => ch + ch)
          .join("")
      : c;
  if (full.length !== 6) return "#ffffff";
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  // Perceived luminance (sRGB approximation).
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.6 ? "#111827" : "#ffffff";
}
