/**
 * POST /api/admin/channels/meta/connect service tests (SP1 — design doc
 * docs/superpowers/specs/2026-07-27-meta-whatsapp-sp1-connect-design.md,
 * SHARED CONTRACT v2 C4/C5/C7/C11) against a live DB with throwaway tenants.
 * Proves the contract the thin route.ts rides over:
 *   - a successful Meta (Messenger/IG) completion persists TWO encrypted rows
 *     sharing the Page token, both `active`, credentials shaped per C3
 *     (pageId/pageAccessToken — NOT a generic accessToken field);
 *   - a total completion failure (bad code) persists NOTHING and surfaces
 *     `{ok:false}` for route.ts to map to 400/502;
 *   - a successful WhatsApp completion persists ONE `whatsapp` row keyed on
 *     phone_number_id;
 *   - tenant isolation: a persisted row is invisible under another tenant's
 *     RLS context;
 *   - the `maxChannels` lockout regression: countChannels (now
 *     activeConnectionCount under the hood) excludes disabled/failed rows — a
 *     tenant sitting at the cap with only a disabled/failed row is NOT
 *     blocked, where the pre-SP1 countChannels wrongly blocked it forever.
 * Per-row failure isolation itself (C7 — one Page fails, the other still
 * persists active) is unit-tested directly against completeMetaConnect in
 * Task 4; this suite only proves persistMetaConnect passes each
 * ConnectedEndpoint's own `.status` straight through to the DB row.
 *
 * The session-auth guard (requireTenant) is the shared guard wired identically
 * on every /api/admin/* route — out of this service's scope exactly like the
 * sibling telegram-groups/channels suites (see their file-header comments) —
 * proven by the generic 401 sweep + route-inventory guard in
 * tests/isolation/http.test.ts once this route is added to COVERED_ENDPOINTS.
 *
 * DB-backed because RLS + the encrypted-at-rest column are DB properties, not
 * mockable. Each test provisions its own tenant; torn down via the tenants FK
 * cascade in afterAll.
 *
 * Review fixes (code review of commit 37f2320) add two more sections:
 *   - "maxChannels fan-out gate (Critical fix)": proves persistMetaConnect
 *     re-checks the limit against the REAL number of rows completion returns
 *     (not the pre-check's "room for one more?"), and that a block persists
 *     NOTHING — no partial write.
 *   - "error trust boundary (Important fix)": proves a non-MetaGraphError
 *     completion failure (e.g. a raw network exception, which could carry a
 *     URL-embedded secret per exchangeCode/getLongLivedToken's query-param
 *     design) collapses to the fixed "connect_failed" code — never the raw
 *     thrown text — while a genuine MetaGraphError's message (contractually
 *     secret-free) still passes through unchanged.
 *
 * Whole-branch review (2026-07-27) adds four more sections, all proven
 * against this same real DB:
 *   - "instagram plan-feature gate" (issue #1): a plan without `channel:
 *     instagram` (e.g. "starter") gets the WHOLE batch rejected — including
 *     the messenger row — when the signup's Page has a linked IG account,
 *     with a best-effort compensating unsubscribePageApp for the
 *     freshly-subscribed Page. NOTE: the two pre-existing tests below that
 *     used a "starter" tenant for messenger+instagram fan-out headroom now
 *     use "pro" instead — under the OLD code (no instagram entitlement check
 *     anywhere) those tests were unknowingly encoding exactly the bug issue
 *     #1 describes (a starter-plan tenant successfully connecting
 *     Instagram, which SP1's own plan matrix reserves for pro). They were
 *     correct proofs of the OLD (buggy) behavior, not the intended one, so
 *     the fixture is corrected rather than the code weakened.
 *   - "pre-mutation quota gate & reconnect-at-cap" (issues #2/#3): the
 *     worst-case gate runs BEFORE any subscribePageApp call, and a tenant
 *     sitting exactly AT cap can still always re-run signup to rotate an
 *     ALREADY-connected Page's token (the advertised Reconnect flow).
 *   - "too many pages" (issue #2's per-request Page cap).
 *   - "no-downgrade on a failed row's upsert" (issue #4, integration-level;
 *     packages/core/src/channels/connections.test.ts has the direct
 *     upsertChannelConnection-level regression).
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  channelConnections,
  closePools,
  getAppDb,
  tenantMembers,
  tenants,
  user as userTable,
  withTenant,
} from "@chaty/db";
import {
  countChannels,
  decryptCredential,
  drizzleOperators,
  encryptCredential,
  MetaGraphError,
  type MetaGraphClient,
} from "@chaty/core";
import { planLimitBlock } from "../../../../../../lib/entitlements";
import { metaConnectBodySchema, persistMetaConnect } from "./_lib";

const createdUserIds: string[] = [];
const createdTenantIds: string[] = [];

async function createUser(): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const id = `u_${suffix}`;
  await getAppDb()
    .insert(userTable)
    .values({ id, name: `MC ${suffix}`, email: `${suffix}@example.test` });
  createdUserIds.push(id);
  return id;
}

/** `plan` defaults to the column default ('trial', maxChannels=1) — pass "starter" (maxChannels=3) etc. to test headroom. */
async function createTenant(plan?: string): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const [row] = await getAppDb()
    .insert(tenants)
    .values({
      name: `MC ${suffix}`,
      slug: `mc-test-${suffix}`,
      publicKey: `pk_test_mc_${suffix}`,
      settings: {},
      ...(plan ? { plan } : {}),
    })
    .returning({ id: tenants.id });
  const tenantId = row!.id;
  createdTenantIds.push(tenantId);
  const userId = await createUser();
  await withTenant(tenantId, (tx) => tx.insert(tenantMembers).values({ tenantId, userId, role: "owner" }));
  return tenantId;
}

