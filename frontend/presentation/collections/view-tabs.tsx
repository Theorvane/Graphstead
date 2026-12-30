import React, { useEffect, useRef } from "react";
import * as Tabs from "@radix-ui/react-tabs";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { useTranslation } from "react-i18next";
import type { CollectionView, CollectionViewKind } from "../../contracts/collections";
import { COLLECTION_VIEW_TYPES } from "../../contracts/collections";
import { Icon } from "../icon";

/** Line 2 left: Radix tablist with 2px accent underline plus the active-view menu. */
export function ViewTabs({
  views,
  activeViewId,
  canEdit,
  dirty,
  onSelect,
  onRename,
  onDuplicate,
  onSave,
  onSetDefault,
  onDelete,
  onAddView,
  defaultViewId,
}: {
  views: CollectionView[];
  activeViewId: string;
  canEdit: boolean;
  dirty: boolean;
  onSelect: (id: string) => void;
  onRename: (view: CollectionView) => void;
  onDuplicate: (view: CollectionView) => void;
  onSave: () => void;
  onSetDefault: (view: CollectionView) => void;
  onDelete: (view: CollectionView) => void;
  onAddView: (kind: CollectionViewKind) => void;
  defaultViewId: string | null;
}) {
  const { t } = useTranslation();
  const activeView = views.find((v) => v.id === activeViewId) ?? null;
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const active = list.querySelector<HTMLElement>('[data-state="active"], [aria-selected="true"]');
    if (active) active.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeViewId, views.length]);
  const iconFor = (view: CollectionView) =>
    view.kind === "calendar" ? "calendar" : view.id === defaultViewId ? "star" : "table";
  return (
    <div className="col-view-tabs-wrap">
      <Tabs.List ref={listRef} className="col-view-tabs" aria-label={t("collections.viewsLabel")}>
        {views.map((view) => (
          <Tabs.Trigger
            key={view.id}
            value={view.id}
            className="col-view-tab"
            title={view.name}
            onClick={() => onSelect(view.id)}
          >
            <span>{view.name}</span>
            {view.id === defaultViewId && (
              <span className="col-default-dot" aria-label={t("collections.defaultViewBadge")}>
                •
              </span>
            )}
            {dirty && view.id === activeViewId && (
              <span className="col-dirty-dot" aria-label={t("collections.unsavedView")}>
                •
              </span>
            )}
          </Tabs.Trigger>
        ))}
      </Tabs.List>
      {activeView && (
        <Menu.Root>
          <Menu.Trigger asChild>
            <button
              type="button"
              className="btn icon col-view-tab-menu"
              aria-label={t("collections.viewActions")}
            >
              <Icon name="more" />
            </button>
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content className="pop col-view-menu" align="start" sideOffset={4}>
              {canEdit && (
                <Menu.Item className="it" onSelect={() => onRename(activeView)}>
                  {t("collections.renameView")}
                </Menu.Item>
              )}
              {canEdit && (
                <Menu.Item className="it" onSelect={() => onDuplicate(activeView)}>
                  {t("collections.duplicateView")}
                </Menu.Item>
              )}
              {canEdit && (
                <Menu.Item className="it" disabled={!dirty} onSelect={onSave}>
                  {t("collections.saveView")}
                </Menu.Item>
              )}
              {canEdit && (
                <Menu.Item
                  className="it"
                  disabled={activeView.id === defaultViewId}
                  onSelect={() => onSetDefault(activeView)}
                >
                  {t("collections.setAsDefault")}
                </Menu.Item>
              )}
              {canEdit && views.length > 1 && (
                <>
                  <Menu.Separator className="sep" />
                  <Menu.Item className="it del" onSelect={() => onDelete(activeView)}>
                    {t("collections.deleteView")}
                  </Menu.Item>
                </>
              )}
              {canEdit && (
                <>
                  <Menu.Separator className="sep" />
                  <Menu.Label className="col-menu-label">{t("collections.addView")}</Menu.Label>
                  {COLLECTION_VIEW_TYPES.map((kind) => (
                    <Menu.Item key={kind} className="it" onSelect={() => onAddView(kind)}>
                      {t(`collections.viewNames.${kind}`)}
                    </Menu.Item>
                  ))}
                  <Menu.Item className="it" onSelect={() => onAddView("calendar")}>
                    {t("collections.viewNames.calendar")}
                  </Menu.Item>
                </>
              )}
            </Menu.Content>
          </Menu.Portal>
        </Menu.Root>
      )}
      {dirty && canEdit && (
        <span className="col-view-dirty-note" role="status">
          {t("collections.viewDraftNotice")}
        </span>
      )}
    </div>
  );
}

export function viewIconName(view: CollectionView): string {
  return view.kind === "calendar"
    ? "calendar"
    : view.kind === "board"
      ? "board"
      : view.kind === "gallery"
        ? "image"
        : view.kind === "list"
          ? "list"
          : "table";
}
