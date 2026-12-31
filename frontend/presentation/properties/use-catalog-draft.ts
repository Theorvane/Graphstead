import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Collection } from "../../contracts/collections";
import type {
  CollectionField,
  PropertyDefinition,
  PropertyOption,
  PropertyOptionColor,
  PropertyType,
} from "../../contracts/properties";
import type { CollectionsPort } from "../../contracts/collections";
import type { PropertiesPort } from "../../contracts/properties";
import {
  cloneSchemaSnapshot,
  optionsAreEqual,
  schemaSnapshotsDiffer,
  type PropertyCatalogSnapshot,
  type PropertySchemaSnapshot,
} from "../../application/collection-commands";
import { coverErrorKey } from "../../domain/cover";
import {
  MAX_OPTION_VALUE,
  MAX_PROPERTY_NAME,
  MAX_SELECT_OPTIONS,
  cloneFieldOptions,
  collisionFreePropertyId,
  validatePropertyName,
  validatePropertyOptionValue,
} from "../../domain/property-values";

export interface CatalogDraftSaveResult {
  ok: boolean;
  status?: number;
  message?: string;
  code?: string;
  collection?: Collection;
}

export function translateCollectionError(error: unknown, t: (key: string) => string): string {
  const code = error instanceof Error ? error.message : String((error ?? "") as string);
  const coverKey = coverErrorKey(code);
  if (coverKey) return t(coverKey);
  const key =
    code === "schema_rewrite_too_large"
      ? "collections.errors.rewriteTooLarge"
      : code === "property_id_in_use"
        ? "collections.errors.propertyIdInUse"
        : code === "option_remap_required"
          ? "collections.errors.optionRemapRequired"
          : code === "option_limit_exceeded"
            ? "collections.errors.optionLimitExceeded"
            : code === "type_change_requires_remap"
              ? "collections.errors.typeChangeRequiresRemap"
              : code === "view_dependency"
                ? "collections.errors.viewDependency"
                : code === "collaboration_required"
                  ? "collections.errors.collaborationRequired"
                  : code === "restricted_source"
                    ? "collections.errors.restrictedSource"
                    : code === "option_catalog_mismatch"
                      ? "collections.errors.optionCatalogMismatch"
                      : code === "collection_changed"
                        ? "collections.errors.collectionChanged"
                        : code === "content_changed"
                          ? "collections.errors.contentChanged"
                          : code === "item_changed"
                            ? "collections.errors.itemChanged"
                            : code === "note_changed"
                              ? "collections.errors.noteChanged"
                              : code === "properties_changed"
                                ? "collections.errors.propertiesChanged"
                                : code === "definition_changed"
                                  ? "collections.errors.definitionChanged"
                                  : "";
  if (key) return t(key);
  if (error instanceof Error && error.message) return error.message;
  return t("errors.requestFailed");
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.message : String((error ?? "") as string);
}

function errorStatus(error: unknown): number {
  return error && typeof error === "object" && "status" in error
    ? Number((error as { status?: unknown }).status)
    : 0;
}

// Both collection dialogs are nested under the active workspace's access guard.
export const CollectionAccessErrorContext = createContext<
  (error: unknown, message: string) => void
>(() => {});

export function isCollectionAccessDenied(error: unknown): boolean {
  // A protected collection may return 404 to avoid disclosing its existence.
  return [401, 403, 404].includes(errorStatus(error));
}

function cloneFieldList(fields: CollectionField[]): CollectionField[] {
  return fields.map((field) => {
    const copy: CollectionField = { id: field.id, name: field.name, type: field.type };
    if (field.options) copy.options = cloneFieldOptions(field.options);
    return copy;
  });
}

