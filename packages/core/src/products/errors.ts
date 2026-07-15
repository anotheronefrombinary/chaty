/**
 * Typed domain errors for @chaty/core services. API routes map these to HTTP
 * statuses (validation → 400, conflict → 409, not_found → 404, config → 422)
 * without string-matching messages.
 */
export type CoreErrorCode = "validation" | "conflict" | "not_found" | "config" | "unprocessable";

export class CoreError extends Error {
  readonly code: CoreErrorCode;

  constructor(code: CoreErrorCode, message: string) {
    super(message);
    this.name = "CoreError";
    this.code = code;
  }
}

/** True when the value quacks like a CoreError (survives duplicated module instances). */
export function isCoreError(value: unknown): value is CoreError {
  return (
    value instanceof CoreError ||
    (typeof value === "object" &&
      value !== null &&
      (value as { name?: unknown }).name === "CoreError" &&
      typeof (value as { code?: unknown }).code === "string" &&
      typeof (value as { message?: unknown }).message === "string")
  );
}

/**
 * Translate a Postgres unique-constraint violation (raised through drizzle,
 * possibly wrapped) into a CoreError conflict; rethrows anything else.
 */
export function translateDbError(error: unknown, context: string): never {
  let cursor: unknown = error;
  for (let depth = 0; depth < 5 && cursor instanceof Error; depth++) {
    const code = (cursor as Error & { code?: unknown }).code;
    if (code === "23505") {
      const constraint = (cursor as Error & { constraint?: unknown }).constraint;
      throw new CoreError(
        "conflict",
        `${context}: a row with the same unique key already exists${
          typeof constraint === "string" ? ` (${constraint})` : ""
        }`,
      );
    }
    // Belt (§8): a foreign-key violation should 404, never 500. In-tenant id
    // resolution is the primary gate (FK checks BYPASS RLS); this catches any
    // missed path so a bad nested id maps to not_found instead of a raw 500.
    if (code === "23503") {
      const constraint = (cursor as Error & { constraint?: unknown }).constraint;
      throw new CoreError(
        "not_found",
        `${context}: referenced row does not exist${
          typeof constraint === "string" ? ` (${constraint})` : ""
        }`,
      );
    }
    cursor = cursor.cause;
  }
  throw error;
}
