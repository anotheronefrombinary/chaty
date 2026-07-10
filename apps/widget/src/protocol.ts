/**
 * The postMessage protocol shared by the embed loader (parent page, vanilla TS)
 * and the iframe chat app (Preact). Kept in ONE tiny, dependency-free module so
 * the two sides can never drift. embed.ts inlines it into dist/embed.js; the app
 * bundles it into dist/w. (SPEC §8 — "keep all chat logic inside the iframe";
 * the parent only owns the launcher + iframe frame and the resize/unread relay.)
 */

/** Stamped on every message so each side ignores unrelated window messages. */
export const WIDGET_MESSAGE_SOURCE = "chaty-widget";

/** iframe → parent messages. */
export const FROM_APP = {
  /** App mounted and listening; carries the resolved theme so the launcher can match. */
  ready: "chaty:ready",
  /** Tenant config resolved — launcher position + brand color for the parent launcher. */
  config: "chaty:config",
  /** Desired panel height in CSS px (parent clamps to the viewport). */
  resize: "chaty:resize",
  /** Unread reply count while the panel is closed (launcher badge). */
  unread: "chaty:unread",
  /** The in-iframe close affordance was used — parent should close the panel. */
  requestClose: "chaty:request-close",
} as const;

/** parent → iframe messages. */
export const TO_APP = {
  /** Panel opened — app focuses the composer and clears unread. */
  open: "chaty:open",
  /** Panel closed. */
  close: "chaty:close",
} as const;

export type FromAppType = (typeof FROM_APP)[keyof typeof FROM_APP];
export type ToAppType = (typeof TO_APP)[keyof typeof TO_APP];

/** A message envelope. `type` is one of the FROM_APP / TO_APP values. */
export interface WidgetMessage {
  source: typeof WIDGET_MESSAGE_SOURCE;
  type: string;
  [key: string]: unknown;
}

/** Build a well-formed, source-stamped envelope. */
export function widgetMessage(type: string, payload?: Record<string, unknown>): WidgetMessage {
  return { source: WIDGET_MESSAGE_SOURCE, type, ...(payload ?? {}) };
}

/** True only for our own envelopes — cheap spoof guard before trusting a message. */
export function isWidgetMessage(data: unknown): data is WidgetMessage {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { source?: unknown }).source === WIDGET_MESSAGE_SOURCE &&
    typeof (data as { type?: unknown }).type === "string"
  );
}
