/**
 * Model-layer environment configuration (SPEC §1, §5.4, §16.7).
 *
 * One config knob (MODEL_PROVIDER), mirroring the embeddings client:
 *   MODEL_PROVIDER    "litellm" | "mock"        (required)
 *   DEFAULT_MODEL     platform default model id (required; §5.4)
 *   MODEL_ALLOWLIST   comma-separated allowed model ids (required; §5.4 — a
 *                     1-credit reply must not point at a frontier model). The
 *                     effective allowlist ALWAYS contains DEFAULT_MODEL, so the
 *                     resolveModel fallback is guaranteed valid.
 *   LITELLM_BASE_URL  proxy base, no trailing path (required for litellm)
 *   LITELLM_MASTER_KEY internal/playground key + key provisioning (litellm only;
 *                     NEVER used for tenant traffic — §5.4)
 *   ALLOW_MOCK_MODEL  "1" permits MODEL_PROVIDER=mock under NODE_ENV=production
 *                     (the documented pre-provider-key belt, same shape as
 *                     ALLOW_FAKE_EMBEDDINGS). Enforced in mock.ts.
 *
 * Read at call time — no module-load caching — so tests can inject env freely.
 */
import { z } from "zod";
import { ModelConfigError } from "./errors";
import type { ModelProviderName } from "./types";

export interface ModelEnvConfig {
  provider: ModelProviderName;
  defaultModelId: string;
  /** Effective allowlist (DEFAULT_MODEL guaranteed present), de-duplicated. */
  allowlist: readonly string[];
  /** Present + validated when provider === "litellm". */
  baseUrl: string | undefined;
  /** Optional even for litellm — required only for internal/playground + key provisioning. */
  masterKey: string | undefined;
  allowMock: boolean;
  nodeEnv: string | undefined;
}

const envSchema = z.object({
  MODEL_PROVIDER: z.enum(["litellm", "mock"]),
  DEFAULT_MODEL: z.string().trim().min(1),
  MODEL_ALLOWLIST: z.string().trim().min(1),
  LITELLM_BASE_URL: z.url().optional(),
  LITELLM_MASTER_KEY: z.string().trim().min(1).optional(),
  ALLOW_MOCK_MODEL: z.string().optional(),
  NODE_ENV: z.string().optional(),
});

/** Split a comma-separated allowlist, trim, drop empties, preserve order, de-dupe. */
export function parseAllowlist(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const id = part.trim();
    if (id !== "" && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * Parse + validate the model env. Throws ModelConfigError on invalid config.
 * @param env injectable for tests; defaults to process.env.
 */
export function getModelEnvConfig(
  env: Record<string, string | undefined> = process.env,
): ModelEnvConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new ModelConfigError(
      `invalid model configuration: ${z.prettifyError(parsed.error)}`,
    );
  }
  const c = parsed.data;

  const allowlist = parseAllowlist(c.MODEL_ALLOWLIST);
  // The fallback target must itself be reachable: fold DEFAULT_MODEL into the
  // allowlist so resolveModel can never fall back to a non-allowlisted id.
  if (!allowlist.includes(c.DEFAULT_MODEL)) allowlist.unshift(c.DEFAULT_MODEL);

  if (c.MODEL_PROVIDER === "litellm" && c.LITELLM_BASE_URL === undefined) {
    throw new ModelConfigError(
      "MODEL_PROVIDER=litellm requires LITELLM_BASE_URL",
    );
  }

  return {
    provider: c.MODEL_PROVIDER,
    defaultModelId: c.DEFAULT_MODEL,
    allowlist,
    baseUrl: c.LITELLM_BASE_URL,
    masterKey: c.LITELLM_MASTER_KEY,
    allowMock: c.ALLOW_MOCK_MODEL === "1",
    nodeEnv: c.NODE_ENV,
  };
}

/**
 * Resolve a tenant's requested model id to an allowlisted id (§5.4).
 * Unknown / absent / non-allowlisted → the platform DEFAULT_MODEL.
 */
export function resolveModelId(
  tenantModel: string | null | undefined,
  config: Pick<ModelEnvConfig, "allowlist" | "defaultModelId">,
): string {
  const wanted = tenantModel?.trim();
  if (wanted && config.allowlist.includes(wanted)) return wanted;
  return config.defaultModelId;
}
