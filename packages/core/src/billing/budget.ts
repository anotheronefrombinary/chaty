/**
 * LiteLLM virtual-key budget ratchet (SPEC §5.4).
 *
 * The safety net: each tenant's LiteLLM key carries a USD `max_budget`. LiteLLM
 * checks it against the key's *cumulative* spend, so the cap must RATCHET UP
 * from spend-to-date, never reset to a fresh allowance — otherwise a steady
 * repeat purchaser eventually collides with their own history. The formula:
 *
 *     max_budget = lifetime_key_spend + remaining_credits × p95_cost × 3
 *
 * floored generously so USD headroom always exceeds what paid credits can
 * legitimately consume: the cap fires only on a true runaway loop, and a hit is
 * an OPS alert (auto-raise + investigate), never a customer outage.
 *
 * Recomputed on every credit purchase (the webhook calls updateTenantBudget
 * after grantCredits). `lifetime_key_spend` is read live from LiteLLM
 * (GET /key/info → info.spend); p95 from this tenant's real per-reply
 * messages.cost_usd, with a generous default until enough data (§5.4).
 *
 * RESILIENCE (load-bearing, mirrors provisioning.ts): updateTenantBudget NEVER
 * throws and never LOWERS the cap on uncertainty — if spend can't be read it
 * skips the update rather than risk capping a key below its cumulative spend.
 * The credit grant has already committed (§5.2); a budget-update miss is an ops
 * concern, never a lost purchase.
 */
import { withTenant } from "@chaty/db";

/** Generous default per-reply cost until a tenant has enough real data (§5.4). */
export const DEFAULT_P95_COST_USD = 0.02;
/** Floor for a computed p95 so headroom stays generous even for cheap tenants. */
export const MIN_P95_COST_USD = 0.01;
/** Below this many priced replies, use DEFAULT_P95_COST_USD instead of computing. */
export const P95_MIN_SAMPLES = 20;
/** Most recent priced replies to sample for the percentile. */
export const P95_SAMPLE_LIMIT = 500;
/** §5.4 headroom multiplier. */
export const BUDGET_HEADROOM_MULTIPLIER = 3;
/** Never cap right at cumulative spend — leave room for a few in-flight replies. */
export const MIN_BUDGET_HEADROOM_USD = 1;

const DEFAULT_TIMEOUT_MS = 10_000;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Structured warn — NEVER logs the master or virtual key (creds, §14.6). */
function warn(event: string, fields: Record<string, unknown>): void {
  // eslint-disable-next-line no-console
  console.warn(JSON.stringify({ level: "warn", source: "billing.budget", event, ...fields }));
}

/**
 * 95th-percentile per-reply cost (USD) by nearest-rank. Ignores non-positive /
 * non-finite samples. Below P95_MIN_SAMPLES priced replies, returns the generous
 * default; otherwise floors the computed value at MIN_P95_COST_USD.
 */
export function p95CostPerReply(costsUsd: number[]): number {
  const valid = costsUsd.filter((c) => Number.isFinite(c) && c > 0).sort((a, b) => a - b);
  if (valid.length < P95_MIN_SAMPLES) return DEFAULT_P95_COST_USD;
  const rank = Math.ceil(0.95 * valid.length); // 1-based nearest-rank
  const idx = Math.min(rank, valid.length) - 1;
  return Math.max(valid[idx] ?? DEFAULT_P95_COST_USD, MIN_P95_COST_USD);
}

export interface ComputeMaxBudgetInput {
  /** Cumulative spend on the key so far (LiteLLM info.spend), USD. */
  lifetimeSpendUsd: number;
  /** Credits the tenant currently holds (post-grant), integer. */
  remainingCredits: number;
  /** p95 USD cost per reply (from p95CostPerReply). */
  p95CostPerReply: number;
}

/**
 * The §5.4 formula, pure and rounded to cents. Cumulative semantics: the cap is
 * spend-to-date PLUS projected headroom, and is floored at spend + a small
 * constant so it can never collide with or fall below cumulative spend.
 */
export function computeMaxBudget(input: ComputeMaxBudgetInput): number {
  const spend = Math.max(0, input.lifetimeSpendUsd);
  const remaining = Math.max(0, input.remainingCredits);
  const p95 = Math.max(0, input.p95CostPerReply);
  const projected = spend + remaining * p95 * BUDGET_HEADROOM_MULTIPLIER;
  const floor = spend + MIN_BUDGET_HEADROOM_USD;
  return round2(Math.max(projected, floor));
}

// ---------------------------------------------------------------------------
// LiteLLM admin client (GET /key/info, POST /key/update) — Bearer master key.
// Verified against the live proxy: info lives under `info`, spend is cumulative.
// ---------------------------------------------------------------------------

interface LiteLLMConfig {
  baseUrl: string;
  masterKey: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}

