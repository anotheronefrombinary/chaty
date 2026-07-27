/**
 * Injectable Meta Graph API port for the SP1 Embedded-Signup CONNECT flow
 * (docs/superpowers/specs/2026-07-27-meta-whatsapp-sp1-connect-design.md §4,
 * §10). Everything the connect flow needs from Graph — code exchange,
 * long-lived token exchange, listing a user's managed Pages, resolving a
 * Page's linked Instagram account, `subscribed_apps` for Pages and WABAs, and
 * WhatsApp phone registration — goes through this ONE injectable interface so
 * meta-connect.ts / whatsapp/signup.ts / token-refresh.ts (Tasks 4-6) are
 * fully unit-testable against MockMetaGraphClient below, with no live
 * credential and no network.
 *
 * NAMING COLLISION (read before wiring this into the barrel): this file's
 * `MetaGraphClient` is a DIFFERENT, wider interface than the send-only
 * `MetaGraphClient` already exported by ./messenger/meta.ts (re-exported into
 * the @chaty/core barrel via channels/index.ts -> ./messenger/index). Do NOT
 * add `export * from "./meta-graph"` to channels/index.ts — verified via a
 * standalone tsc repro that it throws TS2308 (ambiguous duplicate
 * `MetaGraphClient` export). This task's own Step 3b instead adds a
 * TARGETED named re-export (`export { HttpMetaGraphClient, MetaGraphError,
 * MockMetaGraphClient, type MetaGraphClient, ... } from "./meta-graph";`) —
 * an explicit named export always wins over an ambiguous star-export, so
 * `MetaGraphClient` resolves to THIS interface everywhere `@chaty/core` is
 * the import source, with no rename needed.
 *
 * Every HTTP call carries a caller-supplied token (page/user/WABA) ONLY as a
 * request-scoped `Authorization: Bearer` header — never in the URL, never in
 * a thrown error message, never logged (mirrors HttpWhatsAppGraphClient /
 * HttpTelegramBotClient). The code-exchange endpoints (`exchangeCode`,
 * `getLongLivedToken`) are the one documented exception: Graph's
 * `/oauth/access_token` takes `client_secret`/`code` as query params by
 * design (verify vs Graph {version} at build) — this module still never logs
 * the constructed URL.
 *
 * Timeout follows the embeddings/litellm.ts pattern: `AbortSignal.timeout`
 * passed straight into the fetch init.
 */
import { META_GRAPH_BASE, metaAppSecret, metaGraphVersion } from "./messenger/meta";

/** Default per-request abort timeout (connect-flow calls, not bulk). */
export const DEFAULT_META_GRAPH_TIMEOUT_MS = 20_000;

/** Minimal fetch shape so tests inject a fake without DOM lib types (mirrors WhatsAppFetchLike/FetchLike). */
export type MetaFetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

/** Raised for any Graph call failure. `message`/`code`/`subcode` never contain a token. */
export class MetaGraphError extends Error {
  readonly code?: number;
  readonly subcode?: number;

  constructor(message: string, opts: { code?: number; subcode?: number } = {}) {
    super(message);
    this.name = "MetaGraphError";
    if (opts.code !== undefined) this.code = opts.code;
    if (opts.subcode !== undefined) this.subcode = opts.subcode;
  }
}

/**
 * The injectable Graph port the SP1 connect flow depends on (LOCKED CONTRACT
 * names/shapes — Tasks 4-6 call these verbatim).
 */
export interface MetaGraphClient {
  /** Exchange the Embedded-Signup short-lived `code` for a user access token. */
  exchangeCode(code: string): Promise<{ accessToken: string; expiresInSec?: number }>;
  /** Exchange a short-lived token for Meta's long-lived (~60d) token. */
  getLongLivedToken(shortToken: string): Promise<{ accessToken: string; expiresInSec?: number }>;
  /** List the Pages the user granted, each with its own Page access token. */
  listManagedPages(
    userToken: string,
  ): Promise<Array<{ pageId: string; name: string; pageAccessToken: string }>>;
  /** Resolve the Page's linked Instagram Professional account, if any. */
  getPageInstagram(pageId: string, pageToken: string): Promise<{ igId: string } | null>;
  /** Subscribe this app to the Page's messaging webhooks — mandatory or no webhooks arrive. */
  subscribePageApp(pageId: string, pageToken: string): Promise<void>;
  /** Unsubscribe on disconnect. */
  unsubscribePageApp(pageId: string, pageToken: string): Promise<void>;
  /** Register the WhatsApp phone number (Cloud API two-step verification PIN). */
  waRegisterPhone(phoneNumberId: string, token: string, pin: string): Promise<void>;
  /** Subscribe this app to the WABA's webhooks — mandatory or no webhooks arrive. */
  subscribeWabaApp(wabaId: string, token: string): Promise<void>;
  /** Unsubscribe on disconnect. */
  unsubscribeWabaApp(wabaId: string, token: string): Promise<void>;
}

