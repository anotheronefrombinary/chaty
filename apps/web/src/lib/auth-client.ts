/**
 * better-auth React client — import from CLIENT components only.
 *
 * Usage (UI):
 *   await signUp.email({ name, email, password });   // then POST /api/admin/bootstrap
 *   await signIn.email({ email, password });
 *   await signOut();
 *   const { data, isPending } = useSession();
 *
 * Server code must never import this — use auth.api.getSession via
 * lib/guard.ts instead.
 */
import { createAuthClient } from "better-auth/react";

export const authClient = createAuthClient({
  // Same-origin in every environment; BETTER_AUTH_URL only matters server-side.
});

export const { signIn, signUp, signOut, useSession } = authClient;
