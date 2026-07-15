/**
 * Deterministic seed identities + the hand-maintained per-table fixture map.
 *
 * The fixture map is the data source for rls.test.ts: for EVERY base table in
 * schema public that carries tenant_id, it must know how to insert one minimal
 * valid row for a given tenant. rls.test.ts discovers tenant_id tables
 * dynamically from information_schema and FAILS if a discovered table has no
 * fixture (and vice versa: a fixture for a table that no longer exists also
 * fails) — so adding a tenant-owned table without extending this map breaks CI
 * by design.
 */
import { randomUUID } from "node:crypto";

/**
 * Valid RFC-4122-shaped uuid (version 4 nibble, variant 8) built from a hex
 * nibble + counter, so tenant A ids all read aaaaaaaa-… and B ids bbbbbbbb-….
 * Passes zod v4's z.uuid() (withTenant's boundary check).
 */
export function deterministicUuid(nibble: "a" | "b", n: number): string {
  const tail = n.toString(16).padStart(12, "0");
  return `${nibble.repeat(8)}-${nibble.repeat(4)}-4${nibble.repeat(3)}-8${nibble.repeat(3)}-${tail}`;
}

export interface SeededTenant {
  label: "A" | "B";
  tenantId: string;
  slug: string;
  publicKey: string;
  currency: string;
  /** owner of the tenant (tenant_members row seeded in setup.ts) */
  ownerUserId: string;
  /** spare user with NO membership — used by the tenant_members fixture */
  fixtureUserId: string;
  productId: string;
  variantId: string;
  documentId: string;
  chunkId: string;
  endUserId: string;
  conversationId: string;
  messageUserId: string;
  messageAssistantId: string;
  messageToolId: string;
  handoffId: string;
  /** phase-2: seeded parent order (for the order_events fixture) */
  orderId: string;
  /** phase-2: seeded parent tag (for the conversation_tags / end_user_tags fixtures) */
  tagId: string;
  /** telegram group-inbox: seeded parent group (for the conversation-topics fixture) */
  telegramGroupId: string;
  /** v1.3 catalog parity: seeded parents for the new-table fixtures */
  categoryId: string;
  brandId: string;
  productTagId: string;
  promotionId: string;
  /** second product — product_relations needs related_product_id <> product_id */
  relationTargetProductId: string;
}

function makeTenant(label: "A" | "B", nibble: "a" | "b", currency: string): SeededTenant {
  return {
    label,
    tenantId: deterministicUuid(nibble, 0),
    slug: `iso-tenant-${nibble}`,
    publicKey: `pk_test_isolation_${nibble}`,
    currency,
    ownerUserId: `iso-user-${nibble}-owner`,
    fixtureUserId: `iso-user-${nibble}-fixture`,
    productId: deterministicUuid(nibble, 1),
    variantId: deterministicUuid(nibble, 2),
    documentId: deterministicUuid(nibble, 3),
    chunkId: deterministicUuid(nibble, 4),
    endUserId: deterministicUuid(nibble, 5),
    conversationId: deterministicUuid(nibble, 6),
    messageUserId: deterministicUuid(nibble, 7),
    messageAssistantId: deterministicUuid(nibble, 8),
    messageToolId: deterministicUuid(nibble, 9),
    handoffId: deterministicUuid(nibble, 10),
    orderId: deterministicUuid(nibble, 11),
    tagId: deterministicUuid(nibble, 12),
    telegramGroupId: deterministicUuid(nibble, 13),
    categoryId: deterministicUuid(nibble, 14),
    brandId: deterministicUuid(nibble, 15),
    productTagId: deterministicUuid(nibble, 16),
    promotionId: deterministicUuid(nibble, 17),
    relationTargetProductId: deterministicUuid(nibble, 18),
  };
}

export const TENANT_A: SeededTenant = makeTenant("A", "a", "USD");
export const TENANT_B: SeededTenant = makeTenant("B", "b", "GEL");

/** Short unique suffix so repeated fixture rows never trip unique constraints. */
const nonce = (): string => randomUUID().slice(0, 8);

