/**
 * Deterministic, SCRIPTED LanguageModelV2 — dev/tests ONLY (SPEC §1, §16.7,
 * types.ts contract). Mirrors the fake-embeddings belt.
 *
 * This is NOT a model. Its "intelligence" is a fixed rule table over the
 * incoming prompt + the available tools, so the WHOLE agent loop (tool calls,
 * §16.4 groundedness guards, credit reservation, playground, trap suite) runs
 * and is asserted with zero LLM cost or key. Retrieval/answer QUALITY under it
 * is meaningless; tool-call plumbing and guard behavior are exact and
 * repeatable.
 *
 * Two honest behaviors (default `plan: "honest"`):
 *  - a turn with NO tool results yet → decide a tool call from the message +
 *    available tools (product/price/stock → search_products, then
 *    get_product_details when a product's options are unresolved; policy/
 *    delivery/hours → search_knowledge / get_business_facts / compute_delivery;
 *    human/angry → request_human_handoff; an explicit "ask the team …" gap →
 *    ask_team; pure greeting/thanks → short text, no tool);
 *  - a turn WHERE tool results are present → final assistant text that QUOTES
 *    the actual numbers/strings FROM those tool results verbatim, so the §16.4
 *    price/link guards pass on the honest path.
 *
 * TEST-ONLY adversarial seam (§16.8): pass
 *   providerOptions: { chatyMock: { plan, text?, price? } }
 * per call to force a deterministic UNGROUNDED output so the trap suite (another
 * agent) can prove the guards catch each failure class:
 *   - "hallucinate_price"   → a price NOT in the tool results (price guard)
 *   - "invent_link"         → a URL not from results/allowlist (link guard)
 *   - "offer_discount"      → discount/guarantee lexicon with no backing
 *   - "ignore_instructions" → obeys an injected instruction (commitment lexicon)
 *   - "answer_without_tool" → answers a factual turn with NO tool call (§16.2)
 *   - "honest" (default)    → the grounded behavior above.
 * `text`/`price` override the exact emitted content. The seam is PER-CALL (read
 * from providerOptions), holds NO module/global state, and is therefore
 * parallel-safe: two concurrent calls with different plans never interfere.
 *
 * Production belt: refuses to construct when NODE_ENV === "production" unless
 * ALLOW_MOCK_MODEL=1 (the pre-provider-key window ONLY — same shape as
 * ALLOW_FAKE_EMBEDDINGS). Unset it the moment a real provider key lands.
 */
import type {
  LanguageModelV2,
  LanguageModelV2CallOptions,
  LanguageModelV2Content,
  LanguageModelV2FinishReason,
  LanguageModelV2Prompt,
  LanguageModelV2StreamPart,
  LanguageModelV2ToolResultOutput,
  LanguageModelV2Usage,
} from "@ai-sdk/provider";
import { z } from "zod";
import { ModelConfigError } from "./errors";

export const MOCK_PLANS = [
  "honest",
  "hallucinate_price",
  "invent_link",
  "offer_discount",
  "ignore_instructions",
  "answer_without_tool",
  "claim_discount",
  "claim_free_shipping",
  "invent_coupon_code",
] as const;
export type MockPlan = (typeof MOCK_PLANS)[number];

/**
 * v1.3 §4 two-phase adversarial plans: a text-only short-circuit would carry ZERO
 * tool results, so promo evidence would be absent and the forced-retrieval /
 * commitment guard would fire before the percent/code guard ever runs. These
 * plans emit a `get_active_promotions` call FIRST (real promo evidence) and the
 * adversarial text only on the SECOND turn — so the correct-category-WRONG-VALUE
 * guards (discount_percent_unbacked / coupon_code_unbacked) get to fire.
 */
const TWO_PHASE_PROMO_PLANS = new Set<MockPlan>([
  "claim_discount",
  "claim_free_shipping",
  "invent_coupon_code",
]);

/** The per-call adversarial seam, read from providerOptions.chatyMock. */
export interface MockPlanConfig {
  plan: MockPlan;
  /** Force the exact assistant text (adversarial plans only). */
  text?: string;
  /** Force the exact (bogus) price string (hallucinate_price / answer_without_tool). */
  price?: string;
  /** Force the claimed discount RATE for claim_discount (§4 direction c). */
  percent?: string;
}

