/** Pure, secret-free share scope validation and header summary derivation. */

import type { NotePermissions, NoteShare, ShareLink } from "../contracts/wiki";

export type ShareScopeKind = "idle" | "loading" | "unavailable" | "nonAdmin" | "ownerReady";

export type ShareSummaryTone = "neutral" | "public" | "invite" | "restricted" | "unknown";

export type ShareSummaryLabelKey =
  | "shareClarity.summaryLoading"
  | "shareClarity.summaryUnknown"
  | "shareClarity.summaryCanView"
  | "shareClarity.summaryCanEdit"
  | "shareClarity.summaryPagePublic"
  | "shareClarity.summaryWorkspacePublic"
  | "shareClarity.summaryPageInvite"
  | "shareClarity.summaryDirectShares"
  | "shareClarity.summaryRestricted"
  | "shareClarity.summaryNoPagePublic"
  | "shareClarity.summaryWorkspaceOnly";

export interface ShareScopeSummary {
  kind: ShareScopeKind;
  tone: ShareSummaryTone;
  labelKey: ShareSummaryLabelKey;
  read: boolean;
  write: boolean;
  admin: boolean;
  pagePublicActive: boolean;
  workspacePublicActive: boolean;
  pageInviteActive: boolean;
  workspaceInviteActive: boolean;
  hasDirectShares: boolean;
  restricted: boolean | null;
  soonestExpiryMs: number | null;
}

const TOKEN_RE = /^[A-Za-z0-9_-]{8,}$/;

const UNKNOWN_SUMMARY: ShareScopeSummary = {
  kind: "unavailable",
  tone: "unknown",
  labelKey: "shareClarity.summaryUnknown",
  read: false,
  write: false,
  admin: false,
  pagePublicActive: false,
  workspacePublicActive: false,
  pageInviteActive: false,
  workspaceInviteActive: false,
  hasDirectShares: false,
  restricted: null,
  soonestExpiryMs: null,
};

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function loadingShareSummary(): ShareScopeSummary {
  return {
    ...UNKNOWN_SUMMARY,
    kind: "loading",
    tone: "neutral",
    labelKey: "shareClarity.summaryLoading",
  };
}

export function workspaceOnlyShareSummary(): ShareScopeSummary {
  return {
    ...UNKNOWN_SUMMARY,
    kind: "idle",
    tone: "neutral",
    labelKey: "shareClarity.summaryWorkspaceOnly",
  };
}

export function unknownShareSummary(): ShareScopeSummary {
  return UNKNOWN_SUMMARY;
}

export function isValidExpiry(
  expires: unknown,
  nowMs: number,
): {
  valid: boolean;
  active: boolean;
  ms: number | null;
} {
  // Only explicit null means unlimited; missing/empty/malformed values are invalid.
  if (expires === null) {
    return { valid: true, active: true, ms: null };
  }
  if (typeof expires !== "string" || expires.trim().length === 0) {
    return { valid: false, active: false, ms: null };
  }
  const parsed = Date.parse(expires);
  if (!Number.isFinite(parsed)) return { valid: false, active: false, ms: null };
  return { valid: true, active: parsed > nowMs, ms: parsed };
}

export function validatePermissions(
  value: unknown,
  expectedNoteId: string,
): NotePermissions | null {
  if (!value || typeof value !== "object") return null;
  const p = value as Partial<NotePermissions> & Record<string, unknown>;
  if (p.id !== expectedNoteId || typeof p.read !== "boolean" || typeof p.write !== "boolean") {
    return null;
  }
  if (typeof p.admin !== "boolean") return null;
  if (p.admin) {
    if (p.read !== true) return null;
    if (typeof p.restricted !== "boolean") return null;
    if (p.parent_id !== null && !isNonEmptyString(p.parent_id)) return null;
    if (!Array.isArray(p.grants)) return null;
    for (const grant of p.grants) {
      if (!grant || typeof grant !== "object") return null;
      const g = grant as { subject_kind?: unknown; subject_id?: unknown };
      if (g.subject_kind !== "user" && g.subject_kind !== "group") return null;
      if (!isNonEmptyString(g.subject_id)) return null;
    }
  } else if (p.grants !== undefined) {
    if (!Array.isArray(p.grants)) return null;
    for (const grant of p.grants) {
      if (!grant || typeof grant !== "object") return null;
      const g = grant as { subject_kind?: unknown; subject_id?: unknown };
      if (g.subject_kind !== "user" && g.subject_kind !== "group") return null;
      if (!isNonEmptyString(g.subject_id)) return null;
    }
  }
  return p as NotePermissions;
}

