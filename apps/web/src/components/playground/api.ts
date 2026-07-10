/**
 * Client contract for POST /api/admin/playground/chat (§14.2). The ONLY module
 * in apps/web that talks to the playground endpoint. Types mirror the route's
 * PlaygroundChatResult / runAgent debug payload — declared locally so the client
 * bundle never chains into the DB-backed @chaty/agent value.
 */
import { apiFetch } from "@/lib/api";

export interface PlaygroundUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface RetrievedChunk {
  content: string;
  title: string | null;
  url: string | null;
  score: number;
}

export interface ToolCallRecord {
  toolName: string;
  input: unknown;
}

export interface ToolResultRecord {
  toolName: string;
  output: unknown;
}

export interface GuardViolation {
  violation: string;
  detail: string;
}

export interface PlaygroundDebug {
  rewrittenQuery: string;
  smalltalk: boolean;
  model: { provider: string; modelId: string };
  toolCalls: ToolCallRecord[];
  toolResults: ToolResultRecord[];
  retrievedChunks: RetrievedChunk[];
  usage: PlaygroundUsage;
  guard?: { violated: boolean; regenerated: boolean; violations: GuardViolation[] };
}

export interface PlaygroundResponse {
  conversationId: string;
  reply: { text: string; handoff: boolean; smalltalk: boolean };
  toolResults: ToolResultRecord[];
  debug: PlaygroundDebug;
  usage: PlaygroundUsage;
  costUsd: string | null;
  dailyUsed: number;
  dailyCap: number;
}

export interface PlaygroundHistoryMessage {
  role: "user" | "assistant";
  content: string;
}

export interface SendPlaygroundInput {
  message: string;
  conversationId?: string;
  history?: PlaygroundHistoryMessage[];
}

// --- Structured product-card shapes (mirror @chaty/agent SearchProduct) -----

export interface PlaygroundVariant {
  options: Record<string, string>;
  price: string;
  stock: string;
  image: string | null;
}

export interface PlaygroundProduct {
  id: string;
  name: string;
  url: string | null;
  image: string | null;
  currency: string;
  variants: PlaygroundVariant[];
}

export function sendPlaygroundMessage(
  input: SendPlaygroundInput,
): Promise<PlaygroundResponse> {
  return apiFetch<PlaygroundResponse>("/api/admin/playground/chat", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/**
 * Pull the structured `search_products` rows out of a turn's tool results, so
 * the chat renders product cards from data instead of parsing prose (§4/§8).
 */
export function productsFromToolResults(
  toolResults: ToolResultRecord[],
): PlaygroundProduct[] {
  const out: PlaygroundProduct[] = [];
  for (const tr of toolResults) {
    if (tr.toolName !== "search_products") continue;
    const output = tr.output;
    if (output === null || typeof output !== "object") continue;
    const products = (output as { products?: unknown }).products;
    if (!Array.isArray(products)) continue;
    for (const p of products) {
      if (p === null || typeof p !== "object") continue;
      const rec = p as Record<string, unknown>;
      const variantsRaw = Array.isArray(rec["variants"]) ? (rec["variants"] as unknown[]) : [];
      const variants: PlaygroundVariant[] = variantsRaw.flatMap((v) => {
        if (v === null || typeof v !== "object") return [];
        const vr = v as Record<string, unknown>;
        return [
          {
            options:
              vr["options"] && typeof vr["options"] === "object"
                ? (vr["options"] as Record<string, string>)
                : {},
            price: typeof vr["price"] === "string" ? vr["price"] : "",
            stock: typeof vr["stock"] === "string" ? vr["stock"] : "unknown",
            image: typeof vr["image"] === "string" ? vr["image"] : null,
          },
        ];
      });
      out.push({
        id: typeof rec["id"] === "string" ? rec["id"] : "",
        name: typeof rec["name"] === "string" ? rec["name"] : "Product",
        url: typeof rec["url"] === "string" ? rec["url"] : null,
        image: typeof rec["image"] === "string" ? rec["image"] : null,
        currency: typeof rec["currency"] === "string" ? rec["currency"] : "",
        variants,
      });
    }
  }
  return out;
}
