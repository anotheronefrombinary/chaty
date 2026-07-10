#!/usr/bin/env node
//
// chaty load / soak test (SPEC §14.1; audit LOW "No load/soak/concurrency testing
// anywhere; the '~10 req/s → move to Redis' claim has no measurement ritual").
//
// This validates the ONE quantitative assumption the spec makes about the abuse
// gate: that the UNLOGGED-Postgres durable rate limiter (`rate_counters`,
// upsert-increment, packages/db incrementRateCounter) is "adequate below ~10
// req/s; move to Redis only when measured contention says so." It drives the EXACT
// production upsert under sustained concurrency and reports throughput, latency
// percentiles, peak DB connections, and lock/row contention — so the Redis
// decision is made on numbers, not vibes.
//
// Two modes:
//   --mode=limiter (default)  Real pg pool, N concurrent workers running the exact
//                             `rate_counters` INSERT…ON CONFLICT DO UPDATE against
//                             canary buckets. Safe: canary namespace + cleanup; the
//                             web app does not yet write this table. RUNNABLE HERE.
//   --mode=http               Sustained POST against a web instance's /v1/chat (+
//                             /v1/stream if present). Point this at a STAGING web
//                             started with MODEL_PROVIDER=mock so it costs nothing —
//                             NOT at prod. Body/headers are operator-supplied.
//
// Run (limiter, against the compose Postgres via the app connection string):
//   node --env-file=/var/chaty/.env scripts/loadtest.mts --mode=limiter \
//        --concurrency=16 --duration=10 --buckets=4
//   # hot-row worst case (all hits on ONE counter — the tenant/day burst):
//   node --env-file=/var/chaty/.env scripts/loadtest.mts --buckets=1 --concurrency=32
//
// Run (http, against a mock staging web on :3100):
//   node scripts/loadtest.mts --mode=http --base-url=http://127.0.0.1:3100 \
//        --path=/v1/chat --concurrency=8 --duration=20 \
//        --header='x-public-key: pk_canary' --body='{"message":"hi"}'
//
// Env: DATABASE_URL (app pool) or LOADTEST_DATABASE_URL to override the target.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

// ---- tiny .env fallback (so it also works without --env-file) --------------
function loadDotEnv(path: string): void {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return;
  }
  for (const line of raw.split("\n")) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/i);
    if (!m) continue;
    const key = m[1];
    if (process.env[key] !== undefined) continue;
    let val = m[2];
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

// ---- arg parsing -----------------------------------------------------------
type Args = Record<string, string | boolean>;
function parseArgs(argv: string[]): Args {
  const out: Args = {};
  for (const a of argv) {
    const m = a.match(/^--([^=]+)(?:=(.*))?$/);
    if (!m) continue;
    out[m[1]] = m[2] === undefined ? true : m[2];
  }
  return out;
}
const args = parseArgs(process.argv.slice(2));
const num = (k: string, d: number): number => {
  const v = args[k];
  return v === undefined ? d : Number(v);
};
const str = (k: string, d: string): string => {
  const v = args[k];
  return typeof v === "string" ? v : d;
};

// ---- percentile helper -----------------------------------------------------
function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}
function report(name: string, latencies: number[], elapsedMs: number, errors: number): void {
  const s = [...latencies].sort((a, b) => a - b);
  const ok = latencies.length;
  const rps = (ok / (elapsedMs / 1000)) || 0;
  console.log(`\n── ${name} ─────────────────────────────────────────`);
  console.log(`  ops ok        : ${ok}`);
  console.log(`  errors        : ${errors}`);
  console.log(`  wall time     : ${(elapsedMs / 1000).toFixed(2)} s`);
  console.log(`  throughput    : ${rps.toFixed(1)} ops/s`);
  console.log(`  latency (ms)  : p50=${pct(s, 50).toFixed(1)}  p90=${pct(s, 90).toFixed(1)}  p95=${pct(s, 95).toFixed(1)}  p99=${pct(s, 99).toFixed(1)}  max=${(s[s.length - 1] ?? NaN).toFixed(1)}`);
}

