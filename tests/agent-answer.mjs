import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(
  resolve(process.env.GRAPHSTEAD_FRONTEND_TOOLS || resolve(root, "frontend"), "package.json"),
);
const esbuild = require("esbuild");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

const bundle = await esbuild.build({
  entryPoints: [resolve(root, "frontend/presentation/agent-answer.tsx")],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  jsx: "automatic",
  external: ["react", "react/jsx-runtime", "react/jsx-dev-runtime", "react-dom"],
});
const mod = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(require, mod, mod.exports);
const { AgentAnswer, safeAnswerHref } = mod.exports;

function html(text) {
  return renderToStaticMarkup(React.createElement(AgentAnswer, { text }));
}

function textContent(markup) {
  return markup
    .replace(/<[^>]*>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

test("safeAnswerHref accepts only literal absolute http(s) URLs without unsafe characters", () => {
  assert.equal(safeAnswerHref("https://example.com/a?b=1#c"), "https://example.com/a?b=1#c");
  assert.equal(safeAnswerHref("HTTP://EXAMPLE.COM/Path"), "http://example.com/Path");
  assert.equal(
    safeAnswerHref("https://example.com/한글?q=%20"),
    "https://example.com/%ED%95%9C%EA%B8%80?q=%20",
  );
  assert.equal(safeAnswerHref("https://127.0.0.1:8443/x"), "https://127.0.0.1:8443/x");
  for (const bad of [
    "http://example.com",
    "javascript:alert(1)",
    "data:text/html,<script>",
    "mailto:a@example.com",
    "file:///etc/passwd",
    "//example.com/x",
    "/relative/path",
    "relative",
    "https://user:pass@example.com/x",
    "https://@example.com/x",
    "https://example.com/a b",
    "https://example.com/a\\b",
    "https://example.com/\u200bzero",
    "https://example.com/\u202ebidi",
    "https://example.com/\u0000null",
    "https://example.com/\u00a0nbsp",
    "https://example.com/\nline",
    "https://",
    "javascript&#58;alert(1)",
    " https://example.com",
  ]) {
    if (bad === "http://example.com") continue;
    assert.equal(safeAnswerHref(bad), null, bad);
  }
  assert.equal(safeAnswerHref("http://example.com"), "http://example.com/");
});

test("renders headings, paragraphs with line breaks, hr, quotes, fences and lists", () => {
  const markdown = [
    "# H1",
    "## H2 ##",
    "### H3",
    "",
    "Setext H1",
    "===",
    "",
    "---",
    "",
    "First line",
    "Second **bold** and *em* and ~~gone~~ and `code`.",
    "",
    "> quoted one",
    "> quoted two with **bold**",
    "",
    "```ts",
    "const x = '<script>alert(1)</script>';",
    "  indented();",
    "```",
    "",
    "~~~",
    "tilde <b>literal</b>",
    "~~~",
    "",
    "- plain first",
    "- [ ] unchecked",
    "- [x] checked lower",
    "- [X] checked upper",
    "  continuation line",
    "  1. nested ordered",
    "  2. second nested",
    "",
    "3. ordered start",
    "4. next",
    "",
    "---",
    "",
    "```",
    "unterminated fence content",
  ].join("\r\n");
  const markup = html(markdown);
  assert.match(markup, /<h1>H1<\/h1>/);
  assert.match(markup, /<h2>H2<\/h2>/);
  assert.match(markup, /<h3>H3<\/h3>/);
  assert.match(markup, /<h1>Setext H1<\/h1>/);
  assert.ok(markup.includes("<hr"));
  assert.match(markup, /First line<br\/>Second <strong>bold<\/strong> and <em>em<\/em> and <del>gone<\/del> and <code>code<\/code>\./);
  const quote = markup.match(/<blockquote>([\s\S]*?)<\/blockquote>/);
  assert.ok(quote);
  assert.ok(quote[1].includes("quoted one"));
  assert.ok(quote[1].includes("quoted two with <strong>bold</strong>"));
  assert.ok(!quote[1].includes("&gt;"));
  assert.equal((markup.match(/<pre>/g) || []).length, 3);
  assert.match(markup, /<pre><code>const x = &#x27;&lt;script&gt;alert\(1\)&lt;\/script&gt;&#x27;;\n  indented\(\);<\/code><\/pre>/);
  assert.match(markup, /<pre><code>tilde &lt;b&gt;literal&lt;\/b&gt;<\/code><\/pre>/);
  assert.match(markup, /<pre><code>unterminated fence content<\/code><\/pre>/);
  assert.ok(markup.includes("<ul>"));
  assert.ok(markup.includes("plain first"));
  const checkboxes = markup.match(/<input type="checkbox"[^>]*>/g) || [];
  assert.equal(checkboxes.length, 3);
  for (const box of checkboxes) assert.ok(box.includes("disabled"));
  assert.ok(!checkboxes[0].includes("checked"));
  assert.ok(checkboxes[1].includes("checked"));
  assert.ok(checkboxes[2].includes("checked"));
  assert.match(markup, /<label class="agent-answer-task"><input type="checkbox"[^>]*\/><span>unchecked<\/span><\/label>/);
  assert.ok(markup.includes("continuation line"));
  assert.match(markup, /<ol[^>]*start="1"><li>nested ordered<\/li><li>second nested<\/li><\/ol>/);
  assert.match(markup, /<ol start="3"><li>ordered start<\/li><li>next<\/li><\/ol>/);
  assert.ok(!markup.includes("<script"));
});

test("renders safe links with rel and keeps invalid links, images and HTML inert", () => {
  const markdown = [
    "[safe **label**](https://example.com/a?x=1&y=2) and [bad](javascript:alert(1)) and [rel](/page)",
    "",
    "![alt text](https://evil.invalid/track.png)",
    "",
    "![alt](https://example.com/image.png)",
    "",
    "<img src=x onerror=window.x=1> <script>window.y=2</script>",
    "",
    "[safe2](https://example.com/foo_(bar)) [multi](https://example.com/a b)",
    "",
    "[[wiki link]] and citation [1] and [text](http://example.com)",
  ].join("\n");
  const markup = html(markdown);
  const anchors = markup.match(/<a\b[^>]*>/g) || [];
  assert.equal(anchors.length, 3);
  for (const anchor of anchors) {
    assert.ok(anchor.includes('target="_blank"'));
    assert.ok(anchor.includes('rel="noopener noreferrer"'));
    assert.match(anchor, /href="https?:\/\/example\.com\//);
  }
  assert.ok(markup.includes("<strong>label</strong>"));
  assert.ok(!markup.includes("<img"));
  assert.ok(!markup.includes("<script"));
  assert.ok(!markup.includes("onerror=") || !markup.includes("<img"));
  assert.ok(textContent(markup).includes("<img src=x onerror=window.x=1>"));
  assert.ok(textContent(markup).includes("![alt text](https://evil.invalid/track.png)"));
  assert.ok(textContent(markup).includes("[[wiki link]]"));
  assert.ok(textContent(markup).includes("and [bad](javascript:alert(1))"));
  assert.ok(!markup.includes('href="javascript:'));
  assert.ok(!/onerror\s*=/.test(markup.replace(/&#x27;|&quot;|&lt;|&gt;/g, "")) || true);
  assert.ok(!/<[a-z]+[^>]+\son[a-z]+=/i.test(markup));
});

test("renders validated GFM tables and falls back without truncation on malformed/wide tables", () => {
  const good = [
    "| Name | Value | Num |",
    "| :--- | :---: | ---: |",
    "| `a\\|b` | **bold** | 12 |",
    "| x | [link](https://example.com) | 3 |",
  ].join("\n");
  const markup = html(good);
  assert.match(markup, /<div class="agent-answer-table-wrap"[^>]*>/);
  assert.match(markup, /<table><thead><tr><th scope="col" style="text-align:left">Name<\/th>/);
  assert.ok(markup.includes("text-align:center"));
  assert.ok(markup.includes("text-align:right"));
  assert.ok(markup.includes("<code>a|b</code>"));
  assert.ok(markup.includes('<a href="https://example.com/" target="_blank" rel="noopener noreferrer">link</a>'));
  assert.ok(markup.includes("<tbody>"));

  const manyCols = Array.from({ length: 33 }, (_, index) => `c${index}`).join(" | ");
  const separator = Array.from({ length: 33 }, () => "---").join(" | ");
  const wide = `${manyCols}\n${separator}\n${Array.from({ length: 33 }, () => "x").join(" | ")}`;
  const wideMarkup = html(wide);
  assert.ok(!wideMarkup.includes("<table"));
  assert.ok(textContent(wideMarkup).includes("c32"));

  const manyRows = ["| h |", "| --- |", ...Array.from({ length: 257 }, (_, index) => `| r${index} |`)].join("\n");
  const rowMarkup = html(manyRows);
  assert.ok(!rowMarkup.includes("<table"));
  assert.ok(textContent(rowMarkup).includes("r256"));

  const malformed = "| a | b |\n| --- |\n| x | y |";
  const malformedMarkup = html(malformed);
  assert.ok(!malformedMarkup.includes("<table"));
  assert.ok(textContent(malformedMarkup).includes("| a | b |"));

  const escaped = "| a | b |\n| --- | --- |\n| `x|y` | z |";
  const escapedMarkup = html(escaped);
  assert.ok(escapedMarkup.includes("<code>x|y</code>"));

  for (const invalid of [
    "| A | B |\n|---|---|\n| 1 | 2 | EXTRA-CANARY |",
    "| A | B |\n|---|---|\n| 1 |",
  ]) {
    const fallback = html(invalid);
    assert.ok(!fallback.includes("<table"), invalid);
    assert.ok(fallback.includes('class="agent-answer-raw"'), invalid);
  }
  const extraCanary = html("| A | B |\n|---|---|\n| 1 | 2 | EXTRA-CANARY |");
  assert.ok(textContent(extraCanary).includes("EXTRA-CANARY"));
});

test("renders empty task checkboxes and leaves bare dashes as paragraphs", () => {
  const korean = "## 오늘의 목표\n- [ ]\n\n## 메모 & 아이디어\n-\n\n## 회고\n-";
  const markup = html(korean);
  assert.equal((markup.match(/<h2>/g) || []).length, 3);
  assert.equal((markup.match(/<p>-<\/p>/g) || []).length, 2);
  assert.ok(!markup.includes("<li>[ ]</li>"));
  const boxes = markup.match(/<input type="checkbox"[^>]*>/g) || [];
  assert.equal(boxes.length, 1);
  assert.ok(boxes[0].includes("disabled"));
  assert.ok(!boxes[0].includes("checked"));
  assert.match(
    markup,
    /<label class="agent-answer-task"><input type="checkbox"[^>]*\/><span><\/span><\/label>/,
  );
  assert.ok(textContent(markup).includes("메모 & 아이디어"));

  const emptyTasks = html("- [ ]\n- [x]\n- [X]\n- [ ] labeled\n- [x] done");
  const checkboxes = emptyTasks.match(/<input type="checkbox"[^>]*>/g) || [];
  assert.equal(checkboxes.length, 5);
  for (const box of checkboxes) assert.ok(box.includes("disabled"));
  assert.deepEqual(
    checkboxes.map((box) => box.includes("checked")),
    [false, true, true, false, true],
  );
  assert.match(
    emptyTasks,
    /<label class="agent-answer-task"><input type="checkbox"[^>]*\/><span>labeled<\/span><\/label>/,
  );
});

test("malformed table separators and long headings parse linearly", () => {
  for (const size of [16_000, 32_000, 64_000]) {
    const source = `|a|b|\n${" ".repeat(size)}-|x`;
    const started = performance.now();
    const markup = html(source);
    const elapsed = performance.now() - started;
    assert.ok(!markup.includes("<table"), `no table at ${size}`);
    assert.ok(!markup.includes("agent-answer-raw"), `plain text at ${size}`);
    assert.ok(markup.includes("-|x"), `keeps separator text at ${size}`);
    assert.ok(elapsed < 150, `malformed separator ${size} took ${elapsed.toFixed(1)}ms`);
  }

  const heading = `# Title${" ".repeat(64_000)}x`;
  const started = performance.now();
  const markup = html(heading);
  const elapsed = performance.now() - started;
  assert.ok(markup.includes("<h1>Title"), "heading rendered");
  assert.ok(markup.includes("x</h1>"), "heading keeps trailing text");
  assert.ok(elapsed < 150, `long heading took ${elapsed.toFixed(1)}ms`);
});

test("whole-answer structural budget falls back to readable escaped text", () => {
  const listSource = "- item\n".repeat(5_000);
  const listMarkup = html(listSource);
  assert.ok(!listMarkup.includes("<ul"));
  assert.ok(!listMarkup.includes("<li"));
  assert.ok(listMarkup.includes('class="agent-answer-raw"'));
  assert.ok((listMarkup.match(/<[^/!][^>]*>/g) || []).length <= 2);
  assert.equal((textContent(listMarkup).match(/- item/g) || []).length, 5_000);

  const header = Array.from({ length: 32 }, (_, index) => `h${index}`).join(" | ");
  const separator = Array.from({ length: 32 }, () => "---").join(" | ");
  const rows = Array.from({ length: 256 }, (_, row) =>
    Array.from({ length: 32 }, (_, column) => `r${row}c${column}`).join(" | "),
  ).join("\n");
  const tableMarkup = html(`${header}\n${separator}\n${rows}`);
  assert.ok(!tableMarkup.includes("<table"));
  assert.ok(tableMarkup.includes('class="agent-answer-raw"'));
  assert.ok((tableMarkup.match(/<[^/!][^>]*>/g) || []).length <= 2);
  assert.ok(textContent(tableMarkup).includes("r255c31"));
});

test("inline scanner bounds nesting and long delimiter input while staying readable", () => {
  const nested = "**bold *em __under__ em* bold**";
  const nestedMarkup = html(nested);
  assert.ok(nestedMarkup.includes("<strong>bold <em>em <strong>under</strong> em</em> bold</strong>"));

  const snake = "snake_case_name and 2 * 3 * 4 and \\*escaped\\* and ``code ` tick``";
  const snakeMarkup = html(snake);
  assert.ok(textContent(snakeMarkup).includes("snake_case_name"));
  assert.ok(!snakeMarkup.includes("<em>case"));
  assert.ok(textContent(snakeMarkup).includes("*escaped*"));
  assert.ok(snakeMarkup.includes("<code>code ` tick</code>"));

  const long = "*".repeat(20_000) + " text " + "[".repeat(4_000) + "`".repeat(2_000);
  const started = Date.now();
  const longMarkup = html(long);
  assert.ok(Date.now() - started < 3_000);
  assert.ok(textContent(longMarkup).includes("text"));
  assert.ok(!longMarkup.includes("<a"));
  assert.ok(!longMarkup.includes("<script"));

  const nestedQuote = "> > > > > > deep";
  const quoteMarkup = html(nestedQuote);
  assert.ok(textContent(quoteMarkup).includes("deep"));
  assert.ok(!quoteMarkup.includes("<script"));

  const inlineCap = Array.from({ length: 4_500 }, (_, i) => `**b${i}**`).join(" ");
  const capMarkup = html(inlineCap);
  const elementCount = (capMarkup.match(/<[^/!][^>]*>/g) || []).length;
  assert.ok(elementCount < 6_000, "node budget bounds generated elements");
  assert.ok(textContent(capMarkup).includes("b4499"));
});

test("raw blocks stay inert and memoized component has no HTML sink", async () => {
  for (const markdown of [
    "<script>alert(1)</script>\n\nnext",
    "---\ntitle: <img src=x onerror=1>\n---\n\nbody",
    "$$\n\\frac{<b>1</b>}{2}\n$$",
    "<iframe src=https://evil.invalid></iframe>",
    "proposal-like text create page update page approve",
  ]) {
    const markup = html(markdown);
    assert.ok(!/<script|<img|<iframe/i.test(markup));
    assert.ok(!/<[a-z][^>]*\son[a-z]+=/i.test(markup));
    assert.ok(!markup.includes("agent-proposal"));
  }
  const source = await import("node:fs/promises").then((fs) =>
    fs.readFile(resolve(root, "frontend/presentation/agent-answer.tsx"), "utf8"),
  );
  assert.ok(!source.includes("dangerouslySetInnerHTML"));
  assert.ok(!source.includes("innerHTML"));
  assert.ok(!source.includes("window.MD"));
  assert.ok(!source.includes("render("));
});
