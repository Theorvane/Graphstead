export const SUPPORTED_LANGUAGES = ["ko", "en"] as const;
export type Language = (typeof SUPPORTED_LANGUAGES)[number];

export const DEFAULT_LANGUAGE: Language = "ko";
export const LANGUAGE_STORAGE_KEY = "graphstead-lang";

export function normalizeLanguage(input: string | null | undefined): Language | null {
  if (!input) return null;
  const base = input.trim().toLowerCase().split(/[-_]/)[0];
  if (base === "ko" || base === "en") return base;
  return null;
}

export function detectLanguage(
  stored: string | null | undefined,
  browserLanguages: readonly string[] | undefined,
): Language {
  const saved = normalizeLanguage(stored);
  if (saved) return saved;
  if (browserLanguages) {
    for (const candidate of browserLanguages) {
      const normalized = normalizeLanguage(candidate);
      if (normalized) return normalized;
    }
  }
  return DEFAULT_LANGUAGE;
}
