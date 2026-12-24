export interface MarkdownBlock {
  type: string;
  start: number;
  end: number;
  line: number;
  lang?: string;
  setext?: boolean;
}
export interface MarkdownSource {
  parse(raw: string): MarkdownBlock[];
  applyLf(raw: string, next: string): string;
  plain(raw: string): string;
  eol(raw: string): string;
  decode(bytes: AllowSharedBufferSource): string;
  esc(text: string): string;
  inline(text: string, has: (title: string) => boolean): string;
  render(
    raw: string,
    block: MarkdownBlock,
    has: (title: string) => boolean,
    readOnly: boolean,
  ): string;
}
