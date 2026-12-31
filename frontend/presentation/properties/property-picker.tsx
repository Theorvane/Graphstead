import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import * as Dialog from "@radix-ui/react-dialog";
import * as Tabs from "@radix-ui/react-tabs";
import { useTranslation } from "react-i18next";
import type { CollectionItem } from "../../contracts/collections";
import type {
  CollectionField,
  PropertiesPort,
  PropertyDefinition,
  PropertyOption,
  PropertyType,
} from "../../contracts/properties";
import { PROPERTY_TYPES, PROPERTY_OPTION_COLORS } from "../../contracts/properties";
import {
  MAX_OPTION_VALUE,
  MAX_PROPERTY_NAME,
  MAX_SELECT_OPTIONS,
  collisionFreePropertyId,
  isValidPropertyId,
  propertyIdBase,
  validatePropertyName,
  validatePropertyOptionValue,
} from "../../domain/property-values";
import { Icon } from "../icon";
import type { ItemAckEdge, ItemRevisionTuple } from "../../domain/item-revisions";
import { advanceOriginAcrossAck } from "../../domain/item-revisions";
import { serializeCellValue, ownValue, optionColorFor } from "../../domain/property-values";
import { SelectOptionMenu } from "./select-option-menu";
import { useCommitRegistration, useIme } from "./use-ime-commit";
import type { ItemPreconditions, MutationResult } from "../collections/use-item-edits";

