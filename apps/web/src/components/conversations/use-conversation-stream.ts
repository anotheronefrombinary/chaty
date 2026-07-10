"use client";

import * as React from "react";

/**
 * Subscribe the admin conversation view to the §11.4 persistent takeover channel
 * (GET /v1/stream?conversation=…). The admin rides the better-auth session
 * cookie — same-origin EventSource sends it automatically, no bearer needed.
 *
 * The stream frames named `message` and `status` SSE events (see
 * @/lib/inbox/channel); we use them purely as a WAKE hint and re-read the
 * authoritative transcript via react-query, so a dropped notification can never
 * drop a human's message. `from=latest` means the server won't replay the whole
 * history on connect (we already fetched it) — only genuinely new events wake us.
 * EventSource auto-reconnects with Last-Event-ID, so resume is handled for free.
 */
export function useConversationStream(
  conversationId: string | null,
  enabled: boolean,
  onWake: () => void,
): { connected: boolean } {
  const [connected, setConnected] = React.useState(false);
  const onWakeRef = React.useRef(onWake);
  React.useEffect(() => {
    onWakeRef.current = onWake;
  });

  React.useEffect(() => {
    setConnected(false);
    if (!enabled || !conversationId) return;
    if (typeof window === "undefined" || typeof EventSource === "undefined") return;

    const url = `/v1/stream?conversation=${encodeURIComponent(conversationId)}&from=latest`;
    let es: EventSource;
    try {
      es = new EventSource(url);
    } catch {
      return;
    }

    const wake = () => onWakeRef.current();
    const open = () => setConnected(true);
    const fail = () => setConnected(false);

    es.addEventListener("open", open);
    es.addEventListener("message", wake);
    es.addEventListener("status", wake);
    es.addEventListener("error", fail);

    return () => {
      es.removeEventListener("open", open);
      es.removeEventListener("message", wake);
      es.removeEventListener("status", wake);
      es.removeEventListener("error", fail);
      es.close();
      setConnected(false);
    };
  }, [conversationId, enabled]);

  return { connected };
}
