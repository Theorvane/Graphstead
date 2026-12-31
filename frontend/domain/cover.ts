/** Pure cover value rules: exact presets, opaque photo handles, legacy
 *  comparison/fallback and safe credit links shared by every cover surface. */
import type {
  CoverCategoryFilter,
  CoverCredit,
  CoverMediaSize,
  CoverProviderId,
  CoverTarget,
} from "../contracts/covers";

export const COVER_HANDLE_PREFIX = "cover:";
export const COVER_ASSET_HEX_LENGTH = 32;
export const COVER_HANDLE_LENGTH = COVER_HANDLE_PREFIX.length + COVER_ASSET_HEX_LENGTH;
export const MAX_COVER_LENGTH = 64;

export const COVER_PRESET_IDS = [
  "gradient-slate",
  "gradient-dawn",
  "gradient-ocean",
  "gradient-forest",
  "gradient-lavender",
  "gradient-mist",
  "gradient-aurora",
  "solid-sand",
  "solid-blue",
  "solid-moss",
  "solid-plum",
] as const;

export type CoverPresetId = (typeof COVER_PRESET_IDS)[number];

const PRESET_BACKGROUNDS: Record<CoverPresetId, string> = {
  "gradient-slate": "linear-gradient(135deg, var(--tv-obsidian-950) 0%, var(--tv-info) 100%)",
  "gradient-dawn": "linear-gradient(135deg, var(--tv-warning) 0%, var(--tv-danger) 100%)",
  "gradient-ocean": "linear-gradient(135deg, var(--tv-info) 0%, var(--tv-accent) 100%)",
  "gradient-forest": "linear-gradient(135deg, var(--tv-success) 0%, var(--tv-obsidian-950) 100%)",
  "gradient-lavender": "linear-gradient(135deg, var(--tv-accent) 0%, var(--tv-info) 100%)",
  "gradient-mist": "linear-gradient(135deg, var(--tv-border) 0%, var(--tv-obsidian-950) 100%)",
  "gradient-aurora":
    "linear-gradient(135deg, var(--tv-success) 0%, var(--tv-info) 50%, var(--tv-accent) 100%)",
  "solid-sand": "color-mix(in srgb, var(--tv-warning) 35%, var(--tv-surface))",
  "solid-blue": "var(--tv-info)",
  "solid-moss": "var(--tv-success)",
  "solid-plum": "color-mix(in srgb, var(--tv-accent) 55%, var(--tv-obsidian-950))",
};

export const COVER_PRESETS: readonly { id: CoverPresetId; bg: string }[] = COVER_PRESET_IDS.map(
  (id) => ({ id, bg: PRESET_BACKGROUNDS[id] }),
);

const PRESET_SET: ReadonlySet<string> = new Set(COVER_PRESET_IDS);
const COVER_HANDLE_RE = /^cover:[0-9a-f]{32}$/;
const ASSET_HEX_RE = /^[0-9a-f]{32}$/;

export type CoverKind = "none" | "preset" | "photo" | "legacy";

export function isPresetCover(value: unknown): value is CoverPresetId {
  return typeof value === "string" && PRESET_SET.has(value);
}

/** True only for an exact canonical ``cover:<32 lowercase hex>`` handle. */
export function isCoverHandle(value: unknown): value is string {
  return (
    typeof value === "string" && value.length === COVER_HANDLE_LENGTH && COVER_HANDLE_RE.test(value)
  );
}

export function assetHexFromHandle(value: unknown): string | null {
  if (!isCoverHandle(value)) return null;
  return value.slice(COVER_HANDLE_PREFIX.length);
}

export function isAssetHex(value: unknown): value is string {
  return (
    typeof value === "string" && value.length === COVER_ASSET_HEX_LENGTH && ASSET_HEX_RE.test(value)
  );
}

export function coverPresetBackground(value: unknown): string | undefined {
  if (!isPresetCover(value)) return undefined;
  return PRESET_BACKGROUNDS[value];
}

export function coverKind(cover?: string | null): CoverKind {
  if (!cover) return "none";
  if (isPresetCover(cover)) return "preset";
  if (isCoverHandle(cover)) return "photo";
  return "legacy";
}

export function isLegacyCover(cover?: string | null): boolean {
  return coverKind(cover) === "legacy";
}

/** Neutral token fallback for historical values outside the new grammar.
 *  Unknown values are never interpreted as URLs, CSS or provider data. */
export const LEGACY_COVER_FALLBACK_STYLE = { background: "var(--raised)" } as const;

export function legacyCoverFallback(cover?: string | null): { background: string } | undefined {
  return isLegacyCover(cover) ? { ...LEGACY_COVER_FALLBACK_STYLE } : undefined;
}

export function isKnownCover(value: unknown): boolean {
  return isPresetCover(value) || isCoverHandle(value);
}

export function isValidCoverMediaSize(value: unknown): value is CoverMediaSize {
  return value === "card" || value === "banner";
}

export function isValidCoverCategoryFilter(value: unknown): value is CoverCategoryFilter {
  return (
    value === "all" ||
    value === "nature" ||
    value === "architecture" ||
    value === "minimal" ||
    value === "abstract" ||
    value === "space"
  );
}