/** Directly insert a channel_connections row, bypassing persistMetaConnect (for the count regression). */
async function seedConnection(
  tenantId: string,
  platform: string,
  externalRef: string,
  status: string,
): Promise<void> {
  await withTenant(tenantId, (tx) =>
    tx.insert(channelConnections).values({
      tenantId,
      platform,
      credentials: encryptCredential({ seed: true }),
      externalRef,
      status,
    }),
  );
}

/** A mock MetaGraphClient — no network. One granted Page with a linked IG account. */
function mockMetaGraphClient(overrides: Partial<MetaGraphClient> = {}): MetaGraphClient {
  return {
    exchangeCode: async () => ({ accessToken: "user-token", expiresInSec: 5_184_000 }),
    getLongLivedToken: async () => ({ accessToken: "long-lived-user-token", expiresInSec: 5_184_000 }),
    listManagedPages: async () => [{ pageId: "pg_1", name: "Test Page", pageAccessToken: "page-token-1" }],
    getPageInstagram: async () => ({ igId: "ig_1" }),
    subscribePageApp: async () => {},
    unsubscribePageApp: async () => {},
    waRegisterPhone: async () => {},
    subscribeWabaApp: async () => {},
    unsubscribeWabaApp: async () => {},
    ...overrides,
  };
}

/** Read back the raw (still-encrypted) rows for `tenantId`. */
async function rawRows(
  tenantId: string,
): Promise<{ platform: string; externalRef: string | null; status: string; credentials: string }[]> {
  return withTenant(tenantId, async (tx) => {
    const { eq } = drizzleOperators();
    const rows = await tx
      .select({
        platform: channelConnections.platform,
        externalRef: channelConnections.externalRef,
        status: channelConnections.status,
        credentials: channelConnections.credentials,
      })
      .from(channelConnections)
      .where(eq(channelConnections.tenantId, tenantId));
    return rows as { platform: string; externalRef: string | null; status: string; credentials: string }[];
  });
}

afterAll(async () => {
  const { sql } = drizzleOperators();
  const db = getAppDb();
  for (const id of createdTenantIds) await db.execute(sql`delete from tenants where id = ${id}`);
  for (const id of createdUserIds) await db.execute(sql`delete from "user" where id = ${id}`);
  await closePools();
});

