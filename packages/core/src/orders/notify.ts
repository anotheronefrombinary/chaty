/**
 * A minimal order-placed notification port (SPEC §11.3 "on insert, notifications
 * fan out"). Kept decoupled from the §14.4 core Notifier so the agent tool layer
 * can fire it without owning deep-link/HTTP concerns: the handler adapts its
 * real Notifier (platform Telegram bot / email) to this port and enriches the
 * payload (deep link) on its side.
 */
export interface OrderPlacedEvent {
  tenantId: string;
  orderId: string;
  conversationId: string;
  /** POST-adjustment numeric(12,2) string — never a float (§3). */
  total: string;
  currency: string;
  /**
   * §2 itemization the merchant Telegram/notify surface must render alongside
   * the post-adjustment total: name + money-string amount only, NO internal ids.
   * Optional here; Task 12 threads the confirm ok-result's adjustments into
   * `orderNotifier.newOrder` and the web notify adapter.
   */
  adjustments?: Array<{ name: string; amount: string }>;
}

export interface OrderNotifier {
  newOrder(event: OrderPlacedEvent): Promise<void>;
}

/** Default: does nothing. The handler wires the real platform-bot/email fan-out. */
export const noopOrderNotifier: OrderNotifier = {
  async newOrder() {
    /* no-op */
  },
};
