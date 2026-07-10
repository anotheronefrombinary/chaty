/**
 * Thin HTTP client for the three public widget endpoints the iframe app calls
 * (SPEC §6/§8). All requests are same-origin (the app is served by the app), so
 * URLs are relative by default. The chat response is dispatched by the
 * `X-Chaty-Outcome` header — the server's explicit decision — never by guessing
 * from the body (contract: @/lib/chat OUTCOME_HEADER).
 */
import { coerceConfig, type PublicWidgetConfig } from "./config";

export const OUTCOME_HEADER = "X-Chaty-Outcome";
export const CONVERSATION_HEADER = "X-Chaty-Conversation-Id";

export type ChatOutcome =
  | "served"
  | "fallback"
  | "queued"
  | "error"
  | "challenge"
  | "rate_limited"
  | "unknown";

export interface ApiDeps {
  fetchFn: typeof fetch;
  baseUrl: string;
}

/** GET /v1/widget/config?key=… → validated config, or null on unknown key / network error. */
export async function fetchWidgetConfig(
  deps: ApiDeps,
  publicKey: string,
): Promise<PublicWidgetConfig | null> {
  let res: Response;
  try {
    res = await deps.fetchFn(`${deps.baseUrl}/v1/widget/config?key=${encodeURIComponent(publicKey)}`, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  try {
    return coerceConfig(await res.json());
  } catch {
    return null;
  }
}

export interface ChatRequest {
  publicKey: string;
  anonToken: string;
  message: string;
  conversationId?: string;
  turnstileToken?: string;
}

/** POST /v1/chat. Returns the raw Response so the caller can read headers + stream. */
export function postChat(deps: ApiDeps, body: ChatRequest): Promise<Response> {
  return deps.fetchFn(`${deps.baseUrl}/v1/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify(body),
  });
}

export interface ContactRequest {
  publicKey: string;
  anonToken: string;
  conversationId?: string;
  reason?: string;
  email?: string;
  phone?: string;
  message?: string;
}

/** POST /v1/handoff/contact → { ok: true } on success. */
export async function postContact(deps: ApiDeps, body: ContactRequest): Promise<boolean> {
  let res: Response;
  try {
    res = await deps.fetchFn(`${deps.baseUrl}/v1/handoff/contact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    return false;
  }
  return res.ok;
}

/** Read the server's outcome decision from the response header. */
export function readOutcome(res: Response): ChatOutcome {
  const raw = res.headers.get(OUTCOME_HEADER);
  switch (raw) {
    case "served":
    case "fallback":
    case "queued":
    case "error":
    case "challenge":
    case "rate_limited":
      return raw;
    default:
      return "unknown";
  }
}

/** True when the body is the AI SDK UI-message SSE stream (a served reply). */
export function isEventStream(res: Response): boolean {
  return (res.headers.get("Content-Type") ?? "").includes("text/event-stream");
}

export function readConversationId(res: Response): string | null {
  return res.headers.get(CONVERSATION_HEADER);
}
