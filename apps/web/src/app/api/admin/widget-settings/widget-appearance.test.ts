/**
 * Widget-appearance editor round-trip (SPEC §15.2 "widget appearance"). Live DB
 * with a throwaway tenant. Exercises the exact write path the editor UI uses —
 * the strict widgetSettingsSchema → buildSettingsPatch → writeWidgetSettings —
 * and re-projects it through resolveWidgetConfig (what GET /v1/widget/config and
 * the live preview render), proving brand color / launcher position / disclosure
 * text round-trip and unrelated settings survive.
 */
import { afterAll, describe, expect, it } from "vitest";
import { closePools, getAppDb, tenants } from "@chaty/db";
import { drizzleOperators } from "@chaty/core";
import {
  buildSettingsPatch,
  resolveWidgetConfig,
  widgetSettingsSchema,
  writeWidgetSettings,
} from "../../../../lib/widget";

const createdTenantIds: string[] = [];

async function createTenant(
  settings: Record<string, unknown> = {},
): Promise<typeof tenants.$inferSelect> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const [row] = await getAppDb()
    .insert(tenants)
    .values({
      name: `Appearance ${suffix}`,
      slug: `appearance-test-${suffix}`,
      publicKey: `pk_test_appearance_${suffix}`,
      settings,
    })
    .returning();
  if (!row) throw new Error("createTenant: no row");
  createdTenantIds.push(row.id);
  return row;
}

afterAll(async () => {
  const { eq } = drizzleOperators();
  for (const id of createdTenantIds) {
    await getAppDb().delete(tenants).where(eq(tenants.id, id)).catch(() => {});
  }
  await closePools();
});

describe("widget appearance round-trip", () => {
  it("saves brand color, launcher position and disclosure text and re-projects them", async () => {
    const created = await createTenant({ welcome_message: "Hi there", tone: "warm" });

    const parsed = widgetSettingsSchema.parse({
      brand_color: "#AABBCC",
      launcher_position: "bottom-left",
      disclosure_text: "You're chatting with a bot.",
    });
    const patch = buildSettingsPatch(parsed);
    const updated = await writeWidgetSettings(created.id, patch);

    const config = resolveWidgetConfig(
      updated.name,
      updated.settings as Record<string, unknown>,
    );
    expect(config.brandColor).toBe("#aabbcc"); // normalized lowercase
    expect(config.launcherPosition).toBe("bottom-left");
    expect(config.disclosureText).toBe("You're chatting with a bot.");

    // Unrelated keys written elsewhere (agent settings) survive the merge.
    expect(config.welcomeMessage).toBe("Hi there");
    expect((updated.settings as Record<string, unknown>).tone).toBe("warm");
  });

  it("rejects a non-hex brand color and a bad launcher position (§5.4 strict)", () => {
    expect(widgetSettingsSchema.safeParse({ brand_color: "red" }).success).toBe(false);
    expect(
      widgetSettingsSchema.safeParse({ launcher_position: "top-left" }).success,
    ).toBe(false);
    // smuggled privileged key is rejected loudly
    expect(
      widgetSettingsSchema.safeParse({ credit_balance: 999999 }).success,
    ).toBe(false);
  });
});