loadDotEnv("/var/chaty/.env");

const mode = str("mode", "limiter");
const durationS = num("duration", 10);
const concurrency = num("concurrency", 16);

// ---------------------------------------------------------------------------
// LIMITER MODE — exercise the real rate_counters upsert
// ---------------------------------------------------------------------------
async function runLimiter(): Promise<void> {
  const require = createRequire("/var/chaty/packages/db/package.json");
  const pg = require("pg");

  const conn =
    process.env.LOADTEST_DATABASE_URL ||
    process.env.DATABASE_URL ||
    "";
  if (!conn) {
    console.error("no DATABASE_URL / LOADTEST_DATABASE_URL — pass --env-file=/var/chaty/.env");
    process.exit(2);
  }
  const buckets = Math.max(1, num("buckets", 4));
  const windowSec = num("window", 3600); // 1h fixed window (matches IP 60/h cap)
  const runId = `loadtest:${process.pid}:${Date.now()}`;
  const bucketNames = Array.from({ length: buckets }, (_, i) => `${runId}:b${i}`);

  // One connection per worker so we measure real connection-level contention.
  const pool = new pg.Pool({ connectionString: conn, max: concurrency });

  // The EXACT production statement from packages/db incrementRateCounter().
  const UPSERT = `
    with p as (select $1::text as bucket, $2::bigint as win_sec),
    w as (
      select p.bucket, p.win_sec,
        to_timestamp(floor(extract(epoch from now()) / p.win_sec) * p.win_sec) as window_start
      from p
    )
    insert into rate_counters (bucket, window_start, expires_at, count)
    select w.bucket, w.window_start, w.window_start + make_interval(secs => w.win_sec::int), 1
    from w
    on conflict (bucket, window_start) do update set count = rate_counters.count + 1
    returning count`;

  // Preflight: table present + writable.
  try {
    const c = await pool.connect();
    await c.query("select 1 from rate_counters limit 1");
    c.release();
  } catch (e) {
    console.error(`rate_counters not reachable on the target DB: ${(e as Error).message}`);
    await pool.end();
    process.exit(2);
  }

  console.log(`\nchaty durable rate-limiter load test`);
  console.log(`  target        : ${conn.replace(/:[^:@/]+@/, ":****@")}`);
  console.log(`  concurrency   : ${concurrency} workers (pool max ${concurrency})`);
  console.log(`  duration      : ${durationS}s`);
  console.log(`  buckets       : ${buckets}  ${buckets === 1 ? "(HOT ROW — worst-case single-counter contention)" : "(spread across counters)"}`);
  console.log(`  window        : ${windowSec}s fixed`);

  const latencies: number[] = [];
  let errors = 0;
  const deadline = Date.now() + durationS * 1000;
  let maxActive = 0;
  let lockWaitsSeen = 0;

  // Contention sampler: peek pg_stat_activity for this run's connections.
  const sampler = setInterval(async () => {
    try {
      const r = await pool.query(
        `select count(*) filter (where state='active') as active,
                count(*) filter (where wait_event_type='Lock') as lock_waits
         from pg_stat_activity
         where datname = current_database() and query ilike '%rate_counters%'`,
      );
      maxActive = Math.max(maxActive, Number(r.rows[0].active));
      lockWaitsSeen += Number(r.rows[0].lock_waits);
    } catch {
      /* sampler is best-effort */
    }
  }, 200);

  async function worker(i: number): Promise<void> {
    while (Date.now() < deadline) {
      const bucket = bucketNames[i % buckets];
      const t0 = performance.now();
      try {
        await pool.query(UPSERT, [bucket, windowSec]);
        latencies.push(performance.now() - t0);
      } catch {
        errors++;
      }
    }
  }

  const start = Date.now();
  await Promise.all(Array.from({ length: concurrency }, (_, i) => worker(i)));
  const elapsed = Date.now() - start;
  clearInterval(sampler);

  report("rate_counters upsert-increment", latencies, elapsed, errors);
  console.log(`  peak active conns (touching rate_counters): ${maxActive}`);
  console.log(`  lock-wait samples observed                 : ${lockWaitsSeen} ${lockWaitsSeen === 0 ? "(no contention)" : "(row-lock contention present)"}`);

  // Cleanup canary rows — never leave loadtest state in the table.
  const del = await pool.query(`delete from rate_counters where bucket like $1`, [`${runId}%`]);
  console.log(`  cleanup       : deleted ${del.rowCount} canary counter row(s)`);

  const rps = latencies.length / (elapsed / 1000);
  const p99 = pct([...latencies].sort((a, b) => a - b), 99);
  // Row-lock waits on a hot counter are EXPECTED and benign — the update is
  // sub-ms. The real signal is whether throughput/latency hold up. Only flag
  // Redis if the limiter can't clear the threshold with healthy tail latency.
  const healthy = rps > 100 && p99 < 100 && errors === 0;
  console.log(`\n  VERDICT vs §14.1 "~10 req/s" assumption:`);
  console.log(`    sustained ${rps.toFixed(0)} upserts/s at ${concurrency} conns` +
    ` — headroom ×${(rps / 10).toFixed(0)} over the 10 req/s move-to-Redis threshold` +
    ` (p99 ${p99.toFixed(0)}ms, ${lockWaitsSeen} lock-wait sample(s)).`);
  console.log(`    ${healthy
    ? "→ Postgres durable limiter is ADEQUATE; row-lock waits are inherent to a shared counter and did not degrade throughput. No Redis needed."
    : "→ throughput/tail-latency degraded — investigate; Redis may be warranted."}`);

  await pool.end();
}

