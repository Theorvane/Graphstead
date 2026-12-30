import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Dialog from "@radix-ui/react-dialog";
import * as Menu from "@radix-ui/react-dropdown-menu";
import type { Collection, CollectionsPort } from "../../contracts/collections";
import {
  TEMPLATE_ERROR_CODES,
  type NoteTemplateDetail,
  type NoteTemplateFields,
  type NoteTemplateListResponse,
  type NoteTemplateSummary,
  type NoteTemplatesPort,
  type TemplateApplyReceipt,
  type TemplateIssue,
  type TemplateWriteReceipt,
} from "../../contracts/note-templates";
import type { PropertiesPort, PropertyDefinition } from "../../contracts/properties";
import type { NoteSummary, WikiClient } from "../../contracts/wiki";
import { COVER_PRESETS, isCoverHandle } from "../../domain/cover";
import {
  DEFAULT_TITLE_FALLBACK,
  MAX_TEMPLATE_BODY_BYTES,
  MAX_TEMPLATE_COLLECTIONS,
  MAX_TEMPLATE_DESCRIPTION,
  MAX_TEMPLATE_ICON,
  MAX_TEMPLATE_NAME,
  MAX_TEMPLATE_PROPERTIES,
  escapeTitleLiteral,
  noteToTemplateDraft,
  patternHasTitleToken,
  previewTitleForInstant,
  resolvedBrowserTimeZone,
  scanTitlePattern,
  TemplateRuleError,
  validateTemplateFields,
} from "../../domain/note-templates";
import {
  createNoteTemplateCommands,
  freshTemplateRequestId,
  type TemplateCommandOptions,
} from "../../application/note-template-commands";
import { ContentIcon } from "../content-icon";
import { isComposing } from "../events";
import { Icon } from "../icon";
import { PropertyField } from "../properties/property-field";
import { Blocks as ContinuousBlocks, type TemplateBlocksHandle } from "../continuous-blocks";

type CoverPresetLabelKey =
  | "gradient-slate"
  | "gradient-dawn"
  | "gradient-ocean"
  | "gradient-forest"
  | "gradient-lavender"
  | "gradient-mist"
  | "gradient-aurora"
  | "solid-sand"
  | "solid-blue"
  | "solid-moss"
  | "solid-plum";

const COVER_PRESET_LABEL_KEYS: Record<CoverPresetLabelKey, string> = {
  "gradient-slate": "covers.presetNames.gradientSlate",
  "gradient-dawn": "covers.presetNames.gradientDawn",
  "gradient-ocean": "covers.presetNames.gradientOcean",
  "gradient-forest": "covers.presetNames.gradientForest",
  "gradient-lavender": "covers.presetNames.gradientLavender",
  "gradient-mist": "covers.presetNames.gradientMist",
  "gradient-aurora": "covers.presetNames.gradientAurora",
  "solid-sand": "covers.presetNames.solidSand",
  "solid-blue": "covers.presetNames.solidBlue",
  "solid-moss": "covers.presetNames.solidMoss",
  "solid-plum": "covers.presetNames.solidPlum",
};

type Translate = (key: string, options?: Record<string, unknown>) => string;

function useTranslate(): Translate {
  const { t } = useTranslation();
  return useCallback(
    (key: string, options?: Record<string, unknown>) => String(t(key as never, options as never)),
    [t],
  );
}

function blockEmbeddedLinks(event: React.SyntheticEvent) {
  const target = event.target as Element | null;
  if (target?.closest?.("a")) {
    event.preventDefault();
    event.stopPropagation();
  }
}

function useDialogComposition(open: boolean) {
  const composingRef = useRef(false);
  const settlingRef = useRef(false);
  useEffect(() => {
    if (!open) {
      composingRef.current = false;
      settlingRef.current = false;
      return;
    }
    const start = () => {
      composingRef.current = true;
      settlingRef.current = false;
    };
    const end = () => {
      composingRef.current = false;
      settlingRef.current = true;
      queueMicrotask(() => {
        settlingRef.current = false;
      });
    };
    document.addEventListener("compositionstart", start, true);
    document.addEventListener("compositionend", end, true);
    return () => {
      document.removeEventListener("compositionstart", start, true);
      document.removeEventListener("compositionend", end, true);
      composingRef.current = false;
      settlingRef.current = false;
    };
  }, [open]);
  return { composingRef, settlingRef };
}

async function waitForCompositionIdle(
  composingRef: { current: boolean },
  settlingRef: { current: boolean },
): Promise<boolean> {
  if (composingRef.current) return false;
  if (!settlingRef.current) return true;
  await Promise.resolve();
  return !composingRef.current && !settlingRef.current;
}

function scheduleWhenCompositionIdle(
  composingRef: { current: boolean },
  settlingRef: { current: boolean },
  callback: () => void,
) {
  if (composingRef.current) return;
  const run = () => {
    if (composingRef.current || settlingRef.current) return;
    callback();
  };
  if (settlingRef.current) {
    queueMicrotask(run);
    return;
  }
  run();
}

function resolveTitleSample(pattern: string, tr: Translate): string {
  if (!pattern) return "";
  try {
    scanTitlePattern(pattern);
    return previewTitleForInstant(
      pattern,
      tr("noteTemplates.titleSample"),
      new Date(),
      resolvedBrowserTimeZone(),
    ).title;
  } catch {
    return "";
  }
}

type PendingDestination =
  { kind: "close" } | { kind: "cancel" } | { kind: "new" } | { kind: "row"; id: string };

function visibleFocusTarget(element: HTMLElement | null): HTMLElement | null {
  return element && element.isConnected && element.getClientRects().length > 0 ? element : null;
}

function restoreDialogFocus(preferred: HTMLElement | null, previous: HTMLElement | null) {
  const target =
    visibleFocusTarget(preferred) ??
    visibleFocusTarget(previous) ??
    Array.from(
      document.querySelectorAll<HTMLElement>(
        ".nt-newpage-trigger, .doc-tab-add, .top [data-sidebar-toggle='true']",
      ),
    ).find((element) => element.getClientRects().length > 0) ??
    null;
  if (!target) return;
  window.requestAnimationFrame(() => {
    if (target.isConnected && target.getClientRects().length > 0) target.focus();
  });
}

export function templateErrorStatus(error: unknown): number {
  return error && typeof error === "object" && "status" in error
    ? Number((error as { status?: unknown }).status) || 0
    : 0;
}

export function templateErrorCode(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === "string" ? error : "";
}

export function templateErrorText(error: unknown, tr: Translate): string {
  const code = templateErrorCode(error);
  if ((TEMPLATE_ERROR_CODES as readonly string[]).includes(code)) {
    return tr(`noteTemplates.errors.${code}`);
  }
  const status = templateErrorStatus(error);
  if (status === 403) return tr("noteTemplates.errors.template_forbidden");
  if (status === 404) return tr("noteTemplates.errors.template_not_found");
  if (status === 409) return tr("noteTemplates.errors.template_changed");
  if (status === 413) return tr("noteTemplates.errors.template_too_large");
  if (status === 422) return tr("noteTemplates.errors.template_title_invalid");
  if (status === 429) return tr("noteTemplates.errors.template_rate_limited");
  if (status === 503 || status >= 500 || status === 400 || status === 0) {
    return tr("noteTemplates.errors.template_unavailable");
  }
  return tr("noteTemplates.genericError");
}

export function isAmbiguousTemplateError(error: unknown): boolean {
  const status = templateErrorStatus(error);
  return status === 0 || status >= 500;
}

function newEmptyFields(): NoteTemplateFields {
  return {
    name: "",
    description: "",
    title_pattern: "",
    body: "",
    icon: "",
    cover: "",
    properties: {},
    collection_ids: [],
  };
}

function cloneFields(fields: NoteTemplateFields): NoteTemplateFields {
  const properties: Record<string, unknown> = {};
  for (const key of Object.keys(fields.properties ?? {})) {
    const value = fields.properties[key];
    properties[key] = Array.isArray(value) ? value.map((item) => item) : value;
  }
  return {
    name: fields.name,
    description: fields.description,
    title_pattern: fields.title_pattern,
    body: fields.body,
    icon: fields.icon,
    cover: fields.cover,
    properties,
    collection_ids: [...(fields.collection_ids ?? [])],
  };
}

function fieldsKey(fields: NoteTemplateFields): string {
  const sortedProps: Record<string, unknown> = {};
  for (const key of Object.keys(fields.properties ?? {}).sort()) {
    sortedProps[key] = fields.properties[key];
  }
  return JSON.stringify({
    name: fields.name,
    description: fields.description,
    title_pattern: fields.title_pattern,
    body: fields.body,
    icon: fields.icon,
    cover: fields.cover,
    properties: sortedProps,
    collection_ids: [...(fields.collection_ids ?? [])].sort(),
  });
}

function detailToFields(detail: NoteTemplateDetail): NoteTemplateFields {
  return {
    name: detail.name,
    description: detail.description,
    title_pattern: detail.title_pattern,
    body: detail.body,
    icon: detail.icon,
    cover: detail.cover,
    properties: cloneFields({
      ...newEmptyFields(),
      properties: detail.properties ?? {},
    }).properties,
    collection_ids: [...(detail.collection_ids ?? [])].sort(),
  };
}

function bodyByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function propertyDefinitionIssue(def: PropertyDefinition | undefined): boolean {
  return !def;
}

/* ------------------------------- Form editor -------------------------------- */

interface CollectionsState {
  items: Collection[];
  loading: boolean;
  error: string | null;
  hasMore: boolean;
  nextOffset: number | null;
  loaded: boolean;
}

