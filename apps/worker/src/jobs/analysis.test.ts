/**
 * Idle-analysis sweep + analyzer tests (SPEC §11.4).
 *
 * DB-free: the cross-tenant discovery read and the enqueue seam are both
 * injected (mirrors ingest.test.ts), so this pins the fan-out contract and the
 * "ids-only" discovery shape without touching the ops role. The analyzer test
 * runs entirely under MODEL_PROVIDER=mock — the deterministic path, no key.
 */
import { describe, expect, it } from "vitest";
import {
  ANALYSIS_IDLE_MINUTES,
  ANALYSIS_SWEEP_CRON,
  createModelAnalyzer,
  runAnalysisSweep,
  type AnalysisFetch,
  type AnalysisSweepDb,
} from "./analysis.js";

const T1 = "78be47ff-cf03-4851-a797-61b75b178484";
const T2 = "11111111-2222-4333-8444-555555555555";
const C1 = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const C2 = "99999999-8888-4777-8666-555555555544";

function fakeDb(rows: unknown[]): { db: AnalysisSweepDb; queries: string[] } {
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

describe("runAnalysisSweep", () => {
  it("enqueues one {tenantId, conversationId} job per discovered idle conversation", async () => {
    const { db, queries } = fakeDb([
      { tenant_id: T1, conversation_id: C1 },
      { tenant_id: T2, conversation_id: C2 },
    ]);
    const sent: unknown[] = [];
    const result = await runAnalysisSweep(async (payload) => {
      sent.push(payload);
      return "job-id";
    }, db);

    expect(result).toEqual({ conversationsFound: 2, enqueued: 2 });
    expect(sent).toEqual([
      { tenantId: T1, conversationId: C1 },
      { tenantId: T2, conversationId: C2 },
    ]);

    // Discovery SELECTs ids only — no content/PII column crosses the boundary
    // (content is used only inside the aggregate's WHERE, never returned) — and
    // encodes the idle + playground-exclusion + watermark gates.
    expect(queries).toHaveLength(1);
    const q = queries[0]!;
    expect(q).toContain("c.tenant_id::text as tenant_id");
    expect(q).toContain("c.id::text        as conversation_id");
    expect(q).toContain("c.channel <> 'playground'");
    expect(q).toContain(`interval '${ANALYSIS_IDLE_MINUTES} minutes'`);
    expect(q).toContain("analyzed_at");
    // The returned rows never include PII/summary columns.
    const selectList = q.slice(q.indexOf("select"), q.indexOf("from"));
    expect(selectList).not.toMatch(/summary|customer_name|phone|email|address|content/);

    // PERF (audit): discovery filters + orders on the DENORMALIZED
    // conversations.last_message_at cursor (conversations_idle_sweep_idx), an
    // index range scan — NOT a full conversations scan with a per-conversation
    // max(messages.created_at) aggregate. So the query must read last_message_at
    // and must NOT touch the messages table at all.
    expect(q).toContain("c.last_message_at <= now()");
    expect(q).toContain("order by c.last_message_at asc");
    expect(q).not.toMatch(/from\s+messages/i);
    expect(q).not.toMatch(/max\s*\(\s*m\.created_at/i);
  });

  it("enqueues nothing when no conversation is idle-and-changed", async () => {
    const { db } = fakeDb([]);
    let called = 0;
    const result = await runAnalysisSweep(async () => {
      called++;
      return null;
    }, db);
    expect(result).toEqual({ conversationsFound: 0, enqueued: 0 });
    expect(called).toBe(0);
  });

  it("rejects malformed discovery rows loudly (zod at the boundary)", async () => {
    const { db } = fakeDb([{ tenant_id: "not-a-uuid", conversation_id: C1 }]);
    await expect(runAnalysisSweep(async () => null, db)).rejects.toThrow();
  });

  it("pins the SPEC §11.4 sweep cadence: every 5 minutes", () => {
    expect(ANALYSIS_SWEEP_CRON).toBe("*/5 * * * *");
  });
});

describe("createModelAnalyzer", () => {
  const mockEnv = {
    MODEL_PROVIDER: "mock",
    DEFAULT_MODEL: "mock-model",
    MODEL_ALLOWLIST: "mock-model",
    ALLOW_MOCK_MODEL: "1",
  };
  const litellmEnv = {
    MODEL_PROVIDER: "litellm",
    DEFAULT_MODEL: "gpt-4o-mini",
    MODEL_ALLOWLIST: "gpt-4o-mini",
    LITELLM_BASE_URL: "http://litellm.internal:4000",
    LITELLM_MASTER_KEY: "sk-master-internal",
  };
  const transcript: { messages: Array<{ role: "user" | "assistant"; content: string }> } = {
    messages: [
      { role: "user", content: "how much is the leather bag?" },
      { role: "assistant", content: "It is 120 USD." },
    ],
  };

  it("under mock: deterministic heuristic, no fetch, no key", async () => {
    let fetched = 0;
    const fetchImpl: AnalysisFetch = () => {
      fetched++;
      return Promise.reject(new Error("should not be called"));
    };
    const analyzer = createModelAnalyzer({ env: mockEnv, fetchImpl });
    const result = await analyzer.analyze(transcript);
    expect(fetched).toBe(0);
    expect(result.intent).toBe("pricing");
    expect(result.sentiment).toBe("neutral");
    expect(await analyzer.analyze(transcript)).toEqual(result); // deterministic
  });

  it("under litellm: hits the internal /v1/chat/completions with the MASTER key and parses JSON", async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const fetchImpl: AnalysisFetch = (url, init) => {
      calls.push({ url, headers: init.headers, body: init.body });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            choices: [
              {
                message: {
                  content: '{"summary":"Priced the bag","intent":"pricing","sentiment":"positive"}',
                },
              },
            ],
          }),
      });
    };
    const analyzer = createModelAnalyzer({ env: litellmEnv, fetchImpl });
    const result = await analyzer.analyze(transcript);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://litellm.internal:4000/v1/chat/completions");
    expect(calls[0]!.headers["authorization"]).toBe("Bearer sk-master-internal");
    expect(calls[0]!.body).toContain('"model":"gpt-4o-mini"');
    expect(result).toEqual({ summary: "Priced the bag", intent: "pricing", sentiment: "positive" });
  });

  it("under litellm: falls back to the heuristic on an HTTP error (never throws)", async () => {
    const fetchImpl: AnalysisFetch = () =>
      Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) });
    const analyzer = createModelAnalyzer({ env: litellmEnv, fetchImpl });
    const result = await analyzer.analyze(transcript);
    expect(result.intent).toBe("pricing"); // heuristic fallback
  });

  it("under litellm with no master key: credential-gated fallback, no fetch", async () => {
    let fetched = 0;
    const fetchImpl: AnalysisFetch = () => {
      fetched++;
      return Promise.reject(new Error("should not be called"));
    };
    const { LITELLM_MASTER_KEY: _omit, ...noKeyEnv } = litellmEnv;
    const analyzer = createModelAnalyzer({ env: noKeyEnv, fetchImpl });
    const result = await analyzer.analyze(transcript);
    expect(fetched).toBe(0);
    expect(result.intent).toBe("pricing");
  });
});
