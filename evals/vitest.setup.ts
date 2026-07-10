/**
 * Test-env bootstrap for the evals vitest suites: loads /var/chaty/.env so the
 * DB-backed harness gets DATABASE_URL + MODEL_PROVIDER=mock + EMBEDDINGS_PROVIDER
 * =fake. Dependency-free KEY=VALUE parser (mirrors packages/agent/vitest.setup.ts);
 * only node built-ins so this file resolves from evals/ (not a pnpm package).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.resolve(here, "../.env");

let text: string | undefined;
try {
  text = readFileSync(envPath, "utf8");
} catch {
  text = undefined;
}

if (text !== undefined) {
  for (const line of text.split("\n")) {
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
    if (key !== "" && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}
