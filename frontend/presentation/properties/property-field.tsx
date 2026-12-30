import React, { useRef, useState } from "react";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { useTranslation } from "react-i18next";
import type { PropertyDefinition, PropertyOptionColor } from "../../contracts/properties";
import { MAX_MULTI_SELECT, validatePropertyOptionValue } from "../../domain/property-values";
import { isComposing } from "../events";
import { Icon } from "../icon";
import { SelectOptionMenu } from "./select-option-menu";

/**
 * One inline editor shared by the document strip and the peek drawer. At rest
 * the control reads as plain text; hover/focus reveals the editable field.
 */
export function PropertyField({
  def,
  value,
  canEdit,
  blocked,
  saving,
  invalid,
  onChange,
  onCommit,
  onChangeCommit,
  onRevert,
  onError,
}: {
  def: PropertyDefinition;
  value: unknown;
  canEdit: boolean;
  blocked: boolean;
  saving: boolean;
  invalid: boolean;
  onChange: (value: unknown) => void;
  onCommit: () => void;
  onChangeCommit: (value: unknown) => void;
  onRevert: () => void;
  onError: (message: string | null) => void;
}) {
  const { t } = useTranslation();
  const disabled = !canEdit || blocked;
  const blockedRef = useRef(blocked);
  blockedRef.current = blocked;
  const composingRef = useRef(false);
  const deferredRef = useRef<(() => void) | null>(null);
  const [multiInput, setMultiInput] = useState("");
  const describedBy = invalid ? `nprops-err-${def.id}` : undefined;

  function onCompositionStart() {
    composingRef.current = true;
  }
  function onCompositionEnd() {
    composingRef.current = false;
    const fn = deferredRef.current;
    deferredRef.current = null;
    fn?.();
  }
  function handleBlur(commit: () => void) {
    if (composingRef.current) {
      deferredRef.current = () => {
        if (!blockedRef.current) commit();
      };
      return;
    }
    if (!blockedRef.current) commit();
  }
  function handleKeyDown(e: React.KeyboardEvent, commit: () => void) {
    if (e.key === "Enter") {
      if (isComposing(e) || composingRef.current) {
        e.preventDefault();
        return;
      }
      e.preventDefault();
      if (!blockedRef.current) commit();
    } else if (e.key === "Escape") {
      if (isComposing(e) || composingRef.current) return;
      e.preventDefault();
      onRevert();
    }
  }

  if (def.type === "checkbox") {
    const checked = value === true;
    return (
      <label className="nprops-check-label">
        <input
          type="checkbox"
          aria-label={def.name}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChangeCommit(e.target.checked)}
        />
        <span>{checked ? t("noteProperties.checked") : t("noteProperties.unchecked")}</span>
        {saving && (
          <span className="nprops-saving" aria-live="polite">
            …
          </span>
        )}
      </label>
    );
  }

  if (def.type === "select") {
    const current = typeof value === "string" ? value : "";
    const options = def.options ?? [];
    if (options.length === 0) {
      return (
        <input
          type="text"
          className="field nprops-input"
          value={current}
          disabled={disabled}
          placeholder={t("noteProperties.freeformPlaceholder")}
          aria-label={def.name}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          onChange={(e) => onChange(e.target.value)}
          onCompositionStart={onCompositionStart}
          onCompositionEnd={onCompositionEnd}
          onBlur={() => handleBlur(onCommit)}
          onKeyDown={(e) => handleKeyDown(e, onCommit)}
        />
      );
    }
    return (
      <SelectOptionMenu
        label={def.name}
        value={current}
        options={options}
        onChange={onChangeCommit}
        disabled={disabled}
        clearLabel={t("noteProperties.clearValue")}
        invalid={invalid}
        describedBy={describedBy}
        triggerClassName="nprops-select"
      />
    );
  }

  if (def.type === "multi_select") {
    const current = Array.isArray(value) ? value.map(String) : [];
    const options = def.options ?? [];
    const allValues = [...new Set([...options.map((o) => o.value), ...current])];
    function addFreeform(raw: string) {
      const text = raw.trim();
      if (!text) return;
      if (current.includes(text)) {
        setMultiInput("");
        return;
      }
      if (!validatePropertyOptionValue(text)) {
        onError(t("noteProperties.invalidOption"));
        return;
      }
      if (current.length >= MAX_MULTI_SELECT) {
        onError(t("noteProperties.maxMulti", { max: MAX_MULTI_SELECT }));
        return;
      }
      setMultiInput("");
      onChangeCommit([...current, text]);
    }
    return (
      <div className="nprops-multi-wrap">
        {current.map((val) => {
          const opt = options.find((o) => o.value === val);
          return (
            <span key={val} className={`property-option color-${opt?.color ?? "gray"}`}>
              <span>{val}</span>
              {canEdit && (
                <button
                  type="button"
                  className="nprops-pill-x"
                  disabled={disabled}
                  aria-label={`${def.name}: ${val} ${t("noteProperties.removeValue")}`}
                  onClick={() => onChangeCommit(current.filter((item) => item !== val))}
                >
                  ×
                </button>
              )}
            </span>
          );
        })}
        {canEdit && options.length > 0 && (
          <Menu.Root>
            <Menu.Trigger asChild>
              <button
                type="button"
                className="btn ghost nprops-chip-add"
                disabled={disabled || current.length >= MAX_MULTI_SELECT}
                aria-label={`${def.name} ${t("noteProperties.addValue")}`}
                aria-invalid={invalid || undefined}
                aria-describedby={describedBy}
              >
                +
              </button>
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Content className="pop" align="start">
                {allValues
                  .filter((v) => !current.includes(v))
                  .map((val) => (
                    <Menu.Item
                      key={val}
                      className="it"
                      onSelect={() => onChangeCommit([...current, val])}
                    >
                      {val}
                    </Menu.Item>
                  ))}
              </Menu.Content>
            </Menu.Portal>
          </Menu.Root>
        )}
        {canEdit && options.length === 0 && (
          <span className="nprops-multi-input-row">
            <input
              className="field nprops-input nprops-multi-input"
              value={multiInput}
              disabled={disabled}
              placeholder={t("noteProperties.addOptionPlaceholder")}
              aria-label={`${def.name} ${t("noteProperties.addValue")}`}
              aria-invalid={invalid || undefined}
              aria-describedby={describedBy}
              onChange={(e) => setMultiInput(e.target.value)}
              onCompositionStart={onCompositionStart}
              onCompositionEnd={onCompositionEnd}
              onBlur={(e) => {
                const pending = e.currentTarget.value;
                handleBlur(() => {
                  if (pending.trim()) addFreeform(pending);
                });
              }}
              onKeyDown={(e) => handleKeyDown(e, () => addFreeform(multiInput))}
            />
            <button
              type="button"
              className="btn ghost nprops-chip-add"
              disabled={disabled}
              aria-label={`${def.name} ${t("noteProperties.addValue")}`}
              onClick={() => addFreeform(multiInput)}
            >
              +
            </button>
          </span>
        )}
        {current.length === 0 && !canEdit && (
          <span className="nprops-empty">{t("noteProperties.emptyValue")}</span>
        )}
        {saving && (
          <span className="nprops-saving" aria-live="polite">
            …
          </span>
        )}
      </div>
    );
  }

  if (def.type === "date") {
    const current = typeof value === "string" ? value : "";
    return (
      <div className="nprops-date-wrap">
        <input
          type="text"
          inputMode="numeric"
          className="field nprops-input"
          value={current}
          disabled={disabled}
          placeholder="YYYY-MM-DD"
          aria-label={def.name}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          onChange={(e) => onChange(e.target.value)}
          onCompositionStart={onCompositionStart}
          onCompositionEnd={onCompositionEnd}
          onBlur={() => handleBlur(onCommit)}
          onKeyDown={(e) => handleKeyDown(e, onCommit)}
        />
        {canEdit && current && (
          <button
            type="button"
            className="btn ghost nprops-clear-btn"
            disabled={disabled}
            aria-label={`${def.name} ${t("noteProperties.clearValue")}`}
            onClick={() => onChangeCommit("")}
          >
            ×
          </button>
        )}
      </div>
    );
  }

  const current =
    typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
  return (
    <>
      <input
        type={def.type === "url" ? "url" : "text"}
        inputMode={def.type === "number" ? "decimal" : undefined}
        className="field nprops-input"
        value={current}
        disabled={disabled}
        placeholder={def.type === "url" ? "https://…" : t("noteProperties.emptyValue")}
        aria-label={def.name}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        onChange={(e) => onChange(e.target.value)}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={onCompositionEnd}
        onBlur={() => handleBlur(onCommit)}
        onKeyDown={(e) => handleKeyDown(e, onCommit)}
      />
      {saving && (
        <span className="nprops-saving" aria-live="polite">
          …
        </span>
      )}
    </>
  );
}

export function ColorSwatch({ color }: { color: PropertyOptionColor }) {
  return <span className={`property-option color-${color}`}>{color}</span>;
}

export { Icon };
