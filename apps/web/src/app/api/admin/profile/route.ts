/**
 * GET   /api/admin/profile — the signed-in user's own identity (name/email).
 * PATCH /api/admin/profile — update the display name via better-auth.
 *
 * Session-authed (requireSession); the user row is platform-global identity data
 * (no tenant_id, no RLS — see lib/auth.ts), so this route deliberately does NOT
 * go through withTenant. better-auth's `updateUser` is session-scoped: it can
 * only ever edit the caller's own row (it reads the session from the forwarded
 * cookies), so there is no id to smuggle. The strict `profilePatchSchema` is the
 * §5.4 mass-assignment guard at the boundary — only `name` is accepted, and only
 * `{ name }` is handed to better-auth (email/emailVerified/role are unreachable).
 */
import { headers } from "next/headers";
import { isPlatformAdmin } from "@chaty/db";
import { NextResponse } from "next/server";
import { guardResponse, requireSession } from "@/lib/guard";
import { auth } from "@/lib/auth";
import { profilePatchSchema } from "./_lib";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface UserProfile {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image: string | null;
  createdAt: string | null;
}

function toUserProfile(user: {
  id: string;
  name?: string | null;
  email?: string | null;
  emailVerified?: boolean | null;
  image?: string | null;
  createdAt?: Date | string | null;
}): UserProfile {
  return {
    id: user.id,
    name: user.name ?? "",
    email: user.email ?? "",
    emailVerified: user.emailVerified === true,
    image: user.image ?? null,
    createdAt:
      user.createdAt instanceof Date
        ? user.createdAt.toISOString()
        : (user.createdAt ?? null),
  };
}

export async function GET(): Promise<Response> {
  try {
    const { user } = await requireSession();
    // Only ever tells the caller about THEMSELVES (session-derived id) — the
    // dashboard uses it to show the Admin panel link. Membership of OTHER
    // users stays invisible (the /platform surface itself 404s non-admins).
    return NextResponse.json({
      user: toUserProfile(user),
      platformAdmin: await isPlatformAdmin(user.id),
    });
  } catch (error) {
    return guardResponse(error);
  }
}

export async function PATCH(request: Request): Promise<Response> {
  try {
    // 401 if not signed in; the session identifies whose row is edited.
    await requireSession();

    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return NextResponse.json(
        { error: "invalid_json", message: "Request body must be JSON." },
        { status: 400 },
      );
    }

    const parsed = profilePatchSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "invalid_body",
          message: "Validation failed.",
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.map(String).join("."),
            message: issue.message,
          })),
        },
        { status: 400 },
      );
    }

    // Only `{ name }` crosses into better-auth — the §5.4 guard, belt-and-braces
    // even though updateUser itself ignores non-name/image fields.
    const requestHeaders = await headers();
    await auth.api.updateUser({
      body: { name: parsed.data.name },
      headers: requestHeaders,
    });

    // Return the fresh identity so the client can re-sync without a second call.
    const session = await auth.api.getSession({ headers: requestHeaders });
    if (!session) {
      return NextResponse.json(
        { error: "unauthenticated", message: "Sign in to continue." },
        { status: 401 },
      );
    }
    // Same envelope as GET so a PATCH overwriting the ["profile"] cache never
    // flips the Admin panel link off for an admin.
    return NextResponse.json({
      user: toUserProfile(session.user),
      platformAdmin: await isPlatformAdmin(session.user.id),
    });
  } catch (error) {
    return guardResponse(error);
  }
}
