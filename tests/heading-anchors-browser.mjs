import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createCollectionFixture } from "./collections-browser-fixture.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const distDir = process.argv[2] || "frontend/dist";
const outputDir = "test-results/section-anchors";
mkdirSync(outputDir, { recursive: true });

const TARGET = "11111111-1111-4111-8111-111111111111";
const EDITOR = "55555555-5555-4555-8555-555555555555";
const OTHER = "66666666-6666-4666-8666-666666666666";
const ALT_TARGET = "77777777-7777-4777-8777-777777777777";
const SOURCE_A = "22222222-2222-4222-8222-222222222222";
const SOURCE_B = "33333333-3333-4333-8333-333333333333";
const SOURCE_C = "44444444-4444-4444-8444-444444444444";
const ANCHORS = {
  root: "a0000000-0000-4000-8000-000000000001",
  alpha: "a0000000-0000-4000-8000-000000000002",
  deep: "a0000000-0000-4000-8000-000000000003",
  beta: "a0000000-0000-4000-8000-000000000004",
  korean: "a0000000-0000-4000-8000-000000000005",
  literal: "a0000000-0000-4000-8000-000000000006",
  alt: "a0000000-0000-4000-8000-000000000009",
  deleted: "a0000000-0000-4000-8000-000000000007",
  ambiguous: "a0000000-0000-4000-8000-000000000008",
};
const RETIRED = {
  [ANCHORS.deleted]: { state: "deleted", retired_rev: 3 },
  [ANCHORS.ambiguous]: { state: "ambiguous", retired_rev: 2 },
};
const LINKS = {
  alphaA: "b0000000-0000-4000-8000-000000000001",
  alphaB: "b0000000-0000-4000-8000-000000000002",
  alphaC: "b0000000-0000-4000-8000-000000000003",
  deepA: "b0000000-0000-4000-8000-000000000004",
  deletedA: "b0000000-0000-4000-8000-000000000005",
  deletedC: "b0000000-0000-4000-8000-000000000006",
  ambiguousA: "b0000000-0000-4000-8000-000000000007",
  ambiguousB: "b0000000-0000-4000-8000-000000000008",
};
const PARSER = "heading-anchors-v1";
const XSS_SOURCE = 'Source <img src=x onerror="window.__entryXss=1">';
const XSS_CAPTION = 'Caption <img src=x onerror="window.__captionXss=1">';
const XSS_HEADING = 'Literal <img src=x onerror="window.__headingXss=1">';
const XSS_XSS = 'Title <img src=x onerror="window.__titleXss=1">';

const filler = Array.from(
  { length: 26 },
  (_, index) =>
    `Filler paragraph ${index} keeps the target headings below the initial viewport for scroll checks.`,
).join("\n\n");
const TARGET_BODY = `# Target page\n\n${filler}\n\n## Alpha\n\nalpha body\n\n### Deep\n\ndeep body\n\n## Beta\n\nbeta body\n\n## 제목 😀\n\nkorean body\n\n## Literal\n\nliteral body\n`;
const EDITOR_BODY = "# Editor page\n\nintro paragraph\n\n## Draft\n\ndraft body\n";

function buildHeadingCatalog(body) {
  const lines = body.split("\n");
  const raw = [];
  let charPos = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const match = /^(#{1,6}) (.+)$/.exec(line);
    if (match) {
      raw.push({
        level: match[1].length,
        title: match[2].trim(),
        startChar: charPos,
        endChar: charPos + line.length,
      });
    }
    charPos += line.length + (index < lines.length - 1 ? 1 : 0);
  }
  const ids = [
    ANCHORS.root,
    ANCHORS.alpha,
    ANCHORS.deep,
    ANCHORS.beta,
    ANCHORS.korean,
    ANCHORS.literal,
  ];
  assert.equal(raw.length, ids.length, "heading fixture count");
  const byteLength = (charOffset) => Buffer.byteLength(body.slice(0, charOffset), "utf8");
  const open = [];
  const entries = raw.map((item, index) => {
    while (open.length && raw[open.at(-1)].level >= item.level) open.pop();
    const parent = open.length ? ids[open.at(-1)] : null;
    open.push(index);
    let sectionEndChar = body.length;
    for (let next = index + 1; next < raw.length; next += 1) {
      if (raw[next].level <= item.level) {
        sectionEndChar = raw[next].startChar;
        break;
      }
    }
    return {
      anchor_id: ids[index],
      title: item.title,
      level: item.level,
      start: byteLength(item.startChar),
      end: byteLength(item.endChar),
      section_end: byteLength(sectionEndChar),
      parent_anchor_id: parent,
      state: "live",
    };
  });
  const literal = entries.find((item) => item.anchor_id === ANCHORS.literal);
  if (literal) literal.title = XSS_HEADING;
  return {
    list: entries,
    byAnchor: new Map(entries.map((entry) => [entry.anchor_id, entry])),
  };
}

const catalog = buildHeadingCatalog(TARGET_BODY);
const ALT_BODY = "# Alternate page\n\n## Alt section\n\nalt body\n";
const altCatalog = (() => {
  const startLine = ALT_BODY.indexOf("## Alt section");
  const startByte = Buffer.byteLength(ALT_BODY.slice(0, startLine), "utf8");
  const endByte = Buffer.byteLength(ALT_BODY.slice(0, startLine + "## Alt section".length), "utf8");
  const heading = {
    anchor_id: ANCHORS.alt,
    title: "Alt section",
    level: 2,
    start: startByte,
    end: endByte,
    section_end: Buffer.byteLength(ALT_BODY, "utf8"),
    parent_anchor_id: null,
    state: "live",
  };
  return { list: [heading], byAnchor: new Map([[heading.anchor_id, heading]]) };
})();

function createSectionState(overrides = {}) {
  const link = (id, source, anchor, extra = {}) => ({
    id,
    source_note_id: source,
    target_note_id: TARGET,
    target_anchor_id: anchor,
    label_mode: extra.label_mode || "live",
    caption: extra.label_mode === "static" ? (extra.caption ?? "") : null,
    version: extra.version ?? 1,
  });
  return {
    gateDisabled: false,
    revokeTarget: false,
    headingsPending: 0,
    headingsStatus: 200,
    headingsFailOnce: null,
    headingsDenied: new Set(),
    resolverPending: 0,
    resolverStatus: null,
    summaryPending: 0,
    summaryStatus: 200,
    pageStatus: 200,
    pagePending: 0,
    pageFailOnce: null,
    holdNextPage: false,
    heldPages: [],
    cursorConflictOnce: false,
    pageSize: 50,
    postStatus: null,
    patchStatus: null,
    deleteStatus: null,
    holdNextSummary: false,
    heldSummary: [],
    holdNextPatch: false,
    holdNextDelete: false,
    heldMutations: [],
    permissionsOverride: {},
    permissionRequests: [],
    endlessScan: false,
    holdNextNotes: false,
    heldNotes: [],
    sourceWrite: true,
    nextLinkSeq: 1,
    requests: [],
    links: [
      link(LINKS.alphaA, SOURCE_A, ANCHORS.alpha, { version: 1 }),
      link(LINKS.alphaB, SOURCE_B, ANCHORS.alpha, {
        label_mode: "static",
        caption: XSS_CAPTION,
        version: 2,
      }),
      link(LINKS.alphaC, SOURCE_C, ANCHORS.alpha, { version: 1 }),
      link(LINKS.deepA, SOURCE_A, ANCHORS.deep, { version: 1 }),
      link(LINKS.deletedA, SOURCE_A, ANCHORS.deleted, { version: 1 }),
      link(LINKS.deletedC, SOURCE_C, ANCHORS.deleted, { version: 4 }),
      link(LINKS.ambiguousA, SOURCE_A, ANCHORS.ambiguous, { version: 2 }),
      link(LINKS.ambiguousB, SOURCE_B, ANCHORS.ambiguous, { version: 1 }),
    ],
    ...overrides,
  };
}

function note(id, title, body, rev) {
  return {
    id,
    workspace_id: "w",
    title,
    body,
    rev,
    indexed: 1,
    updated: "2026-01-01T00:00:00Z",
    icon: "",
    cover: "",
    collaborative: false,
    restricted: false,
  };
}

const stats = {
  scenarios: 0,
  passed: 0,
  failed: 0,
  pages: 0,
  uncaughtErrors: 0,
  unexpectedConsoleErrors: 0,
  expectedResourceErrors: 0,
  externalRequests: 0,
  cspViolations: 0,
};
const results = [];
const EXPECTED_CONSOLE_ERROR =
  /Failed to load resource: the server responded with a status of (400|401|403|404|409|410|422|429|503)/;

function copyFor(lang) {
  return {
    en: {
      connections: "Connections",
      outline: "Outline",
      chooseSection: "Choose section",
      wholeDocument: "Whole document",
      pendingHeading: "Heading reconciliation is pending.",
      retry: "Retry",
      back: "Back",
      close: "Close",
      createSectionLink: "Create section link",
      creating: "Creating…",
      created: "Section link created.",
      conflict: "This page changed. Refresh and try again.",
      refresh: "Refresh",
      retiredTarget: "The destination heading was deleted or is ambiguous.",
      revoked: "This page is no longer available.",
      unavailable: "Section links are unavailable.",
      captionRequired: "Enter a caption.",
      captionTooLong: "Caption must be 500 characters or fewer.",
      repairStaleMoved:
        "This link already moved to another section. Close and reopen it to review.",
      repairStaleGone: "This link no longer exists.",
      repairStaleInconclusive:
        "Could not verify the current link binding. Close and reopen to retry.",
      liveTitle: "Use live heading title",
      customCaption: "Use a custom caption",
      captionLabel: "Caption",
      sectionBacklinksTitle: "Section backlinks",
      pending: "Heading reconciliation is pending.",
      loadError: "Could not load section backlinks.",
      noBacklinks: "No section backlinks.",
      repairLink: "Repair link",
      repairTitle: "Repair section link",
      deletedState: "Deleted",
      ambiguousState: "Ambiguous",
      retarget: "Retarget link",
      remove: "Remove link",
      confirmRemove: "Confirm remove",
      cancel: "Cancel",
      repairRetargeted: "Section link retargeted.",
      repairRemoved: "Section link removed.",
      repairWorking: "Saving…",
      jump: "Jump to heading",
      refreshChanged: "Section backlinks changed and were refreshed.",
      loadMore: "Load more",
      sourcePages: (count) => `${count} source pages`,
      docLinkOption: "Link to document",
    },
    ko: {
      connections: "연결",
      outline: "목차",
      chooseSection: "섹션 선택",
      wholeDocument: "문서 전체",
      pendingHeading: "제목 정리를 기다리는 중입니다.",
      retry: "다시 시도",
      back: "뒤로",
      close: "닫기",
      createSectionLink: "섹션 링크 만들기",
      creating: "만드는 중…",
      created: "섹션 링크를 만들었습니다.",
      conflict: "문서가 바뀌었습니다. 새로고침 후 다시 시도하세요.",
      refresh: "새로고침",
      retiredTarget: "대상 제목이 삭제되었거나 모호합니다.",
      revoked: "이 문서는 더 이상 사용할 수 없습니다.",
      unavailable: "섹션 링크를 사용할 수 없습니다.",
      captionRequired: "캡션을 입력하세요.",
      captionTooLong: "캡션은 500자 이하여야 합니다.",
      repairStaleMoved: "이 링크는 이미 다른 섹션으로 이동했습니다. 닫고 다시 열어 확인하세요.",
      repairStaleGone: "이 링크는 더 이상 존재하지 않습니다.",
      repairStaleInconclusive: "현재 링크 연결을 확인하지 못했습니다. 닫고 다시 열어 재시도하세요.",
      liveTitle: "현재 제목 사용",
      customCaption: "사용자 캡션 사용",
      captionLabel: "캡션",
      sectionBacklinksTitle: "섹션 백링크",
      pending: "제목 정리를 기다리는 중입니다.",
      loadError: "섹션 백링크를 불러오지 못했습니다.",
      noBacklinks: "섹션 백링크가 없습니다.",
      repairLink: "링크 복구",
      repairTitle: "섹션 링크 복구",
      deletedState: "삭제됨",
      ambiguousState: "모호함",
      retarget: "링크 대상 변경",
      remove: "링크 삭제",
      confirmRemove: "삭제 확인",
      cancel: "취소",
      repairRetargeted: "섹션 링크 대상을 변경했습니다.",
      repairRemoved: "섹션 링크를 삭제했습니다.",
      repairWorking: "저장하는 중…",
      jump: "제목으로 이동",
      refreshChanged: "섹션 백링크가 바뀌어 새로고침했습니다.",
      loadMore: "더 불러오기",
      sourcePages: (count) => `원본 문서 ${count}개`,
      docLinkOption: "문서 링크",
    },
  }[lang];
}

async function waitForCondition(predicate, message = "condition", timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(await predicate(), message);
}

async function scenario(name, fn) {
  stats.scenarios += 1;
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  try {
    await fn();
    stats.passed += 1;
    results.push({ name, ok: true });
    console.log("PASS", name);
  } catch (error) {
    stats.failed += 1;
    results.push({ name, ok: false, error: error.message });
    console.error("FAIL", name, "\n ", error.stack?.split("\n").slice(0, 14).join("\n  "));
  }
}

function metaFor(anchorId) {
  const live = catalog.byAnchor.get(anchorId);
  if (live) {
    return {
      anchor_id: live.anchor_id,
      state: "live",
      title: live.title,
      level: live.level,
      start: live.start,
      end: live.end,
      section_end: live.section_end,
      parent_anchor_id: live.parent_anchor_id,
      retired_rev: null,
    };
  }
  const retired = RETIRED[anchorId];
  if (!retired) return null;
  return {
    anchor_id: anchorId,
    state: retired.state,
    title: null,
    level: null,
    start: null,
    end: null,
    section_end: null,
    parent_anchor_id: null,
    retired_rev: retired.retired_rev,
  };
}

function summaryPayload(base, state) {
  const anchors = [...new Set(state.links.map((item) => item.target_anchor_id))];
  const groups = anchors
    .map((anchorId) => {
      const meta = metaFor(anchorId);
      if (!meta) return null;
      const entries = state.links.filter((item) => item.target_anchor_id === anchorId);
      return {
        ...meta,
        source_count: new Set(entries.map((item) => item.source_note_id)).size,
      };
    })
    .filter(Boolean)
    .filter((group) => group.source_count > 0);
  groups.sort((left, right) => {
    const leftRank =
      left.state === "live"
        ? [0, left.start, left.anchor_id]
        : [1, left.retired_rev || 0, left.anchor_id];
    const rightRank =
      right.state === "live"
        ? [0, right.start, right.anchor_id]
        : [1, right.retired_rev || 0, right.anchor_id];
    return (
      leftRank[0] - rightRank[0] ||
      leftRank[1] - rightRank[1] ||
      leftRank[2].localeCompare(rightRank[2])
    );
  });
  return {
    note_id: TARGET,
    rev: base.notes.get(TARGET).rev,
    parser_version: PARSER,
    groups,
  };
}

function entryPayload(base, link) {
  const source = base.notes.get(link.source_note_id);
  return {
    link_id: link.id,
    source_note_id: link.source_note_id,
    source_title: source?.title ?? "Unknown source",
    target_anchor_id: link.target_anchor_id,
    label_mode: link.label_mode,
    caption: link.label_mode === "static" ? link.caption : null,
    link_version: link.version,
  };
}

function linkPayload(link) {
  return {
    id: link.id,
    source_note_id: link.source_note_id,
    target_note_id: link.target_note_id,
    target_anchor_id: link.target_anchor_id,
    label_mode: link.label_mode,
    caption: link.label_mode === "static" ? link.caption : null,
    version: link.version,
  };
}

function fail(route, status, detail) {
  return route.fulfill({ status, json: { detail } });
}

