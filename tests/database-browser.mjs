import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join, basename } from "node:path";
import { existsSync } from "node:fs";
import { navigationFixture } from "./navigation-fixture.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const distDir = process.argv[2] || "frontend/dist";
const OPTION_COLORS = ["gray", "blue", "green", "yellow", "red", "purple", "pink", "orange"];
const VIEW_NAMES = {
  ko: { table: "표", board: "보드", gallery: "갤러리", list: "목록", calendar: "캘린더" },
  en: { table: "Table", board: "Board", gallery: "Gallery", list: "List", calendar: "Calendar" },
};
const clone = (value) => JSON.parse(JSON.stringify(value));

function isRealDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (y < 1 || m < 1 || m > 12) return false;
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const days = m === 2 ? (leap ? 29 : 28) : m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31;
  return d >= 1 && d <= days;
}

function createFixture(options = {}) {
  const role = options.role || "owner";
  const mutations = [];
  const queries = [];
  const noteWrites = [];
  const nav = navigationFixture();
  const notes = new Map();
  const globalProps = new Map();
  const noteProps = new Map();
  const propertyWrites = [];
  const notePropertyWrites = [];
  const linkCounter = { n: 1 };
  notes.set("a", {
    id: "a",
    workspace_id: "w",
    title: "Page a",
    body: "# Fixture a\n\nOriginal note body.",
    rev: 3,
    indexed: 3,
    updated: "2026-01-01T00:00:00Z",
  });
  notes.set("n-linked", {
    id: "n-linked",
    workspace_id: "w",
    title: "Kickoff page",
    body: "## Roadmap\n\nLinked page body.",
    rev: 2,
    indexed: 2,
    updated: "2026-01-01T00:00:00Z",
  });
  if (options.manyNotes) {
    for (let i = 1; i <= 130; i += 1) {
      const id = `cand-${String(i).padStart(3, "0")}`;
      notes.set(id, {
        id,
        workspace_id: "w",
        title: `Candidate ${String(i).padStart(3, "0")}`,
        body: `Candidate body ${i}`,
        rev: 1,
        indexed: 1,
        updated: "2026-01-01T00:00:00Z",
      });
    }
  }

  const templates = {
    en: {
      tasks: {
        icon: "i:check",
        default_view: "board",
        properties: [
          { id: "status", name: "Status", type: "select", options: [{ value: "Todo", color: "gray" }, { value: "Doing", color: "blue" }, { value: "Done", color: "green" }] },
          { id: "due", name: "Due", type: "date" },
        ],
        samples: [
          { title: "Sample task", icon: "i:check", values: { status: "Todo" } },
          { title: "Second sample", icon: "i:check", values: { status: "Done" } },
        ],
      },
      wiki_hub: {
        icon: "i:book",
        default_view: "gallery",
        properties: [
          { id: "category", name: "Category", type: "select", options: [{ value: "Concept", color: "purple" }, { value: "Guide", color: "blue" }] },
          { id: "tags", name: "Tags", type: "multi_select", options: [{ value: "RAG", color: "blue" }, { value: "Wiki", color: "purple" }] },
        ],
        samples: [{ title: "Sample hub", icon: "i:spark", cover: "gradient-ocean", values: { category: "Guide", tags: ["RAG"] } }],
      },
      blank: {
        icon: "i:table",
        default_view: "table",
        properties: [],
        samples: [],
      },
    },
    ko: {
      tasks: {
        icon: "i:check",
        default_view: "board",
        properties: [
          { id: "status", name: "상태", type: "select", options: [{ value: "할 일", color: "gray" }, { value: "진행 중", color: "blue" }, { value: "완료", color: "green" }] },
          { id: "due", name: "마감일", type: "date" },
        ],
        samples: [{ title: "예시 작업", icon: "i:check", values: { status: "할 일" } }],
      },
      wiki_hub: {
        icon: "i:book",
        default_view: "gallery",
        properties: [
          { id: "category", name: "분류", type: "select", options: [{ value: "개념", color: "purple" }, { value: "가이드", color: "blue" }] },
        ],
        samples: [{ title: "예시 허브", icon: "i:spark", cover: "gradient-ocean", values: { category: "가이드" } }],
      },
      blank: {
        icon: "i:table",
        default_view: "table",
        properties: [],
        samples: [],
      },
    },
  };

  function makeDb(spec) {
    return {
      id: spec.id,
      name: spec.name,
      icon: spec.icon || "i:table",
      description: spec.description || "",
      properties: clone(spec.properties || []),
      default_view: spec.default_view || "table",
      views: clone(spec.views || []),
      default_view_id: spec.default_view_id ?? null,
      rev: spec.rev ?? 1,
      content_rev: spec.content_rev ?? 1,
      created: "2026-01-01T00:00:00Z",
      updated: "2026-01-01T00:00:00Z",
      rows: [],
    };
  }
  function addRow(db, spec, index) {
    db.rows.push({
      id: spec.id,
      database_id: db.id,
      note_id: spec.note_id ?? null,
      restricted: Boolean(spec.restricted),
      title: spec.title,
      icon: spec.icon || "",
      cover: spec.cover || "",
      values: clone(spec.values || {}),
      position: index,
      rev: spec.rev ?? 1,
      created: spec.created || "2026-01-01T00:00:00Z",
      updated: spec.updated || "2026-01-01T00:00:00Z",
    });
  }

  const dbs = new Map();
  const db1Props = [
    { id: "status", name: "Status", type: "select", options: [{ value: "Todo", color: "gray" }, { value: "Doing", color: "blue" }, { value: "Done", color: "green" }] },
    { id: "due", name: "Due", type: "date" },
    { id: "points", name: "Points", type: "number" },
    { id: "done", name: "Done", type: "checkbox" },
    { id: "tags", name: "Tags", type: "multi_select", options: [{ value: "RAG", color: "blue" }, { value: "Wiki", color: "purple" }] },
    { id: "link", name: "Link", type: "url" },
    { id: "note", name: "Note", type: "text" },
  ];
  if (options.koProps) {
    const names = { status: "상태", due: "마감일", points: "점수", done: "완료", tags: "태그", link: "링크", note: "메모" };
    for (const p of db1Props) p.name = names[p.id] || p.name;
  }
  const db1 = makeDb({ id: "db1", name: "Roadmap", icon: "i:table", description: "Offline fixture roadmap", properties: db1Props, default_view: "table" });
  const db1Rows = [
    { id: "r1", title: "Kickoff", icon: "i:spark", due: "2024-02-29", status: "Todo", tags: ["RAG"], points: 3, done: false, link: "https://example.invalid/kickoff", note: "Alpha", note_id: "n-linked" },
    { id: "r2", title: "Review", status: "Doing", due: "2024-03-05", tags: ["Wiki"], points: 5, done: true, note: "Beta" },
    { id: "r3", title: "Undated row", note: "Gamma", points: 0, done: false },
    { id: "r4", title: "Legacy status row", status: "Legacy option", due: "2024-02-29", note: "Delta" },
    { id: "r5", title: "Restricted link row", note: "Hidden", note_id: "note-restricted", restricted: true },
    { id: "r6", title: "Leap extra", status: "Done", due: "2024-02-29", note: "Epsilon" },
  ];
  for (const spec of db1Rows) {
    const values = {};
    for (const p of db1Props) if (spec[p.id] !== undefined) values[p.id] = spec[p.id];
    addRow(db1, { ...spec, values }, db1.rows.length);
  }
  dbs.set("db1", db1);

  const db2Props = [
    { id: "status", name: "Status", type: "select", options: [{ value: "Todo", color: "gray" }, { value: "Done", color: "green" }] },
    { id: "note", name: "Note", type: "text" },
  ];
  const db2 = makeDb({ id: "db2", name: "Big table", icon: "i:table", properties: db2Props, default_view: "table" });
  for (let i = 1; i <= 520; i++) {
    addRow(
      db2,
      {
        id: `b${i}`,
        title: i === 501 ? "Needle row 501" : `Row ${i}`,
        values: { status: i % 3 === 0 ? "Done" : "Todo", note: i === 501 ? "Search target needle" : `note ${i}` },
      },
      db2.rows.length,
    );
  }
  dbs.set("db2", db2);

  if (options.manyDbs) {
    for (let i = 1; i <= 105; i++) {
      const id = `many${i}`;
      const db = makeDb({ id, name: `Many DB ${String(i).padStart(3, "0")}`, icon: "i:table", properties: [{ id: "note", name: "Note", type: "text" }], default_view: "table" });
      dbs.set(id, db);
    }
  }

  for (const db of dbs.values()) {
    for (const prop of db.properties) {
      const existing = globalProps.get(prop.id);
      if (!existing) {
        const entry = clone(prop);
        entry.rev = 1;
        if (entry.type !== "select" && entry.type !== "multi_select") delete entry.options;
        globalProps.set(prop.id, entry);
      } else if (
        (existing.type === "select" || existing.type === "multi_select") &&
        existing.type === prop.type &&
        Array.isArray(prop.options)
      ) {
        const seen = new Set((existing.options || []).map((o) => o.value));
        for (const opt of prop.options) {
          if (!seen.has(opt.value)) {
            seen.add(opt.value);
            existing.options.push(clone(opt));
          }
        }
      }
    }
  }

  const controls = { failNextRowPut: null, failNextCreate: null };
  const workspaceList = options.extraWorkspace
    ? [
        { id: "w", role, name: "Alpha" },
        { id: "w2", role, name: "Beta" },
      ]
    : [{ id: "w", role, name: "Alpha" }];

  function formatViews(db, lang) {
    if (db.views.length > 0) {
      const defaultId =
        db.default_view_id && db.views.some((v) => v.id === db.default_view_id)
          ? db.default_view_id
          : (db.views.find((v) => v.kind === db.default_view)?.id ?? db.views[0].id);
      return { views: clone(db.views), defaultId };
    }
    const views = ["table", "board", "gallery", "list"].map((kind) => ({
      id: `legacy-${kind}`,
      name: VIEW_NAMES[lang][kind],
      kind,
      visible_properties: db.properties.map((p) => p.id),
      widths: {},
      filters: [],
      sorts: [],
      group_by: null,
      date_property_id: null,
    }));
    const defaultId = `legacy-${db.default_view}`;
    return { views, defaultId };
  }
  function canonicalProperties(props) {
    return (props || []).map((prop) => {
      const def = globalProps.get(prop.id);
      if (!def) return clone(prop);
      const out = { ...clone(prop), type: def.type };
      if (def.type === "select" || def.type === "multi_select") {
        out.options = clone(def.options || []);
      } else {
        delete out.options;
      }
      if (!out.name) out.name = def.name || out.id;
      return out;
    });
  }
  function formatDb(db, lang) {
    const { views, defaultId } = formatViews(db, lang);
    const chosen = views.find((v) => v.id === defaultId);
    return {
      id: db.id,
      workspace_id: "w",
      name: db.name,
      icon: db.icon,
      description: db.description,
      properties: canonicalProperties(db.properties),
      default_view: db.default_view,
      default_view_id: defaultId,
      default_view_kind: chosen?.kind || "table",
      views: clone(views),
      rev: db.rev,
      content_rev: db.content_rev,
      row_count: db.rows.length,
      created: db.created,
      updated: db.updated,
    };
  }
  function formatRow(row, db) {
    const values = {};
    const linked = Boolean(row.note_id && !row.restricted);
    for (const p of db.properties) {
      if (Object.prototype.hasOwnProperty.call(row.values, p.id)) values[p.id] = clone(row.values[p.id]);
    }
    const out = {
      id: row.id,
      database_id: db.id,
      note_id: row.restricted ? null : row.note_id,
      title: row.title,
      icon: row.icon,
      cover: row.cover,
      values,
      position: row.position,
      rev: row.rev,
      created: row.created,
      updated: row.updated,
    };
    if (linked) {
      const note = notes.get(row.note_id);
      if (note) out.note_rev = note.rev;
      out.properties_rev = noteProps.get(row.note_id)?.rev ?? 0;
    }
    return out;
  }
  function validateCell(prop, value, existing) {
    if (prop.type === "checkbox") {
      if (typeof value !== "boolean") throw new Error("Checkbox requires a real boolean");
      return value;
    }
    if (prop.type === "number") {
      if (typeof value === "boolean" || typeof value !== "number" || !Number.isFinite(value)) throw new Error("Number requires a numeric value");
      return value;
    }
    if (prop.type === "multi_select") {
      if (!Array.isArray(value) || value.length > 20) throw new Error("Invalid multi_select value");
      const seen = new Set();
      const opts = new Set((prop.options || []).map((o) => o.value));
      const existingValues = Array.isArray(existing) ? existing : [];
      for (const item of value) {
        if (typeof item !== "string" || !item || item !== item.trim() || item.length > 60 || seen.has(item)) throw new Error("Invalid multi_select item");
        if (opts.size && !opts.has(item) && !existingValues.includes(item)) throw new Error("Unknown select option");
        seen.add(item);
      }
      return value;
    }
    if (typeof value !== "string") throw new Error("Value requires a string");
    if (!value || value !== value.trim() || value.length > 300) throw new Error("Invalid value");
    if (prop.type === "date") {
      if (!isRealDate(value)) throw new Error("Invalid date");
      return value;
    }
    if (prop.type === "url") {
      if (!/^https?:\/\//i.test(value) || /\s/.test(value)) throw new Error("Invalid url");
      const parsed = new URL(value);
      if (!parsed.hostname || parsed.username || parsed.password) throw new Error("Invalid url");
      return value;
    }
    if (prop.type === "select") {
      if (value.length > 60) throw new Error("Invalid select value");
      const opts = new Set((prop.options || []).map((o) => o.value));
      if (opts.size && !opts.has(value) && existing !== value) throw new Error("Unknown select option");
      return value;
    }
    return value;
  }
  function validateCellPatch(db, values, existingValues = {}) {
    if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error("Row values must be an object");
    const changes = {};
    for (const [key, value] of Object.entries(values)) {
      const prop = db.properties.find((p) => p.id === key);
      if (!prop) throw new Error(`Unknown property id: ${key}`);
      const existing = Object.prototype.hasOwnProperty.call(existingValues, key) ? existingValues[key] : undefined;
      changes[key] = value === null ? null : validateCell(prop, value, existing);
    }
    return changes;
  }
  function rowTitle(raw, current) {
    if (raw === undefined || raw === null || raw === "") return current ?? "Untitled";
    if (typeof raw !== "string") throw new Error("Invalid row title");
    const trimmed = raw.trim();
    if (trimmed.length < 1 || trimmed.length > 200) throw new Error("Row title requires 1–200 characters");
    return trimmed;
  }
  function linkedTitle(raw) {
    if (raw === undefined || raw === null) return "Untitled";
    if (typeof raw !== "string") throw new Error("Invalid row title");
    const title = raw.normalize("NFC").trim();
    if (
      !title ||
      [...title].length > 180 ||
      title.startsWith(".") ||
      /[\/\\\0]|\[\[|\]\]/.test(title) ||
      [...title].some((ch) => ch.codePointAt(0) < 32)
    )
      throw new Error("Use a title of 1–180 characters without paths or brackets");
    return title;
  }
  function summaryBody(db, values) {
    const lines = [];
    for (const prop of db.properties) {
      if (!(prop.id in values)) continue;
      const raw = values[prop.id];
      const rendered = Array.isArray(raw)
        ? raw.join(", ")
        : typeof raw === "boolean"
          ? raw
            ? "true"
            : "false"
          : String(raw);
      lines.push(`- **${prop.name}**: ${rendered}`);
    }
    return `## ${db.name}\n${lines.join("\n")}\n\n`;
  }
  function createLinkedPage(db, row, title) {
    const noteId = `n-db-${linkCounter.n++}`;
    notes.set(noteId, {
      id: noteId,
      workspace_id: "w",
      title,
      body: summaryBody(db, row.values || {}),
      rev: 1,
      indexed: 0,
      updated: new Date().toISOString(),
      icon: row.icon || "",
      cover: row.cover || "",
    });
    return noteId;
  }
  function rowSearchText(db, row) {
    const parts = [row.title];
    for (const prop of db.properties) {
      const value = row.values[prop.id];
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) parts.push(...value.map(String));
      else parts.push(String(value));
    }
    return parts.join(" ").toLowerCase();
  }
  function fieldValue(db, row, ref) {
    if (ref.kind === "builtin") {
      if (ref.name === "title") return row.title;
      if (ref.name === "position") return row.position;
      if (ref.name === "created") return row.created.slice(0, 10);
      if (ref.name === "updated") return row.updated.slice(0, 10);
      return undefined;
    }
    return row.values[ref.id];
  }
  function fieldTypeFor(db, ref) {
    if (ref.kind === "builtin") return ref.name;
    return db.properties.find((p) => p.id === ref.id)?.type || "text";
  }
  function clauseMatches(db, row, clause) {
    const value = fieldValue(db, row, clause.field);
    const type = fieldTypeFor(db, clause.field);
    const text = value === undefined || value === null ? "" : Array.isArray(value) ? value.join(", ") : String(value);
    const cmp = () => {
      if (type === "number" || type === "position") return Number(value);
      return text;
    };
    switch (clause.op) {
      case "is_empty":
        return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
      case "is_not_empty":
        return !(value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0));
      case "contains":
        return text.toLowerCase().includes(String(clause.value).toLowerCase());
      case "equals":
        return typeof value === "boolean" ? value === clause.value : cmp() === (type === "number" || type === "position" ? Number(clause.value) : String(clause.value));
      case "not_equals":
        return typeof value === "boolean" ? value !== clause.value : cmp() !== (type === "number" || type === "position" ? Number(clause.value) : String(clause.value));
      case "gt":
        return cmp() > (type === "number" || type === "position" ? Number(clause.value) : String(clause.value));
      case "gte":
        return cmp() >= (type === "number" || type === "position" ? Number(clause.value) : String(clause.value));
      case "lt":
        return cmp() < (type === "number" || type === "position" ? Number(clause.value) : String(clause.value));
      case "lte":
        return cmp() <= (type === "number" || type === "position" ? Number(clause.value) : String(clause.value));
      case "between": {
        const pair = Array.isArray(clause.value) ? clause.value : [clause.value, clause.value];
        const v = cmp();
        const compare = (a) => (type === "number" || type === "position" ? v >= Number(a) : v >= String(a));
        const compare2 = (a) => (type === "number" || type === "position" ? v <= Number(a) : v <= String(a));
        return compare(pair[0]) && compare2(pair[1]);
      }
      case "in":
        return Array.isArray(clause.value) && clause.value.includes(String(value));
      case "any":
        return Array.isArray(clause.value) && Array.isArray(value) && clause.value.some((v) => value.includes(v));
      case "all":
        return Array.isArray(clause.value) && Array.isArray(value) && clause.value.every((v) => value.includes(v));
      default:
        return true;
    }
  }
  function groupKeyFor(db, row, groupBy) {
    const prop = db.properties.find((p) => p.id === groupBy);
    if (!prop) return null;
    const value = row.values[groupBy];
    if (prop.type === "checkbox") return typeof value === "boolean" ? value : null;
    return typeof value === "string" ? value : null;
  }
  function runQuery(db, body, lang) {
    let rows = db.rows.slice();
    const q = typeof body.q === "string" ? body.q.trim().toLowerCase() : "";
    if (q) rows = rows.filter((row) => rowSearchText(db, row).includes(q));
    const filterObj = body.filters;
    const clauses = Array.isArray(filterObj) ? filterObj : filterObj?.clauses || [];
    const match = filterObj?.match || body.filter_match || "and";
    if (clauses.length > 0) {
      rows = rows.filter((row) =>
        match === "or" ? clauses.some((clause) => clauseMatches(db, row, clause)) : clauses.every((clause) => clauseMatches(db, row, clause)),
      );
    }
    if (body.undated_only && body.date_property_id) {
      const dp = body.date_property_id;
      rows = rows.filter((row) => {
        const val = row.values[dp];
        return !(typeof val === "string" && /^\d{4}-\d{2}-\d{2}$/.test(val));
      });
    } else if ((body.date_from || body.date_to) && body.date_property_id) {
      const dp = body.date_property_id;
      rows = rows.filter((row) => {
        const val = row.values[dp];
        if (typeof val !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
        if (body.date_from && val < body.date_from) return false;
        if (body.date_to && val > body.date_to) return false;
        return true;
      });
    }
    let group_totals = [];
    if (body.group_by) {
      const map = new Map();
      for (const row of rows) {
        const key = groupKeyFor(db, row, body.group_by);
        const token = key === null ? "null" : typeof key === "boolean" ? `b:${key}` : `s:${key}`;
        const entry = map.get(token) || { key, count: 0 };
        entry.count += 1;
        map.set(token, entry);
      }
      group_totals = [...map.values()].sort((a, b) => {
        const ka = a.key === null ? "\uffff" : String(a.key);
        const kb = b.key === null ? "\uffff" : String(b.key);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
    }
    if (Object.prototype.hasOwnProperty.call(body, "group_key") && body.group_by) {
      rows = rows.filter((row) => {
        const key = groupKeyFor(db, row, body.group_by);
        return key === body.group_key;
      });
    }
    const sorts = Array.isArray(body.sorts) ? body.sorts : [];
    rows.sort((a, b) => {
      for (const sort of sorts) {
        const va = fieldValue(db, a, sort.field);
        const vb = fieldValue(db, b, sort.field);
        const aNull = va === undefined || va === null;
        const bNull = vb === undefined || vb === null;
        if (aNull && bNull) continue;
        if (aNull) return 1;
        if (bNull) return -1;
        if (va === vb) continue;
        const cmp = va < vb ? -1 : 1;
        return sort.direction === "desc" ? -cmp : cmp;
      }
      return a.position - b.position || a.id.localeCompare(b.id);
    });
    const page = Number(body.page || 1);
    const limit = Number(body.limit || 50);
    const offset = (page - 1) * limit;
    const pageRows = rows.slice(offset, offset + limit);
    return {
      database: formatDb(db, lang),
      rows: pageRows.map((row) => formatRow(row, db)),
      page,
      page_size: limit,
      limit,
      row_count: db.rows.length,
      matched_count: rows.length,
      has_more: offset + pageRows.length < rows.length,
      group_totals,
      rev: db.rev,
      content_rev: db.content_rev,
    };
  }

  function validateViews(views, props, lang) {
    if (!Array.isArray(views) || views.length > 20) throw new Error("Views must be a list of at most 20 views");
    const propIds = new Set(props.map((p) => p.id));
    const ids = new Set();
    return views.map((raw) => {
      if (!raw || typeof raw !== "object") throw new Error("Invalid view");
      if (typeof raw.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(raw.id) || raw.id.startsWith("legacy-") || ids.has(raw.id)) throw new Error("Invalid or duplicate view id");
      ids.add(raw.id);
      if (!["table", "board", "gallery", "list", "calendar"].includes(raw.kind)) throw new Error("Invalid view kind");
      const name = String(raw.name ?? VIEW_NAMES[lang][raw.kind]).trim();
      if (!name || name.length > 60) throw new Error("Invalid view name");
      const visible = Array.isArray(raw.visible_properties) ? raw.visible_properties.filter((id) => propIds.has(id)) : [];
      const widths = {};
      for (const [pid, width] of Object.entries(raw.widths || {})) {
        if (!Number.isInteger(width) || width < (pid === "title" ? 180 : 96) || width > 640) throw new Error("Invalid width");
        if (pid === "title" || propIds.has(pid)) widths[pid] = width;
      }
      if (raw.kind === "calendar" && !raw.date_property_id) throw new Error("Calendar view requires a date property");
      return {
        id: raw.id,
        name,
        kind: raw.kind,
        visible_properties: visible,
        widths,
        filters: clone(raw.filters || []),
        filter_match: raw.filter_match === "or" ? "or" : "and",
        sorts: clone(raw.sorts || []),
        group_by: raw.group_by || null,
        date_property_id: raw.date_property_id || null,
      };
    });
  }
  function validateProperties(props) {
    if (!Array.isArray(props) || props.length > 30) throw new Error("Properties must be a list of at most 30 fields");
    const ids = new Set();
    return props.map((raw) => {
      if (!raw || typeof raw !== "object") throw new Error("Invalid property schema");
      if (typeof raw.id !== "string" || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(raw.id) || ids.has(raw.id)) throw new Error(`Invalid or duplicate property id: ${raw.id}`);
      ids.add(raw.id);
      const name = String(raw.name || "").trim();
      if (!name || name.length > 60) throw new Error("Property name requires 1–60 characters");
      if (!["text", "select", "multi_select", "number", "date", "checkbox", "url"].includes(raw.type)) throw new Error(`Unsupported property type: ${raw.type}`);
      const entry = { id: raw.id, name, type: raw.type };
      if (raw.type === "select" || raw.type === "multi_select") {
        const opts = Array.isArray(raw.options) ? raw.options : [];
        if (opts.length > 40) throw new Error("Select options must be bounded");
        const seen = new Set();
        entry.options = opts.map((o) => {
          if (!o || typeof o.value !== "string" || !o.value || o.value !== o.value.trim() || o.value.length > 60 || seen.has(o.value)) throw new Error("Invalid or duplicate select option");
          if (!OPTION_COLORS.includes(o.color)) throw new Error("Invalid option color");
          seen.add(o.value);
          return { value: o.value, color: o.color };
        });
      }
      return entry;
    });
  }

  function fail(route, status, detail) {
    return route.fulfill({ status, json: { detail } });
  }
  function summaryNote(note) {
    return {
      id: note.id,
      workspace_id: note.workspace_id,
      title: note.title,
      rev: note.rev,
      indexed: note.indexed,
      updated: note.updated,
      icon: note.icon,
      cover: note.cover,
    };
  }

  async function serve(route) {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const method = req.method();
    let body = {};
    if (method !== "GET" && method !== "HEAD") {
      try {
        body = req.postDataJSON() || {};
      } catch {
        body = {};
      }
    }
    if (path === "/") return route.fulfill({ path: "app/static/index.html" });
    if (path.startsWith("/static/")) {
      const file = join(distDir, basename(path));
      return route.fulfill({ path: existsSync(file) ? file : join("app", path) });
    }
    if (path === "/api/workspace/me/navigation") return nav.serve(route);
    if (path.startsWith("/api/agent/sessions")) return route.fulfill({ json: [] });
    if (path === "/api/preview-blocks") return route.fulfill({ json: { html: ["<p>Body</p>"] } });
    if (method === "GET" && path === "/api/session") {
      return route.fulfill({ json: { csrf: "fixture", workspace_id: "w", role, user: { id: "u", display_name: "User", is_admin: false } } });
    }
    if (method === "GET" && path === "/api/workspaces") return route.fulfill({ json: workspaceList });
    if (method === "GET" && path === "/api/shared-notes") return route.fulfill({ json: [] });
    if (method === "GET" && path === "/api/plugins/installed") return route.fulfill({ json: [] });
    if (method === "GET" && path === "/api/status") return route.fulfill({ json: { jobs: [], indexed: notes.size, total: notes.size, embedding: "fixture", revision: "r1" } });
    if (method === "GET" && path === "/api/organization/settings") return route.fulfill({ json: { enabled: false, rev: 1 } });
    if (method === "GET" && path === "/api/setup/status") return route.fulfill({ json: { enabled: false } });
    if (method === "GET" && path === "/api/agent/settings") return route.fulfill({ json: { enabled: false, provider_id: null, config_id: null, base_url: "", model: "", reasoning_effort: null, has_api_key: false, providers: [] } });
    if (method === "GET" && path === "/api/agent/models") return route.fulfill({ json: { config_id: null, groups: [] } });
    if (method === "GET" && path === "/api/agent/desktop-status") return route.fulfill({ json: { running: true, connected: false, pending: false } });

    // Notes
    if (path === "/api/notes" && method === "GET") return route.fulfill({ json: [...notes.values()].map(summaryNote) });
    const noteMatch = /^\/api\/notes\/([^/]+)(?:\/(annotations|permissions|versions|properties))?$/.exec(path);
    if (noteMatch) {
      const noteId = decodeURIComponent(noteMatch[1]);
      const sub = noteMatch[2];
      const note = notes.get(noteId);
      if (sub === "properties") {
        if (!note) return fail(route, 404, "Note not found");
        if (method === "GET") {
          const entry = noteProps.get(noteId);
          const linkedDatabases = [];
          for (const db of dbs.values()) {
            const row = db.rows.find((item) => item.note_id === noteId && !item.restricted);
            if (!row) continue;
            const props = db.properties.map((p) => {
              const g = globalProps.get(p.id);
              return g
                ? {
                    ...clone(g),
                    ...(g.type === "select" || g.type === "multi_select"
                      ? { options: clone(g.options || []) }
                      : {}),
                    name: g.name,
                  }
                : clone(p);
            });
            linkedDatabases.push({
              id: db.id,
              name: db.name,
              icon: db.icon,
              db_rev: db.rev,
              content_rev: db.content_rev,
              row_id: row.id,
              row_rev: row.rev,
              properties: props,
            });
          }
          return route.fulfill({
            json: {
              note_id: noteId,
              properties_rev: entry?.rev ?? 0,
              properties: clone(entry?.properties ?? {}),
              definitions: [...globalProps.values()]
                .map(clone)
                .sort((a, b) => a.name.localeCompare(b.name)),
              databases: linkedDatabases,
            },
          });
        }
        if (method === "PUT") {
          if (role === "viewer") return fail(route, 403, "Forbidden");
          notePropertyWrites.push({ noteId, body });
          if (!body || typeof body !== "object" || Array.isArray(body)) return fail(route, 400, "Invalid note properties payload");
          if (Object.keys(body).some((k) => k !== "properties" && k !== "expected_rev")) return fail(route, 400, "Invalid note properties payload");
          if (!body.properties || typeof body.properties !== "object" || Array.isArray(body.properties)) return fail(route, 400, "properties must be an object");
          if (!Number.isInteger(body.expected_rev) || typeof body.expected_rev === "boolean" || body.expected_rev < 0) return fail(route, 400, "Invalid expected_rev");
          const current = noteProps.get(noteId) || { rev: 0, properties: {} };
          if (current.rev !== body.expected_rev) return fail(route, 409, "Properties changed; reload before editing.");
          const nextPropsMap = clone(current.properties);
          let changed = false;
          for (const [key, raw] of Object.entries(body.properties)) {
            const def = globalProps.get(key);
            if (!def) return fail(route, 400, "Unknown property id");
            if (raw === null || raw === undefined) {
              if (Object.prototype.hasOwnProperty.call(nextPropsMap, key)) {
                delete nextPropsMap[key];
                changed = true;
              }
              continue;
            }
            let value;
            try {
              const existing = Object.prototype.hasOwnProperty.call(current.properties, key)
                ? current.properties[key]
                : undefined;
              value = validateCell(def, raw, existing);
            } catch (error) {
              return fail(route, 400, error.message);
            }
            if (JSON.stringify(nextPropsMap[key]) !== JSON.stringify(value)) {
              nextPropsMap[key] = value;
              changed = true;
            }
          }
          const nextRev = changed ? current.rev + 1 : current.rev;
          noteProps.set(noteId, { rev: nextRev, properties: nextPropsMap });
          if (changed) {
            for (const db of dbs.values()) {
              const propIds = new Set(db.properties.map((p) => p.id));
              let any = false;
              for (const row of db.rows) {
                if (row.note_id !== noteId) continue;
                any = true;
                for (const [key, raw] of Object.entries(body.properties)) {
                  if (!propIds.has(key)) continue;
                  if (raw === null || raw === undefined) delete row.values[key];
                  else row.values[key] = clone(nextPropsMap[key]);
                }
              }
              if (any) db.content_rev += 1;
            }
          }
          return route.fulfill({
            json: {
              note_id: noteId,
              properties_rev: nextRev,
              properties: clone(nextPropsMap),
              changed,
            },
          });
        }
        return fail(route, 405, "Method not allowed");
      }
      if (sub === "annotations") return route.fulfill({ json: { manual: { tags: [], categories: [], related: [] }, related: [], derived: null } });
      if (sub === "permissions") {
        return route.fulfill({ json: { id: noteId, read: true, write: role !== "viewer", admin: role === "owner", restricted: false, parent_id: null, grants: [] } });
      }
      if (sub === "versions") return route.fulfill({ json: { id: noteId, current_rev: note?.rev || 1, items: [], next_before_rev: null, collaborative: false } });
      if (!note) return fail(route, 404, "Note not found");
      if (method === "GET") return route.fulfill({ json: note });
      if (method === "PUT") {
        noteWrites.push({ id: noteId, body });
        if (body.title !== undefined) note.title = body.title;
        if (body.body !== undefined) note.body = body.body;
        note.rev += 1;
        return route.fulfill({ json: note });
      }
      if (method === "DELETE") return route.fulfill({ json: { ok: true } });
    }
    if (path === "/api/notes" && method === "POST") {
      const id = `note-${linkCounter.n++}`;
      const note = { id, workspace_id: "w", title: body.title || "Untitled", body: body.body || "", rev: 1, indexed: 0, updated: new Date().toISOString() };
      notes.set(id, note);
      return route.fulfill({ json: note });
    }
    if (path === "/api/properties" && method === "GET") {
      return route.fulfill({
        json: [...globalProps.values()].map(clone).sort((a, b) => a.name.localeCompare(b.name)),
      });
    }
    if (path === "/api/properties" && method === "POST") {
      if (role === "viewer") return fail(route, 403, "Forbidden");
      propertyWrites.push({ method, path, body });
      const keys = Object.keys(body || {});
      if (keys.some((k) => !["id", "name", "type", "options"].includes(k))) return fail(route, 400, "Invalid property payload");
      let validated;
      try {
        validated = validateProperties([body])[0];
      } catch (error) {
        if (/40/.test(error.message)) return fail(route, 409, "option_limit_exceeded");
        return fail(route, 400, error.message);
      }
      if (globalProps.has(validated.id)) return fail(route, 409, "property_id_in_use");
      const entry = { ...validated, rev: 1 };
      if (!entry.options && (entry.type === "select" || entry.type === "multi_select")) entry.options = [];
      if (entry.type !== "select" && entry.type !== "multi_select") delete entry.options;
      globalProps.set(entry.id, entry);
      return route.fulfill({ json: clone(entry) });
    }
    const propPathMatch = /^\/api\/properties\/([^/]+)$/.exec(path);
    if (propPathMatch && method === "PUT") {
      if (role === "viewer") return fail(route, 403, "Forbidden");
      const propId = decodeURIComponent(propPathMatch[1]);
      propertyWrites.push({ method, path, body });
      const keys = Object.keys(body || {});
      if (keys.some((k) => !["name", "options", "expected_rev"].includes(k))) return fail(route, 400, "Invalid property update payload");
      if (!Number.isInteger(body.expected_rev) || typeof body.expected_rev === "boolean" || body.expected_rev < 1) return fail(route, 400, "Invalid expected_rev");
      const current = globalProps.get(propId);
      if (!current) return fail(route, 404, "Property not found");
      if (current.rev !== body.expected_rev) return fail(route, 409, "Property changed; reload before editing.");
      if (current.type !== "select" && current.type !== "multi_select" && body.options !== undefined && body.options !== null) return fail(route, 400, "Options are only supported for select fields");
      const candidate = { id: propId, name: body.name ?? current.name, type: current.type };
      if (current.type === "select" || current.type === "multi_select") candidate.options = body.options ?? current.options ?? [];
      let validated;
      try {
        validated = validateProperties([candidate])[0];
      } catch (error) {
        return fail(route, 400, error.message);
      }
      const oldOptions = current.options || [];
      const newOptions = validated.options || [];
      const oldValues = new Set(oldOptions.map((o) => o.value));
      const newValues = new Set(newOptions.map((o) => o.value));
      const removed = [...oldValues].filter((v) => !newValues.has(v));
      if (removed.length > 0) {
        if (role !== "owner") return fail(route, 403, "Forbidden");
        const usedInNotes = [...noteProps.values()].some((entry) =>
          Object.entries(entry.properties || {}).some(([key, val]) => key === propId && (
            (typeof val === "string" && removed.includes(val)) ||
            (Array.isArray(val) && val.some((item) => removed.includes(item)))
          )),
        );
        const usedInRows = [...dbs.values()].some((db) => db.rows.some((row) => {
          const val = row.values?.[propId];
          return (typeof val === "string" && removed.includes(val)) ||
            (Array.isArray(val) && val.some((item) => removed.includes(item)));
        }));
        if (usedInNotes || usedInRows) return fail(route, 409, "option_remap_required");
      }
      const optionsChanged = JSON.stringify(newOptions) !== JSON.stringify(oldOptions);
      if (validated.name === current.name && !optionsChanged) return route.fulfill({ json: clone(current) });
      const updated = { ...current, name: validated.name, options: newOptions, rev: (current.rev || 1) + 1 };
      if (updated.type !== "select" && updated.type !== "multi_select") delete updated.options;
      globalProps.set(propId, updated);
      if (optionsChanged) {
        for (const db of dbs.values()) {
          if (db.properties.some((p) => p.id === propId)) db.rev += 1;
        }
      }
      return route.fulfill({ json: clone(updated) });
    }
    if (path === "/api/graph") return route.fulfill({ json: { nodes: [], edges: [] } });

    // Databases
    if (path === "/api/databases" && method === "GET") {
      const lang = url.searchParams.get("lang") === "en" ? "en" : "ko";
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") || 100)));
      const offset = Math.max(0, Number(url.searchParams.get("offset") || 0));
      const all = [...dbs.values()].map((db) => formatDb(db, lang));
      const page = all.slice(offset, offset + limit);
      const hasMore = offset + page.length < all.length;
      const headers = { "X-Databases-Has-More": hasMore ? "true" : "false" };
      if (hasMore) headers["X-Databases-Next-Offset"] = String(offset + limit);
      return route.fulfill({ status: 200, headers, contentType: "application/json", body: JSON.stringify(page) });
    }
    if (path === "/api/databases" && method === "POST") {
      if (role === "viewer") return fail(route, 403, "Forbidden");
      if (controls.failNextCreate) {
        const failure = controls.failNextCreate;
        controls.failNextCreate = null;
        return fail(route, failure.status, failure.detail);
      }
      mutations.push({ method, path, body });
      if (body.create_pages !== undefined && typeof body.create_pages !== "boolean") {
        return fail(route, 400, "create_pages must be a boolean");
      }
      if (
        body.template !== undefined &&
        (typeof body.template !== "string" || !templates[body.lang === "en" ? "en" : "ko"][body.template])
      ) {
        return fail(route, 400, "Unknown template");
      }
      const lang = body.lang === "en" ? "en" : "ko";
      const tpl = templates[lang][body.template || "tasks"];
      const id = `created-${dbs.size + 1}-${Date.now()}`;
      const db = makeDb({
        id,
        name: String(body.name || "").trim() || "Untitled",
        icon: body.icon || tpl.icon,
        description: body.description || "",
        properties: body.properties || tpl.properties,
        default_view: body.default_view || tpl.default_view,
      });
      if (body.views) {
        db.views = validateViews(body.views, db.properties, lang);
        db.default_view_id = body.default_view_id || db.views[0]?.id || null;
      }
      if (body.seed_samples !== false) {
        for (const sample of tpl.samples) {
          const noteId = body.create_pages === true ? createLinkedPage(db, sample, sample.title) : null;
          addRow(db, { ...sample, note_id: noteId }, db.rows.length);
        }
      }
      dbs.set(id, db);
      return route.fulfill({ json: formatDb(db, lang) });
    }
    const dbMatch = /^\/api\/databases\/([^/]+)(?:\/(.*))?$/.exec(path);
    if (dbMatch) {
      const dbId = decodeURIComponent(dbMatch[1]);
      const rest = dbMatch[2] || "";
      const lang = (url.searchParams.get("lang") || body.lang) === "en" ? "en" : url.searchParams.get("lang") === "ko" || body.lang === "ko" ? "ko" : (options.lang || "ko");
      const db = dbs.get(dbId);
      if (!db) return fail(route, 404, "Database not found");
      if (rest === "attach-candidates" && method === "GET") {
        const idsRaw = url.searchParams.get("ids");
        if (idsRaw !== null) {
          if (url.searchParams.has("cursor")) return fail(route, 400, "Invalid cursor");
          const ids = idsRaw.split(",");
          if (ids.length < 1 || ids.length > 100 || ids.some((id) => !id)) {
            return fail(route, 400, "ids must contain 1–100 IDs");
          }
          const items = [];
          const seen = new Set();
          for (const id of ids) {
            if (seen.has(id)) continue;
            seen.add(id);
            const note = notes.get(id);
            if (!note || note.workspace_id !== "w") continue;
            items.push({
              id: note.id,
              title: note.title,
              icon: note.icon || "",
              already_linked: db.rows.some((row) => row.note_id === note.id),
            });
          }
          return route.fulfill({ json: { items, next_cursor: null, has_more: false } });
        }
        const q = (url.searchParams.get("q") || "").trim();
        const cursorRaw = url.searchParams.get("cursor");
        const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") || 50)));
        if (!Number.isInteger(limit)) return fail(route, 400, "Invalid limit");
        let all = [...notes.values()].filter((note) => note.workspace_id === "w");
        if (q) all = all.filter((note) => String(note.title || "").toLowerCase().includes(q.toLowerCase()));
        all.sort((a, b) => {
          const ta = String(a.title || "");
          const tb = String(b.title || "");
          if (ta < tb) return -1;
          if (ta > tb) return 1;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        });
        if (cursorRaw) {
          let decoded;
          try {
            decoded = JSON.parse(Buffer.from(cursorRaw, "base64url").toString("utf8"));
          } catch {
            return fail(route, 400, "Invalid cursor");
          }
          if (!Array.isArray(decoded) || decoded.length !== 2 || typeof decoded[0] !== "string" || typeof decoded[1] !== "string") {
            return fail(route, 400, "Invalid cursor");
          }
          const [ct, cid] = decoded;
          all = all.filter((note) => {
            const t = String(note.title || "");
            return t > ct || (t === ct && note.id > cid);
          });
        }
        const hasMore = all.length > limit;
        const page = all.slice(0, limit);
        const items = page.map((note) => ({
          id: note.id,
          title: note.title,
          icon: note.icon || "",
          already_linked: db.rows.some((row) => row.note_id === note.id),
        }));
        let next_cursor = null;
        if (hasMore && page.length > 0) {
          const last = page[page.length - 1];
          next_cursor = Buffer.from(JSON.stringify([String(last.title || ""), last.id]), "utf8").toString("base64url");
        }
        return route.fulfill({ json: { items, next_cursor, has_more: hasMore } });
      }
      if (rest === "attach-notes" && method === "POST") {
        if (role === "viewer") return fail(route, 403, "Forbidden");
        mutations.push({ method, path, body });
        if (!body || !Array.isArray(body.note_ids) || body.note_ids.length < 1 || body.note_ids.length > 100) return fail(route, 400, "note_ids must contain 1–100 IDs");
        if (!Number.isInteger(body.expected_db_rev) || body.expected_db_rev !== db.rev) return fail(route, 409, "Database changed; reload before editing.");
        const noteIds = [];
        for (const id of body.note_ids) {
          if (typeof id !== "string" || noteIds.includes(id)) return fail(route, 400, "Invalid note_ids");
          noteIds.push(id);
        }
        for (const id of noteIds) if (!notes.has(id)) return fail(route, 404, "Note not found");
        const attached = [];
        const already_attached = [];
        let nextPos = db.rows.reduce((max, row) => Math.max(max, row.position), -1) + 1;
        for (const id of noteIds) {
          const existing = db.rows.find((row) => row.note_id === id);
          if (existing) {
            already_attached.push(id);
            continue;
          }
          const note = notes.get(id);
          const attachedValues = {};
          const npEntry = noteProps.get(id);
          if (npEntry) {
            for (const prop of db.properties) {
              if (Object.prototype.hasOwnProperty.call(npEntry.properties, prop.id)) {
                attachedValues[prop.id] = clone(npEntry.properties[prop.id]);
              }
            }
          }
          const row = {
            id: `att-${Date.now()}-${db.rows.length}-${attached.length}`,
            database_id: db.id,
            note_id: id,
            restricted: false,
            title: note.title,
            icon: note.icon || "",
            cover: note.cover || "",
            values: attachedValues,
            position: nextPos,
            rev: 1,
            created: new Date().toISOString(),
            updated: new Date().toISOString(),
          };
          nextPos += 1;
          db.rows.push(row);
          attached.push(formatRow(row, db));
        }
        if (attached.length > 0) db.content_rev += 1;
        return route.fulfill({ json: { attached, already_attached, db_rev: db.rev, content_rev: db.content_rev } });
      }
      if (!rest && method === "GET") {
        const page = Math.max(1, Number(url.searchParams.get("page") || 1));
        const rows = db.rows
          .slice()
          .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
        const pageRows = rows.slice((page - 1) * 500, page * 500);
        return route.fulfill({
          json: {
            database: formatDb(db, lang),
            rows: pageRows.map((row) => formatRow(row, db)),
            page,
          },
        });
      }
      if (!rest && method === "PUT") {
        if (role === "viewer") return fail(route, 403, "Forbidden");
        mutations.push({ method, path, body });
        if (body.expected_rev !== db.rev) return fail(route, 409, "Database changed; reload before editing.");
        if (body.expected_content_rev !== undefined && body.expected_content_rev !== db.content_rev) return fail(route, 409, "Database content changed; reload before editing.");
        const canonicalCurrent = canonicalProperties(db.properties);
        if (body.expected_properties !== undefined && JSON.stringify(body.expected_properties) !== JSON.stringify(canonicalCurrent)) return fail(route, 409, "Properties changed. Reload before editing.");
        const next = { ...db };
        let contentChanged = false;
        if (body.properties !== undefined) {
          let nextProps;
          try {
            nextProps = validateProperties(body.properties);
          } catch (error) {
            return fail(route, 400, error.message);
          }
          for (const prop of nextProps) {
            const def = globalProps.get(prop.id);
            if (!def || (def.type !== "select" && def.type !== "multi_select")) continue;
            if (prop.type !== def.type) return fail(route, 409, "property_id_in_use");
            const currentOpts = def.options || [];
            const order = new Map(currentOpts.map((o, idx) => [o.value, idx]));
            let lastIndex = -1;
            for (const opt of prop.options || []) {
              if (!order.has(opt.value)) continue;
              const existing = currentOpts[order.get(opt.value)] || { color: "gray" };
              if ((opt.color || "gray") !== (existing.color || "gray")) return fail(route, 409, "option_catalog_mismatch");
              if (order.get(opt.value) < lastIndex) return fail(route, 409, "option_catalog_mismatch");
              lastIndex = order.get(opt.value);
            }
          }
          const oldProps = db.properties;
          const oldMap = new Map(oldProps.map((p) => [p.id, p]));
          const newMap = new Map(nextProps.map((p) => [p.id, p]));
          // Reject type changes when rows hold values.
          for (const [pid, oldProp] of oldMap) {
            const newProp = newMap.get(pid);
            if (newProp && newProp.type !== oldProp.type && db.rows.some((row) => row.values[pid] !== undefined)) {
              return fail(route, 409, "type_change_requires_remap");
            }
          }
          const remaps = body.option_remaps || {};
          const removedIds = oldProps.filter((p) => !newMap.has(p.id)).map((p) => p.id);
          const mappings = {};
          for (const [pid, mapping] of Object.entries(remaps)) {
            const newProp = newMap.get(pid);
            if (!newProp || (newProp.type !== "select" && newProp.type !== "multi_select")) return fail(route, 400, "Invalid option remap");
            mappings[pid] = {};
            const targets = new Set((newProp.options || []).map((o) => o.value));
            for (const [oldVal, newVal] of Object.entries(mapping)) {
              if (newVal !== null && (typeof newVal !== "string" || (targets.size && !targets.has(newVal)))) return fail(route, 400, "Invalid option remap target");
              mappings[pid][oldVal] = newVal;
            }
          }
          // Removed option values need mapping if rows use them.
          for (const [pid, oldProp] of oldMap) {
            const newProp = newMap.get(pid);
            if (!newProp || (oldProp.type !== "select" && oldProp.type !== "multi_select")) continue;
            const oldVals = new Set((oldProp.options || []).map((o) => o.value));
            const newVals = new Set((newProp.options || []).map((o) => o.value));
            const removedVals = [...oldVals].filter((v) => !newVals.has(v));
            const mapping = mappings[pid] || {};
            const unmapped = removedVals.filter((v) => !(v in mapping));
            for (const val of unmapped) {
              const used = db.rows.some((row) => {
                const current = row.values[pid];
                return oldProp.type === "select" ? current === val : Array.isArray(current) && current.includes(val);
              });
              if (used) return fail(route, 409, "option_remap_required");
            }
          }
          const affectedRows = [];
          for (const row of db.rows) {
            const before = clone(row.values);
            for (const pid of removedIds) delete row.values[pid];
            for (const [pid, mapping] of Object.entries(mappings)) {
              const newProp = newMap.get(pid);
              if (!newProp || row.values[pid] === undefined) continue;
              if (newProp.type === "select") {
                if (typeof row.values[pid] === "string" && row.values[pid] in mapping) {
                  const target = mapping[row.values[pid]];
                  if (target === null) delete row.values[pid];
                  else row.values[pid] = target;
                }
              } else if (Array.isArray(row.values[pid])) {
                const out = [];
                for (const item of row.values[pid]) {
                  let mapped = item;
                  if (typeof item === "string" && item in mapping) {
                    mapped = mapping[item];
                    if (mapped === null) continue;
                  }
                  if (!out.includes(mapped)) out.push(mapped);
                }
                row.values[pid] = out;
              }
            }
            if (JSON.stringify(before) !== JSON.stringify(row.values)) affectedRows.push(row);
          }
          if (affectedRows.length > 500) return fail(route, 409, "schema_rewrite_too_large");
          if (affectedRows.length > 0 && body.expected_content_rev === undefined) return fail(route, 400, "expected_content_rev is required for schema rewrites");
          if (affectedRows.length > 0) {
            for (const row of affectedRows) row.rev += 1;
            contentChanged = true;
          }
          next.properties = nextProps;
          for (const prop of nextProps) {
            const existing = globalProps.get(prop.id);
            if (!existing) {
              const entry = clone(prop);
              entry.rev = 1;
              if (entry.type !== "select" && entry.type !== "multi_select") delete entry.options;
              globalProps.set(entry.id, entry);
            } else if (
              (existing.type === "select" || existing.type === "multi_select") &&
              existing.type === prop.type &&
              Array.isArray(prop.options)
            ) {
              const seen = new Set((existing.options || []).map((o) => o.value));
              for (const opt of prop.options) {
                if (!seen.has(opt.value)) {
                  seen.add(opt.value);
                  existing.options.push(clone(opt));
                }
              }
            }
          }
          // Rewrite stored views' visible/width/filter property references.
          if (next.views.length) {
            next.views = next.views.map((view) => ({
              ...view,
              visible_properties: view.visible_properties.filter((pid) => newMap.has(pid)),
              widths: Object.fromEntries(Object.entries(view.widths || {}).filter(([pid]) => pid === "title" || newMap.has(pid))),
              group_by: view.group_by && newMap.has(view.group_by) ? view.group_by : null,
              date_property_id: view.date_property_id && newMap.has(view.date_property_id) ? view.date_property_id : null,
            }));
          }
        } else if (body.option_remaps !== undefined) {
          return fail(route, 400, "option_remaps requires properties");
        }
        if (body.views !== undefined) {
          try {
            next.views = validateViews(body.views, next.properties, lang);
          } catch (error) {
            return fail(route, 400, error.message);
          }
          if (next.views.length === 0) next.default_view_id = null;
          else if (body.default_view_id !== undefined) {
            if (!next.views.some((v) => v.id === body.default_view_id)) return fail(route, 400, "Invalid default_view_id");
            next.default_view_id = body.default_view_id;
          } else {
            next.default_view_id =
              next.views.find((v) => v.id === next.default_view_id)?.id ||
              next.views.find((v) => v.kind === (body.default_view || next.default_view))?.id ||
              next.views[0].id;
          }
        } else if (body.default_view_id !== undefined) {
          if (next.views.length === 0) return fail(route, 409, "Database changed; reload before editing.");
          if (!next.views.some((v) => v.id === body.default_view_id)) return fail(route, 400, "Invalid default_view_id");
          next.default_view_id = body.default_view_id;
        } else if (next.views.length > 0) {
          if (!next.views.some((v) => v.id === next.default_view_id)) {
            next.default_view_id = next.views.find((v) => v.kind === next.default_view)?.id || next.views[0].id;
          }
        }
        if (body.default_view !== undefined) {
          if (!["table", "board", "gallery", "list"].includes(body.default_view)) return fail(route, 400, "Invalid default_view");
          next.default_view = body.default_view;
          if (body.views === undefined && body.default_view_id === undefined && next.views.length > 0) {
            next.default_view_id = next.views.find((v) => v.kind === body.default_view)?.id || next.default_view_id;
          }
        }
        if (next.views.length > 0) {
          const chosen = next.views.find((v) => v.id === next.default_view_id);
          if (chosen) next.default_view = ["table", "board", "gallery", "list"].includes(chosen.kind) ? chosen.kind : "table";
        }
        if (body.name !== undefined) next.name = String(body.name).trim();
        if (body.icon !== undefined) next.icon = body.icon || "";
        if (body.description !== undefined) next.description = body.description || "";
        next.rev = db.rev + 1;
        if (contentChanged) next.content_rev = db.content_rev + 1;
        next.updated = new Date().toISOString();
        dbs.set(dbId, next);
        return route.fulfill({ json: formatDb(next, lang) });
      }
      if (!rest && method === "DELETE") {
        if (role === "viewer") return fail(route, 403, "Forbidden");
        mutations.push({ method, path, body });
        if (body.expected_rev !== db.rev || body.expected_content_rev !== db.content_rev) {
          return fail(route, 409, "Database changed; reload before editing.");
        }
        dbs.delete(dbId);
        return route.fulfill({ json: { ok: true } });
      }
      if (rest === "query" && method === "POST") {
        queries.push({ dbId, body });
        try {
          return route.fulfill({ json: runQuery(db, body, lang) });
        } catch (error) {
          return fail(route, 400, error.message);
        }
      }
      if (rest === "rows" && method === "POST") {
        if (role === "viewer") return fail(route, 403, "Forbidden");
        if (body.create_page !== undefined && typeof body.create_page !== "boolean") {
          return fail(route, 400, "create_page must be a boolean");
        }
        mutations.push({ method, path, body });
        if (body.expected_db_rev !== db.rev) return fail(route, 409, "Database changed; reload before editing.");
        let values;
        let title;
        try {
          values = validateCellPatch(db, body.values || {});
          if (
            body.create_page === true &&
            Object.prototype.hasOwnProperty.call(body, "title") &&
            typeof body.title !== "string"
          ) {
            throw new Error("Invalid row title");
          }
          title = body.create_page === true ? linkedTitle(body.title) : rowTitle(body.title, undefined);
        } catch (error) {
          return fail(route, 400, error.message);
        }
        const row = {
          id: `row-${Date.now()}-${db.rows.length}`,
          database_id: db.id,
          note_id: null,
          restricted: false,
          title,
          icon: body.icon || "",
          cover: body.cover || "",
          values,
          position: db.rows.reduce((max, item) => Math.max(max, item.position), -1) + 1,
          rev: 1,
          created: new Date().toISOString(),
          updated: new Date().toISOString(),
        };
        if (body.create_page === true) row.note_id = createLinkedPage(db, row, title);
        db.rows.push(row);
        db.content_rev += 1;
        return route.fulfill({ json: formatRow(row, db) });
      }
      const rowMatch = /^rows\/([^/]+)(?:\/(duplicate|open-page))?$/.exec(rest);
      if (rowMatch) {
        const rowId = decodeURIComponent(rowMatch[1]);
        const action = rowMatch[2];
        const row = db.rows.find((item) => item.id === rowId);
        if (!row) return fail(route, 404, "Row not found");
        if (!action && method === "PUT") {
          if (role === "viewer") return fail(route, 403, "Forbidden");
          mutations.push({ method, path, body });
          if (controls.failNextRowPut) {
            const failure = controls.failNextRowPut;
            controls.failNextRowPut = null;
            return fail(route, failure.status, failure.detail);
          }
          if (body.expected_db_rev !== db.rev) return fail(route, 409, "Database changed; reload before editing.");
          if (body.expected_content_rev !== undefined && body.expected_content_rev !== db.content_rev) return fail(route, 409, "Database content changed; reload before editing.");
          const isMove = Object.prototype.hasOwnProperty.call(body, "before_row_id");
          if (isMove && body.expected_content_rev === undefined) return fail(route, 400, "expected_content_rev is required for moves");
          if (row.rev !== body.expected_rev) return fail(route, 409, "Row changed; reload before editing.");
          if (body.expected_icon !== undefined && body.expected_icon !== (row.icon || "")) return fail(route, 409, "Row changed; reload before editing.");
          if (body.expected_cover !== undefined && body.expected_cover !== (row.cover || "")) return fail(route, 409, "Row changed; reload before editing.");
          const linkedNote = row.note_id && !row.restricted ? notes.get(row.note_id) : null;
          if (linkedNote && row.note_id) {
            if (body.expected_note_rev !== undefined && body.expected_note_rev !== linkedNote.rev) return fail(route, 409, "Row changed; reload before editing.");
            if (body.expected_properties_rev !== undefined && body.expected_properties_rev !== (noteProps.get(row.note_id)?.rev ?? 0)) return fail(route, 409, "Row changed; reload before editing.");
            if (body.values !== undefined && body.expected_properties_rev === undefined) return fail(route, 400, "expected_properties_rev is required for linked property updates");
            if (body.title !== undefined && rowTitle(body.title, row.title) !== row.title) {
              if (body.expected_content_rev === undefined) return fail(route, 400, "expected_content_rev is required for rewrites");
              if (body.expected_note_rev === undefined) return fail(route, 400, "expected_note_rev is required for linked title updates");
              if (linkedNote.collab) return fail(route, 409, "collaboration_required");
            }
            const iconChanged = body.icon !== undefined && (body.icon || "") !== (row.icon || "");
            const coverChanged = body.cover !== undefined && (body.cover || "") !== (row.cover || "");
            if (iconChanged || coverChanged) {
              const hasMetaValues = (!iconChanged || body.expected_icon !== undefined) && (!coverChanged || body.expected_cover !== undefined) && (body.expected_icon !== undefined || body.expected_cover !== undefined);
              const hasMetaRevs = body.expected_note_rev !== undefined && body.expected_content_rev !== undefined;
              if (!(hasMetaValues || hasMetaRevs)) return fail(route, 400, "expected_icon/expected_cover or expected_note_rev with expected_content_rev is required for linked metadata updates");
            }
          }
          let nextTitle = row.title;
          let changes = {};
          try {
            if (body.title !== undefined) nextTitle = rowTitle(body.title, row.title);
            if (body.values !== undefined) {
              const existingValues = linkedNote && row.note_id ? (noteProps.get(row.note_id)?.properties || row.values || {}) : (row.values || {});
              changes = validateCellPatch(db, body.values, existingValues);
            }
          } catch (error) {
            return fail(route, 400, error.message);
          }
          if (linkedNote && row.note_id) {
            if (body.title !== undefined && nextTitle !== row.title) {
              linkedNote.title = nextTitle;
              linkedNote.rev = (linkedNote.rev || 1) + 1;
            }
            const before = noteProps.get(row.note_id)?.properties || clone(row.values || {});
            const nextPropsMap = clone(before);
            for (const [key, value] of Object.entries(changes)) {
              if (value === null) delete nextPropsMap[key];
              else nextPropsMap[key] = value;
            }
            if (JSON.stringify(nextPropsMap) !== JSON.stringify(before)) {
              noteProps.set(row.note_id, { rev: (noteProps.get(row.note_id)?.rev ?? 0) + 1, properties: nextPropsMap });
              for (const otherDb of dbs.values()) {
                for (const otherRow of otherDb.rows) {
                  if (otherRow.note_id === row.note_id && !otherRow.restricted) {
                    otherRow.values = clone(nextPropsMap);
                  }
                }
              }
            }
            if (body.icon !== undefined) linkedNote.icon = body.icon || "";
            if (body.cover !== undefined) linkedNote.cover = body.cover || "";
          }
          row.title = nextTitle;
          if (body.icon !== undefined) row.icon = body.icon || "";
          if (body.cover !== undefined) row.cover = body.cover || "";
          for (const [key, value] of Object.entries(changes)) {
            if (value === null) delete row.values[key];
            else row.values[key] = value;
          }
          if (isMove) {
            const before = body.before_row_id;
            if (before === rowId) return fail(route, 400, "before_row_id cannot be the row itself");
            if (before !== null && !db.rows.some((item) => item.id === before)) return fail(route, 404, "Row not found");
            const ordered = db.rows.slice().sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
            const ids = ordered.map((item) => item.id).filter((id) => id !== rowId);
            if (before === null) ids.push(rowId);
            else ids.splice(ids.indexOf(before), 0, rowId);
            ordered.forEach((item) => {
              const nextPos = ids.indexOf(item.id);
              if (item.id !== rowId && item.position !== nextPos) {
                item.position = nextPos;
                item.rev += 1;
              }
            });
            row.position = ids.indexOf(rowId);
          }
          row.rev += 1;
          row.updated = new Date().toISOString();
          db.content_rev += 1;
          return route.fulfill({ json: formatRow(row, db) });
        }
        if (!action && method === "DELETE") {
          if (role === "viewer") return fail(route, 403, "Forbidden");
          mutations.push({ method, path, body });
          if (body.expected_db_rev !== db.rev) return fail(route, 409, "Database changed; reload before editing.");
          if (row.rev !== body.expected_rev) return fail(route, 409, "Row changed; reload before editing.");
          db.rows = db.rows.filter((item) => item.id !== rowId);
          db.content_rev += 1;
          return route.fulfill({ json: { ok: true } });
        }
        if (action === "duplicate" && method === "POST") {
          if (role === "viewer") return fail(route, 403, "Forbidden");
          if (body.create_page !== undefined && typeof body.create_page !== "boolean") {
            return fail(route, 400, "create_page must be a boolean");
          }
          mutations.push({ method, path, body });
          if (body.expected_db_rev !== db.rev) return fail(route, 409, "Database changed; reload before editing.");
          if (row.rev !== body.expected_rev) return fail(route, 409, "Row changed; reload before editing.");
          if (row.restricted) return fail(route, 409, "restricted_source");
          let title = row.title;
          if (body.create_page === true) {
            try {
              title = linkedTitle(row.title);
            } catch (error) {
              return fail(route, 400, error.message);
            }
          }
          const copyRow = {
            ...clone(row),
            title,
            id: `dup-${Date.now()}-${db.rows.length}`,
            note_id: null,
            restricted: false,
            position: db.rows.reduce((max, item) => Math.max(max, item.position), -1) + 1,
            rev: 1,
            created: new Date().toISOString(),
            updated: new Date().toISOString(),
          };
          if (body.create_page === true) copyRow.note_id = createLinkedPage(db, copyRow, title);
          db.rows.push(copyRow);
          db.content_rev += 1;
          return route.fulfill({ json: formatRow(copyRow, db) });
        }
        if (action === "open-page" && method === "POST") {
          mutations.push({ method, path, body });
          if (role === "viewer") return fail(route, 403, "Forbidden");
          if (body.expected_db_rev !== db.rev) return fail(route, 409, "Database changed; reload before editing.");
          if (row.rev !== body.expected_rev) return fail(route, 409, "Row changed; reload before editing.");
          if (row.note_id) {
            if (row.restricted || !notes.has(row.note_id)) return fail(route, 409, "linked_page_unavailable");
            return route.fulfill({ json: { note_id: row.note_id } });
          }
          const title = row.title.trim();
          if (!title || title.length > 180 || title.startsWith(".") || /[\/\\\0]|\[\[|\]\]/.test(title)) return fail(route, 400, "Use a title of 1–180 characters without paths or brackets");
          const noteId = `n-new-${linkCounter.n++}`;
          notes.set(noteId, {
            id: noteId,
            workspace_id: "w",
            title,
            body: `## ${db.name}\n\nCreated from row.`,
            rev: 1,
            indexed: 0,
            updated: new Date().toISOString(),
            icon: row.icon,
            cover: row.cover,
          });
          row.note_id = noteId;
          row.rev += 1;
          db.content_rev += 1;
          return route.fulfill({ json: { note_id: noteId } });
        }
      }
    }
    // Fallback for misc endpoints.
    if (method === "GET") return route.fulfill({ json: [] });
    return route.fulfill({ json: { ok: true } });
  }

  return {
    role,
    mutations,
    queries,
    noteWrites,
    nav,
    dbs,
    notes,
    controls,
    globalProps,
    noteProps,
    propertyWrites,
    notePropertyWrites,
    serve,
    db: (id) => dbs.get(id),
    canonicalProps: (dbId) => canonicalProperties(dbs.get(dbId).properties),
    row: (dbId, rowId) => dbs.get(dbId).rows.find((r) => r.id === rowId),
  };
}

function makePageHelpers(page, fixture) {
  const l = (selector) => page.locator(selector).first();
  async function openSidebar() {
    const toggle = page.locator("[data-sidebar-toggle=true]:visible").first();
    if (await toggle.isVisible().catch(() => false)) await toggle.click();
  }
  async function openDatabaseByName(name) {
    await openSidebar();
    await page.locator(`#side .pinned-page:visible, .drawer .pinned-page:visible`).filter({ hasText: name }).first().click();
    await page.locator(".db-shell").waitFor();
    await page.waitForFunction(() => document.querySelector(".db-query-counts")?.textContent?.trim().length > 0);
  }
  async function openCreateDb(lang) {
    await openSidebar();
    const label = lang === "ko" ? "새 데이터베이스" : "New database";
    await page.locator(`#side button[aria-label="${label}"]:visible, .drawer button[aria-label="${label}"]:visible`).first().click();
    await page.locator(".db-create-panel").waitFor();
  }
  async function waitQuery(predicate, timeout = 3000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (fixture.queries.some(predicate)) return;
      await page.waitForTimeout(30);
    }
    throw new Error("Expected query was not sent");
  }
  async function selectOption(selectLocator, labelOrValue) {
    const value = await selectLocator.evaluate((el, wanted) => {
      const opt = [...el.options].find((o) => o.value === wanted || o.textContent.trim() === wanted || o.textContent.includes(wanted));
      return opt ? opt.value : "";
    }, labelOrValue);
    assert.ok(value, `option ${labelOrValue} exists`);
    await selectLocator.selectOption(value);
  }
  return { l, openSidebar, openDatabaseByName, openCreateDb, waitQuery, selectOption };
}

const results = [];
async function waitForCondition(predicate, message = "condition", timeout = 7000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(await predicate(), message);
}
async function scenario(name, fn) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("PASS", name);
  } catch (error) {
    results.push({ name, ok: false, error: error.message });
    console.error("FAIL", name, "\n ", error.stack?.split("\n").slice(0, 5).join("\n  "));
  }
}

async function withPage(browser, options, fn) {
  const {
    width = 1440,
    height = width === 390 ? 844 : 900,
    hasTouch = width === 390,
    lang = "en",
    theme = "light",
    role = "owner",
    fixtureOptions = {},
  } = options;
  const fixture = createFixture({ role, lang, ...fixtureOptions });
  const context = await browser.newContext({
    locale: lang === "ko" ? "ko-KR" : "en-US",
    viewport: { width, height },
    colorScheme: theme,
    hasTouch,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const pageErrors = [];
  const consoleErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    if (
      message.type() === "error" &&
      !/Failed to load resource: the server responded with a status of (403|409|503)/.test(message.text())
    ) {
      consoleErrors.push(message.text());
    }
  });
  await page.addInitScript(
    ({ lang, theme }) => {
      localStorage.setItem("graphstead-lang", lang);
      localStorage.setItem("wiki-theme", theme);
    },
    { lang, theme },
  );
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== "example.invalid") return route.abort();
    return fixture.serve(route);
  });
  try {
    await page.goto("https://example.invalid/?workspace=w&note=a");
    await page.locator("#note-title").waitFor();
    const helpers = makePageHelpers(page, fixture);
    await fn({ page, fixture, helpers, pageErrors, consoleErrors, width, lang, theme });
    assert.deepEqual(pageErrors, [], "page errors");
    assert.deepEqual(consoleErrors, [], "console errors");
  } finally {
    await context.close();
  }
}

const browser = await chromium.launch({ channel: "chrome", headless: true });

async function assertTouchTargets(page, selectors, label) {
  const items = await page.evaluate((selectors) => {
    const nodes = [
      ...new Set(selectors.flatMap((selector) => [...document.querySelectorAll(selector)])),
    ];
    return nodes
      .filter((el) => el.offsetWidth > 0 && el.offsetHeight > 0 && el.getClientRects().length)
      .map((el) => {
        const rect = el.getBoundingClientRect();
        return {
          tag: el.tagName,
          cls: String(el.className || ""),
          name: el.getAttribute("aria-label") || el.getAttribute("placeholder") || "",
          width: rect.width,
          height: rect.height,
        };
      });
  }, selectors);
  assert.ok(items.length > 0, `${label}: expected visible targets for ${selectors.join(", ")}`);
  for (const item of items) {
    assert.ok(
      item.width >= 44 && item.height >= 44,
      `${label}: ${item.tag}.${item.cls} ${item.name} ${Math.round(item.width)}x${Math.round(item.height)} < 44px`,
    );
  }
  return items;
}

async function assertContrast(page, targets, label) {
  const results = await page.evaluate((targets) => {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const colorCache = new Map();
    const parse = (value) => {
      const text = value || "";
      if (colorCache.has(text)) return colorCache.get(text);
      if (!text || text === "transparent") {
        const transparent = { r: 0, g: 0, b: 0, a: 0 };
        colorCache.set(text, transparent);
        return transparent;
      }
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#010203";
      ctx.fillStyle = text;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      const color = { r, g, b, a: a / 255 };
      colorCache.set(text, color);
      return color;
    };
    const background = (el) => {
      for (let node = el; node; node = node.parentElement) {
        const color = parse(getComputedStyle(node).backgroundColor);
        if (color && color.a > 0) return color;
      }
      return { r: 255, g: 255, b: 255, a: 1 };
    };
    const luminance = (color) => {
      const channel = (value) => {
        const scaled = value / 255;
        return scaled <= 0.04045 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
    };
    const ratio = (a, b) => {
      const x = luminance(a);
      const y = luminance(b);
      return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
    };
    return targets.map(({ selector, property, minimum }) => {
      const el = document.querySelector(selector);
      if (!el || !el.getClientRects().length) return { selector, property, minimum, missing: true };
      const styles = getComputedStyle(el);
      const raw =
        property === "border"
          ? styles.borderTopColor
          : property === "accent"
            ? styles.accentColor
            : styles.color;
      const foreground = parse(raw);
      const bg = background(el);
      if (!foreground) {
        return {
          selector,
          property,
          minimum,
          missing: true,
          raw,
          background: getComputedStyle(el.parentElement || el).backgroundColor,
        };
      }
      return {
        selector,
        property,
        minimum,
        ratio: Math.round(ratio(foreground, bg) * 100) / 100,
        foreground: raw,
        background: `rgb(${Math.round(bg.r)}, ${Math.round(bg.g)}, ${Math.round(bg.b)})`,
      };
    });
  }, targets);
  for (const item of results) {
    assert.equal(
      item.missing,
      undefined,
      `${label}: contrast target missing ${item.selector} (${item.property}) raw=${item.raw} bg=${item.background}`,
    );
    assert.ok(
      item.ratio >= item.minimum,
      `${label}: ${item.selector} ${item.property} contrast ${item.ratio}:1 < ${item.minimum}:1 (${item.foreground} on ${item.background})`,
    );
  }
  return results;
}

async function assertMobileBounds(page) {
  const bounds = await page.evaluate(() => {
    const box = (selector) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return {
        left: rect.left,
        right: rect.right,
        width: rect.width,
        clientWidth: el.clientWidth,
        scrollWidth: el.scrollWidth,
        overflowX: getComputedStyle(el).overflowX,
      };
    };
    return {
      innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      header: box(".db-header"),
      toolbar: box(".db-view-toolbar"),
      tabs: box(".db-view-tabs"),
      actions: box(".db-view-actions"),
      board: box(".db-board"),
    };
  });
  assert.ok(
    bounds.documentScrollWidth <= bounds.innerWidth,
    `mobile page overflow ${bounds.documentScrollWidth} > ${bounds.innerWidth}`,
  );
  for (const key of ["header", "toolbar", "actions"]) {
    const box = bounds[key];
    assert.ok(box, `mobile ${key} exists`);
    assert.ok(
      box.left >= -0.5 && box.right <= bounds.innerWidth + 0.5,
      `mobile ${key} bounds ${box.left}..${box.right} within ${bounds.innerWidth}`,
    );
  }
  assert.ok(bounds.tabs, "mobile view tabs exist");
  assert.equal(bounds.tabs.overflowX, "auto", "mobile view tabs keep horizontal scrolling");
  assert.ok(
    bounds.tabs.scrollWidth > bounds.tabs.clientWidth,
    `mobile view tabs scroll ${bounds.tabs.scrollWidth} > ${bounds.tabs.clientWidth}`,
  );
  assert.ok(bounds.board, "mobile board exists");
  assert.equal(bounds.board.overflowX, "auto", "mobile board keeps horizontal scrolling");
  assert.ok(
    bounds.board.scrollWidth > bounds.board.clientWidth,
    `mobile board scrolls ${bounds.board.scrollWidth} > ${bounds.board.clientWidth}`,
  );
  assert.ok(
    bounds.board.left >= -0.5 && bounds.board.right <= bounds.innerWidth + 0.5,
    `mobile board bounds ${bounds.board.left}..${bounds.board.right} within ${bounds.innerWidth}`,
  );
}

try {
  // 1. Matrix smoke: 1440/390 × ko/en × light/dark.
  for (const width of [1440, 390]) {
    for (const lang of ["ko", "en"]) {
      for (const theme of ["light", "dark"]) {
        await scenario(`matrix ${width} ${lang} ${theme}`, async () => {
          await withPage(browser, { width, lang, theme, fixtureOptions: { koProps: lang === "ko" } }, async ({ page, fixture, helpers }) => {
            const { l, openDatabaseByName } = helpers;
            await openDatabaseByName("Roadmap");
            await l(".db-table tbody tr").waitFor();
            assert.ok((await page.locator(".db-table tbody tr").count()) > 0);
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no horizontal overflow");
            const query = fixture.queries.at(-1);
            assert.equal(query.body.lang, lang);
            assert.equal(query.body.filters, undefined);
            // Switch tabs locally and assert zero DB mutations.
            const tabs = page.locator('.db-view-tabs [role="tab"]');
            const count = await tabs.count();
            assert.ok(count >= 4, "legacy virtual views available");
            const before = fixture.mutations.length;
            await tabs.nth(1).click();
            await page.waitForTimeout(120);
            assert.equal(fixture.mutations.length, before, "switching view writes nothing");
            // Open inspector via the explicit card details control; should not mutate.
            await l(".db-card .db-card-details-btn").click();
            await l(".db-inspector").waitFor();
            assert.equal(fixture.mutations.length, before, "opening inspector writes nothing");
            await l(".db-inspector button[aria-label]").first().click();
            await page.waitForTimeout(80);
            if (width === 390) {
              const targets = await page.evaluate(() =>
                [...document.querySelectorAll(".db-toolbar-actions .btn, .db-view-tab, .db-row-menu-btn, .db-row-open-btn")]
                  .filter((el) => el.offsetWidth > 0 && el.offsetHeight > 0)
                  .map((el) => ({ cls: el.className, h: el.getBoundingClientRect().height, w: el.getBoundingClientRect().width })),
              );
              assert.ok(targets.length > 0);
              for (const target of targets) {
                assert.ok(target.h >= 44 && target.w >= 44, `touch target >=44px: ${target.cls} ${target.w}x${target.h}`);
              }
              assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "390 no page overflow");
              await page.locator(".db-view-tabs").getByRole("tab", { name: /Table|표/ }).click();
              await l(".db-table-wrap").waitFor();
              const controlGroups = [
                { sel: ".db-col-resize", label: "resize handle" },
                { sel: ".db-table input[type=checkbox]", label: "checkbox" },
                { sel: ".db-table select", label: "select" },
                { sel: ".db-cell-input", label: "text input" },
              ];
              for (const group of controlGroups) {
                const items = await page.evaluate((selector) =>
                  [...document.querySelectorAll(selector)]
                    .filter((el) => el.offsetWidth > 0 && el.offsetHeight > 0)
                    .map((el) => ({
                      tag: el.tagName,
                      cls: el.className,
                      h: el.getBoundingClientRect().height,
                      w: el.getBoundingClientRect().width,
                    })),
                  group.sel,
                );
                assert.ok(items.length > 0, `expected visible ${group.label} (${group.sel})`);
                for (const target of items) {
                  assert.ok(
                    target.h >= 44 && target.w >= 44,
                    `mobile ${group.label} target >=44px: ${target.tag}.${target.cls} ${target.w}x${target.h}`,
                  );
                }
              }
              assert.ok(
                await page.evaluate(() => {
                  const wrap = document.querySelector(".db-table-wrap");
                  return Boolean(wrap && wrap.scrollWidth > wrap.clientWidth && getComputedStyle(wrap).overflowX === "auto");
                }),
                "wide table scrolls inside its container",
              );
              assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "390 no page overflow after table");
            }
          });
        });
      }
    }
  }

  // 2. Viewer read-only: hidden New DB, zero mutations on view switch / row click, no create page.
  await scenario("viewer read-only", async () => {
    await withPage(browser, { role: "viewer", width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await helpers.openSidebar();
      assert.equal(await page.locator('#side button[aria-label="New database"]').count(), 0, "sidebar plus hidden for viewer");
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").waitFor();
      const before = fixture.mutations.length;
      const tabs = page.locator('.db-view-tabs [role="tab"]');
      await tabs.nth(1).click();
      await l(".db-board").waitFor();
      await page.waitForTimeout(150);
      assert.equal(await page.locator(".db-card-move").count(), 0, "viewer has no column move controls");
      assert.equal(await page.locator(".db-board-add-input").count(), 0, "viewer has no quick add input");
      await tabs.nth(2).click();
      await page.waitForTimeout(150);
      await l(".db-gallery-card").first().click();
      await l(".db-inspector").waitFor();
      assert.equal(fixture.mutations.length, before, "viewer interactions never write");
      assert.equal(await l(".db-inspector").locator("input,select,textarea").count(), 0, "inspector is read-only");
      assert.equal(await l(".db-inspector .db-create-page-btn").count(), 0, "viewer cannot create wiki page");
      assert.ok(await l(".db-readonly-badge").isVisible());
      assert.ok(await l(".db-readonly-notice").isVisible());
      // Command palette omits new database.
      await l("body").click({ position: { x: 5, y: 5 } });
      await page.keyboard.press("Meta+p");
      await l(".palette-dlg").waitFor();
      await l(".palette-dlg input").fill("new database");
      assert.equal(await l(".palette-dlg").getByText("New database", { exact: true }).count(), 0);
      await page.keyboard.press("Escape");
    });
  });

  // 3. Create database: real radios, description, seed toggle, lang payload.
  for (const lang of ["en", "ko"]) {
    await scenario(`create database ${lang}`, async () => {
      await withPage(browser, { width: 1440, lang, theme: lang === "en" ? "light" : "dark" }, async ({ page, fixture, helpers }) => {
        const { l } = helpers;
        await helpers.openCreateDb(lang);
        assert.equal(await page.locator(".db-create-panel input[type=radio]").count(), 3, "three native radio inputs");
        await l(".db-create-panel input[aria-label]").first().fill("Team Hub");
        const descInput = page.locator(".db-create-panel .agent-field-label input").nth(1);
        await descInput.fill("Created offline");
        await l('.db-create-panel input[type=radio][value="wiki_hub"]').check();
        assert.equal(await l('.db-create-panel input[type=radio][value="wiki_hub"]').isChecked(), true);
        await l(".db-create-panel input[type=checkbox]").uncheck();
        await l(".db-create-panel button[type=submit]").click();
        await page.waitForFunction(() => [...document.querySelectorAll(".db-title-input")].some((el) => el.value === "Team Hub"));
        const req = fixture.mutations.find((m) => m.method === "POST" && m.path === "/api/databases");
        assert.ok(req, "POST /api/databases sent");
        assert.equal(req.body.lang, lang);
        assert.equal(req.body.template, "wiki_hub");
        assert.equal(req.body.seed_samples, false);
        assert.equal(req.body.create_pages, true);
        assert.equal(req.body.description, "Created offline");
        const created = [...fixture.dbs.values()].find((db) => db.name === "Team Hub");
        assert.ok(created, "created db stored");
        assert.equal(created.rows.length, 0, "seed toggle disabled samples");
        await l(".db-state-empty").waitFor();
      });
    });
  }

  // 3b. Committed database POST guard and GET-only recovery.
  await scenario("create database committed post guard and get-only recovery", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l } = helpers;
      await helpers.openDatabaseByName("Roadmap");
      await l(".db-view-tabs").getByRole("tab", { name: "Board" }).click();
      const oldNotes = Promise.withResolvers();
      const notesStarted = page.waitForRequest("**/api/notes");
      await page.route("**/api/notes", async (route) => {
        await oldNotes.promise;
        return route.fallback();
      }, { times: 1 });
      const dbList = page.waitForResponse("**/api/databases?*");
      await l('.db-card[data-row-id="r1"] a.db-card-title').click();
      const oldRequest = await notesStarted;
      await (await dbList).finished();
      const origServe = fixture.serve;
      let postCount = 0;
      let notesGets = 0;
      let failedNotes = 0;
      let failNextNotes = false;
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (req.method() === "POST" && url.pathname === "/api/databases") {
          postCount += 1;
          failNextNotes = true;
        }
        if (req.method() === "GET" && url.pathname === "/api/notes") {
          notesGets += 1;
          if (failNextNotes && failedNotes === 0) {
            failedNotes += 1;
            failNextNotes = false;
            return route.fulfill({ status: 503, json: { detail: "Pages refresh unavailable" } });
          }
        }
        return origServe(route);
      };
      await helpers.openCreateDb("en");
      await l(".db-create-panel input[aria-label]").first().fill("Committed DB");
      await l(".db-create-panel button[type=submit]").click();
      await l(".db-create-panel").waitFor({ state: "hidden" });
      await l(".pages-group .db-sidebar-error").waitFor();
      assert.equal(postCount, 1, "single POST");
      assert.ok((await l(".pages-group .db-sidebar-error").textContent()).includes("Could not refresh pages"));
      assert.equal(
        await page.locator("#side .nav-compact-list .pinned-page").filter({ hasText: "Committed DB" }).count(),
        1,
        "committed database summary upserted before follow-up GETs",
      );
      const created = [...fixture.dbs.values()].find((db) => db.name === "Committed DB");
      assert.ok(created, "created database persisted in fixture");
      assert.equal(created.rows.length, 2, "tasks samples seeded");
      assert.ok(created.rows.every((row) => row.note_id && fixture.notes.has(row.note_id)), "sample rows linked to pages");
      await page.waitForFunction(() => document.querySelector(".db-title-input")?.value === "Committed DB");
      const postsBefore = fixture.mutations.filter((m) => m.method === "POST" && m.path === "/api/databases").length;
      const retry = l(".pages-group .db-sidebar-error button");
      assert.equal(await retry.isDisabled(), false, "current failure enables retry");
      const notesBefore = notesGets;
      const notesRetry = page.waitForResponse(
        (res) => new URL(res.url()).pathname === "/api/notes" && res.request().method() === "GET",
      );
      await retry.click();
      await notesRetry;
      await l(".pages-group .db-sidebar-error").waitFor({ state: "hidden" });
      assert.equal(notesGets, notesBefore + 1, "retry sends one GET /api/notes");
      assert.equal(
        fixture.mutations.filter((m) => m.method === "POST" && m.path === "/api/databases").length,
        postsBefore,
        "retry never repeats POST /api/databases",
      );
      await page.locator("#side .pages-group .doc").filter({ hasText: "Sample task" }).waitFor();
      oldNotes.resolve();
      await (await oldRequest.response()).finished();
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(
        await page.locator("#side .nav-compact-list .pinned-page").filter({ hasText: "Committed DB" }).count(),
        1,
        "an older general refresh cannot remove the committed summary",
      );
      assert.equal(postCount, 1);
      // Detail GET failure also recovers with GET-only retry and no duplicate POST.
      let failNextDetail = false;
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (req.method() === "POST" && url.pathname === "/api/databases") failNextDetail = true;
        if (
          req.method() === "GET" &&
          failNextDetail &&
          url.pathname.startsWith("/api/databases/") &&
          !url.pathname.endsWith("/query")
        ) {
          failNextDetail = false;
          return route.fulfill({ status: 503, json: { detail: "Detail unavailable" } });
        }
        return origServe(route);
      };
      const postsBeforeSecond = fixture.mutations.filter((m) => m.method === "POST" && m.path === "/api/databases").length;
      await helpers.openCreateDb("en");
      await l(".db-create-panel input[aria-label]").first().fill("Detail Recovery DB");
      await l(".db-create-panel button[type=submit]").click();
      await l(".db-create-panel").waitFor({ state: "hidden" });
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent?.includes("could not be opened"));
      await l("#toast button.btn").click();
      await page.waitForFunction(() => document.querySelector(".db-title-input")?.value === "Detail Recovery DB");
      assert.equal(
        fixture.mutations.filter((m) => m.method === "POST" && m.path === "/api/databases").length,
        postsBeforeSecond + 1,
        "detail recovery never repeats the committed POST",
      );
    });
  });

  // 3c. Notes refresh token races: stale finally, stale success, and current recovery.
  await scenario("notes refresh stale finally and error recovery", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      const origServe = fixture.serve;
      const noteGates = [];
      function holdNextNotes() {
        const gate = {};
        gate.started = new Promise((resolve) => {
          gate.markStarted = resolve;
        });
        gate.released = new Promise((resolve) => {
          gate.release = resolve;
        });
        noteGates.push(gate);
        return gate;
      }
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (req.method() === "GET" && url.pathname === "/api/notes" && noteGates.length > 0) {
          const gate = noteGates.shift();
          gate.markStarted();
          const mode = await gate.released;
          if (mode === "fail") {
            return route.fulfill({ status: 503, json: { detail: "Notes unavailable" } });
          }
        }
        return origServe(route);
      };
      const gate1 = holdNextNotes();
      const gate2 = holdNextNotes();
      const addButton = l(".db-toolbar-actions .btn.pri");
      await addButton.click();
      await gate1.started;
      await addButton.click();
      await gate2.started;
      await page.waitForFunction(() => document.querySelector(".pages-group")?.getAttribute("aria-busy") === "true");
      gate2.release("fail");
      await l(".pages-group .db-sidebar-error").waitFor();
      assert.ok((await l(".pages-group .db-sidebar-error").textContent()).includes("Notes unavailable"));
      await page.waitForFunction(() => !document.querySelector('.pages-group[aria-busy="true"]'));
      assert.equal(await l(".pages-group .db-sidebar-error button").isDisabled(), false);
      gate1.release("success");
      await page.waitForTimeout(200);
      assert.equal(await l(".pages-group .db-sidebar-error").count(), 1, "stale success keeps current error");
      assert.equal(await l(".pages-group .db-sidebar-error button").isDisabled(), false, "stale finally ignores busy reset");
      const mutationsBeforeRetry = fixture.mutations.length;
      const retryNotes = page.waitForResponse(
        (res) => new URL(res.url()).pathname === "/api/notes" && res.request().method() === "GET",
      );
      await l(".pages-group .db-sidebar-error button").click();
      await retryNotes;
      await l(".pages-group .db-sidebar-error").waitFor({ state: "hidden" });
      assert.equal(await l(".pages-group").getAttribute("aria-busy"), null);
      assert.equal(fixture.mutations.length, mutationsBeforeRetry, "notes retry performs GET only");
    });
  });

  // 3d. Notes refresh workspace reset and competing focus write races.
  await scenario("notes refresh workspace reset and competing focus write", async () => {
    await withPage(
      browser,
      { width: 1440, lang: "en", theme: "light", fixtureOptions: { extraWorkspace: true } },
      async ({ page, fixture, helpers }) => {
        const { l, openDatabaseByName } = helpers;
        await openDatabaseByName("Roadmap");
        await l(".db-table tbody tr").first().waitFor();
        const origServe = fixture.serve;
        const noteGates = [];
        function holdNextNotes() {
          const gate = {};
          gate.started = new Promise((resolve) => {
            gate.markStarted = resolve;
          });
          gate.released = new Promise((resolve) => {
            gate.release = resolve;
          });
          noteGates.push(gate);
          return gate;
        }
        fixture.serve = async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (req.method() === "GET" && url.pathname === "/api/notes" && noteGates.length > 0) {
            const gate = noteGates.shift();
            gate.markStarted();
            const mode = await gate.released;
            if (mode === "fail") {
              return route.fulfill({ status: 503, json: { detail: "Notes unavailable" } });
            }
          }
          return origServe(route);
        };
        const gate1 = holdNextNotes();
        await l(".db-toolbar-actions .btn.pri").click();
        await gate1.started;
        await page.locator(".account:visible").first().click();
        await l(".account-menu").waitFor();
        await page.locator(".account-menu .ws-item").filter({ hasText: "Beta" }).click();
        await page.waitForFunction(() => localStorage.getItem("graphstead-workspace") === "w2");
        gate1.release("fail");
        await page.waitForTimeout(200);
        assert.equal(await l(".pages-group .db-sidebar-error").count(), 0, "stale workspace error ignored");
        assert.equal(await l(".pages-group").getAttribute("aria-busy"), null, "reset clears busy");
        await openDatabaseByName("Roadmap");
        await l(".db-table tbody tr").first().waitFor();
        const gate2 = holdNextNotes();
        await l(".db-toolbar-actions .btn.pri").click();
        await gate2.started;
        const focusNotes = page.waitForResponse(
          (res) => new URL(res.url()).pathname === "/api/notes" && res.request().method() === "GET",
        );
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await focusNotes;
        await page.waitForFunction(() => !document.querySelector('.pages-group[aria-busy="true"]'));
        gate2.release("fail");
        await page.waitForTimeout(200);
        assert.equal(await l(".pages-group .db-sidebar-error").count(), 0, "stale failure after competing write ignored");
        assert.equal(await l(".pages-group").getAttribute("aria-busy"), null);
      },
    );
  });

  for (const race of ["retry navigation", "notes 503", "detail 503"]) {
    await scenario(`competing focus refresh during ${race}`, async () => {
      await withPage(browser, {}, async ({ page, fixture, helpers }) => {
        const { l, openDatabaseByName } = helpers;
        await openDatabaseByName("Roadmap");
        const notes = "**/api/notes";
        const retry = l(".pages-group .db-sidebar-error button");
        const linked = page.locator("#side .pages-group .doc").filter({ hasText: "Untitled item" });
        const unavailable = (route) => route.fulfill({ status: 503, json: { detail: "Unavailable" } });
        const add = l(".db-toolbar-actions .btn.pri");
        if (race === "retry navigation") {
          await page.route(notes, unavailable, { times: 1 });
          await add.click();
          await retry.waitFor();
        }
        const held = Promise.withResolvers();
        const focus = Promise.withResolvers();
        const serve = fixture.serve;
        let reads = 0;
        fixture.serve = async (route) => {
          const req = route.request();
          const path = new URL(req.url()).pathname;
          if (req.method() === "GET" && path === "/api/notes") {
            const current = ++reads;
            if (current === 1) await held.promise;
            if (current === 2) {
              await focus.promise;
              if (race === "notes 503") return unavailable(route);
            }
          }
          if (race === "detail 503" && path === "/api/notes/a") return unavailable(route);
          return serve(route);
        };
        const started = page.waitForRequest(notes);
        await (race === "retry navigation" ? retry : add).click();
        const older = await started;
        const mutations = fixture.mutations.length;
        const focused = page.waitForRequest(notes);
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        const newer = await focused;
        if (race === "retry navigation") {
          await openDatabaseByName("Big table");
          await page.waitForFunction(() => document.querySelector(".db-title-input")?.value === "Big table");
          assert.equal(await retry.isDisabled(), true);
        }
        const detail = race === "detail 503" ? page.waitForResponse("**/api/notes/a") : null;
        focus.resolve();
        assert.equal((await newer.response()).status(), race === "notes 503" ? 503 : 200);
        if (detail) assert.equal((await detail).status(), 503);
        held.resolve();
        await (await older.response()).finished();
        if (race === "notes 503") {
          await retry.waitFor();
          assert.equal(await retry.isEnabled(), true);
          const recovery = page.waitForResponse(notes);
          await retry.click();
          assert.equal((await recovery).request().method(), "GET");
        }
        await linked.waitFor();
        assert.notEqual(await l(".pages-group").getAttribute("aria-busy"), "true");
        assert.equal(await retry.count(), 0);
        assert.equal(fixture.mutations.length, mutations, "recovery never repeats the mutation");
      });
    });
  }

  for (const endpoint of ["status", "organization/settings"]) {
    await scenario(`general refresh settles pages before ${endpoint} 503`, async () => {
      await withPage(browser, {}, async ({ page, fixture, helpers }) => {
        const { l, openDatabaseByName } = helpers;
        await openDatabaseByName("Roadmap");
        await l(".db-view-tabs").getByRole("tab", { name: "Board" }).click();
        const held = Promise.withResolvers();
        const unrelated = Promise.withResolvers();
        const serve = fixture.serve;
        let reads = 0;
        fixture.serve = async (route) => {
          const path = new URL(route.request().url()).pathname;
          if (path === "/api/notes" && ++reads === 1) await held.promise;
          if (path === `/api/${endpoint}`) {
            await unrelated.promise;
            return route.fulfill({ status: 503, json: { detail: "Core read unavailable" } });
          }
          return serve(route);
        };
        const quick = l('.db-board-col[data-column="Todo"] .db-board-add-input');
        await quick.fill("New linked task");
        const started = page.waitForRequest("**/api/notes");
        await quick.press("Enter");
        const older = await started;
        await l('.pages-group[aria-busy="true"]').waitFor();
        const core = page.waitForRequest(`**/api/${endpoint}`);
        const notes = page.waitForResponse("**/api/notes");
        await l('.db-card[data-row-id="r1"] a.db-card-title').click();
        const request = await core;
        assert.equal((await notes).status(), 200);
        const linked = page.locator("#side .pages-group .doc").filter({ hasText: "New linked task" });
        await linked.waitFor();
        assert.notEqual(await l(".pages-group").getAttribute("aria-busy"), "true");
        unrelated.resolve();
        assert.equal((await request.response()).status(), 503);
        await page.getByText("Core read unavailable", { exact: false }).first().waitFor();
        held.resolve();
        await (await older.response()).finished();
        assert.equal(reads, 2, "one post-add read and one general read");
        assert.equal(await linked.count(), 1);
        assert.equal(await l(".pages-group .db-sidebar-error").count(), 0);
        assert.notEqual(await l(".pages-group").getAttribute("aria-busy"), "true");
      });
    });
  }

  // 3e. Starter views, default-first tabs, and distinct table/gallery empty states.
  for (const lang of ["en", "ko"]) {
    for (const width of [1440, 390]) {
      await scenario(`starter views and empty states ${lang} ${width}`, async () => {
        await withPage(browser, { width, lang, theme: "light" }, async ({ page, helpers }) => {
          const { l } = helpers;
          const copy =
            lang === "en"
              ? {
                  table: "Table",
                  galleryEmpty: "No cards in this gallery",
                  tableEmpty: "No rows in this table",
                  tasks: "Tasks DB",
                  wiki: "Wiki DB",
                  blank: "Blank DB",
                  expectedTasksCards: 2,
                }
              : {
                  table: "표",
                  galleryEmpty: "이 갤러리에 아직 카드가 없습니다",
                  tableEmpty: "이 표에 아직 행이 없습니다",
                  tasks: "작업 DB",
                  wiki: "위키 DB",
                  blank: "빈 DB",
                  expectedTasksCards: 1,
                };
          async function closeDrawer() {
            if (width !== 390) return;
            const drawer = page.locator(".drawer");
            if (await drawer.isVisible().catch(() => false)) {
              await page.keyboard.press("Escape");
              await drawer.waitFor({ state: "hidden" });
            }
          }
          async function createDb(name, template, seed) {
            await helpers.openCreateDb(lang);
            await l(".db-create-panel input[aria-label]").first().fill(name);
            await l(`.db-create-panel input[type=radio][value="${template}"]`).check();
            const seedInput = l(".db-create-panel input[type=checkbox]");
            if (seed) await seedInput.check();
            else await seedInput.uncheck();
            const requestPromise = page.waitForRequest(
              (req) => req.method() === "POST" && new URL(req.url()).pathname === "/api/databases",
            );
            await l(".db-create-panel button[type=submit]").click();
            const request = await requestPromise;
            assert.equal(request.postDataJSON().template, template);
            assert.equal(request.postDataJSON().create_pages, true);
            await l(".db-create-panel").waitFor({ state: "hidden" });
            await page.waitForFunction(
              (expected) => document.querySelector(".db-title-input")?.value === expected,
              name,
            );
            await closeDrawer();
          }
          await createDb(copy.blank, "blank", true);
          await l(".db-state-empty").waitFor();
          assert.equal(
            await l(".db-view-tabs [role=tab]").first().getAttribute("data-view-kind"),
            "table",
          );
          assert.equal(await l(".db-view-tabs [role=tab]").first().getAttribute("aria-selected"), "true");
          assert.ok((await l(".db-state-empty").textContent()).includes(copy.tableEmpty));
          await l(".db-state-empty .btn.pri").click();
          await l(".db-table tbody tr").first().waitFor();
          assert.equal(await page.locator(".db-table th[data-prop]").count(), 0, "blank table shows title-only column");
          await createDb(copy.wiki, "wiki_hub", false);
          await l(".db-state-empty").waitFor();
          assert.equal(
            await l(".db-view-tabs [role=tab]").first().getAttribute("data-view-kind"),
            "gallery",
          );
          assert.equal(await l(".db-view-tabs [role=tab]").first().getAttribute("aria-selected"), "true");
          const galleryEmptyText = await l(".db-state-empty").textContent();
          assert.ok(galleryEmptyText.includes(copy.galleryEmpty));
          assert.equal(galleryEmptyText.includes(copy.tableEmpty), false);
          await l(".db-view-tabs").getByRole("tab", { name: copy.table }).click();
          await l(".db-state-empty").waitFor();
          const tableEmptyText = await l(".db-state-empty").textContent();
          assert.ok(tableEmptyText.includes(copy.tableEmpty));
          assert.notEqual(tableEmptyText, galleryEmptyText, "gallery and table empty states are distinct");
          await createDb(copy.tasks, "tasks", true);
          await l(".db-board").waitFor();
          assert.equal(
            await l(".db-view-tabs [role=tab]").first().getAttribute("data-view-kind"),
            "board",
          );
          assert.equal(await l(".db-view-tabs [role=tab]").first().getAttribute("aria-selected"), "true");
          await page.waitForFunction(
            (count) => document.querySelectorAll(".db-card").length === count,
            copy.expectedTasksCards,
          );
          assert.equal(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
            true,
            "no horizontal overflow",
          );
        });
      });
    }
  }

  // 3f. Title boundary validation on add and legacy duplicate preflight.
  await scenario("title boundary duplicate and add preflight", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      fixture.row("db1", "r2").title = "a".repeat(180);
      fixture.row("db1", "r3").title = "b".repeat(190);
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      const rowsBefore = fixture.db("db1").rows.length;
      const dupBefore = fixture.mutations.filter((m) => m.path.endsWith("/duplicate")).length;
      await page.locator('tr[data-row-id="r3"] .db-row-menu-btn').click();
      await page.locator(".db-row-menu").getByText("Duplicate row", { exact: true }).click();
      await l(".db-save-state.rejected").waitFor();
      assert.ok((await l(".db-save-state.rejected").textContent()).includes("180 characters or fewer"));
      assert.equal(
        fixture.mutations.filter((m) => m.path.endsWith("/duplicate")).length,
        dupBefore,
        "legacy duplicate sends zero POST",
      );
      assert.equal(fixture.db("db1").rows.length, rowsBefore);
      const dupNotes = page.waitForResponse(
        (res) => new URL(res.url()).pathname === "/api/notes" && res.request().method() === "GET",
      );
      await page.locator('tr[data-row-id="r2"] .db-row-menu-btn').click();
      await page.locator(".db-row-menu").getByText("Duplicate row", { exact: true }).click();
      await page.waitForFunction(
        (count) => document.querySelectorAll(".db-table tbody tr").length === count + 1,
        rowsBefore,
      );
      await dupNotes;
      const dupReq = fixture.mutations.filter((m) => m.path.endsWith("/rows/r2/duplicate")).at(-1);
      assert.ok(dupReq);
      assert.equal(dupReq.body.create_page, true);
      const dupRow = fixture.db("db1").rows.find((item) => item.title === "a".repeat(180) && item.id !== "r2");
      assert.ok(dupRow?.note_id, "180-character duplicate linked to page");
      assert.equal(fixture.notes.get(dupRow.note_id)?.title, "a".repeat(180));
      await page.locator(".db-view-tabs").getByRole("tab", { name: "Board" }).click();
      await l(".db-board").waitFor();
      await page.waitForFunction(() => document.querySelectorAll(".db-card").length === 7);
      const addCountBefore = fixture.mutations.filter(
        (m) => m.method === "POST" && /\/rows$/.test(m.path),
      ).length;
      const quick = l('.db-board-col[data-column="Todo"] .db-board-add-input');
      await quick.fill("z".repeat(181));
      await quick.press("Enter");
      await l(".db-board-add-form .db-inline-error").waitFor();
      assert.ok((await l(".db-board-add-form .db-inline-error").textContent()).includes("180 characters or fewer"));
      assert.equal(
        fixture.mutations.filter((m) => m.method === "POST" && /\/rows$/.test(m.path)).length,
        addCountBefore,
        "181-character add sends zero POST",
      );
      const addNotes = page.waitForResponse(
        (res) => new URL(res.url()).pathname === "/api/notes" && res.request().method() === "GET",
      );
      await quick.fill("z".repeat(180));
      await quick.press("Enter");
      await page.waitForFunction(() => document.querySelectorAll(".db-card").length === 8);
      await addNotes;
      const addReq = fixture.mutations.filter((m) => m.method === "POST" && /\/rows$/.test(m.path)).at(-1);
      assert.equal(addReq.body.title.length, 180);
      assert.equal(addReq.body.create_page, true);
      const addedRow = fixture.db("db1").rows.find((item) => item.title === "z".repeat(180));
      assert.ok(addedRow?.note_id, "180-character added row linked to page");
    });
  });

  // 3g. Older focus notes GET cannot overwrite a newly linked sidebar note.
  await scenario("older focus notes GET cannot overwrite linked row refresh", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      const origServe = fixture.serve;
      let holdFocus = false;
      let stalePayload = null;
      let markStarted;
      const started = new Promise((resolve) => {
        markStarted = resolve;
      });
      let release;
      const held = new Promise((resolve) => {
        release = resolve;
      });
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (holdFocus && req.method() === "GET" && url.pathname === "/api/notes") {
          holdFocus = false;
          stalePayload = [...fixture.notes.values()].map((note) => ({
            id: note.id,
            workspace_id: note.workspace_id,
            title: note.title,
            rev: note.rev,
            indexed: note.indexed,
            updated: note.updated,
            icon: note.icon,
            cover: note.cover,
          }));
          markStarted();
          await held;
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify(stalePayload),
          });
        }
        return origServe(route);
      };
      holdFocus = true;
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await started;
      const notesRefresh = page.waitForResponse(
        (res) => new URL(res.url()).pathname === "/api/notes" && res.request().method() === "GET",
      );
      await l(".db-toolbar-actions .btn.pri").click();
      await notesRefresh;
      const linkedTitle = "Untitled item";
      await page.locator("#side .pages-group .doc").filter({ hasText: linkedTitle }).waitFor();
      assert.ok(fixture.notes.size > 2, "linked page created");
      const detailDone = page.waitForResponse(
        (res) => new URL(res.url()).pathname === "/api/notes/a" && res.request().method() === "GET",
      );
      release();
      await detailDone;
      await page.waitForTimeout(150);
      assert.equal(
        await page.locator("#side .pages-group .doc").filter({ hasText: linkedTitle }).count(),
        1,
        "newly linked sidebar note survives stale focus GET",
      );
      assert.ok(
        Array.isArray(stalePayload) && !stalePayload.some((note) => note.title === linkedTitle),
        "held focus payload was stale",
      );
      fixture.serve = origServe;
    });
  });

  // 3g2. Stale focus read resolving while the newer linked refresh is still busy.
  await scenario("stale focus notes GET cannot clear busy or overwrite newer refresh", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      const origServe = fixture.serve;
      let focusStartedResolve;
      const focusStarted = new Promise((resolve) => {
        focusStartedResolve = resolve;
      });
      let focusRelease;
      const focusHeld = new Promise((resolve) => {
        focusRelease = resolve;
      });
      let refreshStartedResolve;
      const refreshStarted = new Promise((resolve) => {
        refreshStartedResolve = resolve;
      });
      let refreshRelease;
      const refreshHeld = new Promise((resolve) => {
        refreshRelease = resolve;
      });
      let focusCaptured = false;
      let refreshCaptured = false;
      let stalePayload = null;
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (req.method() === "GET" && url.pathname === "/api/notes") {
          if (!focusCaptured) {
            focusCaptured = true;
            stalePayload = [...fixture.notes.values()].map((note) => ({
              id: note.id,
              workspace_id: note.workspace_id,
              title: note.title,
              rev: note.rev,
              indexed: note.indexed,
              updated: note.updated,
              icon: note.icon,
              cover: note.cover,
            }));
            focusStartedResolve();
            await focusHeld;
            return route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify(stalePayload),
            });
          }
          if (!refreshCaptured) {
            refreshCaptured = true;
            refreshStartedResolve();
            await refreshHeld;
          }
        }
        return origServe(route);
      };
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await focusStarted;
      const linkedTitle = "Untitled item";
      await l(".db-toolbar-actions .btn.pri").click();
      await refreshStarted;
      await page.waitForFunction(() => document.querySelector(".pages-group")?.getAttribute("aria-busy") === "true");
      const detailDone = page.waitForResponse(
        (res) => new URL(res.url()).pathname === "/api/notes/a" && res.request().method() === "GET",
      );
      focusRelease();
      await detailDone;
      await page.waitForTimeout(150);
      assert.equal(
        await l(".pages-group").getAttribute("aria-busy"),
        "true",
        "stale focus completion leaves newer busy state intact",
      );
      assert.equal(
        await page.locator("#side .pages-group .doc").filter({ hasText: linkedTitle }).count(),
        0,
        "stale focus payload not applied",
      );
      refreshRelease();
      await page.locator("#side .pages-group .doc").filter({ hasText: linkedTitle }).waitFor();
      await page.waitForFunction(() => !document.querySelector('.pages-group[aria-busy="true"]'));
      assert.ok(
        Array.isArray(stalePayload) && !stalePayload.some((note) => note.title === linkedTitle),
        "held focus payload was stale",
      );
      fixture.serve = origServe;
    });
  });

  // 3h. Delayed add/duplicate must not trigger notes GET in the next workspace or after clear.
  await scenario("delayed add and duplicate never refresh notes in next workspace", async () => {
    await withPage(
      browser,
      { width: 1440, lang: "en", theme: "light", fixtureOptions: { extraWorkspace: true } },
      async ({ page, fixture, helpers }) => {
        const { l, openDatabaseByName } = helpers;
        await openDatabaseByName("Roadmap");
        await l(".db-table tbody tr").first().waitFor();
        const origServe = fixture.serve;
        let noteGets = 0;
        let heldRequest = null;
        fixture.serve = async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (req.method() === "GET" && url.pathname === "/api/notes") noteGets += 1;
          if (
            heldRequest &&
            req.method() === heldRequest.method &&
            url.pathname === heldRequest.path
          ) {
            const held = heldRequest;
            heldRequest = null;
            held.markStarted();
            await held.released;
          }
          return origServe(route);
        };
        function holdRequest(method, path) {
          const held = { method, path };
          held.started = new Promise((resolve) => {
            held.markStarted = resolve;
          });
          held.released = new Promise((resolve) => {
            held.release = resolve;
          });
          heldRequest = held;
          return held;
        }
        async function switchWorkspace(name) {
          await page.locator(".account:visible").first().click();
          await l(".account-menu").waitFor();
          const notesRefresh = page.waitForResponse(
            (res) => new URL(res.url()).pathname === "/api/notes" && res.request().method() === "GET",
          );
          await page.locator(".account-menu .ws-item").filter({ hasText: name }).click();
          await notesRefresh;
          await page.waitForFunction(
            (ws) => localStorage.getItem("graphstead-workspace") === ws,
            name === "Beta" ? "w2" : "w",
          );
          await page.waitForTimeout(100);
        }
        const addHold = holdRequest("POST", "/api/databases/db1/rows");
        await l(".db-toolbar-actions .btn.pri").click();
        await addHold.started;
        await switchWorkspace("Beta");
        const notesAfterSwitch = noteGets;
        addHold.release();
        await page.waitForTimeout(250);
        assert.equal(noteGets, notesAfterSwitch, "delayed add does not trigger notes GET in next workspace");
        await switchWorkspace("Alpha");
        await openDatabaseByName("Roadmap");
        await l(".db-table tbody tr").first().waitFor();
        const dupHold = holdRequest("POST", "/api/databases/db1/rows/r1/duplicate");
        await page.locator('tr[data-row-id="r1"] .db-row-menu-btn').click();
        await page.locator(".db-row-menu").getByText("Duplicate row", { exact: true }).click();
        await dupHold.started;
        await switchWorkspace("Beta");
        const notesAfterDupSwitch = noteGets;
        dupHold.release();
        await page.waitForTimeout(250);
        assert.equal(
          noteGets,
          notesAfterDupSwitch,
          "delayed duplicate does not trigger notes GET in next workspace",
        );
        assert.equal(await page.evaluate(() => localStorage.getItem("graphstead-workspace")), "w2");
        // Switching while the post-add detail GET is pending also never refreshes the next workspace.
        await switchWorkspace("Alpha");
        await openDatabaseByName("Roadmap");
        await l(".db-table tbody tr").first().waitFor();
        const detailHold = holdRequest("GET", "/api/databases/db1");
        await l(".db-toolbar-actions .btn.pri").click();
        await detailHold.started;
        await switchWorkspace("Beta");
        const notesAfterDetailSwitch = noteGets;
        detailHold.release();
        await page.waitForTimeout(250);
        assert.equal(
          noteGets,
          notesAfterDetailSwitch,
          "delayed detail GET does not trigger notes GET in next workspace",
        );
        // Clearing context by signing out while the detail GET is pending is also guarded.
        await switchWorkspace("Alpha");
        await openDatabaseByName("Roadmap");
        await l(".db-table tbody tr").first().waitFor();
        const clearHold = holdRequest("GET", "/api/databases/db1");
        await l(".db-toolbar-actions .btn.pri").click();
        await clearHold.started;
        await page.locator(".account:visible").first().click();
        await l(".account-menu").waitFor();
        await page.locator(".account-menu").getByText("Sign out", { exact: true }).click();
        await page.waitForFunction(() => localStorage.getItem("graphstead-workspace") === null);
        await page.waitForTimeout(100);
        const notesAfterClear = noteGets;
        clearHold.release();
        await page.waitForTimeout(250);
        assert.equal(noteGets, notesAfterClear, "cleared context does not trigger notes GET");
      },
    );
  });

  // 3i. Quick-add re-enables once the row POST succeeds while notes GET is held.
  await scenario("quick add re-enables while notes refresh is held", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      await page.locator(".db-view-tabs").getByRole("tab", { name: "Board" }).click();
      await l(".db-board").waitFor();
      await page.waitForFunction(() => document.querySelectorAll(".db-card").length === 6);
      const origServe = fixture.serve;
      let markStarted;
      const started = new Promise((resolve) => {
        markStarted = resolve;
      });
      let release;
      const held = new Promise((resolve) => {
        release = resolve;
      });
      let heldOnce = false;
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (!heldOnce && req.method() === "GET" && url.pathname === "/api/notes") {
          heldOnce = true;
          markStarted();
          await held;
        }
        return origServe(route);
      };
      const rowPostsBefore = fixture.mutations.filter(
        (m) => m.method === "POST" && /\/rows$/.test(m.path),
      ).length;
      const quick = l('.db-board-col[data-column="Todo"] .db-board-add-input');
      await quick.fill("Quick add held");
      await quick.press("Enter");
      await started;
      assert.equal(
        fixture.mutations.filter((m) => m.method === "POST" && /\/rows$/.test(m.path)).length,
        rowPostsBefore + 1,
        "quick-add row POST completed",
      );
      await page.waitForFunction(() => {
        const input = document.querySelector('.db-board-col[data-column="Todo"] .db-board-add-input');
        return Boolean(input && !input.disabled && input.value === "");
      });
      assert.equal(await quick.isDisabled(), false, "quick-add input re-enabled while notes GET is held");
      assert.equal(await page.locator(".db-card").filter({ hasText: "Quick add held" }).count(), 1);
      release();
      await page.locator("#side .pages-group .doc").filter({ hasText: "Quick add held" }).waitFor();
      // A failed background notes GET keeps quick-add ready and recovers with GET only.
      let failOnce = true;
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (failOnce && req.method() === "GET" && url.pathname === "/api/notes") {
          failOnce = false;
          return route.fulfill({ status: 503, json: { detail: "Quick notes unavailable" } });
        }
        return origServe(route);
      };
      const postsBeforeFailure = fixture.mutations.filter(
        (m) => m.method === "POST" && /\/rows$/.test(m.path),
      ).length;
      await quick.fill("Quick add failure");
      await quick.press("Enter");
      await l(".pages-group .db-sidebar-error").waitFor();
      assert.ok((await l(".pages-group .db-sidebar-error").textContent()).includes("Quick notes unavailable"));
      await page.waitForFunction(() => {
        const input = document.querySelector('.db-board-col[data-column="Todo"] .db-board-add-input');
        return Boolean(input && !input.disabled && input.value === "");
      });
      assert.equal(
        fixture.mutations.filter((m) => m.method === "POST" && /\/rows$/.test(m.path)).length,
        postsBeforeFailure + 1,
      );
      const retryNotes = page.waitForResponse(
        (res) => new URL(res.url()).pathname === "/api/notes" && res.request().method() === "GET",
      );
      await l(".pages-group .db-sidebar-error button").click();
      await retryNotes;
      await l(".pages-group .db-sidebar-error").waitFor({ state: "hidden" });
      assert.equal(
        fixture.mutations.filter((m) => m.method === "POST" && /\/rows$/.test(m.path)).length,
        postsBeforeFailure + 1,
        "quick-add notes retry is GET-only",
      );
      await page.locator("#side .pages-group .doc").filter({ hasText: "Quick add failure" }).waitFor();
      fixture.serve = origServe;
    });
  });

  // 4. Delete DB confirmation with revision body and 409 error handling.
  await scenario("delete database confirmation and 409 handling", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Big table");
      await l(".db-table tbody tr").first().waitFor();
      const db = fixture.db("db2");
      // Force a stale confirmation first.
      db.rev += 7;
      await l(".db-header-actions .btn.icon").click();
      await l(".pop").getByText("Delete database").click();
      await l(".db-confirm-dlg").waitFor();
      await l(".db-confirm-dlg [data-confirm-action]").click();
      await l(".db-confirm-dlg .db-inline-error").waitFor();
      assert.ok((await l(".db-confirm-dlg .db-inline-error").textContent()).length > 0);
      assert.ok(fixture.dbs.has("db2"), "failed delete keeps database");
      await l(".db-confirm-dlg").getByText("Cancel", { exact: true }).click();
      await l(".db-confirm-dlg").waitFor({ state: "hidden" });
      // Reload fresh, then delete successfully.
      await page.reload();
      await l("#note-title").waitFor();
      await openDatabaseByName("Big table");
      await l(".db-table tbody tr").first().waitFor();
      const fresh = fixture.db("db2");
      const before = { rev: fresh.rev, content_rev: fresh.content_rev };
      await l(".db-header-actions .btn.icon").click();
      await l(".pop").getByText("Delete database").click();
      await l(".db-confirm-dlg").waitFor();
      await l(".db-confirm-dlg [data-confirm-action]").click();
      await page.waitForFunction(() => !document.querySelector(".db-shell"));
      const del = fixture.mutations.filter((m) => m.path === "/api/databases/db2" && m.method === "DELETE").at(-1);
      assert.deepEqual(del.body, { expected_rev: before.rev, expected_content_rev: before.content_rev });
      assert.equal(fixture.dbs.has("db2"), false);
      await page.locator(".pinned-page").filter({ hasText: "Big table" }).waitFor({ state: "detached" });
    });
  });

  // 5. Table controlled edit, failed PUT retains draft + retry, 409 conflict banner + reload/discard.
  await scenario("table controlled edits failure retry and conflict", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      const row = fixture.row("db1", "r1");
      const origServe = fixture.serve;
      let detailDoneSeq = 0;
      let statusPutDone = false;
      let statusPutDetailSeq = 0;
      let lastQueryAfterDetailSeq = 0;
      let phase = "init";
      let conflictDetailDone = false;
      let conflictQueryDone = false;
      let reloadDetailDone = false;
      let reloadQueryDone = false;
      const waitCond = async (pred, label) => {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          if (pred()) return;
          await page.waitForTimeout(20);
        }
        assert.ok(pred(), label);
      };
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        const method = req.method();
        const isDetailGet = url.pathname === "/api/databases/db1" && method === "GET";
        const isQueryPost = url.pathname === "/api/databases/db1/query" && method === "POST";
        const isRowPut = url.pathname === "/api/databases/db1/rows/r1" && method === "PUT";
        let isStatusDonePut = false;
        if (isRowPut) {
          try {
            const parsed = req.postDataJSON();
            isStatusDonePut = parsed?.values?.status === "Done";
          } catch {}
        }
        const reqPhase = phase;
        const queryStartedAfterDetail = isQueryPost ? detailDoneSeq : 0;
        const queryStartedAfterConflictDetail = isQueryPost && conflictDetailDone;
        const queryStartedAfterReloadDetail = isQueryPost && reloadDetailDone;
        const res = await origServe(route);
        if (isStatusDonePut) {
          statusPutDone = true;
          statusPutDetailSeq = detailDoneSeq;
        }
        if (isDetailGet) {
          detailDoneSeq += 1;
          if (reqPhase === "conflict") conflictDetailDone = true;
          if (reqPhase === "reload") reloadDetailDone = true;
        }
        if (isQueryPost) {
          if (queryStartedAfterDetail > 0) {
            lastQueryAfterDetailSeq = Math.max(lastQueryAfterDetailSeq, queryStartedAfterDetail);
          }
          if (reqPhase === "conflict" && queryStartedAfterConflictDetail) conflictQueryDone = true;
          if (reqPhase === "reload" && queryStartedAfterReloadDetail) reloadQueryDone = true;
        }
        return res;
      };
      const noteInput = page.locator('tr[data-row-id="r1"] input[aria-label="Note"]');
      await noteInput.fill("Draft kept after failure");
      // Failed PUT retains draft with inline error and retry.
      fixture.controls.failNextRowPut = { status: 503, detail: "Temporary write failure" };
      await noteInput.blur();
      await page.locator('tr[data-row-id="r1"] .db-cell-error').waitFor();
      assert.equal(await noteInput.inputValue(), "Draft kept after failure");
      assert.ok((await page.locator('tr[data-row-id="r1"] .db-cell-error').textContent()).includes("Temporary write failure"));
      assert.equal(await page.locator('tr[data-row-id="r1"] [data-save-state="rejected"]').count(), 1);
      assert.equal(row.values.note, "Alpha", "failed write did not change server");
      await page.locator('tr[data-row-id="r1"] .db-cell-retry').click();
      await page.waitForFunction(() => document.querySelector('tr[data-row-id="r1"] [data-save-state="saved"]'));
      await page.waitForTimeout(350);
      assert.equal(row.values.note, "Draft kept after failure");
      const putBody = fixture.mutations.filter((m) => m.path.endsWith("/rows/r1") && m.method === "PUT").at(-1).body;
      assert.equal(putBody.expected_rev, 1);
      assert.equal(putBody.expected_db_rev, 1);
      assert.equal(row.rev, 2);
      assert.deepEqual(putBody.values, { note: "Draft kept after failure" });

      // Controlled checkbox and select serialization.
      const doneBox = page.locator('tr[data-row-id="r1"] input[type=checkbox][aria-label="Done"]');
      await doneBox.check();
      await page.waitForFunction(
        () =>
          document.querySelector('tr[data-row-id="r1"] input[type=checkbox][aria-label="Done"]')?.checked === true,
      );
      const statusSelect = page.locator('tr[data-row-id="r1"] select[aria-label="Status"]');
      await statusSelect.selectOption("Done");
      await page.waitForFunction(
        () =>
          document.querySelector('tr[data-row-id="r1"] select[aria-label="Status"]')?.value ===
          "Done",
      );
      // Wait for the specific status PUT, its detail GET, and the follow-up query response to finish.
      await waitCond(() => statusPutDone, "status Done PUT should complete");
      await waitCond(() => detailDoneSeq > statusPutDetailSeq, "status detail GET should complete");
      const expectedStatusDetailSeq = detailDoneSeq;
      await waitCond(
        () => lastQueryAfterDetailSeq >= expectedStatusDetailSeq,
        "status follow-up query should complete",
      );
      const selectBody = fixture.mutations.filter((m) => m.path.endsWith("/rows/r1") && m.method === "PUT").at(-1).body;
      assert.deepEqual(selectBody.values, { status: "Done" });
      assert.equal(selectBody.expected_rev, 3, "serialized second PUT uses rev returned by first PUT");

      // 409 conflict: mutate server row rev behind UI, keep draft, show banner, Reload resets.
      fixture.row("db1", "r1").rev += 5;
      fixture.row("db1", "r1").values.note = "Server fresh value";
      fixture.db("db1").content_rev += 1;
      phase = "conflict";
      await noteInput.fill("Conflicting draft");
      await noteInput.blur();
      await l(".db-conflict-banner").waitFor();
      // Wait for automatic 409 conflict refresh (detail GET + follow-up query) to complete before clicking Reload.
      await waitCond(() => conflictDetailDone, "automatic 409 detail GET should complete");
      await waitCond(() => conflictQueryDone, "automatic 409 follow-up query should complete");
      assert.equal(await noteInput.inputValue(), "Conflicting draft", "409 keeps unsaved draft visible");
      assert.ok(await l(".db-conflict-banner").getByText("Reload", { exact: true }).isVisible());
      assert.ok(await l(".db-conflict-banner").getByText("Discard draft", { exact: true }).isVisible());
      phase = "reload";
      await l(".db-conflict-banner").getByText("Reload", { exact: true }).click();
      await l(".db-conflict-banner").waitFor({ state: "hidden" });
      await waitCond(() => reloadDetailDone, "Reload button detail GET should complete");
      await waitCond(() => reloadQueryDone, "Reload button follow-up query should complete");
      await page.waitForFunction(() => document.querySelector('tr[data-row-id="r1"] input[aria-label="Note"]')?.value === "Server fresh value");
      assert.equal(fixture.row("db1", "r1").values.note, "Server fresh value", "409 never silently overwrote server");

      // Discard draft path on another conflict.
      phase = "discard";
      fixture.row("db1", "r1").rev += 3;
      fixture.row("db1", "r1").values.note = "Fresh two";
      fixture.db("db1").content_rev += 1;
      const noteInput2 = page.locator('tr[data-row-id="r1"] input[aria-label="Note"]');
      await noteInput2.fill("Second conflict draft");
      await noteInput2.blur();
      await l(".db-conflict-banner").waitFor();
      await page.waitForTimeout(350);
      assert.equal(await noteInput2.inputValue(), "Second conflict draft");
      await l(".db-conflict-banner").getByText("Discard draft", { exact: true }).click();
      await l(".db-conflict-banner").waitFor({ state: "hidden" });
      await page.waitForFunction(() => document.querySelector('tr[data-row-id="r1"] input[aria-label="Note"]')?.value === "Fresh two");
    });
  });

  // 6. Board unknown/empty buckets, group-by checkbox, move via menu, duplicate, delete confirm.
  await scenario("board unknown bucket move duplicate delete", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      await page.locator(".db-view-tabs").getByRole("tab", { name: "Board" }).click();
      await l(".db-board").waitFor();
      const cards = page.locator(".db-card");
      await page.waitForFunction(() => document.querySelectorAll(".db-card").length === 6);
      assert.equal(await cards.count(), 6, "no card disappears into unknown/empty");
      const unknownCol = page.locator('.db-board-col[data-column="unknown"]');
      assert.ok(await unknownCol.isVisible());
      assert.ok((await unknownCol.textContent()).includes("Legacy status row"));
      const emptyCol = page.locator('.db-board-col[data-column="empty"]');
      assert.equal(await emptyCol.locator(".db-card").count(), 2);
      // Counts from group_totals.
      assert.ok((await page.locator('.db-board-col[data-column="Done"]').textContent()).includes("1"));
      // Group by checkbox property via Group panel.
      await page.getByRole("button", { name: "Group by" }).first().click();
      const groupSelect = l(".db-group-builder select");
      await groupSelect.selectOption("done");
      await page.waitForFunction(() => document.querySelectorAll('.db-board-col[data-column="true"] .db-card').length === 1);
      assert.ok(await page.locator('.db-board-col[data-column="true"]').isVisible());
      assert.ok(await page.locator('.db-board-col[data-column="false"]').isVisible());
      assert.ok(await page.locator('.db-board-col[data-column="empty"]').isVisible());
      // Back to status grouping.
      await groupSelect.selectOption("status");
      await page.waitForFunction(() => document.querySelectorAll('.db-board-col[data-column="Todo"] .db-card').length === 1);
      // Row menu: close group panel, open menu on Todo card, duplicate row.
      await page.getByRole("button", { name: "Group by" }).first().click();
      const todoCard = page.locator('.db-board-col[data-column="Todo"] .db-card');
      await todoCard.locator(".db-row-menu-btn").click();
      const dupNotesRefresh = page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === "/api/notes" && res.request().method() === "GET",
      );
      await page.locator(".db-row-menu").getByText("Duplicate row", { exact: true }).click();
      await page.waitForFunction(() => document.querySelectorAll(".db-card").length === 7);
      await dupNotesRefresh;
      const dupReq = fixture.mutations.find((m) => m.path.endsWith("/rows/r1/duplicate"));
      assert.ok(dupReq);
      assert.equal(dupReq.body.expected_rev, 1);
      assert.equal(dupReq.body.expected_db_rev, fixture.db("db1").rev);
      assert.equal(dupReq.body.create_page, true);
      const dupRow = fixture.db("db1").rows.find((item) => item.id.startsWith("dup-"));
      assert.ok(dupRow);
      assert.ok(dupRow.note_id, "duplicated row linked to page");
      assert.equal(fixture.notes.get(dupRow.note_id)?.title, "Kickoff");
      // Manual reorder via menu down on Kickoff row.
      const orderBefore = fixture
        .db("db1")
        .rows.slice()
        .sort((a, b) => a.position - b.position)
        .map((r) => r.id);
      const kIdx = orderBefore.indexOf("r1");
      const expectedBefore = orderBefore[kIdx + 2] ?? null;
      const kickoffCard = page.locator('.db-card[data-row-id="r1"]');
      await kickoffCard.locator(".db-row-menu-btn").click();
      await page.locator(".db-row-menu").getByText("Move row down", { exact: true }).click();
      await page.waitForTimeout(250);
      const moveReq = fixture.mutations.filter((m) => m.path.endsWith("/rows/r1") && m.method === "PUT").at(-1);
      assert.ok(moveReq.body.before_row_id !== undefined, "move uses before_row_id");
      assert.equal(moveReq.body.before_row_id, expectedBefore);
      assert.ok(Number.isInteger(moveReq.body.expected_content_rev));
      assert.ok(Number.isInteger(moveReq.body.expected_rev));
      assert.ok(Number.isInteger(moveReq.body.expected_db_rev));
      // Linked rows offer detach copy instead of permanent deletion.
      const linkedCard = page.locator('.db-card[data-row-id="r1"]');
      await linkedCard.locator(".db-row-menu-btn").click();
      assert.ok(await page.locator(".db-row-menu").getByText("Remove from database", { exact: true }).isVisible());
      await page.keyboard.press("Escape");
      await page.locator(".db-row-menu").waitFor({ state: "hidden" });
      // Unlinked row deletion is permanent and clearly distinguished from detaching a linked page.
      const reviewCard = page.locator('.db-card[data-row-id="r2"]');
      await reviewCard.locator(".db-row-menu-btn").click();
      await page.locator(".db-row-menu").getByText("Delete row permanently", { exact: true }).click();
      await l(".db-confirm-dlg").waitFor();
      assert.ok((await l(".db-confirm-dlg").textContent()).includes("unlinked row"));
      await l(".db-confirm-dlg [data-confirm-action]").click();
      await page.waitForFunction(() => document.querySelectorAll(".db-card").length === 6);
      const delReq = fixture.mutations.find((m) => m.path.endsWith("/rows/r2") && m.method === "DELETE");
      assert.ok(delReq);
      assert.ok(Number.isInteger(delReq.body.expected_rev));
      assert.ok(Number.isInteger(delReq.body.expected_db_rev));
      // Detaching a linked row uses distinct copy, removes the row, and keeps the wiki page.
      const linkedCard2 = page.locator('.db-card[data-row-id="r1"]');
      await linkedCard2.locator(".db-row-menu-btn").click();
      await page.locator(".db-row-menu").getByText("Remove from database", { exact: true }).click();
      await l(".db-confirm-dlg").waitFor();
      const detachCopy = await l(".db-confirm-dlg").textContent();
      assert.ok(detachCopy.includes("linked wiki page and its global properties are kept"));
      await l(".db-confirm-dlg [data-confirm-action]").click();
      await page.waitForFunction(() => document.querySelectorAll(".db-card").length === 5);
      assert.equal(fixture.db("db1").rows.some((r) => r.id === "r1"), false, "linked row detached");
      assert.equal(fixture.notes.has("n-linked"), true, "linked wiki page kept");
      assert.ok(
        fixture.mutations.some((m) => m.method === "DELETE" && m.path.endsWith("/rows/r1")),
        "detach sent row DELETE only",
      );
    });
  });

  // 7. Gallery/List inspector, read-only fields, pending title flush before create, 409 linked_page_unavailable.
  await scenario("gallery list inspector create page freshness", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      await page.locator(".db-view-tabs").getByRole("tab", { name: "Gallery" }).click();
      await l(".db-gallery-card").first().waitFor();
      const before = fixture.mutations.length;
      // Clicking a card opens inspector without auto-POSTing.
      await page.locator('.db-gallery-card[data-row-id="r1"]').click();
      await l(".db-inspector").waitFor();
      assert.equal(fixture.mutations.length, before, "card click performs no write");
      assert.equal(await l(".db-inspector .db-link-status").getAttribute("data-link-status"), "available");
      assert.equal(await l(".db-inspector .db-create-page-btn").count(), 0, "linked row shows open, not create");
      await l(".db-inspector").getByText("Open linked page").click();
      await page.waitForFunction(() => document.querySelector("#note-title")?.value === "Kickoff page");
      assert.equal(fixture.mutations.length, before, "opening linked page is read-only");
      await helpers.openDatabaseByName("Roadmap");
      await page.locator(".db-view-tabs").getByRole("tab", { name: "List" }).click();
      await l(".db-list-row").first().waitFor();
      // Restricted link row: redacted note_id shows none; create attempts warn 409.
      await page.locator('.db-list-row[data-row-id="r5"]').click();
      await l(".db-inspector").waitFor();
      assert.equal(await l(".db-inspector .db-link-status").getAttribute("data-link-status"), "none");
      const titleInput = l(".db-inspector .db-inspector-title-input");
      await titleInput.fill(".bad/title");
      assert.ok(await l(".db-inspector .db-title-warning").isVisible());
      assert.equal(await l(".db-inspector .db-create-page-btn").isDisabled(), true);
      await titleInput.fill("Restricted link row");
      await l(".db-inspector .db-create-page-btn").click();
      await l(".db-inspector .db-link-warning").waitFor();
      assert.ok((await l(".db-inspector .db-link-warning").textContent()).includes("not overwritten"));
      assert.equal(await l(".db-inspector .db-link-status").getAttribute("data-link-status"), "unavailable");
      await l(".db-inspector button[aria-label='Close row details']").click();
      // Row r2: edit title and click create without blurring; pending edit must commit first.
      const beforeCreate = fixture.mutations.length;
      await page.locator('.db-list-row[data-row-id="r2"]').click();
      await l(".db-inspector").waitFor();
      const title2 = l(".db-inspector .db-inspector-title-input");
      await title2.fill("Renamed before page");
      await l(".db-inspector .db-create-page-btn").click();
      await page.waitForFunction(() => document.querySelector("#note-title")?.value === "Renamed before page");
      const afterCreate = fixture.mutations.slice(beforeCreate);
      const putIndex = afterCreate.findIndex((m) => m.method === "PUT" && m.path.endsWith("/rows/r2"));
      const openIndex = afterCreate.findIndex((m) => m.method === "POST" && m.path.endsWith("/rows/r2/open-page"));
      assert.ok(putIndex >= 0, "pending title edit committed");
      assert.ok(openIndex > putIndex, "create page waited for pending edit");
      const putRow = fixture.row("db1", "r2");
      assert.equal(putRow.title, "Renamed before page");
      assert.ok(putRow.note_id, "row linked to created page");
      assert.equal(afterCreate[openIndex].body.expected_rev, 2, "open-page used fresh row rev after edit");
      assert.deepEqual(fixture.mutations.filter((m) => m.path.endsWith("/open-page")).length >= 1, true);
    });
  });

  // 8. Whole-DB search row 501, filter/multi-sort builder, OR toggle, hidden-row notice/reset.
  await scenario("whole-db query search filters multisort hidden notice", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Big table");
      await l(".db-table tbody tr").first().waitFor();
      const search = l(".db-filter-input");
      await search.fill("needle");
      await helpers.waitQuery((q) => q.dbId === "db2" && q.body.q === "needle");
      await page.waitForFunction(
        () => document.querySelector('tr[data-row-id="b501"] input[aria-label="Name"], tr[data-row-id="b501"] .db-title-editor input')?.value === "Needle row 501",
      );
      const lastQ = fixture.queries.at(-1);
      assert.equal(lastQ.body.q, "needle");
      assert.equal(lastQ.body.limit, 50);
      assert.ok((await l(".db-query-counts").textContent()).includes("1"));
      assert.ok((await l(".db-query-counts").textContent()).includes("520"));

      // Filter builder: title contains Row 5.
      await page.getByRole("button", { name: /^Filters/ }).click();
      await l(".db-filters-builder").getByRole("button", { name: /Add filter/ }).click();
      const filterRow = l(".db-filter-row");
      await helpers.selectOption(filterRow.locator('select[aria-label="Filter field"]'), "Title");
      await helpers.selectOption(filterRow.locator('select[aria-label="Filter operator"]'), "Contains");
      await filterRow.locator('input[aria-label="Filter value"]').fill("Needle");
      await helpers.waitQuery((q) => q.dbId === "db2" && q.body.filters?.clauses?.length === 1);
      const filteredQ = fixture.queries.at(-1);
      assert.deepEqual(filteredQ.body.filters, {
        match: "and",
        clauses: [{ field: { kind: "builtin", name: "title" }, op: "contains", value: "Needle" }],
      });
      assert.ok((await l(".db-query-counts").textContent()).includes("1"));

      // OR toggle and second clause on property.
      await l(".db-match-toggle").getByRole("button", { name: /Match any/ }).click();
      await l(".db-filters-builder").getByRole("button", { name: /Add filter/ }).click();
      const secondRow = page.locator(".db-filter-row").nth(1);
      await helpers.selectOption(secondRow.locator('select[aria-label="Filter field"]'), "Note");
      await helpers.selectOption(secondRow.locator('select[aria-label="Filter operator"]'), "Contains");
      await secondRow.locator('input[aria-label="Filter value"]').fill("Search target");
      await helpers.waitQuery((q) => q.dbId === "db2" && q.body.filters?.match === "or" && q.body.filters?.clauses?.length === 2);
      const orQ = fixture.queries.at(-1);
      assert.equal(orQ.body.filter_match, "or");
      assert.deepEqual(orQ.body.filters.clauses[1].field, { kind: "property", id: "note" });

      // Multi-sort up to 3 with builtin/property refs.
      await page.getByRole("button", { name: /^Sorts/ }).click();
      await l(".db-sorts-builder").getByRole("button", { name: /Add sort/ }).click();
      await l(".db-sorts-builder").getByRole("button", { name: /Add sort/ }).click();
      assert.equal(await page.locator(".db-sort-row").count(), 2, "max 3 sorts includes default");
      await helpers.waitQuery((q) => q.dbId === "db2" && q.body.sorts?.length === 2);
      const sortRows = page.locator(".db-sort-row");
      await helpers.selectOption(sortRows.nth(1).locator('select[aria-label="Sort field"]'), "Note");
      await helpers.selectOption(sortRows.nth(1).locator('select[aria-label="Sort direction"]'), "Descending");
      await helpers.selectOption(sortRows.nth(0).locator('select[aria-label="Sort field"]'), "Title");
      await helpers.selectOption(sortRows.nth(0).locator('select[aria-label="Sort direction"]'), "Ascending");
      await helpers.waitQuery((q) => q.dbId === "db2" && q.body.sorts?.length === 2 && q.body.sorts[0].field.name === "title");
      const sortedQ = fixture.queries.at(-1);
      assert.deepEqual(sortedQ.body.sorts, [
        { field: { kind: "builtin", name: "title" }, direction: "asc" },
        { field: { kind: "property", id: "note" }, direction: "desc" },
      ]);
      assert.equal(await l(".db-sorts-builder").getByRole("button", { name: /Add sort/ }).isDisabled(), false);
      await l(".db-sorts-builder").getByRole("button", { name: /Add sort/ }).click();
      assert.equal(await page.locator(".db-sort-row").count(), 3);
      assert.equal(await l(".db-sorts-builder").getByRole("button", { name: /Add sort/ }).isDisabled(), true);
      // Remove filters/sorts for reset scenario; search still active.
      await l(".db-sorts-builder").getByRole("button", { name: "Remove sort" }).first().click();
      await page.getByRole("button", { name: /^Filters/ }).click();
      // Create a new row while search "needle" is active -> hidden notice.
      await page.locator(".db-toolbar-actions .btn.pri").click();
      await page.waitForFunction(() => document.querySelectorAll(".db-table tbody tr").length === 1);
      await l(".db-hidden-row-notice").waitFor();
      assert.ok((await l(".db-hidden-row-notice").textContent()).includes("hidden"));
      await l(".db-hidden-row-notice").getByRole("button", { name: "Reset filters" }).click();
      await l(".db-hidden-row-notice").waitFor({ state: "hidden" });
      await page.waitForFunction(() => document.querySelector(".db-filter-input")?.value === "");
      await helpers.waitQuery((q) => q.dbId === "db2" && q.body.q === undefined && q.body.filters === undefined);
      // Zero-match state and reset.
      await search.fill("zzz-no-such-row");
      await helpers.waitQuery((q) => q.dbId === "db2" && q.body.q === "zzz-no-such-row");
      await l(".db-state-nomatch").waitFor();
      await l(".db-state-nomatch").getByRole("button", { name: "Reset filters" }).click();
      await l(".db-state-nomatch").waitFor({ state: "hidden" });
    });
  });

  // 9. Saved named views: local switch zero writes, Save materializes non-legacy ids, rename/duplicate/default/delete.
  await scenario("saved named views explicit writes and defaults", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      assert.ok((await page.locator('.db-view-tabs [role="tab"]').allTextContents()).every((name) => ["Table", "Board", "Gallery", "List"].some((k) => name.includes(k))));
      const beforeSwitch = fixture.mutations.length;
      await page.locator(".db-view-tabs").getByRole("tab", { name: /Board/ }).click();
      await page.waitForTimeout(150);
      await page.locator(".db-view-tabs").getByRole("tab", { name: /Gallery/ }).click();
      await page.waitForTimeout(150);
      assert.equal(fixture.mutations.length, beforeSwitch, "tab switches are local only");
      assert.equal(await page.locator(".db-view-tabs").getByRole("tab", { name: /Gallery/ }).getAttribute("aria-selected"), "true");
      assert.equal(await page.locator('.db-tabs-content[role="tabpanel"]').count(), 1);
      // Save view materializes legacy IDs.
      await page.locator(".db-view-actions").getByRole("button", { name: "Save view" }).click();
      await page.waitForFunction(() => document.querySelectorAll(".db-view-tabs [role=tab]").length === 4);
      const saveReq = fixture.mutations.find((m) => m.path === "/api/databases/db1" && m.method === "PUT");
      assert.ok(saveReq, "explicit save PUT sent");
      assert.ok(Array.isArray(saveReq.body.views) && saveReq.body.views.length === 4);
      for (const view of saveReq.body.views) {
        assert.match(view.id, /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
        assert.equal(view.id.startsWith("legacy-"), false, "no legacy ids persisted");
      }
      assert.ok(saveReq.body.views.some((v) => v.id === saveReq.body.default_view_id));
      assert.equal(saveReq.body.default_view, "table");
      assert.ok(Number.isInteger(saveReq.body.expected_rev));
      assert.ok(Number.isInteger(saveReq.body.expected_content_rev));
      const stored = fixture.db("db1").views;
      assert.equal(stored.length, 4);
      assert.ok(stored.every((v) => !v.id.startsWith("legacy-")));
      const idsAfterSave = await page.locator('.db-view-tabs [role="tab"]').evaluateAll((els) => els.map((el) => el.getAttribute("data-state") || el.getAttribute("aria-selected")));
      assert.ok(idsAfterSave.includes("active"));
      // Save as new calendar view.
      await l(".db-view-actions").getByRole("button", { name: /View actions/ }).click();
      await page.locator(".pop").getByText("Save as new view", { exact: true }).click();
      await l(".db-view-dlg").waitFor();
      assert.equal(await l(".db-view-dlg").getByRole("combobox").first().inputValue(), "gallery");
      await l(".db-view-dlg input").fill("Calendar");
      await helpers.selectOption(l(".db-view-dlg select").first(), "calendar");
      await helpers.selectOption(l(".db-view-dlg").locator("select").nth(1), "due");
      await l(".db-view-dlg").getByRole("button", { name: "Save" }).click();
      await l(".db-view-dlg").waitFor({ state: "hidden" });
      await page.waitForFunction(() => [...document.querySelectorAll('.db-view-tabs [role="tab"]')].some((el) => el.textContent.includes("Calendar")));
      const calendarReq = fixture.mutations.filter((m) => m.path === "/api/databases/db1" && m.method === "PUT").at(-1);
      const calView = calendarReq.body.views.find((v) => v.name === "Calendar");
      assert.ok(calView);
      assert.equal(calView.kind, "calendar");
      assert.equal(calView.date_property_id, "due");
      assert.equal(calView.id.startsWith("legacy-"), false);
      assert.equal(await page.locator(".db-view-tabs").getByRole("tab", { name: /Calendar/ }).getAttribute("aria-selected"), "true");
      // Rename view.
      await l(".db-view-actions").getByRole("button", { name: /View actions/ }).click();
      await page.locator(".pop").getByText("Rename view", { exact: true }).click();
      await l(".db-view-dlg input").fill("Leap calendar");
      await l(".db-view-dlg").getByRole("button", { name: "Save" }).click();
      await l(".db-view-dlg").waitFor({ state: "hidden" });
      await page.waitForFunction(() => [...document.querySelectorAll('.db-view-tabs [role="tab"]')].some((el) => el.textContent.includes("Leap calendar")));
      // Duplicate view.
      const countBeforeDup = await page.locator('.db-view-tabs [role="tab"]').count();
      await l(".db-view-actions").getByRole("button", { name: /View actions/ }).click();
      await page.locator(".pop").getByText("Duplicate view", { exact: true }).click();
      await page.waitForFunction((count) => document.querySelectorAll('.db-view-tabs [role="tab"]').length === count + 1, countBeforeDup);
      // Set as default.
      await l(".db-view-actions").getByRole("button", { name: /View actions/ }).click();
      await page.locator(".pop").getByText("Set as default", { exact: true }).click();
      await page.waitForFunction(() => {
        const tab = document.querySelector('.db-view-tabs [role="tab"][aria-selected="true"]');
        return Boolean(tab?.querySelector(".db-default-dot"));
      });
      const defaultReq = fixture.mutations.filter((m) => m.path === "/api/databases/db1" && m.method === "PUT").at(-1);
      const defaultView = fixture.db("db1").views.find((v) => v.id === fixture.db("db1").default_view_id);
      assert.equal(defaultView.kind, "calendar");
      assert.equal(defaultReq.body.default_view, "table", "calendar default stores table fallback column");
      // Delete duplicated active view.
      const activeName = await page.locator('[role="tab"][aria-selected="true"]').textContent();
      const countBeforeDelete = await page.locator('.db-view-tabs [role="tab"]').count();
      await l(".db-view-actions").getByRole("button", { name: /View actions/ }).click();
      await page.locator(".pop").getByText("Delete view", { exact: true }).click();
      await l(".db-confirm-dlg").waitFor();
      await l(".db-confirm-dlg [data-confirm-action]").click();
      await page.waitForFunction((count) => document.querySelectorAll('.db-view-tabs [role="tab"]').length === count - 1, countBeforeDelete);
      const remainingTabs = await page.locator('.db-view-tabs [role="tab"]').allTextContents();
      assert.equal(remainingTabs.some((text) => text.includes(activeName.replace("★", "").trim())), false, "deleted duplicate removed");
      assert.equal(remainingTabs.some((text) => text.includes("Leap calendar") && !text.includes("copy")), true, "original calendar view remains");
    });
  });

  // 10. Column visibility, pointer + keyboard resize, save widths, >500 rewrite error.
  await scenario("columns resize keyboard pointer and property manager errors", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      // Toggle column visibility.
      await page.getByRole("button", { name: "Columns" }).click();
      await l(".db-columns-builder").getByLabel("Status").uncheck();
      await page.waitForFunction(() => !document.querySelector('.db-table th[data-prop="status"]'));
      await l(".db-columns-builder").getByLabel("Status").check();
      await page.waitForFunction(() => document.querySelector('.db-table th[data-prop="status"]'));
      await page.getByRole("button", { name: "Columns" }).click();
      // Keyboard resize title separator.
      const sep = page.locator('.db-col-resize[aria-label="Resize Name column"]');
      const widthBefore = Number(await sep.getAttribute("aria-valuenow"));
      await sep.focus();
      await page.keyboard.press("ArrowRight");
      await page.waitForFunction((w) => Number(document.querySelector('.db-col-resize[aria-label="Resize Name column"]')?.getAttribute("aria-valuenow")) === w + 16, widthBefore);
      await page.keyboard.press("ArrowLeft");
      await page.keyboard.press("ArrowLeft");
      await page.waitForFunction((w) => Number(document.querySelector('.db-col-resize[aria-label="Resize Name column"]')?.getAttribute("aria-valuenow")) === w - 16, widthBefore);
      // Double click resets to default 260.
      await sep.dblclick();
      await page.waitForFunction(() => Number(document.querySelector('.db-col-resize[aria-label="Resize Name column"]')?.getAttribute("aria-valuenow")) === 260);
      // Pointer drag resize status column.
      const statusSep = page.locator('.db-col-resize[aria-label="Resize Status column"]');
      const box = await statusSep.boundingBox();
      assert.ok(box);
      const sBefore = Number(await statusSep.getAttribute("aria-valuenow"));
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2, { steps: 6 });
      await page.mouse.up();
      await page.waitForFunction((w) => Number(document.querySelector('.db-col-resize[aria-label="Resize Status column"]')?.getAttribute("aria-valuenow")) > w, sBefore);
      const sAfter = Number(await statusSep.getAttribute("aria-valuenow"));
      assert.ok(sAfter >= sBefore + 40 && sAfter <= 640, `resize clamped within 96..640 (${sAfter})`);
      // Nothing persisted until explicit Save view.
      assert.equal(fixture.db("db1").views.length, 0, "no resize write before save");
      await page.locator(".db-view-actions").getByRole("button", { name: "Save view" }).click();
      await page.waitForFunction(() => document.querySelectorAll(".db-view-tabs [role=tab]").length === 4);
      const savedView = fixture.db("db1").views[0];
      assert.equal(savedView.widths.status, sAfter);
      assert.equal(savedView.widths.title, 260);

      // Property manager: type immutable text, add property, option remap rename.
      await l(".db-manage-props-btn").first().click();
      await l(".db-prop-manager").waitFor();
      assert.ok((await l(".db-prop-manager").textContent()).includes("cannot be changed"));
      assert.equal(await page.locator('.db-prop-row select[aria-label="Property type"]').first().isDisabled(), true);
      await l(".db-add-prop-form input").fill("Owner");
      await l(".db-add-prop-form").getByRole("button", { name: "Add property" }).click();
      await page.waitForFunction(() => document.querySelectorAll(".db-prop-row").length === 8);
      const addPropReq = fixture.mutations.filter((m) => m.path === "/api/databases/db1" && m.method === "PUT").at(-1);
      assert.ok(addPropReq.body.properties.some((p) => p.name === "Owner" && p.type === "text"));
      assert.ok(Array.isArray(addPropReq.body.expected_properties));
      assert.ok(Number.isInteger(addPropReq.body.expected_content_rev));
      // Rename option Todo -> Backlog with remap.
      const statusPropRow = page.locator('.db-prop-row[data-prop-id="status"]');
      const optionRow = statusPropRow.locator(".db-option-row").filter({ has: page.locator('input[value="Todo"], input') }).first();
      const optionInput = optionRow.locator("input").first();
      await optionInput.fill("Backlog");
      await optionRow.getByRole("button", { name: "Apply" }).click();
      await page.waitForFunction(() =>
        [...document.querySelectorAll('.db-prop-row[data-prop-id="status"] .db-option-row input')].some((el) => el.value === "Backlog"),
      );
      await page.waitForTimeout(150);
      const remapReq = fixture.mutations.filter((m) => m.path === "/api/databases/db1" && m.method === "PUT").at(-1);
      assert.deepEqual(remapReq.body.option_remaps, { status: { Todo: "Backlog" } });
      assert.equal(fixture.row("db1", "r1").values.status, "Backlog");
      assert.equal(fixture.row("db1", "r1").rev > 1, true, "row rewritten with rev bump");
      // Rename option via manager and close.
      await l(".db-prop-manager").getByRole("button", { name: "Close" }).click();
      await l(".db-prop-manager").waitFor({ state: "hidden" });
      await page.waitForFunction(() => document.querySelector('tr[data-row-id="r1"] select[aria-label="Status"]')?.value === "Backlog");

      // >500 row rewrite error on Big table.
      await openDatabaseByName("Big table");
      await l(".db-table tbody tr").first().waitFor();
      await l(".db-manage-props-btn").first().click();
      await l(".db-prop-manager").waitFor();
      const notePropRow = page.locator('.db-prop-row[data-prop-id="note"]');
      await notePropRow.getByRole("button", { name: "Delete property" }).click();
      await notePropRow.locator(".db-inline-confirm").getByRole("button", { name: "Delete property" }).click();
      await l(".db-prop-manager .db-prop-error").waitFor();
      assert.ok((await l(".db-prop-manager .db-prop-error").textContent()).includes("500"));
      const bigPut = fixture.mutations.filter((m) => m.path === "/api/databases/db2" && m.method === "PUT").at(-1);
      assert.ok(Number.isInteger(bigPut.body.expected_content_rev));
      assert.ok(fixture.db("db2").properties.some((p) => p.id === "note"), "server still has property");
    });
  });

  // 11. Calendar leap day, overflow, undated list, day-prefilled create, date picker move, drag maybe.
  await scenario("calendar leap day undated create prefilled move", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      await page.locator(".db-view-tabs").getByRole("tab", { name: "Board" }).click();
      await l(".db-board").waitFor();
      // Create calendar view through UI.
      await l(".db-view-actions").getByRole("button", { name: /View actions/ }).click();
      await page.locator(".pop").getByText("Save as new view", { exact: true }).click();
      await l(".db-view-dlg input").fill("Due calendar");
      await helpers.selectOption(l(".db-view-dlg select").first(), "calendar");
      await helpers.selectOption(l(".db-view-dlg").locator("select").nth(1), "due");
      await l(".db-view-dlg").getByRole("button", { name: "Save" }).click();
      await l(".db-view-dlg").waitFor({ state: "hidden" });
      await l(".db-calendar").waitFor();
      const month = () => l(".db-cal-month-label").textContent();
      let guard = 0;
      while ((await month()) !== "2024-02" && guard < 60) {
        const beforeMonth = await month();
        await l(".db-cal-toolbar").getByRole("button", { name: "Previous month" }).click();
        await page.waitForFunction((prev) => document.querySelector(".db-cal-month-label")?.textContent !== prev, beforeMonth);
        guard += 1;
      }
      assert.equal(await month(), "2024-02");
      // Leap day cell has rows and +1 overflow indicator.
      const leapCell = page.locator('.db-cal-cell[data-date="2024-02-29"]');
      await leapCell.waitFor();
      await leapCell.locator(".db-cal-chip").first().waitFor();
      assert.equal(await leapCell.locator(".db-cal-chip").count(), 2);
      assert.equal(await leapCell.locator(".db-cal-more").textContent(), "+1");
      await leapCell.locator(".db-cal-more").click();
      await page.waitForFunction(() => document.querySelectorAll('.db-cal-cell[data-date="2024-02-29"] .db-cal-chip').length === 3);
      // Undated list contains undated rows.
      const undated = l(".db-cal-undated");
      assert.ok((await undated.textContent()).includes("Undated row"));
      assert.ok((await undated.textContent()).includes("Restricted link row"));
      // Create row prefilled with leap day.
      await leapCell.locator(".db-cal-add").click();
      await page.waitForFunction(() => document.querySelectorAll('.db-cal-cell[data-date="2024-02-29"] .db-cal-chip').length === 4);
      const createReq = fixture.mutations.filter((m) => m.path === "/api/databases/db1/rows" && m.method === "POST").at(-1);
      assert.deepEqual(createReq.body.values, { due: "2024-02-29" });
      assert.ok(Number.isInteger(createReq.body.expected_db_rev));
      // Date picker move from undated row via inspector.
      await undated.locator('.db-cal-undated-chip').filter({ hasText: "Undated row" }).click();
      await l(".db-inspector").waitFor();
      const dueInput = l('.db-inspector input[aria-label="Due"]');
      await dueInput.fill("2024-02-29");
      await dueInput.press("Enter");
      await page.waitForFunction(() => document.querySelectorAll('.db-cal-cell[data-date="2024-02-29"] .db-cal-chip').length === 5);
      assert.ok(!(await l(".db-cal-undated").textContent()).includes("Undated row"));
      const moveReq = fixture.mutations.filter((m) => m.path.endsWith("/rows/r3") && m.method === "PUT").at(-1);
      assert.deepEqual(moveReq.body.values, { due: "2024-02-29" });
      assert.equal(moveReq.body.expected_rev, 1);
      assert.ok(Number.isInteger(moveReq.body.expected_db_rev));
      // Close the inspector sheet, then Today returns to the current month.
      await l(".db-inspector button[aria-label='Close row details']").click();
      await l(".db-inspector").waitFor({ state: "hidden" });
      await l(".db-cal-toolbar").getByRole("button", { name: "Today" }).click();
      const now = new Date();
      const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
      await page.waitForFunction((m) => document.querySelector(".db-cal-month-label")?.textContent === m, currentMonth);
    });
  });

  // 12. IME composition guards and scoped mod+S note protection.
  await scenario("ime composition guards and mod+s leaves notes untouched", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      const cell = page.locator('tr[data-row-id="r1"] input[aria-label="Note"]');
      // compositionstart + Enter must not submit.
      await cell.focus();
      await cell.evaluate((el) => el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
      await cell.fill("한글 조합 중");
      const writesBefore = fixture.mutations.length;
      await cell.press("Enter");
      await page.waitForTimeout(150);
      assert.equal(fixture.mutations.length, writesBefore, "Enter during composition is ignored");
      // keyCode 229 Enter guard.
      await cell.dispatchEvent("keydown", { key: "Enter", keyCode: 229, which: 229, isComposing: true, bubbles: true });
      await page.waitForTimeout(100);
      assert.equal(fixture.mutations.length, writesBefore, "keyCode 229 Enter is ignored");
      // Blur during composition is postponed until composition ends.
      await cell.fill("조합 후 제목");
      await cell.evaluate((el) => el.blur());
      await page.waitForTimeout(150);
      assert.equal(fixture.mutations.length, writesBefore, "blur is postponed until composition ends");
      await cell.evaluate((el) => el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
      await page.waitForFunction(() => document.querySelector('tr[data-row-id="r1"] input[aria-label="Note"]')?.value === "조합 후 제목");
      await page.waitForTimeout(250);
      assert.ok(fixture.mutations.length > writesBefore, "deferred blur commit runs after compositionend");

      // Create-panel IME guard.
      await page.keyboard.press("Escape");
      const closeInspector = page.locator(".db-inspector button[aria-label='Close row details']");
      if (await closeInspector.isVisible().catch(() => false)) await closeInspector.click();
      await helpers.openCreateDb("en");
      const nameInput = l(".db-create-panel input[aria-label]").first();
      await nameInput.fill("IME DB");
      await nameInput.evaluate((el) => el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
      const createsBefore = fixture.mutations.filter((m) => m.path === "/api/databases" && m.method === "POST").length;
      await nameInput.press("Enter");
      await page.waitForTimeout(120);
      assert.equal(fixture.mutations.filter((m) => m.path === "/api/databases" && m.method === "POST").length, createsBefore, "create does not submit during composition");
      await nameInput.evaluate((el) => el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
      await nameInput.press("Enter");
      await page.waitForFunction(() => document.querySelector(".db-title-input")?.value === "IME DB");

      // mod+S inside database view must not save note a.
      const noteBefore = clone(fixture.notes.get("a"));
      const noteWritesBefore = fixture.noteWrites.length;
      const focusCell = page.locator('tr[data-row-id="r1"] input[aria-label="Note"]');
      if (await focusCell.isVisible().catch(() => false)) await focusCell.focus();
      else await l(".db-title-input").focus();
      await page.keyboard.press("Meta+s");
      await page.waitForTimeout(250);
      assert.equal(fixture.noteWrites.length, noteWritesBefore, "mod+S did not invoke note save");
      assert.deepEqual(fixture.notes.get("a"), noteBefore, "note bytes/revision untouched");
    });
  });

  for (const [pending, failTwice] of [
    ["initial", false],
    ["post-delete", false],
    ["initial", true],
    ["post-delete", true],
  ]) {
    await scenario(`create during first-page replacement: ${pending}${failTwice ? " repeated 503" : ""}`, async () => {
      await withPage(browser, { fixtureOptions: { manyDbs: true } }, async ({ page, fixture, helpers }) => {
        const { l, openDatabaseByName, openCreateDb } = helpers;
        const group = page.locator('#side .nav-group:has(button[aria-label="New database"])');
        const names = group.locator(".pinned-page > span:nth-child(2)");
        const more = group.locator(".db-sidebar-load-more");
        const firstPage = "**/api/databases?*offset=0&*";
        const stale = Promise.withResolvers();
        const fresh = Promise.withResolvers();
        const serve = fixture.serve;
        let replacements = 0;
        fixture.serve = async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (req.method() === "GET" && url.pathname === "/api/databases" && url.searchParams.get("offset") === "0") {
            const read = ++replacements;
            if (read === 1) await stale.promise;
            if (read === 2) await fresh.promise;
            if (failTwice && (read === 2 || read === 3)) {
              return route.fulfill({ status: 503, json: { detail: `List unavailable ${read}` } });
            }
          }
          return serve(route);
        };
        const started = page.waitForRequest(firstPage);
        if (pending === "post-delete") {
          await openDatabaseByName("Roadmap");
          await l(".db-header-actions .btn.icon").click();
          await l(".pop").getByText("Delete database").click();
          await l(".db-confirm-dlg [data-confirm-action]").click();
          await page.waitForFunction(() => !document.querySelector(".db-shell"));
        } else {
          await page.reload();
        }
        const older = await started;
        await openCreateDb("en");
        await l(".db-create-panel input[aria-label]").first().fill("Committed DB");
        const replacement = page.waitForRequest(firstPage);
        await l(".db-create-panel button[type=submit]").click();
        await page.waitForFunction(() => document.querySelector(".db-title-input")?.value === "Committed DB");
        assert.equal(await names.filter({ hasText: "Committed DB" }).count(), 1, "immediate committed summary");
        const newer = await replacement;
        if (pending === "post-delete") {
          stale.resolve();
          await (await older.response()).finished();
          await l("#toast").filter({ hasText: "Database deleted" }).waitFor();
          assert.equal(await more.isDisabled(), true, "stale response cannot enable the old cursor");
        }
        fresh.resolve();
        await (await newer.response()).finished();
        if (failTwice) {
          const writes = fixture.mutations.length;
          for (const read of [2, 3]) {
            await group.locator(".db-sidebar-error").filter({ hasText: `List unavailable ${read}` }).waitFor();
            assert.deepEqual(await names.allTextContents(), ["Committed DB"], "only the committed summary survives");
            const retry = page.waitForResponse(firstPage);
            await group.getByRole("button", { name: "Retry" }).click();
            const response = await retry;
            assert.equal(response.request().method(), "GET");
            assert.equal(response.status(), read === 2 ? 503 : 200);
            assert.equal(fixture.mutations.length, writes, "retry never repeats a mutation");
          }
          await group.locator(".db-sidebar-error").waitFor({ state: "detached" });
        }
        await group.getByRole("button", { name: "Load more" }).waitFor();
        if (pending !== "post-delete") {
          stale.resolve();
          await (await older.response()).finished();
        }
        assert.equal(await names.filter({ hasText: "Committed DB" }).count(), 1, "replacement keeps the new summary");
        await more.click();
        await more.waitFor({ state: "detached" });
        const expected = [...fixture.dbs.values()].map((db) => db.name).sort();
        assert.equal(expected.length, pending === "post-delete" ? 107 : 108);
        assert.equal(expected.includes("Roadmap"), pending !== "post-delete");
        assert.deepEqual((await names.allTextContents()).sort(), expected);
        assert.equal(fixture.mutations.filter((m) => m.method === "POST" && m.path === "/api/databases").length, 1);
        assert.equal(replacements, failTwice ? 4 : 2);
      });
    });
  }

  for (const outcome of ["deleted in another tab", "returned on page two", "retried after failed append"]) {
    await scenario(`reconcile retained database ${outcome}`, async () => {
      const deleted = outcome === "deleted in another tab";
      await withPage(browser, { fixtureOptions: { manyDbs: true } }, async ({ page, fixture, helpers }) => {
        const { l, openCreateDb, openDatabaseByName } = helpers;
        const group = page.locator('#side .nav-group:has(button[aria-label="New database"])');
        const names = group.locator(".pinned-page > span:nth-child(2)");
        const created = names.filter({ hasText: "New project" });
        await openCreateDb("en");
        await l(".db-create-panel input[aria-label]").first().fill("New project");
        await l(".db-create-panel button[type=submit]").click();
        await page.waitForFunction(() => document.querySelector(".db-title-input")?.value === "New project");
        assert.equal(await created.count(), 1);
        if (deleted) {
          const other = await page.context().newPage();
          other.setDefaultTimeout(7000);
          await other.route("**/*", (route) => fixture.serve(route));
          await other.goto("https://example.invalid/?workspace=w&note=a");
          await other.locator(".db-sidebar-load-more").click();
          await makePageHelpers(other, fixture).openDatabaseByName("New project");
          await other.locator(".db-header-actions .btn.icon").click();
          await other.locator(".pop").getByText("Delete database").click();
          const removal = other.waitForResponse((res) => res.request().method() === "DELETE");
          await other.locator(".db-confirm-dlg [data-confirm-action]").click();
          assert.equal((await removal).status(), 200);
          await other.locator("#toast").filter({ hasText: "Database deleted" }).waitFor();
          await other.close();
        }
        await openDatabaseByName("Roadmap");
        await l(".db-view-tabs").getByRole("tab", { name: "Board" }).click();
        const first = page.waitForResponse("**/api/databases?*offset=0&*");
        await l('.db-card[data-row-id="r1"] a.db-card-title').click();
        const firstPage = await (await first).json();
        assert.equal(firstPage.length, 100);
        assert.ok(!firstPage.some((item) => item.name === "New project"));
        await l(".db-shell").waitFor({ state: "detached" });
        assert.equal(await created.count(), 1, "partial list cannot disprove a creation");
        const more = group.locator(".db-sidebar-load-more");
        if (outcome === "retried after failed append") {
          const unavailable = (route) => route.fulfill({ status: 503, json: { detail: "Page unavailable" } });
          await page.route("**/api/databases?*offset=100&*", unavailable, { times: 1 });
          await more.click();
          await group.locator(".db-sidebar-error").waitFor();
          assert.equal(await created.count(), 1, "failed append keeps the creation");
          await group.getByRole("button", { name: "Retry" }).click();
          await group.locator(".db-sidebar-error").waitFor({ state: "detached" });
          assert.equal(await created.count(), 1, "replacement still needs page two");
        }
        const last = page.waitForResponse("**/api/databases?*offset=100&*");
        await more.click();
        const response = await last;
        assert.equal(response.headers()["x-databases-has-more"], "false");
        const lastPage = await response.json();
        assert.equal(lastPage.length, deleted ? 7 : 8);
        assert.equal(lastPage.some((item) => item.name === "New project"), !deleted);
        await more.waitFor({ state: "detached" });
        assert.equal(await created.count(), deleted ? 0 : 1);
        assert.deepEqual((await names.allTextContents()).sort(), [...fixture.dbs.values()].map((db) => db.name).sort());
        assert.equal(fixture.mutations.filter((m) => m.method === "POST" && m.path === "/api/databases").length, 1);
      });
    });
  }

  await scenario("paginated database list waits for replacement after deletion", async () => {
    await withPage(browser, { fixtureOptions: { manyDbs: true } }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      const items = page.locator("#side .nav-compact-list .pinned-page").filter({ hasText: /Roadmap|Big table|Many DB/ });
      const more = l(".db-sidebar-load-more");
      assert.equal(await items.count(), 100);
      assert.equal(fixture.dbs.size, 107);
      const release = Promise.withResolvers();
      const serve = fixture.serve;
      const offsets = [];
      fixture.serve = async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/api/databases" && route.request().method() === "GET") {
          const offset = Number(url.searchParams.get("offset"));
          offsets.push(offset);
          if (!offset) await release.promise;
        }
        return serve(route);
      };
      await l(".db-header-actions .btn.icon").click();
      await l(".pop").getByText("Delete database").click();
      const first = page.waitForRequest("**/api/databases?*offset=0&*");
      await l(".db-confirm-dlg [data-confirm-action]").click();
      await first;
      await page.waitForFunction(() => !document.querySelector(".db-shell"));
      // A native click is ignored on a disabled button. If enabled, finish the stale append first.
      if (await more.isEnabled()) {
        const append = page.waitForResponse("**/api/databases?*offset=100&*");
        await more.click();
        await (await append).finished();
      } else {
        await more.evaluate((button) => button.click());
      }
      release.resolve();
      await l("#toast").filter({ hasText: "Database deleted" }).waitFor();
      assert.equal(await items.filter({ hasText: "Roadmap" }).count(), 0);
      assert.equal(await items.filter({ hasText: "Many DB 099" }).count(), 1);
      assert.equal(await items.count(), 100);
      assert.deepEqual(offsets, [0]);
      await more.click();
      await more.waitFor({ state: "detached" });
      assert.deepEqual(offsets, [0, 100]);
      assert.equal(await items.count(), 106);
    });
  });

  // 13. Paginated database list Load more (>100) + error banner retry.
  await scenario("paginated database list load more and error banner", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light", fixtureOptions: { manyDbs: true } }, async ({ page, fixture, helpers }) => {
      const { l } = helpers;
      await helpers.openSidebar();
      const dbItems = page.locator("#side .nav-compact-list .pinned-page").filter({ hasText: /Roadmap|Big table|Many DB/ });
      await dbItems.first().waitFor();
      const itemsBefore = await dbItems.count();
      assert.equal(itemsBefore, 100, "first page capped at 100");
      const more = page.locator(".db-sidebar-load-more");
      await more.waitFor();
      await more.click();
      await page.waitForFunction(() => document.querySelectorAll("#side .nav-compact-list .pinned-page").length >= 107);
      assert.equal(await more.count(), 0, "load more hides when exhausted");
    });
    // Error banner: fresh fixture with failing DB list then retry.
    const fixture = createFixture({ role: "owner", lang: "en" });
    let failList = true;
    const originalServe = fixture.serve;
    fixture.serve = async (route) => {
      const url = new URL(route.request().url());
      if (failList && url.pathname === "/api/databases" && route.request().method() === "GET") {
        failList = false;
        return route.fulfill({ status: 503, json: { detail: "Database list unavailable" } });
      }
      return originalServe(route);
    };
    const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 }, colorScheme: "light" });
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    await page.addInitScript(() => {
      localStorage.setItem("graphstead-lang", "en");
      localStorage.setItem("wiki-theme", "light");
    });
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.hostname !== "example.invalid") return route.abort();
      return fixture.serve(route);
    });
    try {
      await page.goto("https://example.invalid/?workspace=w&note=a");
      await page.locator("#note-title").waitFor();
      const helpers = makePageHelpers(page, fixture);
      await helpers.openSidebar();
      await page.locator(".db-sidebar-error").waitFor();
      assert.ok((await page.locator(".db-sidebar-error").textContent()).includes("Database list unavailable"));
      await page.locator(".db-sidebar-error").getByRole("button", { name: "Retry" }).click();
      await page.locator(".db-sidebar-error").waitFor({ state: "hidden" });
      await page.waitForFunction(
        () =>
          Array.from(document.querySelectorAll("#side .nav-compact-list .pinned-page")).filter((el) =>
            /Roadmap|Big table/.test(el.textContent || ""),
          ).length === 2,
      );
    } finally {
      await context.close();
    }
  });

  // 14. Paired queued title revert test: keep focus vs blur during held 2nd PUT preserves concurrent rename.
  await scenario("queued row-title revert coalesces blur and preserves concurrent rename", async () => {
    for (const shouldBlur of [false, true]) {
      const fixture = createFixture({ role: "owner", lang: "en" });
      const originalServe = fixture.serve;
      const holds = [];
      let putCount = 0;
      fixture.serve = async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/api/databases/db1/rows/r1" && route.request().method() === "PUT") {
          putCount += 1;
          const idx = putCount;
          if (idx <= 2) {
            await new Promise((resolve) => {
              holds.push(resolve);
            });
          }
          const response = await originalServe(route);
          if (idx === 2) {
            // Simulate concurrent editor rename between 2nd write and detail refresh.
            const target = fixture.row("db1", "r1");
            target.title = "Concurrent";
            target.rev = 4;
            fixture.db("db1").content_rev += 1;
          }
          return response;
        }
        return originalServe(route);
      };
      const context = await browser.newContext({
        locale: "en-US",
        viewport: { width: 1440, height: 900 },
        colorScheme: "light",
      });
      const page = await context.newPage();
      page.setDefaultTimeout(7000);
      await page.addInitScript(() => {
        localStorage.setItem("graphstead-lang", "en");
        localStorage.setItem("wiki-theme", "light");
      });
      await page.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (url.hostname !== "example.invalid") return route.abort();
        return fixture.serve(route);
      });
      try {
        await page.goto("https://example.invalid/?workspace=w&note=a");
        await page.locator("#note-title").waitFor();
        const helpers = makePageHelpers(page, fixture);
        await helpers.openDatabaseByName("Roadmap");
        await page.locator(".db-table tbody tr").first().waitFor();
        const input = page.locator('tr[data-row-id="r1"] input.db-cell-input.title');
        const waitHolds = async (n) => {
          const deadline = Date.now() + 5000;
          while (Date.now() < deadline) {
            if (holds.length >= n) return;
            await page.waitForTimeout(20);
          }
          throw new Error(`timed out waiting for hold ${n} (got ${holds.length})`);
        };
        await input.fill("First");
        await input.press("Enter");
        await waitHolds(1);
        await input.fill("Kickoff");
        await input.press("Enter");
        holds[0]();
        await waitHolds(2);
        if (shouldBlur) await input.blur();
        await page.waitForTimeout(120);
        holds[1]();
        await page.waitForTimeout(450);
        const puts = fixture.mutations.filter(
          (m) => m.method === "PUT" && m.path === "/api/databases/db1/rows/r1",
        );
        assert.equal(puts.length, 2, `shouldBlur=${shouldBlur} must send exactly 2 PUTs`);
        assert.deepEqual(
          puts.map((m) => [m.body.title, m.body.expected_rev]),
          [
            ["First", 1],
            ["Kickoff", 2],
          ],
        );
        assert.equal(
          fixture.row("db1", "r1").title,
          "Concurrent",
          `shouldBlur=${shouldBlur} must preserve Concurrent`,
        );
      } finally {
        while (holds.length) holds.shift()();
        await context.close();
      }
    }
  });

  // 15. Concurrent change before 1st detail refresh conflicts queued 2nd edit; First->Second->First sends 1 PUT.
  await scenario("queued same-input edit conflicts on early concurrent write and coalesces active return", async () => {
    for (const field of ["title", "note"]) {
      // Part A: concurrent write between PUT 1 and its detail GET refresh.
      const fixture = createFixture({ role: "owner", lang: "en" });
      const originalServe = fixture.serve;
      const holds = [];
      let putCount = 0;
      fixture.serve = async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/api/databases/db1/rows/r1" && route.request().method() === "PUT") {
          putCount += 1;
          if (putCount === 1) {
            await new Promise((resolve) => {
              holds.push(resolve);
            });
            const res = await originalServe(route);
            const target = fixture.row("db1", "r1");
            if (field === "title") target.title = "Concurrent";
            else target.values.note = "Concurrent";
            target.rev = 3;
            fixture.db("db1").content_rev += 1;
            return res;
          }
        }
        return originalServe(route);
      };
      const context = await browser.newContext({
        locale: "en-US",
        viewport: { width: 1440, height: 900 },
        colorScheme: "light",
      });
      const page = await context.newPage();
      page.setDefaultTimeout(7000);
      await page.addInitScript(() => {
        localStorage.setItem("graphstead-lang", "en");
        localStorage.setItem("wiki-theme", "light");
      });
      await page.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (url.hostname !== "example.invalid") return route.abort();
        return fixture.serve(route);
      });
      try {
        await page.goto("https://example.invalid/?workspace=w&note=a");
        await page.locator("#note-title").waitFor();
        const helpers = makePageHelpers(page, fixture);
        await helpers.openDatabaseByName("Roadmap");
        await page.locator(".db-table tbody tr").first().waitFor();
        const input =
          field === "title"
            ? page.locator('tr[data-row-id="r1"] input.db-cell-input.title')
            : page.locator('tr[data-row-id="r1"] input[aria-label="Note"]');
        await input.fill("First");
        await input.press("Enter");
        const deadline = Date.now() + 5000;
        while (holds.length < 1 && Date.now() < deadline) await page.waitForTimeout(20);
        assert.equal(holds.length, 1);
        await input.fill("Second");
        await input.press("Enter");
        holds[0]();
        await page.locator(".db-conflict-banner").waitFor();
        await page.waitForTimeout(300);
        const puts = fixture.mutations.filter(
          (m) => m.method === "PUT" && m.path === "/api/databases/db1/rows/r1",
        );
        assert.equal(puts.length, 2, `${field}: expected 2 PUTs`);
        assert.equal(puts[0].body.expected_rev, 1);
        assert.equal(puts[1].body.expected_rev, 2, `${field}: queued 2nd PUT must use ack rev 2`);
        assert.equal(await input.inputValue(), "Second", `${field}: draft retained after 409`);
        const currentVal =
          field === "title" ? fixture.row("db1", "r1").title : fixture.row("db1", "r1").values.note;
        assert.equal(currentVal, "Concurrent", `${field}: Concurrent preserved`);
      } finally {
        while (holds.length) holds.shift()();
        await context.close();
      }

      // Part B: First -> Second -> First during held PUT 1 sends exactly 1 PUT.
      const f2 = createFixture({ role: "owner", lang: "en" });
      const orig2 = f2.serve;
      const holds2 = [];
      let pc2 = 0;
      f2.serve = async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/api/databases/db1/rows/r1" && route.request().method() === "PUT") {
          pc2 += 1;
          if (pc2 === 1) {
            await new Promise((resolve) => {
              holds2.push(resolve);
            });
          }
        }
        return orig2(route);
      };
      const ctx2 = await browser.newContext({
        locale: "en-US",
        viewport: { width: 1440, height: 900 },
        colorScheme: "light",
      });
      const p2 = await ctx2.newPage();
      p2.setDefaultTimeout(7000);
      await p2.addInitScript(() => {
        localStorage.setItem("graphstead-lang", "en");
        localStorage.setItem("wiki-theme", "light");
      });
      await p2.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (url.hostname !== "example.invalid") return route.abort();
        return f2.serve(route);
      });
      try {
        await p2.goto("https://example.invalid/?workspace=w&note=a");
        await p2.locator("#note-title").waitFor();
        const h2 = makePageHelpers(p2, f2);
        await h2.openDatabaseByName("Roadmap");
        await p2.locator(".db-table tbody tr").first().waitFor();
        const inp2 =
          field === "title"
            ? p2.locator('tr[data-row-id="r1"] input.db-cell-input.title')
            : p2.locator('tr[data-row-id="r1"] input[aria-label="Note"]');
        await inp2.fill("First");
        await inp2.press("Enter");
        const deadline = Date.now() + 5000;
        while (holds2.length < 1 && Date.now() < deadline) await p2.waitForTimeout(20);
        assert.equal(holds2.length, 1);
        await inp2.fill("Second");
        await inp2.press("Enter");
        await inp2.fill("First");
        await inp2.press("Enter");
        holds2[0]();
        await p2.waitForTimeout(450);
        const puts2 = f2.mutations.filter(
          (m) => m.method === "PUT" && m.path === "/api/databases/db1/rows/r1",
        );
        assert.equal(puts2.length, 1, `${field}: First->Second->First must send exactly 1 PUT`);
      } finally {
        while (holds2.length) holds2.shift()();
        await ctx2.close();
      }
    }
  });

  // 16. Post-409 focused blur/Reload/Discard never send a 3rd PUT; intervening checkbox 200/503 advances rev safely.
  await scenario("focused post-409 actions preserve Concurrent and interleaved checkbox advances local ack rev", async () => {
    for (const field of ["title", "note"]) {
      for (const action of ["blur", "reload", "discard"]) {
        const fixture = createFixture({ role: "owner", lang: "en" });
        const orig = fixture.serve;
        const holds = [];
        let pc = 0;
        fixture.serve = async (route) => {
          const url = new URL(route.request().url());
          if (url.pathname === "/api/databases/db1/rows/r1" && route.request().method() === "PUT") {
            pc += 1;
            if (pc === 1) {
              await new Promise((resolve) => {
                holds.push(resolve);
              });
              const res = await orig(route);
              const target = fixture.row("db1", "r1");
              if (field === "title") target.title = "Concurrent";
              else target.values.note = "Concurrent";
              target.rev = 3;
              fixture.db("db1").content_rev += 1;
              return res;
            }
          }
          return orig(route);
        };
        const ctx = await browser.newContext({
          locale: "en-US",
          viewport: { width: 1440, height: 900 },
          colorScheme: "light",
        });
        const page = await ctx.newPage();
        page.setDefaultTimeout(7000);
        await page.addInitScript(() => {
          localStorage.setItem("graphstead-lang", "en");
          localStorage.setItem("wiki-theme", "light");
        });
        await page.route("**/*", (route) => {
          const url = new URL(route.request().url());
          if (url.hostname !== "example.invalid") return route.abort();
          return fixture.serve(route);
        });
        try {
          await page.goto("https://example.invalid/?workspace=w&note=a");
          await page.locator("#note-title").waitFor();
          const helpers = makePageHelpers(page, fixture);
          await helpers.openDatabaseByName("Roadmap");
          await page.locator(".db-table tbody tr").first().waitFor();
          const input =
            field === "title"
              ? page.locator('tr[data-row-id="r1"] input.db-cell-input.title')
              : page.locator('tr[data-row-id="r1"] input[aria-label="Note"]');
          await input.fill("First");
          await input.press("Enter");
          const deadline = Date.now() + 5000;
          while (holds.length < 1 && Date.now() < deadline) await page.waitForTimeout(20);
          await input.fill("Second");
          await input.press("Enter");
          holds[0]();
          await page.locator(".db-conflict-banner").waitFor();
          // Also type one extra character while focused after the 409; blur/Reload/Discard must still send zero extra PUTs.
          await input.type("!");
          if (action === "blur") await input.blur();
          else if (action === "reload")
            await page.locator(".db-conflict-banner").getByText("Reload", { exact: true }).click();
          else
            await page
              .locator(".db-conflict-banner")
              .getByText("Discard draft", { exact: true })
              .click();
          await page.waitForTimeout(350);
          const puts = fixture.mutations.filter(
            (m) => m.method === "PUT" && m.path === "/api/databases/db1/rows/r1",
          );
          assert.equal(puts.length, 2, `${field}/${action}: must not send a 3rd PUT`);
          const curVal =
            field === "title" ? fixture.row("db1", "r1").title : fixture.row("db1", "r1").values.note;
          assert.equal(curVal, "Concurrent", `${field}/${action}: Concurrent preserved`);
          assert.equal(fixture.row("db1", "r1").rev, 3, `${field}/${action}: rev remains 3`);
          if (action !== "blur") {
            assert.equal(
              await input.inputValue(),
              "Concurrent",
              `${field}/${action}: rejected draft cleared`,
            );
          }
        } finally {
          while (holds.length) holds.shift()();
          await ctx.close();
        }
      }

      // Interleaved checkbox (200 ok vs 503 failure).
      for (const failCheckbox of [false, true]) {
        const fixture = createFixture({ role: "owner", lang: "en" });
        const orig = fixture.serve;
        const holds = [];
        let pc = 0;
        fixture.serve = async (route) => {
          const url = new URL(route.request().url());
          if (url.pathname === "/api/databases/db1/rows/r1" && route.request().method() === "PUT") {
            pc += 1;
            const body = route.request().postDataJSON();
            if (pc === 1) {
              await new Promise((resolve) => {
                holds.push(resolve);
              });
            } else if (failCheckbox && body?.values && Object.prototype.hasOwnProperty.call(body.values, "done")) {
              return route.fulfill({ status: 503, json: { detail: "checkbox failed" } });
            }
          }
          return orig(route);
        };
        const ctx = await browser.newContext({
          locale: "en-US",
          viewport: { width: 1440, height: 900 },
          colorScheme: "light",
        });
        const page = await ctx.newPage();
        page.setDefaultTimeout(7000);
        await page.addInitScript(() => {
          localStorage.setItem("graphstead-lang", "en");
          localStorage.setItem("wiki-theme", "light");
        });
        await page.route("**/*", (route) => {
          const url = new URL(route.request().url());
          if (url.hostname !== "example.invalid") return route.abort();
          return fixture.serve(route);
        });
        try {
          await page.goto("https://example.invalid/?workspace=w&note=a");
          await page.locator("#note-title").waitFor();
          const helpers = makePageHelpers(page, fixture);
          await helpers.openDatabaseByName("Roadmap");
          await page.locator(".db-table tbody tr").first().waitFor();
          const input =
            field === "title"
              ? page.locator('tr[data-row-id="r1"] input.db-cell-input.title')
              : page.locator('tr[data-row-id="r1"] input[aria-label="Note"]');
          await input.fill("First");
          await input.press("Enter");
          const deadline = Date.now() + 5000;
          while (holds.length < 1 && Date.now() < deadline) await page.waitForTimeout(20);
          await input.fill("Second");
          await input.press("Enter");
          await page.locator('tr[data-row-id="r1"] input[type=checkbox][aria-label="Done"]').check();
          holds[0]();
          await page.waitForTimeout(550);
          const curVal =
            field === "title" ? fixture.row("db1", "r1").title : fixture.row("db1", "r1").values.note;
          assert.equal(curVal, "Second", `${field}/failCb=${failCheckbox}: Second committed`);
          assert.equal(
            fixture.row("db1", "r1").values.done,
            !failCheckbox,
            `${field}/failCb=${failCheckbox}: checkbox outcome preserved`,
          );
          assert.equal(await page.locator(".db-conflict-banner").count(), 0, `${field}/failCb=${failCheckbox}: no false conflict`);
        } finally {
          while (holds.length) holds.shift()();
          await ctx.close();
        }
      }
    }
  });

  // 17. Conflicted inspector draft blocks Create wiki page (no extra PUT or open-page POST).
  await scenario("conflicted inspector draft blocks Create wiki page", async () => {
    for (const field of ["title", "note"]) {
      const fixture = createFixture({ role: "owner", lang: "en" });
      const ctx = await browser.newContext({
        locale: "en-US",
        viewport: { width: 1440, height: 900 },
        colorScheme: "light",
      });
      const page = await ctx.newPage();
      page.setDefaultTimeout(7000);
      await page.addInitScript(() => {
        localStorage.setItem("graphstead-lang", "en");
        localStorage.setItem("wiki-theme", "light");
      });
      await page.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (url.hostname !== "example.invalid") return route.abort();
        return fixture.serve(route);
      });
      try {
        await page.goto("https://example.invalid/?workspace=w&note=a");
        await page.locator("#note-title").waitFor();
        const helpers = makePageHelpers(page, fixture);
        await helpers.openDatabaseByName("Roadmap");
        await page.locator(".db-view-tabs").getByRole("tab", { name: "Gallery" }).click();
        await page.locator('.db-gallery-card[data-row-id="r2"]').click();
        await page.locator(".db-inspector").waitFor();
        const target = fixture.row("db1", "r2");
        if (field === "title") target.title = "Concurrent";
        else target.values.note = "Concurrent";
        target.rev = 2;
        fixture.db("db1").content_rev += 1;
        const input =
          field === "title"
            ? page.locator(".db-inspector .db-inspector-title-input")
            : page.locator('.db-inspector input[aria-label="Note"]');
        await input.fill("Local draft");
        await input.press("Enter");
        await page.locator(".db-conflict-banner").waitFor();
        const createBtn = page.locator(".db-inspector .db-create-page-btn");
        assert.equal(await createBtn.isDisabled(), true, `${field}: Create wiki page disabled while conflicted`);
        const retryBtn = page.locator(".db-inspector .db-cell-retry").first();
        assert.equal(await retryBtn.isDisabled(), true, `${field}: Retry disabled while conflicted`);
        await input.press("Enter");
        await page.waitForTimeout(250);
        const puts = fixture.mutations.filter((m) => m.method === "PUT" && m.path.endsWith("/rows/r2"));
        const opens = fixture.mutations.filter((m) => m.path.endsWith("/rows/r2/open-page"));
        assert.equal(puts.length, 1, `${field}: zero extra PUT on Enter/Retry while conflicted`);
        assert.equal(opens.length, 0, `${field}: zero open-page POST while conflicted`);
        const curVal = field === "title" ? target.title : target.values.note;
        assert.equal(curVal, "Concurrent", `${field}: Concurrent preserved`);
      } finally {
        await ctx.close();
      }
    }
  });

  // 18. Draft origin rev pinned across held query (both Enter-after-external-rev3 and Enter-before-query).
  await scenario("draft origin rev pinned across held query in both orderings", async () => {
    for (const field of ["title", "note"]) {
      for (const order of ["afterQuery", "beforeQuery"]) {
        const fixture = createFixture({ role: "owner", lang: "en" });
        const orig = fixture.serve;
        let holdNextQuery = false;
        const queryHolds = [];
        fixture.serve = async (route) => {
          const url = new URL(route.request().url());
          if (
            holdNextQuery &&
            url.pathname === "/api/databases/db1/query" &&
            route.request().method() === "POST"
          ) {
            holdNextQuery = false;
            await new Promise((resolve) => {
              queryHolds.push(resolve);
            });
          }
          const res = await orig(route);
          if (
            url.pathname === "/api/databases/db1/rows/r1" &&
            route.request().method() === "PUT" &&
            fixture.mutations.filter((m) => m.method === "PUT" && m.path.endsWith("/rows/r1")).length === 1
          ) {
            // Hold the follow-up query triggered by the checkbox PUT.
            holdNextQuery = true;
          }
          return res;
        };
        const ctx = await browser.newContext({
          locale: "en-US",
          viewport: { width: 1440, height: 900 },
          colorScheme: "light",
        });
        const page = await ctx.newPage();
        page.setDefaultTimeout(7000);
        await page.addInitScript(() => {
          localStorage.setItem("graphstead-lang", "en");
          localStorage.setItem("wiki-theme", "light");
        });
        await page.route("**/*", (route) => {
          const url = new URL(route.request().url());
          if (url.hostname !== "example.invalid") return route.abort();
          return fixture.serve(route);
        });
        try {
          await page.goto("https://example.invalid/?workspace=w&note=a");
          await page.locator("#note-title").waitFor();
          const helpers = makePageHelpers(page, fixture);
          await helpers.openDatabaseByName("Roadmap");
          await page.locator(".db-table tbody tr").first().waitFor();
          // Check Done to bump r1 from rev 1 -> 2, and hold the subsequent query.
          await page.locator('tr[data-row-id="r1"] input[type=checkbox][aria-label="Done"]').check();
          const deadline = Date.now() + 5000;
          while (queryHolds.length < 1 && Date.now() < deadline) await page.waitForTimeout(20);
          assert.equal(queryHolds.length, 1, `${field}/${order}: expected held query`);
          assert.equal(fixture.row("db1", "r1").rev, 2);
          const input =
            field === "title"
              ? page.locator('tr[data-row-id="r1"] input.db-cell-input.title')
              : page.locator('tr[data-row-id="r1"] input[aria-label="Note"]');
          await input.fill("My draft");
          if (order === "afterQuery") {
            const target = fixture.row("db1", "r1");
            if (field === "title") target.title = "Concurrent";
            else target.values.note = "Concurrent";
            target.rev = 3;
            fixture.db("db1").content_rev += 1;
            queryHolds.shift()();
            await page.waitForTimeout(250);
            await input.press("Enter");
            await page.locator(".db-conflict-banner").waitFor();
            const lastPut = fixture.mutations.filter((m) => m.method === "PUT" && m.path.endsWith("/rows/r1")).at(-1);
            assert.equal(lastPut.body.expected_rev, 2, `${field}/afterQuery: must use pinned rev 2`);
            assert.equal(await input.inputValue(), "My draft", `${field}/afterQuery: draft retained`);
            const curVal = field === "title" ? target.title : target.values.note;
            assert.equal(curVal, "Concurrent", `${field}/afterQuery: Concurrent preserved at rev 3`);
            assert.equal(target.rev, 3);
          } else {
            await input.press("Enter");
            await page.waitForTimeout(200);
            queryHolds.shift()();
            await page.waitForTimeout(300);
            const lastPut = fixture.mutations.filter((m) => m.method === "PUT" && m.path.endsWith("/rows/r1")).at(-1);
            assert.equal(lastPut.body.expected_rev, 2, `${field}/beforeQuery: must use ack rev 2`);
            assert.equal(await page.locator(".db-conflict-banner").count(), 0, `${field}/beforeQuery: no false conflict`);
            const curVal = field === "title" ? fixture.row("db1", "r1").title : fixture.row("db1", "r1").values.note;
            assert.equal(curVal, "My draft", `${field}/beforeQuery: saved cleanly`);
          }
        } finally {
          while (queryHolds.length) queryHolds.shift()();
          await ctx.close();
        }
      }
    }
  });

  // 19. Round 10 regressions: unseen detail rev while query held, positive expected_db_rev,
  //     newer typing advancing through local ack, and unchanged-title origin clearing.
  await scenario("round 10 draft origin, schema rev, and dirty ack advancement", async () => {
    const openTestPage = async (fixture) => {
      const ctx = await browser.newContext({
        locale: "en-US",
        viewport: { width: 1440, height: 900 },
        colorScheme: "light",
      });
      const page = await ctx.newPage();
      page.setDefaultTimeout(7000);
      await page.addInitScript(() => {
        localStorage.setItem("graphstead-lang", "en");
        localStorage.setItem("wiki-theme", "light");
      });
      await page.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (url.hostname !== "example.invalid") return route.abort();
        return fixture.serve(route);
      });
      await page.goto("https://example.invalid/?workspace=w&note=a");
      await page.locator("#note-title").waitFor();
      const helpers = makePageHelpers(page, fixture);
      await helpers.openDatabaseByName("Roadmap");
      await page.locator(".db-table tbody tr").first().waitFor();
      return { ctx, page };
    };
    const inputFor = (page, field) =>
      field === "title"
        ? page.locator('tr[data-row-id="r1"] input.db-cell-input.title')
        : page.locator('tr[data-row-id="r1"] input[aria-label="Note"]');
    const waitUntil = async (page, pred, msg) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (pred()) return;
        await page.waitForTimeout(20);
      }
      assert.ok(pred(), msg);
    };

    for (const field of ["title", "note"]) {
      // 19A (P1): detail GET returns external Concurrent at rev 3 while follow-up query is held.
      // Input still displays Kickoff/Alpha so typing must capture ack rev 2 and conflict with 3.
      for (const injectExternal of [true, false]) {
        const fixture = createFixture({ role: "owner", lang: "en" });
        const orig = fixture.serve;
        let injected = false;
        let holdNextQuery = false;
        const queryHolds = [];
        fixture.serve = async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (holdNextQuery && url.pathname === "/api/databases/db1/query" && req.method() === "POST") {
            holdNextQuery = false;
            await new Promise((resolve) => queryHolds.push(resolve));
          }
          if (
            !injected &&
            url.pathname === "/api/databases/db1" &&
            req.method() === "GET" &&
            fixture.mutations.filter((m) => m.method === "PUT" && m.path.endsWith("/rows/r1")).length === 1
          ) {
            injected = true;
            holdNextQuery = true;
            if (injectExternal) {
              const target = fixture.row("db1", "r1");
              if (field === "title") target.title = "Concurrent";
              else target.values.note = "Concurrent";
              target.rev = 3;
              fixture.db("db1").content_rev += 1;
            }
          }
          return orig(route);
        };
        const { ctx, page } = await openTestPage(fixture);
        try {
          await page.locator('tr[data-row-id="r1"] input[type=checkbox][aria-label="Done"]').check();
          await waitUntil(page, () => queryHolds.length === 1, `${field}/${injectExternal}: held query`);
          const input = inputFor(page, field);
          const expectedShown = field === "title" ? "Kickoff" : "Alpha";
          assert.equal(await input.inputValue(), expectedShown, `${field}: old value still displayed`);
          await input.fill("My draft");
          queryHolds.shift()();
          await page.waitForTimeout(250);
          await input.press("Enter");
          if (injectExternal) {
            await page.locator(".db-conflict-banner").waitFor();
            const lastPut = fixture.mutations.filter((m) => m.method === "PUT" && m.path.endsWith("/rows/r1")).at(-1);
            assert.equal(lastPut.body.expected_rev, 2, `${field}/19A: must use ack rev 2, not unseen detail rev 3`);
            assert.equal(lastPut.body.expected_db_rev, 1, `${field}/19A: must use positive expected_db_rev`);
            assert.equal(await input.inputValue(), "My draft");
            const target = fixture.row("db1", "r1");
            assert.equal(field === "title" ? target.title : target.values.note, "Concurrent");
            assert.equal(target.rev, 3);
          } else {
            await waitUntil(
              page,
              () => fixture.mutations.filter((m) => m.method === "PUT" && m.path.endsWith("/rows/r1")).length === 2,
              `${field}/19A-control: second PUT`,
            );
            const lastPut = fixture.mutations.filter((m) => m.method === "PUT" && m.path.endsWith("/rows/r1")).at(-1);
            assert.equal(lastPut.body.expected_rev, 2, `${field}/19A-control: must use ack rev 2`);
            assert.equal(lastPut.body.expected_db_rev, 1);
            assert.equal(await page.locator(".db-conflict-banner").count(), 0);
            const target = fixture.row("db1", "r1");
            assert.equal(field === "title" ? target.title : target.values.note, "My draft");
          }
        } finally {
          while (queryHolds.length) queryHolds.shift()();
          await ctx.close();
        }
      }

      // 19B (P2.1): queued text edit behind held Done PUT sends real positive expected_db_rev (never -1).
      for (const doneOk of [true, false]) {
        const fixture = createFixture({ role: "owner", lang: "en" });
        const orig = fixture.serve;
        let holdDone = true;
        const doneHolds = [];
        fixture.serve = async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (holdDone && url.pathname === "/api/databases/db1/rows/r1" && req.method() === "PUT") {
            holdDone = false;
            await new Promise((resolve) => doneHolds.push(resolve));
            if (!doneOk) {
              return route.fulfill({
                status: 503,
                contentType: "application/json",
                body: JSON.stringify({ detail: "Temporary failure" }),
              });
            }
          }
          return orig(route);
        };
        const { ctx, page } = await openTestPage(fixture);
        try {
          await page.locator('tr[data-row-id="r1"] input[type=checkbox][aria-label="Done"]').check();
          await waitUntil(page, () => doneHolds.length === 1, `${field}/19B-${doneOk}: held Done PUT`);
          const input = inputFor(page, field);
          await input.fill("Queued behind done");
          await input.press("Enter");
          await page.waitForTimeout(80);
          doneHolds.shift()();
          await waitUntil(
            page,
            () => fixture.mutations.filter((m) => m.method === "PUT" && m.path.endsWith("/rows/r1")).length >= (doneOk ? 2 : 1),
            `${field}/19B-${doneOk}: queued text PUT sent`,
          );
          const textPut = fixture.mutations.filter((m) => m.method === "PUT" && m.path.endsWith("/rows/r1")).at(-1);
          assert.equal(textPut.body.expected_rev, doneOk ? 2 : 1, `${field}/19B-${doneOk}: expected_rev`);
          assert.equal(textPut.body.expected_db_rev, 1, `${field}/19B-${doneOk}: positive expected_db_rev`);
          assert.equal(await page.locator(".db-conflict-banner").count(), 0, `${field}/19B-${doneOk}: no conflict`);
          const target = fixture.row("db1", "r1");
          assert.equal(field === "title" ? target.title : target.values.note, "Queued behind done");
        } finally {
          while (doneHolds.length) doneHolds.shift()();
          await ctx.close();
        }
      }

      // 19B-after-refresh (Round 11 P2): focused sibling draft typed while Done PUT is pending
      // keeps the confirmed 1 -> 2 local ack when Done and its refresh finish before Enter,
      // and still conflicts at expected_rev 2 if an external edit advances the row to rev 3.
      for (const injectExternal of [false, true]) {
        const fixture = createFixture({ role: "owner", lang: "en" });
        const orig = fixture.serve;
        let holdDone = true;
        const doneHolds = [];
        let detailDone = 0;
        let queryDoneAfterDetail = 0;
        fixture.serve = async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          const isDetail = url.pathname === "/api/databases/db1" && req.method() === "GET";
          const isQuery = url.pathname === "/api/databases/db1/query" && req.method() === "POST";
          const qStartDetail = isQuery ? detailDone : 0;
          if (holdDone && url.pathname === "/api/databases/db1/rows/r1" && req.method() === "PUT") {
            holdDone = false;
            await new Promise((resolve) => doneHolds.push(resolve));
          }
          const res = await orig(route);
          if (isDetail) detailDone += 1;
          if (isQuery && qStartDetail > 0) queryDoneAfterDetail = Math.max(queryDoneAfterDetail, qStartDetail);
          return res;
        };
        const { ctx, page } = await openTestPage(fixture);
        try {
          await page.locator('tr[data-row-id="r1"] input[type=checkbox][aria-label="Done"]').check();
          await waitUntil(page, () => doneHolds.length === 1, `${field}/19B-after-${injectExternal}: held Done PUT`);
          const input = inputFor(page, field);
          await input.fill("Second");
          const prevDetail = detailDone;
          doneHolds.shift()();
          await waitUntil(page, () => detailDone > prevDetail, `${field}/19B-after-${injectExternal}: Done detail refreshed`);
          const targetDetail = detailDone;
          await waitUntil(page, () => queryDoneAfterDetail >= targetDetail, `${field}/19B-after-${injectExternal}: Done query refreshed`);
          assert.equal(fixture.row("db1", "r1").rev, 2);
          if (injectExternal) {
            const target = fixture.row("db1", "r1");
            if (field === "title") target.title = "Concurrent";
            else target.values.note = "Concurrent";
            target.rev = 3;
            fixture.db("db1").content_rev += 1;
          }
          await input.press("Enter");
          await waitUntil(
            page,
            () => fixture.mutations.filter((m) => m.method === "PUT" && m.path.endsWith("/rows/r1")).length === 2,
            `${field}/19B-after-${injectExternal}: text PUT sent`,
          );
          const textPut = fixture.mutations.filter((m) => m.method === "PUT" && m.path.endsWith("/rows/r1")).at(-1);
          assert.equal(textPut.body.expected_rev, 2, `${field}/19B-after-${injectExternal}: expected_rev 2`);
          assert.equal(textPut.body.expected_db_rev, 1, `${field}/19B-after-${injectExternal}: expected_db_rev 1`);
          const target = fixture.row("db1", "r1");
          if (injectExternal) {
            await page.locator(".db-conflict-banner").waitFor();
            assert.equal(await input.inputValue(), "Second");
            assert.equal(field === "title" ? target.title : target.values.note, "Concurrent");
            assert.equal(target.rev, 3);
          } else {
            assert.equal(await page.locator(".db-conflict-banner").count(), 0);
            assert.equal(field === "title" ? target.title : target.values.note, "Second");
            assert.equal(target.rev, 3);
          }
        } finally {
          while (doneHolds.length) doneHolds.shift()();
          await ctx.close();
        }
      }

      // 19B-schema (P2.1): draft started at schema 1 with no prior promise at Enter still sends expected_db_rev 1
      // after a detail refresh advances database.rev to 2.
      {
        const fixture = createFixture({ role: "owner", lang: "en" });
        const orig = fixture.serve;
        let holdDetail = false;
        let bumpedSchema = false;
        const detailHolds = [];
        let detailDone = 0;
        let queryDoneAfterDetail = 0;
        fixture.serve = async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          const isDetail = url.pathname === "/api/databases/db1" && req.method() === "GET";
          const isQuery = url.pathname === "/api/databases/db1/query" && req.method() === "POST";
          const qStartDetail = isQuery ? detailDone : 0;
          if (holdDetail && isDetail) {
            holdDetail = false;
            await new Promise((resolve) => detailHolds.push(resolve));
            if (!bumpedSchema) {
              bumpedSchema = true;
              fixture.db("db1").rev = 2;
            }
          }
          const res = await orig(route);
          if (
            url.pathname === "/api/databases/db1/rows/r1" &&
            req.method() === "PUT" &&
            fixture.mutations.filter((m) => m.method === "PUT" && m.path.endsWith("/rows/r1")).length === 1
          ) {
            holdDetail = true;
          }
          if (isDetail) detailDone += 1;
          if (isQuery && qStartDetail > 0) queryDoneAfterDetail = Math.max(queryDoneAfterDetail, qStartDetail);
          return res;
        };
        const { ctx, page } = await openTestPage(fixture);
        try {
          await page.locator('tr[data-row-id="r1"] input[type=checkbox][aria-label="Done"]').check();
          await waitUntil(page, () => detailHolds.length === 1, `${field}/19B-schema: held detail GET`);
          const input = inputFor(page, field);
          await input.fill("Schema 1 draft");
          const prevDetailDone = detailDone;
          detailHolds.shift()();
          await waitUntil(page, () => detailDone > prevDetailDone, `${field}/19B-schema: detail refreshed`);
          const targetDetail = detailDone;
          await waitUntil(page, () => queryDoneAfterDetail >= targetDetail, `${field}/19B-schema: query refreshed`);
          await input.press("Enter");
          await waitUntil(
            page,
            () => fixture.mutations.filter((m) => m.method === "PUT" && m.path.endsWith("/rows/r1")).length === 2,
            `${field}/19B-schema: text PUT sent`,
          );
          const textPut = fixture.mutations.filter((m) => m.method === "PUT" && m.path.endsWith("/rows/r1")).at(-1);
          assert.equal(textPut.body.expected_rev, 2, `${field}/19B-schema: ack rev 2`);
          assert.equal(textPut.body.expected_db_rev, 1, `${field}/19B-schema: captured schema rev 1`);
        } finally {
          while (detailHolds.length) detailHolds.shift()();
          await ctx.close();
        }
      }

      // 19C (P2.2): hold First at rev 1, type Second keeping focus, release First (200 -> rev 2), press Enter.
      {
        const fixture = createFixture({ role: "owner", lang: "en" });
        const orig = fixture.serve;
        let holdFirst = true;
        const firstHolds = [];
        let detailDone = 0;
        let queryDoneAfterDetail = 0;
        fixture.serve = async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          const isDetail = url.pathname === "/api/databases/db1" && req.method() === "GET";
          const isQuery = url.pathname === "/api/databases/db1/query" && req.method() === "POST";
          const qStartDetail = isQuery ? detailDone : 0;
          if (holdFirst && url.pathname === "/api/databases/db1/rows/r1" && req.method() === "PUT") {
            holdFirst = false;
            await new Promise((resolve) => firstHolds.push(resolve));
          }
          const res = await orig(route);
          if (isDetail) detailDone += 1;
          if (isQuery && qStartDetail > 0) queryDoneAfterDetail = Math.max(queryDoneAfterDetail, qStartDetail);
          return res;
        };
        const { ctx, page } = await openTestPage(fixture);
        try {
          const input = inputFor(page, field);
          await input.fill("First");
          await input.press("Enter");
          await waitUntil(page, () => firstHolds.length === 1, `${field}/19C: First PUT held`);
          await input.fill("Second");
          const prevDetail = detailDone;
          firstHolds.shift()();
          await waitUntil(page, () => detailDone > prevDetail, `${field}/19C: First detail refreshed`);
          const targetDetail = detailDone;
          await waitUntil(page, () => queryDoneAfterDetail >= targetDetail, `${field}/19C: First query refreshed`);
          await input.press("Enter");
          await waitUntil(
            page,
            () => fixture.mutations.filter((m) => m.method === "PUT" && m.path.endsWith("/rows/r1")).length === 2,
            `${field}/19C: Second PUT sent`,
          );
          const secondPut = fixture.mutations.filter((m) => m.method === "PUT" && m.path.endsWith("/rows/r1")).at(-1);
          assert.equal(secondPut.body.expected_rev, 2, `${field}/19C: Second must use ack rev 2`);
          assert.equal(secondPut.body.expected_db_rev, 1);
          assert.equal(await page.locator(".db-conflict-banner").count(), 0, `${field}/19C: no false 409`);
          const target = fixture.row("db1", "r1");
          assert.equal(field === "title" ? target.title : target.values.note, "Second");
        } finally {
          while (firstHolds.length) firstHolds.shift()();
          await ctx.close();
        }
      }
    }

    // 19C-restore (P2.2): restoring original title clears origin so editing after Done uses rev 2.
    {
      const fixture = createFixture({ role: "owner", lang: "en" });
      const orig = fixture.serve;
      let detailDone = 0;
      let queryDoneAfterDetail = 0;
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        const isDetail = url.pathname === "/api/databases/db1" && req.method() === "GET";
        const isQuery = url.pathname === "/api/databases/db1/query" && req.method() === "POST";
        const qStartDetail = isQuery ? detailDone : 0;
        const res = await orig(route);
        if (isDetail) detailDone += 1;
        if (isQuery && qStartDetail > 0) queryDoneAfterDetail = Math.max(queryDoneAfterDetail, qStartDetail);
        return res;
      };
      const { ctx, page } = await openTestPage(fixture);
      try {
        const titleInput = inputFor(page, "title");
        await titleInput.fill("Temp");
        await titleInput.fill("Kickoff");
        await titleInput.press("Enter");
        const prevDetail = detailDone;
        await page.locator('tr[data-row-id="r1"] input[type=checkbox][aria-label="Done"]').check();
        await waitUntil(page, () => detailDone > prevDetail, "19C-restore: Done detail refreshed");
        const targetDetail = detailDone;
        await waitUntil(page, () => queryDoneAfterDetail >= targetDetail, "19C-restore: Done query refreshed");
        await titleInput.fill("After restore");
        await titleInput.press("Enter");
        await waitUntil(
          page,
          () => fixture.mutations.filter((m) => m.method === "PUT" && m.path.endsWith("/rows/r1")).length === 2,
          "19C-restore: title PUT sent",
        );
        const titlePut = fixture.mutations.filter((m) => m.method === "PUT" && m.path.endsWith("/rows/r1")).at(-1);
        assert.equal(titlePut.body.expected_rev, 2, "19C-restore: must use rev 2 after unchanged-title return");
        assert.equal(titlePut.body.expected_db_rev, 1);
        assert.equal(await page.locator(".db-conflict-banner").count(), 0);
        assert.equal(fixture.row("db1", "r1").title, "After restore");
      } finally {
        await ctx.close();
      }
    }
  });

  // 20. Kanban unseeded lanes, labelled metadata, native linked title, IME quick-add, 503/409 draft recovery.
  await scenario("kanban lanes cards native title ime quick add and draft recovery", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      await page.locator(".db-view-tabs").getByRole("tab", { name: "Board" }).click();
      await l(".db-board").waitFor();
      await page.waitForFunction(() => document.querySelectorAll(".db-card").length === 6);
      const kickoff = page.locator('.db-card[data-row-id="r1"]');
      const titleLink = kickoff.locator("a.db-card-title");
      assert.equal(await titleLink.count(), 1, "linked board card exposes a native anchor title");
      const href = await titleLink.getAttribute("href");
      assert.ok(href.includes("workspace=w") && href.includes("note=n-linked"), href);
      const cardText = await kickoff.textContent();
      for (const label of ["Status:", "Due:", "Tags:", "Done:"]) {
        assert.ok(cardText.includes(label), `kanban metadata label ${label}`);
      }
      const before = fixture.mutations.length;
      await kickoff.locator(".db-card-details-btn").click();
      await l(".db-inspector").waitFor();
      assert.equal(fixture.mutations.length, before, "details control writes nothing");
      assert.ok(await l(".db-shell").isVisible(), "details stays in database view");
      await l(".db-inspector button[aria-label='Close row details']").click();
      await titleLink.click();
      await page.waitForFunction(() => document.querySelector("#note-title")?.value === "Kickoff page");
      assert.equal(fixture.mutations.length, before, "native linked title opens page without writes");
      // Reopen and simulate a seeded-empty task board: configured lanes stay usable.
      await openDatabaseByName("Roadmap");
      await page.locator(".db-view-tabs").getByRole("tab", { name: "Board" }).click();
      await l(".db-board").waitFor();
      fixture.db("db1").rows = [];
      await page.locator(".db-view-tabs").getByRole("tab", { name: "Table" }).click();
      await l(".db-table").waitFor();
      await page.locator(".db-view-tabs").getByRole("tab", { name: "Board" }).click();
      await l(".db-board").waitFor();
      await page.waitForFunction(() => document.querySelector(".db-query-counts")?.textContent?.includes("0 of 0"));
      for (const column of ["Todo", "Doing", "Done", "empty"]) {
        assert.ok(await page.locator(`.db-board-col[data-column="${column}"]`).isVisible(), `lane ${column} visible`);
      }
      assert.equal(await page.locator(".db-state-empty").count(), 0, "configured lanes stay visible with zero rows");
      const todoInput = page.locator('.db-board-col[data-column="Todo"] .db-board-add-input');
      await todoInput.fill("회의 준비");
      const postsBefore = fixture.mutations.filter((m) => m.method === "POST" && m.path === "/api/databases/db1/rows").length;
      await todoInput.evaluate((el) => el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
      await todoInput.dispatchEvent("keydown", { key: "Enter", keyCode: 229, which: 229, isComposing: true, bubbles: true });
      await page.waitForTimeout(100);
      assert.equal(
        fixture.mutations.filter((m) => m.method === "POST" && m.path === "/api/databases/db1/rows").length,
        postsBefore,
        "Enter during composition never POSTs",
      );
      assert.equal(await todoInput.inputValue(), "회의 준비", "composition keeps draft text");
      await todoInput.evaluate((el) => el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
      await todoInput.press("Enter");
      await page.waitForFunction(() => document.querySelectorAll('.db-board-col[data-column="Todo"] .db-card').length === 1);
      const rowPosts = fixture.mutations.filter((m) => m.method === "POST" && m.path === "/api/databases/db1/rows");
      assert.equal(rowPosts.length, postsBefore + 1, "quick-add sends exactly one POST");
      assert.equal(rowPosts.at(-1).body.title, "회의 준비");
      assert.deepEqual(rowPosts.at(-1).body.values, { status: "Todo" });
      assert.equal(await todoInput.inputValue(), "", "draft clears after successful POST");

      const origServe = fixture.serve;
      let failOnce = true;
      let failedPosts = 0;
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (failOnce && url.pathname === "/api/databases/db1/rows" && req.method() === "POST") {
          failOnce = false;
          failedPosts += 1;
          return route.fulfill({ status: 503, json: { detail: "Temporary failure" } });
        }
        return origServe(route);
      };
      const doneInput = page.locator('.db-board-col[data-column="Done"] .db-board-add-input');
      await doneInput.fill("복구 초안");
      await doneInput.press("Enter");
      await l('.db-board-col[data-column="Done"] .db-inline-error').waitFor();
      assert.equal(failedPosts, 1);
      assert.equal(await doneInput.inputValue(), "복구 초안", "503 preserves quick-add draft");
      assert.equal(
        fixture.mutations.filter((m) => m.method === "POST" && m.path === "/api/databases/db1/rows").length,
        postsBefore + 1,
        "failed POST is not recorded as success or replayed",
      );
      await doneInput.press("Enter");
      await page.waitForFunction(() => document.querySelectorAll('.db-board-col[data-column="Done"] .db-card').length === 1);
      assert.equal(
        fixture.mutations.filter((m) => m.method === "POST" && m.path === "/api/databases/db1/rows").length,
        postsBefore + 2,
      );
      assert.equal(await doneInput.inputValue(), "");
      let detailGets = 0;
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        const res = await origServe(route);
        if (url.pathname === "/api/databases/db1" && req.method() === "GET") detailGets += 1;
        return res;
      };
      fixture.db("db1").rev += 1;
      const doingInput = page.locator('.db-board-col[data-column="Doing"] .db-board-add-input');
      await doingInput.fill("충돌 초안");
      await doingInput.press("Enter");
      await l(".db-conflict-banner").waitFor();
      assert.equal(await doingInput.inputValue(), "충돌 초안", "409 preserves quick-add draft");
      const getsBeforeReload = detailGets;
      await l(".db-conflict-banner").getByText("Reload", { exact: true }).click();
      await l(".db-conflict-banner").waitFor({ state: "hidden" });
      while (detailGets <= getsBeforeReload) await page.waitForTimeout(20);
      await l(".db-save-state.saved").waitFor();
      await page.waitForFunction(() => {
        const input = document.querySelector('.db-board-col[data-column="Doing"] .db-board-add-input');
        return Boolean(input && !input.disabled);
      });
      fixture.serve = origServe;
      assert.equal(await doingInput.inputValue(), "충돌 초안", "draft survives conflict reload");
      await doingInput.press("Enter");
      await page.waitForFunction(() => document.querySelectorAll('.db-board-col[data-column="Doing"] .db-card').length === 1);
      assert.equal(await doingInput.inputValue(), "");
    });
  });

  // 21. Kanban accessible select, internal drag, false/null clear, unknown/external/duplicate rejection, failed reload ack.
  await scenario("kanban move reliability drag false null pinning and failed reload", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      await page.locator(".db-view-tabs").getByRole("tab", { name: "Board" }).click();
      await l(".db-board").waitFor();
      await page.waitForFunction(() => document.querySelectorAll(".db-card").length === 6);
      const rowPuts = (rowId) =>
        fixture.mutations.filter((m) => m.method === "PUT" && m.path === `/api/databases/db1/rows/${rowId}`);
      const waitPut = async (rowId, count) => {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          if (rowPuts(rowId).length >= count) return;
          await page.waitForTimeout(20);
        }
        throw new Error(`timed out waiting for PUT ${rowId} #${count}`);
      };
      const revBefore = fixture.row("db1", "r1").rev;
      await page.locator('.db-card[data-row-id="r1"] .db-card-move').selectOption("Done");
      await waitPut("r1", 1);
      const first = rowPuts("r1")[0];
      assert.deepEqual(first.body.values, { status: "Done" });
      assert.equal(first.body.expected_rev, revBefore);
      assert.equal(first.body.expected_db_rev, fixture.db("db1").rev);
      await page.waitForFunction(() =>
        Boolean(document.querySelector('.db-board-col[data-column="Done"] .db-card[data-row-id="r1"]')),
      );
      // Clear status to the empty lane with explicit null in one grouped PUT.
      await page.locator('.db-card[data-row-id="r1"] .db-card-move').selectOption("");
      await waitPut("r1", 2);
      const second = rowPuts("r1")[1];
      assert.ok(Object.prototype.hasOwnProperty.call(second.body.values, "status"));
      assert.equal(second.body.values.status, null);
      assert.equal(second.body.expected_rev, revBefore + 1);
      await page.waitForFunction(() =>
        Boolean(document.querySelector('.db-board-col[data-column="empty"] .db-card[data-row-id="r1"]')),
      );
      // External drops and unknown destinations are ignored.
      const mutBeforeDrops = fixture.mutations.length;
      await page.evaluate(() => {
        const col = document.querySelector('.db-board-col[data-column="Todo"]');
        const external = new DataTransfer();
        external.setData("text/plain", "r3");
        col.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: external }));
        const spoof = new DataTransfer();
        spoof.setData("application/x-graphstead-database-row", "r3");
        col.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: spoof }));
      });
      await page.waitForTimeout(100);
      assert.equal(fixture.mutations.length, mutBeforeDrops, "external drops are ignored");
      await page.evaluate(() => {
        const card = document.querySelector('.db-card[data-row-id="r3"]');
        const unknown = document.querySelector('.db-board-col[data-column="unknown"]');
        const dt = new DataTransfer();
        card.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
        unknown.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
        unknown.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
        card.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: dt }));
      });
      await page.waitForTimeout(100);
      assert.equal(fixture.mutations.length, mutBeforeDrops, "unknown destination is ignored");
      // Internal drag moves r3 to Todo with pinned displayed rev.
      const r3Rev = fixture.row("db1", "r3").rev;
      await page.evaluate(() => {
        const card = document.querySelector('.db-card[data-row-id="r3"]');
        const target = document.querySelector('.db-board-col[data-column="Todo"]');
        const dt = new DataTransfer();
        card.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
        target.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
        target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
        card.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: dt }));
      });
      await waitPut("r3", 1);
      assert.deepEqual(rowPuts("r3")[0].body.values, { status: "Todo" });
      assert.equal(rowPuts("r3")[0].body.expected_rev, r3Rev);
      await page.waitForFunction(() =>
        Boolean(document.querySelector('.db-board-col[data-column="Todo"] .db-card[data-row-id="r3"]')),
      );
      // Duplicate in-flight move request is ignored while the first PUT is held.
      const origServe = fixture.serve;
      let holdResolve = null;
      let held = false;
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (!held && url.pathname === "/api/databases/db1/rows/r1" && req.method() === "PUT") {
          held = true;
          await new Promise((resolve) => {
            holdResolve = resolve;
          });
        }
        return origServe(route);
      };
      const putsBeforeHold = rowPuts("r1").length;
      const r1Select = page.locator('.db-card[data-row-id="r1"] .db-card-move');
      await r1Select.selectOption("Todo");
      while (!held) await page.waitForTimeout(20);
      await r1Select.evaluate((el) => {
        el.disabled = false;
        el.value = "Doing";
        el.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await page.waitForTimeout(120);
      assert.equal(rowPuts("r1").length, putsBeforeHold, "duplicate in-flight move is ignored");
      holdResolve();
      await waitPut("r1", putsBeforeHold + 1);
      await page.waitForFunction(() =>
        Boolean(document.querySelector('.db-board-col[data-column="Todo"] .db-card[data-row-id="r1"]')),
      );
      fixture.serve = origServe;
      // Checkbox group: move to false saves false; move to empty saves explicit null.
      await page.getByRole("button", { name: "Group by" }).first().click();
      await page.locator(".db-group-builder select").selectOption("done");
      await page.waitForFunction(() =>
        Boolean(document.querySelector('.db-board-col[data-column="true"] .db-card[data-row-id="r2"]')),
      );
      await page.locator('.db-card[data-row-id="r2"] .db-card-move').selectOption("false");
      await waitPut("r2", 1);
      assert.deepEqual(rowPuts("r2")[0].body.values, { done: false });
      assert.ok(Object.prototype.hasOwnProperty.call(rowPuts("r2")[0].body.values, "done"));
      await page.waitForFunction(() =>
        Boolean(document.querySelector('.db-board-col[data-column="false"] .db-card[data-row-id="r2"]')),
      );
      await page.locator('.db-card[data-row-id="r3"] .db-card-move').selectOption("");
      await waitPut("r3", 2);
      assert.ok(Object.prototype.hasOwnProperty.call(rowPuts("r3")[1].body.values, "done"));
      assert.equal(rowPuts("r3")[1].body.values.done, null);
      await page.waitForFunction(() =>
        Boolean(document.querySelector('.db-board-col[data-column="empty"] .db-card[data-row-id="r3"]')),
      );
      // Successful write followed by failed reload: retry reload sends no extra writes.
      await page.locator(".db-view-tabs").getByRole("tab", { name: "Table" }).click();
      await l(".db-table").waitFor();
      await page.locator(".db-view-tabs").getByRole("tab", { name: "Board" }).click();
      await l(".db-board").waitFor();
      await page.getByRole("button", { name: "Group by" }).first().click();
      await page.locator(".db-group-builder select").selectOption("status");
      await page.waitForFunction(() =>
        Boolean(document.querySelector('.db-board-col[data-column="Todo"] .db-card[data-row-id="r3"]')),
      );
      let failNextDetail = false;
      let failNextDetailRow = "r1";
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (failNextDetail && url.pathname === "/api/databases/db1" && req.method() === "GET") {
          failNextDetail = false;
          return route.fulfill({ status: 503, json: { detail: "Reload failed" } });
        }
        if (
          failNextDetailRow &&
          url.pathname === `/api/databases/db1/rows/${failNextDetailRow}` &&
          req.method() === "PUT"
        ) {
          failNextDetailRow = null;
          failNextDetail = true;
        }
        return origServe(route);
      };
      const putsAtFailure = rowPuts("r1").length;
      await page.locator('.db-card[data-row-id="r1"] .db-card-move').selectOption("Doing");
      await waitPut("r1", putsAtFailure + 1);
      await l(".db-retry-btn").waitFor();
      assert.equal(rowPuts("r1").length, putsAtFailure + 1, "failed reload never replays the write");
      const retryQuery = page.waitForResponse("**/api/databases/db1/query");
      await l(".db-retry-btn").click();
      await retryQuery;
      await page.waitForFunction(() =>
        Boolean(document.querySelector('.db-board-col[data-column="Doing"] .db-card[data-row-id="r1"]')),
      );
      assert.equal(rowPuts("r1").length, putsAtFailure + 1, "retry reload sends no extra writes");
      // Local ack advances a stale displayed rev after another failed reload.
      const r3RevDisplayed = fixture.row("db1", "r3").rev;
      const r3PutsBefore = rowPuts("r3").length;
      failNextDetailRow = "r3";
      const r3Select = page.locator('.db-card[data-row-id="r3"] .db-card-move');
      await r3Select.selectOption("Doing");
      await waitPut("r3", r3PutsBefore + 1);
      await l(".db-retry-btn").waitFor();
      await page.waitForFunction(() => {
        const select = document.querySelector('.db-card[data-row-id="r3"] .db-card-move');
        return Boolean(select && !select.disabled);
      });
      const moveQuery = page.waitForResponse("**/api/databases/db1/query");
      await page.locator('.db-card[data-row-id="r3"] .db-card-move').selectOption("Done");
      await moveQuery;
      await waitPut("r3", r3PutsBefore + 2);
      const nextMove = rowPuts("r3")[r3PutsBefore + 1];
      assert.deepEqual(nextMove.body.values, { status: "Done" });
      assert.equal(nextMove.body.expected_rev, r3RevDisplayed + 1, "local ack rev advances stale click");
      assert.equal(await page.locator(".db-conflict-banner").count(), 0, "no false conflict after local ack");
      await page.waitForFunction(() =>
        Boolean(document.querySelector('.db-board-col[data-column="Done"] .db-card[data-row-id="r3"]')),
      );
      fixture.serve = origServe;
      // Stale external revision conflicts and disables further move controls.
      fixture.row("db1", "r2").rev += 1;
      await page.locator('.db-card[data-row-id="r2"] .db-card-move').selectOption("Todo");
      await l(".db-conflict-banner").waitFor();
      assert.equal(fixture.row("db1", "r2").values.status, "Doing", "stale move does not overwrite server");
      assert.equal(await page.locator('.db-card[data-row-id="r2"] .db-card-move').isDisabled(), true);
    });
  });

  // 22. Linked open flushes pending edits; explicit create only for unlinked; busy resets after failure.
  await scenario("linked open flush and unlinked page creation recovery", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      const origServe = fixture.serve;
      await page.locator('tr[data-row-id="r1"] .db-row-open-btn').click();
      await l(".db-inspector").waitFor();
      const titleInput = l(".db-inspector .db-inspector-title-input");
      await titleInput.fill("Pending linked rename");
      const putsBefore = fixture.mutations.filter((m) => m.method === "PUT" && m.path.endsWith("/rows/r1")).length;
      const opensBefore = fixture.mutations.filter((m) => m.path.endsWith("/open-page")).length;
      await l(".db-inspector").getByText("Open linked page", { exact: true }).click();
      await page.waitForFunction(() => document.querySelector("#note-title")?.value === "Pending linked rename");
      const r1Puts = fixture.mutations.filter((m) => m.method === "PUT" && m.path.endsWith("/rows/r1"));
      assert.equal(r1Puts.length, putsBefore + 1, "Open flushed the pending title edit");
      assert.equal(r1Puts.at(-1).body.title, "Pending linked rename");
      assert.equal(fixture.row("db1", "r1").title, "Pending linked rename");
      assert.equal(
        fixture.mutations.filter((m) => m.path.endsWith("/open-page")).length,
        opensBefore,
        "existing linked open performs no page-creation POST",
      );
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      await page.locator('tr[data-row-id="r2"] .db-row-open-btn').click();
      await l(".db-inspector").waitFor();
      assert.equal(await l(".db-inspector .db-create-page-btn").count(), 1, "unlinked row offers page creation");
      let failOpenPage = true;
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (failOpenPage && url.pathname === "/api/databases/db1/rows/r2/open-page" && req.method() === "POST") {
          failOpenPage = false;
          return route.fulfill({ status: 503, json: { detail: "Temporary page failure" } });
        }
        return origServe(route);
      };
      await l(".db-inspector .db-create-page-btn").click();
      await l(".db-inspector .db-inline-error").waitFor();
      assert.equal(await l(".db-inspector .db-create-page-btn").isDisabled(), false, "busy resets in finally");
      await l(".db-inspector .db-create-page-btn").click();
      await page.waitForFunction(() => document.querySelector("#note-title")?.value === "Review");
      assert.equal(fixture.row("db1", "r2").note_id !== null, true);
      fixture.serve = origServe;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      await page.locator('tr[data-row-id="r5"] .db-row-open-btn').click();
      await l(".db-inspector").waitFor();
      await l(".db-inspector .db-create-page-btn").click();
      await l(".db-inspector .db-link-warning").waitFor();
      assert.equal(await l(".db-inspector .db-link-status").getAttribute("data-link-status"), "unavailable");
      assert.equal(
        await l(".db-inspector .db-create-page-btn").count(),
        0,
        "unavailable linked row hides page creation",
      );
      assert.equal(fixture.row("db1", "r5").note_id, "note-restricted");
    });
  });

  // 23. Multi-select tags checkbox list preserves configured comma values and enforces 20-item UI cap.
  await scenario("multi select tags lossless configured values and ui cap", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      const tagsProp = fixture.db("db1").properties.find((p) => p.id === "tags");
      tagsProp.options = [
        { value: "In progress, review", color: "blue" },
        ...Array.from({ length: 20 }, (_, i) => ({ value: `Tag ${i}`, color: "gray" })),
      ];
      const globalTags = fixture.globalProps.get("tags");
      if (globalTags) globalTags.options = clone(tagsProp.options);
      fixture.row("db1", "r1").values.tags = [
        "In progress, review",
        ...Array.from({ length: 19 }, (_, i) => `Tag ${i}`),
      ];
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      const row = page.locator('tr[data-row-id="r1"]');
      await row.locator(".db-multi-options").waitFor();
      const tagInput = async (text) => {
        const labels = row.locator(".db-multi-options label");
        const count = await labels.count();
        for (let i = 0; i < count; i++) {
          const label = labels.nth(i);
          if ((await label.textContent())?.trim() === text) return label.locator("input");
        }
        throw new Error(`missing tag checkbox ${text}`);
      };
      assert.equal(await (await tagInput("In progress, review")).isChecked(), true);
      assert.equal(await (await tagInput("Tag 19")).isDisabled(), true, "unchecked option disabled at cap");
      const puts = () => fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1/rows/r1");
      const waitPuts = async (count) => {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          if (puts().length >= count) return;
          await page.waitForTimeout(20);
        }
        throw new Error(`timed out waiting for tag PUT #${count}`);
      };
      await (await tagInput("Tag 18")).uncheck();
      await waitPuts(1);
      const firstPut = puts()[0];
      assert.equal(firstPut.body.values.tags.length, 19);
      assert.ok(firstPut.body.values.tags.includes("In progress, review"), "comma option preserved losslessly");
      await page.waitForFunction(() => {
        const labels = [...document.querySelectorAll('tr[data-row-id="r1"] .db-multi-options label')];
        const target = labels.find((el) => el.textContent.trim() === "Tag 19");
        return Boolean(target && !target.querySelector("input").disabled);
      });
      await (await tagInput("Tag 19")).check();
      await waitPuts(2);
      const secondPut = puts()[1];
      assert.equal(secondPut.body.values.tags.length, 20);
      assert.ok(secondPut.body.values.tags.includes("In progress, review"));
      assert.ok(secondPut.body.values.tags.includes("Tag 19"));
      await page.waitForFunction(() => {
        const labels = [...document.querySelectorAll('tr[data-row-id="r1"] .db-multi-options label')];
        const target = labels.find((el) => el.textContent.trim() === "Tag 18");
        return Boolean(target && target.querySelector("input").disabled);
      });
    });
  });

  // 24. P1: acknowledged tag selection survives a failed detail reload.
  await scenario("tag edit retains acknowledged selection across failed reload", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      const origServe = fixture.serve;
      let putCount = 0;
      let failNextDetail = false;
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (failNextDetail && url.pathname === "/api/databases/db1" && req.method() === "GET") {
          failNextDetail = false;
          return route.fulfill({ status: 503, json: { detail: "Reload failed" } });
        }
        if (url.pathname === "/api/databases/db1/rows/r1" && req.method() === "PUT") {
          putCount += 1;
          if (putCount === 1) failNextDetail = true;
        }
        return origServe(route);
      };
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      const row = page.locator('tr[data-row-id="r1"]');
      await row.locator(".db-multi-options").waitFor();
      const tagInput = async (text) => {
        const labels = row.locator(".db-multi-options label");
        const count = await labels.count();
        for (let i = 0; i < count; i++) {
          const label = labels.nth(i);
          if ((await label.textContent())?.trim() === text) return label.locator("input");
        }
        throw new Error(`missing tag checkbox ${text}`);
      };
      const r1Puts = () =>
        fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1/rows/r1");
      const waitPuts = async (count) => {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          if (r1Puts().length >= count) return;
          await page.waitForTimeout(20);
        }
        throw new Error(`timed out waiting for tag PUT #${count}`);
      };
      const tagState = async (text) =>
        page.evaluate((wanted) => {
          const labels = [...document.querySelectorAll('tr[data-row-id="r1"] .db-multi-options label')];
          const label = labels.find((el) => el.textContent.trim() === wanted);
          return Boolean(label?.querySelector("input")?.checked);
        }, text);
      assert.equal(await (await tagInput("RAG")).isChecked(), true);
      assert.equal(await (await tagInput("Wiki")).isChecked(), false);
      await (await tagInput("Wiki")).check();
      await waitPuts(1);
      const firstPut = r1Puts()[0];
      assert.deepEqual(firstPut.body.values.tags, ["RAG", "Wiki"]);
      assert.equal(firstPut.body.expected_rev, 1);
      await l(".db-retry-btn").waitFor();
      await page.waitForTimeout(80);
      assert.equal(await tagState("Wiki"), true, "acknowledged Wiki remains selected after 503 reload");
      assert.equal(await tagState("RAG"), true);
      assert.deepEqual(fixture.row("db1", "r1").values.tags, ["RAG", "Wiki"]);
      await (await tagInput("RAG")).uncheck();
      await waitPuts(2);
      const secondPut = r1Puts()[1];
      assert.equal(secondPut.body.expected_rev, 2);
      assert.deepEqual(secondPut.body.values.tags, ["Wiki"], "second tag edit preserves acknowledged Wiki");
      await page.waitForFunction(() => {
        const labels = [...document.querySelectorAll('tr[data-row-id="r1"] .db-multi-options label')];
        const rag = labels.find((el) => el.textContent.trim() === "RAG")?.querySelector("input");
        const wiki = labels.find((el) => el.textContent.trim() === "Wiki")?.querySelector("input");
        return Boolean(rag && !rag.checked && wiki && wiki.checked);
      });
      assert.deepEqual(fixture.row("db1", "r1").values.tags, ["Wiki"]);
      assert.equal(await page.locator(".db-conflict-banner").count(), 0);
    });
  });

  // 25. P2: grouped Done checkbox shares the guarded move path and conflict lock.
  await scenario("kanban grouped checkbox shares move guard and conflict lock", async () => {
    await withPage(browser, { width: 390, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      await page.locator(".db-view-tabs").getByRole("tab", { name: "Board" }).click();
      await l(".db-board").waitFor();
      await page.waitForFunction(() => document.querySelectorAll(".db-card").length === 6);
      await page.getByRole("button", { name: "Group by" }).first().click();
      await page.locator(".db-group-builder select").selectOption("done");
      await page.waitForFunction(() =>
        Boolean(document.querySelector('.db-board-col[data-column="false"] .db-card[data-row-id="r1"]')),
      );
      const origServe = fixture.serve;
      let r1Attempts = 0;
      let release = null;
      let held = false;
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.pathname === "/api/databases/db1/rows/r1" && req.method() === "PUT") {
          r1Attempts += 1;
          if (!held) {
            held = true;
            await new Promise((resolve) => {
              release = resolve;
            });
          }
        }
        return origServe(route);
      };
      await page.locator('.db-card[data-row-id="r1"] .db-card-move').selectOption("true");
      const deadline = Date.now() + 5000;
      while (!held && Date.now() < deadline) await page.waitForTimeout(20);
      assert.equal(held, true, "selector PUT held");
      assert.equal(r1Attempts, 1);
      const pendingDone = page.locator(
        '.db-card[data-row-id="r1"] input[type=checkbox][aria-label="Done"]',
      );
      assert.equal(await pendingDone.isDisabled(), true, "grouped Done checkbox disabled while move pending");
      await pendingDone.evaluate((el) => el.click());
      await page.waitForTimeout(100);
      assert.equal(r1Attempts, 1, "pending move blocks duplicate checkbox PUT");
      const moveQuery = page.waitForResponse("**/api/databases/db1/query");
      release();
      await moveQuery;
      await page.waitForFunction(() =>
        Boolean(document.querySelector('.db-board-col[data-column="true"] .db-card[data-row-id="r1"]')),
      );
      assert.equal(r1Attempts, 1);
      assert.equal(fixture.row("db1", "r1").values.done, true);
      fixture.serve = origServe;
      fixture.row("db1", "r2").rev += 1;
      await page.locator('.db-card[data-row-id="r2"] .db-card-move').selectOption("false");
      await l(".db-conflict-banner").waitFor();
      const conflictDone = page.locator(
        '.db-card[data-row-id="r1"] input[type=checkbox][aria-label="Done"]',
      );
      assert.equal(await conflictDone.isDisabled(), true, "grouped Done checkbox disabled during conflict");
      const r1PutsBefore = fixture.mutations.filter(
        (m) => m.method === "PUT" && m.path === "/api/databases/db1/rows/r1",
      ).length;
      await conflictDone.evaluate((el) => {
        el.disabled = false;
        el.click();
      });
      await page.waitForTimeout(120);
      assert.equal(
        fixture.mutations.filter(
          (m) => m.method === "PUT" && m.path === "/api/databases/db1/rows/r1",
        ).length,
        r1PutsBefore,
        "conflict lock rejects grouped checkbox move",
      );
      assert.equal(fixture.row("db1", "r1").values.done, true);
    });
  });

  // 26. P2: quick-added card shows an unset Done checkbox distinct from false.
  await scenario("kanban quick added card exposes unset done checkbox", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      await page.locator(".db-view-tabs").getByRole("tab", { name: "Board" }).click();
      await l(".db-board").waitFor();
      await page.waitForFunction(() => document.querySelectorAll(".db-card").length === 6);
      const todoInput = page.locator('.db-board-col[data-column="Todo"] .db-board-add-input');
      await todoInput.fill("Done control task");
      await todoInput.press("Enter");
      await page.waitForFunction(
        () => document.querySelectorAll('.db-board-col[data-column="Todo"] .db-card').length === 2,
      );
      const created = fixture.db("db1").rows.find((row) => row.title === "Done control task");
      assert.ok(created, "quick-added row exists");
      assert.equal(Object.prototype.hasOwnProperty.call(created.values, "done"), false);
      const card = page.locator(`.db-card[data-row-id="${created.id}"]`);
      const box = card.locator('input[type=checkbox][aria-label="Done"]');
      assert.equal(await box.count(), 1, "quick-added card renders Done checkbox for unset value");
      assert.equal(await box.isVisible(), true);
      assert.equal(await box.isChecked(), false);
      assert.equal(await box.evaluate((el) => el.indeterminate), true, "unset Done is indeterminate");
      assert.equal(await box.getAttribute("data-unset"), "true");
      const createdPuts = () =>
        fixture.mutations.filter(
          (m) => m.method === "PUT" && m.path === `/api/databases/db1/rows/${created.id}`,
        );
      assert.equal(createdPuts().length, 0, "rendering unset Done sends no PUT");
      const seededBox = page.locator(
        '.db-card[data-row-id="r1"] input[type=checkbox][aria-label="Done"]',
      );
      assert.equal(await seededBox.isChecked(), false);
      assert.equal(await seededBox.evaluate((el) => el.indeterminate), false);
      assert.equal(await seededBox.getAttribute("data-unset"), "false");
      assert.equal(fixture.row("db1", "r1").values.done, false);
      await box.check();
      const waitPuts = async (count) => {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          if (createdPuts().length >= count) return;
          await page.waitForTimeout(20);
        }
        throw new Error(`timed out waiting for done PUT #${count}`);
      };
      await waitPuts(1);
      assert.deepEqual(createdPuts()[0].body.values, { done: true });
      await page.waitForFunction((id) => {
        const input = document.querySelector(
          `.db-card[data-row-id="${id}"] input[type=checkbox][aria-label="Done"]`,
        );
        return Boolean(input && input.checked === true && input.indeterminate === false);
      }, created.id);
      assert.equal(fixture.row("db1", created.id).values.done, true);
      await box.uncheck();
      await waitPuts(2);
      assert.deepEqual(createdPuts()[1].body.values, { done: false });
      await page.waitForFunction((id) => {
        const input = document.querySelector(
          `.db-card[data-row-id="${id}"] input[type=checkbox][aria-label="Done"]`,
        );
        return Boolean(input && input.checked === false && input.indeterminate === false);
      }, created.id);
      assert.equal(fixture.row("db1", created.id).values.done, false);
      assert.equal(await box.getAttribute("data-unset"), "false");
    });
  });

  // 27. The accepted field must be visible before the detail reload settles.
  for (const [from, hold, outcome] of [
    ["table", "GET", "edit"],
    ["inspector", "GET", "edit"],
    ["table", "PUT", "edit"],
    ["inspector", "PUT", "edit"],
    ["table", "GET", "conflict"],
    ["table", "GET", "equal refresh"],
    ["table", "GET", "newer refresh"],
  ]) {
    await scenario(`tag handoff from ${from} during ${hold} with ${outcome}`, async () => {
      await withPage(browser, {}, async ({ page, fixture, helpers }) => {
        await helpers.openDatabaseByName("Roadmap");
        const table = page.locator('tr[data-row-id="r1"]');
        const inspector = page.locator(".db-inspector");
        const tag = (scope, name) => scope.getByRole("checkbox", { name, exact: true });
        const source = from === "table" ? table : inspector;
        const sibling = from === "table" ? inspector : table;
        await table.waitFor();
        if (from === "inspector") await table.locator(".db-row-open-btn").click();

        const serve = fixture.serve;
        const rowPath = "/api/databases/db1/rows/r1";
        const puts = [];
        let failDetail = false;
        const held = page.waitForRequest((req) =>
          req.method() === hold && new URL(req.url()).pathname === (hold === "PUT" ? rowPath : "/api/databases/db1"));
        const release = Promise.withResolvers();
        fixture.serve = async (route) => {
          const req = route.request();
          const path = new URL(req.url()).pathname;
          if (req.method() === "PUT" && path === rowPath) {
            puts.push(req.postDataJSON());
            failDetail = puts.length === 1;
            if (failDetail && hold === "PUT") await release.promise;
          } else if (failDetail && req.method() === "GET" && path === "/api/databases/db1") {
            failDetail = false;
            if (hold === "GET") await release.promise;
            return route.fulfill({ status: 503, json: { detail: "Reload failed" } });
          }
          return serve(route);
        };
        await tag(source, "Wiki").check();
        await held;
        try {
          assert.deepEqual(puts[0], { values: { tags: ["RAG", "Wiki"] }, expected_rev: 1, expected_db_rev: 1, expected_note_rev: 2, expected_properties_rev: 0 });
          if (from === "table") {
            await table.locator(".db-row-open-btn").click();
          } else {
            await inspector.getByRole("button", { name: "Close row details" }).click();
            await inspector.waitFor({ state: "hidden" });
          }
          const rag = tag(sibling, "RAG");
          await rag.waitFor();
          assert.equal(await tag(sibling, "Wiki").isChecked(), hold === "GET");
          assert.equal(await rag.isDisabled(), true);
          await rag.evaluate((el) => el.click());
          assert.equal(await rag.isChecked(), true);
          assert.equal(await tag(sibling, "Done").isEnabled(), true);
          assert.equal(await page.locator('tr[data-row-id="r2"] .db-multi-options input').first().isEnabled(), true);
        } finally {
          release.resolve();
        }
        await page.locator(".db-retry-btn").waitFor();
        assert.equal(await tag(sibling, "Wiki").isChecked(), true);
        assert.equal(puts.length, 1);
        const row = fixture.row("db1", "r1");
        if (outcome === "conflict" || outcome === "newer refresh") {
          row.rev = 3;
          row.values.tags = outcome === "conflict" ? ["RAG"] : ["Wiki"];
          fixture.db("db1").content_rev += 1;
        }
        if (outcome.endsWith("refresh")) {
          await inspector.getByRole("button", { name: "Close row details" }).click();
          const queried = page.waitForResponse("**/api/databases/db1/query");
          await page.locator(".db-retry-btn").click();
          await queried;
          await page.locator(".db-query-loading").waitFor({ state: "hidden" });
          await table.locator(".db-row-open-btn").click();
          assert.equal(await tag(inspector, "Wiki").isChecked(), true);
          assert.equal(await tag(inspector, "RAG").isChecked(), outcome === "equal refresh");
          assert.equal(puts.length, 1);
          return;
        }
        const saved = page.waitForResponse((res) =>
          new URL(res.url()).pathname === rowPath && res.request().method() === "PUT");
        await tag(sibling, "RAG").uncheck();
        assert.equal((await saved).status(), outcome === "conflict" ? 409 : 200);
        assert.deepEqual(puts[1], { values: { tags: ["Wiki"] }, expected_rev: 2, expected_db_rev: 1, expected_note_rev: 2, expected_properties_rev: 1 });
        if (outcome === "conflict") await page.locator(".db-conflict-banner").waitFor();
        assert.deepEqual(fixture.row("db1", "r1").values.tags, outcome === "conflict" ? ["RAG"] : ["Wiki"]);
        assert.equal(puts.length, 2);
      });
    });
  }

  for (const field of ["Wiki", "Done"]) {
    for (const reloadStatus of [200, 503]) {
      await scenario(`rejected tag retry after inspector saves ${field} with reload ${reloadStatus}`, async () => {
        await withPage(browser, {}, async ({ page, fixture, helpers }) => {
          await helpers.openDatabaseByName("Roadmap");
          const table = page.locator('tr[data-row-id="r1"]');
          const inspector = page.locator(".db-inspector");
          const rag = table.getByRole("checkbox", { name: "RAG" });
          const retry = table.locator('[data-prop="tags"] .db-cell-retry');
          const row = fixture.row("db1", "r1");
          const puts = () => fixture.mutations.filter((m) => m.method === "PUT" && m.path.endsWith("/rows/r1"));
          fixture.controls.failNextRowPut = { status: 503, detail: "Temporary write failure" };
          await rag.uncheck();
          await retry.waitFor();
          assert.equal(await rag.isChecked(), false);
          assert.deepEqual(puts()[0].body.values, { tags: [] });
          assert.deepEqual(row.values.tags, ["RAG"]);

          await table.locator(".db-row-open-btn").click();
          if (reloadStatus === 503) {
            const serve = fixture.serve;
            fixture.serve = async (route) => {
              const req = route.request();
              if (req.method() === "GET" && new URL(req.url()).pathname === "/api/databases/db1") {
                fixture.serve = serve;
                return route.fulfill({ status: 503, json: { detail: "Reload failed" } });
              }
              return serve(route);
            };
          }
          const reload = page.waitForResponse((res) => new URL(res.url()).pathname === "/api/databases/db1");
          await inspector.getByRole("checkbox", { name: field }).check();
          assert.equal((await reload).status(), reloadStatus);
          await inspector.locator('[data-save-state="saved"]').waitFor();
          await inspector.getByRole("button", { name: "Close row details" }).click();
          await inspector.waitFor({ state: "hidden" });
          assert.equal(row.rev, 2);
          assert.equal(puts().length, 2);

          if (field === "Wiki") {
            assert.equal(await retry.count(), 0, "a newer tag save supersedes the rejected draft");
            assert.equal(await rag.isChecked(), true);
            assert.equal(await table.getByRole("checkbox", { name: "Wiki" }).isChecked(), true);
            assert.deepEqual(row.values.tags, ["RAG", "Wiki"]);
            await rag.uncheck();
          } else {
            assert.equal(await rag.isChecked(), false, "an unrelated save retains the rejected draft");
            await retry.click();
          }
          await table.locator('[data-prop="tags"][data-save-state="saved"]').waitFor();
          const tags = field === "Wiki" ? ["Wiki"] : [];
          assert.equal(puts().length, 3);
          assert.deepEqual(puts()[2].body, { values: { tags }, expected_rev: 2, expected_db_rev: 1, expected_note_rev: 2, expected_properties_rev: 1 });
          assert.deepEqual(row.values.tags, tags);
          assert.equal(row.values.done, field === "Done");
        });
      });
    }
  }

  await scenario("kanban failed reload retains grouped Done and inspector tags", async () => {
    await withPage(browser, { width: 390 }, async ({ page, fixture, helpers }) => {
      await helpers.openDatabaseByName("Roadmap");
      await page.locator(".db-view-tabs").getByRole("tab", { name: "Board" }).click();
      await page.getByRole("button", { name: "Group by" }).first().click();
      await page.locator(".db-group-builder select").selectOption("done");
      const card = page.locator('.db-card[data-row-id="r1"]');
      const done = card.getByRole("checkbox", { name: "Done" });
      const inspector = page.locator(".db-inspector");
      await page.locator('.db-board-col[data-column="false"] .db-card[data-row-id="r1"]').waitFor();
      const serve = fixture.serve;
      fixture.serve = async (route) => {
        const req = route.request();
        if (req.method() === "GET" && new URL(req.url()).pathname === "/api/databases/db1") {
          return route.fulfill({ status: 503, json: { detail: "Reload failed" } });
        }
        return serve(route);
      };
      for (const value of [true, false]) {
        await done.click();
        await page.locator(`.db-board-col[data-column="${value}"] .db-card[data-row-id="r1"]`).waitFor();
        await page.locator(".db-retry-btn").waitFor();
        assert.equal(await done.isChecked(), value);
        assert.equal(await card.locator(".db-card-move").inputValue(), String(value));
        await card.locator(".db-card-details-btn").click();
        assert.equal(await inspector.getByRole("checkbox", { name: "Done" }).isChecked(), value);
        if (value) await inspector.getByRole("button", { name: "Close row details" }).click();
      }
      const reload = page.waitForResponse((res) => new URL(res.url()).pathname === "/api/databases/db1");
      await inspector.getByRole("checkbox", { name: "Wiki" }).check();
      assert.equal((await reload).status(), 503);
      await card.locator('[data-prop="tags"]').getByText("Wiki", { exact: true }).waitFor();
      assert.equal(await card.locator('[data-prop="tags"]').getByText("RAG", { exact: true }).isVisible(), true);
      const puts = fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1/rows/r1");
      assert.deepEqual(puts.map((m) => m.body), [
        { values: { done: true }, expected_rev: 1, expected_db_rev: 1, expected_note_rev: 2, expected_properties_rev: 0 },
        { values: { done: false }, expected_rev: 2, expected_db_rev: 1, expected_note_rev: 2, expected_properties_rev: 1 },
        { values: { tags: ["RAG", "Wiki"] }, expected_rev: 3, expected_db_rev: 1, expected_note_rev: 2, expected_properties_rev: 2 },
      ]);
    });
  });

  // 27. Combined Phase 1 Kanban/database + PR #104 unified inline editor matrix.
  for (const width of [1440, 390]) {
    for (const theme of ["light", "dark"]) {
      for (const lang of ["ko", "en"]) {
        await scenario(`combined kanban editor matrix ${width} ${theme} ${lang}`, async () => {
          const ko = lang === "ko";
          const newTask = ko ? "새 작업" : "New task";
          const moveColumn = ko ? "열로 이동" : "Move to column";
          const longTag = "A very long tag label that must wrap within card";
          const freeTags = ko ? "자유 태그" : "Free tags";
          const openLinked = ko ? "연결된 문서 열기" : "Open linked page";
          const viewActions = ko ? "보기 작업" : "View actions";
          const cancel = ko ? "취소" : "Cancel";
          await withPage(
            browser,
            { width, lang, theme, fixtureOptions: { koProps: ko } },
            async ({ page, fixture, helpers }) => {
              const { l, openDatabaseByName } = helpers;
              const requests = [];
              const baseServe = fixture.serve;
              fixture.serve = async (route) => {
                const req = route.request();
                requests.push({ method: req.method(), path: new URL(req.url()).pathname });
                return baseServe(route);
              };
              await page
                .locator("#blocks .rich-segment [contenteditable='true']")
                .first()
                .waitFor();
              assert.equal(
                await page.locator("#blocks.notion-canvas").count(),
                1,
                "unified canvas default",
              );
              assert.equal(
                await page.locator(".m3-editor-modes, #blocks [role=radio]").count(),
                0,
                "no Edit/Split/Preview mode bar",
              );
              assert.equal(await page.locator(".m3-source-split, .m3-preview").count(), 0);

              const tagsProp = fixture.db("db1").properties.find((p) => p.id === "tags");
              tagsProp.options = [
                { value: "RAG", color: "blue" },
                { value: "Wiki", color: "purple" },
                { value: longTag, color: "green" },
                ...Array.from({ length: 18 }, (_, i) => ({ value: `Tag ${i}`, color: "gray" })),
              ];
              const globalTags = fixture.globalProps.get("tags");
              if (globalTags) globalTags.options = clone(tagsProp.options);
              fixture.row("db1", "r1").values.tags = ["RAG", longTag];
              fixture.row("db1", "r4").values.tags = [
                "RAG",
                "Wiki",
                longTag,
                ...Array.from({ length: 17 }, (_, i) => `Tag ${i}`),
              ];
              fixture.db("db1").properties.push({
                id: "free_tags",
                name: freeTags,
                type: "multi_select",
              });

              await openDatabaseByName("Roadmap");
              await l(".db-table tbody tr").first().waitFor();

              const underline = await page.evaluate(() => {
                const tabs = [...document.querySelectorAll('.db-view-tabs [role="tab"]')];
                const active = tabs.find((tab) => tab.getAttribute("aria-selected") === "true");
                const inactive = tabs.find((tab) => tab !== active);
                const probe = document.createElement("span");
                probe.style.color = "var(--out)";
                document.body.appendChild(probe);
                const out = getComputedStyle(probe).color;
                probe.remove();
                const styles = getComputedStyle(active);
                return {
                  width: styles.borderBottomWidth,
                  style: styles.borderBottomStyle,
                  color: styles.borderBottomColor,
                  out,
                  inactive: inactive ? getComputedStyle(inactive).borderBottomColor : "",
                };
              });
              assert.equal(underline.width, "2px", "active tab keeps 2px underline");
              assert.equal(underline.style, "solid");
              assert.equal(underline.color, underline.out, "active tab underline uses --out");
              assert.notEqual(underline.color, underline.inactive);

              const capRow = page.locator('tr[data-row-id="r4"]');
              await capRow.locator(".db-multi-options").waitFor();
              const checkboxFor = async (scope, text) => {
                const labels = scope.locator(".db-multi-options label");
                const count = await labels.count();
                for (let i = 0; i < count; i++) {
                  const label = labels.nth(i);
                  if ((await label.textContent())?.trim() === text) return label.locator("input");
                }
                throw new Error(`missing multi-select option ${text}`);
              };
              assert.equal(await (await checkboxFor(capRow, "Tag 17")).isDisabled(), true);
              const capStatus = capRow.locator(".db-multi-cap");
              await capStatus.waitFor();
              assert.equal(await capStatus.getAttribute("role"), "status");
              assert.equal(await capStatus.getAttribute("aria-live"), "polite");
              const capText = (await capStatus.textContent()) ?? "";
              assert.ok(capText.includes("20"), `cap status mentions 20: ${capText}`);
              assert.ok(ko ? capText.includes("태그") : capText.includes("tags"), capText);
              await assertContrast(
                page,
                [
                  {
                    selector: ".db-multi-options .db-check-inline",
                    property: "color",
                    minimum: 4.5,
                  },
                  {
                    selector: ".db-multi-options .db-check-inline",
                    property: "border",
                    minimum: 3,
                  },
                  {
                    selector: ".db-multi-options input[type=checkbox]",
                    property: "accent",
                    minimum: 3,
                  },
                  { selector: ".db-multi-cap", property: "color", minimum: 4.5 },
                  { selector: ".db-multi-cap", property: "border", minimum: 3 },
                ],
                `${width} ${theme} ${lang} table contrast`,
              );
              await capStatus.locator(".db-multi-cap-dismiss").click();
              await capRow.locator(".db-multi-cap").waitFor({ state: "hidden" });
              const r4Puts = () =>
                fixture.mutations.filter(
                  (m) => m.method === "PUT" && m.path === "/api/databases/db1/rows/r4",
                );
              const r4PutBaseline = r4Puts().length;
              const waitMutation = async (countFn, expected, message) => {
                const deadline = Date.now() + 5000;
                while (Date.now() < deadline) {
                  if (countFn().length >= expected) return;
                  await page.waitForTimeout(20);
                }
                throw new Error(message);
              };
              await (await checkboxFor(capRow, "RAG")).uncheck();
              await waitMutation(r4Puts, r4PutBaseline + 1, "uncheck RAG PUT");
              await (await checkboxFor(capRow, "RAG")).check();
              await waitMutation(r4Puts, r4PutBaseline + 2, "recheck RAG PUT");
              await capRow.locator(".db-multi-cap").waitFor();
              assert.equal(await (await checkboxFor(capRow, "Tag 17")).isDisabled(), true);

              const freeRow = page.locator('tr[data-row-id="r2"]');
              const freeInput = freeRow.locator(`.db-cell-input[aria-label="${freeTags}"]`);
              await freeInput.fill(Array.from({ length: 21 }, (_, i) => `t${i}`).join(", "));
              await freeInput.press("Enter");
              const freeError = freeRow.locator('[data-prop="free_tags"] .db-cell-error');
              await freeError.waitFor();
              const freeErrorText = (await freeError.textContent()) ?? "";
              assert.ok(
                freeErrorText.includes("20"),
                `freeform hint mentions 20: ${freeErrorText}`,
              );
              assert.ok(
                ko
                  ? freeErrorText.includes("쉼표")
                  : freeErrorText.includes("comma") || freeErrorText.includes("separated"),
                freeErrorText,
              );
              await freeInput.press("Escape");
              await freeError.waitFor({ state: "hidden" });

              if (width === 390) {
                await assertTouchTargets(
                  page,
                  [
                    ".db-view-tab",
                    ".db-row-menu-btn",
                    ".db-row-open-btn",
                    ".db-table input[type=checkbox]",
                    ".db-multi-options input[type=checkbox]",
                    ".db-shell select",
                    ".db-cell-input",
                  ],
                  `${lang} ${theme} table mobile targets`,
                );
              }

              await page
                .locator(".db-view-tabs")
                .getByRole("tab", { name: VIEW_NAMES[lang].board })
                .click();
              await l(".db-board").waitFor();
              await page.waitForFunction(() => document.querySelectorAll(".db-card").length === 6);
              assert.equal(await page.locator(".db-card-move").count(), 6);
              assert.equal(
                await page.locator(".db-card-move").first().getAttribute("aria-label"),
                moveColumn,
              );
              const todoColumn = page.locator('.db-board-col[data-column="Todo"]');
              const todoInput = todoColumn.locator(".db-board-add-input");
              assert.equal(await todoInput.getAttribute("placeholder"), `+ ${newTask}`);
              assert.equal(await todoInput.getAttribute("aria-label"), `${newTask} Todo`);
              assert.equal(
                await todoColumn.locator(".db-board-add").getAttribute("aria-label"),
                `${newTask} Todo`,
              );
              assert.equal(
                (await todoColumn.locator(".db-board-add").textContent())?.trim(),
                `+ ${newTask}`,
              );

              await todoInput.fill("회의 준비");
              const posts = () =>
                fixture.mutations.filter(
                  (m) => m.method === "POST" && m.path === "/api/databases/db1/rows",
                );
              const postsBefore = posts().length;
              await todoInput.evaluate((el) =>
                el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })),
              );
              await todoInput.dispatchEvent("keydown", {
                key: "Enter",
                keyCode: 229,
                which: 229,
                isComposing: true,
                bubbles: true,
              });
              await page.waitForTimeout(80);
              assert.equal(posts().length, postsBefore, "IME Enter never POSTs");
              assert.equal(await todoInput.inputValue(), "회의 준비");
              await todoInput.evaluate((el) =>
                el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })),
              );
              await todoInput.press("Enter");
              await waitMutation(posts, postsBefore + 1, "quick-add IME POST");
              assert.equal(posts().at(-1).body.title, "회의 준비");
              assert.deepEqual(posts().at(-1).body.values, { status: "Todo" });
              await page.waitForFunction(
                () =>
                  document.querySelectorAll('.db-board-col[data-column="Todo"] .db-card').length ===
                  2,
              );
              assert.equal(await todoInput.inputValue(), "");

              const r3Select = page.locator('.db-card[data-row-id="r3"] .db-card-move');
              await page.waitForFunction(() => {
                const select = document.querySelector('.db-card[data-row-id="r3"] .db-card-move');
                return Boolean(select && !select.disabled);
              });
              const r3Puts = () =>
                fixture.mutations.filter(
                  (m) => m.method === "PUT" && m.path === "/api/databases/db1/rows/r3",
                );
              const r3Before = r3Puts().length;
              await r3Select.selectOption("Doing");
              await waitMutation(r3Puts, r3Before + 1, "column move PUT");
              assert.deepEqual(r3Puts().at(-1).body.values, { status: "Doing" });
              await page.waitForFunction(() =>
                Boolean(
                  document.querySelector(
                    '.db-board-col[data-column="Doing"] .db-card[data-row-id="r3"]',
                  ),
                ),
              );

              const wrap = await page.evaluate((longTag) => {
                const card = document.querySelector('.db-card[data-row-id="r1"]');
                const pill = [...(card?.querySelectorAll(".db-pill") ?? [])].find(
                  (node) => node.textContent.trim() === longTag,
                );
                if (!card || !pill) return null;
                const cardRect = card.getBoundingClientRect();
                const pillRect = pill.getBoundingClientRect();
                return {
                  whiteSpace: getComputedStyle(pill).whiteSpace,
                  cardRight: cardRect.right,
                  pillRight: pillRect.right,
                  pillScrollWidth: pill.scrollWidth,
                  pillClientWidth: pill.clientWidth,
                  cardScrollWidth: card.scrollWidth,
                  cardClientWidth: card.clientWidth,
                };
              }, longTag);
              assert.ok(wrap, "long pill rendered in card");
              assert.equal(wrap.whiteSpace, "normal", "long pills wrap instead of nowrap");
              assert.ok(wrap.pillRight <= wrap.cardRight + 1, "long pill stays inside card");
              assert.ok(wrap.pillScrollWidth <= wrap.pillClientWidth + 1, "pill text wraps");
              assert.ok(
                wrap.cardScrollWidth <= wrap.cardClientWidth + 1,
                "card has no horizontal overflow",
              );

              await assertContrast(
                page,
                [
                  { selector: ".db-card-move", property: "color", minimum: 4.5 },
                  { selector: ".db-card-move", property: "border", minimum: 3 },
                  { selector: ".db-board-add-input", property: "color", minimum: 4.5 },
                  { selector: ".db-board-add-input", property: "border", minimum: 3 },
                  { selector: ".db-board-add-form .db-board-add", property: "color", minimum: 4.5 },
                  { selector: ".db-board-add-form .db-board-add", property: "border", minimum: 3 },
                  { selector: ".db-card .db-card-details-btn", property: "color", minimum: 4.5 },
                  { selector: ".db-card .db-card-details-btn", property: "border", minimum: 3 },
                  { selector: ".db-card-prop-control", property: "color", minimum: 4.5 },
                  {
                    selector: ".db-card-prop-control input[type=checkbox]",
                    property: "accent",
                    minimum: 3,
                  },
                  { selector: ".db-card .db-pill", property: "color", minimum: 4.5 },
                ],
                `${width} ${theme} ${lang} board contrast`,
              );

              if (width === 390) {
                await assertMobileBounds(page);
                await assertTouchTargets(
                  page,
                  [
                    ".db-toolbar-actions .btn",
                    ".db-view-actions .btn",
                    ".db-view-tab",
                    ".db-title-input",
                    ".db-header-actions .btn.icon",
                    ".db-search-wrap .db-filter-input",
                    ".db-card-title",
                    ".db-board-group .field",
                    ".db-row-menu-btn",
                    ".db-card-details-btn",
                    ".db-card-move",
                    ".db-board-add-input",
                    ".db-board-add",
                    ".db-card-prop-control input[type=checkbox]",
                  ],
                  `${lang} ${theme} board mobile targets`,
                );
                await page.locator(`.db-view-actions button[aria-label="${viewActions}"]`).click();
                await l(".db-view-menu").waitFor();
                await assertTouchTargets(page, [".db-view-menu .it"], `${lang} view menu targets`);
                await l(".db-view-menu .it").first().click();
                await l(".db-view-dlg").waitFor();
                await assertTouchTargets(
                  page,
                  [".db-view-dlg input", ".db-view-dlg select", ".db-view-dlg .btn"],
                  `${lang} view dialog targets`,
                );
                await l(".db-view-dlg .btn.line").click();
                await l(".db-view-dlg").waitFor({ state: "hidden" });
                await l(".db-header-actions .btn.icon").click();
                await l(".db-header-menu").waitFor();
                await assertTouchTargets(
                  page,
                  [".db-header-menu .it"],
                  `${lang} header menu targets`,
                );
                await page.keyboard.press("Escape");
                await l(".db-header-menu").waitFor({ state: "hidden" });
                await l('.db-card[data-row-id="r2"] .db-row-menu-btn').click();
                await l(".db-row-menu").waitFor();
                await assertTouchTargets(page, [".db-row-menu .it"], `${lang} row menu targets`);
                await l(".db-row-menu .it.del").click();
                await l(".db-confirm-dlg").waitFor();
                await assertTouchTargets(
                  page,
                  [".db-confirm-dlg .btn"],
                  `${lang} confirm dialog targets`,
                );
                await l(".db-confirm-dlg .btn.line").click();
                await l(".db-confirm-dlg").waitFor({ state: "hidden" });
                await l(".db-manage-props-btn").click();
                await l(".db-prop-manager").waitFor();
                await assertTouchTargets(
                  page,
                  [".db-prop-manager button", ".db-prop-manager input", ".db-prop-manager select"],
                  `${lang} property manager targets`,
                );
                await page.keyboard.press("Escape");
                await l(".db-prop-manager").waitFor({ state: "hidden" });
              }

              await l('.db-card[data-row-id="r1"] .db-card-details-btn').click();
              await l(".db-inspector").waitFor();
              if (width === 390) {
                await assertTouchTargets(
                  page,
                  [
                    ".db-inspector button",
                    ".db-inspector input",
                    ".db-inspector select",
                    ".db-inspector .db-cell-input",
                    ".db-inspector .cover-swatch",
                  ],
                  `${lang} ${theme} inspector targets`,
                );
              }
              const renamed = `Renamed ${lang} ${width} ${theme}`;
              await l(".db-inspector .db-inspector-title-input").fill(renamed);
              const requestMark = requests.length;
              await l(".db-inspector")
                .getByRole("button", { name: openLinked, exact: true })
                .click();
              await page.waitForFunction(
                (expected) => document.querySelector("#note-title")?.value === expected,
                renamed,
              );
              await page
                .locator("#blocks .rich-segment [contenteditable='true']")
                .first()
                .waitFor();
              const r1Puts = () =>
                fixture.mutations.filter(
                  (m) => m.method === "PUT" && m.path === "/api/databases/db1/rows/r1",
                );
              assert.ok(
                r1Puts().some((m) => m.body.title === renamed),
                "inspector flush PUT",
              );
              assert.equal(fixture.row("db1", "r1").title, renamed);
              const recentRequests = requests.slice(requestMark);
              const putIndex = recentRequests.findLastIndex(
                (r) => r.method === "PUT" && r.path === "/api/databases/db1/rows/r1",
              );
              const noteIndex = recentRequests.findIndex(
                (r, i) => i > putIndex && r.method === "GET" && r.path === "/api/notes/n-linked",
              );
              assert.ok(putIndex >= 0 && noteIndex > putIndex, "flush PUT precedes note GET");
              assert.equal(new URL(page.url()).searchParams.get("workspace"), "w");
              assert.equal(new URL(page.url()).searchParams.get("note"), "n-linked");
              assert.equal(await page.locator(".m3-editor-modes, #blocks [role=radio]").count(), 0);
              assert.equal(await page.locator(".m3-source-split, .m3-preview").count(), 0);
              assert.ok(
                await page
                  .locator("#blocks .rich-segment [contenteditable='true']")
                  .first()
                  .isEditable(),
              );
              await page.reload();
              await page.waitForFunction(
                (expected) => document.querySelector("#note-title")?.value === expected,
                renamed,
              );
              await page
                .locator("#blocks .rich-segment [contenteditable='true']")
                .first()
                .waitFor();
              assert.equal(new URL(page.url()).searchParams.get("note"), "n-linked");
              assert.equal(new URL(page.url()).searchParams.get("workspace"), "w");
              assert.equal(await page.locator(".m3-editor-modes, #blocks [role=radio]").count(), 0);
            },
          );
        });
      }
    }
  }

  // 28. Combined read-only viewer matrix: zero writes and no editable surfaces.
  for (const width of [1440, 390]) {
    for (const theme of ["light", "dark"]) {
      for (const lang of ["ko", "en"]) {
        await scenario(`combined viewer matrix ${width} ${theme} ${lang}`, async () => {
          const ko = lang === "ko";
          await withPage(
            browser,
            { width, lang, theme, role: "viewer", fixtureOptions: { koProps: ko } },
            async ({ page, fixture, helpers }) => {
              const { l, openDatabaseByName } = helpers;
              await openDatabaseByName("Roadmap");
              await l(".db-table tbody tr").first().waitFor();
              const before = fixture.mutations.length;
              await page
                .locator(".db-view-tabs")
                .getByRole("tab", { name: VIEW_NAMES[lang].board })
                .click();
              await l(".db-board").waitFor();
              await page.waitForFunction(() => document.querySelectorAll(".db-card").length === 6);
              assert.equal(await page.locator(".db-card-move").count(), 0);
              assert.equal(await page.locator(".db-board-add-input").count(), 0);
              assert.equal(
                await page.locator(".db-card-prop-control input[type=checkbox]").count(),
                0,
              );
              await l('.db-card[data-row-id="r1"] .db-card-details-btn').click();
              await l(".db-inspector").waitFor();
              assert.equal(
                await l(".db-inspector").locator("input, select, textarea").count(),
                0,
                "viewer inspector read-only",
              );
              assert.equal(await l(".db-inspector .db-create-page-btn").count(), 0);
              await l(".db-inspector-head button").click();
              await l(".db-inspector").waitFor({ state: "hidden" });
              await l('.db-card[data-row-id="r1"] a.db-card-title').click();
              await page.waitForFunction(
                () => document.querySelector("#note-title")?.value === "Kickoff page",
              );
              await l("#blocks").waitFor();
              assert.equal(await l("#note-title").evaluate((el) => el.readOnly), true);
              assert.equal(
                await page
                  .locator('#blocks [contenteditable="true"], #blocks textarea, #m3-source')
                  .count(),
                0,
              );
              assert.equal(await page.locator(".m3-editor-modes").count(), 0);
              assert.equal(new URL(page.url()).searchParams.get("note"), "n-linked");
              assert.equal(fixture.mutations.length, before, "viewer interactions write nothing");
              assert.equal(fixture.noteWrites.length, 0, "viewer note writes zero");
              if (width === 390) {
                assert.equal(
                  await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
                  true,
                );
              }
            },
          );
        });
      }
    }
  }

  // 29. Delayed linked-row refresh race matrix: stale note/workspace must not reopen.
  for (const width of [1440, 390]) {
    for (const theme of ["light", "dark"]) {
      for (const lang of ["ko", "en"]) {
        await scenario(`combined linked nav race ${width} ${theme} ${lang}`, async () => {
          const ko = lang === "ko";
          await withPage(
            browser,
            { width, lang, theme, fixtureOptions: { koProps: ko } },
            async ({ page, fixture, helpers }) => {
              const { l, openDatabaseByName } = helpers;
              const requests = [];
              const baseServe = fixture.serve;
              let pendingHold = null;
              fixture.serve = async (route) => {
                const req = route.request();
                const path = new URL(req.url()).pathname;
                requests.push({ method: req.method(), path });
                if (req.method() === "GET" && path === "/api/workspaces") {
                  return route.fulfill({
                    json: [
                      { id: "w", role: "owner", name: "Alpha" },
                      { id: "w2", role: "owner", name: "Beta" },
                    ],
                  });
                }
                if (req.method() === "GET" && path === "/api/notes" && pendingHold) {
                  const hold = pendingHold;
                  pendingHold = null;
                  hold.started();
                  await hold.gate;
                }
                return baseServe(route);
              };
              const holdNextNotes = () => {
                let started;
                let release;
                const startedPromise = new Promise((resolve) => {
                  started = resolve;
                });
                const gate = new Promise((resolve) => {
                  release = resolve;
                });
                pendingHold = { started, gate };
                return { started: startedPromise, release };
              };
              const openBoard = async () => {
                await openDatabaseByName("Roadmap");
                await l(".db-table tbody tr").first().waitFor();
                await page
                  .locator(".db-view-tabs")
                  .getByRole("tab", { name: VIEW_NAMES[lang].board })
                  .click();
                await l(".db-board").waitFor();
                await page.waitForFunction(
                  () => document.querySelectorAll(".db-card").length === 6,
                );
              };

              await openBoard();
              const firstHold = holdNextNotes();
              const linkedTitle = l('.db-card[data-row-id="r1"] a.db-card-title');
              await linkedTitle.click();
              await firstHold.started;
              if (width === 390) await helpers.openSidebar();
              const noteResponse = page.waitForResponse(
                (res) => new URL(res.url()).pathname === "/api/notes/a",
              );
              await l(
                '#side .doc[data-note-id="a"] .page-name:visible, .drawer .doc[data-note-id="a"] .page-name:visible',
              ).click();
              await noteResponse;
              await page.waitForFunction(
                () => document.querySelector("#note-title")?.value === "Page a",
              );
              firstHold.release();
              await page.waitForTimeout(160);
              assert.equal(
                await l("#note-title").inputValue(),
                "Page a",
                "stale card cannot reopen",
              );
              assert.equal(
                requests.some((r) => r.method === "GET" && r.path === "/api/notes/n-linked"),
                false,
                "aborted note GET was never sent",
              );
              assert.equal(new URL(page.url()).searchParams.get("note"), "a");

              await openBoard();
              const workspaceHold = holdNextNotes();
              const linkedBefore = requests.filter(
                (r) => r.method === "GET" && r.path === "/api/notes/n-linked",
              ).length;
              await l('.db-card[data-row-id="r1"] a.db-card-title').click();
              await workspaceHold.started;
              if (width === 390) await helpers.openSidebar();
              await page.locator(".account:visible").first().click();
              await l(".account-menu").waitFor();
              await page.locator(".account-menu .ws-item").filter({ hasText: "Beta" }).click();
              await page.waitForFunction(
                () =>
                  localStorage.getItem("graphstead-workspace") === "w2" &&
                  [...document.querySelectorAll(".ws-trigger-name, .account-trigger-ws")].some(
                    (el) => el.textContent === "Beta",
                  ),
              );
              workspaceHold.release();
              await page.waitForTimeout(160);
              assert.equal(
                requests.filter((r) => r.method === "GET" && r.path === "/api/notes/n-linked")
                  .length,
                linkedBefore,
                "workspace switch wins and stale card does not navigate",
              );
              assert.notEqual(
                await page.evaluate(() => document.querySelector("#note-title")?.value),
                "Kickoff page",
              );
            },
          );
        });
      }
    }
  }

  // 30. Linked click modifiers, dirty cancellation and explicit editor preferences.
  await scenario("linked click guards cancellation and explicit preferences", async () => {
    await withPage(
      browser,
      { width: 1440, lang: "en", theme: "light" },
      async ({ page, fixture, helpers }) => {
        const { l, openDatabaseByName } = helpers;
        const requests = [];
        const baseServe = fixture.serve;
        fixture.serve = async (route) => {
          const req = route.request();
          requests.push({ method: req.method(), path: new URL(req.url()).pathname });
          return baseServe(route);
        };
        await page.locator('[aria-label="Page menu"]').first().click();
        await l(".page-actions-dialog").waitFor();
        await page
          .locator(".page-actions-styles .style-toggle-row", { hasText: "Markdown source" })
          .locator("button")
          .click();
        await page.keyboard.press("Escape");
        await l(".page-actions-dialog").waitFor({ state: "hidden" });
        await l("#m3-source").waitFor();
        await openDatabaseByName("Roadmap");
        await l(".db-table tbody tr").first().waitFor();
        await page.locator(".db-view-tabs").getByRole("tab", { name: "Board" }).click();
        await l(".db-board").waitFor();
        await page.waitForFunction(() => document.querySelectorAll(".db-card").length === 6);
        const link = l('.db-card[data-row-id="r1"] a.db-card-title');
        const modified = await link.evaluate((el) => {
          const event = new MouseEvent("click", {
            bubbles: true,
            cancelable: true,
            metaKey: true,
            button: 0,
          });
          const dispatchResult = el.dispatchEvent(event);
          return { dispatchResult, defaultPrevented: event.defaultPrevented };
        });
        assert.equal(modified.defaultPrevented, false, "modified click stays native");
        await page.waitForTimeout(120);
        assert.equal(await page.locator(".db-board").isVisible(), true);
        assert.equal(
          requests.some((r) => r.method === "GET" && r.path === "/api/notes/n-linked"),
          false,
        );
        await link.click();
        await page.waitForFunction(
          () => document.querySelector("#note-title")?.value === "Kickoff page",
        );
        await l("#m3-source").waitFor();
        assert.equal(await l("#m3-source").inputValue(), "## Roadmap\n\nLinked page body.");
        assert.equal(await l("#m3-source").evaluate((el) => el.readOnly), false);
        assert.equal(new URL(page.url()).searchParams.get("note"), "n-linked");
      },
    );

    await withPage(
      browser,
      { width: 1440, lang: "en", theme: "light" },
      async ({ page, fixture, helpers }) => {
        const { l, openDatabaseByName } = helpers;
        const requests = [];
        const baseServe = fixture.serve;
        fixture.serve = async (route) => {
          const req = route.request();
          requests.push({ method: req.method(), path: new URL(req.url()).pathname });
          return baseServe(route);
        };
        await l("#note-title").fill("Dirty draft");
        await openDatabaseByName("Roadmap");
        await l(".db-table tbody tr").first().waitFor();
        await page.locator(".db-view-tabs").getByRole("tab", { name: "Board" }).click();
        await l(".db-board").waitFor();
        await page.waitForFunction(() => document.querySelectorAll(".db-card").length === 6);
        page.once("dialog", (dialog) => dialog.dismiss());
        await l('.db-card[data-row-id="r1"] a.db-card-title').click();
        await page.waitForTimeout(250);
        assert.equal(
          await page.locator(".db-board").isVisible(),
          true,
          "cancelled navigation stays in database",
        );
        assert.equal(
          requests.some((r) => r.method === "GET" && r.path === "/api/notes/n-linked"),
          false,
          "cancelled navigation never fetches target note",
        );
      },
    );

    await withPage(
      browser,
      { width: 1440, lang: "en", theme: "light" },
      async ({ page, helpers }) => {
        const { l, openDatabaseByName } = helpers;
        await page.evaluate(() =>
          localStorage.setItem("graphstead-editor-surface-v1", "legacy-rows"),
        );
        await page.reload();
        await l("#blocks .blk").first().waitFor();
        await openDatabaseByName("Roadmap");
        await l(".db-table tbody tr").first().waitFor();
        await page.locator(".db-view-tabs").getByRole("tab", { name: "Board" }).click();
        await l(".db-board").waitFor();
        await page.waitForFunction(() => document.querySelectorAll(".db-card").length === 6);
        await l('.db-card[data-row-id="r1"] a.db-card-title').click();
        await page.waitForFunction(
          () => document.querySelector("#note-title")?.value === "Kickoff page",
        );
        await l("#blocks .blk").first().waitFor();
        assert.equal(
          await page.locator(".notion-canvas").count(),
          0,
          "explicit legacy preference preserved",
        );
        assert.equal(new URL(page.url()).searchParams.get("note"), "n-linked");
      },
    );
  });

  // 31. P2: origin captured before pending writes; stale linked navigation cannot replace another database/note.
  for (const width of [1440, 390]) {
    for (const lang of ["en", "ko"]) {
      const theme = lang === "ko" ? "dark" : "light";
      await scenario(`linked navigation origin and conflict guards ${width} ${lang}`, async () => {
        await withPage(browser, { width, lang, theme }, async ({ page, fixture, helpers }) => {
          const { l, openDatabaseByName } = helpers;
          const requests = [];
          const baseServe = fixture.serve;
          let pendingPut = null;
          fixture.serve = async (route) => {
            const req = route.request();
            const path = new URL(req.url()).pathname;
            const method = req.method();
            requests.push({ method, path });
            if (method === "PUT" && pendingPut && path === pendingPut.path) {
              const hold = pendingPut;
              pendingPut = null;
              hold.started();
              await hold.gate;
            }
            return baseServe(route);
          };
          const holdPut = (path) => {
            let started;
            let release;
            const startedPromise = new Promise((resolve) => {
              started = resolve;
            });
            const gate = new Promise((resolve) => {
              release = resolve;
            });
            pendingPut = { path, started, gate };
            return { started: startedPromise, release };
          };
          const doneBox = (rowId) =>
            page.locator(`.db-card[data-row-id="${rowId}"] input[type=checkbox][aria-label="Done"]`);
          const openRoadmapBoard = async () => {
            await openDatabaseByName("Roadmap");
            await l(".db-view-tabs").waitFor();
            await page
              .locator(".db-view-tabs")
              .getByRole("tab", { name: VIEW_NAMES[lang].board })
              .click();
            await l(".db-board").waitFor();
            await page.waitForFunction(() => document.querySelectorAll(".db-card").length === 6);
          };

          // 1. Held checkbox PUT + linked title click + switch to Big table.
          await openRoadmapBoard();
          const bigHold = holdPut("/api/databases/db1/rows/r1");
          const bigMark = requests.length;
          await doneBox("r1").click();
          await bigHold.started;
          await l('.db-card[data-row-id="r1"] a.db-card-title').click();
          await page.waitForTimeout(60);
          await openDatabaseByName("Big table");
          await l(".db-table tbody tr").first().waitFor();
          await page.waitForFunction(
            () => document.querySelector(".db-title-input")?.value === "Big table",
          );
          bigHold.release();
          await page.waitForTimeout(220);
          assert.equal(await l(".db-title-input").inputValue(), "Big table");
          assert.equal(await page.locator(".db-table").isVisible(), true);
          assert.equal(await page.locator(".db-board").count(), 0);
          assert.equal(
            requests
              .slice(bigMark)
              .some((r) => r.method === "GET" && r.path === "/api/notes/n-linked"),
            false,
            "stale linked GET after switching database",
          );

          // 2. Held checkbox PUT + linked title click + Page a -> Roadmap re-entry.
          await openRoadmapBoard();
          const epochHold = holdPut("/api/databases/db1/rows/r1");
          const epochMark = requests.length;
          await doneBox("r1").click();
          await epochHold.started;
          await l('.db-card[data-row-id="r1"] a.db-card-title').click();
          await page.waitForTimeout(60);
          if (width === 390) await helpers.openSidebar();
          const pageAResponse = page.waitForResponse(
            (res) => new URL(res.url()).pathname === "/api/notes/a",
          );
          await l(
            '#side .doc[data-note-id="a"] .page-name:visible, .drawer .doc[data-note-id="a"] .page-name:visible',
          ).click();
          await pageAResponse;
          await page.waitForFunction(
            () => document.querySelector("#note-title")?.value === "Page a",
          );
          await openRoadmapBoard();
          epochHold.release();
          await page.waitForTimeout(220);
          assert.equal(await l(".db-title-input").inputValue(), "Roadmap");
          assert.equal(await page.locator(".db-board").isVisible(), true);
          assert.equal(
            requests
              .slice(epochMark)
              .some((r) => r.method === "GET" && r.path === "/api/notes/n-linked"),
            false,
            "stale linked GET after note round trip",
          );

          // 3. Returning to the same database must not revive either held action.
          for (const rowId of ["r1", "r2"]) {
            await openRoadmapBoard();
            const hold = holdPut(`/api/databases/db1/rows/${rowId}`);
            const mark = requests.length;
            const url = page.url();
            await doneBox(rowId).click();
            await hold.started;
            if (rowId === "r1") {
              await l('.db-card[data-row-id="r1"] a.db-card-title').click();
            } else {
              await l('.db-card[data-row-id="r2"] .db-card-details-btn').click();
              await l(".db-inspector .db-create-page-btn").click();
              await page.keyboard.press("Escape");
              await l(".db-inspector").waitFor({ state: "hidden" });
            }
            await openDatabaseByName("Big table");
            await page.waitForFunction(
              () => document.querySelector(".db-title-input")?.value === "Big table",
            );
            await openRoadmapBoard();
            const finished = page.waitForResponse(
              (res) => res.request().method() === "PUT" && res.url().endsWith(`/rows/${rowId}`),
            );
            hold.release();
            await finished;
            await page.waitForTimeout(250);
            assert.equal(page.url(), url);
            assert.equal(await l(".db-title-input").inputValue(), "Roadmap");
            assert.equal(await l(".db-board").isVisible(), true);
            assert.deepEqual(
              requests.slice(mark).filter((r) =>
                r.path.endsWith("/open-page") || r.path.startsWith("/api/notes/"),
              ),
              [],
              `no stale page creation or note load after ${rowId} round trip`,
            );
          }

          // 4. Held checkbox PUT becomes 409; conflict stays visible and no linked GET/URL change.
          await openRoadmapBoard();
          const conflictHold = holdPut("/api/databases/db1/rows/r1");
          const conflictMark = requests.length;
          const urlBefore = page.url();
          await doneBox("r1").click();
          await conflictHold.started;
          await l('.db-card[data-row-id="r1"] a.db-card-title').click();
          await page.waitForTimeout(60);
          fixture.row("db1", "r1").rev += 1;
          fixture.db("db1").content_rev += 1;
          conflictHold.release();
          await l(".db-conflict-banner").waitFor();
          await page.waitForTimeout(220);
          assert.equal(await l(".db-conflict-banner").isVisible(), true);
          assert.equal(page.url(), urlBefore);
          assert.equal(await page.locator(".db-board").isVisible(), true);
          assert.equal(
            requests
              .slice(conflictMark)
              .some((r) => r.method === "GET" && r.path === "/api/notes/n-linked"),
            false,
            "conflicted wait never fetches linked note",
          );
        });
      });
    }
  }

  for (const status of [200, 503]) {
    await scenario(`linked navigation ignores superseded note GET ${status}`, async () => {
      await withPage(browser, {}, async ({ page, helpers }) => {
        const { l, openDatabaseByName } = helpers;
        await openDatabaseByName("Roadmap");
        await l(".db-view-tabs").getByRole("tab", { name: "Board" }).click();
        const url = page.url();
        const gate = Promise.withResolvers();
        const target = "**/api/notes/n-linked";
        await page.route(target, async (route) => {
          await gate.promise;
          if (status === 503) return route.fulfill({ status, json: { detail: "Stale failure" } });
          return route.fallback();
        });
        const started = page.waitForRequest(target);
        await l('.db-card[data-row-id="r1"] a.db-card-title').click();
        await started;
        await openDatabaseByName("Big table");
        await page.waitForFunction(
          () => document.querySelector(".db-title-input")?.value === "Big table",
        );
        const finished = page.waitForResponse(target);
        gate.resolve();
        assert.equal((await finished).status(), status);
        await page.waitForTimeout(200);
        assert.equal(page.url(), url);
        assert.equal(await l(".db-title-input").inputValue(), "Big table");
        assert.equal(await l(".db-table").isVisible(), true);
        assert.equal(await page.getByText("Stale failure").count(), 0);
      });
    });
  }

  for (const action of ["open", "create"]) {
    await scenario(`linked navigation ${action} 503 stays with its inspector row`, async () => {
      await withPage(browser, {}, async ({ page, fixture, helpers }) => {
        const { l, openDatabaseByName } = helpers;
        await openDatabaseByName("Roadmap");
        const create = action === "create";
        const rowId = create ? "r2" : "r1";
        const target = create ? "n-new-1" : "n-linked";
        const note = `**/api/notes/${target}`;
        const gate = Promise.withResolvers();
        await page.route(
          note,
          async (route) => {
            await gate.promise;
            return route.fulfill({ status: 503, json: { detail: "Temporary note failure" } });
          },
          { times: 1 },
        );

        const rowButton = l(`tr[data-row-id="${rowId}"] .db-row-open-btn`);
        await rowButton.click();
        const renamed = `Revised title ${rowId}`;
        await l(".db-inspector-title-input").fill(renamed);
        const started = page.waitForRequest(note);
        await l(".db-inspector")
          .getByText(create ? "Create wiki page" : "Open linked page", { exact: true })
          .click();
        await started;
        await page.keyboard.press("Escape");
        await l(".db-inspector").waitFor({ state: "hidden" });
        await l('tr[data-row-id="r3"] .db-row-open-btn').click();
        const other = l('.db-inspector[data-row-id="r3"]');
        await other.waitFor();
        const response = page.waitForResponse(note);
        gate.resolve();
        assert.equal((await response).status(), 503);
        await other.locator(".db-create-page-btn:enabled").waitFor();
        assert.equal(await other.locator(".db-link-status").getAttribute("data-link-status"), "none");
        assert.doesNotMatch(await other.innerText(), /Temporary note failure|Page linked/);
        assert.equal(await other.locator(".db-inline-error").count(), 0);
        assert.equal(await l(".db-save-state.rejected").count(), 0);

        await page.keyboard.press("Escape");
        await other.waitFor({ state: "hidden" });
        const status = await l(".db-save-state.rejected").innerText();
        assert.equal(fixture.row("db1", rowId).title, renamed);
        assert.ok(status.startsWith(`${renamed} — `), status);
        await rowButton.click();
        const error = l(".db-inspector .db-inline-error");
        await error.waitFor();
        assert.match(await error.innerText(), /Temporary note failure/);
        if (create) assert.match(await error.innerText(), /Page linked/);
        await l(".db-inspector").getByText("Open linked page").click();
        await page.waitForURL((u) => u.searchParams.get("note") === target);
        assert.equal(
          fixture.mutations.filter((m) => m.path.endsWith("/open-page")).length,
          create ? 1 : 0,
        );
      });
    });

    for (const failure of ["refresh conflict", "note 503"]) {
      await scenario(`linked navigation ${action} ${failure}`, async () => {
        await withPage(browser, {}, async ({ page, fixture, helpers }) => {
          const { l, openDatabaseByName } = helpers;
          await openDatabaseByName("Roadmap");
          await l(".db-view-tabs").getByRole("tab", { name: "Board" }).click();
          await l(".db-card").waitFor();
          const url = page.url();
          const create = action === "create";
          const target = create ? "n-new-1" : "n-linked";
          const gate = Promise.withResolvers();
          const notes = /\/api\/notes(?:\?.*)?$/;
          const refresh = page.waitForRequest(notes);
          let loads = 0;
          let posts = 0;
          page.on("request", (req) => {
            if (req.url().endsWith(`/api/notes/${target}`)) loads++;
            if (req.method() === "POST" && req.url().endsWith("/open-page")) posts++;
          });
          if (failure === "refresh conflict") {
            await page.route(notes, async (route) => {
              await gate.promise;
              return route.fallback();
            });
          } else {
            await page.route(
              `**/api/notes/${target}`,
              (route) => route.fulfill({ status: 503, json: { detail: "Temporary note failure" } }),
              { times: 1 },
            );
          }
          if (create) {
            await l('.db-card[data-row-id="r2"] .db-card-details-btn').click();
            await l(".db-inspector .db-create-page-btn").click();
          } else {
            await l('.db-card[data-row-id="r1"] a.db-card-title').click();
          }
          await refresh;
          if (failure === "refresh conflict") {
            if (create) {
              await page.keyboard.press("Escape");
              await l(".db-inspector").waitFor({ state: "hidden" });
            }
            fixture.row("db1", "r1").rev++;
            fixture.db("db1").content_rev++;
            await l('.db-card[data-row-id="r1"] input[aria-label="Done"]').click();
            await l(".db-conflict-banner").waitFor();
            const finished = page.waitForResponse(notes);
            gate.resolve();
            await finished;
            await page.waitForTimeout(200);
            assert.equal(await l(".db-conflict-banner").isVisible(), true);
            assert.equal(page.url(), url);
            assert.equal(loads, 0);
          } else {
            const error = l(create ? ".db-inspector .db-inline-error" : ".db-save-state.rejected");
            await error.waitFor();
            assert.match(await error.innerText(), /Temporary note failure/);
            assert.equal(page.url(), url);
            assert.equal(loads, 1);
            if (create) {
              assert.match(await error.innerText(), /Page linked/);
              assert.equal(fixture.row("db1", "r2").note_id, target);
              assert.equal(await l(".db-create-page-btn").count(), 0);
              await l(".db-inspector").getByText("Open linked page").click();
              await page.waitForURL((u) => u.searchParams.get("note") === target);
              assert.equal(loads, 2);
            }
          }
          assert.equal(posts, create ? 1 : 0);
        });
      });
    }
  }

  // 32. P2: workspace switch clears stale deep-link parameters without losing unrelated query.
  for (const width of [1440, 390]) {
    for (const lang of ["en", "ko"]) {
      const theme = lang === "ko" ? "dark" : "light";
      await scenario(`workspace switch clears stale deep link ${width} ${lang}`, async () => {
        await withPage(browser, { width, lang, theme }, async ({ page, fixture, helpers }) => {
          const { l, openDatabaseByName } = helpers;
          const baseServe = fixture.serve;
          fixture.serve = async (route) => {
            const req = route.request();
            const url = new URL(req.url());
            if (req.method() === "GET" && url.pathname === "/api/workspaces") {
              return route.fulfill({
                json: [
                  { id: "w", role: "owner", name: "Alpha" },
                  { id: "w2", role: "owner", name: "Beta" },
                ],
              });
            }
            if (req.method() === "GET" && url.pathname === "/api/session") {
              return route.fulfill({
                json: {
                  csrf: "fixture",
                  workspace_id: req.headers()["x-workspace-id"] || "w",
                  role: "owner",
                  user: { id: "u", display_name: "User", is_admin: false },
                },
              });
            }
            return baseServe(route);
          };
          await page.goto("https://example.invalid/?workspace=w&note=a&keep=1");
          await page.waitForFunction(
            () => document.querySelector("#note-title")?.value === "Page a",
          );
          await openDatabaseByName("Roadmap");
          await l(".db-table tbody tr").first().waitFor();
          await page
            .locator(".db-view-tabs")
            .getByRole("tab", { name: VIEW_NAMES[lang].board })
            .click();
          await l(".db-board").waitFor();
          await page.waitForFunction(() => document.querySelectorAll(".db-card").length === 6);
          await l('.db-card[data-row-id="r1"] a.db-card-title').click();
          await page.waitForFunction(
            () => document.querySelector("#note-title")?.value === "Kickoff page",
          );
          let params = new URL(page.url()).searchParams;
          assert.equal(params.get("workspace"), "w");
          assert.equal(params.get("note"), "n-linked");
          assert.equal(params.get("keep"), "1");
          if (width === 390) await helpers.openSidebar();
          await page.locator(".account:visible").first().click();
          await l(".account-menu").waitFor();
          await page.locator(".account-menu .ws-item").filter({ hasText: "Beta" }).click();
          await page.waitForFunction(
            () =>
              localStorage.getItem("graphstead-workspace") === "w2" &&
              [...document.querySelectorAll(".ws-trigger-name, .account-trigger-ws")].some(
                (el) => el.textContent === "Beta",
              ) &&
              !new URLSearchParams(location.search).has("note"),
          );
          params = new URL(page.url()).searchParams;
          assert.equal(params.has("note"), false, "stale note removed on workspace switch");
          assert.equal(params.has("workspace"), false, "stale workspace removed");
          assert.equal(params.get("keep"), "1", "unrelated query parameter preserved");
          await page.reload();
          await page.waitForFunction(
            () =>
              [...document.querySelectorAll(".ws-trigger-name, .account-trigger-ws")].some(
                (el) => el.textContent === "Beta",
              ),
          );
          await page.waitForTimeout(150);
          assert.equal(await page.evaluate(() => localStorage.getItem("graphstead-workspace")), "w2");
          assert.notEqual(
            await page.evaluate(() => document.querySelector("#note-title")?.value ?? ""),
            "Kickoff page",
          );
          params = new URL(page.url()).searchParams;
          assert.equal(params.has("note"), false);
          assert.equal(params.has("workspace"), false);
          assert.equal(params.get("keep"), "1");
        });
      });
    }
  }

  // 33. P2: mobile tab labels keep intrinsic width, do not overlap, and last tab is reachable.
  for (const lang of ["en", "ko"]) {
    for (const theme of ["light", "dark"]) {
      await scenario(`mobile tab label containment ${lang} ${theme}`, async () => {
        await withPage(browser, { width: 390, lang, theme }, async ({ page, helpers }) => {
          const { l, openDatabaseByName } = helpers;
          await openDatabaseByName("Roadmap");
          await l(".db-table tbody tr").first().waitFor();
          const tabs = page.locator('.db-view-tabs [role="tab"]');
          const info = await page.evaluate(() => {
            const list = document.querySelector(".db-view-tabs");
            const nodes = [...document.querySelectorAll('.db-view-tabs [role="tab"]')];
            return {
              overflowX: getComputedStyle(list).overflowX,
              listScrollWidth: list.scrollWidth,
              listClientWidth: list.clientWidth,
              rects: nodes.map((node) => {
                const rect = node.getBoundingClientRect();
                return {
                  text: node.textContent.trim(),
                  left: rect.left,
                  right: rect.right,
                  width: rect.width,
                  scrollWidth: node.scrollWidth,
                  clientWidth: node.clientWidth,
                };
              }),
            };
          });
          assert.ok(info.rects.length >= 4);
          for (const rect of info.rects) {
            assert.ok(rect.width > 0, `tab ${rect.text} width`);
            assert.ok(
              rect.scrollWidth <= rect.clientWidth + 1,
              `tab ${rect.text} contained ${rect.scrollWidth} <= ${rect.clientWidth}`,
            );
          }
          const sorted = info.rects.slice().sort((a, b) => a.left - b.left);
          for (let i = 1; i < sorted.length; i++) {
            assert.ok(
              sorted[i - 1].right <= sorted[i].left + 0.5,
              `tab overlap ${sorted[i - 1].text} ${sorted[i - 1].right} > ${sorted[i].text} ${sorted[i].left}`,
            );
          }
          assert.equal(info.overflowX, "auto");
          assert.ok(info.listScrollWidth > info.listClientWidth);
          const last = tabs.last();
          await last.scrollIntoViewIfNeeded();
          const reachable = await page.evaluate(() => {
            const list = document.querySelector(".db-view-tabs");
            const nodes = [...document.querySelectorAll('.db-view-tabs [role="tab"]')];
            const lastNode = nodes.at(-1);
            const listRect = list.getBoundingClientRect();
            const lastRect = lastNode.getBoundingClientRect();
            return {
              listLeft: listRect.left,
              listRight: listRect.right,
              left: lastRect.left,
              right: lastRect.right,
            };
          });
          assert.ok(
            reachable.left >= reachable.listLeft - 1 &&
              reachable.right <= reachable.listRight + 1,
            `last tab reachable ${JSON.stringify(reachable)}`,
          );
          await last.click();
          await page.waitForFunction(
            (name) => {
              const active = document.querySelector(
                '.db-view-tabs [role="tab"][aria-selected="true"]',
              );
              return Boolean(active && active.textContent.includes(name));
            },
            VIEW_NAMES[lang].list,
          );
          await l(".db-list").waitFor();
        });
      });
    }
  }

  // 34. P2: 820px coarse-pointer touch controls.
  for (const lang of ["en", "ko"]) {
    for (const theme of ["light", "dark"]) {
      await scenario(`coarse pointer touch controls 820 ${lang} ${theme}`, async () => {
        await withPage(
          browser,
          { width: 820, height: 900, hasTouch: true, lang, theme },
          async ({ page, helpers }) => {
            const { l, openDatabaseByName } = helpers;
            assert.equal(
              await page.evaluate(() => matchMedia("(pointer: coarse)").matches),
              true,
              "coarse pointer media matches",
            );
            await openDatabaseByName("Roadmap");
            await l(".db-table tbody tr").first().waitFor();
            await assertTouchTargets(
              page,
              [
                ".db-title-input",
                ".db-header-actions .btn.icon",
                ".db-search-wrap .db-filter-input",
              ],
              `${lang} ${theme} 820 table controls`,
            );
            await page
              .locator(".db-view-tabs")
              .getByRole("tab", { name: VIEW_NAMES[lang].board })
              .click();
            await l(".db-board").waitFor();
            await page.waitForFunction(() => document.querySelectorAll(".db-card").length === 6);
            await assertTouchTargets(
              page,
              [
                ".db-title-input",
                ".db-header-actions .btn.icon",
                ".db-search-wrap .db-filter-input",
                ".db-card-title",
                ".db-board-group .field",
              ],
              `${lang} ${theme} 820 board controls`,
            );
          },
        );
      });
    }
  }

  // Phase 2: NotePropertiesBar covers all seven property types, free-form values,
  // IME-safe commits, additions, conflicts, discard, legacy selections and permission loss.
  await scenario("note properties bar seven types freeform ime conflicts and permission loss", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture }) => {
      const l = (selector) => page.locator(selector).first();
      const waitFor = async (pred, msg, timeout = 6000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (pred()) return;
          await page.waitForTimeout(20);
        }
        assert.ok(pred(), msg);
      };
      const edits = () => fixture.notePropertyWrites;
      const lastEdit = () => edits().at(-1);
      const setValue = async (selector, value) => {
        const el = page.locator(selector).first();
        await el.fill(value);
        await el.press("Enter");
      };
      await l(".np-bar").waitFor();
      // Attach the open note to Roadmap from the bar menu.
      await l(".np-bar-head .np-action-btn").click();
      await page.locator(".pop").getByText("Roadmap", { exact: true }).click();
      await waitFor(() => fixture.db("db1").rows.some((r) => r.note_id === "a"), "note attached to roadmap");
      await page.waitForFunction(() =>
        Boolean(document.querySelector('.np-row[data-prop-id="note"]')),
      );
      for (const id of ["status", "due", "points", "done", "tags", "link", "note"]) {
        assert.equal(await page.locator(`.np-row[data-prop-id="${id}"]`).count(), 1, `row ${id}`);
      }

      // text
      await setValue('.np-row[data-prop-id="note"] input', "Hello world");
      await waitFor(() => edits().length === 1, "text save");
      assert.deepEqual(lastEdit().body, { properties: { note: "Hello world" }, expected_rev: 0 });
      // checkbox true then false keeps booleans
      await l('.np-row[data-prop-id="done"] input[type="checkbox"]').check();
      await waitFor(() => edits().length === 2, "checkbox true");
      assert.deepEqual(lastEdit().body, { properties: { done: true }, expected_rev: 1 });
      await l('.np-row[data-prop-id="done"] input[type="checkbox"]').uncheck();
      await waitFor(() => edits().length === 3, "checkbox false");
      assert.deepEqual(lastEdit().body, { properties: { done: false }, expected_rev: 2 });
      // number 0, invalid draft retained, then 12.5
      await setValue('.np-row[data-prop-id="points"] input', "0");
      await waitFor(() => edits().length === 4, "number zero");
      assert.deepEqual(lastEdit().body, { properties: { points: 0 }, expected_rev: 3 });
      await setValue('.np-row[data-prop-id="points"] input', "abc");
      await l('.np-row[data-prop-id="points"] .np-row-error').waitFor();
      assert.ok((await l('.np-row[data-prop-id="points"] .np-row-error').textContent()).includes("valid number"));
      assert.equal(edits().length, 4, "invalid number does not save or clear");
      assert.equal(await l('.np-row[data-prop-id="points"] input').inputValue(), "abc");
      await setValue('.np-row[data-prop-id="points"] input', "12.5");
      await waitFor(() => edits().length === 5, "number fixed");
      assert.deepEqual(lastEdit().body, { properties: { points: 12.5 }, expected_rev: 4 });
      // date invalid kept, valid saved, clear sends null
      await setValue('.np-row[data-prop-id="due"] input', "2024-02-30");
      await l('.np-row[data-prop-id="due"] .np-row-error').waitFor();
      assert.equal(edits().length, 5, "invalid date kept as draft");
      await setValue('.np-row[data-prop-id="due"] input', "2024-02-29");
      await waitFor(() => edits().length === 6, "date save");
      assert.deepEqual(lastEdit().body, { properties: { due: "2024-02-29" }, expected_rev: 5 });
      await l('.np-row[data-prop-id="due"] .np-clear-btn').click();
      await waitFor(() => edits().length === 7, "date clear");
      assert.deepEqual(lastEdit().body, { properties: { due: null }, expected_rev: 6 });
      // url rejects credentials, accepts http(s)
      await setValue('.np-row[data-prop-id="link"] input', "https://u:p@example.invalid/x");
      await l('.np-row[data-prop-id="link"] .np-row-error').waitFor();
      assert.equal(edits().length, 7, "credential URL rejected locally");
      await setValue('.np-row[data-prop-id="link"] input', "https://example.invalid/x");
      await waitFor(() => edits().length === 8, "url save");
      assert.deepEqual(lastEdit().body, {
        properties: { link: "https://example.invalid/x" },
        expected_rev: 7,
      });
      // select
      await l('.np-row[data-prop-id="status"] select').selectOption("Done");
      await waitFor(() => edits().length === 9, "select save");
      assert.deepEqual(lastEdit().body, { properties: { status: "Done" }, expected_rev: 8 });
      // configured multi select adds then removes; removal persists an array
      await l('.np-row[data-prop-id="tags"] .np-chip-add').click();
      await page.locator(".pop").getByText("RAG", { exact: true }).click();
      await waitFor(() => edits().length === 10, "tag add");
      assert.deepEqual(lastEdit().body, { properties: { tags: ["RAG"] }, expected_rev: 9 });
      await l('.np-row[data-prop-id="tags"] .np-chip-add').click();
      await page.locator(".pop").getByText("Wiki", { exact: true }).click();
      await waitFor(() => edits().length === 11, "tag second add");
      assert.deepEqual(lastEdit().body, { properties: { tags: ["RAG", "Wiki"] }, expected_rev: 10 });
      await l('.np-row[data-prop-id="tags"] button[aria-label*="RAG"]').click();
      await waitFor(() => edits().length === 12, "tag remove");
      assert.deepEqual(lastEdit().body, { properties: { tags: ["Wiki"] }, expected_rev: 11 });

      // New free-form select property (empty options list) and free-form multi property.
      await page.locator(".np-bar-head").getByRole("button", { name: /Add property/ }).click();
      await l(".np-add-prop-dlg").waitFor();
      assert.ok(await l(".np-add-prop-dlg").evaluate((el) => el.classList.contains("dlg")));
      assert.ok(await l(".np-add-prop-dlg [class*=share-sub]").isVisible());
      await page.locator(".np-add-prop-dlg [role=tab]").getByText("New", { exact: true }).click();
      await l('.np-add-prop-dlg input[aria-label="Property name"]').fill("Stage");
      await l('.np-add-prop-dlg select[aria-label="Property type"]').selectOption("select");
      await l(".np-add-prop-dlg").getByRole("button", { name: "Create & add" }).click();
      await l(".np-add-prop-dlg").waitFor({ state: "hidden" });
      await page.waitForFunction(() => Boolean(document.querySelector('.np-row[data-prop-id="stage"] input')));
      assert.equal(await l('.np-row[data-prop-id="stage"] select').count(), 0, "empty options use free-form input");
      await setValue('.np-row[data-prop-id="stage"] input', "Custom stage");
      await waitFor(() => edits().length === 13, "freeform select save");
      assert.deepEqual(lastEdit().body, {
        properties: { stage: "Custom stage" },
        expected_rev: 12,
      });

      await page.locator(".np-bar-head").getByRole("button", { name: /Add property/ }).click();
      await l(".np-add-prop-dlg").waitFor();
      await page.locator(".np-add-prop-dlg [role=tab]").getByText("New", { exact: true }).click();
      await l('.np-add-prop-dlg input[aria-label="Property name"]').fill("Labels");
      await l('.np-add-prop-dlg select[aria-label="Property type"]').selectOption("multi_select");
      await l(".np-add-prop-dlg").getByRole("button", { name: "Create & add" }).click();
      await l(".np-add-prop-dlg").waitFor({ state: "hidden" });
      await page.waitForFunction(() => Boolean(document.querySelector('.np-row[data-prop-id="labels"]')));
      const labelsCreated = fixture.propertyWrites.at(-1).body;
      assert.equal(labelsCreated.id, "labels");
      assert.deepEqual(labelsCreated.options, []);
      await l('.np-row[data-prop-id="labels"] input').fill("alpha");
      await l('.np-row[data-prop-id="labels"] input').press("Enter");
      await waitFor(() => edits().length === 14, "freeform multi add");
      assert.deepEqual(lastEdit().body, { properties: { labels: ["alpha"] }, expected_rev: 13 });
      await l('.np-row[data-prop-id="labels"] input').fill("beta");
      await l('.np-row[data-prop-id="labels"] .np-chip-add').click();
      await waitFor(() => edits().length === 15, "freeform multi button add");
      assert.deepEqual(lastEdit().body, {
        properties: { labels: ["alpha", "beta"] },
        expected_rev: 14,
      });
      await l('.np-row[data-prop-id="labels"] button[aria-label*="alpha"]').click();
      await waitFor(() => edits().length === 16, "freeform multi remove");
      assert.deepEqual(lastEdit().body, { properties: { labels: ["beta"] }, expected_rev: 15 });
      await l('.np-row[data-prop-id="labels"] button[aria-label*="beta"]').click();
      await waitFor(() => edits().length === 17, "freeform multi empty array");
      assert.deepEqual(lastEdit().body, { properties: { labels: [] }, expected_rev: 16 });

      // Pending option input is included when creating a configured option list.
      await page.locator(".np-bar-head").getByRole("button", { name: /Add property/ }).click();
      await l(".np-add-prop-dlg").waitFor();
      await page.locator(".np-add-prop-dlg [role=tab]").getByText("New", { exact: true }).click();
      await l('.np-add-prop-dlg input[aria-label="Property name"]').fill("Priority");
      await l('.np-add-prop-dlg select[aria-label="Property type"]').selectOption("select");
      await l(".np-add-prop-dlg .np-option-input-row input").fill("High");
      await l(".np-add-prop-dlg").getByRole("button", { name: "Create & add" }).click();
      await l(".np-add-prop-dlg").waitFor({ state: "hidden" });
      const priorityCreated = fixture.propertyWrites.at(-1).body;
      assert.equal(priorityCreated.id, "priority");
      assert.deepEqual(priorityCreated.options, [{ value: "High", color: "gray" }]);

      // Unfamiliar legacy select value stays selectable after a background focus refresh.
      const currentNoteProps = fixture.noteProps.get("a");
      fixture.noteProps.set("a", {
        rev: currentNoteProps.rev + 1,
        properties: { ...currentNoteProps.properties, status: "Legacy status" },
      });
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.waitForFunction(
        () => document.querySelector('.np-row[data-prop-id="status"] select')?.value === "Legacy status",
      );
      await l('.np-row[data-prop-id="status"] select').selectOption("Done");
      await waitFor(() => edits().length === 18, "legacy select change");
      assert.equal(lastEdit().body.expected_rev, currentNoteProps.rev + 1);

      // Korean IME: Enter during composition is ignored; blur defers commit until compositionend.
      const noteInput = l('.np-row[data-prop-id="note"] input');
      await noteInput.focus();
      await noteInput.evaluate((el) => el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
      await noteInput.fill("한글 초안");
      await noteInput.press("Enter");
      await page.waitForTimeout(120);
      assert.equal(edits().length, 18, "Enter during composition does not save");
      await noteInput.blur();
      await page.waitForTimeout(80);
      assert.equal(edits().length, 18, "blur during composition defers commit");
      await noteInput.evaluate((el) => el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
      await waitFor(() => edits().length === 19, "deferred commit after compositionend");
      assert.deepEqual(lastEdit().body, { properties: { note: "한글 초안" }, expected_rev: lastEdit().body.expected_rev });

      // Existing global property: adding focuses the editor without creating or claiming persistence.
      const currentProps = fixture.noteProps.get("a");
      fixture.globalProps.set("extra_global", {
        id: "extra_global",
        name: "Extra global",
        type: "text",
        rev: 1,
      });
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.waitForTimeout(150);
      const propertyCreatesBefore = fixture.propertyWrites.length;
      await page.locator(".np-bar-head").getByRole("button", { name: /Add property/ }).click();
      await l(".np-add-prop-dlg").waitFor();
      await l(".np-existing-list").getByRole("button", { name: /Extra global/ }).click();
      await l(".np-add-prop-dlg").waitFor({ state: "hidden" });
      await page.waitForFunction(() => Boolean(document.querySelector('.np-row[data-prop-id="extra_global"]')));
      assert.equal(fixture.propertyWrites.length, propertyCreatesBefore, "reuse does not create a property");
      await page.waitForFunction(() =>
        document.activeElement?.closest('.np-row[data-prop-id="extra_global"]') !== null,
      );
      assert.equal(
        fixture.noteProps.get("a").properties.extra_global,
        undefined,
        "adding existing property alone does not persist a value",
      );
      await setValue('.np-row[data-prop-id="extra_global"] input', "Extra value");
      await waitFor(() => edits().length === 20, "reused property value saves");
      assert.deepEqual(lastEdit().body, {
        properties: { extra_global: "Extra value" },
        expected_rev: currentProps.rev,
      });

      // 409 conflict keeps local draft, shows server/local values, allows explicit retry or discard.
      let beforeConflict = fixture.noteProps.get("a");
      fixture.noteProps.set("a", {
        rev: beforeConflict.rev + 1,
        properties: { ...beforeConflict.properties, points: 99 },
      });
      const pointsInput = l('.np-row[data-prop-id="points"] input');
      await pointsInput.fill("5");
      await pointsInput.press("Enter");
      await l(".np-conflict-panel").waitFor();
      const conflictText = await l(".np-conflict-panel").textContent();
      assert.ok(conflictText.includes("Server value") && conflictText.includes("99"));
      assert.ok(conflictText.includes("Your value") && conflictText.includes("5"));
      assert.equal(await pointsInput.inputValue(), "5", "draft kept during conflict");
      assert.equal(fixture.notes.get("a").body, "# Fixture a\n\nOriginal note body.", "note body untouched");
      assert.equal(
        await l(".np-conflict-panel .btn.pri").textContent(),
        "Retry save",
      );
      const writesBeforeRetry = edits().length;
      await l(".np-conflict-panel .btn.pri").click();
      await waitFor(() => edits().length === writesBeforeRetry + 1, "conflict retry save");
      assert.equal(lastEdit().body.expected_rev, beforeConflict.rev + 1);
      assert.deepEqual(lastEdit().body.properties, { points: 5 });
      await l(".np-conflict-panel").waitFor({ state: "hidden" });
      assert.equal(await pointsInput.inputValue(), "5");

      // Explicit discard restores the latest server value.
      beforeConflict = fixture.noteProps.get("a");
      fixture.noteProps.set("a", {
        rev: beforeConflict.rev + 1,
        properties: { ...beforeConflict.properties, points: 7 },
      });
      await pointsInput.fill("8");
      await pointsInput.press("Enter");
      await l(".np-conflict-panel").waitFor();
      await l(".np-conflict-panel .btn.line").click();
      await l(".np-conflict-panel").waitFor({ state: "hidden" });
      assert.equal(await pointsInput.inputValue(), "7");
      assert.equal(fixture.noteProps.get("a").properties.points, 7);

      // Permission loss on write clears protected data instead of leaving values on screen.
      const origServe = fixture.serve;
      fixture.serve = async (route) => {
        const req = route.request();
        if (req.method() === "PUT" && new URL(req.url()).pathname === "/api/notes/a/properties") {
          fixture.serve = origServe;
          return route.fulfill({ status: 403, json: { detail: "Forbidden" } });
        }
        return origServe(route);
      };
      const noteInput2 = l('.np-row[data-prop-id="note"] input');
      await noteInput2.fill("Forbidden change");
      await noteInput2.press("Enter");
      await l(".np-bar .db-inline-error").waitFor();
      assert.ok((await l(".np-bar .db-inline-error").textContent()).includes("no longer have access"));
      assert.equal(await page.locator(".np-row").count(), 0, "protected values removed");
    });
  });

  // Phase 2: server-backed link dialog pagination, search, dedup, 100 cap, conflict preservation.
  await scenario("link documents candidate paging search dedup cap conflict reconcile", async () => {
    await withPage(
      browser,
      { width: 1440, lang: "en", theme: "light", fixtureOptions: { manyNotes: true } },
      async ({ page, fixture, helpers }) => {
        const { l, openDatabaseByName } = helpers;
        const waitFor = async (pred, msg, timeout = 7000) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (pred()) return;
            await page.waitForTimeout(20);
          }
          assert.ok(pred(), msg);
        };
        await openDatabaseByName("Roadmap");
        await l(".db-table tbody tr").first().waitFor();
        await page.locator(".db-link-docs-btn").click();
        const dialog = page.locator(".db-link-docs-dlg");
        await dialog.waitFor();
        assert.ok(await dialog.evaluate((el) => el.classList.contains("dlg")));
        const search = dialog.locator('input[type="search"]');
        const items = dialog.locator(".db-link-docs-item");
        await page.waitForFunction(() => document.querySelectorAll(".db-link-docs-item").length === 50);
        assert.equal(await items.count(), 50, "first candidate page has 50 items");
        assert.ok((await items.first().textContent()).includes("Candidate 001"));
        await dialog.getByRole("button", { name: "Load more documents" }).click();
        await page.waitForFunction(() => document.querySelectorAll(".db-link-docs-item").length === 100);
        await dialog.getByRole("button", { name: "Load more documents" }).click();
        await page.waitForFunction(() => document.querySelectorAll(".db-link-docs-item").length === 132);
        const titles = await items.locator(".db-link-docs-title").allTextContents();
        assert.equal(new Set(titles).size, titles.length, "candidate pages deduplicate by id");
        assert.equal(await dialog.getByRole("button", { name: "Load more documents" }).count(), 0);

        // Already-linked badge is server-backed and independent of the active query.
        await search.fill("Kickoff");
        await page.waitForFunction(() => document.querySelectorAll(".db-link-docs-item").length === 1);
        const kickoff = items.first();
        assert.ok((await kickoff.textContent()).includes("Already linked"));
        assert.equal(await kickoff.locator('input[type="checkbox"]').isChecked(), true);
        assert.equal(await kickoff.locator('input[type="checkbox"]').isDisabled(), true);
        await search.fill("");
        await page.waitForFunction(() => document.querySelectorAll(".db-link-docs-item").length === 50);

        // Selection survives search changes and is deduplicated.
        await items.filter({ hasText: "Candidate 001" }).locator('input[type="checkbox"]').check();
        assert.ok((await dialog.locator(".db-link-docs-selection").textContent()).includes("1 of 100"));
        // IME-safe search waits for compositionend before querying.
        const candidateQueries = [];
        const origServe = fixture.serve;
        fixture.serve = async (route) => {
          const url = new URL(route.request().url());
          if (url.pathname === "/api/databases/db1/attach-candidates") {
            candidateQueries.push(url.searchParams.get("q") || "");
          }
          return origServe(route);
        };
        await search.evaluate((el) => el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
        await search.fill("Candidate 129");
        await page.waitForTimeout(420);
        assert.equal(candidateQueries.some((q) => q.includes("Candidate 129")), false, "no search while composing");
        await search.evaluate((el) => el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
        await page.waitForFunction(() => document.querySelectorAll(".db-link-docs-item").length === 1);
        assert.ok(candidateQueries.some((q) => q === "Candidate 129"), "search query after compositionend");
        assert.ok((await items.first().textContent()).includes("Candidate 129"));
        await items.first().locator('input[type="checkbox"]').check();
        assert.ok((await dialog.locator(".db-link-docs-selection").textContent()).includes("2 of 100"));
        fixture.serve = origServe;
        await search.fill("");
        await page.waitForFunction(() => document.querySelectorAll(".db-link-docs-item").length === 50);
        assert.equal(
          await items.filter({ hasText: "Candidate 001" }).locator('input[type="checkbox"]').isChecked(),
          true,
          "selection preserved across search pages",
        );

        // 100-item selection cap with localized feedback.
        const clickAllVisible = async () => {
          await page.evaluate(() => {
            for (const box of document.querySelectorAll(
              '.db-link-docs-item input[type="checkbox"]:not(:disabled)',
            )) {
              if (!box.checked) box.click();
            }
          });
        };
        // Currently 2 selected (Candidate 001 and 129); fill the rest of page one.
        await clickAllVisible();
        await page.waitForFunction(
          () => document.querySelector(".db-link-docs-selection")?.textContent?.includes("51 of 100"),
        );
        await dialog.getByRole("button", { name: "Load more documents" }).click();
        await page.waitForFunction(() => document.querySelectorAll(".db-link-docs-item").length === 100);
        await clickAllVisible();
        await page.waitForFunction(
          () => document.querySelector(".db-link-docs-selection")?.textContent?.includes("100 of 100"),
        );
        await dialog.getByRole("button", { name: "Load more documents" }).click();
        await page.waitForFunction(() => document.querySelectorAll(".db-link-docs-item").length === 132);
        const extra = items.filter({ hasText: "Candidate 101" }).locator('input[type="checkbox"]');
        await extra.click();
        await dialog.locator(".db-inline-error").waitFor();
        assert.ok((await dialog.locator(".db-inline-error").textContent()).includes("at most 100"));
        assert.equal(await extra.isChecked(), false, "101st candidate is not selected");
        await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
        await dialog.waitFor({ state: "hidden" });

        // Conflict preserves selection and origin, then retry succeeds with refreshed db rev.
        await page.locator(".db-link-docs-btn").click();
        await dialog.waitFor();
        await page.waitForFunction(() => document.querySelectorAll(".db-link-docs-item").length === 50);
        const cand1 = items.filter({ hasText: "Candidate 001" }).locator('input[type="checkbox"]');
        await cand1.check();
        fixture.db("db1").rev += 1;
        const attachBefore = fixture.mutations.filter((m) => m.path.endsWith("/attach-notes")).length;
        await dialog.locator('button[type="submit"]').click();
        await waitFor(
          () => fixture.mutations.filter((m) => m.path.endsWith("/attach-notes")).length === attachBefore + 1,
          "stale attach sent",
        );
        await dialog.locator(".db-inline-error").waitFor();
        assert.equal(await dialog.isVisible(), true, "dialog stays open on recoverable conflict");
        assert.equal(await cand1.isChecked(), true, "selection preserved on conflict");
        assert.equal(
          fixture.mutations.filter((m) => m.path.endsWith("/attach-notes")).at(-1).body.expected_db_rev,
          fixture.db("db1").rev - 1,
          "first attach used stale rev",
        );
        await dialog.locator('button[type="submit"]').click();
        await dialog.waitFor({ state: "hidden" });
        const attachMutations = fixture.mutations.filter((m) => m.path.endsWith("/attach-notes"));
        assert.equal(attachMutations.at(-1).body.expected_db_rev, fixture.db("db1").rev, "retry used refreshed rebuilt rev");
        assert.ok(fixture.db("db1").rows.some((r) => r.note_id === "cand-001"), "candidate attached");

        // already_attached reconciliation removes only completed selections.
        await page.locator(".db-link-docs-btn").click();
        await dialog.waitFor();
        await page.waitForFunction(() => document.querySelectorAll(".db-link-docs-item").length === 50);
        await search.fill("Candidate 002");
        await page.waitForFunction(() => document.querySelectorAll(".db-link-docs-item").length === 1);
        await items.first().locator('input[type="checkbox"]').check();
        await search.fill("Candidate 003");
        await page.waitForFunction(
          () =>
            document.querySelectorAll(".db-link-docs-item").length === 1 &&
            document.querySelector(".db-link-docs-item")?.textContent?.includes("Candidate 003"),
        );
        await items.first().locator('input[type="checkbox"]').check();
        assert.ok((await dialog.locator(".db-link-docs-selection").textContent()).includes("2 of 100"));
        // Simulate another window linking Candidate 002 before submit.
        const nextPos = fixture.db("db1").rows.reduce((max, r) => Math.max(max, r.position), -1) + 1;
        fixture.db("db1").rows.push({
          id: "external-cand-002",
          database_id: "db1",
          note_id: "cand-002",
          restricted: false,
          title: "Candidate 002",
          icon: "",
          cover: "",
          values: {},
          position: nextPos,
          rev: 1,
          created: "2026-01-01T00:00:00Z",
          updated: "2026-01-01T00:00:00Z",
        });
        const rowsBefore = fixture.db("db1").rows.length;
        await dialog.locator('button[type="submit"]').click();
        await dialog.waitFor({ state: "hidden" });
        assert.equal(fixture.db("db1").rows.length, rowsBefore + 1, "only unattached candidate created a row");
        assert.ok(fixture.db("db1").rows.some((r) => r.note_id === "cand-003"));
        assert.equal(
          fixture.db("db1").rows.filter((r) => r.note_id === "cand-002").length,
          1,
          "already attached candidate not duplicated",
        );
        await page.locator(".db-link-docs-btn").click();
        await dialog.waitFor();
        await search.fill("Candidate 002");
        await page.waitForFunction(
          () =>
            document.querySelectorAll(".db-link-docs-item").length === 1 &&
            document.querySelector(".db-link-docs-item")?.textContent?.includes("Already linked"),
        );
        await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      },
    );
  });

  // Phase 2: property manager global reuse/collision/409, collaboration 409 non-reload,
  // restricted duplicate and delete copy distinctions.
  await scenario("database property manager globals collaboration restricted and delete copy", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      const waitFor = async (pred, msg, timeout = 6000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (pred()) return;
          await page.waitForTimeout(20);
        }
        assert.ok(pred(), msg);
      };
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      fixture.globalProps.set("extra_global", {
        id: "extra_global",
        name: "Extra Global",
        type: "text",
        rev: 1,
      });
      fixture.globalProps.set("owner", { id: "owner", name: "Owner", type: "text", rev: 1 });
      const propertyGets = [];
      const origServe = fixture.serve;
      let failNextSchemaForId = false;
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (req.method() === "GET" && url.pathname === "/api/properties") propertyGets.push(Date.now());
        if (req.method() === "PUT" && url.pathname === "/api/databases/db1" && failNextSchemaForId) {
          failNextSchemaForId = false;
          return route.fulfill({ status: 409, json: { detail: "property_id_in_use" } });
        }
        return origServe(route);
      };

      await page.getByRole("button", { name: "Manage properties" }).click();
      const manager = page.locator(".db-prop-manager");
      await manager.waitFor();
      assert.ok(await manager.evaluate((el) => el.classList.contains("dlg")));
      // Existing global definition can be added directly without creating a new property.
      const globalButton = manager.getByRole("button", { name: /Add global property: Extra Global/ });
      await globalButton.waitFor();
      const schemaPutsBefore = fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1").length;
      await globalButton.click();
      await waitFor(
        () =>
          fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1").length ===
          schemaPutsBefore + 1,
        "global property added to db schema",
      );
      const addGlobalBody = fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1").at(-1).body;
      assert.ok(addGlobalBody.properties.some((p) => p.id === "extra_global"), "reuses global id");
      await manager.locator('.db-prop-row[data-prop-id="extra_global"]').waitFor();

      // New property that collides with a global name gets a suffixed unique ID.
      await manager.locator('.db-add-prop-form input[aria-label="Property name"]').fill("Owner");
      await manager.getByRole("button", { name: "Add property" }).click();
      await waitFor(
        () =>
          fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1").length ===
          schemaPutsBefore + 2,
        "collision-safe property add",
      );
      const ownerBody = fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1").at(-1).body;
      assert.ok(ownerBody.properties.some((p) => p.id === "owner_2" && p.name === "Owner"));
      await manager.locator('.db-prop-row[data-prop-id="owner_2"]').waitFor();

      // 409 property_id_in_use refetches the catalog and shows localized error text.
      const getsBeforeConflict = propertyGets.length;
      failNextSchemaForId = true;
      await manager.locator('.db-add-prop-form input[aria-label="Property name"]').fill("Retry Field");
      await manager.getByRole("button", { name: "Add property" }).click();
      await manager.locator(".db-prop-error").waitFor();
      assert.ok((await manager.locator(".db-prop-error").textContent()).includes("property ID is still used"));
      await waitFor(() => propertyGets.length > getsBeforeConflict, "catalog refetched on 409");
      assert.equal(await page.locator(".db-conflict-banner").count(), 0, "non-reload 409 for property id");
      await manager.getByRole("button", { name: "Add property" }).click();
      await waitFor(
        () =>
          fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1").length ===
          schemaPutsBefore + 3,
        "property retry succeeds",
      );
      assert.ok(
        fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1").at(-1).body.properties.some((p) => p.id === "retry_field"),
      );
      await manager.getByRole("button", { name: "Close", exact: true }).click();
      await manager.waitFor({ state: "hidden" });

      // Managed collaboration title rename is a non-reload 409 with localized copy.
      fixture.notes.get("n-linked").collab = true;
      const detailGets = [];
      const origServe2 = fixture.serve;
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (req.method() === "GET" && url.pathname === "/api/databases/db1") detailGets.push(Date.now());
        return origServe2(route);
      };
      const titleInput = page.locator('tr[data-row-id="r1"] input.db-cell-input.title');
      await titleInput.fill("Collab rename");
      await titleInput.press("Enter");
      const collabRow = page.locator('tr[data-row-id="r1"] [data-save-state="rejected"]');
      await collabRow.waitFor();
      assert.ok((await collabRow.textContent()).includes("live collaboration"));
      await page.waitForTimeout(200);
      assert.equal(await page.locator(".db-conflict-banner").count(), 0, "collaboration 409 does not reload banner");
      assert.equal(detailGets.length, 0, "collaboration 409 does not reload detail");
      assert.equal(fixture.row("db1", "r1").title, "Kickoff", "server title unchanged");

      // Restricted linked duplicate returns a localized 409 without a reload banner or new row.
      const rowsBefore = fixture.db("db1").rows.length;
      await page.locator('tr[data-row-id="r5"] .db-row-menu-btn').click();
      await page.locator(".db-row-menu").getByText("Duplicate row", { exact: true }).click();
      await page.locator(".db-save-state.rejected").waitFor();
      assert.ok((await page.locator(".db-save-state.rejected").textContent()).includes("restricted page"));
      assert.equal(await page.locator(".db-conflict-banner").count(), 0, "restricted source is non-reload");
      assert.equal(fixture.db("db1").rows.length, rowsBefore, "restricted duplicate creates no row");

      // Delete database copy explains retained pages/properties and removed unlinked rows.
      await page.locator(".db-header-actions .btn.icon").click();
      await page.locator(".pop").getByText("Delete database").click();
      await l(".db-confirm-dlg").waitFor();
      const deleteCopy = await l(".db-confirm-dlg").textContent();
      assert.ok(deleteCopy.includes("Linked wiki pages and global properties are kept"));
      assert.ok(deleteCopy.includes("unlinked rows are permanently removed"));
      await l(".db-confirm-dlg").getByRole("button", { name: "Cancel" }).click();
      fixture.serve = origServe;
      fixture.notes.get("n-linked").collab = false;
    });
  });

  // Phase 2: two windows share a workspace; database view refreshes across tabs and focus
  // without wiping dirty Markdown or dirty cell drafts.
  await scenario("open database cross-window refresh preserves dirty drafts", async () => {
    const fixture = createFixture({ role: "owner", lang: "en" });
    const context = await browser.newContext({
      locale: "en-US",
      viewport: { width: 1440, height: 900 },
      colorScheme: "light",
    });
    const errors = [];
    const setupPage = async (noteId) => {
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (
          message.type() === "error" &&
          !/Failed to load resource: the server responded with a status of (403|409|503)/.test(message.text())
        ) {
          errors.push(message.text());
        }
      });
      await page.addInitScript(() => {
        localStorage.setItem("graphstead-lang", "en");
        localStorage.setItem("wiki-theme", "light");
      });
      await page.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (url.hostname !== "example.invalid") return route.abort();
        return fixture.serve(route);
      });
      await page.goto(`https://example.invalid/?workspace=w&note=${noteId}`);
      await page.locator("#note-title").waitFor();
      return page;
    };
    const waitFor = async (pred, msg, timeout = 8000) => {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        if (await pred()) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(await pred(), msg);
    };
    try {
      const docPage = await setupPage("n-linked");
      const dbPage = await setupPage("a");
      const dbHelpers = makePageHelpers(dbPage, fixture);
      await dbHelpers.openDatabaseByName("Roadmap");
      await dbPage.locator(".db-table tbody tr").first().waitFor();

      // Dirty Markdown title draft on the document page is preserved across notes refresh.
      const docTitle = docPage.locator("#note-title");
      await docTitle.fill("Unsaved markdown draft");
      // Second page edits an unlinked row, publishing a row sync and a notes refresh everywhere.
      const r2Title = dbPage.locator('tr[data-row-id="r2"] input.db-cell-input.title');
      await r2Title.fill("Review second window");
      await r2Title.press("Enter");
      await waitFor(() => fixture.row("db1", "r2").title === "Review second window", "row r2 saved");
      await new Promise((resolve) => setTimeout(resolve, 250));
      assert.equal(await docTitle.inputValue(), "Unsaved markdown draft", "dirty Markdown title kept");
      assert.equal(fixture.notes.get("n-linked").title, "Kickoff page");

      // Editing a global property on the document page updates the already-open database tab.
      await docPage.locator(".np-bar").waitFor();
      const noteProp = docPage.locator('.np-row[data-prop-id="note"] input');
      await noteProp.fill("Cross-window value");
      await noteProp.press("Enter");
      await waitFor(
        () => fixture.noteProps.get("n-linked")?.properties.note === "Cross-window value",
        "note property saved",
      );
      await waitFor(
        async () =>
          (await dbPage.locator('tr[data-row-id="r1"] input[aria-label="Note"]').inputValue()) ===
          "Cross-window value",
        "open database refreshed from peer tab",
      );
      assert.equal(await docTitle.inputValue(), "Unsaved markdown draft", "draft survives property sync");

      // Linked title rename refreshes notes in both windows.
      const r1Title = dbPage.locator('tr[data-row-id="r1"] input.db-cell-input.title');
      await r1Title.fill("Kickoff renamed");
      await r1Title.press("Enter");
      await waitFor(() => fixture.notes.get("n-linked").title === "Kickoff renamed", "linked note renamed");
      await waitFor(
        async () => (await docPage.locator("#side .doc, #side .pinned-page").allTextContents()).some((text) => text.includes("Kickoff renamed")),
        "sidebar refreshed after linked rename",
      );
      assert.equal(await docTitle.inputValue(), "Unsaved markdown draft", "draft survives linked rename refresh");

      // Window-focus refresh of an open database keeps dirty cell drafts while pulling server state.
      const noteCell = dbPage.locator('tr[data-row-id="r1"] input[aria-label="Note"]');
      await noteCell.fill("Local dirty cell");
      const target = fixture.row("db1", "r1");
      target.values.note = "External focus value";
      target.rev += 1;
      fixture.db("db1").content_rev += 1;
      const detailGets = [];
      const origServe = fixture.serve;
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (req.method() === "GET" && url.pathname === "/api/databases/db1") detailGets.push(Date.now());
        return origServe(route);
      };
      await dbPage.evaluate(() => window.dispatchEvent(new Event("focus")));
      await waitFor(() => detailGets.length > 0, "focus triggers database refresh");
      await dbPage.waitForTimeout(200);
      assert.equal(await noteCell.inputValue(), "Local dirty cell", "dirty cell draft preserved on focus refresh");
      fixture.serve = origServe;
      assert.deepEqual(errors, [], "no page or console errors in either window");
    } finally {
      await context.close();
    }
  });

  // Phase 2: stale GET/PUT responses from a previous note identity are ignored after switching notes.
  await scenario("note properties stale response race across note switch", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture }) => {
      const waitFor = async (pred, msg, timeout = 7000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (await pred()) return;
          await page.waitForTimeout(20);
        }
        assert.ok(await pred(), msg);
      };
      const origServe = fixture.serve;
      // Use explicit deferred gates so the first GET is held until after the note switch.
      const startGet = Promise.withResolvers();
      const releaseGet = Promise.withResolvers();
      const startPut = Promise.withResolvers();
      const releasePut = Promise.withResolvers();
      let realGetHeld = false;
      let realPutHeld = false;
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (!realGetHeld && req.method() === "GET" && url.pathname === "/api/notes/a/properties") {
          realGetHeld = true;
          startGet.resolve();
          await releaseGet.promise;
        }
        if (!realPutHeld && req.method() === "PUT" && url.pathname === "/api/notes/a/properties") {
          realPutHeld = true;
          startPut.resolve();
          await releasePut.promise;
        }
        return origServe(route);
      };
      // Reload the page so the held initial GET is the one the bar observes.
      await page.reload();
      await startGet.promise;
      // Populate a's data before releasing the response; the page should already be on n-linked.
      fixture.noteProps.set("a", { rev: 1, properties: { note: "SECRET_A" } });
      const nLinkedEntry = fixture.noteProps.get("n-linked");
      await page.locator("#side .doc, #side .pinned-page").filter({ hasText: "Kickoff page" }).first().click();
      await page.waitForFunction(() => document.querySelector("#note-title")?.value === "Kickoff page");
      await page.waitForFunction(() => {
        const chip = document.querySelector(".np-db-chip");
        return Boolean(chip && chip.textContent.includes("Roadmap"));
      });
      releaseGet.resolve();
      await page.waitForTimeout(250);
      assert.equal(await page.locator(".np-bar").textContent().then((text) => text.includes("SECRET_A")), false, "stale note data never renders");
      assert.equal(await page.locator('.np-row[data-prop-id="note"] input').inputValue(), "", "next note renders its own values");
      // Switch back to a, release the GET, then hold a PUT and switch away again.
      await page.locator("#side .doc, #side .pinned-page").filter({ hasText: "Page a" }).first().click();
      await page.waitForFunction(() => document.querySelector("#note-title")?.value === "Page a");
      await page.waitForFunction(() => {
        const input = document.querySelector('.np-row[data-prop-id="note"] input');
        return Boolean(input && input.value === "SECRET_A");
      });
      const noteInput = page.locator('.np-row[data-prop-id="note"] input');
      await noteInput.fill("A changed in flight");
      await noteInput.press("Enter");
      await startPut.promise;
      await page.locator("#side .doc, #side .pinned-page").filter({ hasText: "Kickoff page" }).first().click();
      await page.waitForFunction(() => document.querySelector("#note-title")?.value === "Kickoff page");
      await page.waitForFunction(() => {
        const chip = document.querySelector(".np-db-chip");
        return Boolean(chip && chip.textContent.includes("Roadmap"));
      });
      releasePut.resolve();
      await page.waitForTimeout(300);
      assert.equal(await page.locator(".np-bar").textContent().then((text) => text.includes("A changed in flight")), false, "stale PUT response does not touch the next note");
      assert.equal(fixture.noteProps.get("a").properties.note, "A changed in flight", "server accepted A's write");
      assert.equal(nLinkedEntry?.properties?.note ?? undefined, fixture.noteProps.get("n-linked")?.properties?.note, "other note untouched");
      assert.equal(await page.locator("#note-title").inputValue(), "Kickoff page");
    });
  });

  // Phase 2: 1440/390 × light/dark × KO/EN bar and dialog matrix, chip flush/navigation,
  // touch targets, dialog scrolling and zero horizontal overflow.
  for (const width of [1440, 390]) {
    for (const theme of ["light", "dark"]) {
      for (const lang of ["ko", "en"]) {
        await scenario(`note properties bar matrix ${width} ${theme} ${lang}`, async () => {
          await withPage(
            browser,
            { width, lang, theme, fixtureOptions: { koProps: lang === "ko" } },
            async ({ page, fixture }) => {
              const l = (selector) => page.locator(selector).first();
              const waitFor = async (pred, msg, timeout = 7000) => {
                const deadline = Date.now() + timeout;
                while (Date.now() < deadline) {
                  if (await pred()) return;
                  await page.waitForTimeout(20);
                }
                assert.ok(await pred(), msg);
              };
              await l(".np-bar").waitFor();
              // Attach Roadmap through the bar menu (label text is the database name in both locales).
              await l(".np-bar-head .np-action-btn").click();
              await page.locator(".pop").getByText("Roadmap", { exact: true }).click();
              await page.waitForFunction(() => Boolean(document.querySelector('.np-row[data-prop-id="note"]')));
              const labelCollapse = await l(".np-collapse-btn").getAttribute("aria-label");
              assert.ok(labelCollapse && labelCollapse.trim().length > 0);
              const docTitle = await l('.np-row[data-prop-id="note"] input').getAttribute("aria-label");
              assert.equal(docTitle, lang === "ko" ? "메모" : "Note");
              // Multi select add via portal menu; add one tag so pill remove exists.
              await l('.np-row[data-prop-id="tags"] .np-chip-add').click();
              await page.locator(".pop").getByText("RAG", { exact: true }).click();
              await page.waitForFunction(() => Boolean(document.querySelector('.np-pill-x')));
              if (width === 390) {
                // Portal menu items tested via Add database menu.
                await l(".np-bar-head .np-action-btn").click();
                const portalItems = page.locator(".pop .it");
                await portalItems.first().waitFor();
                const itemCount = await portalItems.count();
                for (let i = 0; i < itemCount; i += 1) {
                  const box = await portalItems.nth(i).boundingBox();
                  assert.ok(box && box.height >= 44, `portal item ${i} height ${box?.height}`);
                }
                await page.keyboard.press("Escape");
              }
              // Date clear control exists after a value; then chip navigation flushes the pending text draft.
              await l('.np-row[data-prop-id="due"] input').fill("2024-02-29");
              await l('.np-row[data-prop-id="due"] input').press("Enter");
              await page.waitForFunction(() => Boolean(document.querySelector('.np-row[data-prop-id="due"] .np-clear-btn')));
              const noteInput = l('.np-row[data-prop-id="note"] input');
              await noteInput.fill("Draft before nav");
              const chip = l(".np-db-chip");
              assert.equal(await chip.textContent().then((text) => text.includes("Roadmap")), true);
              if (width === 390) {
                const targets = [
                  ".np-collapse-btn",
                  ".np-db-chip",
                  ".np-bar-head .np-action-btn",
                  ".np-pill-x",
                  ".np-chip-add",
                  ".np-clear-btn",
                  ".np-check-label",
                ];
                for (const selector of targets) {
                  const el = page.locator(selector).first();
                  if ((await el.count()) === 0) continue;
                  const box = await el.boundingBox();
                  assert.ok(
                    box && box.width >= 44 && box.height >= 44,
                    `${lang} ${theme} ${selector} target ${box?.width}x${box?.height}`,
                  );
                }
                const inputs = await page.locator(".np-input").all();
                for (const input of inputs) {
                  const box = await input.boundingBox();
                  assert.ok(box && box.height >= 44, `bar input height ${box?.height}`);
                }
              }
              await chip.click();
              await l(".db-shell").waitFor();
              await waitFor(
                () => fixture.noteProps.get("a")?.properties.note === "Draft before nav",
                "pending draft flushed before chip navigation",
              );
              assert.equal(
                await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
                true,
                "no horizontal overflow after database navigation",
              );

              // Link documents dialog: .dlg class, description, mobile fit and 44px rows.
              await l(".db-link-docs-btn").click();
              const linkDialog = page.locator(".db-link-docs-dlg");
              await linkDialog.waitFor();
              assert.ok(await linkDialog.evaluate((el) => el.classList.contains("dlg")));
              assert.ok((await linkDialog.locator(".share-sub").textContent()).trim().length > 0);
              await page.waitForFunction(() => document.querySelectorAll(".db-link-docs-item").length > 0);
              if (width === 390) {
                const dialogBox = await linkDialog.boundingBox();
                assert.ok(dialogBox && dialogBox.width <= 390 && dialogBox.height <= 844);
                const rows = await page.locator(".db-link-docs-item").all();
                for (const row of rows.slice(0, 3)) {
                  const box = await row.boundingBox();
                  assert.ok(box && box.height >= 44, `link row height ${box?.height}`);
                }
              }
              await page.keyboard.press("Escape");
              await linkDialog.waitFor({ state: "hidden" });

              // Add-property dialog: real tabs, description and reachable submit with overflow.
              const matrixHelpers = makePageHelpers(page, fixture);
              await matrixHelpers.openSidebar();
              await page
                .locator("#side .doc:visible, #side .pinned-page:visible, .drawer .doc:visible, .drawer .pinned-page:visible")
                .filter({ hasText: "Page a" })
                .first()
                .click();
              await page.waitForFunction(() => Boolean(document.querySelector(".np-bar")));
              await page.locator(".np-bar-head").getByRole("button", { name: lang === "ko" ? /속성 추가/ : /Add property/ }).click();
              const addDialog = page.locator(".np-add-prop-dlg");
              await addDialog.waitFor();
              assert.ok(await addDialog.evaluate((el) => el.classList.contains("dlg")));
              assert.ok((await addDialog.locator(".share-sub").textContent()).trim().length > 0);
              assert.equal(await addDialog.locator('[role="tablist"]').count(), 1);
              assert.equal(await addDialog.locator('[role="tab"]').count(), 2);
              if (width === 390) {
                const box = await addDialog.boundingBox();
                assert.ok(box && box.width <= 390 && box.height <= 844);
                const style = await addDialog.evaluate((el) => ({
                  overflowY: getComputedStyle(el).overflowY,
                  scrollable: el.scrollHeight >= el.clientHeight,
                }));
                assert.ok(style.overflowY === "auto" || style.overflowY === "scroll", "dialog scrolls");
                const submit = addDialog.getByRole("button", { name: lang === "ko" ? "생성하고 추가" : "Create & add" });
                await submit.scrollIntoViewIfNeeded();
                const submitBox = await submit.boundingBox();
                assert.ok(submitBox && submitBox.height >= 44);
              }
              assert.equal(
                await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
                true,
                "no horizontal overflow with dialog open",
              );
              await page.keyboard.press("Escape");
              await addDialog.waitFor({ state: "hidden" });
            },
          );
        });
      }
    }
  }

  // Round 2 P1 #3 / P2 #3: catalog option order/color route through versioned
  // PUT /api/properties/{id}, schema saves send canonical expected_properties,
  // and option_catalog_mismatch is localized without a raw code.
  await scenario("round 2 option catalog reorder color and canonical schema preconditions", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      await l(".db-manage-props-btn").first().click();
      const manager = page.locator(".db-prop-manager");
      await manager.waitFor();
      const statusRow = manager.locator('.db-prop-row[data-prop-id="status"]');
      await statusRow.locator(".db-option-row").first().waitFor();
      const dbPutsBefore = () =>
        fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1").length;
      const putsBefore = dbPutsBefore();
      // Reorder: move Todo down past Doing. Must be a catalog PUT, not a DB schema PUT.
      await statusRow
        .locator(".db-option-row")
        .first()
        .getByRole("button", { name: "Move option down" })
        .click();
      await waitForCondition(() => fixture.globalProps.get("status")?.options?.[0]?.value === "Doing", "option reorder");
      const reorderWrites = fixture.propertyWrites.filter((w) => w.method === "PUT");
      const reorderReq = reorderWrites.at(-1);
      assert.equal(reorderReq.path, "/api/properties/status");
      assert.equal(reorderReq.body.expected_rev, 1);
      assert.deepEqual(reorderReq.body.options.map((o) => o.value), ["Doing", "Todo", "Done"]);
      assert.equal(dbPutsBefore(), putsBefore, "reorder does not go through database schema PUT");
      // Recolor: Doing blue -> green through the versioned catalog endpoint.
      await statusRow.locator(".db-option-color-select").first().selectOption("green");
      await statusRow.locator(".db-option-row").first().getByRole("button", { name: "Apply" }).click();
      await waitForCondition(() => {
        const first = fixture.globalProps.get("status")?.options?.[0];
        return first?.value === "Doing" && first?.color === "green";
      }, "option recolor");
      const recolorReq = fixture.propertyWrites.filter((w) => w.method === "PUT").at(-1);
      assert.equal(recolorReq.path, "/api/properties/status");
      assert.equal(recolorReq.body.expected_rev, 2);
      assert.deepEqual(recolorReq.body.options, [
        { value: "Doing", color: "green" },
        { value: "Todo", color: "gray" },
        { value: "Done", color: "green" },
      ]);
      assert.equal(dbPutsBefore(), putsBefore, "recolor does not go through database schema PUT");

      // Subsequent schema edit sends the canonical catalog-resolved expected_properties.
      const dbRevs = fixture.db("db1").rev;
      const canonicalBeforeSchema = clone(fixture.canonicalProps("db1"));
      await manager.locator('.db-add-prop-form input[aria-label="Property name"]').fill("Stage Note");
      const putIndex = dbPutsBefore();
      await manager.getByRole("button", { name: "Add property" }).click();
      const deadline = Date.now() + 5000;
      while (dbPutsBefore() <= putIndex && Date.now() < deadline) await page.waitForTimeout(20);
      assert.ok(dbPutsBefore() > putIndex, "schema PUT sent");
      await page.waitForFunction(() => {
        const input = document.querySelector('.db-prop-manager .db-add-prop-form input[aria-label="Property name"]');
        return Boolean(input && input.value === "");
      });
      const schemaReq = fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1").at(-1);
      assert.equal(schemaReq.body.expected_rev, dbRevs);
      assert.deepEqual(schemaReq.body.expected_properties, canonicalBeforeSchema);
      assert.equal(
        JSON.stringify(canonicalBeforeSchema.find((p) => p.id === "status").options),
        JSON.stringify([
          { value: "Doing", color: "green" },
          { value: "Todo", color: "gray" },
          { value: "Done", color: "green" },
        ]),
        "canonical expected_properties includes reordered recolored catalog options",
      );
      assert.ok(fixture.db("db1").properties.some((p) => p.name === "Stage Note"));

      // Map option_catalog_mismatch cleanly to localized copy.
      const origServe = fixture.serve;
      let failOnce = true;
      fixture.serve = async (route) => {
        const req = route.request();
        if (failOnce && req.method() === "PUT" && new URL(req.url()).pathname === "/api/databases/db1") {
          failOnce = false;
          return route.fulfill({ status: 409, json: { detail: "option_catalog_mismatch" } });
        }
        return origServe(route);
      };
      await manager.locator('.db-add-prop-form input[aria-label="Property name"]').fill("Mismatch Field");
      await page.waitForFunction(() => {
        const btn = document.querySelector('.db-prop-manager .db-add-prop-form button[type="submit"]');
        return Boolean(btn && !btn.disabled);
      });
      await manager.getByRole("button", { name: "Add property" }).click();
      await manager.locator(".db-prop-error").waitFor();
      const mismatchText = await manager.locator(".db-prop-error").textContent();
      assert.ok(mismatchText.includes("option order or colors changed"), mismatchText);
      assert.equal(mismatchText.includes("option_catalog_mismatch"), false, "no raw code");
      assert.equal(await page.locator(".db-conflict-banner").count(), 0, "catalog mismatch is a dialog-local error");
      fixture.serve = origServe;
    });
  });

  // Round 2 P1 #4: linked row writes require and thread CAS tokens and baseline metadata.
  await scenario("round 2 linked row CAS tokens and metadata baselines", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      const rowPuts = () =>
        fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1/rows/r1");
      const contentBefore = fixture.db("db1").content_rev;
      const titleInput = page.locator('tr[data-row-id="r1"] input.db-cell-input.title');
      await titleInput.fill("Kickoff CAS");
      await titleInput.press("Enter");
      await waitForCondition(() => fixture.row("db1", "r1").title === "Kickoff CAS", "linked title saved");
      const titleBody = rowPuts().at(-1).body;
      assert.equal(titleBody.expected_rev, 1);
      assert.equal(titleBody.expected_db_rev, 1);
      assert.equal(titleBody.expected_note_rev, 2);
      assert.equal(titleBody.expected_content_rev, contentBefore);
      assert.equal(fixture.notes.get("n-linked").rev, 3);
      // Wait for the follow-up refresh to expose the new note revision.
      await waitForCondition(() => fixture.row("db1", "r1").rev === 2, "row rev 2");
      await page.waitForTimeout(150);
      const noteInput = page.locator('tr[data-row-id="r1"] input[aria-label="Note"]');
      await noteInput.fill("CAS value");
      await noteInput.press("Enter");
      await waitForCondition(() => fixture.row("db1", "r1").values.note === "CAS value", "linked value saved");
      const valueBody = rowPuts().at(-1).body;
      assert.deepEqual(valueBody.values, { note: "CAS value" });
      assert.equal(valueBody.expected_rev, 2);
      assert.equal(valueBody.expected_note_rev, 3);
      assert.equal(valueBody.expected_properties_rev, 0);
      assert.equal(typeof valueBody.expected_content_rev, "undefined");

      // Linked cover edit carries the displayed baseline token.
      await page.locator('tr[data-row-id="r1"] .db-row-open-btn').click();
      const inspector = page.locator(".db-inspector");
      await inspector.waitFor();
      await inspector.locator('.cover-swatch[aria-label="gradient-ocean"]').click();
      await waitForCondition(() => fixture.row("db1", "r1").cover === "gradient-ocean", "cover saved");
      const coverBody = rowPuts().at(-1).body;
      assert.equal(coverBody.cover, "gradient-ocean");
      assert.equal(coverBody.expected_cover, "");
      await page.waitForFunction(() =>
        document.querySelector('.db-inspector .cover-swatch.active[aria-label="gradient-ocean"]'),
      );
      // Linked icon edit carries expected_icon baseline captured before the edit.
      await inspector.locator(".db-inspector-icon").click();
      await page.locator('.pop .emoji-cell[aria-label="star"]').click();
      await waitForCondition(() => fixture.row("db1", "r1").icon === "i:star", "icon saved");
      const iconBody = rowPuts().at(-1).body;
      assert.equal(iconBody.icon, "i:star");
      assert.equal(iconBody.expected_icon, "i:spark");
    });
  });

  // Round 2 P1 #11: a dirty note draft is pinned to its starting revision across focus refreshes.
  await scenario("round 2 dirty note draft focus refresh pins rev and conflicts", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture }) => {
      const l = (selector) => page.locator(selector).first();
      await l(".np-bar").waitFor();
      fixture.noteProps.set("a", { rev: 0, properties: { note: "original", points: 1 } });
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.waitForFunction(() => {
        const input = document.querySelector('.np-row[data-prop-id="note"] input');
        return Boolean(input && input.value === "original");
      });
      const noteInput = l('.np-row[data-prop-id="note"] input');
      await noteInput.fill("unsaved");
      fixture.noteProps.set("a", { rev: 1, properties: { note: "remote", points: 42 } });
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.waitForFunction(() => {
        const points = document.querySelector('.np-row[data-prop-id="points"] input');
        const note = document.querySelector('.np-row[data-prop-id="note"] input');
        return Boolean(points && points.value === "42" && note && note.value === "unsaved");
      });
      await noteInput.press("Enter");
      await l(".np-conflict-panel").waitFor();
      const writes = fixture.notePropertyWrites.filter((w) => w.noteId === "a");
      assert.equal(writes.length, 1);
      assert.deepEqual(writes[0].body, { properties: { note: "unsaved" }, expected_rev: 0 });
      const text = await l(".np-conflict-panel").textContent();
      assert.ok(text.includes("remote"), text);
      assert.ok(text.includes("unsaved"), text);
      assert.equal(await noteInput.inputValue(), "unsaved");
      assert.equal(fixture.noteProps.get("a").properties.note, "remote");
      assert.equal(fixture.noteProps.get("a").rev, 1);
      await l(".np-conflict-panel .btn.pri").click();
      await waitForCondition(() => fixture.noteProps.get("a").properties.note === "unsaved", "conflict retry saved");
      assert.equal(fixture.noteProps.get("a").rev, 2);
    });
  });

  // Round 2 P1 #11: a delayed rev 1 ack arriving after a rev 2 GET must be ignored.
  await scenario("round 2 delayed rev 1 note ack ignored after rev 2 get", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture }) => {
      const l = (selector) => page.locator(selector).first();
      await l(".np-bar").waitFor();
      fixture.noteProps.set("a", { rev: 0, properties: { note: "start", points: 1 } });
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.waitForFunction(() => {
        const input = document.querySelector('.np-row[data-prop-id="note"] input');
        return Boolean(input && input.value === "start");
      });
      const origServe = fixture.serve;
      let held = false;
      let releaseAck;
      const ackHeld = Promise.withResolvers();
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (!held && req.method() === "PUT" && url.pathname === "/api/notes/a/properties") {
          held = true;
          const body = req.postDataJSON();
          fixture.notePropertyWrites.push({ noteId: "a", body });
          const current = fixture.noteProps.get("a");
          const nextProps = { ...current.properties, ...body.properties };
          fixture.noteProps.set("a", { rev: 1, properties: nextProps });
          ackHeld.resolve();
          await new Promise((resolve) => {
            releaseAck = resolve;
          });
          return route.fulfill({
            status: 200,
            json: { note_id: "a", properties_rev: 1, properties: nextProps, changed: true },
          });
        }
        return origServe(route);
      };
      const noteInput = l('.np-row[data-prop-id="note"] input');
      await noteInput.fill("first");
      await noteInput.press("Enter");
      await ackHeld.promise;
      fixture.noteProps.set("a", { rev: 2, properties: { note: "remote2", points: 9 } });
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.waitForFunction(() => {
        const points = document.querySelector('.np-row[data-prop-id="points"] input');
        return Boolean(points && points.value === "9");
      });
      assert.equal(await noteInput.inputValue(), "first", "dirty draft remains while ack is delayed");
      releaseAck();
      await page.waitForFunction(() => {
        const note = document.querySelector('.np-row[data-prop-id="note"] input');
        const points = document.querySelector('.np-row[data-prop-id="points"] input');
        return Boolean(note && note.value === "remote2" && points && points.value === "9");
      });
      assert.equal(fixture.noteProps.get("a").rev, 2);
      assert.equal(fixture.noteProps.get("a").properties.points, 9, "stale ack does not overwrite newer values");
    });
  });

  // Round 2 P1 #12: in-flight revert original -> mid -> original ends at original.
  await scenario("round 2 in-flight note revert is queued and ends at original", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture }) => {
      const l = (selector) => page.locator(selector).first();
      await l(".np-bar").waitFor();
      fixture.noteProps.set("a", { rev: 0, properties: { note: "start" } });
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      const noteInput = l('.np-row[data-prop-id="note"] input');
      await page.waitForFunction(() => {
        const input = document.querySelector('.np-row[data-prop-id="note"] input');
        return Boolean(input && input.value === "start");
      });
      await noteInput.fill("original");
      await noteInput.press("Enter");
      await waitForCondition(() => fixture.noteProps.get("a")?.properties?.note === "original", "original saved");
      const origServe = fixture.serve;
      let heldMid = false;
      let releaseMid;
      const midHeld = Promise.withResolvers();
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (!heldMid && req.method() === "PUT" && url.pathname === "/api/notes/a/properties") {
          heldMid = true;
          midHeld.resolve();
          await new Promise((resolve) => {
            releaseMid = resolve;
          });
        }
        return origServe(route);
      };
      await noteInput.fill("mid");
      await noteInput.press("Enter");
      await midHeld.promise;
      await noteInput.fill("original");
      await noteInput.press("Enter");
      assert.equal(await noteInput.inputValue(), "original");
      releaseMid();
      await waitForCondition(() => fixture.noteProps.get("a")?.rev === 3, "revert acked");
      assert.equal(fixture.noteProps.get("a").properties.note, "original");
      const writes = fixture.notePropertyWrites.filter((w) => w.noteId === "a");
      assert.equal(writes.length, 3);
      assert.deepEqual(writes.map((w) => w.body), [
        { properties: { note: "original" }, expected_rev: 0 },
        { properties: { note: "mid" }, expected_rev: 1 },
        { properties: { note: "original" }, expected_rev: 2 },
      ]);
      assert.equal(await noteInput.inputValue(), "original");
      // Same revert, but Enter is pressed only after the held mid ack settles.
      fixture.serve = origServe;
      let heldSecond = false;
      let releaseSecond;
      const secondHeld = Promise.withResolvers();
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (!heldSecond && req.method() === "PUT" && url.pathname === "/api/notes/a/properties") {
          heldSecond = true;
          secondHeld.resolve();
          await new Promise((resolve) => {
            releaseSecond = resolve;
          });
        }
        return origServe(route);
      };
      await noteInput.fill("mid2");
      await noteInput.press("Enter");
      await secondHeld.promise;
      await noteInput.fill("original");
      releaseSecond();
      await waitForCondition(() => fixture.noteProps.get("a")?.rev === 4, "second mid acked");
      assert.equal(fixture.noteProps.get("a").properties.note, "mid2");
      assert.equal(await noteInput.inputValue(), "original", "draft survives own ack");
      await noteInput.press("Enter");
      await waitForCondition(() => fixture.noteProps.get("a")?.rev === 5, "late revert acked");
      assert.equal(fixture.noteProps.get("a").properties.note, "original");
      const allWrites = fixture.notePropertyWrites.filter((w) => w.noteId === "a");
      assert.deepEqual(allWrites.slice(-2).map((w) => w.body), [
        { properties: { note: "mid2" }, expected_rev: 3 },
        { properties: { note: "original" }, expected_rev: 4 },
      ]);
      assert.equal(await noteInput.inputValue(), "original");
      fixture.serve = origServe;
    });
  });

  // Round 2 P2 #4 / #5: empty select options use text entry, legacy multi values stay
  // visible/removable, and a legal "constructor" checkbox id is prototype-safe.
  await scenario("round 2 database free select legacy tags and constructor checkbox", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { openDatabaseByName } = helpers;
      fixture.db("db1").properties.push(
        { id: "free_kind", name: "Free Kind", type: "select", options: [] },
        { id: "constructor", name: "Constructor", type: "checkbox" },
      );
      const r2 = fixture.row("db1", "r2");
      r2.values.free_kind = "Legacy";
      r2.values.tags = ["OldTag", "Wiki"];
      await openDatabaseByName("Roadmap");
      await page.locator('tr[data-row-id="r2"]').waitFor();
      const row = page.locator('tr[data-row-id="r2"]');
      const tagPuts = () =>
        fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1/rows/r2");
      const legacy = row.locator(".db-check-legacy");
      await legacy.waitFor();
      assert.ok((await legacy.textContent()).includes("OldTag"));
      assert.equal(await legacy.locator('input[type="checkbox"]').isChecked(), true);
      await row.getByRole("checkbox", { name: "RAG", exact: true }).check();
      await waitForCondition(() => fixture.row("db1", "r2").values.tags.includes("RAG"), "tag added");
      assert.deepEqual(tagPuts().at(-1).body.values.tags, ["OldTag", "Wiki", "RAG"]);
      await page.waitForFunction(
        () =>
          document
            .querySelector('tr[data-row-id="r2"] [data-prop="tags"]')
            ?.getAttribute("data-save-state") === "saved",
      );
      await legacy.locator('input[type="checkbox"]').click();
      await waitForCondition(() => !fixture.row("db1", "r2").values.tags.includes("OldTag"), "legacy tag removed");
      assert.deepEqual(tagPuts().at(-1).body.values.tags, ["Wiki", "RAG"]);
      assert.equal(await row.locator(".db-check-legacy").count(), 0);

      assert.equal(await row.locator('select[aria-label="Free Kind"]').count(), 0);
      const freeInput = row.locator('input[aria-label="Free Kind"]');
      assert.equal(await freeInput.count(), 1);
      await freeInput.fill("Custom");
      await freeInput.press("Enter");
      await waitForCondition(() => fixture.row("db1", "r2").values.free_kind === "Custom", "free select saved");
      assert.deepEqual(tagPuts().at(-1).body.values, { free_kind: "Custom" });

      const ctor = row.locator('input[type="checkbox"][aria-label="Constructor"]');
      await ctor.waitFor();
      assert.equal(await ctor.isChecked(), false, "absent constructor key renders unchecked");
      assert.equal(await ctor.getAttribute("data-unset"), "true");
      assert.equal(await ctor.evaluate((el) => el.indeterminate), true);
      await ctor.check();
      await waitForCondition(() => fixture.row("db1", "r2").values.constructor === true, "constructor checkbox saved");
      assert.equal(await ctor.isChecked(), true);
      assert.equal(await ctor.getAttribute("data-unset"), "false");
      assert.equal(await ctor.evaluate((el) => el.indeterminate), false);
    });
  });

  // Round 2 P2 #6: a candidate removed from the server disappears immediately on focus,
  // even while checked.
  await scenario("round 2 link candidate revoked on focus disappears when checked", async () => {
    await withPage(
      browser,
      { width: 1440, lang: "en", theme: "light", fixtureOptions: { manyNotes: true } },
      async ({ page, fixture, helpers }) => {
        const { l, openDatabaseByName } = helpers;
        await openDatabaseByName("Roadmap");
        await l(".db-table tbody tr").first().waitFor();
        await page.locator(".db-link-docs-btn").click();
        const dialog = page.locator(".db-link-docs-dlg");
        await dialog.waitFor();
        await page.waitForFunction(() => document.querySelectorAll(".db-link-docs-item").length === 50);
        const cand = dialog.locator(".db-link-docs-item").filter({ hasText: "Candidate 001" });
        await cand.locator('input[type="checkbox"]').check();
        assert.ok((await dialog.locator(".db-link-docs-selection").textContent()).includes("1 of 100"));
        fixture.notes.delete("cand-001");
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await page.waitForFunction(() => {
          const text = document.querySelector(".db-link-docs-dlg")?.textContent || "";
          return !text.includes("Candidate 001") && text.includes("0 of 100");
        });
        assert.equal(
          await dialog.locator(".db-link-docs-item").filter({ hasText: "Candidate 001" }).count(),
          0,
          "revoked candidate removed from list and selection",
        );
        assert.equal(await dialog.locator(".db-link-docs-item").count(), 50);
      },
    );
  });

  // Round 2 P2 #7: peer db2 message refreshes open db1; signal during mutation retries
  // after settle; online refreshes; dirty drafts survive.
  await scenario("round 2 cross-db sync pending refresh during mutation and online", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      const db2 = fixture.db("db2");
      db2.rows.push({
        id: "shared-row",
        database_id: "db2",
        note_id: "n-linked",
        restricted: false,
        title: "Kickoff",
        icon: "i:spark",
        cover: "",
        values: { status: "Todo", note: "Alpha" },
        position: -1,
        rev: 1,
        created: "2026-01-01T00:00:00Z",
        updated: "2026-01-01T00:00:00Z",
      });
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      const r1Note = page.locator('tr[data-row-id="r1"] input[aria-label="Note"]');
      await r1Note.waitFor();
      const setSharedValue = (value) => {
        fixture.noteProps.set("n-linked", { rev: 1, properties: { status: "Todo", note: value } });
        for (const db of fixture.dbs.values()) {
          for (const row of db.rows) {
            if (row.note_id === "n-linked" && !row.restricted) {
              row.values = { ...row.values, note: value };
            }
          }
        }
      };
      const postPeerRow = async (databaseId) => {
        await page.evaluate((dbId) => {
          const channel = new BroadcastChannel("graphstead-workspace-sync");
          channel.postMessage({
            workspaceId: "w",
            databaseId: dbId,
            noteId: "n-linked",
            kind: "row",
            sender: "peer-test",
            tabId: "peer-tab",
            ts: Date.now(),
          });
          channel.close();
        }, databaseId);
      };
      setSharedValue("Peer DB2 value");
      await postPeerRow("db2");
      await page.waitForFunction(() => {
        const input = document.querySelector('tr[data-row-id="r1"] input[aria-label="Note"]');
        return Boolean(input && input.value === "Peer DB2 value");
      });

      const origServe = fixture.serve;
      const held = Promise.withResolvers();
      let releasePut;
      let holdPut = true;
      let released = false;
      let detailGetsAfter = 0;
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (req.method() === "GET" && url.pathname === "/api/databases/db1" && released) {
          detailGetsAfter += 1;
        }
        if (holdPut && req.method() === "PUT" && url.pathname === "/api/databases/db1/rows/r2") {
          holdPut = false;
          held.resolve();
          await new Promise((resolve) => {
            releasePut = resolve;
          });
        }
        return origServe(route);
      };
      const r2Title = page.locator('tr[data-row-id="r2"] input.db-cell-input.title');
      await r2Title.fill("Held row");
      await r2Title.press("Enter");
      await held.promise;
      const r3Note = page.locator('tr[data-row-id="r3"] input[aria-label="Note"]');
      await r3Note.fill("Local draft kept");
      setSharedValue("During mutation");
      await postPeerRow("db2");
      await page.waitForTimeout(80);
      released = true;
      releasePut();
      await page.waitForFunction(() => {
        const input = document.querySelector('tr[data-row-id="r1"] input[aria-label="Note"]');
        return Boolean(input && input.value === "During mutation");
      });
      const deadline = Date.now() + 5000;
      while (detailGetsAfter < 2 && Date.now() < deadline) await page.waitForTimeout(20);
      assert.ok(detailGetsAfter >= 2, `pending refresh ran after mutation settle (${detailGetsAfter} detail GETs)`);
      assert.equal(await r3Note.inputValue(), "Local draft kept", "dirty draft preserved across retry refresh");
      // Online listener also refreshes the open database.
      const beforeOnline = detailGetsAfter;
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      const onlineDeadline = Date.now() + 5000;
      while (detailGetsAfter <= beforeOnline && Date.now() < onlineDeadline) await page.waitForTimeout(20);
      assert.ok(detailGetsAfter > beforeOnline, "online event triggers database refresh");
      fixture.serve = origServe;
    });
  });

  // Round 2 P2 #8: 390px Korean cancel buttons in both dialogs are at least 44x44.
  await scenario("round 2 mobile korean cancel buttons at least 44x44", async () => {
    await withPage(browser, { width: 390, lang: "ko", theme: "light" }, async ({ page, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      await l(".db-link-docs-btn").click();
      const linkDialog = page.locator(".db-link-docs-dlg");
      await linkDialog.waitFor();
      const linkCancel = linkDialog.locator(".ws-create-actions .btn").first();
      assert.ok((await linkCancel.textContent()).includes("취소"));
      const linkBox = await linkCancel.boundingBox();
      assert.ok(linkBox && linkBox.width >= 44 && linkBox.height >= 44, `link cancel ${linkBox?.width}x${linkBox?.height}`);
      await page.keyboard.press("Escape");
      await linkDialog.waitFor({ state: "hidden" });
      await helpers.openSidebar();
      await page
        .locator("#side .doc:visible, #side .pinned-page:visible, .drawer .doc:visible, .drawer .pinned-page:visible")
        .filter({ hasText: "Page a" })
        .first()
        .click();
      await l(".np-bar").waitFor();
      await page.locator(".np-bar-head").getByRole("button", { name: /속성 추가/ }).click();
      const addDialog = page.locator(".np-add-prop-dlg");
      await addDialog.waitFor();
      await addDialog.locator('[role="tab"]').getByText("새 속성", { exact: true }).click();
      const addCancel = addDialog.locator(".ws-create-actions .btn").first();
      assert.ok((await addCancel.textContent()).includes("취소"));
      const addBox = await addCancel.boundingBox();
      assert.ok(addBox && addBox.width >= 44 && addBox.height >= 44, `add cancel ${addBox?.width}x${addBox?.height}`);
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
        "no horizontal overflow",
      );
    });
  });

  // Round 3 P1 #1: an open property manager pins schema revision, content revision
  // and editable copy; a background refresh with a peer column blocks blind save.
  await scenario("round 3 property manager pinned schema blocks stale replacement", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      const schemaPuts = () =>
        fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1");
      await l(".db-manage-props-btn").first().click();
      const manager = page.locator(".db-prop-manager");
      await manager.waitFor();
      await manager.locator('.db-prop-row[data-prop-id="status"]').waitFor();

      // Peer adds a column with an unlinked value and bumps the database revision.
      const db = fixture.db("db1");
      db.properties.push({ id: "peer", name: "peer", type: "text" });
      db.rev += 1;
      fixture.row("db1", "r2").values.peer = "important";
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      const conflict = manager.locator(".db-prop-conflict");
      await conflict.waitFor();
      assert.ok((await conflict.textContent()).includes("Properties changed elsewhere"));

      const putsBefore = schemaPuts().length;
      await manager.locator('.db-add-prop-form input[aria-label="Property name"]').fill("My field");
      await manager.getByRole("button", { name: "Add property" }).click();
      await page.waitForTimeout(150);
      assert.equal(schemaPuts().length, putsBefore, "stale full replacement blocked");
      assert.ok(fixture.db("db1").properties.some((p) => p.id === "peer"), "peer column retained");
      assert.equal(fixture.row("db1", "r2").values.peer, "important", "peer value retained");

      // Explicit Reload reconciles the editable copy with the peer schema.
      await conflict.getByRole("button", { name: "Reload" }).click();
      await manager.locator('.db-prop-row[data-prop-id="peer"]').waitFor();
      await conflict.waitFor({ state: "hidden" });
      await manager.getByRole("button", { name: "Add property" }).click();
      await waitForCondition(() => schemaPuts().length === putsBefore + 1, "schema PUT sent after reload");
      const put = schemaPuts().at(-1);
      assert.ok(put.body.expected_properties.some((p) => p.id === "peer"), "reconciled expectations include peer");
      assert.ok(put.body.properties.some((p) => p.id === "peer"), "replacement preserves peer");
      assert.ok(put.body.properties.some((p) => p.name === "My field"), "new field added");
      assert.ok(fixture.db("db1").properties.some((p) => p.id === "peer"), "peer column still stored");
      assert.equal(fixture.row("db1", "r2").values.peer, "important", "peer unlinked value preserved");
    });
  });

  // Round 3 P1 #2 (cell): held query refresh after detail completes must capture
  // expected_properties_rev from the rendered row snapshot, then use fresh displayed rev.
  await scenario("round 3 linked cell uses rendered snapshot tokens across held refresh", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      const noteInput = page.locator('tr[data-row-id="r1"] input[aria-label="Note"]');
      await noteInput.waitFor();
      assert.equal(await noteInput.inputValue(), "Alpha");

      fixture.noteProps.set("n-linked", { rev: 1, properties: { note: "Peer", status: "Todo" } });
      fixture.row("db1", "r1").values.note = "Peer";

      const origServe = fixture.serve;
      let detailGets = 0;
      let heldQueries = 0;
      let finishedQueries = 0;
      let releaseQueries;
      const releaseGate = new Promise((resolve) => {
        releaseQueries = resolve;
      });
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (req.method() === "GET" && url.pathname === "/api/databases/db1") detailGets += 1;
        if (req.method() === "POST" && url.pathname === "/api/databases/db1/query") {
          heldQueries += 1;
          await releaseGate;
          const response = await origServe(route);
          finishedQueries += 1;
          return response;
        }
        return origServe(route);
      };
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await waitForCondition(
        () => detailGets >= 1 && heldQueries >= 1,
        "detail completed while query held",
      );
      await page.waitForTimeout(120);
      const rowPuts = () =>
        fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1/rows/r1");
      await noteInput.fill("mine");
      await noteInput.press("Enter");
      await waitForCondition(() => rowPuts().length === 1, "row PUT sent");
      const stalePut = rowPuts()[0].body;
      assert.equal(stalePut.expected_rev, 1);
      assert.equal(stalePut.expected_properties_rev, 0, "rendered snapshot properties rev, not background detail rev 1");
      assert.equal(stalePut.expected_note_rev, 2);
      assert.equal(fixture.row("db1", "r1").values.note, "Peer", "peer value not overwritten");
      await l(".db-conflict-banner").waitFor();

      const heldAtRelease = heldQueries;
      releaseQueries();
      await waitForCondition(() => finishedQueries >= heldAtRelease, "held queries released");
      await page.waitForTimeout(120);
      fixture.serve = origServe;
      await l(".db-conflict-banner .btn.pri").click();
      await l(".db-conflict-banner").waitFor({ state: "hidden" });
      await waitForCondition(async () => (await noteInput.inputValue()) === "Peer", "fresh peer value rendered");

      await noteInput.fill("fresh");
      await noteInput.press("Enter");
      await waitForCondition(() => fixture.row("db1", "r1").values.note === "fresh", "fresh edit saved");
      const freshPut = rowPuts().at(-1).body;
      assert.equal(freshPut.expected_rev, 1);
      assert.equal(freshPut.expected_properties_rev, 1, "fresh displayed properties rev used");
      assert.equal(await page.locator(".db-conflict-banner").count(), 0, "no spurious 409 after refresh");
    });
  });

  // Round 3 P1 #2 (title): held query refresh must not read background note/content revs.
  await scenario("round 3 linked title uses rendered snapshot tokens across held refresh", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      const titleInput = page.locator('tr[data-row-id="r1"] input.db-cell-input.title');
      await titleInput.waitFor();
      assert.equal(await titleInput.inputValue(), "Kickoff");

      const note = fixture.notes.get("n-linked");
      note.title = "Kickoff peer";
      note.rev = 3;
      const r1 = fixture.row("db1", "r1");
      r1.title = "Kickoff peer";
      fixture.db("db1").content_rev += 1;

      const origServe = fixture.serve;
      let detailGets = 0;
      let heldQueries = 0;
      let finishedQueries = 0;
      let releaseQueries;
      const releaseGate = new Promise((resolve) => {
        releaseQueries = resolve;
      });
      fixture.serve = async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (req.method() === "GET" && url.pathname === "/api/databases/db1") detailGets += 1;
        if (req.method() === "POST" && url.pathname === "/api/databases/db1/query") {
          heldQueries += 1;
          await releaseGate;
          const response = await origServe(route);
          finishedQueries += 1;
          return response;
        }
        return origServe(route);
      };
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await waitForCondition(
        () => detailGets >= 1 && heldQueries >= 1,
        "detail completed while query held for title",
      );
      await page.waitForTimeout(120);
      const rowPuts = () =>
        fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1/rows/r1");
      await titleInput.fill("Title mine");
      await titleInput.press("Enter");
      await waitForCondition(() => rowPuts().length === 1, "title PUT sent");
      const stalePut = rowPuts()[0].body;
      assert.equal(stalePut.expected_rev, 1);
      assert.equal(stalePut.expected_note_rev, 2, "rendered snapshot note rev, not background rev 3");
      assert.equal(stalePut.expected_content_rev, 1, "rendered snapshot content rev, not background rev 2");
      assert.equal(fixture.notes.get("n-linked").title, "Kickoff peer", "peer title not overwritten");
      assert.equal(fixture.row("db1", "r1").title, "Kickoff peer", "peer row title not overwritten");
      await l(".db-conflict-banner").waitFor();

      const heldAtRelease = heldQueries;
      releaseQueries();
      await waitForCondition(() => finishedQueries >= heldAtRelease, "held title queries released");
      await page.waitForTimeout(120);
      fixture.serve = origServe;
      await l(".db-conflict-banner .btn.pri").click();
      await l(".db-conflict-banner").waitFor({ state: "hidden" });
      await waitForCondition(async () => (await titleInput.inputValue()) === "Kickoff peer", "fresh peer title rendered");

      await titleInput.fill("Title fresh");
      await titleInput.press("Enter");
      await waitForCondition(() => fixture.row("db1", "r1").title === "Title fresh", "fresh title saved");
      const freshPut = rowPuts().at(-1).body;
      assert.equal(freshPut.expected_rev, 1);
      assert.equal(freshPut.expected_note_rev, 3, "fresh displayed note rev used");
      assert.equal(freshPut.expected_content_rev, 2, "fresh displayed content rev used");
      assert.equal(fixture.notes.get("n-linked").title, "Title fresh");
      assert.equal(await page.locator(".db-conflict-banner").count(), 0, "no spurious 409 after refresh");
    });
  });

  // Round 3 P1 #5: option manager pins displayed option definitions and detects
  // peer catalog color changes before sending a versioned option PUT.
  await scenario("round 3 option manager detects peer catalog color change", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      await l(".db-manage-props-btn").first().click();
      const manager = page.locator(".db-prop-manager");
      await manager.waitFor();
      const statusRow = manager.locator('.db-prop-row[data-prop-id="status"]');
      await statusRow.locator(".db-option-row").first().waitFor();
      const catalogPuts = () =>
        fixture.propertyWrites.filter((w) => w.method === "PUT" && w.path === "/api/properties/status");

      const def = fixture.globalProps.get("status");
      def.options = def.options.map((option) =>
        option.value === "Done" ? { ...option, color: "purple" } : option,
      );
      def.rev = 2;
      const putsBefore = catalogPuts().length;
      await statusRow.locator(".db-option-row").first().getByRole("button", { name: "Move option down" }).click();
      const conflict = manager.locator(".db-prop-conflict");
      await conflict.waitFor();
      assert.ok((await conflict.textContent()).includes("Select options changed elsewhere"));
      await page.waitForTimeout(120);
      assert.equal(catalogPuts().length, putsBefore, "stale full option list not sent");
      assert.equal(fixture.globalProps.get("status").options.find((o) => o.value === "Done").color, "purple");
      assert.deepEqual(
        fixture.globalProps.get("status").options.map((o) => o.value),
        ["Todo", "Doing", "Done"],
      );
      // Explicit reload adopts the peer catalog revision and purple color.
      await conflict.getByRole("button", { name: "Reload" }).click();
      await conflict.waitFor({ state: "hidden" });
      await manager.locator('.db-prop-row[data-prop-id="status"] .db-option-color-select').nth(2).waitFor();
      assert.equal(
        await manager.locator('.db-prop-row[data-prop-id="status"] .db-option-color-select').nth(2).inputValue(),
        "purple",
      );
    });
  });

  // Round 3 P2 #4: off-search checked selections revalidate on online/focus, and
  // load-more permission loss clears stale candidates and selections.
  await scenario("round 3 link candidate off-search revalidation and load more permission loss", async () => {
    await withPage(
      browser,
      { width: 1440, lang: "en", theme: "light", fixtureOptions: { manyNotes: true } },
      async ({ page, fixture, helpers }) => {
        const { l, openDatabaseByName } = helpers;
        await openDatabaseByName("Roadmap");
        await l(".db-table tbody tr").first().waitFor();
        await page.locator(".db-link-docs-btn").click();
        const dialog = page.locator(".db-link-docs-dlg");
        await dialog.waitFor();
        const items = dialog.locator(".db-link-docs-item");
        const search = dialog.locator('input[type="search"]');
        await page.waitForFunction(() => document.querySelectorAll(".db-link-docs-item").length === 50);
        await items.filter({ hasText: "Candidate 001" }).locator('input[type="checkbox"]').check();
        assert.ok((await dialog.locator(".db-link-docs-selection").textContent()).includes("1 of 100"));
        await search.fill("Candidate 123");
        await page.waitForFunction(
          () =>
            document.querySelectorAll(".db-link-docs-item").length === 1 &&
            document.querySelector(".db-link-docs-item")?.textContent?.includes("Candidate 123"),
        );
        fixture.notes.delete("cand-001");
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
        await waitForCondition(
          async () => (await dialog.locator(".db-link-docs-selection").textContent()).includes("0 of 100"),
          "revoked off-search selection removed on online",
        );

        await search.fill("");
        await page.waitForFunction(() => document.querySelectorAll(".db-link-docs-item").length === 50);
        await items.first().locator('input[type="checkbox"]').check();
        assert.ok((await dialog.locator(".db-link-docs-selection").textContent()).includes("1 of 100"));
        const origServe = fixture.serve;
        let nextLoadMoreStatus = 409;
        let cursorRequests = 0;
        fixture.serve = async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (
            req.method() === "GET" &&
            url.pathname === "/api/databases/db1/attach-candidates" &&
            url.searchParams.has("cursor") &&
            nextLoadMoreStatus
          ) {
            cursorRequests += 1;
            const status = nextLoadMoreStatus;
            nextLoadMoreStatus = 0;
            return route.fulfill({
              status,
              json: { detail: status === 403 ? "Forbidden" : "Conflict" },
            });
          }
          return origServe(route);
        };
        await dialog.getByRole("button", { name: "Load more documents" }).click();
        await dialog.locator(".db-inline-error").waitFor();
        assert.equal(cursorRequests, 1);
        assert.equal(await items.count(), 50, "409 keeps loaded candidates");
        assert.ok(
          (await dialog.locator(".db-link-docs-selection").textContent()).includes("1 of 100"),
          "recoverable 409 keeps selection",
        );
        nextLoadMoreStatus = 403;
        await dialog.getByRole("button", { name: "Load more documents" }).click();
        await waitForCondition(async () => (await items.count()) === 0, "403 clears stale candidate list");
        await waitForCondition(
          async () => (await dialog.locator(".db-link-docs-selection").textContent()).includes("0 of 100"),
          "403 clears selections",
        );
        assert.equal(cursorRequests, 2);
        fixture.serve = origServe;
      },
    );
  });

  // Round 3 P2 #5: legal select ID "constructor" uses own-key option state and
  // explicit default gray color for new options; column width state is own-key safe.
  await scenario("round 3 constructor select option draft and default color", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      fixture.globalProps.set("constructor", {
        id: "constructor",
        name: "Constructor Select",
        type: "select",
        options: [{ value: "A", color: "blue" }],
        rev: 1,
      });
      fixture.db("db1").properties.push({
        id: "constructor",
        name: "Constructor Select",
        type: "select",
        options: [{ value: "A", color: "blue" }],
      });
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      await page.locator('.db-table th[data-prop="constructor"]').waitFor();
      const colWidth = await page.evaluate(() => {
        const headers = [...document.querySelectorAll(".db-table thead th")];
        const index = headers.findIndex((th) => th.getAttribute("data-prop") === "constructor");
        const cols = [...document.querySelectorAll(".db-table colgroup col")];
        return index >= 0 ? cols[index]?.style.width : "";
      });
      assert.equal(colWidth, "160px", "constructor column uses own-key width fallback");
      await l(".db-manage-props-btn").first().click();
      const manager = page.locator(".db-prop-manager");
      await manager.waitFor();
      const row = manager.locator('.db-prop-row[data-prop-id="constructor"]');
      await row.waitFor();
      const addButton = row.getByRole("button", { name: "Add option" });
      await addButton.click();
      await manager.locator(".db-prop-error").waitFor();
      assert.ok((await manager.locator(".db-prop-error").textContent()).includes("Option value is required"));
      await row.locator(".db-option-add input").fill("Z");
      const schemaPuts = () =>
        fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1");
      const putsBefore = schemaPuts().length;
      await addButton.click();
      await waitForCondition(() => schemaPuts().length === putsBefore + 1, "constructor option saved");
      const body = schemaPuts().at(-1).body;
      const saved = body.properties.find((p) => p.id === "constructor");
      assert.deepEqual(saved.options, [
        { value: "A", color: "blue" },
        { value: "Z", color: "gray" },
      ]);
      assert.equal(
        fixture.globalProps.get("constructor").options.at(-1).color,
        "gray",
        "explicit gray color stored",
      );
      assert.equal(await page.locator(".db-conflict-banner").count(), 0);
    });
  });

  // Round 3 P2 #6: a successful DB-scoped remap displays the server canonical
  // option list and a localized notice in both English and Korean.
  for (const lang of ["en", "ko"]) {
    await scenario(`round 3 option remap canonical list and ${lang} notice`, async () => {
      await withPage(browser, { width: 1440, lang, theme: "light" }, async ({ page, fixture, helpers }) => {
        const { l, openDatabaseByName } = helpers;
        await openDatabaseByName("Roadmap");
        await l(".db-table tbody tr").first().waitFor();
        await l(".db-manage-props-btn").first().click();
        const manager = page.locator(".db-prop-manager");
        await manager.waitFor();
        const statusRow = manager.locator('.db-prop-row[data-prop-id="status"]');
        await statusRow.locator(".db-option-row").first().waitFor();
        const firstRow = statusRow.locator(".db-option-row").first();
        await firstRow.locator("input").first().fill("Backlog");
        await firstRow.getByRole("button", { name: lang === "ko" ? "적용" : "Apply" }).click();
        await waitForCondition(() => fixture.row("db1", "r1").values.status === "Backlog", "remap saved");
        await page.waitForFunction(() => {
          const values = [...document.querySelectorAll('.db-prop-row[data-prop-id="status"] .db-option-row input')].map(
            (el) => el.value,
          );
          return JSON.stringify(values) === JSON.stringify(["Todo", "Doing", "Done", "Backlog"]);
        });
        const values = await statusRow
          .locator(".db-option-row input")
          .evaluateAll((els) => els.map((el) => el.value));
        assert.deepEqual(values, ["Todo", "Doing", "Done", "Backlog"]);
        const notice = manager.locator(".db-prop-notice");
        await notice.waitFor();
        const text = await notice.textContent();
        if (lang === "en") {
          assert.ok(text.includes("global source option is preserved"), text);
        } else {
          assert.ok(text.includes("전역 원본 선택지는 유지됩니다"), text);
        }
        assert.equal(fixture.globalProps.get("status").options[0].value, "Todo", "global source option preserved");
      });
    });
  }

  // Round 4 P1 (cell): a failed linked Note draft must not advance through a
  // sibling acknowledgment that started from a newer linked properties snapshot.
  await scenario("round 4 failed linked note draft does not advance over peer property edit", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      const row = page.locator('tr[data-row-id="r1"]');
      const noteInput = row.locator('input[aria-label="Note"]');
      await noteInput.waitFor();
      assert.equal(await noteInput.inputValue(), "Alpha");
      const rowPuts = () =>
        fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1/rows/r1");
      fixture.controls.failNextRowPut = { status: 503, detail: "Temporary write failure" };
      await noteInput.fill("mine");
      await noteInput.press("Tab");
      const retry = row.locator('.db-cell-editor[data-prop="note"] .db-cell-retry');
      await retry.waitFor();
      assert.equal(rowPuts().length, 1);
      const failedPut = rowPuts()[0].body;
      assert.equal(failedPut.expected_rev, 1);
      assert.equal(failedPut.expected_note_rev, 2);
      assert.equal(failedPut.expected_properties_rev, 0);
      assert.equal(await noteInput.inputValue(), "mine", "failed draft retained");

      const linkedRow = fixture.row("db1", "r1");
      const peerProps = { ...clone(linkedRow.values), note: "Peer!" };
      fixture.noteProps.set("n-linked", { rev: 1, properties: clone(peerProps) });
      linkedRow.values = clone(peerProps);

      const reload = page.waitForResponse((res) =>
        new URL(res.url()).pathname === "/api/databases/db1" && res.request().method() === "GET");
      const refreshedQuery = page.waitForResponse((res) =>
        new URL(res.url()).pathname === "/api/databases/db1/query" && res.request().method() === "POST");
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await reload;
      await refreshedQuery;
      await page.waitForTimeout(80);
      assert.equal(linkedRow.rev, 1, "peer property edit does not advance physical row rev");
      assert.equal(await noteInput.inputValue(), "mine", "draft survives refresh");

      const done = row.locator('input[type="checkbox"][aria-label="Done"]');
      await done.check();
      await waitForCondition(() => rowPuts().length === 2 && linkedRow.rev === 2, "sibling done saved");
      const siblingPut = rowPuts()[1].body;
      assert.deepEqual(siblingPut.values, { done: true });
      assert.equal(siblingPut.expected_rev, 1);
      assert.equal(siblingPut.expected_properties_rev, 1, "sibling saves from newer linked properties_rev");
      await row.locator('.db-cell-editor[data-prop="done"][data-save-state="saved"]').waitFor();
      assert.equal(await noteInput.inputValue(), "mine", "rejected draft retained after sibling save");

      const retryResponse = page.waitForResponse((res) =>
        new URL(res.url()).pathname === "/api/databases/db1/rows/r1" && res.request().method() === "PUT");
      await retry.click();
      assert.equal((await retryResponse).status(), 409);
      const retryBody = rowPuts()[2].body;
      assert.equal(retryBody.expected_rev, 1, "original stale row rev");
      assert.equal(retryBody.expected_properties_rev, 0, "original stale properties rev");
      assert.equal(retryBody.expected_note_rev, 2, "original stale note rev");
      assert.equal(linkedRow.values.note, "Peer!", "peer property preserved");
      await l(".db-conflict-banner").waitFor();
    });
  });

  // Round 4 P1 (title): a failed linked title draft must not advance through a
  // sibling acknowledgment that started from a newer linked note snapshot.
  await scenario("round 4 failed linked title draft does not advance over peer title edit", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      const row = page.locator('tr[data-row-id="r1"]');
      const titleInput = row.locator("input.db-cell-input.title");
      await titleInput.waitFor();
      assert.equal(await titleInput.inputValue(), "Kickoff");
      const rowPuts = () =>
        fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1/rows/r1");
      fixture.controls.failNextRowPut = { status: 503, detail: "Temporary write failure" };
      await titleInput.fill("Title mine");
      await titleInput.press("Tab");
      const retry = row.locator(".db-title-editor .db-cell-retry");
      await retry.waitFor();
      assert.equal(rowPuts().length, 1);
      const failedPut = rowPuts()[0].body;
      assert.equal(failedPut.expected_rev, 1);
      assert.equal(failedPut.expected_note_rev, 2);
      assert.equal(failedPut.expected_content_rev, 1);

      const note = fixture.notes.get("n-linked");
      note.title = "Peer!";
      note.rev = 3;
      const linkedRow = fixture.row("db1", "r1");
      linkedRow.title = "Peer!";
      fixture.db("db1").content_rev += 1;

      const reload = page.waitForResponse((res) =>
        new URL(res.url()).pathname === "/api/databases/db1" && res.request().method() === "GET");
      const refreshedQuery = page.waitForResponse((res) =>
        new URL(res.url()).pathname === "/api/databases/db1/query" && res.request().method() === "POST");
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await reload;
      await refreshedQuery;
      await page.waitForTimeout(80);
      assert.equal(linkedRow.rev, 1, "peer title edit does not advance physical row rev");
      assert.equal(await titleInput.inputValue(), "Title mine", "draft survives refresh");

      const done = row.locator('input[type="checkbox"][aria-label="Done"]');
      await done.check();
      await waitForCondition(() => rowPuts().length === 2 && linkedRow.rev === 2, "sibling done saved");
      const siblingPut = rowPuts()[1].body;
      assert.deepEqual(siblingPut.values, { done: true });
      assert.equal(siblingPut.expected_rev, 1);
      assert.equal(siblingPut.expected_note_rev, 3, "sibling saves from newer linked note_rev");
      await row.locator('.db-cell-editor[data-prop="done"][data-save-state="saved"]').waitFor();
      assert.equal(await titleInput.inputValue(), "Title mine", "rejected title draft retained");

      const retryResponse = page.waitForResponse((res) =>
        new URL(res.url()).pathname === "/api/databases/db1/rows/r1" && res.request().method() === "PUT");
      await retry.click();
      assert.equal((await retryResponse).status(), 409);
      const retryBody = rowPuts()[2].body;
      assert.equal(retryBody.expected_rev, 1, "original stale row rev");
      assert.equal(retryBody.expected_note_rev, 2, "original stale note rev");
      assert.equal(retryBody.expected_content_rev, 1, "original stale content rev");
      assert.equal(note.title, "Peer!", "peer title preserved");
      assert.equal(linkedRow.title, "Peer!", "peer row title preserved");
      await l(".db-conflict-banner").waitFor();
    });
  });

  // Round 4 P1 control: a same-origin sibling write that started from the same
  // linked snapshot still advances a rejected draft cleanly.
  for (const field of ["note", "title"]) {
    await scenario(`round 4 same-origin sibling write advances rejected linked ${field} draft`, async () => {
      await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
        const { l, openDatabaseByName } = helpers;
        await openDatabaseByName("Roadmap");
        await l(".db-table tbody tr").first().waitFor();
        const row = page.locator('tr[data-row-id="r1"]');
        const input =
          field === "note"
            ? row.locator('input[aria-label="Note"]')
            : row.locator("input.db-cell-input.title");
        await input.waitFor();
        const rowPuts = () =>
          fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1/rows/r1");
        fixture.controls.failNextRowPut = { status: 503, detail: "Temporary write failure" };
        await input.fill(field === "note" ? "mine" : "Title mine");
        await input.press("Tab");
        const retry =
          field === "note"
            ? row.locator('.db-cell-editor[data-prop="note"] .db-cell-retry')
            : row.locator(".db-title-editor .db-cell-retry");
        await retry.waitFor();
        assert.equal(rowPuts().length, 1);

        const done = row.locator('input[type="checkbox"][aria-label="Done"]');
        await done.check();
        await waitForCondition(() => rowPuts().length === 2 && fixture.row("db1", "r1").rev === 2, "sibling done saved");
        const siblingPut = rowPuts()[1].body;
        assert.deepEqual(siblingPut.values, { done: true });
        assert.equal(siblingPut.expected_rev, 1);
        assert.equal(siblingPut.expected_properties_rev, 0, "same-origin sibling starts from draft snapshot");
        await row.locator('.db-cell-editor[data-prop="done"][data-save-state="saved"]').waitFor();

        const retryResponse = page.waitForResponse((res) =>
          new URL(res.url()).pathname === "/api/databases/db1/rows/r1" && res.request().method() === "PUT");
        await retry.click();
        assert.equal((await retryResponse).status(), 200);
        const retryBody = rowPuts()[2].body;
        assert.equal(retryBody.expected_rev, 2, "sibling ack advanced row rev");
        assert.equal(retryBody.expected_properties_rev, 1, "sibling ack advanced properties rev");
        if (field === "note") {
          assert.equal(retryBody.expected_note_rev, 2);
          assert.equal(fixture.row("db1", "r1").values.note, "mine");
        } else {
          assert.equal(retryBody.expected_note_rev, 2);
          assert.equal(retryBody.expected_content_rev, 2, "sibling ack refreshed content rev");
          assert.equal(fixture.notes.get("n-linked").title, "Title mine");
        }
        assert.equal(fixture.row("db1", "r1").values.done, true, "sibling field preserved");
        assert.equal(await page.locator(".db-conflict-banner").count(), 0, "no false conflict");
      });
    });
  }

  // Round 4 P2: a fresh linked Note edit after a local save uses the newly
  // displayed properties revision instead of the prior operation's cached token.
  await scenario("round 4 fresh linked note edit after local save uses refreshed properties rev", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      const row = page.locator('tr[data-row-id="r1"]');
      const done = row.locator('input[type="checkbox"][aria-label="Done"]');
      const noteInput = row.locator('input[aria-label="Note"]');
      await noteInput.waitFor();
      assert.equal(await noteInput.inputValue(), "Alpha");
      const linkedRow = fixture.row("db1", "r1");
      assert.equal(linkedRow.rev, 1);
      const rowPuts = () =>
        fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1/rows/r1");

      const donePut = page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === "/api/databases/db1/rows/r1" &&
          res.request().method() === "PUT",
      );
      await done.check();
      assert.equal((await donePut).status(), 200, "Done PUT returns 200");
      await waitForCondition(() => linkedRow.rev === 2 && linkedRow.values.done === true, "Done saved rev 2");
      await row.locator('.db-cell-editor[data-prop="done"][data-save-state="saved"]').waitFor();

      const currentNoteProps = fixture.noteProps.get("n-linked");
      const peerProps = { ...clone(currentNoteProps.properties), note: "Peer!" };
      fixture.noteProps.set("n-linked", { rev: currentNoteProps.rev + 1, properties: clone(peerProps) });
      linkedRow.values = clone(peerProps);
      assert.equal(linkedRow.rev, 2, "remote note change keeps physical row rev 2");

      const queryResponse = page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === "/api/databases/db1/query" &&
          res.request().method() === "POST",
      );
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await queryResponse;
      await page.waitForFunction(
        () =>
          document.querySelector('tr[data-row-id="r1"] input[aria-label="Note"]')?.value === "Peer!",
      );

      const editPut = page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === "/api/databases/db1/rows/r1" &&
          res.request().method() === "PUT",
      );
      await noteInput.fill("newer");
      await noteInput.press("Enter");
      assert.equal((await editPut).status(), 200, "fresh note edit returns 200");
      const body = rowPuts().at(-1).body;
      assert.equal(body.expected_rev, 2, "fresh note edit uses row rev 2");
      assert.equal(body.expected_db_rev, 1, "fresh note edit uses db rev 1");
      assert.equal(body.expected_note_rev, 2, "fresh note edit uses displayed note rev");
      assert.equal(body.expected_properties_rev, 2, "fresh note edit uses refreshed properties rev");
      assert.equal(linkedRow.values.note, "newer");
      assert.equal(await done.isChecked(), true, "Done remains checked");
      assert.equal(await page.locator(".db-conflict-banner").count(), 0, "no conflict banner");
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
        "no horizontal overflow",
      );
    });
  });

  // Round 4 P2: a fresh linked Title edit after a local save uses the newly
  // displayed note and content revisions instead of the cached prior token.
  await scenario("round 4 fresh linked title edit after local save uses refreshed note and content rev", async () => {
    await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture, helpers }) => {
      const { l, openDatabaseByName } = helpers;
      await openDatabaseByName("Roadmap");
      await l(".db-table tbody tr").first().waitFor();
      const row = page.locator('tr[data-row-id="r1"]');
      const done = row.locator('input[type="checkbox"][aria-label="Done"]');
      const titleInput = row.locator("input.db-cell-input.title");
      await titleInput.waitFor();
      assert.equal(await titleInput.inputValue(), "Kickoff");
      const linkedRow = fixture.row("db1", "r1");
      assert.equal(linkedRow.rev, 1);
      const rowPuts = () =>
        fixture.mutations.filter((m) => m.method === "PUT" && m.path === "/api/databases/db1/rows/r1");

      const donePut = page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === "/api/databases/db1/rows/r1" &&
          res.request().method() === "PUT",
      );
      await done.check();
      assert.equal((await donePut).status(), 200, "Done PUT returns 200");
      await waitForCondition(() => linkedRow.rev === 2 && linkedRow.values.done === true, "Done saved rev 2");
      await row.locator('.db-cell-editor[data-prop="done"][data-save-state="saved"]').waitFor();

      const note = fixture.notes.get("n-linked");
      note.title = "Peer!";
      note.rev = 3;
      linkedRow.title = "Peer!";
      fixture.db("db1").content_rev += 1;
      assert.equal(linkedRow.rev, 2, "remote title change keeps physical row rev 2");

      const queryResponse = page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === "/api/databases/db1/query" &&
          res.request().method() === "POST",
      );
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await queryResponse;
      await page.waitForFunction(
        () =>
          document.querySelector('tr[data-row-id="r1"] input.db-cell-input.title')?.value === "Peer!",
      );

      const editPut = page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === "/api/databases/db1/rows/r1" &&
          res.request().method() === "PUT",
      );
      await titleInput.fill("newer");
      await titleInput.press("Enter");
      assert.equal((await editPut).status(), 200, "fresh title edit returns 200");
      const body = rowPuts().at(-1).body;
      assert.equal(body.expected_rev, 2, "fresh title edit uses row rev 2");
      assert.equal(body.expected_db_rev, 1, "fresh title edit uses db rev 1");
      assert.equal(body.expected_note_rev, 3, "fresh title edit uses refreshed note rev");
      assert.equal(body.expected_properties_rev, 1, "fresh title edit uses displayed properties rev");
      assert.equal(body.expected_content_rev, 3, "fresh title edit uses refreshed content rev");
      assert.equal(note.title, "newer");
      assert.equal(linkedRow.title, "newer");
      assert.equal(await done.isChecked(), true, "Done remains checked");
      assert.equal(await page.locator(".db-conflict-banner").count(), 0, "no conflict banner");
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
        "no horizontal overflow",
      );
    });
  });

  // Round 4 P2 #2 (renamed): off-search revalidation uses direct IDs, so a
  // renamed checked candidate stays selected with its refreshed title.
  await scenario("round 4 off-search checked candidate renamed on server stays selected", async () => {
    await withPage(
      browser,
      { width: 1440, lang: "en", theme: "light", fixtureOptions: { manyNotes: true } },
      async ({ page, fixture, helpers }) => {
        const { l, openDatabaseByName } = helpers;
        await openDatabaseByName("Roadmap");
        await l(".db-table tbody tr").first().waitFor();
        await page.locator(".db-link-docs-btn").click();
        const dialog = page.locator(".db-link-docs-dlg");
        await dialog.waitFor();
        const items = dialog.locator(".db-link-docs-item");
        const search = dialog.locator('input[type="search"]');
        await page.waitForFunction(() => document.querySelectorAll(".db-link-docs-item").length === 50);
        await items.filter({ hasText: "Candidate 001" }).locator('input[type="checkbox"]').check();
        await search.fill("Candidate 123");
        await page.waitForFunction(
          () =>
            document.querySelectorAll(".db-link-docs-item").length === 1 &&
            document.querySelector(".db-link-docs-item")?.textContent?.includes("Candidate 123"),
        );
        await items.filter({ hasText: "Candidate 123" }).locator('input[type="checkbox"]').check();
        assert.ok((await dialog.locator(".db-link-docs-selection").textContent()).includes("2 of 100"));

        const attachRequests = [];
        const origServe = fixture.serve;
        fixture.serve = async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (req.method() === "GET" && url.pathname === "/api/databases/db1/attach-candidates") {
            attachRequests.push(url.searchParams);
          }
          return origServe(route);
        };
        fixture.notes.get("cand-001").title = "Renamed";
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await waitForCondition(
          () => attachRequests.some((params) => params.get("ids") === "cand-001"),
          "off-search direct id revalidation sent",
        );
        await page.waitForTimeout(80);
        assert.ok(
          (await dialog.locator(".db-link-docs-selection").textContent()).includes("2 of 100"),
          "renamed selection preserved",
        );
        assert.ok(
          attachRequests.every((params) => !params.get("q") || params.get("q") === "Candidate 123"),
          "off-search lookup did not fall back to title substring query",
        );
        await search.fill("Renamed");
        await page.waitForFunction(
          () =>
            document.querySelectorAll(".db-link-docs-item").length === 1 &&
            document.querySelector(".db-link-docs-item")?.textContent?.includes("Renamed"),
        );
        assert.equal(
          await items.first().locator('input[type="checkbox"]').isChecked(),
          true,
          "renamed selection checkbox stays checked",
        );
        fixture.serve = origServe;
      },
    );
  });

  // Round 4 P2 #2 (colliding titles): the 101st substring match stays selected
  // on focus/online because revalidation requests its exact ID.
  await scenario("round 4 off-search checked candidate survives 100 substring collisions", async () => {
    await withPage(
      browser,
      { width: 1440, lang: "en", theme: "light", fixtureOptions: { manyNotes: true } },
      async ({ page, fixture, helpers }) => {
        for (let i = 1; i <= 100; i += 1) {
          const id = `budget-${i}`;
          fixture.notes.set(id, {
            id,
            workspace_id: "w",
            title: `A${i} Budget`,
            body: "",
            rev: 1,
            indexed: 1,
            updated: "2026-01-01T00:00:00Z",
          });
        }
        fixture.notes.set("budget-exact", {
          id: "budget-exact",
          workspace_id: "w",
          title: "Budget",
          body: "",
          rev: 1,
          indexed: 1,
          updated: "2026-01-01T00:00:00Z",
        });
        const { l, openDatabaseByName } = helpers;
        await openDatabaseByName("Roadmap");
        await l(".db-table tbody tr").first().waitFor();
        await page.locator(".db-link-docs-btn").click();
        const dialog = page.locator(".db-link-docs-dlg");
        await dialog.waitFor();
        const items = dialog.locator(".db-link-docs-item");
        const search = dialog.locator('input[type="search"]');
        await page.waitForFunction(() => document.querySelectorAll(".db-link-docs-item").length === 50);
        await page.waitForFunction(() => document.querySelectorAll(".db-link-docs-item").length === 50);
        const budgetResponse = page.waitForResponse((res) => {
          const url = new URL(res.url());
          return (
            url.pathname === "/api/databases/db1/attach-candidates" &&
            url.searchParams.get("q") === "Budget"
          );
        });
        await search.fill("Budget");
        await budgetResponse;
        await page.waitForFunction(
          () =>
            document.querySelectorAll(".db-link-docs-item").length === 50 &&
            document.querySelector(".db-link-docs-item")?.textContent?.includes("Budget"),
        );
        await dialog.getByRole("button", { name: "Load more documents" }).click();
        await page.waitForFunction(() => document.querySelectorAll(".db-link-docs-item").length === 100);
        const moreButton = dialog.getByRole("button", { name: "Load more documents" });
        await waitForCondition(async () => (await moreButton.count()) === 1 && (await moreButton.isEnabled()), "load more ready");
        await moreButton.click();
        await page.waitForFunction(() => document.querySelectorAll(".db-link-docs-item").length === 101);
        const budgetItem = items.filter({ hasText: /^Budget$/ });
        await budgetItem.locator('input[type="checkbox"]').check();
        assert.ok((await dialog.locator(".db-link-docs-selection").textContent()).includes("1 of 100"));

        await search.fill("Candidate 123");
        await page.waitForFunction(
          () =>
            document.querySelectorAll(".db-link-docs-item").length === 1 &&
            document.querySelector(".db-link-docs-item")?.textContent?.includes("Candidate 123"),
        );
        const attachRequests = [];
        const origServe = fixture.serve;
        fixture.serve = async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (req.method() === "GET" && url.pathname === "/api/databases/db1/attach-candidates") {
            attachRequests.push(url.searchParams);
          }
          return origServe(route);
        };
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await waitForCondition(
          () => attachRequests.some((params) => params.get("ids") === "budget-exact"),
          "colliding off-search id revalidation sent",
        );
        await page.waitForTimeout(60);
        assert.ok(
          (await dialog.locator(".db-link-docs-selection").textContent()).includes("1 of 100"),
          "colliding selection preserved on focus",
        );
        const afterFocus = attachRequests.length;
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
        await waitForCondition(
          () => attachRequests.slice(afterFocus).some((params) => params.get("ids") === "budget-exact"),
          "colliding off-search id revalidation sent on online",
        );
        await page.waitForTimeout(60);
        assert.ok(
          (await dialog.locator(".db-link-docs-selection").textContent()).includes("1 of 100"),
          "colliding selection preserved on online",
        );
        assert.ok(
          attachRequests.every((params) => !params.get("q") || params.get("q") === "Candidate 123"),
          "no Budget substring revalidation query sent",
        );
        fixture.serve = origServe;
      },
    );
  });

  // Round 4 P3: clearing a removed option's values reports a clear, not a rename.
  for (const lang of ["en", "ko"]) {
    await scenario(`round 4 clearing option values shows clear notice ${lang}`, async () => {
      await withPage(browser, { width: 1440, lang, theme: "light" }, async ({ page, fixture, helpers }) => {
        const { l, openDatabaseByName } = helpers;
        await openDatabaseByName("Roadmap");
        await l(".db-table tbody tr").first().waitFor();
        await l(".db-manage-props-btn").first().click();
        const manager = page.locator(".db-prop-manager");
        await manager.waitFor();
        const statusRow = manager.locator('.db-prop-row[data-prop-id="status"]');
        await statusRow.locator(".db-option-row").first().waitFor();
        await statusRow
          .locator(".db-option-row")
          .first()
          .getByRole("button", { name: lang === "ko" ? "선택지 제거" : "Remove option" })
          .click();
        const removePanel = statusRow.locator(".db-option-remove");
        await removePanel.waitFor();
        assert.equal(await removePanel.locator("select").inputValue(), "__clear__");
        await removePanel.locator("button.btn.danger").click();
        await waitForCondition(() => fixture.row("db1", "r1").values.status === undefined, "option value cleared");
        const notice = manager.locator(".db-prop-notice");
        await notice.waitFor();
        const text = await notice.textContent();
        if (lang === "en") {
          assert.ok(text.includes("Option values cleared in this database"), text);
          assert.ok(text.includes("global source option is preserved"), text);
          assert.ok(!text.includes("Option renamed"), text);
        } else {
          assert.ok(text.includes("이 데이터베이스에서 해당 옵션 값을 지웠습니다"), text);
          assert.ok(text.includes("전역 원본 옵션은 유지됩니다"), text);
          assert.ok(!text.includes("이름을 바꿨습니다"), text);
        }
        assert.ok(
          fixture.globalProps.get("status").options.some((o) => o.value === "Todo"),
          "global source option preserved",
        );
      });
    });
  }

  if (process.env.SCREENSHOT_PREFIX) {
    await scenario("kanban screenshots", async () => {
      const prefix = process.env.SCREENSHOT_PREFIX;
      const shot = async (page, width, theme, lang, step) => {
        const size = width === 390 ? "390x844" : "1440x900";
        await page.screenshot({
          path: `/tmp/graphstead-db-kanban-p2-1985/${prefix}-${size}-${theme}-${lang}-${step}.png`,
          fullPage: false,
        });
      };
      for (const width of [1440, 390]) {
        for (const theme of ["light", "dark"]) {
          for (const lang of ["ko", "en"]) {
            await withPage(
              browser,
              { width, lang, theme, fixtureOptions: { koProps: lang === "ko" } },
              async ({ page, helpers }) => {
                const { l, openDatabaseByName } = helpers;
                await openDatabaseByName("Roadmap");
                await l(".db-table tbody tr").first().waitFor();
                await page.locator(".db-view-tabs").getByRole("tab", { name: VIEW_NAMES[lang].board }).click();
                await l(".db-board").waitFor();
                await page.waitForFunction(() => document.querySelectorAll(".db-card").length === 6);
                await page.waitForTimeout(150);
                await shot(page, width, theme, lang, "board");
                await l(".db-card .db-card-details-btn").click();
                await l(".db-inspector").waitFor();
                await page.waitForTimeout(100);
                await shot(page, width, theme, lang, "inspector");
                await l(".db-inspector-head button").click();
                await l(".db-inspector").waitFor({ state: "hidden" });
                await l(".db-card a.db-card-title").click();
                await page.waitForFunction(() => document.querySelector("#note-title")?.value === "Kickoff page");
                await l("#blocks").waitFor();
                await page.waitForTimeout(150);
                await shot(page, width, theme, lang, "editor");
              },
            );
          }
        }
      }
    });
  }
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(JSON.stringify({ total: results.length, passed: results.length - failed.length, failed: failed.length }, null, 2));
if (failed.length) {
  for (const item of failed) console.error("FAILED:", item.name, item.error);
  process.exitCode = 1;
}
