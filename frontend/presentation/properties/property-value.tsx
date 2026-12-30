import React from "react";
import type { CollectionField } from "../../contracts/properties";
import type { PropertyType } from "../../contracts/properties";
import { optionColorFor } from "../../domain/property-values";
import { Icon } from "../icon";

export function PropertyValue({
  field,
  value,
}: {
  field: Pick<CollectionField, "id" | "name" | "type" | "options">;
  value: unknown;
}) {
  if (field.type === "select") {
    if (typeof value !== "string" || !value) return <span className="col-muted">—</span>;
    return <span className={`property-option color-${optionColorFor(field, value)}`}>{value}</span>;
  }
  if (field.type === "multi_select") {
    const items = Array.isArray(value) ? value.map(String) : [];
    if (!items.length) return <span className="col-muted">—</span>;
    return (
      <span className="property-option-row">
        {items.map((tag) => (
          <span key={tag} className={`property-option color-${optionColorFor(field, tag)}`}>
            {tag}
          </span>
        ))}
      </span>
    );
  }
  if (field.type === "checkbox") {
    return value ? (
      <span className="col-check-on" aria-label="✓">
        <Icon name="check" />
      </span>
    ) : (
      <span className="col-muted">—</span>
    );
  }
  if (value === undefined || value === null || value === "") {
    return <span className="col-muted">—</span>;
  }
  if (field.type === "url" && typeof value === "string") {
    return (
      <a
        className="col-url"
        href={value}
        target="_blank"
        rel="noreferrer"
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onDragStart={(e) => e.stopPropagation()}
      >
        {value}
      </a>
    );
  }
  if (Array.isArray(value)) return <span>{value.join(", ")}</span>;
  return <span>{String(value)}</span>;
}

export function PropertyTypeIcon({ type }: { type: PropertyType }) {
  const name =
    type === "select"
      ? "chev"
      : type === "multi_select"
        ? "list"
        : type === "number"
          ? "hash"
          : type === "date"
            ? "calendar"
            : type === "checkbox"
              ? "check"
              : type === "url"
                ? "link"
                : "pen";
  return <Icon name={name} />;
}
