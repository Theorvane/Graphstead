import React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import type {
  CollectionQuerySummaries,
  CollectionSummaryOp,
  CollectionSummarySelection,
  CollectionView,
} from "../../contracts/collections";
import type { CollectionField } from "../../contracts/properties";
import { Icon } from "../icon";
import { summaryCopy, summaryOpLabel, type CollectionSummaryCopy } from "./collection-summary-copy";
import {
  findSummaryEntry,
  formatSummaryEntry,
  isSummaryOp,
  SUMMARY_OP_OPTIONS,
  summaryOpFor,
  viewSummarySpecs,
} from "./collection-summary-format";

export type SummaryScope = "filtered" | "group";

export function SummarySelect({
  field,
  value,
  copy,
  onChange,
}: {
  field: CollectionField;
  value: CollectionSummarySelection;
  copy: CollectionSummaryCopy;
  onChange: (op: CollectionSummarySelection) => void;
}) {
  return (
    <select
      className="col-summary-select"
      data-summary-select={field.id}
      aria-label={copy.selectSummaryFor(field.name)}
      value={value}
      onChange={(e) => {
        const next = e.target.value;
        if (next === "none" || isSummaryOp(next)) onChange(next);
      }}
    >
      {SUMMARY_OP_OPTIONS.map((op) => (
        <option key={op} value={op}>
          {summaryOpLabel(copy, op)}
        </option>
      ))}
    </select>
  );
}

export function SummaryValue({
  field,
  entry,
  op,
  scope,
  copy,
}: {
  field: CollectionField;
  entry: ReturnType<typeof findSummaryEntry>;
  op: CollectionSummarySelection;
  scope: SummaryScope;
  copy: CollectionSummaryCopy;
}) {
  if (op === "none") return null;
  const scopeLabel = scope === "group" ? copy.scopeGroup : copy.scopeFiltered;
  const formatted = formatSummaryEntry(entry, op as CollectionSummaryOp, copy);
  if (!formatted) {
    return (
      <span
        className="col-summary-value col-summary-pending"
        data-summary-value={field.id}
        data-summary-op={op}
        data-summary-scope={scope}
        aria-live="polite"
      >
        …
      </span>
    );
  }
  const opLabel = summaryOpLabel(copy, op);
  return (
    <span
      className={
        "col-summary-value" + (formatted.empty ? " col-summary-empty" : " col-summary-exact")
      }
      data-summary-value={field.id}
      data-summary-op={op}
      data-summary-scope={scope}
      data-summary-empty={formatted.empty ? "true" : "false"}
      title={formatted.exact}
      aria-label={copy.valueLabel(field.name, opLabel, scopeLabel, formatted.exact)}
    >
      {formatted.display}
    </span>
  );
}

function groupLabel(
  key: string | boolean | null,
  prop: CollectionField,
  copy: CollectionSummaryCopy,
) {
  if (key === null || key === "") return copy.groupEmpty;
  if (typeof key === "boolean") return key ? copy.groupChecked : copy.groupUnchecked;
  return key;
}

export function CollectionSummarySheet({
  open,
  onOpenChange,
  lang,
  properties,
  view,
  summaries,
  groupProp,
  onSummaryChange,
  returnFocusRef,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  lang: "ko" | "en";
  properties: CollectionField[];
  view: CollectionView | null;
  summaries: CollectionQuerySummaries | null;
  groupProp: CollectionField | null;
  onSummaryChange: (propertyId: string, op: CollectionSummarySelection) => void;
  returnFocusRef?: React.RefObject<HTMLButtonElement | null>;
}) {
  const copy = summaryCopy(lang);
  const numericProperties = properties.filter((prop) => prop.type === "number");
  const specs = viewSummarySpecs(view, properties);
  const groups = summaries?.groups ?? [];
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content
          className="radix-content dlg col-summary-sheet"
          data-collection-summary-sheet="true"
          onCloseAutoFocus={(event) => {
            if (!returnFocusRef?.current) return;
            event.preventDefault();
            returnFocusRef.current.focus();
          }}
        >
          <header className="col-dlg-head">
            <Dialog.Title className="col-dlg-title">{copy.summariesTitle}</Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" className="btn icon" aria-label={copy.close}>
                <Icon name="x" />
              </button>
            </Dialog.Close>
          </header>
          <Dialog.Description className="col-dlg-desc">
            {copy.summariesDescription}
          </Dialog.Description>
          <section className="col-summary-sheet-section" data-summary-sheet-filtered="true">
            <div className="col-summary-sheet-section-head">
              <span className="col-summary-scope" data-summary-scope="filtered">
                {copy.scopeFiltered}
              </span>
              <p className="col-state-note">{copy.scopeExplanation}</p>
            </div>
            {numericProperties.length === 0 ? (
              <p className="col-state-note">{copy.noNumeric}</p>
            ) : (
              <div className="col-summary-sheet-rows">
                {numericProperties.map((field) => {
                  const op = summaryOpFor(view, field.id);
                  const entry = findSummaryEntry(summaries?.filtered, field.id, op);
                  return (
                    <div
                      key={field.id}
                      className="col-summary-sheet-row"
                      data-summary-sheet-row={field.id}
                    >
                      <span className="col-summary-sheet-name">{field.name}</span>
                      <SummarySelect
                        field={field}
                        value={op}
                        copy={copy}
                        onChange={(next) => onSummaryChange(field.id, next)}
                      />
                      <SummaryValue
                        field={field}
                        entry={entry}
                        op={op}
                        scope="filtered"
                        copy={copy}
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </section>
          {specs.length > 0 && groups.length > 0 && groupProp && (
            <section className="col-summary-sheet-section" data-summary-sheet-groups="true">
              <div className="col-summary-sheet-section-head">
                <span className="col-summary-sheet-section-title">{copy.groupSummariesTitle}</span>
                <span className="col-summary-scope" data-summary-scope="group">
                  {copy.scopeGroup}
                </span>
              </div>
              <div className="col-summary-group-cards">
                {groups.map((group) => {
                  const label = groupLabel(group.key, groupProp, copy);
                  return (
                    <div
                      key={group.key === null ? "null" : String(group.key)}
                      className="col-summary-group-card"
                      data-summary-group-key={group.key === null ? "null" : String(group.key)}
                    >
                      <div className="col-summary-group-head">
                        <span className="col-summary-scope" data-summary-scope="group">
                          {copy.scopeGroup}
                        </span>
                        <b>{label}</b>
                      </div>
                      <div className="col-summary-group-values">
                        {specs.map((spec) => {
                          const field = numericProperties.find(
                            (prop) => prop.id === spec.property_id,
                          );
                          if (!field) return null;
                          const entry = findSummaryEntry(
                            group.summaries,
                            spec.property_id,
                            spec.op,
                          );
                          return (
                            <span key={spec.property_id} className="col-summary-group-value">
                              <span className="col-summary-group-prop">{field.name}</span>
                              <SummaryValue
                                field={field}
                                entry={entry}
                                op={spec.op}
                                scope="group"
                                copy={copy}
                              />
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
