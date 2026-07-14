/**
 * @chaty/core channels/telegram — the concrete §11.1 Telegram customer-bot
 * channel: the ChannelAdapter, its per-connection Bot API client, and the
 * connect/disconnect flow the integrations UI calls.
 *
 * Reachable through the @chaty/core root barrel (channels/index → root index).
 * Importing this module SELF-REGISTERS the adapter on the process-wide
 * `channelAdapterRegistry` (registry.ts's documented pattern: "concrete adapter
 * modules call channelAdapterRegistry.register(...) on import; the web route
 * reads it"), so the webhook route only needs `channelAdapterRegistry.get(
 * "telegram")`. The webhook route ALSO calls registerTelegramChannelAdapter()
 * explicitly for defensiveness against bundler side-effect elision.
 */
import { channelAdapterRegistry, ChannelAdapterRegistry } from "../registry";
import { TelegramChannelAdapter, type TelegramChannelAdapterOptions } from "./adapter";

export * from "./client";
export * from "./adapter";
export * from "./connect";
export * from "./inbox";
export * from "./help";
export * from "./bridge";
export * from "./orders-topic";

/**
 * Register a TelegramChannelAdapter on a registry (defaults to the process-wide
 * `channelAdapterRegistry`). Idempotent — `register` replaces, so calling it more
 * than once is safe. Returns the registered adapter.
 */
export function registerTelegramChannelAdapter(
  registry: ChannelAdapterRegistry = channelAdapterRegistry,
  opts: TelegramChannelAdapterOptions = {},
): TelegramChannelAdapter {
  return registry.register(new TelegramChannelAdapter(opts)) as TelegramChannelAdapter;
}

// Self-register on the default registry at import time (real per-connection
// client). No network happens here — this only constructs the adapter object.
registerTelegramChannelAdapter();