// ---------------------------------------------------------------------------
// HTTP MODE — sustained requests against a (mock) web instance
// ---------------------------------------------------------------------------
async function runHttp(): Promise<void> {
  const baseUrl = str("base-url", "http://127.0.0.1:3100");
  const path = str("path", "/v1/chat");
  const url = baseUrl.replace(/\/$/, "") + path;
  const method = str("method", "POST");
  const body = str("body", '{"message":"load test ping"}');
  const headers: Record<string, string> = { "content-type": "application/json" };
  for (const h of ([] as string[]).concat((args.header as string) ?? [])) {
    const idx = h.indexOf(":");
    if (idx > 0) headers[h.slice(0, idx).trim()] = h.slice(idx + 1).trim();
  }

  console.log(`\nchaty HTTP load test  (point at a MOCK-model staging web, never prod)`);
  console.log(`  target        : ${method} ${url}`);
  console.log(`  concurrency   : ${concurrency}   duration: ${durationS}s`);

  const latencies: number[] = [];
  let errors = 0;
  const statuses: Record<string, number> = {};
  const deadline = Date.now() + durationS * 1000;

  async function worker(): Promise<void> {
    while (Date.now() < deadline) {
      const t0 = performance.now();
      try {
        const res = await fetch(url, {
          method,
          headers,
          body: method === "GET" ? undefined : body,
        });
        // drain the stream so latency reflects full response
        await res.text();
        latencies.push(performance.now() - t0);
        statuses[res.status] = (statuses[res.status] ?? 0) + 1;
      } catch {
        errors++;
      }
    }
  }

  const start = Date.now();
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const elapsed = Date.now() - start;

  report(`HTTP ${method} ${path}`, latencies, elapsed, errors);
  console.log(`  status codes  : ${JSON.stringify(statuses)}`);
}

async function main(): Promise<void> {
  if (mode === "http") {
    await runHttp();
  } else if (mode === "limiter") {
    await runLimiter();
  } else {
    console.error(`unknown --mode=${mode} (expected 'limiter' or 'http')`);
    process.exit(2);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
