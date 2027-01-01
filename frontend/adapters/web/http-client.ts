import type { WikiClient, ClientOptions, SessionBindings } from "../../contracts/wiki";
import {
  isMeetingAdoptionCommitResult,
  isMeetingAdoptionPreview,
  isSavedSearch,
  isSavedSearchDelete,
  isSavedSearchList,
} from "../../contracts/wiki.ts";
import { AgentRunStreamError, readAgentRun } from "./agent-run-stream.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const savedSearchUnreadableCode = "saved_search_response_unreadable";
function unreadableSavedSearch() {
  return new ApiError("Saved search response unreadable", 502, savedSearchUnreadableCode);
}
const meetingAdoptionUnreadableCode = "meeting_adoption_response_unreadable";
function unreadableMeetingAdoption() {
  return new ApiError("Meeting adoption response unreadable", 502, meetingAdoptionUnreadableCode);
}
function validSavedSearchPayload(path: string, method: string, payload: unknown) {
  const suffix = path.slice("/saved-searches".length);
  if (method === "GET" && suffix === "") return isSavedSearchList(payload);
  if (method === "POST" && suffix === "") return isSavedSearch(payload);
  if (method === "PATCH" && /^\/[^/]+$/.test(suffix)) {
    return isSavedSearch(payload) && payload.id === suffix.slice(1);
  }
  if (method === "DELETE" && /^\/[^/]+$/.test(suffix)) {
    return isSavedSearchDelete(payload, suffix.slice(1));
  }
  return false;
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
    const { onAgentProgress, ...init } = options;
    const headers: Record<string, string> = { ...init.headers };
    const workspaceId = getWorkspaceId?.();
    if (workspaceId && !headers["X-Workspace-Id"]) {
      headers["X-Workspace-Id"] = workspaceId;
    }
    let body = init.body;
    if (init.method && init.method !== "GET") {
      headers["X-CSRF"] ??= getCsrf() || "";
      if (body instanceof Blob) {
        const contentType = body.type.split(";", 1)[0].trim();
        if (contentType) headers["Content-Type"] = contentType;
        else {
          for (const key of Object.keys(headers)) {
            if (key.toLowerCase() === "content-type") delete headers[key];
          }
        }
      } else if (!(body instanceof FormData)) {
        headers["Content-Type"] = "application/json";
        body = JSON.stringify(body || {});
      }
    }
    const streamRun =
      path === "/agent/run" && init.method === "POST" && typeof onAgentProgress === "function";
    if (streamRun) {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === "accept") delete headers[key];
      }
      headers.Accept = "application/x-ndjson";
    }
    const expectedSessionId =
      streamRun &&
      init.body &&
      typeof init.body === "object" &&
      !(init.body instanceof FormData) &&
      typeof (init.body as Record<string, unknown>).session_id === "string"
        ? ((init.body as Record<string, unknown>).session_id as string)
        : null;
    const response = await fetch("/api" + path, {
      ...init,
      body: body as BodyInit | undefined,
      headers,
    });
    if (!response.ok) {
      const payload: unknown = await response.json().catch(() => null);
      if (response.status === 401) onUnauthorized?.();
      const fields =
        payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
      const message = fields.detail || fields.error;
      const code =
        typeof fields.code === "string"
          ? fields.code
          : typeof message === "string"
            ? undefined
            : "REQUEST_FAILED";
      throw new ApiError(
        typeof message === "string" ? message : "Request failed",
        response.status,
        code,
      );
    }
    if (streamRun && onAgentProgress) {
      try {
        return await readAgentRun(response, onAgentProgress, init.signal, expectedSessionId);
      } catch (err) {
        if (err instanceof AgentRunStreamError) {
          if (err.status === 401) onUnauthorized?.();
          throw new ApiError(err.message, err.status, err.code);
        }
        throw err;
      }
    }
    if (path.startsWith("/search"))
      onSemantic?.(response.headers.get("X-Semantic-Available") !== "false");
    if (path === "/saved-searches" || path.startsWith("/saved-searches/")) {
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw unreadableSavedSearch();
      }
      if (!validSavedSearchPayload(path, (init.method || "GET").toUpperCase(), payload)) {
        throw unreadableSavedSearch();
      }
      return payload as never;
    }
    if (response.status === 204 || response.status === 205) return undefined;
    const method = (init.method || "GET").toUpperCase();
    const meetingAdoptionPreview =
      method === "POST" && /^\/meetings\/[^/]+\/adopt\/preview$/.test(path);
    const meetingAdoptionCommit = method === "POST" && /^\/meetings\/[^/]+\/adopt$/.test(path);
    if (meetingAdoptionPreview || meetingAdoptionCommit) {
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw unreadableMeetingAdoption();
      }
      if (meetingAdoptionPreview && !isMeetingAdoptionPreview(payload)) {
        throw unreadableMeetingAdoption();
      }
      if (meetingAdoptionCommit && !isMeetingAdoptionCommitResult(payload)) {
        throw unreadableMeetingAdoption();
      }
      return payload as never;
    }
    // Meeting mutations may have committed even
    // when a 2xx receipt is truncated. Let callers handle uncertainty.
    const meetingPath =
      path === "/settings/meetings" ||
      path.startsWith("/meetings/") ||
      (path.startsWith("/notes/") && path.includes("/meetings"));
    if (meetingPath || (path === "/knowledge/adoptions/confirm" && init.method === "POST")) {
      return response.json().catch(() => null);
    }
    return response.json();
  };
}
