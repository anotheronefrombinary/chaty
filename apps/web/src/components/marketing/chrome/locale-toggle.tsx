"use client";

import { usePathname } from "next/navigation";

import {
  DEFAULT_LOCALE,
  KA_ENABLED,
  LOCALE_NAMES,
  LOCALE_TAGS,
  otherLocale,
  type Locale,
} from "@/lib/marketing/i18n";
import {
  KA_PREFIX,
  MARKETING_ROUTES,
  localePath,
  type MarketingRoute,
} from "@/lib/marketing/routes";
import { cn } from "@/lib/utils";

/** One year — a language choice is not a session. */
const LOCALE_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;
export const LOCALE_COOKIE = "chaty_locale";

/** Which locale a marketing pathname belongs to. The URL is authoritative. */
export function localeFromPathname(pathname: string): Locale {
  return pathname === KA_PREFIX || pathname.startsWith(`${KA_PREFIX}/`)
    ? "ka"
    : "en";
}

/**
 * The manifest entry a pathname corresponds to, in either locale. Returns the
 * home route for anything unrecognised so the toggle always has a real target.
 */
export function routeFromPathname(pathname: string): MarketingRoute {
  const normalized =
    pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const match = MARKETING_ROUTES.find(
    (route) =>
      localePath(route, "en") === normalized ||
      localePath(route, "ka") === normalized,
  );
  return match ?? MARKETING_ROUTES[0]!;
}

/**
 * Language switcher.
 *
 * Two deliberate choices:
 *
 * 1. The target is computed from the routes manifest (`localePath`), never from
 *    `pathname.replace("/ka", "")` — string surgery breaks the moment a path
 *    nests (`/legal/terms`) and links the visitor to a 404.
 * 2. The cookie records a PREFERENCE only. The URL stays authoritative and
 *    nothing server-side reads it for routing, so every marketing response is
 *    identical for every visitor and remains cacheable (no `Vary: Cookie`).
 *
 * A plain <a>, not <Link>: crossing locales changes `<html lang>` and the font
 * subset, so a document navigation is the honest transition.
 */
export function LocaleToggle({
  /** aria-label for the control ("Language"). */
  label,
  className,
}: {
  label: string;
  className?: string;
}) {
  const pathname = usePathname();

  // Georgian is not published yet: no toggle, no half-translated dead end.
  if (!KA_ENABLED) return null;

  const current = pathname ? localeFromPathname(pathname) : DEFAULT_LOCALE;
  const target = otherLocale(current);
  const route = routeFromPathname(pathname ?? "/");

  return (
    <a
      href={localePath(route, target)}
      hrefLang={LOCALE_TAGS[target]}
      lang={LOCALE_TAGS[target]}
      aria-label={label}
      onClick={() => {
        document.cookie = `${LOCALE_COOKIE}=${target}; path=/; max-age=${LOCALE_COOKIE_MAX_AGE}; samesite=lax`;
      }}
      className={cn(
        "rounded-md border border-border px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:outline-none",
        className,
      )}
    >
      {LOCALE_NAMES[target]}
    </a>
  );
}
