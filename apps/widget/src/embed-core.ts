/**
 * Pure, DOM-free helpers for the embed loader (dist/embed.js). Every branch that
 * is worth a test lives here so the loader itself (embed.ts) is a thin wiring
 * layer over these functions and the browser APIs. No imports except the shared
 * protocol types — this file is inlined into the <30 KB loader bundle.
 */
import { FROM_APP, isWidgetMessage, type WidgetMessage } from "./protocol";

export type LauncherPosition = "bottom-right" | "bottom-left";

/** Build-time app origin, replaced by Vite `define`. Fallback for exotic embeds. */
declare const __CHATY_APP_URL__: string;

/** Minimal read surface — lets tests pass a plain object instead of a real element. */
export interface AttrSource {
  getAttribute(name: string): string | null;
}

/** The tenant's public key from the loader `<script data-key="pk_...">`. */
export function readPublicKey(script: AttrSource | null | undefined): string | null {
  const raw = script?.getAttribute("data-key");
  const key = raw?.trim();
  return key ? key : null;
}

/** Optional `data-position` override on the script tag (instant, pre-config launcher side). */
export function readPositionAttr(script: AttrSource | null | undefined): LauncherPosition | null {
  return normalizePosition(script?.getAttribute("data-position"));
}

/** Optional `data-color` override on the script tag (instant, pre-config launcher color). */
export function readColorAttr(script: AttrSource | null | undefined): string | null {
  const raw = script?.getAttribute("data-color")?.trim().toLowerCase();
  return raw && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/.test(raw) ? raw : null;
}

/**
 * Optional `data-app-url` override on the script tag: force the iframe/app origin
 * (e.g. a locally-served loader pointed at the live app, per the demo page).
 * Returns the normalized origin, or null if absent/invalid.
 */
export function readAppUrlAttr(script: AttrSource | null | undefined): string | null {
  const raw = script?.getAttribute("data-app-url")?.trim();
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

/** Coerce an arbitrary value to a valid launcher position, or null. */
export function normalizePosition(value: unknown): LauncherPosition | null {
  return value === "bottom-left" || value === "bottom-right" ? value : null;
}

/**
 * The app origin to point the iframe at. The loader is served from
 * `${APP_URL}/widget/embed.js`, so its OWN origin is the app origin — the most
 * portable source (works behind any CDN/domain). Falls back to the build-time
 * define, then a hard default.
 */
export function computeAppOrigin(scriptSrc: string | null | undefined, buildTimeUrl?: string): string {
  if (scriptSrc) {
    try {
      return new URL(scriptSrc).origin;
    } catch {
      /* fall through */
    }
  }
  const fallback = buildTimeUrl ?? (typeof __CHATY_APP_URL__ === "string" ? __CHATY_APP_URL__ : "");
  return fallback.replace(/\/+$/, "");
}

/** `${origin}/w?key=pk_...` — the iframe app URL (matches @/lib/widget widgetIframeUrl). */
export function buildIframeSrc(origin: string, publicKey: string): string {
  return `${origin}/w?key=${encodeURIComponent(publicKey)}`;
}

/** Anchor CSS for the fixed launcher/panel, honoring the tenant's side. */
export function anchorStyle(position: LauncherPosition): { left: string; right: string } {
  return position === "bottom-left"
    ? { left: "16px", right: "auto" }
    : { left: "auto", right: "16px" };
}

/** Clamp an app-requested panel height to something that fits the viewport. */
export function clampPanelHeight(
  desired: number,
  viewportHeight: number,
  opts: { min?: number; max?: number; margin?: number } = {},
): number {
  const min = opts.min ?? 360;
  const max = opts.max ?? 640;
  const margin = opts.margin ?? 96;
  const fits = Math.max(0, viewportHeight - margin);
  // Panel height lives in [min, max]; on a short viewport the ceiling drops to
  // `min` (CSS scroll handles the overflow) rather than ignoring the constraint.
  const ceiling = Math.min(max, Math.max(min, fits));
  if (!Number.isFinite(desired)) return min;
  return Math.max(min, Math.min(ceiling, Math.round(desired)));
}

/** True when a window `message` event genuinely came from OUR iframe app. */
export function isTrustedAppMessage(
  event: { data: unknown; origin: string; source: unknown },
  iframeWindow: unknown,
  appOrigin: string,
): event is { data: WidgetMessage; origin: string; source: unknown } {
  if (event.source !== iframeWindow) return false;
  // Same-origin embeds report the app origin; be lenient only on the source check
  // above (which is unspoofable) but still require our envelope shape.
  if (appOrigin && event.origin !== appOrigin && event.origin !== "null") return false;
  return isWidgetMessage(event.data);
}

/** A decoded instruction from the app, ready for the loader to act on. */
export type AppInstruction =
  | { kind: "ready"; position: LauncherPosition | null; brandColor: string | null }
  | { kind: "config"; position: LauncherPosition | null; brandColor: string | null }
  | { kind: "resize"; height: number }
  | { kind: "unread"; count: number }
  | { kind: "requestClose" }
  | { kind: "ignore" };

/** Map a trusted app message to a normalized instruction (pure — unit tested). */
export function interpretAppMessage(msg: WidgetMessage): AppInstruction {
  switch (msg.type) {
    case FROM_APP.ready:
      return {
        kind: "ready",
        position: normalizePosition(msg["launcherPosition"]),
        brandColor: asHexColor(msg["brandColor"]),
      };
    case FROM_APP.config:
      return {
        kind: "config",
        position: normalizePosition(msg["launcherPosition"]),
        brandColor: asHexColor(msg["brandColor"]),
      };
    case FROM_APP.resize:
      return { kind: "resize", height: asFiniteNumber(msg["height"], 0) };
    case FROM_APP.unread:
      return { kind: "unread", count: Math.max(0, Math.floor(asFiniteNumber(msg["count"], 0))) };
    case FROM_APP.requestClose:
      return { kind: "requestClose" };
    default:
      return { kind: "ignore" };
  }
}

function asFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asHexColor(value: unknown): string | null {
  return typeof value === "string" && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value.trim())
    ? value.trim().toLowerCase()
    : null;
}
