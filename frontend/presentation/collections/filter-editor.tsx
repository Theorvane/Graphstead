import React from "react";
import { useTranslation } from "react-i18next";
import type { CollectionField, PropertyOptionColor } from "../../contracts/properties";
import type { FieldRef, FilterClause, FilterOp } from "../../contracts/collections";
import { BUILTIN_FIELDS } from "../../contracts/collections";
import {
  FILTER_OPS_BY_TYPE,
  builtinFieldRef,
  fieldRefKey,
  fieldTypeFor,
  parseFieldRefKey,
  propertyFieldRef,
} from "../../domain/collection-views";
import { isValidDateString } from "../../domain/property-values";
import { Icon } from "../icon";
import { SelectOptionMenu } from "../properties/select-option-menu";

export function FilterEditor({
  properties,
  filters,
  filterMatch,
  onChangeClause,
  onAddClause,
  onRemoveClause,
  onMatchChange,
}: {
  properties: CollectionField[];
  filters: FilterClause[];
  filterMatch: "and" | "or";
  onChangeClause: (index: number, clause: FilterClause) => void;
  onAddClause: () => void;
  onRemoveClause: (index: number) => void;
  onMatchChange: (match: "and" | "or") => void;
}) {
  const { t } = useTranslation();
  const propMap = new Map(properties.map((p) => [p.id, p]));
  const fieldOptions: { key: string; label: string; ref: FieldRef }[] = [
    ...BUILTIN_FIELDS.map((name) => ({
      key: `builtin:${name}`,
      label: t(`collections.builtin.${name}`),
      ref: builtinFieldRef(name),
    })),
    ...properties.map((p) => ({
      key: `property:${p.id}`,
      label: p.name,
      ref: propertyFieldRef(p.id),
    })),
  ];

  function parseValue(type: string, op: FilterOp, raw: string): unknown {
    if (op === "is_empty" || op === "is_not_empty") return null;
    if (op === "between") return [raw.split("|")[0] ?? "", raw.split("|")[1] ?? ""];
    if (op === "in" || op === "any" || op === "all") {
      return raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
    if (type === "checkbox") return raw === "true";
    if (type === "number" || type === "position") return raw === "" ? "" : Number(raw);
    return raw;
  }

  function valueControl(clause: FilterClause, setValue: (value: unknown) => void): React.ReactNode {
    const type = fieldTypeFor(clause.field, propMap);
    const prop = clause.field.kind === "property" ? propMap.get(clause.field.id) : undefined;
    if (clause.op === "is_empty" || clause.op === "is_not_empty") return null;
    if (type === "checkbox") {
      return (
        <select
          className="field"
          aria-label={t("collections.filterValue")}
          value={clause.value === true ? "true" : "false"}
          onChange={(e) => setValue(e.target.value === "true")}
        >
          <option value="true">{t("collections.checked")}</option>
          <option value="false">{t("collections.unchecked")}</option>
        </select>
      );
    }
    if (clause.op === "between") {
      const pair = Array.isArray(clause.value) ? clause.value : ["", ""];
      const isNum = type === "number" || type === "position";
      const inputType = isNum
        ? "number"
        : type === "date" || type === "created" || type === "updated"
          ? "date"
          : "text";
      const parseBound = (raw: string): number | string => {
        if (!isNum) return raw;
        if (raw.trim() === "") return "";
        const num = Number(raw);
        return Number.isFinite(num) ? num : "";
      };
      return (
        <span className="col-between-inputs">
          <input
            className="field"
            type={inputType}
            aria-label={t("collections.filterFrom")}
            value={pair[0] ?? ""}
            onChange={(e) => setValue([parseBound(e.target.value), pair[1] ?? ""])}
          />
          <input
            className="field"
            type={inputType}
            aria-label={t("collections.filterTo")}
            value={pair[1] ?? ""}
            onChange={(e) => setValue([pair[0] ?? "", parseBound(e.target.value)])}
          />
        </span>
      );
    }
    if (prop && prop.type === "select" && (clause.op === "equals" || clause.op === "not_equals")) {
      return (
        <SelectOptionMenu
          label={t("collections.filterValue")}
          value={typeof clause.value === "string" ? clause.value : ""}
          options={prop.options ?? []}
          onChange={(next) => setValue(next)}
          clearLabel={t("collections.clearValue")}
          placeholder={t("collections.chooseOption")}
          triggerClassName="col-filter-select"
        />
      );
    }
    if (clause.op === "in" || clause.op === "any" || clause.op === "all") {
      const list = Array.isArray(clause.value)
        ? clause.value.map(String).join(", ")
        : String(clause.value ?? "");
      if (prop && (prop.type === "select" || prop.type === "multi_select")) {
        const selected = Array.isArray(clause.value) ? clause.value.map(String) : [];
        return (
          <span className="col-multi-filter">
            {(prop.options ?? []).map((o) => (
              <label key={o.value} className="col-check-inline">
                <input
                  type="checkbox"
                  checked={selected.includes(o.value)}
                  onChange={(e) => {
                    const next = e.target.checked
                      ? [...selected, o.value]
                      : selected.filter((v) => v !== o.value);
                    setValue(next);
                  }}
                />
                <span>{o.value}</span>
              </label>
            ))}
          </span>
        );
      }
      return (
        <input
          className="field"
          aria-label={t("collections.filterValue")}
          placeholder={t("collections.filterListPlaceholder")}
          value={list}
          onChange={(e) => setValue(parseValue(type, clause.op, e.target.value))}
        />
      );
    }
    const inputType =
      type === "number" || type === "position"
        ? "number"
        : type === "date" || type === "created" || type === "updated"
          ? "date"
          : "text";
    return (
      <input
        className="field"
        type={inputType}
        aria-label={t("collections.filterValue")}
        value={clause.value === null || clause.value === undefined ? "" : String(clause.value)}
        onChange={(e) => setValue(parseValue(type, clause.op, e.target.value))}
      />
    );
  }

  function canonicalDateValue(value: unknown): unknown {
    return typeof value === "string" && isValidDateString(value) ? value : value;
  }

  return (
    <div className="col-filters-builder">
      <div className="col-builder-head">
        <span>{t("collections.filtersLabel")}</span>
        <div
          className="col-match-toggle"
          role="group"
          aria-label={t("collections.filterMatchLabel")}
        >
          <button
            type="button"
            className={"btn line" + (filterMatch === "and" ? " active" : "")}
            aria-pressed={filterMatch === "and"}
            onClick={() => onMatchChange("and")}
          >
            {t("collections.filterMatchAnd")}
          </button>
          <button
            type="button"
            className={"btn line" + (filterMatch === "or" ? " active" : "")}
            aria-pressed={filterMatch === "or"}
            onClick={() => onMatchChange("or")}
          >
            {t("collections.filterMatchOr")}
          </button>
        </div>
      </div>
      {filters.map((clause, index) => {
        const type = fieldTypeFor(clause.field, propMap);
        const ops = FILTER_OPS_BY_TYPE[type] ?? FILTER_OPS_BY_TYPE.text;
        return (
          <div key={index} className="col-filter-row">
            <select
              className="field"
              aria-label={t("collections.filterField")}
              value={fieldRefKey(clause.field)}
              onChange={(e) => {
                const ref = parseFieldRefKey(e.target.value) ?? builtinFieldRef("title");
                const nextType = fieldTypeFor(ref, propMap);
                const nextOp = (FILTER_OPS_BY_TYPE[nextType] ?? FILTER_OPS_BY_TYPE.text)[0];
                onChangeClause(index, {
                  field: ref,
                  op: nextOp,
                  value:
                    nextOp === "is_empty" || nextOp === "is_not_empty"
                      ? null
                      : nextOp === "between"
                        ? ["", ""]
                        : "",
                });
              }}
            >
              {fieldOptions.map((option) => (
                <option key={option.key} value={option.key}>
                  {option.label}
                </option>
              ))}
            </select>
            <select
              className="field"
              aria-label={t("collections.filterOperator")}
              value={clause.op}
              onChange={(e) => {
                const op = e.target.value as FilterOp;
                onChangeClause(index, {
                  ...clause,
                  op,
                  value:
                    op === "is_empty" || op === "is_not_empty"
                      ? null
                      : op === "between"
                        ? ["", ""]
                        : op === "in" || op === "any" || op === "all"
                          ? []
                          : "",
                });
              }}
            >
              {ops.map((op) => (
                <option key={op} value={op}>
                  {t(`collections.ops.${op}`)}
                </option>
              ))}
            </select>
            {valueControl(clause, (value) =>
              onChangeClause(index, { ...clause, value: canonicalDateValue(value) }),
            )}
            <button
              type="button"
              className="btn icon"
              aria-label={t("collections.removeFilter")}
              onClick={() => onRemoveClause(index)}
            >
              <Icon name="x" />
            </button>
          </div>
        );
      })}
      <div>
        <button
          type="button"
          className="btn line"
          disabled={filters.length >= 12}
          onClick={onAddClause}
        >
          <Icon name="plus" /> {t("collections.addFilter")}
        </button>
      </div>
    </div>
  );
}

export type { PropertyOptionColor };
