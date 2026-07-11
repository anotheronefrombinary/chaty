/**
 * Budget ratchet (SPEC §5.4). Pure-formula tests always run; the live leg runs
 * only when LiteLLM is configured (LITELLM_BASE_URL + LITELLM_MASTER_KEY) — it
 * mints a real virtual key, ratchets it, and reads it back over the wire.
 */
import { closePools, conversations, getAppDb, messages, tenants, withTenant } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { drizzleOperators } from "../products/operators";
import {
  BUDGET_HEADROOM_MULTIPLIER,
  computeMaxBudget,
  DEFAULT_P95_COST_USD,
  MIN_P95_COST_USD,
  p95CostPerReply,
  updateTenantBudget,
} from "./budget";

describe("p95CostPerReply", () => {
  it("uses the generous default below the sample floor", () => {
    expect(p95CostPerReply([])).toBe(DEFAULT_P95_COST_USD);
    expect(p95CostPerReply([0.03, 0.04, 0.05])).toBe(DEFAULT_P95_COST_USD);
  });

  it("floors a computed p95 at MIN_P95_COST_USD for a cheap tenant", () => {
    const cheap = Array.from({ length: 50 }, () => 0.001);
    expect(p95CostPerReply(cheap)).toBe(MIN_P95_COST_USD);
  });

  it("computes the nearest-rank 95th percentile when there is enough data", () => {
    const samples = Array.from({ length: 100 }, (_, i) => 0.001 * (i + 1)); // 0.001..0.100
    // ceil(0.95*100)=95 → 1-based rank 95 → value 0.001*95 = 0.095
    expect(p95CostPerReply(samples)).toBeCloseTo(0.095, 6);
  });

  it("ignores non-positive / non-finite samples", () => {
    const withJunk = [...Array.from({ length: 30 }, () => 0.05), 0, -1, Number.NaN, Infinity];
    expect(p95CostPerReply(withJunk)).toBeCloseTo(0.05, 6);
  });
});

describe("computeMaxBudget (§5.4 cumulative ratchet)", () => {
  it("new tenant: spend 0, 500 credits, default p95 → 500 × 0.02 × 3 = 30", () => {
    expect(
      computeMaxBudget({ lifetimeSpendUsd: 0, remainingCredits: 500, p95CostPerReply: DEFAULT_P95_COST_USD }),
    ).toBe(30);
  });

  it("floors at spend + headroom when no credits remain (never below cumulative spend)", () => {
    expect(computeMaxBudget({ lifetimeSpendUsd: 10, remainingCredits: 0, p95CostPerReply: 0.02 })).toBe(11);
  });

  it("a repeat purchaser's cap ratchets UP from spend-to-date and always exceeds spend", () => {
    // Simulate three purchases: cumulative spend grows, credits are topped back
    // up. Each recomputed cap must strictly exceed the cumulative spend (so it
    // can never collide with the key's own history) and rise over time.
    const p95 = DEFAULT_P95_COST_USD;
    const cap1 = computeMaxBudget({ lifetimeSpendUsd: 0, remainingCredits: 500, p95CostPerReply: p95 });
    const cap2 = computeMaxBudget({ lifetimeSpendUsd: 8, remainingCredits: 2000, p95CostPerReply: p95 });
    const cap3 = computeMaxBudget({ lifetimeSpendUsd: 35, remainingCredits: 10000, p95CostPerReply: p95 });
    expect(cap1).toBeLessThan(cap2);
    expect(cap2).toBeLessThan(cap3);
    for (const [cap, spend] of [
      [cap1, 0],
      [cap2, 8],
      [cap3, 35],
    ] as const) {
      expect(cap).toBeGreaterThan(spend);
    }
    // headroom == remaining × p95 × 3 on top of cumulative spend
    expect(cap3).toBe(35 + 10000 * p95 * BUDGET_HEADROOM_MULTIPLIER);
  });
});

// ---------------------------------------------------------------------------
// p95 reads the granular messages.cost_usd (§5.4). Injected LiteLLM client so
// the whole snapshot→p95→cap path runs with no live proxy — proving the p95
// samples the tenant's real per-reply cost (which the reply path now populates;
// unpriced, it was stuck on DEFAULT_P95_COST_USD, masking runaway per-reply cost).
// ---------------------------------------------------------------------------

