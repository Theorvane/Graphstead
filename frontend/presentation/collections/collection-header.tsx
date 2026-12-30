import React, { useEffect, useRef, useState } from "react";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { useTranslation } from "react-i18next";
import type { Collection } from "../../contracts/collections";
import { titleValidation } from "../../domain/property-values";
import { ContentIcon, collectionIcon } from "../content-icon";
import { Icon } from "../icon";
import { useIme } from "../properties/use-ime-commit";

function pluralText(
  t: (key: string, opts?: Record<string, unknown>) => string,
  one: string,
  many: string,
  count: number,
): string {
  return t(count === 1 ? one : many, { count });
}

export function countLabel(
  collection: Collection,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  const documents = collection.document_count;
  const total = collection.item_count;
  const standalone = Math.max(0, total - documents);
  const docText = pluralText(
    t,
    "collections.documentCountOne",
    "collections.documentCountMany",
    documents,
  );
  const standaloneText = pluralText(
    t,
    "collections.standaloneCountOne",
    "collections.standaloneCountMany",
    standalone,
  );
  if (documents > 0 && standalone > 0) {
    return t("collections.mixedCount", { documents: docText, standalone: standaloneText });
  }
  if (documents === 0 && standalone > 0) {
    return pluralText(t, "collections.itemCountOne", "collections.itemCountMany", total);
  }
  return docText;
}

