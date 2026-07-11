/**
 * The chat controller (SPEC §8, §15.3). Owns the transport (config → anon-token →
 * /v1/chat SSE) and drives the pure reducer in state.ts. Renders the §15.3 flow:
 * welcome + suggested chips + AI-disclosure line → streaming reply → product
 * cards → handoff / offline contact form → "a human has joined".
 *
 * The server's `X-Chaty-Outcome` header is the single source of truth for how to
 * treat a /v1/chat response — never body-sniffing (contract: @/lib/chat).
 */
import { type VNode } from "preact";
import { useEffect, useMemo, useReducer, useRef, useState } from "preact/hooks";
import {
  isEventStream,
  postChat,
  postContact,
  postUpload,
  readConversationId,
  readOutcome,
  fetchWidgetConfig,
  type ApiDeps,
  type ImageAttachmentRef,
} from "./api";
import { contrastText } from "./config";
import { Chips, Composer, ContactForm, Header, MessageBubble } from "./components";
import { readUIMessageStream } from "./sse";
import { openConversationStream } from "./stream";
import { initialState, reducer } from "./state";
import { ensureAnonToken, remintAnonToken, type TokenStore } from "./token";
import { validateImageFile, type ComposerAttachment } from "./upload";
import { FROM_APP, isWidgetMessage, TO_APP, widgetMessage } from "../protocol";

/** Same-origin: the iframe app is served by the app itself, so relative URLs. */
const API: ApiDeps = { fetchFn: (...a) => fetch(...a), baseUrl: "" };

/** Fallback offline copy — matches @/lib/chat OFFLINE_FALLBACK; the body usually carries it. */
const OFFLINE_FALLBACK =
  "Our assistant is offline right now. Leave your email or phone and the team will get back to you shortly.";
const GENERIC_ERROR = "Sorry — I hit a snag on my end. Please try again in a moment.";

