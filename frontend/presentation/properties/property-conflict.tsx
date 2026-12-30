import React from "react";
import { useTranslation } from "react-i18next";
import type { CollectionField, PropertyDefinition } from "../../contracts/properties";
import { displayTextForValue } from "../../domain/property-values";
import { Icon } from "../icon";

/** Note-property conflict panel: compare server and local drafts before acting. */
export function NotePropertyConflict({
  definition,
  serverValue,
  localValue,
  canEdit,
  busy,
  onUseServer,
  onApplyMine,
}: {
  definition: PropertyDefinition | undefined;
  serverValue: unknown;
  localValue: unknown;
  canEdit: boolean;
  busy?: boolean;
  onUseServer: () => void;
  onApplyMine: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="nprops-conflict" role="alert" aria-live="assertive">
      <p className="nprops-conflict-title">
        <Icon name="warn" />
        <b>{t("noteProperties.conflictHeading")}</b>
        <span>{definition?.name ?? ""}</span>
      </p>
      <p className="nprops-conflict-desc">{t("noteProperties.conflictNotice")}</p>
      <dl className="nprops-conflict-values">
        <div>
          <dt>{t("noteProperties.serverValue")}</dt>
          <dd>{displayTextForValue(definition, serverValue)}</dd>
        </div>
        <div>
          <dt>{t("noteProperties.localValue")}</dt>
          <dd>{displayTextForValue(definition, localValue)}</dd>
        </div>
      </dl>
      <div className="nprops-conflict-actions">
        <button type="button" className="btn pri" disabled={!canEdit || busy} onClick={onUseServer}>
          {t("noteProperties.useServerValue")}
        </button>
        <button
          type="button"
          className="btn line"
          disabled={!canEdit || busy}
          onClick={onApplyMine}
        >
          {t("noteProperties.applyMyChanges")}
        </button>
      </div>
    </div>
  );
}

/** Inline cell edit conflict actions for collection item editors. */
export function CellConflictActions({
  canEdit,
  busy,
  onRetry,
  onUseServer,
}: {
  canEdit: boolean;
  busy?: boolean;
  onRetry: () => void;
  onUseServer: () => void;
}) {
  const { t } = useTranslation();
  return (
    <span className="col-cell-conflict" role="alert">
      <span>{t("noteProperties.conflictNotice")}</span>
      <button
        type="button"
        className="col-cell-action"
        disabled={!canEdit || busy}
        onClick={onRetry}
      >
        {t("common.retry")}
      </button>
      <button
        type="button"
        className="col-cell-action"
        disabled={!canEdit || busy}
        onClick={onUseServer}
      >
        {t("noteProperties.useServerValue")}
      </button>
    </span>
  );
}

/** Modeless conflict indicator used by schema manager drafts. */
export function SchemaConflictNotice({
  message,
  busy,
  reloadLabel,
  onReload,
}: {
  message: string;
  busy?: boolean;
  reloadLabel: string;
  onReload: () => void;
}) {
  return (
    <div className="col-inline-error col-schema-conflict" role="alert">
      <span>{message}</span>{" "}
      <button type="button" className="btn line" disabled={busy} onClick={onReload}>
        {reloadLabel}
      </button>
    </div>
  );
}

/** Supports both collection fields and catalog definitions in conflict views. */
export function conflictField(
  definition: PropertyDefinition | CollectionField | undefined,
): PropertyDefinition | CollectionField | undefined {
  return definition;
}
