import Link from "next/link";

import type { Dictionary, Locale } from "@/lib/marketing/i18n";
import {
  localePath,
  type MarketingRoute,
} from "@/lib/marketing/routes";
import { cn } from "@/lib/utils";

/**
 * Marketing nav rendered straight from the routes manifest, so the header and
 * footer cannot list a page that does not exist — and a new page appears in
 * both the moment it is added to the manifest.
 *
 * A server component: no state, no session, identical HTML for every visitor
 * (the precondition for edge-caching the marketing paths).
 */
export function NavLinks({
  routes,
  locale,
  dict,
  className,
  linkClassName,
}: {
  routes: readonly MarketingRoute[];
  locale: Locale;
  dict: Dictionary;
  className?: string;
  linkClassName?: string;
}) {
  if (routes.length === 0) return null;

  return (
    <ul className={cn("flex items-center gap-6", className)}>
      {routes.map((route) => (
        <li key={route.key}>
          <Link
            // English is the canonical tree; `localePath` returns `route.path`
            // verbatim for it, so the typed route survives.
            href={localePath(route, locale) as MarketingRoute["path"]}
            className={cn(
              "rounded-sm text-sm text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:outline-none",
              linkClassName,
            )}
          >
            {dict.routes[route.key]}
          </Link>
        </li>
      ))}
    </ul>
  );
}