async function handleSectionRoute(route, base, state) {
  const request = route.request();
  const url = new URL(request.url());
  if (url.hostname !== "example.invalid") return false;
  const path = url.pathname;
  const method = request.method();
  const isSectionPath = new RegExp(
    `^/api/notes/(?:${TARGET}|${ALT_TARGET}|${EDITOR}|${OTHER}|${SOURCE_A}|${SOURCE_B}|${SOURCE_C})/(?:headings(?:/[^/]+)?|section-backlinks|section-links(?:/[^/]+)?)$`,
  ).test(path);
  if (!isSectionPath) {
    if (method === "GET") {
      const match = /^\/api\/notes\/([^/]+)\/permissions$/.exec(path);
      if (match) {
        const noteId = decodeURIComponent(match[1]);
        const override = state.permissionsOverride[noteId];
        if (override) {
          state.permissionRequests.push(noteId);
          if (override.status) {
            if (override.delayMs) {
              await new Promise((resolve) => setTimeout(resolve, override.delayMs));
            }
            if (override.dropSource) {
              state.links = state.links.filter((item) => item.source_note_id !== noteId);
            }
            return fail(
              route,
              override.status,
              override.status === 404 ? "Note not found" : "Forbidden",
            );
          }
          return route.fulfill({
            json: {
              id: noteId,
              read: override.read,
              write: override.write,
              admin: false,
              restricted: false,
              parent_id: null,
              grants: [],
            },
          });
        }
        if (state.sourceWrite === false && [SOURCE_A, SOURCE_B, SOURCE_C].includes(noteId)) {
          return route.fulfill({
            json: {
              id: noteId,
              read: true,
              write: false,
              admin: false,
              restricted: false,
              parent_id: null,
              grants: [],
            },
          });
        }
      }
    }
    return false;
  }
  let body = null;
  if (method !== "GET" && method !== "HEAD") {
    try {
      body = request.postDataJSON();
    } catch {
      body = null;
    }
  }
  state.requests.push({
    method,
    path,
    search: url.search,
    query: Object.fromEntries(url.searchParams),
    body,
    headers: request.headers(),
  });
  if (state.gateDisabled) return fail(route, 404, "Not found");
  if (state.revokeTarget) return fail(route, 404, "Note not found or outside permitted scope");
  const targetRev = base.notes.get(TARGET)?.rev ?? 4;
  const pending = () => ({
    status: "pending",
    detail: "Heading reconciliation pending",
    note_id: TARGET,
    rev: targetRev,
  });

  const headingListMatch = /^\/api\/notes\/([^/]+)\/headings$/.exec(path);
  if (headingListMatch && method === "GET") {
    const noteId = decodeURIComponent(headingListMatch[1]);
    if (state.headingsDenied.has(noteId)) {
      return fail(route, 404, "Note not found or outside permitted scope");
    }
    if (noteId === TARGET && state.headingsStatus !== 200) {
      return fail(route, state.headingsStatus, "Forbidden");
    }
    if (noteId === TARGET && state.headingsPending > 0) {
      state.headingsPending -= 1;
      return route.fulfill({ status: 202, json: pending() });
    }
    if (noteId === TARGET && state.headingsFailOnce) {
      const status = state.headingsFailOnce;
      state.headingsFailOnce = null;
      return fail(route, status, "Service unavailable");
    }
    const noteRecord = base.notes.get(noteId);
    if (!noteRecord) return fail(route, 404, "Note not found or outside permitted scope");
    const headings =
      noteId === TARGET ? catalog.list : noteId === ALT_TARGET ? altCatalog.list : [];
    return route.fulfill({
      json: {
        note_id: noteId,
        rev: noteRecord.rev,
        parser_version: PARSER,
        headings,
      },
    });
  }
  const resolverMatch = new RegExp(`^/api/notes/${TARGET}/headings/([^/]+)$`).exec(path);
  if (resolverMatch && method === "GET") {
    const anchorId = decodeURIComponent(resolverMatch[1]);
    if (state.resolverStatus !== null) {
      return fail(
        route,
        state.resolverStatus,
        state.resolverStatus === 404 ? "Heading anchor not found" : "Forbidden",
      );
    }
    if (state.resolverPending > 0) {
      state.resolverPending -= 1;
      return route.fulfill({ status: 202, json: pending() });
    }
    const live = catalog.byAnchor.get(anchorId);
    if (live) {
      return route.fulfill({
        json: { note_id: TARGET, rev: targetRev, ...live },
      });
    }
    const retired = RETIRED[anchorId];
    if (retired) {
      return route.fulfill({
        status: 410,
        json: {
          note_id: TARGET,
          anchor_id: anchorId,
          state: retired.state,
          retired_rev: retired.retired_rev,
        },
      });
    }
    return fail(route, 404, "Heading anchor not found");
  }
  const backlinksMatch = path === `/api/notes/${TARGET}/section-backlinks` && method === "GET";
  if (backlinksMatch) {
    if (state.summaryStatus !== 200) {
      return fail(
        route,
        state.summaryStatus,
        state.summaryStatus === 404 ? "Section backlinks not found" : "Forbidden",
      );
    }
    if (state.summaryPending > 0) {
      state.summaryPending -= 1;
      return route.fulfill({ status: 202, json: pending() });
    }
    const anchorId = url.searchParams.get("anchor");
    if (anchorId === null) {
      const payload = summaryPayload(base, state);
      if (state.holdNextSummary) {
        state.holdNextSummary = false;
        return new Promise((resolve) => {
          state.heldSummary.push(async () => {
            try {
              await route.fulfill({ json: payload });
            } catch {}
            resolve();
          });
        });
      }
      return route.fulfill({ json: payload });
    }
    if (state.pageStatus !== 200) return fail(route, state.pageStatus, "Forbidden");
    if (state.pagePending > 0) {
      state.pagePending -= 1;
      return route.fulfill({ status: 202, json: pending() });
    }
    if (state.pageFailOnce) {
      const status = state.pageFailOnce;
      state.pageFailOnce = null;
      return fail(route, status, "Service unavailable");
    }
    const cursor = url.searchParams.get("cursor");
    if (state.cursorConflictOnce && cursor) {
      state.cursorConflictOnce = false;
      return fail(route, 409, "Section backlinks changed; retry");
    }
    const meta = metaFor(anchorId);
    if (!meta) return fail(route, 404, "Section backlinks not found");
    if (state.endlessScan) {
      const previousCursor = url.searchParams.get("cursor") || "";
      const match = /-(\d+)$/.exec(previousCursor);
      const offset = match ? Number(match[1]) + 1 : 1;
      return route.fulfill({
        json: {
          note_id: TARGET,
          rev: targetRev,
          parser_version: PARSER,
          anchor: meta,
          source_count: 2,
          entries: [],
          next_cursor: `cursor-${anchorId}-${offset}`,
          has_more: true,
        },
      });
    }
    const all = state.links
      .filter((item) => item.target_note_id === TARGET && item.target_anchor_id === anchorId)
      .sort(
        (left, right) =>
          left.source_note_id.localeCompare(right.source_note_id) ||
          left.id.localeCompare(right.id),
      );
    if (all.length === 0) return fail(route, 404, "Section backlinks not found");
    const sourceCount = new Set(all.map((item) => item.source_note_id)).size;
    const pageSize = state.pageSize || 50;
    let offset = 0;
    if (cursor) {
      const match = /-(\d+)$/.exec(cursor);
      if (!match) return fail(route, 400, "Invalid cursor");
      offset = Number(match[1]);
    }
    const slice = all.slice(offset, offset + pageSize);
    const nextOffset = offset + slice.length;
    const hasMore = nextOffset < all.length;
    const payload = {
      note_id: TARGET,
      rev: targetRev,
      parser_version: PARSER,
      anchor: meta,
      source_count: sourceCount,
      entries: slice.map((item) => entryPayload(base, item)),
      next_cursor: hasMore ? `cursor-${anchorId}-${nextOffset}` : null,
      has_more: hasMore,
    };
    if (state.holdNextPage) {
      state.holdNextPage = false;
      return new Promise((resolve) => {
        state.heldPages.push(async () => {
          try {
            await route.fulfill({ json: payload });
          } catch {}
          resolve();
        });
      });
    }
    return route.fulfill({ json: payload });
  }
  const createMatch = new RegExp(`^/api/notes/([^/]+)/section-links$`).exec(path);
  if (createMatch && method === "POST") {
    const sourceId = decodeURIComponent(createMatch[1]);
    if (state.postStatus !== null) {
      const status = state.postStatus;
      const detail =
        status === 409
          ? "Source revision changed"
          : status === 410
            ? "Destination heading unavailable"
            : "Note not found or outside permitted scope";
      return fail(route, status, detail);
    }
    const source = base.notes.get(sourceId);
    if (!source || !body || ![TARGET, ALT_TARGET].includes(body.target_note_id)) {
      return fail(route, 404, "Note not found or outside permitted scope");
    }
    const targetRecord = base.notes.get(body.target_note_id);
    const activeCatalog = body.target_note_id === TARGET ? catalog : altCatalog;
    if (!targetRecord) return fail(route, 404, "Note not found or outside permitted scope");
    if (body.expected_source_rev !== source.rev) return fail(route, 409, "Source revision changed");
    if (body.expected_target_rev !== targetRecord.rev)
      return fail(route, 409, "Destination revision changed");
    if (!activeCatalog.byAnchor.has(body.target_anchor_id))
      return fail(route, 409, "Destination heading unavailable");
    if (
      body.label_mode === "static" &&
      (typeof body.caption !== "string" || !body.caption.trim())
    ) {
      return fail(route, 400, "Invalid section link request");
    }
    const id = `c0000000-0000-4000-8000-00000000000${state.nextLinkSeq++}`;
    const link = {
      id,
      source_note_id: sourceId,
      target_note_id: body.target_note_id,
      target_anchor_id: body.target_anchor_id,
      label_mode: body.label_mode,
      caption: body.label_mode === "static" ? body.caption : null,
      version: 1,
    };
    state.links.push(link);
    return route.fulfill({ status: 201, json: linkPayload(link) });
  }
  const updateMatch = new RegExp(`^/api/notes/([^/]+)/section-links/([^/]+)$`).exec(path);
  if (updateMatch) {
    const sourceId = decodeURIComponent(updateMatch[1]);
    const linkId = decodeURIComponent(updateMatch[2]);
    const link = state.links.find((item) => item.id === linkId && item.source_note_id === sourceId);
    if (!link) return fail(route, 404, "Section link not found");
    if (method === "PATCH") {
      if (state.holdNextPatch) {
        state.holdNextPatch = false;
        const outcome = await new Promise((resolve) => state.heldMutations.push(resolve));
        try {
          return await fail(route, outcome.status, outcome.detail ?? "Section link not found");
        } catch {
          return undefined;
        }
      }
      if (state.patchStatus !== null) {
        const status = state.patchStatus;
        const detail =
          status === 409
            ? "Source revision changed"
            : status === 410
              ? "Destination heading unavailable"
              : status === 403
                ? "Forbidden"
                : "Section link not found";
        return fail(route, status, detail);
      }
      const source = base.notes.get(sourceId);
      if (!source || !body) return fail(route, 404, "Section link not found");
      if (body.expected_source_rev !== source.rev)
        return fail(route, 409, "Source revision changed");
      if (body.expected_old_target_rev !== targetRev)
        return fail(route, 409, "Old target revision changed");
      if (body.expected_target_rev !== targetRev)
        return fail(route, 409, "Destination revision changed");
      if (body.expected_link_version !== link.version)
        return fail(route, 409, "Section link changed");
      if (!catalog.byAnchor.has(body.target_anchor_id))
        return fail(route, 409, "Destination heading unavailable");
      link.target_note_id = body.target_note_id;
      link.target_anchor_id = body.target_anchor_id;
      link.label_mode = body.label_mode;
      link.caption = body.label_mode === "static" ? body.caption : null;
      link.version += 1;
      return route.fulfill({ json: linkPayload(link) });
    }
    if (method === "DELETE") {
      if (state.holdNextDelete) {
        state.holdNextDelete = false;
        const outcome = await new Promise((resolve) => state.heldMutations.push(resolve));
        try {
          return await fail(route, outcome.status, outcome.detail ?? "Section link not found");
        } catch {
          return undefined;
        }
      }
      if (state.deleteStatus !== null) {
        const status = state.deleteStatus;
        const detail =
          status === 409
            ? "Source revision changed"
            : status === 404
              ? "Section link not found"
              : "Section link changed";
        return fail(route, status, detail);
      }
      const source = base.notes.get(sourceId);
      if (!source || !body) return fail(route, 404, "Section link not found");
      if (body.expected_source_rev !== source.rev)
        return fail(route, 409, "Source revision changed");
      if (body.expected_old_target_rev !== targetRev)
        return fail(route, 409, "Old target revision changed");
      if (body.expected_link_version !== link.version)
        return fail(route, 409, "Section link changed");
      state.links = state.links.filter((item) => item.id !== linkId);
      return route.fulfill({ json: { id: linkId, deleted: true } });
    }
  }
  return fail(route, 404, "Not found");
}

async function withPage(browser, options, fn) {
  const {
    width = 1440,
    height = width === 390 ? 844 : 900,
    hasTouch = width === 390,
    lang = "en",
    theme = "light",
    noteId = TARGET,
    anchor = null,
    setupSection,
    role = "owner",
    surface = "unified",
  } = options;
  const base = createCollectionFixture({ role, lang, distDir });
  base.notes.set(TARGET, note(TARGET, "Target page", TARGET_BODY, 4));
  base.notes.set(EDITOR, note(EDITOR, "Editor page", EDITOR_BODY, 6));
  base.notes.set(OTHER, note(OTHER, "Other page", "# Other page\n\nother body\n", 1));
  base.notes.set(ALT_TARGET, note(ALT_TARGET, "Alternate page", ALT_BODY, 1));
  base.notes.set(SOURCE_A, note(SOURCE_A, XSS_SOURCE, "# Source A\n", 2));
  base.notes.set(SOURCE_B, note(SOURCE_B, "Second source", "# Source B\n", 3));
  base.notes.set(SOURCE_C, note(SOURCE_C, "Third source", "# Source C\n", 5));
  const state = createSectionState();
  setupSection?.(state, base);
  const context = await browser.newContext({
    locale: lang === "ko" ? "ko-KR" : "en-US",
    viewport: { width, height },
    colorScheme: theme,
    hasTouch,
  });
  const pageErrors = [];
  const consoleErrors = [];
  const externalRequests = [];
  const cspViolations = [];
  context.on("page", () => {
    stats.pages += 1;
  });
  context.on("weberror", (webError) => {
    stats.uncaughtErrors += 1;
    pageErrors.push(webError.error()?.message ?? String(webError.error()));
  });
  context.on("console", (message) => {
    const text = message.text();
    if (/Content Security Policy|Refused to load/i.test(text)) {
      stats.cspViolations += 1;
      cspViolations.push(text);
    }
    if (message.type() !== "error") return;
    if (EXPECTED_CONSOLE_ERROR.test(text)) {
      stats.expectedResourceErrors += 1;
      return;
    }
    stats.unexpectedConsoleErrors += 1;
    consoleErrors.push(text);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await context.addInitScript(
    ({ lang: language, theme: colorScheme, editorSurface }) => {
      if (location.origin !== "https://example.invalid") return;
      localStorage.setItem("graphstead-lang", language);
      localStorage.setItem("wiki-theme", colorScheme);
      localStorage.setItem("graphstead-workspace", "w");
      if (editorSurface) localStorage.setItem("graphstead-editor-surface-v1", editorSurface);
    },
    { lang, theme, editorSurface: surface },
  );
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname !== "example.invalid") {
      stats.externalRequests += 1;
      externalRequests.push(url.href);
      return route.abort();
    }
    if (request.method() === "GET" && url.pathname === "/api/notes" && state.holdNextNotes) {
      state.holdNextNotes = false;
      const snapshot = [...base.notes.values()].map((item) => ({
        id: item.id,
        workspace_id: item.workspace_id,
        title: item.title,
        rev: item.rev,
        indexed: item.indexed,
        updated: item.updated,
        icon: item.icon,
        cover: item.cover,
      }));
      return new Promise((resolve) => {
        state.heldNotes.push(async () => {
          try {
            await route.fulfill({ json: snapshot });
          } catch {}
          resolve();
        });
      });
    }
    if ((await handleSectionRoute(route, base, state)) !== false) return;
    return base.serve(route);
  });
  try {
    await page.goto(
      `https://example.invalid/?workspace=w&note=${noteId}${anchor ? `&anchor=${anchor}` : ""}`,
    );
    await page.locator("#note-title").waitFor();
    await fn({ page, base, state, width, height, lang, theme, copy: copyFor(lang) });
    assert.deepEqual(pageErrors, [], "page errors");
    assert.deepEqual(consoleErrors, [], "unexpected console errors");
    assert.deepEqual(externalRequests, [], "external requests");
    assert.deepEqual(cspViolations, [], "CSP violations");
  } finally {
    await context.close();
  }
}

