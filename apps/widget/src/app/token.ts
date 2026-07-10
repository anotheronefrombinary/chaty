/**
 * Anon-token lifecycle for the widget (SPEC §8, §14.1 step 0, §17.2). The signed
 * anonToken is minted at POST /v1/anon-token and persisted in localStorage. On
 * expiry we RENEW (POST with the old token) which preserves the anonId server-
 * side — so returning-customer identity/memory (§14.3) survives — and fall back
 * to a fresh mint only if renewal is rejected.
 *
 * Pure and injectable: `fetchFn` and `store` are passed in so the whole flow is
 * unit-testable with no browser and no network.
 */

export interface TokenStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

export interface TokenDeps {
  fetchFn: typeof fetch;
  /** Base origin for the API; "" means same-origin (the app is served by the app). */
  baseUrl: string;
  publicKey: string;
  store: TokenStore;
}

/** Per-tenant storage key — a page may host widgets for different keys. */
export function tokenKey(publicKey: string): string {
  return `chaty.anon.${publicKey}`;
}

interface MintResponse {
  anonToken?: unknown;
}

async function mint(
  deps: TokenDeps,
  body: Record<string, unknown>,
): Promise<string | null> {
  let res: Response;
  try {
    res = await deps.fetchFn(`${deps.baseUrl}/v1/anon-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publicKey: deps.publicKey, ...body }),
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  let json: MintResponse;
  try {
    json = (await res.json()) as MintResponse;
  } catch {
    return null;
  }
  return typeof json.anonToken === "string" && json.anonToken !== "" ? json.anonToken : null;
}

/**
 * Return a usable anonToken, minting a fresh one only if none is stored. A
 * stored token is returned as-is (optimistic); if it has actually expired, the
 * chat call gets `bad_token` and the caller invokes {@link remintAnonToken}.
 */
export async function ensureAnonToken(deps: TokenDeps): Promise<string | null> {
  const key = tokenKey(deps.publicKey);
  const existing = deps.store.get(key);
  if (existing) return existing;
  const fresh = await mint(deps, {});
  if (fresh) deps.store.set(key, fresh);
  return fresh;
}

/**
 * Force a new token after a `bad_token`: try RENEWAL with the stored token first
 * (preserves anonId, no Turnstile — §17.2), then a fresh mint. Persists the new
 * token. Returns null if the server refuses both (e.g., Turnstile required).
 */
export async function remintAnonToken(deps: TokenDeps): Promise<string | null> {
  const key = tokenKey(deps.publicKey);
  const stored = deps.store.get(key);

  if (stored) {
    const renewed = await mint(deps, { anonToken: stored });
    if (renewed) {
      deps.store.set(key, renewed);
      return renewed;
    }
  }

  const fresh = await mint(deps, {});
  if (fresh) {
    deps.store.set(key, fresh);
    return fresh;
  }
  // Give up cleanly: drop the dead token so the next load mints anew.
  deps.store.remove(key);
  return null;
}
