/**
 * GET /v1/stream — the §11.4 persistent takeover channel.
 *
 * Authenticated exactly like /v1/chat on the widget side (a signed anonToken
 * whose claims must OWN the conversation, else 403) and by the better-auth
 * session on the admin side (which rides its cookie). Woken by Postgres
 * LISTEN/NOTIFY (the bus) and REPLAYED from messages WHERE seq > lastEventId
 * ORDER BY seq — NOTIFY is only a wake hint, the DB is the source of truth, so a
 * dropped notification can never drop a human's message. Supports Last-Event-ID
 * resume, a per-container cap on open streams, and a heartbeat.
 *
 * Everything the widget-path tests need is injectable; the admin authorizer is a
 * lazy dynamic import of @/lib/guard so this module's import graph does not pull
 * better-auth into the pure widget/replay tests.
 */
import { verifyAnonToken } from "@chaty/core";
import { z } from "zod";
import { getTenantByPublicKey, type PublicTenant } from "../chat";
import {
  SSE_HEARTBEAT,
  sseMessage,
  sseStatus,
} from "./channel";
import { conversationBus } from "./bus";
import {
  conversationOwnedByAnon,
  conversationStatus,
  maxSeq,
  replayMessages,
} from "./db";

const uuidSchema = z.uuid();

// ---------------------------------------------------------------------------
// Per-container open-stream cap (§11.4)
// ---------------------------------------------------------------------------

const DEFAULT_MAX_STREAMS = 1000;
const DEFAULT_HEARTBEAT_MS = 25_000;

let openStreams = 0;

function acquireSlot(max: number): boolean {
  if (openStreams >= max) return false;
  openStreams += 1;
  return true;
}

function releaseSlot(): void {
  if (openStreams > 0) openStreams -= 1;
}

/** Test/introspection helper: how many streams this container holds open. */
export function openStreamCount(): number {
  return openStreams;
}

// ---------------------------------------------------------------------------
// Dependency injection (defaults = real wiring)
// ---------------------------------------------------------------------------

export interface StreamDeps {
  getTenantByPublicKey: (publicKey: unknown) => Promise<PublicTenant | null>;
  verifyAnonToken: (tenantId: string, token: string) => { anonId: string } | null;
  /** Resolve the admin session → tenant, or a ready error Response (401/403). */
  resolveAdmin: () => Promise<{ tenantId: string } | Response>;
  subscribe: (conversationId: string, handler: () => void) => () => void;
  heartbeatMs: number;
  maxStreams: number;
}

async function defaultResolveAdmin(): Promise<{ tenantId: string } | Response> {
  // Lazy so widget/replay tests never import better-auth via the guard.
  const { requireTenant, guardResponse } = await import("../guard");
  try {
    const { tenant } = await requireTenant();
    return { tenantId: tenant.id };
  } catch (e) {
    return guardResponse(e);
  }
}

function withStreamDefaults(deps?: Partial<StreamDeps>): StreamDeps {
  return {
    getTenantByPublicKey: deps?.getTenantByPublicKey ?? getTenantByPublicKey,
    verifyAnonToken: deps?.verifyAnonToken ?? verifyAnonToken,
    resolveAdmin: deps?.resolveAdmin ?? defaultResolveAdmin,
    subscribe:
      deps?.subscribe ?? ((id, handler) => conversationBus.subscribe(id, handler)),
    heartbeatMs:
      deps?.heartbeatMs ?? numEnv("INBOX_STREAM_HEARTBEAT_MS", DEFAULT_HEARTBEAT_MS),
    maxStreams: deps?.maxStreams ?? numEnv("INBOX_MAX_STREAMS", DEFAULT_MAX_STREAMS),
  };
}