export interface TableFixture {
  /** primary-key column names (captured via RETURNING on insert) */
  pk: string[];
  /**
   * One minimal valid row for the given tenant. All referenced parent rows
   * (product, document, conversation, …) are seeded by setup.ts. Values are
   * primitives only; jsonb columns get pre-stringified JSON.
   */
  row: (t: SeededTenant) => Record<string, unknown>;
}

export const TABLE_FIXTURES: Record<string, TableFixture> = {
  tenant_members: {
    pk: ["tenant_id", "user_id"],
    row: (t) => ({ tenant_id: t.tenantId, user_id: t.fixtureUserId, role: "member" }),
  },
  products: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      name: `Fixture product ${nonce()}`,
      currency: t.currency,
    }),
  },
  product_variants: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      product_id: t.productId,
      price: "10.00",
      currency: t.currency,
    }),
  },
  documents: {
    pk: ["id"],
    row: (t) => ({ tenant_id: t.tenantId, type: "text", title: `Fixture doc ${nonce()}` }),
  },
  chunks: {
    pk: ["id"],
    row: (t) => {
      const content = `fixture chunk ${nonce()}`;
      return {
        tenant_id: t.tenantId,
        document_id: t.documentId,
        content,
        content_hash: `fixture-hash-${nonce()}`,
      };
    },
  },
  end_users: {
    pk: ["id"],
    row: (t) => ({ tenant_id: t.tenantId, anon_id: `fixture-anon-${nonce()}` }),
  },
  conversations: {
    pk: ["id"],
    row: (t) => ({ tenant_id: t.tenantId, end_user_id: t.endUserId }),
  },
  messages: {
    pk: ["id"],
    // §14.3 customer image uploads land in messages.attachments (jsonb, NOT NULL
    // default '[]'). The fixture carries a NON-EMPTY attachments payload in the
    // frozen [{type:'image', url, mime, bytes}] shape so the RLS matrix proves a
    // message row holding attachment PII is tenant-isolated (read/insert/update)
    // exactly like every other column — a stored image ref must never cross
    // tenants any more than the message body does.
    row: (t) => ({
      tenant_id: t.tenantId,
      conversation_id: t.conversationId,
      role: "user",
      content: `fixture message ${nonce()}`,
      attachments: JSON.stringify([
        {
          type: "image",
          url: `https://uploads.isolation.test/${t.slug}/${nonce()}.png`,
          mime: "image/png",
          bytes: 2048,
        },
      ]),
    }),
  },
  credit_ledger: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      delta: 1,
      reason: "adjustment",
      ref: `fixture-${nonce()}`,
    }),
  },
  handoffs: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      conversation_id: t.conversationId,
      reason: `fixture ${nonce()}`,
    }),
  },
  business_facts: {
    pk: ["tenant_id", "key"],
    row: (t) => ({
      tenant_id: t.tenantId,
      key: `custom:fixture-${nonce()}`,
      value: JSON.stringify({ note: "isolation fixture" }),
    }),
  },
  // §14.5 impersonation audit — tenant-owned (RLS-isolated) like every other
  // tenant_id table. platform_admin_user_id has no FK (immutable audit actor),
  // so any text id is valid here.
  admin_impersonations: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      platform_admin_user_id: `iso-admin-${nonce()}`,
      reason: "isolation fixture",
    }),
  },
  // ---- phase 2 (§11.3 orders · §11.4 tags · §14.4 routing) ----
  // §11.3 orders. items is jsonb (pre-stringified); status/source default.
  // conversation_id/end_user_id are nullable (ON DELETE SET NULL) so a minimal
  // row can omit them.
  orders: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      items: JSON.stringify([
        { variant_id: t.variantId, name: "Fixture line", option_values: {}, qty: 1, unit_price: "10.00" },
      ]),
      total: "10.00",
      currency: t.currency,
    }),
  },
  // §11.3 order status/audit trail — references the setup-seeded parent order.
  order_events: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      order_id: t.orderId,
      type: "status_change",
      payload: JSON.stringify({ from: "new", to: "confirmed", by: `iso-${nonce()}` }),
    }),
  },
  // audit M4 — create_order single-use nonce. token_id has a default; expiry
  // is required (no default). consumed_at stays null.
  order_confirm_tokens: {
    pk: ["token_id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      conversation_id: t.conversationId,
      payload_hash: `fixture-hash-${nonce()}`,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    }),
  },
  // §11.4 tags — unique (tenant_id, name); nonce keeps repeated inserts distinct.
  tags: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      name: `fixture-tag-${nonce()}`,
      color: "#8888ff",
      kind: "custom",
    }),
  },
  // §11.4 conversation↔tag join — composite pk; references the seeded
  // conversation + the seeded parent tag.
  conversation_tags: {
    pk: ["tenant_id", "conversation_id", "tag_id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      conversation_id: t.conversationId,
      tag_id: t.tagId,
    }),
  },
  // §11.4 end-user↔tag join — composite pk; references the seeded end_user +
  // the seeded parent tag.
  end_user_tags: {
    pk: ["tenant_id", "end_user_id", "tag_id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      end_user_id: t.endUserId,
      tag_id: t.tagId,
    }),
  },
  // §14.4 notification routes — unique (tenant_id, event, channel); target jsonb.
  notification_routes: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      event: "handoff",
      channel: "email",
      target: JSON.stringify({ email: `alerts-${nonce()}@isolation.test` }),
    }),
  },
  // §11.3 telegram member-link nonce — text pk (no default, supplied here);
  // composite FK (tenant_id, tenant_member_user_id) → the seeded owner member.
  telegram_link_nonces: {
    pk: ["nonce"],
    row: (t) => ({
      nonce: `fixture-nonce-${nonce()}`,
      tenant_id: t.tenantId,
      tenant_member_user_id: t.ownerUserId,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    }),
  },
  // ---- phase 3 (§11.1 channels · §11.2 catalog sync) ----
  // §11.1 channel connection — tenant-owned. credentials is jsonb holding the
  // ENCRYPTED ciphertext blob (a JSON string scalar; the fixture never decrypts,
  // it only proves RLS isolation). Partial unique (tenant_id, platform,
  // external_ref) — nonce keeps repeated inserts distinct.
  channel_connections: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      platform: "telegram",
      credentials: JSON.stringify(`v1:fixture-ciphertext-${nonce()}`),
      external_ref: `fixture_bot_${nonce()}`,
    }),
  },
  // §11.2 catalog connection — tenant-owned. UNIQUE (tenant_id, platform), so
  // the fixture varies platform by tenant to allow both A and B rows without a
  // cross-tenant collision (they differ by tenant_id anyway, but this keeps
  // repeated same-tenant inserts from tripping the unique — the rls harness
  // inserts one row per tenant).
  catalog_connections: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      platform: t.label === "A" ? "woocommerce" : "shopify",
      credentials: JSON.stringify(`v1:fixture-ciphertext-${nonce()}`),
      currency: t.currency,
    }),
  },
  // ---- phase 4 (§11.5 subscription plans) ----
  // §11.5 plan-change audit trail — tenant-owned (RLS-isolated) like every
  // other tenant_id table. from_plan is nullable (first assignment); to_plan +
  // actor are NOT NULL. Self-contained: references only tenant_id.
  plan_events: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      from_plan: "trial",
      to_plan: "starter",
      actor: `iso-admin-${nonce()}`,
      reason: "isolation fixture",
    }),
  },
  // ---- final-audit punch-list (§14.7 owner analytics) ----
  // §14.7 owner-analytics nightly rollup — tenant-owned (RLS-isolated) like every
  // other tenant_id table. Composite pk (tenant_id, day); every aggregate column
  // is NOT NULL DEFAULT 0, so a minimal valid row is just tenant_id + day (A and
  // B differ by tenant_id, so a shared fixed day never collides on the pk). The
  // real writer is the nightly rollup on the BYPASSRLS ops role; this fixture
  // only proves per-tenant RLS on the read path.
  tenant_daily: {
    pk: ["tenant_id", "day"],
    row: (t) => ({
      tenant_id: t.tenantId,
      day: "2026-01-01",
    }),
  },
  // §16.6 FAQ-flywheel draft queue — tenant-owned, RLS-isolated. Unique key is
  // (tenant_id, question); A and B differ by tenant_id so a fixed question never
  // collides. question + question_display are NOT NULL.
  faq_drafts: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      question: "do you ship to the moon",
      question_display: "Do you ship to the moon?",
    }),
  },
  telegram_groups: {
    pk: ["id"],
    row: (t) => ({ tenant_id: t.tenantId, chat_id: `-100${nonce()}` }),
  },
  telegram_conversation_topics: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      conversation_id: t.conversationId,
      group_id: t.telegramGroupId,
      topic_id: 42,
    }),
  },
  telegram_help_requests: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      conversation_id: t.conversationId,
      question: "does this ship to the moon?",
      group_chat_id: `-100${nonce()}`,
      topic_id: 7,
      question_message_id: 100,
    }),
  },
  // ---- hardening (§14.7/observability grounding-trace store) ----
  // §14.7 per-reply grounding trace — tenant-owned, RLS-isolated like every
  // other tenant_id table. message_id references the setup-seeded ASSISTANT
  // message (one trace per reply; the column is UNIQUE). The fixed message_id is
  // safe for the INSERT-under-GUC-A probe: RLS WITH CHECK rejects the B-owned row
  // (42501) before the unique index is ever consulted — the same fixed-parent
  // pattern conversation_tags/end_user_tags rely on. The jsonb payload carries a
  // NON-EMPTY retrieved-chunk + tool-result (the customer's retrieved context and
  // the price a tool returned) so the matrix proves a trace holding groundedness
  // PII is tenant-isolated exactly like the message it explains.
  reply_traces: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      message_id: t.messageAssistantId,
      retrieved_chunks: JSON.stringify([
        { content: `Tenant ${t.label} price context — vault code ${t.label}-1234`, title: null, url: null, score: 0.91 },
      ]),
      tool_results: JSON.stringify([
        { toolName: "get_business_facts", output: { phone: `+995 32 000 000${t.label === "A" ? "1" : "2"}` } },
      ]),
      guard: JSON.stringify({ violated: false, regenerated: false, violations: [] }),
      model: JSON.stringify({ provider: "mock", modelId: "mock-analysis" }),
    }),
  },
  // ---- v1.3 catalog parity (§1 ten new tenant-owned tables) ----
  categories: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      name: `Fixture category ${nonce()}`,
      slug: `fixture-category-${nonce()}`,
    }),
  },
  product_categories: {
    pk: ["product_id", "category_id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      product_id: t.productId,
      category_id: t.categoryId,
      is_primary: false,
    }),
  },
  brands: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      name: `Fixture brand ${nonce()}`,
      slug: `fixture-brand-${nonce()}`,
    }),
  },
  product_images: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      product_id: t.productId,
      url: `https://example.com/${nonce()}.jpg`,
      position: 0,
    }),
  },
  product_tag_defs: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      name: `Fixture tag ${nonce()}`,
      slug: `fixture-tag-${nonce()}`,
    }),
  },
  product_tag_links: {
    pk: ["product_id", "tag_id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      product_id: t.productId,
      tag_id: t.productTagId,
    }),
  },
  product_relations: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      product_id: t.productId,
      related_product_id: t.relationTargetProductId,
      relation: "related",
    }),
  },
  price_tiers: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      variant_id: t.variantId,
      min_qty: 5,
      unit_price: "9.00",
      currency: t.currency,
    }),
  },
  promotions: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      name: `Fixture promotion ${nonce()}`,
      type: "percent_off",
      config: JSON.stringify({ percent: 10 }),
    }),
  },
  catalog_translations: {
    pk: ["id"],
    row: (t) => ({
      tenant_id: t.tenantId,
      entity_type: "product",
      entity_id: t.productId,
      locale: "ka",
      field: "name",
      text: `თარგმანი ${nonce()}`,
      source_hash: "0".repeat(64),
    }),
  },
};
