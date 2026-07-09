import path from "node:path";
import { config } from "dotenv";
import { defineConfig } from "drizzle-kit";

// drizzle-kit runs from the package dir (pnpm --filter @chaty/db …);
// the shared .env lives at the repo root.
config({ path: path.resolve(process.cwd(), "../../.env"), quiet: true });

export default defineConfig({
  dialect: "postgresql",
  schema: ["./src/schema.ts", "./src/auth-schema.ts"],
  out: "./drizzle",
  dbCredentials: {
    // Only used by push/studio — generate is offline; migrations run via src/migrate.ts.
    url: process.env.DATABASE_URL_ADMIN ?? "",
  },
  strict: true,
  verbose: true,
});
