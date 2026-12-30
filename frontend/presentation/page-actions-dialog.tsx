import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Dialog from "@radix-ui/react-dialog";
import * as Switch from "@radix-ui/react-switch";
import {
  matchesPageAction,
  type PageActionId,
  type PageActionSurface,
  type ResolvedPageAction,
} from "../domain/page-actions";
import { isComposing } from "./events";

function Icon({ name }: { name: string }) {
  return <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon(name) }} />;
}

export function PageActionsDialog({
  open,
  surface,
  targetTitle,
  targetKind,
  updatedAt,
  wordCount,
  isCurrent,
  actions,
  permissionsState,
  onRetryPermissions,
  showStyles,
  pageFont,
  onChangeFont,
  smallText,
  onChangeSmallText,
  fullWidth,
  onChangeFullWidth,
  continuous,
  onChangeContinuous,
  sourceMode,
  onChangeSource,
  moveShortcutVisible,
  initialFocusId,
  onSelect,
  onClose,
  returnFocusRef,
}: {
  open: boolean;
  surface: PageActionSurface;
  targetTitle: string;
  targetKind: "none" | "draft" | "saved";
  updatedAt: string | null;
  wordCount: number | null;
  isCurrent: boolean;
  actions: ResolvedPageAction[];
  permissionsState: "idle" | "loading" | "ready" | "error";
  onRetryPermissions: () => void;
  showStyles: boolean;
  pageFont: "sans" | "serif" | "mono";
  onChangeFont: (font: "sans" | "serif" | "mono") => void;
  smallText: boolean;
  onChangeSmallText: (v: boolean) => void;
  fullWidth: boolean;
  onChangeFullWidth: (v: boolean) => void;
  continuous: boolean;
  onChangeContinuous: (v: boolean) => void;
  sourceMode: boolean;
  onChangeSource: (v: boolean) => void;
  moveShortcutVisible: boolean;
  initialFocusId: PageActionId | null;
  onSelect: (id: PageActionId) => void;
  onClose: () => void;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
}) {
  const { t, i18n } = useTranslation();
  const baseId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const handedOffRef = useRef(false);
  const [query, setQuery] = useState("");
  const [activeId, setActiveId] = useState<PageActionId | null>(null);

  const koT = useMemo(() => i18n.getFixedT("ko"), [i18n]);
  const enT = useMemo(() => i18n.getFixedT("en"), [i18n]);

  useEffect(() => {
    if (open) {
      handedOffRef.current = false;
      setQuery("");
      setActiveId(initialFocusId);
    }
  }, [open, initialFocusId]);

  const filtered = useMemo(() => {
    return actions.filter((action) =>
      matchesPageAction(query, [
        t(action.labelKey),
        koT(action.labelKey),
        enT(action.labelKey),
        ...action.aliases,
      ]),
    );
  }, [actions, enT, koT, query, t]);

  const enabledFiltered = useMemo(() => filtered.filter((a) => a.enabled), [filtered]);

  const resolvedActiveId = useMemo(() => {
    if (activeId && enabledFiltered.some((a) => a.id === activeId)) return activeId;
    return enabledFiltered[0]?.id ?? null;
  }, [activeId, enabledFiltered]);

  const formattedUpdated = useMemo(() => {
    if (targetKind === "draft") return t("pageActions.unsaved");
    if (!updatedAt) return t("pageActions.unknownTime");
    const parsed = new Date(updatedAt);
    if (!Number.isFinite(parsed.getTime())) return t("pageActions.unknownTime");
    try {
      const formatted = new Intl.DateTimeFormat(i18n.language, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(parsed);
      return t("pageActions.lastEdited", { date: formatted });
    } catch {
      return t("pageActions.unknownTime");
    }
  }, [i18n.language, t, targetKind, updatedAt]);

  function dispatch(action: ResolvedPageAction) {
    if (!action.enabled) return;
    if (
      action.id === "core.share" ||
      action.id === "core.versionHistory" ||
      action.id === "core.trash" ||
      action.id === "page.move"
    ) {
      handedOffRef.current = true;
    }
    onSelect(action.id);
  }

  function moveSelection(delta: 1 | -1) {
    if (enabledFiltered.length === 0) return;
    const currentIdx = enabledFiltered.findIndex((a) => a.id === resolvedActiveId);
    const baseIdx = currentIdx < 0 ? 0 : currentIdx;
    const nextIdx = (baseIdx + delta + enabledFiltered.length) % enabledFiltered.length;
    const next = enabledFiltered[nextIdx];
    setActiveId(next.id);
    requestAnimationFrame(() => {
      document.getElementById(`${baseId}-${next.id}`)?.scrollIntoView({ block: "nearest" });
    });
  }

  const listboxId = `${baseId}-list`;
  const activeOptionId = resolvedActiveId ? `${baseId}-${resolvedActiveId}` : undefined;

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content
          className="radix-content dlg page-style-menu page-actions-dialog"
          aria-describedby={`${baseId}-desc`}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            inputRef.current?.focus();
          }}
          onCloseAutoFocus={(e) => {
            if (handedOffRef.current) {
              e.preventDefault();
              handedOffRef.current = false;
              return;
            }
            const target = returnFocusRef?.current;
            if (target && target.isConnected) {
              e.preventDefault();
              target.focus();
            }
          }}
          onEscapeKeyDown={(e) => {
            if (composingRef.current || isComposing(e as unknown as KeyboardEvent)) {
              e.preventDefault();
            }
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <Dialog.Title className="page-actions-title">
            {targetTitle
              ? t("pageActions.targetTitle", { title: targetTitle })
              : t("pageActions.triggerLabel")}
          </Dialog.Title>
          <Dialog.Description id={`${baseId}-desc`} className="vh">
            {t("pageActions.searchPlaceholder")}
          </Dialog.Description>

          <div className="page-actions-search-wrap">
            <Icon name="search" />
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-expanded="true"
              aria-controls={listboxId}
              aria-activedescendant={activeOptionId}
              aria-label={t("pageActions.searchPlaceholder")}
              className="page-actions-search"
              placeholder={t("pageActions.searchPlaceholder")}
              value={query}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
              }}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (composingRef.current || isComposing(e)) return;
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  moveSelection(1);
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  moveSelection(-1);
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  const hit = enabledFiltered.find((a) => a.id === resolvedActiveId);
                  if (hit) dispatch(hit);
                }
              }}
            />
          </div>

          <div className="page-actions-scroll">
            {showStyles && surface === "header" && !query.trim() && (
              <div className="page-actions-styles">
                <div className="style-font-grid" role="group" aria-label={t("notion.styleHeading")}>
                  {(
                    [
                      ["sans", t("notion.fontSans")],
                      ["serif", t("notion.fontSerif")],
                      ["mono", t("notion.fontMono")],
                    ] as const
                  ).map(([f, label]) => (
                    <button
                      key={f}
                      type="button"
                      className={"style-font-card" + (pageFont === f ? " active" : "")}
                      data-font={f}
                      onClick={() => onChangeFont(f)}
                    >
                      <span className="ag">Ag</span>
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
                <div className="style-toggle-row">
                  <span>{t("notion.smallText")}</span>
                  <Switch.Root
                    className="switch"
                    checked={smallText}
                    aria-label={t("notion.smallText")}
                    onCheckedChange={onChangeSmallText}
                  />
                </div>
                <div className="style-toggle-row">
                  <span>{t("notion.fullWidth")}</span>
                  <Switch.Root
                    className="switch"
                    checked={fullWidth}
                    aria-label={t("notion.fullWidth")}
                    onCheckedChange={onChangeFullWidth}
                  />
                </div>
                <div className="style-toggle-row">
                  <span>{t("notion.continuous")}</span>
                  <Switch.Root
                    className="switch"
                    checked={continuous}
                    aria-label={t("notion.continuous")}
                    onCheckedChange={onChangeContinuous}
                  />
                </div>
                <div className="style-toggle-row">
                  <span>{i18n.language === "ko" ? "Markdown 원문" : "Markdown source"}</span>
                  <Switch.Root
                    className="switch"
                    checked={sourceMode}
                    aria-label={i18n.language === "ko" ? "Markdown 원문" : "Markdown source"}
                    onCheckedChange={onChangeSource}
                  />
                </div>
                <hr />
              </div>
            )}

            {permissionsState === "error" && targetKind === "saved" && (
              <div className="page-actions-perm-error" role="alert">
                <span>{t("pageActions.permissionError")}</span>
                <button type="button" className="btn line" onClick={onRetryPermissions}>
                  {t("pageActions.retry")}
                </button>
              </div>
            )}

            <ul id={listboxId} role="listbox" className="page-actions-list">
              {filtered.length === 0 ? (
                <li className="page-actions-empty" role="status">
                  {t("pageActions.noResults")}
                </li>
              ) : (
                filtered.map((action) => {
                  const selected = action.id === resolvedActiveId;
                  return (
                    <li
                      key={action.id}
                      id={`${baseId}-${action.id}`}
                      role="option"
                      aria-selected={selected}
                      aria-disabled={!action.enabled}
                      className={
                        "it page-actions-item" +
                        (action.danger ? " del" : "") +
                        (selected ? " active" : "") +
                        (!action.enabled ? " disabled" : "")
                      }
                      onMouseEnter={() => {
                        if (action.enabled) setActiveId(action.id);
                      }}
                      onClick={() => dispatch(action)}
                    >
                      <Icon name={action.icon} />
                      <div className="page-actions-item-text">
                        <span>{t(action.labelKey)}</span>
                        {action.reasonKey && (
                          <span className="page-actions-reason">{t(action.reasonKey)}</span>
                        )}
                      </div>
                      {action.shortcut === "move" && moveShortcutVisible && <kbd>⌘⇧P</kbd>}
                    </li>
                  );
                })
              )}
            </ul>
          </div>

          <footer className="page-actions-footer">
            <span>{formattedUpdated}</span>
            <span>
              {isCurrent && wordCount !== null
                ? t("pageActions.wordCount", { words: wordCount })
                : targetKind === "saved"
                  ? t("pageActions.openForWordCount")
                  : ""}
            </span>
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
