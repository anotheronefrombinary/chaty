/**
 * Test env bootstrap: loads /var/chaty/.env (repo root) so the DB-backed
 * tool-desc suite gets DATABASE_URL (and EMBEDDINGS_* for the best-effort
 * pointer sync in @chaty/core's createProduct). Dependency-free minimal
 * KEY=VALUE parser — mirrors packages/core/vitest.setup.ts. A missing file is
 * tolerated so the pure suites (render, lint) still run; the DB suite then
 * fails with @chaty/db's own "environment variable not set" message.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.resolve(here, "../../.env");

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