describe("metaConnectBodySchema", () => {
  it("requires wabaId+phoneNumberId for whatsapp but not for meta", () => {
    expect(metaConnectBodySchema.safeParse({ platformGroup: "meta", code: "abc" }).success).toBe(true);
    expect(metaConnectBodySchema.safeParse({ platformGroup: "whatsapp", code: "abc" }).success).toBe(false);
    expect(
      metaConnectBodySchema.safeParse({
        platformGroup: "whatsapp",
        code: "abc",
        wabaId: "waba_1",
        phoneNumberId: "phone_1",
      }).success,
    ).toBe(true);
  });
});

describe("meta connect — Messenger + Instagram fan-out", () => {
  it("persists messenger + instagram rows sharing the Page token, both active, credentials shaped per C3", async () => {
    // Review fix note: a fresh TRIAL tenant (maxChannels=1) is now correctly
    // BLOCKED by the Critical fix below (this exact 2-row fan-out at 0
    // existing channels is that fix's own regression scenario) — so this C3
    // shape test uses a tenant with headroom AND instagram entitlement
    // ("pro" — SP1's plan matrix reserves `channel:instagram` for pro; a
    // "starter" tenant would now be correctly rejected by the whole-branch
    // review's instagram plan-feature gate, see that describe block below).
    const tenantId = await createTenant("pro");
    const client = mockMetaGraphClient();
    const result = await persistMetaConnect(tenantId, { platformGroup: "meta", code: "signup-code-1" }, { client });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.connections).toHaveLength(2);
    const messenger = result.connections.find((c) => c.platform === "messenger");
    const instagram = result.connections.find((c) => c.platform === "instagram");
    expect(messenger).toMatchObject({ externalRef: "pg_1", status: "active" });
    expect(instagram).toMatchObject({ externalRef: "ig_1", status: "active" });

    const rows = await rawRows(tenantId);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      // C3: messenger/instagram credentials decrypt to pageAccessToken, NEVER
      // a generic accessToken field.
      expect(decryptCredential<{ pageAccessToken?: string }>(row.credentials)).toMatchObject({
        pageAccessToken: "page-token-1",
      });
    }
  });

  it("a total completion failure (bad code) persists nothing and returns ok:false", async () => {
    const tenantId = await createTenant();
    // Realistic shape: production HttpMetaGraphClient only ever throws
    // MetaGraphError (see ./meta-graph) — its `.message` is contractually
    // secret-free, so it passes through persistMetaConnect's catch unchanged
    // (the "error trust boundary" section below covers the non-MetaGraphError case).
    const client = mockMetaGraphClient({
      exchangeCode: async () => {
        throw new MetaGraphError("invalid_code");
      },
    });
    const result = await persistMetaConnect(tenantId, { platformGroup: "meta", code: "bad-code" }, { client });
    expect(result).toMatchObject({ ok: false, error: "invalid_code" });
    expect(await rawRows(tenantId)).toHaveLength(0);
  });
});

