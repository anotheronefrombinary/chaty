import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { embedSnippet } from "@/lib/widget/embed";

import {
  CREDITS_PER_HUMAN_REPLY,
  CREDITS_PER_REPLY,
  DORMANT_CHANNELS,
  EMBED_DEMO_KEY,
  HOME_FACTS,
  LEDGER_ROWS,
  LIVE_CHANNELS,
  PENDING_LEDGER_ROWS,
  ROMANIZATION_PROOFS,
  STORE_SYNC_PLATFORMS,
  WHY_BEAT_QUESTION,
  WHY_BEAT_TURN,
  marketingEmbedSnippet,
} from "./home";

/**
 * The homepage bands claim things about the product, so the claims are tested
 * against the product — the real plan config, the real dormancy rule, the real
 * embed snippet and the real romanization migration. A renamed platform, a
 * lifted Meta gate or an edited SQL mapping fails here instead of turning the
 * front door into a false advertisement.
 */

const REPO = (file: string) =>
  fileURLToPath(new URL(`../../../../../${file}`, import.meta.url));

const PLANS_CONFIG = REPO("packages/core/src/plans/config.ts");
const CHANNELS_LIB = REPO("apps/web/src/app/api/admin/channels/_lib.ts");
const MIGRATION_0019 = REPO("packages/db/drizzle/0019_search_latin_romanize.sql");

/** Values of a `export const X = [...] as const` string-literal list. */
function constList(source: string, name: string): string[] {
  const match = new RegExp(
    `export const ${name} = \\[([\\s\\S]*?)\\] as const`,
  ).exec(source);
  if (!match) throw new Error(`${name} not found`);
  return [...match[1]!.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!);
}

describe("band 1 — the fact rail", () => {
  const config = readFileSync(PLANS_CONFIG, "utf8");
  const channelsLib = readFileSync(CHANNELS_LIB, "utf8");

  it("counts the store integrations the plan config actually declares", () => {
    expect([...STORE_SYNC_PLATFORMS]).toEqual(
      constList(config, "INTEGRATION_PLATFORMS"),
    );
  });

  it("splits the channel platforms into live and dormant exactly as isDormantChannel does", () => {
    // The real rule, read from the source: every non-telegram platform is
    // dormant behind Meta App Review.
    expect(channelsLib).toContain('return platform !== "telegram"');

    const platforms = constList(channelsLib, "CHANNEL_PLATFORMS");
    expect([...DORMANT_CHANNELS]).toEqual(
      platforms.filter((platform) => platform !== "telegram"),
    );
    // The widget is always-on and is not a channel_connections row, so the two
    // channels a customer can reach today are the widget and Telegram.
    expect([...LIVE_CHANNELS]).toEqual(["widget", "telegram"]);
  });

  it("derives every numeral from a real source and never invents a metric", () => {
    const values = Object.fromEntries(
      HOME_FACTS.map((fact) => [fact.key, fact.value]),
    );
    expect(values.creditPerReply).toBe(String(CREDITS_PER_REPLY));
    expect(values.humanReply).toBe(String(CREDITS_PER_HUMAN_REPLY));
    expect(values.storeSyncs).toBe(String(STORE_SYNC_PLATFORMS.length));
    expect(values.liveChannels).toBe(String(LIVE_CHANNELS.length));
    // One credit per AI reply, nothing for a human one (reservation.ts).
    expect(CREDITS_PER_REPLY).toBe(1);
    expect(CREDITS_PER_HUMAN_REPLY).toBe(0);
    expect(HOME_FACTS).toHaveLength(4);
  });
});

