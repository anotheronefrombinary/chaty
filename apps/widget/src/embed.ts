/**
 * chaty embed loader — the single <script> a client pastes on their site
 * (SPEC §8). Vanilla TS, no Preact, no external requests except creating the
 * iframe. Built to `dist/embed.js` (IIFE, <30 KB). Responsibilities, and nothing
 * more (all chat logic lives inside the iframe):
 *
 *   1. read `data-key` from its own <script> tag,
 *   2. inject a floating launcher button + a lazily-created iframe pointing at
 *      `${appOrigin}/w?key=<publicKey>` (appOrigin = the loader's own origin),
 *   3. own open/close, an unread badge, and the postMessage resize/theme relay,
 *   4. be idempotent (a second copy of the tag is a no-op).
 *
 * The loader is intentionally dumb about tenant config: it renders a neutral
 * launcher immediately, then the iframe app posts back the resolved launcher
 * position + brand color (chaty:ready / chaty:config) so the button matches.
 */
import {
  anchorStyle,
  buildIframeSrc,
  clampPanelHeight,
  computeAppOrigin,
  interpretAppMessage,
  isTrustedAppMessage,
  normalizePosition,
  readAppUrlAttr,
  readColorAttr,
  readPositionAttr,
  readPublicKey,
  type LauncherPosition,
} from "./embed-core";
import { TO_APP, widgetMessage } from "./protocol";

const INSTALL_FLAG = "__chatyWidgetInstalled";
const ROOT_ID = "chaty-widget-root";
const DEFAULT_BRAND = "#4f46e5";

interface BootDeps {
  /** Explicit key (tests / programmatic embeds). Defaults to the script's data-key. */
  publicKey?: string;
  /** Explicit script element; defaults to document.currentScript. */
  script?: (Element & { src?: string }) | null;
}

interface WidgetInstance {
  open(): void;
  close(): void;
  isOpen(): boolean;
  destroy(): void;
}

const BUBBLE_ICON =
  '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true" focusable="false">' +
  '<path fill="currentColor" d="M12 3C6.98 3 3 6.58 3 11c0 2.42 1.2 4.57 3.1 6.02V21l3.5-1.94c.76.16 1.57.24 2.4.24 5.02 0 9-3.58 9-8.3S17.02 3 12 3z"/></svg>';
const CLOSE_ICON =
  '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false">' +
  '<path fill="currentColor" d="M18.3 5.71 12 12.01l-6.3-6.3-1.4 1.41 6.29 6.3-6.3 6.3 1.41 1.4 6.3-6.29 6.3 6.3 1.4-1.41-6.29-6.3 6.3-6.3z"/></svg>';

function css(brand: string): string {
  return `
#${ROOT_ID}{position:fixed;bottom:16px;z-index:2147483000;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
#${ROOT_ID} *{box-sizing:border-box}
#${ROOT_ID} .chaty-launcher{width:60px;height:60px;border-radius:50%;border:none;cursor:pointer;color:#fff;background:var(--chaty-brand,${brand});box-shadow:0 6px 20px rgba(0,0,0,.22);display:flex;align-items:center;justify-content:center;transition:transform .15s ease,box-shadow .15s ease;position:relative;padding:0}
#${ROOT_ID} .chaty-launcher:hover{transform:scale(1.06)}
#${ROOT_ID} .chaty-launcher:focus-visible{outline:3px solid rgba(0,0,0,.35);outline-offset:2px}
#${ROOT_ID} .chaty-badge{position:absolute;top:-2px;right:-2px;min-width:20px;height:20px;padding:0 5px;border-radius:10px;background:#ef4444;color:#fff;font-size:12px;line-height:20px;font-weight:600;text-align:center;display:none}
#${ROOT_ID}[data-unread="true"] .chaty-badge{display:block}
#${ROOT_ID} .chaty-panel{position:absolute;bottom:74px;width:384px;max-width:calc(100vw - 32px);height:min(640px,calc(100vh - 112px));border-radius:16px;overflow:hidden;background:#fff;box-shadow:0 12px 40px rgba(0,0,0,.28);opacity:0;transform:translateY(12px) scale(.98);pointer-events:none;transition:opacity .18s ease,transform .18s ease}
#${ROOT_ID}[data-open="true"] .chaty-panel{opacity:1;transform:translateY(0) scale(1);pointer-events:auto}
#${ROOT_ID} .chaty-frame{width:100%;height:100%;border:0;display:block;background:#fff}
@media (max-width:480px){#${ROOT_ID} .chaty-panel{width:calc(100vw - 24px);height:min(80vh,calc(100vh - 96px))}}
@media (prefers-reduced-motion:reduce){#${ROOT_ID} .chaty-launcher,#${ROOT_ID} .chaty-panel{transition:none}}`;
}

/**
 * Mount the widget. Exported for tests, which pass a fake `win`/`doc`. The
 * real entry point (bottom of file) calls this with the live globals.
 */
