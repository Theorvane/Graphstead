import type { WikiClient, ClientOptions, SessionBindings } from "../../contracts/wiki";

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export interface HttpClientDependencies extends SessionBindings {
  fetch: typeof globalThis.fetch;
}

/** Browser adapter. No credentials or globals are captured at import time. */
export function createHttpClient({
  fetch,
  getCsrf,
  getWorkspaceId,
  onUnauthorized,
  onSemantic,
}: HttpClientDependencies): WikiClient {
  return async (path: string, options: ClientOptions = {}) => {
    const headers: Record<string, string> = { ...options.headers };
    const workspaceId = getWorkspaceId?.();
    if (workspaceId && !headers["X-Workspace-Id"]) {
      headers["X-Workspace-Id"] = workspaceId;
    }
    let body = options.body;
    if (options.method && options.method !== "GET") {
      headers["X-CSRF"] ??= getCsrf() || "";
      if (!(body instanceof FormData)) {
        headers["Content-Type"] = "application/json";
        body = JSON.stringify(body || {});
      }
    }
    const response = await fetch("/api" + path, {
      ...options,
      body: body as BodyInit | undefined,
      headers,
    });
    if (!response.ok) {
      const payload: unknown = await response.json().catch(() => null);
      if (response.status === 401) onUnauthorized?.();
      const fields =
        payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
      const message = fields.detail || fields.error;
      throw new ApiError(
        typeof message === "string" ? message : "Request failed",
        response.status,
        typeof message === "string" ? undefined : "REQUEST_FAILED",
      );
    }
    if (path.startsWith("/search"))
      onSemantic?.(response.headers.get("X-Semantic-Available") !== "false");
    if (response.status === 204 || response.status === 205) return undefined;
    return response.json();
  };
}
