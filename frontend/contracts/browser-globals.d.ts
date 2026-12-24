import type { MarkdownSource } from "./markdown";
declare global {
  interface Window {
    MD: MarkdownSource;
    icon(name: string): string;
    wikiFlushBlock?: () => string;
  }
}
