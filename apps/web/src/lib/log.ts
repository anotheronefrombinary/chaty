/**
 * Shared structured logger for apps/web (final-audit §14.5 gap: "Web tier has NO
 * shared structured logger — a mix of hand-rolled JSON lines and unparseable
 * console.error('msg', obj) calls a log aggregator cannot index").
 *
 * Contract: exactly ONE JSON object per line, so every log surface is
 * machine-parseable:
 *
 *   {"ts":"…","level":"error","source":"chaty.webhook.stripe","event":"processing_error", …fields}
 *
 * PII posture (CLAUDE.md iron rule 6 / SPEC §14.5): a field is only ever an
 * opaque id / count / status / short reason — NEVER a customer message body, a
 * credential, or an email. Errors are reduced to {name, message} via
 * errorFields() so a stack can never smuggle a request body onto stdout; full
 * stacks + breadcrumbs go to Sentry (captureServerException), not the log line.
 *
 * Deliberately dependency-free (plain console) so it is safe on every runtime
 * (node + edge) and adds nothing to the client bundle when tree-shaken. The
 * level→stream mapping mirrors the prior ad-hoc calls: warn/error → stderr,
 * info/debug → stdout.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
  /** A sub-logger with a more specific source, inheriting nothing else. */
  child(source: string): Logger;
}

/** Canonical `source` values — one per web log surface (extend as needed). */
export const LOG_SOURCE = {
  web: "chaty.web",
  ops: "chaty.ops",
  chat: "chaty.chat",
  platform: "chaty.platform",
  webhookStripe: "chaty.webhook.stripe",
  channelTelegram: "chaty.channel.telegram",
  channelMeta: "chaty.channel.meta",
  channelWhatsapp: "chaty.channel.whatsapp",
} as const;

/**
 * Reduce an unknown thrown value to a pair of safe, indexable fields. Only the
 * error class name + its (short) message survive — the stack is intentionally
 * dropped from the log line (it can contain file paths / interpolated values);
 * Sentry keeps the full stack.
 */
export function errorFields(err: unknown): { error: string; errorName?: string } {
  if (err instanceof Error) {
    return { error: err.message, errorName: err.name };
  }
  return { error: String(err) };
}

/** JSON.stringify that never throws (circular refs / BigInt) and flattens Errors. */
function safeStringify(value: Record<string, unknown>): string {
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(value, (_key, v) => {
      if (v instanceof Error) return { name: v.name, message: v.message };
      if (typeof v === "bigint") return v.toString();
      if (typeof v === "object" && v !== null) {
        if (seen.has(v)) return "[circular]";
        seen.add(v);
      }
      return v;
    });
  } catch {
    // Last-resort: never let logging throw into a request path.
    return JSON.stringify({ level: value.level, source: value.source, event: value.event });
  }
}

function emit(level: LogLevel, source: string, event: string, fields?: LogFields): void {
  const line = safeStringify({
    ts: new Date().toISOString(),
    level,
    source,
    event,
    ...(fields ?? {}),
  });
  // warn/error → stderr (where the prior console.error lines went); info/debug → stdout.
  if (level === "error" || level === "warn") console.error(line);
  else console.log(line);
}

/** Build a logger bound to a `source`. Reuse a single instance per surface. */
export function createLogger(source: string): Logger {
  return {
    debug: (event, fields) => emit("debug", source, event, fields),
    info: (event, fields) => emit("info", source, event, fields),
    warn: (event, fields) => emit("warn", source, event, fields),
    error: (event, fields) => emit("error", source, event, fields),
    child: (childSource) => createLogger(childSource),
  };
}

/** The default web logger (source "chaty.web"). */
export const log: Logger = createLogger(LOG_SOURCE.web);