/** Collection line 1: icon, inline title, concise counts, primary create and overflow. */
export function CollectionHeader({
  collection,
  canEdit,
  saveState,
  onSaveTitle,
  onCreateDocument,
  onLinkDocuments,
  onCreateStandalone,
  onEditSettings,
  onDelete,
  onFocusTitle,
  matchedCount,
  totalCount,
}: {
  collection: Collection;
  canEdit: boolean;
  saveState: { state: "idle" | "saving" | "saved" | "rejected"; message?: string };
  onSaveTitle: (name: string) => Promise<boolean>;
  onCreateDocument: () => void;
  onLinkDocuments: () => void;
  onCreateStandalone: () => void;
  onEditSettings: () => void;
  onDelete: () => void;
  onFocusTitle?: () => void;
  matchedCount?: number;
  totalCount?: number;
}) {
  const { t } = useTranslation();
  const [title, setTitle] = useState(collection.name);
  const [dirty, setDirty] = useState(false);
  const [titleError, setTitleError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const ime = useIme();
  const titleRef = useRef(title);
  titleRef.current = title;

  useEffect(() => {
    if (!dirty) setTitle(collection.name);
  }, [collection.name, dirty]);

  async function commitTitle() {
    if (!canEdit) return;
    const trimmed = titleRef.current.trim();
    if (trimmed === collection.name) {
      setTitle(collection.name);
      setDirty(false);
      setTitleError(null);
      return;
    }
    const check = titleValidation(trimmed);
    if (!check.ok) {
      setTitleError(t("collections.nameRequired"));
      return;
    }
    setTitleError(null);
    const ok = await onSaveTitle(trimmed);
    if (ok) {
      setDirty(false);
    } else {
      setTitleError(saveState.message ?? t("collections.errors.requestFailed"));
    }
  }

  const translator = (key: string, opts?: Record<string, unknown>) =>
    String(t(key as never, opts as never));
  const count = countLabel(collection, translator);
  const filtered = typeof matchedCount === "number";
  const total = totalCount ?? collection.item_count;
  const visibleCount = filtered
    ? translator("collections.filteredCount", { matched: matchedCount, total })
    : count;
  const compactCount = filtered
    ? translator("collections.filteredCountCompact", { matched: matchedCount, total })
    : pluralText(
        translator,
        "collections.itemCountOne",
        "collections.itemCountMany",
        collection.item_count,
      );

  return (
    <header className="col-header">
      <span className="col-hero-icon" aria-hidden="true">
        <ContentIcon value={collectionIcon(collection.icon)} fallback="table" />
      </span>
      <div className="col-title-wrap">
        <span className="vh" id="col-title-label">
          {t("collections.nameLabel")}
        </span>
        <input
          ref={inputRef}
          className="col-name-input"
          aria-labelledby="col-title-label"
          aria-label={t("collections.nameLabel")}
          aria-invalid={titleError ? true : undefined}
          readOnly={!canEdit}
          value={title}
          onChange={(e) => {
            if (!canEdit) return;
            setTitle(e.target.value.replace(/[\r\n]+/g, " "));
            setDirty(true);
            setTitleError(null);
          }}
          onCompositionStart={ime.onCompositionStart}
          onCompositionEnd={ime.onCompositionEnd}
          onBlur={() =>
            ime.blur(() => {
              if (dirty) void commitTitle();
            })
          }
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              if (ime.enterBlocked(e)) {
                e.preventDefault();
                return;
              }
              e.preventDefault();
              void commitTitle();
              inputRef.current?.blur();
            } else if (e.key === "Escape") {
              if (ime.enterBlocked(e)) return;
              setTitle(collection.name);
              setDirty(false);
              setTitleError(null);
              inputRef.current?.blur();
            } else if (e.key === "F2") {
              e.preventDefault();
              inputRef.current?.focus();
              inputRef.current?.select();
            }
          }}
        />
        <span className="col-count" aria-label={count} title={count}>
          <span className="col-count-full">{visibleCount}</span>
          <span className="col-count-compact">{compactCount}</span>
        </span>
      </div>
      {!canEdit && (
        <span className="col-readonly-badge" title={t("collections.readOnlyNotice")}>
          {t("collections.readOnlyBadge")}
        </span>
      )}
      {canEdit && (
        <div className="col-header-actions">
          <button
            type="button"
            className="btn pri col-primary-btn"
            aria-label={t("collections.newDocument")}
            onClick={onCreateDocument}
          >
            <Icon name="plus" />
            <span className="col-btn-label">{t("collections.newDocument")}</span>
          </button>
          <button
            type="button"
            className="btn line col-link-btn"
            aria-label={t("collections.linkDocuments")}
            onClick={onLinkDocuments}
          >
            <Icon name="link" />
            <span className="col-btn-label">{t("collections.linkDocuments")}</span>
          </button>
          <Menu.Root>
            <Menu.Trigger asChild>
              <button
                type="button"
                className="btn icon col-header-more"
                aria-label={t("collections.moreActions")}
              >
                <Icon name="more" />
              </button>
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Content className="pop col-header-menu" align="end" sideOffset={6}>
                <Menu.Item className="it" onSelect={onLinkDocuments}>
                  <Icon name="link" /> {t("collections.linkDocuments")}
                </Menu.Item>
                <Menu.Item className="it" onSelect={onCreateStandalone}>
                  <Icon name="plus" /> {t("collections.addStandaloneItem")}
                </Menu.Item>
                <Menu.Separator className="sep" />
                <Menu.Item className="it" onSelect={onEditSettings}>
                  <Icon name="gear" /> {t("collections.settings")}
                </Menu.Item>
                <Menu.Item
                  className="it"
                  onSelect={() => {
                    inputRef.current?.focus();
                    inputRef.current?.select();
                    onFocusTitle?.();
                  }}
                >
                  <Icon name="pen" /> {t("collections.renameCollection")}
                </Menu.Item>
                <Menu.Separator className="sep" />
                <Menu.Item className="it del" onSelect={onDelete}>
                  <Icon name="trash" /> {t("collections.deleteCollection")}
                </Menu.Item>
              </Menu.Content>
            </Menu.Portal>
          </Menu.Root>
        </div>
      )}
      <span className="vh col-status" role="status" aria-live="polite">
        {saveState.message ?? ""}
      </span>
      {titleError && (
        <span className="col-title-error" role="alert">
          {titleError}
        </span>
      )}
    </header>
  );
}
