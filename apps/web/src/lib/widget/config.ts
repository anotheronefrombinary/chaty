/**
 * Public widget configuration shape + defensive read (SPEC §6, §8, §14.3, §15.3).
 *
 * `resolveWidgetConfig` projects the tenant's freeform `settings` jsonb into the
 * exact, non-secret JSON the widget frontend consumes from GET /v1/widget/config.
 * It is DELIBERATELY defensive: two admin routes write into `settings`
 * (this one + /api/admin/agent-settings, which allows up to 6 questions / 200
 * chars), and older rows may hold anything, so every field is validated on read
 * and falls back to a sane default rather than trusting the stored blob. NO
 * secret (litellm_key, public_key, credit_balance, model override) is ever read
 * here — only the appearance/behavior keys below.
 *
 * Settings keys are snake_case to match the rest of the tenant-settings surface
 * (@chaty/core TenantSettings: welcome_message, tone, …; agent-settings:
 * suggested_questions, allowed_domains, ai_disclosure). The OUTPUT is camelCase,
 * which is the frozen widget contract (SPEC §6).
 */

export type LauncherPosition = "bottom-right" | "bottom-left";

/** Snake_case keys this module reads from / writes to tenants.settings. */
export const WIDGET_SETTINGS_KEYS = {
  brandColor: "brand_color",
  welcomeMessage: "welcome_message",
  suggestedQuestions: "suggested_questions",
  aiDisclosure: "ai_disclosure",
  disclosureText: "disclosure_text",
  launcherPosition: "launcher_position",
  allowedDomains: "allowed_domains",
  locale: "locale",
  /** §14.3 per-tenant image-upload toggle (default on when the platform bucket is set). */
  imageUploads: "image_uploads_enabled",
} as const;

/** The public config the widget frontend renders (SPEC §6 / §15.3). */
export interface PublicWidgetConfig {
  name: string;
  brandColor: string;
  welcomeMessage: string;
  aiDisclosure: boolean;
  disclosureText: string;
  suggestedQuestions: string[];
  launcherPosition: LauncherPosition;
  locale?: string;
  /**
   * §14.3 image uploads: present + true only when the platform bucket is
   * configured AND the tenant hasn't turned it off. Omitted (falsy) otherwise —
   * the composer shows the attach button only when this is true.
   */
  uploadsEnabled?: boolean;
}

/** The per-tenant image-upload toggle (§14.3). Default on; only an explicit false disables. */
export function readUploadsToggle(settings: Record<string, unknown> | null | undefined): boolean {
  return settings?.[WIDGET_SETTINGS_KEYS.imageUploads] !== false;
}

/** Sane platform defaults — used whenever a tenant hasn't set a field. */
export const WIDGET_DEFAULTS = {
  brandColor: "#4f46e5",
  welcomeMessage: "Hi! How can I help you today?",
  aiDisclosure: true, // §14.3: AI disclosure defaults ON
  disclosureText: "You're chatting with an AI assistant.",
  launcherPosition: "bottom-right" as LauncherPosition,
} as const;

/** #rgb or #rrggbb, case-insensitive. The single source of truth for both read + write. */
export const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/;

/** §15.3 shows three starter chips; the widget never renders more. */
export const MAX_SUGGESTED_QUESTIONS = 3;
export const MAX_SUGGESTED_QUESTION_LEN = 80;

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Project a tenant name + its settings blob into the public widget config.
 * Pure and total: any malformed field silently becomes its default, so the
 * public endpoint can never 500 on a weird settings value.
 */
export function resolveWidgetConfig(
  name: string,
  settings: Record<string, unknown> | null | undefined,
  opts?: { uploadsEnabled?: boolean },
): PublicWidgetConfig {
  const s = settings ?? {};

  const brandRaw = nonEmptyString(s[WIDGET_SETTINGS_KEYS.brandColor])?.toLowerCase();
  const brandColor = brandRaw && HEX_COLOR_RE.test(brandRaw) ? brandRaw : WIDGET_DEFAULTS.brandColor;

  const welcomeMessage =
    nonEmptyString(s[WIDGET_SETTINGS_KEYS.welcomeMessage]) ?? WIDGET_DEFAULTS.welcomeMessage;

  const aiDisclosureRaw = s[WIDGET_SETTINGS_KEYS.aiDisclosure];
  const aiDisclosure =
    typeof aiDisclosureRaw === "boolean" ? aiDisclosureRaw : WIDGET_DEFAULTS.aiDisclosure;

  const disclosureText =
    nonEmptyString(s[WIDGET_SETTINGS_KEYS.disclosureText]) ?? WIDGET_DEFAULTS.disclosureText;

  const questionsRaw = s[WIDGET_SETTINGS_KEYS.suggestedQuestions];
  const suggestedQuestions = Array.isArray(questionsRaw)
    ? questionsRaw
        .map((q) => nonEmptyString(q))
        .filter((q): q is string => q !== null)
        .map((q) => q.slice(0, MAX_SUGGESTED_QUESTION_LEN))
        .slice(0, MAX_SUGGESTED_QUESTIONS)
    : [];

  const launcherPosition: LauncherPosition =
    s[WIDGET_SETTINGS_KEYS.launcherPosition] === "bottom-left"
      ? "bottom-left"
      : WIDGET_DEFAULTS.launcherPosition;

  const config: PublicWidgetConfig = {
    name,
    brandColor,
    welcomeMessage,
    aiDisclosure,
    disclosureText,
    suggestedQuestions,
    launcherPosition,
  };

  const locale = nonEmptyString(s[WIDGET_SETTINGS_KEYS.locale]);
  if (locale) config.locale = locale;

  // Only surface the flag when uploads are actually available — absent (not
  // `false`) otherwise, so callers/tests treat it exactly like `locale`.
  if (opts?.uploadsEnabled) config.uploadsEnabled = true;

  return config;
}

/** The stored allowed-domains list (admin view only — NOT part of the public config). */
export function readStoredDomains(settings: Record<string, unknown> | null | undefined): string[] {
  const raw = settings?.[WIDGET_SETTINGS_KEYS.allowedDomains];
  if (!Array.isArray(raw)) return [];
  return raw
    .map((d) => nonEmptyString(d))
    .filter((d): d is string => d !== null);
}
