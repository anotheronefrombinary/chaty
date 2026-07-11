/**
 * HTTP-level isolation matrix for the final-audit PRIVACY surface — SPEC §14.6
 * (per-end-user data-subject export + hard-delete erasure), §15.2 (profile +
 * handoff-rules Settings), and §14.3 (customer image upload). The companion of
 * http.test.ts / http-chat.test.ts; this file owns the punch-list routes those
 * two only reach through their unauthenticated 401 sweep.
 *
 * Everything goes through the REAL stack booted against chaty_test: better-auth
 * signup → session cookies → Next route handlers → guard.ts / the anon-token
 * HMAC → @chaty/core/pii (eraseEndUser / exportEndUser) → withTenant/RLS. The
 * server is booted with a DUMMY UPLOADS_S3_* config (an unroutable endpoint) so
 * the §14.3 upload gate is OPEN and the anon-token/size/type checks run over the
 * real /v1/upload route — the same belt http-billing.test.ts uses for the dummy
 * Stripe keys. No test ever sends a VALID image, so the S3 PUT (step 6) is never
 * reached and the dummy endpoint is never contacted.
 *
 * The matrix (SPEC §3 item 4 — foreign is indistinguishable from nonexistent):
 *   - three actors: tenant A owner, tenant B owner, and a NON-owner member of A;
 *   - §14.6: B can neither EXPORT nor ERASE A's end user (uniform 404, A's PII
 *     survives); a non-owner member of A can export (member read) but NOT erase
 *     (403 owner-only); A's owner export returns A's PII and NONE of B's; A's
 *     owner erase scrubs the orders' PII (totals kept) and cascade-deletes the
 *     conversation + messages — and, the load-bearing cross-tenant assertion,
 *     B's identical-shaped end user / order PII / conversation / messages are
 *     left COMPLETELY UNTOUCHED;
 *   - §15.2: profile is session-scoped (A never sees B's identity and vice
 *     versa) and §5.4 mass-assignment-proof (a smuggled email/role → 400, only
 *     `name` is ever editable); handoff rules are tenant-scoped (each tenant
 *     reads only its own guidance) and owner-gated (a member → 403);
 *   - §14.3: a foreign anon token (B's) on A's public key → 401 bad_token, an
 *     absent token → 400, an unknown key → 401, an oversized file → 413, a
 *     non-image → 415 — the auth/size/type boundary of the live upload route.
 *
 * Fast-skip: CHATY_SKIP_HTTP=1 skips this whole (server-backed) file. Tagged
 * describe.sequential — later blocks consume state (tenants, tokens) earlier
 * ones create.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, CookieJar, startWebServer, type WebServer } from "./http-helpers.js";
import { adminPool } from "./helpers.js";

const SKIP_HTTP = process.env["CHATY_SKIP_HTTP"] === "1";
const httpDescribe = SKIP_HTTP ? describe.skip : describe.sequential;

/** Must exceed MAX_UPLOAD_BYTES (5 MB, apps/web/src/lib/uploads/image.ts). */
const OVERSIZED_BYTES = 6 * 1024 * 1024;
/** Valid-but-nonexistent uuid for the shape-of-id probes. */
const FALLBACK_UUID = "00000000-0000-4000-8000-000000000000";

// --- per-run actors (unique emails: watch-mode re-runs must not collide) ---
const runNonce = randomUUID().slice(0, 8);
const PASSWORD = "correct-horse-battery";
const jarA = new CookieJar(); // tenant A owner
const jarB = new CookieJar(); // tenant B owner
const jarMemberA = new CookieJar(); // a NON-owner member of tenant A
const emailA = `privacy-a-${runNonce}@isolation.test`;
const emailB = `privacy-b-${runNonce}@isolation.test`;
const emailMemberA = `privacy-member-a-${runNonce}@isolation.test`;

// --- tenant state produced by the provisioning block ---
let tenantAId: string | undefined;
let tenantBId: string | undefined;
let publicKeyA: string | undefined;
let publicKeyB: string | undefined;
let anonTokenA: string | undefined;
let anonTokenB: string | undefined;

/**
 * One deterministic PII fixture per tenant, seeded directly as chaty_admin: an
 * end_user carrying real identifiers, a widget conversation with a user message
 * (with an image attachment) + an assistant reply, a handoff, and an order whose
 * customer fields are all populated. A and B are byte-for-byte the same SHAPE so
 * "A's erase left B intact" is a meaningful cross-tenant claim.
 */
