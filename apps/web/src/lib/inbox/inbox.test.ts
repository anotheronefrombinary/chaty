/**
 * §11.4 takeover-transport tests.
 *
 * Coverage (per the task brief):
 *  - stream auth: a foreign conversation → 403 (widget token that does not own it)
 *  - seq-based replay correctness (both the pure query and through the SSE stream)
 *  - takeover / handback status transitions
 *  - a human reply NOTIFIES an open subscriber, and the message reaches an open
 *    stream end-to-end (initial replay → takeover status push → human-reply push)
 *
 * Each test provisions its own throwaway tenant in the live `chaty` DB and deletes
 * it afterwards (FK cascade cleans the children); seed data is never touched.
 * Runs against real Postgres LISTEN/NOTIFY — the transport IS the DB behaviour.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closePools,
  conversations,
  endUsers,
  getAppDb,
  messages,
  tenants,
  user,
  withTenant,
} from "@chaty/db";
import { drizzleOperators, signAnonToken, verifyAnonToken } from "@chaty/core";
import { getTenantByPublicKey } from "../chat";
import {
  authorizeStream,
  closeConversationBus,
  conversationBus,
  handbackConversation,
  handleStream,
  maxSeq,
  notifyConversation,
  openStreamCount,
  replayMessages,
  replyToConversation,
  takeoverConversation,
  type StreamDeps,
} from "./index";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const createdTenantIds: string[] = [];
const createdUserIds: string[] = [];

/** A real better-auth user row — assigned_user_id has an FK to `user`. */
async function createUser(): Promise<string> {
  const id = crypto.randomUUID();
  await getAppDb()
    .insert(user)
    .values({ id, name: `Agent ${id.slice(0, 8)}`, email: `agent-${id}@example.test` });
  createdUserIds.push(id);
  return id;
}

async function createTenant(): Promise<{ id: string; publicKey: string }> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const publicKey = `pk_test_inbox_${suffix}`;
  const [row] = await getAppDb()
    .insert(tenants)
    .values({
      name: `Inbox Test ${suffix}`,
      slug: `inbox-test-${suffix}`,
      publicKey,
      creditBalance: 0,
      settings: {},
    })
    .returning({ id: tenants.id });
  if (!row) throw new Error("createTenant: no row");
  createdTenantIds.push(row.id);
  return { id: row.id, publicKey };
}

async function createEndUser(tenantId: string, anonId: string): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx
      .insert(endUsers)
      .values({ tenantId, anonId })
      .returning({ id: endUsers.id });
    if (!row) throw new Error("createEndUser: no row");
    return row.id;
  });
}

async function createConversation(
  tenantId: string,
  endUserId: string,
  status = "ai",
): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx
      .insert(conversations)
      .values({ tenantId, endUserId, channel: "widget", status })
      .returning({ id: conversations.id });
    if (!row) throw new Error("createConversation: no row");
    return row.id;
  });
}

async function insertMessage(
  tenantId: string,
  conversationId: string,
  role: string,
  content: string,
): Promise<number> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx
      .insert(messages)
      .values({ tenantId, conversationId, role, content })
      .returning({ seq: messages.seq });
    if (!row) throw new Error("insertMessage: no row");
    return Number(row.seq);
  });
}

async function statusOf(tenantId: string, conversationId: string): Promise<{ status: string; assignedUserId: string | null }> {
  return withTenant(tenantId, async (tx) => {
    const c = await tx.query.conversations.findFirst({
      columns: { status: true, assignedUserId: true },
      where: (x, { and, eq }) => and(eq(x.id, conversationId), eq(x.tenantId, tenantId)),
    });
    if (!c) throw new Error("statusOf: conversation missing");
    return { status: c.status, assignedUserId: c.assignedUserId };
  });
}

/** Real widget-path deps; admin/session path is never taken in these tests. */
function widgetDeps(overrides?: Partial<StreamDeps>): Partial<StreamDeps> {
  return {
    getTenantByPublicKey,
    verifyAnonToken,
    resolveAdmin: async () => new Response(JSON.stringify({ error: "unauthenticated" }), { status: 401 }),
    subscribe: (id, h) => conversationBus.subscribe(id, h),
    heartbeatMs: 1_000_000,
    maxStreams: 1000,
    ...overrides,
  };
}

