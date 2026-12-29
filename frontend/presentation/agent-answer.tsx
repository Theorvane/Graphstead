import React, { useMemo } from "react";
import type { MarkdownBlock } from "../contracts/markdown";
import { parse } from "../domain/markdown.ts";

const MAX_INLINE_DEPTH = 4;
const MAX_STRUCTURAL_NODES = 4_096;
const MAX_TABLE_COLUMNS = 32;
const MAX_TABLE_ROWS = 256;

class AnswerBudgetExceeded extends Error {}
const UNSAFE_HREF =
  /[\u0000-\u0020\u007f-\u009f\u00a0\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\\]|\s/;

export function safeAnswerHref(raw: string): string | null {
  if (typeof raw !== "string" || !/^https?:\/\//i.test(raw)) return null;
  if (UNSAFE_HREF.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!url.hostname) return null;
  if (url.username || url.password) return null;
  const schemeEnd = raw.indexOf("://");
  const authority = raw.slice(schemeEnd + 3).split(/[/?#]/, 1)[0];
  if (!authority || authority.includes("@")) return null;
  return url.href;
}

interface InlineContext {
  nodes: number;
  work: number;
  workLimit: number;
}

function normalizeEol(value: string): string {
  return value.indexOf("\r") === -1 ? value : value.replace(/\r\n?/g, "\n");
}

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[\p{L}\p{N}]/u.test(ch));
}

function spendNode(ctx: InlineContext): void {
  if (ctx.nodes >= MAX_STRUCTURAL_NODES) throw new AnswerBudgetExceeded();
  ctx.nodes += 1;
}

function pushText(out: React.ReactNode[], text: string, ctx: InlineContext): void {
  if (!text) return;
  const last = out.length - 1;
  if (last >= 0 && typeof out[last] === "string") {
    out[last] = (out[last] as string) + text;
    return;
  }
  spendNode(ctx);
  out.push(text);
}

function pushElement(
  out: React.ReactNode[],
  element: React.ReactElement,
  ctx: InlineContext,
): void {
  spendNode(ctx);
  out.push(element);
}

function countRun(text: string, start: number, marker: string): number {
  let index = start;
  while (index < text.length && text[index] === marker) index += 1;
  return index - start;
}

function canCloseSingle(text: string, index: number, marker: string): boolean {
  if (index <= 0) return false;
  const prev = text[index - 1];
  if (prev === " " || prev === "\t" || prev === "\n") return false;
  const next = text[index + 1];
  if (isWordChar(prev) && isWordChar(next)) return false;
  if (marker === "_" && isWordChar(next)) return false;
  return true;
}

function canOpenSingle(text: string, index: number, marker: string): boolean {
  const next = text[index + 1];
  if (!next || next === " " || next === "\t" || next === "\n") return false;
  const prev = text[index - 1];
  if (isWordChar(prev) && isWordChar(next)) return false;
  if (marker === "_" && isWordChar(prev)) return false;
  return true;
}

function findBacktickClose(text: string, start: number, run: number, ctx: InlineContext): number {
  let index = start;
  while (index < text.length) {
    ctx.work += 1;
    if (ctx.work > ctx.workLimit) return -1;
    if (text[index] === "`") {
      const found = countRun(text, index, "`");
      if (found === run) return index;
      index += found;
      continue;
    }
    index += 1;
  }
  return -1;
}

function findDoubleClose(text: string, start: number, marker: string, ctx: InlineContext): number {
  let index = start;
  while (index < text.length) {
    ctx.work += 1;
    if (ctx.work > ctx.workLimit) return -1;
    const ch = text[index];
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === "`") {
      const run = countRun(text, index, "`");
      const close = findBacktickClose(text, index + run, run, ctx);
      index = close >= 0 ? close + run : index + run;
      continue;
    }
    if (ch === marker) {
      const run = countRun(text, index, marker);
      if (run >= 2 && index > start) {
        const prev = text[index - 1];
        const next = text[index + run];
        if (prev !== " " && prev !== "\t" && prev !== "\n") {
          if (!(isWordChar(prev) && isWordChar(next))) {
            if (!(marker === "_" && isWordChar(next))) return index;
          }
        }
      }
      index += run;
      continue;
    }
    index += 1;
  }
  return -1;
}

