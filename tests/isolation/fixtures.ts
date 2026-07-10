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
    row: (t) => ({
      tenant_id: t.tenantId,
      conversation_id: t.conversationId,
      role: "user",
      content: `fixture message ${nonce()}`,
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
};
