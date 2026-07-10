/**
 * Tool-result parsing for the §16.4 guards. Turns the current turn's tool
 * outputs into the structures the guards check a draft against:
 *
 *  - `rows`: labeled priced rows (a product, an exact variant, a delivery zone)
 *    — the price guard binds each draft amount to the SPECIFIC row it quotes, so
 *    a loose search match cannot launder product B's price onto product A.
 *  - `union`: every money amount present ANYWHERE in the results (incl. prose in
 *    knowledge chunks) — an amount not in this set is fabricated outright.
 *  - `urls` / `hosts`: link provenance for the link guard.
 *  - `valueBlob` + `hasCompareAtPrice`: backing evidence for the commitment guard.
 *
 * The parser is aware of THIS package's own tool output shapes (tools/index.ts);
 * unknown tools fall back to a generic deep walk. Purely structural — it reads
 * data, never executes anything.
 */
import { canonicalMoney, extractMoneyAmounts } from "./money";
import { hostOf, normalizeUrl } from "./urls";

/** One tool call's structured JSON output, as returned by our tools. */
export interface ToolResultForGuard {
  toolName: string;
  output: unknown;
}

/** A labeled priced row: a set of canonical amounts and the labels that identify it. */
export interface PricedRow {
  amounts: Set<string>;
  /** Normalized (lowercased, trimmed) identifying labels — names, zones, skus. */
  labels: string[];
}

export interface ParsedToolResults {
  rows: PricedRow[];
  /** Every canonical money amount present anywhere in the results. */
  union: Set<string>;
  /** Normalized full URLs that appear in the results. */
  urls: Set<string>;
  /** Normalized hosts that appear in the results. */
  hosts: Set<string>;
  /** Lowercased concatenation of all string/number VALUES (never keys) — commitment backing. */
  valueBlob: string;
  /** True when any variant/exact row carries a non-null compare_at_price (a genuine markdown). */
  hasCompareAtPrice: boolean;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

const PRICE_KEY_RE = /^(price|fee|amount|total|cost|compare_?at_?price)$/i;
const LABEL_KEY_RE = /^(name|title|label|zone|sku)$/i;
const URL_KEY_RE = /^(url|link|href|image|image_url)$/i;

export function parseToolResults(results: readonly ToolResultForGuard[]): ParsedToolResults {
  const rows: PricedRow[] = [];
  const union = new Set<string>();
  const urls = new Set<string>();
  const hosts = new Set<string>();
  const values: string[] = [];
  let hasCompareAtPrice = false;

  const addAmount = (raw: unknown, row?: PricedRow): void => {
    if (typeof raw !== "string" && typeof raw !== "number") return;
    const c = canonicalMoney(String(raw));
    if (c === null) return;
    union.add(c);
    if (row) row.amounts.add(c);
  };
  const addLabel = (raw: unknown, row: PricedRow): void => {
    const s = asString(raw);
    if (s === undefined) return;
    const t = s.trim().toLowerCase();
    if (t.length >= 3) row.labels.push(t);
  };
  const addUrl = (raw: unknown): void => {
    const s = asString(raw);
    if (s === undefined) return;
    const host = hostOf(s);
    if (host === null) return;
    const normalized = normalizeUrl(s);
    if (normalized !== null) urls.add(normalized);
    hosts.add(host);
  };
  const addValue = (raw: unknown): void => {
    if (typeof raw === "string") values.push(raw);
    else if (typeof raw === "number") values.push(String(raw));
  };

  /** Generic deep walk: no rows, but harvest amounts / urls / values by key hint. */
  const walkGeneric = (value: unknown, keyHint?: string): void => {
    if (value === null || value === undefined) return;
    if (typeof value === "string" || typeof value === "number") {
      addValue(value);
      if (keyHint && PRICE_KEY_RE.test(keyHint)) addAmount(value);
      if (keyHint && URL_KEY_RE.test(keyHint)) addUrl(value);
      else if (typeof value === "string") addUrl(value); // catch bare URLs too
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walkGeneric(item, keyHint);
      return;
    }
    if (isRecord(value)) {
      for (const [k, v] of Object.entries(value)) walkGeneric(v, k);
    }
  };

  const pushProduct = (product: unknown): void => {
    if (!isRecord(product)) return;
    const row: PricedRow = { amounts: new Set(), labels: [] };
    addLabel(product["name"], row);
    addUrl(product["url"]);
    addUrl(product["image"]);
    addValue(product["name"]);
    const variants = product["variants"];
    if (Array.isArray(variants)) {
      for (const variant of variants) {
        if (!isRecord(variant)) continue;
        addAmount(variant["price"], row);
        if (variant["compareAtPrice"] != null) {
          addAmount(variant["compareAtPrice"], row);
          hasCompareAtPrice = true;
        }
        addUrl(variant["image"]);
      }
    }
    rows.push(row);
  };

  const pushExactVariant = (exact: unknown): void => {
    if (!isRecord(exact)) return;
    const row: PricedRow = { amounts: new Set(), labels: [] };
    addLabel(exact["sku"], row);
    addAmount(exact["price"], row);
    if (exact["compareAtPrice"] != null) {
      addAmount(exact["compareAtPrice"], row);
      hasCompareAtPrice = true;
    }
    addUrl(exact["image"]);
    rows.push(row);
  };

  const pushDeliveryZone = (zone: unknown): void => {
    if (!isRecord(zone)) return;
    const row: PricedRow = { amounts: new Set(), labels: [] };
    addLabel(zone["zone"], row);
    addAmount(zone["fee"], row);
    addValue(zone["days"]);
    rows.push(row);
  };

  for (const result of results) {
    const out = result.output;
    switch (result.toolName) {
      case "search_products": {
        const products = isRecord(out) ? out["products"] : out;
        if (Array.isArray(products)) for (const p of products) pushProduct(p);
        break;
      }
      case "get_product_details": {
        if (isRecord(out)) {
          if (out["exact"] !== undefined) pushExactVariant(out["exact"]);
          else addValue(JSON.stringify(out["candidates"] ?? ""));
        }
        break;
      }
      case "compute_delivery": {
        if (isRecord(out) && out["status"] === "resolved") pushDeliveryZone(out);
        break;
      }
      case "get_business_facts": {
        if (isRecord(out)) {
          for (const [key, val] of Object.entries(out)) {
            if (key === "delivery_zones" && Array.isArray(val)) {
              for (const zone of val) pushDeliveryZone(zone);
            } else {
              walkGeneric(val, key);
            }
          }
        }
        break;
      }
      case "search_knowledge": {
        const chunks = isRecord(out) ? out["chunks"] : undefined;
        if (Array.isArray(chunks)) {
          for (const chunk of chunks) {
            if (!isRecord(chunk)) continue;
            addValue(chunk["content"]);
            addValue(chunk["title"]);
            addUrl(chunk["url"]);
            const content = asString(chunk["content"]);
            if (content) for (const hit of extractMoneyAmounts(content)) union.add(hit.amount);
          }
        }
        break;
      }
      default:
        walkGeneric(out);
        break;
    }
  }

  // Prose prices embedded in any harvested value string also back the draft.
  for (const value of values) {
    for (const hit of extractMoneyAmounts(value)) union.add(hit.amount);
  }

  return {
    rows,
    union,
    urls,
    hosts,
    valueBlob: values.join("  ").toLowerCase(),
    hasCompareAtPrice,
  };
}
