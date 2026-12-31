import React from "react";
import { useTranslation } from "react-i18next";
import type { CollectionField } from "../../contracts/properties";
import type { FieldRef, SortSpec } from "../../contracts/collections";
import { BUILTIN_FIELDS } from "../../contracts/collections";
import {
  builtinFieldRef,
  fieldRefKey,
  parseFieldRefKey,
  propertyFieldRef,
} from "../../domain/collection-views";
import { Icon } from "../icon";

export function SortEditor({
  properties,
  sorts,
  onChangeSort,
  onAddSort,
  onRemoveSort,
  onMoveSort,
}: {
  properties: CollectionField[];
  sorts: SortSpec[];
  onChangeSort: (index: number, sort: SortSpec) => void;
  onAddSort: () => void;
  onRemoveSort: (index: number) => void;
  onMoveSort: (index: number, delta: -1 | 1) => void;
}) {
  const { t } = useTranslation();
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
  return (
    <div className="col-sorts-builder">
      <div className="col-builder-head">
        <span>{t("collections.sortsLabel")}</span>
      </div>
      {sorts.map((sort, index) => (
        <div key={index} className="col-sort-row">
          <select
            className="field"
            aria-label={t("collections.sortField")}
            value={fieldRefKey(sort.field)}
            onChange={(e) =>
              onChangeSort(index, {
                ...sort,
                field: parseFieldRefKey(e.target.value) ?? builtinFieldRef("position"),
              })
            }
          >
            {fieldOptions.map((option) => (
              <option key={option.key} value={option.key}>
                {option.label}
              </option>
            ))}
          </select>
          <select
            className="field"
            aria-label={t("collections.sortDirection")}
            value={sort.direction}
            onChange={(e) =>
              onChangeSort(index, {
                ...sort,
                direction: e.target.value === "desc" ? "desc" : "asc",
              })
            }
          >
            <option value="asc">{t("collections.sortAsc")}</option>
            <option value="desc">{t("collections.sortDesc")}</option>
          </select>
          <button
            type="button"
            className="btn icon"
            aria-label={t("collections.sortMoveUp")}
            disabled={index === 0}
            onClick={() => onMoveSort(index, -1)}
          >
            ↑
          </button>
          <button
            type="button"
            className="btn icon"
            aria-label={t("collections.sortMoveDown")}
            disabled={index === sorts.length - 1}
            onClick={() => onMoveSort(index, 1)}
          >
            ↓
          </button>
          <button
            type="button"
            className="btn icon"
            aria-label={t("collections.removeSort")}
            onClick={() => onRemoveSort(index)}
          >
            <Icon name="x" />
          </button>
        </div>
      ))}
      <div>
        <button type="button" className="btn line" disabled={sorts.length >= 3} onClick={onAddSort}>
          <Icon name="plus" /> {t("collections.addSort")}
        </button>
      </div>
    </div>
  );
}
