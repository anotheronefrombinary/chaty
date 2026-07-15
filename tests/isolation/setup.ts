/**
 * vitest globalSetup for the isolation suite.
 *
 * 1. Applies @chaty/db's drizzle migrations to chaty_test (reuses the
 *    package's own migrate CLI with its --test env override; idempotent).
 * 2. Truncates every base table in schema public (chaty_test only —
 *    helpers.ts refuses any other database).
 * 3. Seeds two tenants A/B directly as chaty_admin: tenant, owner user +
 *    membership (+ a spare membership-less user for the tenant_members
 *    fixture), one product with one variant, a document with an
 *    embedded chunk, an end user, a conversation with a user→assistant→tool
 *    message chain, credit_ledger rows, business_facts, and the phase-2
 *    parents (one order, one tag) the order_events / *_tags fixtures hang off.
 *
 * Seeding runs as chaty_admin (superuser) on purpose: creating tenants
 * precedes any tenant GUC. Everything the tests *assert* runs as chaty_app.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  REPO_ROOT,
  adminPool,
  closeHelperPools,
  quoteIdent,
} from "./helpers.js";
import { TENANT_A, TENANT_B, type SeededTenant } from "./fixtures.js";
import { EMBEDDING_DIMS } from "@chaty/db";

/** Deterministic fake embedding in pgvector text form: '[0.001,0.002,…]'. */
function fakeEmbedding(seed: number): string {
  const values: string[] = [];
  for (let i = 0; i < EMBEDDING_DIMS; i += 1) {
    values.push((((seed * 31 + i) % 997) / 997).toFixed(6));
  }
  return `[${values.join(",")}]`;
}

async function truncateAllPublicTables(): Promise<void> {
  const pool = adminPool();
  const res = await pool.query<{ tablename: string }>(
    `select tablename from pg_tables where schemaname = 'public' order by tablename`,
  );
  if (res.rows.length === 0) {
    throw new Error("isolation setup: chaty_test has no public tables after migrate — something is wrong");
  }
  const list = res.rows.map((r) => `public.${quoteIdent(r.tablename)}`).join(", ");
  await pool.query(`truncate table ${list} restart identity cascade`);
}

