/**
 * Producer tests for sendJob — real pg-boss against the dev database's
 * pgboss schema (DATABASE_URL_ADMIN, same role the worker uses). The sent
 * job is deferred by an hour and deleted immediately afterwards via the
 * admin connection, so a running dev worker can never pick it up.
 */
import { closePools, getAdminDb } from "@chaty/db";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { closeQueueProducer, ingestJobPayloadSchema, sendJob } from "./queue";

afterAll(async () => {
  await closeQueueProducer();
  await closePools();
});

describe("sendJob", () => {
  it("rejects malformed payloads at the producer boundary (zod, before any DB touch)", async () => {
    await expect(
      sendJob("ingest", { tenantId: randomUUID() } as never),
    ).rejects.toThrowError(); // ZodError: documentId missing
    await expect(
      sendJob("ingest", {
        tenantId: randomUUID(),
        documentId: randomUUID(),
        extra: "nope",
      } as never),
    ).rejects.toThrowError(); // strictObject: unknown key
  });

  it("inserts a validated job row into the ingest queue and returns its id", async () => {
    const payload = { tenantId: randomUUID(), documentId: randomUUID() };
    expect(ingestJobPayloadSchema.parse(payload)).toEqual(payload);

    // startAfter keeps the job out of any live worker's reach.
    const jobId = await sendJob("ingest", payload, { startAfter: 3600 });
    expect(jobId).toMatch(/^[0-9a-f-]{36}$/);

    const admin = getAdminDb();
    try {
      const result = await admin.execute(
        sql`select name, state, data from pgboss.job where id = ${jobId}::uuid`,
      );
      expect(result.rows).toHaveLength(1);
      const row = result.rows[0] as {
        name: string;
        state: string;
        data: unknown;
      };
      expect(row.name).toBe("ingest");
      expect(row.state).toBe("created");
      expect(row.data).toEqual(payload);
    } finally {
      await admin.execute(
        sql`delete from pgboss.job where id = ${jobId}::uuid`,
      );
    }
  });
});
