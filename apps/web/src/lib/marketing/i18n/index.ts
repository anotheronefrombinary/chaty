import en from "./en";
import ka from "./ka";
import { LOCALES, type Dictionary, type Locale } from "./types";

export {
  LOCALES,
  LOCALE_NAMES,
  LOCALE_TAGS,
  type Dictionary,
  type Locale,
} from "./types";

/**
 * The one constant that turns Georgian on.
 *
 * While it is `false`: `/ka/*` routes are never generated, the locale toggle
 * does not render, `hreflang`/`alternates` are suppressed and the sitemap
 * contains English only. That lets the entire English site ship before a single
 * reviewed Georgian word exists — flipping this constant (plus adding the `/ka`
 * page tree) is the whole launch.
 */
export const KA_ENABLED = false;

export const DEFAULT_LOCALE: Locale = "en";

/** Locales that are actually served. Everything public iterates THIS. */
export const ENABLED_LOCALES: readonly Locale[] = KA_ENABLED
  ? LOCALES
  : [DEFAULT_LOCALE];

const DICTIONARIES: Record<Locale, Dictionary> = { en, ka };

export function isEnabledLocale(value: string): value is Locale {
  return (ENABLED_LOCALES as readonly string[]).includes(value);
}

/** The dictionary for a locale. Synchronous — these are plain modules. */
export function getDictionary(locale: Locale): Dictionary {
  return DICTIONARIES[locale];
}

/** Every dictionary, for the parity test. Not for rendering. */
export const ALL_DICTIONARIES: Record<Locale, Dictionary> = DICTIONARIES;

/** The other locale, for the toggle. */
export function otherLocale(locale: Locale): Locale {
  return locale === "en" ? "ka" : "en";
}
