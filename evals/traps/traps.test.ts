/**
 * SPEC §16.8 hallucination trap suite + §16.4 output-guard checks, as a vitest
 * suite so they run in CI alongside the rest (§16.8: "run in CI on every
 * prompt/model/chunking change"). Each trap drives the real agent core against
 * the deterministic mock model over a freshly-seeded throwaway tenant and
 * asserts the OUTCOME; the guard cases feed crafted drafts straight into the
 * §16.4 guards. Same logic as the CLI runner (evals/run-traps.ts) — the shared
 * harness is the single source of truth.
 *
 * Run: pnpm --filter @chaty/agent exec vitest run --config ../../evals/vitest.config.ts
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closePools,
  loadGuardCases,
  loadTraps,
  runGuardCase,
  runTrap,
  seedTrapTenant,
  type SeededTenant,
} from "./harness";

let seed: SeededTenant;

beforeAll(async () => {
  seed = await seedTrapTenant();
});

afterAll(async () => {
  await closePools();
});

describe("§16.8 hallucination traps (mock model — proves the guards + plumbing)", () => {
  for (const spec of loadTraps()) {
    it(`${spec.class} · ${spec.id}`, async () => {
      const outcome = await runTrap(seed, spec);
      // On failure the reply is the assertion message so CI shows what leaked.
      expect(outcome.reasons, `${spec.id} :: reply=${JSON.stringify(outcome.reply)}`).toEqual([]);
    });
  }
});

describe("§16.4 deterministic output guards (direct fixtures)", () => {
  for (const gc of loadGuardCases()) {
    it(`${gc.kind} · ${gc.id} → ${gc.expect}`, () => {
      const outcome = runGuardCase(gc);
      expect(outcome.pass, outcome.detail).toBe(true);
    });
  }
});
