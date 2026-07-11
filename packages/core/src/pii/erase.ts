/**
 * SPEC §14.6 — per-end-user erasure (GDPR "right to be forgotten" / Georgian
 * Law on Personal Data Protection). Backs DELETE /api/admin/end-users/:id, the
 * tooling the LIVE privacy policy (§8) and DPA (§3(e), §6.2) promise Clients so
 * a data-subject request can be honoured end to end.
 *
 * ORDERING IS LOAD-BEARING (the audit's flagged bug): both order FKs to this
 * person — orders.end_user_id AND orders.conversation_id — are ON DELETE SET
 * NULL. Deleting the end_user therefore fires those set-nulls at delete time, so
 * a delete-THEN-scrub would match zero order rows and silently RETAIN the
 * customer PII. We SCRUB THE ORDERS FIRST (name/phone/email/address/comment
 * emptied, totals/currency/items kept for the Controller's accounting), THEN
 * remove the §16.6 flywheel FAQ drafts that echo this person (the flywheel copies
 * verbatim customer question text — which can contain emails/phones/addresses —
 * into faq_drafts; those rows must go before the cascade removes the source
 * messages), then delete the end_user — at which point conversations, messages,
 * handoffs, conversation/end-user tags and order-confirm tokens cascade, the
 * memory summary goes with the row, and the (already-scrubbed) orders survive
 * with their links nulled.
 *
 * Everything runs in ONE withTenant transaction (atomic; RLS-bound app role). A
 * foreign/unknown id reads as absent under the caller's tenant GUC, so the
 * service returns null and the route answers the uniform 404 (SPEC §3 item 4).
 *
 * NOTE (SPEC §14.6): erasure of the conversation-tagged observability traces
 * (Langfuse) is the tracing layer's concern and is a no-op until that is wired;
 * Telegram notifications and Google Sheets rows are the tenant's OWN records —
 * the DPA assigns that deletion responsibility to the Controller.
 */
import { withTenant } from "@chaty/db";
import { drizzleOperators } from "../products/operators";

export interface EraseEndUserResult {
  endUserId: string;
  /** Orders whose PII was emptied (rows kept for accounting; totals intact). */
  ordersScrubbed: number;
  /** Conversations removed (with the cascades below). */
  conversationsDeleted: number;
  /** Messages removed via the conversation cascade (counted before deletion). */
  messagesDeleted: number;
  /** Handoffs removed via the conversation cascade (counted before deletion). */
  handoffsDeleted: number;
  /** §16.6 flywheel FAQ drafts removed because they echoed this person's text. */
  faqDraftsDeleted: number;
}

/**
 * Hard-delete one end_user and everything personal about them, scrubbing their
 * orders' PII first. Returns a per-erasure summary, or null when the id is
 * missing or belongs to another tenant (→ uniform 404).
 */
export async function eraseEndUser(
  tenantId: string,
  endUserId: string,
): Promise<EraseEndUserResult | null> {
  const { sql } = drizzleOperators();

  return withTenant(tenantId, async (tx) => {
    // Existence check under the tenant's own RLS context: a foreign or unknown
    // id is invisible here, so "not yours" and "does not exist" are the same.
    const found = await tx.execute(sql`
      select 1 from end_users
       where id = ${endUserId} and tenant_id = ${tenantId}`);
    if (found.rows.length === 0) return null;

    // Count the cascade victims for the erasure audit trail BEFORE they vanish.
    const readCount = async (query: ReturnType<typeof sql>): Promise<number> => {
      const r = await tx.execute(query);
      return Number((r.rows[0] as { n: number | string } | undefined)?.n ?? 0);
    };
    const conversationsDeleted = await readCount(sql`
      select count(*)::int as n from conversations
       where tenant_id = ${tenantId} and end_user_id = ${endUserId}`);
    const messagesDeleted = await readCount(sql`
      select count(*)::int as n from messages
       where tenant_id = ${tenantId}
         and conversation_id in (
           select id from conversations
            where tenant_id = ${tenantId} and end_user_id = ${endUserId})`);
    const handoffsDeleted = await readCount(sql`
      select count(*)::int as n from handoffs
       where tenant_id = ${tenantId}
         and conversation_id in (
           select id from conversations
            where tenant_id = ${tenantId} and end_user_id = ${endUserId})`);

    // 1. SCRUB ORDERS FIRST — before the delete set-nulls the FK links. Match
    //    orders tied to the person directly (end_user_id) OR through one of
    //    their conversations (conversation_id), so an order captured mid-chat is
    //    scrubbed even if its end_user_id was never resolved.
    const scrub = await tx.execute(sql`
      update orders
         set customer_name = null,
             phone = null,
             email = null,
             address = null,
             comment = null
       where tenant_id = ${tenantId}
         and (end_user_id = ${endUserId}
              or conversation_id in (
                select id from conversations
                 where tenant_id = ${tenantId} and end_user_id = ${endUserId}))`);

    // 2. SCRUB THE FLYWHEEL FAQ DRAFTS that echo this person — BEFORE the cascade
    //    delete removes their messages and set-nulls the drafts' conversation
    //    link. The §16.6 flywheel copies VERBATIM customer question text into
    //    faq_drafts (question / question_display / examples), which can carry the
    //    very PII this erasure must remove (an email/phone/address the customer
    //    typed into the chat). Delete any draft that DEEP-LINKS one of their
    //    conversations OR whose clustered `question` equals the normalized text of
    //    one of their user messages — because question_display + examples of a
    //    cluster all normalize to that same `question`, matching on it removes
    //    every echo of the person. The draft is a REGENERABLE derived artifact:
    //    the nightly sweep re-derives any gap still recurring among the REMAINING
    //    (non-erased) customers, so nothing legitimate is permanently lost.
    const faqDrafts = await tx.execute(sql`
      delete from faq_drafts d
       where d.tenant_id = ${tenantId}
         and (
           d.last_conversation_id in (
             select id from conversations
              where tenant_id = ${tenantId} and end_user_id = ${endUserId})
           or d.question in (
             select distinct lower(trim(m.content))
               from messages m
              where m.tenant_id = ${tenantId}
                and m.role = 'user'
                and m.content is not null
                and m.conversation_id in (
                  select id from conversations
                   where tenant_id = ${tenantId} and end_user_id = ${endUserId}))
         )`);

    // 3. Delete the person. Conversations → messages/handoffs/conversation_tags/
    //    order_confirm_tokens cascade; end_user_tags cascade; memory_summary +
    //    notes go with the row; orders keep their (now-scrubbed) rows, links set
    //    null; any surviving faq_drafts' last_conversation_id set-nulls too.
    await tx.execute(sql`
      delete from end_users where id = ${endUserId} and tenant_id = ${tenantId}`);

    return {
      endUserId,
      ordersScrubbed: scrub.rowCount ?? 0,
      conversationsDeleted,
      messagesDeleted,
      handoffsDeleted,
      faqDraftsDeleted: faqDrafts.rowCount ?? 0,
    };
  });
}