async function openConnections(page, width, copy) {
  const mobile = width < 700;
  const toggle = page.locator("[data-context-toggle='true']:visible").first();
  if (mobile) {
    if ((await page.locator(".sheet .ctx:visible").count()) === 0) await toggle.click();
    const root = ".sheet .ctx:visible";
    await page.locator(root).waitFor();
    await page.locator(`${root} [role=tab]`).filter({ hasText: copy.connections }).click();
    return root;
  }
  if ((await page.locator("#context .ctx:visible").count()) === 0) await toggle.click();
  await page.locator("#context .ctx").waitFor();
  await page.locator("#context .ctx [role=tab]").filter({ hasText: copy.connections }).click();
  return "#context .ctx";
}

async function openOutline(page, width, copy) {
  const mobile = width < 700;
  const toggle = page.locator("[data-context-toggle='true']:visible").first();
  if (mobile) {
    if ((await page.locator(".sheet .ctx:visible").count()) === 0) await toggle.click();
    const root = ".sheet .ctx:visible";
    await page.locator(root).waitFor();
    await page.locator(`${root} [role=tab]`).filter({ hasText: copy.outline }).click();
  } else {
    if ((await page.locator("#context .ctx:visible").count()) === 0) await toggle.click();
    await page.locator("#context .ctx").waitFor();
    await page.locator("#context .ctx [role=tab]").filter({ hasText: copy.outline }).click();
  }
}

async function openDocumentLinkDialog(page, copy) {
  const editor = page.locator("#blocks .milkdown .editor").first();
  await editor.waitFor();
  await editor.locator("p").last().click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/");
  await page.waitForSelector(".block-command-option");
  await page
    .locator(".block-command-option")
    .filter({ hasText: copy.docLinkOption })
    .first()
    .click();
  await page.locator(".doc-link-dialog .move-panel input").waitFor();
  return page.locator(".doc-link-dialog");
}

async function selectTargetInSectionPicker(dialog, copy, title) {
  await dialog.locator(".move-panel input").fill(title);
  await dialog.locator(".move-target").filter({ hasText: title }).first().click();
}

function requestCount(state, predicate) {
  return state.requests.filter(predicate).length;
}

