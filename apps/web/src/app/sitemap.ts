import type { MetadataRoute } from "next";

import { ENABLED_LOCALES } from "@/lib/marketing/i18n";
import { MARKETING_ROUTES } from "@/lib/marketing/routes";
import { canonicalUrl, languageAlternates } from "@/lib/marketing/seo";

export const dynamic = "force-dynamic";

/**
 * sitemap.xml — the routes manifest × the locales that are actually served.
 * Nothing behind auth is listed, and while `KA_ENABLED` is false the Georgian
 * tree contributes neither URLs nor alternates (its pages do not exist).
 *
 * No `lastModified`: a per-request `new Date()` would tell crawlers every page
 * changed on every fetch, which is both false and counter-productive.
 */
export default function sitemap(): MetadataRoute.Sitemap {
  return ENABLED_LOCALES.flatMap((locale) =>
    MARKETING_ROUTES.map((route) => {
      const languages = languageAlternates(route);
      return {
        url: canonicalUrl(route, locale),
        changeFrequency: route.changeFrequency,
        priority: route.priority,
        ...(languages ? { alternates: { languages } } : {}),
      };
    }),
  );
}
