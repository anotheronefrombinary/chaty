/**
 * Structured JSON logging — one JSON object per line on stdout (info) or
 * stderr (warn/error), ready for container log shippers.
 *
 * This module is the only sanctioned way this package writes to the console:
 * no bare console.log anywhere else. Never log credentials or PII
 * (CLAUDE.md iron rule 6) — job payloads here are ids by design (§14.5).
 */

type Level = "info" | "warn" | "error";

export type LogFields = Record<string, unknown>;

function emit(level: Level, msg: string, fields?: LogFields): void {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    service: "chaty-worker",
    msg,
    ...fields,
  });
  const stream = level === "info" ? process.stdout : process.stderr;
  stream.write(`${line}\n`);
}

export const log = {
  info: (msg: string, fields?: LogFields): void => emit("info", msg, fields),
  warn: (msg: string, fields?: LogFields): void => emit("warn", msg, fields),
  error: (msg: string, fields?: LogFields): void => emit("error", msg, fields),
};

/** Normalize an unknown thrown value into loggable fields. */
export function errorFields(err: unknown): LogFields {
  if (err instanceof Error) {
    return {
      error: {
        name: err.name,
        message: err.message,
        stack: err.stack,
        ...(err.cause !== undefined ? { cause: String(err.cause) } : {}),
      },
    };
  }
  return { error: String(err) };
}