async function assertHorizontalBounds(page, selector, containerSelector, width) {
  const result = await page.evaluate(
    ({ selector: sel, containerSelector: containerSel, viewportWidth: viewport }) => {
      const element = document.querySelector(sel.replaceAll(":visible", ""));
      const container = document.querySelector(containerSel.replaceAll(":visible", ""));
      if (!element || !container) return { ok: false, reason: "missing element or container" };
      const rect = element.getBoundingClientRect();
      const containerRect = container.getBoundingClientRect();
      const scroll = container;
      const buttons = [...element.querySelectorAll("button")].map((button) => {
        const box = button.getBoundingClientRect();
        return {
          text: (button.getAttribute("aria-label") || button.textContent || "").slice(0, 40),
          left: box.left,
          right: box.right,
          top: box.top,
          bottom: box.bottom,
        };
      });
      const overflowButtons = buttons.filter(
        (box) =>
          box.left < Math.max(0, containerRect.left) - 1 ||
          box.right > Math.min(viewport, containerRect.right) + 1 ||
          box.left < -1 ||
          box.right > viewport + 1,
      );
      return {
        ok:
          rect.left >= -1 &&
          rect.right <= viewport + 1 &&
          rect.left >= containerRect.left - 1 &&
          rect.right <= containerRect.right + 1 &&
          scroll.scrollWidth <= scroll.clientWidth + 1 &&
          overflowButtons.length === 0,
        rect: { left: rect.left, right: rect.right },
        containerRect: { left: containerRect.left, right: containerRect.right },
        scrollWidth: scroll.scrollWidth,
        clientWidth: scroll.clientWidth,
        overflowButtons,
      };
    },
    { selector, containerSelector, viewportWidth: width },
  );
  assert.ok(result.ok, `${selector} horizontal bounds: ${JSON.stringify(result)}`);
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    await scenario(
      "default-off 404 hides section backlinks and section picker controls seamlessly",
      async () => {
        await withPage(
          browser,
          {
            width: 1440,
            lang: "en",
            noteId: EDITOR,
            setupSection(state) {
              state.gateDisabled = true;
            },
          },
          async ({ page, state, copy }) => {
            const contextRoot = await openConnections(page, 1440, copy);
            await waitForCondition(
              () =>
                requestCount(
                  state,
                  (req) =>
                    req.method === "GET" && req.path === `/api/notes/${EDITOR}/section-backlinks`,
                ) === 1,
              "section backlinks 404 request",
            );
            await page.waitForTimeout(120);
            assert.equal(await page.locator(`${contextRoot} .section-backlinks`).count(), 0);
            assert.equal(await page.getByText(copy.sectionBacklinksTitle).count(), 0);

            const dialog = await openDocumentLinkDialog(page, copy);
            await waitForCondition(
              () =>
                requestCount(
                  state,
                  (req) => req.method === "GET" && req.path === `/api/notes/${EDITOR}/headings`,
                ) === 1,
              "source availability probe 404",
            );
            await page.waitForTimeout(120);
            assert.equal(await dialog.getByRole("button", { name: copy.chooseSection }).count(), 0);
            assert.equal(await dialog.locator(".section-mode-switch").count(), 0);
            assert.equal(await dialog.locator(".section-picker").count(), 0);
            assert.equal(await dialog.locator(".section-heading-list").count(), 0);
            assert.equal(
              requestCount(
                state,
                (req) => req.method === "GET" && req.path === `/api/notes/${TARGET}/headings`,
              ),
              0,
            );
            assert.ok(await dialog.locator(".move-panel input").isVisible());
            assert.equal(
              requestCount(
                state,
                (req) => req.method === "POST" && req.path.endsWith("/section-links"),
              ),
              0,
            );
            await page.keyboard.press("Escape");
            await page.locator(".doc-link-dialog").waitFor({ state: "detached" });
          },
        );
      },
    );

    await scenario(
      "section picker handles 202 pending, retry, literal titles, live/static create, 409 refresh and 410 retired feedback",
      async () => {
        await withPage(
          browser,
          {
            width: 1440,
            lang: "en",
            noteId: EDITOR,
            setupSection(state) {
              state.headingsPending = 1;
            },
          },
          async ({ page, state, copy }) => {
            const dialog = await openDocumentLinkDialog(page, copy);
            await dialog.getByRole("button", { name: copy.chooseSection, exact: true }).click();
            await selectTargetInSectionPicker(dialog, copy, "Target page");
            await waitForCondition(
              async () =>
                (await dialog.locator(".section-picker-status").textContent()) ===
                copy.pendingHeading,
              "pending heading status",
            );
            assert.equal(
              requestCount(
                state,
                (req) => req.method === "GET" && req.path === `/api/notes/${TARGET}/headings`,
              ),
              1,
            );
            await dialog.getByRole("button", { name: copy.retry, exact: true }).click();
            await dialog.locator(".section-heading-option").first().waitFor();
            assert.equal(
              await dialog.locator(".section-heading-option").count(),
              catalog.list.length,
            );
            assert.equal(await dialog.locator(".section-heading-list img").count(), 0);
            assert.equal(await page.evaluate(() => window.__headingXss ?? null), null);
            const headingTexts = await dialog.locator(".section-heading-option").allTextContents();
            assert.equal(headingTexts[1], "Alpha");
            assert.equal(headingTexts.at(-1), XSS_HEADING);
            assert.equal(
              requestCount(
                state,
                (req) => req.method === "GET" && req.path === `/api/notes/${TARGET}/headings`,
              ),
              2,
            );
            await dialog.locator(".section-heading-option").filter({ hasText: "Beta" }).click();
            assert.equal(await dialog.getByLabel(copy.liveTitle).isChecked(), true);
            await dialog.getByRole("button", { name: copy.createSectionLink, exact: true }).click();
            await dialog.getByText(copy.created, { exact: true }).waitFor();
            const postRequests = state.requests.filter(
              (req) => req.method === "POST" && req.path === `/api/notes/${EDITOR}/section-links`,
            );
            assert.equal(postRequests.length, 1);
            assert.deepEqual(postRequests[0].body, {
              expected_source_rev: 6,
              target_note_id: TARGET,
              target_anchor_id: ANCHORS.beta,
              expected_target_rev: 4,
              label_mode: "live",
            });
            assert.equal("caption" in postRequests[0].body, false);
            assert.equal(postRequests[0].headers["x-csrf"], "fixture");
            assert.equal(postRequests[0].headers["x-workspace-id"], "w");
            assert.equal(postRequests[0].headers["content-type"], "application/json");
            await waitForCondition(
              async () => (await page.locator("#toast").innerText()).includes(copy.created),
              "creation toast",
            );
            await dialog
              .locator(".section-picker-actions")
              .getByRole("button", { name: copy.close, exact: true })
              .click();
            await page.locator(".doc-link-dialog").waitFor({ state: "detached" });

            const staticDialog = await openDocumentLinkDialog(page, copy);
            await staticDialog
              .getByRole("button", { name: copy.chooseSection, exact: true })
              .click();
            await selectTargetInSectionPicker(staticDialog, copy, "Target page");
            await staticDialog.locator(".section-heading-option").first().waitFor();
            await staticDialog
              .locator(".section-heading-option")
              .filter({ hasText: "Deep" })
              .click();
            await staticDialog.getByLabel(copy.customCaption).check();
            const captionInput = staticDialog.getByRole("textbox", { name: copy.captionLabel });
            const staticPostsBefore = requestCount(
              state,
              (req) => req.method === "POST" && req.path === `/api/notes/${EDITOR}/section-links`,
            );
            await captionInput.fill("   ");
            await staticDialog
              .getByRole("button", { name: copy.createSectionLink, exact: true })
              .click();
            await staticDialog
              .getByRole("alert")
              .filter({ hasText: copy.captionRequired })
              .waitFor();
            assert.equal(
              requestCount(
                state,
                (req) => req.method === "POST" && req.path === `/api/notes/${EDITOR}/section-links`,
              ),
              staticPostsBefore,
            );
            const emojiCaption = "😀".repeat(251);
            await captionInput.fill(emojiCaption);
            await staticDialog
              .getByRole("button", { name: copy.createSectionLink, exact: true })
              .click();
            await staticDialog.getByText(copy.created, { exact: true }).waitFor();
            const staticPost = state.requests
              .filter(
                (req) => req.method === "POST" && req.path === `/api/notes/${EDITOR}/section-links`,
              )
              .at(-1);
            assert.deepEqual(staticPost.body, {
              expected_source_rev: 6,
              target_note_id: TARGET,
              target_anchor_id: ANCHORS.deep,
              expected_target_rev: 4,
              label_mode: "static",
              caption: emojiCaption,
            });
            assert.equal(Array.from(staticPost.body.caption).length, 251);
            assert.equal(staticPost.body.caption.length, 502);
            await staticDialog
              .locator(".section-picker-actions")
              .getByRole("button", { name: copy.close, exact: true })
              .click();
            await page.locator(".doc-link-dialog").waitFor({ state: "detached" });

            const conflictDialog = await openDocumentLinkDialog(page, copy);
            await conflictDialog
              .getByRole("button", { name: copy.chooseSection, exact: true })
              .click();
            await selectTargetInSectionPicker(conflictDialog, copy, "Target page");
            await conflictDialog.locator(".section-heading-option").first().waitFor();
            await conflictDialog
              .locator(".section-heading-option")
              .filter({ hasText: "Beta" })
              .click();
            state.postStatus = 409;
            const beforeConflict = requestCount(
              state,
              (req) => req.method === "POST" && req.path === `/api/notes/${EDITOR}/section-links`,
            );
            await conflictDialog
              .getByRole("button", { name: copy.createSectionLink, exact: true })
              .click();
            await conflictDialog.getByRole("alert").filter({ hasText: copy.conflict }).waitFor();
            assert.equal(
              await conflictDialog
                .locator(".section-heading-option")
                .filter({ hasText: "Beta" })
                .getAttribute("aria-pressed"),
              "true",
            );
            await page.waitForTimeout(250);
            assert.equal(
              requestCount(
                state,
                (req) => req.method === "POST" && req.path === `/api/notes/${EDITOR}/section-links`,
              ),
              beforeConflict + 1,
            );
            const headingsBeforeRefresh = requestCount(
              state,
              (req) => req.method === "GET" && req.path === `/api/notes/${TARGET}/headings`,
            );
            state.postStatus = null;
            await conflictDialog.getByRole("button", { name: copy.refresh, exact: true }).click();
            await waitForCondition(
              () =>
                requestCount(
                  state,
                  (req) => req.method === "GET" && req.path === `/api/notes/${TARGET}/headings`,
                ) > headingsBeforeRefresh,
              "heading refresh after conflict",
            );
            await conflictDialog.locator(".section-heading-option").first().waitFor();
            assert.equal(
              await conflictDialog
                .locator(".section-heading-option")
                .filter({ hasText: "Beta" })
                .getAttribute("aria-pressed"),
              "true",
            );
            assert.equal(await conflictDialog.locator(".section-feedback[role=alert]").count(), 0);
            await conflictDialog
              .getByRole("button", { name: copy.createSectionLink, exact: true })
              .click();
            await conflictDialog.getByText(copy.created, { exact: true }).waitFor();
            assert.equal(
              requestCount(
                state,
                (req) => req.method === "POST" && req.path === `/api/notes/${EDITOR}/section-links`,
              ),
              beforeConflict + 2,
            );
            await conflictDialog
              .locator(".section-picker-actions")
              .getByRole("button", { name: copy.close, exact: true })
              .click();
            await page.locator(".doc-link-dialog").waitFor({ state: "detached" });

            const retiredDialog = await openDocumentLinkDialog(page, copy);
            await retiredDialog
              .getByRole("button", { name: copy.chooseSection, exact: true })
              .click();
            await selectTargetInSectionPicker(retiredDialog, copy, "Target page");
            await retiredDialog.locator(".section-heading-option").first().waitFor();
            await retiredDialog
              .locator(".section-heading-option")
              .filter({ hasText: "Beta" })
              .click();
            state.postStatus = 410;
            await retiredDialog
              .getByRole("button", { name: copy.createSectionLink, exact: true })
              .click();
            await retiredDialog
              .getByRole("alert")
              .filter({ hasText: copy.retiredTarget })
              .waitFor();
            assert.equal(await retiredDialog.locator(".section-heading-list").count(), 0);
            state.postStatus = 403;
            await retiredDialog
              .locator(".section-picker-actions")
              .getByRole("button", { name: copy.back, exact: true })
              .click();
            await retiredDialog.locator(".move-panel input").waitFor();
            await selectTargetInSectionPicker(retiredDialog, copy, "Target page");
            await retiredDialog.locator(".section-heading-option").first().waitFor();
            await retiredDialog
              .locator(".section-heading-option")
              .filter({ hasText: "Beta" })
              .click();
            await retiredDialog
              .getByRole("button", { name: copy.createSectionLink, exact: true })
              .click();
            await retiredDialog.getByRole("alert").filter({ hasText: copy.revoked }).waitFor();
            assert.equal(await retiredDialog.locator(".section-picker-selected").count(), 0);
            assert.ok(!(await retiredDialog.innerText()).includes("Selected page: Target page"));
            assert.equal(await retiredDialog.locator(".section-mode-switch").count(), 1);
            state.postStatus = null;
          },
        );
      },
    );

    await scenario(
      "section picker scopes target denials and preserves availability for another target",
      async () => {
        await withPage(
          browser,
          {
            width: 1440,
            lang: "en",
            noteId: EDITOR,
            setupSection(state) {
              state.headingsDenied.add(TARGET);
            },
          },
          async ({ page, state, copy }) => {
            const dialog = await openDocumentLinkDialog(page, copy);
            await dialog.getByRole("button", { name: copy.chooseSection, exact: true }).click();
            await selectTargetInSectionPicker(dialog, copy, "Target page");
            await dialog.getByRole("alert").filter({ hasText: copy.revoked }).waitFor();
            assert.equal(await dialog.locator(".section-picker-selected").count(), 0);
            assert.ok(!(await dialog.innerText()).includes("Selected page: Target page"));
            assert.equal(await dialog.locator(".section-mode-switch").count(), 1);
            assert.equal(await dialog.locator(".section-heading-list").count(), 0);
            assert.equal(await dialog.locator(".move-panel input").count(), 1);
            assert.equal(
              await dialog.locator(".move-target").filter({ hasText: "Target page" }).count(),
              0,
            );
            assert.equal(
              await dialog.locator(".move-target").filter({ hasText: "Alternate page" }).count(),
              1,
            );
            await page.keyboard.press("Escape");
            await page.locator(".doc-link-dialog").waitFor({ state: "detached" });
            const reopened = await openDocumentLinkDialog(page, copy);
            await reopened.getByRole("button", { name: copy.chooseSection, exact: true }).click();
            await selectTargetInSectionPicker(reopened, copy, "Alternate page");
            await reopened.locator(".section-heading-option").first().waitFor();
            assert.equal(
              await reopened.locator(".section-heading-option").first().textContent(),
              "Alt section",
            );
            await reopened.locator(".section-heading-option").first().click();
            await reopened
              .getByRole("button", { name: copy.createSectionLink, exact: true })
              .click();
            await reopened.getByText(copy.created, { exact: true }).waitFor();
            const post = state.requests
              .filter(
                (req) => req.method === "POST" && req.path === `/api/notes/${EDITOR}/section-links`,
              )
              .at(-1);
            assert.deepEqual(post.body, {
              expected_source_rev: 6,
              target_note_id: ALT_TARGET,
              target_anchor_id: ANCHORS.alt,
              expected_target_rev: 1,
              label_mode: "live",
            });
          },
        );
        for (const status of [403, 404]) {
          await withPage(
            browser,
            { width: 1440, lang: "en", noteId: EDITOR },
            async ({ page, state, copy }) => {
              const dialog = await openDocumentLinkDialog(page, copy);
              await dialog.getByRole("button", { name: copy.chooseSection, exact: true }).click();
              await selectTargetInSectionPicker(dialog, copy, "Target page");
              await dialog.locator(".section-heading-option").first().waitFor();
              await dialog.locator(".section-heading-option").filter({ hasText: "Beta" }).click();
              state.postStatus = status;
              await dialog
                .getByRole("button", { name: copy.createSectionLink, exact: true })
                .click();
              await dialog.getByRole("alert").filter({ hasText: copy.revoked }).waitFor();
              assert.equal(await dialog.locator(".section-picker-selected").count(), 0);
              assert.ok(!(await dialog.innerText()).includes("Selected page: Target page"));
              assert.equal(await dialog.locator(".section-heading-list").count(), 0);
              assert.equal(await dialog.locator(".section-mode-switch").count(), 1);
              assert.equal(await dialog.locator(".move-panel input").count(), 1);
              assert.equal(
                await dialog.locator(".move-target").filter({ hasText: "Target page" }).count(),
                0,
              );
              assert.equal(
                await dialog.locator(".move-target").filter({ hasText: "Alternate page" }).count(),
                1,
              );
              assert.equal(state.requests.filter((req) => req.method === "POST").length, 1);
            },
          );
        }
        await withPage(
          browser,
          { width: 1440, lang: "en", noteId: EDITOR },
          async ({ page, base, state, copy }) => {
            const dialog = await openDocumentLinkDialog(page, copy);
            await dialog.getByRole("button", { name: copy.chooseSection, exact: true }).click();
            await selectTargetInSectionPicker(dialog, copy, "Target page");
            await dialog.locator(".section-heading-option").first().waitFor();
            await dialog.locator(".section-heading-option").filter({ hasText: "Beta" }).click();
            assert.equal(await dialog.locator(".section-picker-selected").count(), 1);
            const targetHeadingRequests = requestCount(
              state,
              (req) => req.method === "GET" && req.path === `/api/notes/${TARGET}/headings`,
            );
            base.notes.delete(TARGET);
            await page.evaluate(() => window.dispatchEvent(new Event("focus")));
            await waitForCondition(
              async () =>
                (await dialog.locator(".section-picker-selected").count()) === 0 &&
                (await dialog.locator(".section-heading-list").count()) === 0 &&
                (await dialog.getByRole("button", { name: copy.createSectionLink }).count()) ===
                  0 &&
                (await dialog
                  .locator(".move-target")
                  .filter({ hasText: "Target page" })
                  .count()) === 0,
              "focus refresh target scope loss clears picker",
            );
            assert.ok(!(await dialog.innerText()).includes("Selected page: Target page"));
            assert.equal(
              await dialog.locator(".move-target").filter({ hasText: "Alternate page" }).count(),
              1,
            );
            assert.equal(
              requestCount(
                state,
                (req) => req.method === "GET" && req.path === `/api/notes/${TARGET}/headings`,
              ),
              targetHeadingRequests,
            );
            await selectTargetInSectionPicker(dialog, copy, "Alternate page");
            await dialog.locator(".section-heading-option").first().waitFor();
            assert.equal(
              await dialog.locator(".section-heading-option").first().textContent(),
              "Alt section",
            );
          },
        );
      },
    );

    await scenario(
      "delayed pre-denial notes list cannot restore a denied picker target until post-denial list confirms",
      async () => {
        for (const status of [403, 404]) {
          await withPage(
            browser,
            { width: 1440, lang: "en", noteId: EDITOR },
            async ({ page, base, state, copy }) => {
              const dialog = await openDocumentLinkDialog(page, copy);
              await dialog.getByRole("button", { name: copy.chooseSection, exact: true }).click();
              await selectTargetInSectionPicker(dialog, copy, "Target page");
              await dialog.locator(".section-heading-option").first().waitFor();
              await dialog.locator(".section-heading-option").filter({ hasText: "Beta" }).click();
              state.holdNextNotes = true;
              await page.evaluate(() => window.dispatchEvent(new Event("focus")));
              await waitForCondition(
                () => state.heldNotes.length === 1,
                "held pre-denial notes list",
              );
              await page.waitForTimeout(80);
              base.notes.delete(TARGET);
              state.postStatus = status;
              await dialog
                .getByRole("button", { name: copy.createSectionLink, exact: true })
                .click();
              await dialog.getByRole("alert").filter({ hasText: copy.revoked }).waitFor();
              assert.equal(
                await dialog.locator(".move-target").filter({ hasText: "Target page" }).count(),
                0,
              );
              const release = state.heldNotes.shift();
              assert.ok(release);
              await release();
              await page.waitForTimeout(180);
              assert.equal(
                await dialog.locator(".move-target").filter({ hasText: "Target page" }).count(),
                0,
              );
              assert.ok(!(await dialog.innerText()).includes("Selected page: Target page"));
              assert.equal(
                await dialog.locator(".move-target").filter({ hasText: "Alternate page" }).count(),
                1,
              );
              base.notes.set(TARGET, note(TARGET, "Target page", TARGET_BODY, 4));
              await page.evaluate(() => window.dispatchEvent(new Event("focus")));
              await waitForCondition(
                async () =>
                  (await dialog
                    .locator(".move-target")
                    .filter({ hasText: "Target page" })
                    .count()) === 1,
                "post-denial fresh notes list restores confirmed target",
              );
              state.postStatus = null;
            },
          );
        }
      },
    );

    await scenario(
      "resolver 403 and 404 clear expanded backlinks and show generic denial feedback",
      async () => {
        for (const status of [403, 404]) {
          await withPage(
            browser,
            {
              width: 1440,
              lang: "en",
              noteId: TARGET,
              setupSection(state) {
                state.resolverStatus = status;
              },
            },
            async ({ page, state, copy }) => {
              const contextRoot = await openConnections(page, 1440, copy);
              await page.locator(`${contextRoot} .section-group`).first().waitFor();
              const alpha = page.locator(
                `${contextRoot} .section-group[data-section-group="${ANCHORS.alpha}"]`,
              );
              await alpha.locator(".section-group-toggle").click();
              await alpha.locator(".section-entry").first().waitFor();
              const deep = page.locator(
                `${contextRoot} .section-group[data-section-group="${ANCHORS.deep}"]`,
              );
              await deep.locator(".section-group-toggle").click();
              await deep.locator(".section-entry").first().waitFor();
              assert.ok((await page.locator(`${contextRoot}`).innerText()).includes(XSS_SOURCE));
              await alpha.locator(".section-jump-link").click();
              await waitForCondition(
                () =>
                  requestCount(
                    state,
                    (req) =>
                      req.method === "GET" &&
                      req.path === `/api/notes/${TARGET}/headings/${ANCHORS.alpha}`,
                  ) === 1,
                "resolver request",
              );
              await waitForCondition(
                async () => (await page.locator(`${contextRoot} .section-backlinks`).count()) === 0,
                "panel cleared on resolver denial",
              );
              await waitForCondition(
                async () => (await page.locator("#toast").innerText()).includes(copy.unavailable),
                "generic denial feedback",
              );
              assert.equal(await page.locator(`${contextRoot} .section-group`).count(), 0);
              assert.ok(!(await page.locator(`${contextRoot}`).innerText()).includes(XSS_SOURCE));
            },
          );
        }
      },
    );

    await scenario(
      "deep section anchor resolves via GET and includes Unicode byte offsets",
      async () => {
        await withPage(
          browser,
          { width: 1440, lang: "en", noteId: TARGET, anchor: ANCHORS.literal },
          async ({ page, state }) => {
            await waitForCondition(
              () =>
                requestCount(
                  state,
                  (req) =>
                    req.method === "GET" &&
                    req.path === `/api/notes/${TARGET}/headings/${ANCHORS.literal}`,
                ) === 1,
              "resolver request",
              8000,
            );
            await page.locator("#blocks .milkdown .editor").first().waitFor();
            await waitForCondition(
              async () =>
                await page.evaluate(() => {
                  const headings = [...document.querySelectorAll("#blocks .milkdown .editor h2")];
                  return headings.some(
                    (heading) =>
                      heading.textContent?.trim() === "Literal" &&
                      heading.getClientRects().length > 0,
                  );
                }),
              "literal heading visible outside viewport",
            );
            const scrollTop = await page
              .locator("#main .scroll")
              .evaluate((node) => node.scrollTop);
            assert.ok(scrollTop > 0, `expected deep anchor scroll, got ${scrollTop}`);
            assert.equal(await page.locator("#blocks .milkdown .editor img").count(), 0);
            assert.equal(await page.locator(".doc-link-dialog").count(), 0);
            assert.equal(await page.locator(".section-repair-dialog").count(), 0);
          },
        );
      },
    );

    await scenario(
      "section backlinks group in document order, paginate by cursor, remain literal and clear on denial or note switch",
      async () => {
        await withPage(
          browser,
          {
            width: 1440,
            lang: "en",
            noteId: TARGET,
            setupSection(state) {
              state.summaryPending = 1;
              state.pageSize = 1;
            },
          },
          async ({ page, state, copy }) => {
            const contextRoot = await openConnections(page, 1440, copy);
            await page.locator(`${contextRoot} .section-backlinks`).waitFor();
            await page.locator(`${contextRoot} .section-picker-status`).waitFor();
            assert.equal(
              await page.locator(`${contextRoot} .section-picker-status`).textContent(),
              copy.pending,
            );
            assert.equal(
              requestCount(
                state,
                (req) =>
                  req.method === "GET" && req.path === `/api/notes/${TARGET}/section-backlinks`,
              ),
              1,
            );
            await page.getByRole("button", { name: copy.retry, exact: true }).click();
            await page.locator(`${contextRoot} .section-group`).first().waitFor();
            const groupIds = await page
              .locator(`${contextRoot} .section-group`)
              .evaluateAll((nodes) => nodes.map((node) => node.dataset.sectionGroup));
            assert.deepEqual(groupIds, [
              ANCHORS.alpha,
              ANCHORS.deep,
              ANCHORS.ambiguous,
              ANCHORS.deleted,
            ]);
            const alphaGroup = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.alpha}"]`,
            );
            assert.ok(
              (await alphaGroup.locator(".section-group-meta").innerText()).includes(
                copy.sourcePages(3),
              ),
            );
            await alphaGroup.locator(".section-group-toggle").click();
            await alphaGroup.locator(".section-entry").first().waitFor();
            assert.equal(await alphaGroup.locator(".section-entry").count(), 1);
            assert.equal(await alphaGroup.locator(".section-entry img").count(), 0);
            assert.equal(await page.evaluate(() => window.__entryXss ?? null), null);
            assert.equal(
              await alphaGroup.locator(".section-entry b").first().textContent(),
              XSS_SOURCE,
            );
            const pageRequests = () =>
              state.requests.filter(
                (req) =>
                  req.method === "GET" &&
                  req.path === `/api/notes/${TARGET}/section-backlinks` &&
                  req.query.anchor === ANCHORS.alpha,
              );
            assert.equal(pageRequests().length, 1);
            assert.equal(pageRequests()[0].query.limit, "50");
            await alphaGroup.getByRole("button", { name: copy.loadMore, exact: true }).click();
            await waitForCondition(
              async () => (await alphaGroup.locator(".section-entry").count()) === 2,
              "second page",
            );
            assert.equal(pageRequests().length, 2);
            assert.equal(pageRequests()[1].query.cursor, `cursor-${ANCHORS.alpha}-1`);
            const secondEntry = alphaGroup.locator(".section-entry").nth(1);
            assert.equal(await secondEntry.locator("img").count(), 0);
            assert.equal(await page.evaluate(() => window.__captionXss ?? null), null);
            assert.ok((await secondEntry.innerText()).includes(XSS_CAPTION));
            await alphaGroup.getByRole("button", { name: copy.loadMore, exact: true }).click();
            await waitForCondition(
              async () => (await alphaGroup.locator(".section-entry").count()) === 3,
              "third page",
            );
            assert.equal(await alphaGroup.locator(".section-load-more").count(), 0);

            state.summaryStatus = 403;
            await openOutline(page, 1440, copy);
            await openConnections(page, 1440, copy);
            await page.waitForTimeout(200);
            assert.equal(await page.locator(`${contextRoot} .section-backlinks`).count(), 0);
            assert.ok(
              !(await page.locator(`${contextRoot}`).innerText()).includes(
                copy.sectionBacklinksTitle,
              ),
            );
            state.summaryStatus = 200;
            await openOutline(page, 1440, copy);
            await openConnections(page, 1440, copy);
            await page.locator(`${contextRoot} .section-group`).first().waitFor();
            state.pageStatus = 403;
            await page
              .locator(
                `${contextRoot} .section-group[data-section-group="${ANCHORS.alpha}"] .section-group-toggle`,
              )
              .click();
            await waitForCondition(
              async () => (await page.locator(`${contextRoot} .section-backlinks`).count()) === 0,
              "group 403 clears panel",
            );
            assert.ok(
              !(await page.locator(`${contextRoot}`).innerText()).includes(
                copy.sectionBacklinksTitle,
              ),
            );
            state.pageStatus = 404;
            await openOutline(page, 1440, copy);
            await openConnections(page, 1440, copy);
            await page.locator(`${contextRoot} .section-group`).first().waitFor();
            await page
              .locator(
                `${contextRoot} .section-group[data-section-group="${ANCHORS.alpha}"] .section-group-toggle`,
              )
              .click();
            await waitForCondition(
              async () => (await page.locator(`${contextRoot} .section-backlinks`).count()) === 0,
              "group 404 clears panel",
            );
            assert.ok(!(await page.locator(`${contextRoot}`).innerText()).includes(XSS_SOURCE));
            state.pageStatus = 200;
            await openOutline(page, 1440, copy);
            await openConnections(page, 1440, copy);
            await page.locator(`${contextRoot} .section-group`).first().waitFor();
            state.summaryStatus = 401;
            await openOutline(page, 1440, copy);
            await openConnections(page, 1440, copy);
            await waitForCondition(
              async () => (await page.locator("#note-title").count()) === 0,
              "401 clears context",
            );
            assert.equal(await page.locator(".section-backlinks").count(), 0);
            assert.ok(
              !(await page.locator("body").innerText()).includes(copy.sectionBacklinksTitle),
            );
          },
        );
        await withPage(
          browser,
          {
            width: 1440,
            lang: "en",
            noteId: TARGET,
            setupSection(state) {
              state.holdNextSummary = true;
            },
          },
          async ({ page, state, copy }) => {
            const contextRoot = await openConnections(page, 1440, copy);
            await waitForCondition(() => state.heldSummary.length === 1, "held summary request");
            await page.locator(`.tree .doc[data-note-id="${OTHER}"] .page-name`).click();
            await page.locator("#note-title").waitFor();
            await waitForCondition(
              async () => (await page.locator("#note-title").inputValue()) === "Other page",
              "note switch",
            );
            await waitForCondition(
              () =>
                requestCount(
                  state,
                  (req) =>
                    req.method === "GET" && req.path === `/api/notes/${OTHER}/section-backlinks`,
                ) === 1,
              "other note summary request",
            );
            const release = state.heldSummary.shift();
            assert.ok(release);
            await release();
            await page.waitForTimeout(200);
            assert.ok(!(await page.locator(`${contextRoot}`).innerText()).includes(XSS_SOURCE));
            assert.ok(
              !(await page.locator(`${contextRoot}`).innerText()).includes(copy.sourcePages(3)),
            );
            assert.equal(await page.locator(`${contextRoot} .section-group`).count(), 0);
          },
        );
      },
    );

    await scenario(
      "focus refresh readable-scope loss invalidates cached backlink summaries and pages",
      async () => {
        await withPage(
          browser,
          { width: 1440, lang: "en", noteId: TARGET },
          async ({ page, base, state, copy }) => {
            const contextRoot = await openConnections(page, 1440, copy);
            await page.locator(`${contextRoot} .section-group`).first().waitFor();
            const alpha = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.alpha}"]`,
            );
            assert.ok(
              (await alpha.locator(".section-group-meta").innerText()).includes(
                copy.sourcePages(3),
              ),
            );
            await alpha.locator(".section-group-toggle").click();
            await alpha.locator(".section-entry").first().waitFor();
            assert.ok((await alpha.innerText()).includes(XSS_SOURCE));
            const deep = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.deep}"]`,
            );
            await deep.locator(".section-group-toggle").click();
            await deep.locator(".section-entry").first().waitFor();
            const summariesBefore = requestCount(
              state,
              (req) =>
                req.method === "GET" &&
                req.path === `/api/notes/${TARGET}/section-backlinks` &&
                !req.query.anchor,
            );
            state.links = state.links.filter((item) => item.source_note_id !== SOURCE_A);
            base.notes.delete(SOURCE_A);
            await page.evaluate(() => window.dispatchEvent(new Event("focus")));
            await waitForCondition(
              () =>
                requestCount(
                  state,
                  (req) =>
                    req.method === "GET" &&
                    req.path === `/api/notes/${TARGET}/section-backlinks` &&
                    !req.query.anchor,
                ) > summariesBefore,
              "fresh summary after readable scope loss",
            );
            await waitForCondition(
              async () => (await page.locator(`${contextRoot} .section-group`).count()) === 3,
              "fresh authorized groups",
            );
            const groupIds = await page
              .locator(`${contextRoot} .section-group`)
              .evaluateAll((nodes) => nodes.map((node) => node.dataset.sectionGroup));
            assert.deepEqual(groupIds, [ANCHORS.alpha, ANCHORS.ambiguous, ANCHORS.deleted]);
            const alphaAfter = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.alpha}"]`,
            );
            const meta = await alphaAfter.locator(".section-group-meta").innerText();
            assert.ok(meta.includes(copy.sourcePages(2)));
            assert.ok(!meta.includes(copy.sourcePages(3)));
            assert.equal(
              await page
                .locator(`${contextRoot} .section-group[data-section-group="${ANCHORS.deep}"]`)
                .count(),
              0,
            );
            assert.ok(!(await page.locator(`${contextRoot}`).innerText()).includes(XSS_SOURCE));
            assert.equal(await page.locator(`${contextRoot} .section-entry`).count(), 0);
            assert.equal(await page.locator(`${contextRoot} .section-repair-dialog`).count(), 0);
          },
        );
      },
    );

    await scenario(
      "cursor 409 rebuilds strictly from a fresh authorized summary without stale counts or removed sources",
      async () => {
        await withPage(
          browser,
          {
            width: 1440,
            lang: "en",
            noteId: TARGET,
            setupSection(state) {
              state.pageSize = 1;
            },
          },
          async ({ page, state, copy }) => {
            const contextRoot = await openConnections(page, 1440, copy);
            await page.locator(`${contextRoot} .section-group`).first().waitFor();
            const alpha = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.alpha}"]`,
            );
            assert.ok(
              (await alpha.locator(".section-group-meta").innerText()).includes(
                copy.sourcePages(3),
              ),
            );
            const deep = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.deep}"]`,
            );
            await deep.locator(".section-group-toggle").click();
            await deep.locator(".section-entry").first().waitFor();
            await alpha.locator(".section-group-toggle").click();
            await alpha.locator(".section-entry").first().waitFor();
            const summariesBefore = requestCount(
              state,
              (req) =>
                req.method === "GET" &&
                req.path === `/api/notes/${TARGET}/section-backlinks` &&
                !req.query.anchor,
            );
            const alphaPages = () =>
              state.requests.filter(
                (req) =>
                  req.method === "GET" &&
                  req.path === `/api/notes/${TARGET}/section-backlinks` &&
                  req.query.anchor === ANCHORS.alpha,
              );
            assert.equal(alphaPages().length, 1);
            state.links = state.links.filter((item) => item.source_note_id !== SOURCE_A);
            state.cursorConflictOnce = true;
            await alpha.getByRole("button", { name: copy.loadMore, exact: true }).click();
            await waitForCondition(
              () =>
                requestCount(
                  state,
                  (req) =>
                    req.method === "GET" &&
                    req.path === `/api/notes/${TARGET}/section-backlinks` &&
                    !req.query.anchor,
                ) > summariesBefore,
              "fresh summary after cursor conflict",
            );
            await waitForCondition(
              async () =>
                (await page.locator(`${contextRoot} .section-group`).count()) === 3 &&
                (await page.locator(`${contextRoot} .section-group`).first().isVisible()),
              "fresh groups after cursor conflict",
            );
            const groupIds = await page
              .locator(`${contextRoot} .section-group`)
              .evaluateAll((nodes) => nodes.map((node) => node.dataset.sectionGroup));
            assert.deepEqual(groupIds, [ANCHORS.alpha, ANCHORS.ambiguous, ANCHORS.deleted]);
            const alphaAfter = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.alpha}"]`,
            );
            const meta = await alphaAfter.locator(".section-group-meta").innerText();
            assert.ok(meta.includes(copy.sourcePages(2)));
            assert.ok(!meta.includes(copy.sourcePages(3)));
            assert.equal(
              await page
                .locator(`${contextRoot} .section-group[data-section-group="${ANCHORS.deep}"]`)
                .count(),
              0,
            );
            assert.ok(!(await page.locator(`${contextRoot}`).innerText()).includes(XSS_SOURCE));
            assert.equal(await page.locator(`${contextRoot} .section-entry`).count(), 0);
            assert.equal(
              await alphaAfter.locator(".section-group-toggle").getAttribute("aria-expanded"),
              "false",
            );
            assert.equal(alphaPages().length, 2);
          },
        );
      },
    );

    await scenario(
      "source permission 403 and 404 clear cached rows and revalidate summary while write false keeps readable row",
      async () => {
        for (const status of [403, 404]) {
          await withPage(
            browser,
            {
              width: 1440,
              lang: "en",
              noteId: TARGET,
              setupSection(state) {
                state.permissionsOverride[SOURCE_A] = { status, dropSource: true, delayMs: 200 };
              },
            },
            async ({ page, state, copy }) => {
              const contextRoot = await openConnections(page, 1440, copy);
              await page.locator(`${contextRoot} .section-group`).first().waitFor();
              const summariesBefore = requestCount(
                state,
                (req) =>
                  req.method === "GET" &&
                  req.path === `/api/notes/${TARGET}/section-backlinks` &&
                  !req.query.anchor,
              );
              const alpha = page.locator(
                `${contextRoot} .section-group[data-section-group="${ANCHORS.alpha}"]`,
              );
              await alpha.locator(".section-group-toggle").click();
              await alpha.locator(".section-entry").first().waitFor();
              const deleted = page.locator(
                `${contextRoot} .section-group[data-section-group="${ANCHORS.deleted}"]`,
              );
              await deleted.locator(".section-group-toggle").click();
              await deleted.locator(".section-entry").first().waitFor();
              await waitForCondition(
                () =>
                  requestCount(
                    state,
                    (req) =>
                      req.method === "GET" &&
                      req.path === `/api/notes/${TARGET}/section-backlinks` &&
                      !req.query.anchor,
                  ) > summariesBefore,
                "fresh summary after source permission denial",
              );
              await waitForCondition(
                async () =>
                  (await page.locator(`${contextRoot} .section-group`).count()) === 3 &&
                  !(await page.locator(`${contextRoot}`).innerText()).includes(XSS_SOURCE),
                "stale rows and counts cleared after permission denial",
              );
              assert.ok(state.permissionRequests.includes(SOURCE_A));
              const groupIds = await page
                .locator(`${contextRoot} .section-group`)
                .evaluateAll((nodes) => nodes.map((node) => node.dataset.sectionGroup));
              assert.deepEqual(groupIds, [ANCHORS.alpha, ANCHORS.ambiguous, ANCHORS.deleted]);
              assert.ok(
                (
                  await page
                    .locator(
                      `${contextRoot} .section-group[data-section-group="${ANCHORS.alpha}"] .section-group-meta`,
                    )
                    .innerText()
                ).includes(copy.sourcePages(2)),
              );
              assert.ok(
                (
                  await page
                    .locator(
                      `${contextRoot} .section-group[data-section-group="${ANCHORS.deleted}"] .section-group-meta`,
                    )
                    .innerText()
                ).includes(copy.sourcePages(1)),
              );
              assert.equal(await page.locator(`${contextRoot} .section-entry`).count(), 0);
            },
          );
        }
        await withPage(
          browser,
          {
            width: 1440,
            lang: "en",
            noteId: TARGET,
            setupSection(state) {
              state.permissionsOverride[SOURCE_A] = { read: true, write: false };
              state.permissionsOverride[SOURCE_C] = { read: true, write: false };
            },
          },
          async ({ page, state, copy }) => {
            const contextRoot = await openConnections(page, 1440, copy);
            await page.locator(`${contextRoot} .section-group`).first().waitFor();
            const deleted = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.deleted}"]`,
            );
            await deleted.locator(".section-group-toggle").click();
            await deleted.locator(".section-entry").first().waitFor();
            await waitForCondition(
              () =>
                state.permissionRequests.includes(SOURCE_A) &&
                state.permissionRequests.includes(SOURCE_C),
              "write false source permission check",
            );
            await page.waitForTimeout(150);
            assert.equal(await deleted.locator(".section-entry").count(), 2);
            assert.ok((await deleted.innerText()).includes(XSS_SOURCE));
            assert.equal(await deleted.locator(".section-repair-button").count(), 0);
            assert.equal(await page.locator(`${contextRoot} .section-group`).count(), 4);
          },
        );
      },
    );

    await scenario(
      "repair refresh summary denial clears sensitive panel and modal instead of claiming deletion",
      async () => {
        await withPage(
          browser,
          { width: 1440, lang: "en", noteId: TARGET },
          async ({ page, state, copy }) => {
            const contextRoot = await openConnections(page, 1440, copy);
            await page.locator(`${contextRoot} .section-group`).first().waitFor();
            const group = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.deleted}"]`,
            );
            await group.locator(".section-group-toggle").click();
            await group.locator(".section-entry").first().waitFor();
            await group.locator(".section-repair-button").first().click();
            const dialog = page.locator(".section-repair-dialog");
            await dialog.waitFor();
            await dialog.locator(".section-repair-anchor").first().waitFor();
            await dialog.locator(".section-repair-anchor").filter({ hasText: "Beta" }).click();
            state.patchStatus = 409;
            await dialog.getByRole("button", { name: copy.retarget, exact: true }).click();
            await dialog.getByRole("alert").filter({ hasText: copy.conflict }).waitFor();
            state.patchStatus = null;
            state.pageStatus = 404;
            state.summaryStatus = 404;
            await dialog.getByRole("button", { name: copy.refresh, exact: true }).click();
            await dialog.waitFor({ state: "detached" });
            await waitForCondition(
              async () => (await page.locator(`${contextRoot} .section-backlinks`).count()) === 0,
              "denied summary clears panel",
            );
            await waitForCondition(
              async () => (await page.locator("#toast").innerText()).includes(copy.unavailable),
              "generic repair denial feedback",
            );
            const contextText = await page.locator(`${contextRoot}`).innerText();
            assert.ok(!contextText.includes(XSS_SOURCE));
            assert.ok(!contextText.includes(copy.deletedState));
            assert.ok(!contextText.includes(copy.repairStaleGone));
            assert.equal(await page.locator(`${contextRoot} .section-group`).count(), 0);
          },
        );
      },
    );

    await scenario(
      "repair refresh resumes binding lookup after pending 202 for PATCH and DELETE",
      async () => {
        await withPage(
          browser,
          { width: 1440, lang: "en", noteId: TARGET },
          async ({ page, state, copy }) => {
            const contextRoot = await openConnections(page, 1440, copy);
            await page.locator(`${contextRoot} .section-group`).first().waitFor();
            const group = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.deleted}"]`,
            );
            await group.locator(".section-group-toggle").click();
            await group.locator(".section-entry").first().waitFor();
            await group.locator(".section-repair-button").first().click();
            const dialog = page.locator(".section-repair-dialog");
            await dialog.waitFor();
            await dialog.locator(".section-repair-anchor").first().waitFor();
            const beta = dialog.locator(".section-repair-anchor").filter({ hasText: "Beta" });
            await beta.click();
            state.patchStatus = 409;
            const patchRequests = () =>
              state.requests.filter(
                (req) =>
                  req.method === "PATCH" &&
                  req.path === `/api/notes/${SOURCE_A}/section-links/${LINKS.deletedA}`,
              );
            await dialog.getByRole("button", { name: copy.retarget, exact: true }).click();
            await dialog.getByRole("alert").filter({ hasText: copy.conflict }).waitFor();
            state.patchStatus = null;
            state.links.find((item) => item.id === LINKS.deletedA).version = 2;
            state.pagePending = 1;
            await dialog.getByRole("button", { name: copy.refresh, exact: true }).click();
            await dialog
              .locator(".section-picker-status")
              .filter({ hasText: copy.pendingHeading })
              .waitFor();
            await dialog.getByRole("button", { name: copy.retry, exact: true }).click();
            await waitForCondition(
              async () =>
                (await dialog.locator(".section-repair-headings").count()) === 1 &&
                (await dialog.getByRole("alert").count()) === 0,
              "patch pending refresh resumes binding lookup",
            );
            const refreshedBeta = dialog
              .locator(".section-repair-anchor")
              .filter({ hasText: "Beta" });
            assert.equal(await refreshedBeta.getAttribute("aria-pressed"), "true");
            await dialog.getByRole("button", { name: copy.retarget, exact: true }).click();
            await dialog.waitFor({ state: "hidden" });
            assert.equal(patchRequests().length, 2);
            assert.deepEqual(
              patchRequests().map((request) => request.body.expected_link_version),
              [1, 2],
            );
          },
        );
        await withPage(
          browser,
          { width: 1440, lang: "en", noteId: TARGET },
          async ({ page, state, copy }) => {
            const contextRoot = await openConnections(page, 1440, copy);
            await page.locator(`${contextRoot} .section-group`).first().waitFor();
            const group = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.deleted}"]`,
            );
            await group.locator(".section-group-toggle").click();
            await group.locator(".section-entry").first().waitFor();
            await group.locator(".section-repair-button").first().click();
            const dialog = page.locator(".section-repair-dialog");
            await dialog.waitFor();
            await dialog.locator(".section-repair-anchor").first().waitFor();
            const deleteRequests = () =>
              state.requests.filter(
                (req) =>
                  req.method === "DELETE" &&
                  req.path === `/api/notes/${SOURCE_A}/section-links/${LINKS.deletedA}`,
              );
            state.deleteStatus = 409;
            await dialog.getByRole("button", { name: copy.remove, exact: true }).click();
            await dialog.getByRole("button", { name: copy.confirmRemove, exact: true }).click();
            await dialog.getByRole("alert").filter({ hasText: copy.conflict }).waitFor();
            state.deleteStatus = null;
            state.links.find((item) => item.id === LINKS.deletedA).version = 2;
            state.headingsPending = 1;
            await dialog.getByRole("button", { name: copy.refresh, exact: true }).click();
            await dialog
              .locator(".section-picker-status")
              .filter({ hasText: copy.pendingHeading })
              .waitFor();
            await dialog.getByRole("button", { name: copy.retry, exact: true }).click();
            await waitForCondition(
              async () =>
                (await dialog.locator(".section-repair-headings").count()) === 1 &&
                (await dialog.getByRole("alert").count()) === 0,
              "delete pending refresh resumes binding lookup",
            );
            await dialog.getByRole("button", { name: copy.remove, exact: true }).click();
            await dialog.getByRole("button", { name: copy.confirmRemove, exact: true }).click();
            await dialog.waitFor({ state: "hidden" });
            assert.equal(deleteRequests().length, 2);
            assert.deepEqual(
              deleteRequests().map((request) => request.body.expected_link_version),
              [1, 2],
            );
          },
        );
      },
    );

    await scenario(
      "repair refresh keeps conflict intent across 503 errors and ignores duplicate pending retries",
      async () => {
        await withPage(
          browser,
          { width: 1440, lang: "en", noteId: TARGET },
          async ({ page, state, copy }) => {
            const contextRoot = await openConnections(page, 1440, copy);
            await page.locator(`${contextRoot} .section-group`).first().waitFor();
            const group = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.deleted}"]`,
            );
            await group.locator(".section-group-toggle").click();
            await group.locator(".section-entry").first().waitFor();
            await group.locator(".section-repair-button").first().click();
            const dialog = page.locator(".section-repair-dialog");
            await dialog.waitFor();
            await dialog.locator(".section-repair-anchor").first().waitFor();
            await dialog.locator(".section-repair-anchor").filter({ hasText: "Beta" }).click();
            state.patchStatus = 409;
            const patchRequests = () =>
              state.requests.filter(
                (req) =>
                  req.method === "PATCH" &&
                  req.path === `/api/notes/${SOURCE_A}/section-links/${LINKS.deletedA}`,
              );
            await dialog.getByRole("button", { name: copy.retarget, exact: true }).click();
            await dialog.getByRole("alert").filter({ hasText: copy.conflict }).waitFor();
            state.patchStatus = null;
            state.links.find((item) => item.id === LINKS.deletedA).version = 2;
            state.pagePending = 1;
            state.pageFailOnce = 503;
            await dialog.getByRole("button", { name: copy.refresh, exact: true }).click();
            await dialog
              .locator(".section-picker-status")
              .filter({ hasText: copy.pendingHeading })
              .waitFor();
            await dialog.getByRole("button", { name: copy.retry, exact: true }).click();
            await waitForCondition(
              async () =>
                (await dialog.getByRole("button", { name: copy.retry, exact: true }).isEnabled()) &&
                !(await dialog.getByRole("button", { name: copy.retry, exact: true }).isDisabled()),
              "first retry 503 returns to enabled retry",
            );
            await dialog.getByRole("button", { name: copy.retry, exact: true }).click();
            await waitForCondition(
              async () =>
                (await dialog.locator(".section-repair-headings").count()) === 1 &&
                (await dialog.getByRole("alert").count()) === 0,
              "second retry resumes binding lookup after 503",
            );
            await dialog.getByRole("button", { name: copy.retarget, exact: true }).click();
            await dialog.waitFor({ state: "hidden" });
            assert.deepEqual(
              patchRequests().map((request) => request.body.expected_link_version),
              [1, 2],
            );
          },
        );
        await withPage(
          browser,
          { width: 1440, lang: "en", noteId: TARGET },
          async ({ page, state, copy }) => {
            const contextRoot = await openConnections(page, 1440, copy);
            await page.locator(`${contextRoot} .section-group`).first().waitFor();
            const group = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.deleted}"]`,
            );
            await group.locator(".section-group-toggle").click();
            await group.locator(".section-entry").first().waitFor();
            await group.locator(".section-repair-button").first().click();
            const dialog = page.locator(".section-repair-dialog");
            await dialog.waitFor();
            await dialog.locator(".section-repair-anchor").first().waitFor();
            const deleteRequests = () =>
              state.requests.filter(
                (req) =>
                  req.method === "DELETE" &&
                  req.path === `/api/notes/${SOURCE_A}/section-links/${LINKS.deletedA}`,
              );
            state.deleteStatus = 409;
            await dialog.getByRole("button", { name: copy.remove, exact: true }).click();
            await dialog.getByRole("button", { name: copy.confirmRemove, exact: true }).click();
            await dialog.getByRole("alert").filter({ hasText: copy.conflict }).waitFor();
            state.deleteStatus = null;
            state.links.find((item) => item.id === LINKS.deletedA).version = 2;
            state.headingsPending = 1;
            state.headingsFailOnce = 503;
            await dialog.getByRole("button", { name: copy.refresh, exact: true }).click();
            await dialog
              .locator(".section-picker-status")
              .filter({ hasText: copy.pendingHeading })
              .waitFor();
            await dialog.getByRole("button", { name: copy.retry, exact: true }).click();
            await waitForCondition(
              async () =>
                await dialog.getByRole("button", { name: copy.retry, exact: true }).isEnabled(),
              "delete first retry 503 returns to enabled retry",
            );
            await dialog.getByRole("button", { name: copy.retry, exact: true }).click();
            await waitForCondition(
              async () =>
                (await dialog.locator(".section-repair-headings").count()) === 1 &&
                (await dialog.getByRole("alert").count()) === 0,
              "delete second retry resumes binding lookup after 503",
            );
            await dialog.getByRole("button", { name: copy.remove, exact: true }).click();
            await dialog.getByRole("button", { name: copy.confirmRemove, exact: true }).click();
            await dialog.waitFor({ state: "hidden" });
            assert.deepEqual(
              deleteRequests().map((request) => request.body.expected_link_version),
              [1, 2],
            );
          },
        );
        await withPage(
          browser,
          { width: 1440, lang: "en", noteId: TARGET },
          async ({ page, state, copy }) => {
            const contextRoot = await openConnections(page, 1440, copy);
            await page.locator(`${contextRoot} .section-group`).first().waitFor();
            const group = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.deleted}"]`,
            );
            await group.locator(".section-group-toggle").click();
            await group.locator(".section-entry").first().waitFor();
            await group.locator(".section-repair-button").first().click();
            const dialog = page.locator(".section-repair-dialog");
            await dialog.waitFor();
            await dialog.locator(".section-repair-anchor").first().waitFor();
            await dialog.locator(".section-repair-anchor").filter({ hasText: "Beta" }).click();
            state.patchStatus = 409;
            await dialog.getByRole("button", { name: copy.retarget, exact: true }).click();
            await dialog.getByRole("alert").filter({ hasText: copy.conflict }).waitFor();
            state.patchStatus = null;
            state.links.find((item) => item.id === LINKS.deletedA).version = 2;
            state.pagePending = 1;
            await dialog.getByRole("button", { name: copy.refresh, exact: true }).click();
            await dialog
              .locator(".section-picker-status")
              .filter({ hasText: copy.pendingHeading })
              .waitFor();
            state.holdNextPage = true;
            const retry = dialog.getByRole("button", { name: copy.retry, exact: true });
            await retry.click();
            await waitForCondition(() => state.heldPages.length === 1, "held retry page");
            const retryPageRequests = () =>
              state.requests.filter(
                (req) =>
                  req.method === "GET" &&
                  req.path === `/api/notes/${TARGET}/section-backlinks` &&
                  req.query.anchor === ANCHORS.deleted,
              ).length;
            const heldPageCount = retryPageRequests();
            await retry.click();
            await page.waitForTimeout(100);
            assert.equal(retryPageRequests(), heldPageCount);
            assert.equal(state.heldPages.length, 1);
            const release = state.heldPages.shift();
            assert.ok(release);
            await release();
            await waitForCondition(
              async () =>
                (await dialog.locator(".section-repair-headings").count()) === 1 &&
                (await dialog.getByRole("alert").count()) === 0 &&
                !(await dialog
                  .getByRole("button", { name: copy.retarget, exact: true })
                  .isDisabled()),
              "duplicate retry does not hang saving state",
            );
            assert.ok(!(await dialog.innerText()).includes(copy.repairWorking));
            const beta = dialog.locator(".section-repair-anchor").filter({ hasText: "Beta" });
            assert.equal(await beta.getAttribute("aria-pressed"), "true");
          },
        );
      },
    );

    await scenario(
      "repair sheet retargets deleted anchor with 409 preservation, refresh and sibling isolation",
      async () => {
        await withPage(
          browser,
          { width: 1440, lang: "en", noteId: TARGET },
          async ({ page, state, copy }) => {
            const contextRoot = await openConnections(page, 1440, copy);
            await page.locator(`${contextRoot} .section-group`).first().waitFor();
            const group = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.deleted}"]`,
            );
            await group.locator(".section-group-toggle").click();
            await group.locator(".section-entry").first().waitFor();
            assert.equal(await group.locator(".section-entry").count(), 2);
            await group.locator(".section-repair-button").first().click();
            const dialog = page.locator(".section-repair-dialog");
            await dialog.waitFor();
            await dialog.locator(".section-repair-anchor").first().waitFor();
            assert.ok(
              (await dialog.locator(".section-repair-old").innerText()).includes(copy.deletedState),
            );
            assert.ok(
              (await dialog.locator(".section-repair-old").innerText()).includes(XSS_SOURCE),
            );
            assert.equal(await dialog.locator(".section-repair-old img").count(), 0);
            const beta = dialog.locator(".section-repair-anchor").filter({ hasText: "Beta" });
            await beta.click();
            assert.equal(await beta.getAttribute("aria-pressed"), "true");
            state.patchStatus = 409;
            const patchRequests = () =>
              state.requests.filter(
                (req) =>
                  req.method === "PATCH" &&
                  req.path === `/api/notes/${SOURCE_A}/section-links/${LINKS.deletedA}`,
              );
            await dialog.getByRole("button", { name: copy.retarget, exact: true }).click();
            await dialog.getByRole("alert").filter({ hasText: copy.conflict }).waitFor();
            assert.equal(patchRequests().length, 1);
            assert.equal(await beta.getAttribute("aria-pressed"), "true");
            assert.equal(await dialog.locator(".section-repair-headings").count(), 1);
            await page.waitForTimeout(250);
            assert.equal(patchRequests().length, 1);
            state.patchStatus = null;
            state.links.find((item) => item.id === LINKS.deletedA).version = 2;
            await dialog.getByRole("button", { name: copy.refresh, exact: true }).click();
            await waitForCondition(
              async () =>
                (await dialog.locator(".section-repair-headings").count()) === 1 &&
                (await dialog.getByRole("alert").count()) === 0,
              "repair refresh clears conflict",
            );
            const betaAfterRefresh = dialog
              .locator(".section-repair-anchor")
              .filter({ hasText: "Beta" });
            assert.equal(await betaAfterRefresh.getAttribute("aria-pressed"), "true");
            await dialog.getByRole("button", { name: copy.retarget, exact: true }).click();
            await dialog.waitFor({ state: "hidden" });
            assert.equal(patchRequests().length, 2);
            assert.deepEqual(patchRequests()[1].body, {
              expected_source_rev: 2,
              target_note_id: TARGET,
              target_anchor_id: ANCHORS.beta,
              expected_target_rev: 4,
              label_mode: "live",
              expected_old_target_rev: 4,
              expected_link_version: 2,
            });
            assert.equal(patchRequests()[1].headers["x-csrf"], "fixture");
            assert.equal(patchRequests()[1].headers["content-type"], "application/json");
            const sibling = state.links.find((item) => item.id === LINKS.deletedC);
            assert.equal(sibling?.target_anchor_id, ANCHORS.deleted);
            assert.equal(sibling?.version, 4);
            const retargeted = state.links.find((item) => item.id === LINKS.deletedA);
            assert.equal(retargeted?.target_anchor_id, ANCHORS.beta);
            assert.equal(retargeted?.version, 3);
            await waitForCondition(
              async () =>
                (await page
                  .locator(`${contextRoot} .section-group[data-section-group="${ANCHORS.beta}"]`)
                  .count()) === 1,
              "retargeted live group appears",
            );
            const retiredGroup = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.deleted}"]`,
            );
            assert.ok(
              (await retiredGroup.locator(".section-group-meta").innerText()).includes(
                copy.sourcePages(1),
              ),
            );
            await retiredGroup.locator(".section-group-toggle").click();
            await retiredGroup.locator(".section-entry").first().waitFor();
            assert.equal(await retiredGroup.locator(".section-entry").count(), 1);
            assert.ok((await retiredGroup.innerText()).includes("Third source"));
            assert.ok((await page.locator("#toast").innerText()).includes(copy.repairRetargeted));
          },
        );
      },
    );

    await scenario(
      "repair sheet removes ambiguous binding alone and 404 revokes clears sensitive state",
      async () => {
        await withPage(
          browser,
          { width: 1440, lang: "en", noteId: TARGET },
          async ({ page, state, copy }) => {
            const contextRoot = await openConnections(page, 1440, copy);
            await page.locator(`${contextRoot} .section-group`).first().waitFor();
            const group = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.ambiguous}"]`,
            );
            await group.locator(".section-group-toggle").click();
            await group.locator(".section-entry").first().waitFor();
            await group.locator(".section-repair-button").first().click();
            const dialog = page.locator(".section-repair-dialog");
            await dialog.waitFor();
            await dialog.locator(".section-repair-anchor").first().waitFor();
            assert.ok(
              (await dialog.locator(".section-repair-old").innerText()).includes(
                copy.ambiguousState,
              ),
            );
            await dialog.getByRole("button", { name: copy.remove, exact: true }).click();
            const deleteRequests = () =>
              state.requests.filter(
                (req) =>
                  req.method === "DELETE" &&
                  req.path === `/api/notes/${SOURCE_A}/section-links/${LINKS.ambiguousA}`,
              );
            assert.equal(deleteRequests().length, 0);
            await dialog.getByRole("button", { name: copy.confirmRemove, exact: true }).click();
            await dialog.waitFor({ state: "hidden" });
            assert.equal(deleteRequests().length, 1);
            assert.deepEqual(deleteRequests()[0].body, {
              expected_source_rev: 2,
              expected_old_target_rev: 4,
              expected_link_version: 2,
            });
            assert.equal(deleteRequests()[0].headers["x-csrf"], "fixture");
            assert.equal(deleteRequests()[0].headers["content-type"], "application/json");
            const sibling = state.links.find((item) => item.id === LINKS.ambiguousB);
            assert.equal(sibling?.target_anchor_id, ANCHORS.ambiguous);
            assert.equal(sibling?.version, 1);
            assert.equal(
              state.links.some((item) => item.id === LINKS.ambiguousA),
              false,
            );
            await waitForCondition(
              async () =>
                (
                  await page
                    .locator(
                      `${contextRoot} .section-group[data-section-group="${ANCHORS.ambiguous}"] .section-group-meta`,
                    )
                    .innerText()
                ).includes(copy.sourcePages(1)),
              "ambiguous group updates to sibling only",
            );
            const remainingGroup = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.ambiguous}"]`,
            );
            await remainingGroup.locator(".section-group-toggle").click();
            await remainingGroup.locator(".section-entry").first().waitFor();
            assert.equal(await remainingGroup.locator(".section-entry").count(), 1);
            assert.equal(
              await remainingGroup.locator(".section-entry b").first().textContent(),
              "Second source",
            );
            assert.ok((await page.locator("#toast").innerText()).includes(copy.repairRemoved));

            const deletedGroup = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.deleted}"]`,
            );
            await deletedGroup.locator(".section-group-toggle").click();
            await deletedGroup.locator(".section-entry").first().waitFor();
            await deletedGroup.locator(".section-repair-button").first().click();
            await dialog.waitFor();
            await dialog.locator(".section-repair-anchor").first().waitFor();
            assert.ok((await dialog.innerText()).includes(XSS_SOURCE));
            await dialog.locator(".section-repair-anchor").filter({ hasText: "Beta" }).click();
            state.patchStatus = 404;
            await dialog.getByRole("button", { name: copy.retarget, exact: true }).click();
            await dialog.waitFor({ state: "detached" });
            await waitForCondition(
              async () => (await page.locator(`${contextRoot} .section-backlinks`).count()) === 0,
              "revoked target clears panel",
            );
            assert.ok(!(await page.locator(`${contextRoot}`).innerText()).includes(XSS_SOURCE));
            assert.ok(
              !(await page.locator(`${contextRoot}`).innerText()).includes(copy.deletedState),
            );
            state.patchStatus = null;
          },
        );
      },
    );

    await scenario(
      "repair refresh re-reads moved or disappeared binding and retires stale mutation controls",
      async () => {
        await withPage(
          browser,
          { width: 1440, lang: "en", noteId: TARGET },
          async ({ page, state, copy }) => {
            const contextRoot = await openConnections(page, 1440, copy);
            await page.locator(`${contextRoot} .section-group`).first().waitFor();
            const group = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.deleted}"]`,
            );
            await group.locator(".section-group-toggle").click();
            await group.locator(".section-entry").first().waitFor();
            await group.locator(".section-repair-button").first().click();
            const dialog = page.locator(".section-repair-dialog");
            await dialog.waitFor();
            await dialog.locator(".section-repair-anchor").first().waitFor();
            await dialog.locator(".section-repair-anchor").filter({ hasText: "Beta" }).click();
            state.patchStatus = 409;
            const patchRequests = () =>
              state.requests.filter(
                (req) =>
                  req.method === "PATCH" &&
                  req.path === `/api/notes/${SOURCE_A}/section-links/${LINKS.deletedA}`,
              );
            await dialog.getByRole("button", { name: copy.retarget, exact: true }).click();
            await dialog.getByRole("alert").filter({ hasText: copy.conflict }).waitFor();
            assert.equal(patchRequests().length, 1);
            const movedLink = state.links.find((item) => item.id === LINKS.deletedA);
            movedLink.target_anchor_id = ANCHORS.beta;
            movedLink.version = 2;
            state.patchStatus = null;
            await dialog.getByRole("button", { name: copy.refresh, exact: true }).click();
            await dialog.getByRole("alert").filter({ hasText: copy.repairStaleMoved }).waitFor();
            assert.equal(
              await dialog.getByRole("button", { name: copy.retarget, exact: true }).count(),
              0,
            );
            assert.equal(
              await dialog.getByRole("button", { name: copy.remove, exact: true }).count(),
              0,
            );
            assert.equal(patchRequests().length, 1);
            assert.equal(movedLink.target_anchor_id, ANCHORS.beta);
            assert.equal(movedLink.version, 2);
            await dialog
              .locator(".section-repair-actions")
              .getByRole("button", { name: copy.close, exact: true })
              .click();
            await dialog.waitFor({ state: "hidden" });
            assert.equal(await page.locator(`${contextRoot} .section-backlinks`).count(), 1);
            const betaGroup = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.beta}"]`,
            );
            await waitForCondition(
              async () =>
                (await betaGroup.locator(".section-group-meta").innerText()).includes(
                  copy.sourcePages(1),
                ),
              "moved binding live group refreshed",
            );
            const retiredGroup = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.deleted}"]`,
            );
            await waitForCondition(
              async () =>
                (await retiredGroup.locator(".section-group-meta").innerText()).includes(
                  copy.sourcePages(1),
                ),
              "moved binding old group count refreshed",
            );
            await retiredGroup.locator(".section-group-toggle").click();
            await retiredGroup.locator(".section-entry").first().waitFor();
            assert.equal(await retiredGroup.locator(".section-entry").count(), 1);
            assert.equal(
              await retiredGroup.locator(".section-entry b").first().textContent(),
              "Third source",
            );
            assert.ok(!(await retiredGroup.innerText()).includes(XSS_SOURCE));
            await betaGroup.locator(".section-group-toggle").click();
            await betaGroup.locator(".section-entry").first().waitFor();
            assert.ok((await betaGroup.innerText()).includes(XSS_SOURCE));
            await retiredGroup.locator(".section-repair-button").first().click();
            const refreshedDialog = page.locator(".section-repair-dialog");
            await refreshedDialog.waitFor();
            await refreshedDialog.locator(".section-repair-anchor").first().waitFor();
            const oldText = await refreshedDialog.locator(".section-repair-old").innerText();
            assert.ok(oldText.includes("Link version 4"));
            assert.ok(!oldText.includes("Link version 1"));
            await page.keyboard.press("Escape");
            await refreshedDialog.waitFor({ state: "detached" });
          },
        );
        await withPage(
          browser,
          { width: 1440, lang: "en", noteId: TARGET },
          async ({ page, state, copy }) => {
            const contextRoot = await openConnections(page, 1440, copy);
            await page.locator(`${contextRoot} .section-group`).first().waitFor();
            const group = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.deleted}"]`,
            );
            await group.locator(".section-group-toggle").click();
            await group.locator(".section-entry").first().waitFor();
            await group.locator(".section-repair-button").first().click();
            const dialog = page.locator(".section-repair-dialog");
            await dialog.waitFor();
            await dialog.locator(".section-repair-anchor").first().waitFor();
            await dialog.locator(".section-repair-anchor").filter({ hasText: "Beta" }).click();
            state.patchStatus = 409;
            const patchRequests = () =>
              state.requests.filter(
                (req) =>
                  req.method === "PATCH" &&
                  req.path === `/api/notes/${SOURCE_A}/section-links/${LINKS.deletedA}`,
              );
            await dialog.getByRole("button", { name: copy.retarget, exact: true }).click();
            await dialog.getByRole("alert").filter({ hasText: copy.conflict }).waitFor();
            state.links = state.links.filter((item) => item.id !== LINKS.deletedA);
            state.patchStatus = null;
            await dialog.getByRole("button", { name: copy.refresh, exact: true }).click();
            await dialog.getByRole("alert").filter({ hasText: copy.repairStaleGone }).waitFor();
            assert.equal(
              await dialog.getByRole("button", { name: copy.retarget, exact: true }).count(),
              0,
            );
            assert.equal(
              await dialog.getByRole("button", { name: copy.remove, exact: true }).count(),
              0,
            );
            assert.equal(patchRequests().length, 1);
            await dialog
              .locator(".section-repair-actions")
              .getByRole("button", { name: copy.close, exact: true })
              .click();
            await dialog.waitFor({ state: "hidden" });
            const retiredGroup = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.deleted}"]`,
            );
            await waitForCondition(
              async () =>
                (await retiredGroup.locator(".section-group-meta").innerText()).includes(
                  copy.sourcePages(1),
                ),
              "gone binding old group count refreshed",
            );
            await retiredGroup.locator(".section-group-toggle").click();
            await retiredGroup.locator(".section-entry").first().waitFor();
            assert.equal(await retiredGroup.locator(".section-entry").count(), 1);
            assert.equal(
              await retiredGroup.locator(".section-entry b").first().textContent(),
              "Third source",
            );
            assert.ok(!(await retiredGroup.innerText()).includes(XSS_SOURCE));
          },
        );
        await withPage(
          browser,
          { width: 1440, lang: "en", noteId: TARGET },
          async ({ page, state, copy }) => {
            const contextRoot = await openConnections(page, 1440, copy);
            await page.locator(`${contextRoot} .section-group`).first().waitFor();
            const group = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.deleted}"]`,
            );
            await group.locator(".section-group-toggle").click();
            await group.locator(".section-entry").first().waitFor();
            await group.locator(".section-repair-button").first().click();
            const dialog = page.locator(".section-repair-dialog");
            await dialog.waitFor();
            await dialog.locator(".section-repair-anchor").first().waitFor();
            await dialog.locator(".section-repair-anchor").filter({ hasText: "Beta" }).click();
            state.patchStatus = 409;
            const patchRequests = () =>
              state.requests.filter(
                (req) =>
                  req.method === "PATCH" &&
                  req.path === `/api/notes/${SOURCE_A}/section-links/${LINKS.deletedA}`,
              );
            await dialog.getByRole("button", { name: copy.retarget, exact: true }).click();
            await dialog.getByRole("alert").filter({ hasText: copy.conflict }).waitFor();
            state.patchStatus = null;
            state.links.find((item) => item.id === LINKS.deletedA).version = 2;
            const summariesBefore = requestCount(
              state,
              (req) =>
                req.method === "GET" &&
                req.path === `/api/notes/${TARGET}/section-backlinks` &&
                !req.query.anchor,
            );
            state.endlessScan = true;
            await dialog.getByRole("button", { name: copy.refresh, exact: true }).click();
            await dialog
              .getByRole("alert")
              .filter({ hasText: copy.repairStaleInconclusive })
              .waitFor();
            await waitForCondition(
              () =>
                requestCount(
                  state,
                  (req) =>
                    req.method === "GET" &&
                    req.path === `/api/notes/${TARGET}/section-backlinks` &&
                    !req.query.anchor,
                ) > summariesBefore,
              "inconclusive lookup revalidates parent summary",
            );
            assert.equal(
              await dialog.getByRole("alert").filter({ hasText: copy.repairStaleGone }).count(),
              0,
            );
            assert.equal(
              await dialog.getByRole("button", { name: copy.retarget, exact: true }).count(),
              0,
            );
            assert.equal(
              await dialog.getByRole("button", { name: copy.remove, exact: true }).count(),
              0,
            );
            assert.equal(patchRequests().length, 1);
            const deletedPages = () =>
              state.requests.filter(
                (req) =>
                  req.method === "GET" &&
                  req.path === `/api/notes/${TARGET}/section-backlinks` &&
                  req.query.anchor === ANCHORS.deleted,
              );
            assert.ok(deletedPages().length >= 50);
            await dialog
              .locator(".section-repair-actions")
              .getByRole("button", { name: copy.close, exact: true })
              .click();
            await dialog.waitFor({ state: "hidden" });
            await waitForCondition(
              async () => (await page.locator(`${contextRoot} .section-group`).count()) === 4,
              "fresh parent summary after inconclusive scan",
            );
            assert.equal(await page.locator(`${contextRoot} .section-group`).count(), 4);
            state.endlessScan = false;
            const retired = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.deleted}"]`,
            );
            await waitForCondition(
              async () =>
                (await retired.locator(".section-group-toggle").getAttribute("aria-expanded")) ===
                "false",
              "inconclusive lookup invalidated cached group page",
            );
            const pagesBeforeReopen = deletedPages().length;
            await retired.locator(".section-group-toggle").click();
            await retired.locator(".section-entry").first().waitFor();
            await waitForCondition(
              () => deletedPages().length > pagesBeforeReopen,
              "reopen forces fresh group read",
            );
            await retired.locator(".section-repair-button").first().click();
            const reopenedDialog = page.locator(".section-repair-dialog");
            await reopenedDialog.waitFor();
            await reopenedDialog.locator(".section-repair-anchor").first().waitFor();
            const oldVersionText = await reopenedDialog.locator(".section-repair-old").innerText();
            assert.ok(oldVersionText.includes("Link version 2"));
            assert.ok(!oldVersionText.includes("Link version 1"));
            const deleteRequests = () =>
              state.requests.filter(
                (req) =>
                  req.method === "DELETE" &&
                  req.path === `/api/notes/${SOURCE_A}/section-links/${LINKS.deletedA}`,
              );
            await reopenedDialog.getByRole("button", { name: copy.remove, exact: true }).click();
            await reopenedDialog
              .getByRole("button", { name: copy.confirmRemove, exact: true })
              .click();
            await reopenedDialog.waitFor({ state: "hidden" });
            assert.equal(deleteRequests().length, 1);
            assert.equal(deleteRequests()[0].body.expected_link_version, 2);
          },
        );
      },
    );

    await scenario("repair refresh re-reads binding version for DELETE after 409", async () => {
      await withPage(
        browser,
        { width: 1440, lang: "en", noteId: TARGET },
        async ({ page, state, copy }) => {
          const contextRoot = await openConnections(page, 1440, copy);
          await page.locator(`${contextRoot} .section-group`).first().waitFor();
          const group = page.locator(
            `${contextRoot} .section-group[data-section-group="${ANCHORS.ambiguous}"]`,
          );
          await group.locator(".section-group-toggle").click();
          await group.locator(".section-entry").first().waitFor();
          await group.locator(".section-repair-button").first().click();
          const dialog = page.locator(".section-repair-dialog");
          await dialog.waitFor();
          await dialog.locator(".section-repair-anchor").first().waitFor();
          const deleteRequests = () =>
            state.requests.filter(
              (req) =>
                req.method === "DELETE" &&
                req.path === `/api/notes/${SOURCE_A}/section-links/${LINKS.ambiguousA}`,
            );
          state.deleteStatus = 409;
          await dialog.getByRole("button", { name: copy.remove, exact: true }).click();
          await dialog.getByRole("button", { name: copy.confirmRemove, exact: true }).click();
          await dialog.getByRole("alert").filter({ hasText: copy.conflict }).waitFor();
          assert.equal(deleteRequests().length, 1);
          assert.equal(deleteRequests()[0].body.expected_link_version, 2);
          state.links.find((item) => item.id === LINKS.ambiguousA).version = 3;
          state.deleteStatus = null;
          await dialog.getByRole("button", { name: copy.refresh, exact: true }).click();
          await waitForCondition(
            async () =>
              (await dialog.locator(".section-repair-headings").count()) === 1 &&
              (await dialog.getByRole("alert").count()) === 0,
            "delete refresh clears conflict",
          );
          await dialog.getByRole("button", { name: copy.remove, exact: true }).click();
          await dialog.getByRole("button", { name: copy.confirmRemove, exact: true }).click();
          await dialog.waitFor({ state: "hidden" });
          assert.equal(deleteRequests().length, 2);
          assert.equal(deleteRequests()[1].body.expected_link_version, 3);
          const sibling = state.links.find((item) => item.id === LINKS.ambiguousB);
          assert.equal(sibling?.version, 1);
          assert.equal(
            state.links.some((item) => item.id === LINKS.ambiguousA),
            false,
          );
        },
      );
    });

    await scenario("dismissed repair mutations cannot clear a newer dialog or panel", async () => {
      for (const variant of ["PATCH", "DELETE"]) {
        await withPage(
          browser,
          { width: 1440, lang: "en", noteId: TARGET },
          async ({ page, state, copy }) => {
            const contextRoot = await openConnections(page, 1440, copy);
            await page.locator(`${contextRoot} .section-group`).first().waitFor();
            const deleted = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.deleted}"]`,
            );
            await deleted.locator(".section-group-toggle").click();
            await deleted.locator(".section-entry").first().waitFor();
            await deleted.locator(".section-repair-button").first().click();
            const firstDialog = page.locator(".section-repair-dialog");
            await firstDialog.waitFor();
            await firstDialog.locator(".section-repair-anchor").first().waitFor();
            if (variant === "PATCH") {
              await firstDialog
                .locator(".section-repair-anchor")
                .filter({ hasText: "Beta" })
                .click();
              state.holdNextPatch = true;
              await firstDialog.getByRole("button", { name: copy.retarget, exact: true }).click();
            } else {
              await firstDialog.getByRole("button", { name: copy.remove, exact: true }).click();
              state.holdNextDelete = true;
              await firstDialog
                .getByRole("button", { name: copy.confirmRemove, exact: true })
                .click();
            }
            await waitForCondition(() => state.heldMutations.length === 1, "held mutation");
            await page.keyboard.press("Escape");
            await firstDialog.waitFor({ state: "detached" });
            const ambiguous = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.ambiguous}"]`,
            );
            await ambiguous.locator(".section-group-toggle").click();
            await ambiguous.locator(".section-entry").first().waitFor();
            await ambiguous.locator(".section-repair-button").first().click();
            const secondDialog = page.locator(".section-repair-dialog");
            await secondDialog.waitFor();
            await secondDialog.locator(".section-repair-anchor").first().waitFor();
            assert.equal(await page.locator(`${contextRoot} .section-backlinks`).count(), 1);
            const release = state.heldMutations.shift();
            assert.ok(release);
            release({ status: 404, detail: "Section link not found" });
            await page.waitForTimeout(200);
            assert.equal(await secondDialog.isVisible(), true);
            assert.ok((await secondDialog.locator(".section-repair-anchor").count()) > 0);
            assert.ok(
              (await secondDialog.locator(".section-repair-old").innerText()).includes(
                copy.ambiguousState,
              ),
            );
            assert.equal(await page.locator(`${contextRoot} .section-backlinks`).count(), 1);
            await page.keyboard.press("Escape");
            await secondDialog.waitFor({ state: "detached" });
          },
        );
      }
    });

    await scenario(
      "repair uses effective per-note source write access over workspace viewer role",
      async () => {
        await withPage(
          browser,
          {
            width: 1440,
            lang: "en",
            noteId: TARGET,
            role: "viewer",
            setupSection(state) {
              state.permissionsOverride[SOURCE_A] = { read: true, write: true };
            },
          },
          async ({ page, state, copy }) => {
            const contextRoot = await openConnections(page, 1440, copy);
            await page.locator(`${contextRoot} .section-group`).first().waitFor();
            const group = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.deleted}"]`,
            );
            await group.locator(".section-group-toggle").click();
            await group.locator(".section-entry").first().waitFor();
            await waitForCondition(
              () => state.permissionRequests.includes(SOURCE_A),
              "source write permission check",
            );
            await group.locator(".section-repair-button").first().waitFor();
            assert.equal(await group.locator(".section-repair-button").count(), 1);
            await group.locator(".section-repair-button").first().click();
            const dialog = page.locator(".section-repair-dialog");
            await dialog.waitFor();
            await dialog.locator(".section-repair-anchor").first().waitFor();
            const retarget = dialog.getByRole("button", { name: copy.retarget, exact: true });
            const remove = dialog.getByRole("button", { name: copy.remove, exact: true });
            assert.ok(await retarget.isVisible());
            assert.ok(await remove.isVisible());
            assert.equal(await retarget.isDisabled(), true);
            await dialog.locator(".section-repair-anchor").filter({ hasText: "Beta" }).click();
            assert.equal(await retarget.isDisabled(), false);
            assert.equal(await remove.isDisabled(), false);
          },
        );
        await withPage(
          browser,
          {
            width: 1440,
            lang: "en",
            noteId: TARGET,
            role: "viewer",
            setupSection(state) {
              state.permissionsOverride[SOURCE_A] = { read: true, write: false };
              state.permissionsOverride[SOURCE_C] = { read: true, write: false };
            },
          },
          async ({ page, state, copy }) => {
            const contextRoot = await openConnections(page, 1440, copy);
            await page.locator(`${contextRoot} .section-group`).first().waitFor();
            const group = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.deleted}"]`,
            );
            await group.locator(".section-group-toggle").click();
            await group.locator(".section-entry").first().waitFor();
            await waitForCondition(
              () =>
                state.permissionRequests.includes(SOURCE_A) &&
                state.permissionRequests.includes(SOURCE_C),
              "read-only source permission checks",
            );
            await page.waitForTimeout(150);
            assert.equal(await page.locator(".section-repair-button").count(), 0);
            assert.equal(await page.locator(".section-repair-dialog").count(), 0);
            const ambiguous = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.ambiguous}"]`,
            );
            await ambiguous.locator(".section-group-toggle").click();
            await ambiguous.locator(".section-entry").first().waitFor();
            await page.waitForTimeout(150);
            assert.equal(await page.locator(".section-repair-button").count(), 0);
          },
        );
      },
    );

    await scenario(
      "jump to live section anchor expands folded heading and restores visible target",
      async () => {
        await withPage(
          browser,
          { width: 1440, lang: "en", noteId: TARGET },
          async ({ page, state, copy }) => {
            await page.locator("#blocks .milkdown .editor h3").first().waitFor();
            await openOutline(page, 1440, copy);
            await page.locator("#context .toc [aria-label='Collapse Alpha']").click();
            await waitForCondition(
              async () =>
                await page.evaluate(() => {
                  const headings = [...document.querySelectorAll("#blocks .milkdown .editor h3")];
                  return headings.some(
                    (heading) =>
                      heading.textContent?.trim() === "Deep" &&
                      heading.getClientRects().length === 0,
                  );
                }),
              "deep heading folded",
            );
            const contextRoot = await openConnections(page, 1440, copy);
            await page.locator(`${contextRoot} .section-group`).first().waitFor();
            const deepGroup = page.locator(
              `${contextRoot} .section-group[data-section-group="${ANCHORS.deep}"]`,
            );
            await deepGroup.locator(".section-jump-link").click();
            await waitForCondition(
              () =>
                requestCount(
                  state,
                  (req) =>
                    req.method === "GET" &&
                    req.path === `/api/notes/${TARGET}/headings/${ANCHORS.deep}`,
                ) === 1,
              "jump resolver request",
            );
            await waitForCondition(
              async () =>
                await page.evaluate(() => {
                  const headings = [...document.querySelectorAll("#blocks .milkdown .editor h3")];
                  return headings.some(
                    (heading) =>
                      heading.textContent?.trim() === "Deep" && heading.getClientRects().length > 0,
                  );
                }),
              "deep heading revealed after jump",
            );
            await waitForCondition(
              () =>
                page.evaluate(() => {
                  const scroll = document.querySelector("#main .scroll");
                  const headings = [...document.querySelectorAll("#blocks .milkdown .editor h3")];
                  const deep = headings.find((heading) => heading.textContent?.trim() === "Deep");
                  const rect = deep?.getBoundingClientRect();
                  const active = document.activeElement;
                  return (
                    Boolean(scroll) &&
                    scroll.scrollTop > 0 &&
                    Boolean(rect) &&
                    rect.top >= 0 &&
                    rect.bottom <= innerHeight + 1 &&
                    Boolean(active?.closest("#blocks")) &&
                    !active?.classList.contains("section-jump-link")
                  );
                }),
              "desktop jump scrolls and transfers focus to resolved heading",
            );
          },
        );
      },
    );

    await scenario(
      "mobile jump closes sheet, unfolds target, scrolls into viewport and transfers focus in both block modes",
      async () => {
        for (const surface of ["unified", "legacy-rows"]) {
          await withPage(
            browser,
            { width: 390, height: 844, lang: "en", theme: "light", noteId: TARGET, surface },
            async ({ page, state, copy }) => {
              if (surface === "unified") {
                await page.locator("#blocks .milkdown .editor h3").first().waitFor();
                const fold = page.locator(
                  "#blocks [data-heading-control='fold'][aria-label='Collapse Alpha']",
                );
                await fold.waitFor();
                await fold.click();
                await waitForCondition(
                  async () =>
                    await page.evaluate(() => {
                      const headings = [
                        ...document.querySelectorAll("#blocks .milkdown .editor h3"),
                      ];
                      return headings.some(
                        (heading) =>
                          heading.textContent?.trim() === "Deep" &&
                          heading.getClientRects().length === 0,
                      );
                    }),
                  "deep folded on mobile",
                );
              } else {
                await page.locator("#blocks .blk[data-t='h3']").first().waitFor();
              }
              const contextRoot = await openConnections(page, 390, copy);
              await page.locator(`${contextRoot} .section-group`).first().waitFor();
              const deepGroup = page.locator(
                `${contextRoot} .section-group[data-section-group="${ANCHORS.deep}"]`,
              );
              await deepGroup.locator(".section-jump-link").click();
              await waitForCondition(
                () =>
                  requestCount(
                    state,
                    (req) =>
                      req.method === "GET" &&
                      req.path === `/api/notes/${TARGET}/headings/${ANCHORS.deep}`,
                  ) === 1,
                "mobile jump resolver request",
              );
              await waitForCondition(
                async () =>
                  (await page.locator(".sheet:visible").count()) === 0 &&
                  (await page.locator(".sheet .ctx:visible").count()) === 0,
                "mobile connections sheet closed by jump",
              );
              await waitForCondition(
                () =>
                  page.evaluate((mode) => {
                    const scroll = document.querySelector("#main .scroll");
                    if (!scroll || scroll.scrollTop <= 0) return false;
                    const target =
                      mode === "unified"
                        ? [...document.querySelectorAll("#blocks .milkdown .editor h3")].find(
                            (heading) => heading.textContent?.trim() === "Deep",
                          )
                        : document.querySelector("#blocks .blk[data-t='h3']");
                    const rect = target?.getBoundingClientRect();
                    const active = document.activeElement;
                    return (
                      Boolean(rect) &&
                      rect.top >= -1 &&
                      rect.bottom <= innerHeight + 1 &&
                      Boolean(active?.closest("#blocks")) &&
                      !active?.classList.contains("section-jump-link") &&
                      active?.getAttribute("aria-label") !== "Jump to heading"
                    );
                  }, surface),
                `mobile ${surface} jump scrolls, reveals and focuses target`,
              );
            },
          );
        }
      },
    );

    for (const width of [1440, 390]) {
      for (const theme of ["light", "dark"]) {
        for (const lang of ["en", "ko"]) {
          await scenario(
            `${width} ${theme} ${lang} repair sheet bounds, touch targets, Escape focus and literal copy`,
            async () => {
              await withPage(
                browser,
                { width, theme, lang, noteId: TARGET },
                async ({ page, copy, height }) => {
                  const contextRoot = await openConnections(page, width, copy);
                  await page.locator(`${contextRoot} .section-group`).first().waitFor();
                  await assertHorizontalBounds(
                    page,
                    `${contextRoot} .section-backlinks`,
                    contextRoot,
                    width,
                  );
                  const group = page.locator(
                    `${contextRoot} .section-group[data-section-group="${ANCHORS.deleted}"]`,
                  );
                  await group.locator(".section-group-toggle").click();
                  await group.locator(".section-entry").first().waitFor();
                  await group.locator(".section-repair-button").first().waitFor();
                  await assertHorizontalBounds(
                    page,
                    `${contextRoot} .section-backlinks`,
                    contextRoot,
                    width,
                  );
                  if (width === 390) {
                    for (const selector of [
                      `${contextRoot} .section-group-toggle`,
                      `${contextRoot} .section-repair-button`,
                    ]) {
                      const heights = await page
                        .locator(selector)
                        .evaluateAll((nodes) =>
                          nodes.map((node) => node.getBoundingClientRect().height),
                        );
                      assert.ok(heights.length > 0);
                      assert.ok(
                        heights.every((value) => value >= 44),
                        `${selector} touch target ${heights}`,
                      );
                    }
                  }
                  const opener = group.locator(".section-repair-button").first();
                  await opener.click();
                  const dialog = page.locator(".section-repair-dialog");
                  await dialog.waitFor();
                  await dialog.locator(".section-repair-anchor").first().waitFor();
                  assert.ok((await dialog.innerText()).includes(copy.repairTitle));
                  assert.ok(
                    (await dialog.locator(".section-repair-old").innerText()).includes(
                      copy.deletedState,
                    ),
                  );
                  assert.equal(await dialog.locator(".section-repair-old img").count(), 0);
                  const bounds = await page.evaluate(() => {
                    const content = document.querySelector(".section-repair-dialog");
                    const body = document.querySelector(".section-repair-body");
                    if (!content || !body) return null;
                    const rect = content.getBoundingClientRect();
                    const bodyRect = body.getBoundingClientRect();
                    const buttons = [...content.querySelectorAll("button")].map((button) => {
                      const box = button.getBoundingClientRect();
                      return {
                        text: button.textContent?.slice(0, 30),
                        left: box.left,
                        right: box.right,
                      };
                    });
                    return {
                      viewportWidth: innerWidth,
                      viewportHeight: innerHeight,
                      rect: {
                        left: rect.left,
                        right: rect.right,
                        top: rect.top,
                        bottom: rect.bottom,
                      },
                      bodyRect: { left: bodyRect.left, right: bodyRect.right },
                      scrollWidth: body.scrollWidth,
                      clientWidth: body.clientWidth,
                      overflow: buttons.filter(
                        (box) =>
                          box.left < Math.max(0, bodyRect.left) - 1 ||
                          box.right > Math.min(innerWidth, bodyRect.right) + 1 ||
                          box.left < -1 ||
                          box.right > innerWidth + 1,
                      ),
                    };
                  });
                  assert.ok(bounds, "repair dialog measurable");
                  assert.ok(
                    bounds.rect.left >= -1 && bounds.rect.right <= width + 1,
                    JSON.stringify(bounds),
                  );
                  assert.ok(
                    bounds.rect.top >= -1 && bounds.rect.bottom <= height + 1,
                    JSON.stringify(bounds),
                  );
                  assert.ok(bounds.scrollWidth <= bounds.clientWidth + 1, JSON.stringify(bounds));
                  assert.deepEqual(bounds.overflow, []);
                  if (width === 390) {
                    const heights = await dialog
                      .locator("button")
                      .evaluateAll((nodes) =>
                        nodes.map((node) => node.getBoundingClientRect().height),
                      );
                    assert.ok(heights.length > 0);
                    assert.ok(
                      heights.every((value) => value >= 44),
                      `repair button touch targets ${heights}`,
                    );
                  }
                  await page.evaluate(() => {
                    const button = document.querySelector(".section-repair-button");
                    window.__repairOpener = button;
                  });
                  await page.keyboard.press("Escape");
                  await dialog.waitFor({ state: "detached" });
                  await page.waitForTimeout(200);
                  const focusState = await page.evaluate(() => ({
                    ok:
                      window.__repairOpener === document.activeElement &&
                      window.__repairOpener?.isConnected === true,
                    active: document.activeElement?.className,
                    tag: document.activeElement?.tagName,
                    openerConnected: window.__repairOpener?.isConnected,
                    openerClass: window.__repairOpener?.className,
                  }));
                  assert.equal(
                    focusState.ok,
                    true,
                    `Escape restores focus to repair opener ${JSON.stringify(focusState)}`,
                  );
                  await page.screenshot({
                    path: `${outputDir}/${width}-${theme}-${lang}.png`,
                  });
                },
              );
            },
          );
        }
      }
    }

    await scenario(
      "section picker layout stays within desktop and mobile bounds in both themes and locales",
      async () => {
        const cases = [
          { width: 1440, theme: "light", lang: "en" },
          { width: 1440, theme: "dark", lang: "ko" },
          { width: 390, theme: "dark", lang: "en" },
          { width: 390, theme: "light", lang: "ko" },
        ];
        for (const entry of cases) {
          await withPage(
            browser,
            { width: entry.width, theme: entry.theme, lang: entry.lang, noteId: EDITOR },
            async ({ page, copy }) => {
              const dialog = await openDocumentLinkDialog(page, copy);
              await dialog.getByRole("button", { name: copy.chooseSection, exact: true }).click();
              await selectTargetInSectionPicker(dialog, copy, "Target page");
              await dialog.locator(".section-heading-option").first().waitFor();
              await dialog.locator(".section-heading-option").filter({ hasText: "Beta" }).click();
              const bounds = await page.evaluate(() => {
                const content = document.querySelector(".doc-link-dialog");
                if (!content) return null;
                const rect = content.getBoundingClientRect();
                const buttons = [...content.querySelectorAll("button")].map((button) => {
                  const box = button.getBoundingClientRect();
                  return {
                    text: button.textContent?.trim().slice(0, 30),
                    left: box.left,
                    right: box.right,
                  };
                });
                return {
                  rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
                  overflow: buttons.filter(
                    (box) =>
                      box.left < Math.max(0, rect.left) - 1 ||
                      box.right > Math.min(innerWidth, rect.right) + 1 ||
                      box.left < -1 ||
                      box.right > innerWidth + 1,
                  ),
                };
              });
              assert.ok(bounds);
              assert.ok(
                bounds.rect.left >= -1 && bounds.rect.right <= entry.width + 1,
                JSON.stringify(bounds),
              );
              const height = entry.width === 390 ? 844 : 900;
              assert.ok(
                bounds.rect.top >= -1 && bounds.rect.bottom <= height + 1,
                JSON.stringify(bounds),
              );
              assert.deepEqual(bounds.overflow, []);
              if (entry.width === 390) {
                const labelHeights = await dialog
                  .locator(".section-label-choice label")
                  .evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height));
                assert.equal(labelHeights.length, 2);
                assert.ok(
                  labelHeights.every((value) => value >= 44),
                  `label touch targets ${labelHeights}`,
                );
                await dialog.getByLabel(copy.customCaption).check();
                const captionField = dialog.locator(".section-caption-field");
                await captionField.waitFor();
                const captionHeight = await captionField.evaluate(
                  (node) => node.getBoundingClientRect().height,
                );
                assert.ok(captionHeight >= 44, `caption input touch target ${captionHeight}`);
              }
              await page.keyboard.press("Escape");
              await page.locator(".doc-link-dialog").waitFor({ state: "detached" });
              await waitForCondition(
                () => page.evaluate(() => Boolean(document.activeElement?.closest("#blocks"))),
                "Escape restores editor focus from section picker",
              );
            },
          );
        }
      },
    );
  } finally {
    await browser.close();
  }
  const report = {
    ...stats,
    results,
    exact_head_contract:
      "Orca item 2211 (e29617): deterministic whole-line and section/subtree move tracking only; no sub-line free-text heuristics.",
  };
  writeFileSync(`${outputDir}/report.json`, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  if (stats.failed > 0 || stats.uncaughtErrors > 0 || stats.unexpectedConsoleErrors > 0)
    process.exitCode = 1;
}

await main();
