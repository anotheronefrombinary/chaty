/**
 * SPEC §11.2 normalization — the canonical jsonb forms the agent's
 * containment filters (§4) rely on.
 *
 * jsonb `@>` containment is exact on values too, so keys AND values are
 * lowercased + trimmed on every ingest path. Where display casing differs
 * from the canonical form, a `<key>_display` copy is kept alongside
 * (excluded from TENANT_TOOL_DESC and containment filtering per SPEC).
 * Variant option_values get the same key+value normalization but never
 * `_display` copies — §4's variant-resolution logic requires every
 * option_values key to be a real option.
 */

export const DISPLAY_SUFFIX = "_display";

/** Canonical token form: trimmed and lowercased (SPEC §11.2). */
export function normalizeToken(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * Normalize a product attributes map. Keys and values are lowercased/trimmed;
 * when a value's display casing differs, a `<key>_display` copy preserves it.
 * Raw keys ending in `_display` are ignored — that namespace is owned by this
 * function. Empty keys/values are dropped. Duplicate keys (after
 * normalization): the last one wins.
 */
export function normalizeAttributes(
  raw: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(raw)) {
    const key = normalizeToken(rawKey);
    if (key === "" || key.endsWith(DISPLAY_SUFFIX)) continue;
    const display = rawValue.trim();
    if (display === "") continue;
    const value = display.toLowerCase();
    out[key] = value;
    if (value !== display) {
      out[`${key}${DISPLAY_SUFFIX}`] = display;
    } else {
      // A duplicate raw key may have set a stale display copy earlier.
      delete out[`${key}${DISPLAY_SUFFIX}`];
    }
  }
  return out;
}

/**
 * Normalize a variant option_values map ({"Size":"M"} → {"size":"m"}).
 * Same key+value normalization as attributes; no display copies. Empty
 * keys/values are dropped.
 */
export function normalizeOptionValues(
  raw: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const [rawKey, rawValue] of Object.entries(raw)) {
    const key = normalizeToken(rawKey);
    const value = normalizeToken(rawValue);
    if (key === "" || value === "") continue;
    out[key] = value;
  }
  return out;
}

export interface ProductOption {
  name: string;
  values: string[];
}

/**
 * Normalize the product-level options array ([{name:"Size",values:["S","M"]}]).
 * This is the DISPLAY source (TENANT_TOOL_DESC, widget) so casing is kept;
 * entries are trimmed, and names/values deduplicated case-insensitively
 * (first occurrence wins). Options left with no values are dropped.
 */
export function normalizeOptions(
  raw: readonly { name: string; values: readonly string[] }[] | undefined,
): ProductOption[] {
  const out: ProductOption[] = [];
  const seenNames = new Set<string>();
  if (!raw) return out;
  for (const option of raw) {
    const name = option.name.trim();
    const nameKey = normalizeToken(name);
    if (nameKey === "" || seenNames.has(nameKey)) continue;
    const values: string[] = [];
    const seenValues = new Set<string>();
    for (const rawValue of option.values) {
      const value = rawValue.trim();
      const valueKey = normalizeToken(value);
      if (valueKey === "" || seenValues.has(valueKey)) continue;
      seenValues.add(valueKey);
      values.push(value);
    }
    if (values.length === 0) continue;
    seenNames.add(nameKey);
    out.push({ name, values });
  }
  return out;
}

/** Escape LIKE/ILIKE metacharacters so user search terms match literally. */
export function escapeLikePattern(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * SPEC §4 recall-first product search: customer text → OR + prefix tsquery
 * ("red summer dress" → "red:* | summer:* | dress:*").
 *
 * plainto_tsquery would AND every token — "red summer dress" demands all
 * three verbatim, so "crimson maxi dress" matches nothing. OR + :* keeps any
 * shared token matching, and ranking (blended ts_rank + word_similarity)
 * sorts the strong hits up.
 *
 * Sanitization: strips the tsquery metacharacters & | ! ( ) : * ' < > - per
 * SPEC — implemented as a whitelist (any char that is not a Unicode letter or
 * digit becomes a token break), which also neutralizes the rest of tsquery's
 * syntax surface (commas, quotes, backslashes …) so to_tsquery can never
 * throw on user input. Unicode-preserving: Georgian/etc. tokens survive.
 *
 * Returns null when nothing survives — the caller then rides the
 * word_similarity arm alone (§4).
 */
export function orPrefixTsquery(query: string): string | null {
  const tokens = query
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/u)
    .filter((token) => token !== "");
  if (tokens.length === 0) return null;
  return tokens.map((token) => `${token}:*`).join(" | ");
}

/** Narrow an unknown jsonb value to a string→string record (drops the rest). */
export function toStringRecord(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
}

/**
 * Deterministic signature of a normalized option_values map — used to match
 * replacement variants to existing rows and to reject duplicate combinations.
 */
export function canonicalOptionSignature(
  optionValues: Record<string, string>,
): string {
  const entries = Object.entries(optionValues).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return JSON.stringify(entries);
}
