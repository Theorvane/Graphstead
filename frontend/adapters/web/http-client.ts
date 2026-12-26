import type { WikiClient, ClientOptions, SessionBindings } from "../../contracts/wiki";

export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}
export interface HttpClientDependencies extends SessionBindings {
  fetch: typeof globalThis.fetch;
}

/** Browser adapter. No credentials or globals are captured at import time. */
export function createHttpClient({
  fetch,
  getCsrf,
  onUnauthorized,
  onSemantic,
}: HttpClientDependencies): WikiClient {
  return async (path: string, options: ClientOptions = {}) => {
    const headers: Record<string, string> = { ...options.headers };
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
      const payload: unknown = await response
        .json()
        .catch(() => ({ detail: "요청을 처리하지 못했습니다." }));
      if (response.status === 401) onUnauthorized?.();
      const fields =
        payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
      const message = fields.detail || fields.error;
      throw new ApiError(typeof message === "string" ? message : "요청 실패", response.status);
    }
    if (path.startsWith("/search"))
      onSemantic?.(response.headers.get("X-Semantic-Available") !== "false");
    return response.json();
  };
}