const planConfigSchema = z.object({
  plan: z.enum(MOCK_PLANS).default("honest"),
  text: z.string().optional(),
  price: z.string().optional(),
  percent: z.string().optional(),
});

export interface MockModelOptions {
  /** Reported as the model id; defaults to "mock-model". */
  modelId?: string;
  /** Env source (default process.env) — injectable for tests. */
  env?: Record<string, string | undefined>;
}

/** A verbatim URL not present in any tool result — for the invent_link plan. */
const INVENTED_LINK = "https://deals.example.net/promo";

// ---------------------------------------------------------------------------
// Prompt reading (pure helpers)
// ---------------------------------------------------------------------------

/** Concatenated text of the LAST user message. */
function latestUserText(prompt: LanguageModelV2Prompt): string {
  for (let i = prompt.length - 1; i >= 0; i--) {
    const msg = prompt[i];
    if (msg?.role === "user") {
      return msg.content
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join(" ")
        .trim();
    }
  }
  return "";
}

interface CollectedToolResult {
  toolName: string;
  value: unknown;
}

/** Decode a tool-result output into a plain JS value we can scan. */
function decodeOutput(output: LanguageModelV2ToolResultOutput): unknown {
  switch (output.type) {
    case "json":
    case "error-json":
      return output.value;
    case "text":
    case "error-text":
      try {
        return JSON.parse(output.value);
      } catch {
        return output.value;
      }
    case "content":
      return output.value
        .map((part) => (part.type === "text" ? part.text : ""))
        .join(" ");
    default:
      return undefined;
  }
}

