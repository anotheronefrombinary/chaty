/**
 * SSRF guard tests — the unit surface (ssrf.ts) plus the WIRING into the
 * crawler (fetchers.ts): every outbound hop is validated, redirects are
 * re-validated per hop, a blocked seed fails the document permanently, and
 * the test-only bypass is refused under NODE_ENV=production.
 *
 * No real network: hostname cases inject `lookup`; wiring cases use IP
 * literals (validated without DNS) plus an injected fetchImpl.
 */
import { describe, expect, it, vi } from "vitest";
import { IngestError } from "./errors";
import { crawlSite } from "./fetchers";
import { assertPublicUrl, isBlockedAddress, SsrfBlockedError } from "./ssrf";

/* ------------------------------------------------------- isBlockedAddress */

describe("isBlockedAddress", () => {
  it.each([
    "127.0.0.1", // loopback
    "127.8.9.10", // whole /8
    "10.0.0.1", // RFC1918
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254", // cloud metadata
    "100.64.0.1", // CGNAT
    "0.0.0.0",
    "224.0.0.1", // multicast
    "::1", // v6 loopback
    "::", // unspecified
    "fe80::1", // link-local
    "fc00::1", // ULA
    "fd12:3456::1",
    "ff02::1", // multicast
    "::ffff:127.0.0.1", // v4-mapped loopback
    "::ffff:10.1.2.3", // v4-mapped RFC1918
    "64:ff9b::a00:1", // NAT64
  ])("blocks %s", (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each([
    "93.184.216.34",
    "8.8.8.8",
    "203.0.113.5",
    "172.15.0.1", // just outside 172.16/12
    "172.32.0.1",
    "2606:4700::6810:84e5", // public v6
  ])("allows public %s", (ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });

  it("refuses unparseable input", () => {
    expect(isBlockedAddress("not-an-ip")).toBe(true);
  });
});

/* -------------------------------------------------------- assertPublicUrl */

const publicLookup = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);

describe("assertPublicUrl", () => {
  it("rejects non-http(s) protocols", async () => {
    await expect(assertPublicUrl("file:///etc/passwd")).rejects.toThrow(SsrfBlockedError);
    await expect(assertPublicUrl("ftp://example.com/")).rejects.toThrow(SsrfBlockedError);
  });

  it("rejects credentials in the URL", async () => {
    await expect(assertPublicUrl("http://user:pass@example.com/")).rejects.toThrow(
      SsrfBlockedError,
    );
  });

  it("rejects blocked ports even on public hosts", async () => {
    await expect(assertPublicUrl("http://93.184.216.34:5432/")).rejects.toThrow(
      SsrfBlockedError,
    );
    await expect(assertPublicUrl("http://93.184.216.34:10000/")).rejects.toThrow(
      SsrfBlockedError,
    );
  });

  it("rejects private/metadata IP literals without any DNS lookup", async () => {
    const lookup = vi.fn();
    await expect(
      assertPublicUrl("http://127.0.0.1:8080/", { lookup: lookup as never }),
    ).rejects.toThrow(SsrfBlockedError);
    await expect(
      assertPublicUrl("http://169.254.169.254/latest/meta-data/", {
        lookup: lookup as never,
      }),
    ).rejects.toThrow(SsrfBlockedError);
    await expect(
      assertPublicUrl("http://[::1]/", { lookup: lookup as never }),
    ).rejects.toThrow(SsrfBlockedError);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("rejects a hostname when ANY resolved address is non-public", async () => {
    const lookup = vi.fn(async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.7", family: 4 }, // rebinding / round-robin defense
    ]);
    await expect(
      assertPublicUrl("http://evil.example/", { lookup: lookup as never }),
    ).rejects.toThrow(/non-public address/);
  });

  it("rejects a hostname that fails to resolve", async () => {
    const lookup = vi.fn(async () => {
      throw new Error("ENOTFOUND");
    });
    await expect(
      assertPublicUrl("http://nope.invalid/", { lookup: lookup as never }),
    ).rejects.toThrow(/DNS resolution failed/);
  });

  it("accepts a public hostname and public IP literal", async () => {
    const url = await assertPublicUrl("https://shop.example/help", {
      lookup: publicLookup as never,
    });
    expect(url.hostname).toBe("shop.example");
    await expect(assertPublicUrl("https://93.184.216.34/")).resolves.toBeInstanceOf(URL);
  });
});

/* ------------------------------------------------- wiring into crawlSite */

/** Minimal fetchImpl: route table of URL → Response factory; records calls. */
function fakeFetch(routes: Record<string, () => Response>) {
  const calls: string[] = [];
  const impl = (async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input);
    calls.push(url);
    const route = routes[url];
    if (!route) return new Response("not found", { status: 404 });
    return route();
  }) as typeof fetch;
  return { impl, calls };
}

