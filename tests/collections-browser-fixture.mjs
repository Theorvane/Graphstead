import { existsSync } from "node:fs";
import { navigationFixture } from "./navigation-fixture.mjs";

const OPTION_COLORS = ["gray", "blue", "green", "yellow", "red", "purple", "pink", "orange"];
const VIEW_NAMES = {
  ko: { table: "표", board: "보드", gallery: "갤러리", list: "목록", calendar: "캘린더" },
  en: { table: "Table", board: "Board", gallery: "Gallery", list: "List", calendar: "Calendar" },
};
const clone = (value) => JSON.parse(JSON.stringify(value));
const PROP_TYPES = ["text", "select", "multi_select", "number", "date", "checkbox", "url"];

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

export function createCollectionFixture(options = {}) {
  const role = options.role || "owner";
  const lang = options.lang || "en";
  const mutations = [];
  const queries = [];
  const noteWrites = [];
  const notePropertyWrites = [];
  const propertyWrites = [];
  const itemWrites = [];
  const candidateRequests = [];
  const coverGalleryRequests = [];
  const coverSearchRequests = [];
  const coverSelectRequests = [];
  const coverResolveRequests = [];
  const noteMetaWrites = [];
  const publicCoverRequests = [];
  const controls = {
    failNextItemPut: null,
    failNextTitle: null,
    failNextNotePropsPut: null,
    failNextCreate: null,
    failNextCollectionPut: null,
    failNextQuery: null,
    holdNextQuery: false,
    holdNextItemPut: false,
    failNextCandidatePage: null,
    failNextCoverMedia: false,
    failNextGallery: null,
    failNextCoverSearch: null,
    failNextCoverSelect: null,
  };
  const heldQueryReleasers = [];
  const heldItemPutReleasers = [];
  let collectionGets = 0;
  const nav = navigationFixture(lang);
  const notes = new Map();
  const globalProps = new Map();
  const noteProps = new Map();
  const collections = new Map();
  const linkCounter = { n: 1 };

  const COVER_CATEGORIES = ["nature", "architecture", "minimal", "abstract", "space"];
  const COVER_IMAGES = {
    "nature-pine": "nature-nordic-pine",
    "nature-ocean": "nature-calm-ocean-dusk",
    architecture: "architecture-sunlit-concrete-gallery",
    "architecture-cedar": "architecture-japanese-cedar-pavilion",
    minimal: "minimal-eucalyptus-wall-shadows",
    "minimal-dunes": "minimal-ivory-desert-dunes",
    abstract: "abstract-pastel-silk-waves",
    "abstract-glass": "abstract-frosted-glass-curves",
    space: "space-indigo-violet-nebula",
  };
  const coverCatalog = [
    {
      id: "curated-nature-pine",
      category: "nature",
      imageKey: "nature-nordic-pine",
      title: { ko: "자연 · 북유럽 소나무 산맥", en: "Nordic Pine Mountains" },
      keywords: ["자연", "숲", "산", "forest", "nature"],
      credit: {
        provider: "curated",
        title: "Nordic Pine Mountains",
        creator: "Graphstead Original",
        creator_url: null,
        source_url: null,
        license: { name: "Graphstead Original Work", version: null, url: null },
        attribution_text: "Graphstead Original",
      },
    },
    {
      id: "curated-nature-ocean",
      category: "nature",
      imageKey: "nature-calm-ocean-dusk",
      title: { ko: "자연 · 고요한 바다 노을", en: "Calm Ocean Dusk" },
      keywords: ["자연", "바다", "노을", "ocean", "dusk"],
      credit: {
        provider: "curated",
        title: "Calm Ocean Dusk",
        creator: "Graphstead Original",
        creator_url: null,
        source_url: null,
        license: { name: "Graphstead Original Work", version: null, url: null },
        attribution_text: "Graphstead Original",
      },
    },
    {
      id: "curated-architecture-gallery",
      category: "architecture",
      imageKey: "architecture-sunlit-concrete-gallery",
      title: { ko: "건축 · 햇살 콘크리트 갤러리", en: "Sunlit Concrete Gallery" },
      keywords: ["건축", "콘크리트", "architecture", "gallery"],
      credit: {
        provider: "curated",
        title: "Sunlit Concrete Gallery",
        creator: "Graphstead Original",
        creator_url: null,
        source_url: null,
        license: { name: "Graphstead Original Work", version: null, url: null },
        attribution_text: "Graphstead Original",
      },
    },
    {
      id: "curated-architecture-cedar",
      category: "architecture",
      imageKey: "architecture-japanese-cedar-pavilion",
      title: { ko: "건축 · 일본 삼나무 정자", en: "Japanese Cedar Pavilion" },
      keywords: ["건축", "정자", "architecture", "cedar"],
      credit: {
        provider: "curated",
        title: "Japanese Cedar Pavilion",
        creator: "Graphstead Original",
        creator_url: null,
        source_url: null,
        license: { name: "Graphstead Original Work", version: null, url: null },
        attribution_text: "Graphstead Original",
      },
    },
    {
      id: "curated-minimal-eucalyptus",
      category: "minimal",
      imageKey: "minimal-eucalyptus-wall-shadows",
      title: { ko: "미니멀 · 유칼립투스 벽 그림자", en: "Eucalyptus Wall Shadows" },
      keywords: ["미니멀", "그림자", "minimal", "eucalyptus"],
      credit: {
        provider: "curated",
        title: "Eucalyptus Wall Shadows",
        creator: "Graphstead Original",
        creator_url: null,
        source_url: null,
        license: { name: "Graphstead Original Work", version: null, url: null },
        attribution_text: "Graphstead Original",
      },
    },
    {
      id: "curated-minimal-dunes",
      category: "minimal",
      imageKey: "minimal-ivory-desert-dunes",
      title: { ko: "미니멀 · 아이보리 모래 언덕", en: "Ivory Desert Dunes" },
      keywords: ["미니멀", "모래", "minimal", "dunes"],
      credit: {
        provider: "curated",
        title: "Ivory Desert Dunes",
        creator: "Graphstead Original",
        creator_url: null,
        source_url: null,
        license: { name: "Graphstead Original Work", version: null, url: null },
        attribution_text: "Graphstead Original",
      },
    },
    {
      id: "curated-abstract-waves",
      category: "abstract",
      imageKey: "abstract-pastel-silk-waves",
      title: { ko: "추상 · 파스텔 실크 물결", en: "Pastel Silk Waves" },
      keywords: ["추상", "물결", "abstract", "waves"],
      credit: {
        provider: "curated",
        title: "Pastel Silk Waves",
        creator: "Graphstead Original",
        creator_url: null,
        source_url: null,
        license: { name: "Graphstead Original Work", version: null, url: null },
        attribution_text: "Graphstead Original",
      },
    },
    {
      id: "curated-abstract-glass",
      category: "abstract",
      imageKey: "abstract-frosted-glass-curves",
      title: { ko: "추상 · 프로스티드 유리 곡선", en: "Frosted Glass Curves" },
      keywords: ["추상", "유리", "abstract", "glass"],
      credit: {
        provider: "curated",
        title: "Frosted Glass Curves",
        creator: "Graphstead Original",
        creator_url: null,
        source_url: null,
        license: { name: "Graphstead Original Work", version: null, url: null },
        attribution_text: "Graphstead Original",
      },
    },
    {
      id: "curated-space-nebula",
      category: "space",
      imageKey: "space-indigo-violet-nebula",
      title: { ko: "우주 · 인디고 성운", en: "Indigo Violet Nebula" },
      keywords: ["우주", "성운", "space", "nebula"],
      credit: {
        provider: "curated",
        title: "Indigo Violet Nebula",
        creator: "Graphstead Original",
        creator_url: null,
        source_url: null,
        license: { name: "Graphstead Original Work", version: null, url: null },
        attribution_text: "Graphstead Original",
      },
    },
  ];
  const coverCandidateMap = new Map();
  const coverAssets = new Map();
  const draftSelections = new Map();
  let coverAssetSeq = 0;

  function coverProviders() {
    return [
      { id: "curated", available: true },
      { id: "commons", available: true },
      { id: "pexels", available: false },
      { id: "unsplash", available: false },
    ];
  }
  function coverTargetKey(target) {
    if (!target || typeof target !== "object") return "";
    if (target.kind === "note") return `note:${target.id}`;
    if (target.kind === "item") return `item:${target.collection_id}:${target.id}`;
    if (target.kind === "draft") return `draft:${target.nonce}`;
    return "";
  }
  function coverTargetId(target) {
    if (!target || typeof target !== "object") return "";
    return target.kind === "draft" ? target.nonce : target.id;
  }
  function isCoverHandle(value) {
    return typeof value === "string" && /^cover:[0-9a-f]{32}$/.test(value);
  }
  function assetHex(cover) {
    return isCoverHandle(cover) ? cover.slice("cover:".length) : null;
  }
  function coverMediaPaths(wid, target, hex) {
    const base = `/api/covers/media/${encodeURIComponent(wid)}/${target.kind}/${encodeURIComponent(
      coverTargetId(target),
    )}/${hex}`;
    return { card: `${base}/card`, banner: `${base}/banner` };
  }
  function coverCandidate(base, provider, requestLang) {
    const id = provider === "curated" ? base.id : `${provider}-${base.id}`;
    let credit = clone(base.credit);
    if (provider === "commons") {
      credit = {
        provider: "commons",
        title: base.title.en,
        creator: "Graphstead Original",
        creator_url: "https://commons.wikimedia.org/wiki/User:Graphstead",
        source_url: `https://commons.wikimedia.org/wiki/File:${COVER_IMAGES[base.imageKey]}.jpg`,
        license: {
          name: "CC BY 4.0",
          version: "4.0",
          url: "https://creativecommons.org/licenses/by/4.0/",
        },
        attribution_text: "Graphstead Original · CC BY 4.0",
      };
    }
    const label = base.title[requestLang] || base.title.en;
    const entry = {
      candidate_id: id,
      base,
      credit,
      label,
      category: base.category,
      width: 640,
      height: 360,
      imageKey: base.imageKey,
    };
    coverCandidateMap.set(id, entry);
    return {
      candidate_id: id,
      preview_path: `/api/covers/preview/${encodeURIComponent(id)}`,
      width: 640,
      height: 360,
      label,
      category: base.category,
      credit: clone(credit),
    };
  }
  function currentCoverForTarget(target) {
    if (!target || typeof target !== "object") return "";
    if (target.kind === "note") return notes.get(target.id)?.cover || "";
    if (target.kind === "draft") return draftSelections.get(target.nonce)?.cover || "";
    if (target.kind === "item") {
      const col = collections.get(target.collection_id);
      const item = col?.items.find((row) => row.id === target.id);
      if (!item) return "";
      if (item.note_id) return notes.get(item.note_id)?.cover || "";
      return item.cover || "";
    }
    return "";
  }
  function serveCoverImage(route, imageKey, size) {
    const file = `${imageKey}-${size}.webp`;
    return route.fulfill({
      path: `app/cover_gallery/images/${file}`,
      contentType: "image/webp",
    });
  }

  function addNote(id, title, extra = {}) {
    notes.set(id, {
      id,
      workspace_id: "w",
      title,
      body: extra.body ?? `# ${title}\n\nOriginal note body.`,
      rev: extra.rev ?? 1,
      indexed: 1,
      updated: extra.updated ?? "2026-01-01T00:00:00Z",
      icon: extra.icon ?? "",
      cover: extra.cover ?? "",
      collaborative: Boolean(extra.collaborative),
      restricted: Boolean(extra.restricted),
    });
  }
  addNote("a", "Page a", { body: "# Fixture a\n\nOriginal note body.", rev: 3 });
  addNote("n-linked", "Kickoff page", {
    body: "## Roadmap\n\nLinked page body.",
    rev: 2,
    icon: "i:spark",
    cover: "gradient-ocean",
  });
  if (options.manyNotes) {
    for (let i = 1; i <= 130; i += 1) {
      const id = `cand-${String(i).padStart(3, "0")}`;
      addNote(id, `Candidate ${String(i).padStart(3, "0")}`, { body: `Candidate body ${i}` });
    }
    addNote("cand-001b", "Budget planning", { body: "Budget body" });
  }

  function ensureProp(spec) {
    const existing = globalProps.get(spec.id);
    if (existing) {
      if (
        (existing.type === "select" || existing.type === "multi_select") &&
        existing.type === spec.type &&
        Array.isArray(spec.options)
      ) {
        const seen = new Set((existing.options || []).map((o) => o.value));
        for (const opt of spec.options) {
          if (!seen.has(opt.value)) {
            seen.add(opt.value);
            existing.options.push(clone(opt));
          }
        }
      }
      return;
    }
    const entry = { id: spec.id, name: spec.name, type: spec.type, rev: 1 };
    if (spec.type === "select" || spec.type === "multi_select") {
      entry.options = clone(spec.options || []);
    }
    globalProps.set(spec.id, entry);
  }

  const baseProps = [
    {
      id: "status",
      name: "Status",
      type: "select",
      options: [
        { value: "Todo", color: "gray" },
        { value: "Doing", color: "blue" },
        { value: "Done", color: "green" },
      ],
    },
    { id: "due", name: "Due", type: "date" },
    { id: "points", name: "Points", type: "number" },
    { id: "done", name: "Done", type: "checkbox" },
    {
      id: "tags",
      name: "Tags",
      type: "multi_select",
      options: [
        { value: "RAG", color: "blue" },
        { value: "Wiki", color: "purple" },
      ],
    },
    { id: "link", name: "Link", type: "url" },
    { id: "note", name: "Note", type: "text" },
  ];
  if (options.koProps) {
    const names = {
      status: "상태",
      due: "마감일",
      points: "점수",
      done: "완료",
      tags: "태그",
      link: "링크",
      note: "메모",
    };
    for (const p of baseProps) p.name = names[p.id] || p.name;
  }
  for (const prop of baseProps) ensureProp(prop);

  function makeCollection(spec) {
    return {
      id: spec.id,
      workspace_id: "w",
      name: spec.name,
      icon: spec.icon || "i:table",
      description: spec.description || "",
      properties: clone(spec.properties || []),
      views: clone(spec.views || []),
      default_view_id: spec.default_view_id ?? null,
      fallback_view_kind: spec.fallback_view_kind || "table",
      rev: spec.rev ?? 1,
      content_rev: spec.content_rev ?? 1,
      created: "2026-01-01T00:00:00Z",
      updated: "2026-01-01T00:00:00Z",
      items: [],
    };
  }
  function addItem(col, spec) {
    const index = col.items.length;
    col.items.push({
      id: spec.id,
      title: spec.title,
      icon: spec.icon || "",
      cover: spec.cover || "",
      note_id: spec.note_id ?? null,
      values: clone(spec.values || {}),
      rev: spec.rev ?? 1,
      created: spec.created || `2026-01-01T00:00:${String(index).padStart(2, "0")}Z`,
      updated: spec.updated || "2026-01-01T00:00:00Z",
      restricted: Boolean(spec.restricted),
    });
  }

  if (options.constructorField) {
    ensureProp({ id: "constructor", name: "Constructor", type: "checkbox" });
  }
  const c1Props = baseProps.map((p) => clone(p));
  if (options.constructorField) {
    c1Props.push({ id: "constructor", name: "Constructor", type: "checkbox" });
  }
  const c1 = makeCollection({
    id: "c1",
    name: "Roadmap",
    icon: "i:table",
    description: "Offline fixture roadmap",
    properties: c1Props,
    views: options.c1Views ? clone(options.c1Views) : [],
    default_view_id: options.c1DefaultViewId ?? null,
    fallback_view_kind: "table",
  });
  const c1Items = [
    { id: "r1", title: "Kickoff", icon: "i:spark", note_id: "n-linked" },
    {
      id: "r2",
      title: "Review",
      values: {
        status: "Doing",
        due: "2024-03-05",
        tags: ["Wiki"],
        points: 5,
        done: true,
        note: "Beta",
      },
    },
    { id: "r3", title: "Undated row", values: { note: "Gamma", points: 0, done: false } },
    {
      id: "r4",
      title: "Legacy status row",
      values: { status: "Legacy option", due: "2024-02-29", note: "Delta" },
    },
    {
      id: "r5",
      title: "Leap extra",
      values: { status: "Done", due: "2024-02-29", note: "Epsilon" },
    },
  ];
  for (const spec of c1Items) addItem(c1, spec);
  noteProps.set("n-linked", {
    rev: 0,
    properties: {
      status: "Todo",
      due: "2024-02-29",
      tags: ["RAG"],
      points: 3,
      done: false,
      link: "https://example.invalid/kickoff",
      note: "Alpha",
    },
  });
  collections.set("c1", c1);

  if (options.manyItems !== false) {
    const c2 = makeCollection({
      id: "c2",
      name: "Big table",
      icon: "i:table",
      properties: [
        {
          id: "status",
          name: "Status",
          type: "select",
          options: [
            { value: "Todo", color: "gray" },
            { value: "Done", color: "green" },
          ],
        },
        { id: "note", name: "Note", type: "text" },
      ],
      fallback_view_kind: "table",
    });
    for (let i = 1; i <= 520; i += 1) {
      addItem(c2, {
        id: `b${i}`,
        title: i === 501 ? "Needle row 501" : `Row ${i}`,
        values: {
          status: i % 3 === 0 ? "Done" : "Todo",
          note: i === 501 ? "Search target needle" : `note ${i}`,
        },
      });
    }
    collections.set("c2", c2);
  }
  if (options.manyCollections) {
    for (let i = 1; i <= 105; i += 1) {
      const id = `many${i}`;
      collections.set(
        id,
        makeCollection({
          id,
          name: `Many collection ${String(i).padStart(3, "0")}`,
          properties: [{ id: "note", name: "Note", type: "text" }],
        }),
      );
    }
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

  function readableNote(note) {
    return note && !note.deleted && !note.restricted;
  }

  function derivedViews(col, language) {
    const names = VIEW_NAMES[language] || VIEW_NAMES.en;
    const ids = canonicalProperties(col.properties).map((p) => p.id);
    return ["table", "board", "gallery", "list"].map((kind) => ({
      id: `view-${kind}`,
      name: names[kind],
      kind,
      visible_properties: [...ids],
      widths: {},
      filters: [],
      filter_match: "and",
      sorts: [],
      group_by: null,
      date_property_id: null,
    }));
  }

  function effectiveViews(col, language) {
    if (col.views.length > 0) {
      const stored = clone(col.views);
      const ids = stored.map((v) => v.id);
      let defaultId =
        col.default_view_id && ids.includes(col.default_view_id) ? col.default_view_id : null;
      if (!defaultId) {
        const match = stored.find((v) => v.kind === col.fallback_view_kind);
        defaultId = match ? match.id : ids[0];
      }
      const selected = stored.find((v) => v.id === defaultId);
      return { views: stored, defaultId, defaultKind: selected?.kind || "table" };
    }
    const views = derivedViews(col, language);
    return {
      views,
      defaultId: `view-${col.fallback_view_kind}`,
      defaultKind: col.fallback_view_kind,
    };
  }

  function visibleItems(col) {
    return col.items.filter((item) => !item.note_id || readableNote(notes.get(item.note_id)));
  }

  function formatCollection(col, language = lang) {
    const { views, defaultId, defaultKind } = effectiveViews(col, language);
    const visible = visibleItems(col);
    const documents = visible.filter(
      (item) => item.note_id && readableNote(notes.get(item.note_id)),
    ).length;
    return {
      id: col.id,
      workspace_id: col.workspace_id,
      name: col.name,
      icon: col.icon,
      description: col.description,
      properties: canonicalProperties(col.properties),
      views,
      default_view_id: defaultId,
      default_view_kind: defaultKind,
      rev: col.rev,
      content_rev: col.content_rev,
      created: col.created,
      updated: col.updated,
      item_count: visible.length,
      document_count: documents,
    };
  }

  function effectiveValues(item, col) {
    const props = canonicalProperties(col.properties);
    const out = {};
    if (item.note_id) {
      const entry = noteProps.get(item.note_id);
      const map = entry?.properties ?? {};
      for (const prop of props) {
        if (Object.prototype.hasOwnProperty.call(map, prop.id)) out[prop.id] = clone(map[prop.id]);
      }
      return out;
    }
    for (const prop of props) {
      if (Object.prototype.hasOwnProperty.call(item.values, prop.id))
        out[prop.id] = clone(item.values[prop.id]);
    }
    return out;
  }

  function formatItem(item, col, index) {
    const props = canonicalProperties(col.properties);
    const values = effectiveValues(item, col);
    const visible = visibleItems(col);
    const position = index ?? visible.findIndex((entry) => entry.id === item.id);
    const note = item.note_id ? notes.get(item.note_id) : null;
    const out = {
      id: item.id,
      collection_id: col.id,
      note_id: note && readableNote(note) ? item.note_id : null,
      title: note && readableNote(note) ? note.title : item.title,
      icon: note && readableNote(note) ? note.icon || "" : item.icon || "",
      cover: note && readableNote(note) ? note.cover || "" : item.cover || "",
      values,
      position,
      rev: item.rev,
      created: item.created,
      updated: item.updated,
    };
    if (out.note_id) {
      out.note_rev = note.rev;
      out.properties_rev = noteProps.get(item.note_id)?.rev ?? 0;
    }
    void props;
    return out;
  }

  function validatePropertyList(props) {
    if (!Array.isArray(props) || props.length > 30)
      throw new Error("Properties must be a list of at most 30 fields");
    const ids = new Set();
    return props.map((raw) => {
      if (!raw || typeof raw !== "object") throw new Error("Invalid property schema");
      if (
        typeof raw.id !== "string" ||
        !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(raw.id) ||
        ids.has(raw.id)
      ) {
        throw new Error(`Invalid or duplicate property id: ${raw.id}`);
      }
      ids.add(raw.id);
      const name = String(raw.name || "").trim();
      if (!name || name.length > 60) throw new Error("Property name requires 1–60 characters");
      if (!PROP_TYPES.includes(raw.type)) throw new Error(`Unsupported property type: ${raw.type}`);
      const entry = { id: raw.id, name, type: raw.type };
      if (raw.type === "select" || raw.type === "multi_select") {
        const opts = Array.isArray(raw.options) ? raw.options : [];
        if (opts.length > 40) throw new Error("Select options must be bounded");
        const seen = new Set();
        entry.options = opts.map((o) => {
          if (
            !o ||
            typeof o.value !== "string" ||
            !o.value ||
            o.value !== o.value.trim() ||
            o.value.length > 60 ||
            seen.has(o.value)
          ) {
            throw new Error("Invalid or duplicate select option");
          }
          if (!OPTION_COLORS.includes(o.color)) throw new Error("Invalid option color");
          seen.add(o.value);
          return { value: o.value, color: o.color };
        });
      }
      return entry;
    });
  }

  function validateViews(views, props, language) {
    if (!Array.isArray(views) || views.length > 20)
      throw new Error("Views must be a list of at most 20 views");
    const propIds = new Set(props.map((p) => p.id));
    const ids = new Set();
    const ids0 = derivedViews({ properties: props }, language).map((v) => v.id);
    return views.map((raw) => {
      if (!raw || typeof raw !== "object") throw new Error("Invalid view");
      if (
        typeof raw.id !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(raw.id) ||
        raw.id.startsWith("legacy-") ||
        ids.has(raw.id)
      ) {
        throw new Error("Invalid or duplicate view id");
      }
      ids.add(raw.id);
      if (!["table", "board", "gallery", "list", "calendar"].includes(raw.kind))
        throw new Error("Invalid view kind");
      const name = String(raw.name ?? VIEW_NAMES[language][raw.kind] ?? raw.kind).trim();
      if (!name || name.length > 60) throw new Error("Invalid view name");
      const visible = Array.isArray(raw.visible_properties)
        ? raw.visible_properties.filter((id) => propIds.has(id))
        : [];
      const widths = {};
      for (const [pid, width] of Object.entries(raw.widths || {})) {
        if (!Number.isInteger(width) || width < (pid === "title" ? 180 : 96) || width > 640)
          throw new Error("Invalid width");
        if (pid === "title" || propIds.has(pid)) widths[pid] = width;
      }
      if (raw.kind === "calendar" && !raw.date_property_id)
        throw new Error("Calendar view requires a date property");
      if (raw.date_property_id && !propIds.has(raw.date_property_id))
        throw new Error("Invalid date_property_id");
      if (raw.group_by && !propIds.has(raw.group_by)) throw new Error("Invalid group_by");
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
    void ids0;
  }

  function validateCell(prop, value, existing) {
    if (prop.type === "checkbox") {
      if (typeof value !== "boolean") throw new Error("Checkbox requires a real boolean");
      return value;
    }
    if (prop.type === "number") {
      if (typeof value === "boolean" || typeof value !== "number" || !Number.isFinite(value))
        throw new Error("Number requires a numeric value");
      return value;
    }
    if (prop.type === "multi_select") {
      if (!Array.isArray(value) || value.length > 20) throw new Error("Invalid multi_select value");
      const seen = new Set();
      const opts = new Set((prop.options || []).map((o) => o.value));
      const existingValues = Array.isArray(existing) ? existing : [];
      for (const item of value) {
        if (
          typeof item !== "string" ||
          !item ||
          item !== item.trim() ||
          item.length > 60 ||
          seen.has(item)
        )
          throw new Error("Invalid multi_select item");
        if (opts.size && !opts.has(item) && !existingValues.includes(item))
          throw new Error("Unknown select option");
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
      if (opts.size && !opts.has(value) && existing !== value)
        throw new Error("Unknown select option");
      return value;
    }
    return value;
  }

  function validateCellPatch(col, values, existingValues = {}) {
    if (!values || typeof values !== "object" || Array.isArray(values))
      throw new Error("Item values must be an object");
    const props = canonicalProperties(col.properties);
    const changes = {};
    for (const [key, value] of Object.entries(values)) {
      const prop = props.find((p) => p.id === key);
      if (!prop) throw new Error(`Unknown property id: ${key}`);
      const existing = Object.prototype.hasOwnProperty.call(existingValues, key)
        ? existingValues[key]
        : undefined;
      changes[key] = value === null ? null : validateCell(prop, value, existing);
    }
    return changes;
  }

  function validateTitle(raw, linked, current) {
    if (raw === undefined || raw === null) return current ?? "Untitled";
    if (typeof raw !== "string") throw new Error("Invalid title");
    const title = raw.normalize("NFC").trim();
    if (linked) {
      if (
        !title ||
        [...title].length > 180 ||
        title.startsWith(".") ||
        /[\/\\\0]|\[\[|\]\]/.test(title) ||
        [...title].some((ch) => ch.codePointAt(0) < 32)
      ) {
        const error = new Error("Invalid title");
        error.status = 422;
        throw error;
      }
      return title;
    }
    if (title.length < 1 || title.length > 200)
      throw new Error("Item title requires 1–200 characters");
    return title;
  }

  function summaryBody(col, values) {
    const props = canonicalProperties(col.properties);
    const lines = [];
    for (const prop of props) {
      if (!(prop.id in values)) continue;
      const raw = values[prop.id];
      const rendered = Array.isArray(raw)
        ? raw.join(", ")
        : typeof raw === "boolean"
          ? String(raw)
          : String(raw);
      lines.push(`- **${prop.name}**: ${rendered}`);
    }
    return `## ${col.name}\n${lines.join("\n")}\n\n`;
  }

  function touchLinkedCollections(noteId, excludeCollectionId = null) {
    for (const col of collections.values()) {
      if (col.id === excludeCollectionId) continue;
      if (col.items.some((item) => item.note_id === noteId)) col.content_rev += 1;
    }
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

  function fieldValue(col, item, ref) {
    if (ref.kind === "builtin") {
      if (ref.name === "title") return item.title;
      if (ref.name === "position")
        return visibleItems(col).findIndex((entry) => entry.id === item.id);
      if (ref.name === "created") return item.created.slice(0, 10);
      if (ref.name === "updated") return item.updated.slice(0, 10);
      return undefined;
    }
    return effectiveValues(item, col)[ref.id];
  }
  function fieldType(col, ref) {
    if (ref.kind === "builtin") return ref.name;
    return canonicalProperties(col.properties).find((p) => p.id === ref.id)?.type || "text";
  }
  function clauseMatches(col, item, clause) {
    const value = fieldValue(col, item, clause.field);
    const type = fieldType(col, clause.field);
    const text =
      value === undefined || value === null
        ? ""
        : Array.isArray(value)
          ? value.join(", ")
          : String(value);
    const cmp = () => (type === "number" || type === "position" ? Number(value) : text);
    switch (clause.op) {
      case "is_empty":
        return (
          value === undefined ||
          value === null ||
          value === "" ||
          (Array.isArray(value) && value.length === 0)
        );
      case "is_not_empty":
        return !(
          value === undefined ||
          value === null ||
          value === "" ||
          (Array.isArray(value) && value.length === 0)
        );
      case "contains":
        return text.toLowerCase().includes(String(clause.value).toLowerCase());
      case "equals":
        return typeof value === "boolean"
          ? value === clause.value
          : cmp() ===
              (type === "number" || type === "position"
                ? Number(clause.value)
                : String(clause.value));
      case "not_equals":
        return typeof value === "boolean"
          ? value !== clause.value
          : cmp() !==
              (type === "number" || type === "position"
                ? Number(clause.value)
                : String(clause.value));
      case "gt":
        return (
          cmp() >
          (type === "number" || type === "position" ? Number(clause.value) : String(clause.value))
        );
      case "gte":
        return (
          cmp() >=
          (type === "number" || type === "position" ? Number(clause.value) : String(clause.value))
        );
      case "lt":
        return (
          cmp() <
          (type === "number" || type === "position" ? Number(clause.value) : String(clause.value))
        );
      case "lte":
        return (
          cmp() <=
          (type === "number" || type === "position" ? Number(clause.value) : String(clause.value))
        );
      case "between": {
        const pair = Array.isArray(clause.value) ? clause.value : [clause.value, clause.value];
        const v = cmp();
        const ge = (a) =>
          type === "number" || type === "position" ? v >= Number(a) : v >= String(a);
        const le = (a) =>
          type === "number" || type === "position" ? v <= Number(a) : v <= String(a);
        return ge(pair[0]) && le(pair[1]);
      }
      case "in":
        return Array.isArray(clause.value) && clause.value.includes(String(value));
      case "any":
        return (
          Array.isArray(clause.value) &&
          Array.isArray(value) &&
          clause.value.some((v) => value.includes(v))
        );
      case "all":
        return (
          Array.isArray(clause.value) &&
          Array.isArray(value) &&
          clause.value.every((v) => value.includes(v))
        );
      default:
        return true;
    }
  }

  function groupKeyFor(col, item, groupBy) {
    const prop = canonicalProperties(col.properties).find((p) => p.id === groupBy);
    if (!prop) return null;
    const value = effectiveValues(item, col)[groupBy];
    if (prop.type === "checkbox") return typeof value === "boolean" ? value : null;
    return typeof value === "string" ? value : null;
  }

  function viewFor(col, viewId, language) {
    const { views } = effectiveViews(col, language);
    if (viewId === null || viewId === undefined) return null;
    return views.find((view) => view.id === viewId) || undefined;
  }

  function runQuery(col, body, language) {
    const selected = body.view_id !== undefined ? viewFor(col, body.view_id, language) : null;
    if (selected === undefined) return { error: [400, "Unknown view"] };
    const props = canonicalProperties(col.properties);
    const propMap = new Map(props.map((p) => [p.id, p]));
    const view = selected;
    const kind = view?.kind || col.fallback_view_kind;
    let filtersInput = body.filters;
    if (filtersInput === undefined && view) filtersInput = view.filters;
    const clauses = Array.isArray(filtersInput) ? filtersInput : filtersInput?.clauses || [];
    const match = filtersInput?.match || body.filter_match || view?.filter_match || "and";
    let sorts = body.sorts;
    if (sorts === undefined && view) sorts = view.sorts;
    sorts = Array.isArray(sorts) ? sorts.slice(0, 3) : [];
    let groupBy = body.group_by !== undefined ? body.group_by : (view?.group_by ?? null);
    if (groupBy !== null && groupBy !== undefined) {
      const gp = propMap.get(groupBy);
      if (!gp || !["select", "checkbox"].includes(gp.type))
        return { error: [400, "Grouping requires a select or checkbox field"] };
    }
    const dateProp = body.date_property_id ?? view?.date_property_id ?? null;
    if (
      (body.date_from || body.date_to || body.undated_only) &&
      (!dateProp || propMap.get(dateProp)?.type !== "date")
    ) {
      return { error: [400, "Invalid date_property_id"] };
    }
    if (kind === "calendar" && (!dateProp || propMap.get(dateProp)?.type !== "date")) {
      return { error: [400, "Calendar view requires a date property"] };
    }
    const visible = visibleItems(col);
    let items = visible.slice();
    const q = typeof body.q === "string" ? body.q.trim().toLowerCase() : "";
    if (q) {
      items = items.filter((item) => {
        const parts = [item.note_id ? (notes.get(item.note_id)?.title ?? item.title) : item.title];
        for (const value of Object.values(effectiveValues(item, col))) {
          if (value === undefined || value === null) continue;
          if (Array.isArray(value)) parts.push(...value.map(String));
          else parts.push(String(value));
        }
        return parts.join(" ").toLowerCase().includes(q);
      });
    }
    if (clauses.length > 0) {
      items = items.filter((item) =>
        match === "or"
          ? clauses.some((clause) => clauseMatches(col, item, clause))
          : clauses.every((clause) => clauseMatches(col, item, clause)),
      );
    }
    if (body.undated_only && dateProp) {
      items = items.filter((item) => {
        const val = effectiveValues(item, col)[dateProp];
        return !(typeof val === "string" && /^\d{4}-\d{2}-\d{2}$/.test(val));
      });
    } else if ((body.date_from || body.date_to) && dateProp) {
      items = items.filter((item) => {
        const val = effectiveValues(item, col)[dateProp];
        if (typeof val !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
        if (body.date_from && val < body.date_from) return false;
        if (body.date_to && val > body.date_to) return false;
        return true;
      });
    }
    let group_totals = [];
    if (groupBy) {
      const map = new Map();
      for (const item of items) {
        const key = groupKeyFor(col, item, groupBy);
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
    if (Object.prototype.hasOwnProperty.call(body, "group_key")) {
      if (!groupBy) return { error: [400, "group_key requires group_by"] };
      items = items.filter((item) => groupKeyFor(col, item, groupBy) === body.group_key);
    }
    const matchedCount = items.length;
    items.sort((a, b) => {
      for (const sort of sorts) {
        const va = fieldValue(col, a, sort.field);
        const vb = fieldValue(col, b, sort.field);
        const aNull = va === undefined || va === null;
        const bNull = vb === undefined || vb === null;
        if (aNull && bNull) continue;
        if (aNull) return 1;
        if (bNull) return -1;
        if (va === vb) continue;
        const cmp = va < vb ? -1 : 1;
        return sort.direction === "desc" ? -cmp : cmp;
      }
      const pa = visible.findIndex((entry) => entry.id === a.id);
      const pb = visible.findIndex((entry) => entry.id === b.id);
      return pa - pb || a.id.localeCompare(b.id);
    });
    const page = Number(body.page || 1);
    const limit = Number(body.limit || 50);
    const offset = (page - 1) * limit;
    const pageItems = items.slice(offset, offset + limit);
    const formatted = formatCollection(col, language);
    return {
      json: {
        collection: formatted,
        items: pageItems.map((item) => formatItem(item, col)),
        page,
        page_size: limit,
        item_count: formatted.item_count,
        document_count: formatted.document_count,
        matched_count: matchedCount,
        has_more: offset + pageItems.length < items.length,
        group_totals,
        rev: col.rev,
        content_rev: col.content_rev,
      },
    };
  }

  function checkCollectionTokens(col, body) {
    if ("expected_collection_rev" in body !== "expected_content_rev" in body) {
      return [400, "expected_collection_rev and expected_content_rev are required together"];
    }
    if ("expected_collection_rev" in body) {
      const s = body.expected_collection_rev;
      const b = body.expected_content_rev;
      if (!Number.isInteger(s) || s < 1 || !Number.isInteger(b) || b < 1)
        return [400, "Invalid revision token"];
      if (col.rev !== s) return [409, "collection_changed"];
      if (col.content_rev !== b) return [409, "content_changed"];
    }
    return null;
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
    if (path === "/" || /^\/s\/[^/]+\/?$/.test(path))
      return route.fulfill({ path: "app/static/index.html" });
    if (path.startsWith("/static/")) {
      const rel = path.slice("/static/".length);
      const name = rel.split("/").pop();
      const dist = options.distDir || "frontend/dist";
      const distFile = `${dist}/${name}`;
      const staticFile = `app/static/${rel}`;
      if (existsSync(staticFile)) return route.fulfill({ path: staticFile });
      if (!rel.includes("/") && existsSync(distFile)) return route.fulfill({ path: distFile });
      if (name.endsWith(".css")) {
        return route.fulfill({ status: 200, contentType: "text/css", body: "" });
      }
      return route.fulfill({ status: 404, contentType: "text/plain", body: "Not found" });
    }
    if (path === "/api/workspace/me/navigation") return nav.serve(route);
    if (method === "GET" && path === "/api/covers/gallery") {
      const category = url.searchParams.get("category") || "all";
      const page = Number(url.searchParams.get("page") || 1);
      const requestLang = url.searchParams.get("lang") === "en" ? "en" : "ko";
      const noteId = url.searchParams.get("note_id");
      coverGalleryRequests.push({
        category,
        page,
        lang: requestLang,
        noteId,
      });
      if (noteId && !notes.get(noteId)) return fail(route, 404, "cover_unavailable");
      if (controls.failNextGallery) {
        const failure = controls.failNextGallery;
        controls.failNextGallery = null;
        return fail(route, failure.status, failure.detail);
      }
      const filtered = coverCatalog.filter(
        (entry) => category === "all" || entry.category === category,
      );
      const pageSize = 12;
      const start = (page - 1) * pageSize;
      const pageItems = filtered.slice(start, start + pageSize);
      return route.fulfill({
        json: {
          providers: coverProviders(),
          categories: [...COVER_CATEGORIES],
          items: pageItems.map((entry) => coverCandidate(entry, "curated", requestLang)),
          has_more: start + pageItems.length < filtered.length,
        },
      });
    }
    if (method === "POST" && path === "/api/covers/search") {
      coverSearchRequests.push(clone(body));
      if (controls.failNextCoverSearch) {
        const failure = controls.failNextCoverSearch;
        controls.failNextCoverSearch = null;
        return fail(route, failure.status, failure.detail);
      }
      const targetKey = coverTargetKey(body.target);
      if (!targetKey) return fail(route, 400, "cover_invalid");
      const provider = ["curated", "commons", "pexels", "unsplash"].includes(body.provider)
        ? body.provider
        : "";
      if (!provider) return fail(route, 400, "cover_invalid");
      if (provider !== "curated") {
        const avail = coverProviders().find((entry) => entry.id === provider);
        if (!avail?.available) return fail(route, 503, "cover_provider_unavailable");
        return route.fulfill({
          json: {
            providers: coverProviders(),
            categories: [...COVER_CATEGORIES],
            items: [],
            has_more: false,
          },
        });
      }
      const requestLang = body.lang === "en" ? "en" : "ko";
      const q = String(body.q || "").trim().toLowerCase();
      const category = body.category || "all";
      const filtered = coverCatalog.filter((entry) => {
        if (category !== "all" && entry.category !== category) return false;
        if (!q) return true;
        const haystack = [
          entry.title.ko,
          entry.title.en,
          entry.credit.title,
          entry.credit.creator,
          ...entry.keywords,
        ]
          .join(" ")
          .toLowerCase();
        return haystack.includes(q);
      });
      return route.fulfill({
        json: {
          providers: coverProviders(),
          categories: [...COVER_CATEGORIES],
          items: filtered.map((entry) => coverCandidate(entry, "curated", requestLang)),
          has_more: false,
        },
      });
    }
    if (method === "GET" && /^\/api\/covers\/preview\/[^/]+$/.test(path)) {
      const candidateId = decodeURIComponent(path.split("/").at(-1));
      const candidate = coverCandidateMap.get(candidateId);
      if (!candidate) return fail(route, 404, "cover_unavailable");
      return serveCoverImage(route, candidate.imageKey, "card");
    }
    if (method === "POST" && path === "/api/covers/select") {
      coverSelectRequests.push(clone(body));
      if (role === "viewer") return fail(route, 403, "cover_forbidden");
      if (controls.failNextCoverSelect) {
        const failure = controls.failNextCoverSelect;
        controls.failNextCoverSelect = null;
        return fail(route, failure.status, failure.detail);
      }
      const candidate = coverCandidateMap.get(body.candidate_id);
      if (!candidate) return fail(route, 404, "cover_unavailable");
      const targetKey = coverTargetKey(body.target);
      if (!targetKey || typeof body.request_id !== "string" || !body.request_id)
        return fail(route, 400, "cover_invalid");
      coverAssetSeq += 1;
      const hex = coverAssetSeq.toString(16).padStart(32, "0");
      const cover = `cover:${hex}`;
      const asset = {
        hex,
        cover,
        credit: clone(candidate.credit),
        width: candidate.width,
        height: candidate.height,
        imageKey: candidate.imageKey,
        targetKey,
        target: clone(body.target),
      };
      coverAssets.set(cover, asset);
      if (body.target.kind === "draft") {
        draftSelections.set(body.target.nonce, asset);
      }
      return route.fulfill({
        json: {
          cover,
          credit: clone(asset.credit),
          width: asset.width,
          height: asset.height,
        },
      });
    }
    if (method === "POST" && path === "/api/covers/resolve") {
      coverResolveRequests.push(clone(body));
      if (!Array.isArray(body.entries) || body.entries.length > 50)
        return fail(route, 400, "cover_invalid");
      const resolved = [];
      for (const entry of body.entries) {
        if (!entry || !isCoverHandle(entry.cover)) continue;
        if (currentCoverForTarget(entry.target) !== entry.cover) continue;
        const asset = coverAssets.get(entry.cover);
        if (!asset) continue;
        const hex = assetHex(entry.cover);
        if (!hex) continue;
        resolved.push({
          target: clone(entry.target),
          cover: entry.cover,
          credit: clone(asset.credit),
          width: asset.width,
          height: asset.height,
          media: coverMediaPaths("w", entry.target, hex),
        });
      }
      return route.fulfill({ json: { entries: resolved } });
    }
    if (method === "GET" && path.startsWith("/api/covers/media/")) {
      const parts = path.split("/");
      // /api/covers/media/{wid}/{kind}/{targetId}/{hex}/{size}
      if (parts.length !== 9) return fail(route, 404, "cover_unavailable");
      const [, , , , wid, kind, targetId, hex, size] = parts;
      if (controls.failNextCoverMedia) {
        controls.failNextCoverMedia = false;
        return fail(route, 404, "cover_unavailable");
      }
      if (!["note", "item", "draft"].includes(kind) || !["card", "banner"].includes(size))
        return fail(route, 404, "cover_unavailable");
      const cover = `cover:${hex}`;
      const target =
        kind === "note"
          ? { kind, id: decodeURIComponent(targetId) }
          : kind === "item"
            ? { kind, collection_id: "c1", id: decodeURIComponent(targetId) }
            : { kind, nonce: decodeURIComponent(targetId) };
      if (kind === "item") {
        const itemCollection = [...collections.values()].find((col) =>
          col.items.some((row) => row.id === decodeURIComponent(targetId)),
        );
        if (itemCollection) target.collection_id = itemCollection.id;
      }
      if (wid !== "w" || currentCoverForTarget(target) !== cover) {
        return fail(route, 404, "cover_unavailable");
      }
      const asset = coverAssets.get(cover);
      if (!asset) return fail(route, 404, "cover_unavailable");
      return serveCoverImage(route, asset.imageKey, size === "banner" ? "banner" : "card");
    }
    if (method === "PUT" && /^\/api\/notes\/[^/]+\/meta$/.test(path)) {
      const noteId = decodeURIComponent(path.split("/")[3]);
      const note = notes.get(noteId);
      if (!note || note.restricted) return fail(route, 404, "Note not found");
      if (role === "viewer") return fail(route, 403, "Forbidden");
      noteMetaWrites.push({ id: noteId, body: clone(body) });
      if (Object.keys(body || {}).some((key) => !["icon", "cover", "expected_cover", "draft_nonce"].includes(key)))
        return fail(route, 400, "Invalid cover");
      if ("expected_cover" in body && body.expected_cover !== (note.cover || ""))
        return fail(route, 409, "cover_changed");
      if (body.icon !== undefined) note.icon = String(body.icon);
      if (body.cover !== undefined) {
        const next = String(body.cover);
        if (next && !isCoverHandle(next)) {
          const knownPreset = [
            "gradient-slate",
            "gradient-dawn",
            "gradient-ocean",
            "gradient-forest",
            "gradient-lavender",
            "gradient-mist",
            "gradient-aurora",
            "solid-sand",
            "solid-blue",
            "solid-moss",
            "solid-plum",
          ].includes(next);
          if (!knownPreset) return fail(route, 400, "cover_invalid");
        }
        if (isCoverHandle(next)) {
          const asset = coverAssets.get(next);
          if (!asset) return fail(route, 404, "cover_unavailable");
          if (body.draft_nonce && (note.cover || "") !== "")
            return fail(route, 409, "cover_changed");
          if (asset.targetKey.startsWith("draft:")) {
            if (!body.draft_nonce || draftSelections.get(body.draft_nonce)?.cover !== next)
              return fail(route, 404, "cover_unavailable");
          } else if (asset.targetKey !== `note:${noteId}`) {
            return fail(route, 404, "cover_unavailable");
          }
        }
        note.cover = next;
      }
      return route.fulfill({
        json: { id: noteId, icon: note.icon || "", cover: note.cover || "" },
      });
    }
    if (method === "GET" && /^\/api\/public\/share\/[^/]+$/.test(path)) {
      const token = decodeURIComponent(path.split("/").at(-1));
      const noteId = url.searchParams.get("note") || "a";
      const note = notes.get(noteId) || notes.get("a");
      const asset = note && isCoverHandle(note.cover) ? coverAssets.get(note.cover) : null;
      return route.fulfill({
        json: {
          kind: "public_read",
          scope_type: "note",
          workspace_name: "Alpha",
          note: {
            id: note?.id || "a",
            title: note?.title || "Public page",
            icon: note?.icon || "",
            cover: note?.cover || "",
            cover_credit: asset
              ? {
                  credit: clone(asset.credit),
                  width: asset.width,
                  height: asset.height,
                }
              : null,
            rev: note?.rev || 1,
            updated: note?.updated || "2026-01-01T00:00:00Z",
            html: "<p>Public body.</p>",
          },
        },
      });
    }
    if (
      method === "GET" &&
      /^\/api\/public\/share\/[^/]+\/notes\/[^/]+\/cover\/[0-9a-f]{32}$/.test(path)
    ) {
      publicCoverRequests.push(path);
      const token = decodeURIComponent(path.split("/")[4]);
      const noteId = decodeURIComponent(path.split("/")[6]);
      const hex = path.split("/").at(-1);
      const note = notes.get(noteId) || notes.get("a");
      const cover = `cover:${hex}`;
      if (note && note.cover === cover && coverAssets.has(cover)) {
        const asset = coverAssets.get(cover);
        return serveCoverImage(route, asset.imageKey, "banner");
      }
      return fail(route, 404, "cover_unavailable");
    }
    if (path.startsWith("/api/agent/sessions")) return route.fulfill({ json: [] });
    if (path === "/api/preview-blocks") return route.fulfill({ json: { html: ["<p>Body</p>"] } });
    if (method === "GET" && path === "/api/settings/awareness") {
      return route.fulfill({
        json: { opt_out: false, deployment_enabled: false, scope: "editors_only" },
      });
    }
    if (method === "GET" && path === "/api/settings/voice") {
      if (role !== "owner") return fail(route, 403, "forbidden");
      return route.fulfill({
        json: {
          enabled: false,
          base_url: "",
          model: "",
          language: "auto",
          api_key_present: false,
          api_key_version: null,
          api_key_readable: false,
          needs_rotation: false,
        },
      });
    }
    if (method === "GET" && path === "/api/settings/meetings") {
      if (role !== "owner") return fail(route, 403, "forbidden");
      return route.fulfill({
        json: {
          enabled: false,
          provider: "deepgram_nova3_ko",
          language: "ko",
          config_version: 1,
          api_key_present: false,
          api_key_version: null,
          api_key_readable: false,
          needs_rotation: false,
        },
      });
    }
    const fixtureTranscribe = path.match(/^\/api\/notes\/([^/]+)\/transcribe$/);
    if (method === "GET" && fixtureTranscribe) {
      return route.fulfill({
        json: { enabled: false, ready: false, config_version: null },
      });
    }
    const fixtureMeetingPreflight = path.match(/^\/api\/notes\/([^/]+)\/meetings\/preflight$/);
    if (method === "GET" && fixtureMeetingPreflight) {
      return route.fulfill({
        json: {
          enabled: false,
          ready: false,
          config_version: 1,
          provider: "deepgram_nova3_ko",
          language: "ko",
          recipient: "api.deepgram.com",
          supports_diarization: true,
          diarization_default: true,
          formats: ["mp4", "ogg", "wav", "webm"],
          max_duration_ms: 120 * 60 * 1000,
          max_bytes: 40 * 1024 * 1024,
          max_part_bytes: 1024 * 1024,
          max_parts: 8192,
          limits: {
            max_bytes: 40 * 1024 * 1024,
            max_duration_ms: 120 * 60 * 1000,
            part_max_bytes: 1024 * 1024,
            max_parts: 8192,
          },
          retention: "delete_on_commit",
          audio_expiry_hours: 24,
          draft_expiry_days: 7,
          consent_version: 1,
          note_id: decodeURIComponent(fixtureMeetingPreflight[1]),
        },
      });
    }
    if (method === "GET" && path === "/api/session") {
      return route.fulfill({
        json: {
          csrf: "fixture",
          workspace_id: "w",
          role,
          user: { id: "u", display_name: "User", is_admin: false },
        },
      });
    }
    if (method === "GET" && path === "/api/workspaces")
      return route.fulfill({ json: [{ id: "w", role, name: "Alpha" }] });
    if (method === "GET" && path === "/api/shared-notes") return route.fulfill({ json: [] });
    if (method === "GET" && path === "/api/plugins/installed") return route.fulfill({ json: [] });
    if (method === "GET" && path === "/api/status")
      return route.fulfill({
        json: {
          jobs: [],
          indexed: notes.size,
          total: notes.size,
          embedding: "fixture",
          revision: "r1",
        },
      });
    if (method === "GET" && path === "/api/organization/settings")
      return route.fulfill({ json: { enabled: false, rev: 1 } });
    if (method === "GET" && path === "/api/setup/status")
      return route.fulfill({ json: { enabled: false } });
    if (method === "GET" && path === "/api/agent/settings")
      return route.fulfill({
        json: {
          enabled: false,
          provider_id: null,
          config_id: null,
          base_url: "",
          model: "",
          reasoning_effort: null,
          has_api_key: false,
          providers: [],
        },
      });
    if (method === "GET" && path === "/api/agent/models")
      return route.fulfill({ json: { config_id: null, groups: [] } });
    if (method === "GET" && path === "/api/agent/desktop-status")
      return route.fulfill({ json: { running: true, connected: false, pending: false } });
    if (path === "/api/notes" && method === "GET")
      return route.fulfill({ json: [...notes.values()].map(summaryNote) });
    if (path === "/api/notes" && method === "POST") {
      const id = `note-${linkCounter.n++}`;
      const note = {
        id,
        workspace_id: "w",
        title: body.title || "Untitled",
        body: body.body || "",
        rev: 1,
        indexed: 0,
        updated: new Date().toISOString(),
        icon: "",
        cover: "",
        collaborative: false,
      };
      notes.set(id, note);
      return route.fulfill({ json: note });
    }
    if (path === "/api/graph") return route.fulfill({ json: { nodes: [], edges: [] } });
    if (path.startsWith("/api/backlinks/")) return route.fulfill({ json: [] });
    if (path === "/api/jev/settings") {
      return route.fulfill({ json: { enabled: false, rev: 1, configured: false, sources: [] } });
    }
    if (/^\/api\/notes\/[^/]+\/(shares|share-links)$/.test(path) && method === "GET") {
      return route.fulfill({ json: [] });
    }
    if (path === "/api/workspace/share-links" && method === "GET")
      return route.fulfill({ json: [] });

    const noteMatch =
      /^\/api\/notes\/([^/]+)(?:\/(annotations|permissions|versions|properties))?$/.exec(path);
    if (noteMatch) {
      const noteId = decodeURIComponent(noteMatch[1]);
      const sub = noteMatch[2];
      const note = notes.get(noteId);
      if (sub === "properties") {
        if (!note || note.restricted) return fail(route, 404, "Note not found");
        if (method === "GET") {
          const entry = noteProps.get(noteId);
          const memberships = [];
          for (const col of collections.values()) {
            const item = visibleItems(col).find((row) => row.note_id === noteId);
            if (!item) continue;
            memberships.push({
              id: col.id,
              name: col.name,
              icon: col.icon,
              collection_rev: col.rev,
              content_rev: col.content_rev,
              item_id: item.id,
              item_rev: item.rev,
              properties: canonicalProperties(col.properties),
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
              collections: memberships,
            },
          });
        }
        if (method === "PUT") {
          if (role === "viewer") return fail(route, 403, "Forbidden");
          notePropertyWrites.push({ noteId, body });
          if (controls.failNextNotePropsPut) {
            const failure = controls.failNextNotePropsPut;
            controls.failNextNotePropsPut = null;
            return fail(route, failure.status, failure.detail);
          }
          if (!body || typeof body !== "object" || Array.isArray(body))
            return fail(route, 400, "Invalid note properties payload");
          if (Object.keys(body).some((k) => k !== "properties" && k !== "expected_rev"))
            return fail(route, 400, "Invalid note properties payload");
          if (
            !body.properties ||
            typeof body.properties !== "object" ||
            Array.isArray(body.properties)
          )
            return fail(route, 400, "properties must be an object");
          if (
            !Number.isInteger(body.expected_rev) ||
            typeof body.expected_rev === "boolean" ||
            body.expected_rev < 0
          )
            return fail(route, 400, "Invalid expected_rev");
          const current = noteProps.get(noteId) || { rev: 0, properties: {} };
          if (current.rev !== body.expected_rev) return fail(route, 409, "properties_changed");
          const nextMap = clone(current.properties);
          let changed = false;
          for (const [key, raw] of Object.entries(body.properties)) {
            const def = globalProps.get(key);
            if (!def) return fail(route, 400, "Unknown property id");
            if (raw === null || raw === undefined) {
              if (Object.prototype.hasOwnProperty.call(nextMap, key)) {
                delete nextMap[key];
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
            if (JSON.stringify(nextMap[key]) !== JSON.stringify(value)) {
              nextMap[key] = value;
              changed = true;
            }
          }
          const nextRev = changed ? current.rev + 1 : current.rev;
          noteProps.set(noteId, { rev: nextRev, properties: nextMap });
          if (changed) {
            for (const col of collections.values()) {
              if (col.items.some((row) => row.note_id === noteId)) col.content_rev += 1;
            }
          }
          return route.fulfill({
            json: { note_id: noteId, properties_rev: nextRev, properties: clone(nextMap), changed },
          });
        }
        return fail(route, 405, "Method not allowed");
      }
      if (sub === "annotations") {
        return route.fulfill({
          json: {
            manual: { tags: [], categories: [], related: [], suppressions: {}, rev: 1 },
            related: [],
            derived: null,
          },
        });
      }
      if (sub === "permissions") {
        return route.fulfill({
          json: {
            id: noteId,
            read: true,
            write: role !== "viewer",
            admin: role === "owner",
            restricted: false,
            parent_id: null,
            grants: [],
          },
        });
      }
      if (sub === "versions")
        return route.fulfill({
          json: {
            id: noteId,
            current_rev: note?.rev || 1,
            items: [],
            next_before_rev: null,
            collaborative: false,
          },
        });
      if (!note || note.restricted) return fail(route, 404, "Note not found");
      if (method === "GET") return route.fulfill({ json: note });
      if (method === "PUT") {
        noteWrites.push({ id: noteId, body });
        if (role === "viewer") return fail(route, 403, "Forbidden");
        if (body.title !== undefined) note.title = body.title;
        if (body.body !== undefined) note.body = body.body;
        note.rev += 1;
        return route.fulfill({ json: note });
      }
      if (method === "DELETE") return route.fulfill({ json: { ok: true } });
    }

    if (path === "/api/properties" && method === "GET") {
      return route.fulfill({
        json: [...globalProps.values()].map(clone).sort((a, b) => a.name.localeCompare(b.name)),
      });
    }
    if (path === "/api/properties" && method === "POST") {
      propertyWrites.push({ method, path, body });
      if (role === "viewer") return fail(route, 403, "Forbidden");
      if (Object.keys(body || {}).some((k) => !["id", "name", "type", "options"].includes(k)))
        return fail(route, 400, "Invalid property payload");
      let validated;
      try {
        validated = validatePropertyList([body])[0];
      } catch (error) {
        if (/40/.test(error.message)) return fail(route, 409, "option_limit_exceeded");
        return fail(route, 400, error.message);
      }
      if (globalProps.has(validated.id)) return fail(route, 409, "property_id_in_use");
      const entry = { ...validated, rev: 1 };
      if (entry.type !== "select" && entry.type !== "multi_select") delete entry.options;
      globalProps.set(entry.id, entry);
      return route.fulfill({ json: clone(entry) });
    }
    const propMatch = /^\/api\/properties\/([^/]+)$/.exec(path);
    if (propMatch && method === "PUT") {
      propertyWrites.push({ method, path, body });
      if (role === "viewer") return fail(route, 403, "Forbidden");
      const propId = decodeURIComponent(propMatch[1]);
      if (Object.keys(body || {}).some((k) => !["name", "options", "expected_rev"].includes(k)))
        return fail(route, 400, "Invalid property update payload");
      if (
        !Number.isInteger(body.expected_rev) ||
        typeof body.expected_rev === "boolean" ||
        body.expected_rev < 1
      )
        return fail(route, 400, "Invalid expected_rev");
      const current = globalProps.get(propId);
      if (!current) return fail(route, 404, "Property not found");
      if (current.rev !== body.expected_rev) return fail(route, 409, "definition_changed");
      if (
        current.type !== "select" &&
        current.type !== "multi_select" &&
        body.options !== undefined &&
        body.options !== null
      )
        return fail(route, 400, "Options are only supported for select fields");
      const candidate = { id: propId, name: body.name ?? current.name, type: current.type };
      if (current.type === "select" || current.type === "multi_select")
        candidate.options = body.options ?? current.options ?? [];
      let validated;
      try {
        validated = validatePropertyList([candidate])[0];
      } catch (error) {
        return fail(route, 400, error.message);
      }
      const oldOptions = current.options || [];
      const newOptions = validated.options || [];
      const removed = oldOptions
        .map((o) => o.value)
        .filter((v) => !newOptions.some((o) => o.value === v));
      if (removed.length > 0) {
        if (role !== "owner") return fail(route, 403, "Forbidden");
        const usedInNotes = [...noteProps.values()].some((entry) =>
          Object.entries(entry.properties || {}).some(
            ([key, val]) =>
              key === propId &&
              ((typeof val === "string" && removed.includes(val)) ||
                (Array.isArray(val) && val.some((item) => removed.includes(item)))),
          ),
        );
        const usedInItems = [...collections.values()].some((col) =>
          col.items.some(
            (row) =>
              !row.note_id &&
              ((typeof row.values?.[propId] === "string" && removed.includes(row.values[propId])) ||
                (Array.isArray(row.values?.[propId]) &&
                  row.values[propId].some((item) => removed.includes(item)))),
          ),
        );
        if (usedInNotes || usedInItems) return fail(route, 409, "option_remap_required");
      }
      const optionsChanged = JSON.stringify(newOptions) !== JSON.stringify(oldOptions);
      if (validated.name === current.name && !optionsChanged)
        return route.fulfill({ json: clone(current) });
      const updated = {
        ...current,
        name: validated.name,
        options: newOptions,
        rev: (current.rev || 1) + 1,
      };
      if (updated.type !== "select" && updated.type !== "multi_select") delete updated.options;
      globalProps.set(propId, updated);
      if (optionsChanged) {
        for (const col of collections.values()) {
          if (col.properties.some((p) => p.id === propId)) col.rev += 1;
        }
      }
      return route.fulfill({ json: clone(updated) });
    }

    // Collections
    if (path === "/api/collections" && method === "GET") {
      const language = url.searchParams.get("lang") === "en" ? "en" : "ko";
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") || 100)));
      const offset = Math.max(0, Number(url.searchParams.get("offset") || 0));
      const all = [...collections.values()].map((col) => formatCollection(col, language));
      const page = all.slice(offset, offset + limit);
      const hasMore = offset + page.length < all.length;
      return route.fulfill({
        json: {
          collections: page,
          has_more: hasMore,
          next_offset: hasMore ? offset + limit : null,
        },
      });
    }
    if (path === "/api/collections" && method === "POST") {
      if (role === "viewer") return fail(route, 403, "Forbidden");
      if (controls.failNextCreate) {
        const failure = controls.failNextCreate;
        controls.failNextCreate = null;
        return fail(route, failure.status, failure.detail);
      }
      mutations.push({ method, path, body });
      const allowed = new Set([
        "name",
        "icon",
        "description",
        "template",
        "properties",
        "views",
        "default_view_id",
        "seed_samples",
        "create_documents",
        "lang",
      ]);
      if (Object.keys(body || {}).some((k) => !allowed.has(k)))
        return fail(route, 400, "Unknown collection field");
      const language = body.lang === "en" ? "en" : "ko";
      const template = body.template || "blank";
      if (!["blank", "tasks", "wiki_hub"].includes(template))
        return fail(route, 400, "Unknown template");
      let properties;
      if (body.properties) {
        try {
          properties = validatePropertyList(body.properties);
        } catch (error) {
          return fail(route, 400, error.message);
        }
      } else if (template === "tasks") {
        properties = [
          {
            id: "status",
            name: "Status",
            type: "select",
            options: [
              { value: "Todo", color: "gray" },
              { value: "Doing", color: "blue" },
              { value: "Done", color: "green" },
            ],
          },
          { id: "due", name: "Due", type: "date" },
        ];
      } else if (template === "wiki_hub") {
        properties = [
          {
            id: "category",
            name: "Category",
            type: "select",
            options: [
              { value: "Concept", color: "purple" },
              { value: "Guide", color: "blue" },
            ],
          },
        ];
      } else {
        properties = [];
      }
      for (const prop of properties) ensureProp(prop);
      const id = `col-${collections.size + 1}`;
      const col = makeCollection({
        id,
        name: String(body.name || "").trim() || "Untitled",
        icon: body.icon || "i:table",
        description: body.description || "",
        properties,
        fallback_view_kind: template === "tasks" ? "board" : "table",
      });
      let storedViews = [];
      let defaultViewId = null;
      if (body.views !== undefined) {
        try {
          storedViews = validateViews(body.views, properties, language);
        } catch (error) {
          return fail(route, 400, error.message);
        }
        if (
          storedViews.length > 0 &&
          body.default_view_id !== undefined &&
          body.default_view_id !== null
        ) {
          if (!storedViews.some((v) => v.id === body.default_view_id))
            return fail(route, 400, "Invalid default_view_id");
          defaultViewId = body.default_view_id;
        }
      } else if (body.default_view_id !== undefined && body.default_view_id !== null) {
        return fail(route, 400, "Invalid default_view_id");
      }
      col.views = storedViews;
      col.default_view_id = defaultViewId;
      collections.set(id, col);
      if (body.seed_samples) {
        const samples =
          template === "tasks"
            ? [
                { title: "Sample task", values: { status: "Todo" } },
                { title: "Second sample", values: { status: "Done" } },
              ]
            : template === "wiki_hub"
              ? [{ title: "Sample hub", values: { category: "Guide" } }]
              : [];
        const createDocuments = body.create_documents !== false;
        for (const sample of samples) {
          const itemId = `r-${linkCounter.n++}`;
          if (createDocuments) {
            const noteId = `n-${linkCounter.n++}`;
            addNote(noteId, sample.title, { body: summaryBody(col, sample.values) });
            noteProps.set(noteId, { rev: 1, properties: clone(sample.values) });
            addItem(col, { id: itemId, title: sample.title, note_id: noteId });
          } else {
            addItem(col, { id: itemId, title: sample.title, values: sample.values });
          }
        }
      }
      return route.fulfill({ json: formatCollection(col, language) });
    }

    const colMatch = /^\/api\/collections\/([^/]+)(?:\/(.*))?$/.exec(path);
    if (colMatch) {
      const colId = decodeURIComponent(colMatch[1]);
      const rest = colMatch[2] || "";
      let language =
        url.searchParams.get("lang") === "en"
          ? "en"
          : url.searchParams.get("lang") === "ko"
            ? "ko"
            : body.lang === "en"
              ? "en"
              : body.lang === "ko"
                ? "ko"
                : lang;
      const col = collections.get(colId);
      if (!col)
        return fail(
          route,
          404,
          rest.startsWith("items/") ? "Item not found" : "Collection not found",
        );

      if (rest === "" && method === "GET") {
        collectionGets += 1;
        return route.fulfill({ json: { collection: formatCollection(col, language) } });
      }
      if (rest === "" && method === "PUT") {
        mutations.push({ method, path, body });
        if (controls.failNextCollectionPut) {
          const failure = controls.failNextCollectionPut;
          controls.failNextCollectionPut = null;
          return fail(route, failure.status, failure.detail);
        }
        if (role === "viewer") return fail(route, 403, "Forbidden");
        const allowed = new Set([
          "name",
          "icon",
          "description",
          "properties",
          "expected_properties",
          "expected_collection_rev",
          "expected_content_rev",
          "views",
          "default_view_id",
          "option_remaps",
          "lang",
        ]);
        if (Object.keys(body || {}).some((k) => !allowed.has(k)))
          return fail(route, 400, "Unknown collection field");
        if (!Number.isInteger(body.expected_collection_rev) || body.expected_collection_rev < 1)
          return fail(route, 400, "Invalid expected_collection_rev");
        if (
          "expected_content_rev" in body &&
          (!Number.isInteger(body.expected_content_rev) || body.expected_content_rev < 1)
        )
          return fail(route, 400, "Invalid expected_content_rev");
        if ("properties" in body) {
          if (!("expected_content_rev" in body))
            return fail(route, 400, "expected_content_rev is required for schema edits");
          if (!("expected_properties" in body))
            return fail(route, 400, "expected_properties is required for schema edits");
        }
        const canonicalCurrent = canonicalProperties(col.properties);
        if (
          "expected_properties" in body &&
          JSON.stringify(canonicalCurrent) !== JSON.stringify(body.expected_properties)
        ) {
          return fail(route, 409, "properties_changed");
        }
        if (col.rev !== body.expected_collection_rev) return fail(route, 409, "collection_changed");
        if ("expected_content_rev" in body && col.content_rev !== body.expected_content_rev)
          return fail(route, 409, "content_changed");
        let nextProps = canonicalCurrent;
        let rewrote = false;
        if ("properties" in body) {
          try {
            nextProps = validatePropertyList(body.properties);
          } catch (error) {
            return fail(route, 400, error.message);
          }
          const oldMap = new Map(canonicalCurrent.map((p) => [p.id, p]));
          const newMap = new Map(nextProps.map((p) => [p.id, p]));
          for (const [id, oldProp] of oldMap) {
            const nextProp = newMap.get(id);
            if (nextProp && nextProp.type !== oldProp.type)
              return fail(route, 409, "property_id_in_use");
          }
          for (const prop of nextProps) {
            if (prop.type !== "select" && prop.type !== "multi_select") continue;
            const def = globalProps.get(prop.id);
            if (!def) continue;
            const globalOptions = def.options || [];
            let lastIndex = -1;
            for (const opt of prop.options || []) {
              const idx = globalOptions.findIndex((o) => o.value === opt.value);
              if (idx < 0) continue;
              if (globalOptions[idx].color !== opt.color)
                return fail(route, 409, "option_catalog_mismatch");
              if (idx < lastIndex) return fail(route, 409, "option_catalog_mismatch");
              lastIndex = idx;
            }
          }
          const remaps =
            body.option_remaps && typeof body.option_remaps === "object" ? body.option_remaps : {};
          for (const [id, oldProp] of oldMap) {
            const nextProp = newMap.get(id);
            const isSelect = oldProp.type === "select" || oldProp.type === "multi_select";
            if (!isSelect) continue;
            const oldValues = (oldProp.options || []).map((o) => o.value);
            const newValues = new Set((nextProp?.options || []).map((o) => o.value));
            const removed = oldValues.filter((v) => !newValues.has(v));
            if (removed.length === 0) continue;
            const mapping = remaps[id] && typeof remaps[id] === "object" ? remaps[id] : {};
            const using = [];
            for (const row of visibleItems(col)) {
              const val = effectiveValues(row, col)[id];
              if (
                removed.includes(val) ||
                (Array.isArray(val) && val.some((v) => removed.includes(v)))
              )
                using.push(row);
            }
            if (using.length > 0 && removed.some((v) => !(v in mapping))) {
              return fail(route, 409, "option_remap_required");
            }
            const rewriteValue = (raw) => {
              const single = (item) => {
                if (typeof item !== "string") return item;
                if (item in mapping) return mapping[item];
                if (newValues.size > 0 && !newValues.has(item)) return item;
                return item;
              };
              if (Array.isArray(raw)) {
                const mapped = raw.map(single).filter((v) => v !== null && v !== undefined);
                return [...new Set(mapped)];
              }
              const mapped = single(raw);
              return mapped === undefined ? raw : mapped;
            };
            for (const row of using) {
              if (row.note_id) {
                const entry = noteProps.get(row.note_id);
                if (entry && id in entry.properties) {
                  const nextVal = rewriteValue(entry.properties[id]);
                  if (nextVal === null) delete entry.properties[id];
                  else entry.properties[id] = nextVal;
                  entry.rev += 1;
                  rewrote = true;
                }
              } else if (id in row.values) {
                const nextVal = rewriteValue(row.values[id]);
                if (nextVal === null) delete row.values[id];
                else row.values[id] = nextVal;
                row.rev += 1;
                rewrote = true;
              }
            }
            for (const [pid, mappingEntry] of Object.entries(remaps)) {
              if (!(id in oldMap)) continue;
              void mappingEntry;
              void pid;
            }
          }
          for (const pid of Object.keys(remaps)) {
            if (!newMap.has(pid) || !oldMap.has(pid))
              return fail(route, 400, "Unknown option remap property");
          }
          // Drop removed fields from standalone items in this collection only.
          const removedFields = [...oldMap.keys()].filter((id) => !newMap.has(id));
          if (removedFields.length > 0) {
            for (const row of col.items) {
              if (row.note_id) continue;
              for (const fieldId of removedFields) {
                if (fieldId in row.values) {
                  delete row.values[fieldId];
                  row.rev += 1;
                  rewrote = true;
                }
              }
            }
          }
          void rewrote;
        }
        let nextViews = col.views;
        if ("views" in body) {
          try {
            nextViews = validateViews(body.views, nextProps, language);
          } catch (error) {
            return fail(route, 400, error.message);
          }
        } else if ("properties" in body && col.views.length > 0) {
          const ids = new Set(nextProps.map((p) => p.id));
          for (const view of col.views) {
            if (
              view.kind === "calendar" &&
              view.date_property_id &&
              !ids.has(view.date_property_id)
            ) {
              return fail(route, 409, "view_dependency");
            }
          }
          const passIds = derivedViews({ properties: nextProps }, language).map((v) => v.id);
          nextViews = col.views.map((view) => {
            const clean = clone(view);
            clean.visible_properties = (clean.visible_properties || []).filter((id) => ids.has(id));
            clean.widths = Object.fromEntries(
              Object.entries(clean.widths || {}).filter(([id]) => id === "title" || ids.has(id)),
            );
            clean.filters = (clean.filters || []).filter(
              (clause) => clause.field?.kind === "builtin" || ids.has(clause.field?.id),
            );
            clean.sorts = (clean.sorts || []).filter(
              (sort) => sort.field?.kind === "builtin" || ids.has(sort.field?.id),
            );
            clean.group_by = clean.group_by && ids.has(clean.group_by) ? clean.group_by : null;
            clean.date_property_id =
              clean.date_property_id && ids.has(clean.date_property_id)
                ? clean.date_property_id
                : null;
            if (clean.kind === "calendar" && !clean.date_property_id)
              throw new Error("calendar date removed");
            void passIds;
            return clean;
          });
        }
        let nextDefault = col.default_view_id;
        if ("default_view_id" in body && body.default_view_id !== null) {
          const candidate = body.default_view_id;
          if (typeof candidate !== "string") return fail(route, 400, "Invalid default_view_id");
          if (nextViews.length === 0 && /^view-(table|board|gallery|list)$/.test(candidate)) {
            const presets = derivedViews({ properties: nextProps }, language);
            nextViews = presets;
            nextDefault = candidate;
          } else if (nextViews.some((v) => v.id === candidate)) {
            nextDefault = candidate;
          } else {
            return fail(route, 400, "Invalid default_view_id");
          }
        } else if ("default_view_id" in body && body.default_view_id === null) {
          nextDefault = null;
        }
        if (
          nextViews.length > 0 &&
          (!nextDefault || !nextViews.some((v) => v.id === nextDefault))
        ) {
          const match = nextViews.find((v) => v.kind === col.fallback_view_kind);
          nextDefault = match ? match.id : nextViews[0].id;
        }
        if ("name" in body) {
          const name = String(body.name || "").trim();
          if (!name || name.length > 100) return fail(route, 400, "Invalid collection name");
          col.name = name;
        }
        if ("icon" in body) col.icon = String(body.icon || "i:table").slice(0, 16);
        if ("description" in body) col.description = String(body.description || "").slice(0, 300);
        if ("properties" in body) {
          col.properties = nextProps;
          for (const prop of nextProps) ensureProp(prop);
          if (rewrote) col.content_rev += 1;
        }
        col.views = nextViews;
        col.default_view_id = nextDefault;
        if (nextViews.length > 0) {
          const selected = nextViews.find((v) => v.id === nextDefault);
          if (selected && selected.kind !== "calendar") col.fallback_view_kind = selected.kind;
          else if (selected && selected.kind === "calendar") col.fallback_view_kind = "table";
        }
        col.rev += 1;
        col.updated = new Date().toISOString();
        return route.fulfill({ json: formatCollection(col, language) });
      }
      if (rest === "" && method === "DELETE") {
        mutations.push({ method, path, body });
        if (role === "viewer") return fail(route, 403, "Forbidden");
        if (
          Object.keys(body || {}).some(
            (k) => !["expected_collection_rev", "expected_content_rev"].includes(k),
          )
        )
          return fail(route, 400, "Invalid collection delete payload");
        if (
          !Number.isInteger(body.expected_collection_rev) ||
          !Number.isInteger(body.expected_content_rev)
        )
          return fail(route, 400, "Invalid revision token");
        if (col.rev !== body.expected_collection_rev) return fail(route, 409, "collection_changed");
        if (col.content_rev !== body.expected_content_rev)
          return fail(route, 409, "content_changed");
        collections.delete(colId);
        return route.fulfill({ json: { ok: true } });
      }
      if (rest === "query" && method === "POST") {
        queries.push({ id: colId, body: clone(body) });
        if (controls.holdNextQuery) {
          controls.holdNextQuery = false;
          await new Promise((resolve) => heldQueryReleasers.push(resolve));
        }
        if (controls.failNextQuery) {
          const failure = controls.failNextQuery;
          controls.failNextQuery = null;
          return fail(route, failure.status, failure.detail);
        }
        if (role === "viewer" || role === "owner" || role === "editor") {
          const allowed = new Set([
            "view_id",
            "page",
            "limit",
            "q",
            "filters",
            "filter_match",
            "sorts",
            "group_by",
            "group_key",
            "date_property_id",
            "date_from",
            "date_to",
            "undated_only",
            "expected_collection_rev",
            "expected_content_rev",
            "lang",
          ]);
          if (Object.keys(body || {}).some((k) => !allowed.has(k)))
            return fail(route, 400, "Unknown query field");
          if (body.lang) language = body.lang === "en" ? "en" : "ko";
          const view = body.view_id !== undefined ? viewFor(col, body.view_id, language) : null;
          if (view === undefined) return fail(route, 400, "Unknown view");
          const pageNum = body.page ?? 1;
          const limitNum = body.limit ?? 50;
          if (!Number.isInteger(pageNum) || pageNum < 1) return fail(route, 400, "Invalid page");
          if (!Number.isInteger(limitNum) || limitNum < 1 || limitNum > 500)
            return fail(route, 400, "Invalid limit");
          let required = false;
          if (pageNum > 1) required = true;
          if ("group_key" in body) required = true;
          if ("group_by" in body && body.group_by !== null) required = true;
          if (body.date_from || body.date_to) required = true;
          if (body.undated_only === true) required = true;
          const selectedKind = view?.kind || col.fallback_view_kind;
          if (selectedKind === "calendar") required = true;
          if ("group_by" in body && body.group_by === null) required = false;
          if (body.view_id !== undefined && !("group_by" in body) && view?.group_by)
            required = true;
          if (required && !("expected_collection_rev" in body)) {
            return fail(
              route,
              400,
              "expected_collection_rev and expected_content_rev are required for this query",
            );
          }
          const tokenError = checkCollectionTokens(col, body);
          if (tokenError) return fail(route, tokenError[0], tokenError[1]);
          const result = runQuery(col, { ...body, lang: language }, language);
          if (result.error) return fail(route, result.error[0], result.error[1]);
          return route.fulfill({ json: result.json });
        }
        return fail(route, 403, "Forbidden");
      }

      if (rest === "items" && method === "POST") {
        itemWrites.push({ method, path, id: colId, body });
        if (role === "viewer") return fail(route, 403, "Forbidden");
        if (controls.failNextCreate) {
          const failure = controls.failNextCreate;
          controls.failNextCreate = null;
          return fail(route, failure.status, failure.detail);
        }
        const allowed = new Set([
          "title",
          "icon",
          "cover",
          "values",
          "create_document",
          "expected_collection_rev",
          "draft_nonce",
        ]);
        if (Object.keys(body || {}).some((k) => !allowed.has(k)))
          return fail(route, 400, "Unknown item field");
        if (!Number.isInteger(body.expected_collection_rev) || body.expected_collection_rev < 1)
          return fail(route, 400, "Invalid expected_collection_rev");
        if (col.rev !== body.expected_collection_rev) return fail(route, 409, "collection_changed");
        const createDocument = body.create_document !== false;
        if (body.create_document !== undefined && typeof body.create_document !== "boolean")
          return fail(route, 400, "create_document must be a boolean");
        let changes;
        try {
          changes = validateCellPatch(col, body.values || {}, {});
          const title = validateTitle(body.title, createDocument, "Untitled");
          const itemId = `new-${linkCounter.n++}`;
          const icon = String(body.icon || "");
          const cover = String(body.cover || "");
          if (createDocument) {
            const noteId = `n-${linkCounter.n++}`;
            addNote(noteId, title, { body: summaryBody(col, changes), icon, cover });
            noteProps.set(noteId, { rev: 1, properties: clone(changes) });
            addItem(col, { id: itemId, title, icon, cover, note_id: noteId });
          } else {
            addItem(col, { id: itemId, title, icon, cover, values: changes });
          }
          col.content_rev += 1;
          const item = col.items.find((entry) => entry.id === itemId);
          return route.fulfill({
            json: {
              item: formatItem(item, col),
              collection_rev: col.rev,
              content_rev: col.content_rev,
            },
          });
        } catch (error) {
          return fail(route, error.status || 400, error.message);
        }
      }

      if (rest === "attach-candidates" && method === "GET") {
        candidateRequests.push(url.search);
        const idsRaw = url.searchParams.get("ids");
        const language2 = url.searchParams.get("lang") === "en" ? "en" : lang;
        void language2;
        const eligible = [...notes.values()].filter(
          (note) => readableNote(note) && note.workspace_id === "w",
        );
        const candidate = (note) => ({
          id: note.id,
          title: note.title,
          icon: note.icon || "",
          already_linked: col.items.some((row) => row.note_id === note.id),
        });
        if (idsRaw !== null) {
          if (url.searchParams.has("cursor")) return fail(route, 400, "Invalid cursor");
          const ids = idsRaw.split(",").map(decodeURIComponent);
          if (ids.length < 1 || ids.length > 100 || ids.some((id) => !id))
            return fail(route, 400, "ids must contain 1-100 UUIDs");
          const seen = new Set();
          const items = [];
          for (const id of ids) {
            if (seen.has(id)) continue;
            seen.add(id);
            const note = notes.get(id);
            if (!note || !readableNote(note) || note.workspace_id !== "w") continue;
            items.push(candidate(note));
          }
          items.sort((a, b) =>
            a.title < b.title ? -1 : a.title > b.title ? 1 : a.id < b.id ? -1 : 1,
          );
          return route.fulfill({ json: { items, next_cursor: null, has_more: false } });
        }
        if (url.searchParams.has("cursor") && controls.failNextCandidatePage) {
          const failure = controls.failNextCandidatePage;
          controls.failNextCandidatePage = null;
          return fail(route, failure.status, failure.detail);
        }
        const q = (url.searchParams.get("q") || "").trim();
        const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") || 50)));
        let cursorTitle = null;
        let cursorId = null;
        const cursorRaw = url.searchParams.get("cursor");
        if (cursorRaw) {
          try {
            const parsed = JSON.parse(Buffer.from(cursorRaw, "base64url").toString("utf8"));
            if (!Array.isArray(parsed) || parsed.length !== 2) throw new Error();
            cursorTitle = parsed[0];
            cursorId = parsed[1];
          } catch {
            return fail(route, 400, "Invalid cursor");
          }
        }
        let list = eligible.filter(
          (note) => !q || note.title.toLowerCase().includes(q.toLowerCase()),
        );
        list.sort((a, b) =>
          a.title < b.title ? -1 : a.title > b.title ? 1 : a.id < b.id ? -1 : 1,
        );
        if (cursorTitle !== null) {
          list = list.filter(
            (note) =>
              note.title > cursorTitle || (note.title === cursorTitle && note.id > cursorId),
          );
        }
        const hasMore = list.length > limit;
        const pageNotes = list.slice(0, limit);
        let nextCursor = null;
        if (hasMore && pageNotes.length > 0) {
          const last = pageNotes[pageNotes.length - 1];
          nextCursor = Buffer.from(JSON.stringify([last.title, last.id]), "utf8").toString(
            "base64url",
          );
        }
        return route.fulfill({
          json: { items: pageNotes.map(candidate), next_cursor: nextCursor, has_more: hasMore },
        });
      }

      if (rest === "attach-notes" && method === "POST") {
        itemWrites.push({ method, path: `/api/collections/${colId}/attach-notes`, body });
        if (role === "viewer") return fail(route, 403, "Forbidden");
        if (
          Object.keys(body || {}).some((k) => !["note_ids", "expected_collection_rev"].includes(k))
        )
          return fail(route, 400, "Unknown attach field");
        if (!Number.isInteger(body.expected_collection_rev) || body.expected_collection_rev < 1)
          return fail(route, 400, "Invalid expected_collection_rev");
        if (!Array.isArray(body.note_ids) || body.note_ids.length < 1 || body.note_ids.length > 100)
          return fail(route, 400, "note_ids must contain 1-100 entries");
        if (col.rev !== body.expected_collection_rev) return fail(route, 409, "collection_changed");
        const unique = [];
        for (const id of body.note_ids) {
          if (!unique.includes(id)) unique.push(id);
          const note = notes.get(id);
          if (!note || note.restricted || note.workspace_id !== "w")
            return fail(route, 404, "Note not found");
        }
        const attached = [];
        const already = [];
        for (const id of unique) {
          const existing = col.items.find((row) => row.note_id === id);
          if (existing) {
            already.push(id);
            continue;
          }
          const note = notes.get(id);
          const item = {
            id: `att-${linkCounter.n++}`,
            title: note.title,
            icon: note.icon || "",
            cover: note.cover || "",
            note_id: id,
            values: {},
            rev: 1,
            created: new Date().toISOString(),
            updated: new Date().toISOString(),
          };
          col.items.push(item);
          attached.push(formatItem(item, col));
        }
        if (attached.length > 0) col.content_rev += 1;
        return route.fulfill({
          json: {
            attached,
            already_attached: already,
            collection_rev: col.rev,
            content_rev: col.content_rev,
          },
        });
      }

      const itemMatch = /^items\/([^/]+)(?:\/(duplicate|open-document))?$/.exec(rest);
      if (itemMatch) {
        const itemId = decodeURIComponent(itemMatch[1]);
        const action = itemMatch[2] || "";
        const item = col.items.find((row) => row.id === itemId);
        if (!item || (item.note_id && !readableNote(notes.get(item.note_id))))
          return fail(route, 404, "Item not found");
        if (method === "PUT" && action === "") {
          itemWrites.push({
            method,
            path: `/api/collections/${colId}/items/${itemId}`,
            id: colId,
            itemId,
            body,
          });
          if (role === "viewer") return fail(route, 403, "Forbidden");
          if (controls.failNextItemPut) {
            const failure = controls.failNextItemPut;
            controls.failNextItemPut = null;
            return fail(route, failure.status, failure.detail);
          }
          if (controls.failNextTitle) {
            const failure = controls.failNextTitle;
            controls.failNextTitle = null;
            return fail(route, failure.status, failure.detail);
          }
          if (controls.holdNextItemPut) {
            controls.holdNextItemPut = false;
            await new Promise((resolve) => heldItemPutReleasers.push(resolve));
          }
          const allowed = new Set([
            "title",
            "icon",
            "cover",
            "values",
            "expected_collection_rev",
            "expected_item_rev",
            "expected_content_rev",
            "expected_note_rev",
            "expected_properties_rev",
            "expected_icon",
            "expected_cover",
            "before_item_id",
          ]);
          if (Object.keys(body || {}).some((k) => !allowed.has(k)))
            return fail(route, 400, "Unknown item field");
          if (
            !Number.isInteger(body.expected_collection_rev) ||
            !Number.isInteger(body.expected_item_rev)
          )
            return fail(route, 400, "Invalid revision token");
          const linkedNote = item.note_id ? notes.get(item.note_id) : null;
          if (col.rev !== body.expected_collection_rev)
            return fail(route, 409, "collection_changed");
          if ("expected_content_rev" in body && col.content_rev !== body.expected_content_rev)
            return fail(route, 409, "content_changed");
          if (item.rev !== body.expected_item_rev) return fail(route, 409, "item_changed");
          const propsEntry = item.note_id ? noteProps.get(item.note_id) : null;
          if (linkedNote) {
            if ("expected_note_rev" in body && linkedNote.rev !== body.expected_note_rev)
              return fail(route, 409, "note_changed");
            if (
              "expected_properties_rev" in body &&
              (propsEntry?.rev ?? 0) !== body.expected_properties_rev
            )
              return fail(route, 409, "properties_changed");
            if ("expected_icon" in body && (linkedNote.icon || "") !== body.expected_icon) {
              return fail(route, 409, "item_changed");
            }
            if ("expected_cover" in body && (linkedNote.cover || "") !== body.expected_cover)
              return fail(route, 409, "item_changed");
            if ("title" in body) {
              if (!("expected_content_rev" in body) || !("expected_note_rev" in body))
                return fail(
                  route,
                  400,
                  "expected_content_rev and expected_note_rev are required for linked title updates",
                );
            }
            if ("values" in body && !("expected_properties_rev" in body))
              return fail(
                route,
                400,
                "expected_properties_rev is required for linked property updates",
              );
            if ("icon" in body || "cover" in body) {
              const hasMeta =
                (!("icon" in body) || "expected_icon" in body) &&
                (!("cover" in body) || "expected_cover" in body) &&
                ("expected_icon" in body || "expected_cover" in body);
              const hasRevs = "expected_note_rev" in body && "expected_content_rev" in body;
              if (!hasMeta && !hasRevs)
                return fail(
                  route,
                  400,
                  "expected_icon/expected_cover or expected_note_rev with expected_content_rev is required",
                );
            }
          }
          if ("before_item_id" in body) {
            if (!("expected_content_rev" in body))
              return fail(route, 400, "expected_content_rev is required for moves");
            if (body.before_item_id !== null) {
              if (body.before_item_id === itemId) return fail(route, 400, "Self anchor");
              const anchor = col.items.find(
                (row) =>
                  row.id === body.before_item_id &&
                  (!row.note_id || readableNote(notes.get(row.note_id))),
              );
              if (!anchor) return fail(route, 404, "Item not found");
            }
          }
          let changed = false;
          let titleChanged = false;
          try {
            if ("title" in body) {
              const next = validateTitle(body.title, Boolean(linkedNote), item.title);
              if (linkedNote) {
                if (next !== linkedNote.title) {
                  if (linkedNote.collaborative) return fail(route, 409, "collaboration_required");
                  linkedNote.title = next;
                  linkedNote.rev += 1;
                  titleChanged = true;
                  changed = true;
                }
              } else if (next !== item.title) {
                item.title = next;
                changed = true;
              }
            }
            if ("icon" in body || "cover" in body) {
              const nextIcon =
                "icon" in body
                  ? linkedNote
                    ? String(body.icon || "")
                    : String(body.icon || "")
                  : null;
              const nextCover = "cover" in body ? String(body.cover || "") : null;
              if (linkedNote) {
                if (nextIcon !== null && nextIcon !== (linkedNote.icon || "")) {
                  linkedNote.icon = nextIcon;
                  linkedNote.rev += 1;
                  changed = true;
                }
                if (nextCover !== null && nextCover !== (linkedNote.cover || "")) {
                  linkedNote.cover = nextCover;
                  linkedNote.rev += 1;
                  changed = true;
                }
              } else {
                if (nextIcon !== null && nextIcon !== (item.icon || "")) {
                  item.icon = nextIcon;
                  changed = true;
                }
                if (nextCover !== null && nextCover !== (item.cover || "")) {
                  item.cover = nextCover;
                  changed = true;
                }
              }
            }
            if ("values" in body) {
              const existing = effectiveValues(item, col);
              const changes = validateCellPatch(col, body.values, existing);
              if (linkedNote) {
                const entry = noteProps.get(item.note_id) || { rev: 0, properties: {} };
                const nextMap = clone(entry.properties);
                let propChanged = false;
                for (const [key, value] of Object.entries(changes)) {
                  if (value === null) {
                    if (key in nextMap) {
                      delete nextMap[key];
                      propChanged = true;
                    }
                  } else if (JSON.stringify(nextMap[key]) !== JSON.stringify(value)) {
                    nextMap[key] = value;
                    propChanged = true;
                  }
                }
                if (propChanged) {
                  noteProps.set(item.note_id, { rev: entry.rev + 1, properties: nextMap });
                  changed = true;
                }
              } else {
                for (const [key, value] of Object.entries(changes)) {
                  if (value === null) {
                    if (key in item.values) {
                      delete item.values[key];
                      changed = true;
                    }
                  } else if (JSON.stringify(item.values[key]) !== JSON.stringify(value)) {
                    item.values[key] = value;
                    changed = true;
                  }
                }
              }
            }
          } catch (error) {
            return fail(route, error.status || 400, error.message);
          }
          let moved = false;
          if ("before_item_id" in body) {
            const visible = visibleItems(col);
            const ids = visible.map((row) => row.id).filter((id) => id !== itemId);
            if (body.before_item_id === null) ids.push(itemId);
            else ids.splice(ids.indexOf(body.before_item_id), 0, itemId);
            const reordered = ids
              .map((id) => col.items.find((row) => row.id === id))
              .filter(Boolean);
            const rest = col.items.filter((row) => !ids.includes(row.id));
            const beforeIndex = new Map(visible.map((row, index) => [row.id, index]));
            for (let i = 0; i < reordered.length; i += 1) {
              if (beforeIndex.get(reordered[i].id) !== i) {
                if (reordered[i].id !== itemId) {
                  reordered[i].rev += 1;
                  moved = true;
                } else {
                  moved = true;
                }
              }
            }
            col.items = [...reordered, ...rest];
            if (moved) {
              changed = true;
              item.rev += 1;
            }
          }
          if (changed) {
            if (!("before_item_id" in body && moved && !titleChanged)) item.rev += 1;
            col.content_rev += 1;
            if (linkedNote && titleChanged) {
              touchLinkedCollections(item.note_id, col.id);
            }
          }
          item.updated = new Date().toISOString();
          const visible = visibleItems(col);
          const formatted = formatItem(
            item,
            col,
            visible.findIndex((row) => row.id === item.id),
          );
          return route.fulfill({
            json: { item: formatted, collection_rev: col.rev, content_rev: col.content_rev },
          });
        }
        if (method === "DELETE" && action === "") {
          itemWrites.push({
            method,
            path: `/api/collections/${colId}/items/${itemId}`,
            id: colId,
            itemId,
            body,
          });
          if (role === "viewer") return fail(route, 403, "Forbidden");
          if (
            Object.keys(body || {}).some(
              (k) => !["expected_collection_rev", "expected_item_rev"].includes(k),
            )
          )
            return fail(route, 400, "Invalid item delete payload");
          if (col.rev !== body.expected_collection_rev)
            return fail(route, 409, "collection_changed");
          if (item.rev !== body.expected_item_rev) return fail(route, 409, "item_changed");
          col.items = col.items.filter((row) => row.id !== itemId);
          col.content_rev += 1;
          return route.fulfill({
            json: { ok: true, collection_rev: col.rev, content_rev: col.content_rev },
          });
        }
        if (method === "POST" && action === "duplicate") {
          itemWrites.push({
            method,
            path: `/api/collections/${colId}/items/${itemId}/duplicate`,
            id: colId,
            itemId,
            body,
          });
          if (role === "viewer") return fail(route, 403, "Forbidden");
          const allowed = new Set([
            "expected_collection_rev",
            "expected_item_rev",
            "create_document",
            "expected_note_rev",
            "expected_properties_rev",
          ]);
          if (Object.keys(body || {}).some((k) => !allowed.has(k)))
            return fail(route, 400, "Unknown duplicate field");
          if (col.rev !== body.expected_collection_rev)
            return fail(route, 409, "collection_changed");
          if (item.rev !== body.expected_item_rev) return fail(route, 409, "item_changed");
          if (item.restricted) return fail(route, 409, "restricted_source");
          const createDocument = body.create_document !== false;
          const linked = Boolean(item.note_id);
          if (linked) {
            if (!("expected_note_rev" in body) || !("expected_properties_rev" in body))
              return fail(
                route,
                400,
                "expected_note_rev and expected_properties_rev are required for linked sources",
              );
            const note = notes.get(item.note_id);
            if (note.rev !== body.expected_note_rev) return fail(route, 409, "note_changed");
            if ((noteProps.get(item.note_id)?.rev ?? 0) !== body.expected_properties_rev)
              return fail(route, 409, "properties_changed");
          }
          const sourceValues = effectiveValues(item, col);
          const newId = `dup-${linkCounter.n++}`;
          if (createDocument) {
            const noteId = `n-${linkCounter.n++}`;
            addNote(noteId, item.title, { body: summaryBody(col, sourceValues) });
            noteProps.set(noteId, { rev: 1, properties: clone(sourceValues) });
            addItem(col, {
              id: newId,
              title: item.title,
              icon: item.icon,
              cover: item.cover,
              note_id: noteId,
            });
          } else {
            addItem(col, {
              id: newId,
              title: item.title,
              icon: item.icon,
              cover: item.cover,
              values: sourceValues,
            });
          }
          col.content_rev += 1;
          const copy = col.items.find((row) => row.id === newId);
          return route.fulfill({
            json: {
              item: formatItem(copy, col),
              collection_rev: col.rev,
              content_rev: col.content_rev,
            },
          });
        }
        if (method === "POST" && action === "open-document") {
          itemWrites.push({
            method,
            path: `/api/collections/${colId}/items/${itemId}/open-document`,
            id: colId,
            itemId,
            body,
          });
          if (role === "viewer") return fail(route, 403, "Forbidden");
          if (
            Object.keys(body || {}).some(
              (k) => !["expected_collection_rev", "expected_item_rev"].includes(k),
            )
          )
            return fail(route, 400, "Invalid open-document payload");
          if (col.rev !== body.expected_collection_rev)
            return fail(route, 409, "collection_changed");
          if (item.rev !== body.expected_item_rev) return fail(route, 409, "item_changed");
          if (item.note_id) {
            const formatted = formatItem(item, col);
            return route.fulfill({
              json: {
                note_id: item.note_id,
                item: formatted,
                collection_rev: col.rev,
                content_rev: col.content_rev,
              },
            });
          }
          const values = effectiveValues(item, col);
          const noteId = `n-${linkCounter.n++}`;
          addNote(noteId, item.title, {
            body: summaryBody(col, values),
            icon: item.icon,
            cover: item.cover,
          });
          noteProps.set(noteId, { rev: 1, properties: clone(values) });
          item.note_id = noteId;
          item.rev += 1;
          col.content_rev += 1;
          return route.fulfill({
            json: {
              note_id: noteId,
              item: formatItem(item, col),
              collection_rev: col.rev,
              content_rev: col.content_rev,
            },
          });
        }
      }
      return fail(route, 404, "Not found");
    }
    return route.fulfill({ status: 404, json: { detail: "Not found" } });
  }

  function setNoteProperty(noteId, propId, value) {
    const entry = noteProps.get(noteId) || { rev: 0, properties: {} };
    if (value === null) delete entry.properties[propId];
    else entry.properties[propId] = clone(value);
    entry.rev += 1;
    noteProps.set(noteId, entry);
    for (const col of collections.values()) {
      if (col.items.some((row) => row.note_id === noteId)) col.content_rev += 1;
    }
  }
  function setNoteTitle(noteId, title) {
    const note = notes.get(noteId);
    if (!note) return;
    note.title = title;
    note.rev += 1;
    touchLinkedCollections(noteId);
  }
  function editStandaloneItem(colId, itemId, patch) {
    const col = collections.get(colId);
    const item = col?.items.find((row) => row.id === itemId);
    if (!col || !item || item.note_id) return;
    Object.assign(item.values, clone(patch));
    item.rev += 1;
    col.content_rev += 1;
  }
  function linkNote(colId, noteId) {
    const col = collections.get(colId);
    const note = notes.get(noteId);
    if (!col || !note) return null;
    const item = {
      id: `att-direct-${linkCounter.n++}`,
      title: note.title,
      icon: note.icon || "",
      cover: note.cover || "",
      note_id: noteId,
      values: {},
      rev: 1,
      created: new Date().toISOString(),
      updated: new Date().toISOString(),
    };
    col.items.push(item);
    col.content_rev += 1;
    return formatItem(item, col);
  }

  return {
    role,
    lang,
    notes,
    globalProps,
    noteProps,
    collections,
    mutations,
    queries,
    noteWrites,
    notePropertyWrites,
    propertyWrites,
    itemWrites,
    candidateRequests,
    coverGalleryRequests,
    coverSearchRequests,
    coverSelectRequests,
    coverResolveRequests,
    noteMetaWrites,
    publicCoverRequests,
    controls,
    serve,
    col: (id) => collections.get(id),
    item: (colId, itemId) => collections.get(colId)?.items.find((row) => row.id === itemId),
    ready: (colId, itemId) =>
      formatItem(
        collections.get(colId).items.find((row) => row.id === itemId),
        collections.get(colId),
      ),
    setNoteProperty,
    setNoteTitle,
    editStandaloneItem,
    linkNote,
    formatCollection,
    collectionGets: () => collectionGets,
    heldQueryCount: () => heldQueryReleasers.length,
    releaseHeldQueries: () => {
      for (const release of heldQueryReleasers.splice(0)) release();
    },
    heldItemPutCount: () => heldItemPutReleasers.length,
    releaseHeldItemPuts: () => {
      for (const release of heldItemPutReleasers.splice(0)) release();
    },
  };
}
