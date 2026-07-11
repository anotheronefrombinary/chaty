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

/** §14.3 a stored image ref returned by /v1/upload, echoed back on the next chat turn. */
export interface ImageAttachmentRef {
  key: string;
  mime: string;
  bytes: number;
}

export interface ChatRequest {
  publicKey: string;
  anonToken: string;
  message: string;
  conversationId?: string;
  turnstileToken?: string;
  attachments?: ImageAttachmentRef[];
}

/** POST /v1/chat. Returns the raw Response so the caller can read headers + stream. */
export function postChat(deps: ApiDeps, body: ChatRequest): Promise<Response> {
  return deps.fetchFn(`${deps.baseUrl}/v1/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify(body),
  });
}

/** §14.3 uploaded-image result: the durable ref + a short-lived presigned preview URL. */
export interface UploadedImage {
  ref: ImageAttachmentRef;
  /** Presigned GET URL for the thumbnail preview (short-lived). */
  url: string;
  expiresIn: number;
}

export type UploadResult =
  | { ok: true; image: UploadedImage }
  | { ok: false; error: string; status: number };

export interface UploadRequest {
  publicKey: string;
  anonToken: string;
  file: File;
}

/**
 * POST /v1/upload (multipart) — send one image, get back a stored ref + presigned
 * preview URL. The browser sets the multipart boundary, so no Content-Type here.
 */
export async function postUpload(deps: ApiDeps, body: UploadRequest): Promise<UploadResult> {
  const form = new FormData();
  form.set("publicKey", body.publicKey);
  form.set("anonToken", body.anonToken);
  form.set("file", body.file);
  let res: Response;
  try {
    res = await deps.fetchFn(`${deps.baseUrl}/v1/upload`, { method: "POST", body: form });
  } catch {
    return { ok: false, error: "network", status: 0 };
  }
  let data: Record<string, unknown> = {};
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    /* ignore */
  }
  if (
    res.ok &&
    data["ref"] &&
    typeof data["ref"] === "object" &&
    typeof data["url"] === "string"
  ) {
    const ref = data["ref"] as ImageAttachmentRef;
    return {
      ok: true,
      image: { ref, url: data["url"] as string, expiresIn: typeof data["expiresIn"] === "number" ? (data["expiresIn"] as number) : 0 },
    };
  }
  return { ok: false, error: typeof data["error"] === "string" ? (data["error"] as string) : "upload_failed", status: res.status };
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
