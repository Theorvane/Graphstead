import { ContentIcon, databaseIcon } from "./content-icon";
import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Menu from "@radix-ui/react-dropdown-menu";
import type {
  DatabaseDetail,
  DatabaseProperty,
  DatabasePropertyType,
  DatabaseRow,
  DatabaseSummary,
  DatabaseViewType,
  WikiClient,
} from "../contracts/wiki";
import { COVER_PRESETS, IconPickerMenu } from "./page-cover";
import { errorMessage } from "./events";

function Icon({ name }: { name: string }) {
  return <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon(name) }} />;
}

const OPTION_COLORS = [
  "gray",
  "blue",
  "green",
  "yellow",
  "red",
  "purple",
  "pink",
  "orange",
] as const;

function colorForOption(prop: DatabaseProperty, val: string): string {
  const found = (prop.options || []).find((o) => o.value === val);
  return found?.color || "gray";
}

function coverCssFor(cover?: string): string | undefined {
  if (!cover) return undefined;
  return COVER_PRESETS.find((c) => c.id === cover)?.bg;
}

export function CreateDatabasePanel({
  onCreate,
  onClose,
}: {
  onCreate: (payload: { name: string; template: "tasks" | "wiki_hub" | "blank" }) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const [template, setTemplate] = useState<"tasks" | "wiki_hub" | "blank">("tasks");
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      await onCreate({ name: name.trim(), template });
      onClose();
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="share-panel" onSubmit={submit}>
      <header className="share-modal-head">
        <h2>{t("database.createModalTitle")}</h2>
        <button type="button" className="btn icon" aria-label={t("common.close")} onClick={onClose}>
          <Icon name="x" />
        </button>
      </header>
      <label className="agent-field-label">
        <span>{t("database.nameLabel")}</span>
        <input
          className="field"
          autoFocus
          required
          placeholder={t("database.namePlaceholder")}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <div className="db-tpl-grid" role="radiogroup" aria-label={t("database.templateLabel")}>
        {(
          [
            ["tasks", "check", t("database.tplTasks"), t("database.tplTasksDesc")],
            ["wiki_hub", "book", t("database.tplWikiHub"), t("database.tplWikiHubDesc")],
            ["blank", "table", t("database.tplBlank"), t("database.tplBlankDesc")],
          ] as const
        ).map(([key, symbol, title, desc]) => (
          <button
            key={key}
            type="button"
            className={"db-tpl-card" + (template === key ? " active" : "")}
            onClick={() => setTemplate(key)}
          >
            <span className="db-tpl-emoji">
              <Icon name={symbol} />
            </span>
            <b>{title}</b>
            <span className="share-sub">{desc}</span>
          </button>
        ))}
      </div>
      <div className="ws-create-actions">
        <button type="button" className="btn line" onClick={onClose}>
          {t("common.cancel")}
        </button>
        <button type="submit" className="btn pri" disabled={busy || !name.trim()}>
          {t("common.create")}
        </button>
      </div>
    </form>
  );
}

