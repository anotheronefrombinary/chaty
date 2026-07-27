/**
 * @chaty/core/channels — SPEC §11.1 customer channel integrations (the inbound
 * abstraction). Rides the @chaty/core root barrel (exports map frozen).
 *
 * What ships here: the normalization contract (NormalizedInbound), the
 * ChannelAdapter registry interface, dispatchInbound (routes an inbound message
 * into the SAME agent as the widget), the connection resolver (cross-tenant
 * webhook read + credential decryption), and a MockChannelAdapter for tests.
 * Concrete platform adapters are built separately and register on the registry.
 */
export * from "./types";
export * from "./registry";
export * from "./resolve";
export * from "./dispatch";
export * from "./mock-adapter";
export {
  channelAnonId,
  getChannelHistory,
  getChannelPendingOrder,
  reserveChannelCredit,
  refundChannelCredit,
  resolveChannelConversation,
  saveChannelAssistantMessage,
  saveChannelUserMessage,
  type ChannelAssistantMessageInput,
  type ChannelConversation,
  type ChannelReserveResult,
} from "./store";
export {
  ACTIVE_CHANNEL_STATUSES,
  activeConnectionCount,
  disconnectChannelConnection,
  listOccupyingConnectionRefs,
  markNeedsReauth,
  upsertChannelConnection,
  type ChannelConnectionStatus,
  type ConnectedEndpoint,
  type MetaWhatsAppPlatform,
} from "./connections";
export {
  DEFAULT_META_GRAPH_TIMEOUT_MS,
  HttpMetaGraphClient,
  MetaGraphError,
  MockMetaGraphClient,
  type HttpMetaGraphClientOptions,
  type MetaFetchLike,
  type MetaGraphCallLog,
  type MetaGraphClient,
  type MetaGraphMethod,
} from "./meta-graph";
export * from "./meta-connect";

// Concrete customer-channel adapters (phase 3, §11.1). Each self-registers on
// the process-wide channelAdapterRegistry at import time and is reachable here
// via the @chaty/core root barrel (registry.ts's documented pattern). Additive:
// each channel agent appends its own re-export line below.
export * from "./telegram/index";
// Messenger + Instagram DM (one Meta app for both). DORMANT until Meta App
// Review grants pages_messaging / instagram_manage_messages and tenants connect
// a Page/IG account — the adapters register but no-op cleanly without creds.
export * from "./messenger/index";
export * from "./instagram/index";
// WhatsApp Business Cloud API. DOUBLE-DORMANT: its self-registration is gated on
// WHATSAPP_CHANNEL_ENABLED (off), AND it needs Meta App Review + the 2026-01-15
// WhatsApp general-purpose-AI-chatbot policy resolved. Wiring the barrel here makes
// the founder arm-switch actually take effect once cleared; until then the adapter
// never registers and the /webhooks/whatsapp route is a clean no-op. All symbols are
// WhatsApp*/whatsapp*-prefixed — no clash with the Meta*/meta* messenger exports.
export * from "./whatsapp/index";
export * from "./token-refresh";
