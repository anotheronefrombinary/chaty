/**
 * SSRF guard for the ingestion crawler — SPEC §7.1 fetches tenant-supplied URLs,
 * so every outbound hop (seed, robots.txt, sitemap, page, AND each redirect) must
 * be validated or a tenant can pivot the server into internal services.
 *
 * This host makes that concrete: localhost runs Postgres (5432), LiteLLM (4000),
 * Webmin (10000/20000), and mail daemons; cloud-metadata lives at 169.254.169.254.
 * A crawl of `http://127.0.0.1:4000/…` or `http://169.254.169.254/…` would be a
 * direct internal-service / credential read.
 *
 * Usage contract (fetchers.ts):
 *   - call `assertPublicUrl(url)` before EVERY fetch,
 *   - set `redirect: "manual"` on fetch and, on a 3xx, re-run `assertPublicUrl`
 *     on the resolved Location before following (bounded hop count),
 *   - only http/https, only default-ish ports are allowed.
 *
 * Residual risk (documented, acceptable for v1): DNS rebinding TOCTOU — the name
 * is validated at lookup time, then fetch() resolves again. Mitigated by: validating
 * ALL A/AAAA records (not just the first), the 50-page cap, per-page timeout, and
 * ingestion being gated behind an authenticated tenant. The hardening path if we
 * ever need it is to pin the validated IP and send Host: — tracked, not v1.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class SsrfBlockedError extends Error {
  constructor(
    message: string,
    readonly url: string,
  ) {
    super(message);
    this.name = "SsrfBlockedError";
  }
}

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

/** Ports we refuse to crawl regardless of host (internal daemons on this box + common infra). */
const BLOCKED_PORTS = new Set([
  22, 23, 25, 110, 143, 465, 587, 993, 995, // ssh + mail
  1433, 1521, 3306, 5432, 6379, 9200, 11211, 27017, // databases / caches
  2222, 4000, 8891, 953, 10000, 10023, 20000, // this host: proftpd, litellm, opendkim, named, webmin, postgrey
]);

/** Parse an IPv4/IPv6 string into its 16-byte form for range checks. Returns null if not an IP literal. */
function ipToBytes(ip: string): number[] | null {
  const v = isIP(ip);
  if (v === 4) {
    const parts = ip.split(".").map((p) => Number(p));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    // IPv4-mapped IPv6 form for uniform checks
    return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, ...parts];
  }
  if (v === 6) {
    // Normalize via URL/Node? Do a manual expand of :: and hextets.
    let s = ip;
    // strip zone id
    const pct = s.indexOf("%");
    if (pct >= 0) s = s.slice(0, pct);
    // handle embedded IPv4 (e.g. ::ffff:1.2.3.4): replace it with a two-hextet
    // placeholder, expand as plain IPv6, then splice the 4 real bytes back in.
    const v4m = s.match(/(.*:)((?:\d{1,3}\.){3}\d{1,3})$/);
    let tail: number[] = [];
    if (v4m) {
      const v4 = ipToBytes(v4m[2]!);
      if (!v4) return null;
      tail = v4.slice(12);
      s = v4m[1]! + "0:0";
    }
    const halves = s.split("::");
    if (halves.length > 2) return null;
    const head = halves[0] ? halves[0].split(":").filter(Boolean) : [];
    const back = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
    // The placeholder already contributes its 2 groups via head/back.
    const groups = head.length + back.length;
    const missing = 8 - groups;
    if (halves.length === 1 && head.length !== 8) return null;
    const full = [
      ...head,
      ...(halves.length === 2 ? Array(Math.max(0, missing)).fill("0") : []),
      ...back,
    ];
    if (full.length !== 8) return null;
    const bytes: number[] = [];
    for (const g of full) {
      const n = parseInt(g, 16);
      if (Number.isNaN(n) || n < 0 || n > 0xffff) return null;
      bytes.push((n >> 8) & 0xff, n & 0xff);
    }
    if (v4m) bytes.splice(12, 4, ...tail);
    return bytes.length === 16 ? bytes : null;
  }
  return null;
}

