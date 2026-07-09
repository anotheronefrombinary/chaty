/**
 * Applies ./drizzle migrations.
 *
 *   pnpm --filter @chaty/db migrate           → dev db   (DATABASE_URL_ADMIN)
 *   pnpm --filter @chaty/db migrate -- --test → test db  (DATABASE_URL_TEST)
 *
 * Always runs as the admin role — chaty_app must never own DDL, and the
 * cluster's ALTER DEFAULT PRIVILEGES (infra/postgres/init) grants
 * chaty_app/chaty_ops CRUD on everything chaty_admin creates.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { requireEnv } from "./env";

const isTest = process.argv.includes("--test");
const url = requireEnv(isTest ? "DATABASE_URL_TEST" : "DATABASE_URL_ADMIN");

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.resolve(here, "../drizzle");

const pool = new pg.Pool({ connectionString: url, max: 1 });
try {
  await migrate(drizzle(pool), { migrationsFolder });
  console.log(
    `migrations applied to ${isTest ? "DATABASE_URL_TEST" : "DATABASE_URL_ADMIN"} from ${migrationsFolder}`,
  );
} finally {
  await pool.end();
}