describe("meta connect — maxChannels fan-out gate (Critical fix)", () => {
  it("blocks the WHOLE batch, persisting NOTHING, when a 1-Page signup's fan-out (messenger+instagram) would exceed maxChannels=1 at 0 existing channels", async () => {
    const tenantId = await createTenant();
    // Default mockMetaGraphClient: ONE granted Page with a linked IG account
    // -> completeMetaConnect returns 2 rows (messenger + instagram) from this
    // ONE `code`, exactly the fan-out the pre-check ("room for one more?")
    // cannot see — this is the bug this task's own test file (above) proves
    // ("persists messenger + instagram rows... toHaveLength(2)").
    const client = mockMetaGraphClient();
    const result = await persistMetaConnect(
      tenantId,
      { platformGroup: "meta", code: "signup-code-fanout" },
      { client },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("plan_limit");
    // Same 402 plan_limit shape every other quota gate uses (planBulkLimitBlock).
    expect(result.block).toMatchObject({
      error: "plan_limit",
      status: 402,
      limitKey: "maxChannels",
      limit: 1,
      current: 0,
    });
    // The worst outcome would be a partial write (e.g. messenger persisted,
    // instagram silently dropped) — assert NOTHING landed.
    expect(await rawRows(tenantId)).toHaveLength(0);
  });

  it("does NOT block a 2-row fan-out that fits within headroom (pro plan, maxChannels=10, 0 existing) — the gate isn't over-strict", async () => {
    // "pro", not "starter" — starter lacks `channel:instagram`, so a
    // starter tenant would now be correctly rejected by the instagram
    // plan-feature gate (see that describe block below) regardless of quota
    // headroom; this test is specifically about the QUOTA gate not being
    // over-strict, so it needs a tenant entitled to both rows.
    const tenantId = await createTenant("pro");
    const client = mockMetaGraphClient();
    const result = await persistMetaConnect(
      tenantId,
      { platformGroup: "meta", code: "signup-code-fits" },
      { client },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.connections).toHaveLength(2);
    expect(await rawRows(tenantId)).toHaveLength(2);
  });
});

describe("meta connect — error trust boundary (Important fix)", () => {
  it("a non-MetaGraphError completion failure collapses to the fixed 'connect_failed' code — no raw thrown/secret text reaches the result", async () => {
    const tenantId = await createTenant();
    const SENTINEL_SECRET = "leaked-client-secret-should-never-surface-9f3c1a7e";
    const client = mockMetaGraphClient({
      exchangeCode: async () => {
        // Simulates the review's concrete scenario: a raw network/fetch
        // exception (NOT a MetaGraphError) whose message echoes the request
        // URL — exchangeCode/getLongLivedToken put client_secret/code in
        // that URL by Graph's own design (see ./meta-graph module doc).
        throw new Error(
          `fetch failed: https://graph.facebook.com/v21.0/oauth/access_token?client_secret=${SENTINEL_SECRET}`,
        );
      },
    });
    const result = await persistMetaConnect(tenantId, { platformGroup: "meta", code: "any-code" }, { client });
    expect(result).toMatchObject({ ok: false, error: "connect_failed" });
    // Belt-and-suspenders: the sentinel must not appear ANYWHERE in the result
    // persistMetaConnect hands back to route.ts (which route.ts, in turn,
    // never echoes into the client response body — see route.ts).
    expect(JSON.stringify(result)).not.toContain(SENTINEL_SECRET);
    expect(await rawRows(tenantId)).toHaveLength(0);
  });

  it("a genuine MetaGraphError's message (contractually secret-free) still passes through unchanged", async () => {
    const tenantId = await createTenant();
    const client = mockMetaGraphClient({
      exchangeCode: async () => {
        throw new MetaGraphError("code_expired");
      },
    });
    const result = await persistMetaConnect(tenantId, { platformGroup: "meta", code: "expired-code" }, { client });
    expect(result).toMatchObject({ ok: false, error: "code_expired" });
    expect(await rawRows(tenantId)).toHaveLength(0);
  });
});

describe("meta connect — instagram plan-feature gate (whole-branch review, issue #1)", () => {
  it("a plan without channel:instagram (starter) gets the WHOLE batch rejected — including the messenger row — when the Page has a linked IG account", async () => {
    const tenantId = await createTenant("starter"); // starter: channels = [widget, telegram, whatsapp] — no instagram
    const unsubscribe = vi.fn(async () => {});
    const client = mockMetaGraphClient({ unsubscribePageApp: unsubscribe });

    const result = await persistMetaConnect(tenantId, { platformGroup: "meta", code: "ig-gate-code" }, { client });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("plan_limit");
    expect(result.block).toMatchObject({ error: "plan_limit", status: 403, feature: "channel:instagram" });
    // Whole batch — the messenger row is NOT persisted either, even though
    // messenger itself isn't the entitlement that failed (issue #1's
    // "reject, don't truncate" convention, same as the quota gate).
    expect(await rawRows(tenantId)).toHaveLength(0);
    // Issue #2 compensation: the Page WAS freshly subscribed by
    // completeMetaConnect before the instagram gate could reject it — a
    // best-effort unsubscribePageApp must have run for it.
    expect(unsubscribe).toHaveBeenCalledWith("pg_1", "page-token-1");
  });

  it("does NOT block when the plan has instagram (pro) — the gate isn't over-strict", async () => {
    const tenantId = await createTenant("pro");
    const client = mockMetaGraphClient();
    const result = await persistMetaConnect(tenantId, { platformGroup: "meta", code: "ig-gate-ok" }, { client });
    expect(result.ok).toBe(true);
  });

  it("does NOT run the instagram gate at all when no Page has a linked IG account (starter, messenger-only)", async () => {
    const tenantId = await createTenant("starter");
    const client = mockMetaGraphClient({ getPageInstagram: async () => null });
    const result = await persistMetaConnect(tenantId, { platformGroup: "meta", code: "no-ig-here" }, { client });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.connections).toHaveLength(1);
    expect(result.connections[0]!.platform).toBe("messenger");
  });
});