async function seedTenant(t: SeededTenant, embeddingSeed: number): Promise<void> {
  const pool = adminPool();
  const client = await pool.connect();
  try {
    await client.query("begin");

    await client.query(
      `insert into tenants (id, name, slug, public_key, credit_balance)
       values ($1, $2, $3, $4, 100)`,
      [t.tenantId, `Isolation Tenant ${t.label}`, t.slug, t.publicKey],
    );

    // Owner + spare fixture user (better-auth `user` table, text ids).
    await client.query(
      `insert into "user" (id, name, email, email_verified)
       values ($1, $2, $3, true), ($4, $5, $6, true)`,
      [
        t.ownerUserId,
        `Owner ${t.label}`,
        `owner-${t.label.toLowerCase()}@isolation.test`,
        t.fixtureUserId,
        `Fixture ${t.label}`,
        `fixture-${t.label.toLowerCase()}@isolation.test`,
      ],
    );
    await client.query(
      `insert into tenant_members (tenant_id, user_id, role) values ($1, $2, 'owner')`,
      [t.tenantId, t.ownerUserId],
    );

    await client.query(
      `insert into products (id, tenant_id, name, description, product_type, currency, price_min, price_max)
       values ($1, $2, $3, $4, 'simple', $5, '10.00', '10.00')`,
      [
        t.productId,
        t.tenantId,
        `Seed Product ${t.label}`,
        `The only product tenant ${t.label} sells.`,
        t.currency,
      ],
    );
    await client.query(
      `insert into product_variants (id, product_id, tenant_id, price, currency, stock_status, stock_qty)
       values ($1, $2, $3, '10.00', $4, 'in_stock', 5)`,
      [t.variantId, t.productId, t.tenantId, t.currency],
    );

    // v1.3 catalog-parity parents for the new-table fixtures.
    await client.query(
      `insert into categories (id, tenant_id, name, slug) values ($1, $2, $3, $4)
       on conflict do nothing`,
      [t.categoryId, t.tenantId, `Fixture Cat ${t.label}`, `fixture-cat-${t.label.toLowerCase()}`],
    );
    await client.query(
      `insert into brands (id, tenant_id, name, slug) values ($1, $2, $3, $4)
       on conflict do nothing`,
      [t.brandId, t.tenantId, `Fixture Brand ${t.label}`, `fixture-brand-${t.label.toLowerCase()}`],
    );
    await client.query(
      `insert into product_tag_defs (id, tenant_id, name, slug) values ($1, $2, $3, $4)
       on conflict do nothing`,
      [t.productTagId, t.tenantId, `Fixture Tag ${t.label}`, `fixture-tag-${t.label.toLowerCase()}`],
    );
    await client.query(
      `insert into promotions (id, tenant_id, name, type, config) values ($1, $2, $3, 'percent_off', '{"percent": 10}')
       on conflict do nothing`,
      [t.promotionId, t.tenantId, `Fixture Promo ${t.label}`],
    );
    await client.query(
      `insert into products (id, tenant_id, name, currency) values ($1, $2, $3, $4)
       on conflict do nothing`,
      [t.relationTargetProductId, t.tenantId, `Fixture relation target ${t.label}`, t.currency],
    );

    await client.query(
      `insert into documents (id, tenant_id, type, title, status)
       values ($1, $2, 'text', $3, 'synced')`,
      [t.documentId, t.tenantId, `Seed doc ${t.label}`],
    );
    await client.query(
      `insert into chunks (id, document_id, tenant_id, content, content_hash, embedding, token_count)
       values ($1, $2, $3, $4, md5($4), $5, 42)`,
      [
        t.chunkId,
        t.documentId,
        t.tenantId,
        `Tenant ${t.label} secret knowledge: the vault code is ${t.label}-1234.`,
        fakeEmbedding(embeddingSeed),
      ],
    );

    await client.query(
      `insert into end_users (id, tenant_id, anon_id, name) values ($1, $2, $3, $4)`,
      [t.endUserId, t.tenantId, `iso-anon-${t.label.toLowerCase()}`, `Visitor ${t.label}`],
    );
    await client.query(
      `insert into conversations (id, tenant_id, end_user_id, channel, status)
       values ($1, $2, $3, 'widget', 'ai')`,
      [t.conversationId, t.tenantId, t.endUserId],
    );

    // user → assistant (with tool_calls) → tool message chain.
    await client.query(
      `insert into messages (id, tenant_id, conversation_id, role, content, tool_calls, input_tokens, output_tokens, cost_usd)
       values
         ($1, $2, $3, 'user',      $4, null, null, null, null),
         ($5, $2, $3, 'assistant', $6, $7,   120,  35,  '0.000210'),
         ($8, $2, $3, 'tool',      $9, null, null, null, null)`,
      [
        t.messageUserId,
        t.tenantId,
        t.conversationId,
        `Hi, do you have anything in stock? (tenant ${t.label})`,
        t.messageAssistantId,
        `Let me check our catalog for you.`,
        JSON.stringify([{ name: "search_products", arguments: { query: "in stock" } }]),
        t.messageToolId,
        JSON.stringify({ results: [{ name: `Seed Product ${t.label}` }] }),
      ],
    );

    await client.query(
      `insert into credit_ledger (tenant_id, delta, reason, ref)
       values ($1, 100, 'adjustment', $2), ($1, -1, 'ai_reply', $3)`,
      [t.tenantId, `iso-seed:${t.slug}:grant`, t.messageAssistantId],
    );

    await client.query(
      `insert into handoffs (id, tenant_id, conversation_id, reason, contact_email)
       values ($1, $2, $3, 'human requested', $4)`,
      [t.handoffId, t.tenantId, t.conversationId, `owner-${t.label.toLowerCase()}@isolation.test`],
    );

    await client.query(
      `insert into business_facts (tenant_id, key, value)
       values ($1, 'working_hours', $2), ($1, 'phone', $3)`,
      [
        t.tenantId,
        JSON.stringify({ mon_fri: "10:00-19:00" }),
        JSON.stringify(`+995 32 000 000${t.label === "A" ? "1" : "2"}`),
      ],
    );

    // phase-2 parents: one order (parent of the order_events fixture) and one
    // tag (parent of the conversation_tags / end_user_tags fixtures). total is
    // recorded, never trusted — a seed value here, resolved server-side in prod.
    await client.query(
      `insert into orders (id, tenant_id, conversation_id, end_user_id, status, items, total, currency, customer_name, source)
       values ($1, $2, $3, $4, 'new', $5, '10.00', $6, $7, 'agent')`,
      [
        t.orderId,
        t.tenantId,
        t.conversationId,
        t.endUserId,
        JSON.stringify([
          { variant_id: t.variantId, name: `Seed Product ${t.label}`, option_values: {}, qty: 1, unit_price: "10.00" },
        ]),
        t.currency,
        `Visitor ${t.label}`,
      ],
    );
    await client.query(
      `insert into tags (id, tenant_id, name, color, kind)
       values ($1, $2, 'VIP', '#ffd700', 'vip')`,
      [t.tagId, t.tenantId],
    );

    // telegram group-inbox: a seeded pool group (parent of the
    // telegram_conversation_topics fixture).
    await client.query(
      `insert into telegram_groups
         (id, tenant_id, chat_id, title, is_forum, bot_is_admin, can_manage_topics, in_pool)
       values ($1, $2, $3, $4, true, true, true, true)`,
      [t.telegramGroupId, t.tenantId, `-100777${t.label}`, `Iso Group ${t.label}`],
    );

    await client.query("commit");
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export default async function setup(): Promise<() => Promise<void>> {
  // Clear the Next dev-server Turbopack cache ONCE before the http suite boots
  // any `next dev` instance (http-helpers.ts). An incremental dev cache left
  // corrupt by a previously interrupted dev server (e.g. a SIGKILL mid-compile,
  // which the http teardown itself can send on a stuck stop) can DEADLOCK
  // Turbopack's on-demand route compile: the route request then hangs until the
  // test's fetch abort, silently failing the http matrix with NO code cause
  // (hours-costing to diagnose). This targets ONLY `.next/dev` — the dev
  // artifacts location per Next 16 — so a production `next start` serving
  // `.next/server` / `.next/static` from the same checkout is never disturbed.
  fs.rmSync(path.join(REPO_ROOT, "apps/web/.next/dev"), {
    recursive: true,
    force: true,
  });

  // Reuse @chaty/db's migrate CLI — `--test` targets DATABASE_URL_TEST.
  execFileSync("pnpm", ["--filter", "@chaty/db", "migrate", "--", "--test"], {
    cwd: REPO_ROOT,
    stdio: "inherit",
    env: process.env,
  });

  await truncateAllPublicTables();
  await seedTenant(TENANT_A, 1);
  await seedTenant(TENANT_B, 2);
  console.log("isolation setup: chaty_test migrated, truncated, and seeded with tenants A/B");

  return async () => {
    await closeHelperPools();
  };
}
