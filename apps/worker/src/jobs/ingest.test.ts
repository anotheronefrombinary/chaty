/**
 * Weekly re-crawl fan-out tests (SPEC §7.1 "URL documents re-crawl weekly").
 * DB-free: the cross-tenant discovery read and the enqueue seam are both
 * injected, so this pins the fan-out contract without touching the ops role.
 */
import { describe, expect, it } from "vitest";
import { INGEST_RECRAWL_CRON, runWeeklyRecrawl, type RecrawlDb } from "./ingest.js";

const T1 = "78be47ff-cf03-4851-a797-61b75b178484";
const T2 = "11111111-2222-4333-8444-555555555555";
const D1 = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const D2 = "99999999-8888-4777-8666-555555555544";

function fakeDb(rows: unknown[]): { db: RecrawlDb; queries: string[] } {
  const queries: string[] = [];
  return {
    queries,
    db: {
      execute: (query: string) => {
        queries.push(query);
        return Promise.resolve({ rows });
      },
    },
  };
}

describe("runWeeklyRecrawl", () => {
  it("enqueues one ordinary {tenantId, documentId} job per synced url document", async () => {
    const { db, queries } = fakeDb([
      { tenant_id: T1, document_id: D1 },
      { tenant_id: T2, document_id: D2 },
    ]);
    const sent: unknown[] = [];
    const result = await runWeeklyRecrawl(async (payload) => {
      sent.push(payload);
      return "job-id";
    }, db);

    expect(result).toEqual({ documentsFound: 2, enqueued: 2 });
    expect(sent).toEqual([
      { tenantId: T1, documentId: D1 },
      { tenantId: T2, documentId: D2 },
    ]);
    // Discovery reads ids only, scoped to synced url documents (§3 exception
    // stays minimal — no content columns cross the tenant boundary).
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("type = 'url'");
    expect(queries[0]).toContain("status = 'synced'");
    expect(queries[0]).not.toMatch(/content|title|source_url/);
  });

  it("enqueues nothing when no url documents are synced", async () => {
    const { db } = fakeDb([]);
    let called = 0;
    const result = await runWeeklyRecrawl(async () => {
      called++;
      return null;
    }, db);
    expect(result).toEqual({ documentsFound: 0, enqueued: 0 });
    expect(called).toBe(0);
  });

  it("rejects malformed discovery rows loudly (zod at the boundary)", async () => {
    const { db } = fakeDb([{ tenant_id: "not-a-uuid", document_id: D1 }]);
    await expect(runWeeklyRecrawl(async () => null, db)).rejects.toThrow();
  });

  it("pins the SPEC §7.1 schedule: Mondays 04:00 UTC", () => {
    expect(INGEST_RECRAWL_CRON).toBe("0 4 * * 1");
  });
});