describe("crawlSite SSRF wiring", () => {
  it("refuses a private seed as a PERMANENT IngestError (admin hint carries the reason)", async () => {
    const { impl, calls } = fakeFetch({});
    const attempt = crawlSite("http://127.0.0.1:9999/", { fetchImpl: impl, env: {} });
    await expect(attempt).rejects.toThrow(IngestError);
    await expect(
      crawlSite("http://127.0.0.1:9999/", { fetchImpl: impl, env: {} }),
    ).rejects.toMatchObject({ permanent: true, message: expect.stringContaining("URL refused") });
    expect(calls).toHaveLength(0); // blocked BEFORE any request went out
  });

  it("refuses the metadata IP as a seed", async () => {
    const { impl, calls } = fakeFetch({});
    await expect(
      crawlSite("http://169.254.169.254/latest/meta-data/", { fetchImpl: impl, env: {} }),
    ).rejects.toMatchObject({ permanent: true });
    expect(calls).toHaveLength(0);
  });

  it("re-validates every redirect hop — a public page redirecting to metadata is never fetched", async () => {
    // Public TEST-NET IP literal as seed (no DNS involved). The seed page
    // 302s to the cloud metadata service; the hop must be blocked and the
    // metadata URL must never reach fetchImpl.
    const base = "http://203.0.113.5";
    const { impl, calls } = fakeFetch({
      [`${base}/robots.txt`]: () => new Response("", { status: 404 }),
      [`${base}/sitemap.xml`]: () => new Response("", { status: 404 }),
      [`${base}/`]: () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        }),
    });
    const result = await crawlSite(`${base}/`, { fetchImpl: impl, env: {} });
    expect(result.pages).toHaveLength(0);
    expect(result.stats.errors).toBeGreaterThanOrEqual(1);
    expect(calls.some((u) => u.includes("169.254.169.254"))).toBe(false);
  });

  it("follows a SAFE redirect hop and crawls the target", async () => {
    const base = "http://203.0.113.5";
    const html =
      "<html><head><title>Landing</title></head><body><h1>Landing</h1><p>Public landing page content that is long enough to chunk into something real for the crawler.</p></body></html>";
    const { impl, calls } = fakeFetch({
      [`${base}/robots.txt`]: () => new Response("", { status: 404 }),
      [`${base}/sitemap.xml`]: () => new Response("", { status: 404 }),
      [`${base}/`]: () =>
        new Response(null, { status: 302, headers: { location: `${base}/home` } }),
      [`${base}/home`]: () =>
        new Response(html, { status: 200, headers: { "content-type": "text/html" } }),
    });
    const result = await crawlSite(`${base}/`, { fetchImpl: impl, env: {} });
    expect(calls).toContain(`${base}/home`);
    expect(result.pages.length).toBeGreaterThanOrEqual(1); // in-scope redirect target crawled
    expect(result.pages[0]?.text).toContain("Public landing page content");
  });

  it("honors the INGEST_ALLOW_PRIVATE_TARGETS bypass outside production", async () => {
    const base = "http://127.0.0.1:65500"; // nothing listens; guard is what's under test
    const { impl, calls } = fakeFetch({});
    const result = await crawlSite(`${base}/`, {
      fetchImpl: impl,
      env: { INGEST_ALLOW_PRIVATE_TARGETS: "1" },
    });
    // Got PAST the guard (requests were attempted), found nothing.
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(result.pages).toHaveLength(0);
  });

  it("REFUSES the bypass under NODE_ENV=production", async () => {
    const { impl, calls } = fakeFetch({});
    await expect(
      crawlSite("http://127.0.0.1:65500/", {
        fetchImpl: impl,
        env: { INGEST_ALLOW_PRIVATE_TARGETS: "1", NODE_ENV: "production" },
      }),
    ).rejects.toMatchObject({ permanent: true });
    expect(calls).toHaveLength(0);
  });
});
