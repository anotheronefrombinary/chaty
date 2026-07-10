/**
 * Origin check (SPEC §14.1 step 2) — a WEAK hint, by design.
 *
 * Origin is spoofable by non-browser clients, so this is not a security control;
 * the anon-token gate and the rate-limit caps are. It exists to stop a tenant's
 * public key being embedded on an unrelated site by mistake. When the tenant has
 * configured `settings.allowed_domains`, a request whose Origin/Referer host is
 * not on the list is rejected (403). With no allowlist configured, it passes.
 */

/** settings.allowed_domains: string[] or a CSV string. Hosts, lowercased, no port. */
export function readAllowedDomains(settings: Record<string, unknown> | null | undefined): string[] {
  if (!settings) return [];
  const raw = settings["allowed_domains"];
  const list = Array.isArray(raw)
    ? raw.filter((d): d is string => typeof d === "string")
    : typeof raw === "string"
      ? raw.split(",")
      : [];
  return list
    .map((d) => normalizeHost(d))
    .filter((d): d is string => d !== null);
}

/** Extract a bare host (lowercase, no port) from a URL or host string. */
function normalizeHost(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "") return null;
  let host = trimmed;
  try {
    if (trimmed.includes("://")) host = new URL(trimmed).host;
  } catch {
    return null;
  }
  // strip a leading protocol-relative //, any path, and the port
  host = host.replace(/^\/\//, "").split("/")[0] ?? host;
  host = host.split(":")[0] ?? host;
  return host === "" ? null : host;
}

/** Host of the request's Origin (preferred) or Referer header, or null. */
function requestHost(headers: { origin: string | null; referer: string | null }): string | null {
  if (headers.origin) {
    const h = normalizeHost(headers.origin);
    if (h) return h;
  }
  if (headers.referer) {
    const h = normalizeHost(headers.referer);
    if (h) return h;
  }
  return null;
}

/** `candidate` equals an allowed host or is a subdomain of one. */
function hostAllowed(candidate: string, allowed: string[]): boolean {
  return allowed.some((a) => candidate === a || candidate.endsWith(`.${a}`));
}

/** The host that serves the widget iframe (NEXT_PUBLIC_APP_URL), or null. */
export function appHost(): string | null {
  const url = process.env["NEXT_PUBLIC_APP_URL"];
  return url ? normalizeHost(url) : null;
}

/**
 * True when the request may proceed. Passes when no allowlist is configured.
 * When one is configured, the Origin/Referer host must match (subdomains ok); a
 * missing header on a configured tenant fails closed (403).
 *
 * The widget iframe is served same-origin from our own app host, so its /v1/chat
 * requests always carry Origin = the app host, never the tenant's storefront. We
 * therefore ALWAYS exempt the app host — otherwise a tenant who sets
 * allowed_domains without listing chaty.ge would 403 their own widget on every
 * message. (This is a weak hint anyway; the anon token + caps are the real gate.)
 */
export function checkOrigin(
  headers: { origin: string | null; referer: string | null },
  allowedDomains: string[],
  ownAppHost: string | null = appHost(),
): boolean {
  if (allowedDomains.length === 0) return true;
  const host = requestHost(headers);
  if (!host) return false;
  if (ownAppHost && (host === ownAppHost || host.endsWith(`.${ownAppHost}`))) {
    return true; // same-origin widget iframe
  }
  return hostAllowed(host, allowedDomains);
}
