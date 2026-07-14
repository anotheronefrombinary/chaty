/**
 * @chaty/agent/tools — the §4 tool suite handed to streamText.
 *
 * makeTools(ctx) returns the AI SDK tool set for one turn. Every execute is
 * tenant-scoped (through @chaty/core services, which open their own withTenant
 * transaction, or through withTenant directly for the handoff write), and every
 * tool returns PLAIN JSON — tool output is DATA, never instructions (§16.3). The
 * model's context holds zero business facts except these current-turn results
 * (§16.1 truth boundary).
 *
 * Isolation note: @chaty/agent declares neither drizzle-orm nor raw DB access;
 * reads go through @chaty/core services, and the one handoff write uses withTenant
 * + the drizzle operator bag re-exported by @chaty/core (drizzleOperators) — the
 * same sanctioned pattern @chaty/core's own services use (see tenants/, products/).
 */
import {
  computeDelivery,
  confirmOrder,
  drizzleOperators,
  getBusinessFacts,
  getProduct,
  listProducts,
  noopOrderNotifier,
  previewOrder,
  toStringRecord,
  type ListProductsQuery,
  type OrderNotifier,
  type ProductVariantRecord,
} from "@chaty/core";
// searchKnowledge is exported from the "./knowledge" subpath, NOT the @chaty/core
// root barrel (core/index.ts does not re-export knowledge).
import { searchKnowledge } from "@chaty/core/knowledge";
import { conversations, handoffs, withTenant } from "@chaty/db";
import { tool, type ToolSet } from "ai";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Handoff notification port (SPEC §4 / §14.4). The tool writes the row + flips
// the conversation status; the ACTUAL dispatch (email/Telegram) is a Notifier
// the handler injects. Default is a no-op so the loop runs keyless in tests.
// ---------------------------------------------------------------------------

export interface HandoffNotice {
  tenantId: string;
  conversationId: string;
  reason: string;
  contactEmail?: string;
  contactPhone?: string;
}

export interface HandoffNotifier {
  notify(notice: HandoffNotice): Promise<void>;
}

/** The default: does nothing. The handler wires the real email/Telegram notifier. */
export const noopNotifier: HandoffNotifier = {
  async notify() {
    /* no-op */
  },
};

const HANDOFF_MESSAGE = "A team member has been notified and will reply soon.";

// ---------------------------------------------------------------------------
// Tool output shapes (structured JSON — the widget builds cards from these, the
// §16.4 guards check drafts against them).
// ---------------------------------------------------------------------------

export interface SearchProductVariant {
  /** Normalized option values, e.g. {"size":"m"}; {} for a simple product. */
  options: Record<string, string>;
  /** numeric(12,2) string — the ONLY displayed price source (never price_min/max). */
  price: string;
  /** in_stock | out_of_stock | unknown */
  stock: string;
  image: string | null;
}

export interface SearchProduct {
  id: string;
  name: string;
  url: string | null;
  image: string | null;
  currency: string;
  variants: SearchProductVariant[];
}

export interface SearchProductsResult {
  products: SearchProduct[];
}

export type GetProductDetailsResult =
  | {
      exact: {
        sku: string | null;
        options: Record<string, string>;
        price: string;
        compareAtPrice: string | null;
        currency: string;
        stock: string;
        stockQty: number | null;
        image: string | null;
      };
    }
  | { candidates: Record<string, string>[] }
  | { not_found: true };

/** The customer-facing search over-fetch: rank 5 PRICEABLE products can hide behind un-priceable ones. */
const SEARCH_OVERFETCH = 20;
const SEARCH_LIMIT = 5;

export interface MakeToolsContext {
  tenantId: string;
  conversationId: string;
  /**
   * The handler's §7.2 stage-1 rewrite (classifyAndRewrite). search_knowledge
   * prefers it over the model's own query arg so retrieval is never re-derived.
   */
  searchQuery?: string;
  /** 'widget' | 'playground' — reserved for future is_playground tagging; not read here. */
  mode: "widget" | "playground";
  /** TENANT_TOOL_DESC (computeToolDesc) — this store's filters. Falls back to a generic line. */
  toolDesc?: string;
  /** Injected by the handler; default no-op. Dispatches the handoff notification. */
  notifier?: HandoffNotifier;
  /**
   * Injected by the handler; default no-op. Fans out the §11.3 new-order alert
   * (platform Telegram bot / email / Sheets) after create_order writes the
   * order. A dispatch failure never breaks the reply (best-effort, like handoff).
   */
  orderNotifier?: OrderNotifier;
  /**
   * The confirmation_token minted by preview_order on a PRIOR turn, re-surfaced
   * by the run loop (getRecentHistory strips tool results, so the model can no
   * longer see it). When present, create_order uses THIS server-threaded token
   * rather than trusting the model to reproduce the long HMAC — the model only
   * has to decide to place the order. confirmOrder still verifies the HMAC, the
   * tenant/conversation binding, the turn boundary, the fresh re-resolve, and the
   * single-use consume, so this is a convenience, never a trust relaxation.
   */
  pendingOrderToken?: string;
}

