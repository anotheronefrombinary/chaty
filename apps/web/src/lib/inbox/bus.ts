/**
 * The §11.4 wake bus: one dedicated Postgres LISTEN connection per web
 * container, demultiplexing per-conversation NOTIFY into in-process handlers.
 *
 * Why a singleton with ref-counted channels rather than a connection per stream:
 * a LISTEN connection can watch many channels at once, so N open SSE streams
 * share ONE backend connection instead of pinning N. The bus survives a dropped
 * listener connection — it reconnects, re-LISTENs every active channel, and wakes
 * every subscriber to force a catch-up read, so a blip cannot silently drop a
 * human's message (exactly the failure §11.4 calls out).
 *
 * RLS note: LISTEN/NOTIFY is not table data — no policy applies and the dedicated
 * client sets no app.tenant_id. That is safe because the payload is only a wake
 * hint (type + seq); every subscriber re-reads message rows through withTenant
 * under the authorized tenant's RLS. No tenant data ever rides the channel, and
 * channels are keyed by the globally-unique conversation uuid, so they cannot
 * collide across tenants.
 *
 * notifyConversation() publishes on getAppDb() (the shared app pool, autocommit)
 * AND does a same-container local wake — the local path removes NOTIFY round-trip
 * latency and covers the startup window before LISTEN is established; the pg path
 * carries the wake to OTHER containers. Both trigger the same idempotent
 * catch-up, so double-delivery is harmless.
 *
 * `pg` is loaded via createRequire (not a static import): apps/web declares the
 * `pg` runtime dependency but not @types/pg, so a static import would fail
 * typecheck. The minimal client surface we use is typed locally instead — the
 * whole node-postgres API is not needed here.
 */
import { getAppDb } from "@chaty/db";
import { drizzleOperators } from "@chaty/core";
import { createRequire } from "node:module";
import {
  assertChannel,
  conversationChannel,
  type ConversationNotifyEvent,
} from "./channel";

// ---------------------------------------------------------------------------
// Minimal node-postgres surface (typed locally; loaded at runtime)
// ---------------------------------------------------------------------------

interface PgNotification {
  channel: string;
  payload?: string | undefined;
}

interface PgClient {
  connect(): Promise<void>;
  query(text: string): Promise<unknown>;
  on(event: "notification", cb: (msg: PgNotification) => void): unknown;
  on(event: "error", cb: (err: Error) => void): unknown;
  on(event: "end", cb: () => void): unknown;
  removeAllListeners(): void;
  end(): Promise<void>;
  escapeIdentifier(str: string): string;
}

interface PgModule {
  Client: new (config: { connectionString: string }) => PgClient;
}

const nodeRequire = createRequire(import.meta.url);
let pgModule: PgModule | null = null;
function loadPg(): PgModule {
  if (!pgModule) pgModule = nodeRequire("pg") as PgModule;
  return pgModule;
}

/** Handlers receive a typed hint, or a bare wake (reconnect / local fast-path). */
export type WakeEvent = ConversationNotifyEvent | { type: "wake" };
export type WakeHandler = (event: WakeEvent) => void;

const RECONNECT_DELAY_MS = 500;

function logError(event: string, error: unknown): void {
  console.error(JSON.stringify({ level: "error", source: "chaty.inbox", event, error: String(error) }));
}

class ConversationBus {
  private client: PgClient | null = null;
  private connecting: Promise<PgClient> | null = null;
  /** channel name → live handlers */
  private handlers = new Map<string, Set<WakeHandler>>();
  private disposed = false;

  private async getClient(): Promise<PgClient> {
    if (this.client) return this.client;
    if (this.connecting) return this.connecting;
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("ConversationBus: DATABASE_URL is not set");
    const client = new (loadPg().Client)({ connectionString: url });
    client.on("notification", (msg: PgNotification) => this.onNotification(msg));
    client.on("error", (err: Error) => this.onClientFailure("error", err));
    client.on("end", () => this.onClientFailure("end"));
    this.connecting = client
      .connect()
      .then(async () => {
        this.client = client;
        this.connecting = null;
        // Reconnect path: re-establish every channel this container still wants.
        for (const channel of this.handlers.keys()) {
          await client.query(`LISTEN ${client.escapeIdentifier(assertChannel(channel))}`);
        }
        return client;
      })
      .catch((err: unknown) => {
        this.connecting = null;
        throw err;
      });
    return this.connecting;
  }

