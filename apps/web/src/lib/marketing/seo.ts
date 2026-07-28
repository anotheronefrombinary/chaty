import type { Metadata } from "next";

import {
  DEFAULT_LOCALE,
  ENABLED_LOCALES,
  KA_ENABLED,
  LOCALE_TAGS,
  type Locale,
} from "./i18n";
import { localePath, type MarketingRoute } from "./routes";

/**
 * Canonical URLs, hreflang and page metadata for the marketing surface.
 *
 * Everything derives from ONE origin (`NEXT_PUBLIC_APP_URL`, the same env the
 * widget embed snippet reads) so the sitemap, the canonical tag, the OG url and
 * the embed code can never disagree about where chaty lives.
 *
 * While `KA_ENABLED` is false there is exactly one locale, so no
 * `alternates.languages` map is emitted at all — advertising an hreflang to a
 * page that 404s is worse than advertising nothing.
 */

/** Deployment fallback: chaty.ge is the live origin (CLAUDE.md / MEMORY). */
const DEFAULT_SITE_URL = "https://chaty.ge";

export function siteBaseUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  const raw = env.NEXT_PUBLIC_APP_URL?.trim();
  const base = raw && raw !== "" ? raw : DEFAULT_SITE_URL;
  return base.replace(/\/+$/, "");
}

/** Absolute URL for a site-root-relative path. */
export function absoluteUrl(
  path: string,
  env?: Record<string, string | undefined>,
): string {
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${siteBaseUrl(env)}${suffix}`;
}

export function canonicalUrl(
  route: MarketingRoute,
  locale: Locale,
  env?: Record<string, string | undefined>,
): string {
  return absoluteUrl(localePath(route, locale), env);
}

/**
 * `hreflang` map for a route, or `undefined` when only one locale is served.
 * `x-default` points at the English page.
 */
export function languageAlternates(
  route: MarketingRoute,
  env?: Record<string, string | undefined>,
): Record<string, string> | undefined {
  if (!KA_ENABLED) return undefined;
  const languages: Record<string, string> = {};
  for (const locale of ENABLED_LOCALES) {
    languages[LOCALE_TAGS[locale]] = canonicalUrl(route, locale, env);
  }
  languages["x-default"] = canonicalUrl(route, DEFAULT_LOCALE, env);
  return languages;
}

export interface MarketingMetadataInput {
  route: MarketingRoute;
  locale: Locale;
  title: string;
  description: string;
  /** `false` for pages that must not be indexed (e.g. draft legal docs). */
  index?: boolean;
  env?: Record<string, string | undefined>;
}

/**
 * The link-preview card, rendered by `scripts/og/render.mts` and committed at
 * `app/opengraph-image.png`.
 *
 * Next's file convention only fills `og:image` in for routes that do NOT set
 * their own `openGraph` object — and every marketing page sets one, for the
 * canonical url and the locale. So the same file is referenced explicitly here
 * (resolved against `metadataBase` in the root layout). One card for the whole
 * site is deliberate: per-page OG images were cut from the plan.
 */
const OG_IMAGE = {
  url: "/opengraph-image.png",
  width: 1200,
  height: 630,
  alt: "chaty — customer-support AI that answers from your store",
} as const;

/** The `metadata` export for a marketing page. */
export function marketingMetadata({
  route,
  locale,
  title,
  description,
  index = true,
  env,
}: MarketingMetadataInput): Metadata {
  const canonical = canonicalUrl(route, locale, env);
  const languages = languageAlternates(route, env);

  return {
    // Absolute: marketing dictionaries carry the whole title (the root layout's
    // "%s · chaty" template would otherwise stutter "chaty — … · chaty").
    title: { absolute: title },
    description,
    alternates: languages ? { canonical, languages } : { canonical },
    robots: index ? undefined : { index: false, follow: true },
    openGraph: {
      type: "website",
      siteName: "chaty",
      title,
      description,
      url: canonical,
      locale: LOCALE_TAGS[locale],
      images: [OG_IMAGE],
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images: [OG_IMAGE],
    },
  };
}