export function coverMediaPath(
  workspaceId: string,
  target: CoverTarget,
  cover: string,
  size: CoverMediaSize,
): string | null {
  const assetHex = assetHexFromHandle(cover);
  if (!assetHex || !workspaceId || !isValidCoverMediaSize(size)) return null;
  const kind = target.kind;
  const targetId =
    target.kind === "note" ? target.id : target.kind === "item" ? target.id : target.nonce;
  if (!targetId) return null;
  return `/api/covers/media/${encodeURIComponent(workspaceId)}/${kind}/${encodeURIComponent(
    targetId,
  )}/${assetHex}/${size}`;
}

export function publicCoverMediaPath(token: string, noteId: string, cover: string): string | null {
  const assetHex = assetHexFromHandle(cover);
  if (!assetHex || !token || !noteId) return null;
  return `/api/public/share/${encodeURIComponent(token)}/notes/${encodeURIComponent(
    noteId,
  )}/cover/${assetHex}`;
}

/* ------------------------------ Credit rules ------------------------------- */

export type CoverCreditLinkKind = "creator" | "source" | "license";

const CREDIT_HOST_RULES: Record<CoverProviderId, Record<CoverCreditLinkKind, readonly string[]>> = {
  curated: { creator: [], source: [], license: [] },
  commons: {
    creator: ["commons.wikimedia.org"],
    source: ["commons.wikimedia.org"],
    license: ["creativecommons.org"],
  },
  pexels: {
    creator: ["www.pexels.com"],
    source: ["www.pexels.com"],
    license: ["www.pexels.com"],
  },
  unsplash: {
    creator: ["unsplash.com"],
    source: ["unsplash.com"],
    license: ["unsplash.com"],
  },
};

const UNSAFE_URL_CHARS_RE = /[\s\u0000-\u001f\u007f]/;
const APPROVED_CREDIT_HOSTS: ReadonlySet<string> = new Set(
  Object.values(CREDIT_HOST_RULES).flatMap((rules) => Object.values(rules).flat()),
);

/** Return the URL only when it is a closed, HTTPS, approved-host destination. */
export function safeCreditUrl(
  value: unknown,
  provider?: CoverProviderId,
  kind: CoverCreditLinkKind = "source",
): string | null {
  if (typeof value !== "string" || !value || value.length > 1024) return null;
  if (UNSAFE_URL_CHARS_RE.test(value) || value.includes("\\") || value.includes("#")) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password || parsed.port) return null;
  if (!parsed.pathname.startsWith("/")) return null;
  const host = parsed.hostname.toLowerCase();
  const allowed = provider
    ? (CREDIT_HOST_RULES[provider]?.[kind] ?? [])
    : [...APPROVED_CREDIT_HOSTS];
  return allowed.includes(host) ? value : null;
}

export interface SafeCreditLinks {
  creator: string | null;
  source: string | null;
  license: string | null;
}

export function safeCreditLinks(credit: CoverCredit | null | undefined): SafeCreditLinks {
  if (!credit || typeof credit !== "object") return { creator: null, source: null, license: null };
  const provider = CREDIT_HOST_RULES[credit.provider] ? credit.provider : undefined;
  return {
    creator: safeCreditUrl(credit.creator_url, provider, "creator"),
    source: safeCreditUrl(credit.source_url, provider, "source"),
    license: safeCreditUrl(credit.license?.url, provider, "license"),
  };
}

/** Licenses such as CC BY require a persistent visible attribution byline. */
export function creditRequiresPersistentByline(credit: CoverCredit | null | undefined): boolean {
  if (!credit) return false;
  const license = credit.license?.name ?? "";
  return (
    /cc[- ]by\b/i.test(license) || /attribution/i.test(license) || credit.provider === "unsplash"
  );
}

export function creditPlainText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/* ------------------------------- Error keys -------------------------------- */

const COVER_ERROR_KEYS: Record<string, string> = {
  cover_invalid: "covers.errors.invalid",
  cover_forbidden: "covers.errors.forbidden",
  cover_unavailable: "covers.errors.unavailable",
  cover_changed: "covers.errors.changed",
  cover_conflict: "covers.errors.conflict",
  cover_quota_exceeded: "covers.errors.quota",
  cover_expired: "covers.errors.expired",
  cover_rate_limited: "covers.errors.rateLimited",
  cover_invalid_upstream: "covers.errors.invalidUpstream",
  cover_provider_unavailable: "covers.errors.providerUnavailable",
  cover_timeout: "covers.errors.timeout",
};

export function coverErrorKey(code: string | null | undefined): string | null {
  if (!code) return null;
  return COVER_ERROR_KEYS[code] ?? null;
}

export function coverErrorMessage(
  error: unknown,
  t: (key: string) => string,
  offlineKey = "covers.errors.requestFailed",
): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const key = coverErrorKey(raw);
  if (key) return t(key);
  if (error instanceof TypeError) return t("covers.offlineNotice");
  return raw && raw !== "Request failed" ? raw : t(offlineKey);
}
