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
import { errorMessage, isComposing } from "../frontend/presentation/events.ts";
import { citationLink } from "../frontend/presentation/note-navigation.ts";
import {
  SECTION_LINKS_COPY,
  sectionLinksCopy,
  sectionLinksText,
} from "../frontend/presentation/section-links-copy.ts";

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

test("note templates copy, retired daily keys and Korean composition guards are complete", () => {
  assert.equal(en.noteTemplates.splitLabel, "New page");
  assert.equal(ko.noteTemplates.splitLabel, "새 페이지");
  assert.equal(ko.noteTemplates.splitPrimary, "빈 페이지");
  assert.equal(ko.noteTemplates.manageTemplates, "템플릿 관리");
  assert.equal(ko.noteTemplates.saveAsTemplate, "템플릿으로 저장");
  assert.equal(en.noteTemplates.manageTemplates, "Manage templates");
  assert.equal(en.noteTemplates.saveAsTemplate, "Save as template");
  assert.equal(en.noteTemplates.splitPrimary, "Blank page");
  for (const key of [
    "template_invalid",
    "template_pattern_invalid",
    "template_timezone_invalid",
    "template_photo_unsupported",
    "template_property_invalid",
    "template_too_large",
    "template_title_invalid",
    "template_forbidden",
    "template_not_found",
    "template_parent_unavailable",
    "template_collection_unavailable",
    "template_changed",
    "template_dependencies_changed",
    "template_limit",
    "template_request_reused",
    "template_rate_limited",
    "template_unavailable",
  ]) {
    assert.ok(en.noteTemplates.errors[key]?.trim(), `en errors.${key}`);
    assert.ok(ko.noteTemplates.errors[key]?.trim(), `ko errors.${key}`);
  }
  assert.equal(en.noteTemplates.titlePatternLabel, "Default title");
  assert.equal(ko.noteTemplates.titlePatternLabel, "기본 제목");
  assert.equal(en.noteTemplates.bodyLabel, "Body");
  assert.equal(ko.noteTemplates.bodyLabel, "본문");
  assert.ok(en.noteTemplates.titlePatternPlaceholder?.trim());
  assert.ok(ko.noteTemplates.titlePatternPlaceholder?.trim());
  assert.ok(en.noteTemplates.titlePreviewTokenTip?.trim());
  assert.ok(ko.noteTemplates.titlePreviewTokenTip?.trim());
  assert.ok(en.noteTemplates.titleSample?.trim());
  assert.ok(ko.noteTemplates.titleSample?.trim());
  assert.ok(en.noteTemplates.discardAndContinue?.trim());
  assert.ok(ko.noteTemplates.discardAndContinue?.trim());
  for (const removed of [
    "titlePatternHelp",
    "titlePatternTokensLabel",
    "titlePatternEscapesLabel",
    "titlePatternExampleLabel",
    "bodyPlaceholder",
  ]) {
    assert.equal(removed in en.noteTemplates, false, `retired en noteTemplates.${removed}`);
    assert.equal(removed in ko.noteTemplates, false, `retired ko noteTemplates.${removed}`);
  }
  for (const token of ["{{date}}", "{{time}}", "{{title}}"]) {
    for (const locale of [en, ko]) {
      for (const [name, value] of Object.entries(flatten(locale.noteTemplates))) {
        if (name === "updatedAt" || name === "appliedToast" || name === "titlePreviewSample")
          continue;
        assert.equal(value.includes(token), false, `literal token ${token} must be JSX in ${name}`);
      }
    }
  }
  assert.equal("cmdDailyNote" in en.palette, false);
  assert.equal("cmdDailyNote" in ko.palette, false);
  assert.equal("dailyNoteAction" in en.plugins, false);
  assert.equal("dailyNoteCreatedToast" in ko.plugins, false);
  assert.equal(
    readFileSync(resolve(root, "frontend/presentation/plugin-runtime.ts"), "utf8").includes(
      "formatDailyTitle",
    ),
    false,
  );
  for (const name of [
    "stepToolListNoteTemplates",
    "stepToolGetNoteTemplate",
    "stepToolCreateNoteTemplate",
    "stepToolUpdateNoteTemplate",
    "stepToolDeleteNoteTemplate",
    "stepToolCreatePageFromTemplate",
    "warningWorkspaceVisibility",
    "warningExcludedPhoto",
    "warningExistingPagesUnchanged",
    "warningPermanentTemplateDelete",
  ]) {
    assert.ok(en.agent[name]?.trim(), `en agent.${name}`);
    assert.ok(ko.agent[name]?.trim(), `ko agent.${name}`);
  }
  const imeInput = {
    key: "Enter",
    nativeEvent: { isComposing: false, keyCode: 229 },
  };
  assert.equal(isComposing(imeInput), true);
  assert.equal(isComposing({ key: "Enter", nativeEvent: { isComposing: true, keyCode: 13 } }), true);
  assert.equal(isComposing({ key: "Enter", nativeEvent: { isComposing: false, keyCode: 13 } }), false);
  const panel = readFileSync(
    resolve(root, "frontend/presentation/agent-panel.tsx"),
    "utf8",
  );
  for (const pair of [
    ['workspace_visibility: "agent.warningWorkspaceVisibility"'],
    ['excluded_photo: "agent.warningExcludedPhoto"'],
    ['existing_pages_unchanged: "agent.warningExistingPagesUnchanged"'],
    ['permanent_template_delete: "agent.warningPermanentTemplateDelete"'],
    ['create_note_template: { kind: "propose"'],
    ['update_note_template: { kind: "propose"'],
    ['delete_note_template: { kind: "propose"'],
    ['create_page_from_template: { kind: "propose"'],
  ]) {
    assert.ok(panel.includes(pair[0]), `agent-panel map ${pair[0]}`);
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

test("component-local section links copy is complete in EN and KO with matching placeholders", () => {
  const enKeys = Object.keys(SECTION_LINKS_COPY.en).sort();
  const koKeys = Object.keys(SECTION_LINKS_COPY.ko).sort();
  assert.deepEqual(enKeys, koKeys);
  for (const key of enKeys) {
    const enValue = SECTION_LINKS_COPY.en[key];
    const koValue = SECTION_LINKS_COPY.ko[key];
    assert.equal(typeof enValue, "string", `en.${key}`);
    assert.equal(typeof koValue, "string", `ko.${key}`);
    assert.ok(enValue.trim().length > 0, `en.${key}`);
    assert.ok(koValue.trim().length > 0, `ko.${key}`);
    assert.deepEqual(placeholders(enValue), placeholders(koValue), `placeholders ${key}`);
  }
  assert.equal(sectionLinksCopy("ko-KR").chooseSection, "섹션 선택");
  assert.equal(sectionLinksCopy("en-US").chooseSection, "Choose section");
  assert.equal(
    sectionLinksText(sectionLinksCopy("en"), "sectionBacklinksCount", { count: 2 }),
    "2 source pages",
  );
  assert.equal(
    sectionLinksText(sectionLinksCopy("ko"), "sectionBacklinksCount", { count: 2 }),
    "원본 문서 2개",
  );
});
