/**
 * Profile-update validation (SPEC §15.2 Settings — "profile"; §5.4
 * mass-assignment rule). Not a route file: the strict schema lives here so it is
 * unit-testable without the `@/lib/guard` path alias (which vitest does not
 * resolve — see the sibling *.test.ts and the integrations test pattern).
 *
 * The signed-in user's identity lives in better-auth's global `user` table (no
 * tenant_id, no RLS — see lib/auth.ts). The PATCH edits ONLY the caller's own
 * row, through better-auth's session-scoped `auth.api.updateUser`, so there is no
 * tenant/user id to smuggle. The whitelist below is the §5.4 guard at the HTTP
 * boundary: `z.strictObject` rejects any other key (email, emailVerified, role,
 * id, image, banned, …) loudly with a 400 instead of silently forwarding it —
 * and even the value handed to better-auth is only `{ name }`.
 */
import { z } from "zod";

/**
 * The ONLY user field editable from the Settings page. Email is displayed
 * read-only: changing it needs verification, which is gated on the §17.4
 * transactional-email provider (better-auth's `user.changeEmail` stays off until
 * then — see lib/auth.ts `requireEmailVerification: false`).
 */
export const profilePatchSchema = z.strictObject({
  name: z.string().trim().min(1, "Enter your name").max(120),
});

export type ProfilePatch = z.infer<typeof profilePatchSchema>;
