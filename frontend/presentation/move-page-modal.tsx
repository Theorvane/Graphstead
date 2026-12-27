import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { NoteSummary } from "../contracts/wiki";
import { canReparent, pageRows } from "./page-tree";

export function MovePagePanel({
  note,
  notes,
  workspaceName,
  onMove,
  onClose,
}: {
  note: NoteSummary;
  notes: NoteSummary[];
  workspaceName: string;
  onMove: (targetParentId: string | null) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);

  const rows = useMemo(() => pageRows(notes, query, new Set()), [notes, query]);
  const canMoveRoot = canReparent(notes, note.id, null);

  async function pick(parentId: string | null) {
    if (busy) return;
    setBusy(true);
    try {
      await onMove(parentId);
      onClose();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="move-panel">
      <header>
        <h2>{t("pageActions.movePageTitle")}</h2>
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
      <p className="share-desc">{t("pageActions.movePageDescription", { title: note.title })}</p>
      <input
        className="field"
        type="search"
        placeholder={t("sidebar.filterPages")}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        autoFocus
      />
      <ul className="move-list">
        <li>
          <button
            type="button"
            className="move-target"
            disabled={busy || !canMoveRoot}
            onClick={() => void pick(null)}
          >
            <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon("folder") }} />
            <span>{t("pageActions.moveToRoot", { workspace: workspaceName })}</span>
          </button>
        </li>
        {rows.map((row) => {
          const allowed = canReparent(notes, note.id, row.note.id);
          return (
            <li key={row.note.id}>
              <button
                type="button"
                className="move-target"
                style={{ paddingLeft: `${12 + Math.min(row.depth, 6) * 16}px` }}
                disabled={busy || !allowed}
                onClick={() => void pick(row.note.id)}
              >
                <span
                  aria-hidden="true"
                  dangerouslySetInnerHTML={{ __html: window.icon("note") }}
                />
                <span>{row.note.title}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
