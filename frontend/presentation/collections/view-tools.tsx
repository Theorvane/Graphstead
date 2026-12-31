import React, { useEffect, useRef, useState } from "react";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { useTranslation } from "react-i18next";
import type { CollectionField } from "../../contracts/properties";
import type { CollectionView, FilterClause, SortSpec } from "../../contracts/collections";
import { Icon } from "../icon";
import { FilterEditor } from "./filter-editor";
import { SortEditor } from "./sort-editor";
import { GroupEditor, ViewSettingsPanel } from "./view-settings";
import { summaryCopy } from "./collection-summary-copy";

type Panel = "none" | "filters" | "sorts" | "group" | "columns";

/** Line 2 right tools + the active-filter chip row (only when filtered). */
export function ViewTools({
  properties,
  view,
  searchInput,
  onSearchInput,
  onFilterChange,
  onFilterAdd,
  onFilterRemove,
  onFilterMatch,
  onFilterClear,
  onSortChange,
  onSortAdd,
  onSortRemove,
  onSortMove,
  onGroupChange,
  onToggleVisible,
  onReorderVisible,
  onManageProperties,
  onOpenPanelChange,
  lang,
  summaryCount,
  onOpenSummaries,
  summaryTriggerRef,
}: {
  properties: CollectionField[];
  view: CollectionView;
  searchInput: string;
  onSearchInput: (value: string) => void;
  onFilterChange: (index: number, clause: FilterClause) => void;
  onFilterAdd: () => void;
  onFilterRemove: (index: number) => void;
  onFilterMatch: (match: "and" | "or") => void;
  onFilterClear: () => void;
  onSortChange: (index: number, sort: SortSpec) => void;
  onSortAdd: () => void;
  onSortRemove: (index: number) => void;
  onSortMove: (index: number, delta: -1 | 1) => void;
  onGroupChange: (value: string) => void;
  onToggleVisible: (propId: string, visible: boolean) => void;
  onReorderVisible: (propId: string, delta: -1 | 1) => void;
  onManageProperties: () => void;
  onOpenPanelChange?: (open: boolean) => void;
  lang: "ko" | "en";
  summaryCount: number;
  onOpenSummaries: () => void;
  summaryTriggerRef?: React.RefObject<HTMLButtonElement | null>;
}) {
  const { t } = useTranslation();
  const copy = summaryCopy(lang);
  const [panel, setPanel] = useState<Panel>("none");
  const [searchOpen, setSearchOpen] = useState(Boolean(searchInput));
  const searchRef = useRef<HTMLInputElement>(null);
  const searchButtonRef = useRef<HTMLButtonElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    onOpenPanelChange?.(panel !== "none");
  }, [panel, onOpenPanelChange]);

  useEffect(() => {
    if (searchOpen) searchRef.current?.focus();
  }, [searchOpen]);

  useEffect(() => {
    if (!panel) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPanel("none");
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [panel]);

  function toggle(next: Exclude<Panel, "none">) {
    setPanel((prev) => (prev === next ? "none" : next));
  }
  const filterCount = view.filters.length;
  const sortCount = view.sorts.length;

  return (
    <div className="col-tools-wrap">
      <div className="col-tools" role="toolbar" aria-label={t("collections.toolsLabel")}>
        <button
          type="button"
          className={
            "btn ghost col-tool-btn" + (filterCount > 0 || panel === "filters" ? " active" : "")
          }
          aria-label={t("collections.filter")}
          aria-pressed={filterCount > 0}
          aria-expanded={panel === "filters"}
          onClick={() => toggle("filters")}
        >
          <Icon name="rule" />
          <span className="col-tool-label">{t("collections.filter")}</span>
          {filterCount > 0 && <span className="col-tool-badge">{filterCount}</span>}
        </button>
        <button
          type="button"
          className={
            "btn ghost col-tool-btn" + (sortCount > 0 || panel === "sorts" ? " active" : "")
          }
          aria-label={t("collections.sort")}
          aria-pressed={sortCount > 0}
          aria-expanded={panel === "sorts"}
          onClick={() => toggle("sorts")}
        >
          <Icon name="list" />
          <span className="col-tool-label">{t("collections.sort")}</span>
        </button>
        <button
          type="button"
          className={
            "btn ghost col-tool-btn" + (view.group_by || panel === "group" ? " active" : "")
          }
          aria-label={t("collections.group")}
          aria-pressed={Boolean(view.group_by)}
          aria-expanded={panel === "group"}
          onClick={() => toggle("group")}
        >
          <Icon name="grid" />
          <span className="col-tool-label">{t("collections.group")}</span>
        </button>
        <button
          type="button"
          className={"btn ghost col-tool-btn" + (panel === "columns" ? " active" : "")}
          aria-label={t("collections.properties")}
          aria-expanded={panel === "columns"}
          onClick={() => toggle("columns")}
        >
          <Icon name="gear" />
          <span className="col-tool-label">{t("collections.properties")}</span>
        </button>
        <button
          ref={summaryTriggerRef}
          type="button"
          className={"btn ghost col-summary-trigger" + (summaryCount > 0 ? " active" : "")}
          aria-label={copy.summaries}
          aria-haspopup="dialog"
          onClick={onOpenSummaries}
        >
          <Icon name="hash" />
          <span className="col-tool-label">{copy.summaries}</span>
          {summaryCount > 0 && <span className="col-tool-badge">{summaryCount}</span>}
        </button>
        <Menu.Root>
          <Menu.Trigger asChild>
            <button
              type="button"
              className="btn ghost col-tool-btn col-tools-adjust"
              aria-label={t("collections.adjustView")}
            >
              <Icon name="gear" />
            </button>
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content className="pop col-adjust-menu" align="end">
              <Menu.Item className="it" onSelect={() => setPanel("filters")}>
                {t("collections.filter")}
              </Menu.Item>
              <Menu.Item className="it" onSelect={() => setPanel("sorts")}>
                {t("collections.sort")}
              </Menu.Item>
              <Menu.Item className="it" onSelect={() => setPanel("group")}>
                {t("collections.group")}
              </Menu.Item>
              <Menu.Item className="it" onSelect={() => setPanel("columns")}>
                {t("collections.properties")}
              </Menu.Item>
              <Menu.Item className="it" onSelect={onManageProperties}>
                {t("collections.manageProperties")}
              </Menu.Item>
            </Menu.Content>
          </Menu.Portal>
        </Menu.Root>
        <button
          ref={searchButtonRef}
          type="button"
          className={
            "btn ghost col-tool-btn col-search-toggle" +
            (searchOpen || searchInput ? " active" : "")
          }
          aria-label={t("collections.search")}
          aria-expanded={searchOpen}
          onClick={() => {
            setSearchOpen(true);
            requestAnimationFrame(() => searchRef.current?.focus());
          }}
        >
          <Icon name="search" />
          <span className="col-tool-label">{t("collections.search")}</span>
        </button>
        {searchOpen && (
          <span className="col-search-wrap">
            <input
              ref={searchRef}
              type="search"
              className="field col-filter-input col-search-input"
              aria-label={t("collections.searchPlaceholder")}
              placeholder={t("collections.searchPlaceholder")}
              value={searchInput}
              onChange={(e) => onSearchInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  if (!searchInput) setSearchOpen(false);
                  searchButtonRef.current?.focus();
                }
              }}
            />
            <button
              type="button"
              className="btn icon col-search-close"
              aria-label={t("collections.closeSearch")}
              onClick={() => {
                onSearchInput("");
                setSearchOpen(false);
                searchButtonRef.current?.focus();
              }}
            >
              <Icon name="x" />
            </button>
          </span>
        )}
      </div>

      {panel !== "none" && (
        <>
          <button
            type="button"
            className="col-builder-scrim"
            tabIndex={-1}
            aria-hidden="true"
            onClick={() => setPanel("none")}
          />
          <div
            className="col-builder-panel"
            role="dialog"
            aria-label={t(`collections.${panel}Panel` as never)}
          >
            {panel === "filters" && (
              <FilterEditor
                properties={properties}
                filters={view.filters}
                filterMatch={view.filter_match}
                onChangeClause={onFilterChange}
                onAddClause={onFilterAdd}
                onRemoveClause={onFilterRemove}
                onMatchChange={onFilterMatch}
              />
            )}
            {panel === "sorts" && (
              <SortEditor
                properties={properties}
                sorts={view.sorts}
                onChangeSort={onSortChange}
                onAddSort={onSortAdd}
                onRemoveSort={onSortRemove}
                onMoveSort={onSortMove}
              />
            )}
            {panel === "group" && (
              <GroupEditor
                properties={properties}
                groupBy={view.group_by}
                onChangeGroupBy={onGroupChange}
              />
            )}
            {panel === "columns" && (
              <ViewSettingsPanel
                properties={properties}
                view={view}
                onToggleVisible={onToggleVisible}
                onReorderVisible={onReorderVisible}
                onManageProperties={() => {
                  setPanel("none");
                  onManageProperties();
                }}
              />
            )}
          </div>
        </>
      )}
    </div>
  );
}
