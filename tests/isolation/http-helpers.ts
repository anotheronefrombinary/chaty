/**
 * Plumbing for the HTTP-level isolation matrix (http.test.ts): boots the REAL
 * Next app (apps/web) against chaty_test, provides a cookie-jar fetch client,
 * and scans the /api/admin route inventory from the filesystem.
 *
 * SERVER MODE — `next dev` (Turbopack), deliberately, not `next start`:
 *  - `next start` cannot serve an `output: "standalone"` build (apps/web's
 *    next.config.ts), and `node .next/standalone/server.js` would need a
 *    fresh `next build` per run (minutes) plus static-file copying;
 *  - Next 16 writes dev artifacts to `.next/dev`, separate from build output,
 *    so this instance on :3100 cannot corrupt a production `next start`
 *    serving `.next` from the same checkout (verified against Next 16 docs);
 *  - dev compiles routes lazily — the handful of admin routes this suite hits
 *    compile in seconds. Constraint: Next 16 holds a per-project dev lockfile,
 *    so do NOT run `pnpm dev` on this checkout while the http suite runs.
 *
 * CHILD ENV — every DB URL points at chaty_test:
 *  - DATABASE_URL        → chaty_app @ chaty_test (RLS-bound, exactly like
 *                          production request code);
 *  - DATABASE_URL_ADMIN  → chaty_admin @ chaty_test (the pg-boss producer
 *                          that document creation enqueues to — jobs must
 *                          land in the test database, never production);
 *  - DATABASE_URL_OPS    → rewritten to chaty_test defensively (web code
 *                          never uses it; if it ever does, it must not reach
 *                          production data from a test run);
 *  - PORT / BETTER_AUTH_URL → a per-boot DYNAMIC free port (findFreePort),
 *                          not a hardcoded :3100, so two server-booting suites
 *                          under `pnpm -r test` never collide on the same port
 *                          (PORT must be real env, not .env — it is);
 *  - NODE_ENV=development   → dev cookies must not be Secure-only over http;
 *  - UPLOADS_DIR            → throwaway temp dir, removed on teardown, so test
 *                             uploads never land in the real uploads tree.
 * Next's own .env loading never overrides variables already present in the
 * child environment, so these overrides always win over apps/web/.env.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { ADMIN_TEST_URL, APP_TEST_URL, REPO_ROOT, adminPool } from "./helpers.js";

/**
 * The port + base URL of the CURRENTLY booted web server. No longer a hardcoded
 * :3100 — startWebServer() assigns them per boot from findFreePort(), so
 * concurrent server-booting suites (e.g. under `pnpm -r test`) never clash on
 * the same port. These are ES-module `let` exports (live bindings): a test file
 * that reads `${BASE_URL}` AFTER `await startWebServer()` resolves sees the
 * active server's URL. Nothing reads them before the first boot.
 */
export let HTTP_PORT = 0;
export let BASE_URL = "";

/** Ports this process has already handed out — never reused within a run, so
 *  findFreePort() always returns DISTINCT values (also its unit-test contract). */
const claimedPorts = new Set<number>();

/**
 * Ask the OS for a currently-free TCP port on 127.0.0.1: bind to :0, read the
 * OS-assigned ephemeral port, release it. Ports already claimed in this process
 * are skipped so repeated calls never return the same number. A dynamic port
 * per server boot is what lets two http suites run side by side without the old
 * hardcoded-:3100 collision.
 */
export async function findFreePort(): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const port = await new Promise<number>((resolve, reject) => {
      const probe = net.createServer();
      probe.unref();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const address = probe.address();
        const assigned =
          typeof address === "object" && address ? address.port : 0;
        probe.close(() => resolve(assigned));
      });
    });
    if (port > 0 && !claimedPorts.has(port)) {
      claimedPorts.add(port);
      return port;
    }
  }
  throw new Error(
    "http isolation suite: could not find a free TCP port after 100 attempts",
  );
}

