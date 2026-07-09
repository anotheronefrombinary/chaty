/**
 * Environment loading for the worker process.
 *
 * Uses Node's native process.loadEnvFile (Node 24) to read the repo-root
 * .env — no dotenv dependency. Variables already present in the process
 * environment win (loadEnvFile never overrides), so a real deployment can
 * inject configuration directly and ship no .env file at all.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

// src/ (tsx dev) and dist/ (compiled start) sit at the same depth inside
// apps/worker, so three levels up is the repo root from both entry paths.
const envFile = path.resolve(here, "../../../.env");

export function loadEnv(): void {
  if (existsSync(envFile)) {
    process.loadEnvFile(envFile);
  }
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `chaty-worker: missing environment variable ${name} — set it in the process environment or in ${envFile}`,
    );
  }
  return value;
}
