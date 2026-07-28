import type { Route } from "next";

import { DEFAULT_LOCALE, type Locale } from "./i18n";
import type { Dictionary } from "./i18n/types";

/**
 * The marketing route manifest — the single source of truth for the public
 * surface (SPEC §15.1). The header nav, the footer, the locale toggle, the
 * sitemap and `robots.ts` all read THIS, so a new marketing page is one entry
 * here plus one `page.tsx`, and the two are held together by `routes.test.ts`
 * (every entry has a page; every page has an entry).
 *
 * Why English keeps clean URLs and Georgian gets a `/ka` prefix rather than a
 * root `app/[locale]/` segment: a root catch-all would sit above the shipped
 * dashboard and swallow every unmatched path. Two small trees, one manifest,
 * one parity test.
 *
 * `path` is typed as `Route` (Next 16 typedRoutes), so a manifest entry that
 * points at a page which does not exist is a compile error, not a 404.
 */

/** Route keys are exactly the nav labels a dictionary must provide. */
export type MarketingRouteKey = keyof Dictionary["routes"];

/**
 * Footer column. `legal` also decides sitemap eligibility: while
 * `LEGAL_PUBLISH_STATE` is "draft" those routes are served but never listed
 * (see `app/sitemap.ts`).
 */
export type MarketingRouteGroup = "site" | "legal";

export interface MarketingRoute {
  key: MarketingRouteKey;
  /** Canonical English path. `/` is the homepage. */
  path: Route;
  /** Show in the header's primary nav (the footer lists everything). */
  nav: boolean;
  group: MarketingRouteGroup;
  /** sitemap.xml hints. */
  changeFrequency: "daily" | "weekly" | "monthly" | "yearly";
  priority: number;
}

/**
 * Grows one entry at a time with the pages themselves — pricing, faq and the
 * legal set land with their `page.tsx` files. Do not list a route before its
 * page exists: `routes.test.ts` fails, and typedRoutes rejects the `path`.
 */
export const MARKETING_ROUTES: readonly MarketingRoute[] = [
  {
    key: "home",
    path: "/",
    // The wordmark already links home; a "Home" nav item next to it is noise.
    nav: false,
    group: "site",
    changeFrequency: "weekly",
    priority: 1,
  },
  {
    key: "pricing",
    path: "/pricing",
    nav: true,
    group: "site",
    changeFrequency: "monthly",
    priority: 0.9,
  },
  {
    key: "faq",
    path: "/faq",
    nav: true,
    group: "site",
    changeFrequency: "monthly",
    priority: 0.8,
  },
  {
    key: "legal",
    path: "/legal",
    nav: false,
    group: "legal",
    changeFrequency: "yearly",
    priority: 0.3,
  },
  {
    key: "legalTerms",
    path: "/legal/terms",
    nav: false,
    group: "legal",
    changeFrequency: "yearly",
    priority: 0.3,
  },
  {
    key: "legalPrivacy",
    path: "/legal/privacy",
    nav: false,
    group: "legal",
    changeFrequency: "yearly",
    priority: 0.3,
  },
  {
    key: "legalDpa",
    path: "/legal/dpa",
    nav: false,
    group: "legal",
    changeFrequency: "yearly",
    priority: 0.3,
  },
  {
    key: "legalAiDisclosure",
    path: "/legal/ai-disclosure",
    nav: false,
    group: "legal",
    changeFrequency: "yearly",
    priority: 0.3,
  },
  {
    key: "legalCredits",
    path: "/legal/credits",
    nav: false,
    group: "legal",
    changeFrequency: "yearly",
    priority: 0.3,
  },
] as const;

export const KA_PREFIX = "/ka";

export function findMarketingRoute(
  key: MarketingRouteKey,
): MarketingRoute | undefined {
  return MARKETING_ROUTES.find((route) => route.key === key);
}

/**
 * The path this route is served at in `locale`.
 *
 * The locale toggle MUST compute its counterpart through here rather than
 * `pathname.replace(...)`, which silently mangles nested paths like
 * `/legal/terms` and produces a link to nowhere.
 */
export function localePath(route: MarketingRoute, locale: Locale): string {
  if (locale === DEFAULT_LOCALE) return route.path;
  return route.path === "/" ? KA_PREFIX : `${KA_PREFIX}${route.path}`;
}

/**
 * Filesystem location of a route's page, relative to `app/(marketing)/` —
 * the mapping `routes.test.ts` checks in both directions.
 */
export function pageFileFor(route: MarketingRoute, locale: Locale): string {
  const path = localePath(route, locale);
  const segments = path.split("/").filter(Boolean);
  return [...segments, "page.tsx"].join("/");
}

export function navRoutes(): readonly MarketingRoute[] {
  return MARKETING_ROUTES.filter((route) => route.nav);
}

/** Footer columns — the site list and the legal list, in manifest order. */
export function routesInGroup(group: MarketingRouteGroup): readonly MarketingRoute[] {
  return MARKETING_ROUTES.filter((route) => route.group === group);
}
