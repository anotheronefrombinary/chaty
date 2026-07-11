/**
 * SPEC §11.5 — route-level ENTITLEMENT enforcement. Thin HTTP wrappers over the
 * @chaty/core server-side checks (checkEntitlement / checkWithinLimit), which
 * read the tenant's plan from the DB inside withTenant (RLS-bound) and NEVER
 * trust a client-sent plan. Enforcement is therefore server-side and
 * unbypassable: the browser cannot forge a plan or a count.
 *
 * When a plan gate blocks, the require* helpers throw a ready NextResponse
 * ({ error:'plan_limit', ...upgradeTo }, status 402/403). Every admin route's
 * withRouteErrors already returns a thrown Response as-is (`if (error instanceof
 * Response) return error`), so enforcement is a single `await` at the top of a
 * POST handler — no per-route error mapping needed. This mirrors the existing
 * `readJsonBody` throw-a-Response idiom.
 *
 * Status convention:
 *   - 403  feature gate  — the plan does not INCLUDE a channel / integration /
 *          boolean feature (requirePlan).
 *   - 402  quota gate    — a numeric cap is reached / would be exceeded
 *          (requireWithinLimit / requireBulkWithinLimit). 402 = "upgrade to buy
 *          more headroom".
 * Both bodies carry error:'plan_limit' plus an `upgradeTo` hint (the cheapest
 * plan that would lift the block). The pure *Block variants return the decision
 * (null = allowed) so the logic is unit-testable without going through HTTP.
 */
import {
  checkEntitlement,
  checkWithinLimit,
  PLAN_IDS,
  planAllows,
  planLimit,
  type LimitCounter,
  type PlanFeatureKey,
  type PlanId,
  type PlanLimitKey,
} from "@chaty/core";
import { NextResponse } from "next/server";

/** JSON body of a plan-blocked response (`status` is carried out-of-band). */
export interface PlanBlock {
  error: "plan_limit";
  /** 403 = feature not on plan; 402 = numeric quota reached / would be exceeded. */
  status: 402 | 403;
  /** Short machine/human reason surfaced from the core check. */
  reason: string;
  /** The tenant's current (normalized, fail-closed) plan. */
  plan: PlanId;
  /** Set on a feature gate: the feature key that was denied. */
  feature?: PlanFeatureKey;
  /** Set on a limit gate. */
  limitKey?: PlanLimitKey;
  limit?: number;
  current?: number;
  /** Cheapest plan (trial→starter→pro order) that would lift the block, or null. */
  upgradeTo: PlanId | null;
}

/** Cheapest plan that ALLOWS `feature`, walking the trial→starter→pro ladder. */
function upgradeForFeature(feature: PlanFeatureKey): PlanId | null {
  for (const id of PLAN_IDS) {
    if (planAllows(id, feature)) return id;
  }
  return null;
}

/** Cheapest plan whose `limitKey` cap STRICTLY exceeds `currentLimit`, else null. */
function upgradeForLimit(limitKey: PlanLimitKey, currentLimit: number): PlanId | null {
  for (const id of PLAN_IDS) {
    if (planLimit(id, limitKey) > currentLimit) return id;
  }
  return null;
}

/** Build the 402/403 NextResponse for a block (the `status` field is stripped from the body). */
export function planBlockResponse(block: PlanBlock): NextResponse {
  const { status, ...body } = block;
  return NextResponse.json(body, { status });
}

// ---------------------------------------------------------------------------
// Pure decision helpers (null = allowed). Server-side, RLS-bound, testable.
// ---------------------------------------------------------------------------

/** Feature/channel/integration gate. Returns a 403 block, or null if allowed. */
export async function planFeatureBlock(
  tenantId: string,
  feature: PlanFeatureKey,
): Promise<PlanBlock | null> {
  const res = await checkEntitlement(tenantId, feature);
  if (res.allowed) return null;
  return {
    error: "plan_limit",
    status: 403,
    reason: res.reason ?? `feature '${feature}' is not available on the '${res.plan}' plan`,
    plan: res.plan,
    feature,
    upgradeTo: upgradeForFeature(feature),
  };
}

/**
 * Single-item create gate: is there room for ONE more of `limitKey`? Returns a
 * 402 block, or null if allowed. `counter` overrides the default per-key COUNT.
 */
export async function planLimitBlock(
  tenantId: string,
  limitKey: PlanLimitKey,
  counter?: LimitCounter,
): Promise<PlanBlock | null> {
  return planBulkLimitBlock(tenantId, limitKey, 1, counter);
}

/**
 * Bulk create gate: would adding `addCount` push `limitKey` OVER its cap
 * (current + addCount > limit)? Used by the CSV import to check the RESULTING
 * catalog size before writing. Returns a 402 block, or null if allowed.
 */
export async function planBulkLimitBlock(
  tenantId: string,
  limitKey: PlanLimitKey,
  addCount: number,
  counter?: LimitCounter,
): Promise<PlanBlock | null> {
  const res = await checkWithinLimit(tenantId, limitKey, counter);
  const add = Math.max(0, addCount);
  if (res.current + add <= res.limit) return null;
  const reason =
    add <= 1
      ? `'${limitKey}' limit reached (${res.current}/${res.limit}) on the '${res.plan}' plan`
      : `importing ${add} would exceed the '${limitKey}' limit of ${res.limit} on the '${res.plan}' plan (you have ${res.current})`;
  return {
    error: "plan_limit",
    status: 402,
    reason,
    plan: res.plan,
    limitKey,
    limit: res.limit,
    current: res.current,
    upgradeTo: upgradeForLimit(limitKey, res.limit),
  };
}

// ---------------------------------------------------------------------------
// Throwing route guards — throw a NextResponse; withRouteErrors returns it.
// ---------------------------------------------------------------------------

/** 403 if the plan does not include `feature`. Server-side, unbypassable. */
export async function requirePlan(tenantId: string, feature: PlanFeatureKey): Promise<void> {
  const block = await planFeatureBlock(tenantId, feature);
  if (block) throw planBlockResponse(block);
}

/** 402 if there is no room for one more of `limitKey`. */
export async function requireWithinLimit(
  tenantId: string,
  limitKey: PlanLimitKey,
  counter?: LimitCounter,
): Promise<void> {
  const block = await planLimitBlock(tenantId, limitKey, counter);
  if (block) throw planBlockResponse(block);
}

/** 402 if adding `addCount` would exceed `limitKey` (the CSV resulting-count gate). */
export async function requireBulkWithinLimit(
  tenantId: string,
  limitKey: PlanLimitKey,
  addCount: number,
  counter?: LimitCounter,
): Promise<void> {
  const block = await planBulkLimitBlock(tenantId, limitKey, addCount, counter);
  if (block) throw planBlockResponse(block);
}
