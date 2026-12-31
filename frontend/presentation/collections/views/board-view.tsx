import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  Collection,
  CollectionGroupTotal,
  CollectionItem,
  CollectionQuerySummaries,
  CollectionView,
} from "../../../contracts/collections";
import type { CollectionField, PropertyOptionColor } from "../../../contracts/properties";
import { ownValue } from "../../../domain/property-values";
import { ContentIcon } from "../../content-icon";
import { PropertyValue } from "../../properties/property-value";
import { ItemMenu } from "../item-menu";
import type { MutationResult } from "../use-item-edits";
import { BoardLane } from "./board-lane";
import { summaryCopy, summaryOpLabel } from "../collection-summary-copy";
import { findSummaryEntry, viewSummarySpecs } from "../collection-summary-format";
import { SummaryValue } from "../collection-summary-controls";

export const BOARD_DRAG_TYPE = "application/x-graphstead-collection-item";

interface BoardColumn {
  key: string | boolean | null;
  laneKey: string;
  label: string;
  color: PropertyOptionColor;
  unknown: boolean;
  items: CollectionItem[];
  total: number;
}

function laneKeyFor(key: string | boolean | null): string {
  if (key === null) return "__null__";
  if (typeof key === "boolean") return key ? "__true__" : "__false__";
  return key;
}

function keyFromLane(laneKey: string, checkbox: boolean): string | boolean | null {
  if (laneKey === "__null__") return null;
  if (checkbox) return laneKey === "__true__";
  return laneKey;
}