describe("meta connect — pre-mutation quota gate & reconnect-at-cap (whole-branch review, issues #2/#3)", () => {
  it("rejects a fresh Page BEFORE any subscribePageApp call when the worst-case projection exceeds cap (0 Graph mutation on reject)", async () => {
    const tenantId = await createTenant(); // trial, maxChannels=1
    const subscribe = vi.fn(async () => {});
    const client = mockMetaGraphClient({ subscribePageApp: subscribe });

    const result = await persistMetaConnect(tenantId, { platformGroup: "meta", code: "premutation-block" }, { client });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.block).toMatchObject({ limitKey: "maxChannels", limit: 1, current: 0 });
    // The whole point of issue #2: the gate fires from the worst-case
    // projection alone — subscribePageApp is never even called.
    expect(subscribe).not.toHaveBeenCalled();
    expect(await rawRows(tenantId)).toHaveLength(0);
  });

  it("a tenant AT cap re-running signup for an ALREADY-connected Page succeeds — token rotation must always work", async () => {
    const tenantId = await createTenant(); // trial, maxChannels=1
    await seedConnection(tenantId, "messenger", "pg_1", "active"); // now AT cap (1/1)

    // Same Page, no linked IG this time — a pure reconnect/token rotation.
    const client = mockMetaGraphClient({
      listManagedPages: async () => [{ pageId: "pg_1", name: "Test Page", pageAccessToken: "page-token-ROTATED" }],
      getPageInstagram: async () => null,
    });

    const result = await persistMetaConnect(tenantId, { platformGroup: "meta", code: "reconnect-code" }, { client });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.connections).toHaveLength(1);
    expect(result.connections[0]!.status).toBe("active");
    // Rotated IN PLACE — still exactly one row, not two.
    const rows = await rawRows(tenantId);
    expect(rows).toHaveLength(1);
    expect(decryptCredential<{ pageAccessToken?: string }>(rows[0]!.credentials)).toMatchObject({
      pageAccessToken: "page-token-ROTATED",
    });
  });

  it("a tenant AT cap connecting a genuinely NEW Page (not a reconnect) is still blocked", async () => {
    const tenantId = await createTenant(); // trial, maxChannels=1
    await seedConnection(tenantId, "messenger", "pg_other", "active"); // AT cap (1/1), unrelated Page

    const client = mockMetaGraphClient({
      listManagedPages: async () => [{ pageId: "pg_1", name: "Test Page", pageAccessToken: "page-token-1" }],
      getPageInstagram: async () => null,
    });

    const result = await persistMetaConnect(tenantId, { platformGroup: "meta", code: "new-page-at-cap" }, { client });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.block).toMatchObject({ limitKey: "maxChannels", limit: 1, current: 1 });
    // Only the pre-existing row remains — the new Page was never persisted.
    const rows = await rawRows(tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.externalRef).toBe("pg_other");
  });
});

