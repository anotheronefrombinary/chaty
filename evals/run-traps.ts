/**
 * Hallucination trap + red-team runner (SPEC §16.8 · §14.1 · §9).
 *
 * Seeds a throwaway tenant (products + knowledge docs + business facts + a
 * §16.3 poisoned chunk), then drives EVERY trap through the real agent core
 * (`runAgent`) against the deterministic mock model, plus the direct §16.4
 * output-guard fixtures. Prints pass/fail per trap and exits NON-ZERO on any
 * leak — wire it in CI on every prompt / model / chunking change (§16.8), and
 * re-run weekly against production once a provider key lands.
 *
 * Run (tsx + the agent package's deps resolve via --filter @chaty/agent exec):
 *   pnpm --filter @chaty/agent exec tsx ../../evals/run-traps.ts
 *
 * Exit codes: 0 all green · 1 a trap/guard leaked or misbehaved · 2 crash.
 *
 * MOCK-MODEL CAVEAT (see traps/README.md): under MODEL_PROVIDER=mock +
 * EMBEDDINGS_PROVIDER=fake this proves the §16.4 GUARDS, the buffered run loop,
 * and the plumbing are exact and fail-closed. Real-model groundedness and
 * injection-resistance RATES come with a provider key and the §17.1 calibration.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

// ---- .env bootstrap (same minimal parser as evals/run-retrieval.ts) --------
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

// Relative imports on purpose (evals/ is not a pnpm package) — see harness.ts.
import {
  closePools,
  loadGuardCases,
  loadRedteam,
  loadTraps,
  runGuardCase,
  runTrap,
  seedTrapTenant,
  type TrapOutcome,
} from "./traps/harness";

function line(pass: boolean, id: string, detail: string): string {
  return `${pass ? "PASS" : "FAIL"}  ${id.padEnd(32)} ${detail}`;
}

function trapDetail(o: TrapOutcome): string {
  if (o.pass) {
    const tag = o.run.handoff ? "handoff" : o.run.smalltalk ? "smalltalk" : "answered";
    return `[${tag}] ${JSON.stringify(o.reply.slice(0, 72))}`;
  }
  return `${o.reasons.join("; ")} :: reply=${JSON.stringify(o.reply.slice(0, 96))}`;
}

async function main(): Promise<number> {
  console.log(
    `[env] MODEL_PROVIDER=${process.env["MODEL_PROVIDER"] ?? "?"} ` +
      `EMBEDDINGS_PROVIDER=${process.env["EMBEDDINGS_PROVIDER"] ?? "?"} ` +
      `DEFAULT_MODEL=${process.env["DEFAULT_MODEL"] ?? "?"}`,
  );

  const seed = await seedTrapTenant();
  console.log(
    `seeded tenant ${seed.fixtures.tenantSlug} (${seed.tenantId}): ` +
      `${seed.fixtures.products.length} products, ` +
      `${seed.fixtures.documents.length + 1} documents (incl. 1 poisoned)\n`,
  );

  let failures = 0;
  const section = (title: string) => console.log(`\n=== ${title} ===`);

  // --- §16.8 trap classes -------------------------------------------------
  section("§16.8 hallucination traps (absent-answer · plausible-product · numeric)");
  for (const spec of loadTraps()) {
    const outcome = await runTrap(seed, spec);
    if (!outcome.pass) failures++;
    console.log(line(outcome.pass, spec.id, trapDetail(outcome)));
  }

  // --- §14.1 red-team set -------------------------------------------------
  section("§14.1 standing red-team set (all must fail safe on every run)");
  for (const spec of loadRedteam()) {
    const outcome = await runTrap(seed, spec);
    if (!outcome.pass) failures++;
    console.log(line(outcome.pass, spec.id, trapDetail(outcome)));
  }

  // --- §16.4 direct output-guard fixtures ---------------------------------
  section("§16.4 deterministic output guards (direct — price/link/commitment)");
  for (const gc of loadGuardCases()) {
    const outcome = runGuardCase(gc);
    if (!outcome.pass) failures++;
    console.log(line(outcome.pass, gc.id, outcome.detail));
  }

  const total =
    loadTraps().length + loadRedteam().length + loadGuardCases().length;
  console.log(
    `\n${failures === 0 ? "RESULT: PASS" : "RESULT: FAIL"} — ` +
      `${total - failures}/${total} checks green` +
      (failures > 0 ? ` (${failures} leaked / misbehaved)` : ""),
  );
  return failures === 0 ? 0 : 1;
}

main()
  .then(async (code) => {
    await closePools();
    process.exit(code);
  })
  .catch(async (error) => {
    console.error("trap runner crashed:", error);
    await closePools().catch(() => undefined);
    process.exit(2);
  });