export interface HttpMetaGraphClientOptions {
  /** Meta App ID (client_id) for the code/token exchange. Falls back to env.META_APP_ID. */
  appId?: string;
  /** Meta App Secret (client_secret) — never logged. Falls back to metaAppSecret(env) (env.META_APP_SECRET). */
  appSecret?: string;
  /** default META_GRAPH_BASE (https://graph.facebook.com). */
  baseUrl?: string;
  /** default metaGraphVersion(env) — reads env.META_GRAPH_VERSION, else "v21.0". */
  graphVersion?: string;
  /** injected for tests; defaults to global fetch. */
  fetchImpl?: MetaFetchLike;
  /** default DEFAULT_META_GRAPH_TIMEOUT_MS. */
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
}

/** Shape of every Graph response field this client reads, across all 9 calls. */
interface GraphResponse {
  error?: { message?: string; code?: number; error_subcode?: number; type?: string };
  success?: boolean;
  access_token?: string;
  expires_in?: number;
  data?: Array<{ id?: string; name?: string; access_token?: string }>;
  instagram_business_account?: { id?: string };
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function buildQuery(query?: Record<string, string>): string {
  if (!query) return "";
  const qs = new URLSearchParams(query).toString();
  return qs ? `?${qs}` : "";
}

export class HttpMetaGraphClient implements MetaGraphClient {
  private readonly baseUrl: string;
  private readonly version: string;
  private readonly fetchImpl: MetaFetchLike;
  private readonly timeoutMs: number;
  private readonly appId: string | undefined;
  private readonly appSecret: string | undefined;

  constructor(opts: HttpMetaGraphClientOptions = {}) {
    const env = opts.env ?? process.env;
    this.baseUrl = (opts.baseUrl ?? META_GRAPH_BASE).replace(/\/+$/, "");
    this.version = opts.graphVersion ?? metaGraphVersion(env);
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as MetaFetchLike);
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_META_GRAPH_TIMEOUT_MS;
    const appId = opts.appId ?? env.META_APP_ID?.trim();
    this.appId = appId ? appId : undefined;
    this.appSecret = opts.appSecret ?? metaAppSecret(env) ?? undefined;
  }

  private appCreds(): { appId: string; appSecret: string } {
    if (!this.appId || !this.appSecret) {
      throw new MetaGraphError("META_APP_ID / META_APP_SECRET not configured — cannot exchange a code/token");
    }
    return { appId: this.appId, appSecret: this.appSecret };
  }

