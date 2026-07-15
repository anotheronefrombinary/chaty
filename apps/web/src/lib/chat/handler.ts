/**
 * The public widget endpoints (SPEC §4 chat loop, §5 credits, §14.1 protection
 * order, §14.4 handoff, §17.3 kill switch).
 *
 * These functions ARE the endpoints — the route files under app/v1/** are
 * one-liners that call them. Each takes a Request and injectable deps (runAgent,
 * Notifier, rate limiter, Turnstile verifier, env) so the abuse gate, the atomic
 * reservation, and the refund path are unit-testable without a real model.
 *
 * §14.1 middleware ORDER on /v1/chat:
 *   resolve tenant by public_key → agent_paused kill switch (§17.3) →
 *   origin/allowed_domains (weak hint) → verifyAnonToken → rate-limit
 *   (anonId 20/h → challenge; IP 60/h; tenant 2000/day) → resolve/own conversation
 *   → ATOMIC credit reservation → runAgent → refund on model error.
 */
import { runAgent, ModelKeyMissingError, ModelTimeoutError, type RunAgentInput, type AgentRun } from "@chaty/agent";
import {
  crossedLowCreditThreshold,
  estimateReplyCostUsd,
  renewAnonToken,
  signAnonToken,
  verifyAnonToken,
  type Notifier,
  type OrderNotifier,
} from "@chaty/core";
import { z } from "zod";
import {
  DAY_MS,
  GENERIC_UNAVAILABLE,
  HOUR_MS,
  LIMITS,
  OFFLINE_FALLBACK,
} from "./constants";
import { isBudgetExceeded } from "./budget";
import { saveOfflineContact } from "./contact";
import {
  getPendingOrder,
  getRecentHistory,
  resolveConversation,
  saveAssistantMessage,
  saveUserMessage,
  type PendingOrderRecord,
  type ReplyTraceInput,
} from "./conversation";
import { captureServerException } from "../observability";
import { createLogger, errorFields, LOG_SOURCE } from "../log";
import { notifyConversation } from "../inbox";
import { resolveOrderNotifier } from "../notify";
import { clientIp, jsonWithOutcome, withOutcomeHeader } from "./http";
import {
  createHandoffNotifier,
  notifyLowCreditsThrottled,
  resolveNotifier,
} from "./notify";
import { checkOrigin, readAllowedDomains } from "./origin";
import { isPlatformPausedCached } from "./platform";
import { rateLimiter, type RateLimiter } from "./rate-limit";
import { reserveCredit, refundCredit } from "./reservation";
import { getTenantByPublicKey, type PublicTenant } from "./tenant";
import { turnstileConfigured, verifyTurnstile } from "./turnstile";
import {
  resolveChatAttachments,
  EMPTY_ATTACHMENTS,
  MAX_UPLOAD_BYTES,
  type AttachmentRef,
  type ResolvedAttachments,
} from "../uploads";

// ---------------------------------------------------------------------------
// Dependency injection (defaults = the real wiring)
// ---------------------------------------------------------------------------

export interface WidgetDeps {
  runAgent: (input: RunAgentInput) => Promise<AgentRun>;
  notifier: Notifier;
  /** §11.3 new-order fan-out injected into runAgent → create_order. */
  orderNotifier: OrderNotifier;
  rateLimiter: RateLimiter;
  verifyTurnstile: typeof verifyTurnstile;
  /** §17.3 platform-wide kill switch — cached read; true → degrade every tenant. */
  isPlatformPaused: () => Promise<boolean>;
  /** §14.3 resolve image attachment refs → presigned image parts + durable rows. */
  resolveAttachments: (tenantId: string, refs: AttachmentRef[]) => Promise<ResolvedAttachments>;
  env: Record<string, string | undefined>;
}

function withDefaults(deps?: Partial<WidgetDeps>): WidgetDeps {
  return {
    runAgent: deps?.runAgent ?? runAgent,
    notifier: deps?.notifier ?? resolveNotifier(),
    orderNotifier: deps?.orderNotifier ?? resolveOrderNotifier(),
    rateLimiter: deps?.rateLimiter ?? rateLimiter,
    verifyTurnstile: deps?.verifyTurnstile ?? verifyTurnstile,
    isPlatformPaused: deps?.isPlatformPaused ?? (() => isPlatformPausedCached()),
    resolveAttachments: deps?.resolveAttachments ?? ((tenantId, refs) => resolveChatAttachments(tenantId, refs)),
    env: deps?.env ?? process.env,
  };
}

