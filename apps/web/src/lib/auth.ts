/**
 * better-auth server instance (SPEC §17.4 decision: Better Auth; §6: the admin
 * API is session-cookie authed).
 *
 * DOCUMENTED EXCEPTION to the withTenant rule (CLAUDE.md iron rule 2):
 * better-auth's tables — user / session / account / verification — are
 * platform-global identity data, NOT tenant-owned. They carry no tenant_id and
 * no RLS policy (see packages/db/src/auth-schema.ts), so the adapter runs on
 * the RLS-bound app pool (chaty_app) DIRECTLY, without a GUC. Tenant scoping
 * starts at tenant_members, which is resolved through
 * @chaty/core/tenants → guard.ts, never here.
 */
import { getAppDb, account, session, user, verification } from "@chaty/db";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";

const secret = process.env.BETTER_AUTH_SECRET;
if (!secret) {
  throw new Error(
    "BETTER_AUTH_SECRET is not set — generate one with `openssl rand -hex 32` and add it to /var/chaty/.env (see .env.example).",
  );
}

export const auth = betterAuth({
  database: drizzleAdapter(getAppDb(), {
    provider: "pg",
    schema: { user, session, account, verification },
  }),
  secret,
  baseURL: process.env.BETTER_AUTH_URL ?? "http://localhost:3000",
  trustedOrigins: [
    "http://localhost:3000",
    "https://chaty.ge",
    "https://www.chaty.ge",
  ],
  emailAndPassword: {
    enabled: true,
    // No transactional email provider yet (SPEC §17.4 — pending decision), so
    // email verification stays off; flip on once Resend/Postmark is wired.
    requireEmailVerification: false,
    minPasswordLength: 8,
  },
  session: {
    expiresIn: 60 * 60 * 24 * 7, // 7 days
    updateAge: 60 * 60 * 24, // refresh the expiry at most once a day
  },
  advanced: {
    // httpOnly + signed by default; Secure must be on wherever we serve https.
    useSecureCookies: process.env.NODE_ENV === "production",
  },
  // Tenant provisioning deliberately does NOT hook user.create: the wizard's
  // business name + currency aren't part of the signup payload, and a signup
  // must not fail/half-provision because tenant creation raced or errored.
  // The onboarding wizard calls POST /api/admin/bootstrap after signup instead.
  plugins: [
    nextCookies(), // must stay the last plugin (better-auth Next.js docs)
  ],
});

export type Session = typeof auth.$Infer.Session;
