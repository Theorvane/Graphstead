import React from "react";
import { useTranslation } from "react-i18next";
import type { Collection } from "../../contracts/collections";
import { ContentIcon, collectionIcon } from "../content-icon";
import { Icon } from "../icon";

/** Quiet collection section integrated into the workspace navigation group. */
export function CollectionSidebar({
  collections,
  collapsed,
  onToggleCollapsed,
  activeCollectionId,
  canEdit,
  loading,
  error,
  hasMore,
  onLoadMore,
  onRetry,
  onCreate,
  onOpenCollection,
}: {
  collections: Collection[];
  collapsed: boolean;
  onToggleCollapsed: () => void;
  activeCollectionId: string | null;
  canEdit: boolean;
  loading: boolean;
  error: string | null;
  hasMore: boolean;
  onLoadMore: () => void;
  onRetry: () => void;
  onCreate: () => void;
  onOpenCollection: (id: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <section
      className="nav-group nav-collections-group"
      aria-label={t("collections.sidebarHeading")}
    >
      <div className="nav-section workspace-section nav-collections-head">
        <button
          type="button"
          className="nav-collections-toggle"
          aria-expanded={!collapsed}
          onClick={onToggleCollapsed}
        >
          <Icon name="chev" />
          <span>{t("collections.sidebarHeading")}</span>
        </button>
        {canEdit && (
          <button
            type="button"
            className="btn icon section-icon-btn nav-collections-add"
            aria-label={t("collections.newCollection")}
            title={t("collections.newCollection")}
            onClick={onCreate}
          >
            <Icon name="plus" />
          </button>
        )}
      </div>
      {!collapsed && (
        <ul className="nav-compact-list nav-collections-list">
          {collections.map((collection) => (
            <li key={collection.id}>
              <button
                type="button"
                className="pinned-page nav-collection-row"
                aria-current={activeCollectionId === collection.id ? "page" : undefined}
                onClick={() => onOpenCollection(collection.id)}
              >
                <span className="page-emoji" aria-hidden="true">
                  <ContentIcon value={collectionIcon(collection.icon)} fallback="table" />
                </span>
                <span>{collection.name}</span>
              </button>
            </li>
          ))}
          {error && (
            <li className="col-sidebar-error" role="alert">
              <span>
                {t("collections.listLoadFailed")}: {error}
              </span>
              <button type="button" className="btn line col-sidebar-retry" onClick={onRetry}>
                {t("common.retry")}
              </button>
            </li>
          )}
          {!error && collections.length === 0 && !loading && canEdit && (
            <li>
              <button type="button" className="nav-collection-empty" onClick={onCreate}>
                {t("collections.emptySidebarAction")}
              </button>
            </li>
          )}
          {hasMore && (
            <li>
              <button
                type="button"
                className="col-sidebar-load-more"
                disabled={loading}
                onClick={onLoadMore}
              >
                {loading ? t("collections.loading") : t("collections.loadMore")}
              </button>
            </li>
          )}
        </ul>
      )}
    </section>
  );
}
