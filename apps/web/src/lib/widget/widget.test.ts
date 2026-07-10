/**
 * Widget config + settings tests (SPEC §6, §8, §14.1, §14.3, §15.2, §15.3).
 *
 * Pure units (config projection, the §5.4 strict whitelist, embed snippet) run
 * without a DB. The endpoint + the withTenant merge exercise the live `chaty`
 * database like chat.test.ts: each test provisions its own throwaway tenant and
 * deletes it afterwards (FK cascade cleans children); seed data is never touched.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePools, getAppDb, tenants, withTenant } from "@chaty/db";
import { drizzleOperators } from "@chaty/core";
import {
  buildEmbedInfo,
  embedScriptUrl,
  embedSnippet,
  widgetAppBaseUrl,
  widgetIframeUrl,
} from "./embed";
import {
  readStoredDomains,
  resolveWidgetConfig,
  WIDGET_DEFAULTS,
  type PublicWidgetConfig,
} from "./config";
import { buildSettingsPatch, widgetSettingsSchema, writeWidgetSettings } from "./settings";
import { handleWidgetConfig, widgetConfigCorsPreflight } from "./endpoint";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const createdTenantIds: string[] = [];

async function createTenant(opts: {
  creditBalance?: number;
  litellmKey?: string | null;
  settings?: Record<string, unknown>;
}): Promise<{ id: string; publicKey: string; name: string }> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const publicKey = `pk_test_widget_${suffix}`;
  const [row] = await getAppDb()
    .insert(tenants)
    .values({
      name: `Widget Test ${suffix}`,
      slug: `widget-test-${suffix}`,
      publicKey,
      creditBalance: opts.creditBalance ?? 0,
      litellmKey: opts.litellmKey ?? null,
      settings: opts.settings ?? {},
    })
    .returning({ id: tenants.id, name: tenants.name });
  if (!row) throw new Error("createTenant: no row");
  createdTenantIds.push(row.id);
  return { id: row.id, publicKey, name: row.name };
}

function configReq(key: string | null): Request {
  const url =
    key === null
      ? "http://localhost/v1/widget/config"
      : `http://localhost/v1/widget/config?key=${encodeURIComponent(key)}`;
  return new Request(url);
}

async function settingsOf(tenantId: string): Promise<Record<string, unknown>> {
  const row = await getAppDb().query.tenants.findFirst({
    where: (t, { eq }) => eq(t.id, tenantId),
  });
  return (row?.settings ?? {}) as Record<string, unknown>;
}

beforeAll(() => {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL unset — load /var/chaty/.env");
});

afterAll(async () => {
  const { eq } = drizzleOperators();
  for (const id of createdTenantIds) {
    await getAppDb().delete(tenants).where(eq(tenants.id, id)).catch(() => {});
  }
  await closePools();
});

// ---------------------------------------------------------------------------
// resolveWidgetConfig (pure projection)
// ---------------------------------------------------------------------------

describe("resolveWidgetConfig", () => {
  it("returns the platform defaults for an empty settings blob", () => {
    const c = resolveWidgetConfig("Acme", {});
    expect(c).toEqual<PublicWidgetConfig>({
      name: "Acme",
      brandColor: WIDGET_DEFAULTS.brandColor,
      welcomeMessage: WIDGET_DEFAULTS.welcomeMessage,
      aiDisclosure: true,
      disclosureText: WIDGET_DEFAULTS.disclosureText,
      suggestedQuestions: [],
      launcherPosition: "bottom-right",
    });
    expect("locale" in c).toBe(false);
  });

  it("surfaces overrides and clamps questions to 3 (trimmed, ≤80, empties dropped)", () => {
    const c = resolveWidgetConfig("Acme", {
      brand_color: "#ABCDEF",
      welcome_message: "  Welcome!  ",
      ai_disclosure: false,
      disclosure_text: "AI powered.",
      suggested_questions: ["  q1  ", "", "q3", "q4", "y".repeat(100)],
      launcher_position: "bottom-left",
      locale: "ka",
    });
    expect(c.brandColor).toBe("#abcdef"); // normalized lowercase
    expect(c.welcomeMessage).toBe("Welcome!");
    expect(c.aiDisclosure).toBe(false);
    expect(c.disclosureText).toBe("AI powered.");
    expect(c.suggestedQuestions).toEqual(["q1", "q3", "q4"]);
    expect(c.launcherPosition).toBe("bottom-left");
    expect(c.locale).toBe("ka");
  });

  it("falls back to defaults for malformed values (never throws)", () => {
    const c = resolveWidgetConfig("Acme", {
      brand_color: "notacolor",
      ai_disclosure: "yes",
      launcher_position: "weird",
      suggested_questions: "nope",
      locale: "",
    });
    expect(c.brandColor).toBe(WIDGET_DEFAULTS.brandColor);
    expect(c.aiDisclosure).toBe(true);
    expect(c.launcherPosition).toBe("bottom-right");
    expect(c.suggestedQuestions).toEqual([]);
    expect("locale" in c).toBe(false);
  });
});

describe("readStoredDomains", () => {
  it("returns only the string entries; [] when absent", () => {
    expect(readStoredDomains({ allowed_domains: ["a.com", "", 5, "b.com"] })).toEqual([
      "a.com",
      "b.com",
    ]);
    expect(readStoredDomains({})).toEqual([]);
    expect(readStoredDomains(null)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// widgetSettingsSchema — the §5.4 strict whitelist + field validation
// ---------------------------------------------------------------------------

describe("widgetSettingsSchema (mass-assignment guard)", () => {
  it("rejects any privileged / unknown key", () => {
    for (const key of [
      "credit_balance",
      "litellm_key",
      "public_key",
      "model",
      "agent_paused",
      "name",
      "slug",
      "id",
      "tone",
    ]) {
      const r = widgetSettingsSchema.safeParse({ [key]: "x" });
      expect(r.success, `expected ${key} to be rejected`).toBe(false);
    }
  });

  it("accepts a smuggled key alongside a valid one → still rejected wholesale", () => {
    const r = widgetSettingsSchema.safeParse({ brand_color: "#fff", credit_balance: 999 });
    expect(r.success).toBe(false);
  });
});

describe("widgetSettingsSchema (hex color)", () => {
  it("accepts #rgb / #rrggbb and normalizes to lowercase", () => {
    const r = widgetSettingsSchema.safeParse({ brand_color: "#4F46E5" });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.brand_color).toBe("#4f46e5");
    expect(widgetSettingsSchema.safeParse({ brand_color: "#fff" }).success).toBe(true);
  });

  it("rejects non-hex, missing #, and wrong-length colors", () => {
    for (const bad of ["blue", "4f46e5", "#12345", "#1234567", "#gggggg", ""]) {
      expect(widgetSettingsSchema.safeParse({ brand_color: bad }).success, bad).toBe(false);
    }
  });
});

describe("widgetSettingsSchema (allowed_domains)", () => {
  it("accepts host-like tokens; rejects spaces, slashes, and >20 entries", () => {
    expect(
      widgetSettingsSchema.safeParse({
        allowed_domains: ["shop.example.com", "*.foo.com", "localhost:3000"],
      }).success,
    ).toBe(true);
    expect(widgetSettingsSchema.safeParse({ allowed_domains: ["has space.com"] }).success).toBe(
      false,
    );
    expect(
      widgetSettingsSchema.safeParse({ allowed_domains: ["https://shop.com/path"] }).success,
    ).toBe(false);
    expect(
      widgetSettingsSchema.safeParse({ allowed_domains: new Array(21).fill("a.com") }).success,
    ).toBe(false);
  });
});

describe("widgetSettingsSchema (lengths + enum)", () => {
  it("enforces question count/length, message/disclosure length, and launcher enum", () => {
    expect(widgetSettingsSchema.safeParse({ suggested_questions: ["a", "b", "c", "d"] }).success).toBe(
      false,
    );
    expect(widgetSettingsSchema.safeParse({ suggested_questions: ["y".repeat(81)] }).success).toBe(
      false,
    );
    expect(widgetSettingsSchema.safeParse({ suggested_questions: ["y".repeat(80)] }).success).toBe(
      true,
    );
    expect(widgetSettingsSchema.safeParse({ welcome_message: "y".repeat(1001) }).success).toBe(false);
    expect(widgetSettingsSchema.safeParse({ disclosure_text: "y".repeat(201) }).success).toBe(false);
    expect(widgetSettingsSchema.safeParse({ launcher_position: "bottom-left" }).success).toBe(true);
    expect(widgetSettingsSchema.safeParse({ launcher_position: "top-left" }).success).toBe(false);
  });
});

describe("buildSettingsPatch", () => {
  it("maps only the provided fields into snake_case settings keys", () => {
    const r = widgetSettingsSchema.safeParse({ brand_color: "#000", ai_disclosure: false });
    expect(r.success).toBe(true);
    if (r.success) {
      const patch = buildSettingsPatch(r.data);
      expect(patch).toEqual({ brand_color: "#000", ai_disclosure: false });
      expect("welcome_message" in patch).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Embed snippet — the install source of truth
// ---------------------------------------------------------------------------

describe("embed snippet", () => {
  const env = { NEXT_PUBLIC_APP_URL: "https://app.chaty.ge/" };

  it("derives the two same-origin URLs and the <script> tag", () => {
    expect(widgetAppBaseUrl(env)).toBe("https://app.chaty.ge"); // trailing slash stripped
    expect(embedScriptUrl(env)).toBe("https://app.chaty.ge/widget/embed.js");
    expect(widgetIframeUrl("pk_live_abc", env)).toBe("https://app.chaty.ge/w?key=pk_live_abc");
    expect(embedSnippet("pk_live_abc", env)).toBe(
      '<script src="https://app.chaty.ge/widget/embed.js" data-key="pk_live_abc" async></script>',
    );
  });

  it("buildEmbedInfo bundles publicKey + urls + snippet", () => {
    expect(buildEmbedInfo("pk_live_abc", env)).toEqual({
      publicKey: "pk_live_abc",
      scriptUrl: "https://app.chaty.ge/widget/embed.js",
      iframeUrl: "https://app.chaty.ge/w?key=pk_live_abc",
      snippet:
        '<script src="https://app.chaty.ge/widget/embed.js" data-key="pk_live_abc" async></script>',
    });
  });
});

describe("widgetConfigCorsPreflight", () => {
  it("returns 204 with permissive read CORS", () => {
    const res = widgetConfigCorsPreflight();
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Allow-Methods")).toContain("GET");
  });
});

// ---------------------------------------------------------------------------
// GET /v1/widget/config (live DB)
// ---------------------------------------------------------------------------

describe("handleWidgetConfig", () => {
  it("returns defaults for a fresh tenant, with CORS + short cache", async () => {
    const t = await createTenant({ settings: {} });
    const res = await handleWidgetConfig(configReq(t.publicKey));
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Cache-Control")).toContain("max-age=60");
    const body = await res.json();
    expect(body.name).toBe(t.name);
    expect(body.brandColor).toBe(WIDGET_DEFAULTS.brandColor);
    expect(body.aiDisclosure).toBe(true);
    expect(body.suggestedQuestions).toEqual([]);
    expect(body.launcherPosition).toBe("bottom-right");
  });

  it("surfaces tenant overrides", async () => {
    const t = await createTenant({
      settings: {
        brand_color: "#123456",
        welcome_message: "Hey there",
        launcher_position: "bottom-left",
        ai_disclosure: false,
        suggested_questions: ["price?", "delivery?"],
      },
    });
    const body = await (await handleWidgetConfig(configReq(t.publicKey))).json();
    expect(body.brandColor).toBe("#123456");
    expect(body.welcomeMessage).toBe("Hey there");
    expect(body.launcherPosition).toBe("bottom-left");
    expect(body.aiDisclosure).toBe(false);
    expect(body.suggestedQuestions).toEqual(["price?", "delivery?"]);
  });

  it("401s on an unknown key and on a missing key (CORS still present)", async () => {
    const unknown = await handleWidgetConfig(configReq("pk_test_missing_0123456789"));
    expect(unknown.status).toBe(401);
    expect(unknown.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect((await unknown.json()).error).toBe("unknown_key");

    const missing = await handleWidgetConfig(configReq(null));
    expect(missing.status).toBe(401);
  });

  it("never leaks a secret: only the public appearance keys, no credential/settings values", async () => {
    const t = await createTenant({
      creditBalance: 500,
      litellmKey: "sk-secret-DO-NOT-LEAK",
      settings: { tone: "spicy-secret-tone", model: "frontier-model-x", welcome_message: "Hi" },
    });
    const res = await handleWidgetConfig(configReq(t.publicKey));
    const text = await res.text();
    expect(text).not.toContain("sk-secret-DO-NOT-LEAK");
    expect(text).not.toContain("spicy-secret-tone");
    expect(text).not.toContain("frontier-model-x");

    const allowed = new Set([
      "name",
      "brandColor",
      "welcomeMessage",
      "aiDisclosure",
      "disclosureText",
      "suggestedQuestions",
      "launcherPosition",
      "locale",
    ]);
    for (const key of Object.keys(JSON.parse(text))) {
      expect(allowed.has(key), `unexpected key leaked: ${key}`).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// writeWidgetSettings (live DB, withTenant merge)
// ---------------------------------------------------------------------------

describe("writeWidgetSettings", () => {
  it("merges the patch into settings, preserving unrelated keys and other columns", async () => {
    const t = await createTenant({
      creditBalance: 77,
      settings: { tone: "friendly", about: "we sell things", welcome_message: "old welcome" },
    });

    const parsed = widgetSettingsSchema.safeParse({
      brand_color: "#000000",
      launcher_position: "bottom-left",
      suggested_questions: ["a", "b"],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    const updated = await writeWidgetSettings(t.id, buildSettingsPatch(parsed.data));

    // other columns untouched
    expect(updated.creditBalance).toBe(77);
    expect(updated.publicKey).toBe(t.publicKey);

    const s = await settingsOf(t.id);
    // unrelated keys preserved
    expect(s.tone).toBe("friendly");
    expect(s.about).toBe("we sell things");
    expect(s.welcome_message).toBe("old welcome");
    // new keys merged
    expect(s.brand_color).toBe("#000000");
    expect(s.launcher_position).toBe("bottom-left");
    expect(s.suggested_questions).toEqual(["a", "b"]);

    // and the projection reflects the merge (welcome preserved from before)
    const config = resolveWidgetConfig(updated.name, s);
    expect(config.brandColor).toBe("#000000");
    expect(config.launcherPosition).toBe("bottom-left");
    expect(config.welcomeMessage).toBe("old welcome");
    expect(config.suggestedQuestions).toEqual(["a", "b"]);
  });
});
