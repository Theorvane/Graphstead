import React from "react";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { useTranslation } from "react-i18next";
import type { Collection } from "../../contracts/collections";
import type { CollectionMembership } from "../../contracts/properties";
import { ContentIcon, collectionIcon } from "../content-icon";
import { Icon } from "../icon";

/** Quiet membership shortcuts + attach-this-document picker. */
export function CollectionMemberships({
  memberships,
  collections,
  collectionsHasMore,
  onLoadMoreCollections,
  canEditWorkspace,
  linkBusyId,
  maxVisible,
  onOpenCollection,
  onLinkCollection,
}: {
  memberships: CollectionMembership[];
  collections: Collection[];
  collectionsHasMore?: boolean;
  onLoadMoreCollections?: () => void;
  canEditWorkspace: boolean;
  linkBusyId: string | null;
  maxVisible?: number;
  onOpenCollection: (collectionId: string) => void;
  onLinkCollection: (collection: Collection) => void;
}) {
  const { t } = useTranslation();
  const linkedIds = new Set(memberships.map((m) => m.id));
  const available = collections.filter((c) => !linkedIds.has(c.id));
  const shown = maxVisible === undefined ? memberships : memberships.slice(0, maxVisible);
  const overflow = memberships.length - shown.length;

  return (
    <div
      className="nprops-memberships"
      role="group"
      aria-label={t("noteProperties.linkedCollections")}
    >
      {shown.map((membership) => (
        <button
          key={membership.id}
          type="button"
          className="nprops-chip"
          title={t("noteProperties.openCollection")}
          aria-label={`${t("noteProperties.openCollection")}: ${membership.name}`}
          onClick={() => onOpenCollection(membership.id)}
        >
          <ContentIcon value={collectionIcon(membership.icon)} fallback="table" />
          <span>{membership.name}</span>
        </button>
      ))}
      {overflow > 0 && (
        <span
          className="nprops-chip-more"
          title={memberships
            .slice(shown.length)
            .map((m) => m.name)
            .join(", ")}
        >
          +{overflow}
        </span>
      )}
      {canEditWorkspace && maxVisible === undefined && (
        <Menu.Root>
          <Menu.Trigger asChild>
            <button
              type="button"
              className="nprops-chip-add nprops-collection-add"
              disabled={linkBusyId !== null}
              aria-label={t("noteProperties.addCollection")}
            >
              {t("noteProperties.addCollection")}
            </button>
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content className="pop nprops-collection-menu" align="start">
              {collections.length === 0 ? (
                <div className="nprops-menu-empty">
                  {t("noteProperties.noAvailableCollections")}
                </div>
              ) : available.length === 0 ? (
                <div className="nprops-menu-empty">{t("noteProperties.allCollectionsLinked")}</div>
              ) : (
                available.map((collection) => (
                  <Menu.Item
                    key={collection.id}
                    className="it"
                    disabled={linkBusyId !== null}
                    onSelect={() => onLinkCollection(collection)}
                  >
                    <ContentIcon value={collectionIcon(collection.icon)} fallback="table" />
                    <span>{collection.name}</span>
                  </Menu.Item>
                ))
              )}
              {collectionsHasMore && onLoadMoreCollections && (
                <Menu.Item className="it" onSelect={() => onLoadMoreCollections()}>
                  <Icon name="plus" /> {t("noteProperties.loadMoreCollections")}
                </Menu.Item>
              )}
            </Menu.Content>
          </Menu.Portal>
        </Menu.Root>
      )}
    </div>
  );
}