export function DatabaseView({
  api,
  detail,
  canEdit,
  onReload,
  onDeleteDatabase,
  onOpenRowPage,
  onNotify,
}: {
  api: WikiClient;
  detail: DatabaseDetail;
  canEdit: boolean;
  onReload: (dbId: string, page?: number) => Promise<void>;
  onDeleteDatabase: (dbId: string) => Promise<void>;
  onOpenRowPage: (noteId: string) => Promise<void>;
  onNotify: (msg: string) => void;
}) {
  const { t } = useTranslation();
  const { database, rows } = detail;
  const [activeView, setActiveView] = useState<DatabaseViewType>(database.default_view);
  const [search, setSearch] = useState("");
  const [filterSelectVal, setFilterSelectVal] = useState<string>("");
  const [sortBy, setSortBy] = useState<"position" | "title" | "updated">("position");
  const [addingProp, setAddingProp] = useState(false);
  const [newPropName, setNewPropName] = useState("");
  const [newPropType, setNewPropType] = useState<DatabasePropertyType>("text");
  const [newPropOptions, setNewPropOptions] = useState("");
  const [dragRowId, setDragRowId] = useState<string | null>(null);
  const [dropColumn, setDropColumn] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState(database.name);

  React.useEffect(() => {
    setActiveView(database.default_view);
    setEditingTitle(database.name);
    setFilterSelectVal("");
  }, [database.id]);

  const formatErr = (e: unknown) => errorMessage(e, (k) => t(k));
  const groupProp = useMemo(
    () => database.properties.find((p) => p.type === "select") ?? null,
    [database.properties],
  );

  const visibleRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = rows.filter((r) => {
      if (q) {
        const hitTitle = r.title.toLowerCase().includes(q);
        const hitVal = Object.values(r.values).some((v) =>
          String(v ?? "")
            .toLowerCase()
            .includes(q),
        );
        if (!hitTitle && !hitVal) return false;
      }
      if (filterSelectVal && groupProp) {
        if (String(r.values[groupProp.id] || "") !== filterSelectVal) return false;
      }
      return true;
    });
    if (sortBy === "title") return [...list].sort((a, b) => a.title.localeCompare(b.title));
    if (sortBy === "updated") return [...list].sort((a, b) => b.updated.localeCompare(a.updated));
    return list;
  }, [rows, search, filterSelectVal, groupProp, sortBy]);

  async function saveDbPatch(patch: Partial<DatabaseSummary>) {
    try {
      await api(`/databases/${database.id}`, {
        method: "PUT",
        body: patch.properties ? { ...patch, expected_properties: database.properties } : patch,
      });
      await onReload(database.id, detail.page);
      return true;
    } catch (e) {
      onNotify(formatErr(e));
      return false;
    }
  }

  async function addRow(initialValues: Record<string, unknown> = {}) {
    if (!canEdit) return;
    try {
      await api(`/databases/${database.id}/rows`, {
        method: "POST",
        body: { title: t("database.untitledRow"), values: initialValues },
      });
      await onReload(database.id, Math.floor((database.row_count ?? 0) / 500) + 1);
    } catch (e) {
      onNotify(formatErr(e));
    }
  }

  async function updateRow(
    rowId: string,
    patch: { title?: string; icon?: string; values?: Record<string, unknown> },
  ) {
    if (!canEdit) return;
    try {
      await api(`/databases/${database.id}/rows/${rowId}`, {
        method: "PUT",
        body: patch,
      });
      await onReload(database.id, detail.page);
    } catch (e) {
      onNotify(formatErr(e));
    }
  }

  async function deleteRow(rowId: string) {
    if (!canEdit) return;
    try {
      await api(`/databases/${database.id}/rows/${rowId}`, { method: "DELETE" });
      await onReload(database.id, detail.page);
    } catch (e) {
      onNotify(formatErr(e));
    }
  }

  async function openAsWikiPage(row: DatabaseRow) {
    try {
      const res = await api<{ note_id: string }>(
        `/databases/${database.id}/rows/${row.id}/open-page`,
        {
          method: "POST",
        },
      );
      await onOpenRowPage(res.note_id);
    } catch (e) {
      onNotify(formatErr(e));
    }
  }

  async function submitNewProperty(e: React.FormEvent) {
    e.preventDefault();
    if (!newPropName.trim()) return;
    const baseId = newPropName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_|_$/g, "");
    const propId = (
      baseId && !database.properties.some((p) => p.id === baseId)
        ? baseId
        : `prop_${Date.now().toString(36)}`
    ).slice(0, 40);
    const nextProp: DatabaseProperty = {
      id: propId,
      name: newPropName.trim(),
      type: newPropType,
    };
    if (newPropType === "select" || newPropType === "multi_select") {
      nextProp.options = newPropOptions
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((value, idx) => ({ value, color: OPTION_COLORS[idx % OPTION_COLORS.length] }));
    }
    if (!(await saveDbPatch({ properties: [...database.properties, nextProp] }))) return;
    setNewPropName("");
    setNewPropOptions("");
    setAddingProp(false);
    onNotify(t("database.propertyAddedToast"));
  }

  function renderCellEditor(row: DatabaseRow, prop: DatabaseProperty) {
    const val = row.values[prop.id];
    if (prop.type === "checkbox") {
      return (
        <input
          type="checkbox"
          checked={Boolean(val)}
          disabled={!canEdit}
          onChange={(e) => void updateRow(row.id, { values: { [prop.id]: e.target.checked } })}
        />
      );
    }
    if (prop.type === "select") {
      const strVal = String(val ?? "");
      const color = colorForOption(prop, strVal);
      return (
        <select
          className={`db-pill-select color-${color}`}
          value={strVal}
          disabled={!canEdit}
          onChange={(e) =>
            void updateRow(row.id, { values: { [prop.id]: e.target.value || null } })
          }
        >
          <option value="">—</option>
          {(prop.options || []).map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.value}
            </option>
          ))}
        </select>
      );
    }
    if (prop.type === "multi_select") {
      const arr = Array.isArray(val) ? val.map(String) : [];
      return (
        <input
          className="db-cell-input"
          defaultValue={arr.join(", ")}
          key={`${row.id}-${prop.id}-${arr.join(",")}`}
          disabled={!canEdit}
          placeholder="a, b"
          onBlur={(e) => {
            const next = e.target.value
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
            if (next.join(",") !== arr.join(",")) {
              void updateRow(row.id, { values: { [prop.id]: next } });
            }
          }}
        />
      );
    }
    if (prop.type === "date") {
      return (
        <input
          type="date"
          className="db-cell-input"
          value={String(val ?? "")}
          disabled={!canEdit}
          onChange={(e) =>
            void updateRow(row.id, { values: { [prop.id]: e.target.value || null } })
          }
        />
      );
    }
    if (prop.type === "number") {
      return (
        <input
          type="number"
          className="db-cell-input"
          defaultValue={val === undefined || val === null ? "" : String(val)}
          key={`${row.id}-${prop.id}-${String(val ?? "")}`}
          disabled={!canEdit}
          onBlur={(e) => {
            if (e.target.value !== String(val ?? "")) {
              void updateRow(row.id, {
                values: { [prop.id]: e.target.value === "" ? null : Number(e.target.value) },
              });
            }
          }}
        />
      );
    }
    return (
      <input
        className="db-cell-input"
        defaultValue={String(val ?? "")}
        key={`${row.id}-${prop.id}-${String(val ?? "")}`}
        disabled={!canEdit}
        placeholder={prop.type === "url" ? "https://…" : "—"}
        onBlur={(e) => {
          if (e.target.value !== String(val ?? "")) {
            void updateRow(row.id, { values: { [prop.id]: e.target.value || null } });
          }
        }}
      />
    );
  }

  const boardColumns = useMemo(() => {
    if (!groupProp) return [];
    const cols = [
      ...(groupProp.options || []).map((o) => ({ key: o.value, label: o.value, color: o.color })),
      { key: "", label: t("database.noStatusColumn"), color: "gray" as const },
    ];
    return cols.map((col) => ({
      ...col,
      items: visibleRows.filter((r) => String(r.values[groupProp.id] || "") === col.key),
    }));
  }, [groupProp, visibleRows, t]);

  function iconControl(value: string, onChange: (next: string) => void, row = false) {
    const selected = databaseIcon(value);
    const content = <ContentIcon value={selected} fallback={row ? "note" : "table"} />;
    const cls = row ? "page-emoji" : "db-hero-icon";
    if (!canEdit) return <span className={cls}>{content}</span>;
    return (
      <IconPickerMenu
        icon={selected.startsWith("e:") ? selected.slice(2) : selected}
        onSelect={(next) => onChange(databaseIcon(next) === next ? next : "e:" + next)}
        trigger={
          <button type="button" className={cls} aria-label={t("notion.chooseIcon")}>
            {content}
          </button>
        }
      />
    );
  }

  return (
    <div className="db-shell">
      <header className="db-header">
        <div className="db-title-row">
          {iconControl(database.icon, (icon) => void saveDbPatch({ icon }))}
          <input
            className="db-title-input"
            value={editingTitle}
            disabled={!canEdit}
            onChange={(e) => setEditingTitle(e.target.value)}
            onBlur={() => {
              if (editingTitle.trim() && editingTitle.trim() !== database.name) {
                void saveDbPatch({ name: editingTitle.trim() });
              }
            }}
          />
          {canEdit && (
            <Menu.Root>
              <Menu.Trigger className="btn icon" aria-label={t("topbar.pageMenuLabel")}>
                <Icon name="more" />
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Content className="pop" align="end">
                  <Menu.Item
                    className="it del"
                    onSelect={() => {
                      if (confirm(t("database.confirmDelete"))) {
                        void onDeleteDatabase(database.id);
                      }
                    }}
                  >
                    <Icon name="trash" /> {t("database.deleteDatabase")}
                  </Menu.Item>
                </Menu.Content>
              </Menu.Portal>
            </Menu.Root>
          )}
        </div>

        {(database.row_count ?? 0) > 500 && (
          <div className="db-toolbar">
            <button
              className="btn"
              disabled={detail.page <= 1}
              onClick={() => void onReload(database.id, detail.page - 1)}
            >
              {t("database.previousPage")}
            </button>
            <span>
              {detail.page} / {Math.ceil((database.row_count ?? 0) / 500)} ·{" "}
              {t("database.pageScope")}
            </span>
            <button
              className="btn"
              disabled={detail.page * 500 >= (database.row_count ?? 0)}
              onClick={() => void onReload(database.id, detail.page + 1)}
            >
              {t("database.nextPage")}
            </button>
          </div>
        )}
        <div className="db-toolbar">
          <div className="db-view-tabs" role="tablist" aria-label={t("database.viewsLabel")}>
            {(
              [
                ["table", "table", t("database.viewTable")],
                ["board", "board", t("database.viewBoard")],
                ["gallery", "grid", t("database.viewGallery")],
                ["list", "list", t("database.viewList")],
              ] as const
            ).map(([v, ic, label]) => (
              <button
                key={v}
                type="button"
                role="tab"
                aria-selected={activeView === v}
                className={"db-view-tab" + (activeView === v ? " active" : "")}
                onClick={() => {
                  setActiveView(v);
                  if (canEdit && v !== database.default_view) {
                    void saveDbPatch({ default_view: v });
                  }
                }}
              >
                <Icon name={ic} /> {label}
              </button>
            ))}
          </div>

          <div className="db-toolbar-actions">
            <input
              className="db-filter-input"
              type="search"
              placeholder={t("database.filterPlaceholder")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {groupProp && (
              <select
                className="db-sort-select"
                value={filterSelectVal}
                aria-label={groupProp.name}
                onChange={(e) => setFilterSelectVal(e.target.value)}
              >
                <option value="">
                  {groupProp.name}: {t("plugins.categories.all")}
                </option>
                {(groupProp.options || []).map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.value}
                  </option>
                ))}
              </select>
            )}
            <select
              className="db-sort-select"
              value={sortBy}
              aria-label={t("database.sortLabel")}
              onChange={(e) => setSortBy(e.target.value as "position" | "title" | "updated")}
            >
              <option value="position">{t("database.sortManual")}</option>
              <option value="title">{t("database.sortTitle")}</option>
              <option value="updated">{t("database.sortUpdated")}</option>
            </select>
            {canEdit && (
              <>
                <button
                  type="button"
                  className="btn line"
                  onClick={() => setAddingProp((prev) => !prev)}
                >
                  + {t("database.addProperty")}
                </button>
                <button type="button" className="btn pri" onClick={() => void addRow()}>
                  + {t("database.newRow")}
                </button>
              </>
            )}
          </div>
        </div>

        {addingProp && canEdit && (
          <form className="db-add-prop-bar" onSubmit={submitNewProperty}>
            <input
              className="field"
              placeholder={t("database.propertyNamePlaceholder")}
              value={newPropName}
              onChange={(e) => setNewPropName(e.target.value)}
              required
            />
            <select
              className="field"
              value={newPropType}
              onChange={(e) => setNewPropType(e.target.value as DatabasePropertyType)}
            >
              <option value="text">{t("database.propTypes.text")}</option>
              <option value="select">{t("database.propTypes.select")}</option>
              <option value="multi_select">{t("database.propTypes.multi_select")}</option>
              <option value="date">{t("database.propTypes.date")}</option>
              <option value="number">{t("database.propTypes.number")}</option>
              <option value="checkbox">{t("database.propTypes.checkbox")}</option>
              <option value="url">{t("database.propTypes.url")}</option>
            </select>
            {(newPropType === "select" || newPropType === "multi_select") && (
              <input
                className="field"
                placeholder={t("database.propertyOptionsPlaceholder")}
                value={newPropOptions}
                onChange={(e) => setNewPropOptions(e.target.value)}
              />
            )}
            <button type="submit" className="btn pri">
              {t("common.create")}
            </button>
            <button type="button" className="btn line" onClick={() => setAddingProp(false)}>
              {t("common.cancel")}
            </button>
          </form>
        )}
      </header>

      <div className="db-canvas">
        {activeView === "table" && (
          <div className="db-table-wrap">
            <table className="db-table">
              <thead>
                <tr>
                  <th className="db-col-title">{t("database.colTitle")}</th>
                  {database.properties.map((p) => (
                    <th key={p.id}>{p.name}</th>
                  ))}
                  {canEdit && <th className="db-col-act" />}
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((row) => (
                  <tr key={row.id}>
                    <td className="db-cell-title">
                      <div className="db-title-cell-inner">
                        {iconControl(row.icon, (icon) => void updateRow(row.id, { icon }), true)}
                        <input
                          className="db-cell-input title"
                          defaultValue={row.title}
                          key={`${row.id}-title-${row.title}`}
                          disabled={!canEdit}
                          onBlur={(e) => {
                            if (e.target.value.trim() && e.target.value.trim() !== row.title) {
                              void updateRow(row.id, { title: e.target.value.trim() });
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="db-open-page-btn"
                          onClick={() => void openAsWikiPage(row)}
                        >
                          {t("database.openPage")} <Icon name="open" />
                        </button>
                      </div>
                    </td>
                    {database.properties.map((p) => (
                      <td key={p.id}>{renderCellEditor(row, p)}</td>
                    ))}
                    {canEdit && (
                      <td className="db-col-act">
                        <button
                          type="button"
                          className="btn icon"
                          aria-label={t("pageActions.deletePage")}
                          onClick={() => void deleteRow(row.id)}
                        >
                          <Icon name="trash" />
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
            {canEdit && (
              <button type="button" className="db-table-add-row" onClick={() => void addRow()}>
                + {t("database.newRow")}
              </button>
            )}
          </div>
        )}

        {activeView === "board" && (
          <div className="db-board">
            {!groupProp ? (
              <p className="none">{t("database.boardNeedsSelect")}</p>
            ) : (
              boardColumns.map((col) => (
                <section
                  key={col.key || "__empty__"}
                  className={"db-board-col" + (dropColumn === col.key ? " drop-over" : "")}
                  onDragOver={(e) => {
                    if (!canEdit || !dragRowId) return;
                    e.preventDefault();
                    setDropColumn(col.key);
                  }}
                  onDragLeave={() => {
                    if (dropColumn === col.key) setDropColumn(null);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    const rid = e.dataTransfer.getData("text/plain") || dragRowId;
                    setDragRowId(null);
                    setDropColumn(null);
                    if (rid && groupProp) {
                      void updateRow(rid, { values: { [groupProp.id]: col.key || null } });
                    }
                  }}
                >
                  <header className="db-board-col-head">
                    <span className={`db-pill color-${col.color}`}>{col.label}</span>
                    <span className="nav-count">{col.items.length}</span>
                  </header>
                  <div className="db-board-cards">
                    {col.items.map((row) => (
                      <article
                        key={row.id}
                        className="db-card"
                        draggable={canEdit}
                        onDragStart={(e) => {
                          e.dataTransfer.setData("text/plain", row.id);
                          setDragRowId(row.id);
                        }}
                        onDragEnd={() => {
                          setDragRowId(null);
                          setDropColumn(null);
                        }}
                      >
                        <div className="db-card-title-row">
                          <span>
                            <ContentIcon value={databaseIcon(row.icon)} />
                            <b>{row.title}</b>
                          </span>
                          <button
                            type="button"
                            className="db-open-page-btn always"
                            onClick={() => void openAsWikiPage(row)}
                          >
                            <Icon name="open" />
                          </button>
                        </div>
                        <div className="db-card-props">
                          {database.properties
                            .filter((p) => p.id !== groupProp.id && row.values[p.id] !== undefined)
                            .slice(0, 3)
                            .map((p) => {
                              const v = row.values[p.id];
                              if (p.type === "select") {
                                return (
                                  <span
                                    key={p.id}
                                    className={`db-pill color-${colorForOption(p, String(v))}`}
                                  >
                                    {String(v)}
                                  </span>
                                );
                              }
                              if (p.type === "checkbox") {
                                return (
                                  <span key={p.id} className="share-sub">
                                    <Icon name={v ? "check" : "box"} /> {p.name}
                                  </span>
                                );
                              }
                              return (
                                <span key={p.id} className="share-sub">
                                  {Array.isArray(v) ? v.join(", ") : String(v)}
                                </span>
                              );
                            })}
                        </div>
                      </article>
                    ))}
                    {canEdit && (
                      <button
                        type="button"
                        className="db-board-add"
                        onClick={() =>
                          void addRow(col.key && groupProp ? { [groupProp.id]: col.key } : {})
                        }
                      >
                        + {t("database.newRow")}
                      </button>
                    )}
                  </div>
                </section>
              ))
            )}
          </div>
        )}

        {activeView === "gallery" && (
          <div className="db-gallery">
            {visibleRows.map((row) => {
              const bg = coverCssFor(row.cover);
              return (
                <article
                  key={row.id}
                  className="db-gallery-card"
                  onClick={() => void openAsWikiPage(row)}
                >
                  <div className="db-gallery-cover" style={bg ? { background: bg } : undefined}>
                    <span className="db-gallery-emoji">
                      <ContentIcon value={databaseIcon(row.icon)} />
                    </span>
                  </div>
                  <div className="db-gallery-body">
                    <b>{row.title}</b>
                    <div className="db-card-props">
                      {database.properties
                        .filter((p) => row.values[p.id] !== undefined)
                        .slice(0, 3)
                        .map((p) => {
                          const v = row.values[p.id];
                          if (p.type === "select") {
                            return (
                              <span
                                key={p.id}
                                className={`db-pill color-${colorForOption(p, String(v))}`}
                              >
                                {String(v)}
                              </span>
                            );
                          }
                          if (Array.isArray(v)) {
                            return v.slice(0, 3).map((tag) => (
                              <span key={`${p.id}-${tag}`} className="db-pill color-blue">
                                {String(tag)}
                              </span>
                            ));
                          }
                          return (
                            <span key={p.id} className="share-sub">
                              {p.name}: {String(v)}
                            </span>
                          );
                        })}
                    </div>
                  </div>
                </article>
              );
            })}
            {canEdit && (
              <button type="button" className="db-gallery-add" onClick={() => void addRow()}>
                + {t("database.newRow")}
              </button>
            )}
          </div>
        )}

        {activeView === "list" && (
          <ul className="db-list">
            {visibleRows.map((row) => (
              <li key={row.id} className="db-list-row" onClick={() => void openAsWikiPage(row)}>
                <span className="page-emoji">
                  <ContentIcon value={databaseIcon(row.icon)} />
                </span>
                <b className="db-list-title">{row.title}</b>
                <div className="db-list-meta">
                  {database.properties
                    .filter((p) => row.values[p.id] !== undefined)
                    .slice(0, 3)
                    .map((p) => {
                      const v = row.values[p.id];
                      if (p.type === "select") {
                        return (
                          <span
                            key={p.id}
                            className={`db-pill color-${colorForOption(p, String(v))}`}
                          >
                            {String(v)}
                          </span>
                        );
                      }
                      return (
                        <span key={p.id} className="share-sub">
                          {Array.isArray(v) ? v.join(", ") : String(v)}
                        </span>
                      );
                    })}
                </div>
              </li>
            ))}
            {canEdit && (
              <li>
                <button type="button" className="db-table-add-row" onClick={() => void addRow()}>
                  + {t("database.newRow")}
                </button>
              </li>
            )}
          </ul>
        )}
      </div>
    </div>
  );
}
