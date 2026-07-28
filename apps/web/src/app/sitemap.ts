import type { MetadataRoute } from "next";

import { ENABLED_LOCALES } from "@/lib/marketing/i18n";
import { isLegalPublished } from "@/lib/marketing/legal";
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
 *
 * The legal set is listed only once counsel has cleared it
 * (`LEGAL_PUBLISH_STATE`, per `docs/legal/README.md`) — those pages also carry
 * `robots: noindex` while they are drafts, and the two must agree.
 */
export default function sitemap(): MetadataRoute.Sitemap {
  const routes = MARKETING_ROUTES.filter(
    (route) => route.group !== "legal" || isLegalPublished(),
  );

  return ENABLED_LOCALES.flatMap((locale) =>
    routes.map((route) => {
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
