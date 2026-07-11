/**
 * DB-backed FAQ-flywheel tests (SPEC §16.6). findKnowledgeGaps clusters the
 * honest misses from real `messages`; draftFaqSuggestions persists them through
 * an INJECTED in-memory store (no faq_drafts schema dependency). Throwaway
 * tenant, cleaned up via the tenants FK cascade.
 *
 * Proves: a draft is generated from a found:false / handoff miss; ANSWERED
 * questions are not gaps; playground turns (§14.2) are excluded; re-running is
 * idempotent (updates the count, never duplicates).
 */
import {
  closePools,
  conversations,
  getAppDb,
  messages,
  tenants,
  withTenant,
} from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleOperators } from "../products/operators";
import { draftFaqSuggestions, findKnowledgeGaps } from "./flywheel";
import type { FaqDraft, FaqDraftStore, KnowledgeGap } from "./flywheel";

const db = getAppDb();
const createdTenantIds: string[] = [];
let tenantId: string;

/** A trivial in-memory FaqDraftStore keyed by (tenant, normalized question). */
function inMemoryStore(): FaqDraftStore & { all: () => FaqDraft[] } {
  const rows = new Map<string, FaqDraft>();
  const key = (t: string, q: string) => `${t}::${q}`;
  const nowIso = () => new Date().toISOString();
  return {
    async upsertDrafts(t, gaps: KnowledgeGap[]) {
      const drafts: FaqDraft[] = [];
      for (const g of gaps) {
        const k = key(t, g.question);
        const existing = rows.get(k);
        if (existing && existing.status !== "pending") continue; // never resurrect
        const draft: FaqDraft = {
          id: existing?.id ?? randomUUID(),
          question: g.question,
          questionDisplay: g.questionDisplay,
          examples: g.examples,
          askCount: g.count,
          lastConversationId: g.lastConversationId,
          lastAskedAt: g.lastAt,
          status: "pending",
          approvedDocumentId: null,
          createdAt: existing?.createdAt ?? nowIso(),
          updatedAt: nowIso(),
        };
        rows.set(k, draft);
        drafts.push(draft);
      }
      return { drafts };
    },
    async listDrafts(t, options = {}) {
      return [...rows.values()].filter(
        (d) => (!options.status || d.status === options.status),
      );
    },
    async getDraft(t, id) {
      return [...rows.values()].find((d) => d.id === id) ?? null;
    },
    async setStatus(t, id, status, approvedDocumentId = null) {
      const d = [...rows.values()].find((x) => x.id === id);
      if (!d) return null;
      d.status = status;
      d.approvedDocumentId = approvedDocumentId;
      return d;
    },
    all: () => [...rows.values()],
  };
}

/** Seed one conversation with a user question and its (missed or answered) reply. */
async function seedTurn(
  channel: string,
  question: string,
  assistantReply: string,
  isPlayground: boolean,
): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const [c] = await tx
      .insert(conversations)
      .values({ tenantId, channel, status: "closed" })
      .returning({ id: conversations.id });
    await tx.insert(messages).values([
      { tenantId, conversationId: c!.id, role: "user", content: question, isPlayground },
      { tenantId, conversationId: c!.id, role: "assistant", content: assistantReply, isPlayground },
    ]);
  });
}

beforeAll(async () => {
  const suffix = randomUUID();
  const [t] = await db
    .insert(tenants)
    .values({
      name: "Flywheel Test",
      slug: `flywheel-${suffix}`,
      publicKey: `pk_test_flywheel_${suffix}`,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  tenantId = t!.id;
  createdTenantIds.push(tenantId);

  // A widget MISS (assistant punted with the handoff lexicon).
  await seedTurn("widget", "Do you offer gift wrapping?", "I'm not sure — let me connect you with the team.", false);
  // The SAME miss asked again → clusters, count 2.
  await seedTurn("widget", "Do you offer gift wrapping?", "I don't have that; I'll connect you with the team.", false);
  // An ANSWERED question → NOT a gap.
  await seedTurn("widget", "Do you deliver nationwide?", "Yes, we deliver nationwide within 3 days.", false);
  // A PLAYGROUND miss (§14.2) → excluded even though it punted.
  await seedTurn("playground", "What is your VAT number?", "I'm not sure, let me connect you with the team.", true);
});

afterAll(async () => {
  if (createdTenantIds.length > 0) {
    const { inArray } = drizzleOperators();
    await db.delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

describe("findKnowledgeGaps (§16.6)", () => {
  it("clusters honest misses, excludes answered + playground turns", async () => {
    const gaps = await findKnowledgeGaps(tenantId, { minCount: 1 });
    const questions = gaps.map((g) => g.question);

    expect(questions).toContain("do you offer gift wrapping?");
    // Answered question is not a gap.
    expect(questions).not.toContain("do you deliver nationwide?");
    // Playground miss is excluded (§14.2).
    expect(questions).not.toContain("what is your vat number?");

    const wrap = gaps.find((g) => g.question === "do you offer gift wrapping?");
    expect(wrap?.count).toBe(2); // asked twice, clustered
    expect(wrap?.questionDisplay.toLowerCase()).toContain("gift wrapping");
    expect(wrap?.lastConversationId).toBeTruthy();
  });
});

describe("draftFaqSuggestions (§16.6)", () => {
  it("generates a pending FAQ draft from a found:false / handoff miss", async () => {
    const store = inMemoryStore();
    const { drafts } = await draftFaqSuggestions(tenantId, { store, minCount: 1 });

    const wrap = drafts.find((d) => d.question === "do you offer gift wrapping?");
    expect(wrap).toBeTruthy();
    expect(wrap?.status).toBe("pending");
    expect(wrap?.askCount).toBe(2);

    // Playground miss never becomes a draft.
    expect(store.all().some((d) => d.question === "what is your vat number?")).toBe(false);
  });

  it("is idempotent: re-running refreshes the count, never duplicates", async () => {
    const store = inMemoryStore();
    await draftFaqSuggestions(tenantId, { store, minCount: 1 });
    const firstCount = store.all().length;
    await draftFaqSuggestions(tenantId, { store, minCount: 1 });
    expect(store.all().length).toBe(firstCount);
  });
});
