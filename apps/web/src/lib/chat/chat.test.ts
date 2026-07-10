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
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closePools,
  creditLedger,
  getAppDb,
  tenants,
  withTenant,
} from "@chaty/db";
import {
  drizzleOperators,
  LoggingNotifier,
  signAnonToken,
  verifyAnonToken,
  type NotifyLogRecord,
} from "@chaty/core";
import type { AgentRun, RunAgentInput } from "@chaty/agent";
import {
  handleAnonToken,
  handleChat,
  handleContact,
  InMemoryRateLimiter,
  isBudgetExceeded,
  checkOrigin,
  reserveCredit,
  refundCredit,
  resolveConversation,
  type WidgetDeps,
} from "./index";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const createdTenantIds: string[] = [];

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
  const { eq } = drizzleOperators();
  for (const id of createdTenantIds) {
    await getAppDb().delete(tenants).where(eq(tenants.id, id)).catch(() => {});
  }
  await closePools();
});

// ---------------------------------------------------------------------------
// Pure units
// ---------------------------------------------------------------------------

describe("InMemoryRateLimiter", () => {
  it("allows up to the limit then blocks, and resets after the window", () => {
    let now = 1_000;
    const rl = new InMemoryRateLimiter(() => now);
    expect(rl.hit("k", 2, 100).allowed).toBe(true);
    expect(rl.hit("k", 2, 100).allowed).toBe(true);
    expect(rl.hit("k", 2, 100).allowed).toBe(false); // 3rd over the cap
    now += 101;
    expect(rl.hit("k", 2, 100).allowed).toBe(true); // window rolled over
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
