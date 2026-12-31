import React, { useEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useTranslation } from "react-i18next";
import type { Collection, CollectionsPort } from "../../contracts/collections";
import type {
  CollectionField,
  PropertiesPort,
  PropertyOption,
  PropertyOptionColor,
  PropertyType,
} from "../../contracts/properties";
import { PROPERTY_TYPES } from "../../contracts/properties";
import {
  MAX_OPTION_VALUE,
  MAX_PROPERTY_NAME,
  MAX_SELECT_OPTIONS,
  cloneFieldOptions,
  validatePropertyOptionValue,
} from "../../domain/property-values";
import { Icon } from "../icon";
import { OptionEditor } from "./option-editor";
import { SchemaConflictNotice } from "./property-conflict";
import { fieldFromGlobal, newFieldId, parseOptionList, useCatalogDraft } from "./use-catalog-draft";

/** Collection schema manager: local labels, ordered fields, option catalog and reuse. */
export function PropertyManagerDialog({
  open,
  onOpenChange,
  collection,
  collectionsClient,
  propertiesClient,
  refetchCollection,
  onSaved,
  onNotify,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  collection: Collection;
  collectionsClient: CollectionsPort;
  propertiesClient: PropertiesPort;
  refetchCollection: () => Promise<Collection | null>;
  onSaved: (collection: Collection) => void;
  onNotify: (message: string) => void;
}) {
  const { t } = useTranslation();
  const draft = useCatalogDraft({
    open,
    collection,
    collectionsClient,
    propertiesClient,
    refetchCollection,
    onSaved,
    onNotify,
  });
  const [nameEdits, setNameEdits] = useState<Map<string, string>>(() => new Map());
  const [deletingFieldId, setDeletingFieldId] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [newType, setNewType] = useState<PropertyType>("text");
  const [newOptions, setNewOptions] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setNameEdits(new Map());
    setDeletingFieldId(null);
    setNewName("");
    setNewType("text");
    setNewOptions("");
    setLocalError(null);
  }, [open]);

  async function commitRename(field: CollectionField) {
    const raw = (nameEdits.get(field.id) ?? field.name).trim();
    if (!raw || raw === field.name) {
      setNameEdits((prev) => {
        const next = new Map(prev);
        next.delete(field.id);
        return next;
      });
      return;
    }
    const next = draft
      .getFields()
      .map((item) => (item.id === field.id ? { ...item, name: raw } : item));
    const res = await draft.saveFields(next);
    if (res.ok) {
      setNameEdits((prev) => {
        const nextMap = new Map(prev);
        nextMap.delete(field.id);
        return nextMap;
      });
    }
  }

  async function moveField(index: number, delta: -1 | 1) {
    const target = index + delta;
    const fields = draft.getFields();
    if (target < 0 || target >= fields.length) return;
    const next = [...fields];
    const [item] = next.splice(index, 1);
    next.splice(target, 0, item);
    await draft.saveFields(next);
  }

  async function deleteField(fieldId: string) {
    const next = draft.getFields().filter((field) => field.id !== fieldId);
    const res = await draft.saveFields(next);
    if (res.ok) setDeletingFieldId(null);
  }

  function replacedOptions(
    field: CollectionField,
    index: number,
    option: PropertyOption,
  ): PropertyOption[] {
    return (field.options ?? []).map((o, i) => (i === index ? option : o));
  }

  async function applyOption(
    field: CollectionField,
    index: number,
    nextValue: string,
    nextColor: PropertyOptionColor,
  ) {
    const current = (field.options ?? [])[index];
    if (!current) return;
    if (nextValue === current.value && nextColor === current.color) return;
    if (nextValue === current.value) {
      await draft.saveCatalogOptions(
        field,
        replacedOptions(field, index, { value: current.value, color: nextColor }),
      );
      return;
    }
    if (nextColor !== current.color) {
      await draft.saveCatalogOptions(
        field,
        replacedOptions(field, index, { value: current.value, color: nextColor }),
      );
    }
    const latest = draft.getFields();
    const source = latest.find((item) => item.id === field.id);
    if (!source) return;
    const options = (source.options ?? []).map((o, i) =>
      i === index ? { value: nextValue, color: nextColor } : o,
    );
    const next = latest.map((item) => (item.id === field.id ? { ...item, options } : item));
    await draft.saveFields(next, { [field.id]: { [current.value]: nextValue } });
  }

  async function moveOption(field: CollectionField, index: number, delta: -1 | 1) {
    const options = [...(field.options ?? [])];
    const target = index + delta;
    if (target < 0 || target >= options.length) return;
    const [item] = options.splice(index, 1);
    options.splice(target, 0, item);
    await draft.saveCatalogOptions(field, options);
  }

  async function addOption(
    field: CollectionField,
    value: string,
    color: PropertyOptionColor,
  ): Promise<boolean> {
    const fields = draft.getFields();
    const latest = fields.find((item) => item.id === field.id);
    if (!latest) return false;
    const nextFields = fields.map((item) =>
      item.id === field.id
        ? { ...item, options: [...(item.options ?? []), { value, color }] }
        : item,
    );
    const res = await draft.saveFields(nextFields);
    return res.ok;
  }

  async function removeOption(field: CollectionField, value: string, remapTarget: string | null) {
    const fields = draft.getFields();
    const nextFields = fields.map((item) =>
      item.id === field.id
        ? { ...item, options: (item.options ?? []).filter((o) => o.value !== value) }
        : item,
    );
    await draft.saveFields(nextFields, { [field.id]: { [value]: remapTarget } });
  }

  async function addField(e: React.FormEvent) {
    e.preventDefault();
    if (draft.busy) return;
    const name = newName.trim();
    if (!name) {
      setLocalError(t("collections.propertyNameRequired"));
      return;
    }
    if (!validatePropertyOptionValue(name) || [...name].length > MAX_PROPERTY_NAME) {
      setLocalError(t("collections.propertyNameInvalid", { max: MAX_PROPERTY_NAME }));
      return;
    }
    let options: PropertyOption[] = [];
    if (newType === "select" || newType === "multi_select") {
      const parsed = parseOptionList(newOptions, (key, vars) =>
        String(t(key as never, vars as never)),
      );
      if (!parsed.ok) {
        setLocalError(parsed.error);
        return;
      }
      options = parsed.options;
    }
    const existingIds = new Set(draft.fields.map((f) => f.id));
    const id = newFieldId(name, existingIds);
    const field: CollectionField = { id, name, type: newType };
    if (newType === "select" || newType === "multi_select") field.options = options;
    setLocalError(null);
    const res = await draft.saveFields([...draft.getFields(), field]);
    if (res.ok) {
      setNewName("");
      setNewOptions("");
    }
  }

  async function reuseGlobal(defId: string) {
    const def = draft.globalDefs.find((item) => item.id === defId);
    if (!def || draft.fields.some((f) => f.id === defId)) return;
    await draft.saveFields([...draft.getFields(), fieldFromGlobal(def)]);
  }

  const unusedGlobals = draft.globalDefs.filter(
    (def) => !draft.fields.some((field) => field.id === def.id),
  );

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !draft.busy && onOpenChange(next)}>
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content className="radix-content dlg col-prop-manager">
          <header className="col-dlg-head">
            <Dialog.Title className="col-dlg-title">
              {t("collections.propertiesTitle")}
            </Dialog.Title>
            <Dialog.Close asChild>
              <button
                type="button"
                className="btn icon"
                disabled={draft.busy}
                aria-label={t("common.close")}
              >
                <Icon name="x" />
              </button>
            </Dialog.Close>
          </header>
          <Dialog.Description className="col-dlg-desc">
            {t("collections.propertiesDescription")}
          </Dialog.Description>
          {draft.error && (
            <div className="col-inline-error" role="alert" aria-live="assertive">
              {draft.error}
            </div>
          )}
          {localError && (
            <div className="col-inline-error" role="alert" aria-live="assertive">
              {localError}
            </div>
          )}
          {draft.conflictVisible && (
            <SchemaConflictNotice
              message={t("collections.propertyConflictNotice")}
              busy={draft.busy}
              reloadLabel={t("common.reload")}
              onReload={() => void draft.reloadSnapshot()}
            />
          )}
          {draft.catalogConflict && (
            <div className="col-inline-error" role="alert">
              {t("collections.optionCatalogConflictNotice")}{" "}
              <button
                type="button"
                className="btn line"
                disabled={draft.busy}
                onClick={() => void draft.reloadSnapshot()}
              >
                {t("common.reload")}
              </button>
            </div>
          )}
          {draft.notice && (
            <div className="col-prop-notice" role="status" aria-live="polite">
              {draft.notice}
            </div>
          )}
          <div className="col-prop-list">
            {draft.fields.map((field, index) => {
              const renameValue = nameEdits.get(field.id) ?? field.name;
              return (
                <section key={field.id} className="col-prop-row" data-prop-id={field.id}>
                  <div className="col-prop-row-head">
                    <label className="col-prop-name-field">
                      <span className="col-field-caption">
                        {t("collections.propertyNameLabel")}
                      </span>
                      <input
                        className="field"
                        aria-label={t("collections.propertyNameLabel")}
                        value={renameValue}
                        disabled={draft.busy}
                        onChange={(e) =>
                          setNameEdits((prev) => new Map(prev).set(field.id, e.target.value))
                        }
                        onBlur={() => void commitRename(field)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            void commitRename(field);
                          }
                        }}
                      />
                    </label>
                    <label className="col-prop-type-field">
                      <span className="col-field-caption">
                        {t("collections.propertyTypeLabel")}
                      </span>
                      <select
                        className="field"
                        value={field.type}
                        disabled
                        aria-label={t("collections.propertyTypeLabel")}
                      >
                        <option value={field.type}>
                          {t(`collections.propTypes.${field.type}`)}
                        </option>
                      </select>
                    </label>
                    <span className="col-prop-id" title={field.id}>
                      ID: {field.id}
                    </span>
                    <div className="col-prop-row-actions">
                      <button
                        type="button"
                        className="btn icon"
                        aria-label={t("collections.moveUp")}
                        disabled={draft.busy || index === 0}
                        onClick={() => void moveField(index, -1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="btn icon"
                        aria-label={t("collections.moveDown")}
                        disabled={draft.busy || index === draft.fields.length - 1}
                        onClick={() => void moveField(index, 1)}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        className="btn icon"
                        aria-label={t("collections.deleteProperty")}
                        disabled={draft.busy}
                        onClick={() => setDeletingFieldId(field.id)}
                      >
                        <Icon name="trash" />
                      </button>
                    </div>
                  </div>
                  <p className="col-type-immutable">{t("collections.typeImmutable")}</p>
                  {deletingFieldId === field.id && (
                    <div
                      className="col-inline-confirm"
                      role="alertdialog"
                      aria-label={t("collections.deleteProperty")}
                    >
                      <span>{t("collections.confirmDeleteProperty", { name: field.name })}</span>
                      <button
                        type="button"
                        className="btn line"
                        onClick={() => setDeletingFieldId(null)}
                      >
                        {t("common.cancel")}
                      </button>
                      <button
                        type="button"
                        className="btn danger"
                        disabled={draft.busy}
                        onClick={() => void deleteField(field.id)}
                      >
                        {t("collections.deleteProperty")}
                      </button>
                    </div>
                  )}
                  {(field.type === "select" || field.type === "multi_select") && (
                    <OptionEditor
                      key={`${field.id}:${(field.options ?? []).map((o) => `${o.value}:${o.color}`).join("|")}`}
                      field={field}
                      busy={draft.busy}
                      onApplyOption={applyOption}
                      onMoveOption={moveOption}
                      onAddOption={addOption}
                      onRemoveOption={removeOption}
                    />
                  )}
                </section>
              );
            })}
          </div>
          {unusedGlobals.length > 0 && (
            <div className="col-global-props">
              <h3>{t("collections.globalProperties")}</h3>
              <p className="col-global-props-hint">{t("collections.globalPropertiesHint")}</p>
              <div className="col-global-props-list">
                {unusedGlobals.map((def) => (
                  <button
                    key={def.id}
                    type="button"
                    className="btn line col-global-add"
                    disabled={draft.busy}
                    aria-label={`${t("collections.addGlobalProperty")}: ${def.name}`}
                    onClick={() => void reuseGlobal(def.id)}
                  >
                    <span>{def.name}</span>
                    <span className="col-type-badge">{t(`collections.propTypes.${def.type}`)}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          <form className="col-add-prop-form" onSubmit={addField}>
            <h3>{t("collections.addProperty")}</h3>
            <div className="col-add-prop-fields">
              <input
                className="field"
                aria-label={t("collections.propertyNameLabel")}
                maxLength={MAX_PROPERTY_NAME}
                placeholder={t("collections.propertyNamePlaceholder")}
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
              />
              <select
                className="field"
                aria-label={t("collections.propertyTypeLabel")}
                value={newType}
                onChange={(e) => setNewType(e.target.value as PropertyType)}
              >
                {PROPERTY_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {t(`collections.propTypes.${type}`)}
                  </option>
                ))}
              </select>
              {(newType === "select" || newType === "multi_select") && (
                <input
                  className="field"
                  aria-label={t("collections.propertyOptionsPlaceholder")}
                  placeholder={t("collections.propertyOptionsPlaceholder")}
                  value={newOptions}
                  onChange={(e) => setNewOptions(e.target.value)}
                />
              )}
              <button type="submit" className="btn pri" disabled={draft.busy || !newName.trim()}>
                {t("collections.addPropertyButton")}
              </button>
            </div>
          </form>
          <div className="col-dlg-actions">
            <button type="button" className="btn line" onClick={() => onOpenChange(false)}>
              {t("common.close")}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export { MAX_SELECT_OPTIONS, MAX_OPTION_VALUE, cloneFieldOptions, validatePropertyOptionValue };
