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

/**
 * v1.2 multi-workspace, stale-tab belt: the tab's believed-active workspace,
 * echoed on every admin request as X-Chaty-Workspace (server 409s on
 * mismatch — see requireTenant). Set by the dashboard shell whenever the
 * tenant query resolves; deliberately module-level PER TAB, because per-tab
 * staleness is exactly what the header detects.
 */
let assertedWorkspaceId: string | null = null;

export function setAssertedWorkspace(id: string | null): void {
  assertedWorkspaceId = id;
}

export async function apiFetch<T>(
  input: string,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(input, {
    ...init,
    headers: {
      ...(init?.body && !(init.body instanceof FormData)
        ? { "Content-Type": "application/json" }
        : {}),
      ...(assertedWorkspaceId
        ? { "X-Chaty-Workspace": assertedWorkspaceId }
        : {}),
      ...init?.headers,
    },
  });
  if (!response.ok) {
    const error = await readApiError(response);
    if (error.code === "workspace_changed" && typeof window !== "undefined") {
      // Another tab switched the active workspace — this tab's UI is stale.
      window.location.reload();
    }
    throw error;
  }
  return (await response.json()) as T;
}