  private async request(
    method: string,
    path: string,
    opts: { query?: Record<string, string>; body?: Record<string, unknown>; token?: string } = {},
  ): Promise<GraphResponse> {
    const url = `${this.baseUrl}/${this.version}${path}${buildQuery(opts.query)}`;
    const headers: Record<string, string> = { "content-type": "application/json" };
    // The token is a request-scoped Authorization header only — NEVER the URL, NEVER logged.
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;

    // Important fix (SP1 review): `res.text()` used to run OUTSIDE this
    // try/catch, so a body-read failure (e.g. a dropped connection mid-body)
    // threw a raw, non-MetaGraphError — breaking the class's own contract
    // ("HttpMetaGraphClient only ever throws MetaGraphError", see module
    // doc). Both the fetch call AND the body read now share one try/catch so
    // that invariant actually holds. No other behavior changes: `ok`/`status`
    // are captured before the read so the post-catch logic below is untouched.
    let ok: boolean;
    let status: number;
    let raw: string;
    try {
      const res = await this.fetchImpl(url, {
        method,
        headers,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      ok = res.ok;
      status = res.status;
      raw = await res.text();
    } catch (err) {
      throw new MetaGraphError(`meta graph request failed: ${errText(err)}`);
    }

    let parsed: GraphResponse = {};
    try {
      parsed = raw ? (JSON.parse(raw) as GraphResponse) : {};
    } catch {
      /* non-JSON body */
    }
    if (!ok || parsed.error) {
      throw new MetaGraphError(parsed.error?.message ?? `HTTP ${status}`, {
        ...(parsed.error?.code !== undefined ? { code: parsed.error.code } : {}),
        ...(parsed.error?.error_subcode !== undefined ? { subcode: parsed.error.error_subcode } : {}),
      });
    }
    if (parsed.success === false) {
      throw new MetaGraphError("meta graph request reported success:false");
    }
    return parsed;
  }

  async exchangeCode(code: string): Promise<{ accessToken: string; expiresInSec?: number }> {
    const { appId, appSecret } = this.appCreds();
    // verify vs Graph {version} at build — the Embedded-Signup JS-SDK code exchange endpoint/response.
    const json = await this.request("GET", "/oauth/access_token", {
      query: { client_id: appId, client_secret: appSecret, code },
    });
    const accessToken = json.access_token;
    if (!accessToken) throw new MetaGraphError("code exchange returned no access_token");
    return json.expires_in !== undefined ? { accessToken, expiresInSec: json.expires_in } : { accessToken };
  }

  async getLongLivedToken(shortToken: string): Promise<{ accessToken: string; expiresInSec?: number }> {
    const { appId, appSecret } = this.appCreds();
    const json = await this.request("GET", "/oauth/access_token", {
      query: {
        grant_type: "fb_exchange_token",
        client_id: appId,
        client_secret: appSecret,
        fb_exchange_token: shortToken,
      },
    });
    const accessToken = json.access_token;
    if (!accessToken) throw new MetaGraphError("long-lived token exchange returned no access_token");
    return json.expires_in !== undefined ? { accessToken, expiresInSec: json.expires_in } : { accessToken };
  }

  async listManagedPages(
    userToken: string,
  ): Promise<Array<{ pageId: string; name: string; pageAccessToken: string }>> {
    const json = await this.request("GET", "/me/accounts", { token: userToken });
    const rows = json.data ?? [];
    const out: Array<{ pageId: string; name: string; pageAccessToken: string }> = [];
    for (const row of rows) {
      if (!row.id || !row.access_token) continue;
      out.push({ pageId: row.id, name: row.name ?? "", pageAccessToken: row.access_token });
    }
    return out;
  }

  async getPageInstagram(pageId: string, pageToken: string): Promise<{ igId: string } | null> {
    const json = await this.request("GET", `/${encodeURIComponent(pageId)}`, {
      query: { fields: "instagram_business_account" },
      token: pageToken,
    });
    const igId = json.instagram_business_account?.id;
    return igId ? { igId } : null;
  }

  async subscribePageApp(pageId: string, pageToken: string): Promise<void> {
    // subscribed_fields (C12): verify vs Graph {version} at build — the exact
    // field list Meta requires for Messenger + IG messaging. IG DMs ride the
    // linked Page's own subscription (design §3/C12) — there is no separate
    // IG subscribe call.
    await this.request("POST", `/${encodeURIComponent(pageId)}/subscribed_apps`, {
      query: {
        subscribed_fields: "messages,messaging_postbacks,messaging_optins,message_deliveries,message_reads",
      },
      token: pageToken,
    });
  }

  async unsubscribePageApp(pageId: string, pageToken: string): Promise<void> {
    await this.request("DELETE", `/${encodeURIComponent(pageId)}/subscribed_apps`, { token: pageToken });
  }

  async waRegisterPhone(phoneNumberId: string, token: string, pin: string): Promise<void> {
    await this.request("POST", `/${encodeURIComponent(phoneNumberId)}/register`, {
      body: { messaging_product: "whatsapp", pin },
      token,
    });
  }

  async subscribeWabaApp(wabaId: string, token: string): Promise<void> {
    // subscribed_fields (C12): verify vs Graph {version} at build.
    await this.request("POST", `/${encodeURIComponent(wabaId)}/subscribed_apps`, {
      query: { subscribed_fields: "messages" },
      token,
    });
  }

  async unsubscribeWabaApp(wabaId: string, token: string): Promise<void> {
    await this.request("DELETE", `/${encodeURIComponent(wabaId)}/subscribed_apps`, { token });
  }
}

// ---------------------------------------------------------------------------
// MockMetaGraphClient — for Tasks 4-6's unit tests (no network, no live creds).
// C2 (SHARED CONTRACT v2): constructed as `new MockMetaGraphClient(overrides?)`
// — no fixture-array config object. Every method has a safe built-in default
// (empty list / null / no-op); passing a same-named function in `overrides`
// replaces just that method. `.calls` is ALWAYS populated, for both
// default and overridden methods, so every task's tests can assert
// invocation the same way regardless of whether they configured that call.
// ---------------------------------------------------------------------------

export type MetaGraphMethod = keyof MetaGraphClient;

export interface MetaGraphCallLog {
  method: MetaGraphMethod;
  args: unknown[];
}

/**
 * A scriptable, recording MetaGraphClient double (C2). Pass `overrides` to
 * replace any subset of the 9 methods with a custom implementation (e.g. to
 * return specific pages, or fail conditionally on an argument). Pass
 * `failOn: { method, error }` to make the FIRST call to that method throw
 * `error` — a one-shot trigger, so a SECOND call to the same method (e.g. the
 * second Page in a multi-Page signup) proceeds normally via its override/
 * default. This one-shot design is what makes per-endpoint failure-isolation
 * tests possible (C7/C8: "fail exactly one of two", not "fail every call").
 */
export class MockMetaGraphClient implements MetaGraphClient {
  readonly calls: MetaGraphCallLog[] = [];
  private readonly overrides: Partial<MetaGraphClient>;
  private readonly failOn: { method: MetaGraphMethod; error: MetaGraphError } | undefined;
  private failOnFired = false;

  constructor(
    overrides: Partial<MetaGraphClient> & { failOn?: { method: MetaGraphMethod; error: MetaGraphError } } = {},
  ) {
    const { failOn, ...rest } = overrides;
    this.overrides = rest;
    this.failOn = failOn;
  }

  /** Record the call, then throw once if `failOn` targets this method. */
  private touch(method: MetaGraphMethod, args: unknown[]): void {
    this.calls.push({ method, args });
    if (this.failOn && this.failOn.method === method && !this.failOnFired) {
      this.failOnFired = true;
      throw this.failOn.error;
    }
  }

  async exchangeCode(code: string): Promise<{ accessToken: string; expiresInSec?: number }> {
    this.touch("exchangeCode", [code]);
    return this.overrides.exchangeCode ? this.overrides.exchangeCode(code) : { accessToken: "mock-user-token" };
  }

  async getLongLivedToken(shortToken: string): Promise<{ accessToken: string; expiresInSec?: number }> {
    this.touch("getLongLivedToken", [shortToken]);
    return this.overrides.getLongLivedToken
      ? this.overrides.getLongLivedToken(shortToken)
      : { accessToken: "mock-long-lived-token" };
  }

  async listManagedPages(
    userToken: string,
  ): Promise<Array<{ pageId: string; name: string; pageAccessToken: string }>> {
    this.touch("listManagedPages", [userToken]);
    return this.overrides.listManagedPages ? this.overrides.listManagedPages(userToken) : [];
  }

  async getPageInstagram(pageId: string, pageToken: string): Promise<{ igId: string } | null> {
    this.touch("getPageInstagram", [pageId, pageToken]);
    return this.overrides.getPageInstagram ? this.overrides.getPageInstagram(pageId, pageToken) : null;
  }

  async subscribePageApp(pageId: string, pageToken: string): Promise<void> {
    this.touch("subscribePageApp", [pageId, pageToken]);
    if (this.overrides.subscribePageApp) await this.overrides.subscribePageApp(pageId, pageToken);
  }

  async unsubscribePageApp(pageId: string, pageToken: string): Promise<void> {
    this.touch("unsubscribePageApp", [pageId, pageToken]);
    if (this.overrides.unsubscribePageApp) await this.overrides.unsubscribePageApp(pageId, pageToken);
  }

  async waRegisterPhone(phoneNumberId: string, token: string, pin: string): Promise<void> {
    this.touch("waRegisterPhone", [phoneNumberId, token, pin]);
    if (this.overrides.waRegisterPhone) await this.overrides.waRegisterPhone(phoneNumberId, token, pin);
  }

  async subscribeWabaApp(wabaId: string, token: string): Promise<void> {
    this.touch("subscribeWabaApp", [wabaId, token]);
    if (this.overrides.subscribeWabaApp) await this.overrides.subscribeWabaApp(wabaId, token);
  }

  async unsubscribeWabaApp(wabaId: string, token: string): Promise<void> {
    this.touch("unsubscribeWabaApp", [wabaId, token]);
    if (this.overrides.unsubscribeWabaApp) await this.overrides.unsubscribeWabaApp(wabaId, token);
  }
}