describe("band 3 — the capability ledger", () => {
  it("keeps every dormant channel in the demoted group and out of the shipped rows", () => {
    expect(PENDING_LEDGER_ROWS.map((row) => row.platform)).toEqual([
      ...DORMANT_CHANNELS,
    ]);
    const shipped = LEDGER_ROWS.map((row) => row.where.toLowerCase()).join(" ");
    for (const platform of DORMANT_CHANNELS) {
      expect(shipped).not.toContain(platform);
    }
  });

  it("lists the shipped surface once each", () => {
    const keys = LEDGER_ROWS.map((row) => row.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toContain("orders");
    expect(keys).toContain("takeover");
    expect(keys).toContain("sync");
  });
});

describe("band 4 — the setup rail", () => {
  it("renders the LITERAL embed snippet, not a re-typed copy of it", () => {
    expect(marketingEmbedSnippet()).toBe(embedSnippet(EMBED_DEMO_KEY));
    expect(marketingEmbedSnippet()).toContain("/widget/embed.js");
    // Shaped like a real public key, and obviously not a live one.
    expect(EMBED_DEMO_KEY).toMatch(/^pk_[A-Za-z0-9_]+$/);
  });

  it("re-uses a hero-script turn for the 'why this answer' beat", () => {
    expect(WHY_BEAT_TURN.role).toBe("agent");
    expect(WHY_BEAT_TURN.tool?.name).toBeTruthy();
    expect(WHY_BEAT_TURN.guard).toBeTruthy();
    expect(WHY_BEAT_QUESTION).not.toBe("");
    // Every amount the beat speaks traces to a row it cites (the guard rule).
    expect(WHY_BEAT_TURN.cites?.length ?? 0).toBeGreaterThan(0);
    for (const index of WHY_BEAT_TURN.cites ?? []) {
      expect(WHY_BEAT_TURN.tool!.rows[index]).toBeDefined();
    }
  });
});

/**
 * A JS port of `chaty_romanize`, built FROM the migration rather than typed out
 * beside it: the digraph `replace(...)` pairs and the `translate(from, to)`
 * table are parsed straight out of the SQL, so the test cannot drift from the
 * function the database runs.
 */
function romanizeFromMigration(): (input: string) => string {
  const sql = readFileSync(MIGRATION_0019, "utf8");
  const body = sql.slice(
    sql.indexOf("CREATE OR REPLACE FUNCTION chaty_romanize"),
    sql.indexOf("$$;"),
  );
  const digraphs = [...body.matchAll(/'(.)', '([a-z]+)'\)/g)].map(
    ([, from, to]) => [from!, to!] as const,
  );
  const table = /translate\(/.test(body)
    ? /\s{4}'([^']+)',\s*\n\s*'([^']+)'\s*\n\s*\);?/.exec(body)
    : null;
  if (!table) throw new Error("translate() table not found in migration 0019");
  const [, from, to] = table;
  const map = new Map<string, string>(digraphs);
  const chars = [...from!];
  const latin = [...to!];
  expect(chars).toHaveLength(latin.length);

  return (input: string) => {
    let out = input.toLowerCase();
    for (const [georgian, replacement] of map) {
      out = out.split(georgian).join(replacement);
    }
    return [...out]
      .map((char) => {
        const index = chars.indexOf(char);
        return index === -1 ? char : latin[index]!;
      })
      .join("");
  };
}

describe("band 6 — the romanization proof", () => {
  const romanize = romanizeFromMigration();

  it("ports the migration correctly (kaba ↔ კაბა, the pair the plan names)", () => {
    expect(romanize("კაბა")).toBe("kaba");
    expect(romanize("შ")).toBe("sh");
    expect(romanize("ჩ")).toBe("ch");
    expect(romanize("ღ")).toBe("gh");
  });

  it("every claimed pair is what chaty_romanize actually produces", () => {
    for (const proof of ROMANIZATION_PROOFS) {
      expect(romanize(proof.catalog)).toBe(proof.catalogLatin);
      for (const query of proof.queries) {
        expect(romanize(query.typed)).toBe(query.latin);
      }
    }
  });

  it("every query matches its catalog row the way chaty_search_tsquery does", () => {
    // chaty_search_tsquery ORs the romanized query tokens as PREFIXES against
    // the romanized catalog text — so each query token must prefix a token of
    // the indexed name. Nothing here relies on meaning.
    for (const proof of ROMANIZATION_PROOFS) {
      const indexed = proof.catalogLatin.split(/[^a-z0-9]+/).filter(Boolean);
      for (const query of proof.queries) {
        const tokens = query.latin.split(/[^a-z0-9]+/).filter(Boolean);
        expect(tokens.length).toBeGreaterThan(0);
        for (const token of tokens) {
          expect(indexed.some((word) => word.startsWith(token))).toBe(true);
        }
      }
    }
  });

  it("never claims translation: the two scripts are the SAME word", () => {
    // The failure this guards against: a Georgian word shown matching an
    // unrelated English product name. Every query must be a transliteration of
    // part of the catalog name itself — never a different word that happens to
    // mean the same thing.
    for (const proof of ROMANIZATION_PROOFS) {
      for (const query of proof.queries) {
        expect(proof.catalogLatin).toContain(query.latin);
      }
    }
    // And both directions are represented: a Georgian-script catalog name found
    // by Latin typing, and a Latin-script one found by Georgian typing.
    const directions = new Set(ROMANIZATION_PROOFS.map((p) => p.direction));
    expect(directions).toEqual(new Set(["georgianCatalog", "latinCatalog"]));
    const georgianTyped = ROMANIZATION_PROOFS.flatMap((p) => p.queries).filter(
      (q) => /[Ⴀ-ჿ]/.test(q.typed),
    );
    expect(georgianTyped.length).toBeGreaterThan(0);
  });
});
