import Link from "next/link";

import { Wordmark } from "@/components/marketing/chrome/wordmark";
import { DEFAULT_LOCALE, getDictionary } from "@/lib/marketing/i18n";

const dict = getDictionary(DEFAULT_LOCALE);

/**
 * The app-wide 404. It sits above every route group, so it is served for
 * unknown marketing URLs, unknown dashboard URLs and disabled locales alike —
 * which is why it no longer assumes the visitor is signed in and dumps them at
 * `/overview`. Home first, dashboard second.
 *
 * Hook-free and client-component-free on purpose: error surfaces must survive
 * prerendering, so no `usePathname`, no theme reads, no session.
 */
export default function NotFound() {
  return (
    <div className="flex min-h-dvh flex-col">
      <div className="mx-auto flex h-16 w-full max-w-6xl items-center px-6 sm:px-8">
        <Link
          href="/"
          className="rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 focus-visible:ring-offset-background focus-visible:outline-none"
        >
          <Wordmark />
        </Link>
      </div>

      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col justify-center px-6 py-24 sm:px-8">
        <p className="tnum text-sm font-medium text-muted-foreground">
          {dict.notFound.code}
        </p>
        <h1 className="mt-4 max-w-[16ch] text-3xl font-semibold tracking-tight text-balance sm:text-4xl">
          {dict.notFound.title}
        </h1>
        <p className="mt-4 max-w-[60ch] text-muted-foreground text-pretty">
          {dict.notFound.body}
        </p>
        <div className="mt-8 flex flex-wrap items-center gap-6">
          <Link
            href="/"
            className="rounded-sm text-sm font-medium text-brand underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:outline-none"
          >
            {dict.notFound.ctaHome}
          </Link>
          <Link
            href="/overview"
            className="rounded-sm text-sm text-muted-foreground underline-offset-4 transition-colors duration-150 hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:outline-none"
          >
            {dict.notFound.ctaDashboard}
          </Link>
        </div>
      </main>
    </div>
  );
}
