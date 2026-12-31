import React from "react";
import { useTranslation } from "react-i18next";
import type {
  Collection,
  CollectionItem,
  CollectionQuerySummaries,
  CollectionSummarySelection,
  CollectionView,
} from "../../../contracts/collections";
import type { CollectionField } from "../../../contracts/properties";
import { defaultColumnWidth } from "../../../domain/collection-views";
import { ownValue } from "../../../domain/property-values";
import { ContentIcon } from "../../content-icon";
import { Icon } from "../../icon";
import { ItemMenu } from "../item-menu";
import { PropertyCellEditor } from "../../properties/property-picker";
import { PropertyValue } from "../../properties/property-value";
import type { useItemEdits } from "../use-item-edits";
import { summaryCopy } from "../collection-summary-copy";
import { findSummaryEntry, summaryOpFor } from "../collection-summary-format";
import { SummarySelect, SummaryValue } from "../collection-summary-controls";
import { ColumnResizer } from "./column-resizer";

/** Table view: horizontal hairlines, 32px muted header, 40px rows, inline cell editors. */
export function TableView({
  collection,
  fields,
  items,
  view,
  canEdit,
  edits,
  onPeek,
  onOpenDocument,
  onDuplicate,
  onDeleteItem,
  onMoveDirection,
  onResize,
  onCreateDocument,
  hasMore,
  summaries,
  lang,
  onSummaryChange,
}: {
  collection: Collection;
  fields: CollectionField[];
  items: CollectionItem[];
  view: CollectionView;
  canEdit: boolean;
  edits: ReturnType<typeof useItemEdits>;
  onPeek: (item: CollectionItem) => void;
  onOpenDocument: (item: CollectionItem) => void;
  onDuplicate: (item: CollectionItem, createDocument: boolean) => void;
  onDeleteItem: (item: CollectionItem) => void;
  onMoveDirection: (item: CollectionItem, direction: "up" | "down") => void;
  onResize: (propId: string, width: number) => void;
  onCreateDocument: () => void;
  hasMore: boolean;
  summaries: CollectionQuerySummaries | null;
  lang: "ko" | "en";
  onSummaryChange: (propId: string, op: CollectionSummarySelection) => void;
}) {
  const { t } = useTranslation();
  const copy = summaryCopy(lang);
  const numericFields = fields.filter((field) => field.type === "number");
  const widths = view.widths ?? {};
  const ownWidth = (propId: string): number => {
    const value = ownValue(widths, propId);
    return typeof value === "number" && Number.isFinite(value) ? value : defaultColumnWidth(propId);
  };
  const titleWidth = ownWidth("title");
  const columnWidths = fields.map((field) => ownWidth(field.id));
  const totalWidth = titleWidth + columnWidths.reduce((sum, width) => sum + width, 0) + 56;

  return (
    <div className="col-table-wrap">
      <table className="col-table" style={{ width: Math.max(totalWidth, 640) }}>
        <colgroup>
          <col style={{ width: titleWidth }} />
          {fields.map((field, index) => (
            <col key={field.id} style={{ width: columnWidths[index] }} />
          ))}
          <col style={{ width: 56 }} />
        </colgroup>
        <thead>
          <tr>
            <th className="col-col-title" scope="col">
              <span className="col-th-inner">
                <span>{t("collections.colTitle")}</span>
                {canEdit && (
                  <ColumnResizer
                    propId="title"
                    width={titleWidth}
                    label={t("collections.colTitle")}
                    onResize={onResize}
                  />
                )}
              </span>
            </th>
            {fields.map((field, index) => (
              <th key={field.id} scope="col">
                <span className="col-th-inner">
                  <span>{field.name}</span>
                  {canEdit && (
                    <ColumnResizer
                      propId={field.id}
                      width={columnWidths[index]}
                      label={field.name}
                      onResize={onResize}
                    />
                  )}
                </span>
              </th>
            ))}
            <th className="col-col-act" scope="col">
              <span className="vh">{t("collections.itemActions")}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {items.map((item, index) => (
            <tr key={item.id}>
              <td className="col-cell-title">
                <div className="col-title-cell-inner">
                  {item.icon && (
                    <span className="col-row-icon" aria-hidden="true">
                      <ContentIcon value={item.icon} fallback="note" />
                    </span>
                  )}
                  <button type="button" className="col-title-link" onClick={() => onPeek(item)}>
                    {item.title || t("editor.untitledPlaceholder")}
                  </button>
                </div>
              </td>
              {fields.map((field) => (
                <td key={field.id} className="col-cell" data-prop={field.id}>
                  {canEdit ? (
                    <PropertyCellEditor
                      key={`${item.id}:${field.id}`}
                      item={item}
                      field={field}
                      canEdit={canEdit}
                      hasConflict={edits.conflict !== null}
                      resetToken={edits.resetToken}
                      acknowledgedCell={
                        edits.acknowledgedCells.get(`${item.id}:${field.id}`) ?? null
                      }
                      pending={edits.pendingCells.has(`${item.id}:${field.id}`)}
                      getOriginRev={edits.walkItemAckChain}
                      getOriginPreconditions={edits.captureOriginPreconditions}
                      onCommit={edits.updateCell}
                      onQueueDelta={edits.updateEditorQueueCount}
                      onItemAckSubscribe={edits.subscribeItemAck}
                    />
                  ) : (
                    <PropertyValue field={field} value={item.values[field.id]} />
                  )}
                </td>
              ))}
              <td className="col-col-act">
                <div className="col-row-actions">
                  <button
                    type="button"
                    className="col-row-open-btn"
                    aria-label={t("collections.peek")}
                    title={t("collections.peek")}
                    onClick={() => onPeek(item)}
                  >
                    <Icon name="open" />
                  </button>
                  <ItemMenu
                    item={item}
                    canEdit={canEdit}
                    canMoveUp={index > 0}
                    canMoveDown={index < items.length - 1 || hasMore}
                    onOpen={() => onPeek(item)}
                    onOpenDocument={() => onOpenDocument(item)}
                    onDuplicate={(createDocument) => onDuplicate(item, createDocument)}
                    onMove={(direction) => onMoveDirection(item, direction)}
                    onDelete={() => onDeleteItem(item)}
                  />
                </div>
              </td>
            </tr>
          ))}
        </tbody>
        {numericFields.length > 0 && (
          <tfoot>
            <tr className="col-summary-row">
              <th scope="row" className="col-summary-scope-cell">
                <span className="col-summary-scope" data-summary-scope="filtered">
                  {copy.scopeFiltered}
                </span>
              </th>
              {fields.map((field) => {
                if (field.type !== "number") return <td key={field.id} className="col-cell" />;
                const op = summaryOpFor(view, field.id);
                const entry = findSummaryEntry(summaries?.filtered, field.id, op);
                return (
                  <td
                    key={field.id}
                    className="col-cell col-summary-cell"
                    data-summary-column={field.id}
                  >
                    <div className="col-summary-controls">
                      <SummarySelect
                        field={field}
                        value={op}
                        copy={copy}
                        onChange={(next) => onSummaryChange(field.id, next)}
                      />
                      <SummaryValue
                        field={field}
                        entry={entry}
                        op={op}
                        scope="filtered"
                        copy={copy}
                      />
                    </div>
                  </td>
                );
              })}
              <td className="col-col-act" />
            </tr>
          </tfoot>
        )}
      </table>
      {collection.item_count === 0 && items.length === 0 && (
        <div className="col-state-note col-table-empty">{t("collections.noItemsYet")}</div>
      )}
      {canEdit && (
        <button type="button" className="col-table-add-row" onClick={onCreateDocument}>
          <Icon name="plus" /> {t("collections.newDocument")}
        </button>
      )}
    </div>
  );
}
