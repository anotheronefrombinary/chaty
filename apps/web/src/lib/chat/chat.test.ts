/**
 * Widget endpoint tests (SPEC §4/§5/§14.1).
 *
 * Split per the task brief: the reservation/guard helpers are exercised directly
 * (atomicity is a live-DB property — two concurrent last-credit reservations must
 * yield exactly one winner and never a negative balance), plus a handful of
 * route-level tests through handleChat with an INJECTED runAgent (no model key).
 * Each test provisions its own throwaway tenant in the `chaty` DB and deletes it
 * afterwards (FK cascade cleans the children); seed data is never touched.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  closePools,
  creditLedger,
  getAppDb,
  rateCounters,
  replyTraces,
  tenants,
  withTenant,
} from "@chaty/db";

// The widget's own 5xx path routes through captureServerException (§14.5). Mock
// it to a spy so the test proves the WIRING without loading the Sentry SDK; the
// real helper is already a no-op when SENTRY_DSN is unset, so this changes
// nothing for the other tests here.
vi.mock("../observability", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../observability")>();
  return { ...actual, captureServerException: vi.fn() };
});
import { captureServerException } from "../observability";
import {
  drizzleOperators,
  LoggingNotifier,
  signAnonToken,
  verifyAnonToken,
  type NotifyLogRecord,
} from "@chaty/core";
import { ModelTimeoutError, type AgentRun, type RunAgentInput } from "@chaty/agent";
import { HOUR_MS } from "./constants";
import {
  handleAnonToken,
  handleChat,
  handleContact,
  InMemoryRateLimiter,
  PostgresRateLimiter,
  isBudgetExceeded,
  checkOrigin,
  notifyLowCreditsThrottled,
  reserveCredit,
  refundCredit,
  resolveConversation,
  type WidgetDeps,
} from "./index";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const createdTenantIds: string[] = [];
/** rate_counters bucket keys created by the durable-limiter tests, cleaned up after. */
const createdBuckets: string[] = [];

async function createTenant(opts: {
  creditBalance?: number;
  agentPaused?: boolean;
  settings?: Record<string, unknown>;
}): Promise<{ id: string; publicKey: string; name: string }> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const publicKey = `pk_test_chat_${suffix}`;
  const [row] = await getAppDb()
    .insert(tenants)
    .values({
      name: `Chat Test ${suffix}`,
      slug: `chat-test-${suffix}`,
      publicKey,
      creditBalance: opts.creditBalance ?? 0,
      agentPaused: opts.agentPaused ?? false,
      settings: opts.settings ?? {},
    })
    .returning({ id: tenants.id, name: tenants.name });
  if (!row) throw new Error("createTenant: no row");
  createdTenantIds.push(row.id);
  return { id: row.id, publicKey, name: row.name };
}

async function balanceOf(tenantId: string): Promise<number> {
  const row = await getAppDb().query.tenants.findFirst({
    columns: { creditBalance: true },
    where: (t, { eq }) => eq(t.id, tenantId),
  });
  return row?.creditBalance ?? -999;
}

async function ledgerRows(tenantId: string): Promise<Array<{ delta: number; reason: string; ref: string | null }>> {
  return withTenant(tenantId, (tx) =>
    tx.query.creditLedger.findMany({
      columns: { delta: true, reason: true, ref: true },
      where: (l, { eq }) => eq(l.tenantId, tenantId),
    }),
  );
}

function makeRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost/v1/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

/** A minimal AgentRun for the injected runAgent seam. */
function fakeRun(text: string): AgentRun {
  return {
    mode: "widget",
    smalltalk: false,
    handoff: false,
    buffered: { text, toolResults: [] },
    usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
    debug: {
      rewrittenQuery: "q",
      smalltalk: false,
      model: { provider: "mock", modelId: "gpt-4o-mini" },
      toolCalls: [],
      toolResults: [],
      retrievedChunks: [],
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
    },
    toUIMessageStreamResponse: () => new Response(text, { status: 200 }),
  };
}

/** deps that never hit a real model: a runAgent returning fakeRun(text). */
function servedDeps(text: string, extra?: Partial<WidgetDeps>): Partial<WidgetDeps> {
  return {
    runAgent: async (_input: RunAgentInput) => fakeRun(text),
    rateLimiter: new InMemoryRateLimiter(),
    ...extra,
  };
}