function streamUrl(params: Record<string, string>): string {
  const u = new URL("http://localhost/v1/stream");
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

// ---------------------------------------------------------------------------
// SSE collector — parses the server event framing and lets a test await a match.
// ---------------------------------------------------------------------------

interface SseEvent {
  event?: string;
  id?: string;
  data?: string;
}

class Collector {
  readonly events: SseEvent[] = [];
  private buf = "";
  private readonly dec = new TextDecoder();
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly waiters: { pred: (e: SseEvent) => boolean; resolve: (e: SseEvent) => void }[] = [];

  constructor(body: ReadableStream<Uint8Array>) {
    this.reader = body.getReader();
    void this.pump();
  }

  private async pump(): Promise<void> {
    try {
      for (;;) {
        const { value, done } = await this.reader.read();
        if (done) break;
        if (value) this.buf += this.dec.decode(value, { stream: true });
        this.drain();
      }
    } catch {
      /* reader cancelled */
    }
  }

  private drain(): void {
    let idx: number;
    while ((idx = this.buf.indexOf("\n\n")) !== -1) {
      const block = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 2);
      if (block === "" || block.startsWith(":")) continue; // heartbeat / comment
      const ev: SseEvent = {};
      for (const line of block.split("\n")) {
        const c = line.indexOf(":");
        if (c === -1) continue;
        const field = line.slice(0, c);
        const val = line.slice(c + 1).replace(/^ /, "");
        if (field === "event") ev.event = val;
        else if (field === "id") ev.id = val;
        else if (field === "data") ev.data = val;
      }
      this.events.push(ev);
      for (const w of this.waiters.slice()) {
        if (w.pred(ev)) {
          w.resolve(ev);
          const i = this.waiters.indexOf(w);
          if (i !== -1) this.waiters.splice(i, 1);
        }
      }
    }
  }

  waitFor(pred: (e: SseEvent) => boolean, ms = 4000): Promise<SseEvent> {
    const existing = this.events.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise<SseEvent>((resolve, reject) => {
      const w = { pred, resolve };
      this.waiters.push(w);
      setTimeout(() => {
        const i = this.waiters.indexOf(w);
        if (i !== -1) this.waiters.splice(i, 1);
        reject(new Error("waitFor timeout"));
      }, ms);
    });
  }

  async cancel(): Promise<void> {
    try {
      await this.reader.cancel();
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------

let agentUserId: string;

beforeAll(async () => {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL unset — load /var/chaty/.env");
  if (!process.env.ANON_TOKEN_SECRET) throw new Error("ANON_TOKEN_SECRET unset — load /var/chaty/.env");
  agentUserId = await createUser();
});

afterAll(async () => {
  const { eq } = drizzleOperators();
  // deleting the tenant cascades to end_users / conversations / messages
  for (const id of createdTenantIds) {
    await getAppDb().delete(tenants).where(eq(tenants.id, id)).catch(() => {});
  }
  for (const id of createdUserIds) {
    await getAppDb().delete(user).where(eq(user.id, id)).catch(() => {});
  }
  await closeConversationBus();
  await closePools();
});

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

describe("stream authorization", () => {
  it("403s a widget token that does not own the conversation", async () => {
    const tenant = await createTenant();
    const ownerAnon = "owner-anon-id";
    const ownerId = await createEndUser(tenant.id, ownerAnon);
    const conversationId = await createConversation(tenant.id, ownerId);

    // A token for a DIFFERENT visitor (no end_user, and certainly not the owner).
    const foreignToken = signAnonToken(tenant.id, { anonId: "some-other-visitor" });
    const res = await handleStream(
      new Request(streamUrl({ conversation: conversationId, key: tenant.publicKey, token: foreignToken })),
      widgetDeps(),
    );
    expect(res.status).toBe(403);
    await res.body?.cancel();
  });

  it("403s a within-tenant IDOR (a real other visitor's conversation)", async () => {
    const tenant = await createTenant();
    const aId = await createEndUser(tenant.id, "visitor-a");
    const bId = await createEndUser(tenant.id, "visitor-b");
    const aConversation = await createConversation(tenant.id, aId);
    void bId;

    const bToken = signAnonToken(tenant.id, { anonId: "visitor-b" });
    const auth = await authorizeStream(
      new Request(streamUrl({ conversation: aConversation, key: tenant.publicKey, token: bToken })),
      {
        getTenantByPublicKey,
        verifyAnonToken,
        resolveAdmin: async () => new Response(null, { status: 401 }),
        subscribe: () => () => {},
        heartbeatMs: 1_000_000,
        maxStreams: 1000,
      },
    );
    expect(auth).toBeInstanceOf(Response);
    expect((auth as Response).status).toBe(403);
  });

  it("400s a malformed conversation id", async () => {
    const tenant = await createTenant();
    const token = signAnonToken(tenant.id, { anonId: "x" });
    const res = await handleStream(
      new Request(streamUrl({ conversation: "not-a-uuid", key: tenant.publicKey, token })),
      widgetDeps(),
    );
    expect(res.status).toBe(400);
    await res.body?.cancel();
  });
});

// ---------------------------------------------------------------------------
// Replay
// ---------------------------------------------------------------------------

describe("seq-based replay", () => {
  it("returns only messages after the cursor, in seq order", async () => {
    const tenant = await createTenant();
    const euId = await createEndUser(tenant.id, "replay-anon");
    const conv = await createConversation(tenant.id, euId);

    const s1 = await insertMessage(tenant.id, conv, "user", "one");
    const s2 = await insertMessage(tenant.id, conv, "assistant", "two");
    const s3 = await insertMessage(tenant.id, conv, "user", "three");
    expect(s1).toBeLessThan(s2);
    expect(s2).toBeLessThan(s3);

    const all = await replayMessages(tenant.id, conv, 0);
    expect(all.map((m) => m.content)).toEqual(["one", "two", "three"]);
    expect(all.map((m) => m.seq)).toEqual([s1, s2, s3]);

    const afterFirst = await replayMessages(tenant.id, conv, s1);
    expect(afterFirst.map((m) => m.content)).toEqual(["two", "three"]);

    const afterLast = await replayMessages(tenant.id, conv, s3);
    expect(afterLast).toEqual([]);

    expect(await maxSeq(tenant.id, conv)).toBe(s3);
  });

  it("scopes replay to the conversation (never bleeds a sibling thread)", async () => {
    const tenant = await createTenant();
    const euId = await createEndUser(tenant.id, "scope-anon");
    const a = await createConversation(tenant.id, euId);
    const b = await createConversation(tenant.id, euId);
    await insertMessage(tenant.id, a, "user", "in-a");
    await insertMessage(tenant.id, b, "user", "in-b");

    const fromA = await replayMessages(tenant.id, a, 0);
    expect(fromA.map((m) => m.content)).toEqual(["in-a"]);
  });
});

// ---------------------------------------------------------------------------
// Status transitions
// ---------------------------------------------------------------------------

describe("takeover / handback", () => {
  it("takeover sets human + assignment; handback restores ai + clears it", async () => {
    const tenant = await createTenant();
    const euId = await createEndUser(tenant.id, "takeover-anon");
    const conv = await createConversation(tenant.id, euId);
    const userId = agentUserId;

    const t = await takeoverConversation(tenant.id, conv, userId);
    expect(t).toEqual({ ok: true, status: "human" });
    expect(await statusOf(tenant.id, conv)).toEqual({ status: "human", assignedUserId: userId });

    const h = await handbackConversation(tenant.id, conv);
    expect(h).toEqual({ ok: true, status: "ai" });
    expect(await statusOf(tenant.id, conv)).toEqual({ status: "ai", assignedUserId: null });
  });

  it("takeover on a missing conversation → not_found", async () => {
    const tenant = await createTenant();
    const res = await takeoverConversation(tenant.id, crypto.randomUUID(), "u");
    expect(res).toEqual({ ok: false, reason: "not_found" });
  });

  it("reply requires human mode and costs 0 credits", async () => {
    const tenant = await createTenant();
    const euId = await createEndUser(tenant.id, "reply-anon");
    const conv = await createConversation(tenant.id, euId);

    const blocked = await replyToConversation(tenant.id, conv, "too soon");
    expect(blocked).toEqual({ ok: false, reason: "not_human" });

    await takeoverConversation(tenant.id, conv, agentUserId);
    const ok = await replyToConversation(tenant.id, conv, "hello from a human");
    expect(ok.ok).toBe(true);

    // Stored as an assistant-role message; ledger untouched (0 credits).
    const msgs = await replayMessages(tenant.id, conv, 0);
    const human = msgs.find((m) => m.content === "hello from a human");
    expect(human?.role).toBe("assistant");

    const ledger = await withTenant(tenant.id, (tx) =>
      tx.query.creditLedger.findMany({ where: (l, { eq }) => eq(l.tenantId, tenant.id) }),
    );
    expect(ledger).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Notify wake
// ---------------------------------------------------------------------------

describe("notify wake", () => {
  it("a human reply wakes an open subscriber", async () => {
    const tenant = await createTenant();
    const euId = await createEndUser(tenant.id, "wake-anon");
    const conv = await createConversation(tenant.id, euId);
    await takeoverConversation(tenant.id, conv, agentUserId);

    let woken = 0;
    const unsub = conversationBus.subscribe(conv, () => {
      woken += 1;
    });
    try {
      const r = await replyToConversation(tenant.id, conv, "ping");
      expect(r.ok).toBe(true);
      await notifyConversation(conv, { type: "message", seq: (r as { seq: number }).seq });
      // localWake fires synchronously inside notifyConversation.
      expect(woken).toBeGreaterThanOrEqual(1);
    } finally {
      unsub();
    }
  });
});

// ---------------------------------------------------------------------------
// End-to-end stream: replay → takeover status push → human-reply push
// ---------------------------------------------------------------------------

describe("GET /v1/stream (widget)", () => {
  it("replays history, then pushes takeover status and a human reply live", async () => {
    const tenant = await createTenant();
    const anonId = "e2e-anon";
    const euId = await createEndUser(tenant.id, anonId);
    const conv = await createConversation(tenant.id, euId);
    const seeded = await insertMessage(tenant.id, conv, "user", "first customer line");

    const token = signAnonToken(tenant.id, { anonId });
    const ac = new AbortController();
    const res = await handleStream(
      new Request(streamUrl({ conversation: conv, key: tenant.publicKey, token }), { signal: ac.signal }),
      widgetDeps(),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");
    const collector = new Collector(res.body!);

    try {
      // Initial: a status event + replay of the seeded message.
      const initialStatus = await collector.waitFor((e) => e.event === "status");
      expect(JSON.parse(initialStatus.data!)).toEqual({ status: "ai" });
      const replayMsg = await collector.waitFor(
        (e) => e.event === "message" && !!e.data && e.data.includes("first customer line"),
      );
      expect(JSON.parse(replayMsg.data!)).toMatchObject({ seq: seeded, role: "user", content: "first customer line" });

      // Takeover → "a human has joined" status push.
      await takeoverConversation(tenant.id, conv, agentUserId);
      await notifyConversation(conv, { type: "status", status: "human" });
      const humanStatus = await collector.waitFor(
        (e) => e.event === "status" && !!e.data && e.data.includes("human"),
      );
      expect(JSON.parse(humanStatus.data!)).toEqual({ status: "human" });

      // Human reply → live message push, with an id (seq) for Last-Event-ID resume.
      const reply = await replyToConversation(tenant.id, conv, "a human replies");
      expect(reply.ok).toBe(true);
      await notifyConversation(conv, { type: "message", seq: (reply as { seq: number }).seq });
      const replyMsg = await collector.waitFor(
        (e) => e.event === "message" && !!e.data && e.data.includes("a human replies"),
      );
      expect(JSON.parse(replyMsg.data!)).toMatchObject({ role: "assistant", content: "a human replies" });
      expect(replyMsg.id).toBe(String((reply as { seq: number }).seq));
    } finally {
      ac.abort();
      await collector.cancel();
    }
  });

  it("resumes from Last-Event-ID (only newer messages replay)", async () => {
    const tenant = await createTenant();
    const anonId = "resume-anon";
    const euId = await createEndUser(tenant.id, anonId);
    const conv = await createConversation(tenant.id, euId);
    const s1 = await insertMessage(tenant.id, conv, "user", "old-1");
    const s2 = await insertMessage(tenant.id, conv, "assistant", "old-2");

    const token = signAnonToken(tenant.id, { anonId });
    const ac = new AbortController();
    const res = await handleStream(
      new Request(streamUrl({ conversation: conv, key: tenant.publicKey, token }), {
        signal: ac.signal,
        headers: { "Last-Event-ID": String(s1) },
      }),
      widgetDeps(),
    );
    const collector = new Collector(res.body!);
    try {
      // s2 replays (seq > s1); s1 must NOT.
      const msg = await collector.waitFor((e) => e.event === "message");
      expect(JSON.parse(msg.data!)).toMatchObject({ seq: s2, content: "old-2" });
      // Give the stream a beat; assert nothing carried "old-1".
      await new Promise((r) => setTimeout(r, 150));
      expect(collector.events.some((e) => !!e.data && e.data.includes("old-1"))).toBe(false);
    } finally {
      ac.abort();
      await collector.cancel();
    }
  });
});

// ---------------------------------------------------------------------------
// Per-container cap
// ---------------------------------------------------------------------------

describe("open-stream cap", () => {
  it("rejects a new stream once the container cap is reached", async () => {
    const tenant = await createTenant();
    const anonId = "cap-anon";
    const euId = await createEndUser(tenant.id, anonId);
    const conv = await createConversation(tenant.id, euId);
    const token = signAnonToken(tenant.id, { anonId });
    const baseline = openStreamCount();

    const ac = new AbortController();
    const first = await handleStream(
      new Request(streamUrl({ conversation: conv, key: tenant.publicKey, token }), { signal: ac.signal }),
      widgetDeps({ maxStreams: baseline + 1 }),
    );
    expect(first.status).toBe(200);
    expect(openStreamCount()).toBe(baseline + 1);

    const second = await handleStream(
      new Request(streamUrl({ conversation: conv, key: tenant.publicKey, token })),
      widgetDeps({ maxStreams: baseline + 1 }),
    );
    expect(second.status).toBe(503);
    await second.body?.cancel();

    // Aborting the first frees its slot.
    ac.abort();
    await first.body?.cancel();
    await new Promise((r) => setTimeout(r, 20));
    expect(openStreamCount()).toBe(baseline);
  });
});
