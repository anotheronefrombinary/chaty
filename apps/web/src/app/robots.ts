import type { MetadataRoute } from "next";

import { absoluteUrl, siteBaseUrl } from "@/lib/marketing/seo";

export const dynamic = "force-dynamic";

/**
 * robots.txt — security-adjacent here, because the authenticated dashboard,
 * the widget runtime and the whole API share this origin with the marketing
 * site. Nothing behind auth should ever be crawled, and a crawler that
 * follows a stale link into `/api/...` just burns rate limit and pollutes
 * search results with 401 JSON.
 *
 * This is a crawler courtesy, NOT an access control: authorization is enforced
 * by better-auth + RLS on every one of these paths. Kept in sync by hand with
 * the app tree — the marketing surface is an allowlist of a handful of paths,
 * everything else here is disallowed.
 */
export const DISALLOWED_PATHS: readonly string[] = [
  // API + widget/chat runtime
  "/api/",
  "/v1/",
  "/webhooks/",
  "/w",
  "/widget/",
  // owner console
  "/platform",
  // tenant dashboard (app/(dashboard))
  "/overview",
  "/products",
  "/orders",
  "/conversations",
  "/knowledge",
  "/integrations",
  "/settings",
  "/billing",
  "/playground",
  "/onboarding",
  // health probe
  "/healthz",
];

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: "*",
        allow: "/",
        disallow: [...DISALLOWED_PATHS],
      },
    ],
    sitemap: absoluteUrl("/sitemap.xml"),
    host: siteBaseUrl(),
  };
}
