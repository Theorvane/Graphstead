import React from "react";
import { useTranslation } from "react-i18next";
import type { CollectionField } from "../../contracts/properties";
import type { FilterClause } from "../../contracts/collections";
import { fieldTypeFor } from "../../domain/collection-views";
import { Icon } from "../icon";

function clauseValueLabel(clause: FilterClause, properties: Map<string, CollectionField>): string {
  if (clause.op === "is_empty" || clause.op === "is_not_empty") return "";
  const type = fieldTypeFor(clause.field, properties);
  if (clause.op === "between" && Array.isArray(clause.value)) {
    return `${String(clause.value[0] ?? "")} – ${String(clause.value[1] ?? "")}`;
  }
  if (Array.isArray(clause.value)) return clause.value.map(String).join(", ");
  if (type === "checkbox") {
    return clause.value === true ? "✓" : "✕";
  }
  return String(clause.value ?? "");
}

/** Active filter chips appear only while clauses exist. */
export function ActiveFilters({
  filters,
  properties,
  onRemove,
  onClear,
}: {
  filters: FilterClause[];
  properties: CollectionField[];
  onRemove: (index: number) => void;
  onClear: () => void;
}) {
  const { t } = useTranslation();
  if (filters.length === 0) return null;
  const map = new Map(properties.map((p) => [p.id, p]));
  const fieldLabel = (clause: FilterClause): string => {
    if (clause.field.kind === "builtin") return t(`collections.builtin.${clause.field.name}`);
    return map.get(clause.field.id)?.name ?? clause.field.id;
  };
  return (
    <div className="col-active-filters" role="region" aria-label={t("collections.filtersLabel")}>
      {filters.map((clause, index) => {
        const value = clauseValueLabel(clause, map);
        const opLabel = t(`collections.ops.${clause.op}`);
        return (
          <span key={index} className="col-filter-chip">
            <span className="col-chip-field">{fieldLabel(clause)}</span>
            <span className="col-chip-op">{opLabel}</span>
            {value && <span className="col-chip-value">{value}</span>}
            <button
              type="button"
              className="col-chip-x"
              aria-label={`${fieldLabel(clause)} ${t("collections.removeFilter")}`}
              onClick={() => onRemove(index)}
            >
              <Icon name="x" />
            </button>
          </span>
        );
      })}
      <button type="button" className="btn ghost col-chip-clear" onClick={onClear}>
        {t("collections.clearFilters")}
      </button>
    </div>
  );
}
