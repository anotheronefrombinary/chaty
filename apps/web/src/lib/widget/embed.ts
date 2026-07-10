/**
 * The embed snippet — the single source of truth for the widget's install code
 * and its two same-origin URLs (SPEC §8). The settings UI "copy embed code"
 * button and the onboarding "send to my developer" email both render THIS, so
 * the loader URL, the iframe URL, and the frontend agree by construction.
 *
 * Final contract (served by nginx from apps/widget/dist, same origin as the app):
 *   - loader script : `${NEXT_PUBLIC_APP_URL}/widget/embed.js`  (<script data-key>)
 *   - iframe app    : `${NEXT_PUBLIC_APP_URL}/w?key=pk_...`
 *
 * embed.js injects the floating launcher + an iframe pointing at /w?key=…; the
 * iframe app fetches /v1/widget/config?key=… and streams /v1/chat.
 */

/** Deployment fallback: chaty.ge is the live app origin (CLAUDE.md / MEMORY). */
const DEFAULT_APP_URL = "https://app.chaty.ge";

export interface EmbedInfo {
  publicKey: string;
  /** `${base}/widget/embed.js` — the loader `<script src>`. */
  scriptUrl: string;
  /** `${base}/w?key=pk_...` — the iframe app the loader mounts. */
  iframeUrl: string;
  /** The exact one-line `<script>` tag to paste into a site's HTML. */
  snippet: string;
}

/** App origin from NEXT_PUBLIC_APP_URL, trailing slashes stripped. */
export function widgetAppBaseUrl(env: Record<string, string | undefined> = process.env): string {
  const raw = env.NEXT_PUBLIC_APP_URL?.trim();
  const base = raw && raw !== "" ? raw : DEFAULT_APP_URL;
  return base.replace(/\/+$/, "");
}

export function embedScriptUrl(env?: Record<string, string | undefined>): string {
  return `${widgetAppBaseUrl(env)}/widget/embed.js`;
}

export function widgetIframeUrl(
  publicKey: string,
  env?: Record<string, string | undefined>,
): string {
  return `${widgetAppBaseUrl(env)}/w?key=${encodeURIComponent(publicKey)}`;
}

/**
 * The install `<script>` tag for a tenant. `publicKey` is server-controlled and
 * matches `pk_[A-Za-z0-9_]+` (no HTML-special chars), so it is safe unescaped
 * inside the double-quoted attribute.
 */
export function embedSnippet(
  publicKey: string,
  env?: Record<string, string | undefined>,
): string {
  return `<script src="${embedScriptUrl(env)}" data-key="${publicKey}" async></script>`;
}

/** Everything the settings UI / onboarding needs to render the install section. */
export function buildEmbedInfo(
  publicKey: string,
  env?: Record<string, string | undefined>,
): EmbedInfo {
  return {
    publicKey,
    scriptUrl: embedScriptUrl(env),
    iframeUrl: widgetIframeUrl(publicKey, env),
    snippet: embedSnippet(publicKey, env),
  };
}
