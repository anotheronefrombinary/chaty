/**
 * Client contract for the Conversations surface (SPEC §15.2). The ONLY module
 * in apps/web that talks to /api/admin/conversations*. Types are declared
 * locally (not imported from the route) so the client bundle never chains into
 * the pg-backed server modules.
 *
 * Route shapes:
 *   GET /api/admin/conversations?status=&search=&unread=&page=&pageSize=
 *        → ConversationListResponse
 *   GET /api/admin/conversations/:id            → ConversationDetail
 *   GET /api/admin/conversations/insights?limit= → { unanswered: UnansweredQuestion[] }
 */
import { apiFetch } from "@/lib/api";
import type { Tag } from "@/components/tags/api";

export const CONVERSATION_STATUSES = [
  "ai",
  "human",
  "handoff",
  "closed",
] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];

export interface ConversationCustomer {
  name: string | null;
  email: string | null;
  anonId: string | null;
}

export interface ConversationListItem {
  id: string;
  status: string;
  channel: string;
  createdAt: string;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  lastMessageRole: string | null;
  messageCount: number;
  unread: boolean;
  hasHandoff: boolean;
  customer: ConversationCustomer;
}

export interface ConversationListResponse {
  items: ConversationListItem[];
  total: number;
  page: number;
  pageSize: number;
}

export interface TranscriptToolCall {
  toolName: string;
  input: unknown;
  result?: unknown;
}

/** §14.7 per-reply grounding trace — surfaced so an operator can debug a wrong answer. */
export interface ReplyTrace {
  retrievedChunks: Array<{ content: string; title: string | null; url: string | null; score: number }>;
  toolResults: Array<{ toolName: string; output: unknown }>;
  guard: { violated: boolean; regenerated: boolean; violations: Array<{ violation: string; detail: string }> } | null;
  model: Record<string, unknown>;
}

export interface TranscriptMessage {
  id: string;
  role: string;
  content: string | null;
  toolCalls: TranscriptToolCall[];
  createdAt: string | null;
  seq: number | null;
  /** Grounding trace for an assistant reply; null when none was persisted. */
  trace?: ReplyTrace | null;
}

export interface ConversationDetail {
  conversation: {
    id: string;
    status: string;
    channel: string;
    createdAt: string | null;
  };
  customer: {
    name: string | null;
    email: string | null;
    anonId: string | null;
    memorySummary: string | null;
    createdAt: string | null;
  } | null;
  handoffs: {
    id: string;
    reason: string | null;
    contactEmail: string | null;
    contactPhone: string | null;
    notifiedAt: string | null;
    createdAt: string | null;
  }[];
  messages: TranscriptMessage[];
}

export interface UnansweredQuestion {
  question: string;
  count: number;
  lastConversationId: string | null;
  lastAt: string | null;
}

export interface ConversationListParams {
  status?: ConversationStatus;
  search?: string;
  unread?: boolean;
  page: number;
  pageSize: number;
}

export function listConversations(
  params: ConversationListParams,
): Promise<ConversationListResponse> {
  const search = new URLSearchParams({
    page: String(params.page),
    pageSize: String(params.pageSize),
  });
  if (params.status) search.set("status", params.status);
  if (params.search && params.search.trim() !== "")
    search.set("search", params.search.trim());
  if (params.unread) search.set("unread", "true");
  return apiFetch<ConversationListResponse>(
    `/api/admin/conversations?${search}`,
  );
}

export function getConversation(id: string): Promise<ConversationDetail> {
  return apiFetch<ConversationDetail>(
    `/api/admin/conversations/${encodeURIComponent(id)}`,
  );
}

export function listUnansweredQuestions(
  limit = 8,
): Promise<UnansweredQuestion[]> {
  return apiFetch<{ unanswered: UnansweredQuestion[] }>(
    `/api/admin/conversations/insights?limit=${limit}`,
  ).then((r) => r.unanswered);
}

// ---------------------------------------------------------------------------
// Display helpers (pure)
// ---------------------------------------------------------------------------

export interface StatusMeta {
  label: string;
  /** Badge variant from the shared UI badge set. */
  tone: "default" | "secondary" | "outline" | "success" | "destructive" | "warning";
}