/** Add-an-existing-or-new global property to the current document. */
export function PropertyPickerDialog({
  open,
  onOpenChange,
  definitions,
  unusedDefinitions,
  propertiesClient,
  onReuse,
  onCreated,
  onNotify,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  definitions: PropertyDefinition[];
  unusedDefinitions: PropertyDefinition[];
  propertiesClient: PropertiesPort;
  onReuse: (definition: PropertyDefinition) => void;
  onCreated: (definition: PropertyDefinition) => void;
  onNotify: (message: string) => void;
}) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<"existing" | "new">("existing");
  const [name, setName] = useState("");
  const [manualId, setManualId] = useState("");
  const [type, setType] = useState<PropertyType>("text");
  const [options, setOptions] = useState<string[]>([]);
  const [optionInput, setOptionInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const nameComposing = useRef(false);
  const optionComposing = useRef(false);

  useEffect(() => {
    if (!open) return;
    setMode(unusedDefinitions.length > 0 ? "existing" : "new");
    setName("");
    setManualId("");
    setType("text");
    setOptions([]);
    setOptionInput("");
    setError(null);
    setBusy(false);
  }, [open, unusedDefinitions.length]);

  const byId = useMemo(() => new Map(definitions.map((def) => [def.id, def])), [definitions]);
  const autoId = useMemo(
    () => (name.trim() ? collisionFreePropertyId(name.trim(), byId.keys()).id : ""),
    [name, byId],
  );
  const baseId = useMemo(() => (name.trim() ? propertyIdBase(name.trim()) : ""), [name]);
  const normalizedManual = manualId.trim().toLowerCase();
  const manualInvalid = Boolean(normalizedManual) && !isValidPropertyId(normalizedManual);
  const manualCollision = normalizedManual ? byId.get(normalizedManual) : undefined;
  const baseCollision = baseId ? byId.get(baseId) : undefined;

  function resetAndClose(next: boolean) {
    if (busy) return;
    onOpenChange(next);
  }

  function reuse(def: PropertyDefinition) {
    onReuse(def);
    resetAndClose(false);
  }

  function addOptionChip() {
    if (optionComposing.current) return;
    const value = optionInput.trim();
    if (!value) return;
    if (!validatePropertyOptionValue(value)) {
      setError(t("noteProperties.invalidOption"));
      return;
    }
    if (options.includes(value)) {
      setError(t("noteProperties.duplicateOption"));
      return;
    }
    if (options.length >= MAX_SELECT_OPTIONS) {
      setError(t("collections.errors.optionLimitExceeded"));
      return;
    }
    setOptions((prev) => [...prev, value]);
    setOptionInput("");
    setError(null);
  }

  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (nameComposing.current || optionComposing.current || busy) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError(t("collections.propertyNameRequired"));
      return;
    }
    if (!validatePropertyName(trimmed)) {
      setError(t("collections.propertyNameInvalid", { max: MAX_PROPERTY_NAME }));
      return;
    }
    const pendingOption = optionInput.trim();
    const optionValues = [...options];
    if (
      (type === "select" || type === "multi_select") &&
      pendingOption &&
      !optionValues.includes(pendingOption)
    ) {
      optionValues.push(pendingOption);
    }
    if (type === "select" || type === "multi_select") {
      if (optionValues.length > MAX_SELECT_OPTIONS) {
        setError(t("collections.errors.optionLimitExceeded"));
        return;
      }
      for (const value of optionValues) {
        if (!validatePropertyOptionValue(value)) {
          setError(t("noteProperties.invalidOption"));
          return;
        }
      }
      if (new Set(optionValues).size !== optionValues.length) {
        setError(t("noteProperties.duplicateOption"));
        return;
      }
    }
    let id: string;
    if (normalizedManual) {
      if (!isValidPropertyId(normalizedManual)) {
        setError(t("noteProperties.invalidId"));
        return;
      }
      const collision = byId.get(normalizedManual);
      if (collision) {
        setError(
          collision.type === type
            ? t("noteProperties.idInUseReuse")
            : t("noteProperties.idInUseConflict", { id: collision.id }),
        );
        return;
      }
      id = normalizedManual;
    } else {
      id = collisionFreePropertyId(trimmed, byId.keys()).id;
    }
    setBusy(true);
    setError(null);
    try {
      const payload: {
        id: string;
        name: string;
        type: PropertyType;
        options?: PropertyOption[];
      } = { id, name: trimmed, type };
      if (type === "select" || type === "multi_select") {
        payload.options = optionValues.map((value, index) => ({
          value,
          color: PROPERTY_OPTION_COLORS[index % PROPERTY_OPTION_COLORS.length],
        }));
      }
      const created = await propertiesClient.create(payload);
      onNotify(t("noteProperties.createdPropertyToast", { name: created.name }));
      onCreated(created);
      resetAndClose(false);
    } catch (err) {
      const status =
        err && typeof err === "object" && "status" in err
          ? Number((err as { status?: unknown }).status)
          : 0;
      const code = err instanceof Error ? err.message : "";
      if (status === 409 && code === "property_id_in_use") {
        setError(t("noteProperties.idInUseRefetched"));
      } else if (code === "option_limit_exceeded") {
        setError(t("collections.errors.optionLimitExceeded"));
      } else {
        setError(err instanceof Error && err.message ? err.message : t("noteProperties.saveError"));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={resetAndClose}>
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content
          className="radix-content dlg nprops-add-dlg"
          onEscapeKeyDown={(e) => {
            if (nameComposing.current || optionComposing.current) e.preventDefault();
          }}
        >
          <header className="col-dlg-head">
            <Dialog.Title className="col-dlg-title">{t("noteProperties.addProperty")}</Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" className="btn icon" aria-label={t("common.close")}>
                <Icon name="x" />
              </button>
            </Dialog.Close>
          </header>
          <Dialog.Description className="col-dlg-desc">
            {t("noteProperties.addPropertyDescription")}
          </Dialog.Description>
          <Tabs.Root
            value={mode}
            onValueChange={(value) => setMode(value === "new" ? "new" : "existing")}
            className="nprops-tabs"
          >
            <Tabs.List
              className="nprops-mode-tabs"
              aria-label={t("noteProperties.addPropertyModeLabel")}
            >
              <Tabs.Trigger value="existing" className="btn line nprops-tab">
                {t("noteProperties.existingPropertyTab")}
              </Tabs.Trigger>
              <Tabs.Trigger value="new" className="btn line nprops-tab">
                {t("noteProperties.newPropertyTab")}
              </Tabs.Trigger>
            </Tabs.List>
            <Tabs.Content value="existing" className="nprops-existing-list">
              {unusedDefinitions.length === 0 ? (
                <p className="nprops-empty">{t("noteProperties.noUnusedProperties")}</p>
              ) : (
                unusedDefinitions.map((def) => (
                  <button
                    key={def.id}
                    type="button"
                    className="nprops-existing-item"
                    onClick={() => reuse(def)}
                  >
                    <b>{def.name}</b>
                    <span className="col-type-badge">
                      {t(`noteProperties.typeLabels.${def.type}`)}
                    </span>
                  </button>
                ))
              )}
            </Tabs.Content>
            <Tabs.Content value="new" className="nprops-new-prop-wrap">
              <form className="nprops-new-prop-form" onSubmit={create} noValidate>
                <label className="agent-field-label">
                  <span>{t("noteProperties.propertyNameLabel")}</span>
                  <input
                    className="field"
                    autoFocus
                    maxLength={MAX_PROPERTY_NAME}
                    aria-label={t("noteProperties.propertyNameLabel")}
                    placeholder={t("noteProperties.propertyNamePlaceholder")}
                    value={name}
                    onChange={(e) => {
                      setName(e.target.value);
                      setError(null);
                    }}
                    onCompositionStart={() => {
                      nameComposing.current = true;
                    }}
                    onCompositionEnd={() => {
                      nameComposing.current = false;
                    }}
                  />
                </label>
                <label className="agent-field-label">
                  <span>{t("noteProperties.propertyTypeLabel")}</span>
                  <select
                    className="field"
                    aria-label={t("noteProperties.propertyTypeLabel")}
                    value={type}
                    onChange={(e) => {
                      setType(e.target.value as PropertyType);
                      setError(null);
                    }}
                  >
                    {PROPERTY_TYPES.map((pt) => (
                      <option key={pt} value={pt}>
                        {t(`noteProperties.typeLabels.${pt}`)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="agent-field-label">
                  <span>{t("noteProperties.propertyIdLabel")}</span>
                  <input
                    className="field"
                    aria-label={t("noteProperties.propertyIdLabel")}
                    aria-invalid={manualInvalid || undefined}
                    placeholder={autoId || t("noteProperties.propertyIdPlaceholder")}
                    value={manualId}
                    onChange={(e) => {
                      setManualId(e.target.value);
                      setError(null);
                    }}
                  />
                </label>
                {manualInvalid ? (
                  <p className="nprops-field-hint nprops-field-error" role="alert">
                    {t("noteProperties.invalidId")}
                  </p>
                ) : manualCollision ? (
                  <div className="nprops-collision-notice" role="status">
                    <span>
                      {manualCollision.type === type
                        ? t("noteProperties.idInUseReuse")
                        : t("noteProperties.idInUseConflict", { id: manualCollision.id })}
                    </span>
                    {manualCollision.type === type && (
                      <button
                        type="button"
                        className="btn line"
                        onClick={() => reuse(manualCollision)}
                      >
                        {t("noteProperties.reuseExisting", { name: manualCollision.name })}
                      </button>
                    )}
                  </div>
                ) : !normalizedManual && name.trim() ? (
                  <div className="nprops-field-hint-row">
                    <span className="nprops-field-hint">
                      {t("noteProperties.idSuggestion", { id: autoId })}
                    </span>
                    {baseCollision && baseCollision.type === type && (
                      <button
                        type="button"
                        className="btn line"
                        onClick={() => reuse(baseCollision)}
                      >
                        {t("noteProperties.reuseExisting", { name: baseCollision.name })}
                      </button>
                    )}
                  </div>
                ) : null}
                {(type === "select" || type === "multi_select") && (
                  <div className="nprops-options-builder">
                    <span className="agent-field-label">
                      {t("noteProperties.optionsLabel", { max: MAX_SELECT_OPTIONS })}
                    </span>
                    <div className="nprops-option-chips">
                      {options.map((opt) => (
                        <span key={opt} className="property-option color-gray">
                          {opt}
                          <button
                            type="button"
                            className="nprops-pill-x"
                            aria-label={`${opt} ${t("noteProperties.removeValue")}`}
                            onClick={() =>
                              setOptions((prev) => prev.filter((item) => item !== opt))
                            }
                          >
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                    <div className="nprops-option-input-row">
                      <input
                        className="field"
                        maxLength={MAX_OPTION_VALUE}
                        aria-label={t("noteProperties.addOptionPlaceholder")}
                        placeholder={t("noteProperties.addOptionPlaceholder")}
                        value={optionInput}
                        onChange={(e) => {
                          setOptionInput(e.target.value);
                          setError(null);
                        }}
                        onCompositionStart={() => {
                          optionComposing.current = true;
                        }}
                        onCompositionEnd={() => {
                          optionComposing.current = false;
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            if (e.nativeEvent.isComposing || optionComposing.current) {
                              e.preventDefault();
                              return;
                            }
                            e.preventDefault();
                            addOptionChip();
                          } else if (e.key === "Escape") {
                            e.stopPropagation();
                          }
                        }}
                      />
                      <button type="button" className="btn line" onClick={addOptionChip}>
                        {t("noteProperties.addOptionButton")}
                      </button>
                    </div>
                  </div>
                )}
                {error && (
                  <div className="col-inline-error" role="alert" aria-live="assertive">
                    {error}
                  </div>
                )}
                <div className="col-dlg-actions">
                  <Dialog.Close asChild>
                    <button type="button" className="btn line" disabled={busy}>
                      {t("common.cancel")}
                    </button>
                  </Dialog.Close>
                  <button
                    type="submit"
                    className="btn pri"
                    disabled={busy || !name.trim() || manualInvalid}
                  >
                    {t("noteProperties.createPropertyButton")}
                  </button>
                </div>
              </form>
            </Tabs.Content>
          </Tabs.Root>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function originFromSent(pre: ItemPreconditions, sent: ItemRevisionTuple): ItemPreconditions {
  return {
    ...pre,
    expectedRev: sent.rev,
    expectedNoteRev: sent.noteRev ?? pre.expectedNoteRev,
    expectedPropertiesRev: sent.propertiesRev ?? pre.expectedPropertiesRev,
    expectedContentRev: sent.contentRev ?? pre.expectedContentRev,
  };
}

function advanceAfterResult(
  pre: ItemPreconditions | null | undefined,
  result: MutationResult,
): ItemPreconditions | null {
  if (!pre || typeof result.itemRev !== "number") return null;
  const sent = result.sentTuple ?? {
    rev: pre.expectedRev,
    noteRev: pre.expectedNoteRev,
    propertiesRev: pre.expectedPropertiesRev,
    contentRev: pre.expectedContentRev,
  };
  const base = originFromSent(pre, sent);
  const next = advanceOriginAcrossAck(base, {
    from: sent,
    to: {
      rev: result.itemRev,
      noteRev: result.noteRev ?? null,
      propertiesRev: result.propertiesRev ?? null,
      contentRev: result.contentRev ?? null,
    },
  });
  return (
    next ?? {
      ...base,
      expectedRev: result.itemRev,
      expectedNoteRev: result.noteRev ?? base.expectedNoteRev,
      expectedPropertiesRev: result.propertiesRev ?? base.expectedPropertiesRev,
      expectedContentRev: base.expectedContentRev ?? result.contentRev,
    }
  );
}

/* ----------------------- Inline cell value picker/editor ------------------- */

type AcknowledgedCell = { rev: number; value: unknown };

/** Queue-aware inline picker for a collection item cell (table, board, peek). */
export function PropertyCellEditor({
  item,
  field,
  canEdit,
  hasConflict = false,
  resetToken,
  acknowledgedCell = null,
  pending,
  getOriginRev,
  getOriginPreconditions,
  onCommit,
  onQueueDelta,
  onItemAckSubscribe,
  registry,
  commitKey,
}: {
  item: CollectionItem;
  field: CollectionField;
  canEdit: boolean;
  hasConflict?: boolean;
  resetToken: number;
  acknowledgedCell?: AcknowledgedCell | null;
  pending: boolean;
  getOriginRev?: (itemId: string, displayedRev: number) => number;
  getOriginPreconditions?: (
    itemId: string,
    displayedRev?: number,
    fallbackItem?: CollectionItem | null,
  ) => ItemPreconditions;
  onCommit: (
    item: CollectionItem,
    field: CollectionField,
    value: unknown,
    preconditions?: ItemPreconditions,
  ) => Promise<MutationResult>;
  onQueueDelta?: (itemId: string, delta: 1 | -1) => void;
  onItemAckSubscribe?: (itemId: string, listener: (ack: ItemAckEdge) => void) => () => void;
  registry?: { current: Map<string, () => Promise<boolean>> };
  commitKey?: string;
}) {
  const { t } = useTranslation();
  const activeAck = acknowledgedCell && acknowledgedCell.rev > item.rev ? acknowledgedCell : null;
  const rawValue = activeAck ? activeAck.value : ownValue(item.values, field.id);
  const sourceRev = activeAck ? activeAck.rev : item.rev;
  const serverText =
    field.type === "multi_select"
      ? Array.isArray(rawValue)
        ? rawValue.join(", ")
        : ""
      : rawValue === undefined || rawValue === null
        ? ""
        : typeof rawValue === "boolean"
          ? String(rawValue)
          : String(rawValue);
  const serverChecked = Boolean(rawValue);
  const serverUnset = field.type === "checkbox" && (rawValue === undefined || rawValue === null);
  const serverMulti = Array.isArray(rawValue) ? rawValue.map(String) : [];
  const serverMultiKey = serverMulti.join("\u0000");
  const multiOptions = field.options ?? [];
  const multiToggle = field.type === "multi_select" && multiOptions.length > 0;
  const [draft, setDraft] = useState(serverText);
  const [checked, setChecked] = useState(serverChecked);
  const [unset, setUnset] = useState(serverUnset);
  const [selected, setSelected] = useState<string[]>(serverMulti);
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "rejected">("idle");
  const [error, setError] = useState<string | null>(null);
  const [capNoticeDismissed, setCapNoticeDismissed] = useState(false);
  const [multiOpen, setMultiOpen] = useState(false);
  const [multiPosition, setMultiPosition] = useState<{ left: number; top: number } | null>(null);
  const multiRootRef = useRef<HTMLSpanElement>(null);
  const multiTriggerRef = useRef<HTMLButtonElement>(null);
  const multiPopoverRef = useRef<HTMLDivElement>(null);
  const multiPointerDownRef = useRef(false);
  const multiOpenedByFocusRef = useRef(false);
  const inFlight = useRef<Promise<boolean> | null>(null);
  const inFlightValueRef = useRef<{ has: boolean; raw: unknown }>({ has: false, raw: undefined });
  const queuedRef = useRef<{ has: boolean; raw: unknown }>({ has: false, raw: undefined });
  const ackRevRef = useRef(sourceRev);
  const latestDraftRef = useRef<unknown>(
    field.type === "checkbox"
      ? serverChecked
      : field.type === "multi_select"
        ? serverMulti
        : serverText,
  );
  const draftOriginRef = useRef<ItemPreconditions | null>(null);
  const conflictedRef = useRef(false);
  const blurBlockedRef = useRef<unknown>(undefined);
  const ime = useIme();

  function captureOrigin() {
    if (draftOriginRef.current === null) {
      draftOriginRef.current = getOriginPreconditions?.(item.id, item.rev, item) ?? {
        expectedCollectionRev: 1,
        expectedRev: getOriginRev?.(item.id, item.rev) ?? item.rev,
        expectedNoteRev: item.note_rev,
        expectedPropertiesRev: item.properties_rev,
      };
    }
  }

  useEffect(() => {
    if (!onItemAckSubscribe) return;
    return onItemAckSubscribe(item.id, (ack) => {
      if (conflictedRef.current) return;
      const cur = draftOriginRef.current;
      if (!cur) return;
      const next = advanceOriginAcrossAck(cur, ack);
      if (next) draftOriginRef.current = next;
    });
  }, [onItemAckSubscribe, item.id]);

  useEffect(() => {
    queuedRef.current = { has: false, raw: undefined };
    draftOriginRef.current = null;
    conflictedRef.current = false;
    blurBlockedRef.current = undefined;
    setMultiOpen(false);
    setMultiPosition(null);
    ackRevRef.current = sourceRev;
    latestDraftRef.current =
      field.type === "checkbox"
        ? serverChecked
        : field.type === "multi_select"
          ? serverMulti
          : serverText;
    setDraft(serverText);
    setChecked(serverChecked);
    setUnset(serverUnset);
    setSelected(serverMulti);
    setDirty(false);
    setStatus("idle");
    setError(null);
    setCapNoticeDismissed(false);
  }, [resetToken]);

  // Synchronize before an unlocked sibling can receive its next input.
  React.useLayoutEffect(() => {
    if (status === "rejected" && acknowledgedCell && acknowledgedCell.rev > ackRevRef.current) {
      clearToServer();
      return;
    }
    if (dirty) return;
    if (sourceRev < ackRevRef.current) return;
    ackRevRef.current = sourceRev;
    latestDraftRef.current =
      field.type === "checkbox"
        ? serverChecked
        : field.type === "multi_select"
          ? serverMulti
          : serverText;
    setDraft(serverText);
    setChecked(serverChecked);
    setUnset(serverUnset);
    setSelected(serverMulti);
  }, [
    serverText,
    serverChecked,
    serverUnset,
    serverMultiKey,
    sourceRev,
    dirty,
    status,
    acknowledgedCell,
  ]);

  async function commitRaw(
    raw: unknown,
    preconditions?: ItemPreconditions,
  ): Promise<MutationResult> {
    if (!canEdit) return { ok: true };
    const serialized = serializeCellValue(field, raw, rawValue);
    if (!serialized.ok) {
      setStatus("rejected");
      setError(t(`collections.cellErrors.${serialized.error}` as never));
      return { ok: false };
    }
    setStatus("saving");
    setError(null);
    inFlightValueRef.current = { has: true, raw };
    const result = await onCommit(item, field, serialized.value, preconditions);
    if (result.ok) {
      blurBlockedRef.current = undefined;
      if (typeof result.itemRev === "number") {
        ackRevRef.current = Math.max(ackRevRef.current, result.itemRev);
      }
      const advanced = advanceAfterResult(preconditions ?? draftOriginRef.current, result);
      if (!queuedRef.current.has && Object.is(latestDraftRef.current, raw)) {
        draftOriginRef.current = null;
        setDirty(false);
        setStatus("saved");
      } else if (advanced) {
        draftOriginRef.current = advanced;
      }
      return result;
    }
    queuedRef.current = { has: false, raw: undefined };
    if (Object.is(latestDraftRef.current, raw)) blurBlockedRef.current = raw;
    if (result.status === 409) conflictedRef.current = true;
    setStatus("rejected");
    setError(result.message || t("errors.requestFailed"));
    return result;
  }

  function commitValue(raw: unknown): Promise<boolean> {
    if (inFlight.current) {
      if (inFlightValueRef.current.has && Object.is(inFlightValueRef.current.raw, raw)) {
        queuedRef.current = { has: false, raw: undefined };
        return inFlight.current;
      }
      queuedRef.current = { has: true, raw };
      setDirty(true);
      return inFlight.current;
    }
    onQueueDelta?.(item.id, 1);
    const pendingRun = (async (): Promise<boolean> => {
      let nextRaw = raw;
      let nextPre: ItemPreconditions | undefined = draftOriginRef.current ?? undefined;
      while (true) {
        const result = await commitRaw(nextRaw, nextPre);
        if (!result.ok) return false;
        if (!queuedRef.current.has) return true;
        nextRaw = queuedRef.current.raw;
        queuedRef.current = { has: false, raw: undefined };
        const advanced = advanceAfterResult(nextPre, result);
        if (advanced) {
          nextPre = advanced;
          draftOriginRef.current = nextPre;
        }
      }
    })().finally(() => {
      inFlight.current = null;
      inFlightValueRef.current = { has: false, raw: undefined };
      onQueueDelta?.(item.id, -1);
    });
    inFlight.current = pendingRun;
    return pendingRun;
  }

  async function commitDraft(): Promise<boolean> {
    if (hasConflict || conflictedRef.current) return false;
    if (!dirty) return true;
    return commitValue(
      field.type === "checkbox"
        ? checked
        : field.type === "multi_select"
          ? multiToggle
            ? selected
            : draft
          : draft,
    );
  }
  useCommitRegistration(registry, commitKey ?? "", commitDraft);

  function clearToServer() {
    draftOriginRef.current = null;
    conflictedRef.current = false;
    blurBlockedRef.current = undefined;
    setMultiOpen(false);
    setDraft(serverText);
    setChecked(serverChecked);
    setUnset(serverUnset);
    setSelected(serverMulti);
    setDirty(false);
    setStatus("idle");
    setError(null);
  }

  useEffect(() => {
    if (!multiOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (multiRootRef.current?.contains(target) || multiPopoverRef.current?.contains(target)) {
        return;
      }
      setMultiOpen(false);
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as Node;
      if (multiRootRef.current?.contains(target) || multiPopoverRef.current?.contains(target)) {
        return;
      }
      setMultiOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setMultiOpen(false);
      multiTriggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("keydown", onKey);
    };
  }, [multiOpen]);

  useLayoutEffect(() => {
    if (!multiOpen) return;
    const update = () => {
      const rect = multiTriggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.min(280, window.innerWidth - 16);
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
      const estimated = 220;
      let top = rect.bottom + 4;
      if (top + estimated > window.innerHeight - 8) {
        top = Math.max(8, rect.top - estimated - 4);
      }
      setMultiPosition({ left, top });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [multiOpen]);

  useEffect(() => {
    if (!multiOpen) return;
    const first = multiPopoverRef.current?.querySelector<HTMLElement>(
      'input[type="checkbox"], button',
    );
    first?.focus({ preventScroll: true });
  }, [multiOpen]);

  const disabled = !canEdit || (pending && !inFlight.current);
  let control: React.ReactNode;
  let overlay: React.ReactNode = null;
  if (field.type === "checkbox") {
    control = (
      <label className="col-check-hit">
        <input
          type="checkbox"
          aria-label={field.name}
          aria-checked={unset ? "mixed" : checked}
          data-unset={unset ? "true" : "false"}
          ref={(el) => {
            if (el) el.indeterminate = unset;
          }}
          checked={checked}
          disabled={disabled}
          onChange={(e) => {
            captureOrigin();
            const next = e.target.checked;
            latestDraftRef.current = next;
            setChecked(next);
            setUnset(false);
            setDirty(true);
            setStatus("idle");
            void commitValue(next);
          }}
        />
      </label>
    );
  } else if (field.type === "select" && (field.options ?? []).length > 0) {
    const options = field.options ?? [];
    const color = optionColorFor(field, draft);
    control = (
      <SelectOptionMenu
        label={field.name}
        value={draft}
        options={options}
        onChange={(next) => {
          captureOrigin();
          latestDraftRef.current = next;
          setDraft(next);
          setDirty(true);
          setStatus("idle");
          void commitValue(next);
        }}
        disabled={disabled}
        clearLabel={t("collections.clearValue")}
        wrapperClassName={`col-select-field color-${color}`}
        triggerClassName="col-select-pill"
      />
    );
  } else if (multiToggle) {
    const legacySelected = selected.filter(
      (value) => !multiOptions.some((opt) => opt.value === value),
    );
    const pills = [
      ...selected
        .filter((value) => multiOptions.some((opt) => opt.value === value))
        .map((value) => ({
          value,
          color: multiOptions.find((opt) => opt.value === value)?.color ?? "gray",
        })),
      ...legacySelected.map((value) => ({ value, color: "gray" })),
    ];
    control = (
      <>
        <span className="col-multi-field" ref={multiRootRef}>
          <button
            ref={multiTriggerRef}
            type="button"
            className="col-multi-trigger"
            aria-label={field.name}
            aria-haspopup="dialog"
            aria-expanded={multiOpen}
            disabled={disabled}
            onPointerDown={() => {
              multiPointerDownRef.current = true;
            }}
            onFocus={() => {
              if (multiPointerDownRef.current) return;
              if (!multiOpen) {
                setMultiOpen(true);
                multiOpenedByFocusRef.current = true;
              }
            }}
            onClick={() => {
              if (multiPointerDownRef.current) {
                multiPointerDownRef.current = false;
                setMultiOpen((open) => !open);
                return;
              }
              if (multiOpenedByFocusRef.current) {
                multiOpenedByFocusRef.current = false;
                return;
              }
              setMultiOpen((open) => !open);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && multiOpen) {
                e.stopPropagation();
                setMultiOpen(false);
              }
            }}
          >
            {pills.length === 0 ? (
              <span className="col-multi-empty" aria-hidden="true">
                —
              </span>
            ) : (
              pills.map((pill) => (
                <span
                  key={pill.value}
                  className={`property-option col-multi-pill color-${pill.color}`}
                >
                  {pill.value}
                </span>
              ))
            )}
          </button>
        </span>
        {multiOpen &&
          createPortal(
            <div
              ref={multiPopoverRef}
              className="col-multi-pop"
              role="dialog"
              aria-label={field.name}
              style={{
                position: "fixed",
                left: multiPosition?.left ?? 0,
                top: multiPosition?.top ?? 0,
                visibility: multiPosition ? "visible" : "hidden",
              }}
            >
              <span
                className="property-option-row col-multi-options"
                role="group"
                aria-label={field.name}
              >
                {legacySelected.map((val) => (
                  <label
                    key={`legacy:${val}`}
                    className="col-check-inline col-check-legacy"
                    data-legacy="true"
                  >
                    <input
                      type="checkbox"
                      checked
                      disabled={disabled}
                      onChange={() => {
                        const next = selected.filter((v) => v !== val);
                        captureOrigin();
                        latestDraftRef.current = next;
                        setSelected(next);
                        setDirty(true);
                        setStatus("idle");
                        void commitValue(next);
                      }}
                    />
                    <span>{val}</span>
                  </label>
                ))}
                {multiOptions.map((opt) => {
                  const isSelected = selected.includes(opt.value);
                  const atCap = !isSelected && selected.length >= 20;
                  return (
                    <label key={opt.value} className="col-check-inline">
                      <input
                        type="checkbox"
                        checked={isSelected}
                        disabled={disabled || atCap}
                        onChange={(e) => {
                          const next = e.target.checked
                            ? [...selected, opt.value]
                            : selected.filter((v) => v !== opt.value);
                          if (next.length < 20) setCapNoticeDismissed(false);
                          captureOrigin();
                          latestDraftRef.current = next;
                          setSelected(next);
                          setDirty(true);
                          setStatus("idle");
                          void commitValue(next);
                        }}
                      />
                      <span>{opt.value}</span>
                    </label>
                  );
                })}
              </span>
              {selected.length >= 20 && !capNoticeDismissed && (
                <span className="col-multi-cap" role="status" aria-live="polite">
                  <span>{t("collections.multiSelectCap", { max: 20 })}</span>
                  <button
                    type="button"
                    className="col-multi-cap-dismiss"
                    aria-label={t("common.close")}
                    onClick={() => setCapNoticeDismissed(true)}
                  >
                    <Icon name="x" />
                  </button>
                </span>
              )}
            </div>,
            document.body,
          )}
      </>
    );
  } else {
    control = (
      <input
        className={"col-cell-input" + (field.type === "date" ? " col-cell-date" : "")}
        aria-label={field.name}
        type={field.type === "date" ? "date" : field.type === "url" ? "url" : "text"}
        inputMode={field.type === "number" ? "decimal" : undefined}
        value={draft}
        disabled={disabled}
        placeholder={
          field.type === "url" ? "https://…" : field.type === "multi_select" ? "a, b" : "—"
        }
        onChange={(e) => {
          captureOrigin();
          blurBlockedRef.current = undefined;
          latestDraftRef.current = e.target.value;
          setDraft(e.target.value);
          setDirty(true);
          setStatus("idle");
        }}
        onCompositionStart={ime.onCompositionStart}
        onCompositionEnd={ime.onCompositionEnd}
        onBlur={() =>
          ime.blur(() => {
            if (hasConflict || conflictedRef.current) return;
            if (
              blurBlockedRef.current !== undefined &&
              Object.is(latestDraftRef.current, blurBlockedRef.current)
            ) {
              return;
            }
            void commitDraft();
          })
        }
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            if (ime.enterBlocked(e)) {
              e.preventDefault();
              return;
            }
            e.preventDefault();
            if (!hasConflict && !conflictedRef.current) void commitDraft();
          } else if (e.key === "Escape") {
            clearToServer();
          }
        }}
      />
    );
  }
  return (
    <div className="col-cell-editor" data-save-state={status} data-prop={field.id}>
      {control}
      {overlay}
      {status !== "idle" && (
        <span className={`col-cell-state ${status}`} aria-live="polite">
          {status === "saving"
            ? t("common.saving")
            : status === "saved"
              ? t("common.saved")
              : t("collections.rejected")}
        </span>
      )}
      {status === "rejected" && conflictedRef.current && (
        <span className="col-cell-conflict" role="alert">
          <span>
            {t("noteProperties.serverValue")}: {serverText || "—"}
          </span>
          <button
            type="button"
            className="col-cell-action"
            disabled={disabled || hasConflict}
            onClick={() => {
              const origin = getOriginPreconditions?.(item.id, item.rev, item);
              draftOriginRef.current = origin ?? {
                expectedCollectionRev: 1,
                expectedRev: item.rev,
                expectedNoteRev: item.note_rev,
                expectedPropertiesRev: item.properties_rev,
              };
              conflictedRef.current = false;
              blurBlockedRef.current = undefined;
              setStatus("idle");
              setError(null);
              void commitDraft();
            }}
          >
            {t("noteProperties.applyMyChanges")}
          </button>
          <button type="button" className="col-cell-action" onClick={clearToServer}>
            {t("noteProperties.useServerValue")}
          </button>
        </span>
      )}
      {status === "rejected" && !conflictedRef.current && (
        <span className="col-cell-error" role="alert">
          {error}{" "}
          <button
            type="button"
            className="col-cell-retry"
            disabled={disabled || hasConflict}
            onClick={() => void commitDraft()}
          >
            {t("common.retry")}
          </button>
        </span>
      )}
    </div>
  );
}
