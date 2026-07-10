/**
 * @chaty/core orders (SPEC §11.3). Two-phase, deterministic order flow:
 * preview_order (resolve + price + mint single-use HMAC token) → create_order
 * (verify + consume + turn-boundary + re-resolve + insert), plus the admin
 * read/write services and the order-placed notification port.
 *
 * Rides the @chaty/core root barrel (the package.json `exports` map is frozen —
 * same pattern as ./facts, ./notify, ./anon-token). All writes go through
 * withTenant like every v1 table; the server recomputes every price (iron rule 5).
 */
export {
  moneyToCents,
  centsToMoney,
  lineTotalCents,
  sumCents,
} from "./money";

export {
  orderItemInputSchema,
  orderContactSchema,
  cleanContact,
  previewOrderInputSchema,
  orderStatusSchema,
  ORDER_STATUSES,
  ORDER_SOURCES,
  type OrderItemInput,
  type OrderContact,
  type PreviewOrderInput,
  type OrderStatus,
  type OrderSource,
} from "./schemas";

export {
  type LineIssueReason,
  type ConfirmRejectReason,
} from "./errors";

export {
  resolveByOptions,
  reResolveByVariantId,
  priceLines,
  type ResolvedLine,
  type LineIssue,
  type ResolveResult,
  type ResolveOptions,
  type TokenLine,
  type ReResolveResult,
} from "./resolve";

export {
  computePayloadHash,
  mintConfirmationToken,
  verifyConfirmationToken,
  type ConfirmTokenPayload,
  type VerifyTokenResult,
} from "./token";

export {
  createOrder,
  insertOrderTx,
  updateOrderStatus,
  getOrder,
  listOrders,
  listOrdersQuerySchema,
  canTransition,
  type OrderRecord,
  type OrderEventRecord,
  type OrderItemRecord,
  type OrderActor,
  type CreateOrderInput,
  type OrderWithEvents,
  type ListOrdersQuery,
  type OrderListResult,
} from "./service";

export {
  previewOrder,
  DEFAULT_CONFIRM_TTL_SEC,
  type PreviewLine,
  type PreviewOrderResult,
} from "./preview";

export {
  confirmOrder,
  type ConfirmOrderResult,
} from "./confirm";

export {
  noopOrderNotifier,
  type OrderPlacedEvent,
  type OrderNotifier,
} from "./notify";
