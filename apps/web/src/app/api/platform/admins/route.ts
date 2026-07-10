/**
 * Platform-admin management (SPEC §15.4 identity) — for granting/revoking
 * additional admins AFTER the founder is bootstrapped (the first admin is seeded
 * by SQL; see lib/platform/README.md). Every method is gated by
 * requirePlatformAdmin, so only an existing admin can change the allowlist.
 *
 *   POST   { email }  → grant platform-admin to that user
 *   DELETE { userId } → revoke platform-admin from that user
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { requirePlatformAdmin } from "@/lib/platform/guard";
import {
  grantPlatformAdminByEmail,
  listPlatformAdmins,
  revokePlatformAdminByUserId,
} from "@/lib/platform/admins";
import { withPlatformRoute } from "../_lib";

const grantSchema = z.object({ email: z.email() });
const revokeSchema = z.object({ userId: z.string().trim().min(1).max(255) });

export async function GET(): Promise<Response> {
  return withPlatformRoute(async () => {
    await requirePlatformAdmin();
    const admins = await listPlatformAdmins();
    return NextResponse.json({ admins });
  });
}

export async function POST(request: Request): Promise<Response> {
  return withPlatformRoute(async () => {
    await requirePlatformAdmin();
    const raw = await request.json().catch(() => ({}));
    const { email } = grantSchema.parse(raw);
    const result = await grantPlatformAdminByEmail(email);
    if (result.status === "user_not_found") {
      return NextResponse.json(
        { error: "user_not_found", message: "No user with that email has signed up." },
        { status: 404 },
      );
    }
    return NextResponse.json({ ok: true, ...result });
  });
}

export async function DELETE(request: Request): Promise<Response> {
  return withPlatformRoute(async () => {
    const ctx = await requirePlatformAdmin();
    const raw = await request.json().catch(() => ({}));
    const { userId } = revokeSchema.parse(raw);
    // Guard against locking everyone out: refuse to revoke the last admin, and
    // refuse self-revocation when you are the only one left.
    const admins = await listPlatformAdmins();
    if (admins.length <= 1 && admins.some((a) => a.userId === userId)) {
      return NextResponse.json(
        {
          error: "last_admin",
          message: "Cannot revoke the last remaining platform admin.",
        },
        { status: 409 },
      );
    }
    const removed = await revokePlatformAdminByUserId(userId);
    return NextResponse.json({ ok: true, removed, self: userId === ctx.adminUserId });
  });
}
