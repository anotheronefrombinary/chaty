"use client";

import * as React from "react";

import { LOCALE_TAGS, type Locale } from "@/lib/marketing/i18n";

/**
 * Keeps `<html lang>` truthful on the Georgian tree.
 *
 * The root layout serves the whole app (dashboard included) and hardcodes
 * `lang="en"`; only the `/ka` subtree differs, and a layout cannot reach the
 * <html> element of its parent. Middleware could, but that would foreclose the
 * per-leaf static rendering the SEO plan wants — so the marketing layout
 * corrects the attribute on the client instead.
 *
 * Renders nothing, and does nothing at all for English (the SSR value is
 * already correct), so screen readers get the right language announcement
 * without any effect on the English HTML.
 */
export function LangSync({ locale }: { locale: Locale }) {
  const tag = LOCALE_TAGS[locale];

  React.useEffect(() => {
    if (document.documentElement.lang !== tag) {
      document.documentElement.lang = tag;
    }
  }, [tag]);

  return null;
}
