/**
 * @chaty/core/channels/whatsapp — the WhatsApp Business Cloud API channel adapter
 * (SPEC §11.1, Meta). See ./adapter for the ChannelAdapter, ./verify for the
 * hub.challenge + X-Hub-Signature-256 handshake, ./parse for the webhook
 * normalizer, and ./client for the injectable Graph transport.
 *
 * ⚠️ DORMANT — NOT LAUNCHABLE. Two founder-owned gates (docs/ops/meta-review.md):
 *   (a) Meta App Review (`whatsapp_business_messaging`) + Business Verification
 *       — weeks, code-independent.
 *   (b) The 2026-01-15 WhatsApp general-purpose-AI-chatbot ban (§1 of that doc):
 *       chaty must be framed/operated strictly as merchant-scoped customer
 *       service / order management, never a general assistant — a policy-
 *       eligibility question that may forbid this use case outright.
 *
 * Enforced-dormant by default: this adapter self-registers on the shared registry
 * ONLY when WHATSAPP_CHANNEL_ENABLED is truthy, so even after the barrel is wired
 * the live path stays a clean no-op until the founder flips the flag post-clearance.
 */
import { channelAdapterRegistry, type ChannelAdapterRegistry } from "../registry";
import { WhatsAppChannelAdapter, type WhatsAppChannelAdapterOptions } from "./adapter";
import { DEFAULT_GRAPH_API_VERSION } from "./client";

export * from "./client";
export * from "./signup";
export * from "./verify";
export * from "./parse";
export * from "./adapter";

/** Founder arm-switch (post Meta clearance). Off by default → adapter stays dormant. */
export function isWhatsAppChannelEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const v = env.WHATSAPP_CHANNEL_ENABLED?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

/**
 * Register a WhatsAppChannelAdapter on a registry (default: the process-wide one).
 * Idempotent — the registry replaces any prior whatsapp adapter. Call this from
 * app bootstrap once the Meta gate lifts, or rely on the gated auto-register below.
 */
export function registerWhatsAppAdapter(
  registry: ChannelAdapterRegistry = channelAdapterRegistry,
  opts: WhatsAppChannelAdapterOptions = {},
  env: Record<string, string | undefined> = process.env,
): WhatsAppChannelAdapter {
  // Graph API version: explicit opt wins, else WHATSAPP_GRAPH_VERSION, else default.
  const apiVersion = opts.apiVersion ?? env.WHATSAPP_GRAPH_VERSION?.trim() ?? DEFAULT_GRAPH_API_VERSION;
  return registry.register(new WhatsAppChannelAdapter({ ...opts, apiVersion })) as WhatsAppChannelAdapter;
}

// Gated auto-registration: only when explicitly enabled (dormant by default).
if (isWhatsAppChannelEnabled()) {
  registerWhatsAppAdapter();
}
