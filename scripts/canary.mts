/**
 * Synthetic canary probe — SPEC §14.5 ("one scripted chat against a canary
 * tenant every 5 minutes").
 *
 * Drives the REAL agent core end-to-end against a canary tenant:
 *   tenant resolve (DB) → classify/rewrite (model) → retrieval (tools → DB) →
 *   model draft → §16.4 guards → vetted reply.
 * It runs runAgent in PLAYGROUND mode, so it spends NO tenant credit and rides
 * the internal LiteLLM key (§14.2) — under MODEL_PROVIDER=litellm this makes one
 * cheap real turn through the proxy; under the mock belt it is deterministic.
 *
 * Exit 0 on a healthy reply, non-zero on any failure, and always logs a single
 * structured JSON line to stdout (ok) / stderr (failure) for the cron to scrape.
 *
 * Run (tsx comes from @chaty/agent's devDependencies), from the repo root:
 *   pnpm --filter @chaty/agent exec tsx ../../scripts/canary.mts
 *
 * Env:
 *   CANARY_PUBLIC_KEY   (required) the canary tenant's widget public_key (pk_…)
 *   CANARY_MESSAGE      (default "What are your business hours?") — a FACTUAL
 *                       question, so retrieval + guards actually run
 *   CANARY_EXPECT       (optional) substring the reply MUST contain (grounding)
 *   CANARY_REQUIRE_GROUNDED  "1" → an honest-handoff fallback counts as failure
 *   CANARY_MODE         "playground" (default) | "widget" (needs a litellm_key)
 *   CANARY_TIMEOUT_MS   (default 30000) hard cap on the whole turn
 *
 * Schedule with a systemd timer (the integrator wires this):
 *   # /etc/systemd/system/chaty-canary.service
 *   [Unit]
 *   Description=chaty synthetic canary probe
 *   After=network-online.target
 *   [Service]
 *   Type=oneshot
 *   WorkingDirectory=/var/chaty
 *   EnvironmentFile=/var/chaty/.env
 *   Environment=CANARY_PUBLIC_KEY=pk_live_your_canary_tenant
 *   ExecStart=/usr/bin/pnpm --filter @chaty/agent exec tsx ../../scripts/canary.mts
 *   # non-zero exit is captured by the journal; alert off OnFailure= or a log scan
 *
 *   # /etc/systemd/system/chaty-canary.timer
 *   [Unit]
 *   Description=Run the chaty canary every 5 minutes
 *   [Timer]
 *   OnBootSec=2min
 *   OnUnitActiveSec=5min
 *   AccuracySec=30s
 *   [Install]
 *   WantedBy=timers.target
 *   # systemctl enable --now chaty-canary.timer
 */
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

// ---- .env bootstrap (minimal parser; does NOT override an already-set var,
//      so a systemd EnvironmentFile / ambient override always wins) -----------
for (const line of (() => {
  try {
    return readFileSync(path.resolve(here, "../.env"), "utf8").split("\n");
  } catch {
    return [] as string[];
  }
})()) {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed.startsWith("#")) continue;
  const separator = trimmed.indexOf("=");
  if (separator === -1) continue;
  const key = trimmed.slice(0, separator).trim();
  let value = trimmed.slice(separator + 1).trim();
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    value = value.slice(1, -1);
  }
  if (!(key in process.env)) process.env[key] = value;
}

// Bare "@chaty/*" specifiers do not resolve from a repo-root script; the relative
// paths hit the exact files the workspace `exports` map to, so module identity
// (and the shared DB pool registry) is preserved.
import { getAppDb, closePools } from "../packages/db/src/index";
import { runAgent, type AgentMode, type RunAgentInput } from "../packages/agent/src/run";

interface CanaryLog {
  level: "info" | "error";
  source: "chaty.canary";
  event: string;
  ok: boolean;
  [k: string]: unknown;
}

function log(entry: CanaryLog): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry });
  if (entry.ok) console.log(line);
  else console.error(line);
}

function envStr(key: string, fallback: string): string {
  const v = process.env[key];
  return v !== undefined && v.trim() !== "" ? v.trim() : fallback;
}