function findSingleClose(text: string, start: number, marker: string, ctx: InlineContext): number {
  let index = start;
  while (index < text.length) {
    ctx.work += 1;
    if (ctx.work > ctx.workLimit) return -1;
    const ch = text[index];
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === "`") {
      const run = countRun(text, index, "`");
      const close = findBacktickClose(text, index + run, run, ctx);
      index = close >= 0 ? close + run : index + run;
      continue;
    }
    if (ch === marker) {
      const run = countRun(text, index, marker);
      if (run === 1) {
        if (index > start && canCloseSingle(text, index, marker)) return index;
        index += 1;
        continue;
      }
      const closeDouble = findDoubleClose(text, index + run, marker, ctx);
      if (closeDouble >= 0) {
        index = closeDouble + 2;
        continue;
      }
      index += run;
      continue;
    }
    index += 1;
  }
  return -1;
}

interface ParsedLink {
  label: string;
  urlRaw: string;
  end: number;
}

function parseLinkAt(text: string, open: number, ctx: InlineContext): ParsedLink | null {
  let index = open + 1;
  let labelEnd = -1;
  let bracketDepth = 0;
  while (index < text.length) {
    ctx.work += 1;
    if (ctx.work > ctx.workLimit) return null;
    const ch = text[index];
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === "`") {
      const run = countRun(text, index, "`");
      const close = findBacktickClose(text, index + run, run, ctx);
      index = close >= 0 ? close + run : index + run;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      if (bracketDepth > MAX_INLINE_DEPTH) return null;
      index += 1;
      continue;
    }
    if (ch === "]") {
      if (bracketDepth === 0) {
        labelEnd = index;
        break;
      }
      bracketDepth -= 1;
      index += 1;
      continue;
    }
    if (ch === "\n" || ch === "\r") return null;
    index += 1;
  }
  if (labelEnd < 0 || text[labelEnd + 1] !== "(") return null;
  let url = "";
  let depth = 0;
  index = labelEnd + 2;
  while (index < text.length) {
    ctx.work += 1;
    if (ctx.work > ctx.workLimit) return null;
    const ch = text[index];
    if (ch === "\n" || ch === "\r") return null;
    if (ch === "(") {
      depth += 1;
      if (depth > MAX_INLINE_DEPTH) return null;
      url += ch;
      index += 1;
      continue;
    }
    if (ch === ")") {
      if (depth === 0) {
        return { label: text.slice(open + 1, labelEnd), urlRaw: url, end: index + 1 };
      }
      depth -= 1;
      url += ch;
      index += 1;
      continue;
    }
    url += ch;
    index += 1;
  }
  return null;
}

function scanInline(
  text: string,
  ctx: InlineContext,
  depth: number,
  allowLinks: boolean,
): React.ReactNode[] {
  if (depth > MAX_INLINE_DEPTH) {
    spendNode(ctx);
    return [text];
  }
  const out: React.ReactNode[] = [];
  let index = 0;
  let plainStart = 0;
  const flushPlain = (end: number) => {
    if (end > plainStart) pushText(out, text.slice(plainStart, end), ctx);
  };
  while (index < text.length) {
    if (ctx.work > ctx.workLimit) {
      flushPlain(index);
      pushText(out, text.slice(index), ctx);
      return out;
    }
    const ch = text[index];
    if (ch === "\\") {
      const next = text[index + 1];
      if (next && /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/.test(next)) {
        flushPlain(index);
        pushText(out, next, ctx);
        index += 2;
        plainStart = index;
        continue;
      }
      index += 1;
      continue;
    }
    if (ch === "`") {
      const run = countRun(text, index, "`");
      ctx.work += run;
      const close = findBacktickClose(text, index + run, run, ctx);
      if (close >= 0) {
        flushPlain(index);
        let body = text.slice(index + run, close);
        if (body.length >= 2 && body.startsWith(" ") && body.endsWith(" ") && body.trim()) {
          body = body.slice(1, -1);
        }
        body = body.replace(/\n/g, " ");
        const key = `c${ctx.nodes}`;
        pushElement(out, <code key={key}>{body}</code>, ctx);
        index = close + run;
        plainStart = index;
        continue;
      }
      index += run;
      continue;
    }
    if (ch === "!" && text[index + 1] === "[") {
      const image = parseLinkAt(text, index + 1, ctx);
      if (image) {
        flushPlain(index);
        pushText(out, text.slice(index, image.end), ctx);
        index = image.end;
        plainStart = index;
        continue;
      }
      index += 2;
      continue;
    }
    if (allowLinks && ch === "[") {
      const link = parseLinkAt(text, index, ctx);
      if (link) {
        const href = safeAnswerHref(link.urlRaw);
        flushPlain(index);
        if (href) {
          const label = scanInline(link.label, ctx, depth + 1, false);
          const key = `a${ctx.nodes}`;
          const element = (
            <a key={key} href={href} target="_blank" rel="noopener noreferrer">
              {label}
            </a>
          );
          pushElement(out, element, ctx);
        } else {
          pushText(out, text.slice(index, link.end), ctx);
        }
        index = link.end;
        plainStart = index;
        continue;
      }
      index += 1;
      continue;
    }
    if (ch === "*" || ch === "_" || ch === "~") {
      const run = countRun(text, index, ch);
      if (ch === "~" && run < 2) {
        index += run;
        continue;
      }
      const doubleMarker = run >= 2 && (ch === "*" || ch === "_" || ch === "~");
      if (doubleMarker) {
        const double = ch + ch;
        const next = text[index + 2];
        const prev = text[index - 1];
        const canOpen =
          Boolean(next) &&
          next !== " " &&
          next !== "\t" &&
          next !== "\n" &&
          !(isWordChar(prev) && isWordChar(next));
        if (canOpen) {
          const close = findDoubleClose(text, index + 2, ch, ctx);
          if (close >= 0 && close > index + 2) {
            const inner = text.slice(index + 2, close);
            const children = scanInline(inner, ctx, depth + 1, allowLinks);
            const key = `d${ctx.nodes}`;
            const element =
              ch === "~" ? <del key={key}>{children}</del> : <strong key={key}>{children}</strong>;
            flushPlain(index);
            pushElement(out, element, ctx);
            index = close + 2;
            plainStart = index;
            continue;
          }
        }
        index += run;
        continue;
      }
      if (run === 1 && ch !== "~") {
        if (canOpenSingle(text, index, ch)) {
          const close = findSingleClose(text, index + 1, ch, ctx);
          if (close > index + 1) {
            const inner = text.slice(index + 1, close);
            const children = scanInline(inner, ctx, depth + 1, allowLinks);
            const key = `e${ctx.nodes}`;
            const element = <em key={key}>{children}</em>;
            flushPlain(index);
            pushElement(out, element, ctx);
            index = close + 1;
            plainStart = index;
            continue;
          }
        }
        index += 1;
        continue;
      }
      index += run;
      continue;
    }
    index += 1;
  }
  flushPlain(text.length);
  return out;
}

