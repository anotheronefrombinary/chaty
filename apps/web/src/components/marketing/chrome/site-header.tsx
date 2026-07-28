import Link from "next/link";

import { Button, buttonLinkFocus } from "@/components/ui/button";
import type { Dictionary, Locale } from "@/lib/marketing/i18n";
import { navRoutes } from "@/lib/marketing/routes";

import { LocaleToggle } from "./locale-toggle";
import { NavLinks } from "./nav-links";
import { Wordmark } from "./wordmark";

/**
 * The marketing masthead. Rendered by the `(marketing)` layout inside a forced
 * `dark` band so it reads as one surface with the dark hero underneath it
 * (DESIGN.md §6 — dark is the hero) with zero new CSS: `.dark` is a plain class
 * rule, so the subtree simply re-resolves the tokens.
 *
 * NO accent button here. The homepage spends its single `variant="brand"` on
 * the hero CTA; a second one in a sticky masthead would break the accent budget
 * on every viewport at once.
 *
 * Session-free by construction: it shows Log in / Start free to everyone, so
 * the HTML is identical for every visitor and the path stays cacheable. Signed-in
 * visitors are redirected out of `(auth)` anyway.
 */
export function SiteHeader({
  locale,
  dict,
}: {
  locale: Locale;
  dict: Dictionary;
}) {
  return (
    <header className="border-b border-border">
      <div className="mx-auto flex h-16 w-full max-w-6xl items-center gap-8 px-6 sm:px-8">
        <Link
          href="/"
          className="rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 focus-visible:ring-offset-background focus-visible:outline-none"
        >
          <Wordmark />
        </Link>

        <nav aria-label={dict.header.primaryNav} className="hidden md:block">
          <NavLinks routes={navRoutes()} locale={locale} dict={dict} />
        </nav>

        <div className="ml-auto flex items-center gap-2">
          <LocaleToggle label={dict.header.localeSwitcher} className="mr-1" />
          <Link href="/login" className={`hidden sm:block ${buttonLinkFocus}`}>
            <Button variant="ghost" size="sm">
              {dict.header.logIn}
            </Button>
          </Link>
          <Link href="/signup" className={`inline-block ${buttonLinkFocus}`}>
            <Button variant="outline" size="sm">
              {dict.header.startFree}
            </Button>
          </Link>
        </div>
      </div>
    </header>
  );
}
