import React from "react";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { useTranslation } from "react-i18next";
import type { CollectionItem } from "../../contracts/collections";
import { Icon } from "../icon";

/** Per-item overflow: peek, duplicate (linked/standalone), move and remove/delete. */
export function ItemMenu({
  item,
  canEdit,
  canMoveUp,
  canMoveDown,
  onOpen,
  onOpenDocument,
  onDuplicate,
  onMove,
  onDelete,
  className = "col-row-menu-btn",
  compact = false,
}: {
  item: CollectionItem;
  canEdit: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onOpen: () => void;
  onOpenDocument?: () => void;
  onDuplicate?: (createDocument: boolean) => void;
  onMove: (direction: "up" | "down") => void;
  onDelete: () => void;
  className?: string;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <Menu.Root>
      <Menu.Trigger
        className={className}
        aria-label={t("collections.itemActions")}
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <Icon name="more" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          className="pop col-row-menu"
          align="end"
          sideOffset={4}
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <Menu.Item className="it" onSelect={onOpen}>
            {t("collections.peek")}
          </Menu.Item>
          {item.note_id && onOpenDocument && (
            <Menu.Item className="it" onSelect={onOpenDocument}>
              {t("collections.openDocument")}
            </Menu.Item>
          )}
          {canEdit && (
            <>
              {onDuplicate && (
                <>
                  <Menu.Item className="it" onSelect={() => onDuplicate(true)}>
                    {t("collections.duplicate")}
                  </Menu.Item>
                  {item.note_id && (
                    <Menu.Item className="it" onSelect={() => onDuplicate(false)}>
                      {t("collections.duplicateStandalone")}
                    </Menu.Item>
                  )}
                </>
              )}
              {!compact && (
                <>
                  <Menu.Item className="it" disabled={!canMoveUp} onSelect={() => onMove("up")}>
                    {t("collections.moveItemUp")}
                  </Menu.Item>
                  <Menu.Item className="it" disabled={!canMoveDown} onSelect={() => onMove("down")}>
                    {t("collections.moveItemDown")}
                  </Menu.Item>
                </>
              )}
              <Menu.Separator className="sep" />
              <Menu.Item className="it del" onSelect={onDelete}>
                {item.note_id
                  ? t("collections.removeFromCollection")
                  : t("collections.deleteStandaloneItem")}
              </Menu.Item>
            </>
          )}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