function renderInlineLines(text: string, ctx: InlineContext): React.ReactNode[] {
  const lines = normalizeEol(text).split("\n");
  const out: React.ReactNode[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (index > 0) {
      spendNode(ctx);
      out.push(<br key={`br${ctx.nodes}-${index}`} />);
    }
    const nodes = scanInline(lines[index], ctx, 0, true);
    out.push(...nodes);
  }
  return out;
}

function splitTableLine(line: string, ctx: InlineContext): string[] {
  let text = line.trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|") && !text.endsWith("\\|")) text = text.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  let inCode = false;
  for (let index = 0; index < text.length; index += 1) {
    ctx.work += 1;
    const ch = text[index];
    if (ch === "\\" && text[index + 1] === "|") {
      current += "|";
      index += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current);
  return cells.map((cell) => cell.trim());
}

type ColumnAlign = "left" | "center" | "right";
interface ParsedTable {
  header: string[];
  aligns: ColumnAlign[];
  rows: string[][];
}

function parseTable(src: string, ctx: InlineContext): ParsedTable | null {
  const lines = normalizeEol(src).split("\n");
  if (lines.length < 2) return null;
  const header = splitTableLine(lines[0], ctx);
  if (header.length === 0 || header.length > MAX_TABLE_COLUMNS) return null;
  const separator = splitTableLine(lines[1], ctx);
  if (separator.length !== header.length) return null;
  const aligns: ColumnAlign[] = [];
  for (const cell of separator) {
    if (!/^:?-+:?$/.test(cell)) return null;
    if (cell.startsWith(":") && cell.endsWith(":")) aligns.push("center");
    else if (cell.endsWith(":")) aligns.push("right");
    else aligns.push("left");
  }
  const dataLines = lines.slice(2).filter((line) => line.trim().length > 0);
  if (dataLines.length > MAX_TABLE_ROWS) return null;
  const rows: string[][] = [];
  for (const line of dataLines) {
    const row = splitTableLine(line, ctx);
    if (row.length !== header.length) return null;
    rows.push(row);
  }
  return { header, aligns, rows };
}

interface ListItemNode {
  task: boolean | null;
  text: string;
  children: ListElement[];
}
interface ListElement {
  ordered: boolean;
  start: number;
  items: ListItemNode[];
}

function parseList(src: string): ListElement[] {
  const parsed: {
    depth: number;
    ordered: boolean;
    start: number;
    task: boolean | null;
    lines: string[];
  }[] = [];
  for (const line of normalizeEol(src).split("\n")) {
    const match = line.match(/^(\s*)([-*+]|\d{1,9}[.)])\s+(?:\[([ xX])\](?:[ \t]+|$))?(.*)$/);
    if (match) {
      const depth = match[1].replace(/\t/g, "    ").length;
      const marker = match[2];
      const ordered = /\d/.test(marker);
      const start = ordered ? Number.parseInt(marker, 10) || 1 : 1;
      const task = match[3] !== undefined ? /x/i.test(match[3]) : null;
      parsed.push({ depth, ordered, start, task, lines: [match[4]] });
    } else if (line.trim() && parsed.length) {
      parsed[parsed.length - 1].lines.push(line.trim());
    }
  }
  if (parsed.length === 0) return [];
  let cursor = 0;
  const parseLevel = (depth: number, ordered: boolean): ListElement => {
    const start = parsed[cursor].start;
    const element: ListElement = { ordered, start, items: [] };
    while (cursor < parsed.length) {
      const item = parsed[cursor];
      if (item.depth < depth) break;
      if (item.depth > depth) {
        if (!element.items.length) break;
        const child = parseLevel(item.depth, item.ordered);
        element.items[element.items.length - 1].children.push(child);
        continue;
      }
      if (element.items.length > 0 && item.ordered !== ordered) break;
      cursor += 1;
      element.items.push({ task: item.task, text: item.lines.join("\n"), children: [] });
    }
    return element;
  };
  const elements: ListElement[] = [];
  while (cursor < parsed.length) {
    const item = parsed[cursor];
    const startCursor = cursor;
    const element = parseLevel(item.depth, item.ordered);
    if (element.items.length > 0) {
      elements.push(element);
    }
    if (cursor === startCursor) cursor += 1;
  }
  return elements;
}

