/**
 * Shared fetch helper for the session-cookie-authed admin API.
 * Error bodies follow the guard contract: { error: code, message: human }.
 */

export class ApiError extends Error {
  readonly status: number;
  /** Machine-readable code from the API ("no_tenant", "invalid_body", …). */
  readonly code: string | null;

  constructor(status: number, message: string, code: string | null = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

interface ErrorBody {
  error?: unknown;
  message?: unknown;
}

export async function readApiError(response: Response): Promise<ApiError> {
  let message = `Request failed (${response.status})`;
  let code: string | null = null;
  try {
    const body = (await response.json()) as ErrorBody;
    if (body && typeof body === "object") {
      if (typeof body.error === "string") code = body.error;
      if (typeof body.message === "string") message = body.message;
      else if (code) message = code;
    }
  } catch {
    // non-JSON error body — keep the status message
  }
  return new ApiError(response.status, message, code);
}

export async function apiFetch<T>(
  input: string,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(input, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });
  if (!response.ok) throw await readApiError(response);
  return (await response.json()) as T;
}
