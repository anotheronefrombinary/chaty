/**
 * Client contract for the Orders surface (SPEC §11.3 / §15.2). The ONLY module
 * in apps/web that talks to /api/admin/orders*. Types are declared locally (not
 * imported from the route) so the client bundle never chains into the pg-backed
 * server modules.
 *
 * Route shapes:
 *   GET   /api/admin/orders?status=&search=&page=&pageSize=  → OrderListResponse
 *   GET   /api/admin/orders/:id                              → OrderDetail
 *   PATCH /api/admin/orders/:id { status }                   → OrderDetail
 *   GET   /api/admin/orders/connections                      → OrderConnections
 */
import { apiFetch } from "@/lib/api";

export const ORDER_STATUSES = [
  "new",
  "confirmed",
  "shipped",
  "completed",
  "cancelled",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export interface OrderLineItem {
  variantId: string | null;
  name: string;
  optionValues: Record<string, string>;
  qty: number;
  unitPrice: string | null;
}

export interface OrderListItem {
  id: string;
  status: string;
  total: string;
  currency: string;
  itemCount: number;
  customerName: string | null;
  phone: string | null;
  email: string | null;
  source: string;
  externalId: string | null;
  hasConversation: boolean;
  createdAt: string | null;
}

export interface OrderListResponse {
  items: OrderListItem[];
  total: number;
  page: number;
  pageSize: number;
}

export interface OrderEventItem {
  id: string;
  type: string;
  createdAt: string | null;
  from: string | null;
  to: string | null;
  byUserId: string | null;
  byRole: string | null;
}

export interface OrderDetail {
  id: string;
  status: string;
  total: string;
  currency: string;
  items: OrderLineItem[];
  customer: {
    name: string | null;
    phone: string | null;
    email: string | null;
    address: string | null;
    comment: string | null;
  };
  source: string;
  externalId: string | null;
  conversationId: string | null;
  endUserId: string | null;
  createdAt: string | null;
  events: OrderEventItem[];
}

export interface OrderConnections {
  telegram: { linked: boolean; events: string[] };
  sheets: { linked: boolean; events: string[] };
  email: { linked: boolean; events: string[] };
}

export interface OrderListParams {
  status?: OrderStatus;
  search?: string;
  page: number;
  pageSize: number;
}

export function listOrders(params: OrderListParams): Promise<OrderListResponse> {
  const search = new URLSearchParams({
    page: String(params.page),
    pageSize: String(params.pageSize),
  });
  if (params.status) search.set("status", params.status);
  if (params.search && params.search.trim() !== "")
    search.set("search", params.search.trim());
  return apiFetch<OrderListResponse>(`/api/admin/orders?${search}`);
}

export function getOrder(id: string): Promise<OrderDetail> {
  return apiFetch<OrderDetail>(`/api/admin/orders/${encodeURIComponent(id)}`);
}

export function updateOrderStatus(
  id: string,
  status: OrderStatus,
): Promise<OrderDetail> {
  return apiFetch<OrderDetail>(`/api/admin/orders/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify({ status }),
  });
}

export function getOrderConnections(): Promise<OrderConnections> {
  return apiFetch<OrderConnections>("/api/admin/orders/connections");
}

// ---------------------------------------------------------------------------
// Display helpers (pure)
// ---------------------------------------------------------------------------

export interface StatusMeta {
  label: string;
  tone: "default" | "secondary" | "outline" | "success" | "destructive" | "warning";
}

const STATUS_META: Record<OrderStatus, StatusMeta> = {
  new: { label: "New", tone: "default" },
  confirmed: { label: "Confirmed", tone: "secondary" },
  shipped: { label: "Shipped", tone: "warning" },
  completed: { label: "Completed", tone: "success" },
  cancelled: { label: "Cancelled", tone: "outline" },
};

export function orderStatusMeta(status: string): StatusMeta {
  return (
    STATUS_META[status as OrderStatus] ?? { label: status, tone: "secondary" }
  );
}

/** Money is a numeric(12,2) string end-to-end — format for display, never compute. */
export function formatMoney(amount: string, currency: string): string {
  return `${amount} ${currency}`;
}

/** Best display name for an order's customer. */
export function orderCustomerLabel(order: {
  customerName: string | null;
  phone: string | null;
  email: string | null;
}): string {
  if (order.customerName && order.customerName.trim() !== "")
    return order.customerName;
  if (order.email && order.email.trim() !== "") return order.email;
  if (order.phone && order.phone.trim() !== "") return order.phone;
  return "Guest";
}

/** Short, human label for an order id (the first uuid group). */
export function shortOrderId(id: string): string {
  return `#${id.slice(0, 8)}`;
}

/** Human label for the order source column. */
export function sourceLabel(source: string): string {
  switch (source) {
    case "agent":
      return "AI agent";
    case "manual":
      return "Manual";
    case "woocommerce":
      return "WooCommerce";
    case "shopify":
      return "Shopify";
    case "cscart":
      return "CS-Cart";
    default:
      return source;
  }
}

/** The status transitions offered in the detail drawer for a given status. */
export function nextStatuses(current: string): OrderStatus[] {
  return ORDER_STATUSES.filter((s) => s !== current);
}