describe("meta connect — too many Pages per request (whole-branch review, issue #2 cap)", () => {
  it("rejects beyond the per-request Page cap with a clear code, before any subscribePageApp call", async () => {
    const tenantId = await createTenant("pro"); // plenty of quota/entitlement — isolate the cap itself
    const manyPages = Array.from({ length: 26 }, (_, i) => ({
      pageId: `pg_${i}`,
      name: `Page ${i}`,
      pageAccessToken: `token_${i}`,
    }));
    const subscribe = vi.fn(async () => {});
    const client = mockMetaGraphClient({ listManagedPages: async () => manyPages, subscribePageApp: subscribe });

    const result = await persistMetaConnect(tenantId, { platformGroup: "meta", code: "too-many-pages" }, { client });

    expect(result).toMatchObject({ ok: false, error: "too_many_pages" });
    expect(subscribe).not.toHaveBeenCalled();
    expect(await rawRows(tenantId)).toHaveLength(0);
  });
});

describe("meta connect — no-downgrade on a failed row's upsert (whole-branch review, issue #4, integration-level)", () => {
  it("re-running signup to add a new Page, where the ALREADY-connected Page hits a one-off subscribe failure, leaves the already-connected Page's row untouched (active, NOT downgraded to failed)", async () => {
    const tenantId = await createTenant("pro"); // headroom + full entitlement — isolate the downgrade bug itself
    await seedConnection(tenantId, "messenger", "pg_good", "active");
    const goodRowBefore = (await rawRows(tenantId))[0]!;

    // Signup grants two Pages: the already-connected one (pg_good, which
    // will hit a transient subscribe failure this time) and a brand-new one
    // (pg_new, which succeeds).
    const failure = new MetaGraphError("mock: subscribed_apps rejected for this Page", { code: 200 });
    let subscribeCalls = 0;
    const client = mockMetaGraphClient({
      listManagedPages: async () => [
        { pageId: "pg_good", name: "Good Page", pageAccessToken: "page-token-good-2" },
        { pageId: "pg_new", name: "New Page", pageAccessToken: "page-token-new" },
      ],
      getPageInstagram: async () => null,
      subscribePageApp: async (pageId) => {
        subscribeCalls++;
        if (pageId === "pg_good") throw failure;
      },
    });

    const result = await persistMetaConnect(tenantId, { platformGroup: "meta", code: "add-page-b" }, { client });

    expect(result.ok).toBe(true); // pg_new alone fits comfortably under pro's cap
    expect(subscribeCalls).toBe(2); // both Pages were attempted (C7)

    const rows = await rawRows(tenantId);
    const goodRowAfter = rows.find((r) => r.externalRef === "pg_good")!;
    const newRow = rows.find((r) => r.externalRef === "pg_new")!;
    // The already-connected Page's row is BYTE-FOR-BYTE untouched — still
    // active, and still carrying its ORIGINAL credentials (not the failed
    // attempt's new-but-unsubscribed token).
    expect(goodRowAfter.status).toBe("active");
    expect(goodRowAfter.credentials).toBe(goodRowBefore.credentials);
    // The genuinely new Page persisted normally.
    expect(newRow.status).toBe("active");
  });
});

describe("whatsapp connect — one row keyed on phone_number_id", () => {
  it("persists a single whatsapp row, encrypted, active", async () => {
    const tenantId = await createTenant();
    const client = mockMetaGraphClient();
    const result = await persistMetaConnect(
      tenantId,
      { platformGroup: "whatsapp", code: "wa-code-1", wabaId: "waba_1", phoneNumberId: "phone_1" },
      { client },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.connections).toEqual([
      { id: result.connections[0]!.id, platform: "whatsapp", externalRef: "phone_1", status: "active" },
    ]);
    const rows = await rawRows(tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.platform).toBe("whatsapp");
    expect(rows[0]!.externalRef).toBe("phone_1");
  });
});

