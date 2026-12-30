import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_LANGUAGE,
  SUPPORTED_LANGUAGES,
  detectLanguage,
  normalizeLanguage,
} from "../frontend/presentation/i18n/locale.ts";
import { ko } from "../frontend/presentation/i18n/locales/ko.ts";
import { en } from "../frontend/presentation/i18n/locales/en.ts";
import { errorMessage } from "../frontend/presentation/events.ts";
import { citationLink } from "../frontend/presentation/note-navigation.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(
  resolve(process.env.GRAPHSTEAD_FRONTEND_TOOLS || resolve(root, "frontend"), "package.json"),
);
const i18next = require("i18next");

function flatten(obj, prefix = "") {
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object") {
      Object.assign(out, flatten(value, full));
    } else {
      out[full] = value;
    }
  }
  return out;
}

function placeholders(text) {
  return [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();
}

test("ko and en locale catalogs share identical keys, non-empty strings, and placeholders", () => {
  const koFlat = flatten(ko);
  const enFlat = flatten(en);
  assert.deepEqual(Object.keys(koFlat).sort(), Object.keys(enFlat).sort());
  for (const [key, koVal] of Object.entries(koFlat)) {
    const enVal = enFlat[key];
    assert.equal(typeof koVal, "string", `ko.${key} must be a string`);
    assert.equal(typeof enVal, "string", `en.${key} must be a string`);
    assert.ok(koVal.trim().length > 0, `ko.${key} must not be empty`);
    assert.ok(enVal.trim().length > 0, `en.${key} must not be empty`);
    assert.deepEqual(
      placeholders(koVal),
      placeholders(enVal),
      `placeholders mismatch for ${key}`,
    );
  }
});

test("language normalization and detection honor saved preference, browser locales, and fallback", () => {
  assert.equal(normalizeLanguage("ko-KR"), "ko");
  assert.equal(normalizeLanguage("EN_us"), "en");
  assert.equal(normalizeLanguage("fr-FR"), null);
  assert.equal(normalizeLanguage(""), null);

  assert.equal(detectLanguage("en", ["ko-KR"]), "en");
  assert.equal(detectLanguage(null, ["ja-JP", "en-US", "ko-KR"]), "en");
  assert.equal(detectLanguage(null, ["ko-KR", "en-US"]), "ko");
  assert.equal(detectLanguage("invalid", ["de-DE"]), DEFAULT_LANGUAGE);
});

test("i18next renders and interpolates translations in both ko and en", async () => {
  const instance = i18next.createInstance();
  await instance.init({
    resources: {
      ko: { translation: ko },
      en: { translation: en },
    },
    lng: "ko",
    fallbackLng: DEFAULT_LANGUAGE,
    supportedLngs: [...SUPPORTED_LANGUAGES],
    interpolation: { escapeValue: false },
  });

  assert.equal(instance.t("sidebar.newPage"), "새 문서");
  assert.equal(instance.t("statusBar.bytes", { count: 42 }), "42바이트");
  assert.equal(instance.t("editor.revision", { rev: 3 }), "버전 3");

  await instance.changeLanguage("en");
  assert.equal(instance.t("sidebar.newPage"), "New page");
  assert.equal(instance.t("statusBar.bytes", { count: 42 }), "42 bytes");
  assert.equal(instance.t("editor.revision", { rev: 3 }), "Revision 3");
});

test("known presentation error codes translate cleanly through errorMessage", () => {
  let thrown;
  try {
    citationLink({ id: "00000000-0000-4000-8000-000000000010", anchor: "a".repeat(300), title: "x" });
  } catch (err) {
    thrown = err;
  }
  assert.equal(
    errorMessage(thrown, (key) => (key === "errors.citationAnchorTooLong" ? en.errors.citationAnchorTooLong : "")),
    en.errors.citationAnchorTooLong,
  );
  assert.equal(
    errorMessage(thrown, (key) => (key === "errors.citationAnchorTooLong" ? ko.errors.citationAnchorTooLong : "")),
    ko.errors.citationAnchorTooLong,
  );
});

test("global property and collection view copy is complete in both locales", () => {
  const noteKeys = [
    "loading",
    "noAccess",
    "conflictHeading",
    "conflictNotice",
    "serverValue",
    "localValue",
    "useServerValue",
    "applyMyChanges",
    "saveError",
    "invalidValue",
    "invalidOption",
    "maxMulti",
    "unknownOption",
    "invalidDate",
    "invalidText",
    "freeformPlaceholder",
    "removeValue",
    "addValue",
    "addPropertyDescription",
    "addPropertyModeLabel",
    "idSuggestion",
    "invalidId",
    "idInUseReuse",
    "idInUseConflict",
    "idInUseRefetched",
    "reuseExisting",
    "duplicateOption",
    "optionsLabel",
    "loadMoreCollections",
  ];
  for (const key of noteKeys) {
    assert.ok(en.noteProperties[key]?.trim(), `en.noteProperties.${key}`);
    assert.ok(ko.noteProperties[key]?.trim(), `ko.noteProperties.${key}`);
    assert.ok(en.noteProperties[key].includes("{{") === ko.noteProperties[key].includes("{{"));
  }
  const collectionKeys = [
    "removeFromCollection",
    "confirmDetachItem",
    "deleteStandaloneItem",
    "confirmDeleteStandalone",
    "linkDocumentsLoading",
    "linkDocumentsLoadMore",
    "linkDocumentsSelected",
    "linkDocumentsLimit",
    "linkDocumentsLoadFailed",
    "globalProperties",
    "globalPropertiesHint",
    "addGlobalProperty",
    "optionValueInvalid",
    "propertyNameInvalid",
    "confirmDelete",
    "newDocument",
    "addStandaloneItem",
    "documentCount",
    "itemCount",
    "mixedCount",
  ];
  for (const key of collectionKeys) {
    assert.ok(en.collections[key]?.trim(), `en.collections.${key}`);
    assert.ok(ko.collections[key]?.trim(), `ko.collections.${key}`);
  }
  for (const key of [
    "optionLimitExceeded",
    "collaborationRequired",
    "restrictedSource",
    "propertyIdInUse",
    "optionRemapRequired",
    "optionCatalogMismatch",
    "propertiesChanged",
    "definitionChanged",
    "collectionChanged",
    "contentChanged",
    "itemChanged",
    "noteChanged",
  ]) {
    assert.ok(en.collections.errors[key]?.trim(), `en.collections.errors.${key}`);
    assert.ok(ko.collections.errors[key]?.trim(), `ko.collections.errors.${key}`);
  }
  assert.notEqual(en.collections.removeFromCollection, en.collections.deleteStandaloneItem);
  assert.notEqual(ko.collections.removeFromCollection, ko.collections.deleteStandaloneItem);
  assert.match(en.collections.confirmDelete, /Linked documents and workspace properties will remain/);
  assert.match(ko.collections.confirmDelete, /전역 속성은 유지/);
  assert.match(en.collections.confirmDelete, /Standalone items will be permanently deleted/);
  assert.match(en.collections.linkDocumentsLimit, /\{\{max\}\}/);
  assert.match(ko.noteProperties.maxMulti, /\{\{max\}\}/);
  const flatKo = flatten(ko);
  for (const [key, value] of Object.entries(flatKo)) {
    assert.equal(value.includes("데이터베이스"), false, `ko.${key} still uses legacy database terminology`);
  }
  const flatEn = flatten(en);
  for (const [key, value] of Object.entries(flatEn)) {
    assert.equal(/\bdatabases?\b/i.test(value), false, `en.${key} still uses legacy database terminology`);
  }
});

test("agent linked-page proposal warnings and stale proposals are mapped in both locales", () => {
  for (const key of [
    "warningLinkedDocumentUnchanged",
    "warningCreatesLinkedDocument",
    "warningUpdatesLinkedDocument",
    "warningRemovesFromCollection",
    "warningPermanentItemDelete",
    "proposalWarningUnknown",
    "stale",
  ]) {
    assert.ok(en.agent[key]?.trim(), `en.agent.${key}`);
    assert.ok(ko.agent[key]?.trim(), `ko.agent.${key}`);
  }
  assert.notEqual(en.agent.warningCreatesLinkedDocument, en.agent.warningUpdatesLinkedDocument);
  assert.notEqual(ko.agent.warningCreatesLinkedDocument, ko.agent.warningUpdatesLinkedDocument);
  const panel = readFileSync(
    resolve(root, "frontend/presentation/agent-panel.tsx"),
    "utf8",
  );
  for (const pair of [
    ['creates_linked_document: "agent.warningCreatesLinkedDocument"'],
    ['updates_linked_document: "agent.warningUpdatesLinkedDocument"'],
    ['linked_document_unchanged: "agent.warningLinkedDocumentUnchanged"'],
    ['removes_from_collection: "agent.warningRemovesFromCollection"'],
    ['permanent_item_delete: "agent.warningPermanentItemDelete"'],
  ]) {
    assert.ok(panel.includes(pair[0]), `agent-panel warning map ${pair[0]}`);
  }
  assert.ok(panel.includes('message === "proposal_stale"'), "proposal_stale maps to stale error");
});
