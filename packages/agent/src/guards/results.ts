/**
 * Tool-result parsing for the §16.4 guards. Turns the current turn's tool
 * outputs into the structures the guards check a draft against:
 *
 *  - `rows`: labeled priced rows (a product, an exact variant, a delivery zone)
 *    — the price guard binds each draft amount to the SPECIFIC row it quotes, so
 *    a loose search match cannot launder product B's price onto product A.
 *  - `union`: every money amount that traces to a STRUCTURED price field —
 *    variant.price / compare_at_price, an exact variant, a computed delivery fee,
 *    a business-fact amount, an order line/total. An amount not in this set is
 *    fabricated outright. Prose numbers in knowledge chunks / free-text fields are
 *    DELIBERATELY excluded: "warranty up to 500 GEL" must never make 500 a
 *    quotable product price (§16.1 — prices come only from the price tools).
 *  - `urls` / `hosts`: link provenance for the link guard.
 *  - `valueSegments` + `valueBlob` + `hasCompareAtPrice`: backing evidence for the
 *    commitment guard. `valueSegments` keeps each source string SEPARATE so the
 *    commitment guard can evaluate an affirmative signal and its negation in the
 *    same local context (a "we do NOT offer refunds" chunk cannot back a refund).
 *
 * The parser is aware of THIS package's own tool output shapes (tools/index.ts);
 * unknown tools fall back to a generic deep walk. Purely structural — it reads
 * data, never executes anything.
 */
import { canonicalMoney, extractDiscountPercents } from "./money";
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
  /** Every canonical money amount from a STRUCTURED price field (never prose). */
  union: Set<string>;
  /** Normalized full URLs that appear in the results. */
  urls: Set<string>;
  /** Normalized hosts that appear in the results. */
  hosts: Set<string>;
  /**
   * Each harvested string/number VALUE (never a key), kept as a SEPARATE segment
   * — one knowledge chunk's content, one title, one fact string, etc. The
   * commitment guard scans these individually so an affirmative keyword and any
   * negation around it are read in the same local context (polarity-aware
   * backing), rather than smeared into one blob where "no" and "refund" from
   * different chunks could co-occur.
   */
  valueSegments: string[];
  /** Lowercased concatenation of `valueSegments` — retained for callers that want a flat blob. */
  valueBlob: string;
  /** True when any variant/exact row carries a non-null compare_at_price (a genuine markdown). */
  hasCompareAtPrice: boolean;
  /**
   * v1.3 §4/§16.4: canonical percent VALUES harvested from structured promo
   * evidence (get_active_promotions / details.promotions summaries, adjustment
   * names). A discount rate uttered in a draft must appear here.
   */
  promoPercents: Set<string>;
  /**
   * v1.3: true when ANY active-promotion signal is present — a promotions row, an
   * onSale variant, a quantity tier, a non-empty adjustments list, or a
   * bxgy_eligible/free_shipping preview flag. Structurally backs the discount
   * category (compare_at is no longer synthesized by sync, §3).
   */
  hasActivePromotion: boolean;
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
  const promoPercents = new Set<string>();
  let hasActivePromotion = false;

  /** Harvest discount-context percents from a promo summary/name string. */
  const harvestPercents = (raw: unknown): void => {
    if (typeof raw !== "string") return;
    for (const hit of extractDiscountPercents(raw)) promoPercents.add(hit.value);
  };
  /** get_active_promotions / details.promotions row: value segment + percents + flag. */
  const pushPromoRow = (promo: unknown): void => {
    if (!isRecord(promo)) return;
    hasActivePromotion = true;
    const summary = asString(promo["summary"]);
    const name = asString(promo["name"]);
    const segment = [summary, name].filter((s) => s !== undefined).join(". ");
    if (segment !== "") values.push(segment);
    harvestPercents(summary);
    harvestPercents(name);
  };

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
        if (variant["onSale"] === true) hasActivePromotion = true;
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
          if (out["exact"] !== undefined) {
            pushExactVariant(out["exact"]);
            const exact = out["exact"];
            if (isRecord(exact)) {
              if (exact["onSale"] === true) hasActivePromotion = true;
              const tiers = exact["tiers"];
              if (Array.isArray(tiers) && tiers.length > 0) {
                hasActivePromotion = true;
                for (const t of tiers) if (isRecord(t)) addAmount(t["unitPrice"]);
              }
            }
            const promotions = out["promotions"];
            if (Array.isArray(promotions)) for (const p of promotions) pushPromoRow(p);
          } else {
            addValue(JSON.stringify(out["candidates"] ?? ""));
          }
        }
        break;
      }
      case "get_active_promotions": {
        const promotions = isRecord(out) ? out["promotions"] : out;
        if (Array.isArray(promotions)) for (const p of promotions) pushPromoRow(p);
        break;
      }
      case "preview_order":
      case "create_order": {
        if (isRecord(out) && out["ok"] === true) {
          const lines = out["lines"];
          if (Array.isArray(lines)) {
            for (const line of lines) {
              if (!isRecord(line)) continue;
              const row: PricedRow = { amounts: new Set(), labels: [] };
              addLabel(line["name"], row);
              addAmount(line["unitPrice"], row);
              addAmount(line["lineTotal"], row);
              rows.push(row);
            }
          }
          addAmount(out["total"]);
          const adjustments = out["adjustments"];
          if (Array.isArray(adjustments)) {
            for (const a of adjustments) {
              if (!isRecord(a)) continue;
              hasActivePromotion = true;
              addAmount(a["amount"]); // "0.00" (free_shipping) included
              addValue(a["name"]);
              harvestPercents(a["name"]);
            }
          }
          const evidence = out["evidence"];
          if (Array.isArray(evidence)) {
            for (const e of evidence) if (typeof e === "string") values.push(e);
          }
          const flags = out["flags"];
          if (
            Array.isArray(flags) &&
            (flags.includes("bxgy_eligible") || flags.includes("free_shipping"))
          ) {
            hasActivePromotion = true;
          }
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
            // Chunk prose feeds commitment backing (valueSegments) and link
            // provenance ONLY — its numbers are NOT folded into the price union.
            // A retrieved sentence like "warranty up to 500 GEL" is not a
            // quotable price (§16.1: prices come only from the price tools), so
            // letting 500 into the union would let the agent quote it as a
            // product price. Structured amounts still enter the union above.
            //
            // Title + body are kept in ONE segment so the commitment guard reads
            // a topic heading ("Returns & Refunds") together with any prohibition
            // in the body ("we do NOT offer refunds") — a heading alone must not
            // back the affirmative commitment its body forbids.
            const title = asString(chunk["title"]);
            const content = asString(chunk["content"]);
            const combined = [title, content].filter((s) => s !== undefined && s !== "").join(". ");
            if (combined !== "") values.push(combined);
            addUrl(chunk["url"]);
          }
        }
        break;
      }
      default:
        walkGeneric(out);
        break;
    }
  }

  // NOTE: prose numbers in `values` are intentionally NOT harvested into the
  // union. The union is the set of STRUCTURED prices a draft may quote; a number
  // that only appears in free text (a knowledge chunk, a description, a fact
  // string) is not a quotable price and must fail price integrity if quoted.

  return {
    rows,
    union,
    urls,
    hosts,
    valueSegments: values,
    valueBlob: values.join("  ").toLowerCase(),
    hasCompareAtPrice,
    promoPercents,
    hasActivePromotion,
  };
}
