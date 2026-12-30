import React from "react";
import { useTranslation } from "react-i18next";
import type { CollectionField } from "../../contracts/properties";
import type { CollectionView } from "../../contracts/collections";
import { Icon } from "../icon";

export function ViewSettingsPanel({
  properties,
  view,
  onToggleVisible,
  onReorderVisible,
  onManageProperties,
}: {
  properties: CollectionField[];
  view: CollectionView;
  onToggleVisible: (propId: string, visible: boolean) => void;
  onReorderVisible: (propId: string, delta: -1 | 1) => void;
  onManageProperties: () => void;
}) {
  const { t } = useTranslation();
  const visible = view.visible_properties;
  const ordered = [
    ...visible
      .map((id) => properties.find((p) => p.id === id))
      .filter((p): p is CollectionField => Boolean(p)),
    ...properties.filter((p) => !visible.includes(p.id)),
  ];
  return (
    <div className="col-columns-builder">
      <div className="col-builder-head">
        <span>{t("collections.columnsLabel")}</span>
      </div>
      <div className="col-columns-list">
        {ordered.map((prop) => {
          const isVisible = visible.includes(prop.id);
          return (
            <div key={prop.id} className="col-column-row">
              <label className="col-check-inline">
                <input
                  type="checkbox"
                  checked={isVisible}
                  aria-label={`${prop.name} ${isVisible ? t("collections.hideColumn") : t("collections.showColumn")}`}
                  onChange={(e) => onToggleVisible(prop.id, e.target.checked)}
                />
                <span>{prop.name}</span>
              </label>
              {isVisible && (
                <span className="col-column-order">
                  <button
                    type="button"
                    className="btn icon"
                    aria-label={`${prop.name} ${t("collections.moveUp")}`}
                    disabled={visible.indexOf(prop.id) === 0}
                    onClick={() => onReorderVisible(prop.id, -1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="btn icon"
                    aria-label={`${prop.name} ${t("collections.moveDown")}`}
                    disabled={visible.indexOf(prop.id) === visible.length - 1}
                    onClick={() => onReorderVisible(prop.id, 1)}
                  >
                    ↓
                  </button>
                </span>
              )}
            </div>
          );
        })}
      </div>
      <button type="button" className="btn line col-manage-props-btn" onClick={onManageProperties}>
        <Icon name="gear" /> {t("collections.manageProperties")}
      </button>
    </div>
  );
}

export function GroupEditor({
  properties,
  groupBy,
  onChangeGroupBy,
}: {
  properties: CollectionField[];
  groupBy: string | null;
  onChangeGroupBy: (value: string) => void;
}) {
  const { t } = useTranslation();
  const candidates = properties.filter((p) => p.type === "select" || p.type === "checkbox");
  return (
    <div className="col-group-builder">
      <div className="col-builder-head">
        <span>{t("collections.groupLabel")}</span>
      </div>
      <label className="agent-field-label">
        <span>{t("collections.groupLabel")}</span>
        <select
          className="field"
          aria-label={t("collections.groupLabel")}
          value={groupBy ?? ""}
          onChange={(e) => onChangeGroupBy(e.target.value)}
        >
          <option value="">{t("collections.groupNone")}</option>
          {candidates.map((prop) => (
            <option key={prop.id} value={prop.id}>
              {prop.name}
            </option>
          ))}
        </select>
      </label>
      {candidates.length === 0 && (
        <p className="col-state-note">{t("collections.boardNeedsSelect")}</p>
      )}
    </div>
  );
}
