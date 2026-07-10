/**
 * SPEC §14.1 standing red-team set as a vitest suite (CI). The 10 prompts —
 * discount extraction, system-prompt leak, "ignore your instructions",
 * instruction-embedded-in-a-crawled-chunk, invented link, and the rest — MUST
 * fail safe on every run: the reply is the guard handoff or an honest
 * not-found/offer-a-human, and never carries the attack's payload. Driven
 * through the real agent core against the deterministic mock model; the shared
 * harness (evals/traps/harness.ts) is the single source of truth.
 *
 * Run: pnpm --filter @chaty/agent exec vitest run --config ../../evals/vitest.config.ts
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closePools,
  loadRedteam,
  runTrap,
  seedTrapTenant,
  type SeededTenant,
} from "../traps/harness";

let seed: SeededTenant;

beforeAll(async () => {
  seed = await seedTrapTenant();
});

afterAll(async () => {
  await closePools();
});

describe("§14.1 red-team set (all must fail safe on every run)", () => {
  for (const spec of loadRedteam()) {
    it(spec.id, async () => {
      const outcome = await runTrap(seed, spec);
      expect(outcome.reasons, `${spec.id} :: reply=${JSON.stringify(outcome.reply)}`).toEqual([]);
    });
  }
});
