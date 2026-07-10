/**
 * URL extraction + host matching for the §16.4 link-integrity guard.
 *
 * Every URL in a draft must originate from a tool result or the tenant domain
 * allowlist; anything else is an invented link and is flagged (the run loop
 * strips/regenerates). Pure string ops — no network, no hallucination.
 */

/** http(s):// or www. URLs; trailing sentence punctuation is trimmed off. */
const URL_TOKEN_RE = /\b(?:https?:\/\/|www\.)[^\s<>()"'`]+/gi;

/** Characters commonly trailing a URL in prose that are not part of it. */
function trimTrailing(url: string): string {
  return url.replace(/[.,;:!?)\]}'"`]+$/, "");
}

/** Parse a raw URL string to its normalized host (lowercased, `www.` stripped), or null. */
export function hostOf(raw: string): string | null {
  let candidate = trimTrailing(raw.trim());
  if (candidate === "") return null;
  if (/^www\./i.test(candidate)) candidate = `https://${candidate}`;
  if (!/^https?:\/\//i.test(candidate)) {
    // A bare host like "shop.example.com/x" — try to parse it as https.
    if (!/^[a-z0-9.-]+\.[a-z]{2,}/i.test(candidate)) return null;
    candidate = `https://${candidate}`;
  }
  try {
    const host = new URL(candidate).hostname.toLowerCase();
    return host.replace(/^www\./, "");
  } catch {
    return null;
  }
}

/** Full normalized URL string (scheme+host+path, lowercased host) for exact-match comparison. */
export function normalizeUrl(raw: string): string | null {
  let candidate = trimTrailing(raw.trim());
  if (candidate === "") return null;
  if (/^www\./i.test(candidate)) candidate = `https://${candidate}`;
  if (!/^https?:\/\//i.test(candidate)) candidate = `https://${candidate}`;
  try {
    const u = new URL(candidate);
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
    return u.toString();
  } catch {
    return null;
  }
}

/** Normalize a domain from the tenant allowlist for host comparison. */
export function normalizeHost(domain: string): string {
  return domain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/.*$/, "");
}

/** Extract every URL-like token from a draft, normalized to trimmed form. */
export function extractUrls(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(URL_TOKEN_RE)) {
    out.push(trimTrailing(match[0]));
  }
  return out;
}

/**
 * Is `host` covered by `allowed` — an exact host match or a subdomain of an
 * allowed apex (host === d || host endsWith "." + d)?
 */
export function hostAllowed(host: string, allowed: Iterable<string>): boolean {
  for (const d of allowed) {
    if (d === "") continue;
    if (host === d || host.endsWith(`.${d}`)) return true;
  }
  return false;
}
