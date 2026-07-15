/**
 * §5 Cloud Translation v2 REST — plain fetch, no SDK. Key via
 * GOOGLE_TRANSLATE_API_KEY (env only; NEVER logged). Batch ≤128 strings/call
 * (v2 limit; also our §5 cost-control batch bound). format=text so HTML in
 * descriptions is not entity-mangled. Fail SOFT: any HTTP/parse error returns
 * null and the caller skips this cycle (the nightly sweep retries).
 */
const ENDPOINT = "https://translation.googleapis.com/language/translate/v2";
export const TRANSLATE_BATCH_MAX = 128;

export async function googleTranslateBatch(
  texts: readonly string[],
  targetLocale: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string[] | null> {
  if (texts.length === 0) return [];
  if (texts.length > TRANSLATE_BATCH_MAX) {
    throw new Error(`googleTranslateBatch: at most ${TRANSLATE_BATCH_MAX} strings per call`);
  }
  try {
    const res = await fetchImpl(`${ENDPOINT}?key=${encodeURIComponent(apiKey)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ q: texts, target: targetLocale.split("-")[0], format: "text" }),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      data?: { translations?: Array<{ translatedText?: string }> };
    };
    const rows = body.data?.translations;
    if (!Array.isArray(rows) || rows.length !== texts.length) return null;
    return rows.map((r) => r.translatedText ?? "");
  } catch {
    return null;
  }
}
