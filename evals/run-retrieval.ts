/**
 * Retrieval eval harness v0 — SPEC §7.4.
 *
 * Seeds (idempotently re-seeds) a dedicated dev-db tenant with the corpus
 * from an eval case file, runs searchKnowledge (§7.2: hybrid RRF + distance
 * floor + confidence gate) for every case, and reports:
 *   - hit@8 rate over the answerable cases (expected document in the top 8),
 *   - found:false correctness for the absent-answer traps (§16.6 gate).
 * Exits non-zero when the hit rate falls under the threshold or any trap
 * leaks — wire it after every re-crawl, chunking change, or model change.
 *
 * Run (tsx comes from @chaty/core's devDependencies):
 *   pnpm --filter @chaty/core exec tsx ../../evals/run-retrieval.ts
 * Optional args/env:
 *   argv[2]              — path to a cases file (default evals/retrieval/cases.acme.json)
 *   EVAL_HIT_THRESHOLD   — minimum answerable hit rate (default 0.9)
 *
 * NOTE while EMBEDDINGS_PROVIDER=fake: vectors are hash noise, so the vec
 * arm only matches byte-identical text and the fts arm carries everything
 * else — scores from this harness are a REGRESSION RAIL, not a quality
 * measurement. Re-run and re-balance the case set when real embeddings land
 * (§17.1 calibration).
 */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

// ---- .env bootstrap (same minimal parser as packages/core/vitest.setup.ts) --
for (const line of (() => {
  try {
    return readFileSync(path.resolve(here, "../.env"), "utf8").split("\n");
  } catch {
    return [] as string[];
  }
})()) {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed.startsWith("#")) continue;
  const separator = trimmed.indexOf("=");
  if (separator === -1) continue;
  const key = trimmed.slice(0, separator).trim();
  let value = trimmed.slice(separator + 1).trim();
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    value = value.slice(1, -1);
  }
  if (key !== "" && process.env[key] === undefined) process.env[key] = value;
}

// Workspace imports are relative on purpose: evals/ is not a pnpm package, so
// bare "@chaty/*" specifiers do not resolve from here. The relative paths hit
// the exact files the workspace exports map to, so module identity is shared.
import {
  chunks,
  documents,
  tenants,
  withTenant,
  getAppDb,
  closePools,
} from "../packages/db/src/index";
import {
  searchKnowledge,
  type SearchKnowledgeResult,
} from "../packages/core/src/knowledge/index";
import {
  estimateTokens,
  getEmbeddingClient,
} from "../packages/core/src/embeddings/index";
import { drizzleOperators } from "../packages/core/src/products/operators";

// zod is not hoisted to the repo root; resolve it from @chaty/core's context.
const requireFromCore = createRequire(
  path.resolve(here, "../packages/core/package.json"),
);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { z } = requireFromCore("zod") as typeof import("zod");

// ---- case file contract ----------------------------------------------------
const expectHitSchema = z.object({
  documentTitle: z.string().min(1),
  contentSubstring: z.string().min(1).optional(),
});
const caseSchema = z.object({
  id: z.string().min(1),
  query: z.string().min(1),
  expect: z.union([expectHitSchema, z.object({ found: z.literal(false) })]),
});
const casesFileSchema = z.object({
  tenantSlug: z
    .string()
    .regex(/^[a-z0-9-]+$/, "tenantSlug must be a plain slug"),
  corpus: z
    .array(
      z.object({
        title: z.string().min(1),
        url: z.url(),
        chunks: z.array(z.string().min(1)).min(1),
      }),
    )
    .min(1),
  cases: z.array(caseSchema).min(1),
});
type CasesFile = z.infer<typeof casesFileSchema>;
type EvalCase = CasesFile["cases"][number];

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// ---- seeding ----------------------------------------------------------------
async function ensureTenant(slug: string): Promise<string> {
  const db = getAppDb();
  const existing = await db.query.tenants.findFirst({
    columns: { id: true },
    where: (t, { eq }) => eq(t.slug, slug),
  });
  if (existing) return existing.id;
  const inserted = await db
    .insert(tenants)
    .values({
      name: `Eval tenant (${slug})`,
      slug,
      publicKey: `pk_eval_${slug.replaceAll("-", "_")}`,
      settings: { currency: "GEL" },
    })
    .returning({ id: tenants.id });
  const id = inserted[0]?.id;
  if (!id) throw new Error("tenant insert returned no row");
  return id;
}

