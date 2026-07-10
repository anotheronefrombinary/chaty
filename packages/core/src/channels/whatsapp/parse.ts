/**
 * WhatsApp Cloud webhook → normalized inbound (SPEC §11.1).
 *
 * Meta delivers a batch:
 *   { object, entry: [ { id, changes: [ { field:"messages", value: {
 *       messaging_product, metadata:{ display_phone_number, phone_number_id },
 *       contacts:[{ profile:{name}, wa_id }],
 *       messages:[{ from, id, timestamp, type, text:{body}, ... }],
 *       statuses:[...] } } ] } ] }
 *
 * We normalize each customer MESSAGE into the shared NormalizedInbound shape the
 * dispatcher understands. `statuses` (delivery/read receipts) carry no customer
 * text and are ignored. Media messages surface as an attachment plus their
 * caption (if any) as the text. `parseWhatsAppBatches` groups messages by
 * `phone_number_id` because the webhook resolves the tenant connection by that id
 * (one Meta app fans in every tenant's number to one callback URL).
 *
 * Pure + defensive: any unexpected/partial shape yields [] rather than throwing.
 */
import type { InboundAttachment, NormalizedInbound } from "../types";

/** Messages for a single business phone number id (the connection key). */
export interface WhatsAppInboundBatch {
  phoneNumberId: string;
  messages: NormalizedInbound[];
}

const MEDIA_TYPES = new Set(["image", "video", "audio", "document", "sticker"]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** Build wa_id → profile name map from a value's contacts array. */
function contactNames(value: Record<string, unknown>): Map<string, string> {
  const out = new Map<string, string>();
  const contacts = value["contacts"];
  if (!Array.isArray(contacts)) return out;
  for (const c of contacts) {
    if (!isRecord(c)) continue;
    const waId = asString(c["wa_id"]);
    const profile = c["profile"];
    const name = isRecord(profile) ? asString(profile["name"]) : undefined;
    if (waId && name) out.set(waId, name);
  }
  return out;
}

/** Extract the human-readable text a message carries, by type. "" when none. */
function messageText(m: Record<string, unknown>, type: string): string {
  if (type === "text") {
    const t = m["text"];
    return isRecord(t) ? asString(t["body"]) ?? "" : "";
  }
  if (type === "button") {
    // Template quick-reply button tap.
    const b = m["button"];
    return isRecord(b) ? asString(b["text"]) ?? "" : "";
  }
  if (type === "interactive") {
    const i = m["interactive"];
    if (!isRecord(i)) return "";
    const br = i["button_reply"];
    if (isRecord(br)) return asString(br["title"]) ?? asString(br["id"]) ?? "";
    const lr = i["list_reply"];
    if (isRecord(lr)) return asString(lr["title"]) ?? asString(lr["id"]) ?? "";
    return "";
  }
  if (MEDIA_TYPES.has(type)) {
    const media = m[type];
    return isRecord(media) ? asString(media["caption"]) ?? "" : "";
  }
  return "";
}

/** Media attachment descriptor, when the message is a media type. */
function messageAttachments(m: Record<string, unknown>, type: string): InboundAttachment[] | undefined {
  if (!MEDIA_TYPES.has(type)) return undefined;
  const media = m[type];
  if (!isRecord(media)) return [{ type }];
  const att: InboundAttachment = { type };
  const id = asString(media["id"]);
  if (id) att.url = id; // opaque media id the adapter can resolve later via Graph
  const filename = asString(media["filename"]);
  if (filename) att.name = filename;
  const mime = asString(media["mime_type"]);
  if (mime) att.mimeType = mime;
  return [att];
}

/** Normalize one `value` object's messages[] into NormalizedInbound[]. */
function normalizeValue(value: Record<string, unknown>): NormalizedInbound[] {
  const messages = value["messages"];
  if (!Array.isArray(messages)) return [];
  const names = contactNames(value);
  const out: NormalizedInbound[] = [];
  for (const raw of messages) {
    if (!isRecord(raw)) continue;
    const from = asString(raw["from"]);
    if (!from) continue;
    const type = asString(raw["type"]) ?? "text";
    const text = messageText(raw, type);
    const attachments = messageAttachments(raw, type);
    // A message with neither text nor a known attachment (e.g. a reaction /
    // unsupported system event) carries nothing to answer — skip it.
    if (text === "" && !attachments) continue;
    const inbound: NormalizedInbound = { externalUserId: from, text };
    const id = asString(raw["id"]);
    if (id) inbound.externalMessageId = id;
    const name = names.get(from);
    if (name) inbound.displayName = name;
    if (attachments) inbound.attachments = attachments;
    out.push(inbound);
  }
  return out;
}

/** phone_number_id from a value's metadata, or undefined. */
function valuePhoneNumberId(value: Record<string, unknown>): string | undefined {
  const meta = value["metadata"];
  return isRecord(meta) ? asString(meta["phone_number_id"]) : undefined;
}

/**
 * Iterate every `change.value` in a full webhook body. Also accepts a bare
 * `value` object (the shape the web route hands per-change) — detected by the
 * presence of `messages`/`metadata` without an `entry` array.
 */
function eachValue(body: unknown): Record<string, unknown>[] {
  if (!isRecord(body)) return [];
  const entry = body["entry"];
  if (Array.isArray(entry)) {
    const values: Record<string, unknown>[] = [];
    for (const e of entry) {
      if (!isRecord(e)) continue;
      const changes = e["changes"];
      if (!Array.isArray(changes)) continue;
      for (const ch of changes) {
        if (!isRecord(ch)) continue;
        const value = ch["value"];
        if (isRecord(value)) values.push(value);
      }
    }
    return values;
  }
  // Bare value shape (metadata/messages present at top level).
  if (isRecord(body["metadata"]) || Array.isArray(body["messages"])) {
    return [body];
  }
  return [];
}

/**
 * All customer messages in the payload, flattened (ChannelAdapter.parseInbound).
 * Accepts a full webhook body or a single change-value object.
 */
export function parseWhatsAppInbound(body: unknown): NormalizedInbound[] {
  const out: NormalizedInbound[] = [];
  for (const value of eachValue(body)) out.push(...normalizeValue(value));
  return out;
}

/**
 * Customer messages grouped by the business phone_number_id they arrived on —
 * the key the webhook resolves the tenant connection by. Values without a
 * phone_number_id or without messages are dropped.
 */
export function parseWhatsAppBatches(body: unknown): WhatsAppInboundBatch[] {
  const byNumber = new Map<string, NormalizedInbound[]>();
  for (const value of eachValue(body)) {
    const phoneNumberId = valuePhoneNumberId(value);
    if (!phoneNumberId) continue;
    const messages = normalizeValue(value);
    if (messages.length === 0) continue;
    const bucket = byNumber.get(phoneNumberId);
    if (bucket) bucket.push(...messages);
    else byNumber.set(phoneNumberId, messages);
  }
  return [...byNumber.entries()].map(([phoneNumberId, messages]) => ({ phoneNumberId, messages }));
}
