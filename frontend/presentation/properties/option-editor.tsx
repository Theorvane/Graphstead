import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  CollectionField,
  PropertyOption,
  PropertyOptionColor,
} from "../../contracts/properties";
import { PROPERTY_OPTION_COLORS } from "../../contracts/properties";
import {
  MAX_OPTION_VALUE,
  MAX_SELECT_OPTIONS,
  validatePropertyOptionValue,
} from "../../domain/property-values";
import { Icon } from "../icon";
import { SelectOptionMenu } from "./select-option-menu";

/** Edit ordered options of a select / multi-select field with explicit remaps. */
export function OptionEditor({
  field,
  busy,
  onApplyOption,
  onMoveOption,
  onAddOption,
  onRemoveOption,
}: {
  field: CollectionField;
  busy: boolean;
  onApplyOption: (
    field: CollectionField,
    index: number,
    nextValue: string,
    nextColor: PropertyOptionColor,
  ) => Promise<void>;
  onMoveOption: (field: CollectionField, index: number, delta: -1 | 1) => Promise<void>;
  onAddOption: (
    field: CollectionField,
    value: string,
    color: PropertyOptionColor,
  ) => Promise<boolean>;
  onRemoveOption: (
    field: CollectionField,
    value: string,
    remapTarget: string | null,
  ) => Promise<void>;
}) {
  const { t } = useTranslation();
  const options = field.options ?? [];
  const colorOptions = PROPERTY_OPTION_COLORS.map((color) => ({
    value: color,
    color,
    label: t(`collections.colors.${color}`),
  }));
  const [edits, setEdits] = useState<Map<string, string>>(() => new Map());
  const [colors, setColors] = useState<Map<string, PropertyOptionColor>>(() => new Map());
  const [newValue, setNewValue] = useState("");
  const [newColor, setNewColor] = useState<PropertyOptionColor>("gray");
  const [removing, setRemoving] = useState<string | null>(null);
  const [remapTarget, setRemapTarget] = useState<string>("__clear__");
  const [localError, setLocalError] = useState<string | null>(null);

  function setEdit(key: string, value: string) {
    setEdits((prev) => new Map(prev).set(key, value));
  }
  function setColor(key: string, value: PropertyOptionColor) {
    setColors((prev) => new Map(prev).set(key, value));
  }

  async function apply(index: number) {
    const option = options[index];
    const key = option.value;
    const nextValue = (edits.get(key) ?? option.value).trim();
    const nextColor = colors.get(key) ?? option.color;
    if (!nextValue) {
      setLocalError(t("collections.optionValueRequired"));
      return;
    }
    if (!validatePropertyOptionValue(nextValue)) {
      setLocalError(t("collections.optionValueInvalid", { max: MAX_OPTION_VALUE }));
      return;
    }
    if (nextValue !== option.value && options.some((o) => o.value === nextValue)) {
      setLocalError(t("collections.optionDuplicate"));
      return;
    }
    setLocalError(null);
    await onApplyOption(field, index, nextValue, nextColor);
    setEdits((prev) => {
      const next = new Map(prev);
      next.delete(key);
      next.delete(nextValue);
      return next;
    });
    setColors((prev) => {
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
  }

  async function add() {
    const value = newValue.trim();
    if (!value) {
      setLocalError(t("collections.optionValueRequired"));
      return;
    }
    if (!validatePropertyOptionValue(value)) {
      setLocalError(t("collections.optionValueInvalid", { max: MAX_OPTION_VALUE }));
      return;
    }
    if (options.some((o) => o.value === value)) {
      setLocalError(t("collections.optionDuplicate"));
      return;
    }
    if (options.length >= MAX_SELECT_OPTIONS) {
      setLocalError(t("collections.errors.optionLimitExceeded"));
      return;
    }
    setLocalError(null);
    if (await onAddOption(field, value, newColor)) setNewValue("");
  }

  async function confirmRemove(value: string) {
    setLocalError(null);
    await onRemoveOption(field, value, remapTarget === "__clear__" ? null : remapTarget);
    setRemoving(null);
    setRemapTarget("__clear__");
  }

  return (
    <div className="col-option-manager">
      {options.map((option, index) => {
        const editValue = edits.get(option.value) ?? option.value;
        const editColor = colors.get(option.value) ?? option.color;
        const isRemoving = removing === option.value;
        return (
          <div key={option.value} className="col-option-row">
            <span className={`property-option color-${editColor}`}>
              {editValue || option.value}
            </span>
            <input
              className="field col-option-input"
              aria-label={t("collections.optionValueLabel")}
              value={editValue}
              onChange={(e) => setEdit(option.value, e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void apply(index);
                }
              }}
            />
            <SelectOptionMenu
              label={t("collections.optionColorLabel")}
              value={editColor}
              options={colorOptions}
              onChange={(next) => setColor(option.value, next as PropertyOptionColor)}
              allowClear={false}
              swatches
              triggerClassName="col-option-color-select"
            />
            <button
              type="button"
              className="btn line"
              disabled={busy}
              onClick={() => void apply(index)}
            >
              {t("collections.applyOption")}
            </button>
            <button
              type="button"
              className="btn icon"
              aria-label={t("collections.moveOptionUp")}
              disabled={busy || index === 0}
              onClick={() => void onMoveOption(field, index, -1)}
            >
              ↑
            </button>
            <button
              type="button"
              className="btn icon"
              aria-label={t("collections.moveOptionDown")}
              disabled={busy || index === options.length - 1}
              onClick={() => void onMoveOption(field, index, 1)}
            >
              ↓
            </button>
            <button
              type="button"
              className="btn icon"
              aria-label={t("collections.removeOption")}
              disabled={busy}
              onClick={() => setRemoving(isRemoving ? null : option.value)}
            >
              <Icon name="trash" />
            </button>
            {isRemoving && (
              <div
                className="col-option-remove"
                role="group"
                aria-label={t("collections.removeOption")}
              >
                <label>
                  <span>{t("collections.removeOptionTarget")}</span>
                  <select
                    className="field"
                    aria-label={t("collections.removeOptionTarget")}
                    value={remapTarget}
                    onChange={(e) => setRemapTarget(e.target.value)}
                  >
                    <option value="__clear__">{t("collections.clearValue")}</option>
                    {options
                      .filter((o) => o.value !== option.value)
                      .map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.value}
                        </option>
                      ))}
                  </select>
                </label>
                <button
                  type="button"
                  className="btn danger"
                  disabled={busy}
                  onClick={() => void confirmRemove(option.value)}
                >
                  {t("collections.confirmRemoveOption")}
                </button>
                <button type="button" className="btn line" onClick={() => setRemoving(null)}>
                  {t("common.cancel")}
                </button>
              </div>
            )}
          </div>
        );
      })}
      <div className="col-option-add">
        <input
          className="field"
          aria-label={t("collections.optionAddPlaceholder")}
          placeholder={t("collections.optionAddPlaceholder")}
          value={newValue}
          onChange={(e) => setNewValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void add();
            }
          }}
        />
        <SelectOptionMenu
          label={t("collections.optionColorLabel")}
          value={newColor}
          options={colorOptions}
          onChange={(next) => setNewColor(next as PropertyOptionColor)}
          allowClear={false}
          swatches
          triggerClassName="col-option-color-select"
        />
        <button type="button" className="btn line" disabled={busy} onClick={() => void add()}>
          {t("collections.addOption")}
        </button>
      </div>
      {localError && (
        <div className="col-inline-error" role="alert">
          {localError}
        </div>
      )}
    </div>
  );
}

export function optionColorLabel(color: PropertyOptionColor, t: (key: string) => string): string {
  return t(`collections.colors.${color}`);
}

export type { PropertyOption };