/** Wipe + re-seed the eval tenant's corpus — idempotent, deterministic. */
async function seedCorpus(tenantId: string, corpus: CasesFile["corpus"]): Promise<number> {
  const client = getEmbeddingClient();
  let chunkCount = 0;
  // One withTenant per unit of work; the wipe cascades chunks via the FK.
  await withTenant(tenantId, async (tx) => {
    const { eq } = drizzleOperators(tx);
    await tx.delete(documents).where(eq(documents.tenantId, tenantId));
  });
  for (const doc of corpus) {
    const vectors = await client.embedBatch([...doc.chunks]);
    await withTenant(tenantId, async (tx) => {
      const inserted = await tx
        .insert(documents)
        .values({
          tenantId,
          type: "text",
          title: doc.title,
          sourceUrl: doc.url,
          status: "synced",
          lastSyncedAt: new Date(),
        })
        .returning({ id: documents.id });
      const documentId = inserted[0]?.id;
      if (!documentId) throw new Error(`document insert returned no row (${doc.title})`);
      await tx.insert(chunks).values(
        doc.chunks.map((content, i) => ({
          documentId,
          tenantId,
          content,
          contentHash: sha256(content),
          embedding: vectors[i],
          tokenCount: estimateTokens(content),
          metadata: { breadcrumb: doc.title },
        })),
      );
    });
    chunkCount += doc.chunks.length;
  }
  return chunkCount;
}

// ---- evaluation --------------------------------------------------------------
interface CaseOutcome {
  evalCase: EvalCase;
  result: SearchKnowledgeResult;
  pass: boolean;
  detail: string;
}

function judge(evalCase: EvalCase, result: SearchKnowledgeResult): CaseOutcome {
  if ("found" in evalCase.expect && evalCase.expect.found === false) {
    return {
      evalCase,
      result,
      pass: !result.found,
      detail: result.found
        ? `gate LEAKED: found=true, top title=${JSON.stringify(result.chunks[0]?.title ?? null)}`
        : "correctly gated (found: false)",
    };
  }
  const expect = evalCase.expect as { documentTitle: string; contentSubstring?: string };
  if (!result.found) {
    return { evalCase, result, pass: false, detail: "found: false (expected a hit)" };
  }
  const hit = result.chunks.find(
    (c) =>
      c.title === expect.documentTitle &&
      (expect.contentSubstring === undefined ||
        c.content.includes(expect.contentSubstring)),
  );
  const rank = hit ? result.chunks.indexOf(hit) + 1 : null;
  return {
    evalCase,
    result,
    pass: hit !== undefined,
    detail: hit
      ? `hit@${rank} sim=${hit.sim?.toFixed(3) ?? "-"} trank=${hit.trank?.toFixed(3) ?? "-"}`
      : `missed: got [${result.chunks.map((c) => JSON.stringify(c.title)).join(", ")}]`,
  };
}

async function main(): Promise<number> {
  const casesPath = path.resolve(
    here,
    process.argv[2] ?? "retrieval/cases.acme.json",
  );
  const casesFile = casesFileSchema.parse(
    JSON.parse(readFileSync(casesPath, "utf8")),
  );
  const threshold = z.coerce
    .number()
    .min(0)
    .max(1)
    .parse(process.env["EVAL_HIT_THRESHOLD"] ?? 0.9);

  const tenantId = await ensureTenant(casesFile.tenantSlug);
  const chunkCount = await seedCorpus(tenantId, casesFile.corpus);
  console.log(
    `seeded tenant ${casesFile.tenantSlug} (${tenantId}): ` +
      `${casesFile.corpus.length} documents, ${chunkCount} chunks ` +
      `[EMBEDDINGS_PROVIDER=${process.env["EMBEDDINGS_PROVIDER"] ?? "?"}]`,
  );

  const outcomes: CaseOutcome[] = [];
  for (const evalCase of casesFile.cases) {
    const result = await searchKnowledge(tenantId, evalCase.query);
    outcomes.push(judge(evalCase, result));
  }

  const answerable = outcomes.filter(
    (o) => !("found" in o.evalCase.expect && o.evalCase.expect.found === false),
  );
  const traps = outcomes.filter((o) => !answerable.includes(o));
  const hits = answerable.filter((o) => o.pass).length;
  const trapsPassed = traps.filter((o) => o.pass).length;
  const hitRate = answerable.length === 0 ? 1 : hits / answerable.length;

  console.log("");
  for (const o of outcomes) {
    console.log(
      `${o.pass ? "PASS" : "FAIL"}  ${o.evalCase.id.padEnd(36)} ${o.detail}`,
    );
  }
  console.log("");
  console.log(
    `hit@8 rate: ${hits}/${answerable.length} = ${(hitRate * 100).toFixed(1)}% ` +
      `(threshold ${(threshold * 100).toFixed(0)}%)`,
  );
  console.log(`absent-answer traps gated: ${trapsPassed}/${traps.length}`);

  const failed = hitRate < threshold || trapsPassed < traps.length;
  console.log(failed ? "\nRESULT: FAIL" : "\nRESULT: PASS");
  return failed ? 1 : 0;
}

main()
  .then(async (code) => {
    await closePools();
    process.exit(code);
  })
  .catch(async (error) => {
    console.error("retrieval eval crashed:", error);
    await closePools().catch(() => undefined);
    process.exit(2);
  });