const STATUS_META: Record<ConversationStatus, StatusMeta> = {
  ai: { label: "AI", tone: "secondary" },
  human: { label: "Human", tone: "success" },
  handoff: { label: "Handoff", tone: "warning" },
  closed: { label: "Closed", tone: "outline" },
};

export function conversationStatusMeta(status: string): StatusMeta {
  return (
    STATUS_META[status as ConversationStatus] ?? {
      label: status,
      tone: "secondary",
    }
  );
}

/** Best display name for a visitor row. */
export function customerLabel(customer: ConversationCustomer): string {
  if (customer.name && customer.name.trim() !== "") return customer.name;
  if (customer.email && customer.email.trim() !== "") return customer.email;
  if (customer.anonId && customer.anonId.trim() !== "") {
    return `Visitor ${customer.anonId.slice(0, 8)}`;
  }
  return "Anonymous visitor";
}

// ---------------------------------------------------------------------------
// §11.4 marking (tags / notes / orders) + takeover transport
//
// The marking bundle is served by GET /api/admin/conversations/:id/tags; the
// takeover/reply/handback actions are the inbox-transport agent's routes under
// /api/admin/conversations/:id/{takeover,reply,handback} and the live channel is
// GET /v1/stream?conversation=… (see use-conversation-stream).
// ---------------------------------------------------------------------------

export type MarkingTarget = "conversation" | "customer";

export interface OrderSummary {
  id: string;
  status: string;
  /** numeric(12,2) string — never a float (§3). */
  total: string;
  currency: string;
  itemCount: number;
  createdAt: string | null;
}

export interface ConversationMarking {
  conversation: Tag[];
  /** null when the thread has no customer (end_user). */
  customer: Tag[] | null;
  hasCustomer: boolean;
  customerId: string | null;
  notes: string | null;
  /** false until an `end_users.notes` column exists — UI degrades to read-only. */
  notesAvailable: boolean;
  orders: OrderSummary[];
}

export function getConversationMarking(id: string): Promise<ConversationMarking> {
  return apiFetch<ConversationMarking>(
    `/api/admin/conversations/${encodeURIComponent(id)}/tags`,
  );
}

export function assignConversationTag(
  id: string,
  target: MarkingTarget,
  tagId: string,
): Promise<{ ok: true }> {
  return apiFetch<{ ok: true }>(
    `/api/admin/conversations/${encodeURIComponent(id)}/tags`,
    { method: "POST", body: JSON.stringify({ target, tagId }) },
  );
}

export function unassignConversationTag(
  id: string,
  target: MarkingTarget,
  tagId: string,
): Promise<{ ok: true }> {
  const qs = new URLSearchParams({ target, tagId });
  return apiFetch<{ ok: true }>(
    `/api/admin/conversations/${encodeURIComponent(id)}/tags?${qs}`,
    { method: "DELETE" },
  );
}

export interface SaveNotesResult {
  notesAvailable: boolean;
  hasCustomer: boolean;
  notes: string | null;
}

export function saveConversationNotes(
  id: string,
  notes: string,
): Promise<SaveNotesResult> {
  return apiFetch<SaveNotesResult>(
    `/api/admin/conversations/${encodeURIComponent(id)}/tags`,
    { method: "PUT", body: JSON.stringify({ notes }) },
  );
}

export function takeoverConversation(id: string): Promise<{ ok: true; status: string }> {
  return apiFetch<{ ok: true; status: string }>(
    `/api/admin/conversations/${encodeURIComponent(id)}/takeover`,
    { method: "POST" },
  );
}

export function handbackConversation(id: string): Promise<{ ok: true; status: string }> {
  return apiFetch<{ ok: true; status: string }>(
    `/api/admin/conversations/${encodeURIComponent(id)}/handback`,
    { method: "POST" },
  );
}

export function replyToConversation(
  id: string,
  message: string,
): Promise<{ ok: true; messageId: string; seq: number }> {
  return apiFetch<{ ok: true; messageId: string; seq: number }>(
    `/api/admin/conversations/${encodeURIComponent(id)}/reply`,
    { method: "POST", body: JSON.stringify({ message }) },
  );
}