/** Thrown by a boot attempt whose port turned out to be taken — retryable on a
 *  fresh port (unlike a bad build or a down DB, which fail identically again). */
class PortInUseError extends Error {}

/** Heuristic: does dev-server output signal the port was already bound? */
function looksLikePortInUse(output: string): boolean {
  return /EADDRINUSE|address already in use|already in use|is in use/i.test(
    output,
  );
}

/** How long the dev server may take to answer /api/health (cold Turbopack). */
const BOOT_TIMEOUT_MS = 120_000;
/** Grace between SIGTERM and SIGKILL on teardown. */
const SHUTDOWN_GRACE_MS = 8_000;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** DATABASE_URL_OPS with its database swapped to chaty_test (defensive). */
function opsTestUrl(): string | undefined {
  const ops = process.env["DATABASE_URL_OPS"];
  if (!ops) return undefined;
  const url = new URL(ops);
  url.pathname = "/chaty_test";
  return url.toString();
}

export interface WebServer {
  readonly baseUrl: string;
  /** SIGTERM the whole process group, escalate to SIGKILL, rm the uploads dir. */
  stop(): Promise<void>;
}

/**
 * Boot `pnpm --filter @chaty/web dev` against chaty_test on a DYNAMIC free port
 * and wait for /api/health. If the chosen port turns out to be taken (the tiny
 * race between findFreePort releasing it and `next dev` binding it), retries on
 * a fresh port; any other boot failure (bad build, DB down, health never up)
 * throws after killing the process tree.
 *
 * `extraEnv` layers ON TOP of the fixed child env (winning over it) for a
 * single suite's needs — e.g. http-billing.test.ts sets a DUMMY STRIPE_SECRET_KEY
 * + STRIPE_WEBHOOK_SECRET (never real: `new Stripe(key)` + constructEvent are
 * pure-local crypto, no network) so the webhook route reaches signature
 * verification instead of the key-gated 503, and ALLOW_ADMIN_CREDIT_GRANTS=1 so
 * the tenant-scoping of a real grant is observable. Each startWebServer() call
 * builds its own env, so these overrides never leak into the other suites'
 * servers (their checkout-503 / grants-disabled probes stay intact).
 */
export async function startWebServer(
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<WebServer> {
  const MAX_BOOT_ATTEMPTS = 3;
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_BOOT_ATTEMPTS; attempt += 1) {
    const port = await findFreePort();
    try {
      return await bootWebServer(port, extraEnv);
    } catch (err) {
      lastError = err;
      // Only a port collision is worth a retry on a fresh port; a genuine boot
      // failure would reproduce identically next time.
      if (err instanceof PortInUseError && attempt < MAX_BOOT_ATTEMPTS) continue;
      throw err;
    }
  }
  throw lastError;
}

/**
 * One boot attempt on a specific port. Publishes HTTP_PORT/BASE_URL for this
 * server BEFORE waiting on health, so the shared api() helper and any
 * `${BASE_URL}` reads in the suite target this instance.
 */