export function boot(
  win: Window & { [INSTALL_FLAG]?: boolean },
  doc: Document,
  deps: BootDeps = {},
): WidgetInstance | null {
  // Idempotency: a second copy of the snippet on the page is a silent no-op.
  if (win[INSTALL_FLAG]) return null;

  const script = deps.script ?? (doc.currentScript as (Element & { src?: string }) | null);
  const publicKey = deps.publicKey ?? readPublicKey(script);
  if (!publicKey) {
    // Nothing to render without a key; don't set the flag so a correct later
    // tag can still install.
    try {
      console.warn("[chaty] widget not started: missing data-key on the embed <script>.");
    } catch {
      /* ignore */
    }
    return null;
  }
  win[INSTALL_FLAG] = true;

  const appOrigin = readAppUrlAttr(script) ?? computeAppOrigin(script?.src ?? null);
  const iframeSrc = buildIframeSrc(appOrigin, publicKey);

  let position: LauncherPosition = readPositionAttr(script) ?? "bottom-right";
  let brand = readColorAttr(script) ?? DEFAULT_BRAND;

  // ---- DOM scaffolding ----------------------------------------------------
  const style = doc.createElement("style");
  style.setAttribute("data-chaty", "");
  style.textContent = css(brand);
  (doc.head ?? doc.documentElement).appendChild(style);

  const root = doc.createElement("div");
  root.id = ROOT_ID;
  root.setAttribute("data-open", "false");
  root.setAttribute("data-unread", "false");
  root.style.setProperty("--chaty-brand", brand);

  const launcher = doc.createElement("button");
  launcher.type = "button";
  launcher.className = "chaty-launcher";
  launcher.setAttribute("aria-label", "Open chat");
  launcher.setAttribute("aria-haspopup", "dialog");
  launcher.setAttribute("aria-expanded", "false");
  launcher.innerHTML = BUBBLE_ICON + '<span class="chaty-badge" aria-hidden="true"></span>';

  const panel = doc.createElement("div");
  panel.className = "chaty-panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Chat window");

  root.appendChild(panel);
  root.appendChild(launcher);
  (doc.body ?? doc.documentElement).appendChild(root);

  const badge = launcher.querySelector(".chaty-badge") as HTMLElement | null;

  function applyPosition(pos: LauncherPosition): void {
    position = pos;
    const a = anchorStyle(pos);
    root.style.left = a.left;
    root.style.right = a.right;
  }
  applyPosition(position);

  function applyBrand(color: string): void {
    brand = color;
    root.style.setProperty("--chaty-brand", color);
  }

  // ---- iframe (created lazily on first open) ------------------------------
  let iframe: HTMLIFrameElement | null = null;
  function ensureFrame(): HTMLIFrameElement {
    if (iframe) return iframe;
    const f = doc.createElement("iframe");
    f.className = "chaty-frame";
    f.title = "Chat";
    f.setAttribute("allow", "clipboard-write");
    f.src = iframeSrc;
    panel.appendChild(f);
    iframe = f;
    return f;
  }

  function postToApp(type: string, payload?: Record<string, unknown>): void {
    const target = iframe?.contentWindow;
    if (!target) return;
    try {
      target.postMessage(widgetMessage(type, payload), appOrigin || "*");
    } catch {
      /* cross-origin post can throw during teardown — ignore */
    }
  }

  let open = false;
  let unread = 0;

  function setUnread(count: number): void {
    unread = Math.max(0, count);
    if (badge) badge.textContent = unread > 9 ? "9+" : String(unread);
    root.setAttribute("data-unread", unread > 0 ? "true" : "false");
  }

  function openPanel(): void {
    ensureFrame();
    open = true;
    root.setAttribute("data-open", "true");
    launcher.setAttribute("aria-label", "Close chat");
    launcher.setAttribute("aria-expanded", "true");
    launcher.innerHTML = CLOSE_ICON + '<span class="chaty-badge" aria-hidden="true"></span>';
    setUnread(0);
    postToApp(TO_APP.open);
  }

  function closePanel(): void {
    open = false;
    root.setAttribute("data-open", "false");
    launcher.setAttribute("aria-label", "Open chat");
    launcher.setAttribute("aria-expanded", "false");
    launcher.innerHTML = BUBBLE_ICON + '<span class="chaty-badge" aria-hidden="true"></span>';
    postToApp(TO_APP.close);
  }

  function toggle(): void {
    if (open) closePanel();
    else openPanel();
  }

  launcher.addEventListener("click", toggle);

  // ---- inbound app messages (resize / theme / unread / close) -------------
  function onMessage(event: MessageEvent): void {
    if (!iframe || !isTrustedAppMessage(event, iframe.contentWindow, appOrigin)) return;
    const instr = interpretAppMessage(event.data);
    switch (instr.kind) {
      case "ready":
      case "config":
        if (instr.position) applyPosition(instr.position);
        if (instr.brandColor) applyBrand(instr.brandColor);
        break;
      case "resize": {
        const h = clampPanelHeight(instr.height, win.innerHeight || 720);
        panel.style.height = `${h}px`;
        break;
      }
      case "unread":
        if (!open) setUnread(instr.count);
        break;
      case "requestClose":
        closePanel();
        break;
      default:
        break;
    }
  }
  win.addEventListener("message", onMessage as EventListener);

  return {
    open: openPanel,
    close: closePanel,
    isOpen: () => open,
    destroy() {
      win.removeEventListener("message", onMessage as EventListener);
      root.remove();
      style.remove();
      win[INSTALL_FLAG] = false;
    },
  };
}

// Re-export the pure helpers so tests can import everything from the entry.
export { normalizePosition };

// ---- live entry: run only in a real browser (guarded so import-for-test is safe) ----
if (typeof document !== "undefined" && typeof window !== "undefined") {
  try {
    boot(window as Window & { [INSTALL_FLAG]?: boolean }, document);
  } catch (err) {
    try {
      console.error("[chaty] widget failed to start", err);
    } catch {
      /* ignore */
    }
  }
}
