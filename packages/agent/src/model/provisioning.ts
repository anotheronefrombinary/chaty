/**
 * LiteLLM virtual-key provisioning (SPEC §5.4).
 *
 * Each tenant gets its own LiteLLM virtual key, scoped to the platform's
 * allowed-model list, so a 1-credit reply can never point at a frontier model
 * and per-tenant spend is logged. Tenant traffic rides this key; a null
 * `litellm_key` fails closed (the agent never rides the uncapped master key).
 *
 * Two entry points:
 *  - provisionTenantKey(tenantId, {models}) — one POST to the LiteLLM admin API
 *    ({master key} auth), returns the new virtual key string (or null).
 *  - ensureTenantKey(tenantId) — idempotent: returns an already-provisioned key
 *    without a second admin call; otherwise provisions one.
 *
 * RESILIENCE CONTRACT (load-bearing): these NEVER throw. If the litellm
 * provider isn't active, LITELLM_BASE_URL is unreachable (the current keyless
 * state — the container isn't running), or the master key is absent, they log a
 * structured warn and return null. The tenant is created with litellm_key =
 * null and the agent fails closed until a key lands — signup is never blocked.
 *
 * PERSISTENCE: these return the key; they do NOT write tenants.litellm_key.
 * @chaty/agent cannot depend on drizzle-orm and @chaty/db does not re-export its
 * write operators, so the DB write lives in @chaty/core (which owns tenant
 * writes) — createTenantForUser stores the returned key via withTenant. See the
 * wiring note there.
 */
import { withTenant } from "@chaty/db";
import { z } from "zod";
import { parseAllowlist } from "./config";

/**
 * Conservative default USD budget for a freshly provisioned key (§5.4: "from
 * week 1, with a conservative default budget"). Week 5 replaces this with the
 * entitlement-derived, ratcheting budget. Generous enough that it only fires on
 * a true runaway loop, and a budget hit is an ops event, never a customer
 * outage.
 */
export const DEFAULT_KEY_BUDGET_USD = 5;

const DEFAULT_TIMEOUT_MS = 10_000;

/** LiteLLM /key/generate returns { key: "sk-...", ... }; we only need `key`. */
const keyResponseSchema = z.object({ key: z.string().trim().min(1) });

/** Structured warn — never logs the master key or the provisioned key (PII/creds). */
function warn(event: string, fields: Record<string, unknown>): void {
  // eslint-disable-next-line no-console
  console.warn(JSON.stringify({ level: "warn", source: "litellm.provisioning", event, ...fields }));
}

export interface ProvisionKeyOptions {
  /** Allowlisted model ids the key may route (§5.4). */
  models: string[];
  /** LiteLLM proxy base (root, NOT /v1). Defaults to env.LITELLM_BASE_URL. */
  baseUrl?: string;
  /** Admin master key. Defaults to env.LITELLM_MASTER_KEY. NEVER used for tenant traffic. */
  masterKey?: string;
  /** USD budget cap for the key. Defaults to DEFAULT_KEY_BUDGET_USD. */
  maxBudget?: number;
  timeoutMs?: number;
  /** Test seam — inject a fetch stand-in. */
  fetchImpl?: typeof fetch;
  /** Env source (default process.env) — injectable for tests. */
  env?: Record<string, string | undefined>;
}

/**
 * POST {baseUrl}/key/generate with Bearer {masterKey}. Returns the virtual key
 * string, or null on any failure (unreachable, missing config, non-2xx,
 * malformed body). NEVER throws.
 */
export async function provisionTenantKey(
  tenantId: string,
  options: ProvisionKeyOptions,
): Promise<string | null> {
  const env = options.env ?? process.env;
  const baseUrl = options.baseUrl ?? env["LITELLM_BASE_URL"];
  const masterKey = options.masterKey ?? env["LITELLM_MASTER_KEY"];
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  if (!baseUrl || !masterKey) {
    warn("provision_skipped_no_config", {
      tenant_id: tenantId,
      has_base_url: Boolean(baseUrl),
      has_master_key: Boolean(masterKey),
    });
    return null;
  }

  const endpoint = `${baseUrl.replace(/\/+$/, "")}/key/generate`;
  const body = JSON.stringify({
    models: options.models,
    key_alias: `tenant-${tenantId}`,
    metadata: { tenant_id: tenantId },
    max_budget: options.maxBudget ?? DEFAULT_KEY_BUDGET_USD,
  });

  let res: Response;
  try {
    res = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${masterKey}`,
        "content-type": "application/json",
      },
      body,
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (cause) {
    // Unreachable proxy / timeout — the current keyless state. Fail closed.
    warn("provision_unreachable", {
      tenant_id: tenantId,
      endpoint,
      reason: cause instanceof Error ? cause.message : String(cause),
    });
    return null;
  }

  if (!res.ok) {
    warn("provision_http_error", { tenant_id: tenantId, endpoint, status: res.status });
    return null;
  }

  let json: unknown;
  try {
    json = await res.json();
  } catch {
    warn("provision_bad_json", { tenant_id: tenantId, endpoint, status: res.status });
    return null;
  }

  const parsed = keyResponseSchema.safeParse(json);
  if (!parsed.success) {
    warn("provision_no_key_field", { tenant_id: tenantId, endpoint });
    return null;
  }
  return parsed.data.key;
}

export interface EnsureKeyOptions {
  /** Model ids to scope the key to. Defaults to the env MODEL_ALLOWLIST. */
  models?: string[];
  maxBudget?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  masterKey?: string;
  env?: Record<string, string | undefined>;
}

/**
 * Idempotently obtain a tenant's virtual key. Returns the existing key without a
 * second admin call, otherwise provisions one. Returns null (never throws) when
 * the litellm provider isn't active or the proxy is unreachable — the caller
 * treats null as "no key yet; fail closed".
 *
 * Does NOT persist a newly provisioned key (see the module note); the caller
 * stores the return value on tenants.litellm_key.
 */
export async function ensureTenantKey(
  tenantId: string,
  options: EnsureKeyOptions = {},
): Promise<string | null> {
  try {
    const env = options.env ?? process.env;
    const provider = env["MODEL_PROVIDER"];
    const baseUrl = options.baseUrl ?? env["LITELLM_BASE_URL"];
    const masterKey = options.masterKey ?? env["LITELLM_MASTER_KEY"];

    // No litellm provider / no admin config → nothing to provision (keyless).
    if (provider !== "litellm" || !baseUrl || !masterKey) {
      return null;
    }

    // Idempotency: reuse an already-provisioned key (read under RLS).
    const existing = await withTenant(tenantId, (tx) =>
      tx.query.tenants.findFirst({
        columns: { litellmKey: true },
        where: (t, { eq }) => eq(t.id, tenantId),
      }),
    );
    if (existing?.litellmKey) return existing.litellmKey;

    const models = options.models ?? parseAllowlist(env["MODEL_ALLOWLIST"] ?? "");
    return await provisionTenantKey(tenantId, {
      models,
      baseUrl,
      masterKey,
      ...(options.maxBudget !== undefined ? { maxBudget: options.maxBudget } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      env,
    });
  } catch (cause) {
    warn("ensure_key_failed", {
      tenant_id: tenantId,
      reason: cause instanceof Error ? cause.message : String(cause),
    });
    return null;
  }
}
