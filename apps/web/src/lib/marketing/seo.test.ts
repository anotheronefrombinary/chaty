import { describe, expect, it } from "vitest";

import robots, { DISALLOWED_PATHS } from "@/app/robots";
import sitemap from "@/app/sitemap";

import { DEFAULT_LOCALE, ENABLED_LOCALES, KA_ENABLED } from "./i18n";
import { isLegalPublished } from "./legal";
import { MARKETING_ROUTES, findMarketingRoute, localePath } from "./routes";
import {
  absoluteUrl,
  canonicalUrl,
  languageAlternates,
  marketingMetadata,
  siteBaseUrl,
} from "./seo";

const ENV = { NEXT_PUBLIC_APP_URL: "https://chaty.ge" };
const home = findMarketingRoute("home")!;

describe("siteBaseUrl", () => {
  it("reads NEXT_PUBLIC_APP_URL and strips trailing slashes", () => {
    expect(siteBaseUrl({ NEXT_PUBLIC_APP_URL: "https://chaty.ge//" })).toBe(
      "https://chaty.ge",
    );
  });

  it("falls back to the live origin when unset or blank", () => {
    expect(siteBaseUrl({})).toBe("https://chaty.ge");
    expect(siteBaseUrl({ NEXT_PUBLIC_APP_URL: "   " })).toBe("https://chaty.ge");
  });

  it("builds absolute URLs from root-relative paths", () => {
    expect(absoluteUrl("/sitemap.xml", ENV)).toBe("https://chaty.ge/sitemap.xml");
    expect(absoluteUrl("sitemap.xml", ENV)).toBe("https://chaty.ge/sitemap.xml");
  });
});

describe("canonical + hreflang", () => {
  it("canonicalises the homepage per locale", () => {
    expect(canonicalUrl(home, "en", ENV)).toBe("https://chaty.ge/");
    expect(canonicalUrl(home, "ka", ENV)).toBe("https://chaty.ge/ka");
  });

  it("emits no language alternates while Georgian is unpublished", () => {
    // Advertising an hreflang to a page that 404s is worse than none at all.
    const languages = languageAlternates(home, ENV);
    if (KA_ENABLED) {
      expect(languages).toMatchObject({ "x-default": "https://chaty.ge/" });
    } else {
      expect(languages).toBeUndefined();
    }
  });

  it("keeps openGraph.url and the canonical in lockstep", () => {
    const meta = marketingMetadata({
      route: home,
      locale: "en",
      title: "chaty",
      description: "d",
      env: ENV,
    });
    expect(meta.alternates?.canonical).toBe("https://chaty.ge/");
    expect(meta.openGraph?.url).toBe("https://chaty.ge/");
    // Absolute — the root layout's "%s · chaty" template must not stutter.
    expect(meta.title).toEqual({ absolute: "chaty" });
    expect(meta.alternates?.languages).toBeUndefined();
    expect(meta.robots).toBeUndefined();
  });

  it("marks a page noindex on request (draft legal docs)", () => {
    const meta = marketingMetadata({
      route: home,
      locale: "en",
      title: "t",
      description: "d",
      index: false,
      env: ENV,
    });
    expect(meta.robots).toEqual({ index: false, follow: true });
  });
});

describe("robots.txt", () => {
  const declared = robots().rules;
  const rules = Array.isArray(declared) ? declared : [declared];
  const disallow = ([] as string[]).concat(rules[0]?.disallow ?? []);

  it("disallows the API, the widget runtime and every dashboard surface", () => {
    for (const critical of [
      "/api/",
      "/v1/",
      "/platform",
      "/overview",
      "/products",
      "/orders",
      "/conversations",
      "/knowledge",
      "/integrations",
      "/settings",
      "/billing",
      "/playground",
      "/onboarding",
      "/w",
      "/widget/",
    ]) {
      expect(disallow, critical).toContain(critical);
    }
  });

  it("never disallows a marketing route", () => {
    for (const route of MARKETING_ROUTES) {
      for (const locale of ENABLED_LOCALES) {
        const url = localePath(route, locale);
        for (const blocked of DISALLOWED_PATHS) {
          expect(url === blocked || url.startsWith(blocked), `${url} vs ${blocked}`).toBe(
            false,
          );
        }
      }
    }
  });

  it("points at the sitemap on the same origin", () => {
    expect(robots().sitemap).toBe(absoluteUrl("/sitemap.xml"));
  });
});

describe("sitemap.xml", () => {
  /** The legal set is listed only once counsel has cleared it. */
  const listable = MARKETING_ROUTES.filter(
    (route) => route.group !== "legal" || isLegalPublished(),
  );

  it("lists exactly the listable manifest × the enabled locales", () => {
    const urls = sitemap().map((entry) => entry.url);
    const expected = ENABLED_LOCALES.flatMap((locale) =>
      listable.map((route) => canonicalUrl(route, locale)),
    );
    expect(urls.sort()).toEqual(expected.sort());
  });

  it("omits the draft legal documents (docs/legal/README.md)", () => {
    const urls = sitemap().map((entry) => entry.url);
    for (const route of MARKETING_ROUTES.filter((r) => r.group === "legal")) {
      expect(urls.includes(canonicalUrl(route, DEFAULT_LOCALE)), route.key).toBe(
        isLegalPublished(),
      );
    }
  });

  it("lists no authenticated path", () => {
    for (const entry of sitemap()) {
      const pathname = new URL(entry.url).pathname;
      for (const blocked of DISALLOWED_PATHS) {
        expect(pathname.startsWith(blocked), `${pathname} vs ${blocked}`).toBe(
          false,
        );
      }
    }
  });
});
