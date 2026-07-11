/**
 * The widget's UI state machine (SPEC §15.3), as a PURE reducer so the
 * transitions — streaming-delta accumulation, product-card attach, the
 * offline/handoff/human branches — are unit-testable without Preact or a network.
 * App.tsx wires this to useReducer and the transport in api.ts / sse.ts.
 *
 * Conversation modes:
 *   ai      — the assistant is answering (default).
 *   offline — zero credits / agent paused: a warm fallback + contact form (§5.5/§17.3).
 *   human   — a person took over (server outcome `queued`): "a human has joined".
 */
import type { PublicWidgetConfig } from "./config";
import type { ProductCard } from "./sse";

export type ConvMode = "ai" | "offline" | "human";

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  streaming: boolean;
  products: ProductCard[];
  /** The assistant escalated (request_human_handoff) — surface the contact form. */
  handoffOffered: boolean;
  /** Visual treatment: a normal bubble, the offline notice, or a system line. */
  variant: "normal" | "offline" | "system";
  /** §14.3 an image the customer attached to this turn (preview URL), if any. */
  image?: string;
}

export interface WidgetState {
  status: "loading" | "ready" | "unavailable";
  config: PublicWidgetConfig | null;
  conversationId: string | null;
  mode: ConvMode;
  messages: ChatMessage[];
  sending: boolean;
  contact: { open: boolean; sent: boolean; error: string | null };
  /** Transient status line (rate-limited / retry / challenge). */
  banner: string | null;
}

export const initialState: WidgetState = {
  status: "loading",
  config: null,
  conversationId: null,
  mode: "ai",
  messages: [],
  sending: false,
  contact: { open: false, sent: false, error: null },
  banner: null,
};

export type Action =
  | { type: "config_loaded"; config: PublicWidgetConfig }
  | { type: "config_failed" }
  | { type: "user_message"; id: string; text: string; image?: string }
  | { type: "assistant_start"; id: string }
  | { type: "assistant_delta"; id: string; delta: string }
  | { type: "assistant_products"; id: string; cards: ProductCard[] }
  | { type: "assistant_handoff"; id: string }
  | { type: "assistant_done"; id: string }
  | { type: "offline"; id: string; text: string }
  | { type: "queued" }
  /** §11.4 takeover stream: a person joined ('human') or handed back ('ai'). */
  | { type: "stream_status"; status: "ai" | "human" }
  /** §11.4 an incoming human reply pushed over /v1/stream. */
  | { type: "human_message"; id: string; text: string }
  | { type: "chat_error"; id: string; text: string }
  | { type: "banner"; text: string | null }
  | { type: "set_conversation"; conversationId: string }
  | { type: "contact_open" }
  | { type: "contact_close" }
  | { type: "contact_sent" }
  | { type: "contact_error"; message: string };

function emptyAssistant(id: string): ChatMessage {
  return { id, role: "assistant", text: "", streaming: true, products: [], handoffOffered: false, variant: "normal" };
}

function patch(messages: ChatMessage[], id: string, fn: (m: ChatMessage) => ChatMessage): ChatMessage[] {
  return messages.map((m) => (m.id === id ? fn(m) : m));
}

export function reducer(state: WidgetState, action: Action): WidgetState {
  switch (action.type) {
    case "config_loaded":
      return { ...state, status: "ready", config: action.config };
    case "config_failed":
      return { ...state, status: "unavailable" };

    case "user_message":
      return {
        ...state,
        sending: true,
        banner: null,
        contact: { ...state.contact, open: false },
        messages: [
          ...state.messages,
          {
            id: action.id,
            role: "user",
            text: action.text,
            streaming: false,
            products: [],
            handoffOffered: false,
            variant: "normal",
            ...(action.image ? { image: action.image } : {}),
          },
        ],
      };

    case "assistant_start":
      return { ...state, messages: [...state.messages, emptyAssistant(action.id)] };

    case "assistant_delta":
      return { ...state, messages: patch(state.messages, action.id, (m) => ({ ...m, text: m.text + action.delta })) };

    case "assistant_products":
      return {
        ...state,
        messages: patch(state.messages, action.id, (m) => ({ ...m, products: [...m.products, ...action.cards] })),
      };

    case "assistant_handoff":
      return { ...state, messages: patch(state.messages, action.id, (m) => ({ ...m, handoffOffered: true })) };

    case "assistant_done": {
      const finished = patch(state.messages, action.id, (m) => ({ ...m, streaming: false }));
      const msg = finished.find((m) => m.id === action.id);
      const offerHandoff = msg?.handoffOffered ?? false;
      return {
        ...state,
        sending: false,
        messages: finished,
        contact: offerHandoff ? { open: true, sent: false, error: null } : state.contact,
      };
    }

    case "offline":
      return {
        ...state,
        sending: false,
        mode: "offline",
        contact: { open: true, sent: false, error: null },
        messages: [
          ...state.messages,
          { id: action.id, role: "assistant", text: action.text, streaming: false, products: [], handoffOffered: false, variant: "offline" },
        ],
      };

    case "queued":
      return { ...state, sending: false, mode: "human" };

    case "stream_status":
      // A person joined → "human" mode (the §15.3 banner). Handback → back to
      // "ai", but never clobber an "offline" state (zero credits / paused).
      if (action.status === "human") return { ...state, mode: "human" };
      return state.mode === "human" ? { ...state, mode: "ai" } : state;

    case "human_message": {
      // Deduplicate by id (a reconnect may replay a message already applied).
      if (state.messages.some((m) => m.id === action.id)) return state;
      return {
        ...state,
        messages: [
          ...state.messages,
          {
            id: action.id,
            role: "assistant",
            text: action.text,
            streaming: false,
            products: [],
            handoffOffered: false,
            variant: "normal",
          },
        ],
      };
    }

    case "chat_error":
      return {
        ...state,
        sending: false,
        messages: [
          ...state.messages,
          { id: action.id, role: "assistant", text: action.text, streaming: false, products: [], handoffOffered: false, variant: "system" },
        ],
      };

    case "banner":
      return { ...state, sending: false, banner: action.text };

    case "set_conversation":
      return state.conversationId ? state : { ...state, conversationId: action.conversationId };

    case "contact_open":
      return { ...state, contact: { ...state.contact, open: true, error: null } };
    case "contact_close":
      return { ...state, contact: { ...state.contact, open: false } };
    case "contact_sent":
      return { ...state, contact: { open: true, sent: true, error: null } };
    case "contact_error":
      return { ...state, contact: { ...state.contact, error: action.message } };

    default:
      return state;
  }
}