export function useCatalogDraft({
  open,
  collection,
  collectionsClient,
  propertiesClient,
  refetchCollection,
  onSaved,
  onNotify,
}: {
  open: boolean;
  collection: Collection;
  collectionsClient: CollectionsPort;
  propertiesClient: PropertiesPort;
  refetchCollection: () => Promise<Collection | null>;
  onSaved: (collection: Collection) => void;
  onNotify: (message: string) => void;
}) {
  const { t } = useTranslation();
  const onAccessError = useContext(CollectionAccessErrorContext);
  const [fields, setFields] = useState<CollectionField[]>(() =>
    cloneFieldList(collection.properties),
  );
  const fieldsRef = useRef(fields);
  fieldsRef.current = fields;
  const [base, setBase] = useState<PropertySchemaSnapshot | null>(null);
  const baseRef = useRef<PropertySchemaSnapshot | null>(null);
  const [globalDefs, setGlobalDefs] = useState<PropertyDefinition[]>([]);
  const globalDefsRef = useRef<PropertyDefinition[]>([]);
  const catalogBaseRef = useRef<Map<string, PropertyCatalogSnapshot>>(new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [blocked, setBlocked] = useState(false);
  const [catalogConflict, setCatalogConflict] = useState<string | null>(null);
  const liveRef = useRef<PropertySchemaSnapshot>({
    properties: cloneFieldList(collection.properties),
    rev: collection.rev,
    content_rev: collection.content_rev,
  });
  liveRef.current = {
    properties: cloneFieldList(collection.properties),
    rev: collection.rev,
    content_rev: collection.content_rev,
  };
  const initialCatalogRef = useRef<Promise<void>>(Promise.resolve());

  const pinBase = useCallback((next: PropertySchemaSnapshot) => {
    const cloned = cloneSchemaSnapshot(next);
    baseRef.current = cloned;
    setBase(cloned);
  }, []);

  const pinCatalog = useCallback((props: CollectionField[], defs: PropertyDefinition[]) => {
    const next = new Map<string, PropertyCatalogSnapshot>();
    for (const prop of props) {
      if (prop.type !== "select" && prop.type !== "multi_select") continue;
      const def = defs.find((item) => item.id === prop.id);
      next.set(prop.id, {
        rev: typeof def?.rev === "number" ? def.rev : 0,
        options: cloneFieldOptions(prop.options),
      });
    }
    catalogBaseRef.current = next;
  }, []);

  const fetchGlobals = useCallback(async (): Promise<PropertyDefinition[]> => {
    try {
      const fresh = await propertiesClient.list();
      if (Array.isArray(fresh)) {
        globalDefsRef.current = fresh;
        setGlobalDefs(fresh);
        return fresh;
      }
    } catch (error) {
      // This workspace endpoint's 404 does not identify a collection denial.
      if ([401, 403].includes(errorStatus(error))) {
        onAccessError(
          error,
          translateCollectionError(error, (key) => t(key as never)),
        );
        return [];
      }
    }
    return globalDefsRef.current;
  }, [propertiesClient, onAccessError, t]);

  useEffect(() => {
    if (!open) return;
    const cloned = cloneFieldList(collection.properties);
    fieldsRef.current = cloned;
    setFields(cloned);
    pinBase({
      properties: cloneFieldList(collection.properties),
      rev: collection.rev,
      content_rev: collection.content_rev,
    });
    setError(null);
    setNotice(null);
    setBlocked(false);
    setCatalogConflict(null);
    initialCatalogRef.current = fetchGlobals().then((defs) => {
      pinCatalog(fieldsRef.current, defs);
    });
    // Pin the schema snapshot only when the editor opens; background refreshes
    // surface as a conflict instead of silently replacing drafts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, collection.id]);

  const diverged = open && base !== null && schemaSnapshotsDiffer(liveRef.current, base);
  const conflictVisible = diverged || blocked;

  function ensureNotBlocked(): boolean {
    if (!baseRef.current || schemaSnapshotsDiffer(liveRef.current, baseRef.current)) {
      setBlocked(true);
      return false;
    }
    return true;
  }

  async function reloadSnapshot(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const fresh = await refetchCollection();
      const defs = await fetchGlobals();
      if (fresh) {
        pinBase({
          properties: cloneFieldList(fresh.properties),
          rev: fresh.rev,
          content_rev: fresh.content_rev,
        });
        const cloned = cloneFieldList(fresh.properties);
        fieldsRef.current = cloned;
        setFields(cloned);
      }
      pinCatalog(fieldsRef.current, defs);
      setBlocked(false);
      setCatalogConflict(null);
      setNotice(null);
    } finally {
      setBusy(false);
    }
  }

  async function saveFields(
    nextFields: CollectionField[],
    optionRemaps?: Record<string, Record<string, string | null>>,
  ): Promise<CatalogDraftSaveResult> {
    const pin = baseRef.current;
    if (!pin || !ensureNotBlocked()) {
      return { ok: false, message: t("collections.propertyConflictNotice") };
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await collectionsClient.update(collection.id, {
        expected_collection_rev: pin.rev,
        expected_content_rev: pin.content_rev,
        expected_properties: cloneFieldList(pin.properties),
        properties: nextFields,
        ...(optionRemaps ? { option_remaps: optionRemaps } : {}),
      });
      const canonical = cloneFieldList(updated.properties ?? nextFields);
      pinBase({ properties: canonical, rev: updated.rev, content_rev: updated.content_rev });
      fieldsRef.current = canonical;
      setFields(canonical);
      onSaved(updated);
      const defs = await fetchGlobals();
      const nextCatalog = new Map(catalogBaseRef.current);
      for (const prop of canonical) {
        if (prop.type !== "select" && prop.type !== "multi_select") continue;
        const def = defs.find((item) => item.id === prop.id);
        if (
          def &&
          typeof def.rev === "number" &&
          optionsAreEqual(def.options ?? [], prop.options ?? [])
        ) {
          nextCatalog.set(prop.id, { rev: def.rev, options: cloneFieldOptions(prop.options) });
        }
      }
      catalogBaseRef.current = nextCatalog;
      setCatalogConflict(null);
      const targets = optionRemaps
        ? Object.values(optionRemaps).flatMap((mapping) => Object.values(mapping))
        : [];
      if (targets.length > 0) {
        const text = t(
          targets.some((target) => target === null)
            ? "collections.localOptionClearedNotice"
            : "collections.localOptionRemapNotice",
        );
        setNotice(text);
        onNotify(text);
      } else {
        onNotify(t("collections.propertySavedToast"));
      }
      return { ok: true, collection: updated };
    } catch (err) {
      const status = errorStatus(err);
      const code = errorCode(err);
      if (
        status === 409 &&
        (code === "properties_changed" ||
          code === "collection_changed" ||
          code === "content_changed")
      ) {
        setBlocked(true);
      }
      if (status === 409 && code === "property_id_in_use") await fetchGlobals();
      const message = translateCollectionError(err, (key) => t(key as never));
      onAccessError(err, message);
      setError(message);
      return { ok: false, status, code, message };
    } finally {
      setBusy(false);
    }
  }

  async function saveCatalogOptions(
    field: CollectionField,
    options: PropertyOption[],
  ): Promise<PropertyDefinition | null> {
    if (busy) return null;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await initialCatalogRef.current;
      const defs = await fetchGlobals();
      const freshDef = defs.find((item) => item.id === field.id);
      const pin = catalogBaseRef.current.get(field.id);
      if (
        !freshDef ||
        typeof freshDef.rev !== "number" ||
        !pin ||
        freshDef.rev !== pin.rev ||
        !optionsAreEqual(freshDef.options, pin.options)
      ) {
        setCatalogConflict(field.name);
        return null;
      }
      const updated = await propertiesClient.update(field.id, {
        options,
        expected_rev: pin.rev,
      });
      const nextDefs = defs.some((d) => d.id === updated.id)
        ? defs.map((d) => (d.id === updated.id ? updated : d))
        : [...defs, updated];
      globalDefsRef.current = nextDefs;
      setGlobalDefs(nextDefs);
      const canonicalOptions = Array.isArray(updated.options) ? updated.options : options;
      catalogBaseRef.current.set(field.id, {
        rev: typeof updated.rev === "number" ? updated.rev : pin.rev + 1,
        options: canonicalOptions.map((option) => ({ ...option })),
      });
      const localFields = fieldsRef.current.map((item) =>
        item.id === field.id
          ? { ...item, options: canonicalOptions.map((option) => ({ ...option })) }
          : item,
      );
      fieldsRef.current = localFields;
      setFields(localFields);
      const fresh = await refetchCollection();
      if (fresh) {
        const cloned = cloneFieldList(fresh.properties);
        fieldsRef.current = cloned;
        setFields(cloned);
        pinBase({ properties: cloned, rev: fresh.rev, content_rev: fresh.content_rev });
        onSaved(fresh);
        const latestDefs = await fetchGlobals();
        pinCatalog(cloned, latestDefs);
      }
      onNotify(t("collections.propertySavedToast"));
      return updated;
    } catch (err) {
      if (errorStatus(err) === 409) {
        setCatalogConflict(field.name);
        await fetchGlobals();
      }
      const message = translateCollectionError(err, (key) => t(key as never));
      if ([401, 403].includes(errorStatus(err))) onAccessError(err, message);
      setError(message);
      return null;
    } finally {
      setBusy(false);
    }
  }

  return {
    t,
    fields,
    setFields: async (next: CollectionField[]) => {
      fieldsRef.current = next;
      setFields(next);
    },
    replaceFields: (next: CollectionField[]) => {
      fieldsRef.current = next;
      setFields(next);
    },
    base,
    globalDefs,
    busy,
    error,
    notice,
    setNotice,
    setError,
    conflictVisible,
    catalogConflict,
    reloadSnapshot,
    saveFields,
    saveCatalogOptions,
    getFields: () => fieldsRef.current,
  };
}

export function fieldFromGlobal(def: PropertyDefinition): CollectionField {
  const field: CollectionField = { id: def.id, name: def.name, type: def.type };
  if (def.type === "select" || def.type === "multi_select") {
    field.options = cloneFieldOptions(def.options);
  }
  return field;
}

export function parseOptionList(
  raw: string,
  t: (key: string, options?: Record<string, unknown>) => string,
): { ok: true; options: PropertyOption[] } | { ok: false; error: string } {
  const seen = new Set<string>();
  const out: PropertyOption[] = [];
  const colors: PropertyOptionColor[] = [
    "gray",
    "blue",
    "green",
    "yellow",
    "red",
    "purple",
    "pink",
    "orange",
  ];
  for (const part of raw.split(",")) {
    const value = part.trim();
    if (!value) continue;
    if (!validatePropertyOptionValue(value)) {
      return { ok: false, error: t("collections.optionValueInvalid", { max: MAX_OPTION_VALUE }) };
    }
    if (seen.has(value)) return { ok: false, error: t("collections.optionDuplicate") };
    if (out.length >= MAX_SELECT_OPTIONS) {
      return { ok: false, error: t("collections.errors.optionLimitExceeded") };
    }
    seen.add(value);
    out.push({ value, color: colors[out.length % colors.length] });
  }
  return { ok: true, options: out };
}

export function newFieldId(name: string, existing: Iterable<string>): string {
  return collisionFreePropertyId(name, existing).id;
}

export function validateNewField(
  name: string,
  type: PropertyType,
  options: PropertyOption[],
): string | null {
  if (!name.trim()) return "nameRequired";
  if (!validatePropertyName(name)) return "nameInvalid";
  if ((type === "select" || type === "multi_select") && options.length > MAX_SELECT_OPTIONS) {
    return "tooManyOptions";
  }
  return null;
}

export { MAX_PROPERTY_NAME, MAX_SELECT_OPTIONS, MAX_OPTION_VALUE };