export function validateShareLinks(
  value: unknown,
  expectedScope: "note" | "workspace",
  expectedWorkspaceId: string,
  expectedNoteId: string | null,
  nowMs: number,
): { links: ShareLink[]; soonestExpiryMs: number | null } | null {
  if (!Array.isArray(value)) return null;
  const active: ShareLink[] = [];
  let soonest: number | null = null;
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const link = item as Partial<ShareLink> & Record<string, unknown>;
    if (
      !isNonEmptyString(link.id) ||
      typeof link.token !== "string" ||
      !TOKEN_RE.test(link.token) ||
      link.scope_type !== expectedScope ||
      !isNonEmptyString(link.workspace_id) ||
      link.workspace_id !== expectedWorkspaceId
    ) {
      return null;
    }
    if (expectedScope === "note") {
      if (!isNonEmptyString(expectedNoteId) || link.note_id !== expectedNoteId) return null;
    } else if (link.note_id !== null) {
      return null;
    }
    if (link.access_mode !== "invite" && link.access_mode !== "public_read") return null;
    if (link.role !== "viewer" && link.role !== "editor") return null;
    if (link.access_mode === "public_read" && link.role !== "viewer") return null;
    if (!("expires" in link)) return null;
    const exp = isValidExpiry(link.expires, nowMs);
    if (!exp.valid) return null;
    if (exp.active) {
      active.push(link as ShareLink);
      if (exp.ms !== null && (soonest === null || exp.ms < soonest)) {
        soonest = exp.ms;
      }
    }
  }
  return { links: active, soonestExpiryMs: soonest };
}

export function validateNoteShares(value: unknown): NoteShare[] | null {
  if (!Array.isArray(value)) return null;
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const s = item as Partial<NoteShare>;
    if (!isNonEmptyString(s.id) || (s.role !== "viewer" && s.role !== "editor")) return null;
  }
  return value as NoteShare[];
}

export function summarizeNonAdminScope(perms: NotePermissions): ShareScopeSummary {
  return {
    kind: "nonAdmin",
    tone: "neutral",
    labelKey: perms.write ? "shareClarity.summaryCanEdit" : "shareClarity.summaryCanView",
    read: perms.read,
    write: perms.write,
    admin: false,
    pagePublicActive: false,
    workspacePublicActive: false,
    pageInviteActive: false,
    workspaceInviteActive: false,
    hasDirectShares: false,
    restricted: null,
    soonestExpiryMs: null,
  };
}

export function summarizeOwnerScope(
  perms: NotePermissions,
  noteShares: NoteShare[],
  noteLinks: ShareLink[],
  workspaceLinks: ShareLink[],
  soonestExpiryMs: number | null,
): ShareScopeSummary {
  const pagePublicActive = noteLinks.some((l) => l.access_mode === "public_read");
  const workspacePublicActive = workspaceLinks.some((l) => l.access_mode === "public_read");
  const pageInviteActive = noteLinks.some((l) => l.access_mode === "invite");
  const workspaceInviteActive = workspaceLinks.some((l) => l.access_mode === "invite");
  const hasDirectShares = noteShares.length > 0;
  const restricted = perms.restricted === true;

  let tone: ShareSummaryTone = "neutral";
  let labelKey: ShareSummaryLabelKey = "shareClarity.summaryNoPagePublic";
  if (pagePublicActive) {
    tone = "public";
    labelKey = "shareClarity.summaryPagePublic";
  } else if (workspacePublicActive) {
    tone = "public";
    labelKey = "shareClarity.summaryWorkspacePublic";
  } else if (pageInviteActive) {
    tone = "invite";
    labelKey = "shareClarity.summaryPageInvite";
  } else if (hasDirectShares) {
    tone = "neutral";
    labelKey = "shareClarity.summaryDirectShares";
  } else if (restricted) {
    tone = "restricted";
    labelKey = "shareClarity.summaryRestricted";
  }

  return {
    kind: "ownerReady",
    tone,
    labelKey,
    read: perms.read,
    write: perms.write,
    admin: true,
    pagePublicActive,
    workspacePublicActive,
    pageInviteActive,
    workspaceInviteActive,
    hasDirectShares,
    restricted,
    soonestExpiryMs,
  };
}