function renderList(element: ListElement, key: string, ctx: InlineContext): React.ReactNode {
  const items = element.items.map((item, index) => {
    const content = renderInlineLines(item.text, ctx);
    const children = item.children.map((child, childIndex) =>
      renderList(child, `${key}-${index}-${childIndex}`, ctx),
    );
    spendNode(ctx);
    if (item.task !== null) {
      spendNode(ctx);
      spendNode(ctx);
      spendNode(ctx);
      return (
        <li key={`${key}-${index}`} className="agent-answer-task-item">
          <label className="agent-answer-task">
            <input type="checkbox" checked={item.task} disabled readOnly />
            <span>{content}</span>
          </label>
          {children}
        </li>
      );
    }
    return (
      <li key={`${key}-${index}`}>
        {content}
        {children}
      </li>
    );
  });
  spendNode(ctx);
  if (element.ordered) {
    return (
      <ol key={key} start={element.start}>
        {items}
      </ol>
    );
  }
  return <ul key={key}>{items}</ul>;
}

function renderRawBlock(src: string, key: string, ctx: InlineContext): React.ReactNode {
  spendNode(ctx);
  return (
    <pre key={key} className="agent-answer-raw">
      {normalizeEol(src)}
    </pre>
  );
}

function stripClosingHashes(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) end -= 1;
  let hashStart = end;
  while (hashStart > 0 && line[hashStart - 1] === "#") hashStart -= 1;
  if (hashStart === end) return line;
  let spaceStart = hashStart;
  while (spaceStart > 0 && (line[spaceStart - 1] === " " || line[spaceStart - 1] === "\t")) {
    spaceStart -= 1;
  }
  if (spaceStart === hashStart) return line;
  return line.slice(0, spaceStart);
}

function stripAtxHeading(line: string): string {
  let start = 0;
  while (start < 3 && line[start] === " ") start += 1;
  let hashes = 0;
  while (hashes < 6 && line[start + hashes] === "#") hashes += 1;
  if (hashes === 0) return stripClosingHashes(line);
  const after = start + hashes;
  if (after < line.length && line[after] !== " " && line[after] !== "\t") {
    return stripClosingHashes(line);
  }
  let contentStart = after;
  while (
    contentStart < line.length &&
    (line[contentStart] === " " || line[contentStart] === "\t")
  ) {
    contentStart += 1;
  }
  return stripClosingHashes(line.slice(contentStart));
}

