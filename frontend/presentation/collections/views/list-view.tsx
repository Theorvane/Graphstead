import React from "react";
import { useTranslation } from "react-i18next";
import type {
  CollectionItem,
  CollectionQuerySummaries,
  CollectionSummarySelection,
  CollectionView,
} from "../../../contracts/collections";
import type { CollectionField } from "../../../contracts/properties";
import { ownValue } from "../../../domain/property-values";
import { ContentIcon } from "../../content-icon";
import { PropertyValue } from "../../properties/property-value";
import { ItemMenu } from "../item-menu";
import { summaryCopy } from "../collection-summary-copy";
import { findSummaryEntry, summaryOpFor } from "../collection-summary-format";
import { SummarySelect, SummaryValue } from "../collection-summary-controls";

/** List view: airy 44px rhythm, icon + title + trailing muted metadata. */
export function ListView({
  fields,
  items,
  view,
  canEdit,
  canManualReorder,
  onPeek,
  onOpenDocument,
  onDuplicate,
  onDeleteItem,
  onMoveDirection,
  hasMore,
  summaries,
  lang,
  onSummaryChange,
}: {
  fields: CollectionField[];
  items: CollectionItem[];
  view: CollectionView;
  canEdit: boolean;
  canManualReorder: boolean;
  onPeek: (item: CollectionItem) => void;
  onOpenDocument: (item: CollectionItem) => void;
  onDuplicate: (item: CollectionItem, createDocument: boolean) => void;
  onDeleteItem: (item: CollectionItem) => void;
  onMoveDirection: (item: CollectionItem, direction: "up" | "down") => void;
  hasMore: boolean;
  summaries: CollectionQuerySummaries | null;
  lang: "ko" | "en";
  onSummaryChange: (propId: string, op: CollectionSummarySelection) => void;
}) {
  const { t } = useTranslation();
  const copy = summaryCopy(lang);
  const metaFields = fields.filter((field) => view.visible_properties.includes(field.id));
  const numericFields = fields.filter((field) => field.type === "number");
  return (
    <>
      <ul className="col-list">
        {items.map((item, index) => {
          const trailing = metaFields.find((field) => {
            const value = ownValue(item.values, field.id);
            return value !== undefined && value !== null && value !== "";
          });
          return (
            <li key={item.id} className="col-list-row" data-item-id={item.id}>
              <button type="button" className="col-list-open" onClick={() => onPeek(item)}>
                <span className="col-list-icon" aria-hidden="true">
                  <ContentIcon value={item.icon || "i:note"} fallback="note" />
                </span>
                <b className="col-list-title">{item.title || t("editor.untitledPlaceholder")}</b>
              </button>
              <span className="col-list-meta">
                {trailing && (
                  <PropertyValue field={trailing} value={ownValue(item.values, trailing.id)} />
                )}
              </span>
              <ItemMenu
                item={item}
                canEdit={canEdit}
                canMoveUp={canManualReorder && index > 0}
                canMoveDown={canManualReorder && (index < items.length - 1 || hasMore)}
                onOpen={() => onPeek(item)}
                onOpenDocument={() => onOpenDocument(item)}
                onDuplicate={(createDocument) => onDuplicate(item, createDocument)}
                onMove={(direction) => onMoveDirection(item, direction)}
                onDelete={() => onDeleteItem(item)}
              />
            </li>
          );
        })}
      </ul>
      {numericFields.length > 0 && (
        <section className="col-list-summary" aria-label={copy.summaries}>
          <div className="col-summary-scope-row">
            <span className="col-summary-scope" data-summary-scope="filtered">
              {copy.scopeFiltered}
            </span>
          </div>
          <div className="col-list-summary-items">
            {numericFields.map((field) => {
              const op = summaryOpFor(view, field.id);
              const entry = findSummaryEntry(summaries?.filtered, field.id, op);
              return (
                <div key={field.id} className="col-list-summary-row" data-summary-column={field.id}>
                  <span className="col-list-summary-name">{field.name}</span>
                  <SummarySelect
                    field={field}
                    value={op}
                    copy={copy}
                    onChange={(next) => onSummaryChange(field.id, next)}
                  />
                  <SummaryValue field={field} entry={entry} op={op} scope="filtered" copy={copy} />
                </div>
              );
            })}
          </div>
        </section>
      )}
    </>
  );
}
