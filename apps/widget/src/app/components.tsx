/**
 * Presentational Preact components for the chat UI (SPEC §15.3). Dumb where
 * possible — state lives in App.tsx / the reducer. Accessible: dialog labelling,
 * aria-live streaming region, focusable chips/cards, keyboard send.
 */
import { type VNode } from "preact";
import { useRef, useState } from "preact/hooks";
import type { PublicWidgetConfig } from "./config";
import type { ChatMessage } from "./state";
import type { ProductCard } from "./sse";
import { UPLOAD_ACCEPT, type ComposerAttachment } from "./upload";

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).slice(0, 2);
  const s = parts.map((p) => p[0] ?? "").join("");
  return (s || "C").toUpperCase();
}

export function Header(props: { config: PublicWidgetConfig; onClose: () => void }): VNode {
  const { config, onClose } = props;
  return (
    <header class="chaty-header">
      <div class="chaty-header-row">
        <div class="chaty-avatar" aria-hidden="true">
          {initials(config.name)}
        </div>
        <h1 class="chaty-title">{config.name}</h1>
        <button type="button" class="chaty-close" aria-label="Close chat" onClick={onClose}>
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <path
              fill="currentColor"
              d="M18.3 5.71 12 12.01l-6.3-6.3-1.4 1.41 6.29 6.3-6.3 6.3 1.41 1.4 6.3-6.29 6.3 6.3 1.4-1.41-6.29-6.3 6.3-6.3z"
            />
          </svg>
        </button>
      </div>
      {config.aiDisclosure && (
        <p class="chaty-disclosure">
          <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">
            <path
              fill="currentColor"
              d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 15h-2v-6h2v6zm0-8h-2V7h2v2z"
            />
          </svg>
          <span>{config.disclosureText}</span>
        </p>
      )}
    </header>
  );
}

function TypingDots(): VNode {
  return (
    <span class="chaty-typing" aria-label="Assistant is typing">
      <i /> <i /> <i />
    </span>
  );
}

export function ProductCards(props: { cards: ProductCard[] }): VNode {
  return (
    <div class="chaty-cards" role="list">
      {props.cards.map((c) => {
        const price = c.fromPrice ? `${c.currency ? c.currency + " " : ""}${c.fromPrice}`.trim() : null;
        const inner = (
          <>
            {c.image ? (
              <img class="chaty-card-img" src={c.image} alt="" loading="lazy" />
            ) : (
              <div class="chaty-card-img" aria-hidden="true" />
            )}
            <div class="chaty-card-body">
              <div class="chaty-card-name">{c.name}</div>
              {price && (
                <div class="chaty-card-price">
                  from <b>{price}</b>
                </div>
              )}
            </div>
          </>
        );
        return c.url ? (
          <a class="chaty-card" role="listitem" href={c.url} target="_blank" rel="noopener noreferrer" key={c.id}>
            {inner}
          </a>
        ) : (
          <div class="chaty-card" role="listitem" key={c.id}>
            {inner}
          </div>
        );
      })}
    </div>
  );
}

export function MessageBubble(props: { message: ChatMessage }): VNode {
  const m = props.message;
  const showTyping = m.role === "assistant" && m.streaming && m.text === "";
  return (
    <>
      <div
        class={`chaty-msg ${m.role} ${m.variant !== "normal" ? m.variant : ""}`.trim()}
        aria-live={m.role === "assistant" && m.streaming ? "polite" : undefined}
      >
        {m.image && <img class="chaty-msg-image" src={m.image} alt="Attached image" />}
        {showTyping ? <TypingDots /> : m.text}
      </div>
      {m.products.length > 0 && <ProductCards cards={m.products} />}
    </>
  );
}

export function Chips(props: {
  questions: string[];
  disabled: boolean;
  onPick: (q: string) => void;
}): VNode | null {
  if (props.questions.length === 0) return null;
  return (
    <div class="chaty-chips">
      {props.questions.map((q) => (
        <button
          type="button"
          class="chaty-chip"
          key={q}
          disabled={props.disabled}
          onClick={() => props.onPick(q)}
        >
          {q}
        </button>
      ))}
    </div>
  );
}