function renderBlock(
  text: string,
  block: MarkdownBlock,
  index: number,
  ctx: InlineContext,
  depth: number,
): React.ReactNode {
  const src = normalizeEol(text.slice(block.start, block.end));
  const key = `b${depth}-${index}-${block.start}`;
  const heading = block.type.match(/^h([1-6])$/);
  if (heading) {
    const level = Number(heading[1]);
    let content = src;
    if (block.setext) {
      const lines = src.split("\n");
      content = lines.slice(0, -1).join("\n");
    } else {
      content = stripAtxHeading(content);
    }
    content = content.replace(/\n/g, " ");
    const children = scanInline(content, ctx, 1, true);
    spendNode(ctx);
    return React.createElement(`h${level}`, { key }, ...children);
  }
  if (block.type === "hr") {
    spendNode(ctx);
    return <hr key={key} />;
  }
  if (block.type === "code") {
    const lines = src.split("\n");
    const opening = lines[0] || "";
    const fence = opening.match(/^ {0,3}(`{3,}|~{3,})/);
    const char = fence ? fence[1][0] : "`";
    const minLength = fence ? fence[1].length : 3;
    const last = lines.length > 1 ? lines[lines.length - 1] : "";
    const closing = new RegExp(`^ {0,3}\\${char}{${minLength},}\\s*$`);
    const closed = lines.length > 1 && closing.test(last);
    const body = lines.slice(1, closed ? -1 : undefined).join("\n");
    spendNode(ctx);
    spendNode(ctx);
    return (
      <pre key={key}>
        <code>{body}</code>
      </pre>
    );
  }
  if (block.type === "quote") {
    const stripped = src.replace(/^ {0,3}> ?/gm, "");
    spendNode(ctx);
    if (depth >= MAX_INLINE_DEPTH) {
      return <blockquote key={key}>{renderInlineLines(stripped, ctx)}</blockquote>;
    }
    let inner: MarkdownBlock[];
    try {
      inner = parse(stripped);
    } catch {
      return <blockquote key={key}>{normalizeEol(stripped)}</blockquote>;
    }
    return <blockquote key={key}>{renderBlocks(stripped, inner, depth + 1, ctx)}</blockquote>;
  }
  if (block.type === "table") {
    const table = parseTable(src, ctx);
    if (!table) return renderRawBlock(src, key, ctx);
    const headerCells = table.header.map((cell, column) => {
      spendNode(ctx);
      return (
        <th key={`th-${column}`} scope="col" style={{ textAlign: table.aligns[column] }}>
          {scanInline(cell, ctx, 1, true)}
        </th>
      );
    });
    const bodyRows = table.rows.map((row, rowIndex) => {
      spendNode(ctx);
      return (
        <tr key={`tr-${rowIndex}`}>
          {row.map((cell, column) => {
            spendNode(ctx);
            return (
              <td key={`td-${column}`} style={{ textAlign: table.aligns[column] }}>
                {scanInline(cell, ctx, 1, true)}
              </td>
            );
          })}
        </tr>
      );
    });
    spendNode(ctx);
    spendNode(ctx);
    spendNode(ctx);
    spendNode(ctx);
    spendNode(ctx);
    return (
      <div className="agent-answer-table-wrap" key={key} tabIndex={0} role="region">
        <table>
          <thead>
            <tr>{headerCells}</tr>
          </thead>
          <tbody>{bodyRows}</tbody>
        </table>
      </div>
    );
  }
  if (block.type === "ul" || block.type === "ol" || block.type === "todo") {
    const lists = parseList(src);
    if (lists.length === 0) return renderRawBlock(src, key, ctx);
    return (
      <React.Fragment key={key}>
        {lists.map((list, i) => renderList(list, `${key}-${i}`, ctx))}
      </React.Fragment>
    );
  }
  if (block.type === "p") {
    spendNode(ctx);
    return <p key={key}>{renderInlineLines(src, ctx)}</p>;
  }
  return renderRawBlock(src, key, ctx);
}

function renderBlocks(
  text: string,
  blocks: MarkdownBlock[],
  depth: number,
  ctx: InlineContext,
): React.ReactNode[] {
  return blocks.map((block, index) => renderBlock(text, block, index, ctx, depth));
}

function renderDocument(text: string): React.ReactNode[] {
  const ctx: InlineContext = {
    nodes: 1,
    work: 0,
    workLimit: Math.min(400_000, Math.max(8_000, text.length * 12)),
  };
  try {
    const blocks = parse(text);
    return renderBlocks(text, blocks, 0, ctx);
  } catch {
    ctx.nodes = 0;
    return [renderRawBlock(text, "raw", ctx)];
  }
}

export const AgentAnswer = React.memo(function AgentAnswer({ text }: { text: string }) {
  const safeText = typeof text === "string" ? text : "";
  const content = useMemo(() => renderDocument(safeText), [safeText]);
  return <div className="agent-answer-body">{content}</div>;
});

export default AgentAnswer;