/** True if the address is loopback, private, link-local, metadata, ULA, or otherwise not a public unicast destination. */
export function isBlockedAddress(ip: string): boolean {
  const b = ipToBytes(ip);
  if (!b) return true; // unparseable → refuse
  const isV4Mapped = b.slice(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff;
  if (isV4Mapped) {
    const [a, c, d, e] = b.slice(12);
    if (a === undefined) return true;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10/8
    if (a === 127) return true; // loopback
    if (a === 169 && c === 254) return true; // link-local + metadata 169.254.169.254
    if (a === 172 && c! >= 16 && c! <= 31) return true; // 172.16/12
    if (a === 192 && c === 168) return true; // 192.168/16
    if (a === 100 && c! >= 64 && c! <= 127) return true; // CGNAT 100.64/10
    if (a >= 224) return true; // multicast/reserved 224+
    if (a === 192 && c === 0 && d === 0) return true; // 192.0.0/24
    if (a === 198 && (c === 18 || c === 19)) return true; // benchmarking
    return false;
  }
  // IPv6
  const [b0, b1, b2, b3] = b;
  if (b0 === undefined || b1 === undefined || b2 === undefined || b3 === undefined) return true;
  if (b.every((x) => x === 0)) return true; // ::
  if (b.slice(0, 15).every((x) => x === 0) && b[15] === 1) return true; // ::1 loopback
  if (b0 === 0xfe && (b1 & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if ((b0 & 0xfe) === 0xfc) return true; // fc00::/7 ULA
  if (b0 === 0xff) return true; // ff00::/8 multicast
  // 64:ff9b::/96 NAT64 — hextets 0x0064,0xff9b (maps to v4; refuse to be safe)
  if (b0 === 0x00 && b1 === 0x64 && b2 === 0xff && b3 === 0x9b) return true;
  return false;
}

function normalizeHostname(hostname: string): string {
  // URL already lowercases and can wrap IPv6 in []; strip brackets + a trailing FQDN dot.
  let h = hostname.toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (h.endsWith(".")) h = h.slice(0, -1);
  return h;
}

/**
 * Validate that `rawUrl` is a public http(s) destination safe to fetch.
 * Resolves the hostname (all A/AAAA) and rejects if ANY address is non-public.
 * Throws SsrfBlockedError on any violation. Returns the parsed URL on success.
 */
export async function assertPublicUrl(
  rawUrl: string,
  deps: { lookup?: typeof lookup } = {},
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError("malformed URL", rawUrl);
  }
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw new SsrfBlockedError(`protocol ${url.protocol} not allowed`, rawUrl);
  }
  if (url.username || url.password) {
    throw new SsrfBlockedError("credentials in URL not allowed", rawUrl);
  }
  if (url.port) {
    const port = Number(url.port);
    if (BLOCKED_PORTS.has(port)) {
      throw new SsrfBlockedError(`port ${port} not allowed`, rawUrl);
    }
  }
  const host = normalizeHostname(url.hostname);
  if (!host) throw new SsrfBlockedError("empty host", rawUrl);

  // If the host is an IP literal, check it directly (covers decimal/hex tricks that
  // URL normalizes to dotted-quad, and IPv6 literals).
  if (isIP(host)) {
    if (isBlockedAddress(host)) {
      throw new SsrfBlockedError(`address ${host} is not a public destination`, rawUrl);
    }
    return url;
  }

  // Hostname → resolve every address and reject if any is non-public (DNS-rebinding
  // and round-robin-to-internal defense).
  const doLookup = deps.lookup ?? lookup;
  let addrs: { address: string }[];
  try {
    addrs = await doLookup(host, { all: true });
  } catch {
    throw new SsrfBlockedError(`DNS resolution failed for ${host}`, rawUrl);
  }
  if (addrs.length === 0) {
    throw new SsrfBlockedError(`no addresses for ${host}`, rawUrl);
  }
  for (const { address } of addrs) {
    if (isBlockedAddress(address)) {
      throw new SsrfBlockedError(
        `${host} resolves to non-public address ${address}`,
        rawUrl,
      );
    }
  }
  return url;
}
