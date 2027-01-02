import type { WikiClient, ClientOptions, SessionBindings } from "../../contracts/wiki";
import {
  isHeadingAnchorList,
  isHeadingAnchorLive,
  isHeadingPending,
  isHeadingAnchorRetired,
  isMeetingAdoptionCommitResult,
  isMeetingAdoptionPreview,
  isSavedSearch,
  isSavedSearchDelete,
  isSavedSearchList,
  isSectionBacklinkGroupPage,
  isSectionBacklinksSummary,
  isSectionLink,
  isSectionLinkDelete,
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
const sectionLinksUnreadableCode = "section_links_response_unreadable";
function unreadableSectionLinks() {
  return new ApiError("Section link response unreadable", 502, sectionLinksUnreadableCode);
}
type SectionRoute =
  | { kind: "headings"; noteId: string }
  | { kind: "heading"; noteId: string; anchorId: string }
  | { kind: "backlinks"; noteId: string; anchorId: string | null }
  | { kind: "create"; noteId: string }
  | { kind: "update"; noteId: string; linkId: string }
  | { kind: "delete"; noteId: string; linkId: string };
function decodeSectionSegment(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}
function sectionRequestRoute(pathname: string, query: string, method: string): SectionRoute | null {
  let match = /^\/notes\/([^/]+)\/headings$/.exec(pathname);
  if (match) {
    const noteId = decodeSectionSegment(match[1]);
    return noteId ? { kind: "headings", noteId } : null;
  }
  match = /^\/notes\/([^/]+)\/headings\/([^/]+)$/.exec(pathname);
  if (match) {
    const noteId = decodeSectionSegment(match[1]);
    const anchorId = decodeSectionSegment(match[2]);
    return noteId && anchorId ? { kind: "heading", noteId, anchorId } : null;
  }
  if (/^\/notes\/([^/]+)\/section-backlinks$/.test(pathname)) {
    match = /^\/notes\/([^/]+)\/section-backlinks$/.exec(pathname)!;
    const noteId = decodeSectionSegment(match[1]);
    const anchor = new URLSearchParams(query).get("anchor");
    return noteId ? { kind: "backlinks", noteId, anchorId: anchor } : null;
  }
  match = /^\/notes\/([^/]+)\/section-links$/.exec(pathname);
  if (match) {
    const noteId = decodeSectionSegment(match[1]);
    return noteId ? { kind: "create", noteId } : null;
  }
  match = /^\/notes\/([^/]+)\/section-links\/([^/]+)$/.exec(pathname);
  if (match) {
    const noteId = decodeSectionSegment(match[1]);
    const linkId = decodeSectionSegment(match[2]);
    return noteId && linkId
      ? { kind: method === "DELETE" ? "delete" : "update", noteId, linkId }
      : null;
  }
  return null;
}
function sameSectionId(left: string, right: string) {
  return left.toLowerCase() === right.toLowerCase();
}
function sameInlineId(left: unknown, right: string) {
  return typeof left === "string" && sameSectionId(left, right);
}
function bodyRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
async function readSectionResponse(
  route: SectionRoute,
  method: string,
  status: number,
  response: Response,
  body: unknown,
): Promise<unknown> {
  if (status === 204 || status === 205) throw unreadableSectionLinks();
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw unreadableSectionLinks();
  }
  if (payload === null || payload === undefined) throw unreadableSectionLinks();
  if (route.kind === "headings" && method === "GET") {
    if (status === 202) {
      if (!isHeadingPending(payload) || !sameSectionId(payload.note_id, route.noteId))
        throw unreadableSectionLinks();
      return payload;
    }
    if (
      status !== 200 ||
      !isHeadingAnchorList(payload) ||
      !sameSectionId(payload.note_id, route.noteId)
    )
      throw unreadableSectionLinks();
    return payload;
  }
  if (route.kind === "heading" && method === "GET") {
    if (status === 202) {
      if (!isHeadingPending(payload) || !sameSectionId(payload.note_id, route.noteId))
        throw unreadableSectionLinks();
      return payload;
    }
    if (
      status !== 200 ||
      !isHeadingAnchorLive(payload) ||
      !sameSectionId(payload.note_id, route.noteId) ||
      !sameSectionId(payload.anchor_id, route.anchorId)
    )
      throw unreadableSectionLinks();
    return payload;
  }
  if (route.kind === "backlinks" && method === "GET") {
    if (status === 202) {
      if (!isHeadingPending(payload) || !sameSectionId(payload.note_id, route.noteId))
        throw unreadableSectionLinks();
      return payload;
    }
    if (status !== 200) throw unreadableSectionLinks();
    if (route.anchorId === null) {
      if (!isSectionBacklinksSummary(payload) || !sameSectionId(payload.note_id, route.noteId))
        throw unreadableSectionLinks();
      return payload;
    }
    if (
      !isSectionBacklinkGroupPage(payload) ||
      !sameSectionId(payload.note_id, route.noteId) ||
      !sameSectionId(payload.anchor.anchor_id, route.anchorId)
    )
      throw unreadableSectionLinks();
    return payload;
  }
  if (route.kind === "create" && method === "POST") {
    if (status !== 200 && status !== 201) throw unreadableSectionLinks();
    if (!isSectionLink(payload) || !sameSectionId(payload.source_note_id, route.noteId))
      throw unreadableSectionLinks();
    const request = bodyRecord(body);
    if (
      !sameInlineId(request.target_note_id, payload.target_note_id) ||
      !sameInlineId(request.target_anchor_id, payload.target_anchor_id) ||
      request.label_mode !== payload.label_mode ||
      (payload.label_mode === "static" && request.caption !== payload.caption) ||
      payload.version !== 1
    )
      throw unreadableSectionLinks();
    return payload;
  }
  if (route.kind === "update" && method === "PATCH") {
    if (status !== 200) throw unreadableSectionLinks();
    if (
      !isSectionLink(payload) ||
      !sameSectionId(payload.source_note_id, route.noteId) ||
      !sameSectionId(payload.id, route.linkId)
    )
      throw unreadableSectionLinks();
    const request = bodyRecord(body);
    if (
      !sameInlineId(request.target_note_id, payload.target_note_id) ||
      !sameInlineId(request.target_anchor_id, payload.target_anchor_id) ||
      request.label_mode !== payload.label_mode ||
      (payload.label_mode === "static" && request.caption !== payload.caption) ||
      typeof request.expected_link_version !== "number" ||
      payload.version !== request.expected_link_version + 1
    )
      throw unreadableSectionLinks();
    return payload;
  }
  if (route.kind === "delete" && method === "DELETE") {
    if (status !== 200) throw unreadableSectionLinks();
    if (!isSectionLinkDelete(payload) || !sameSectionId(payload.id, route.linkId))
      throw unreadableSectionLinks();
    return payload;
  }
  throw unreadableSectionLinks();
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
    const requestBody = init.body;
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
    const method = (init.method || "GET").toUpperCase();
    const queryIndex = path.indexOf("?");
    const pathname = queryIndex >= 0 ? path.slice(0, queryIndex) : path;
    const query = queryIndex >= 0 ? path.slice(queryIndex + 1) : "";
    const sectionRoute = sectionRequestRoute(pathname, query, method);
    if (!response.ok) {
      if (method === "GET" && sectionRoute?.kind === "heading" && response.status === 410) {
        let retired: unknown;
        try {
          retired = await response.json();
        } catch {
          throw unreadableSectionLinks();
        }
        if (
          !isHeadingAnchorRetired(retired) ||
          !sameSectionId(retired.note_id, sectionRoute.noteId) ||
          !sameSectionId(retired.anchor_id, sectionRoute.anchorId)
        )
          throw unreadableSectionLinks();
        return retired as never;
      }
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
    if (sectionRoute) {
      return (await readSectionResponse(
        sectionRoute,
        method,
        response.status,
        response,
        requestBody,
      )) as never;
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
    if (response.status === 204 || response.status === 205) return undefined;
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
