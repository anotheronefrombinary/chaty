/**
 * Loads the repo-root .env (/var/chaty/.env) for the CLI scripts in this
 * package (migrate/seed/rls-smoke). Library code (index.ts) never loads
 * dotenv — apps own their env loading.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "dotenv";

const here = path.dirname(fileURLToPath(import.meta.url));
config({ path: path.resolve(here, "../../../.env"), quiet: true });

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `Missing environment variable ${name} — expected it in /var/chaty/.env`,
    );
  }
  return value;
}
