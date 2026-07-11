/**
 * The public widget config the iframe app consumes from GET /v1/widget/config.
 * This MIRRORS the frozen server contract (@/lib/widget PublicWidgetConfig); the
 * app validates the wire body defensively so a malformed/legacy response can
 * never crash the UI — it degrades to the same platform defaults the server uses.
 */
export type LauncherPosition = "bottom-right" | "bottom-left";

export interface PublicWidgetConfig {
  name: string;
  brandColor: string;
  welcomeMessage: string;
  aiDisclosure: boolean;
  disclosureText: string;
  suggestedQuestions: string[];
  launcherPosition: LauncherPosition;
  locale?: string;
  /** §14.3 show the image-attach affordance only when the server says uploads are on. */
  uploadsEnabled: boolean;
}

/** Must match @/lib/widget WIDGET_DEFAULTS. */
export const CONFIG_DEFAULTS = {
  name: "Chat",
  brandColor: "#4f46e5",
  welcomeMessage: "Hi! How can I help you today?",
  aiDisclosure: true,
  disclosureText: "You're chatting with an AI assistant.",
  launcherPosition: "bottom-right" as LauncherPosition,
} as const;

const HEX_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const MAX_QUESTIONS = 3;
const MAX_QUESTION_LEN = 80;

function str(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const t = value.trim();
  return t === "" ? null : t;
}

/**
 * Defensive projection of the raw /v1/widget/config JSON into a guaranteed-valid
 * PublicWidgetConfig. Total: every field falls back to its default. The server
 * already does this, but the app must never trust the wire.
 */
export function coerceConfig(raw: unknown): PublicWidgetConfig {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;

  const brandRaw = str(o["brandColor"])?.toLowerCase();
  const brandColor = brandRaw && HEX_RE.test(brandRaw) ? brandRaw : CONFIG_DEFAULTS.brandColor;

  const questions = Array.isArray(o["suggestedQuestions"])
    ? o["suggestedQuestions"]
        .map((q) => str(q))
        .filter((q): q is string => q !== null)
        .map((q) => q.slice(0, MAX_QUESTION_LEN))
        .slice(0, MAX_QUESTIONS)
    : [];

  const config: PublicWidgetConfig = {
    name: str(o["name"]) ?? CONFIG_DEFAULTS.name,
    brandColor,
    welcomeMessage: str(o["welcomeMessage"]) ?? CONFIG_DEFAULTS.welcomeMessage,
    aiDisclosure: typeof o["aiDisclosure"] === "boolean" ? o["aiDisclosure"] : CONFIG_DEFAULTS.aiDisclosure,
    disclosureText: str(o["disclosureText"]) ?? CONFIG_DEFAULTS.disclosureText,
    suggestedQuestions: questions,
    launcherPosition: o["launcherPosition"] === "bottom-left" ? "bottom-left" : CONFIG_DEFAULTS.launcherPosition,
    uploadsEnabled: o["uploadsEnabled"] === true,
  };

  const locale = str(o["locale"]);
  if (locale) config.locale = locale;
  return config;
}

/**
 * Choose a readable on-brand text color (black/white) for text placed ON the
 * brand color, via the WCAG relative-luminance rule. Pure — used for the header.
 */
export function contrastText(hex: string): "#ffffff" | "#111111" {
  const c = hex.replace("#", "");
  const full = c.length === 3 ? c.split("").map((x) => x + x).join("") : c;
  const r = parseInt(full.slice(0, 2), 16) / 255;
  const g = parseInt(full.slice(2, 4), 16) / 255;
  const b = parseInt(full.slice(4, 6), 16) / 255;
  const lin = (v: number) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const L = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  return L > 0.5 ? "#111111" : "#ffffff";
}
