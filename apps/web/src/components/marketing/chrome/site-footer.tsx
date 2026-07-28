import Link from "next/link";

import { ThemeToggle } from "@/components/theme-toggle";
import type { Dictionary, Locale } from "@/lib/marketing/i18n";
import { routesInGroup } from "@/lib/marketing/routes";

import { LocaleToggle } from "./locale-toggle";
import { NavLinks } from "./nav-links";
import { Wordmark } from "./wordmark";

/**
 * The marketing footer — dark, so the closing band runs straight into it
 * (DESIGN.md §6). Left-set columns on a 12-col grid, no centred stack.
 *
 * The site column is generated from the routes manifest, so it grows with the
 * site instead of drifting from it. Theme + language controls live down here:
 * they are settings, not calls to action, and putting them in the masthead
 * would compete with the one CTA that matters.
 */
export function SiteFooter({
  locale,
  dict,
}: {
  locale: Locale;
  dict: Dictionary;
}) {
  const year = new Date().getFullYear();

  return (
    <footer className="dark border-t border-border bg-background text-foreground">
      <div className="mx-auto w-full max-w-6xl px-6 py-16 sm:px-8">
        <div className="grid gap-12 md:grid-cols-12">
          <div className="md:col-span-4">
            <Wordmark className="text-lg" />
            <p className="mt-4 max-w-[42ch] text-sm text-muted-foreground text-pretty">
              {dict.footer.tagline}
            </p>
          </div>

          <div className="md:col-span-3">
            <h2 className="text-xs font-medium tracking-wide text-muted-foreground">
              {dict.footer.siteHeading}
            </h2>
            <NavLinks
              routes={routesInGroup("site")}
              locale={locale}
              dict={dict}
              className="mt-4 flex-col items-start gap-3"
            />
          </div>

          {/* The legal set gets its own column rather than swelling the site
              list — it is a different kind of link, and it is where a visitor
              looks for it. */}
          <div className="md:col-span-3">
            <h2 className="text-xs font-medium tracking-wide text-muted-foreground">
              {dict.footer.legalHeading}
            </h2>
            <NavLinks
              routes={routesInGroup("legal")}
              locale={locale}
              dict={dict}
              className="mt-4 flex-col items-start gap-3"
            />
          </div>

          <div className="md:col-span-2">
            <h2 className="text-xs font-medium tracking-wide text-muted-foreground">
              {dict.footer.accountHeading}
            </h2>
            <ul className="mt-4 flex flex-col items-start gap-3">
              <li>
                <Link
                  href="/login"
                  className="rounded-sm text-sm text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:outline-none"
                >
                  {dict.footer.logIn}
                </Link>
              </li>
              <li>
                <Link
                  href="/signup"
                  className="rounded-sm text-sm text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:outline-none"
                >
                  {dict.footer.startFree}
                </Link>
              </li>
            </ul>
          </div>
        </div>

        <div className="mt-16 flex flex-col gap-4 border-t border-border pt-6 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-xs text-muted-foreground">
            <span className="tnum">© {year}</span> chaty · {dict.footer.rights}{" "}
            {dict.footer.aiDisclosure}
          </p>
          <div className="flex items-center gap-2">
            <LocaleToggle label={dict.header.localeSwitcher} />
            <ThemeToggle />
          </div>
        </div>
      </div>
    </footer>
  );
}