async function bootWebServer(
  port: number,
  extraEnv: NodeJS.ProcessEnv,
): Promise<WebServer> {
  const baseUrl = `http://127.0.0.1:${port}`;
  HTTP_PORT = port;
  BASE_URL = baseUrl;

  // Preflight: findFreePort just released this port, so it should be free — but
  // refuse to reuse a foreign server that grabbed it in the interim (whatever
  // is there would NOT be wired to chaty_test). Retryable on a fresh port.
  try {
    await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1_500) });
    throw new PortInUseError(
      `http isolation suite: ${baseUrl} unexpectedly already answering — retrying on a fresh port.`,
    );
  } catch (err) {
    if (err instanceof PortInUseError) throw err;
    // connection refused / timeout — the port is free, which is what we want
  }

  const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), "chaty-http-uploads-"));

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DATABASE_URL: APP_TEST_URL,
    DATABASE_URL_ADMIN: ADMIN_TEST_URL,
    PORT: String(port),
    BETTER_AUTH_URL: baseUrl,
    NODE_ENV: "development",
    UPLOADS_DIR: uploadsDir,
    NEXT_TELEMETRY_DISABLED: "1",
    // Keyless agent belt (SPEC §1 / §16.7): the widget + playground chat loop
    // must run with NO provider key — a deterministic scripted model and fake
    // embeddings. Forced here (winning over apps/web/.env, which Next will not
    // let override an already-present var) so the http matrix can drive /v1/chat
    // and the playground end-to-end without a LiteLLM key. ANON_TOKEN_SECRET is
    // inherited from process.env (loaded from .env) so the server can mint the
    // widget's signed tokens.
    MODEL_PROVIDER: "mock",
    ALLOW_MOCK_MODEL: "1",
    EMBEDDINGS_PROVIDER: "fake",
    ALLOW_FAKE_EMBEDDINGS: "1",
    // §14.5 error tracking is credential-gated on SENTRY_DSN. The box .env now
    // carries a LIVE DSN (production/staging), which the isolation runner loads
    // into process.env and would otherwise inherit here — turning the booted dev
    // server's Next `instrumentation.ts` register() hook non-dormant. Under
    // Turbopack dev that pulls the full @sentry/nextjs SDK into the
    // "Compiling instrumentation" graph, which NEVER finishes in the sandbox, so
    // the server reaches "Ready" but /api/health is never served and every boot
    // times out. instrumentation.ts is written to be a zero-cost no-op when the
    // DSN is absent ("the isolation suite's booted server" is called out by name
    // in its doc), so force it OFF here — the same build-the-path/gate-the-live-
    // call belt as MODEL_PROVIDER above. A suite that WANTS Sentry on can still
    // set SENTRY_DSN via extraEnv (which wins over this fixed env).
    SENTRY_DSN: "",
  };
  const ops = opsTestUrl();
  if (ops) env["DATABASE_URL_OPS"] = ops;

  // Per-suite overrides win over the fixed env above.
  Object.assign(env, extraEnv);

  // detached → own process group, so stop() can signal pnpm AND the next
  // dev server + workers underneath it in one process.kill(-pid).
  const child: ChildProcess = spawn("pnpm", ["--filter", "@chaty/web", "dev"], {
    cwd: REPO_ROOT,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  // Ring buffer of recent output for failure diagnostics.
  const outputChunks: string[] = [];
  let outputBytes = 0;
  const capture = (chunk: Buffer): void => {
    const text = chunk.toString("utf8");
    outputChunks.push(text);
    outputBytes += text.length;
    while (outputBytes > 64_000 && outputChunks.length > 1) {
      outputBytes -= outputChunks.shift()!.length;
    }
  };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  const outputTail = (): string => outputChunks.join("").trimEnd();

  let exited = false;
  let exitDescription = "";
  child.once("exit", (code, signal) => {
    exited = true;
    exitDescription = `code ${code}, signal ${signal}`;
  });

  const killTree = async (): Promise<void> => {
    if (exited || child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
    const graceDeadline = Date.now() + SHUTDOWN_GRACE_MS;
    while (!exited && Date.now() < graceDeadline) await sleep(100);
    if (!exited) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      const hardDeadline = Date.now() + 4_000;
      while (!exited && Date.now() < hardDeadline) await sleep(100);
    }
  };

  const stop = async (): Promise<void> => {
    await killTree();
    fs.rmSync(uploadsDir, { recursive: true, force: true });
  };

  // Wait for /api/health — also the first on-demand route compile.
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (exited) {
      const tail = outputTail();
      await stop();
      // A port grabbed by another process in the race window surfaces as an
      // early exit with an address-in-use error — signal a retry on a fresh
      // port rather than failing the suite.
      if (looksLikePortInUse(tail)) {
        throw new PortInUseError(
          `http isolation suite: port ${port} was taken during boot — retrying on a fresh port.`,
        );
      }
      throw new Error(
        `http isolation suite: web dev server exited during boot (${exitDescription}).\n--- output tail ---\n${tail}`,
      );
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (res.ok) {
        const body = (await res.json()) as { ok?: unknown };
        if (body.ok === true) {
          // §14.1 anti-abuse: POST /api/admin/bootstrap increments a durable
          // per-source-IP counter (`signup:ip:<ip>`, cap 10/hour, rate_counters
          // table). Every HTTP suite bootstraps from the same 127.0.0.1, so the
          // counter accumulates across files within one run and a later suite
          // would 429 as more server-backed files are added. Reset that bucket at
          // each boot so every file starts from a clean signup budget (no isolation
          // test asserts on the signup limit; the limiter itself is unit-tested in
          // apps/web with the in-memory limiter). Best-effort — a stale counter, not
          // a fatal, on the rare miss.
          try {
            await adminPool().query(
              `delete from rate_counters where bucket like 'signup:%'`,
            );
          } catch {
            /* best-effort — worst case a later bootstrap sees the shared budget */
          }
          return { baseUrl, stop };
        }
      }
    } catch {
      // not up yet — keep polling
    }
    await sleep(500);
  }
  await stop();
  throw new Error(
    `http isolation suite: ${baseUrl}/api/health never became healthy within ${BOOT_TIMEOUT_MS / 1000}s.\n--- output tail ---\n${outputTail()}`,
  );
}

