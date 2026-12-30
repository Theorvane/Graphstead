/* Lossless Markdown block index.
   The raw string is the only document state. Blocks are ranges into it, so an edit
   replaces one slice and every other byte stays where it was. */
import type { MarkdownBlock } from "../contracts/markdown";
interface SourceLine {
  s: number;
  e: number;
  n: number;
  t: string;
}
export const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) =>
      (
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        }) as Record<string, string>
      )[c],
  );
function lines(raw: string) {
  const out: SourceLine[] = [],
    re = /([^\r\n]*)(\r\n|\n|\r|$)/g;
  let m,
    p = 0;
  while (p < raw.length) {
    re.lastIndex = p;
    m = re.exec(raw)!;
    out.push({
      s: p,
      e: p + m[1].length,
      n: p + m[0].length,
      t: m[1].replace(/^\uFEFF/, ""),
    });
    p += m[0].length;
  }
  return out;
}
const R = {
  fence: /^ {0,3}(`{3,}|~{3,})/,
  head: /^ {0,3}(#{1,6})(\s|$)/,
  hr: /^ {0,3}([-*_])(\s*\1){2,}\s*$/,
  quote: /^ {0,3}>/,
  item: /^(\s*)([-*+]|\d{1,9}[.)])\s+/,
  html: /^ {0,3}<(!--|\/?[a-zA-Z])/,
  setext: /^ {0,3}(=+|-+)\s*$/,
  math: /^\s*\$\$/,
};
function isDelimiterLine(line: string) {
  const n = line.length;
  let i = 0;
  const skipSpace = () => {
    while (i < n && /\s/.test(line[i])) i++;
  };
  skipSpace();
  if (line[i] === "|") i++;
  skipSpace();
  for (;;) {
    let j = i;
    if (line[j] === ":") j++;
    const start = j;
    while (j < n && line[j] === "-") j++;
    if (j === start) return false;
    if (line[j] === ":") j++;
    i = j;
    skipSpace();
    if (line[i] === "|") {
      i++;
      skipSpace();
      if (i === n) return true;
      continue;
    }
    return i === n;
  }
}
export function parse(raw: string): MarkdownBlock[] {
  const L = lines(raw),
    B: MarkdownBlock[] = [];
  let i = 0;
  const blank = (l: SourceLine) => !l.t.trim();
  const add = (
    type: string,
    a: number,
    b: number,
    x: Partial<Pick<MarkdownBlock, "lang" | "setext">> = {},
  ) =>
    B.push({
      type,
      start: L[a].s + (a === 0 && raw[0] === "\uFEFF" ? 1 : 0),
      end: L[b].e,
      line: a,
      ...x,
    });
  if (L[0] && L[0].t === "---") {
    const j = L.findIndex((l, k) => k > 0 && /^(---|\.\.\.)\s*$/.test(l.t));
    if (j > 0) {
      add("meta", 0, j);
      i = j + 1;
    }
  }
  const starts = (k: number) => {
    const t = L[k].t;
    return (
      R.fence.test(t) ||
      R.head.test(t) ||
      R.quote.test(t) ||
      R.hr.test(t) ||
      R.item.test(t) ||
      R.html.test(t) ||
      R.math.test(t)
    );
  };
  while (i < L.length) {
    const l = L[i],
      t = l.t;
    let j = i,
      m;
    if (blank(l)) {
      i++;
      continue;
    }
    if ((m = t.match(R.fence))) {
      const c = m[1][0],
        n = m[1].length;
      j = i + 1;
      while (j < L.length && !new RegExp("^ {0,3}\\" + c + "{" + n + ",}\\s*$").test(L[j].t)) j++;
      j = Math.min(j, L.length - 1);
      add("code", i, j, { lang: t.slice(m[0].length).trim() });
    } else if ((m = t.match(R.head))) add("h" + m[1].length, i, i);
    else if (R.math.test(t)) {
      if (!/\$\$.*\$\$/.test(t)) {
        j = i + 1;
        while (j < L.length && !/\$\$/.test(L[j].t)) j++;
        j = Math.min(j, L.length - 1);
      }
      add("raw", i, j);
    } else if (R.html.test(t)) {
      if (/^\s*<!--/.test(t)) {
        while (j < L.length - 1 && !L[j].t.includes("-->")) j++;
      } else while (j < L.length - 1 && !blank(L[j + 1])) j++;
      add("raw", i, j);
    } else if (R.hr.test(t)) add("hr", i, i);
    else if (
      t.includes("|") &&
      L[i + 1] &&
      L[i + 1].t.includes("-") &&
      L[i + 1].t.includes("|") &&
      isDelimiterLine(L[i + 1].t)
    ) {
      j = i + 1;
      while (L[j + 1] && !blank(L[j + 1]) && L[j + 1].t.includes("|")) j++;
      add("table", i, j);
    } else if (R.quote.test(t)) {
      while (L[j + 1] && R.quote.test(L[j + 1].t)) j++;
      add("quote", i, j);
    } else if (R.item.test(t)) {
      for (;;) {
        const n = L[j + 1];
        if (!n) break;
        if (!blank(n)) {
          if (/^\S/.test(n.t) && !R.item.test(n.t) && starts(j + 1)) break;
          j++;
          continue;
        }
        const a = L[j + 2];
        if (a && !blank(a) && (R.item.test(a.t) || /^\s{2,}\S/.test(a.t))) {
          j += 2;
          continue;
        }
        break;
      }
      add(
        /^\s*([-*+]|\d+[.)])\s+\[[ xX]\]\s/.test(t) ? "todo" : /^\s*\d/.test(t) ? "ol" : "ul",
        i,
        j,
      );
    } else {
      let type = "p";
      while (L[j + 1] && !blank(L[j + 1])) {
        const s = L[j + 1].t.match(R.setext);
        if (s) {
          j++;
          type = s[1][0] === "=" ? "h1" : "h2";
          break;
        }
        if (starts(j + 1)) break;
        j++;
      }
      add(type, i, j, type !== "p" ? { setext: true } : {});
    }
    i = j + 1;
  }
  return B;
}
const okUrl = (u: string) => /^(https?:|mailto:|#|\/|\.{1,2}\/|[^:]*$)/i.test(u);
export function inline(s: string, has: (title: string) => boolean) {
  const hold: string[] = [];
  const put = (h: string) => "\u0001" + (hold.push(h) - 1) + "\u0002";
  s = s
    .replace(/[\u0001\u0002]/g, "")
    .replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (m, a, b) => put("<code>" + esc(b.trim()) + "</code>"));
  s = s.replace(/\\([!-/:-@[-`{-~])/g, (m, c) => put(esc(c)));
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (m, a) =>
    put('<span class="img">[이미지: ' + esc(a || "설명 없음") + "]</span>"),
  );
  s = s.replace(/\[\[([^\]|#]*)(#[^\]|]*)?(?:\|([^\]]*))?\]\]/g, (m, t, h = "", a) => {
    t = t.trim();
    const x = !t || has(t);
    return put(
      `<a href="#" class="wl${x ? "" : " missing"}" data-to="${esc(t)}" data-sec="${esc(h.slice(1))}"${x ? "" : ' title="아직 없는 문서"'}>${esc(a || t + (h ? " › " + h.slice(1) : ""))}</a>`,
    );
  });
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, (m, a, u) =>
    put(okUrl(u) ? `<a href="${esc(u)}" rel="noreferrer">${esc(a)}</a>` : esc(m)),
  );
  s = esc(s)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
    .replace(/~~([^~]+)~~/g, "<del>$1</del>")
    .replace(/==([^=]+)==/g, "<mark>$1</mark>")
    .replace(/( {2,}|\\)\r?\n/g, "<br>")
    .replace(/\r?\n/g, " ");
  for (let k = 0; k < 4 && /\u0001/.test(s); k++)
    s = s.replace(/\u0001(\d+)\u0002/g, (m, n) => hold[n]);
  return s;
}
function cells(t: string) {
  const r: string[] = [];
  let c = "",
    code = false;
  t = t.trim().replace(/^\|/, "").replace(/\|$/, "");
  for (let i = 0; i < t.length; i++) {
    if (t[i] === "\\" && t[i + 1] === "|") {
      c += "|";
      i++;
    } else if (t[i] === "`") {
      code = !code;
      c += "`";
    } else if (t[i] === "|" && !code) {
      r.push(c);
      c = "";
    } else c += t[i];
  }
  r.push(c);
  return r.map((x) => x.trim());
}
export function render(
  raw: string,
  b: MarkdownBlock,
  has: (title: string) => boolean,
  ro: boolean,
): string {
  const src = raw.slice(b.start, b.end),
    I = (s: string) => inline(s, has);
  if (/^h\d$/.test(b.type)) {
    const t = b.setext
      ? src.replace(/\r?\n[^\r\n]*$/, "")
      : src.replace(/^\s*#+\s*/, "").replace(/\s+#+\s*$/, "");
    return `<${b.type}>${I(t) || '<span class="ph">제목</span>'}</${b.type}>`;
  }
  if (b.type === "code") {
    const l = src.split(/\r?\n/);
    const body = l
      .slice(1, /^\s*(`{3,}|~{3,})\s*$/.test(l[l.length - 1]) && l.length > 1 ? -1 : undefined)
      .join("\n");
    return `<figure class="code">${b.lang ? `<figcaption>${esc(b.lang)}</figcaption>` : ""}<pre tabindex="0" aria-label="${esc(b.lang || "코드")} 코드"><code>${esc(body)}</code></pre></figure>`;
  }
  if (b.type === "hr") return "<hr>";
  if (b.type === "raw")
    return `<div class="raw"><span>원문 그대로 보존</span><pre tabindex="0" aria-label="원문 블록">${esc(src)}</pre></div>`;
  if (b.type === "meta") {
    const r = src.split(/\r?\n/).slice(1, -1);
    return `<dl class="meta">${r
      .map((x) => {
        const m = x.match(/^([^:]+):\s*(.*)$/);
        return m
          ? `<div><dt>${esc(m[1])}</dt><dd>${esc(m[2]) || "–"}</dd></div>`
          : `<div><dt></dt><dd>${esc(x)}</dd></div>`;
      })
      .join("")}</dl>`;
  }
  if (b.type === "quote") return `<blockquote>${I(src.replace(/^ {0,3}> ?/gm, ""))}</blockquote>`;
  if (b.type === "table") {
    const l = src.split(/\r?\n/),
      al = cells(l[1]).map((c) => (/^:-+:$/.test(c) ? "center" : /-:$/.test(c) ? "right" : "left"));
    const row = (t: string, g: string) =>
      "<tr>" +
      cells(t)
        .map((c, i) => `<${g} style="text-align:${al[i] || "left"}">${I(c)}</${g}>`)
        .join("") +
      "</tr>";
    return `<div class="tw" tabindex="0" role="region" aria-label="표"><table><thead>${row(l[0], "th")}</thead><tbody>${l
      .slice(2)
      .map((x) => row(x, "td"))
      .join("")}</tbody></table></div>`;
  }
  if (["ul", "ol", "todo"].includes(b.type)) {
    let off = b.start;
    const items: {
      d: number;
      o: boolean;
      n: number;
      c: string | undefined;
      off: number;
      t: string;
    }[] = [];
    for (const part of src.split(/(\r\n|\n|\r)/)) {
      const m = part.match(/^(\s*)([-*+]|\d{1,9}[.)])\s+(\[([ xX])\]\s+)?/);
      if (m && !/^[\r\n]/.test(part))
        items.push({
          d: m[1].replace(/\t/g, "    ").length,
          o: /\d/.test(m[2]),
          n: parseInt(m[2]),
          c: m[4],
          off: off + m[0].indexOf("[") + 1,
          t: part.slice(m[0].length),
        });
      else if (items.length && part.trim()) items[items.length - 1].t += "\n" + part.trim();
      off += part.length;
    }
    const build = (k: number, d: number): [string, number] => {
      let h = "",
        o = items[k].o;
      const st = items[k].n;
      while (k < items.length && items[k].d >= d) {
        const x = items[k];
        let sub = "";
        let n = k + 1;
        if (items[n] && items[n].d > x.d + 1) {
          [sub, n] = build(n, items[n].d);
        }
        const text = I(x.t);
        h +=
          x.c !== undefined
            ? `<li class="todo"><label><input type="checkbox" data-off="${x.off}" ${/x/i.test(x.c) ? "checked" : ""} ${ro ? "disabled" : ""}><span>${text}</span></label>${sub}</li>`
            : `<li>${text}${sub}</li>`;
        k = n;
      }
      return [o ? `<ol start="${st}">${h}</ol>` : `<ul>${h}</ul>`, k];
    };
    return build(0, 0)[0];
  }
  return `<p>${I(src)}</p>`;
}
export const eol = (raw: string) => {
  const c = (raw.match(/\r\n/g) || []).length,
    n = (raw.match(/\n/g) || []).length - c;
  return c > n ? "\r\n" : "\n";
};
/* A textarea reports LF only. Map its value back onto the raw text by replacing just the changed middle. */
export function applyLf(raw: string, next: string) {
  const map: number[] = [];
  let lf = "";
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "\r") {
      map.push(i);
      lf += "\n";
      if (raw[i + 1] === "\n") i++;
    } else {
      map.push(i);
      lf += raw[i];
    }
  }
  map.push(raw.length);
  if (lf === next) return raw;
  let a = 0;
  while (a < lf.length && a < next.length && lf[a] === next[a]) a++;
  let z = 0;
  while (
    z < lf.length - a &&
    z < next.length - a &&
    lf[lf.length - 1 - z] === next[next.length - 1 - z]
  )
    z++;
  return (
    raw.slice(0, map[a]) +
    next.slice(a, next.length - z).replace(/\n/g, eol(raw)) +
    raw.slice(map[lf.length - z])
  );
}
export const plain = (s: string) =>
  s
    .replace(/^---[\s\S]*?\n---\s*/, "")
    .replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, (m, a, t) => t.replace("#", " › "))
    .replace(/[`*~]|^#{1,6}\s+|^>\s?|^\s*[-+]\s+(\[[ xX]\]\s+)?/gm, "")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim();
export function decode(buf: AllowSharedBufferSource) {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
}