  private onNotification(msg: PgNotification): void {
    const set = this.handlers.get(msg.channel);
    if (!set || set.size === 0) return;
    let event: WakeEvent = { type: "wake" };
    if (msg.payload) {
      try {
        const parsed = JSON.parse(msg.payload) as { type?: unknown };
        if (parsed && typeof parsed.type === "string") event = parsed as WakeEvent;
      } catch {
        /* malformed payload → treat as a bare wake */
      }
    }
    for (const h of set) {
      try {
        h(event);
      } catch {
        /* a handler throwing must not take down the dispatch loop */
      }
    }
  }

  private onClientFailure(kind: "error" | "end", err?: unknown): void {
    if (this.disposed) return;
    if (kind === "error") logError("bus_client_error", err);
    const old = this.client;
    this.client = null;
    this.connecting = null;
    if (old) {
      try {
        old.removeAllListeners();
        void old.end().catch(() => {});
      } catch {
        /* ignore */
      }
    }
    if (this.handlers.size === 0) return;
    // Reconnect, then force every subscriber to catch up on anything missed
    // while the listener was down.
    setTimeout(() => {
      if (this.disposed || this.handlers.size === 0) return;
      this.getClient()
        .then(() => this.wakeAll())
        .catch((e) => logError("bus_reconnect_failed", e));
    }, RECONNECT_DELAY_MS);
  }

  private wakeAll(): void {
    for (const set of this.handlers.values()) {
      for (const h of set) {
        try {
          h({ type: "wake" });
        } catch {
          /* ignore */
        }
      }
    }
  }

  /** Subscribe to a conversation's wakes. Returns an unsubscribe function. */
  subscribe(conversationId: string, handler: WakeHandler): () => void {
    const channel = conversationChannel(conversationId);
    let set = this.handlers.get(channel);
    const firstForChannel = !set;
    if (!set) {
      set = new Set();
      this.handlers.set(channel, set);
    }
    set.add(handler);
    if (firstForChannel) {
      this.getClient()
        .then((client) => client.query(`LISTEN ${client.escapeIdentifier(assertChannel(channel))}`))
        .catch((e) => logError("bus_listen_failed", e));
    }
    return () => {
      const s = this.handlers.get(channel);
      if (!s) return;
      s.delete(handler);
      if (s.size === 0) {
        this.handlers.delete(channel);
        const c = this.client;
        if (c) void c.query(`UNLISTEN ${c.escapeIdentifier(assertChannel(channel))}`).catch(() => {});
      }
    };
  }

  /** Same-container fast path: wake local subscribers without a NOTIFY round-trip. */
  localWake(conversationId: string): void {
    const set = this.handlers.get(conversationChannel(conversationId));
    if (!set) return;
    for (const h of set) {
      try {
        h({ type: "wake" });
      } catch {
        /* ignore */
      }
    }
  }

  /** Test/shutdown hook: drop all subscriptions and close the listener connection. */
  async close(): Promise<void> {
    this.disposed = true;
    const c = this.client;
    this.client = null;
    this.connecting = null;
    this.handlers.clear();
    if (c) {
      try {
        c.removeAllListeners();
        await c.end();
      } catch {
        /* ignore */
      }
    }
    this.disposed = false; // allow reuse after an explicit close (tests)
  }
}

export const conversationBus = new ConversationBus();

/**
 * Publish a wake for a conversation (§11.4). Best-effort: the message is already
 * durably persisted before this runs, so a NOTIFY hiccup only delays the live
 * push until the next wake/reconnect — it never loses data. Fires the local
 * fast-path unconditionally so same-container streams update immediately.
 */
export async function notifyConversation(
  conversationId: string,
  event: ConversationNotifyEvent,
): Promise<void> {
  const channel = conversationChannel(conversationId);
  const payload = JSON.stringify(event);
  const { sql } = drizzleOperators();
  try {
    await getAppDb().execute(sql`select pg_notify(${channel}, ${payload})`);
  } catch (e) {
    console.error(
      JSON.stringify({
        level: "error",
        source: "chaty.inbox",
        event: "notify_failed",
        conversationId,
        error: String(e),
      }),
    );
  }
  try {
    conversationBus.localWake(conversationId);
  } catch {
    /* ignore */
  }
}

/** Close the shared listener connection (tests / graceful shutdown). */
export async function closeConversationBus(): Promise<void> {
  await conversationBus.close();
}