describe("whatsapp connect — reconnect-at-cap (whole-branch review, issues #2/#3)", () => {
  it("a tenant AT cap re-running signup for the SAME phone number succeeds — token rotation must always work, with ZERO pre-check Graph mutation risk (no code exchange needed to decide)", async () => {
    const tenantId = await createTenant(); // trial, maxChannels=1
    await seedConnection(tenantId, "whatsapp", "phone_1", "active"); // AT cap (1/1)

    const register = vi.fn(async () => {});
    const client = mockMetaGraphClient({ waRegisterPhone: register });
    const result = await persistMetaConnect(
      tenantId,
      { platformGroup: "whatsapp", code: "wa-reconnect", wabaId: "waba_1", phoneNumberId: "phone_1" },
      { client },
    );

    expect(result.ok).toBe(true);
    // The mutation (waRegisterPhone, which resets the number's 2FA PIN) is
    // still exactly the completion's own job — this test proves the QUOTA
    // gate doesn't block it, not that the gate suppresses the call.
    expect(register).toHaveBeenCalledTimes(1);
    const rows = await rawRows(tenantId);
    expect(rows).toHaveLength(1); // rotated in place, not a second row
  });

  it("a tenant AT cap connecting a genuinely NEW number is still blocked, and waRegisterPhone (which resets 2FA) is never called", async () => {
    const tenantId = await createTenant(); // trial, maxChannels=1
    await seedConnection(tenantId, "whatsapp", "phone_other", "active"); // AT cap, unrelated number

    const register = vi.fn(async () => {});
    const client = mockMetaGraphClient({ waRegisterPhone: register });
    const result = await persistMetaConnect(
      tenantId,
      { platformGroup: "whatsapp", code: "wa-new-at-cap", wabaId: "waba_1", phoneNumberId: "phone_new" },
      { client },
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("plan_limit");
    expect(result.block).toMatchObject({ limitKey: "maxChannels", limit: 1, current: 1 });
    // Issue #2: the gate ran BEFORE completeWhatsAppConnect — the number's
    // 2FA PIN was never touched.
    expect(register).not.toHaveBeenCalled();
    const rows = await rawRows(tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.externalRef).toBe("phone_other");
  });
});

describe("tenant isolation", () => {
  it("a persisted row is invisible under another tenant's RLS context", async () => {
    const tenantA = await createTenant();
    const tenantB = await createTenant();
    const client = mockMetaGraphClient();
    const result = await persistMetaConnect(
      tenantA,
      { platformGroup: "whatsapp", code: "wa-iso", wabaId: "waba_iso", phoneNumberId: "phone_iso" },
      { client },
    );
    expect(result.ok).toBe(true);

    expect(await rawRows(tenantB)).toHaveLength(0);
    expect(await rawRows(tenantA)).toHaveLength(1);
  });
});

describe("countChannels / activeConnectionCount — the maxChannels lockout regression", () => {
  it("a DISABLED row does NOT count — the live lockout-bug regression", async () => {
    const tenantId = await createTenant();
    await seedConnection(tenantId, "telegram", "bot_disabled", "disabled");
    expect(await countChannels(tenantId)).toBe(0);
    const block = await planLimitBlock(tenantId, "maxChannels", countChannels);
    expect(block, "a disabled row must not occupy the trial plan's 1-channel cap").toBeNull();
  });

  it("a FAILED row does NOT count either", async () => {
    const tenantId = await createTenant();
    await seedConnection(tenantId, "whatsapp", "wa_failed", "failed");
    expect(await countChannels(tenantId)).toBe(0);
  });

  it("an ACTIVE row DOES count and blocks a create at the trial cap (maxChannels=1)", async () => {
    const tenantId = await createTenant();
    await seedConnection(tenantId, "telegram", "bot_active", "active");
    expect(await countChannels(tenantId)).toBe(1);
    const block = await planLimitBlock(tenantId, "maxChannels", countChannels);
    expect(block).not.toBeNull();
    expect(block?.limitKey).toBe("maxChannels");
    expect(block?.current).toBe(1);
    expect(block?.limit).toBe(1);
  });
});
