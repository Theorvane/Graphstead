import React, { useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { useTranslation } from "react-i18next";
import type { Collection, CollectionItem } from "../../contracts/collections";
import type { CoverResolveEntry } from "../../contracts/covers";
import type { CollectionField } from "../../contracts/properties";
import { coverKind } from "../../domain/cover";
import { ContentIcon } from "../content-icon";
import { CoverCredit } from "../cover-credit";
import { CoverVisual } from "../cover-visual";
import { Icon } from "../icon";
import { PropertyCellEditor } from "../properties/property-picker";
import { PropertyValue } from "../properties/property-value";
import type { useItemEdits } from "./use-item-edits";
import { ItemTitle } from "./item-title";

/** End-docked peek with shared draft queue and explicit document actions. */
export function ItemPeek({
  item,
  collection,
  fields,
  canEdit,
  edits,
  resolvedCover,
  onClose,
  onOpenDocument,
  onEditCover,
  onPromote,
  onDuplicate,
  onDeleteItem,
  onMoveDirection,
  onManageProperties,
}: {
  item: CollectionItem | null;
  collection: Collection;
  fields: CollectionField[];
  canEdit: boolean;
  edits: ReturnType<typeof useItemEdits>;
  resolvedCover?: CoverResolveEntry | null;
  onClose: () => void;
  onOpenDocument: (item: CollectionItem) => void;
  onEditCover?: (item: CollectionItem) => void;
  onPromote: (item: CollectionItem) => Promise<void>;
  onDuplicate: (item: CollectionItem, createDocument: boolean) => void;
  onDeleteItem: (item: CollectionItem) => void;
  onMoveDirection: (item: CollectionItem, direction: "up" | "down") => void;
  onManageProperties: () => void;
}) {
  const { t } = useTranslation();
  const [promoteOpen, setPromoteOpen] = useState(false);
  const [promoteBusy, setPromoteBusy] = useState(false);
  if (!item) return null;
  const current = edits.resolveItem(item.id) ?? item;
  const linked = Boolean(current.note_id);
  const coverState = coverKind(current.cover);
  const matchingCover =
    resolvedCover && resolvedCover.cover === current.cover ? resolvedCover : null;

  async function promote() {
    if (promoteBusy || !item) return;
    setPromoteBusy(true);
    try {
      await onPromote(current);
      setPromoteOpen(false);
    } finally {
      setPromoteBusy(false);
    }
  }

  return (
    <Dialog.Root
      open={Boolean(item)}
      onOpenChange={(next) => {
        if (!next) {
          setPromoteOpen(false);
          onClose();
        }
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay col-peek-overlay" />
        <Dialog.Content className="radix-content dlg col-peek" aria-describedby={undefined}>
          <header className="col-peek-head">
            <Dialog.Title className="col-peek-eyebrow">{t("collections.peekTitle")}</Dialog.Title>
            <div className="col-peek-head-actions">
              {linked ? (
                <button
                  type="button"
                  className="btn line col-peek-open-doc"
                  onClick={() => onOpenDocument(current)}
                >
                  {t("collections.openDocument")} ↗
                </button>
              ) : (
                canEdit && (
                  <button
                    type="button"
                    className="btn line col-peek-open-doc"
                    onClick={() => setPromoteOpen(true)}
                  >
                    {t("collections.promoteItem")}
                  </button>
                )
              )}
              {canEdit && (
                <Menu.Root>
                  <Menu.Trigger asChild>
                    <button
                      type="button"
                      className="btn icon col-peek-more"
                      aria-label={t("collections.itemActions")}
                    >
                      <Icon name="more" />
                    </button>
                  </Menu.Trigger>
                  <Menu.Portal>
                    <Menu.Content className="pop col-row-menu" align="end" sideOffset={4}>
                      <Menu.Item className="it" onSelect={() => onDuplicate(current, true)}>
                        {t("collections.duplicate")}
                      </Menu.Item>
                      {linked && (
                        <Menu.Item className="it" onSelect={() => onDuplicate(current, false)}>
                          {t("collections.duplicateStandalone")}
                        </Menu.Item>
                      )}
                      <Menu.Item className="it" onSelect={() => onMoveDirection(current, "up")}>
                        {t("collections.moveItemUp")}
                      </Menu.Item>
                      <Menu.Item className="it" onSelect={() => onMoveDirection(current, "down")}>
                        {t("collections.moveItemDown")}
                      </Menu.Item>
                      {current.icon && (
                        <Menu.Item
                          className="it"
                          onSelect={() => void edits.updateAppearance(current, { icon: "" })}
                        >
                          {t("collections.removeIcon")}
                        </Menu.Item>
                      )}
                      {current.cover && (
                        <Menu.Item
                          className="it"
                          onSelect={() => void edits.updateAppearance(current, { cover: "" })}
                        >
                          {t("collections.removeCover")}
                        </Menu.Item>
                      )}
                      <Menu.Separator className="sep" />
                      <Menu.Item className="it del" onSelect={() => onDeleteItem(current)}>
                        {linked
                          ? t("collections.removeFromCollection")
                          : t("collections.deleteStandaloneItem")}
                      </Menu.Item>
                    </Menu.Content>
                  </Menu.Portal>
                </Menu.Root>
              )}
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="btn icon col-peek-close"
                  aria-label={t("common.close")}
                >
                  <Icon name="x" />
                </button>
              </Dialog.Close>
            </div>
          </header>
          {promoteOpen && !linked && (
            <div
              className="col-promote-confirm"
              role="group"
              aria-label={t("collections.promoteItem")}
            >
              <p>{t("collections.promoteHint", { name: collection.name })}</p>
              <div className="col-promote-actions">
                <button
                  type="button"
                  className="btn pri"
                  disabled={promoteBusy}
                  onClick={() => void promote()}
                >
                  {t("collections.promoteConfirm")}
                </button>
                <button
                  type="button"
                  className="btn line"
                  disabled={promoteBusy}
                  onClick={() => setPromoteOpen(false)}
                >
                  {t("common.cancel")}
                </button>
              </div>
            </div>
          )}
          <div className="col-peek-cover-wrap">
            {coverState !== "none" ? (
              <>
                <div className="col-peek-cover">
                  <CoverVisual
                    cover={current.cover}
                    mediaPath={matchingCover?.media.banner ?? matchingCover?.media.card}
                    size="banner"
                    eager={false}
                    width={matchingCover?.width}
                    height={matchingCover?.height}
                  />
                  {matchingCover?.credit && (
                    <CoverCredit
                      credit={matchingCover.credit}
                      variant="overlay"
                      className="col-peek-credit"
                    />
                  )}
                </div>
                {canEdit && (
                  <div className="col-peek-cover-actions">
                    {onEditCover && (
                      <button
                        type="button"
                        className="btn line col-peek-cover-edit"
                        onClick={() => onEditCover(current)}
                      >
                        {t("covers.changeCover")}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn line col-peek-cover-remove"
                      onClick={() => void edits.updateAppearance(current, { cover: "" })}
                    >
                      {t("covers.remove")}
                    </button>
                  </div>
                )}
              </>
            ) : (
              canEdit &&
              onEditCover && (
                <button
                  type="button"
                  className="btn line col-peek-cover-add"
                  onClick={() => onEditCover(current)}
                >
                  <Icon name="image" /> {t("covers.addCover")}
                </button>
              )
            )}
          </div>
          <div className="col-peek-title-row">
            <span className="col-peek-icon" aria-hidden="true">
              <ContentIcon value={current.icon || "i:note"} fallback="note" />
            </span>
            <ItemTitle
              item={current}
              canEdit={canEdit}
              hasConflict={edits.conflict !== null}
              resetToken={edits.resetToken}
              getOriginPreconditions={edits.captureOriginPreconditions}
              onCommit={edits.updateTitle}
              onQueueDelta={edits.updateEditorQueueCount}
              onSubscribeAck={edits.subscribeItemAck}
              className="col-peek-title-input"
              ariaLabel={t("collections.titleLabel")}
            />
          </div>
          <div className="col-peek-fields">
            {fields.map((field) => (
              <div key={field.id} className="col-peek-field" data-prop-id={field.id}>
                <span className="col-peek-label">{field.name}</span>
                <div className="col-peek-value">
                  {canEdit ? (
                    <PropertyCellEditor
                      key={`peek:${current.id}:${field.id}`}
                      item={current}
                      field={field}
                      canEdit={canEdit}
                      hasConflict={edits.conflict !== null}
                      resetToken={edits.resetToken}
                      acknowledgedCell={
                        edits.acknowledgedCells.get(`${current.id}:${field.id}`) ?? null
                      }
                      pending={edits.pendingCells.has(`${current.id}:${field.id}`)}
                      getOriginRev={edits.walkItemAckChain}
                      getOriginPreconditions={edits.captureOriginPreconditions}
                      onCommit={edits.updateCell}
                      onQueueDelta={edits.updateEditorQueueCount}
                      onItemAckSubscribe={edits.subscribeItemAck}
                    />
                  ) : (
                    <PropertyValue field={field} value={current.values[field.id]} />
                  )}
                </div>
              </div>
            ))}
            {canEdit && (
              <button
                type="button"
                className="btn ghost col-peek-add-prop"
                onClick={onManageProperties}
              >
                {t("noteProperties.addPropertyAction")}
              </button>
            )}
          </div>
          {edits.saveState.state === "rejected" && edits.saveState.message && (
            <div className="col-inline-error" role="alert">
              {edits.saveState.message}
            </div>
          )}
          <footer className="col-peek-foot">
            <span className="col-peek-collection">
              <ContentIcon value={collection.icon} fallback="table" />
              <span>{collection.name}</span>
            </span>
            {!linked && (
              <span className="col-peek-standalone">{t("collections.standaloneItem")}</span>
            )}
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
