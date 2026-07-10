/**
 * Classify a model-call failure as a LiteLLM budget-exceeded event (SPEC §5.4).
 *
 * §5.4 is emphatic: a budget hit is an OPS alert (auto-raise + investigate),
 * NEVER the customer-facing zero-balance offline fallback — a tenant WITH credits
 * in the bank must never be told the assistant is "temporarily offline" because a
 * key's USD cap fired. So the handler distinguishes this from an ordinary model
 * error only to route the OPS alert; the customer sees the same generic
 * "try again" in both cases (and the credit is refunded either way).
 *
 * LiteLLM signals budget exhaustion with an HTTP 400 whose body names the budget
 * (e.g. "ExceededBudget", "max_budget", "Budget has been exceeded"). We match on
 * that text across the error's message/body/cause chain — best-effort, since the
 * exact shape depends on the LiteLLM version and can only be pinned against a
 * live proxy (flagged in the build report).
 */

const BUDGET_RE = /budget/i;
const EXCEEDED_RE = /exceed|over.?budget|max_budget|insufficient/i;

function collectStrings(error: unknown, depth = 0, acc: string[] = []): string[] {
  if (depth > 6 || error === null || error === undefined) return acc;
  if (typeof error === "string") {
    acc.push(error);
    return acc;
  }
  if (typeof error !== "object") return acc;
  const obj = error as Record<string, unknown>;
  for (const key of ["message", "responseBody", "body", "data", "error", "detail", "type"]) {
    const v = obj[key];
    if (typeof v === "string") acc.push(v);
    else if (v && typeof v === "object") collectStrings(v, depth + 1, acc);
  }
  if (obj.cause) collectStrings(obj.cause, depth + 1, acc);
  return acc;
}

/** True when the failure looks like a LiteLLM virtual-key budget exhaustion. */
export function isBudgetExceeded(error: unknown): boolean {
  const haystack = collectStrings(error).join(" \n ");
  return BUDGET_RE.test(haystack) && EXCEEDED_RE.test(haystack);
}
