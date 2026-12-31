import React, { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useIme } from "../../properties/use-ime-commit";
import { Icon } from "../../icon";

/** A single borderless board lane with a subtle heading, server count and quick add. */
export function BoardLane({
  label,
  count,
  color,
  unknown,
  canEdit,
  laneKey,
  dropping,
  onDragOver,
  onDragLeave,
  onDrop,
  onQuickAdd,
  optionId,
  summaryFooter,
  children,
}: {
  label: string;
  count: number;
  color: string;
  unknown?: boolean;
  canEdit: boolean;
  laneKey: string;
  dropping?: boolean;
  onDragOver: (laneKey: string, e: React.DragEvent) => void;
  onDragLeave: (laneKey: string) => void;
  onDrop: (laneKey: string, e: React.DragEvent) => void;
  onQuickAdd: (title: string) => Promise<{ ok: boolean; message?: string }>;
  optionId?: string;
  summaryFooter?: React.ReactNode;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const ime = useIme();

  async function submit() {
    if (busyRef.current || ime.composing.current) return;
    const title = draft.trim();
    if (!title) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const res = await onQuickAdd(title);
      if (res.ok) {
        setDraft("");
        setAdding(false);
      } else {
        setError(res.message || t("errors.requestFailed"));
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <section
      className={
        "col-board-col" +
        (dropping ? " drop-over" : "") +
        (unknown ? " col-board-unknown" : "") +
        (count === 0 ? " col-board-empty" : "")
      }
      data-lane={laneKey}
      aria-label={`${label} (${count})`}
      onDragOver={(e) => onDragOver(laneKey, e)}
      onDragLeave={() => onDragLeave(laneKey)}
      onDrop={(e) => onDrop(laneKey, e)}
    >
      <header className="col-board-col-head">
        <span className={`property-option color-${color}`}>{label}</span>
        <span className="col-board-count" aria-label={t("collections.itemCount", { count })}>
          {count}
        </span>
      </header>
      <div className="col-board-cards">{children}</div>
      {summaryFooter}
      {canEdit &&
        (adding ? (
          <form
            className="col-board-add-form"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <input
              type="text"
              className="field col-board-add-input"
              autoFocus
              aria-label={`${t("collections.newDocument")} ${label}`}
              placeholder={t("collections.untitledItem")}
              value={draft}
              disabled={busy}
              onChange={(e) => setDraft(e.target.value)}
              onCompositionStart={ime.onCompositionStart}
              onCompositionEnd={ime.onCompositionEnd}
              onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                e.preventDefault();
                if (ime.enterBlocked(e)) return;
                void submit();
              }}
            />
            <div className="col-board-add-actions">
              <button type="submit" className="btn pri" disabled={busy || !draft.trim()}>
                {t("collections.add")}
              </button>
              <button
                type="button"
                className="btn line"
                disabled={busy}
                onClick={() => {
                  setAdding(false);
                  setDraft("");
                  setError(null);
                }}
              >
                {t("common.cancel")}
              </button>
            </div>
            {error && (
              <span className="col-inline-error" role="alert">
                {error}
              </span>
            )}
          </form>
        ) : (
          <button
            type="button"
            className="btn ghost col-board-add"
            aria-label={`${t("collections.newDocument")} ${label}`}
            id={optionId}
            onClick={() => setAdding(true)}
          >
            <Icon name="plus" /> {t("collections.newDocument")}
          </button>
        ))}
    </section>
  );
}
