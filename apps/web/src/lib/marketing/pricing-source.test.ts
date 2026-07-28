import {
  CREDIT_PACKS,
  INTEGRATION_PLATFORMS,
  PLANS,
  PLAN_BOOLEAN_FEATURES,
  PLAN_CHANNELS,
  PLAN_IDS,
  PLAN_LIMIT_KEYS,
} from "@chaty/core";
import { describe, expect, it } from "vitest";

import { formatPlanPrice } from "@/lib/plan";

import { DORMANT_CHANNELS } from "./home";
import {
  CREDIT_LEDGER,
  PRICING_STATUS,
  RECOMMENDED_PLAN_ID,
  comparisonRows,
  formatPerReplyPrice,
  pricingJsonLd,
  publicCreditPacks,
  publicPlans,
  showsIndicativeBadge,
  type PricingStatus,
} from "./pricing-source";

const PLAN_ROW_LABELS = {
  price: "Monthly price",
  allowance: "Replies included",
  trial: "Free days",
};

/**
 * The public price list must be a projection of the real entitlement config,
 * never a restatement of it: a plan whose price, allowance or channel set
 * changes in `packages/core` has to change the page automatically.
 */
describe("pricing-source", () => {
  it("projects every plan, in ladder order, from PLANS", () => {
    const plans = publicPlans();
    expect(plans.map((plan) => plan.id)).toEqual([...PLAN_IDS]);
    for (const plan of plans) {
      const source = PLANS[plan.id];
      expect(plan.priceCents).toBe(source.priceCents);
      expect(plan.monthlyCreditAllowance).toBe(source.monthlyCreditAllowance);
      expect(plan.trialDays).toBe(source.trialDays);
      expect(plan.channels).toEqual([...source.channels]);
      expect(plan.integrations).toEqual([...source.integrations]);
      expect(plan.label).toBe(source.label);
    }
  });

  it("formats prices with the unit-tested helper (free plans read 'Free')", () => {
    const plans = publicPlans();
    const trial = plans.find((plan) => plan.priceCents === 0);
    expect(trial?.price).toBe("Free");
    for (const plan of plans.filter((p) => p.priceCents > 0)) {
      expect(plan.price).toMatch(/\d/);
    }
  });

  it("marks exactly one recommended plan, and it is a real plan id", () => {
    const plans = publicPlans();
    expect(plans.filter((plan) => plan.recommended)).toHaveLength(1);
    expect(PLAN_IDS).toContain(RECOMMENDED_PLAN_ID);
  });

  it("stays 'placeholder' for as long as plans/config.ts says PLACEHOLDER", async () => {
    // The coupling the plan requires in both directions: while the config is
    // stamped PLACEHOLDER the public surface must say so (and /pricing must
    // suppress its offers JSON-LD). Flipping one without the other fails here.
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const config = readFileSync(
      fileURLToPath(
        new URL(
          "../../../../../packages/core/src/plans/config.ts",
          import.meta.url,
        ),
      ),
      "utf8",
    );
    const stamped = /PLACEHOLDER \(\$\d/.test(config);
    expect(PRICING_STATUS === "placeholder").toBe(stamped);
  });
});

/**
 * The comparison table is GENERATED, never authored: the public page must be
 * incapable of advertising an entitlement the server does not grant. These
 * tests are the guard on that — they compare the rendered rows against the same
 * config `planAllows()` reads.
 */
describe("pricing comparison table", () => {
  const rows = comparisonRows(PLAN_ROW_LABELS);

  it("emits a row for every channel, integration, feature and limit key", () => {
    const keys = rows.map((row) => row.key);
    for (const channel of PLAN_CHANNELS) expect(keys).toContain(`channel:${channel}`);
    for (const platform of INTEGRATION_PLATFORMS) {
      expect(keys).toContain(`integration:${platform}`);
    }
    for (const feature of PLAN_BOOLEAN_FEATURES) expect(keys).toContain(feature);
    for (const key of PLAN_LIMIT_KEYS) expect(keys).toContain(`limit:${key}`);
    // …and nothing else beyond the three plan-fact rows.
    expect(keys).toHaveLength(
      3 +
        PLAN_CHANNELS.length +
        INTEGRATION_PLATFORMS.length +
        PLAN_BOOLEAN_FEATURES.length +
        PLAN_LIMIT_KEYS.length,
    );
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("labels every row (no raw entitlement keys leak to the page)", () => {
    for (const row of rows) {
      expect(row.label, row.key).toBeTruthy();
      expect(row.label, row.key).not.toBe(row.key);
      expect(row.label, row.key).not.toMatch(/^(channel|integration|limit):/);
    }
  });

  it("ticks a cell if and only if the plan grants it", () => {
    for (const row of rows) {
      expect(row.cells).toHaveLength(PLAN_IDS.length);
      PLAN_IDS.forEach((id, index) => {
        const plan = PLANS[id];
        const cell = row.cells[index]!;
        const [kind, key] = row.key.split(":");
        const granted =
          kind === "channel"
            ? (plan.channels as readonly string[]).includes(key!)
            : kind === "integration"
              ? (plan.integrations as readonly string[]).includes(key!)
              : (PLAN_BOOLEAN_FEATURES as readonly string[]).includes(row.key)
                ? (plan.features as readonly string[]).includes(row.key)
                : null;
        if (granted === null) return; // plan-fact and limit rows carry numerals
        expect(cell.kind, `${row.key} × ${id}`).toBe(
          granted ? "included" : "excluded",
        );
      });
    }
  });

  it("renders limits, allowance and price as numerals from the config", () => {
    const priceRow = rows.find((row) => row.key === "plan:price")!;
    PLAN_IDS.forEach((id, index) => {
      const cell = priceRow.cells[index]!;
      expect(cell.kind).toBe("value");
      if (cell.kind === "value") {
        expect(cell.text).toBe(formatPlanPrice(PLANS[id]));
      }
    });

    const allowanceRow = rows.find((row) => row.key === "plan:allowance")!;
    PLAN_IDS.forEach((id, index) => {
      const cell = allowanceRow.cells[index]!;
      expect(cell.kind).toBe("value");
      if (cell.kind === "value") {
        expect(cell.text).toBe(
          PLANS[id].monthlyCreditAllowance.toLocaleString("en-US"),
        );
      }
    });

    for (const key of PLAN_LIMIT_KEYS) {
      const row = rows.find((r) => r.key === `limit:${key}`)!;
      PLAN_IDS.forEach((id, index) => {
        const cell = row.cells[index]!;
        expect(cell.kind).toBe("value");
        if (cell.kind === "value") {
          expect(cell.text).toBe(PLANS[id].limits[key].toLocaleString("en-US"));
        }
      });
    }
  });

  it("marks the dormant Meta channels — and only those — pending review", () => {
    const pending = rows
      .filter((row) => row.pendingMetaReview)
      .map((row) => row.key);
    expect(pending.sort()).toEqual(
      DORMANT_CHANNELS.map((channel) => `channel:${channel}`).sort(),
    );
    // The plans DO grant them: the page has to show a tick AND the caveat.
    const whatsapp = rows.find((row) => row.key === "channel:whatsapp")!;
    const proIndex = PLAN_IDS.indexOf("pro");
    expect(whatsapp.cells[proIndex]!.kind).toBe("included");
  });
});

describe("credit packs", () => {
  it("projects every pack, in config order, with a formatted price", () => {
    const packs = publicCreditPacks();
    expect(packs.map((pack) => pack.id)).toEqual(
      CREDIT_PACKS.map((pack) => pack.id),
    );
    for (const [index, pack] of packs.entries()) {
      const source = CREDIT_PACKS[index]!;
      expect(pack.credits).toBe(source.credits);
      expect(pack.priceCents).toBe(source.priceCents);
      expect(pack.label).toBe(source.label);
      expect(pack.price).toMatch(/\d/);
    }
  });

  it("computes the per-reply price at sub-cent precision", () => {
    expect(
      formatPerReplyPrice({ priceCents: 1000, credits: 500, currency: "usd" }),
    ).toBe("$0.020");
    expect(
      formatPerReplyPrice({ priceCents: 12000, credits: 10000, currency: "usd" }),
    ).toBe("$0.012");
    // A per-reply price rounded to whole cents would erase the whole point of
    // the column — the volume discount between the packs.
    const perReply = publicCreditPacks().map((pack) => pack.perReply);
    expect(new Set(perReply).size).toBe(perReply.length);
  });

  it("never divides by zero", () => {
    expect(
      formatPerReplyPrice({ priceCents: 1000, credits: 0, currency: "usd" }),
    ).toBe("—");
  });
});

describe("the credit ledger", () => {
  it("charges exactly one credit for an AI reply and nothing for a takeover", () => {
    const byKey = Object.fromEntries(
      CREDIT_LEDGER.map((row) => [row.key, row.cost]),
    );
    expect(byKey.aiReply).toEqual({ kind: "credits", value: 1 });
    expect(byKey.takeover).toEqual({ kind: "credits", value: 0 });
    expect(byKey.playground).toEqual({ kind: "free" });
    expect(byKey.contactForm).toEqual({ kind: "free" });
    expect(byKey.failed).toEqual({ kind: "refunded" });
  });

  it("lists every row once", () => {
    const keys = CREDIT_LEDGER.map((row) => row.key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

/**
 * THE COUPLING, IN BOTH DIRECTIONS. The indicative badge and the offers JSON-LD
 * are one decision expressed twice: while prices are placeholders the page says
 * so and emits NO structured price; when they are final it emits the offers and
 * drops the badge. Google caches a rich-result price for weeks — a placeholder
 * that leaks there outlives the page that leaked it.
 */
describe("PRICING_STATUS ↔ offers JSON-LD", () => {
  const statuses: PricingStatus[] = ["placeholder", "final"];

  it("shows the badge exactly when the JSON-LD is suppressed", () => {
    for (const status of statuses) {
      expect(showsIndicativeBadge(status), status).toBe(
        pricingJsonLd(status) === null,
      );
    }
  });

  it("suppresses the offers entirely while prices are placeholders", () => {
    expect(pricingJsonLd("placeholder")).toBeNull();
    expect(showsIndicativeBadge("placeholder")).toBe(true);
  });

  it("emits one offer per plan, priced from PLANS, once prices are final", () => {
    const jsonLd = pricingJsonLd("final", {
      NEXT_PUBLIC_APP_URL: "https://chaty.ge",
    })!;
    expect(jsonLd).not.toBeNull();
    expect(showsIndicativeBadge("final")).toBe(false);
    const offers = jsonLd.offers as { price: string; url: string }[];
    expect(offers).toHaveLength(PLAN_IDS.length);
    PLAN_IDS.forEach((id, index) => {
      expect(offers[index]!.price).toBe((PLANS[id].priceCents / 100).toFixed(2));
      expect(offers[index]!.url).toBe("https://chaty.ge/pricing");
    });
  });

  it("defaults to the live PRICING_STATUS in both helpers", () => {
    expect(showsIndicativeBadge()).toBe(showsIndicativeBadge(PRICING_STATUS));
    expect(pricingJsonLd() === null).toBe(pricingJsonLd(PRICING_STATUS) === null);
  });
});