describe("updateTenantBudget p95 from populated messages.cost_usd", () => {
  const db = getAppDb();
  const tenantIds: string[] = [];

  afterAll(async () => {
    if (tenantIds.length > 0) {
      const { inArray } = drizzleOperators();
      await db.delete(tenants).where(inArray(tenants.id, tenantIds));
    }
  });

  it("computes the §5.4 cap off the tenant's real per-reply cost, not the default", async () => {
    const suffix = randomUUID();
    const [row] = await db
      .insert(tenants)
      .values({
        name: "Budget p95 Test",
        slug: `bill-budget-p95-${suffix}`,
        publicKey: `pk_test_bill_budget_p95_${suffix}`,
        creditBalance: 1000,
        litellmKey: `sk-fake-${suffix}`,
        settings: { currency: "usd" },
      })
      .returning({ id: tenants.id });
    const tenantId = row!.id;
    tenantIds.push(tenantId);

    // 30 priced, non-playground replies at $0.05 — above P95_MIN_SAMPLES (20) so
    // p95 is computed, and distinct from DEFAULT_P95_COST_USD (0.02) so a stuck
    // default is detectable.
    await withTenant(tenantId, async (tx) => {
      const [conv] = await tx
        .insert(conversations)
        .values({ tenantId, channel: "widget", status: "ai" })
        .returning({ id: conversations.id });
      const rows = Array.from({ length: 30 }, () => ({
        tenantId,
        conversationId: conv!.id,
        role: "assistant" as const,
        content: "priced",
        costUsd: "0.050000",
        isPlayground: false,
      }));
      await tx.insert(messages).values(rows);
    });

    // Injected LiteLLM: report cumulative spend on /key/info, accept /key/update.
    let wroteMaxBudget: number | undefined;
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/key/info")) {
        return new Response(JSON.stringify({ info: { spend: 7 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/key/update")) {
        wroteMaxBudget = JSON.parse(String(init?.body)).max_budget as number;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const result = await updateTenantBudget(tenantId, {
      baseUrl: "http://litellm.invalid",
      masterKey: "sk-master-fake",
      fetchImpl,
    });

    expect(result.updated).toBe(true);
    expect(result.p95).toBeCloseTo(0.05, 6); // computed from real cost_usd, not the 0.02 default
    expect(result.spendUsd).toBe(7);
    // cap = spend + remaining × p95 × 3 = 7 + 1000 × 0.05 × 3 = 157
    expect(result.maxBudget).toBe(157);
    expect(wroteMaxBudget).toBe(157);
  });
});

// ---------------------------------------------------------------------------
// Live LiteLLM leg
// ---------------------------------------------------------------------------

const BASE = process.env["LITELLM_BASE_URL"];
const MASTER = process.env["LITELLM_MASTER_KEY"];
const liveDescribe = BASE && MASTER ? describe : describe.skip;

liveDescribe("updateTenantBudget against live LiteLLM", () => {
  const db = getAppDb();
  const tenantIds: string[] = [];
  const keysToDelete: string[] = [];

  async function adminFetch(path: string, init?: RequestInit): Promise<Response> {
    return fetch(`${BASE!.replace(/\/+$/, "")}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${MASTER}`, "content-type": "application/json", ...(init?.headers ?? {}) },
    });
  }

  afterAll(async () => {
    for (const key of keysToDelete) {
      try {
        await adminFetch("/key/delete", { method: "POST", body: JSON.stringify({ keys: [key] }) });
      } catch {
        /* best-effort cleanup */
      }
    }
    if (tenantIds.length > 0) {
      const { inArray } = drizzleOperators();
      await db.delete(tenants).where(inArray(tenants.id, tenantIds));
    }
  });

  it("ratchets a real virtual key's max_budget to the computed value", async () => {
    // Mint a real tenant key via the admin API and store it on the tenant.
    const gen = await adminFetch("/key/generate", {
      method: "POST",
      body: JSON.stringify({ models: ["gpt-4o-mini"], key_alias: `budget-test-${Date.now()}`, max_budget: 1 }),
    });
    expect(gen.status).toBe(200);
    const key = ((await gen.json()) as { key: string }).key;
    keysToDelete.push(key);

    const suffix = randomUUID();
    const [row] = await db
      .insert(tenants)
      .values({
        name: "Budget Live Test",
        slug: `bill-budget-${suffix}`,
        publicKey: `pk_test_bill_budget_${suffix}`,
        creditBalance: 2000,
        litellmKey: key,
        settings: { currency: "usd" },
      })
      .returning({ id: tenants.id });
    const tenantId = row!.id;
    tenantIds.push(tenantId);

    const result = await updateTenantBudget(tenantId);
    expect(result.updated).toBe(true);
    // No priced messages → default p95; spend 0; 2000 × 0.02 × 3 = 120.
    expect(result.maxBudget).toBe(120);

    // Confirm it landed on the real key.
    const info = await adminFetch(`/key/info?key=${encodeURIComponent(key)}`);
    const infoJson = (await info.json()) as { info?: { max_budget?: number } };
    expect(infoJson.info?.max_budget).toBe(120);
  });

  it("skips a tenant with no LiteLLM key (fails closed, never throws)", async () => {
    const suffix = randomUUID();
    const [row] = await db
      .insert(tenants)
      .values({
        name: "Budget No Key",
        slug: `bill-budget-nokey-${suffix}`,
        publicKey: `pk_test_bill_budget_nokey_${suffix}`,
        creditBalance: 500,
        settings: { currency: "usd" },
      })
      .returning({ id: tenants.id });
    tenantIds.push(row!.id);

    const result = await updateTenantBudget(row!.id);
    expect(result.updated).toBe(false);
    expect(result.reason).toBe("no_key");
  });
});

// One file-level teardown so the DB-touching suites above (which run in either
// order depending on LiteLLM config) don't end the shared pool out from under
// each other.
afterAll(async () => {
  await closePools();
});
