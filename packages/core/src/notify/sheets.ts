/**
 * Google Sheets client (SPEC §11.3 "Google Sheets sync"). The company shares a
 * spreadsheet with our service account's email; we append a row per order and
 * update the status cell on changes. A full OAuth sheet-picker is a later
 * upgrade (§11.3) — this is the service-account path.
 *
 * CREDENTIAL-GATED: `resolveSheetsApi` returns null when GOOGLE_SA_JSON is empty,
 * so the notifier degrades to a loud no-op with no live calls (same posture as
 * the Telegram bot token / Stripe key). Auth is a self-signed RS256 JWT
 * (google service-account flow) exchanged for an access token — no
 * google-auth-library dependency, just node:crypto. Best-effort: never throws
 * into the reply/admin path.
 *
 * Fixed row layout (columns A..H), so the status cell is always column C:
 *   A order_id · B created_at · C status · D total · E currency ·
 *   F customer · G phone · H items
 */
import { createSign } from "node:crypto";
import type { FetchLike } from "./telegram";

/** The fixed order-row schema. `STATUS_COL` is the cell we update on change. */
export const SHEET_HEADERS = [
  "Order ID",
  "Created",
  "Status",
  "Total",
  "Currency",
  "Customer",
  "Phone",
  "Items",
] as const;
export const STATUS_COL = "C"; // column of the Status header above
export const ID_COL = "A"; // column of the Order ID header
export const DEFAULT_SHEET_NAME = "Orders";

export interface OrderRowInput {
  orderId: string;
  createdAt: string;
  status: string;
  total: string;
  currency: string;
  customer: string;
  phone: string;
  items: string;
}

/** One order → the A..H cell values, in header order. */
export function orderRowValues(input: OrderRowInput): string[] {
  return [
    input.orderId,
    input.createdAt,
    input.status,
    input.total,
    input.currency,
    input.customer,
    input.phone,
    input.items,
  ];
}

// ---------------------------------------------------------------------------
// The port
// ---------------------------------------------------------------------------

export interface SheetsApi {
  /** Append one row to the sheet's table; returns the written A1 range if known. */
  appendRow(
    spreadsheetId: string,
    sheetName: string,
    values: string[],
  ): Promise<{ ok: boolean; updatedRange?: string; error?: string }>;
  /** Read a column/range as rows of strings (for locating an order's row). */
  readValues(
    spreadsheetId: string,
    range: string,
  ): Promise<{ ok: boolean; values: string[][]; error?: string }>;
  /** Overwrite a single range (the status cell). */
  updateValues(
    spreadsheetId: string,
    range: string,
    values: string[][],
  ): Promise<{ ok: boolean; error?: string }>;
}

// ---------------------------------------------------------------------------
// Service account
// ---------------------------------------------------------------------------

export interface ServiceAccount {
  clientEmail: string;
  privateKey: string;
}

/** Parse GOOGLE_SA_JSON → {clientEmail, privateKey}; null on missing/malformed. */
export function parseServiceAccount(
  env: Record<string, string | undefined> = process.env,
): ServiceAccount | null {
  const raw = env.GOOGLE_SA_JSON?.trim();
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as { client_email?: unknown; private_key?: unknown };
    const clientEmail = typeof obj.client_email === "string" ? obj.client_email : "";
    const privateKey = typeof obj.private_key === "string" ? obj.private_key : "";
    if (!clientEmail || !privateKey) return null;
    return { clientEmail, privateKey };
  } catch {
    return null;
  }
}

/** The email the tenant must share their spreadsheet with (admin UI display). */
export function sheetsServiceAccountEmail(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  return parseServiceAccount(env)?.clientEmail;
}

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SHEETS_BASE = "https://sheets.googleapis.com/v4/spreadsheets";
const SCOPE = "https://www.googleapis.com/auth/spreadsheets";

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