/** Extract a still-to-confirm previewed order from this turn's tool results (§11.3). */
function extractPendingOrder(run: AgentRun): PendingOrderRecord | undefined {
  let found: PendingOrderRecord | undefined;
  for (const tr of run.buffered.toolResults) {
    if (tr.toolName !== "preview_order") continue;
    const o = tr.output;
    if (!o || typeof o !== "object") continue;
    const rec = o as Record<string, unknown>;
    if (rec.ok !== true) continue;
    if (
      typeof rec.confirmation_token === "string" &&
      typeof rec.summary === "string" &&
      typeof rec.expires_at === "number"
    ) {
      // Keep the last successful preview of the turn.
      found = {
        token: rec.confirmation_token,
        summary: rec.summary,
        expiresAt: rec.expires_at,
      };
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Request schemas (zod v4 — validated at the boundary, iron rule 5)
// ---------------------------------------------------------------------------

const publicKeyField = z.string().min(1).max(128);
const anonTokenField = z.string().min(1).max(512);
const optionalContact = z.string().trim().min(1).max(200).optional();

/** §14.3: at most this many image attachments ride one chat turn. */
const MAX_CHAT_ATTACHMENTS = 3;
/** The vision-model caption used when a customer sends only an image (no text). */
const DEFAULT_IMAGE_CAPTION = "The customer sent an image.";

/** A stored image ref (from /v1/upload) — the object key + its mime/bytes, never a raw URL. */
const attachmentRefSchema = z.object({
  key: z.string().min(1).max(512).regex(/^uploads\/[A-Za-z0-9/_.-]+$/),
  mime: z.enum(["image/jpeg", "image/png", "image/webp"]),
  bytes: z.number().int().positive().max(MAX_UPLOAD_BYTES),
});

const chatBodySchema = z
  .object({
    publicKey: publicKeyField,
    conversationId: z.string().min(1).max(64).optional(),
    anonToken: anonTokenField,
    // Optional so an image-only turn is legal; the refine below requires that a
    // turn carry text OR at least one attachment.
    message: z.string().trim().max(4000).optional(),
    attachments: z.array(attachmentRefSchema).max(MAX_CHAT_ATTACHMENTS).optional(),
    turnstileToken: z.string().min(1).max(4096).optional(),
  })
  .refine((b) => (b.message?.length ?? 0) > 0 || (b.attachments?.length ?? 0) > 0, {
    message: "message or attachments required",
  });

const anonTokenBodySchema = z.object({
  publicKey: publicKeyField,
  /** Present → renewal (preserves anonId, no fresh Turnstile — §17.2). */
  anonToken: z.string().min(1).max(512).optional(),
  turnstileToken: z.string().min(1).max(4096).optional(),
});

const contactBodySchema = z.object({
  publicKey: publicKeyField,
  anonToken: anonTokenField,
  conversationId: z.string().min(1).max(64).optional(),
  reason: z.string().trim().min(1).max(500).optional(),
  email: optionalContact,
  phone: optionalContact,
  message: z.string().trim().min(1).max(4000).optional(),
});

async function parseJson<T>(req: Request, schema: z.ZodType<T>): Promise<T | null> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return null;
  }
  const parsed = schema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function numSetting(settings: Record<string, unknown>, key: string, fallback: number): number {
  const raw = settings[key];
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

/** §5: the tenant's default reply locale = the first configured settings.locales entry, else undefined. */
function tenantDefaultLocale(tenant: PublicTenant): string | undefined {
  const locales = tenant.settings["locales"];
  return Array.isArray(locales) && typeof locales[0] === "string" ? locales[0] : undefined;
}

/** Structured ops-alert line (§5.4 / §14.7). Real routing to platform Telegram is a follow-up. */
const opsLog = createLogger(LOG_SOURCE.ops);
function alertOps(event: string, fields: Record<string, unknown>): void {
  opsLog.error(event, fields);
}

// §14.7 trace-size guards: a trace is a rarely-read debug blob, so cap it. The
// retrieval + tool suites are already bounded, but chunk `content` can be long —
// keep enough to recognise the passage without storing whole documents.
const MAX_TRACE_CHUNKS = 24;
const MAX_TRACE_CHUNK_CONTENT = 2000;
const MAX_TRACE_TOOL_RESULTS = 24;

/**
 * Project the agent run's debug payload into the persisted grounding trace
 * (§14.7). Faithful to run.debug — the retrieval, tool outputs, guard verdict,
 * and model — but content-truncated so the write-once jsonb stays small. Widens
 * `model` with rewrittenQuery / smalltalk / usage (jsonb, no migration).
 */
function buildReplyTrace(run: AgentRun): ReplyTraceInput {
  const d = run.debug;
  const retrievedChunks = d.retrievedChunks.slice(0, MAX_TRACE_CHUNKS).map((c) => ({
    content:
      typeof c.content === "string" && c.content.length > MAX_TRACE_CHUNK_CONTENT
        ? `${c.content.slice(0, MAX_TRACE_CHUNK_CONTENT)}…`
        : c.content,
    title: c.title,
    url: c.url,
    score: c.score,
  }));
  const toolResults = d.toolResults
    .slice(0, MAX_TRACE_TOOL_RESULTS)
    .map((t) => ({ toolName: t.toolName, output: t.output }));
  return {
    retrievedChunks,
    toolResults,
    guard: d.guard ?? null,
    model: {
      provider: d.model.provider,
      modelId: d.model.modelId,
      rewrittenQuery: d.rewrittenQuery,
      smalltalk: d.smalltalk,
      usage: {
        inputTokens: run.usage.inputTokens ?? null,
        outputTokens: run.usage.outputTokens ?? null,
        totalTokens: run.usage.totalTokens ?? null,
      },
      ...(d.memory ? { memory: d.memory } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// POST /v1/chat
// ---------------------------------------------------------------------------

export async function handleChat(req: Request, depsInput?: Partial<WidgetDeps>): Promise<Response> {
  const deps = withDefaults(depsInput);
  const body = await parseJson(req, chatBodySchema);
  if (!body) return jsonWithOutcome({ error: "bad_request" }, 400, "error");

  // 1. resolve tenant by public_key (pre-tenant read, like the auth path).
  const tenant = await getTenantByPublicKey(body.publicKey);
  if (!tenant) return jsonWithOutcome({ error: "unknown_tenant" }, 401, "error");

  // §17.3 kill switches — degrade to the contact form before spending anything.
  // Two levers, same graceful fallback: the per-tenant agent_paused button and
  // the platform-wide pause (cached read) that halts EVERY tenant's agent at
  // once. The offline fallback (not an error) means /v1/anon-token and the
  // /v1/handoff/contact form still work, so customers can still leave details
  // during a global incident.
  if (tenant.agentPaused || (await deps.isPlatformPaused())) {
    return jsonWithOutcome({ fallback: OFFLINE_FALLBACK }, 200, "fallback");
  }

  // 2. origin / allowed_domains (weak hint; the token + caps are the real gate).
  const allowedDomains = readAllowedDomains(tenant.settings);
  const originOk = checkOrigin(
    { origin: req.headers.get("origin"), referer: req.headers.get("referer") },
    allowedDomains,
  );
  if (!originOk) return jsonWithOutcome({ error: "forbidden_origin" }, 403, "error");

  // 3. verify the signed anon token (never a raw client id).
  const claim = verifyAnonToken(tenant.id, body.anonToken);
  if (!claim) return jsonWithOutcome({ error: "bad_token" }, 401, "error");
  const anonId = claim.anonId;

  // 4/5. rate limits: anonId 20/h (→ challenge), IP 60/h, tenant 2000/day.
  const ip = clientIp(req.headers);
  const ipLimit = numSetting(tenant.settings, "rate_limit_ip_per_hour", LIMITS.chatIpPerHour);
  const tenantLimit = numSetting(tenant.settings, "rate_limit_tenant_per_day", LIMITS.chatTenantPerDay);

  const anonHit = await deps.rateLimiter.hit(`chat:anon:${tenant.id}:${anonId}`, LIMITS.chatAnonPerHour, HOUR_MS);
  if (!anonHit.allowed) {
    // §14.1 step 6: a fresh, verified Turnstile token lets this request through.
    const solved = await deps.verifyTurnstile(body.turnstileToken, { remoteIp: ip, env: deps.env });
    if (!(solved && !!body.turnstileToken)) {
      return jsonWithOutcome({ challenge: true }, 429, "challenge");
    }
  }
  const ipHit = await deps.rateLimiter.hit(`chat:ip:${ip}`, ipLimit, HOUR_MS);
  if (!ipHit.allowed) return jsonWithOutcome({ error: "rate_limited" }, 429, "rate_limited");
  const tenantHit = await deps.rateLimiter.hit(`chat:tenant:${tenant.id}`, tenantLimit, DAY_MS);
  if (!tenantHit.allowed) return jsonWithOutcome({ error: "rate_limited" }, 429, "rate_limited");

  // resolve/create the conversation bound to the token's anonId (403 on foreign).
  const resolved = await resolveConversation(tenant.id, anonId, body.conversationId);
  if (resolved.kind === "foreign") {
    return jsonWithOutcome({ error: "forbidden_conversation" }, 403, "error");
  }
  const convo = resolved.conversation;

  // §14.3: resolve any image attachment refs → presigned image parts (for the
  // vision model) + durable rows (for messages.attachments). A store hiccup or a
  // foreign/dormant ref degrades to text-only rather than failing the turn.
  let attachments: ResolvedAttachments = EMPTY_ATTACHMENTS;
  if (body.attachments && body.attachments.length > 0) {
    try {
      attachments = await deps.resolveAttachments(tenant.id, body.attachments);
    } catch (e) {
      alertOps("attachment_resolve_failed", { tenantId: tenant.id, error: String(e) });
    }
  }
  const messageText = body.message ?? "";
  // The vision model always needs some text; when the customer sent only an
  // image, stand in a neutral caption (never shown to the customer).
  const effectiveMessage = messageText !== "" ? messageText : DEFAULT_IMAGE_CAPTION;

  // status != 'ai' → human/handoff: queue to the inbox, no agent, no credit (§11.4).
  // NOTIFY the conversation channel so a human agent's open /v1/stream sees the
  // customer's message instantly (otherwise it waits for the ~25s heartbeat
  // catch-up). Best-effort — the message is already durably persisted.
  if (convo.status !== "ai") {
    const seq = await saveUserMessage(tenant.id, convo.id, messageText, attachments.forDb);
    await notifyConversation(convo.id, { type: "message", seq }).catch(() => {});
    return jsonWithOutcome({ queued: true, conversationId: convo.id }, 200, "queued");
  }

  // ATOMIC reservation BEFORE the model call (§4/§5.3).
  const replyId = crypto.randomUUID();
  const reservation = await reserveCredit(tenant.id, replyId);
  if (!reservation.reserved) {
    await notifyLowCreditsThrottled(deps.notifier, deps.rateLimiter, tenant, "zero");
    return jsonWithOutcome({ fallback: OFFLINE_FALLBACK, conversationId: convo.id }, 200, "fallback");
  }
  // Owner heads-up the moment the last credit is spent (§5.5), throttled 1/day.
  if (reservation.balance === 0) {
    await notifyLowCreditsThrottled(deps.notifier, deps.rateLimiter, tenant, "zero");
  } else if (await crossedLowCreditThreshold(tenant.id, reservation.balance ?? 0).catch(() => false)) {
    // §5.5 10%-remaining heads-up: fire the moment THIS reservation crosses the
    // balance below 10% of the tenant's recent top-up. Throttled 1/day; the
    // alert carries the post-reservation balance, not the stale loaded value.
    await notifyLowCreditsThrottled(
      deps.notifier,
      deps.rateLimiter,
      { id: tenant.id, name: tenant.name, creditBalance: reservation.balance ?? 0 },
      "threshold",
    );
  }

  const handoffNotifier = createHandoffNotifier(deps.notifier, { env: deps.env });

  let run: AgentRun;
  try {
    // History (prior turns) BEFORE saving the current message, then save it —
    // all inside the try so ANY failure before a reply lands refunds the credit.
    const history = await getRecentHistory(tenant.id, convo.id, 12);
    // §11.3: re-surface a previewed order awaiting confirmation from the prior
    // turn (the history window strips the tool result that held the token).
    const pendingOrder = await getPendingOrder(tenant.id, convo.id);
    await saveUserMessage(tenant.id, convo.id, messageText, attachments.forDb);
    // §5: detected ?? tenant default — the locale tools localize to this turn.
    const runLocale = convo.detectedLocale ?? tenantDefaultLocale(tenant);
    run = await deps.runAgent({
      tenant: {
        id: tenant.id,
        name: tenant.name,
        litellmKey: tenant.litellmKey,
        settings: tenant.settings,
      },
      conversation: { id: convo.id },
      history,
      message: effectiveMessage,
      mode: "widget",
      // §5: the conversation locale (detected on a prior turn ?? tenant default);
      // runAgent forwards it into makeTools so tools localize their results.
      ...(runLocale ? { locale: runLocale } : {}),
      notifier: handoffNotifier,
      orderNotifier: deps.orderNotifier,
      ...(attachments.forAgent.length > 0 ? { attachments: attachments.forAgent } : {}),
      ...(pendingOrder
        ? { pendingOrder: { token: pendingOrder.token, summary: pendingOrder.summary, expiresAt: pendingOrder.expiresAt } }
        : {}),
    });
  } catch (err) {
    // No reply landed → compensate the reservation (§4/§5.3).
    await refundCredit(tenant.id, replyId).catch((e) =>
      alertOps("refund_failed", { tenantId: tenant.id, replyId, error: String(e) }),
    );
    // §5.4: a budget hit is an OPS event, NEVER the zero-balance fallback — the
    // tenant has credits; the customer sees a generic "try again".
    if (isBudgetExceeded(err)) {
      alertOps("litellm_budget_exceeded", { tenantId: tenant.id, conversationId: convo.id });
    } else if (err instanceof ModelKeyMissingError) {
      alertOps("model_key_missing", { tenantId: tenant.id, modelId: err.modelId });
    } else if (err instanceof ModelTimeoutError) {
      // §5.4-adjacent: a wedged/unreachable LiteLLM aborted the call — an OPS
      // event, not a zero-balance fallback. The credit is already refunded above;
      // the customer sees the generic "try again".
      alertOps("model_timeout", { tenantId: tenant.id, conversationId: convo.id, timeoutMs: err.timeoutMs });
    } else {
      // An UNEXPECTED model/runtime failure mapped to a 5xx: log it structured
      // and route it to Sentry (§14.5) — guardResponse never sees this catch, so
      // without this the widget's own 5xx path was blind to error tracking.
      opsLog.error("chat_model_error", {
        tenantId: tenant.id,
        conversationId: convo.id,
        ...errorFields(err),
      });
      captureServerException(err, {
        tenantId: tenant.id,
        conversationId: convo.id,
        tags: { source: "widget_chat" },
      });
    }
    return jsonWithOutcome(
      { error: "temporarily_unavailable", message: GENERIC_UNAVAILABLE, conversationId: convo.id },
      503,
      "error",
    );
  }

  // Reply landed and was vetted (§16.4) → persist BEFORE streaming, so the charge
  // stands even if the client disconnects mid-replay (consumeStream equivalent).
  // Best-effort: the charge (the ledger ai_reply row) is already the billing
  // source of truth, so a transcript-insert hiccup must not fail a vetted reply.
  try {
    const nextPending = extractPendingOrder(run);
    // §5.4/§14.7: attribute this reply's estimated cost from its token usage ×
    // the model's list price, written in the same tx as the transcript row. This
    // is the granular per-reply source the anomaly alarm's live day and the p95
    // read; leg-2 reconciles the daily rollup against true LiteLLM spend nightly.
    const costUsd = estimateReplyCostUsd(run.debug.model.modelId, {
      inputTokens: run.usage.inputTokens,
      outputTokens: run.usage.outputTokens,
    });
    await saveAssistantMessage(tenant.id, convo.id, {
      replyId,
      text: run.buffered.text,
      toolCalls: run.debug.toolCalls,
      inputTokens: run.usage.inputTokens,
      outputTokens: run.usage.outputTokens,
      ...(costUsd !== null ? { costUsd } : {}),
      ...(nextPending ? { pendingOrder: nextPending } : {}),
      // §5: stamp detected_locale ONLY when the run detected a locale that
      // changed (undefined under mock/fallback → keep the stored locale).
      ...(run.detectedLocale && run.detectedLocale !== convo.detectedLocale
        ? { detectedLocale: run.detectedLocale }
        : {}),
      // §14.7: persist the grounding trace in the same tx as the reply so an
      // operator can later debug a wrong answer from the admin transcript.
      trace: buildReplyTrace(run),
    });
  } catch (e) {
    alertOps("assistant_persist_failed", { tenantId: tenant.id, replyId, ...errorFields(e) });
    // A dropped transcript/trace is a real (swallowed) bug, not an expected
    // fallback — surface it to Sentry so it is not invisible (§14.5).
    captureServerException(e, {
      tenantId: tenant.id,
      conversationId: convo.id,
      tags: { source: "widget_persist" },
    });
  }

  const streamRes = run.toUIMessageStreamResponse();
  const out = withOutcomeHeader(streamRes, "served");
  out.headers.set("X-Chaty-Conversation-Id", convo.id);
  return out;
}

// ---------------------------------------------------------------------------
// POST /v1/anon-token
// ---------------------------------------------------------------------------

export async function handleAnonToken(req: Request, depsInput?: Partial<WidgetDeps>): Promise<Response> {
  const deps = withDefaults(depsInput);
  const body = await parseJson(req, anonTokenBodySchema);
  if (!body) return jsonWithOutcome({ error: "bad_request" }, 400, "error");

  const tenant = await getTenantByPublicKey(body.publicKey);
  if (!tenant) return jsonWithOutcome({ error: "unknown_tenant" }, 401, "error");

  const ip = clientIp(req.headers);
  const mintHit = await deps.rateLimiter.hit(`mint:ip:${ip}`, LIMITS.mintIpPerHour, HOUR_MS);
  if (!mintHit.allowed) return jsonWithOutcome({ error: "rate_limited" }, 429, "rate_limited");

  // Renewal (§17.2): a token within its grace window re-mints the SAME anonId,
  // no fresh Turnstile — so returning-customer identity/memory survives expiry.
  if (body.anonToken) {
    const renewed = renewAnonToken(tenant.id, body.anonToken);
    if (renewed) return jsonWithOutcome({ anonToken: renewed.token }, 200, "served");
    // otherwise fall through to a fresh, Turnstile-gated mint
  }

  // Fresh mint — Turnstile-gated server-side when TURNSTILE_SECRET_KEY is set.
  if (turnstileConfigured(deps.env)) {
    const ok = await deps.verifyTurnstile(body.turnstileToken, { remoteIp: ip, env: deps.env });
    if (!ok) return jsonWithOutcome({ error: "turnstile_failed", challenge: true }, 403, "challenge");
  }

  const anonToken = signAnonToken(tenant.id);
  return jsonWithOutcome({ anonToken }, 200, "served");
}

// ---------------------------------------------------------------------------
// POST /v1/handoff/contact
// ---------------------------------------------------------------------------

export async function handleContact(req: Request, depsInput?: Partial<WidgetDeps>): Promise<Response> {
  const deps = withDefaults(depsInput);
  const body = await parseJson(req, contactBodySchema);
  if (!body) return jsonWithOutcome({ error: "bad_request" }, 400, "error");

  const tenant = await getTenantByPublicKey(body.publicKey);
  if (!tenant) return jsonWithOutcome({ error: "unknown_tenant" }, 401, "error");

  const claim = verifyAnonToken(tenant.id, body.anonToken);
  if (!claim) return jsonWithOutcome({ error: "bad_token" }, 401, "error");
  const anonId = claim.anonId;

  const ip = clientIp(req.headers);
  const hit = await deps.rateLimiter.hit(`contact:anon:${tenant.id}:${anonId}`, LIMITS.contactAnonPerHour, HOUR_MS);
  if (!hit.allowed) return jsonWithOutcome({ error: "rate_limited" }, 429, "rate_limited");

  if (!body.email && !body.phone) {
    return jsonWithOutcome({ error: "contact_required" }, 400, "error");
  }

  const resolved = await resolveConversation(tenant.id, anonId, body.conversationId);
  if (resolved.kind === "foreign") {
    return jsonWithOutcome({ error: "forbidden_conversation" }, 403, "error");
  }
  const conversationId = resolved.conversation.id;
  const reason = body.reason ?? "offline_contact";

  await saveOfflineContact(tenant.id, anonId, {
    conversationId,
    reason,
    email: body.email,
    phone: body.phone,
    message: body.message,
  });

  // Owner alert with the §14.4 last-lines + deep link (best-effort).
  const handoffNotifier = createHandoffNotifier(deps.notifier, { env: deps.env });
  await handoffNotifier.notify({
    tenantId: tenant.id,
    conversationId,
    reason,
    ...(body.email ? { contactEmail: body.email } : {}),
    ...(body.phone ? { contactPhone: body.phone } : {}),
  });

  return jsonWithOutcome({ ok: true, conversationId }, 200, "served");
}