beforeAll(() => {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL unset — load /var/chaty/.env");
  if (!process.env.ANON_TOKEN_SECRET) throw new Error("ANON_TOKEN_SECRET unset");
});

afterAll(async () => {
  const { eq, inArray } = drizzleOperators();
  for (const id of createdTenantIds) {
    await getAppDb().delete(tenants).where(eq(tenants.id, id)).catch(() => {});
  }
  if (createdBuckets.length > 0) {
    await getAppDb()
      .delete(rateCounters)
      .where(inArray(rateCounters.bucket, createdBuckets))
      .catch(() => {});
  }
  await closePools();
});

// ---------------------------------------------------------------------------
// Pure units
// ---------------------------------------------------------------------------

describe("InMemoryRateLimiter", () => {
  it("allows up to the limit then blocks, and resets after the window", async () => {
    let now = 1_000;
    const rl = new InMemoryRateLimiter(() => now);
    expect((await rl.hit("k", 2, 100)).allowed).toBe(true);
    expect((await rl.hit("k", 2, 100)).allowed).toBe(true);
    expect((await rl.hit("k", 2, 100)).allowed).toBe(false); // 3rd over the cap
    now += 101;
    expect((await rl.hit("k", 2, 100)).allowed).toBe(true); // window rolled over
  });
});

// ---------------------------------------------------------------------------
// notifyLowCreditsThrottled — §5.5 owner alert, throttled PER KIND (not a shared
// bucket, or a same-day 'threshold' would silently suppress the 'zero'/offline
// alert for up to 24h).
// ---------------------------------------------------------------------------

describe("notifyLowCreditsThrottled (§5.5 per-kind throttle)", () => {
  function recorder() {
    const fired: string[] = [];
    const notifier = {
      async handoff() {},
      async lowCredits(p: unknown) {
        fired.push((p as { kind: string }).kind);
      },
    };
    return { fired, notifier };
  }

  it("fires a 'zero' alert even after a 'threshold' alert the SAME day", async () => {
    const rl = new InMemoryRateLimiter();
    const { fired, notifier } = recorder();
    const tenant = { id: crypto.randomUUID(), name: "Shop", creditBalance: 5 };

    // 10%-remaining heads-up earlier in the day…
    await notifyLowCreditsThrottled(notifier, rl, tenant, "threshold");
    // …then the balance hits 0 — the bot-offline alert MUST still get through.
    await notifyLowCreditsThrottled(notifier, rl, { ...tenant, creditBalance: 0 }, "zero");

    // On the old shared-bucket code the 'zero' would be suppressed → ["threshold"].
    expect(fired).toEqual(["threshold", "zero"]);
  });

  it("still throttles a REPEAT of the same kind within the day", async () => {
    const rl = new InMemoryRateLimiter();
    const { fired, notifier } = recorder();
    const tenant = { id: crypto.randomUUID(), name: "Shop", creditBalance: 0 };

    await notifyLowCreditsThrottled(notifier, rl, tenant, "zero");
    await notifyLowCreditsThrottled(notifier, rl, tenant, "zero");

    expect(fired).toEqual(["zero"]); // the second same-day 'zero' is throttled
  });
});

// ---------------------------------------------------------------------------
// PostgresRateLimiter — the durable §14.1 store (live DB)
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Sum of all window rows for a bucket (should equal total hits in one window). */
async function bucketTotal(bucket: string): Promise<number> {
  const { eq } = drizzleOperators();
  const rows = await getAppDb()
    .select({ count: rateCounters.count })
    .from(rateCounters)
    .where(eq(rateCounters.bucket, bucket));
  return rows.reduce((sum, r) => sum + r.count, 0);
}

