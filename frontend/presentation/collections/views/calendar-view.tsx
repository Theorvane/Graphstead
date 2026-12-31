import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Collection, CollectionItem } from "../../../contracts/collections";
import type { CollectionField } from "../../../contracts/properties";
import {
  addMonths,
  calendarMonthCells,
  parseDateParts,
  todayLocalDate,
} from "../../../domain/property-values";
import { Icon } from "../../icon";
import { ItemMenu } from "../item-menu";
import { BOARD_DRAG_TYPE } from "./board-view";

/** Quiet hairline month grid, today marked by weight and accent, undated agenda. */
export function CalendarView({
  collection,
  view,
  dateProperties,
  dateProp,
  year,
  month,
  items,
  undatedItems,
  undatedHasMore,
  undatedPage,
  canEdit,
  onMonthChange,
  onToday,
  onDatePropertyChange,
  onUndatedPage,
  onPeek,
  onDeleteItem,
  onDuplicate,
  onOpenDocument,
  onCreateItem,
  onMoveItemDate,
}: {
  collection: Collection;
  view: { date_property_id: string | null };
  dateProperties: CollectionField[];
  dateProp: CollectionField | null;
  year: number;
  month: number;
  items: CollectionItem[];
  undatedItems: CollectionItem[];
  undatedHasMore: boolean;
  undatedPage: number;
  canEdit: boolean;
  onMonthChange: (year: number, month: number) => void;
  onToday: () => void;
  onDatePropertyChange: (value: string) => void;
  onUndatedPage: (page: number) => void;
  onPeek: (item: CollectionItem) => void;
  onDeleteItem: (item: CollectionItem) => void;
  onDuplicate: (item: CollectionItem, createDocument: boolean) => void;
  onOpenDocument: (item: CollectionItem) => void;
  onCreateItem: (values: Record<string, unknown>, title?: string) => void;
  onMoveItemDate: (item: CollectionItem, date: string) => void;
}) {
  const { t } = useTranslation();
  const [expandedDays, setExpandedDays] = useState<Set<string>>(() => new Set());
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const today = todayLocalDate();
  const cells = calendarMonthCells(year, month, 0);
  const monthLabel = `${year}-${String(month).padStart(2, "0")}`;
  const weekdays = [
    t("collections.weekdays.sun"),
    t("collections.weekdays.mon"),
    t("collections.weekdays.tue"),
    t("collections.weekdays.wed"),
    t("collections.weekdays.thu"),
    t("collections.weekdays.fri"),
    t("collections.weekdays.sat"),
  ];

  const byDate = useMemo(() => {
    const map = new Map<string, CollectionItem[]>();
    if (!dateProp) return map;
    for (const item of items) {
      const raw = item.values[dateProp.id];
      if (typeof raw === "string") {
        const list = map.get(raw) ?? [];
        list.push(item);
        map.set(raw, list);
      }
    }
    return map;
  }, [items, dateProp]);

  if (!dateProp) {
    return (
      <div className="col-calendar" data-cal-month={monthLabel}>
        <CalendarToolbar
          monthLabel={monthLabel}
          year={year}
          month={month}
          dateProperties={dateProperties}
          dateProp={dateProp}
          onMonthChange={onMonthChange}
          onToday={onToday}
          onDatePropertyChange={onDatePropertyChange}
        />
        <div className="col-state col-state-empty">
          <b>{t("collections.calendarNeedsDate")}</b>
          <p className="col-state-note">{t("collections.calendarSetupHint")}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="col-calendar" data-cal-month={monthLabel}>
      <CalendarToolbar
        monthLabel={monthLabel}
        year={year}
        month={month}
        dateProperties={dateProperties}
        dateProp={dateProp}
        onMonthChange={onMonthChange}
        onToday={onToday}
        onDatePropertyChange={onDatePropertyChange}
      />
      <div className="col-cal-grid-wrap">
        <div className="col-cal-weekdays" aria-hidden="true">
          {weekdays.map((day) => (
            <div key={day} className="col-cal-weekday">
              {day}
            </div>
          ))}
        </div>
        <div className="col-cal-grid" role="grid" aria-label={monthLabel}>
          {cells.map((cell, idx) => {
            if (!cell) return <div key={`empty-${idx}`} className="col-cal-cell col-cal-outside" />;
            const day = parseDateParts(cell)?.day ?? idx;
            const dayItems = byDate.get(cell) ?? [];
            const expanded = expandedDays.has(cell);
            const shown = expanded ? dayItems : dayItems.slice(0, 2);
            const overflow = dayItems.length - shown.length;
            const isToday = cell === today;
            return (
              <div
                key={cell}
                className={
                  "col-cal-cell" +
                  (isToday ? " col-cal-today" : "") +
                  (selectedDay === cell ? " col-cal-selected" : "")
                }
                role="gridcell"
                aria-current={isToday ? "date" : undefined}
                data-date={cell}
                onDragOver={(e) => {
                  if (canEdit) e.preventDefault();
                }}
                onDrop={(e) => {
                  if (!canEdit || !dateProp) return;
                  e.preventDefault();
                  const itemId = e.dataTransfer.getData(BOARD_DRAG_TYPE);
                  const item = items.find((candidate) => candidate.id === itemId);
                  if (item) onMoveItemDate(item, cell);
                }}
              >
                <button
                  type="button"
                  className="col-cal-day-btn"
                  aria-label={isToday ? `${cell} ${t("collections.today")}` : cell}
                  aria-pressed={selectedDay === cell}
                  onClick={() => setSelectedDay((prev) => (prev === cell ? null : cell))}
                >
                  <span className="col-cal-day">{day}</span>
                  {isToday && <span className="vh"> {t("collections.today")}</span>}
                </button>
                {canEdit && (
                  <button
                    type="button"
                    className="col-cal-add"
                    aria-label={`${t("collections.newDocument")} ${cell}`}
                    onClick={() => onCreateItem({ [dateProp.id]: cell })}
                  >
                    <Icon name="plus" />
                  </button>
                )}
                <div className="col-cal-items">
                  {shown.map((item) => (
                    <div
                      key={item.id}
                      className="col-cal-chip"
                      role="button"
                      tabIndex={0}
                      draggable={canEdit}
                      onDragStart={(e) => {
                        if (!canEdit) return;
                        e.dataTransfer.setData(BOARD_DRAG_TYPE, item.id);
                      }}
                      onClick={() => onPeek(item)}
                      onKeyDown={(e) => {
                        if ((e.target as HTMLElement).closest("button")) return;
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onPeek(item);
                        }
                      }}
                    >
                      <span className="col-cal-chip-title">
                        {item.title || t("editor.untitledPlaceholder")}
                      </span>
                      <ItemMenu
                        item={item}
                        canEdit={canEdit}
                        canMoveUp={false}
                        canMoveDown={false}
                        compact
                        onOpen={() => onPeek(item)}
                        onOpenDocument={() => onOpenDocument(item)}
                        onDuplicate={(createDocument) => onDuplicate(item, createDocument)}
                        onMove={() => undefined}
                        onDelete={() => onDeleteItem(item)}
                      />
                    </div>
                  ))}
                  {overflow > 0 && (
                    <button
                      type="button"
                      className="btn ghost col-cal-more"
                      onClick={() =>
                        setExpandedDays((prev) => {
                          const next = new Set(prev);
                          next.add(cell);
                          return next;
                        })
                      }
                    >
                      +{overflow}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
      {selectedDay && (
        <section className="col-cal-agenda" aria-label={selectedDay}>
          <h3>{selectedDay}</h3>
          {(byDate.get(selectedDay) ?? []).length === 0 ? (
            <p className="col-state-note">{t("collections.noItemsForDay")}</p>
          ) : (
            <ul className="col-cal-agenda-list">
              {(byDate.get(selectedDay) ?? []).map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    className="col-cal-agenda-open"
                    onClick={() => onPeek(item)}
                  >
                    {item.title || t("editor.untitledPlaceholder")}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {canEdit && (
            <button
              type="button"
              className="btn line"
              onClick={() => onCreateItem({ [dateProp.id]: selectedDay })}
            >
              <Icon name="plus" /> {t("collections.newDocument")}
            </button>
          )}
        </section>
      )}
      <section className="col-cal-undated" aria-label={t("collections.undated")}>
        <h3>{t("collections.undated")}</h3>
        {undatedItems.length === 0 ? (
          <p className="col-cal-undated-empty">{t("collections.undatedEmpty")}</p>
        ) : (
          <div className="col-cal-undated-list">
            {undatedItems.map((item) => (
              <div
                key={item.id}
                className="col-cal-chip col-cal-undated-chip"
                role="button"
                tabIndex={0}
                draggable={canEdit}
                onDragStart={(e) => {
                  if (!canEdit) return;
                  e.dataTransfer.setData(BOARD_DRAG_TYPE, item.id);
                }}
                onClick={() => onPeek(item)}
                onKeyDown={(e) => {
                  if ((e.target as HTMLElement).closest("button")) return;
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onPeek(item);
                  }
                }}
              >
                <span className="col-cal-chip-title">
                  {item.title || t("editor.untitledPlaceholder")}
                </span>
                <ItemMenu
                  item={item}
                  canEdit={canEdit}
                  canMoveUp={false}
                  canMoveDown={false}
                  compact
                  onOpen={() => onPeek(item)}
                  onOpenDocument={() => onOpenDocument(item)}
                  onDuplicate={(createDocument) => onDuplicate(item, createDocument)}
                  onMove={() => undefined}
                  onDelete={() => onDeleteItem(item)}
                />
              </div>
            ))}
          </div>
        )}
        {(undatedPage > 1 || undatedHasMore) && (
          <div className="col-pager">
            <button
              type="button"
              className="btn line"
              disabled={undatedPage <= 1}
              onClick={() => onUndatedPage(Math.max(1, undatedPage - 1))}
            >
              {t("collections.previousPage")}
            </button>
            <button
              type="button"
              className="btn line"
              disabled={!undatedHasMore}
              onClick={() => onUndatedPage(undatedPage + 1)}
            >
              {t("collections.nextPage")}
            </button>
          </div>
        )}
      </section>
      <span className="vh">{collection.name}</span>
      <span className="vh">{view.date_property_id ?? ""}</span>
    </div>
  );
}

function CalendarToolbar({
  monthLabel,
  year,
  month,
  dateProperties,
  dateProp,
  onMonthChange,
  onToday,
  onDatePropertyChange,
}: {
  monthLabel: string;
  year: number;
  month: number;
  dateProperties: CollectionField[];
  dateProp: CollectionField | null;
  onMonthChange: (year: number, month: number) => void;
  onToday: () => void;
  onDatePropertyChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="col-cal-toolbar">
      <button
        type="button"
        className="btn icon"
        aria-label={t("collections.previousMonth")}
        onClick={() => {
          const next = addMonths(year, month, -1);
          onMonthChange(next.year, next.month);
        }}
      >
        ‹
      </button>
      <b className="col-cal-month-label">{monthLabel}</b>
      <button
        type="button"
        className="btn icon"
        aria-label={t("collections.nextMonth")}
        onClick={() => {
          const next = addMonths(year, month, 1);
          onMonthChange(next.year, next.month);
        }}
      >
        ›
      </button>
      <button type="button" className="btn line" onClick={onToday}>
        {t("collections.today")}
      </button>
      <label className="col-cal-date-picker">
        <span>{t("collections.datePropertyLabel")}</span>
        <select
          className="field"
          aria-label={t("collections.datePropertyLabel")}
          value={dateProp?.id ?? ""}
          disabled={dateProperties.length === 0}
          onChange={(e) => onDatePropertyChange(e.target.value)}
        >
          {dateProperties.length === 0 && (
            <option value="">{t("collections.noDateProperty")}</option>
          )}
          {dateProperties.map((prop) => (
            <option key={prop.id} value={prop.id}>
              {prop.name}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}