interface PiiFixture {
  endUserId: string;
  conversationId: string;
  orderId: string;
  userMsgId: string;
  assistantMsgId: string;
  handoffId: string;
  name: string;
  email: string;
  phone: string;
  address: string;
  comment: string;
}
function makePii(label: "A" | "B"): PiiFixture {
  return {
    endUserId: randomUUID(),
    conversationId: randomUUID(),
    orderId: randomUUID(),
    userMsgId: randomUUID(),
    assistantMsgId: randomUUID(),
    handoffId: randomUUID(),
    name: `${label} Subject ${runNonce}`,
    email: `${label.toLowerCase()}-subject-${runNonce}@example.test`,
    phone: `+9955000000${label === "A" ? "1" : "2"}`,
    address: `${label} Data Street 1, ${label}-ville`,
    comment: `${label}: leave at the door`,
  };
}
const piiA = makePii("A");
const piiB = makePii("B");

// --- tiny unknown-body accessors (route responses are untyped JSON) ---
const rec = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
const errorCode = (res: { body: unknown }): unknown => rec(res.body)["error"];
const tenantOf = (res: { body: unknown }): Record<string, unknown> =>
  rec(rec(res.body)["tenant"]);
const userOf = (res: { body: unknown }): Record<string, unknown> =>
  rec(rec(res.body)["user"]);
const erasedOf = (res: { body: unknown }): Record<string, unknown> =>
  rec(rec(res.body)["erased"]);

// --- chaty_admin probes (bypass RLS): seed fixtures + verify DB state cross-tenant ---
async function userIdByEmail(email: string): Promise<string> {
  const res = await adminPool().query<{ id: string }>(
    `select id from "user" where email = $1`,
    [email],
  );
  const id = res.rows[0]?.id;
  if (!id) throw new Error(`no user row for ${email}`);
  return id;
}

async function seedCredit(tenantId: string, balance: number): Promise<void> {
  await adminPool().query(`update tenants set credit_balance = $2 where id = $1`, [
    tenantId,
    balance,
  ]);
}

async function seedPii(tenantId: string, p: PiiFixture): Promise<void> {
  const pool = adminPool();
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query(
      `insert into end_users (id, tenant_id, anon_id, name, email, notes, memory_summary)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [
        p.endUserId,
        tenantId,
        `privacy-anon-${p.endUserId.slice(0, 8)}`,
        p.name,
        p.email,
        `${p.name} — VIP note`,
        `${p.name} usually buys the blue one.`,
      ],
    );
    await client.query(
      `insert into conversations (id, tenant_id, end_user_id, channel, status)
       values ($1, $2, $3, 'widget', 'ai')`,
      [p.conversationId, tenantId, p.endUserId],
    );
    await client.query(
      `insert into messages (id, tenant_id, conversation_id, role, content, attachments)
       values
         ($1, $2, $3, 'user',      $4, $5),
         ($6, $2, $3, 'assistant', $7, '[]'::jsonb)`,
      [
        p.userMsgId,
        tenantId,
        p.conversationId,
        `Here's my receipt, I'm ${p.name}`,
        JSON.stringify([
          {
            type: "image",
            url: `https://uploads.isolation.test/${tenantId}/${p.userMsgId}.png`,
            mime: "image/png",
            bytes: 4096,
          },
        ]),
        p.assistantMsgId,
        `Thanks ${p.name}, order confirmed.`,
      ],
    );
    await client.query(
      `insert into handoffs (id, tenant_id, conversation_id, reason, contact_email, contact_phone)
       values ($1, $2, $3, 'customer asked for a human', $4, $5)`,
      [p.handoffId, tenantId, p.conversationId, p.email, p.phone],
    );
    await client.query(
      `insert into orders
         (id, tenant_id, conversation_id, end_user_id, status, items, total, currency,
          customer_name, phone, email, address, comment, source)
       values ($1, $2, $3, $4, 'new', $5, '42.00', 'USD', $6, $7, $8, $9, $10, 'agent')`,
      [
        p.orderId,
        tenantId,
        p.conversationId,
        p.endUserId,
        JSON.stringify([
          { variant_id: randomUUID(), name: "Widget", option_values: {}, qty: 1, unit_price: "42.00" },
        ]),
        p.name,
        p.phone,
        p.email,
        p.address,
        p.comment,
      ],
    );
    await client.query("commit");
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function endUserExists(id: string): Promise<boolean> {
  const res = await adminPool().query(`select 1 from end_users where id = $1`, [id]);
  return (res.rowCount ?? 0) > 0;
}
async function conversationExists(id: string): Promise<boolean> {
  const res = await adminPool().query(`select 1 from conversations where id = $1`, [id]);
  return (res.rowCount ?? 0) > 0;
}
async function messageCount(conversationId: string): Promise<number> {
  const res = await adminPool().query<{ n: string }>(
    `select count(*)::int as n from messages where conversation_id = $1`,
    [conversationId],
  );
  return Number(res.rows[0]?.n ?? -1);
}
interface OrderRow {
  customer_name: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  comment: string | null;
  total: string;
  currency: string;
}
async function orderRow(id: string): Promise<OrderRow | undefined> {
  const res = await adminPool().query<OrderRow>(
    `select customer_name, phone, email, address, comment, total::text as total, currency
       from orders where id = $1`,
    [id],
  );
  return res.rows[0];
}