export function ContactForm(props: {
  sent: boolean;
  error: string | null;
  onSubmit: (data: { email: string; phone: string; message: string }) => void;
}): VNode {
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [message, setMessage] = useState("");
  const [localErr, setLocalErr] = useState<string | null>(null);

  if (props.sent) {
    return (
      <div class="chaty-contact">
        <p class="chaty-sent">Thanks! The team has your details and will get back to you soon.</p>
      </div>
    );
  }

  function submit(e: Event): void {
    e.preventDefault();
    if (email.trim() === "" && phone.trim() === "") {
      setLocalErr("Please add an email or a phone number so we can reach you.");
      return;
    }
    setLocalErr(null);
    props.onSubmit({ email: email.trim(), phone: phone.trim(), message: message.trim() });
  }

  return (
    <form class="chaty-contact" onSubmit={submit} noValidate>
      <h3>Leave your details</h3>
      <p>Share a contact and the team will follow up.</p>
      <div class="chaty-field">
        <label for="chaty-email">Email</label>
        <input
          id="chaty-email"
          class="chaty-input"
          type="email"
          autocomplete="email"
          value={email}
          onInput={(e) => setEmail((e.target as HTMLInputElement).value)}
          placeholder="you@example.com"
        />
      </div>
      <div class="chaty-field">
        <label for="chaty-phone">Phone</label>
        <input
          id="chaty-phone"
          class="chaty-input"
          type="tel"
          autocomplete="tel"
          value={phone}
          onInput={(e) => setPhone((e.target as HTMLInputElement).value)}
          placeholder="+1 555 000 0000"
        />
      </div>
      <div class="chaty-field">
        <label for="chaty-note">Message (optional)</label>
        <textarea
          id="chaty-note"
          class="chaty-textarea"
          value={message}
          onInput={(e) => setMessage((e.target as HTMLTextAreaElement).value)}
          placeholder="How can we help?"
        />
      </div>
      {(localErr || props.error) && <div class="chaty-error">{localErr ?? props.error}</div>}
      <button type="submit" class="chaty-btn">
        Send my details
      </button>
    </form>
  );
}

export function Composer(props: {
  value: string;
  disabled: boolean;
  placeholder: string;
  onInput: (v: string) => void;
  onSend: () => void;
  inputRef: (el: HTMLTextAreaElement | null) => void;
  /** §14.3 image uploads — shown only when the tenant/platform enable it. */
  uploadsEnabled: boolean;
  attachment: ComposerAttachment | null;
  onPickFile: (file: File) => void;
  onRemoveAttachment: () => void;
}): VNode {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const att = props.attachment;
  const uploading = att?.status === "uploading";
  const ready = att?.status === "ready";
  // Send when there is text OR a fully-uploaded image; never mid-upload.
  const canSend = !props.disabled && !uploading && (props.value.trim() !== "" || ready);

  function onKeyDown(e: KeyboardEvent): void {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (canSend) props.onSend();
    }
  }

  function onFileChange(e: Event): void {
    const target = e.target as HTMLInputElement;
    const file = target.files?.[0];
    // Reset so re-picking the same file after a remove still fires onChange.
    target.value = "";
    if (file) props.onPickFile(file);
  }

  return (
    <div class="chaty-composer-wrap">
      {att && (
        <div class={`chaty-attach ${att.status}`} role="status">
          {att.previewUrl && <img class="chaty-attach-thumb" src={att.previewUrl} alt="Attachment preview" />}
          <span class="chaty-attach-label">
            {uploading ? "Uploading…" : att.status === "error" ? (att.message ?? "Upload failed") : "Image ready"}
          </span>
          <button
            type="button"
            class="chaty-attach-remove"
            aria-label="Remove attachment"
            onClick={props.onRemoveAttachment}
          >
            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
              <path
                fill="currentColor"
                d="M18.3 5.71 12 12.01l-6.3-6.3-1.4 1.41 6.29 6.3-6.3 6.3 1.41 1.4 6.3-6.29 6.3 6.3 1.4-1.41-6.29-6.3 6.3-6.3z"
              />
            </svg>
          </button>
        </div>
      )}
      <div class="chaty-composer">
        {props.uploadsEnabled && (
          <>
            <input
              ref={fileRef}
              type="file"
              class="chaty-file-input"
              accept={UPLOAD_ACCEPT}
              onChange={onFileChange}
            />
            <button
              type="button"
              class="chaty-attach-btn"
              aria-label="Attach an image"
              title="Attach an image"
              disabled={props.disabled || att !== null}
              onClick={() => fileRef.current?.click()}
            >
              <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
                <path
                  fill="currentColor"
                  d="M16.5 6v11.5a4 4 0 0 1-8 0V5a2.5 2.5 0 0 1 5 0v10.5a1 1 0 0 1-2 0V6H10v9.5a2.5 2.5 0 0 0 5 0V5a4 4 0 0 0-8 0v12.5a5.5 5.5 0 0 0 11 0V6h-1.5z"
                />
              </svg>
            </button>
          </>
        )}
        <textarea
          ref={props.inputRef}
          rows={1}
          value={props.value}
          placeholder={props.placeholder}
          aria-label="Type your message"
          onInput={(e) => props.onInput((e.target as HTMLTextAreaElement).value)}
          onKeyDown={onKeyDown}
        />
        <button
          type="button"
          class="chaty-send"
          aria-label="Send message"
          disabled={!canSend}
          onClick={props.onSend}
        >
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <path fill="currentColor" d="M3.4 20.4 21 12 3.4 3.6 3 10l12 2-12 2z" />
          </svg>
        </button>
      </div>
    </div>
  );
}
