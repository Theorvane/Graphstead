import i18next from "i18next";
import { initReactI18next } from "react-i18next";
import {
  DEFAULT_LANGUAGE,
  LANGUAGE_STORAGE_KEY,
  SUPPORTED_LANGUAGES,
  detectLanguage,
  normalizeLanguage,
  type Language,
} from "./locale";
import { ko } from "./locales/ko";
import { en } from "./locales/en";

declare module "i18next" {
  interface CustomTypeOptions {
    defaultNS: "translation";
    resources: {
      translation: typeof ko;
    };
  }
}

export const resources = {
  ko: { translation: ko },
  en: { translation: en },
} as const;

function readInitialLanguage(): Language {
  if (typeof window === "undefined") return DEFAULT_LANGUAGE;
  let stored: string | null = null;
  try {
    stored = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
  } catch {
    stored = null;
  }
  const browserLanguages =
    typeof navigator !== "undefined"
      ? navigator.languages?.length
        ? navigator.languages
        : navigator.language
          ? [navigator.language]
          : undefined
      : undefined;
  return detectLanguage(stored, browserLanguages);
}

export function syncDocumentLanguage(language: Language): void {
  if (typeof document !== "undefined") {
    document.documentElement.lang = language;
  }
}

export const i18n = i18next.createInstance();

const initialLanguage = readInitialLanguage();

void i18n.use(initReactI18next).init({
  resources,
  lng: initialLanguage,
  fallbackLng: DEFAULT_LANGUAGE,
  supportedLngs: [...SUPPORTED_LANGUAGES],
  interpolation: {
    escapeValue: false,
  },
  initAsync: false,
});

syncDocumentLanguage(initialLanguage);

i18n.on("languageChanged", (lng) => {
  const normalized = normalizeLanguage(lng) ?? DEFAULT_LANGUAGE;
  syncDocumentLanguage(normalized);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(LANGUAGE_STORAGE_KEY, normalized);
    } catch {
      // Ignore storage quota or restricted-mode errors.
    }
  }
});

export function currentLanguage(): Language {
  return normalizeLanguage(i18n.resolvedLanguage ?? i18n.language) ?? DEFAULT_LANGUAGE;
}

export function setLanguage(language: Language): Promise<unknown> {
  return i18n.changeLanguage(language);
}

export { SUPPORTED_LANGUAGES, type Language };
