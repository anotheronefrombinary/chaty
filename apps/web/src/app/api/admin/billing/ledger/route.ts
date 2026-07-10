/**
 * GET /api/admin/billing/ledger  (SPEC §5.2 / §15.2 Billing page)
 * Query: { page?, pageSize? }  →  { items[], total, page, pageSize }
 *
 * The credit-ledger history for the Billing page: every purchase, AI-reply
 * consumption, adjustment, refund and expiry, newest first, with a RUNNING
 * BALANCE per row. The running balance is computed in SQL as a window sum over
 * the whole ledger (ordered oldest→newest) so it stays correct even though only
 * one page is returned — the latest row's balance equals tenants.credit_balance.
 *
 * The core billing layer is SDK/HTTP-agnostic and ships no ledger LIST (its
 * writes are grantCredits/reserveCredit); the brief authorises adding this read
 * here. It is a plain tenant read: requireTenant → withTenant (RLS scopes every
 * row to the caller's tenant by construction) → respond. No money is mutated.
 */
import { drizzleOperators } from "@chaty/core";
import { withTenant } from "@chaty/db";
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireTenant } from "@/lib/guard";
import { withBillingRouteErrors } from "../_lib";

const ledgerQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export interface LedgerEntryRow {
  id: number;
  delta: number;
  reason: string;
  ref: string | null;
  createdAt: string;
  /** Cached balance immediately AFTER this entry (chronological cumulative sum). */
  balanceAfter: number;
}

export async function GET(request: NextRequest): Promise<Response> {
  return withBillingRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { page, pageSize } = ledgerQuerySchema.parse({
      page: request.nextUrl.searchParams.get("page") ?? undefined,
      pageSize: request.nextUrl.searchParams.get("pageSize") ?? undefined,
    });
    const offset = (page - 1) * pageSize;
    const { sql } = drizzleOperators();

    const { items, total } = await withTenant(tenant.id, async (tx) => {
      const countRes = await tx.execute(sql`
        select count(*)::int as total
          from credit_ledger
         where tenant_id = ${tenant.id}`);
      const total = Number(
        (countRes.rows[0] as { total: number | string } | undefined)?.total ?? 0,
      );

      // Window sum runs over ALL the tenant's rows (its own oldest→newest
      // ordering); the statement's own ORDER BY / LIMIT then take the page.
      const rowsRes = await tx.execute(sql`
        select id, delta, reason, ref, created_at,
               sum(delta) over (
                 order by id asc
                 rows between unbounded preceding and current row
               ) as balance_after
          from credit_ledger
         where tenant_id = ${tenant.id}
         order by id desc
         limit ${pageSize} offset ${offset}`);

      const items: LedgerEntryRow[] = (
        rowsRes.rows as Array<{
          id: number | string;
          delta: number | string;
          reason: string;
          ref: string | null;
          created_at: string | Date;
          balance_after: number | string;
        }>
      ).map((r) => ({
        id: Number(r.id),
        delta: Number(r.delta),
        reason: r.reason,
        ref: r.ref,
        createdAt:
          r.created_at instanceof Date
            ? r.created_at.toISOString()
            : String(r.created_at),
        balanceAfter: Number(r.balance_after),
      }));

      return { items, total };
    });

    return NextResponse.json({ items, total, page, pageSize });
  });
}