// --- multipart upload helper (api() only sends JSON) ---
function bytesBlob(bytes: Uint8Array, type: string): Blob {
  // Copy into a fresh (non-shared) ArrayBuffer-backed view so the Blob ctor
  // types line up under the strict lib (Uint8Array<ArrayBuffer>).
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return new Blob([copy], { type });
}
async function upload(fields: {
  publicKey?: string | undefined;
  anonToken?: string | undefined;
  file?: Blob | null;
}): Promise<{ status: number; body: unknown }> {
  const form = new FormData();
  if (fields.publicKey !== undefined) form.set("publicKey", fields.publicKey);
  if (fields.anonToken !== undefined) form.set("anonToken", fields.anonToken);
  if (fields.file) form.set("file", fields.file, "upload.bin");
  const res = await fetch(`${server!.baseUrl}/v1/upload`, {
    method: "POST",
    body: form,
    // 60s to match api()'s ceiling — the first /v1/upload hit cold-compiles the
    // route (sharp + the S3 client graph) on a freshly-booted dev server.
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  let parsed: unknown;
  if (text !== "") {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return { status: res.status, body: parsed };
}

let server: WebServer | undefined;

httpDescribe("privacy + uploads HTTP matrix (real app, dummy R2, chaty_test)", () => {
  beforeAll(async () => {
    // Dummy UPLOADS_S3_* → the §14.3 gate opens; the endpoint is unroutable and
    // is never contacted because no test sends a valid image (S3 PUT is step 6).
    server = await startWebServer({
      UPLOADS_S3_ENDPOINT: "http://127.0.0.1:9/uploads-isolation-never",
      UPLOADS_S3_BUCKET: "chaty-isolation-test",
      UPLOADS_S3_ACCESS_KEY_ID: "dummy-access-key-id",
      UPLOADS_S3_SECRET_ACCESS_KEY: "dummy-secret-access-key",
      UPLOADS_S3_REGION: "auto",
    });
  }, 150_000);

  afterAll(async () => {
    await server?.stop();
  }, 30_000);

  // -------------------------------------------------------------------------
  describe("provision A owner, B owner, and a non-owner member of A", () => {
    it("signs up + bootstraps A and B and enrolls a member on A", async () => {
      for (const [jar, name, email] of [
        [jarA, "Privacy Owner A", emailA],
        [jarB, "Privacy Owner B", emailB],
        [jarMemberA, "Privacy Member A", emailMemberA],
      ] as const) {
        const signup = await api(jar, "POST", "/api/auth/sign-up/email", {
          name,
          email,
          password: PASSWORD,
        });
        expect(signup.status, JSON.stringify(signup.body)).toBe(200);
      }

      const bootA = await api(jarA, "POST", "/api/admin/bootstrap", {
        businessName: "Privacy Tenant A",
        currency: "USD",
      });
      expect(bootA.status, JSON.stringify(bootA.body)).toBe(201);
      tenantAId = tenantOf(bootA)["id"] as string;
      publicKeyA = tenantOf(bootA)["publicKey"] as string;

      const bootB = await api(jarB, "POST", "/api/admin/bootstrap", {
        businessName: "Privacy Tenant B",
        currency: "USD",
      });
      expect(bootB.status, JSON.stringify(bootB.body)).toBe(201);
      tenantBId = tenantOf(bootB)["id"] as string;
      publicKeyB = tenantOf(bootB)["publicKey"] as string;

      expect(tenantAId).toMatch(/^[0-9a-f-]{36}$/);
      expect(tenantBId).not.toBe(tenantAId);

      // Enroll the third user as a NON-owner member of tenant A (chaty_admin).
      const memberUserId = await userIdByEmail(emailMemberA);
      await adminPool().query(
        `insert into tenant_members (tenant_id, user_id, role) values ($1, $2, 'member')`,
        [tenantAId, memberUserId],
      );

      // A few credits so the tenants look real (nothing here spends them).
      await seedCredit(tenantAId!, 10);
      await seedCredit(tenantBId!, 10);
    });

    it("seeds A and B identical-shaped end-user PII (as chaty_admin)", async () => {
      await seedPii(tenantAId!, piiA);
      await seedPii(tenantBId!, piiB);
      // Sanity: both fixtures are present before any probe touches them.
      expect(await endUserExists(piiA.endUserId)).toBe(true);
      expect(await endUserExists(piiB.endUserId)).toBe(true);
      expect(await messageCount(piiA.conversationId)).toBe(2);
      expect(await messageCount(piiB.conversationId)).toBe(2);
    });
  });

  // -------------------------------------------------------------------------
  describe("§14.6 data-subject export + erasure — cross-tenant + owner-scoping", () => {
    it("B cannot EXPORT A's end user → 404 (foreign reads as nonexistent)", async () => {
      const res = await api(jarB, "GET", `/api/admin/end-users/${piiA.endUserId}/export`);
      expect(res.status, JSON.stringify(res.body)).toBe(404);
      expect(errorCode(res)).toBe("not_found");
    });

    it("B cannot ERASE A's end user → 404, and A's data survives intact", async () => {
      const res = await api(jarB, "DELETE", `/api/admin/end-users/${piiA.endUserId}`);
      expect(res.status, JSON.stringify(res.body)).toBe(404);
      expect(errorCode(res)).toBe("not_found");
      // Nothing of A's was touched by B's rejected erase.
      expect(await endUserExists(piiA.endUserId)).toBe(true);
      const order = await orderRow(piiA.orderId);
      expect(order?.customer_name).toBe(piiA.name);
      expect(order?.email).toBe(piiA.email);
    });

    it("a non-owner member of A cannot ERASE → 403 forbidden (owner-only), data survives", async () => {
      const res = await api(jarMemberA, "DELETE", `/api/admin/end-users/${piiA.endUserId}`);
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(errorCode(res)).toBe("forbidden");
      expect(await endUserExists(piiA.endUserId)).toBe(true);
    });

    it("a non-owner member of A CAN export (member read) → 200 with A's PII", async () => {
      const res = await api(jarMemberA, "GET", `/api/admin/end-users/${piiA.endUserId}/export`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const body = rec(res.body);
      expect(rec(body["endUser"])["email"]).toBe(piiA.email);
    });

    it("a non-uuid id → uniform 404 on both export and delete (no PG error leak)", async () => {
      const exportRes = await api(jarA, "GET", "/api/admin/end-users/not-a-uuid/export");
      expect(exportRes.status, JSON.stringify(exportRes.body)).toBe(404);
      const deleteRes = await api(jarA, "DELETE", "/api/admin/end-users/not-a-uuid");
      expect(deleteRes.status, JSON.stringify(deleteRes.body)).toBe(404);
    });

    it("A's owner export → 200 carrying A's PII and NONE of B's", async () => {
      const res = await api(jarA, "GET", `/api/admin/end-users/${piiA.endUserId}/export`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const body = rec(res.body);
      expect(body["tenantId"]).toBe(tenantAId);
      expect(rec(body["endUser"])["email"]).toBe(piiA.email);
      expect(rec(body["endUser"])["name"]).toBe(piiA.name);

      const conversations = Array.isArray(body["conversations"]) ? body["conversations"] : [];
      expect(conversations.length).toBe(1);
      const messages = Array.isArray(rec(conversations[0])["messages"])
        ? (rec(conversations[0])["messages"] as unknown[])
        : [];
      expect(messages.length).toBe(2);
      // The image attachment PII is in the export…
      const withImage = messages.map(rec).find((m) => Array.isArray(m["attachments"]) && (m["attachments"] as unknown[]).length > 0);
      expect(withImage, "the user message's image attachment must be in the export").toBeDefined();

      const orders = Array.isArray(body["orders"]) ? body["orders"] : [];
      expect(orders.length).toBe(1);
      expect(rec(rec(orders[0])["customer"])["name"]).toBe(piiA.name);

      // …and not one byte of tenant B's identity leaks into A's export.
      const dump = JSON.stringify(body);
      expect(dump).not.toContain(piiB.email);
      expect(dump).not.toContain(piiB.name);
      expect(dump).not.toContain(piiB.phone);
    });

    it("A's owner erase → 200; orders scrubbed, conversation + messages cascade-deleted", async () => {
      const res = await api(jarA, "DELETE", `/api/admin/end-users/${piiA.endUserId}`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(rec(res.body)["ok"]).toBe(true);
      const erased = erasedOf(res);
      expect(erased["endUserId"]).toBe(piiA.endUserId);
      expect(erased["ordersScrubbed"]).toBe(1);
      expect(erased["conversationsDeleted"]).toBe(1);
      expect(erased["messagesDeleted"]).toBe(2);
      expect(erased["handoffsDeleted"]).toBe(1);

      // The person and everything personal is gone…
      expect(await endUserExists(piiA.endUserId)).toBe(false);
      expect(await conversationExists(piiA.conversationId)).toBe(false);
      expect(await messageCount(piiA.conversationId)).toBe(0);

      // …but the order row survives with PII emptied and totals kept (accounting).
      const order = await orderRow(piiA.orderId);
      expect(order, "the order row is retained for accounting").toBeDefined();
      expect(order?.customer_name).toBeNull();
      expect(order?.phone).toBeNull();
      expect(order?.email).toBeNull();
      expect(order?.address).toBeNull();
      expect(order?.comment).toBeNull();
      expect(order?.total).toBe("42.00");
      expect(order?.currency).toBe("USD");
    });

    it("cross-tenant scrub safety: B's end user / order PII / conversation / messages all UNTOUCHED", async () => {
      expect(await endUserExists(piiB.endUserId)).toBe(true);
      expect(await conversationExists(piiB.conversationId)).toBe(true);
      expect(await messageCount(piiB.conversationId)).toBe(2);
      const order = await orderRow(piiB.orderId);
      expect(order?.customer_name).toBe(piiB.name);
      expect(order?.phone).toBe(piiB.phone);
      expect(order?.email).toBe(piiB.email);
      expect(order?.address).toBe(piiB.address);
      expect(order?.comment).toBe(piiB.comment);
    });

    it("A's end user is gone: a re-export → 404", async () => {
      const res = await api(jarA, "GET", `/api/admin/end-users/${piiA.endUserId}/export`);
      expect(res.status, JSON.stringify(res.body)).toBe(404);
    });
  });

  // -------------------------------------------------------------------------
  describe("§15.2 profile is session-scoped + §5.4 mass-assignment-proof", () => {
    it("A sees only A's identity, B only B's — neither leaks the other's email", async () => {
      const a = await api(jarA, "GET", "/api/admin/profile");
      expect(a.status, JSON.stringify(a.body)).toBe(200);
      expect(userOf(a)["email"]).toBe(emailA);

      const b = await api(jarB, "GET", "/api/admin/profile");
      expect(b.status).toBe(200);
      expect(userOf(b)["email"]).toBe(emailB);
      expect(JSON.stringify(b.body)).not.toContain(emailA);
    });

    it("PATCH with a smuggled email/role → 400; only `name` is ever editable", async () => {
      const smuggle = await api(jarB, "PATCH", "/api/admin/profile", {
        name: "B Renamed",
        email: emailA,
        role: "admin",
      });
      expect(smuggle.status, JSON.stringify(smuggle.body)).toBe(400);
      expect(errorCode(smuggle)).toBe("invalid_body");

      // Email is unchanged after the rejected mass-assignment.
      const after = await api(jarB, "GET", "/api/admin/profile");
      expect(userOf(after)["email"]).toBe(emailB);

      // The whitelisted field DOES apply on a clean body.
      const ok = await api(jarB, "PATCH", "/api/admin/profile", { name: "B Renamed" });
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect(userOf(ok)["name"]).toBe("B Renamed");
      expect(userOf(ok)["email"]).toBe(emailB);
    });
  });

  // -------------------------------------------------------------------------
  describe("§15.2 handoff rules are tenant-scoped + owner-gated", () => {
    const guidanceA = `A-handoff-secret-${runNonce}`;
    const guidanceB = `B-handoff-secret-${runNonce}`;

    it("A and B store distinct guidance; each reads back only its own", async () => {
      const putA = await api(jarA, "PUT", "/api/admin/agent-settings/handoff", {
        guidance: guidanceA,
      });
      expect(putA.status, JSON.stringify(putA.body)).toBe(200);
      const putB = await api(jarB, "PUT", "/api/admin/agent-settings/handoff", {
        guidance: guidanceB,
      });
      expect(putB.status, JSON.stringify(putB.body)).toBe(200);

      const getA = await api(jarA, "GET", "/api/admin/agent-settings/handoff");
      expect(rec(getA.body)["guidance"]).toBe(guidanceA);
      const getB = await api(jarB, "GET", "/api/admin/agent-settings/handoff");
      expect(rec(getB.body)["guidance"]).toBe(guidanceB);
    });

    it("a non-owner member cannot write handoff rules → 403", async () => {
      const res = await api(jarMemberA, "PUT", "/api/admin/agent-settings/handoff", {
        guidance: "member should not be able to set this",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(errorCode(res)).toBe("forbidden");
      // A's guidance is untouched by the rejected write.
      const getA = await api(jarA, "GET", "/api/admin/agent-settings/handoff");
      expect(rec(getA.body)["guidance"]).toBe(guidanceA);
    });
  });

  // -------------------------------------------------------------------------
  describe("§14.3 /v1/upload — gate open (dummy R2): anon-token auth + size + type", () => {
    it("mints anon tokens for A and B", async () => {
      const mintA = await api(null, "POST", "/v1/anon-token", { publicKey: publicKeyA });
      expect(mintA.status, JSON.stringify(mintA.body)).toBe(200);
      anonTokenA = rec(mintA.body)["anonToken"] as string;
      expect(typeof anonTokenA).toBe("string");

      const mintB = await api(null, "POST", "/v1/anon-token", { publicKey: publicKeyB });
      expect(mintB.status).toBe(200);
      anonTokenB = rec(mintB.body)["anonToken"] as string;
      expect(anonTokenB).not.toBe(anonTokenA);
    });

    it("a foreign token (B's) on A's public key → 401 bad_token", async () => {
      const res = await upload({
        publicKey: publicKeyA,
        anonToken: anonTokenB,
        file: bytesBlob(new Uint8Array([1, 2, 3, 4]), "image/png"),
      });
      expect(res.status, JSON.stringify(res.body)).toBe(401);
      expect(errorCode(res)).toBe("bad_token");
    });

    it("an absent anon token → 400 bad_request", async () => {
      const res = await upload({
        publicKey: publicKeyA,
        file: bytesBlob(new Uint8Array([1, 2, 3, 4]), "image/png"),
      });
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(errorCode(res)).toBe("bad_request");
    });

    it("an unknown public key → 401 unknown_tenant", async () => {
      const res = await upload({
        publicKey: `pk_live_nope_${runNonce}`,
        anonToken: anonTokenA,
        file: bytesBlob(new Uint8Array([1, 2, 3, 4]), "image/png"),
      });
      expect(res.status, JSON.stringify(res.body)).toBe(401);
      expect(errorCode(res)).toBe("unknown_tenant");
    });

    it("an oversized file (valid token) → 413 too_large", async () => {
      const res = await upload({
        publicKey: publicKeyA,
        anonToken: anonTokenA,
        file: bytesBlob(new Uint8Array(OVERSIZED_BYTES), "image/png"),
      });
      expect(res.status, JSON.stringify(res.body)).toBe(413);
      expect(errorCode(res)).toBe("too_large");
    });

    it("a non-image (wrong magic bytes, valid token) → 415 unsupported_type", async () => {
      const res = await upload({
        publicKey: publicKeyA,
        anonToken: anonTokenA,
        file: bytesBlob(new TextEncoder().encode("this is plainly not an image"), "image/png"),
      });
      expect(res.status, JSON.stringify(res.body)).toBe(415);
      expect(errorCode(res)).toBe("unsupported_type");
    });
  });
});
