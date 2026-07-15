/**
 * Orders-domain error + the stable machine codes the two-phase tool surfaces.
 *
 * The generic CoreError (validation/conflict/not_found/config) comes from
 * ../products/errors. This file adds ONLY the order-flow reason codes that the
 * preview/create tools return to the model as structured data (never thrown at
 * the customer) so the model can repair a line or ask for the missing "yes".
 */

/** Why a single `{productId, selectedOptions, qty}` line could not be resolved. */
export type LineIssueReason =
  | "product_not_found" // no active product with that id for this tenant (draft/archived invisible)
  | "needs_options" // 0 or >1 surviving variants, or an option key left unchosen
  | "out_of_stock" // resolved to a variant that is out of stock (backorder effective-'deny')
  | "min_qty" // qty below the product's minimum order quantity (§4)
  | "max_qty" // qty above the product's maximum order quantity (§4)
  | "qty_step" // qty not on the product's allowed increment (§4)
  | "sold_individually" // product limited to one per order but qty > 1 (§4)
  | "external_product" // affiliate/external product — buy on the store, not orderable here (§4)
  | "grouped_product"; // a grouped parent — order its member products individually (§4)

/** Why a `create_order(confirmation_token)` was rejected — no order was written. */
export type ConfirmRejectReason =
  | "invalid_token" // unparseable / bad HMAC / wrong tenant or conversation binding
  | "expired" // past the token's expiry
  | "already_used" // single-use: the token was already consumed (replay)
  | "not_confirmed" // turn boundary: no customer message arrived after preview
  | "changed" // catalog moved under the preview (price/variant/currency drift)
  | "mixed_currency"; // re-resolved lines no longer share one currency
