import React from "react";
import { useTranslation } from "react-i18next";
import type { CollectionItem, CollectionView } from "../../../contracts/collections";
import type { CoverResolveEntry } from "../../../contracts/covers";
import type { CollectionField } from "../../../contracts/properties";
import { coverKind } from "../../../domain/cover";
import { ownValue } from "../../../domain/property-values";
import { ContentIcon } from "../../content-icon";
import { CoverCredit } from "../../cover-credit";
import { CoverVisual } from "../../cover-visual";
import { Icon } from "../../icon";
import { PropertyValue } from "../../properties/property-value";
import { ItemMenu } from "../item-menu";

/** Gallery view: clean 16:9 covers when present, auto-fit 220px+ columns. */
export function GalleryView({
  fields,
  items,
  view,
  canEdit,
  resolvedCovers,
  onPeek,
  onOpenDocument,
  onEditCover,
  onDuplicate,
  onDeleteItem,
}: {
  fields: CollectionField[];
  items: CollectionItem[];
  view: CollectionView;
  canEdit: boolean;
  resolvedCovers?: Map<string, CoverResolveEntry>;
  onPeek: (item: CollectionItem) => void;
  onOpenDocument: (item: CollectionItem) => void;
  onEditCover?: (item: CollectionItem) => void;
  onDuplicate: (item: CollectionItem, createDocument: boolean) => void;
  onDeleteItem: (item: CollectionItem) => void;
}) {
  const { t } = useTranslation();
  const metaFields = fields.filter((field) => {
    if (!view.visible_properties.includes(field.id)) return false;
    return true;
  });
  return (
    <div className="col-gallery">
      {items.map((item) => {
        const kind = coverKind(item.cover);
        const resolvedEntry = resolvedCovers?.get(item.id);
        const matching = resolvedEntry && resolvedEntry.cover === item.cover ? resolvedEntry : null;
        const shown = metaFields
          .filter((field) => {
            const value = ownValue(item.values, field.id);
            if (value === undefined || value === null || value === "") return false;
            if (Array.isArray(value) && value.length === 0) return false;
            return true;
          })
          .slice(0, 2);
        const editLabel = item.cover ? t("covers.changeCover") : t("covers.addCover");
        return (
          <article key={item.id} className="col-gallery-card" data-item-id={item.id}>
            {kind !== "none" && (
              <div className="col-gallery-cover-wrap">
                <button
                  type="button"
                  className="col-gallery-cover"
                  aria-label={`${t("collections.peek")}: ${item.title}`}
                  onClick={() => onPeek(item)}
                >
                  <CoverVisual
                    cover={item.cover}
                    mediaPath={matching?.media.card}
                    size="card"
                    eager={false}
                    width={matching?.width}
                    height={matching?.height}
                  >
                    {item.icon && (
                      <span className="col-gallery-emoji" aria-hidden="true">
                        <ContentIcon value={item.icon} fallback="note" />
                      </span>
                    )}
                  </CoverVisual>
                </button>
                {matching?.credit && (
                  <CoverCredit
                    credit={matching.credit}
                    variant="overlay"
                    className="col-gallery-credit"
                  />
                )}
              </div>
            )}
            <div className="col-gallery-body">
              <div className="col-gallery-title-row">
                <button type="button" className="col-gallery-title" onClick={() => onPeek(item)}>
                  {kind === "none" && item.icon && (
                    <span className="col-row-icon" aria-hidden="true">
                      <ContentIcon value={item.icon} fallback="note" />
                    </span>
                  )}
                  <b>{item.title || t("editor.untitledPlaceholder")}</b>
                </button>
                <div className="col-gallery-title-actions">
                  {canEdit && onEditCover && (
                    <button
                      type="button"
                      className="btn icon col-gallery-cover-edit"
                      aria-label={editLabel}
                      title={editLabel}
                      onClick={() => onEditCover(item)}
                    >
                      <Icon name="image" />
                    </button>
                  )}
                  <ItemMenu
                    item={item}
                    canEdit={canEdit}
                    canMoveUp={false}
                    canMoveDown={false}
                    compact
                    className="col-row-menu-btn col-gallery-menu"
                    onOpen={() => onPeek(item)}
                    onOpenDocument={() => onOpenDocument(item)}
                    onDuplicate={(createDocument) => onDuplicate(item, createDocument)}
                    onMove={() => undefined}
                    onDelete={() => onDeleteItem(item)}
                  />
                </div>
              </div>
              {shown.length > 0 && (
                <div className="col-gallery-meta">
                  {shown.map((field) => (
                    <span key={field.id} className="col-card-prop" data-prop={field.id}>
                      <PropertyValue field={field} value={ownValue(item.values, field.id)} />
                    </span>
                  ))}
                </div>
              )}
            </div>
          </article>
        );
      })}
    </div>
  );
}