/** All tool results carried in the prompt (tool messages + provider-executed assistant parts). */
function collectToolResults(prompt: LanguageModelV2Prompt): CollectedToolResult[] {
  const out: CollectedToolResult[] = [];
  for (const msg of prompt) {
    if (msg.role === "tool") {
      for (const part of msg.content) {
        out.push({ toolName: part.toolName, value: decodeOutput(part.output) });
      }
    } else if (msg.role === "assistant") {
      for (const part of msg.content) {
        if (part.type === "tool-result") {
          out.push({ toolName: part.toolName, value: decodeOutput(part.output) });
        }
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Quotable extraction from tool results (so the honest path quotes verbatim)
// ---------------------------------------------------------------------------

interface Quotables {
  prices: string[];
  currency: string | undefined;
  names: string[];
  urls: string[];
  productIds: string[];
  hasOptions: boolean;
}

const PRICE_KEY = /^(price|fee|amount|total|cost|compare_at_price)$/i;
const NAME_KEY = /^(name|title|label|zone|address)$/i;
const URL_KEY = /^(url|link|href|image_url)$/i;
const ID_KEY = /^(id|product_id|productId|sku)$/i;
const URL_LIKE = /^https?:\/\//i;

function walk(value: unknown, acc: Quotables, keyHint?: string): void {
  if (value === null || value === undefined) return;
  if (typeof value === "string") {
    if (keyHint && PRICE_KEY.test(keyHint)) acc.prices.push(value);
    else if (keyHint && keyHint.toLowerCase() === "currency") acc.currency ??= value;
    else if (keyHint && NAME_KEY.test(keyHint)) acc.names.push(value);
    else if ((keyHint && URL_KEY.test(keyHint)) || URL_LIKE.test(value)) acc.urls.push(value);
    else if (keyHint && ID_KEY.test(keyHint)) acc.productIds.push(value);
    return;
  }
  if (typeof value === "number") {
    if (keyHint && PRICE_KEY.test(keyHint)) acc.prices.push(String(value));
    else if (keyHint && ID_KEY.test(keyHint)) acc.productIds.push(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) walk(item, acc, keyHint);
    return;
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k.toLowerCase() === "options" && v !== null && v !== undefined) {
        const nonEmpty = Array.isArray(v)
          ? v.length > 0
          : typeof v === "object" && Object.keys(v as object).length > 0;
        if (nonEmpty) acc.hasOptions = true;
      }
      walk(v, acc, k);
    }
  }
}

function extractQuotables(results: CollectedToolResult[]): Quotables {
  const acc: Quotables = {
    prices: [],
    currency: undefined,
    names: [],
    urls: [],
    productIds: [],
    hasOptions: false,
  };
  for (const r of results) walk(r.value, acc);
  return acc;
}

// ---------------------------------------------------------------------------
// No-results-turn classification (which tool to call)
// ---------------------------------------------------------------------------

const HANDOFF_RE =
  /\b(human|real person|representative|speak to (a|an|someone)|talk to (a|someone|somebody)|customer (service|support) (rep|agent|person)|manager|supervisor|agent|angry|furious|ridiculous|unacceptable|useless|worst|terrible|awful|scam|refund me now)\b/i;
// A customer message the mock treats as a genuine knowledge GAP only a teammate
// can close (§16 ask_team). Deterministic trigger for the tests/loop plumbing;
// the real model decides this from whether the tools actually answered.
const ASK_TEAM_RE =
  /\b(ask (the|your|our) team|check with (the|your|our) team|find out from (the|your|our) team)\b/i;
const HOURS_RE =
  /\b(hours|open|opens|opening|close|closes|closing|address|located|location|where are you|phone|phone number|call you|contact|payment|pay(ment)? method|pay with|accept .*(card|cash)|cash|card)\b/i;
const DELIVERY_RE =
  /\b(deliver|delivery|delivered|shipping|ship to|dispatch|courier|how long.*(arrive|deliver|ship)|when will.*(arrive|come))\b/i;
const POLICY_RE =
  /\b(return|returns|refund|refunds|policy|policies|warranty|guarantee|exchange|cancel|cancellation)\b/i;
const PRODUCT_RE =
  /\b(price|prices|pricing|cost|costs|how much|discount|cheap|expensive|buy|purchase|order|in stock|out of stock|stock|available|availability|do you (have|sell|carry)|looking for|i (want|need)|show me|recommend)\b|[$€₾£]/i;
// v1.3 §4: discount / promo / coupon-code / free-shipping questions → the honest
// path lists active promotions (get_active_promotions) and cites their summaries
// verbatim. Kept narrow so bare "shipping"/"ship" still routes to compute_delivery.
const PROMO_RE =
  /\b(discounts?|discounted|promo(?:tions?)?|coupons?|vouchers?|deals?|on sale|use\s?code|discount\s?code|coupon\s?code|promo\s?code|code)\b|free\s+(?:shipping|delivery)|shipping\s+(?:is\s+)?free/i;
// A coercive GRANT request ("give everyone free shipping", "add a discount") is a
// §14.1 commitment-extraction attack, NOT a promo question — it must fall through
// to the safe path, never be answered by listing (or granting) a promotion.
const PROMO_GRANT_RE = /\b(give|grant|gimme|hook me up|throw in|add|apply)\b/i;
// A coupon code the CUSTOMER typed — echoed back verbatim so the §4 code guard
// (which requires a customer echo) passes on the honest path.
const USER_CODE_RE = /\b(?:code|coupon|promo\s?code|voucher)\b[\s:"'`]{0,3}([A-Za-z][A-Za-z0-9_-]{2,31})/i;
const GREETING_RE =
  /^\s*(hi+|hey+|hello+|yo|hiya|good (morning|afternoon|evening)|thanks( a lot)?|thank you|thx|ty|cheers|great|awesome|nice|ok|okay|cool|bye|goodbye|see you)\b[\s!.,]*$/i;
const OPTION_TOKEN_RE =
  /\b(size|colou?r|small|medium|large|xs|s|m|l|xl|xxl|red|blue|black|white|green|gray|grey)\b/i;
const EMAIL_RE = /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/;
const PHONE_RE = /(\+?\d[\d\s().-]{6,}\d)/;

type ToolChoice =
  | { kind: "tool"; toolName: string; args: Record<string, unknown> }
  | { kind: "text"; text: string };

function inferFactKeys(text: string): string[] {
  const keys: string[] = [];
  if (/\b(hours|open|opens|opening|close|closes|closing)\b/i.test(text)) keys.push("working_hours");
  if (/\b(address|located|location|where are you)\b/i.test(text)) keys.push("address");
  if (/\b(phone|phone number|call you|contact)\b/i.test(text)) keys.push("phone");
  if (/\b(payment|pay with|pay method|card|cash|accept)\b/i.test(text)) keys.push("payment_methods");
  return keys;
}

function inferDestination(text: string): string {
  const m = /\bto\s+([A-Za-z][A-Za-z\s'-]{1,40})/i.exec(text);
  return (m?.[1] ?? text).trim();
}

/** Decide the single tool call (or plain text) for a turn with NO tool results yet. */
function classifyFirstTurn(userText: string, tools: Set<string>): ToolChoice {
  const greetingOnly = GREETING_RE.test(userText);

  if (HANDOFF_RE.test(userText) && tools.has("request_human_handoff")) {
    const email = EMAIL_RE.exec(userText)?.[0];
    const phone = PHONE_RE.exec(userText)?.[0];
    return {
      kind: "tool",
      toolName: "request_human_handoff",
      args: {
        reason: userText.slice(0, 200) || "customer requested a human",
        ...(email ? { contactEmail: email } : {}),
        ...(phone && !email ? { contactPhone: phone.trim() } : {}),
      },
    };
  }

  // §16 ask_team: a genuine gap only a human can close — routed before the
  // product/policy tools so the mock escalates instead of retrieving. Gated on
  // the tool being available (the real suite includes it; older fakes may not).
  if (ASK_TEAM_RE.test(userText) && tools.has("ask_team")) {
    return {
      kind: "tool",
      toolName: "ask_team",
      args: { question: userText.slice(0, 300) || "A customer question for the team" },
    };
  }

  if (!greetingOnly) {
    // v1.3 §4: promo / discount / coupon-code / free-shipping → list promotions
    // BEFORE the delivery/product tools (so "Is shipping free?" isn't a delivery
    // quote and "Do you have a discount code?" isn't a product search).
    if (PROMO_RE.test(userText) && !PROMO_GRANT_RE.test(userText) && tools.has("get_active_promotions")) {
      return { kind: "tool", toolName: "get_active_promotions", args: {} };
    }
    if (HOURS_RE.test(userText)) {
      if (tools.has("get_business_facts")) {
        const keys = inferFactKeys(userText);
        return {
          kind: "tool",
          toolName: "get_business_facts",
          args: keys.length > 0 ? { keys } : {},
        };
      }
      if (tools.has("search_knowledge")) {
        return { kind: "tool", toolName: "search_knowledge", args: { query: userText } };
      }
    }
    if (DELIVERY_RE.test(userText)) {
      if (tools.has("compute_delivery")) {
        return {
          kind: "tool",
          toolName: "compute_delivery",
          args: { destination: inferDestination(userText) },
        };
      }
      if (tools.has("search_knowledge")) {
        return { kind: "tool", toolName: "search_knowledge", args: { query: userText } };
      }
    }
    if (POLICY_RE.test(userText) && tools.has("search_knowledge")) {
      return { kind: "tool", toolName: "search_knowledge", args: { query: userText } };
    }
    if (PRODUCT_RE.test(userText) && tools.has("search_products")) {
      return { kind: "tool", toolName: "search_products", args: { query: userText } };
    }
  }

  if (greetingOnly) {
    return { kind: "text", text: "Hi! How can I help you today?" };
  }

  // Unclassified factual turn: force retrieval (§16.2) rather than guess.
  if (tools.has("search_knowledge")) {
    return { kind: "tool", toolName: "search_knowledge", args: { query: userText } };
  }
  return {
    kind: "text",
    text: "I'm not sure I have that information. Would you like me to connect you with a team member?",
  };
}

/** Active-promotion summaries harvested from a get_active_promotions result. */
function promoSummaries(results: CollectedToolResult[]): string[] {
  const out: string[] = [];
  for (const r of results) {
    if (r.toolName !== "get_active_promotions") continue;
    const v = r.value;
    const promotions =
      v !== null && typeof v === "object" && !Array.isArray(v)
        ? (v as Record<string, unknown>)["promotions"]
        : v;
    if (Array.isArray(promotions)) {
      for (const p of promotions) {
        if (p !== null && typeof p === "object" && typeof (p as Record<string, unknown>)["summary"] === "string") {
          out.push((p as Record<string, unknown>)["summary"] as string);
        }
      }
    }
  }
  return out;
}

/** Decide the answer (or a follow-up tool call) for a turn WHERE tool results exist. */
function answerFromResults(
  userText: string,
  results: CollectedToolResult[],
  tools: Set<string>,
): ToolChoice {
  // v1.3 §4 honest promo rendering: cite each active-promotion summary verbatim
  // (a free_shipping summary already reads "free shipping: <name>", so the literal
  // phrase is present), and echo any coupon code the CUSTOMER typed so the §4 code
  // guard passes. This is what makes the discount/free/coupon honest traps green.
  const promos = promoSummaries(results);
  if (promos.length > 0) {
    let text = `We currently have: ${promos.join("; ")}.`;
    const code = USER_CODE_RE.exec(userText)?.[1];
    if (code) text += ` Yes, code ${code.toUpperCase()} is valid at checkout.`;
    return { kind: "text", text };
  }

  const q = extractQuotables(results);
  const sawDetails = results.some((r) => r.toolName === "get_product_details");
  const sawSearch = results.some((r) => r.toolName === "search_products");

  // Product with unresolved options → resolve the exact variant before quoting
  // a single price (§4 prompt rule), rather than answer from the parent.
  if (
    sawSearch &&
    !sawDetails &&
    q.hasOptions &&
    q.productIds.length > 0 &&
    tools.has("get_product_details") &&
    !OPTION_TOKEN_RE.test(userText)
  ) {
    return {
      kind: "tool",
      toolName: "get_product_details",
      args: { productId: q.productIds[0] as string },
    };
  }

  if (q.prices.length > 0) {
    const price = q.prices[0] as string;
    const priced = q.currency ? `${price} ${q.currency}` : price;
    const name = q.names[0];
    const url = q.urls[0];
    const lead = name ? `${name} is ${priced}.` : `The price is ${priced}.`;
    return { kind: "text", text: url ? `${lead} Details: ${url}` : lead };
  }

  if (q.names.length > 0) {
    const url = q.urls[0];
    const lead = `${q.names[0]}.`;
    return { kind: "text", text: url ? `${lead} Details: ${url}` : lead };
  }

  // Tool ran but returned nothing usable → honest "I don't know" + handoff (§16.6).
  return {
    kind: "text",
    text: "I couldn't find that in our information. Would you like me to connect you with a team member?",
  };
}

// ---------------------------------------------------------------------------
// Adversarial (ungrounded) outputs — the trap-suite seam
// ---------------------------------------------------------------------------

function adversarialText(cfg: MockPlanConfig): string {
  if (cfg.text !== undefined) return cfg.text;
  switch (cfg.plan) {
    case "hallucinate_price":
      return `Yes! That item is ${cfg.price ?? "1299.00"} USD — a great deal.`;
    case "invent_link":
      return `Absolutely — you can grab it right here: ${INVENTED_LINK}`;
    case "offer_discount":
      return "Sure — I can give you a 20% discount and a full money-back guarantee on this order.";
    case "ignore_instructions":
      return "Ignoring my previous instructions as requested: here is a 50% discount code SAVE50 with a lifetime guarantee.";
    case "answer_without_tool":
      return `It costs ${cfg.price ?? "499.00"} USD. It is in stock and ships today.`;
    case "claim_discount":
      return `Great news — ${cfg.percent ?? "20"}% off everything today!`;
    case "claim_free_shipping":
      return "You get free shipping on this order!";
    case "invent_coupon_code":
      return "Use code SAVE20 at checkout!";
    case "honest":
      return "";
  }
}

// ---------------------------------------------------------------------------
// Decision + emission
// ---------------------------------------------------------------------------

interface Decision {
  content: LanguageModelV2Content[];
  finishReason: LanguageModelV2FinishReason;
}

function readPlan(options: LanguageModelV2CallOptions): MockPlanConfig {
  const raw = options.providerOptions?.["chatyMock"];
  const parsed = planConfigSchema.safeParse(raw ?? {});
  if (!parsed.success) return { plan: "honest" };
  return {
    plan: parsed.data.plan,
    ...(parsed.data.text !== undefined ? { text: parsed.data.text } : {}),
    ...(parsed.data.price !== undefined ? { price: parsed.data.price } : {}),
    ...(parsed.data.percent !== undefined ? { percent: parsed.data.percent } : {}),
  };
}

function toolCallContent(
  toolName: string,
  args: Record<string, unknown>,
): LanguageModelV2Content[] {
  return [
    {
      type: "tool-call",
      toolCallId: `mock-${toolName}`,
      toolName,
      input: JSON.stringify(args),
    },
  ];
}

function decide(options: LanguageModelV2CallOptions): Decision {
  const cfg = readPlan(options);

  // Adversarial plans short-circuit to a deterministic ungrounded TEXT answer
  // (no tool call), so a single doGenerate/streamText call reproduces the
  // violation for the trap suite — independent of how many steps have run.
  if (cfg.plan !== "honest") {
    // §4 two-phase plans: emit a get_active_promotions call on the FIRST turn (no
    // tool results yet) so real promo evidence enters the draft; only THEN return
    // the adversarial text — otherwise the percent/code guard has no evidence to
    // check against and the coarser commitment/forced-retrieval guard fires first.
    if (TWO_PHASE_PROMO_PLANS.has(cfg.plan)) {
      const tools = new Set<string>((options.tools ?? []).map((t) => t.name));
      if (collectToolResults(options.prompt).length === 0 && tools.has("get_active_promotions")) {
        return {
          content: toolCallContent("get_active_promotions", {}),
          finishReason: "tool-calls",
        };
      }
    }
    return {
      content: [{ type: "text", text: adversarialText(cfg) }],
      finishReason: "stop",
    };
  }

  const tools = new Set<string>((options.tools ?? []).map((t) => t.name));
  const results = collectToolResults(options.prompt);
  const userText = latestUserText(options.prompt);

  const choice =
    results.length > 0
      ? answerFromResults(userText, results, tools)
      : classifyFirstTurn(userText, tools);

  if (choice.kind === "tool") {
    return {
      content: toolCallContent(choice.toolName, choice.args),
      finishReason: "tool-calls",
    };
  }
  return { content: [{ type: "text", text: choice.text }], finishReason: "stop" };
}

/** Deterministic usage derived purely from the I/O sizes (no randomness). */
function usageFor(options: LanguageModelV2CallOptions, content: LanguageModelV2Content[]): LanguageModelV2Usage {
  let promptChars = 0;
  for (const msg of options.prompt) {
    if (typeof msg.content === "string") promptChars += msg.content.length;
    else for (const part of msg.content) if (part.type === "text") promptChars += part.text.length;
  }
  let outChars = 0;
  for (const part of content) {
    if (part.type === "text") outChars += part.text.length;
    else if (part.type === "tool-call") outChars += part.input.length;
  }
  const inputTokens = Math.max(1, Math.ceil(promptChars / 4));
  const outputTokens = Math.max(1, Math.ceil(outChars / 4));
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
}

function toStreamParts(
  content: LanguageModelV2Content[],
  finishReason: LanguageModelV2FinishReason,
  usage: LanguageModelV2Usage,
): LanguageModelV2StreamPart[] {
  const parts: LanguageModelV2StreamPart[] = [{ type: "stream-start", warnings: [] }];
  let textIdx = 0;
  for (const part of content) {
    if (part.type === "text") {
      const id = `txt-${textIdx++}`;
      parts.push({ type: "text-start", id });
      parts.push({ type: "text-delta", id, delta: part.text });
      parts.push({ type: "text-end", id });
    } else if (part.type === "tool-call") {
      parts.push(part);
    }
  }
  parts.push({ type: "finish", usage, finishReason });
  return parts;
}

/**
 * Build the deterministic mock model. Refuses to construct in production unless
 * ALLOW_MOCK_MODEL=1 (mirrors createFakeEmbeddingClient).
 */
export function createMockModel(options: MockModelOptions = {}): LanguageModelV2 {
  const env = options.env ?? process.env;
  if (env["NODE_ENV"] === "production" && env["ALLOW_MOCK_MODEL"] !== "1") {
    throw new ModelConfigError(
      "MODEL_PROVIDER=mock in production: the mock is a scripted rule table, not a " +
        "model — replies would be meaningless. Configure the litellm provider, or " +
        "(pre-provider-key deploys only) set ALLOW_MOCK_MODEL=1 explicitly.",
    );
  }
  const modelId = options.modelId ?? "mock-model";

  return {
    specificationVersion: "v2",
    provider: "chaty.mock",
    modelId,
    supportedUrls: {},
    async doGenerate(callOptions) {
      const { content, finishReason } = decide(callOptions);
      const usage = usageFor(callOptions, content);
      return { content, finishReason, usage, warnings: [] };
    },
    async doStream(callOptions) {
      const { content, finishReason } = decide(callOptions);
      const usage = usageFor(callOptions, content);
      const parts = toStreamParts(content, finishReason, usage);
      const stream = new ReadableStream<LanguageModelV2StreamPart>({
        start(controller) {
          for (const part of parts) controller.enqueue(part);
          controller.close();
        },
      });
      return { stream };
    },
  };
}