describe("PostgresRateLimiter (durable)", () => {
  it("N concurrent increments → exact count, cap enforced (no lost updates)", async () => {
    const rl = new PostgresRateLimiter();
    const key = `test:conc:${crypto.randomUUID()}`;
    createdBuckets.push(key);
    const limit = 10;
    const N = 25;

    const results = await Promise.all(
      Array.from({ length: N }, () => rl.hit(key, limit, HOUR_MS)),
    );

    // Atomicity: if any increment were lost, MORE than `limit` would report
    // allowed; if over-counted, fewer. Exactly `limit` proves the count is exact.
    const allowed = results.filter((r) => r.allowed).length;
    expect(allowed).toBe(limit);
    // And the durable counter recorded every single hit.
    expect(await bucketTotal(key)).toBe(N);
  });

  it("blocks once the cap is reached, then rolls over to a fresh window", async () => {
    const rl = new PostgresRateLimiter();
    const key = `test:roll:${crypto.randomUUID()}`;
    createdBuckets.push(key);

    // Align to just after a whole-second boundary so both hits below land in the
    // SAME 1s window (well clear of any localhost app/DB clock skew).
    const intoSecond = Date.now() % 1000;
    if (intoSecond > 120) await sleep(1000 - intoSecond + 30);

    expect((await rl.hit(key, 1, 1000)).allowed).toBe(true); // count 1 — within cap
    expect((await rl.hit(key, 1, 1000)).allowed).toBe(false); // count 2 — over cap, same window

    // Cross firmly into the next fixed window.
    await sleep(1000 - (Date.now() % 1000) + 250);
    expect((await rl.hit(key, 1, 1000)).allowed).toBe(true); // fresh window → allowed again
  });

  it("fails OPEN on a transient DB error (abuse limiting is one gate of many)", async () => {
    const rl = new PostgresRateLimiter({
      increment: async () => {
        throw new Error("simulated counter store outage");
      },
      prune: async () => 0,
    });
    const r = await rl.hit("test:failopen", 5, HOUR_MS);
    expect(r.allowed).toBe(true); // request proceeds despite the store being down
    expect(r.remaining).toBe(5);
  });
});

describe("checkOrigin", () => {
  it("passes when no allowlist; enforces host + subdomains when configured", () => {
    expect(checkOrigin({ origin: "https://evil.example", referer: null }, [])).toBe(true);
    expect(checkOrigin({ origin: "https://shop.example.com", referer: null }, ["shop.example.com"])).toBe(true);
    expect(checkOrigin({ origin: "https://www.shop.example.com", referer: null }, ["shop.example.com"])).toBe(true);
    expect(checkOrigin({ origin: "https://evil.com", referer: null }, ["shop.example.com"])).toBe(false);
    expect(checkOrigin({ origin: null, referer: null }, ["shop.example.com"])).toBe(false); // missing → fail closed
  });

  it("always exempts the app host so the same-origin widget iframe never 403s", () => {
    // The widget iframe is served from the app host, so its /v1/chat Origin is the
    // app host — not the tenant storefront. Even with an allowlist that omits it,
    // the app host must pass, or a tenant would 403 their own widget.
    const app = "app.chaty.ge";
    expect(checkOrigin({ origin: "https://app.chaty.ge", referer: null }, ["shop.example.com"], app)).toBe(true);
    expect(checkOrigin({ origin: "https://app.chaty.ge", referer: null }, ["shop.example.com"], null)).toBe(false); // no app host configured → not exempt
    // a real storefront on the allowlist still works
    expect(checkOrigin({ origin: "https://shop.example.com", referer: null }, ["shop.example.com"], app)).toBe(true);
    // and a random site is still rejected
    expect(checkOrigin({ origin: "https://evil.com", referer: null }, ["shop.example.com"], app)).toBe(false);
  });
});

describe("isBudgetExceeded", () => {
  it("matches LiteLLM budget wording, ignores unrelated errors", () => {
    expect(isBudgetExceeded(new Error("Budget has been exceeded for key sk-..."))).toBe(true);
    expect(isBudgetExceeded({ responseBody: "max_budget exceeded" })).toBe(true);
    expect(isBudgetExceeded(new Error("connection reset"))).toBe(false);
  });
});

describe("LoggingNotifier", () => {
  it("emits one structured record per event", async () => {
    const records: NotifyLogRecord[] = [];
    const notifier = new LoggingNotifier((r) => records.push(r));
    await notifier.handoff({
      tenantId: "t1",
      conversationId: "c1",
      reason: "customer asked",
      lastLines: ["customer: hi"],
      deepLink: "http://x/conversations/c1",
    });
    await notifier.lowCredits({ tenantId: "t1", tenantName: "Shop", creditBalance: 0, kind: "zero" });
    expect(records.map((r) => r.event)).toEqual(["handoff", "low_credits"]);
    expect(records[0]?.deepLink).toBe("http://x/conversations/c1");
  });
});

