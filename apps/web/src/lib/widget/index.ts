/**
 * @/lib/widget — the public widget-config projection, the settings write path,
 * and the embed-snippet source of truth (SPEC §6, §8, §14.3, §15.2, §15.3).
 *
 * Consumed by:
 *   - app/v1/widget/config/route.ts        (public GET, key-authed)
 *   - app/api/admin/widget-settings/route  (admin GET/PUT, session-authed)
 * and exported for tests.
 */
export {
  resolveWidgetConfig,
  readStoredDomains,
  WIDGET_DEFAULTS,
  WIDGET_SETTINGS_KEYS,
  HEX_COLOR_RE,
  MAX_SUGGESTED_QUESTIONS,
  MAX_SUGGESTED_QUESTION_LEN,
  type PublicWidgetConfig,
  type LauncherPosition,
} from "./config";
export {
  widgetSettingsSchema,
  buildSettingsPatch,
  writeWidgetSettings,
  type WidgetSettingsPatch,
} from "./settings";
export {
  buildEmbedInfo,
  embedSnippet,
  embedScriptUrl,
  widgetIframeUrl,
  widgetAppBaseUrl,
  type EmbedInfo,
} from "./embed";
export {
  handleWidgetConfig,
  widgetConfigCorsPreflight,
  WIDGET_CONFIG_CORS,
} from "./endpoint";