/**
 * Minimal per-actor cookie jar. Attributes (Path/HttpOnly/SameSite/Expires)
 * are ignored on purpose — one origin, and expiry games are not what this
 * suite probes. Max-Age=0 / empty value deletes, mirroring sign-out.
 */
export class CookieJar {
  private readonly store = new Map<string, string>();

  absorb(res: Response): void {
    for (const line of res.headers.getSetCookie()) {
      const pair = line.split(";")[0];
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (value === "" || /;\s*max-age=0(?:\s|;|$)/i.test(line)) {
        this.store.delete(name);
      } else {
        this.store.set(name, value);
      }
    }
  }

  header(): string | undefined {
    if (this.store.size === 0) return undefined;
    return [...this.store.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  get size(): number {
    return this.store.size;
  }
}

export interface ApiResponse {
  status: number;
  /** Parsed JSON body; raw text if unparseable; undefined when empty. */
  body: unknown;
  /** Raw response headers — the widget path signals via X-Chaty-Outcome /
   *  X-Chaty-Conversation-Id (a streamed body carries no JSON to read). */
  headers: Headers;
}

/**
 * One request against the booted app. `jar === null` → deliberately
 * unauthenticated. Response cookies are absorbed back into the jar.
 * No Origin header is sent (Node fetch default), so better-auth's CSRF
 * origin check does not apply — session-cookie auth is what's under test.
 */
export async function api(
  jar: CookieJar | null,
  method: string,
  pathname: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<ApiResponse> {
  const headers: Record<string, string> = { ...extraHeaders };
  if (body !== undefined) headers["content-type"] = "application/json";
  const cookie = jar?.header();
  if (cookie !== undefined) headers["cookie"] = cookie;

  const init: RequestInit = {
    method,
    headers,
    // 60s (not 20s): under `pnpm test:isolation` each server-booting file boots a
    // FRESH `next dev`, so the first hit of a heavy route pays a cold Turbopack
    // in-memory compile — and /v1/chat pulls the whole @chaty/agent graph. By the
    // later files in the sequence the box is under enough accumulated pressure
    // that a cold /v1/chat compile can edge past 20s and abort the request
    // (surfacing as a spurious 400/404 downstream). 60s is comfortably above the
    // worst cold compile yet still bounds a genuinely hung handler; the per-test
    // ceiling (vitest.config.ts testTimeout) sits above it.
    redirect: "manual",
    signal: AbortSignal.timeout(60_000),
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await fetch(`${BASE_URL}${pathname}`, init);
  jar?.absorb(res);

  const text = await res.text();
  let parsed: unknown;
  if (text !== "") {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return { status: res.status, body: parsed, headers: res.headers };
}

// ---------------------------------------------------------------------------
// Route inventory — filesystem truth for the coverage guard.
// ---------------------------------------------------------------------------

export interface AdminEndpoint {
  method: string;
  /** Route pattern as served, e.g. "/api/admin/products/[id]". */
  route: string;
}

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
const METHOD_SET: ReadonlySet<string> = new Set(HTTP_METHODS);

/** Exported HTTP-method handlers in a route module (fn / const / re-export). */
function extractMethods(source: string): string[] {
  const found = new Set<string>();
  const patterns = [
    /export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g,
    /export\s+const\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s*[:=]/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) found.add(match[1]!);
  }
  // export { handler as GET, POST } — the local-or-aliased exported name counts.
  for (const block of source.matchAll(/export\s*\{([^}]+)\}/g)) {
    for (const item of block[1]!.split(",")) {
      const exported = item.split(/\s+as\s+/).pop()?.trim();
      if (exported && METHOD_SET.has(exported)) found.add(exported);
    }
  }
  return [...found].sort();
}

export const ADMIN_API_DIR = path.join(REPO_ROOT, "apps/web/src/app/api/admin");
export const API_DIR = path.join(REPO_ROOT, "apps/web/src/app/api");
/** The public widget surface (SPEC §4/§14.1): app/v1/**, served at /v1/*. */
export const PUBLIC_API_DIR = path.join(REPO_ROOT, "apps/web/src/app/v1");

/**
 * Every (method, route) pair implemented under `baseDir`, read from the
 * FILESYSTEM at test time, with routes prefixed by `urlPrefix` — a new route
 * that nobody adds to the coverage matrix shows up here and fails the guard by
 * design. Next route groups "(name)" contribute no URL segment; only
 * route.{ts,tsx,js,mjs} files are inspected (a _lib.ts helper is ignored).
 */
export function discoverRoutes(baseDir: string, urlPrefix: string): AdminEndpoint[] {
  const endpoints: AdminEndpoint[] = [];

  const walk = (dir: string, segments: string[]): void => {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        // Route groups "(name)" do not contribute a URL segment.
        const isGroup = entry.name.startsWith("(") && entry.name.endsWith(")");
        walk(
          path.join(dir, entry.name),
          isGroup ? segments : [...segments, entry.name],
        );
      } else if (/^route\.(ts|tsx|js|mjs)$/.test(entry.name)) {
        const source = fs.readFileSync(path.join(dir, entry.name), "utf8");
        const route =
          urlPrefix + (segments.length > 0 ? `/${segments.join("/")}` : "");
        for (const method of extractMethods(source)) {
          endpoints.push({ method, route });
        }
      }
    }
  };

  walk(baseDir, []);
  return endpoints.sort((a, b) =>
    a.route === b.route ? a.method.localeCompare(b.method) : a.route.localeCompare(b.route),
  );
}

/**
 * Every (method, route) pair implemented under apps/web/src/app/api/admin.
 * Kept as a named helper for http.test.ts's admin-only inventory guard; the
 * full-surface guard (http-chat.test.ts) uses discoverRoutes(API_DIR/…) +
 * discoverPublicEndpoints() instead.
 */
export function discoverAdminEndpoints(adminDir: string = ADMIN_API_DIR): AdminEndpoint[] {
  return discoverRoutes(adminDir, "/api/admin");
}

/** Every (method, route) pair implemented under apps/web/src/app/v1 (→ /v1/*). */
export function discoverPublicEndpoints(publicDir: string = PUBLIC_API_DIR): AdminEndpoint[] {
  return discoverRoutes(publicDir, "/v1");
}
