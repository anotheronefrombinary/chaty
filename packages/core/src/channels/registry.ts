/**
 * ChannelAdapter registry (§11.1). Concrete adapters (Telegram → WhatsApp →
 * Messenger/Instagram) register themselves here at import time; the webhook
 * route resolves the adapter by platform to verify + parse + send. Kept tiny and
 * dependency-free so it is trivially testable with the mock adapter.
 */
import type { ChannelAdapter, ChannelPlatform } from "./types";

export class ChannelAdapterRegistry {
  private readonly adapters = new Map<ChannelPlatform, ChannelAdapter>();

  /** Register (or replace) the adapter for a platform. Returns it for chaining. */
  register(adapter: ChannelAdapter): ChannelAdapter {
    this.adapters.set(adapter.platform, adapter);
    return adapter;
  }

  /** The adapter for a platform, or undefined when none is registered. */
  get(platform: ChannelPlatform): ChannelAdapter | undefined {
    return this.adapters.get(platform);
  }

  /** True iff a platform has a registered adapter (a dormant channel has none). */
  has(platform: ChannelPlatform): boolean {
    return this.adapters.has(platform);
  }

  /** Platforms with a live adapter — for health/status surfaces. */
  platforms(): ChannelPlatform[] {
    return [...this.adapters.keys()];
  }
}

/**
 * The process-wide default registry. Concrete adapter modules call
 * `channelAdapterRegistry.register(new TelegramAdapter())` on import; the web
 * route reads it. Tests can build their own ChannelAdapterRegistry instead.
 */
export const channelAdapterRegistry = new ChannelAdapterRegistry();