function numEnv(key: string, fallback: number): number {
  const raw = process.env[key];
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

export interface StreamPrincipal {
  tenantId: string;
  conversationId: string;
  status: string;
  principal: "widget" | "admin";
}

function jsonError(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function readBearer(headers: Headers): string | null {
  const h = headers.get("authorization");
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m && m[1] ? m[1] : null;
}

/**
 * Resolve who is asking and whether they own the conversation. Widget requests
 * carry `key` + a Bearer/`token` anonToken; everything else is treated as an
 * admin session request. Foreign/unknown conversations answer 403 (widget) or
 * 404 (admin, RLS-invisible) — never revealing another tenant's data.
 */
export async function authorizeStream(
  req: Request,
  deps: StreamDeps,
): Promise<StreamPrincipal | Response> {
  const url = new URL(req.url);
  const conversationId = url.searchParams.get("conversation") ?? "";
  if (!uuidSchema.safeParse(conversationId).success) {
    return jsonError({ error: "bad_request" }, 400);
  }

  const key = url.searchParams.get("key");
  const token = readBearer(req.headers) ?? url.searchParams.get("token");

  if (key && token) {
    const tenant = await deps.getTenantByPublicKey(key);
    if (!tenant) return jsonError({ error: "unknown_tenant" }, 401);
    const claim = deps.verifyAnonToken(tenant.id, token);
    if (!claim) return jsonError({ error: "bad_token" }, 401);
    const owned = await conversationOwnedByAnon(tenant.id, claim.anonId, conversationId);
    if (!owned.owned || owned.status === null) {
      return jsonError({ error: "forbidden_conversation" }, 403);
    }
    return { tenantId: tenant.id, conversationId, status: owned.status, principal: "widget" };
  }

  const admin = await deps.resolveAdmin();
  if (admin instanceof Response) return admin;
  const status = await conversationStatus(admin.tenantId, conversationId);
  if (status === null) return jsonError({ error: "not_found" }, 404);
  return { tenantId: admin.tenantId, conversationId, status, principal: "admin" };
}

// ---------------------------------------------------------------------------
// Cursor resolution (§11.4 Last-Event-ID resume)
// ---------------------------------------------------------------------------

function parseSeq(value: string | null): number | null {
  if (value === null) return null;
  if (!/^\d{1,19}$/.test(value.trim())) return null;
  const n = Number(value.trim());
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/**
 * Where to resume from:
 *  - Last-Event-ID header (or ?lastEventId=) → that exact seq (reconnect).
 *  - ?from=latest → the current max seq (open without replaying history; the
 *    widget uses this so it does not re-render the transcript it already has).
 *  - otherwise → 0 (full replay; the admin live view wants the whole transcript).
 */
async function resolveInitialCursor(auth: StreamPrincipal, req: Request): Promise<number> {
  const explicit =
    parseSeq(req.headers.get("last-event-id")) ??
    parseSeq(new URL(req.url).searchParams.get("lastEventId"));
  if (explicit !== null) return explicit;
  if (new URL(req.url).searchParams.get("from") === "latest") {
    return maxSeq(auth.tenantId, auth.conversationId);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// The SSE response
// ---------------------------------------------------------------------------

const SSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  // Defeat proxy buffering (nginx) so events flush immediately.
  "X-Accel-Buffering": "no",
};

function buildStreamResponse(
  auth: StreamPrincipal,
  req: Request,
  deps: StreamDeps,
): Response {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  let cursor = 0;
  let lastStatus = auth.status;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let unsubscribe: () => void = () => {};
  let slotReleased = false;
  let catchupRunning = false;
  let catchupPending = false;

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    if (heartbeat) clearInterval(heartbeat);
    try {
      unsubscribe();
    } catch {
      /* ignore */
    }
    if (!slotReleased) {
      slotReleased = true;
      releaseSlot();
    }
    if (controller) {
      try {
        controller.close();
      } catch {
        /* already closed */
      }
    }
  };

  const enqueue = (s: string): void => {
    if (closed || !controller) return;
    try {
      controller.enqueue(encoder.encode(s));
    } catch {
      cleanup();
    }
  };

  const runCatchup = async (): Promise<void> => {
    if (closed) return;
    if (catchupRunning) {
      catchupPending = true;
      return;
    }
    catchupRunning = true;
    try {
      do {
        catchupPending = false;
        const status = await conversationStatus(auth.tenantId, auth.conversationId);
        if (closed) return;
        if (status !== null && status !== lastStatus) {
          lastStatus = status;
          enqueue(sseStatus(status, cursor));
        }
        const msgs = await replayMessages(auth.tenantId, auth.conversationId, cursor);
        if (closed) return;
        for (const m of msgs) {
          enqueue(sseMessage(m));
          if (m.seq > cursor) cursor = m.seq;
        }
      } while (catchupPending && !closed);
    } catch (e) {
      console.error(
        JSON.stringify({ level: "error", source: "chaty.inbox", event: "catchup_failed", error: String(e) }),
      );
    } finally {
      catchupRunning = false;
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    async start(c) {
      controller = c;
      try {
        if (req.signal) {
          if (req.signal.aborted) {
            cleanup();
            return;
          }
          req.signal.addEventListener("abort", cleanup, { once: true });
        }
        cursor = await resolveInitialCursor(auth, req);
        if (closed) return;
        // Tell the client its mode + a concrete resume point up front.
        enqueue(sseStatus(lastStatus, cursor));
        // Subscribe BEFORE the initial replay so a message landing between the
        // two is caught (idempotent catch-up), never dropped.
        unsubscribe = deps.subscribe(auth.conversationId, () => {
          void runCatchup();
        });
        // The heartbeat keeps intermediaries from idling us out AND doubles as a
        // self-healing catch-up: even if a NOTIFY is missed (a listener blip, or
        // a publisher that hasn't wired NOTIFY yet), the stream reconciles from
        // the messages table on the next tick — the §11.4 "replay from messages"
        // belt.
        heartbeat = setInterval(() => {
          enqueue(SSE_HEARTBEAT);
          void runCatchup();
        }, deps.heartbeatMs);
        // Don't let a lingering stream keep the process alive on shutdown.
        (heartbeat as unknown as { unref?: () => void }).unref?.();
        await runCatchup();
      } catch (e) {
        // Any setup failure must still release the slot + unsubscribe.
        console.error(
          JSON.stringify({ level: "error", source: "chaty.inbox", event: "stream_start_failed", error: String(e) }),
        );
        cleanup();
      }
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, { status: 200, headers: SSE_HEADERS });
}

/**
 * The GET /v1/stream handler. Authorizes, enforces the per-container cap, then
 * returns the persistent SSE response. Injectable deps make the whole path
 * testable without a session or a real model.
 */
export async function handleStream(
  req: Request,
  depsInput?: Partial<StreamDeps>,
): Promise<Response> {
  const deps = withStreamDefaults(depsInput);
  const auth = await authorizeStream(req, deps);
  if (auth instanceof Response) return auth;

  if (!acquireSlot(deps.maxStreams)) {
    return new Response(JSON.stringify({ error: "too_many_streams" }), {
      status: 503,
      headers: { "Content-Type": "application/json", "Retry-After": "5" },
    });
  }
  try {
    return buildStreamResponse(auth, req, deps);
  } catch (e) {
    releaseSlot();
    throw e;
  }
}