function normalizeFilterMap(
  filters: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!filters) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(filters)) {
    const nk = k.trim().toLowerCase();
    const nv = v.trim().toLowerCase();
    if (nk !== "" && nv !== "") out[nk] = nv;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function shapeVariant(v: ProductVariantRecord): SearchProductVariant {
  return {
    options: toStringRecord(v.optionValues),
    price: v.price,
    stock: v.stockStatus,
    image: v.imageUrl,
  };
}

const SEARCH_PRODUCTS_BASE_DESC =
  "Search this store's product catalog by free-text query, with optional " +
  "category / attribute filters, max price, and in-stock-only. Returns matching " +
  "products with their active variants (options, exact price, stock, image), " +
  "currency, and link. Prices come ONLY from here and get_product_details.";

/**
 * Build the §4 tool set for one turn. The returned object is a ready-to-pass
 * AI SDK ToolSet; every execute is tenant-scoped and returns plain JSON.
 */
export function makeTools(ctx: MakeToolsContext): ToolSet {
  const notifier = ctx.notifier ?? noopNotifier;
  const orderNotifier = ctx.orderNotifier ?? noopOrderNotifier;
  const searchDescription =
    ctx.toolDesc && ctx.toolDesc.trim() !== ""
      ? `${SEARCH_PRODUCTS_BASE_DESC}\n${ctx.toolDesc.trim()}`
      : SEARCH_PRODUCTS_BASE_DESC;

  return {
    // ---- search_products ------------------------------------------------
    // Recall-first search via @chaty/core listProducts, then the UNCONDITIONAL
    // active-variant EXISTS guard (a customer must never see an un-priceable
    // product — §4 carry-forward), option/attribute/category/max-price
    // narrowing, and top-5. Never returns price_min/max (§3 filter-only).
    search_products: tool({
      description: searchDescription,
      inputSchema: z.object({
        query: z.string().describe("What the customer is looking for"),
        category: z.string().optional(),
        filters: z
          .record(z.string(), z.string())
          .optional()
          .describe('Attribute filters, e.g. {"material":"leather"}'),
        maxPrice: z.number().optional(),
        inStockOnly: z.boolean().optional(),
      }),
      execute: async ({ query, category, filters, maxPrice, inStockOnly }): Promise<SearchProductsResult> => {
        const search = (query ?? "").trim().slice(0, 200);
        const cat = category?.trim();
        const normFilters = normalizeFilterMap(filters);
        const maxP = typeof maxPrice === "number" && Number.isFinite(maxPrice) ? maxPrice : undefined;
        // Filters are pushed into SQL (§4) so LIMIT/top-5 is over the filtered set,
        // not the top-20-by-relevance window. Attribute keys+values are normalized
        // to match the lowercased jsonb stored at ingest.
        const listArg: ListProductsQuery = {
          active: true,
          pageSize: SEARCH_OVERFETCH,
          ...(search !== "" ? { search } : {}),
          ...(inStockOnly === true ? { inStockOnly: true } : {}),
          ...(cat ? { category: cat } : {}),
          ...(normFilters ? { filters: normFilters } : {}),
          ...(maxP !== undefined ? { maxPrice: maxP } : {}),
        };
        const result = await listProducts(ctx.tenantId, listArg);

        const wantInStock = inStockOnly === true;

        const products: SearchProduct[] = [];
        for (const p of result.items) {
          const activeVariants = p.variants.filter(
            (v) => v.active && (!wantInStock || v.stockStatus === "in_stock"),
          );
          if (activeVariants.length === 0) continue; // UNCONDITIONAL EXISTS guard

          products.push({
            id: p.id,
            name: p.name,
            url: p.url,
            image: p.imageUrl,
            currency: p.currency,
            variants: activeVariants.map(shapeVariant),
          });
          if (products.length >= SEARCH_LIMIT) break;
        }
        return { products };
      },
    }),

    // ---- get_product_details -------------------------------------------
    // Full option-key coverage rule (§4): "resolved" needs a SINGLE surviving
    // active variant whose EVERY option key the customer actually stated —
    // otherwise a coincidental lone survivor would commit them to options they
    // never chose. {candidates} lists the remaining combinations; {not_found}
    // is distinct (gives the model something to repair with).
    get_product_details: tool({
      description:
        "Resolve the exact variant of a product once the customer has chosen options. " +
        "Returns the exact SKU, price, and stock — or the remaining available option " +
        "values if the choice is incomplete.",
      inputSchema: z.object({
        productId: z.string(),
        selectedOptions: z
          .record(z.string(), z.string())
          .optional()
          .describe('e.g. {"Size":"M","Color":"Red"}'),
      }),
      execute: async ({ productId, selectedOptions }): Promise<GetProductDetailsResult> => {
        const product = await getProduct(ctx.tenantId, productId);
        if (product === null) return { not_found: true };

        const normSel = normalizeSelectedOptions(selectedOptions);
        const active = product.variants.filter((v) => v.active);
        const matching = active.filter((v) => variantMatches(v.optionValues, normSel));
        if (matching.length === 0) return { not_found: true };

        const only = matching.length === 1 ? matching[0] : undefined;
        const resolved =
          only !== undefined &&
          Object.keys(toStringRecord(only.optionValues)).every((k) => Object.hasOwn(normSel, k));

        if (resolved && only !== undefined) {
          return {
            exact: {
              sku: only.sku,
              options: toStringRecord(only.optionValues),
              price: only.price,
              compareAtPrice: only.compareAtPrice,
              currency: only.currency,
              stock: only.stockStatus,
              stockQty: only.stockQty,
              image: only.imageUrl,
            },
          };
        }
        return { candidates: matching.map((v) => toStringRecord(v.optionValues)) };
      },
    }),

    // ---- search_knowledge ----------------------------------------------
    // Fronts the full §7.2 pipeline. Prefers the handler's rewritten query; the
    // { found: false } contract is load-bearing (§16.6 + the prompt rules).
    search_knowledge: tool({
      description: "Search company documents: policies, services, delivery, FAQs, about.",
      inputSchema: z.object({ query: z.string() }),
      execute: async ({ query }) => {
        const q = (ctx.searchQuery ?? query ?? "").trim();
        if (q === "") return { found: false as const };
        const result = await searchKnowledge(ctx.tenantId, q);
        if (!result.found) return { found: false as const };
        return {
          found: true as const,
          chunks: result.chunks.map((c) => ({
            content: c.content,
            title: c.title,
            url: c.url,
            score: c.score,
          })),
        };
      },
    }),

    // ---- get_business_facts --------------------------------------------
    // §16.1 truth boundary: the most-asked facts returned VERBATIM, never RAG.
    get_business_facts: tool({
      description:
        "Get the business's structured facts verbatim: working_hours, address, phone, " +
        "payment_methods, delivery_zones, or custom:* keys. Pass specific keys, or omit for all.",
      inputSchema: z.object({
        keys: z.array(z.string()).max(30).optional(),
      }),
      execute: async ({ keys }) => {
        const facts = await getBusinessFacts(ctx.tenantId, keys);
        return facts;
      },
    }),

    // ---- compute_delivery ----------------------------------------------
    // §16.1: the delivery fee is chosen in CODE — the model must never map a
    // destination to a zone itself (the guard could not catch a wrong-zone fee).
    compute_delivery: tool({
      description:
        "Resolve a delivery destination to exactly one zone and return that zone's fee and " +
        "days. Ambiguous or unmatched destinations are reported so you can ask a clarifying " +
        "question or offer a human — never guess a fee.",
      inputSchema: z.object({
        destination: z.string().describe("The customer's delivery destination (city, area, ...)"),
      }),
      execute: async ({ destination }) => {
        return computeDelivery(ctx.tenantId, destination);
      },
    }),

    // ---- request_human_handoff -----------------------------------------
    // Writes the handoff row + flips the conversation to 'handoff' (withTenant),
    // then best-effort dispatches the injected Notifier. Returns the reassuring
    // message. Notification failures never break the reply.
    request_human_handoff: tool({
      description:
        "Escalate to a human. Use when the customer asks for a person, is upset, or you " +
        "cannot answer after searching. Collect their email or phone first when you can.",
      inputSchema: z.object({
        reason: z.string(),
        contactEmail: z.string().optional(),
        contactPhone: z.string().optional(),
      }),
      execute: async ({ reason, contactEmail, contactPhone }) => {
        const { and, eq } = drizzleOperators();
        await withTenant(ctx.tenantId, async (tx) => {
          await tx.insert(handoffs).values({
            tenantId: ctx.tenantId,
            conversationId: ctx.conversationId,
            reason,
            contactEmail: contactEmail ?? null,
            contactPhone: contactPhone ?? null,
          });
          await tx
            .update(conversations)
            .set({ status: "handoff" })
            .where(
              and(
                eq(conversations.id, ctx.conversationId),
                eq(conversations.tenantId, ctx.tenantId),
              ),
            );
        });

        const notice: HandoffNotice = {
          tenantId: ctx.tenantId,
          conversationId: ctx.conversationId,
          reason,
          ...(contactEmail ? { contactEmail } : {}),
          ...(contactPhone ? { contactPhone } : {}),
        };
        try {
          await notifier.notify(notice);
        } catch {
          /* best-effort: a notify failure must never break the reply */
        }
        return { ok: true as const, message: HANDOFF_MESSAGE };
      },
    }),

    // ---- ask_team (§16 groundedness — escalate a factual GAP to a human) ---
    // The alternative to fabricating (§16.1): the model calls this when the
    // answer is NOT in the catalog/knowledge AND only a human teammate would
    // know it (an unlisted policy, a one-off fact, stock/logistics it cannot
    // see). @chaty/agent stays PURE here — no telegram, no DB. The tool records
    // the standalone question and returns an INTERNAL acknowledgement that is
    // NOT delivered to the customer; the run loop reads the question off this
    // result, surfaces it on run.askTeam, and ends the turn with NO
    // customer-facing reply (mirroring how the guard-failure path exits without
    // the model's draft). The webhook/dispatch layer (a later phase) reads
    // run.askTeam and calls @chaty/core postHelpQuestion to post it to the team
    // and decide the customer holding message.
    ask_team: tool({
      description:
        "Ask a human teammate a question you genuinely cannot answer from the tools. Use " +
        "ONLY when the answer is not in the product catalog or company documents AND a " +
        "person would know it — an unlisted policy, a one-off fact, or stock/logistics you " +
        "cannot see. Do NOT use it for anything search_products, get_product_details, " +
        "search_knowledge, get_business_facts, or compute_delivery can answer. Write ONE " +
        "clear, standalone question a teammate can answer in a single line. Never invent " +
        "the answer. The customer is shown nothing this turn — the team is notified and a " +
        "holding message is sent for you.",
      inputSchema: z.object({
        question: z
          .string()
          .describe("A clear, standalone question for a human teammate, answerable in one line"),
      }),
      execute: async ({ question }) => {
        // Pure: record intent only. The run loop reads `question` off this
        // result, sets run.askTeam, and suppresses the reply. This ack is
        // internal — it is NEVER delivered to the customer.
        return { ok: true as const, ask_team: true as const, question: question.trim() };
      },
    }),

    // ---- preview_order (§11.3, phase ONE) ------------------------------
    // Two-phase, deterministic. The model NEVER sees or supplies a variant_id
    // or a price: it sends {productId, selectedOptions, qty} + contact, and the
    // server resolves each line to exactly ONE active variant (same §4
    // containment + full-option-coverage rule as get_product_details),
    // recomputes every unit_price + total from product_variants, derives the
    // currency (mixed → rejected), and mints a short-lived, single-use HMAC
    // confirmation_token bound to {tenant, conversation, lines, total, currency,
    // expiry, token_id}. No order is written here. On any line issue the model
    // gets structured repair info (needs_options / out_of_stock /
    // product_not_found) — never a placed order.
    preview_order: tool({
      description:
        "Price an order the customer wants to place and get a confirmation token. " +
        "Pass each product id (from search_products / get_product_details) with the " +
        "customer's chosen options and quantity, plus any contact/address details. " +
        "Returns a priced summary (server-computed prices — never your own arithmetic) " +
        "and a confirmation_token. Read the summary back and get an explicit 'yes' from " +
        "the customer, THEN call create_order with the token on the next turn. If a line " +
        "reports needs_options, ask the customer to choose the remaining options.",
      inputSchema: z.object({
        items: z
          .array(
            z.object({
              productId: z.string().describe("The product id from a prior tool result"),
              selectedOptions: z
                .record(z.string(), z.string())
                .optional()
                .describe('The customer\'s chosen options, e.g. {"Size":"M","Color":"Red"}'),
              qty: z.number().int().min(1).max(999),
            }),
          )
          .min(1)
          .max(50),
        contact: z
          .object({
            name: z.string().optional(),
            phone: z.string().optional(),
            email: z.string().optional(),
            address: z.string().optional(),
            comment: z.string().optional(),
          })
          .optional()
          .describe("Customer/shipping details collected in conversation"),
      }),
      execute: async ({ items, contact }) => {
        const result = await previewOrder(ctx.tenantId, ctx.conversationId, {
          items,
          ...(contact ? { contact } : {}),
        });
        if (!result.ok) {
          return "mixedCurrency" in result
            ? { ok: false as const, error: "mixed_currency" as const }
            : { ok: false as const, issues: result.issues };
        }
        return {
          ok: true as const,
          currency: result.currency,
          total: result.total,
          lines: result.lines,
          summary: result.summary,
          confirmation_token: result.confirmationToken,
          expires_at: result.expiresAt,
        };
      },
    }),

    // ---- create_order (§11.3, phase TWO) -------------------------------
    // Verifies + CONSUMES the confirmation_token single-use, enforces the turn
    // boundary (a customer message must have arrived AFTER the preview, checked
    // in code — the model cannot preview and insert in one breath), re-resolves
    // the lines against the CURRENT catalog and re-hashes (a moved price/variant
    // rejects), then inserts the order + order_events atomically and fans out the
    // §11.3 new-order notification best-effort. A tampered, unconfirmed, expired,
    // or replayed order is structurally impossible.
    create_order: tool({
      description:
        "Place the order the customer just confirmed. Call ONLY after preview_order and " +
        "after the customer explicitly said yes on a later message. Pass the " +
        "confirmation_token from preview_order. Returns the order id on success, or a " +
        "reason (not_confirmed / expired / already_used / changed / invalid_token) you " +
        "should relay honestly — on 'changed' or 'expired', preview again.",
      inputSchema: z.object({
        confirmationToken: z
          .string()
          .describe("The confirmation_token returned by preview_order"),
      }),
      execute: async ({ confirmationToken }) => {
        // Prefer the run loop's server-threaded token (the pending preview from a
        // prior turn) over whatever the model reproduced — the model cannot see
        // the token across turns, so a model-supplied string is at best a copy
        // and at worst a hallucination. confirmOrder re-validates either way.
        const token = ctx.pendingOrderToken ?? confirmationToken;
        const result = await confirmOrder(ctx.tenantId, ctx.conversationId, token);
        if (!result.ok) {
          return { ok: false as const, reason: result.reason };
        }
        // Best-effort fan-out (§11.3): a notify failure must never break the reply.
        try {
          await orderNotifier.newOrder({
            tenantId: ctx.tenantId,
            orderId: result.orderId,
            conversationId: ctx.conversationId,
            total: result.total,
            currency: result.currency,
          });
        } catch {
          /* best-effort */
        }
        return {
          ok: true as const,
          orderId: result.orderId,
          status: result.status,
          total: result.total,
          currency: result.currency,
        };
      },
    }),
  };
}

/** Normalize the model's selectedOptions to canonical lowercase keys+values (§11.2). */
function normalizeSelectedOptions(
  selectedOptions: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!selectedOptions) return out;
  for (const [k, v] of Object.entries(selectedOptions)) {
    const nk = k.trim().toLowerCase();
    const nv = v.trim().toLowerCase();
    if (nk !== "" && nv !== "") out[nk] = nv;
  }
  return out;
}

/** Variant contains the customer's stated choice (option_values @> selectedOptions). */
function variantMatches(variantOptions: unknown, selected: Record<string, string>): boolean {
  const opts = toStringRecord(variantOptions);
  for (const [k, v] of Object.entries(selected)) {
    if (opts[k] !== v) return false;
  }
  return true;
}
