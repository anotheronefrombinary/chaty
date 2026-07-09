/**
 * Dev seed: two tenants ("Acme Shoes", "Beta Books"), each with an owner
 * user, one simple product (single default '{}' variant), one variable
 * product (Size×Color, 4 variants, one inactive), a few business_facts, and
 * a 100-credit starting balance backed by a ledger row.
 *
 * Runs as chaty_admin (BYPASSRLS) — seeding creates tenants, which by
 * definition happens before any tenant GUC exists. Idempotent per tenant:
 * a tenant whose slug already exists is skipped entirely.
 *
 * NOTE on users: better-auth credential rows carry a scrypt password hash we
 * cannot mint here without pulling better-auth internals into the seed. We
 * seed `user` rows plus a `credential` account row whose password field holds
 * an intentionally-INVALID placeholder — login with these accounts is
 * impossible; real credentials are created by the signup flow (apps/web).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import "./env";
import { getAdminDb, closePools } from "./index";
import {
  businessFacts,
  creditLedger,
  products,
  productVariants,
  tenantMembers,
  tenants,
} from "./schema";
import { account, user } from "./auth-schema";

/** Fails better-auth's "salt:hash" scrypt parse — can never authenticate. */
const PLACEHOLDER_PASSWORD =
  "SEED-PLACEHOLDER-NOT-A-CREDENTIAL — sign up through the app to create a real account";

interface TenantSeed {
  name: string;
  slug: string;
  currency: string;
  owner: { name: string; email: string };
  settings: Record<string, unknown>;
  simple: {
    name: string;
    description: string;
    brand: string;
    category: string;
    attributes: Record<string, string>;
    price: string;
  };
  variable: {
    name: string;
    description: string;
    brand: string;
    category: string;
    sizes: [string, string];
    colors: [string, string];
    /** price per (size, color) in seed order; index 3 is the inactive variant */
    prices: [string, string, string, string];
  };
  facts: Array<{ key: string; value: unknown }>;
}

const SEEDS: TenantSeed[] = [
  {
    name: "Acme Shoes",
    slug: "acme-shoes",
    currency: "USD",
    owner: { name: "Acme Owner", email: "owner@acme-shoes.test" },
    settings: {
      default_currency: "USD",
      welcome_message: "Welcome to Acme Shoes! How can we help?",
      tone: "friendly",
      handoff_email: "owner@acme-shoes.test",
    },
    simple: {
      name: "Classic Leather Loafer",
      description: "Hand-stitched full-grain leather loafer for everyday wear.",
      brand: "Acme",
      category: "loafers",
      attributes: { material: "leather", gender: "men" },
      price: "89.00",
    },
    variable: {
      name: "Trail Runner Pro",
      description: "Lightweight trail running shoe with grippy outsole.",
      brand: "Acme",
      category: "running",
      sizes: ["41", "42"],
      colors: ["Red", "Black"],
      prices: ["119.00", "119.00", "129.00", "129.00"],
    },
    facts: [
      {
        key: "working_hours",
        value: { mon_fri: "10:00-19:00", sat: "11:00-17:00", sun: "closed" },
      },
      { key: "address", value: { city: "Tbilisi", street: "12 Rustaveli Ave" } },
      { key: "phone", value: "+995 32 200 0101" },
      { key: "payment_methods", value: ["card", "cash_on_delivery"] },
      {
        key: "delivery_zones",
        value: [
          { zone: "City center", fee: 5, days: "1-2" },
          { zone: "Suburbs", fee: 8, days: "2-3" },
        ],
      },
    ],
  },
  {
    name: "Beta Books",
    slug: "beta-books",
    currency: "GEL",
    owner: { name: "Beta Owner", email: "owner@beta-books.test" },
    settings: {
      default_currency: "GEL",
      welcome_message: "გამარჯობა! Beta Books-ში მოგესალმებით.",
      tone: "professional",
      handoff_email: "owner@beta-books.test",
    },
    simple: {
      name: "Georgian Cooking 101",
      description: "A hardcover introduction to Georgian home cooking.",
      brand: "Beta Press",
      category: "cookbooks",
      attributes: { format: "hardcover", language: "georgian" },
      price: "45.00",
    },
    variable: {
      name: "Canvas Reader Tote",
      description: "Heavy canvas tote for hauling your book stack.",
      brand: "Beta",
      category: "accessories",
      sizes: ["S", "L"],
      colors: ["Natural", "Black"],
      prices: ["25.00", "25.00", "32.00", "32.00"],
    },
    facts: [
      {
        key: "working_hours",
        value: { mon_sat: "09:00-20:00", sun: "10:00-18:00" },
      },
      { key: "address", value: { city: "Batumi", street: "3 Chavchavadze St" } },
      { key: "phone", value: "+995 42 227 0202" },
      { key: "payment_methods", value: ["card"] },
      {
        key: "delivery_zones",
        value: [
          { zone: "Batumi", fee: 4, days: "1" },
          { zone: "Adjara region", fee: 9, days: "2-4" },
        ],
      },
    ],
  },
];

