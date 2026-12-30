/** Free cover gallery, selection, resolution and media wire contracts. */

export type CoverProviderId = "curated" | "commons" | "pexels" | "unsplash";
export type CoverCategory = "nature" | "architecture" | "minimal" | "abstract" | "space";
export type CoverCategoryFilter = "all" | CoverCategory;
export type CoverLanguage = "ko" | "en";
export type CoverMediaSize = "card" | "banner";

export interface CoverProvider {
  id: CoverProviderId;
  available: boolean;
}

export interface CoverLicense {
  name: string;
  version: string | null;
  url: string | null;
}

export interface CoverCredit {
  provider: CoverProviderId;
  title: string;
  creator: string;
  creator_url: string | null;
  source_url: string | null;
  license: CoverLicense | null;
  attribution_text: string;
}

export interface CoverGalleryItem {
  candidate_id: string;
  preview_path: string;
  width: number;
  height: number;
  label: string;
  category: CoverCategoryFilter;
  credit: CoverCredit;
}

export interface CoverGalleryResponse {
  providers: CoverProvider[];
  categories: CoverCategory[];
  items: CoverGalleryItem[];
  has_more: boolean;
}

export type CoverTarget =
  | { kind: "note"; id: string }
  | { kind: "item"; collection_id: string; id: string }
  | { kind: "draft"; nonce: string };

export interface CoverSearchRequest {
  target: CoverTarget;
  provider: CoverProviderId;
  q: string;
  page?: number;
  lang?: CoverLanguage;
  category?: CoverCategoryFilter;
}

export interface CoverSelectRequest {
  target: CoverTarget;
  candidate_id: string;
  request_id: string;
}

export interface CoverSelectResponse {
  cover: string;
  credit: CoverCredit;
  width: number;
  height: number;
}

export interface CoverResolveEntryRequest {
  target: CoverTarget;
  cover: string;
}

export interface CoverMediaPaths {
  card: string;
  banner: string;
}

export interface CoverResolveEntry {
  target: CoverTarget;
  cover: string;
  credit: CoverCredit;
  width: number;
  height: number;
  media: CoverMediaPaths;
}

export interface CoverResolveResponse {
  entries: CoverResolveEntry[];
}

/** Public published-note credit snapshot returned with a public share note. */
export interface PublicCoverCredit {
  credit: CoverCredit;
  width: number;
  height: number;
}

/** Typed cover port implemented by adapters/web/covers-client.ts. */
export interface CoversPort {
  gallery(options?: {
    category?: CoverCategoryFilter;
    page?: number;
    lang?: CoverLanguage;
    noteId?: string;
    signal?: AbortSignal;
  }): Promise<CoverGalleryResponse>;
  search(body: CoverSearchRequest, signal?: AbortSignal): Promise<CoverGalleryResponse>;
  select(body: CoverSelectRequest): Promise<CoverSelectResponse>;
  resolve(entries: CoverResolveEntryRequest[], signal?: AbortSignal): Promise<CoverResolveResponse>;
}

export const COVER_PROVIDER_IDS: readonly CoverProviderId[] = [
  "curated",
  "commons",
  "pexels",
  "unsplash",
];

export const COVER_CATEGORIES: readonly CoverCategory[] = [
  "nature",
  "architecture",
  "minimal",
  "abstract",
  "space",
];
