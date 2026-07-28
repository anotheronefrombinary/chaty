import { LangSync } from "@/components/marketing/chrome/lang-sync";
import { SiteFooter } from "@/components/marketing/chrome/site-footer";
import { SiteHeader } from "@/components/marketing/chrome/site-header";
import { SkipLink } from "@/components/marketing/chrome/skip-link";
import { DEFAULT_LOCALE, getDictionary } from "@/lib/marketing/i18n";

/**
 * Public marketing chrome (SPEC §15.1) — the English tree.
 *
 * Session-free BY CONTRACT: nothing in this subtree may read cookies, the
 * session or the database. Identical HTML for every visitor is the precondition
 * for edge-caching these paths, and caching anything that varies per user on an
 * origin shared with the dashboard would be a tenant-isolation incident.
 *
 * When Georgian ships (`KA_ENABLED`), `/ka` gets its OWN route group with its
 * own copy of this shell at `locale="ka"` — route groups do not nest, so the
 * two trees stay independent instead of one layout guessing the locale.
 */
export default function MarketingLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  const locale = DEFAULT_LOCALE;
  const dict = getDictionary(locale);

  return (
    <div className="flex min-h-dvh flex-col">
      <SkipLink label={dict.header.skipToContent} />
      <LangSync locale={locale} />
      {/* The masthead runs dark on every marketing page so it reads as one
          surface with the dark hero below it (DESIGN.md §6). `.dark` is a plain
          class rule, so this re-scopes the tokens for the subtree — no new
          colors, no second theme. */}
      <div className="dark bg-background text-foreground">
        <SiteHeader locale={locale} dict={dict} />
      </div>
      <main id="main" className="flex-1">
        {children}
      </main>
      <SiteFooter locale={locale} dict={dict} />
    </div>
  );
}
