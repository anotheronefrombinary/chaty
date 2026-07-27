/**
 * WhatsApp Embedded Signup — CONNECT completion (SP1; design doc
 * docs/superpowers/specs/2026-07-27-meta-whatsapp-sp1-connect-design.md
 * §4/§6/§9, SHARED CONTRACT v2 C6).
 *
 * The admin's WhatsApp Embedded Signup JS SDK flow returns a short-lived `code`
 * plus the `waba_id` / `phone_number_id` the tenant selected. This module
 * completes that flow SERVER-SIDE (the app secret lives behind the injected
 * MetaGraphClient, never here):
 *   (1) exchange the code for an access token (`client.exchangeCode`);
 *   (2) register the phone number on the WhatsApp Cloud API with a fresh
 *       two-step-verification PIN (`client.waRegisterPhone`) — required before
 *       the number can send/receive;
 *   (3) subscribe the app to the WABA (`client.subscribeWabaApp`) — without
 *       this call NO webhooks ever arrive for this number (design doc §3).
 *
 * C6 — the returned ConnectedEndpoint's `expiresAt` is ALWAYS `null`. The
 * WhatsApp Embedded-Signup access token this exchange produces is not a
 * per-token-expiring credential in the sense the refresh sweep (Task 6) can
 * act on; needs_reauth (C8, a Graph 190 on the sweep or a future send) is the
 * real lifecycle signal here, not a refresh-by-expiry loop. `expiresInSec` on
 * `client.exchangeCode`'s result is deliberately never read for this purpose.
 *
 * PURE — no DB, no direct HTTP. All Graph calls go through the injectable
 * MetaGraphClient (../meta-graph, Task 3) so this is fully unit-testable with
 * a mock. The caller (the connect web route) persists the returned
 * ConnectedEndpoint via connections.ts's upsertChannelConnection inside
 * withTenant — that DB write does NOT happen here.
 *
 * FAIL CLOSED: this function does not catch anything. A rejected
 * waRegisterPhone or subscribeWabaApp call propagates as a rejected promise —
 * there is only ONE endpoint here (unlike Task 4's multi-Page fan-out), so
 * there is no "other endpoint" to isolate a failure from; the route (Task 8)
 * maps the rejection to its own `{ok:false}` result. Never a silent partial
 * success with no working webhook.
 */
import { randomInt } from "node:crypto";
import type { ConnectedEndpoint } from "../connections";
import type { MetaGraphClient } from "../meta-graph";

export interface CompleteWhatsAppConnectInput {
  /** Short-lived code returned by the WhatsApp Embedded Signup JS SDK. */
  code: string;
  /** The WABA (WhatsApp Business Account) id the tenant selected in the SDK flow. */
  wabaId: string;
  /** The phone_number_id the tenant selected in the SDK flow — becomes external_ref. */
  phoneNumberId: string;
}

/**
 * A fresh 6-digit two-step-verification PIN for POST /{phone-number-id}/register.
 * Embedded Signup does not surface an existing PIN, so connect mints a new one
 * per registration (the Cloud API accepts re-registering a number with a new
 * PIN — it resets 2FA on that number). Used only for this call; never
 * persisted, never logged.
 */
export function generateWhatsAppRegistrationPin(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

/**
 * Complete a WhatsApp Embedded Signup connect: exchange the code, register the
 * phone number, subscribe the app to the WABA, and return the one
 * ConnectedEndpoint the caller persists as channel_connections(platform="whatsapp").
 */
export async function completeWhatsAppConnect(
  client: MetaGraphClient,
  input: CompleteWhatsAppConnectInput,
): Promise<ConnectedEndpoint> {
  const code = input.code.trim();
  const wabaId = input.wabaId.trim();
  const phoneNumberId = input.phoneNumberId.trim();
  if (!code || !wabaId || !phoneNumberId) {
    throw new Error("completeWhatsAppConnect: code, wabaId, and phoneNumberId are all required");
  }

  // C6: expiresInSec is deliberately never read — see module doc.
  const { accessToken } = await client.exchangeCode(code);

  const pin = generateWhatsAppRegistrationPin();
  await client.waRegisterPhone(phoneNumberId, accessToken, pin);

  // Mandatory — without this call no inbound webhooks ever arrive (design §3).
  await client.subscribeWabaApp(wabaId, accessToken);

  return {
    platform: "whatsapp",
    externalRef: phoneNumberId,
    credentials: { accessToken, phoneNumberId },
    expiresAt: null,
    metadata: { wabaId },
    status: "active",
  };
}
