/**
 * Load /var/chaty/.env into process.env for the web test run (vitest doesn't do
 * it, and Next only loads it at runtime). Existing env vars win, so vitest's own
 * NODE_ENV=test is preserved. No dotenv dependency — a tiny KEY=VALUE parser.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ENV_PATH = resolve(process.cwd(), "../../.env");

try {
  const raw = readFileSync(ENV_PATH, "utf8");
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    if (key === "" || key === "NODE_ENV") continue;
    if (process.env[key] !== undefined) continue;
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
} catch {
  // No .env (e.g. CI without the file): DB-backed tests will surface a clear
  // connection error; the pure-unit tests still run.
}