/** Sign the service-account assertion JWT (RS256) for the token exchange. */
export function signServiceAccountJwt(sa: ServiceAccount, nowSec: number): string {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({
      iss: sa.clientEmail,
      scope: SCOPE,
      aud: TOKEN_URL,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  );
  const signingInput = `${header}.${claims}`;
  const signature = createSign("RSA-SHA256")
    .update(signingInput)
    .sign(sa.privateKey, "base64url");
  return `${signingInput}.${signature}`;
}

// ---------------------------------------------------------------------------
// HttpSheetsApi — real transport (credential-gated)
// ---------------------------------------------------------------------------

export interface HttpSheetsApiOptions {
  serviceAccount: ServiceAccount;
  fetchImpl?: FetchLike;
  /** clock injection for tests. */
  now?: () => number;
}

export class HttpSheetsApi implements SheetsApi {
  private readonly sa: ServiceAccount;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private token: { value: string; expiresAt: number } | null = null;

  constructor(opts: HttpSheetsApiOptions) {
    this.sa = opts.serviceAccount;
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    this.now = opts.now ?? (() => Date.now());
  }

  /** Cached bearer token; refreshes ~1min before expiry. */
  private async accessToken(): Promise<string> {
    const nowMs = this.now();
    if (this.token && this.token.expiresAt - 60_000 > nowMs) return this.token.value;
    const jwt = signServiceAccountJwt(this.sa, Math.floor(nowMs / 1000));
    const res = await this.fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: jwt,
      }).toString(),
    });
    const raw = await res.text();
    const parsed = JSON.parse(raw) as { access_token?: string; expires_in?: number };
    if (!res.ok || !parsed.access_token) {
      throw new Error(`google token exchange failed (HTTP ${res.status})`);
    }
    this.token = {
      value: parsed.access_token,
      expiresAt: nowMs + (parsed.expires_in ?? 3600) * 1000,
    };
    return this.token.value;
  }

  private async authed(
    method: string,
    url: string,
    body?: unknown,
  ): Promise<{ ok: boolean; status: number; json: unknown; error?: string }> {
    try {
      const token = await this.accessToken();
      const res = await this.fetchImpl(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: body === undefined ? "" : JSON.stringify(body),
      });
      const raw = await res.text();
      let json: unknown = {};
      try {
        json = raw ? JSON.parse(raw) : {};
      } catch {
        /* non-JSON */
      }
      if (!res.ok) {
        const err = (json as { error?: { message?: string } })?.error?.message;
        return { ok: false, status: res.status, json, error: err ?? `HTTP ${res.status}` };
      }
      return { ok: true, status: res.status, json };
    } catch (err) {
      return { ok: false, status: 0, json: {}, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async appendRow(
    spreadsheetId: string,
    sheetName: string,
    values: string[],
  ): Promise<{ ok: boolean; updatedRange?: string; error?: string }> {
    const range = encodeURIComponent(`${sheetName}!A1`);
    const url =
      `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}/values/${range}:append` +
      `?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;
    const res = await this.authed("POST", url, { values: [values] });
    if (!res.ok) return { ok: false, ...(res.error ? { error: res.error } : {}) };
    const updatedRange = (res.json as { updates?: { updatedRange?: string } })?.updates?.updatedRange;
    return { ok: true, ...(updatedRange ? { updatedRange } : {}) };
  }

  async readValues(
    spreadsheetId: string,
    range: string,
  ): Promise<{ ok: boolean; values: string[][]; error?: string }> {
    const url = `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`;
    const res = await this.authed("GET", url);
    if (!res.ok) return { ok: false, values: [], ...(res.error ? { error: res.error } : {}) };
    const values = (res.json as { values?: string[][] })?.values ?? [];
    return { ok: true, values };
  }

  async updateValues(
    spreadsheetId: string,
    range: string,
    values: string[][],
  ): Promise<{ ok: boolean; error?: string }> {
    const url =
      `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}` +
      `?valueInputOption=USER_ENTERED`;
    const res = await this.authed("PUT", url, { values });
    return res.ok ? { ok: true } : { ok: false, ...(res.error ? { error: res.error } : {}) };
  }
}

/** Real Sheets client, or null when GOOGLE_SA_JSON is unset/malformed. */
export function resolveSheetsApi(
  env: Record<string, string | undefined> = process.env,
  fetchImpl?: FetchLike,
): SheetsApi | null {
  const sa = parseServiceAccount(env);
  if (!sa) return null;
  return new HttpSheetsApi({ serviceAccount: sa, ...(fetchImpl ? { fetchImpl } : {}) });
}

/**
 * Locate an order's 1-based row in the sheet by its id (column A), then return
 * the status cell's A1 range (e.g. "Orders!C7"). null when the order isn't in
 * the sheet yet (append-then-update ordering, or a manually-cleared row).
 */
export async function findStatusCell(
  api: SheetsApi,
  spreadsheetId: string,
  sheetName: string,
  orderId: string,
): Promise<string | null> {
  const read = await api.readValues(spreadsheetId, `${sheetName}!${ID_COL}:${ID_COL}`);
  if (!read.ok) return null;
  const rowIndex = read.values.findIndex((r) => (r[0] ?? "") === orderId);
  if (rowIndex < 0) return null;
  return `${sheetName}!${STATUS_COL}${rowIndex + 1}`;
}