function uid(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `m_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  }
}

/** localStorage wrapper that degrades to memory if storage is blocked (private mode / 3p-cookie policy). */
function makeStore(): TokenStore {
  const mem = new Map<string, string>();
  const ls = (() => {
    try {
      const k = "chaty.__probe";
      localStorage.setItem(k, "1");
      localStorage.removeItem(k);
      return localStorage;
    } catch {
      return null;
    }
  })();
  return {
    get: (k) => (ls ? ls.getItem(k) : (mem.get(k) ?? null)),
    set: (k, v) => (ls ? ls.setItem(k, v) : void mem.set(k, v)),
    remove: (k) => (ls ? ls.removeItem(k) : void mem.delete(k)),
  };
}

function publicKeyFromUrl(): string | null {
  try {
    const k = new URL(window.location.href).searchParams.get("key");
    return k && k.trim() !== "" ? k.trim() : null;
  } catch {
    return null;
  }
}

export function App(): VNode {
  const publicKey = useMemo(publicKeyFromUrl, []);
  const store = useMemo(makeStore, []);
  const [state, dispatch] = useReducer(reducer, initialState);
  const [input, setInput] = useState("");
  // §14.3 the single in-flight image attachment (composer preview + upload state).
  const [attachment, setAttachment] = useState<ComposerAttachment | null>(null);
  const readyAttachRef = useRef<{ ref: ImageAttachmentRef; previewUrl: string } | null>(null);

  const tokenRef = useRef<string | null>(null);
  const convRef = useRef<string | null>(null);
  const panelOpenRef = useRef(true);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  // ---- boot: config + anon token + parent messaging --------------------
  useEffect(() => {
    let alive = true;
    if (!publicKey) {
      dispatch({ type: "config_failed" });
      return;
    }
    void (async () => {
      const [config, token] = await Promise.all([
        fetchWidgetConfig(API, publicKey),
        ensureAnonToken({ ...API, publicKey, store }),
      ]);
      if (!alive) return;
      tokenRef.current = token;
      if (!config) {
        dispatch({ type: "config_failed" });
        return;
      }
      applyTheme(config.brandColor);
      dispatch({ type: "config_loaded", config });
      // Tell the loader the resolved launcher side + brand so the button matches.
      postToParent(FROM_APP.ready, {
        launcherPosition: config.launcherPosition,
        brandColor: config.brandColor,
      });
    })();

    function onParentMessage(event: MessageEvent): void {
      if (event.source !== window.parent || !isWidgetMessage(event.data)) return;
      if (event.data.type === TO_APP.open) {
        panelOpenRef.current = true;
        dispatch({ type: "banner", text: null });
        window.requestAnimationFrame(() => composerRef.current?.focus());
      } else if (event.data.type === TO_APP.close) {
        panelOpenRef.current = false;
      }
    }
    window.addEventListener("message", onParentMessage);

    function onKey(e: KeyboardEvent): void {
      if (e.key === "Escape") postToParent(FROM_APP.requestClose);
    }
    window.addEventListener("keydown", onKey);

    return () => {
      alive = false;
      window.removeEventListener("message", onParentMessage);
      window.removeEventListener("keydown", onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [publicKey]);

  // ---- keep the transcript scrolled to the newest content --------------
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    // Report a height hint to the loader (clamped parent-side).
    postToParent(FROM_APP.resize, { height: document.documentElement.scrollHeight });
  }, [state.messages, state.contact.open, state.banner, state.mode, attachment]);

  // ---- persistent takeover channel (§11.4) -----------------------------
  // Once a conversation exists, hold GET /v1/stream open so a human takeover
  // and human replies push into an otherwise-idle widget. Best-effort: failures
  // here never affect the chat path.
  useEffect(() => {
    const conversationId = state.conversationId;
    const token = tokenRef.current;
    if (!conversationId || !token || !publicKey) return;
    const close = openConversationStream({
      fetchFn: (...a) => fetch(...a),
      baseUrl: API.baseUrl,
      publicKey,
      anonToken: token,
      conversationId,
      handlers: {
        onStatus: (status) => {
          if (status === "human" || status === "ai") dispatch({ type: "stream_status", status });
        },
        onMessage: (m) => {
          // Only render incoming SUPPORT messages; the customer's own turns are
          // already on screen (role 'user' echoes are skipped).
          if (m.role === "assistant" && m.content) {
            dispatch({ type: "human_message", id: `h_${m.seq}`, text: m.content });
            if (!panelOpenRef.current) postToParent(FROM_APP.unread, { count: 1 });
          }
        },
      },
    });
    return () => close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.conversationId, publicKey]);

  // ---- actions ----------------------------------------------------------
  async function runChat(
    text: string,
    opts: { attachments?: ImageAttachmentRef[]; isRetry?: boolean } = {},
  ): Promise<void> {
    const token = tokenRef.current;
    if (!token) {
      dispatch({ type: "chat_error", id: uid(), text: GENERIC_ERROR });
      return;
    }
    let res: Response;
    try {
      res = await postChat(API, {
        publicKey: publicKey as string,
        anonToken: token,
        message: text,
        ...(convRef.current ? { conversationId: convRef.current } : {}),
        ...(opts.attachments && opts.attachments.length > 0 ? { attachments: opts.attachments } : {}),
      });
    } catch {
      dispatch({ type: "chat_error", id: uid(), text: GENERIC_ERROR });
      return;
    }

    const conv = readConversationId(res);
    if (conv && !convRef.current) {
      convRef.current = conv;
      dispatch({ type: "set_conversation", conversationId: conv });
    }

    // Served reply → parse the UI-message SSE stream.
    if (isEventStream(res) && res.body) {
      const id = uid();
      dispatch({ type: "assistant_start", id });
      try {
        await readUIMessageStream(res.body, {
          onTextDelta: (delta) => dispatch({ type: "assistant_delta", id, delta }),
          onProductCards: (cards) => dispatch({ type: "assistant_products", id, cards }),
          onHandoffOffered: () => dispatch({ type: "assistant_handoff", id }),
        });
      } finally {
        // Always settle the turn — a mid-stream network drop must not wedge `sending`.
        dispatch({ type: "assistant_done", id });
      }
      if (!panelOpenRef.current) postToParent(FROM_APP.unread, { count: 1 });
      return;
    }

    // JSON outcome.
    const outcome = readOutcome(res);
    let body: Record<string, unknown> = {};
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch {
      /* ignore */
    }
    if (!convRef.current && typeof body["conversationId"] === "string") {
      convRef.current = body["conversationId"];
      dispatch({ type: "set_conversation", conversationId: body["conversationId"] });
    }

    switch (outcome) {
      case "fallback":
        dispatch({
          type: "offline",
          id: uid(),
          text: typeof body["fallback"] === "string" ? body["fallback"] : OFFLINE_FALLBACK,
        });
        break;
      case "queued":
        dispatch({ type: "queued" });
        break;
      case "rate_limited":
        dispatch({ type: "banner", text: "You're sending messages a little fast — please wait a moment." });
        break;
      case "challenge":
        dispatch({ type: "banner", text: "Please try again in a moment." });
        break;
      default: {
        if (res.status === 401 && body["error"] === "bad_token" && !opts.isRetry) {
          const fresh = await remintAnonToken({ ...API, publicKey: publicKey as string, store });
          if (fresh) {
            tokenRef.current = fresh;
            return runChat(text, { ...(opts.attachments ? { attachments: opts.attachments } : {}), isRetry: true });
          }
        }
        dispatch({
          type: "chat_error",
          id: uid(),
          text: typeof body["message"] === "string" ? body["message"] : GENERIC_ERROR,
        });
      }
    }
  }

  function send(raw: string): void {
    const text = raw.trim();
    const ready = readyAttachRef.current;
    if ((text === "" && !ready) || state.sending || state.status !== "ready") return;
    if (attachment?.status === "uploading") return; // wait for the upload to finish
    setInput("");
    const image = ready?.previewUrl;
    const attachments = ready ? [ready.ref] : undefined;
    // Clear the composer attachment; the preview URL is captured on the bubble.
    readyAttachRef.current = null;
    setAttachment(null);
    dispatch({ type: "user_message", id: uid(), text, ...(image ? { image } : {}) });
    void runChat(text, attachments ? { attachments } : {});
  }

  // §14.3 attach flow: client-validate → upload → hold the ref for the next send.
  async function onPickFile(file: File): Promise<void> {
    const token = tokenRef.current;
    if (!token || !publicKey) {
      setAttachment({ status: "error", message: "Something went wrong — please try again." });
      return;
    }
    const check = validateImageFile(file);
    if (!check.ok) {
      setAttachment({ status: "error", message: check.message });
      return;
    }
    const previewUrl = URL.createObjectURL(file);
    setAttachment({ status: "uploading", previewUrl });
    const result = await postUpload(API, { publicKey, anonToken: token, file });
    if (result.ok) {
      readyAttachRef.current = { ref: result.image.ref, previewUrl };
      setAttachment({ status: "ready", previewUrl });
    } else {
      readyAttachRef.current = null;
      setAttachment({
        status: "error",
        previewUrl,
        message: result.error === "too_large" ? "That image is over 5 MB." : "Couldn't upload that image.",
      });
    }
  }

  function removeAttachment(): void {
    const prev = readyAttachRef.current?.previewUrl ?? attachment?.previewUrl;
    if (prev) {
      try {
        URL.revokeObjectURL(prev);
      } catch {
        /* ignore */
      }
    }
    readyAttachRef.current = null;
    setAttachment(null);
  }

  async function submitContact(data: { email: string; phone: string; message: string }): Promise<void> {
    const token = tokenRef.current;
    if (!token || !publicKey) {
      dispatch({ type: "contact_error", message: "Something went wrong — please try again." });
      return;
    }
    const ok = await postContact(API, {
      publicKey,
      anonToken: token,
      ...(convRef.current ? { conversationId: convRef.current } : {}),
      ...(data.email ? { email: data.email } : {}),
      ...(data.phone ? { phone: data.phone } : {}),
      ...(data.message ? { message: data.message } : {}),
    });
    dispatch(ok ? { type: "contact_sent" } : { type: "contact_error", message: "Couldn't send that — please try again." });
  }

  // ---- render -----------------------------------------------------------
  if (state.status === "loading") {
    return (
      <div class="chaty">
        <div class="chaty-center">Loading…</div>
      </div>
    );
  }
  if (state.status === "unavailable" || !state.config) {
    return (
      <div class="chaty">
        <div class="chaty-center">
          Chat is unavailable right now. Please try again later.
        </div>
      </div>
    );
  }

  const config = state.config;
  const showChips = state.messages.length === 0 && config.suggestedQuestions.length > 0;

  return (
    <div class="chaty" role="dialog" aria-label={`${config.name} chat`}>
      <Header config={config} onClose={() => postToParent(FROM_APP.requestClose)} />
      {state.mode === "human" && (
        <div class="chaty-banner human" role="status">
          A team member has joined and will reply here.
        </div>
      )}
      {state.banner && (
        <div class="chaty-banner" role="status">
          {state.banner}
        </div>
      )}

      <div class="chaty-scroll" ref={scrollRef}>
        <div class="chaty-msg assistant">{config.welcomeMessage}</div>
        {showChips && <Chips questions={config.suggestedQuestions} disabled={state.sending} onPick={send} />}
        {state.messages.map((m) => (
          <MessageBubble message={m} key={m.id} />
        ))}
        {state.contact.open && (
          <ContactForm sent={state.contact.sent} error={state.contact.error} onSubmit={submitContact} />
        )}
      </div>

      <Composer
        value={input}
        disabled={state.sending}
        placeholder={state.mode === "human" ? "Message the team…" : "Type your message…"}
        onInput={setInput}
        onSend={() => send(input)}
        inputRef={(el) => (composerRef.current = el)}
        uploadsEnabled={config.uploadsEnabled}
        attachment={attachment}
        onPickFile={(file) => void onPickFile(file)}
        onRemoveAttachment={removeAttachment}
      />
      <div class="chaty-footer">Powered by chaty</div>
    </div>
  );
}

// ---- helpers (module scope; not re-created per render) ------------------
function applyTheme(brandColor: string): void {
  const root = document.documentElement;
  root.style.setProperty("--chaty-brand", brandColor);
  root.style.setProperty("--chaty-on-brand", contrastText(brandColor));
}

function postToParent(type: string, payload?: Record<string, unknown>): void {
  try {
    window.parent?.postMessage(widgetMessage(type, payload), "*");
  } catch {
    /* ignore */
  }
}
