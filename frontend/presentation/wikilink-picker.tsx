import { ContentIcon } from "./content-icon";
import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { NoteSummary } from "../contracts/wiki";

export function WikiLinkPickerPanel({
  notes,
  currentId,
  onSelect,
  onClose,
  aboveInput,
  closeOnSelect = true,
}: {
  notes: NoteSummary[];
  currentId?: string | null;
  onSelect: (target: NoteSummary) => void;
  onClose: () => void;
  aboveInput?: React.ReactNode;
  closeOnSelect?: boolean;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    return notes
      .filter((n) => n.id !== currentId)
      .filter((n) => !q || n.title.toLocaleLowerCase().includes(q))
      .slice(0, 50);
  }, [notes, currentId, query]);

  return (
    <div className="move-panel">
      <header>
        <h2>{t("notion.wikiLinkPickerTitle")}</h2>
        <button
          type="button"
          className="btn icon"
          aria-label={t("common.close")}
          title={t("common.close")}
          onClick={onClose}
        >
          <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon("x") }} />
        </button>
      </header>
      {aboveInput}
      <input
        className="field"
        type="search"
        placeholder={t("notion.wikiLinkPickerPlaceholder")}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        autoFocus
      />
      <ul className="move-list">
        {filtered.map((n) => (
          <li key={n.id}>
            <button
              type="button"
              className="move-target"
              onClick={() => {
                onSelect(n);
                if (closeOnSelect) onClose();
              }}
            >
              {n.icon ? (
                <span className="page-emoji" aria-hidden="true">
                  <ContentIcon value={n.icon} />
                </span>
              ) : (
                <span
                  aria-hidden="true"
                  dangerouslySetInnerHTML={{ __html: window.icon("note") }}
                />
              )}
              <span>{n.title}</span>
            </button>
          </li>
        ))}
        {!filtered.length && <li className="tree-empty">{t("sidebar.noMatchingPages")}</li>}
      </ul>
    </div>
  );
}

export function SubpageStrip({
  childrenNotes,
  canEdit,
  onOpen,
  onAddSubpage,
}: {
  childrenNotes: NoteSummary[];
  canEdit: boolean;
  onOpen: (id: string) => void;
  onAddSubpage: () => void;
}) {
  const { t } = useTranslation();
  if (!childrenNotes.length) return null;
  return (
    <section className="notion-subpages" aria-label={t("notion.subpagesHeading")}>
      <div className="notion-subpages-head">
        <span>{t("notion.subpagesHeading")}</span>
        {canEdit && (
          <button type="button" className="btn notion-ghost-btn" onClick={onAddSubpage}>
            + {t("notion.addSubpageCard")}
          </button>
        )}
      </div>
      <div className="notion-subpages-grid">
        {childrenNotes.map((child) => (
          <button
            key={child.id}
            type="button"
            className="notion-subpage-card"
            onClick={() => onOpen(child.id)}
          >
            {child.icon ? (
              <span className="page-emoji" aria-hidden="true">
                <ContentIcon value={child.icon} />
              </span>
            ) : (
              <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon("note") }} />
            )}
            <span className="notion-subpage-title">{child.title}</span>
          </button>
        ))}
      </div>
    </section>
  );
}