function TemplateFieldsEditor({
  fields,
  onPatch,
  bodyMode,
  onBodyChange,
  bodyPreview,
  documentKey,
  blocksRef,
  slashHostRef,
  api,
  notes,
  composingRef,
  definitions,
  definitionsLoading,
  definitionsError,
  collectionsClient,
  workspaceKey,
  seedCollections,
  readOnly,
  fieldErrors,
  coverOmitted,
  showCoverPhotoNotice,
}: {
  fields: NoteTemplateFields;
  onPatch: (patchValue: Partial<NoteTemplateFields>) => void;
  bodyMode: "edit" | "view" | "preview";
  onBodyChange?: (body: string) => void;
  bodyPreview?: { loading: boolean; html: string | null; error: string | null };
  documentKey: string;
  blocksRef?: React.Ref<TemplateBlocksHandle>;
  slashHostRef?: React.RefObject<HTMLElement | null>;
  api: WikiClient;
  notes: NoteSummary[];
  composingRef: { current: boolean };
  definitions: PropertyDefinition[];
  definitionsLoading: boolean;
  definitionsError: string | null;
  collectionsClient: CollectionsPort;
  workspaceKey: string;
  seedCollections?: ReadonlyMap<string, string>;
  readOnly: boolean;
  fieldErrors: Partial<Record<string, string>>;
  coverOmitted?: boolean;
  showCoverPhotoNotice?: boolean;
}) {
  const tr = useTranslate();
  const baseId = useId();
  const fallbackBlocksRef = useRef<TemplateBlocksHandle>(null);
  const resolvedBlocksRef = blocksRef ?? fallbackBlocksRef;
  const [collectionQuery, setCollectionQuery] = useState("");
  const [collections, setCollections] = useState<CollectionsState>({
    items: [],
    loading: false,
    error: null,
    hasMore: false,
    nextOffset: null,
    loaded: false,
  });
  const abortRef = useRef<AbortController | null>(null);
  const workspaceKeyRef = useRef(workspaceKey);
  workspaceKeyRef.current = workspaceKey;
  const [propertyErrors, setPropertyErrors] = useState<Record<string, string>>({});

  const loadCollections = useCallback(
    async (offset: number, append: boolean) => {
      const keyAtStart = workspaceKey;
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      setCollections((prev) => ({
        ...prev,
        loading: true,
        error: null,
        loaded: true,
      }));
      try {
        const res = await collectionsClient.list({
          limit: 50,
          offset,
          signal: ctrl.signal,
        });
        if (ctrl.signal.aborted || workspaceKeyRef.current !== keyAtStart) return;
        const page = Array.isArray(res.collections) ? res.collections : [];
        setCollections((prev) => {
          const merged = append ? [...prev.items] : [];
          const seen = new Set(merged.map((item) => item.id));
          for (const item of page) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              merged.push(item);
            }
          }
          return {
            items: merged,
            loading: false,
            error: null,
            hasMore: Boolean(res.has_more),
            nextOffset: res.next_offset ?? null,
            loaded: true,
          };
        });
      } catch (error) {
        if (ctrl.signal.aborted || workspaceKeyRef.current !== keyAtStart) return;
        setCollections((prev) => ({
          ...prev,
          loading: false,
          error: tr("noteTemplates.collectionsError"),
          loaded: true,
        }));
      }
    },
    [collectionsClient, tr, workspaceKey],
  );

  useEffect(() => {
    abortRef.current?.abort();
    setCollections({
      items: [],
      loading: false,
      error: null,
      hasMore: false,
      nextOffset: null,
      loaded: false,
    });
    setCollectionQuery("");
  }, [workspaceKey]);

  useEffect(() => {
    if (!collections.loaded && !collections.loading) {
      void loadCollections(0, false);
    }
  }, [collections.loaded, collections.loading, loadCollections]);

  useEffect(() => {
    return () => abortRef.current?.abort();
  }, []);

  const currentBody = fields.body;
  const bodyBytes = useMemo(() => bodyByteLength(currentBody), [currentBody]);
  const collectionNameById = useMemo(() => {
    const map = new Map<string, string>();
    if (seedCollections) for (const [id, name] of seedCollections) map.set(id, name);
    for (const item of collections.items) map.set(item.id, item.name);
    return map;
  }, [collections.items, seedCollections]);
  const selectedCollectionSet = useMemo(
    () => new Set(fields.collection_ids),
    [fields.collection_ids],
  );
  const visibleCollectionOptions = useMemo(() => {
    const q = collectionQuery.trim().toLowerCase();
    return collections.items.filter((item) => {
      if (selectedCollectionSet.has(item.id)) return false;
      if (!q) return true;
      return item.name.toLowerCase().includes(q) || item.id.toLowerCase().includes(q);
    });
  }, [collectionQuery, collections.items, selectedCollectionSet]);

  function patch(patchValue: Partial<NoteTemplateFields>) {
    onPatch(patchValue);
  }

  function toggleCollection(id: string) {
    if (readOnly) return;
    if (fields.collection_ids.includes(id)) {
      patch({ collection_ids: fields.collection_ids.filter((item) => item !== id) });
      return;
    }
    if (fields.collection_ids.length >= MAX_TEMPLATE_COLLECTIONS) return;
    patch({ collection_ids: [...fields.collection_ids, id].sort() });
  }

  function setPropertyValue(id: string, value: unknown) {
    const next = { ...fields.properties };
    next[id] = value;
    const nextErrors = { ...propertyErrors };
    delete nextErrors[id];
    setPropertyErrors(nextErrors);
    patch({ properties: next });
  }

  function removeProperty(id: string) {
    const next = { ...fields.properties };
    delete next[id];
    const nextErrors = { ...propertyErrors };
    delete nextErrors[id];
    setPropertyErrors(nextErrors);
    patch({ properties: next });
  }

  const propertyIds = useMemo(() => Object.keys(fields.properties), [fields.properties]);
  const definitionsById = useMemo(
    () => new Map(definitions.map((def) => [def.id, def])),
    [definitions],
  );
  const addableDefinitions = definitions.filter((def) => !(def.id in fields.properties));
  const bodyHintId = `${baseId}-body-hint`;
  const bodyErrorId = `${baseId}-body-error`;
  const bodyDismissComposition = (event: React.KeyboardEvent) => {
    if (event.key === "Enter" && (isComposing(event) || composingRef.current)) {
      event.preventDefault();
    }
  };

  return (
    <div className="nt-form">
      <label className="nt-field">
        <span>{tr("noteTemplates.nameLabel")}</span>
        <input
          id={`${baseId}-name`}
          className="field nt-input"
          data-nt-field="name"
          required
          readOnly={readOnly}
          aria-label={tr("noteTemplates.nameLabel")}
          aria-invalid={fieldErrors.name ? true : undefined}
          placeholder={tr("noteTemplates.namePlaceholder")}
          value={fields.name}
          onChange={(e) => patch({ name: e.target.value })}
          onKeyDown={bodyDismissComposition}
        />
        <span className="nt-hint">
          {fields.name.length}/{MAX_TEMPLATE_NAME}
        </span>
        {fieldErrors.name && (
          <span className="nt-field-error" role="alert">
            {fieldErrors.name}
          </span>
        )}
      </label>

      <label className="nt-field">
        <span>{tr("noteTemplates.descriptionLabel")}</span>
        <input
          className="field nt-input"
          data-nt-field="description"
          readOnly={readOnly}
          aria-label={tr("noteTemplates.descriptionLabel")}
          aria-invalid={fieldErrors.description ? true : undefined}
          placeholder={tr("noteTemplates.descriptionPlaceholder")}
          value={fields.description}
          onChange={(e) => patch({ description: e.target.value })}
          onKeyDown={bodyDismissComposition}
        />
        <span className="nt-hint">
          {fields.description.length}/{MAX_TEMPLATE_DESCRIPTION}
        </span>
        {fieldErrors.description && (
          <span className="nt-field-error" role="alert">
            {fieldErrors.description}
          </span>
        )}
      </label>

      <label className="nt-field">
        <span>{tr("noteTemplates.titlePatternLabel")}</span>
        <input
          className="field nt-input"
          data-nt-field="title_pattern"
          readOnly={readOnly}
          aria-label={tr("noteTemplates.titlePatternLabel")}
          aria-invalid={fieldErrors.title_pattern ? true : undefined}
          placeholder={tr("noteTemplates.titlePatternPlaceholder")}
          value={fields.title_pattern}
          onChange={(e) => patch({ title_pattern: e.target.value })}
          onKeyDown={bodyDismissComposition}
        />
        {fieldErrors.title_pattern && (
          <span className="nt-field-error" role="alert">
            {fieldErrors.title_pattern}
          </span>
        )}
      </label>

      <div
        className="nt-field nt-body-field"
        data-nt-field="body"
        role="group"
        aria-labelledby={`${baseId}-body-label`}
        aria-describedby={fieldErrors.body ? `${bodyHintId} ${bodyErrorId}` : bodyHintId}
        aria-invalid={fieldErrors.body ? true : undefined}
      >
        <span id={`${baseId}-body-label`}>{tr("noteTemplates.bodyLabel")}</span>
        {bodyMode === "edit" && (
          <div className="nt-body-slot" data-readonly={readOnly ? "true" : undefined}>
            <ContinuousBlocks
              key={documentKey}
              documentKey={documentKey}
              raw={currentBody}
              setRaw={(next) => {
                onBodyChange?.(next);
              }}
              api={api}
              readOnly={readOnly}
              notes={notes}
              embeddedRef={resolvedBlocksRef}
              slashHostRef={slashHostRef}
            />
          </div>
        )}
        {bodyMode === "view" && (
          <div className="nt-body-slot nt-body-slot-readonly" data-readonly="true">
            <ContinuousBlocks
              key={documentKey}
              documentKey={documentKey}
              raw={currentBody}
              setRaw={() => {}}
              api={api}
              readOnly
              notes={notes}
              embeddedRef={resolvedBlocksRef}
            />
          </div>
        )}
        {bodyMode === "preview" && (
          <div className="nt-body-preview" aria-busy={bodyPreview?.loading || undefined}>
            {bodyPreview?.loading && (
              <p className="nt-hint" role="status">
                {tr("noteTemplates.previewLoading")}
              </p>
            )}
            {bodyPreview?.error && (
              <div className="nt-inline-error" role="alert">
                <span>{bodyPreview.error}</span>
              </div>
            )}
            {bodyPreview?.html !== null &&
              bodyPreview?.html !== undefined &&
              bodyPreview.html.trim() === "" && (
                <p className="nt-hint">{tr("noteTemplates.previewEmpty")}</p>
              )}
            {bodyPreview?.html !== null && bodyPreview?.html !== undefined && (
              <div
                className="nt-preview-rendered m3-preview"
                onClickCapture={blockEmbeddedLinks}
                onAuxClickCapture={blockEmbeddedLinks}
                dangerouslySetInnerHTML={{ __html: bodyPreview.html }}
              />
            )}
            {bodyPreview?.error && (
              <pre className="nt-source" dir="ltr">
                <bdi>{fields.body}</bdi>
              </pre>
            )}
          </div>
        )}
        <span className="nt-hint" id={bodyHintId} data-nt-body-bytes={bodyBytes}>
          {tr("noteTemplates.bodyBytes", { count: bodyBytes })}
          {bodyBytes > MAX_TEMPLATE_BODY_BYTES ? ` · ${tr("noteTemplates.tooLargeBody")}` : ""}
        </span>
        {fieldErrors.body && (
          <span className="nt-field-error" id={bodyErrorId} role="alert">
            {fieldErrors.body}
          </span>
        )}
      </div>

      <div className="nt-field-row">
        <label className="nt-field">
          <span>{tr("noteTemplates.iconLabel")}</span>
          <span className="nt-icon-input">
            <span className="nt-icon-preview" aria-label={tr("noteTemplates.iconPreviewLabel")}>
              <ContentIcon value={fields.icon} />
            </span>
            <input
              className="field nt-input"
              data-nt-field="icon"
              readOnly={readOnly}
              aria-label={tr("noteTemplates.iconLabel")}
              aria-invalid={fieldErrors.icon ? true : undefined}
              placeholder={tr("noteTemplates.iconPlaceholder")}
              value={fields.icon}
              onChange={(e) => patch({ icon: e.target.value })}
              onKeyDown={bodyDismissComposition}
            />
          </span>
          <span className="nt-hint">
            {fields.icon.length}/{MAX_TEMPLATE_ICON}
          </span>
          {fieldErrors.icon && (
            <span className="nt-field-error" role="alert">
              {fieldErrors.icon}
            </span>
          )}
        </label>
      </div>

      <fieldset className="nt-field nt-cover-fieldset">
        <legend>{tr("noteTemplates.coverLabel")}</legend>
        <div
          className="nt-cover-grid"
          role="group"
          aria-label={tr("noteTemplates.coverPresetsLabel")}
        >
          <button
            type="button"
            className="nt-cover-option nt-cover-none"
            aria-pressed={fields.cover === ""}
            disabled={readOnly}
            onClick={() => patch({ cover: "" })}
          >
            <span className="nt-cover-swatch nt-cover-swatch-empty" aria-hidden="true" />
            <span>{tr("noteTemplates.coverNone")}</span>
          </button>
          {COVER_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="nt-cover-option"
              aria-pressed={fields.cover === preset.id}
              disabled={readOnly}
              onClick={() => patch({ cover: preset.id })}
            >
              <span
                className="nt-cover-swatch"
                style={{ background: preset.bg }}
                aria-hidden="true"
              />
              <span>{tr(COVER_PRESET_LABEL_KEYS[preset.id])}</span>
            </button>
          ))}
        </div>
        {showCoverPhotoNotice && coverOmitted && (
          <span className="nt-warning" role="note">
            <Icon name="warn" /> <span>{tr("noteTemplates.saveAsPhotoWarning")}</span>
          </span>
        )}
        {isCoverHandle(fields.cover) && (
          <span className="nt-field-error" role="alert">
            {tr("noteTemplates.coverPhotoUnsupported")}
          </span>
        )}
        {fieldErrors.cover && (
          <span className="nt-field-error" role="alert">
            {fieldErrors.cover}
          </span>
        )}
      </fieldset>

      <section className="nt-field nt-section" aria-label={tr("noteTemplates.propertiesLabel")}>
        <div className="nt-section-head">
          <span>{tr("noteTemplates.propertiesLabel")}</span>
          <span className="nt-hint">
            {propertyIds.length}/{MAX_TEMPLATE_PROPERTIES}
          </span>
        </div>
        {definitionsLoading && (
          <p className="nt-hint" role="status">
            {tr("noteTemplates.collectionsLoading")}
          </p>
        )}
        {definitionsError && (
          <p className="nt-field-error" role="alert">
            {definitionsError}
          </p>
        )}
        {propertyIds.length === 0 && <p className="nt-hint">{tr("noteTemplates.noProperties")}</p>}
        <ul className="nt-property-list">
          {propertyIds.map((id) => {
            const def = definitionsById.get(id);
            if (!def) {
              return (
                <li key={id} className="nt-property-row nt-property-invalid">
                  <div className="nt-property-missing">
                    <span>{tr("noteTemplates.propertiesMissingDefinition")}</span>{" "}
                    <code className="nt-token">{id}</code>
                  </div>
                  {!readOnly && (
                    <button
                      type="button"
                      className="btn line nt-remove-property"
                      aria-label={`${tr("noteTemplates.removeInvalidProperty")} ${id}`}
                      onClick={() => removeProperty(id)}
                    >
                      {tr("noteTemplates.removeInvalidProperty")}
                    </button>
                  )}
                </li>
              );
            }
            const value = fields.properties[id];
            const errorKey = propertyErrors[id];
            return (
              <li key={id} className="nt-property-row">
                <div className="nt-property-label">
                  <span>{def.name}</span>
                  <code className="nt-token">{id}</code>
                </div>
                <div className="nt-property-control">
                  <PropertyField
                    def={def}
                    value={value}
                    canEdit={!readOnly}
                    blocked={false}
                    saving={false}
                    invalid={Boolean(errorKey)}
                    onChange={(next) => setPropertyValue(id, next)}
                    onCommit={() => {}}
                    onChangeCommit={(next) => setPropertyValue(id, next)}
                    onRevert={() => setPropertyValue(id, value)}
                    onError={(message) => {
                      if (message) {
                        setPropertyErrors((prev) => ({ ...prev, [id]: message }));
                      }
                    }}
                  />
                </div>
                {!readOnly && (
                  <button
                    type="button"
                    className="btn line nt-remove-property"
                    aria-label={tr("noteTemplates.removeProperty", { name: def.name })}
                    onClick={() => removeProperty(id)}
                  >
                    <Icon name="x" />
                  </button>
                )}
                {propertyDefinitionIssue(def) || errorKey ? (
                  <span className="nt-field-error" role="alert">
                    {tr("noteTemplates.propertyInvalid")}
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
        {!readOnly && !definitionsLoading && addableDefinitions.length > 0 && (
          <Menu.Root>
            <Menu.Trigger asChild>
              <button type="button" className="btn line nt-add-property">
                <Icon name="plus" /> {tr("noteTemplates.addPropertyDefault")}
              </button>
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Content className="pop nt-property-menu" align="start">
                {addableDefinitions.map((def) => (
                  <Menu.Item
                    key={def.id}
                    className="it nt-property-menu-item"
                    onSelect={() => {
                      const initialValue =
                        def.type === "checkbox" ? false : def.type === "multi_select" ? [] : "";
                      setPropertyValue(def.id, initialValue);
                    }}
                  >
                    <span>{def.name}</span>
                    <code className="nt-token">{def.id}</code>
                  </Menu.Item>
                ))}
              </Menu.Content>
            </Menu.Portal>
          </Menu.Root>
        )}
        {fieldErrors.properties && (
          <span className="nt-field-error" role="alert">
            {fieldErrors.properties}
          </span>
        )}
      </section>

      <section className="nt-field nt-section" aria-label={tr("noteTemplates.collectionsHeading")}>
        <div className="nt-section-head">
          <span>{tr("noteTemplates.collectionsHeading")}</span>
          <span className="nt-hint">
            {fields.collection_ids.length}/{MAX_TEMPLATE_COLLECTIONS}
          </span>
        </div>
        <p className="nt-hint">{tr("noteTemplates.collectionsHint")}</p>
        {fields.collection_ids.length > 0 && (
          <div className="nt-chip-list" aria-label={tr("noteTemplates.collectionsSelected")}>
            {fields.collection_ids.map((cid) => {
              const name = collectionNameById.get(cid);
              const label = name || tr("noteTemplates.collectionsUnavailableChip");
              return (
                <span key={cid} className="nt-collection-chip">
                  <span className="nt-collection-chip-name">{label}</span>
                  {!readOnly && (
                    <button
                      type="button"
                      className="nt-chip-remove"
                      aria-label={tr("noteTemplates.collectionsRemove", { name: label })}
                      onClick={() => toggleCollection(cid)}
                    >
                      <Icon name="x" />
                    </button>
                  )}
                </span>
              );
            })}
          </div>
        )}
        {!readOnly && (
          <>
            <input
              className="field nt-collection-search"
              type="search"
              aria-label={tr("noteTemplates.collectionsSearch")}
              placeholder={tr("noteTemplates.collectionsSearch")}
              value={collectionQuery}
              onChange={(e) => setCollectionQuery(e.target.value)}
            />
            {collections.loading && collections.items.length === 0 && (
              <p className="nt-hint" role="status">
                {tr("noteTemplates.collectionsLoading")}
              </p>
            )}
            {collections.error && (
              <div className="nt-inline-error" role="alert">
                <span>{collections.error}</span>
                <button
                  type="button"
                  className="btn line"
                  onClick={() => void loadCollections(0, false)}
                >
                  {tr("noteTemplates.retry")}
                </button>
              </div>
            )}
            {!collections.loading &&
              !collections.error &&
              collections.loaded &&
              visibleCollectionOptions.length === 0 && (
                <p className="nt-hint">
                  {collections.items.length === 0
                    ? tr("noteTemplates.collectionsEmpty")
                    : tr("noteTemplates.collectionsNoMatches")}
                </p>
              )}
            {visibleCollectionOptions.length > 0 && (
              <ul className="nt-collection-options">
                {visibleCollectionOptions.map((col) => (
                  <li key={col.id}>
                    <button
                      type="button"
                      className="nt-collection-option"
                      onClick={() => toggleCollection(col.id)}
                      disabled={fields.collection_ids.length >= MAX_TEMPLATE_COLLECTIONS}
                    >
                      <span className="nt-collection-option-icon">
                        <ContentIcon value={col.icon} fallback="table" />
                      </span>
                      <span>{col.name}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {collections.hasMore && (
              <button
                type="button"
                className="btn line nt-collections-more"
                disabled={collections.loading}
                onClick={() =>
                  void loadCollections(collections.nextOffset ?? collections.items.length, true)
                }
              >
                {tr("noteTemplates.collectionsLoadMore")}
              </button>
            )}
          </>
        )}
        {fields.collection_ids.length > MAX_TEMPLATE_COLLECTIONS && (
          <span className="nt-field-error" role="alert">
            {tr("noteTemplates.tooManyCollections", { max: MAX_TEMPLATE_COLLECTIONS })}
          </span>
        )}
        {fieldErrors.collection_ids && (
          <span className="nt-field-error" role="alert">
            {fieldErrors.collection_ids}
          </span>
        )}
      </section>
    </div>
  );
}

/* ------------------------------ Manager dialog ------------------------------ */

type FormMode = "view" | "new" | "edit";

interface PendingRequestState {
  key: string;
  requestId: string;
}

export function TemplateManager({
  open,
  onOpenChange,
  client,
  propertiesClient,
  collectionsClient,
  api,
  notes,
  workspaceKey,
  canManage,
  initialTemplateId,
  refreshToken,
  onNotify,
  onChanged,
  returnFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  client: NoteTemplatesPort;
  propertiesClient: PropertiesPort;
  collectionsClient: CollectionsPort;
  api: WikiClient;
  notes: NoteSummary[];
  workspaceKey: string;
  canManage: boolean;
  initialTemplateId?: string | null;
  refreshToken?: number;
  onNotify: (message: string, action?: { label: string; run: () => void }) => void;
  onChanged?: () => void;
  returnFocus?: HTMLElement | null;
}) {
  const tr = useTranslate();
  const baseId = useId();
  const { composingRef, settlingRef } = useDialogComposition(open);
  const [listState, setListState] = useState<
    | { state: "idle" | "loading" }
    | { state: "error" }
    | { state: "ready"; data: NoteTemplateListResponse }
  >({ state: "idle" });
  const listSeqRef = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);
  const detailAbortRef = useRef<AbortController | null>(null);
  const detailSeqRef = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);
  const previewSeqRef = useRef(0);
  const workspaceKeyRef = useRef(workspaceKey);
  workspaceKeyRef.current = workspaceKey;
  const aliveRef = useRef(true);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const openRef = useRef(open);
  openRef.current = open;
  const returnFocusRef = useRef<HTMLElement | null>(returnFocus ?? null);
  returnFocusRef.current = returnFocus ?? null;
  const blocksRef = useRef<TemplateBlocksHandle>(null);
  const viewBlocksRef = useRef<TemplateBlocksHandle>(null);
  const slashHostRef = useRef<HTMLDivElement>(null);
  const sessionSeqRef = useRef(0);
  const [sessionCounter, setSessionCounter] = useState(0);
  const fieldsRef = useRef<NoteTemplateFields>(newEmptyFields());

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<NoteTemplateDetail | null>(null);
  const [detailState, setDetailState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [mode, setMode] = useState<FormMode>("view");
  const [fields, setFieldsState] = useState<NoteTemplateFields>(() => newEmptyFields());
  const [baselineKey, setBaselineKeyState] = useState<string>(() => fieldsKey(newEmptyFields()));
  const baselineKeyRef = useRef(baselineKey);
  const [formErrors, setFormErrors] = useState<Partial<Record<string, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const pendingRequestRef = useRef<PendingRequestState | null>(null);
  const [ambiguousError, setAmbiguousError] = useState(false);
  const [staleState, setStaleState] = useState<{ kind: "changed" | "dependencies" } | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [duplicateOpen, setDuplicateOpen] = useState(false);
  const [duplicateName, setDuplicateName] = useState("");
  const [closeConfirm, setCloseConfirm] = useState(false);
  const [pendingDestination, setPendingDestination] = useState<PendingDestination | null>(null);
  const [pane, setPane] = useState<"list" | "detail">("list");
  const [definitions, setDefinitions] = useState<PropertyDefinition[]>([]);
  const [definitionsLoading, setDefinitionsLoading] = useState(false);
  const [definitionsError, setDefinitionsError] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewState, setPreviewState] = useState<{
    loading: boolean;
    html: string | null;
    error: string | null;
    titleSample: string;
    source: string;
  }>({ loading: false, html: null, error: null, titleSample: "", source: "" });
  const [repairRemoveUnavailable, setRepairRemoveUnavailable] = useState(false);
  const initialTemplateIdRef = useRef(initialTemplateId ?? null);
  initialTemplateIdRef.current = initialTemplateId ?? null;
  const baselineBodyRef = useRef("");
  const lastEditorFocusRef = useRef<HTMLElement | null>(null);

  const advanceSession = useCallback(() => {
    const next = sessionSeqRef.current + 1;
    sessionSeqRef.current = next;
    setSessionCounter(next);
    return next;
  }, []);

  function setFieldsSync(next: NoteTemplateFields) {
    fieldsRef.current = next;
    setFieldsState(next);
  }

  function setBaselineKeySync(next: string) {
    baselineKeyRef.current = next;
    setBaselineKeyState(next);
  }

  function resetPreviewState() {
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    previewSeqRef.current += 1;
    setPreviewOpen(false);
    setPreviewState({ loading: false, html: null, error: null, titleSample: "", source: "" });
  }

  function invalidatePreview() {
    resetPreviewState();
  }

  function patchFields(partial: Partial<NoteTemplateFields>) {
    const prev = fieldsRef.current;
    const next: NoteTemplateFields = {
      ...prev,
      ...partial,
      properties: partial.properties ? { ...partial.properties } : { ...prev.properties },
      collection_ids: partial.collection_ids
        ? [...partial.collection_ids]
        : [...prev.collection_ids],
    };
    fieldsRef.current = next;
    setFieldsState(next);
    setFormError(null);
    setAmbiguousError(false);
    invalidatePreview();
  }

  function updateBody(body: string) {
    if (fieldsRef.current.body === body) return;
    fieldsRef.current = { ...fieldsRef.current, body };
    setFieldsState((current) => ({ ...current, body }));
    setFormError(null);
    setAmbiguousError(false);
    invalidatePreview();
  }

  function readFieldsSnapshot(): NoteTemplateFields | null {
    if (composingRef.current || settlingRef.current) return null;
    const previous = fieldsRef.current;
    let body = previous.body;
    if (mode === "new" || mode === "edit") {
      const handle = blocksRef.current;
      if (handle) {
        const snap = handle.snapshot();
        if ("blocked" in snap) return null;
        body = snap.touched ? snap.body : baselineBodyRef.current;
      } else {
        body = baselineBodyRef.current;
      }
    }
    return { ...previous, body };
  }

  function takeSnapshotSync(): NoteTemplateFields | null {
    if (composingRef.current || settlingRef.current) return null;
    return readFieldsSnapshot();
  }

  async function captureSnapshot(session: number): Promise<NoteTemplateFields | null> {
    if (composingRef.current) return null;
    let snapshot = takeSnapshotSync();
    if (snapshot) return snapshot;
    if (composingRef.current) return null;
    await Promise.resolve();
    if (composingRef.current || settlingRef.current) return null;
    if (session !== sessionSeqRef.current) return null;
    snapshot = readFieldsSnapshot();
    return snapshot;
  }

  const documentKey = `template/${workspaceKey}/${
    mode === "new" ? "new" : (selectedId ?? "detail")
  }/${detail?.rev ?? 0}/${mode}/${sessionCounter}`;

  const canManageEffective =
    canManage && listState.state === "ready" ? listState.data.can_manage : false;
  const canCreateRoot =
    canManage && listState.state === "ready" ? listState.data.can_create_root : false;

  const abortAll = useCallback(() => {
    listAbortRef.current?.abort();
    listAbortRef.current = null;
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    detailSeqRef.current += 1;
    previewSeqRef.current += 1;
  }, []);

  const loadList = useCallback(
    async (selectId?: string | null) => {
      const keyAtStart = workspaceKey;
      const seq = ++listSeqRef.current;
      listAbortRef.current?.abort();
      const ctrl = new AbortController();
      listAbortRef.current = ctrl;
      setListState({ state: "loading" });
      try {
        const data = await client.list(ctrl.signal);
        if (ctrl.signal.aborted || !aliveRef.current || workspaceKeyRef.current !== keyAtStart) {
          return;
        }
        if (!data || !Array.isArray(data.templates)) {
          setListState({ state: "error" });
          return;
        }
        setListState({ state: "ready", data });
        const wanted = selectId ?? initialTemplateIdRef.current;
        if (wanted && data.templates.some((item) => item.id === wanted)) {
          setSelectedId(wanted);
          setPane("detail");
        }
      } catch (error) {
        if (ctrl.signal.aborted || !aliveRef.current || workspaceKeyRef.current !== keyAtStart) {
          return;
        }
        setListState({ state: "error" });
      }
    },
    [client, workspaceKey],
  );

  const loadDetail = useCallback(
    async (id: string, resetForm = true) => {
      const keyAtStart = workspaceKey;
      const seq = ++detailSeqRef.current;
      detailAbortRef.current?.abort();
      const ctrl = new AbortController();
      detailAbortRef.current = ctrl;
      const sessionAtStart = resetForm ? advanceSession() : sessionSeqRef.current;
      if (resetForm) {
        previewAbortRef.current?.abort();
        previewAbortRef.current = null;
        previewSeqRef.current += 1;
        setPreviewOpen(false);
        setPreviewState({ loading: false, html: null, error: null, titleSample: "", source: "" });
      }
      setDetailState("loading");
      setFormError(null);
      setFormErrors({});
      setStaleState(null);
      setAmbiguousError(false);
      try {
        const fresh = await client.get(id, ctrl.signal);
        if (ctrl.signal.aborted || !aliveRef.current || workspaceKeyRef.current !== keyAtStart) {
          return;
        }
        if (seq !== detailSeqRef.current || sessionAtStart !== sessionSeqRef.current) return;
        if (!fresh || fresh.id !== id) {
          setDetail(null);
          setDetailState("error");
          return;
        }
        setDetail(fresh);
        setDetailState("ready");
        setSelectedId(id);
        setPane("detail");
        if (resetForm) {
          const next = detailToFields(fresh);
          fieldsRef.current = next;
          setFieldsState(next);
          baselineBodyRef.current = fresh.body;
          baselineKeyRef.current = fieldsKey(next);
          setBaselineKeyState(baselineKeyRef.current);
          setMode("view");
          setDeleteConfirm(false);
          setDuplicateOpen(false);
          setCloseConfirm(false);
          setPendingDestination(null);
          setRepairRemoveUnavailable(false);
        }
      } catch (error) {
        if (ctrl.signal.aborted || !aliveRef.current || workspaceKeyRef.current !== keyAtStart) {
          return;
        }
        if (seq !== detailSeqRef.current || sessionAtStart !== sessionSeqRef.current) return;
        setDetailState("error");
      }
    },
    [client, workspaceKey, advanceSession],
  );

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      abortAll();
    };
  }, [abortAll]);

  useEffect(() => {
    if (!open) {
      abortAll();
      setCloseConfirm(false);
      setPendingDestination(null);
      setBusy(false);
      busyRef.current = false;
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        restoreDialogFocus(returnFocusRef.current, previousFocusRef.current);
      }
      return;
    }
    wasOpenRef.current = true;
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    lastEditorFocusRef.current = null;
    advanceSession();
    setSelectedId(null);
    setDetail(null);
    setDetailState("idle");
    setMode("view");
    setPane("list");
    const empty = newEmptyFields();
    fieldsRef.current = empty;
    setFieldsState(empty);
    baselineBodyRef.current = "";
    baselineKeyRef.current = fieldsKey(empty);
    setBaselineKeyState(baselineKeyRef.current);
    setFormError(null);
    setFormErrors({});
    setStaleState(null);
    setDeleteConfirm(false);
    setDuplicateOpen(false);
    setCloseConfirm(false);
    setPendingDestination(null);
    setPreviewOpen(false);
    setPreviewState({ loading: false, html: null, error: null, titleSample: "", source: "" });
    pendingRequestRef.current = null;
    void loadList();
    setDefinitionsLoading(true);
    setDefinitionsError(null);
    void propertiesClient
      .list()
      .then((list) => {
        if (!aliveRef.current || workspaceKeyRef.current !== workspaceKey) return;
        setDefinitions(Array.isArray(list) ? list : []);
      })
      .catch(() => {
        if (!aliveRef.current || workspaceKeyRef.current !== workspaceKey) return;
        setDefinitionsError(tr("noteTemplates.propertyInvalid"));
      })
      .finally(() => {
        if (!aliveRef.current || workspaceKeyRef.current !== workspaceKey) return;
        setDefinitionsLoading(false);
      });
  }, [open, workspaceKey, loadList, propertiesClient, abortAll, tr, advanceSession]);

  useEffect(() => {
    abortAll();
    advanceSession();
    setListState({ state: "idle" });
    setDetail(null);
    setDetailState("idle");
    setSelectedId(null);
    setMode("view");
    const empty = newEmptyFields();
    fieldsRef.current = empty;
    setFieldsState(empty);
    baselineBodyRef.current = "";
    baselineKeyRef.current = fieldsKey(empty);
    setBaselineKeyState(baselineKeyRef.current);
    setFormErrors({});
    setFormError(null);
    setStaleState(null);
    setDeleteConfirm(false);
    setDuplicateOpen(false);
    setCloseConfirm(false);
    setPendingDestination(null);
    setPane("list");
    setDefinitions([]);
    setDefinitionsError(null);
    setPreviewOpen(false);
    setPreviewState({ loading: false, html: null, error: null, titleSample: "", source: "" });
    setRepairRemoveUnavailable(false);
    pendingRequestRef.current = null;
  }, [workspaceKey, abortAll, advanceSession]);

  useEffect(() => {
    if (!open || !refreshToken) return;
    void loadList(selectedId ?? initialTemplateIdRef.current ?? undefined);
    if (selectedId && mode === "view") void loadDetail(selectedId, true);
  }, [open, refreshToken, loadList, loadDetail, selectedId, mode]);

  function resetToNewForm() {
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    detailSeqRef.current += 1;
    resetPreviewState();
    advanceSession();
    const next = newEmptyFields();
    fieldsRef.current = next;
    setFieldsState(next);
    baselineBodyRef.current = "";
    baselineKeyRef.current = fieldsKey(next);
    setBaselineKeyState(baselineKeyRef.current);
    setFormErrors({});
    setFormError(null);
    setStaleState(null);
    setAmbiguousError(false);
    setDeleteConfirm(false);
    setDuplicateOpen(false);
    setCloseConfirm(false);
    setPendingDestination(null);
    setRepairRemoveUnavailable(false);
    pendingRequestRef.current = null;
    setMode("new");
    setPane("detail");
  }

  function startEdit() {
    if (!detail || !canManageEffective) return;
    resetPreviewState();
    advanceSession();
    const next = detailToFields(detail);
    fieldsRef.current = next;
    setFieldsState(next);
    baselineBodyRef.current = detail.body;
    baselineKeyRef.current = fieldsKey(next);
    setBaselineKeyState(baselineKeyRef.current);
    setFormErrors({});
    setFormError(null);
    setStaleState(null);
    setAmbiguousError(false);
    setRepairRemoveUnavailable(false);
    setCloseConfirm(false);
    setPendingDestination(null);
    setMode("edit");
  }

  function cancelEditing() {
    resetPreviewState();
    pendingRequestRef.current = null;
    advanceSession();
    setCloseConfirm(false);
    setPendingDestination(null);
    setFormErrors({});
    setFormError(null);
    setStaleState(null);
    setAmbiguousError(false);
    setRepairRemoveUnavailable(false);
    if (detail) {
      const next = detailToFields(detail);
      fieldsRef.current = next;
      setFieldsState(next);
      baselineBodyRef.current = detail.body;
      baselineKeyRef.current = fieldsKey(next);
      setBaselineKeyState(baselineKeyRef.current);
      setMode("view");
      setPane("detail");
    } else {
      const empty = newEmptyFields();
      fieldsRef.current = empty;
      setFieldsState(empty);
      baselineBodyRef.current = "";
      baselineKeyRef.current = fieldsKey(empty);
      setBaselineKeyState(baselineKeyRef.current);
      setMode("view");
      setPane("list");
    }
  }

  function executeDestination(destination: PendingDestination) {
    setCloseConfirm(false);
    setPendingDestination(null);
    if (destination.kind === "close") {
      pendingRequestRef.current = null;
      onOpenChange(false);
      return;
    }
    if (destination.kind === "cancel") {
      cancelEditing();
      return;
    }
    if (destination.kind === "new") {
      resetToNewForm();
      return;
    }
    setSelectedId(destination.id);
    setPane("detail");
    setMode("view");
    void loadDetail(destination.id, true);
  }

  function decideDestination(destination: PendingDestination, snapshot: NoteTemplateFields) {
    if (!openRef.current) return;
    if (mode !== "view" && fieldsKey(snapshot) !== baselineKeyRef.current) {
      setPendingDestination(destination);
      setCloseConfirm(true);
      return;
    }
    executeDestination(destination);
  }

  function guardDestination(destination: PendingDestination) {
    const session = sessionSeqRef.current;
    if (composingRef.current) return;
    const decide = () => {
      if (!openRef.current || session !== sessionSeqRef.current) return;
      const snapshot = readFieldsSnapshot();
      if (!snapshot) return;
      if (!openRef.current || session !== sessionSeqRef.current) return;
      decideDestination(destination, snapshot);
    };
    if (settlingRef.current) {
      queueMicrotask(decide);
      return;
    }
    decide();
  }

  function requestClose() {
    guardDestination({ kind: "close" });
  }

  function handleOpenChange(next: boolean) {
    if (next) {
      onOpenChange(true);
      return;
    }
    guardDestination({ kind: "close" });
  }

  function keepEditing() {
    setCloseConfirm(false);
    setPendingDestination(null);
    if (mode === "new" || mode === "edit") setPane("detail");
    const restore = () => {
      const last = lastEditorFocusRef.current;
      const dialog = document.querySelector<HTMLElement>(".nt-dialog");
      const editor =
        dialog?.querySelector<HTMLElement>(
          '.nt-editor [data-nt-field="body"] .milkdown [contenteditable="true"]',
        ) ??
        dialog?.querySelector<HTMLElement>(".nt-editor [data-nt-field=body] .milkdown .editor");
      const target =
        last &&
        last.isConnected &&
        last.getClientRects().length > 0 &&
        last !== dialog &&
        !last.closest(".nt-close-confirm")
          ? last
          : editor;
      target?.focus?.();
    };
    restore();
    window.requestAnimationFrame(restore);
  }

  function handleEscapeKeyDown(e: KeyboardEvent) {
    if (e.defaultPrevented) return;
    if (isComposing(e as never) || composingRef.current) {
      e.preventDefault();
      return;
    }
    if (settlingRef.current) {
      e.preventDefault();
      const session = sessionSeqRef.current;
      queueMicrotask(() => {
        if (!openRef.current || session !== sessionSeqRef.current) return;
        const snapshot = readFieldsSnapshot();
        if (!snapshot) return;
        decideDestination({ kind: "close" }, snapshot);
      });
      return;
    }
    if (closeConfirm) {
      e.preventDefault();
      setCloseConfirm(false);
      setPendingDestination(null);
      return;
    }
    if (mode === "view") return;
    const snapshot = readFieldsSnapshot();
    if (!snapshot) {
      e.preventDefault();
      return;
    }
    if (fieldsKey(snapshot) !== baselineKeyRef.current) {
      e.preventDefault();
      setPendingDestination({ kind: "close" });
      setCloseConfirm(true);
    }
  }

  function handleValidationError(error: unknown) {
    const code = templateErrorCode(error);
    if (
      error instanceof TemplateRuleError ||
      (TEMPLATE_ERROR_CODES as readonly string[]).includes(code)
    ) {
      setFormError(templateErrorText(error, tr));
      return;
    }
    setFormError(tr("noteTemplates.genericError"));
  }

  function buildIntentKey(operation: string, extra: string): string {
    return `${operation}:${workspaceKey}:${extra}`;
  }

  async function saveForm(options: { removeUnavailable?: boolean } = {}) {
    if (busyRef.current) return;
    if (!canManageEffective) {
      setFormError(tr("noteTemplates.errors.template_forbidden"));
      return;
    }
    if (mode !== "new" && mode !== "edit") return;
    const session = sessionSeqRef.current;
    if (composingRef.current) return;
    let snapshot = takeSnapshotSync();
    if (!snapshot) snapshot = await captureSnapshot(session);
    if (!snapshot) return;
    if (busyRef.current || session !== sessionSeqRef.current) return;
    if (composingRef.current || settlingRef.current) return;
    if (mode !== "new" && mode !== "edit") return;
    let canonical: NoteTemplateFields;
    try {
      canonical = validateTemplateFields(snapshot, definitions);
    } catch (error) {
      setFormError(templateErrorText(error, tr));
      return;
    }
    const removeUnavailable = Boolean(options.removeUnavailable);
    const revision = mode === "edit" ? (detail?.rev ?? 0) : 0;
    if (mode === "edit" && (!detail || revision < 1)) return;
    const intentKey = buildIntentKey(
      mode === "new" ? "create" : "update",
      `${mode === "edit" ? (selectedId ?? "") : ""}:${revision}:${removeUnavailable ? "remove" : "keep"}:${fieldsKey(canonical)}`,
    );
    const pending =
      pendingRequestRef.current && pendingRequestRef.current.key === intentKey
        ? pendingRequestRef.current
        : null;
    const requestId = pending?.requestId ?? freshTemplateRequestId();
    pendingRequestRef.current = { key: intentKey, requestId };
    const commands = createNoteTemplateCommands(client, {
      newRequestId: () => requestId,
    } satisfies TemplateCommandOptions);
    busyRef.current = true;
    setBusy(true);
    setFormError(null);
    setAmbiguousError(false);
    setFormErrors({});
    try {
      if (mode === "new") {
        const receipt = await commands.create(canonical, requestId);
        pendingRequestRef.current = null;
        onNotify(tr("noteTemplates.createdToast"));
        onChanged?.();
        await loadList(receipt.id);
        await loadDetail(receipt.id, true);
      } else {
        const receipt = await commands.update(selectedId ?? "", revision, canonical, {
          requestId,
          removeUnavailable,
        });
        pendingRequestRef.current = null;
        onNotify(tr("noteTemplates.updatedToast"));
        onChanged?.();
        await loadList(receipt.id);
        await loadDetail(receipt.id, true);
      }
    } catch (error) {
      const code = templateErrorCode(error);
      const status = templateErrorStatus(error);
      if (isAmbiguousTemplateError(error)) {
        setAmbiguousError(true);
        setFormError(templateErrorText(error, tr));
      } else if (
        code === "template_request_reused" ||
        (status === 409 && code === "template_request_reused")
      ) {
        pendingRequestRef.current = null;
        setFormError(tr("noteTemplates.requestReused"));
      } else if (code === "template_changed") {
        pendingRequestRef.current = null;
        setStaleState({ kind: "changed" });
        setFormError(tr("noteTemplates.errors.template_changed"));
      } else if (code === "template_dependencies_changed") {
        pendingRequestRef.current = null;
        setStaleState({ kind: "dependencies" });
        setFormError(tr("noteTemplates.errors.template_dependencies_changed"));
      } else {
        pendingRequestRef.current = null;
        if (
          error instanceof TemplateRuleError ||
          (TEMPLATE_ERROR_CODES as readonly string[]).includes(code)
        ) {
          setFormError(templateErrorText(error, tr));
        } else {
          setFormError(templateErrorText(error, tr));
        }
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function duplicateTemplate() {
    if (!detail || !canManageEffective || busyRef.current) return;
    if (!(await waitForCompositionIdle(composingRef, settlingRef))) return;
    if (!detail || !canManageEffective || busyRef.current) return;
    const name = duplicateName.trim();
    if (!name) {
      setFormError(tr("noteTemplates.nameRequired"));
      return;
    }
    const key = buildIntentKey("duplicate", `${detail.id}:${detail.rev}:${name}`);
    const pending =
      pendingRequestRef.current && pendingRequestRef.current.key === key
        ? pendingRequestRef.current
        : null;
    const requestId = pending?.requestId ?? freshTemplateRequestId();
    pendingRequestRef.current = { key, requestId };
    busyRef.current = true;
    setBusy(true);
    setFormError(null);
    setAmbiguousError(false);
    try {
      const receipt = await createNoteTemplateCommands(client, {
        newRequestId: () => requestId,
      }).duplicate(detail.id, detail.rev, name, requestId);
      pendingRequestRef.current = null;
      setDuplicateOpen(false);
      setDuplicateName("");
      onNotify(tr("noteTemplates.duplicatedToast"));
      onChanged?.();
      await loadList(receipt.id);
      await loadDetail(receipt.id, true);
    } catch (error) {
      if (isAmbiguousTemplateError(error)) setAmbiguousError(true);
      else pendingRequestRef.current = null;
      if (templateErrorCode(error) === "template_dependencies_changed") {
        setStaleState({ kind: "dependencies" });
      }
      setFormError(templateErrorText(error, tr));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function deleteTemplate() {
    if (!detail || !canManageEffective || busyRef.current) return;
    if (!(await waitForCompositionIdle(composingRef, settlingRef))) return;
    if (!detail || !canManageEffective || busyRef.current) return;
    const key = buildIntentKey("delete", `${detail.id}:${detail.rev}`);
    const pending =
      pendingRequestRef.current && pendingRequestRef.current.key === key
        ? pendingRequestRef.current
        : null;
    const requestId = pending?.requestId ?? freshTemplateRequestId();
    pendingRequestRef.current = { key, requestId };
    busyRef.current = true;
    setBusy(true);
    setFormError(null);
    setAmbiguousError(false);
    try {
      await createNoteTemplateCommands(client, {
        newRequestId: () => requestId,
      }).remove(detail.id, detail.rev, requestId);
      pendingRequestRef.current = null;
      setDeleteConfirm(false);
      setDetail(null);
      setSelectedId(null);
      setMode("view");
      setPane("list");
      onNotify(tr("noteTemplates.deletedToast"));
      onChanged?.();
      await loadList();
    } catch (error) {
      if (isAmbiguousTemplateError(error)) setAmbiguousError(true);
      else pendingRequestRef.current = null;
      setFormError(templateErrorText(error, tr));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function renderPreview() {
    if (mode !== "view" && composingRef.current) return;
    const session = sessionSeqRef.current;
    let snapshot: NoteTemplateFields | null =
      mode === "view" ? fieldsRef.current : takeSnapshotSync();
    if (!snapshot && mode !== "view") snapshot = await captureSnapshot(session);
    if (!snapshot) return;
    if (session !== sessionSeqRef.current || composingRef.current || settlingRef.current) return;
    const body = mode === "view" ? (detail?.body ?? "") : snapshot.body;
    const pattern = mode === "view" ? (detail?.title_pattern ?? "") : snapshot.title_pattern;
    const titleSample = resolveTitleSample(pattern, tr);
    const seq = ++previewSeqRef.current;
    previewAbortRef.current?.abort();
    const ctrl = new AbortController();
    previewAbortRef.current = ctrl;
    setPreviewOpen(true);
    setPreviewState({ loading: true, html: null, error: null, titleSample, source: body });
    try {
      const res = await api<{ html: string }>("/preview", {
        method: "POST",
        body: { body },
        signal: ctrl.signal,
      });
      if (
        ctrl.signal.aborted ||
        !aliveRef.current ||
        seq !== previewSeqRef.current ||
        session !== sessionSeqRef.current
      )
        return;
      if (!res || typeof res.html !== "string") {
        setPreviewState({
          loading: false,
          html: null,
          error: tr("noteTemplates.previewFailed"),
          titleSample,
          source: body,
        });
        return;
      }
      setPreviewState({ loading: false, html: res.html, error: null, titleSample, source: body });
    } catch {
      if (
        ctrl.signal.aborted ||
        !aliveRef.current ||
        seq !== previewSeqRef.current ||
        session !== sessionSeqRef.current
      )
        return;
      setPreviewState({
        loading: false,
        html: null,
        error: tr("noteTemplates.previewFailed"),
        titleSample,
        source: body,
      });
    }
  }

  useEffect(() => {
    if (!open || !selectedId) return;
    if (detail?.id === selectedId && detailState === "ready") return;
    if (detailState === "loading" || detailState === "error") return;
    void loadDetail(selectedId);
  }, [open, selectedId, detail?.id, detailState, loadDetail]);

  const listTemplates = listState.state === "ready" ? listState.data.templates : [];
  const canOpenDetail = Boolean(selectedId && detailState === "ready" && detail);
  const hasUnavailable = Boolean(detail?.issues?.includes("collections_unavailable"));
  const hasInvalidProperties = Boolean(detail?.issues?.includes("properties_invalid"));
  const previewPanel = previewOpen ? (
    <section className="nt-preview" aria-label={tr("noteTemplates.previewHeading")}>
      <div className="nt-preview-head">
        <h3>{tr("noteTemplates.previewHeading")}</h3>
        <button
          type="button"
          className="btn icon"
          aria-label={tr("noteTemplates.close")}
          onClick={() => setPreviewOpen(false)}
        >
          <Icon name="x" />
        </button>
      </div>
      {previewState.titleSample && (
        <p className="nt-hint nt-preview-title-sample">
          {tr("noteTemplates.titlePreviewSample", { title: previewState.titleSample })}
        </p>
      )}
      {previewState.loading && (
        <p className="nt-hint" role="status">
          {tr("noteTemplates.previewLoading")}
        </p>
      )}
      {previewState.error && (
        <div className="nt-inline-error" role="alert">
          <span>{previewState.error}</span>
        </div>
      )}
      {previewState.html !== null && previewState.html.trim() === "" && (
        <p className="nt-hint">{tr("noteTemplates.previewEmpty")}</p>
      )}
      {previewState.html !== null && (
        <div
          className="nt-preview-rendered m3-preview"
          onClickCapture={blockEmbeddedLinks}
          onAuxClickCapture={blockEmbeddedLinks}
          dangerouslySetInnerHTML={{ __html: previewState.html }}
        />
      )}
      {previewState.error && (
        <pre className="nt-source" dir="ltr">
          <bdi>{previewState.source}</bdi>
        </pre>
      )}
    </section>
  ) : null;

  return (
    <Dialog.Root open={open} onOpenChange={handleOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="nt-overlay" />
        <Dialog.Content
          className="nt-dialog"
          data-pane={pane}
          data-mode={mode}
          aria-labelledby={`${baseId}-title`}
          aria-describedby={`${baseId}-description`}
          onEscapeKeyDown={handleEscapeKeyDown}
          onFocusCapture={(e) => {
            const target = e.target as HTMLElement | null;
            if (
              target &&
              !target.closest(".nt-close-confirm") &&
              !target.closest(".nt-dialog-close")
            ) {
              lastEditorFocusRef.current = target;
            }
          }}
          onKeyDown={(e) => {
            if (
              (e.key === "Enter" || e.key === "Escape") &&
              (isComposing(e) || composingRef.current)
            ) {
              e.preventDefault();
              e.stopPropagation();
            }
          }}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            const content = e.currentTarget as HTMLElement | null;
            const first = content?.querySelector<HTMLElement>(
              ".nt-dialog-close, .nt-template-listitem, .nt-new-btn",
            );
            (first ?? content)?.focus();
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            const target =
              returnFocusRef.current && returnFocusRef.current.isConnected
                ? returnFocusRef.current
                : previousFocusRef.current;
            target?.focus?.();
          }}
        >
          <header className="nt-dialog-head">
            <div className="nt-dialog-heading">
              <Dialog.Title id={`${baseId}-title`}>{tr("noteTemplates.managerTitle")}</Dialog.Title>
              <Dialog.Description id={`${baseId}-description`} className="nt-hint">
                {tr("noteTemplates.managerDescription")}
              </Dialog.Description>
            </div>
            <button
              type="button"
              className="btn icon nt-dialog-close"
              aria-label={tr("noteTemplates.close")}
              onClick={requestClose}
            >
              <Icon name="x" />
            </button>
          </header>
          <div className="nt-dialog-body">
            <aside className="nt-pane nt-list-pane" aria-label={tr("noteTemplates.listHeading")}>
              <div className="nt-pane-head">
                <h2>{tr("noteTemplates.listHeading")}</h2>
                {canCreateRoot && (
                  <button
                    type="button"
                    className="btn pri nt-new-btn"
                    onClick={() => guardDestination({ kind: "new" })}
                    disabled={busy}
                  >
                    <Icon name="plus" /> {tr("noteTemplates.newTemplate")}
                  </button>
                )}
              </div>
              {listState.state === "loading" && (
                <p className="nt-hint nt-status" role="status">
                  {tr("noteTemplates.loadingTemplates")}
                </p>
              )}
              {listState.state === "error" && (
                <div className="nt-inline-error" role="alert">
                  <span>{tr("noteTemplates.loadFailed")}</span>
                  <button
                    type="button"
                    className="btn line"
                    onClick={() => void loadList(selectedId ?? undefined)}
                  >
                    {tr("noteTemplates.retry")}
                  </button>
                </div>
              )}
              {listState.state === "ready" && listTemplates.length === 0 && (
                <div className="nt-empty">
                  <p>{tr("noteTemplates.noTemplates")}</p>
                  <p className="nt-hint">{tr("noteTemplates.noTemplatesHint")}</p>
                </div>
              )}
              {listTemplates.length > 0 && (
                <ul className="nt-template-list">
                  {listTemplates.map((summary: NoteTemplateSummary) => (
                    <li key={summary.id}>
                      <button
                        type="button"
                        className={
                          "nt-template-listitem" + (summary.id === selectedId ? " is-active" : "")
                        }
                        aria-current={summary.id === selectedId ? "true" : undefined}
                        onClick={() => guardDestination({ kind: "row", id: summary.id })}
                      >
                        <span className="nt-list-icon">
                          <ContentIcon value={summary.icon} fallback="note" />
                        </span>
                        <span className="nt-list-text">
                          <b>{summary.name}</b>
                          {summary.description && <span>{summary.description}</span>}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </aside>
            <section
              className={
                "nt-pane nt-detail-pane" + (mode === "new" || mode === "edit" ? " is-editing" : "")
              }
              aria-label={tr("noteTemplates.detailHeading")}
            >
              <button type="button" className="btn line nt-back" onClick={() => setPane("list")}>
                <Icon name="chev" /> {tr("noteTemplates.backToList")}
              </button>
              {!canManage && (
                <p className="nt-role-note" role="note">
                  {tr("noteTemplates.viewersCannotCreate")}
                </p>
              )}
              {!selectedId && mode !== "new" && (
                <p className="nt-empty">{tr("noteTemplates.selectTemplate")}</p>
              )}
              {selectedId && detailState === "loading" && (
                <p className="nt-hint nt-status" role="status">
                  {tr("noteTemplates.loadingTemplate")}
                </p>
              )}
              {selectedId && detailState === "error" && (
                <div className="nt-inline-error" role="alert">
                  <span>{tr("noteTemplates.loadTemplateFailed")}</span>
                  <button
                    type="button"
                    className="btn line"
                    onClick={() => void loadDetail(selectedId, true)}
                  >
                    {tr("noteTemplates.retry")}
                  </button>
                </div>
              )}
              {mode === "view" && canOpenDetail && detail && (
                <div className="nt-detail-view">
                  <div className="nt-detail-head">
                    <span className="nt-detail-icon">
                      <ContentIcon value={detail.icon} fallback="note" />
                    </span>
                    <div className="nt-detail-title">
                      <h2>{detail.name}</h2>
                      {detail.description && <p>{detail.description}</p>}
                    </div>
                  </div>
                  {detail.issues.length > 0 && (
                    <div className="nt-issues" role="status">
                      <strong>{tr("noteTemplates.issuesLabel")}</strong>
                      <ul>
                        {detail.issues.includes("properties_invalid") && (
                          <li>{tr("noteTemplates.issuePropertiesInvalid")}</li>
                        )}
                        {detail.issues.includes("collections_unavailable") && (
                          <li>{tr("noteTemplates.issueCollectionsUnavailable")}</li>
                        )}
                      </ul>
                      {hasUnavailable && (
                        <>
                          <p className="nt-warning" role="note">
                            <Icon name="warn" />{" "}
                            <span>{tr("noteTemplates.collectionsUnavailableWarning")}</span>
                          </p>
                          {canManageEffective && (
                            <button
                              type="button"
                              className="btn pri nt-repair-btn"
                              disabled={busy}
                              onClick={() => {
                                startEdit();
                                setRepairRemoveUnavailable(true);
                              }}
                            >
                              {tr("noteTemplates.removeUnavailableAction")}
                            </button>
                          )}
                        </>
                      )}
                      {hasInvalidProperties && (
                        <p className="nt-warning" role="note">
                          <Icon name="warn" />{" "}
                          <span>{tr("noteTemplates.propertiesInvalidHint")}</span>
                        </p>
                      )}
                    </div>
                  )}
                  <dl className="nt-summary">
                    <div>
                      <dt>{tr("noteTemplates.titlePatternLabel")}</dt>
                      <dd>
                        {detail.title_pattern ? detail.title_pattern : tr("noteTemplates.noValue")}
                      </dd>
                    </div>
                    <div>
                      <dt>{tr("noteTemplates.iconLabel")}</dt>
                      <dd>{detail.icon || tr("noteTemplates.noValue")}</dd>
                    </div>
                    <div>
                      <dt>{tr("noteTemplates.coverLabel")}</dt>
                      <dd>
                        {detail.cover
                          ? tr(
                              COVER_PRESET_LABEL_KEYS[
                                detail.cover as keyof typeof COVER_PRESET_LABEL_KEYS
                              ] ?? "",
                            )
                          : tr("noteTemplates.coverNone")}
                      </dd>
                    </div>
                    <div>
                      <dt>{tr("noteTemplates.collectionsHeading")}</dt>
                      <dd>{detail.collection_ids.length}</dd>
                    </div>
                  </dl>
                  <div className="nt-detail-body">
                    <h3 id={`${baseId}-view-body-label`}>{tr("noteTemplates.bodyLabel")}</h3>
                    <div
                      className="nt-body-slot nt-body-slot-readonly"
                      data-readonly="true"
                      data-nt-field="body"
                      role="group"
                      aria-labelledby={`${baseId}-view-body-label`}
                    >
                      <ContinuousBlocks
                        key={documentKey}
                        documentKey={documentKey}
                        raw={detail.body}
                        setRaw={() => {}}
                        api={api}
                        readOnly
                        notes={notes}
                        embeddedRef={viewBlocksRef}
                      />
                    </div>
                  </div>
                  <div className="nt-detail-actions">
                    <button
                      type="button"
                      className="btn line nt-preview-btn"
                      onClick={() => void renderPreview()}
                      disabled={previewState.loading}
                    >
                      <Icon name="book" /> {tr("noteTemplates.preview")}
                    </button>
                    {canManageEffective && (
                      <>
                        <button
                          type="button"
                          className="btn pri nt-edit-btn"
                          onClick={startEdit}
                          disabled={busy}
                        >
                          <Icon name="pen" /> {tr("noteTemplates.editTemplate")}
                        </button>
                        <button
                          type="button"
                          className="btn line nt-duplicate-btn"
                          onClick={() => {
                            setDuplicateOpen((v) => !v);
                            setDuplicateName(
                              `${detail.name} ${tr("noteTemplates.duplicateCopySuffix")}`,
                            );
                            setFormError(null);
                          }}
                          disabled={busy}
                        >
                          <Icon name="copy" /> {tr("noteTemplates.duplicateTemplate")}
                        </button>
                        <button
                          type="button"
                          className="btn line nt-delete-btn"
                          onClick={() => setDeleteConfirm(true)}
                          disabled={busy}
                        >
                          <Icon name="trash" /> {tr("noteTemplates.deleteTemplate")}
                        </button>
                      </>
                    )}
                  </div>
                  {duplicateOpen && canManageEffective && (
                    <div
                      className="nt-confirm-panel"
                      role="group"
                      aria-label={tr("noteTemplates.duplicateHeading")}
                    >
                      <strong>{tr("noteTemplates.duplicateHeading")}</strong>
                      <label className="nt-field">
                        <span>{tr("noteTemplates.duplicateNameLabel")}</span>
                        <input
                          className="field nt-input"
                          autoFocus
                          aria-label={tr("noteTemplates.duplicateNameLabel")}
                          value={duplicateName}
                          onChange={(e) => setDuplicateName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              if (isComposing(e) || composingRef.current) e.preventDefault();
                              else {
                                e.preventDefault();
                                void duplicateTemplate();
                              }
                            }
                          }}
                        />
                      </label>
                      <div className="nt-confirm-actions">
                        <button
                          type="button"
                          className="btn line"
                          onClick={() => {
                            setDuplicateOpen(false);
                            setDuplicateName("");
                          }}
                          disabled={busy}
                        >
                          {tr("noteTemplates.cancel")}
                        </button>
                        <button
                          type="button"
                          className="btn pri nt-duplicate-confirm"
                          onClick={() => void duplicateTemplate()}
                          disabled={busy || !duplicateName.trim()}
                        >
                          {busy
                            ? tr("noteTemplates.duplicatingBusy")
                            : tr("noteTemplates.duplicateConfirm")}
                        </button>
                      </div>
                    </div>
                  )}
                  {deleteConfirm && canManageEffective && (
                    <div
                      className="nt-confirm-panel nt-destructive-confirm"
                      role="alertdialog"
                      aria-label={tr("noteTemplates.deleteConfirmTitle")}
                    >
                      <strong>{tr("noteTemplates.deleteConfirmTitle")}</strong>
                      <p>{tr("noteTemplates.deleteWarn")}</p>
                      <p className="nt-hint">{tr("noteTemplates.existingPagesUnchanged")}</p>
                      <div className="nt-confirm-actions">
                        <button
                          type="button"
                          className="btn line"
                          onClick={() => setDeleteConfirm(false)}
                          disabled={busy}
                        >
                          {tr("noteTemplates.cancel")}
                        </button>
                        <button
                          type="button"
                          className="btn danger nt-delete-confirm"
                          onClick={() => void deleteTemplate()}
                          disabled={busy}
                        >
                          {busy
                            ? tr("noteTemplates.deletingBusy")
                            : tr("noteTemplates.deleteConfirm")}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
              {(mode === "new" || mode === "edit") && (
                <section className="nt-editor">
                  <div className="nt-editor-scroll">
                    <div className="nt-editor-head">
                      <h2>
                        {mode === "new"
                          ? tr("noteTemplates.newTemplate")
                          : tr("noteTemplates.editTemplate")}
                      </h2>
                      {mode === "edit" && hasInvalidProperties && (
                        <p className="nt-warning" role="note">
                          <Icon name="warn" />{" "}
                          <span>{tr("noteTemplates.propertiesInvalidHint")}</span>
                        </p>
                      )}
                      {mode === "edit" && hasUnavailable && (
                        <p className="nt-warning" role="note">
                          <Icon name="warn" />{" "}
                          <span>{tr("noteTemplates.collectionsUnavailableWarning")}</span>
                        </p>
                      )}
                      {mode === "edit" && repairRemoveUnavailable && hasUnavailable && (
                        <p className="nt-hint">{tr("noteTemplates.fixedRemoveUnavailable")}</p>
                      )}
                    </div>
                    <TemplateFieldsEditor
                      fields={fields}
                      onPatch={patchFields}
                      bodyMode="edit"
                      onBodyChange={updateBody}
                      documentKey={documentKey}
                      blocksRef={blocksRef}
                      slashHostRef={slashHostRef}
                      api={api}
                      notes={notes}
                      composingRef={composingRef}
                      definitions={definitions}
                      definitionsLoading={definitionsLoading}
                      definitionsError={definitionsError}
                      collectionsClient={collectionsClient}
                      workspaceKey={workspaceKey}
                      readOnly={!canManageEffective || busy}
                      fieldErrors={formErrors}
                    />
                    {staleState && (
                      <div className="nt-stale-panel" role="alert">
                        <strong>{tr("noteTemplates.staleTitle")}</strong>
                        <p>{tr("noteTemplates.staleDescription")}</p>
                        <div className="nt-confirm-actions">
                          <button
                            type="button"
                            className="btn line nt-reload-btn"
                            disabled={busy}
                            onClick={() => {
                              if (selectedId) void loadDetail(selectedId, true);
                            }}
                          >
                            {tr("noteTemplates.reloadTemplate")}
                          </button>
                          <button
                            type="button"
                            className="btn pri nt-save-as-new-btn"
                            disabled={busy || !canCreateRoot}
                            onClick={() => {
                              scheduleWhenCompositionIdle(composingRef, settlingRef, () => {
                                const snapshot = readFieldsSnapshot();
                                if (!snapshot) return;
                                const keep = cloneFields(snapshot);
                                pendingRequestRef.current = null;
                                resetPreviewState();
                                advanceSession();
                                fieldsRef.current = keep;
                                setFieldsState(keep);
                                baselineBodyRef.current = keep.body;
                                baselineKeyRef.current = fieldsKey(newEmptyFields());
                                setBaselineKeyState(baselineKeyRef.current);
                                setFormErrors({});
                                setStaleState(null);
                                setFormError(null);
                                setAmbiguousError(false);
                                setCloseConfirm(false);
                                setPendingDestination(null);
                                setMode("new");
                              });
                            }}
                          >
                            {tr("noteTemplates.saveAsNew")}
                          </button>
                        </div>
                      </div>
                    )}
                    {formError && (
                      <div className="nt-inline-error nt-form-error" role="alert">
                        <span>{formError}</span>
                        {ambiguousError && (
                          <span className="nt-hint">{tr("noteTemplates.ambiguousRetryHint")}</span>
                        )}
                      </div>
                    )}
                    {hasUnavailable && canManageEffective && (
                      <p className="nt-hint">{tr("noteTemplates.collectionsUnavailableWarning")}</p>
                    )}
                    {previewPanel}
                  </div>
                  <div className="nt-form-actions">
                    <button
                      type="button"
                      className="btn line nt-cancel-btn"
                      disabled={busy}
                      onClick={() => guardDestination({ kind: "cancel" })}
                    >
                      {tr("noteTemplates.cancel")}
                    </button>
                    <button
                      type="button"
                      className="btn line nt-preview-btn"
                      disabled={previewState.loading || busy}
                      onClick={() => void renderPreview()}
                    >
                      <Icon name="book" /> {tr("noteTemplates.preview")}
                    </button>
                    {mode === "edit" && hasUnavailable && (
                      <button
                        type="button"
                        className="btn line nt-repair-save-btn"
                        disabled={busy || !canManageEffective}
                        onClick={() => void saveForm({ removeUnavailable: true })}
                      >
                        {busy
                          ? tr("noteTemplates.removeUnavailableBusy")
                          : tr("noteTemplates.removeUnavailableAction")}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn pri nt-save-btn"
                      disabled={busy || !canManageEffective}
                      onClick={() => void saveForm()}
                    >
                      {busy ? tr("noteTemplates.saveBusy") : tr("noteTemplates.save")}
                    </button>
                  </div>
                </section>
              )}
              {mode === "view" && previewPanel}
              <div className="nt-slash-host-wrap rich-segment">
                <div ref={slashHostRef} className="milkdown nt-slash-host" />
              </div>
            </section>
          </div>
          {closeConfirm && (
            <div
              className="nt-close-confirm"
              role="alertdialog"
              aria-label={tr("noteTemplates.discardConfirm")}
            >
              <p>{tr("noteTemplates.discardConfirm")}</p>
              <div className="nt-confirm-actions">
                <button type="button" className="btn line" onClick={keepEditing}>
                  {tr("noteTemplates.keepEditing")}
                </button>
                <button
                  type="button"
                  className="btn danger nt-discard-close"
                  onClick={() => {
                    const destination = pendingDestination ?? { kind: "close" as const };
                    setCloseConfirm(false);
                    setPendingDestination(null);
                    executeDestination(destination);
                  }}
                >
                  {pendingDestination && pendingDestination.kind !== "close"
                    ? tr("noteTemplates.discardAndContinue")
                    : tr("noteTemplates.discardAndClose")}
                </button>
              </div>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/* ------------------------------ Save-as dialog ------------------------------ */

export function SaveTemplateDialog({
  open,
  onOpenChange,
  draft,
  client,
  propertiesClient,
  collectionsClient,
  api,
  workspaceKey,
  canManage,
  seedCollections,
  onSaved,
  onNotify,
  returnFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  draft: ReturnType<typeof noteToTemplateDraft> | null;
  client: NoteTemplatesPort;
  propertiesClient: PropertiesPort;
  collectionsClient: CollectionsPort;
  api: WikiClient;
  workspaceKey: string;
  canManage: boolean;
  seedCollections?: ReadonlyMap<string, string>;
  onSaved: (receipt: TemplateWriteReceipt) => void;
  onNotify: (message: string) => void;
  returnFocus?: HTMLElement | null;
}) {
  const tr = useTranslate();
  const baseId = useId();
  const { composingRef, settlingRef } = useDialogComposition(open);
  const [fields, setFields] = useState<NoteTemplateFields>(() => newEmptyFields());
  const [baselineKey, setBaselineKey] = useState("");
  const [originalBody, setOriginalBody] = useState("");
  const [formErrors, setFormErrors] = useState<Partial<Record<string, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [ambiguous, setAmbiguous] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const pendingRef = useRef<PendingRequestState | null>(null);
  const bodyPreviewAbortRef = useRef<AbortController | null>(null);
  const bodyPreviewSeqRef = useRef(0);
  const [bodyPreview, setBodyPreview] = useState<{
    loading: boolean;
    html: string | null;
    error: string | null;
  }>({ loading: false, html: null, error: null });
  const [disclosureAck, setDisclosureAck] = useState(false);
  const [photoAck, setPhotoAck] = useState(false);
  const [definitions, setDefinitions] = useState<PropertyDefinition[]>([]);
  const [definitionsLoading, setDefinitionsLoading] = useState(false);
  const [definitionsError, setDefinitionsError] = useState<string | null>(null);
  const workspaceKeyRef = useRef(workspaceKey);
  workspaceKeyRef.current = workspaceKey;
  const aliveRef = useRef(true);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(returnFocus ?? null);
  const wasOpenRef = useRef(false);
  returnFocusRef.current = returnFocus ?? null;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      bodyPreviewAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!open || !draft) return;
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    const next = cloneFields(draft.fields);
    setFields(next);
    setOriginalBody(draft.fields.body);
    setBaselineKey(fieldsKey(next));
    setFormErrors({});
    setFormError(null);
    setAmbiguous(false);
    setBusy(false);
    busyRef.current = false;
    pendingRef.current = null;
    setDisclosureAck(false);
    setPhotoAck(false);
    setDefinitionsLoading(true);
    setDefinitionsError(null);
    void propertiesClient
      .list()
      .then((list) => {
        if (!aliveRef.current || workspaceKeyRef.current !== workspaceKey) return;
        setDefinitions(Array.isArray(list) ? list : []);
      })
      .catch(() => {
        if (!aliveRef.current || workspaceKeyRef.current !== workspaceKey) return;
        setDefinitionsError(tr("noteTemplates.propertyInvalid"));
      })
      .finally(() => {
        if (!aliveRef.current || workspaceKeyRef.current !== workspaceKey) return;
        setDefinitionsLoading(false);
      });
  }, [open, draft, propertiesClient, workspaceKey, tr]);

  useEffect(() => {
    bodyPreviewAbortRef.current?.abort();
    bodyPreviewAbortRef.current = null;
    bodyPreviewSeqRef.current += 1;
    if (!open || !draft) {
      setBodyPreview({ loading: false, html: null, error: null });
      return;
    }
    const seq = bodyPreviewSeqRef.current;
    const ctrl = new AbortController();
    bodyPreviewAbortRef.current = ctrl;
    setBodyPreview({ loading: true, html: null, error: null });
    void api<{ html: string }>("/preview", {
      method: "POST",
      body: { body: draft.fields.body },
      signal: ctrl.signal,
    })
      .then((res) => {
        if (ctrl.signal.aborted || !aliveRef.current || seq !== bodyPreviewSeqRef.current) return;
        if (!res || typeof res.html !== "string") {
          setBodyPreview({
            loading: false,
            html: null,
            error: tr("noteTemplates.previewFailed"),
          });
          return;
        }
        setBodyPreview({ loading: false, html: res.html, error: null });
      })
      .catch(() => {
        if (ctrl.signal.aborted || !aliveRef.current || seq !== bodyPreviewSeqRef.current) return;
        setBodyPreview({ loading: false, html: null, error: tr("noteTemplates.previewFailed") });
      });
    return () => {
      ctrl.abort();
    };
  }, [open, draft, api, tr]);

  useEffect(() => {
    if (open) {
      wasOpenRef.current = true;
      return;
    }
    pendingRef.current = null;
    setBusy(false);
    busyRef.current = false;
    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      restoreDialogFocus(returnFocusRef.current, previousFocusRef.current);
    }
  }, [open]);

  const dirty = fieldsKey(fields) !== baselineKey;

  function handleOpenChange(next: boolean) {
    if (next) {
      onOpenChange(true);
      return;
    }
    scheduleWhenCompositionIdle(composingRef, settlingRef, () => {
      if (!open) return;
      pendingRef.current = null;
      onOpenChange(false);
    });
  }

  function patchSaveFields(partial: Partial<NoteTemplateFields>) {
    setFields((prev) => ({
      ...prev,
      ...partial,
      properties: partial.properties ? { ...partial.properties } : { ...prev.properties },
      collection_ids: partial.collection_ids
        ? [...partial.collection_ids]
        : [...prev.collection_ids],
    }));
    setFormError(null);
    setAmbiguous(false);
  }

  async function save() {
    if (!draft || busyRef.current) return;
    if (!(await waitForCompositionIdle(composingRef, settlingRef))) return;
    if (!draft || busyRef.current) return;
    if (!canManage) {
      setFormError(tr("noteTemplates.errors.template_forbidden"));
      return;
    }
    const coverOmitted = draft.coverOmitted;
    const requiresPhotoAck = coverOmitted && fields.cover === "";
    if (!disclosureAck || (requiresPhotoAck && !photoAck)) {
      setFormError(tr("noteTemplates.saveAsRequireAck"));
      return;
    }
    let canonical: NoteTemplateFields;
    try {
      canonical = validateTemplateFields({ ...fields, body: originalBody }, definitions);
    } catch (error) {
      setFormError(templateErrorText(error, tr));
      return;
    }
    if (!canonical.name.trim()) {
      setFormError(tr("noteTemplates.saveAsRequireName"));
      return;
    }
    const intentKey = `${workspaceKey}:${draft.sourceId}:${fieldsKey(canonical)}`;
    const pending =
      pendingRef.current && pendingRef.current.key === intentKey ? pendingRef.current : null;
    const requestId = pending?.requestId ?? freshTemplateRequestId();
    pendingRef.current = { key: intentKey, requestId };
    busyRef.current = true;
    setBusy(true);
    setFormError(null);
    setAmbiguous(false);
    try {
      const receipt = await client.create({
        ...canonical,
        request_id: requestId,
      });
      pendingRef.current = null;
      onNotify(tr("noteTemplates.saveAsSavedToast", { name: canonical.name }));
      onSaved(receipt);
      onOpenChange(false);
    } catch (error) {
      const code = templateErrorCode(error);
      if (isAmbiguousTemplateError(error)) {
        setAmbiguous(true);
        setFormError(templateErrorText(error, tr));
      } else if (code === "template_request_reused") {
        pendingRef.current = null;
        setFormError(tr("noteTemplates.requestReused"));
      } else {
        pendingRef.current = null;
        setFormError(templateErrorText(error, tr));
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  const requiresPhotoAck = Boolean(draft?.coverOmitted && fields.cover === "");

  return (
    <Dialog.Root open={open} onOpenChange={handleOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="nt-overlay" />
        <Dialog.Content
          className="nt-dialog nt-saveas-dialog"
          data-pane="detail"
          aria-labelledby={`${baseId}-title`}
          aria-describedby={`${baseId}-description`}
          onEscapeKeyDown={(e) => {
            if (e.defaultPrevented) return;
            if (isComposing(e as never) || composingRef.current) e.preventDefault();
          }}
          onKeyDown={(e) => {
            if (
              (e.key === "Enter" || e.key === "Escape") &&
              (isComposing(e) || composingRef.current)
            ) {
              e.preventDefault();
              e.stopPropagation();
            }
          }}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            const content = e.currentTarget as HTMLElement | null;
            const first = content?.querySelector<HTMLElement>(
              ".nt-dialog-close, .nt-input, .nt-save-btn",
            );
            (first ?? content)?.focus();
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            const target =
              returnFocusRef.current && returnFocusRef.current.isConnected
                ? returnFocusRef.current
                : previousFocusRef.current;
            target?.focus?.();
          }}
        >
          <header className="nt-dialog-head">
            <div className="nt-dialog-heading">
              <Dialog.Title id={`${baseId}-title`}>{tr("noteTemplates.saveAsTitle")}</Dialog.Title>
              <Dialog.Description id={`${baseId}-description`} className="nt-hint">
                {tr("noteTemplates.saveAsDescription")}
              </Dialog.Description>
            </div>
            <button
              type="button"
              className="btn icon nt-dialog-close"
              aria-label={tr("noteTemplates.close")}
              onClick={() =>
                scheduleWhenCompositionIdle(composingRef, settlingRef, () => {
                  pendingRef.current = null;
                  onOpenChange(false);
                })
              }
              disabled={busy}
            >
              <Icon name="x" />
            </button>
          </header>
          <div className="nt-dialog-body nt-saveas-body">
            <div className="nt-saveas-content">
              <div className="nt-disclosure" role="note">
                <strong>{tr("noteTemplates.saveAsDisclosureTitle")}</strong>
                <p>{tr("noteTemplates.saveAsDisclosure")}</p>
                <label className="nt-check-line">
                  <input
                    type="checkbox"
                    checked={disclosureAck}
                    onChange={(e) => setDisclosureAck(e.target.checked)}
                    disabled={busy}
                  />
                  <span>{tr("noteTemplates.saveAsDisclosureAck")}</span>
                </label>
              </div>
              {draft?.coverOmitted && (
                <div className="nt-warning" role="note">
                  <Icon name="warn" /> <span>{tr("noteTemplates.saveAsPhotoWarning")}</span>
                  {requiresPhotoAck && (
                    <label className="nt-check-line">
                      <input
                        type="checkbox"
                        checked={photoAck}
                        onChange={(e) => setPhotoAck(e.target.checked)}
                        disabled={busy}
                      />
                      <span>{tr("noteTemplates.saveAsPhotoAck")}</span>
                    </label>
                  )}
                </div>
              )}
              <TemplateFieldsEditor
                fields={fields}
                onPatch={patchSaveFields}
                bodyMode="preview"
                bodyPreview={bodyPreview}
                documentKey={`template-saveas/${workspaceKey}/${draft?.sourceId ?? "draft"}`}
                api={api}
                notes={[]}
                composingRef={composingRef}
                definitions={definitions}
                definitionsLoading={definitionsLoading}
                definitionsError={definitionsError}
                collectionsClient={collectionsClient}
                workspaceKey={workspaceKey}
                seedCollections={seedCollections}
                readOnly={!canManage || busy}
                fieldErrors={formErrors}
                coverOmitted={draft?.coverOmitted}
                showCoverPhotoNotice
              />
              {formError && (
                <div className="nt-inline-error nt-form-error" role="alert">
                  <span>{formError}</span>
                  {ambiguous && (
                    <span className="nt-hint">{tr("noteTemplates.ambiguousRetryHint")}</span>
                  )}
                </div>
              )}
            </div>
          </div>
          <div className="nt-form-actions nt-saveas-actions">
            <button
              type="button"
              className="btn line nt-cancel-btn"
              disabled={busy}
              onClick={() =>
                scheduleWhenCompositionIdle(composingRef, settlingRef, () => {
                  pendingRef.current = null;
                  onOpenChange(false);
                })
              }
            >
              {tr("noteTemplates.cancel")}
            </button>
            <button
              type="button"
              className="btn pri nt-save-btn"
              disabled={busy || !canManage || !disclosureAck || (requiresPhotoAck && !photoAck)}
              onClick={() => void save()}
            >
              {busy ? tr("noteTemplates.saveAsSaving") : tr("noteTemplates.saveAsSave")}
            </button>
          </div>
          <span className="vh" aria-live="polite">
            {dirty ? tr("noteTemplates.dirtyHint") : ""}
          </span>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/* ------------------------- New-page title prompt dialog --------------------- */

export function TemplateTitleDialog({
  open,
  onOpenChange,
  templateName,
  pattern,
  onApply,
  busy,
  error,
  ambiguous,
  onRetry,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  templateName: string;
  pattern: string;
  onApply: (title: string, timezone: string) => void;
  busy: boolean;
  error: string | null;
  ambiguous: boolean;
  onRetry?: () => void;
}) {
  const tr = useTranslate();
  const baseId = useId();
  const { composingRef, settlingRef } = useDialogComposition(open);
  const [title, setTitle] = useState("");
  const timezone = useMemo(() => resolvedBrowserTimeZone(), []);
  const preview = useMemo(() => {
    try {
      return previewTitleForInstant(pattern, title, new Date(), timezone).title;
    } catch {
      return title.trim() || DEFAULT_TITLE_FALLBACK;
    }
  }, [pattern, title, timezone]);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (!open) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        restoreDialogFocus(null, previousFocusRef.current);
      }
      return;
    }
    wasOpenRef.current = true;
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    setTitle("");
  }, [open]);

  function closeDialog() {
    scheduleWhenCompositionIdle(composingRef, settlingRef, () => {
      if (busy) return;
      onOpenChange(false);
    });
  }

  function handleOpenChange(next: boolean) {
    if (next) {
      onOpenChange(true);
      return;
    }
    closeDialog();
  }

  return (
    <Dialog.Root open={open} onOpenChange={handleOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="nt-overlay" />
        <Dialog.Content
          className="nt-dialog nt-title-dialog"
          data-pane="detail"
          aria-labelledby={`${baseId}-title`}
          aria-describedby={`${baseId}-description`}
          onEscapeKeyDown={(e) => {
            if (e.defaultPrevented) return;
            if (isComposing(e as never) || composingRef.current) e.preventDefault();
          }}
          onKeyDown={(e) => {
            if (
              (e.key === "Enter" || e.key === "Escape") &&
              (isComposing(e) || composingRef.current)
            ) {
              e.preventDefault();
              e.stopPropagation();
            }
          }}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            (e.currentTarget as HTMLElement | null)
              ?.querySelector<HTMLElement>(".nt-title-input")
              ?.focus();
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            previousFocusRef.current?.focus?.();
          }}
        >
          <header className="nt-dialog-head">
            <div className="nt-dialog-heading">
              <Dialog.Title id={`${baseId}-title`}>
                {tr("noteTemplates.titlePromptTitle", { name: templateName })}
              </Dialog.Title>
              <Dialog.Description id={`${baseId}-description`} className="nt-hint">
                {tr("noteTemplates.titlePreviewTokenTip")}
              </Dialog.Description>
            </div>
            <button
              type="button"
              className="btn icon nt-dialog-close"
              aria-label={tr("noteTemplates.close")}
              onClick={closeDialog}
              disabled={busy}
            >
              <Icon name="x" />
            </button>
          </header>
          <form
            className="nt-title-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (busy || composingRef.current) return;
              onApply(title, timezone);
            }}
          >
            <label className="nt-field">
              <span>{tr("noteTemplates.titlePromptLabel")}</span>
              <input
                className="field nt-input nt-title-input"
                autoFocus
                aria-label={tr("noteTemplates.titlePromptLabel")}
                placeholder={tr("noteTemplates.titlePromptPlaceholder")}
                value={title}
                readOnly={busy}
                onChange={(e) => setTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (isComposing(e) || composingRef.current)) {
                    e.preventDefault();
                  }
                }}
              />
            </label>
            <div className="nt-title-preview" aria-live="polite">
              <span className="nt-hint">{tr("noteTemplates.titlePreviewLabel")}</span>
              <strong data-nt-title-preview="true">{preview}</strong>
              {!title.trim() && (
                <span className="nt-hint">{tr("noteTemplates.titleFallbackHint")}</span>
              )}
            </div>
            {error && (
              <div className="nt-inline-error nt-form-error" role="alert">
                <span>{error}</span>
                {ambiguous && (
                  <span className="nt-hint">{tr("noteTemplates.ambiguousRetryHint")}</span>
                )}
              </div>
            )}
            <div className="nt-form-actions">
              <button
                type="button"
                className="btn line nt-cancel-btn"
                onClick={closeDialog}
                disabled={busy}
              >
                {tr("noteTemplates.cancel")}
              </button>
              {ambiguous && onRetry && (
                <button
                  type="button"
                  className="btn line nt-retry-btn"
                  disabled={busy}
                  onClick={() =>
                    scheduleWhenCompositionIdle(composingRef, settlingRef, () => {
                      if (!busy) onRetry();
                    })
                  }
                >
                  {tr("noteTemplates.retryApply")}
                </button>
              )}
              <button type="submit" className="btn pri nt-apply-btn" disabled={busy}>
                {busy ? tr("noteTemplates.applying") : tr("noteTemplates.applyTemplate")}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