async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let handle: ReturnType<typeof setTimeout>;
  const timer = new Promise<never>((_, reject) => {
    handle = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([p, timer]);
  } finally {
    clearTimeout(handle!);
  }
}

async function main(): Promise<number> {
  const startedAt = Date.now();
  const publicKey = process.env["CANARY_PUBLIC_KEY"]?.trim();
  if (!publicKey) {
    log({ level: "error", source: "chaty.canary", event: "misconfigured", ok: false, reason: "CANARY_PUBLIC_KEY is required" });
    return 2;
  }

  const message = envStr("CANARY_MESSAGE", "What are your business hours?");
  const expect = process.env["CANARY_EXPECT"]?.trim();
  const requireGrounded = process.env["CANARY_REQUIRE_GROUNDED"] === "1";
  const mode = (envStr("CANARY_MODE", "playground") === "widget" ? "widget" : "playground") as AgentMode;
  const timeoutMs = Number(envStr("CANARY_TIMEOUT_MS", "30000")) || 30_000;

  // 1. tenant resolve — the sanctioned pre-tenant read on the tenants ROOT table
  // (no tenant_id, no RLS), exactly like the /v1/chat handler resolves a key.
  let tenant;
  try {
    tenant = await withTimeout(
      getAppDb().query.tenants.findFirst({ where: (t, { eq }) => eq(t.publicKey, publicKey) }),
      timeoutMs,
      "tenant lookup",
    );
  } catch (err) {
    log({ level: "error", source: "chaty.canary", event: "db_unreachable", ok: false, error: String(err), latencyMs: Date.now() - startedAt });
    return 1;
  }
  if (!tenant) {
    log({ level: "error", source: "chaty.canary", event: "canary_tenant_missing", ok: false, publicKeyPrefix: publicKey.slice(0, 10) });
    return 1;
  }

  // 2. full agent turn: classify → retrieval → model → §16.4 guards → reply.
  const input: RunAgentInput = {
    tenant: {
      id: tenant.id,
      name: tenant.name,
      litellmKey: tenant.litellmKey,
      settings: (tenant.settings ?? {}) as Record<string, unknown>,
    },
    conversation: { id: randomUUID() },
    history: [],
    message,
    mode,
  };

  try {
    const run = await withTimeout(runAgent(input), timeoutMs, "agent turn");
    const reply = run.buffered.text ?? "";
    const latencyMs = Date.now() - startedAt;

    const problems: string[] = [];
    if (reply.trim() === "") problems.push("empty_reply");
    if (expect && !reply.toLowerCase().includes(expect.toLowerCase())) problems.push("expect_not_found");
    if (requireGrounded && run.handoff) problems.push("unexpected_handoff");

    if (problems.length > 0) {
      log({
        level: "error",
        source: "chaty.canary",
        event: "canary_reply_unhealthy",
        ok: false,
        problems,
        latencyMs,
        tenantId: tenant.id,
        mode,
        smalltalk: run.smalltalk,
        handoff: run.handoff,
        toolCalls: run.debug.toolCalls.map((c) => c.toolName),
        guardViolated: run.debug.guard?.violated ?? false,
        replyPreview: reply.slice(0, 120),
      });
      return 1;
    }

    log({
      level: "info",
      source: "chaty.canary",
      event: "canary_ok",
      ok: true,
      latencyMs,
      tenantId: tenant.id,
      mode,
      model: run.debug.model,
      smalltalk: run.smalltalk,
      handoff: run.handoff,
      toolCalls: run.debug.toolCalls.map((c) => c.toolName),
      guardViolated: run.debug.guard?.violated ?? false,
      replyChars: reply.length,
    });
    return 0;
  } catch (err) {
    log({
      level: "error",
      source: "chaty.canary",
      event: "agent_turn_failed",
      ok: false,
      error: String(err),
      latencyMs: Date.now() - startedAt,
      tenantId: tenant.id,
      mode,
    });
    return 1;
  }
}

main()
  .then((code) => closePools().then(() => process.exit(code)))
  .catch((err) => {
    log({ level: "error", source: "chaty.canary", event: "canary_crashed", ok: false, error: String(err) });
    closePools().finally(() => process.exit(1));
  });
