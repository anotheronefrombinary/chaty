/**
 * @/lib/inbox — the §11.4 human-takeover TRANSPORT: the persistent /v1/stream
 * SSE channel (LISTEN/NOTIFY-woken, seq-replayed) plus the takeover/reply/handback
 * actions. The route files are thin wrappers over these.
 */
export {
  conversationChannel,
  sseMessage,
  sseStatus,
  SSE_HEARTBEAT,
  type ConversationNotifyEvent,
  type StreamMessage,
} from "./channel";
export {
  conversationBus,
  notifyConversation,
  closeConversationBus,
  type WakeEvent,
  type WakeHandler,
} from "./bus";
export {
  replayMessages,
  maxSeq,
  conversationStatus,
  conversationOwnedByAnon,
  takeoverConversation,
  handbackConversation,
  replyToConversation,
  type OwnershipResult,
  type TakeoverResult,
  type HandbackResult,
  type ReplyResult,
} from "./db";
export {
  handleStream,
  authorizeStream,
  openStreamCount,
  type StreamDeps,
  type StreamPrincipal,
} from "./stream";