function money(values: string[]): { min: string; max: string } {
  const nums = values.map((v) => Number(v)); // comparison only — never arithmetic on prices
  const min = values[nums.indexOf(Math.min(...nums))];
  const max = values[nums.indexOf(Math.max(...nums))];
  if (min === undefined || max === undefined) {
    throw new Error("money(): empty price list");
  }
  return { min, max };
}

const db = getAdminDb();

for (const seed of SEEDS) {
  const existing = await db
    .select({ id: tenants.id })
    .from(tenants)
    .where(eq(tenants.slug, seed.slug));
  if (existing.length > 0) {
    console.log(`seed: tenant "${seed.slug}" already exists — skipping`);
    continue;
  }

  await db.transaction(async (tx) => {
    const [tenant] = await tx
      .insert(tenants)
      .values({
        name: seed.name,
        slug: seed.slug,
        publicKey: `pk_live_${randomBytes(18).toString("hex")}`,
        creditBalance: 100, // cached; ledger row below is the source of truth
        settings: seed.settings,
      })
      .returning({ id: tenants.id });
    if (!tenant) throw new Error(`seed: tenant insert returned no row (${seed.slug})`);

    // Owner user (placeholder credential — see file header).
    const userId = randomUUID();
    const now = new Date();
    await tx.insert(user).values({
      id: userId,
      name: seed.owner.name,
      email: seed.owner.email,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await tx.insert(account).values({
      id: randomUUID(),
      accountId: userId,
      providerId: "credential",
      userId,
      password: PLACEHOLDER_PASSWORD,
      createdAt: now,
      updatedAt: now,
    });
    await tx.insert(tenantMembers).values({
      tenantId: tenant.id,
      userId,
      role: "owner",
    });

    // 100 starting credits — ledger is the source of truth for the cache above.
    await tx.insert(creditLedger).values({
      tenantId: tenant.id,
      delta: 100,
      reason: "adjustment",
      ref: `seed:${seed.slug}:initial-grant`,
    });

    // Simple product: exactly one default '{}' variant (SPEC §3 invariant).
    const [simple] = await tx
      .insert(products)
      .values({
        tenantId: tenant.id,
        name: seed.simple.name,
        description: seed.simple.description,
        brand: seed.simple.brand,
        category: seed.simple.category,
        productType: "simple",
        attributes: seed.simple.attributes,
        currency: seed.currency,
        priceMin: seed.simple.price,
        priceMax: seed.simple.price,
      })
      .returning({ id: products.id });
    if (!simple) throw new Error(`seed: simple product insert returned no row (${seed.slug})`);
    await tx.insert(productVariants).values({
      productId: simple.id,
      tenantId: tenant.id,
      optionValues: {},
      price: seed.simple.price,
      currency: seed.currency,
      stockStatus: "in_stock",
      stockQty: 25,
    });

    // Variable product: Size×Color, 4 variants, last one inactive.
    const v = seed.variable;
    const combos = [
      { Size: v.sizes[0], Color: v.colors[0] },
      { Size: v.sizes[0], Color: v.colors[1] },
      { Size: v.sizes[1], Color: v.colors[0] },
      { Size: v.sizes[1], Color: v.colors[1] },
    ];
    const activePrices = v.prices.slice(0, 3); // price_min/max derive from ACTIVE variants only
    const { min, max } = money(activePrices);
    const [variable] = await tx
      .insert(products)
      .values({
        tenantId: tenant.id,
        name: v.name,
        description: v.description,
        brand: v.brand,
        category: v.category,
        productType: "variable",
        options: [
          { name: "Size", values: [...v.sizes] },
          { name: "Color", values: [...v.colors] },
        ],
        currency: seed.currency,
        priceMin: min,
        priceMax: max,
      })
      .returning({ id: products.id });
    if (!variable) throw new Error(`seed: variable product insert returned no row (${seed.slug})`);
    await tx.insert(productVariants).values(
      combos.map((optionValues, i) => ({
        productId: variable.id,
        tenantId: tenant.id,
        sku: `${seed.slug.toUpperCase()}-${v.name.replaceAll(" ", "").slice(0, 4).toUpperCase()}-${i + 1}`,
        optionValues,
        price: v.prices[i]!,
        currency: seed.currency,
        stockStatus: i === 3 ? "out_of_stock" : "in_stock",
        stockQty: i === 3 ? 0 : 10,
        active: i !== 3, // the fourth variant is inactive
      })),
    );

    await tx.insert(businessFacts).values(
      seed.facts.map((f) => ({
        tenantId: tenant.id,
        key: f.key,
        value: f.value,
      })),
    );
  });

  console.log(`seed: created tenant "${seed.slug}" with owner ${seed.owner.email}`);
}

await closePools();
