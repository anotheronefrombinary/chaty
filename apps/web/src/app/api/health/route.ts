import { NextResponse } from "next/server";

import pkg from "../../../../package.json";

/** Liveness probe for nginx/compose — no auth, no tenant context, no DB. */
export function GET() {
  return NextResponse.json({ ok: true, version: pkg.version });
}