// ---------------------------------------------------------------------------
// Reservation atomicity + refund (live DB)
// ---------------------------------------------------------------------------

describe("reserveCredit (atomic)", () => {
  it("two concurrent reservations on the last credit → one served, one denied, never negative", async () => {
    const tenant = await createTenant({ creditBalance: 1 });
    const [a, b] = await Promise.all([
      reserveCredit(tenant.id, crypto.randomUUID()),
      reserveCredit(tenant.id, crypto.randomUUID()),
    ]);
    const wins = [a, b].filter((r) => r.reserved).length;
    expect(wins).toBe(1);
    expect(await balanceOf(tenant.id)).toBe(0); // never -1
  });

  it("denies at zero balance without writing a ledger row", async () => {
    const tenant = await createTenant({ creditBalance: 0 });
    const r = await reserveCredit(tenant.id, crypto.randomUUID());
    expect(r.reserved).toBe(false);
    expect(await balanceOf(tenant.id)).toBe(0);
    expect(await ledgerRows(tenant.id)).toHaveLength(0);
  });
});

describe("refundCredit", () => {
  it("restores balance and writes the +1 refund row matching the reply ref", async () => {
    const tenant = await createTenant({ creditBalance: 3 });
    const replyId = crypto.randomUUID();
    await reserveCredit(tenant.id, replyId);
    expect(await balanceOf(tenant.id)).toBe(2);
    await refundCredit(tenant.id, replyId);
    expect(await balanceOf(tenant.id)).toBe(3);
    const rows = await ledgerRows(tenant.id);
    expect(rows.filter((r) => r.reason === "ai_reply" && r.ref === replyId)).toHaveLength(1);
    expect(rows.filter((r) => r.reason === "refund" && r.ref === replyId)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// handleChat route logic
// ---------------------------------------------------------------------------

describe("handleChat", () => {
  it("agent_paused → offline fallback (before any spend or token check)", async () => {
    const tenant = await createTenant({ creditBalance: 100, agentPaused: true });
    const res = await handleChat(
      makeRequest({ publicKey: tenant.publicKey, anonToken: "irrelevant", message: "hi" }),
      servedDeps("unused"),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Chaty-Outcome")).toBe("fallback");
    expect(await res.json()).toMatchObject({ fallback: expect.any(String) });
  });

  it("platform paused (§17.3) → offline fallback for every tenant, before any spend", async () => {
    // A healthy, credit-rich, NOT-agent-paused tenant still degrades when the
    // platform-wide kill switch is on — the global lever halts everyone at once.
    const tenant = await createTenant({ creditBalance: 100, agentPaused: false });
    const token = signAnonToken(tenant.id, { anonId: "anonPAUSE" });
    const res = await handleChat(
      makeRequest({ publicKey: tenant.publicKey, anonToken: token, message: "hi" }),
      servedDeps("unused", { isPlatformPaused: async () => true }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Chaty-Outcome")).toBe("fallback");
    expect(await res.json()).toMatchObject({ fallback: expect.any(String) });
    expect(await balanceOf(tenant.id)).toBe(100); // nothing reserved or spent
  });

  it("missing/invalid anonToken → 401", async () => {
    const tenant = await createTenant({ creditBalance: 100 });
    const bad = await handleChat(
      makeRequest({ publicKey: tenant.publicKey, anonToken: "not-a-real-token", message: "hi" }),
      servedDeps("unused"),
    );
    expect(bad.status).toBe(401);
    expect(await bad.json()).toMatchObject({ error: "bad_token" });

    // Absent anonToken → schema rejects the body → 400.
    const absent = await handleChat(
      makeRequest({ publicKey: tenant.publicKey, message: "hi" }),
      servedDeps("unused"),
    );
    expect(absent.status).toBe(400);
  });

  it("foreign conversationId → 403 (within-tenant IDOR closed)", async () => {
    const tenant = await createTenant({ creditBalance: 100 });
    // Visitor A owns a conversation.
    const resolvedA = await resolveConversation(tenant.id, "anonAAAA", undefined);
    if (resolvedA.kind !== "ok") throw new Error("setup: A conversation");
    const convoId = resolvedA.conversation.id;

    // Visitor B (different anonId) presents A's conversationId.
    const tokenB = signAnonToken(tenant.id, { anonId: "anonBBBB" });
    const res = await handleChat(
      makeRequest({
        publicKey: tenant.publicKey,
        anonToken: tokenB,
        conversationId: convoId,
        message: "let me read A's chat",
      }),
      servedDeps("unused"),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "forbidden_conversation" });
  });

  it("zero balance → offline fallback + throttled owner notify, no charge", async () => {
    const tenant = await createTenant({ creditBalance: 0 });
    const token = signAnonToken(tenant.id, { anonId: "anonZERO" });
    const lowCredits: unknown[] = [];
    const notifier = {
      async handoff() {},
      async lowCredits(p: unknown) {
        lowCredits.push(p);
      },
    };
    const res = await handleChat(
      makeRequest({ publicKey: tenant.publicKey, anonToken: token, message: "how much?" }),
      servedDeps("unused", { notifier }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Chaty-Outcome")).toBe("fallback");
    expect(lowCredits.length).toBe(1);
    expect(await balanceOf(tenant.id)).toBe(0);
  });

  it("happy path → 200 served, charges exactly one credit, persists the assistant reply", async () => {
    const tenant = await createTenant({ creditBalance: 5 });
    const token = signAnonToken(tenant.id, { anonId: "anonOK1" });
    const res = await handleChat(
      makeRequest({ publicKey: tenant.publicKey, anonToken: token, message: "How much is the loafer?" }),
      servedDeps("It is 49.99 USD."),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Chaty-Outcome")).toBe("served");
    const convoId = res.headers.get("X-Chaty-Conversation-Id");
    expect(convoId).toBeTruthy();
    expect(await res.text()).toContain("49.99");
    expect(await balanceOf(tenant.id)).toBe(4); // one credit spent, not refunded

    // Assistant message persisted under the conversation.
    const msgs = await withTenant(tenant.id, (tx) =>
      tx.query.messages.findMany({
        columns: { role: true, content: true },
        where: (m, { and, eq }) => and(eq(m.tenantId, tenant.id), eq(m.conversationId, convoId!)),
      }),
    );
    expect(msgs.some((m) => m.role === "assistant" && (m.content ?? "").includes("49.99"))).toBe(true);
    expect(msgs.some((m) => m.role === "user")).toBe(true);
  });

  it("§14.7 persists the grounding trace (retrieval + guard + model), retrievable per reply", async () => {
    const tenant = await createTenant({ creditBalance: 5 });
    const token = signAnonToken(tenant.id, { anonId: "anonTRACE" });
    const base = fakeRun("It is 49.99 USD.");
    const run: AgentRun = {
      ...base,
      debug: {
        ...base.debug,
        rewrittenQuery: "loafer price",
        model: { provider: "mock", modelId: "gpt-4o-mini" },
        retrievedChunks: [
          { content: "The suede loafer is 49.99 USD.", title: "Loafer", url: "https://shop/loafer", score: 0.873 },
        ],
        toolResults: [{ toolName: "search_products", output: { items: [{ name: "Loafer", price: "49.99" }] } }],
        guard: { violated: false, regenerated: false, violations: [] },
      },
    };
    const res = await handleChat(
      makeRequest({ publicKey: tenant.publicKey, anonToken: token, message: "how much is the loafer?" }),
      { rateLimiter: new InMemoryRateLimiter(), runAgent: async () => run },
    );
    expect(res.status).toBe(200);
    const convoId = res.headers.get("X-Chaty-Conversation-Id");

    // The assistant reply id IS the reply_traces.message_id (one trace per reply).
    const assistant = await withTenant(tenant.id, (tx) =>
      tx.query.messages.findFirst({
        columns: { id: true },
        where: (m, { and, eq }) =>
          and(eq(m.tenantId, tenant.id), eq(m.conversationId, convoId!), eq(m.role, "assistant")),
      }),
    );
    expect(assistant).toBeDefined();

    // Retrieve EXACTLY as the admin conversation-detail route does: (tenant, message_id).
    const trace = await withTenant(tenant.id, (tx) =>
      tx.query.replyTraces.findFirst({
        columns: { messageId: true, retrievedChunks: true, toolResults: true, guard: true, model: true },
        where: (r, { and, eq }) => and(eq(r.tenantId, tenant.id), eq(r.messageId, assistant!.id)),
      }),
    );
    expect(trace).toBeDefined();
    const chunks = trace!.retrievedChunks as Array<{ title: string; score: number }>;
    expect(chunks[0]!.title).toBe("Loafer");
    expect(chunks[0]!.score).toBeCloseTo(0.873, 3);
    const model = trace!.model as { provider: string; modelId: string; rewrittenQuery: string };
    expect(model.provider).toBe("mock");
    expect(model.modelId).toBe("gpt-4o-mini");
    expect(model.rewrittenQuery).toBe("loafer price");
    const guard = trace!.guard as { violated: boolean } | null;
    expect(guard?.violated).toBe(false);
    const tools = trace!.toolResults as Array<{ toolName: string }>;
    expect(tools[0]!.toolName).toBe("search_products");
  });

  it("routes an UNEXPECTED model error (widget 5xx) through Sentry capture", async () => {
    vi.mocked(captureServerException).mockClear();
    const tenant = await createTenant({ creditBalance: 5 });
    const token = signAnonToken(tenant.id, { anonId: "anonSENTRY" });
    const res = await handleChat(
      makeRequest({ publicKey: tenant.publicKey, anonToken: token, message: "hello?" }),
      {
        rateLimiter: new InMemoryRateLimiter(),
        runAgent: async () => {
          throw new Error("model exploded");
        },
      },
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { conversationId?: string };
    expect(vi.mocked(captureServerException)).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tenantId: tenant.id,
        conversationId: body.conversationId,
        tags: { source: "widget_chat" },
      }),
    );
    // No reply landed → the reserved credit was refunded (balance restored).
    expect(await balanceOf(tenant.id)).toBe(5);
  });

  it("§14.7 populates messages.cost_usd on the reply (was NULL, silencing the anomaly alarm)", async () => {
    const tenant = await createTenant({ creditBalance: 5 });
    const token = signAnonToken(tenant.id, { anonId: "anonCOST" });
    const res = await handleChat(
      makeRequest({ publicKey: tenant.publicKey, anonToken: token, message: "how much?" }),
      // fakeRun reports 10 input + 20 output tokens on gpt-4o-mini:
      //   10×$0.15/1M + 20×$0.60/1M = $0.0000135 → rounded to numeric(10,6) = 0.000014
      servedDeps("It is 49.99 USD."),
    );
    expect(res.status).toBe(200);
    const convoId = res.headers.get("X-Chaty-Conversation-Id");

    const assistant = await withTenant(tenant.id, (tx) =>
      tx.query.messages.findFirst({
        columns: { role: true, costUsd: true, inputTokens: true, outputTokens: true },
        where: (m, { and, eq }) =>
          and(eq(m.tenantId, tenant.id), eq(m.conversationId, convoId!), eq(m.role, "assistant")),
      }),
    );
    expect(assistant).toBeDefined();
    expect(assistant!.costUsd).not.toBeNull(); // the whole finding: this used to be NULL
    expect(Number(assistant!.costUsd)).toBeCloseTo(0.000014, 6);
    expect(assistant!.inputTokens).toBe(10);
    expect(assistant!.outputTokens).toBe(20);
  });

  it("§14.3 image attachment → multimodal image part to the agent, persisted, still 1 credit", async () => {
    const tenant = await createTenant({ creditBalance: 5 });
    const token = signAnonToken(tenant.id, { anonId: "anonIMG" });
    const key = `uploads/${tenant.id}/2026/07/${crypto.randomUUID()}.jpg`;

    let captured: RunAgentInput | null = null;
    const res = await handleChat(
      makeRequest({
        publicKey: tenant.publicKey,
        anonToken: token,
        message: "what colour is this?",
        attachments: [{ key, mime: "image/jpeg", bytes: 1234 }],
      }),
      {
        rateLimiter: new InMemoryRateLimiter(),
        runAgent: async (input: RunAgentInput) => {
          captured = input;
          return fakeRun("It looks navy blue.");
        },
        resolveAttachments: async () => ({
          forAgent: [{ url: "https://signed.example.com/x?sig=1", mime: "image/jpeg" }],
          forDb: [{ type: "image", url: `https://r2/${key}`, mime: "image/jpeg", bytes: 1234 }],
        }),
      },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("X-Chaty-Outcome")).toBe("served");
    // the presigned image part reached the vision model
    expect(captured).not.toBeNull();
    expect(captured!.attachments).toEqual([{ url: "https://signed.example.com/x?sig=1", mime: "image/jpeg" }]);
    // still exactly one credit — an image reply costs the same as any reply
    expect(await balanceOf(tenant.id)).toBe(4);

    // the user turn persisted its durable attachment row
    const convoId = res.headers.get("X-Chaty-Conversation-Id");
    const rows = await withTenant(tenant.id, (tx) =>
      tx.query.messages.findMany({
        columns: { role: true, attachments: true },
        where: (m, { and, eq }) => and(eq(m.tenantId, tenant.id), eq(m.conversationId, convoId!)),
      }),
    );
    const userRow = rows.find((r) => r.role === "user");
    expect(userRow?.attachments).toEqual([
      { type: "image", url: `https://r2/${key}`, mime: "image/jpeg", bytes: 1234 },
    ]);
  });

  it("§14.3 image-only turn (no caption) is accepted; a neutral caption stands in", async () => {
    const tenant = await createTenant({ creditBalance: 2 });
    const token = signAnonToken(tenant.id, { anonId: "anonIMGONLY" });
    const key = `uploads/${tenant.id}/2026/07/${crypto.randomUUID()}.png`;
    let captured: RunAgentInput | null = null;
    const res = await handleChat(
      makeRequest({
        publicKey: tenant.publicKey,
        anonToken: token,
        attachments: [{ key, mime: "image/png", bytes: 10 }],
      }),
      {
        rateLimiter: new InMemoryRateLimiter(),
        runAgent: async (input: RunAgentInput) => {
          captured = input;
          return fakeRun("ok");
        },
        resolveAttachments: async () => ({
          forAgent: [{ url: "https://signed.example.com/y", mime: "image/png" }],
          forDb: [{ type: "image", url: `https://r2/${key}`, mime: "image/png", bytes: 10 }],
        }),
      },
    );
    expect(res.status).toBe(200);
    expect(captured!.message.length).toBeGreaterThan(0); // a caption was substituted
  });

  it("rejects a malformed attachment key at the schema boundary (400)", async () => {
    const tenant = await createTenant({ creditBalance: 2 });
    const token = signAnonToken(tenant.id, { anonId: "anonBADKEY" });
    const res = await handleChat(
      makeRequest({
        publicKey: tenant.publicKey,
        anonToken: token,
        message: "x",
        attachments: [{ key: "../etc/passwd", mime: "image/jpeg", bytes: 5 }],
      }),
      servedDeps("unused"),
    );
    expect(res.status).toBe(400);
  });

  it("model error → refund (balance restored) + generic 503, never the offline fallback", async () => {
    const tenant = await createTenant({ creditBalance: 4 });
    const token = signAnonToken(tenant.id, { anonId: "anonERR" });
    const res = await handleChat(
      makeRequest({ publicKey: tenant.publicKey, anonToken: token, message: "boom" }),
      {
        runAgent: async () => {
          throw new Error("upstream model exploded");
        },
        rateLimiter: new InMemoryRateLimiter(),
      },
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("X-Chaty-Outcome")).toBe("error");
    const body = await res.json();
    expect(body).toMatchObject({ error: "temporarily_unavailable" });
    // Refunded: reserve -1 then +1 → back to 4.
    expect(await balanceOf(tenant.id)).toBe(4);
    const rows = await ledgerRows(tenant.id);
    expect(rows.some((r) => r.reason === "ai_reply")).toBe(true);
    expect(rows.some((r) => r.reason === "refund")).toBe(true);
  });

  it("model timeout (wedged LiteLLM) → refund + generic 503, never a hang", async () => {
    // A ModelTimeoutError from runAgent (the agent aborts a wedged/unreachable
    // LiteLLM) must be handled exactly like any transient model error: the
    // reserved credit is refunded and the customer sees the generic "try again",
    // rather than the request hanging on the model forever.
    const tenant = await createTenant({ creditBalance: 4 });
    const token = signAnonToken(tenant.id, { anonId: "anonTMO" });
    const res = await handleChat(
      makeRequest({ publicKey: tenant.publicKey, anonToken: token, message: "boom" }),
      {
        runAgent: async () => {
          throw new ModelTimeoutError(60_000);
        },
        rateLimiter: new InMemoryRateLimiter(),
      },
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("X-Chaty-Outcome")).toBe("error");
    expect(await res.json()).toMatchObject({ error: "temporarily_unavailable" });
    // Reserve -1 then +1 refund → back to 4 (never a leaked credit).
    expect(await balanceOf(tenant.id)).toBe(4);
    const rows = await ledgerRows(tenant.id);
    expect(rows.some((r) => r.reason === "ai_reply")).toBe(true);
    expect(rows.some((r) => r.reason === "refund")).toBe(true);
  });

  it("unknown public key → 401", async () => {
    const res = await handleChat(
      makeRequest({ publicKey: "pk_test_nope_000000", anonToken: "x", message: "hi" }),
      servedDeps("unused"),
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: "unknown_tenant" });
  });
});

// ---------------------------------------------------------------------------
// handleAnonToken
// ---------------------------------------------------------------------------

describe("handleAnonToken", () => {
  it("mints a verifiable token (Turnstile disabled in dev), and renews preserving anonId", async () => {
    const tenant = await createTenant({ creditBalance: 0 });
    const rl = new InMemoryRateLimiter();
    const req = new Request("http://localhost/v1/anon-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publicKey: tenant.publicKey }),
    });
    const res = await handleAnonToken(req, { rateLimiter: rl, env: { ...process.env, TURNSTILE_SECRET_KEY: "" } });
    expect(res.status).toBe(200);
    const { anonToken } = (await res.json()) as { anonToken: string };
    const claim = verifyAnonToken(tenant.id, anonToken);
    expect(claim).not.toBeNull();

    // Renewal keeps the same anonId.
    const renewReq = new Request("http://localhost/v1/anon-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publicKey: tenant.publicKey, anonToken }),
    });
    const renewRes = await handleAnonToken(renewReq, { rateLimiter: rl, env: { ...process.env, TURNSTILE_SECRET_KEY: "" } });
    const renewed = (await renewRes.json()) as { anonToken: string };
    expect(verifyAnonToken(tenant.id, renewed.anonToken)?.anonId).toBe(claim?.anonId);
  });
});

// ---------------------------------------------------------------------------
// handleContact
// ---------------------------------------------------------------------------

describe("handleContact", () => {
  it("saves a contact + handoff for the owning visitor, 403 for a foreign conversation", async () => {
    const tenant = await createTenant({ creditBalance: 0 });
    const token = signAnonToken(tenant.id, { anonId: "anonCONT" });

    const handoffs: unknown[] = [];
    const notifier = {
      async handoff(p: unknown) {
        handoffs.push(p);
      },
      async lowCredits() {},
    };

    const res = await handleContact(
      new Request("http://localhost/v1/handoff/contact", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          publicKey: tenant.publicKey,
          anonToken: token,
          email: "visitor@example.com",
          message: "please call me",
        }),
      }),
      { rateLimiter: new InMemoryRateLimiter(), notifier },
    );
    expect(res.status).toBe(200);
    const { conversationId } = (await res.json()) as { conversationId: string };
    expect(conversationId).toBeTruthy();
    expect(handoffs.length).toBe(1);

    // A handoff row exists for that conversation.
    const rows = await withTenant(tenant.id, (tx) =>
      tx.query.handoffs.findMany({
        columns: { contactEmail: true },
        where: (h, { and, eq }) => and(eq(h.tenantId, tenant.id), eq(h.conversationId, conversationId)),
      }),
    );
    expect(rows.some((r) => r.contactEmail === "visitor@example.com")).toBe(true);

    // A different visitor cannot attach to this conversation.
    const tokenOther = signAnonToken(tenant.id, { anonId: "anonOTHER" });
    const foreign = await handleContact(
      new Request("http://localhost/v1/handoff/contact", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          publicKey: tenant.publicKey,
          anonToken: tokenOther,
          conversationId,
          phone: "+100000000",
        }),
      }),
      { rateLimiter: new InMemoryRateLimiter(), notifier },
    );
    expect(foreign.status).toBe(403);
  });
});
