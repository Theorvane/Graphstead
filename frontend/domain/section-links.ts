/** Pure rules for durable section links; no browser or server dependencies. */
import { isCanonicalSectionUuid } from "../contracts/wiki.ts";

export function isSectionAnchorId(value: unknown): value is string {
  return isCanonicalSectionUuid(value);
}

/** Convert a server UTF-8 byte offset to a JavaScript UTF-16 string offset. */
export function utf8ByteOffsetToStringOffset(raw: string, byteOffset: number): number {
  if (!Number.isFinite(byteOffset) || byteOffset <= 0) return 0;
  let bytes = 0;
  let chars = 0;
  for (const char of raw) {
    const codePoint = char.codePointAt(0) ?? 0;
    const width = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (bytes + width > byteOffset) break;
    bytes += width;
    chars += char.length;
    if (bytes === byteOffset) break;
  }
  return Math.min(chars, raw.length);
}
