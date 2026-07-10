/**
 * Langfuse observability link-out (SPEC §14.5 / §15.4).
 *
 * Langfuse is self-hosted and every generation is tagged with
 * tenant_id/conversation_id (§14.5). The console links OUT to it rather than
 * embedding traces. Langfuse isn't wired on this box yet (no LANGFUSE_* env), so
 * these helpers return null when unconfigured and the UI shows a "not
 * configured" hint instead of a dead link.
 *
 * Config (env, optional): LANGFUSE_BASE_URL (or LANGFUSE_HOST) — the instance
 * origin; LANGFUSE_PROJECT_ID — the project traces live under.
 */

function baseUrl(): string | null {
  const raw = process.env.LANGFUSE_BASE_URL ?? process.env.LANGFUSE_HOST;
  if (!raw || raw.trim() === "") return null;
  return raw.replace(/\/+$/, "");
}

/** True when a Langfuse instance is configured (drives whether links render). */
export function isLangfuseConfigured(): boolean {
  return baseUrl() !== null;
}

/** The Langfuse instance origin, or null if unconfigured. */
export function langfuseBaseUrl(): string | null {
  return baseUrl();
}

/**
 * A best-effort deep link to the traces view, optionally pre-filtered by the
 * tenant/conversation tags Langfuse ingests. Returns null when unconfigured.
 */
export function langfuseTracesUrl(filter?: {
  tenantId?: string;
  conversationId?: string;
}): string | null {
  const base = baseUrl();
  if (!base) return null;
  const projectId = process.env.LANGFUSE_PROJECT_ID?.trim();
  const path = projectId ? `/project/${encodeURIComponent(projectId)}/traces` : "/traces";
  const params = new URLSearchParams();
  if (filter?.tenantId) params.set("tenantId", filter.tenantId);
  if (filter?.conversationId) params.set("conversationId", filter.conversationId);
  const qs = params.toString();
  return qs ? `${base}${path}?${qs}` : `${base}${path}`;
}
