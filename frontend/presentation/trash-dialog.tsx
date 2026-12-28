import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TrashItem, TrashPage, TrashRestoreResult, WikiClient } from "../contracts/wiki";
import { ContentIcon } from "./content-icon";
import { errorMessage } from "./events";

function Icon({ name }: { name: string }) {
  return <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon(name) }} />;
}

const PAGE = 50;

/** Owner-only trash browser. Restore conflicts are decided by the server. */
export function TrashPanel({
  api,
  isOwner,
  onRestored,
  onClose,
}: {
  api: WikiClient;
  isOwner: boolean;
  onRestored: (result: TrashRestoreResult, title: string) => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<TrashItem[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const sequence = useRef(0);

  async function load(offset = 0) {
    if (!isOwner) return;
    const seq = ++sequence.current;
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams({ q: query.trim(), limit: String(PAGE) });
      if (offset) params.set("offset", String(offset));
      const page = await api<TrashPage>(`/trash?${params.toString()}`);
      if (seq !== sequence.current) return;
      setItems((prev) => (offset ? [...prev, ...page.items] : page.items));
      setHasMore(page.has_more);
    } catch (err) {
      if (seq === sequence.current) setError(errorMessage(err, (key) => t(key)));
    } finally {
      if (seq === sequence.current) setLoading(false);
    }
  }

  useEffect(() => {
    const timer = window.setTimeout(() => void load(0), query ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [query, isOwner]);

  async function restore(item: TrashItem) {
    if (busy) return;
    if (item.parent_deleted && !confirm(t("trash.confirmRootRestore", { title: item.title })))
      return;
    setBusy(item.id);
    setError("");
    try {
      const result = await api<TrashRestoreResult>(`/trash/${item.id}/restore`, {
        method: "POST",
        body: { expected_rev: item.rev, restore_to_root: item.parent_deleted },
      });
      setItems((prev) => prev.filter((entry) => entry.id !== item.id));
      onRestored(result, item.title);
    } catch (err) {
      const code = err instanceof Error ? err.message : "";
      if (code === "trash_title_conflict") {
        setError(t("trash.titleConflict", { title: item.title }));
      } else if (code === "trash_stale" || code === "trash_not_deleted") {
        void load(0);
        setError(t("trash.stale"));
      } else if (code === "trash_parent_deleted") {
        void load(0);
        setError(t("trash.parentChanged"));
      } else if (code === "trash_collaboration") {
        setError(t("trash.collaborationBlocked"));
      } else {
        setError(errorMessage(err, (key) => t(key)));
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="share-panel trash-panel">
      <header className="share-modal-head">
        <h2>{t("trash.title")}</h2>
        <button
          type="button"
          className="btn icon"
          aria-label={t("common.close")}
          title={t("common.close")}
          onClick={onClose}
        >
          <Icon name="x" />
        </button>
      </header>
      {!isOwner ? (
        <p className="share-desc" role="note">
          {t("trash.ownerOnly")}
        </p>
      ) : (
        <>
          <p className="share-desc">{t("trash.description")}</p>
          <input
            className="field trash-search"
            type="search"
            aria-label={t("trash.searchLabel")}
            placeholder={t("trash.searchPlaceholder")}
            value={query}
            maxLength={200}
            disabled={busy !== null}
            onChange={(e) => setQuery(e.target.value)}
          />
          {error && (
            <p className="agent-warning" role="alert">
              {error}
            </p>
          )}
          <ul className="share-list trash-list" aria-busy={loading}>
            {items.map((item) => (
              <li key={item.id} className="share-row trash-row">
                <span className="trash-icon" aria-hidden="true">
                  <ContentIcon value={item.icon} />
                </span>
                <div className="share-person-meta">
                  <b>{item.title || t("editor.untitledPlaceholder")}</b>
                  <span className="share-sub">
                    {item.parent_id
                      ? item.parent_deleted
                        ? t("trash.parentDeleted")
                        : t("trash.parent", { title: item.parent_title ?? "" })
                      : t("trash.root")}
                    {item.restricted && ` · ${t("trash.restricted")}`}
                  </span>
                  <span className="share-sub">
                    {t("trash.deletedMeta", {
                      when: item.deleted_at
                        ? new Date(item.deleted_at).toLocaleString(i18n.language)
                        : t("trash.unknown"),
                      who: item.deleted_by_name || t("trash.unknown"),
                    })}
                  </span>
                  {item.collaborative && (
                    <span className="share-sub agent-warning">
                      {t("trash.collaborationBlocked")}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className="btn line"
                  disabled={loading || busy !== null || item.collaborative}
                  onClick={() => void restore(item)}
                >
                  <Icon name="undo" /> {t("trash.restore")}
                </button>
              </li>
            ))}
          </ul>
          {!loading && items.length === 0 && !error && (
            <p className="share-empty-line">
              {query.trim() ? t("trash.noMatches") : t("trash.empty")}
            </p>
          )}
          {hasMore && (
            <button
              type="button"
              className="btn line"
              disabled={loading || busy !== null}
              onClick={() => void load(items.length)}
            >
              {t("trash.loadMore")}
            </button>
          )}
          <p className="share-desc">{t("trash.retentionNote")}</p>
        </>
      )}
    </div>
  );
}