/** Board view: quiet lanes, no nested controls, drag and explicit lane move. */
export function BoardView({
  collection,
  fields,
  items,
  view,
  groupTotals,
  groupProp,
  canEdit,
  edits,
  onPeek,
  onOpenDocument,
  onDuplicate,
  onDeleteItem,
  onMoveCardToLane,
  onQuickAdd,
  summaries,
  lang,
}: {
  collection: Collection;
  fields: CollectionField[];
  items: CollectionItem[];
  view: CollectionView;
  groupTotals: CollectionGroupTotal[];
  groupProp: CollectionField | null;
  canEdit: boolean;
  edits: ReturnType<typeof import("../use-item-edits").useItemEdits>;
  onPeek: (item: CollectionItem) => void;
  onOpenDocument: (item: CollectionItem) => void;
  onDuplicate: (item: CollectionItem, createDocument: boolean) => void;
  onDeleteItem: (item: CollectionItem) => void;
  onMoveCardToLane: (item: CollectionItem, key: string | boolean | null) => void;
  onQuickAdd: (values: Record<string, unknown>, title: string) => Promise<MutationResult>;
  summaries: CollectionQuerySummaries | null;
  lang: "ko" | "en";
}) {
  const { t } = useTranslation();
  const copy = summaryCopy(lang);
  const summarySpecs = viewSummarySpecs(view, collection.properties);
  const [dragOver, setDragOver] = useState<string | null>(null);

  const columns = useMemo<BoardColumn[]>(() => {
    if (!groupProp) return [];
    const totals = groupTotals.map((g) => ({ ...g }));
    const itemsFor = (key: string | boolean | null) =>
      items.filter((item) => {
        const value = ownValue(item.values, groupProp.id);
        if (groupProp.type === "checkbox") {
          if (key === null) return typeof value !== "boolean";
          return value === key;
        }
        if (key === null) return value === undefined || value === null || value === "";
        return value === key;
      });
    if (groupProp.type === "checkbox") {
      const defs: { key: boolean | null; label: string; color: PropertyOptionColor }[] = [
        { key: true, label: t("collections.checked"), color: "green" },
        { key: false, label: t("collections.unchecked"), color: "gray" },
        { key: null, label: t("collections.emptyColumn"), color: "gray" },
      ];
      return defs.map((def) => {
        const list = itemsFor(def.key);
        return {
          ...def,
          laneKey: laneKeyFor(def.key),
          unknown: false,
          items: list,
          total: totals.find((g) => g.key === def.key)?.count ?? list.length,
        };
      });
    }
    const optionValues = new Set((groupProp.options ?? []).map((o) => o.value));
    const unknownKeys = new Set<string>();
    for (const item of items) {
      const value = ownValue(item.values, groupProp.id);
      if (typeof value === "string" && value && !optionValues.has(value)) unknownKeys.add(value);
    }
    for (const total of totals) {
      if (typeof total.key === "string" && total.key && !optionValues.has(total.key)) {
        unknownKeys.add(total.key);
      }
    }
    const out: BoardColumn[] = (groupProp.options ?? []).map((option) => {
      const list = itemsFor(option.value);
      return {
        key: option.value,
        laneKey: laneKeyFor(option.value),
        label: option.value,
        color: option.color,
        unknown: false,
        items: list,
        total: totals.find((g) => g.key === option.value)?.count ?? 0,
      };
    });
    out.push({
      key: null,
      laneKey: "__null__",
      label: t("collections.emptyColumn"),
      color: "gray",
      unknown: false,
      items: itemsFor(null),
      total: totals.find((g) => g.key === null)?.count ?? 0,
    });
    if (unknownKeys.size > 0) {
      const unknownItems = items.filter((item) => {
        const value = ownValue(item.values, groupProp.id);
        return typeof value === "string" && unknownKeys.has(value);
      });
      out.push({
        key: "__unknown__",
        laneKey: "__unknown__",
        label: t("collections.unknownColumn"),
        color: "red",
        unknown: true,
        items: unknownItems,
        total: unknownItems.length,
      });
    }
    return out;
  }, [groupProp, items, groupTotals, t]);

  if (!groupProp) {
    return (
      <div className="col-state col-state-empty">
        <b>{t("collections.boardNeedsSelect")}</b>
        <p className="col-state-note">{t("collections.boardSetupHint")}</p>
      </div>
    );
  }

  const cardFields = fields.filter((field) => field.id !== groupProp.id);
  const checkbox = groupProp.type === "checkbox";
  const summaryGroups = summaries?.groups ?? [];

  return (
    <div className="col-board" data-board-group={groupProp.id}>
      {columns.map((column) => (
        <BoardLane
          key={column.laneKey}
          laneKey={column.laneKey}
          label={column.label}
          count={column.total}
          color={column.color}
          unknown={column.unknown}
          canEdit={canEdit}
          dropping={dragOver === column.laneKey}
          onDragOver={(laneKey, e) => {
            if (!canEdit || column.unknown) return;
            e.preventDefault();
            setDragOver(laneKey);
          }}
          onDragLeave={(laneKey) => setDragOver((prev) => (prev === laneKey ? null : prev))}
          onDrop={(laneKey, e) => {
            setDragOver(null);
            if (!canEdit || column.unknown) return;
            e.preventDefault();
            const itemId = e.dataTransfer.getData(BOARD_DRAG_TYPE);
            const item = items.find((candidate) => candidate.id === itemId);
            if (!item) return;
            onMoveCardToLane(item, keyFromLane(laneKey, checkbox));
          }}
          onQuickAdd={(title) => {
            const values: Record<string, unknown> = {};
            if (column.key !== null && !column.unknown) values[groupProp.id] = column.key;
            return onQuickAdd(values, title);
          }}
          summaryFooter={
            summaries && !column.unknown && summarySpecs.length > 0
              ? (() => {
                  const group = summaryGroups.find((entry) => entry.key === column.key);
                  return (
                    <div className="col-board-summaries" data-board-summaries={column.laneKey}>
                      {summarySpecs.map((spec) => {
                        const field = collection.properties.find(
                          (prop) => prop.id === spec.property_id && prop.type === "number",
                        );
                        if (!field) return null;
                        return (
                          <div
                            key={spec.property_id}
                            className="col-board-summary-row"
                            data-summary-column={field.id}
                          >
                            <span className="col-board-summary-label">
                              <span className="col-summary-scope" data-summary-scope="group">
                                {copy.scopeGroup}
                              </span>{" "}
                              {field.name} · {summaryOpLabel(copy, spec.op)}
                            </span>
                            <SummaryValue
                              field={field}
                              entry={
                                group
                                  ? findSummaryEntry(group.summaries, spec.property_id, spec.op)
                                  : {
                                      property_id: spec.property_id,
                                      op: spec.op,
                                      value: spec.op === "populated_count" ? 0 : null,
                                      populated_count: 0,
                                    }
                              }
                              op={spec.op}
                              scope="group"
                              copy={copy}
                            />
                          </div>
                        );
                      })}
                    </div>
                  );
                })()
              : null
          }
        >
          {column.items.map((item) => {
            const shown = cardFields
              .filter((field) => {
                const value = ownValue(item.values, field.id);
                if (value === undefined || value === null || value === "") return false;
                if (Array.isArray(value) && value.length === 0) return false;
                return true;
              })
              .slice(0, 2);
            const raw = ownValue(item.values, groupProp.id);
            const currentKey =
              groupProp.type === "checkbox"
                ? typeof raw === "boolean"
                  ? String(raw)
                  : "__null__"
                : typeof raw === "string"
                  ? raw
                  : "__null__";
            return (
              <article
                key={item.id}
                className="col-card"
                data-item-id={item.id}
                draggable={canEdit && !column.unknown}
                onDragStart={(e) => {
                  if (!canEdit) return;
                  e.dataTransfer.setData(BOARD_DRAG_TYPE, item.id);
                  e.dataTransfer.effectAllowed = "move";
                }}
                onKeyDown={(e) => {
                  if ((e.target as HTMLElement).closest("button, input, select, textarea, a"))
                    return;
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onPeek(item);
                  }
                }}
              >
                <div className="col-card-title-row">
                  <button type="button" className="col-card-title" onClick={() => onPeek(item)}>
                    {item.icon && (
                      <span className="col-row-icon" aria-hidden="true">
                        <ContentIcon value={item.icon} fallback="note" />
                      </span>
                    )}
                    <b>{item.title || t("editor.untitledPlaceholder")}</b>
                  </button>
                  <ItemMenu
                    item={item}
                    canEdit={canEdit}
                    canMoveUp={false}
                    canMoveDown={false}
                    compact
                    className="col-row-menu-btn col-card-details-btn"
                    onOpen={() => onPeek(item)}
                    onOpenDocument={() => onOpenDocument(item)}
                    onDuplicate={(createDocument) => onDuplicate(item, createDocument)}
                    onMove={() => undefined}
                    onDelete={() => onDeleteItem(item)}
                  />
                </div>
                {shown.length > 0 && (
                  <div className="col-card-props">
                    {shown.map((field) => (
                      <span key={field.id} className="col-card-prop" data-prop={field.id}>
                        <PropertyValue field={field} value={ownValue(item.values, field.id)} />
                      </span>
                    ))}
                  </div>
                )}
                {canEdit && !column.unknown && (
                  <select
                    className="col-card-move col-card-move-quiet"
                    aria-label={`${t("collections.moveToLane")}: ${item.title}`}
                    value={currentKey}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => {
                      const next = keyFromLane(e.target.value, checkbox);
                      onMoveCardToLane(item, next);
                    }}
                  >
                    {columns
                      .filter((col) => !col.unknown)
                      .map((col) => (
                        <option key={col.laneKey} value={col.laneKey}>
                          {col.label}
                        </option>
                      ))}
                  </select>
                )}
              </article>
            );
          })}
        </BoardLane>
      ))}
      <span className="vh" aria-live="polite">
        {edits.saveState.message ?? ""}
      </span>
      {collection.item_count === 0 && items.length === 0 && (
        <span className="col-state-note">{t("collections.noItemsYet")}</span>
      )}
    </div>
  );
}
