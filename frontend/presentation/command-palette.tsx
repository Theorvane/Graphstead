import { ContentIcon } from "./content-icon";
import React, { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { NoteSummary } from "../contracts/wiki";
import { isComposing } from "./events";

function Icon({ name }: { name: string }) {
  return <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon(name) }} />;
}

export interface PaletteCommand {
  id: string;
  label: string;
  category: string;
  shortcut?: string;
  icon?: string;
  emoji?: string;
  run: () => unknown;
}

export function CommandPalettePanel({
  mode,
  notes,
  commands,
  onOpenNote,
  onCreateNote,
  onClose,
}: {
  mode: "commands" | "switcher";
  notes: NoteSummary[];
  commands: PaletteCommand[];
  onOpenNote: (id: string) => void;
  onCreateNote: (title: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState(mode === "commands" ? ">" : "");
  const [activeIndex, setActiveIndex] = useState(0);

  const isCommandMode = query.startsWith(">");
  const cleanQuery = (isCommandMode ? query.slice(1) : query).trim().toLowerCase();

  const items = useMemo(() => {
    if (isCommandMode) {
      return commands
        .filter(
          (c) =>
            !cleanQuery ||
            c.label.toLowerCase().includes(cleanQuery) ||
            c.category.toLowerCase().includes(cleanQuery),
        )
        .map((c) => ({ kind: "command" as const, id: c.id, command: c }));
    }
    const matchedNotes = notes
      .filter((n) => !cleanQuery || n.title.toLowerCase().includes(cleanQuery))
      .slice(0, 30)
      .map((n) => ({ kind: "note" as const, id: n.id, note: n }));
    return matchedNotes;
  }, [isCommandMode, cleanQuery, commands, notes]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  function executeIndex(idx: number) {
    const item = items[idx];
    if (item) {
      onClose();
      if (item.kind === "command") {
        void item.command.run();
      } else {
        onOpenNote(item.note.id);
      }
      return;
    }
    if (!isCommandMode && cleanQuery) {
      onClose();
      onCreateNote(query.trim());
    }
  }

  return (
    <div className="palette-panel">
      <div className="palette-input-row">
        <Icon name="search" />
        <input
          className="palette-input"
          autoFocus
          value={query}
          placeholder={
            isCommandMode ? t("palette.commandPlaceholder") : t("palette.switcherPlaceholder")
          }
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (isComposing(e)) return;
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActiveIndex((i) => Math.min(Math.max(0, items.length - 1), i + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActiveIndex((i) => Math.max(0, i - 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              executeIndex(activeIndex);
            }
          }}
        />
        <div className="palette-mode-switch">
          <button
            type="button"
            className={!isCommandMode ? "active" : ""}
            onClick={() => setQuery(query.replace(/^>/, ""))}
          >
            {t("palette.tabPages")}
          </button>
          <button
            type="button"
            className={isCommandMode ? "active" : ""}
            onClick={() => setQuery(isCommandMode ? query : `>${query}`)}
          >
            {t("palette.tabCommands")}
          </button>
        </div>
      </div>

      <ul className="palette-list" role="listbox">
        {items.map((item, idx) => (
          <li key={item.id}>
            <button
              type="button"
              className={"palette-item" + (idx === activeIndex ? " active" : "")}
              onMouseEnter={() => setActiveIndex(idx)}
              onClick={() => executeIndex(idx)}
            >
              {item.kind === "command" ? (
                <>
                  {item.command.emoji ? (
                    <span className="page-emoji">
                      <ContentIcon value={item.command.emoji} />
                    </span>
                  ) : (
                    <Icon name={item.command.icon || "auto"} />
                  )}
                  <span className="palette-item-label">{item.command.label}</span>
                  <span className="palette-item-cat">{item.command.category}</span>
                  {item.command.shortcut && <kbd>{item.command.shortcut}</kbd>}
                </>
              ) : (
                <>
                  {item.note.icon ? (
                    <span className="page-emoji">
                      <ContentIcon value={item.note.icon} />
                    </span>
                  ) : (
                    <Icon name="note" />
                  )}
                  <span className="palette-item-label">{item.note.title}</span>
                  <span className="palette-item-cat">v{item.note.rev}</span>
                </>
              )}
            </button>
          </li>
        ))}
        {!items.length && !isCommandMode && cleanQuery && (
          <li>
            <button
              type="button"
              className="palette-item active"
              onClick={() => {
                onClose();
                onCreateNote(query.trim());
              }}
            >
              <Icon name="plus" />
              <span className="palette-item-label">
                {t("palette.createPageOption", { title: query.trim() })}
              </span>
            </button>
          </li>
        )}
        {!items.length && (isCommandMode || !cleanQuery) && (
          <li className="palette-empty">{t("palette.empty")}</li>
        )}
      </ul>

      <footer className="palette-footer">
        <span>{t("palette.footerHint")}</span>
      </footer>
    </div>
  );
}