async function getKeySpend(cfg: LiteLLMConfig, key: string): Promise<number | null> {
  const endpoint = `${cfg.baseUrl.replace(/\/+$/, "")}/key/info?key=${encodeURIComponent(key)}`;
  try {
    const res = await cfg.fetchImpl(endpoint, {
      headers: { authorization: `Bearer ${cfg.masterKey}` },
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { info?: { spend?: unknown }; spend?: unknown };
    const raw = json.info?.spend ?? json.spend;
    const spend = typeof raw === "number" ? raw : Number(raw);
    return Number.isFinite(spend) ? spend : null;
  } catch {
    return null;
  }
}

async function setKeyBudget(cfg: LiteLLMConfig, key: string, maxBudget: number): Promise<boolean> {
  const endpoint = `${cfg.baseUrl.replace(/\/+$/, "")}/key/update`;
  try {
    const res = await cfg.fetchImpl(endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${cfg.masterKey}`, "content-type": "application/json" },
      body: JSON.stringify({ key, max_budget: maxBudget }),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export interface UpdateBudgetOptions {
  baseUrl?: string;
  masterKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
}

export interface UpdateBudgetResult {
  updated: boolean;
  /** Present on success — the max_budget written to LiteLLM (USD). */
  maxBudget?: number;
  /** The p95 used in the formula. */
  p95?: number;
  /** Cumulative key spend read from LiteLLM. */
  spendUsd?: number;
  /** Why the update was skipped (never throws): litellm_not_configured |
   *  no_key | spend_unavailable | update_failed. */
  reason?: string;
}

/**
 * Recompute and PUT the §5.4 budget for a tenant's LiteLLM key. Best-effort by
 * contract — returns a result, never throws. Reads litellm_key + credit_balance
 * + recent per-reply costs under withTenant; reads cumulative spend and writes
 * the cap via the LiteLLM admin API with the master key.
 */
export async function updateTenantBudget(
  tenantId: string,
  options: UpdateBudgetOptions = {},
): Promise<UpdateBudgetResult> {
  try {
    const env = options.env ?? process.env;
    const baseUrl = options.baseUrl ?? env["LITELLM_BASE_URL"];
    const masterKey = options.masterKey ?? env["LITELLM_MASTER_KEY"];
    if (!baseUrl || !masterKey) {
      return { updated: false, reason: "litellm_not_configured" };
    }
    const cfg: LiteLLMConfig = {
      baseUrl,
      masterKey,
      fetchImpl: options.fetchImpl ?? globalThis.fetch,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    };

    const snapshot = await withTenant(tenantId, async (tx) => {
      const t = await tx.query.tenants.findFirst({
        columns: { litellmKey: true, creditBalance: true },
        where: (row, { eq }) => eq(row.id, tenantId),
      });
      // Recent priced, non-playground replies for the p95 (playground rides the
      // internal key, §5.4, and must not skew a tenant's per-reply cost).
      const costs = await tx.query.messages.findMany({
        columns: { costUsd: true },
        where: (m, { and, eq, isNotNull }) =>
          and(eq(m.tenantId, tenantId), eq(m.role, "assistant"), eq(m.isPlayground, false), isNotNull(m.costUsd)),
        orderBy: (m, { desc }) => desc(m.createdAt),
        limit: P95_SAMPLE_LIMIT,
      });
      return {
        litellmKey: t?.litellmKey ?? null,
        creditBalance: t?.creditBalance ?? 0,
        costs: costs.map((c) => Number(c.costUsd)),
      };
    });

    if (!snapshot.litellmKey) {
      // Fail closed like provisioning: no key → nothing to cap (the agent also
      // fails closed on a null key, so no uncapped spend is possible).
      return { updated: false, reason: "no_key" };
    }

    const spend = await getKeySpend(cfg, snapshot.litellmKey);
    if (spend === null) {
      // Do NOT lower the cap on uncertainty — skip rather than risk capping the
      // key below its cumulative spend and locking a paying tenant out.
      warn("spend_unavailable", { tenant_id: tenantId });
      return { updated: false, reason: "spend_unavailable" };
    }

    const p95 = p95CostPerReply(snapshot.costs);
    const maxBudget = computeMaxBudget({
      lifetimeSpendUsd: spend,
      remainingCredits: snapshot.creditBalance,
      p95CostPerReply: p95,
    });

    const ok = await setKeyBudget(cfg, snapshot.litellmKey, maxBudget);
    if (!ok) {
      warn("update_failed", { tenant_id: tenantId, max_budget: maxBudget });
      return { updated: false, reason: "update_failed", maxBudget, p95, spendUsd: spend };
    }
    return { updated: true, maxBudget, p95, spendUsd: spend };
  } catch (cause) {
    warn("update_budget_error", {
      tenant_id: tenantId,
      reason: cause instanceof Error ? cause.message : String(cause),
    });
    return { updated: false, reason: "error" };
  }
}
