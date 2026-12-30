import { ContentIcon, databaseIcon } from "./content-icon";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Menu from "@radix-ui/react-dropdown-menu";
import * as Tabs from "@radix-ui/react-tabs";
import * as Dialog from "@radix-ui/react-dialog";
import type {
  AttachCandidate,
  AttachCandidatesResponse,
  AttachNotesResponse,
  DatabaseDetail,
  DatabaseFilterClause,
  DatabaseFilterOp,
  DatabaseGroupTotal,
  DatabaseOptionColor,
  DatabaseProperty,
  DatabasePropertyType,
  DatabaseQueryResponse,
  DatabaseRow,
  DatabaseSelectOption,
  DatabaseSort,
  DatabaseSummary,
  DatabaseView as DatabaseViewConfig,
  DatabaseViewKind,
  DatabaseViewType,
  WikiClient,
  WorkspacePropertyDefinition,
} from "../contracts/wiki";
import { COVER_PRESETS, IconPickerMenu } from "./page-cover";
import { errorMessage, isComposing } from "./events";
import { databaseRequests } from "./database-requests";
import {
  FILTER_OPS_BY_TYPE,
  MAX_OPTION_VALUE,
  MAX_PROPERTY_NAME,
  MAX_SELECT_OPTIONS,
  addMonths,
  buildQueryPayload,
  calendarMonthCells,
  clampColumnWidth,
  collisionFreePropertyId,
  defaultColumnWidth,
  fieldRefKey,
  freshViewId,
  isValidDateString,
  isValidPropertyId,
  MAX_MULTI_SELECT,
  materializeViews,
  newSyncSender,
  ownValue,
  parseDateParts,
  parseFieldRefKey,
  publishWorkspaceSync,
  serializeCellValue,
  subscribeWorkspaceSync,
  titleValidation,
  todayLocalDate,
  validatePropertyName,
  validatePropertyOptionValue,
} from "./database-model";

function Icon({ name }: { name: string }) {
  return <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon(name) }} />;
}

const OPTION_COLORS: DatabaseOptionColor[] = [
  "gray",
  "blue",
  "green",
  "yellow",
  "red",
  "purple",
  "pink",
  "orange",
];
const VIEW_KIND_ICONS: Record<DatabaseViewKind, string> = {
  table: "table",
  board: "board",
  gallery: "grid",
  list: "list",
  calendar: "calendar",
};
const VIEW_TYPES: DatabaseViewType[] = ["table", "board", "gallery", "list"];
const BUILTIN_FIELDS = ["title", "created", "updated", "position"] as const;
const NON_CONFLICT_409 = new Set([
  "linked_page_unavailable",
  "schema_rewrite_too_large",
  "property_id_in_use",
  "option_remap_required",
  "option_limit_exceeded",
  "type_change_requires_remap",
  "view_dependency",
  "collaboration_required",
  "restricted_source",
  "option_catalog_mismatch",
]);
const MAX_ATTACH_SELECTION = 100;

type RowPreconditions = {
  expectedRev: number;
  expectedDbRev: number;
  expectedNoteRev?: number;
  expectedPropertiesRev?: number;
  expectedContentRev?: number;
  expectedIcon?: string;
  expectedCover?: string;
};
type AcknowledgedCell = { rev: number; value: unknown };
type RowRevisionTuple = {
  rev: number;
  noteRev?: number;
  propertiesRev?: number;
  contentRev?: number;
};
type RowAckNotification = { from: RowRevisionTuple; to: RowRevisionTuple };
type RowAckToken = { from: RowRevisionTuple; to: RowRevisionTuple };
function sameAckSnapshot(a: RowRevisionTuple, b: RowRevisionTuple): boolean {
  return (
    a.rev === b.rev && sameLinkedSnapshot(a, b) && (a.contentRev ?? null) === (b.contentRev ?? null)
  );
}
function sameLinkedSnapshot(
  a: { noteRev?: number; propertiesRev?: number },
  b: { noteRev?: number; propertiesRev?: number },
): boolean {
  return (
    (a.noteRev ?? null) === (b.noteRev ?? null) &&
    (a.propertiesRev ?? null) === (b.propertiesRev ?? null)
  );
}
type MutationResult = {
  ok: boolean;
  status?: number;
  message?: string;
  code?: string;
  rowRev?: number;
  dbRev?: number;
  noteRev?: number;
  propertiesRev?: number;
  contentRev?: number;
};
type SaveState = {
  pageRowId?: string;
  state: "idle" | "saving" | "saved" | "rejected" | "refresh-failed";
  message?: string;
};
type CommitRegistry = { current: Map<string, () => Promise<boolean>> };
type PropertySchemaSnapshot = {
  properties: DatabaseProperty[];
  rev: number;
  content_rev: number;
};
type PropertyCatalogSnapshot = {
  rev: number;
  options: DatabaseSelectOption[];
};
type PropertySaveResult = MutationResult & { database?: DatabaseSummary };

function clonePropertyList(props: DatabaseProperty[]): DatabaseProperty[] {
  return props.map((prop) => ({
    ...prop,
    options: prop.options ? prop.options.map((option) => ({ ...option })) : undefined,
  }));
}
function cloneSchemaSnapshot(snapshot: PropertySchemaSnapshot): PropertySchemaSnapshot {
  return {
    properties: clonePropertyList(snapshot.properties),
    rev: snapshot.rev,
    content_rev: snapshot.content_rev,
  };
}
function optionsAreEqual(
  a: DatabaseSelectOption[] | undefined,
  b: DatabaseSelectOption[] | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index].value !== right[index].value || left[index].color !== right[index].color) {
      return false;
    }
  }
  return true;
}
function schemaPropertiesAreEqual(a: DatabaseProperty[], b: DatabaseProperty[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index];
    const right = b[index];
    if (left.id !== right.id || left.name !== right.name || left.type !== right.type) return false;
    if (!optionsAreEqual(left.options, right.options)) return false;
  }
  return true;
}
function schemaSnapshotsDiffer(
  live: PropertySchemaSnapshot,
  base: PropertySchemaSnapshot,
): boolean {
  if (live.rev < base.rev) return false;
  if (live.rev > base.rev) return true;
  if (live.content_rev < base.content_rev) return false;
  if (live.content_rev > base.content_rev) return true;
  return !schemaPropertiesAreEqual(live.properties, base.properties);
}
function ownRecordValue<T>(
  record: Record<string, T> | null | undefined,
  key: string,
): T | undefined {
  if (!record || !Object.hasOwn(record, key)) return undefined;
  return record[key];
}
function mapWith<T>(prev: Map<string, T>, key: string, value: T): Map<string, T> {
  const next = new Map(prev);
  next.set(key, value);
  return next;
}
function mapWithout<T>(prev: Map<string, T>, key: string): Map<string, T> {
  if (!prev.has(key)) return prev;
  const next = new Map(prev);
  next.delete(key);
  return next;
}

function errorStatus(error: unknown): number {
  return error && typeof error === "object" && "status" in error
    ? Number((error as { status?: number }).status)
    : 0;
}
function rawError(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "");
}
function isViewType(kind: DatabaseViewKind): kind is DatabaseViewType {
  return kind === "table" || kind === "board" || kind === "gallery" || kind === "list";
}
function colorForOption(prop: DatabaseProperty, val: string): DatabaseOptionColor {
  return (prop.options || []).find((o) => o.value === val)?.color || "gray";
}
function coverCssFor(cover?: string): string | undefined {
  if (!cover) return undefined;
  return COVER_PRESETS.find((c) => c.id === cover)?.bg;
}
function rawDisplay(prop: DatabaseProperty, value: unknown): string {
  if (prop.type === "multi_select") return Array.isArray(value) ? value.join(", ") : "";
  if (value === undefined || value === null) return "";
  if (typeof value === "boolean") return String(value);
  return String(value);
}
function useIme() {
  const composing = useRef(false);
  const deferred = useRef<(() => void) | null>(null);
  return {
    composing,
    onCompositionStart: () => {
      composing.current = true;
    },
    onCompositionEnd: () => {
      composing.current = false;
      const fn = deferred.current;
      deferred.current = null;
      fn?.();
    },
    enterBlocked: (e: React.KeyboardEvent) => isComposing(e) || composing.current,
    blur: (fn: () => void) => {
      if (composing.current) {
        deferred.current = fn;
        return;
      }
      fn();
    },
  };
}
function useCommitRegistration(
  registry: CommitRegistry | undefined,
  key: string,
  commit: () => Promise<boolean>,
) {
  const commitRef = useRef(commit);
  commitRef.current = commit;
  useEffect(() => {
    if (!registry) return;
    const fn = () => commitRef.current();
    registry.current.set(key, fn);
    return () => {
      if (registry.current.get(key) === fn) registry.current.delete(key);
    };
  }, [registry, key]);
}

function translateDbError(
  error: unknown,
  t: (key: string) => string,
  fallback: (error: unknown) => string,
): string {
  const code = rawError(error);
  const key =
    code === "schema_rewrite_too_large"
      ? "database.errors.rewriteTooLarge"
      : code === "property_id_in_use"
        ? "database.errors.propertyIdInUse"
        : code === "option_remap_required"
          ? "database.errors.optionRemapRequired"
          : code === "option_limit_exceeded"
            ? "database.errors.optionLimitExceeded"
            : code === "type_change_requires_remap"
              ? "database.errors.typeChangeRequiresRemap"
              : code === "view_dependency"
                ? "database.errors.viewDependency"
                : code === "collaboration_required"
                  ? "database.errors.collaborationRequired"
                  : code === "restricted_source"
                    ? "database.errors.restrictedSource"
                    : code === "linked_page_unavailable"
                      ? "database.linkedPageUnavailable"
                      : code === "option_catalog_mismatch"
                        ? "database.errors.optionCatalogMismatch"
                        : code === "Property changed; reload before editing."
                          ? "database.errors.propertyChanged"
                          : "";
  return key ? t(key as never) : fallback(error);
}

/* ----------------------------- Create database ----------------------------- */

export function CreateDatabasePanel({
  onCreate,
  onClose,
}: {
  onCreate: (payload: {
    name: string;
    template: "tasks" | "wiki_hub" | "blank";
    description?: string;
    seed_samples?: boolean;
    default_view?: DatabaseViewType;
  }) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [template, setTemplate] = useState<"tasks" | "wiki_hub" | "blank">("tasks");
  const [seedSamples, setSeedSamples] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ime = useIme();

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (ime.composing.current || !name.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onCreate({
        name: name.trim(),
        template,
        description: description.trim(),
        seed_samples: seedSamples,
      });
      onClose();
    } catch (err) {
      setError(
        translateDbError(
          err,
          (k) => t(k as never),
          (e2) => errorMessage(e2, (k) => t(k)),
        ),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="share-panel db-create-panel" onSubmit={submit}>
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
          aria-label={t("database.nameLabel")}
          placeholder={t("database.namePlaceholder")}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onCompositionStart={ime.onCompositionStart}
          onCompositionEnd={ime.onCompositionEnd}
          onKeyDown={(e) => {
            if (e.key === "Enter" && ime.enterBlocked(e)) e.preventDefault();
          }}
        />
      </label>
      <label className="agent-field-label">
        <span>{t("database.descriptionLabel")}</span>
        <input
          className="field"
          aria-label={t("database.descriptionLabel")}
          placeholder={t("database.descriptionPlaceholder")}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          onCompositionStart={ime.onCompositionStart}
          onCompositionEnd={ime.onCompositionEnd}
        />
      </label>
      <fieldset className="db-tpl-fieldset" aria-label={t("database.templateLabel")}>
        <legend>{t("database.templateLabel")}</legend>
        <div className="db-tpl-grid">
          {(
            [
              ["tasks", "check", t("database.tplTasks"), t("database.tplTasksDesc")],
              ["wiki_hub", "book", t("database.tplWikiHub"), t("database.tplWikiHubDesc")],
              ["blank", "table", t("database.tplBlank"), t("database.tplBlankDesc")],
            ] as const
          ).map(([key, symbol, title, desc]) => (
            <label
              key={key}
              className={"db-tpl-card" + (template === key ? " active" : "")}
              data-template={key}
            >
              <input
                type="radio"
                name="database-template"
                value={key}
                checked={template === key}
                onChange={() => setTemplate(key)}
              />
              <span className="db-tpl-emoji">
                <Icon name={symbol} />
              </span>
              <b>{title}</b>
              <span className="share-sub">{desc}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <label className="db-checkbox-line">
        <input
          type="checkbox"
          checked={seedSamples}
          onChange={(e) => setSeedSamples(e.target.checked)}
        />
        <span>
          <b>{t("database.seedSamplesLabel")}</b>
          <span className="share-sub">{t("database.seedSamplesHint")}</span>
        </span>
      </label>
      {error && (
        <div className="db-inline-error" role="alert" aria-live="assertive">
          {error}
        </div>
      )}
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

/* ---------------------------- Cell and title editors ------------------------ */

function CellEditor({
  row,
  prop,
  canEdit,
  hasConflict = false,
  resetToken,
  acknowledgedCell = null,
  pending,
  getOriginRev,
  getOriginDbRev,
  getOriginPreconditions,
  onCommit,
  onQueueDelta,
  onRowAckSubscribe,
  registry,
  commitKey,
}: {
  row: DatabaseRow;
  prop: DatabaseProperty;
  canEdit: boolean;
  hasConflict?: boolean;
  resetToken: number;
  acknowledgedCell?: AcknowledgedCell | null;
  pending: boolean;
  getOriginRev?: (rowId: string, displayedRev: number) => number;
  getOriginDbRev?: () => number;
  getOriginPreconditions?: (
    rowId: string,
    displayedRev: number,
    fallbackRow?: DatabaseRow,
  ) => RowPreconditions;
  onCommit: (
    row: DatabaseRow,
    prop: DatabaseProperty,
    value: unknown,
    preconditions?: RowPreconditions,
  ) => Promise<MutationResult>;
  onQueueDelta?: (rowId: string, delta: 1 | -1) => void;
  onRowAckSubscribe?: (rowId: string, listener: (ack: RowAckNotification) => void) => () => void;
  registry?: CommitRegistry;
  commitKey?: string;
}) {
  const { t } = useTranslation();
  const activeAck = acknowledgedCell && acknowledgedCell.rev > row.rev ? acknowledgedCell : null;
  const rawValue = activeAck ? activeAck.value : ownValue(row.values, prop.id);
  const sourceRev = activeAck ? activeAck.rev : row.rev;
  const serverText = rawDisplay(prop, rawValue);
  const serverChecked = Boolean(rawValue);
  const serverUnset = prop.type === "checkbox" && (rawValue === undefined || rawValue === null);
  const serverMulti = Array.isArray(rawValue) ? rawValue.map(String) : [];
  const serverMultiKey = serverMulti.join("\u0000");
  const multiOptions = prop.options || [];
  const multiToggle = prop.type === "multi_select" && multiOptions.length > 0;
  const [draft, setDraft] = useState(serverText);
  const [checked, setChecked] = useState(serverChecked);
  const [unset, setUnset] = useState(serverUnset);
  const [selected, setSelected] = useState<string[]>(serverMulti);
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "rejected">("idle");
  const [error, setError] = useState<string | null>(null);
  const [capNoticeDismissed, setCapNoticeDismissed] = useState(false);
  const inFlight = useRef<Promise<boolean> | null>(null);
  const inFlightValueRef = useRef<{ has: boolean; raw: unknown }>({ has: false, raw: undefined });
  const queuedRef = useRef<{ has: boolean; raw: unknown }>({ has: false, raw: undefined });
  const ackRevRef = useRef(sourceRev);
  const latestDraftRef = useRef<unknown>(
    prop.type === "checkbox"
      ? serverChecked
      : prop.type === "multi_select"
        ? serverMulti
        : serverText,
  );
  const draftOriginRef = useRef<RowPreconditions | null>(null);
  const conflictedRef = useRef(false);
  const ime = useIme();

  function captureOrigin() {
    if (draftOriginRef.current === null) {
      draftOriginRef.current = getOriginPreconditions?.(row.id, row.rev, row) ?? {
        expectedRev: getOriginRev?.(row.id, row.rev) ?? row.rev,
        expectedDbRev: getOriginDbRev?.() ?? 1,
        expectedNoteRev: row.note_rev,
        expectedPropertiesRev: row.properties_rev,
      };
    }
  }

  useEffect(() => {
    if (!onRowAckSubscribe) return;
    return onRowAckSubscribe(row.id, (ack) => {
      if (conflictedRef.current) return;
      const cur = draftOriginRef.current;
      if (!cur || cur.expectedRev !== ack.from.rev) return;
      // Only advance the draft when the acknowledged write started from this
      // draft's exact linked snapshot; otherwise retry must reconcile via 409.
      if (
        !sameLinkedSnapshot(
          { noteRev: cur.expectedNoteRev, propertiesRev: cur.expectedPropertiesRev },
          ack.from,
        )
      ) {
        return;
      }
      draftOriginRef.current = {
        ...cur,
        expectedRev: ack.to.rev,
        expectedNoteRev: ack.to.noteRev ?? cur.expectedNoteRev,
        expectedPropertiesRev: ack.to.propertiesRev ?? cur.expectedPropertiesRev,
        expectedContentRev: ack.to.contentRev ?? cur.expectedContentRev,
      };
    });
  }, [onRowAckSubscribe, row.id]);

  useEffect(() => {
    queuedRef.current = { has: false, raw: undefined };
    draftOriginRef.current = null;
    conflictedRef.current = false;
    ackRevRef.current = sourceRev;
    latestDraftRef.current =
      prop.type === "checkbox"
        ? serverChecked
        : prop.type === "multi_select"
          ? serverMulti
          : serverText;
    setDraft(serverText);
    setChecked(serverChecked);
    setUnset(serverUnset);
    setSelected(serverMulti);
    setDirty(false);
    setStatus("idle");
    setError(null);
    setCapNoticeDismissed(false);
  }, [resetToken]);
  // Synchronize before an unlocked sibling can receive its next input.
  React.useLayoutEffect(() => {
    // A sibling saved this field after our failed edit. A row revision alone
    // may be an unrelated save, in which case the draft is still retryable.
    if (status === "rejected" && acknowledgedCell && acknowledgedCell.rev > ackRevRef.current) {
      clearToServer();
      return;
    }
    if (dirty) return;
    if (sourceRev < ackRevRef.current) return;
    ackRevRef.current = sourceRev;
    latestDraftRef.current =
      prop.type === "checkbox"
        ? serverChecked
        : prop.type === "multi_select"
          ? serverMulti
          : serverText;
    setDraft(serverText);
    setChecked(serverChecked);
    setUnset(serverUnset);
    setSelected(serverMulti);
  }, [
    serverText,
    serverChecked,
    serverUnset,
    serverMultiKey,
    sourceRev,
    dirty,
    status,
    acknowledgedCell,
  ]);

  async function commitRaw(
    raw: unknown,
    preconditions?: RowPreconditions,
  ): Promise<MutationResult> {
    if (!canEdit) return { ok: true };
    const serialized = serializeCellValue(prop, raw, rawValue);
    if (!serialized.ok) {
      setStatus("rejected");
      setError(t(`database.cellErrors.${serialized.error}` as never));
      return { ok: false };
    }
    setStatus("saving");
    setError(null);
    inFlightValueRef.current = { has: true, raw };
    const result = await onCommit(row, prop, serialized.value, preconditions);
    if (result.ok) {
      if (typeof result.rowRev === "number") {
        ackRevRef.current = Math.max(ackRevRef.current, result.rowRev);
      }
      if (!queuedRef.current.has && Object.is(latestDraftRef.current, raw)) {
        draftOriginRef.current = null;
        setDirty(false);
        setStatus("saved");
      } else if (typeof result.rowRev === "number") {
        // Advance a still-dirty draft strictly through its own acknowledged write.
        draftOriginRef.current = {
          expectedRev: result.rowRev,
          expectedDbRev: result.dbRev ?? draftOriginRef.current?.expectedDbRev ?? row.rev,
          expectedNoteRev: result.noteRev ?? draftOriginRef.current?.expectedNoteRev,
          expectedPropertiesRev:
            result.propertiesRev ?? draftOriginRef.current?.expectedPropertiesRev,
          expectedContentRev: result.contentRev ?? draftOriginRef.current?.expectedContentRev,
        };
      }
      return result;
    }
    queuedRef.current = { has: false, raw: undefined };
    if (result.status === 409) conflictedRef.current = true;
    setStatus("rejected");
    setError(result.message || t("errors.requestFailed"));
    return result;
  }

  function commitValue(raw: unknown): Promise<boolean> {
    if (inFlight.current) {
      if (inFlightValueRef.current.has && Object.is(inFlightValueRef.current.raw, raw)) {
        // Clear any superseded queued value when returning to the active write value.
        queuedRef.current = { has: false, raw: undefined };
        return inFlight.current;
      }
      queuedRef.current = { has: true, raw };
      setDirty(true);
      return inFlight.current;
    }
    onQueueDelta?.(row.id, 1);
    const pending = (async (): Promise<boolean> => {
      let nextRaw = raw;
      let nextPre: RowPreconditions | undefined = draftOriginRef.current ?? undefined;
      while (true) {
        const result = await commitRaw(nextRaw, nextPre);
        if (!result.ok) return false;
        if (!queuedRef.current.has) return true;
        nextRaw = queuedRef.current.raw;
        queuedRef.current = { has: false, raw: undefined };
        if (typeof result.rowRev === "number") {
          nextPre = {
            expectedRev: result.rowRev,
            expectedDbRev: result.dbRev ?? nextPre?.expectedDbRev ?? row.rev,
            expectedNoteRev: result.noteRev ?? nextPre?.expectedNoteRev,
            expectedPropertiesRev: result.propertiesRev ?? nextPre?.expectedPropertiesRev,
            expectedContentRev: result.contentRev ?? nextPre?.expectedContentRev,
          };
          draftOriginRef.current = nextPre;
        }
      }
    })().finally(() => {
      inFlight.current = null;
      inFlightValueRef.current = { has: false, raw: undefined };
      onQueueDelta?.(row.id, -1);
    });
    inFlight.current = pending;
    return pending;
  }

  async function commitDraft(): Promise<boolean> {
    if (hasConflict || conflictedRef.current) return false;
    if (!dirty) return true;
    return commitValue(
      prop.type === "checkbox"
        ? checked
        : prop.type === "multi_select"
          ? multiToggle
            ? selected
            : draft
          : draft,
    );
  }

  useCommitRegistration(registry, commitKey ?? "", commitDraft);

  function clearToServer() {
    draftOriginRef.current = null;
    conflictedRef.current = false;
    setDraft(serverText);
    setChecked(serverChecked);
    setUnset(serverUnset);
    setSelected(serverMulti);
    setDirty(false);
    setStatus("idle");
    setError(null);
  }

  // The active editor can coalesce its own drafts. Other editors must wait
  // for that field to settle before deriving another value from it.
  const disabled = !canEdit || (pending && !inFlight.current);
  let control: React.ReactNode;
  if (prop.type === "checkbox") {
    control = (
      <input
        type="checkbox"
        aria-label={prop.name}
        aria-checked={unset ? "mixed" : checked}
        data-unset={unset ? "true" : "false"}
        ref={(el) => {
          if (el) el.indeterminate = unset;
        }}
        checked={checked}
        disabled={disabled}
        onChange={(e) => {
          captureOrigin();
          const next = e.target.checked;
          latestDraftRef.current = next;
          setChecked(next);
          setUnset(false);
          setDirty(true);
          setStatus("idle");
          void commitValue(next);
        }}
      />
    );
  } else if (prop.type === "select" && (prop.options || []).length > 0) {
    const options = prop.options || [];
    const known = options.some((o) => o.value === draft);
    control = (
      <select
        className={`db-pill-select color-${colorForOption(prop, draft)}`}
        aria-label={prop.name}
        value={draft}
        disabled={disabled}
        onChange={(e) => {
          captureOrigin();
          const next = e.target.value;
          latestDraftRef.current = next;
          setDraft(next);
          setDirty(true);
          setStatus("idle");
          void commitValue(next);
        }}
      >
        <option value="">—</option>
        {options.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.value}
          </option>
        ))}
        {draft && !known && <option value={draft}>{draft}</option>}
      </select>
    );
  } else if (multiToggle) {
    const legacySelected = selected.filter(
      (value) => !multiOptions.some((opt) => opt.value === value),
    );
    control = (
      <>
        <span className="db-pill-row db-multi-options" role="group" aria-label={prop.name}>
          {legacySelected.map((val) => (
            <label
              key={`legacy:${val}`}
              className="db-check-inline db-check-legacy"
              data-legacy="true"
            >
              <input
                type="checkbox"
                checked
                disabled={disabled}
                onChange={() => {
                  const next = selected.filter((v) => v !== val);
                  captureOrigin();
                  latestDraftRef.current = next;
                  setSelected(next);
                  setDirty(true);
                  setStatus("idle");
                  void commitValue(next);
                }}
              />
              <span>{val}</span>
            </label>
          ))}
          {multiOptions.map((opt) => {
            const isSelected = selected.includes(opt.value);
            const atCap = !isSelected && selected.length >= MAX_MULTI_SELECT;
            return (
              <label key={opt.value} className="db-check-inline">
                <input
                  type="checkbox"
                  checked={isSelected}
                  disabled={disabled || atCap}
                  onChange={(e) => {
                    const next = e.target.checked
                      ? [...selected, opt.value]
                      : selected.filter((v) => v !== opt.value);
                    if (next.length < MAX_MULTI_SELECT) setCapNoticeDismissed(false);
                    captureOrigin();
                    latestDraftRef.current = next;
                    setSelected(next);
                    setDirty(true);
                    setStatus("idle");
                    void commitValue(next);
                  }}
                />
                <span>{opt.value}</span>
              </label>
            );
          })}
        </span>
        {selected.length >= MAX_MULTI_SELECT && !capNoticeDismissed && (
          <span className="db-multi-cap" role="status" aria-live="polite">
            <span>{t("database.multiSelectCap", { max: MAX_MULTI_SELECT })}</span>
            <button
              type="button"
              className="db-multi-cap-dismiss"
              aria-label={t("common.close")}
              onClick={() => setCapNoticeDismissed(true)}
            >
              <Icon name="x" />
            </button>
          </span>
        )}
      </>
    );
  } else {
    control = (
      <input
        className={"db-cell-input" + (prop.type === "date" ? " db-cell-date" : "")}
        aria-label={prop.name}
        type={prop.type === "date" ? "date" : prop.type === "url" ? "url" : "text"}
        inputMode={prop.type === "number" ? "decimal" : undefined}
        value={draft}
        disabled={disabled}
        placeholder={
          prop.type === "url" ? "https://…" : prop.type === "multi_select" ? "a, b" : "—"
        }
        onChange={(e) => {
          captureOrigin();
          latestDraftRef.current = e.target.value;
          setDraft(e.target.value);
          setDirty(true);
          setStatus("idle");
        }}
        onCompositionStart={ime.onCompositionStart}
        onCompositionEnd={ime.onCompositionEnd}
        onBlur={() =>
          ime.blur(() => {
            if (!hasConflict && !conflictedRef.current) void commitDraft();
          })
        }
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            if (ime.enterBlocked(e)) {
              e.preventDefault();
              return;
            }
            e.preventDefault();
            if (!hasConflict && !conflictedRef.current) void commitDraft();
          } else if (e.key === "Escape") {
            clearToServer();
          }
        }}
      />
    );
  }
  return (
    <div className="db-cell-editor" data-save-state={status} data-prop={prop.id}>
      {control}
      {status !== "idle" && (
        <span className={`db-cell-state ${status}`} aria-live="polite">
          {status === "saving"
            ? t("common.saving")
            : status === "saved"
              ? t("common.saved")
              : t("database.rejected")}
        </span>
      )}
      {status === "rejected" && (
        <span className="db-cell-error" role="alert">
          {error}{" "}
          <button
            type="button"
            className="db-cell-retry"
            disabled={disabled || hasConflict || conflictedRef.current}
            onClick={() => void commitDraft()}
          >
            {t("database.retry")}
          </button>
        </span>
      )}
    </div>
  );
}

function TitleEditor({
  row,
  canEdit,
  hasConflict = false,
  resetToken,
  getOriginRev,
  getOriginDbRev,
  getOriginPreconditions,
  onCommit,
  onQueueDelta,
  onRowAckSubscribe,
  registry,
  commitKey,
  onDraftChange,
  className = "db-cell-input title",
}: {
  row: DatabaseRow;
  canEdit: boolean;
  hasConflict?: boolean;
  resetToken: number;
  getOriginRev?: (rowId: string, displayedRev: number) => number;
  getOriginDbRev?: () => number;
  getOriginPreconditions?: (
    rowId: string,
    displayedRev: number,
    fallbackRow?: DatabaseRow,
  ) => RowPreconditions;
  onCommit: (
    row: DatabaseRow,
    title: string,
    preconditions?: RowPreconditions,
  ) => Promise<MutationResult>;
  onQueueDelta?: (rowId: string, delta: 1 | -1) => void;
  onRowAckSubscribe?: (rowId: string, listener: (ack: RowAckNotification) => void) => () => void;
  registry?: CommitRegistry;
  commitKey?: string;
  onDraftChange?: (value: string) => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(row.title);
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "rejected">("idle");
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef<Promise<boolean> | null>(null);
  const inFlightTitleRef = useRef<string | null>(null);
  const queuedDraftRef = useRef<string | null>(null);
  const latestDraftRef = useRef<string>(row.title);
  const draftOriginRef = useRef<RowPreconditions | null>(null);
  const conflictedRef = useRef(false);
  const ime = useIme();

  function captureOrigin() {
    if (draftOriginRef.current === null) {
      draftOriginRef.current = getOriginPreconditions?.(row.id, row.rev, row) ?? {
        expectedRev: getOriginRev?.(row.id, row.rev) ?? row.rev,
        expectedDbRev: getOriginDbRev?.() ?? 1,
        expectedNoteRev: row.note_rev,
        expectedPropertiesRev: row.properties_rev,
      };
    }
  }

  useEffect(() => {
    if (!onRowAckSubscribe) return;
    return onRowAckSubscribe(row.id, (ack) => {
      if (conflictedRef.current) return;
      const cur = draftOriginRef.current;
      if (!cur || cur.expectedRev !== ack.from.rev) return;
      // Only advance the draft when the acknowledged write started from this
      // draft's exact linked snapshot; otherwise retry must reconcile via 409.
      if (
        !sameLinkedSnapshot(
          { noteRev: cur.expectedNoteRev, propertiesRev: cur.expectedPropertiesRev },
          ack.from,
        )
      ) {
        return;
      }
      draftOriginRef.current = {
        ...cur,
        expectedRev: ack.to.rev,
        expectedNoteRev: ack.to.noteRev ?? cur.expectedNoteRev,
        expectedPropertiesRev: ack.to.propertiesRev ?? cur.expectedPropertiesRev,
        expectedContentRev: ack.to.contentRev ?? cur.expectedContentRev,
      };
    });
  }, [onRowAckSubscribe, row.id]);

  useEffect(() => {
    queuedDraftRef.current = null;
    draftOriginRef.current = null;
    conflictedRef.current = false;
    latestDraftRef.current = row.title;
    setDraft(row.title);
    setDirty(false);
    setStatus("idle");
    setError(null);
    onDraftChange?.(row.title);
  }, [resetToken]);
  useEffect(() => {
    if (dirty) return;
    latestDraftRef.current = row.title;
    setDraft(row.title);
    onDraftChange?.(row.title);
  }, [row.title, dirty]);

  async function performCommit(
    rawTitle = draft,
    force = false,
    preconditions?: RowPreconditions,
  ): Promise<MutationResult> {
    if (!canEdit) return { ok: true };
    if (!force && !dirty && queuedDraftRef.current === null && inFlightTitleRef.current === null) {
      return { ok: true };
    }
    const title = rawTitle.trim();
    if (!title) {
      setStatus("rejected");
      setError(t("database.titleRequired"));
      return { ok: false };
    }
    if (
      !force &&
      title === row.title &&
      queuedDraftRef.current === null &&
      inFlightTitleRef.current === null
    ) {
      draftOriginRef.current = null;
      setDirty(false);
      return { ok: true };
    }
    setStatus("saving");
    setError(null);
    inFlightTitleRef.current = title;
    const result = await onCommit(row, title, preconditions);
    if (result.ok) {
      if (queuedDraftRef.current === null && latestDraftRef.current.trim() === title) {
        draftOriginRef.current = null;
        setDirty(false);
        setStatus("saved");
      } else if (typeof result.rowRev === "number") {
        // Advance a still-dirty draft strictly through its own acknowledged write.
        draftOriginRef.current = {
          expectedRev: result.rowRev,
          expectedDbRev: result.dbRev ?? draftOriginRef.current?.expectedDbRev ?? row.rev,
          expectedNoteRev: result.noteRev ?? draftOriginRef.current?.expectedNoteRev,
          expectedPropertiesRev:
            result.propertiesRev ?? draftOriginRef.current?.expectedPropertiesRev,
          expectedContentRev: result.contentRev ?? draftOriginRef.current?.expectedContentRev,
        };
      }
      return result;
    }
    queuedDraftRef.current = null;
    if (result.status === 409) conflictedRef.current = true;
    setStatus("rejected");
    setError(result.message || t("errors.requestFailed"));
    return result;
  }
  function commit(): Promise<boolean> {
    if (hasConflict || conflictedRef.current) return Promise.resolve(false);
    if (inFlight.current) {
      const trimmed = latestDraftRef.current.trim();
      if (inFlightTitleRef.current !== null && trimmed === inFlightTitleRef.current) {
        // Clear any superseded queued value when returning to the active write title.
        queuedDraftRef.current = null;
        return inFlight.current;
      }
      queuedDraftRef.current = latestDraftRef.current;
      setDirty(true);
      return inFlight.current;
    }
    onQueueDelta?.(row.id, 1);
    const pending = (async (): Promise<boolean> => {
      let nextTitle = latestDraftRef.current;
      let force = false;
      let nextPre: RowPreconditions | undefined = draftOriginRef.current ?? undefined;
      while (true) {
        const result = await performCommit(nextTitle, force, nextPre);
        if (!result.ok) return false;
        const queued = queuedDraftRef.current;
        if (queued === null) return true;
        queuedDraftRef.current = null;
        nextTitle = queued;
        force = true;
        if (typeof result.rowRev === "number") {
          nextPre = {
            expectedRev: result.rowRev,
            expectedDbRev: result.dbRev ?? nextPre?.expectedDbRev ?? row.rev,
            expectedNoteRev: result.noteRev ?? nextPre?.expectedNoteRev,
            expectedPropertiesRev: result.propertiesRev ?? nextPre?.expectedPropertiesRev,
            expectedContentRev: result.contentRev ?? nextPre?.expectedContentRev,
          };
          draftOriginRef.current = nextPre;
        }
      }
    })().finally(() => {
      inFlight.current = null;
      inFlightTitleRef.current = null;
      onQueueDelta?.(row.id, -1);
    });
    inFlight.current = pending;
    return pending;
  }
  useCommitRegistration(registry, commitKey ?? "", () => commit());

  return (
    <div className="db-title-editor" data-save-state={status}>
      <input
        className={className}
        aria-label={t("database.colTitle")}
        value={draft}
        disabled={!canEdit}
        onChange={(e) => {
          captureOrigin();
          latestDraftRef.current = e.target.value;
          setDraft(e.target.value);
          onDraftChange?.(e.target.value);
          setDirty(true);
          setStatus("idle");
          setError(null);
        }}
        onCompositionStart={ime.onCompositionStart}
        onCompositionEnd={ime.onCompositionEnd}
        onBlur={() =>
          ime.blur(() => {
            if (!hasConflict && !conflictedRef.current) void commit();
          })
        }
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            if (ime.enterBlocked(e)) {
              e.preventDefault();
              return;
            }
            e.preventDefault();
            if (!hasConflict && !conflictedRef.current) void commit();
          } else if (e.key === "Escape") {
            draftOriginRef.current = null;
            conflictedRef.current = false;
            setDraft(row.title);
            onDraftChange?.(row.title);
            setDirty(false);
            setStatus("idle");
            setError(null);
          }
        }}
      />
      {status === "saving" && (
        <span className="db-cell-state saving" aria-live="polite">
          {t("common.saving")}
        </span>
      )}
      {status === "saved" && (
        <span className="db-cell-state saved" aria-live="polite">
          {t("common.saved")}
        </span>
      )}
      {status === "rejected" && (
        <span className="db-cell-error" role="alert">
          {error}{" "}
          <button
            type="button"
            className="db-cell-retry"
            disabled={hasConflict || conflictedRef.current}
            onClick={() => void commit()}
          >
            {t("database.retry")}
          </button>
        </span>
      )}
    </div>
  );
}

function BoardQuickAdd({
  label,
  disabled = false,
  onAdd,
}: {
  label: string;
  disabled?: boolean;
  onAdd: (title: string) => Promise<MutationResult>;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const ime = useIme();

  async function submit() {
    if (disabled || busyRef.current || ime.composing.current) return;
    const title = draft.trim();
    if (!title) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await onAdd(title);
      if (result.ok) {
        setDraft("");
      } else {
        setError(result.message || t("errors.requestFailed"));
      }
    } catch (err) {
      setError(errorMessage(err, (k) => t(k)));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <form
      className="db-board-add-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <input
        type="text"
        className="field db-board-add-input"
        aria-label={`${t("database.newTask")} ${label}`}
        placeholder={`+ ${t("database.newTask")}`}
        value={draft}
        disabled={disabled || busy}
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
      <button
        type="submit"
        className="btn line db-board-add"
        aria-label={`${t("database.newTask")} ${label}`}
        disabled={disabled || busy || !draft.trim()}
      >
        + {t("database.newTask")}
      </button>
      {error && (
        <span className="db-inline-error" role="alert">
          {error}
        </span>
      )}
    </form>
  );
}

/* ------------------------------- Confirm dialog ----------------------------- */

function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel,
  error,
  busy,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  body: string;
  confirmLabel: string;
  error?: string | null;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onCancel();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content className="radix-content dlg db-confirm-dlg">
          <Dialog.Title className="db-confirm-title">{title}</Dialog.Title>
          <Dialog.Description className="db-confirm-body">{body}</Dialog.Description>
          {error && (
            <div className="db-inline-error" role="alert">
              {error}
            </div>
          )}
          <div className="db-confirm-actions">
            <button type="button" className="btn line" onClick={onCancel} disabled={busy}>
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="btn danger"
              onClick={onConfirm}
              disabled={busy}
              data-confirm-action="true"
            >
              {confirmLabel}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/* --------------------------------- Row menu --------------------------------- */

function RowMenu({
  row,
  canEdit,
  canMoveUp,
  canMoveDown,
  onOpen,
  onDuplicate,
  onMove,
  onDelete,
}: {
  row: DatabaseRow;
  canEdit: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onOpen: () => void;
  onDuplicate: () => void;
  onMove: (direction: "up" | "down") => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Menu.Root>
      <Menu.Trigger
        className="db-row-menu-btn"
        aria-label={t("database.rowActions")}
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <Icon name="more" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          className="pop db-row-menu"
          align="end"
          sideOffset={4}
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <Menu.Item className="it" onSelect={onOpen}>
            {t("database.openInspector")}
          </Menu.Item>
          {canEdit && (
            <>
              <Menu.Item className="it" onSelect={onDuplicate}>
                {t("database.duplicateRow")}
              </Menu.Item>
              <Menu.Item className="it" disabled={!canMoveUp} onSelect={() => onMove("up")}>
                {t("database.moveRowUp")}
              </Menu.Item>
              <Menu.Item className="it" disabled={!canMoveDown} onSelect={() => onMove("down")}>
                {t("database.moveRowDown")}
              </Menu.Item>
              <Menu.Separator className="sep" />
              <Menu.Item className="it del" onSelect={onDelete}>
                {row.note_id ? t("database.detachRow") : t("database.deleteRow")}
              </Menu.Item>
            </>
          )}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

/* ------------------------------ Value display ------------------------------- */

function PropValueDisplay({ prop, value }: { prop: DatabaseProperty; value: unknown }) {
  if (prop.type === "select") {
    if (typeof value !== "string" || !value) return <span className="db-muted">—</span>;
    return <span className={`db-pill color-${colorForOption(prop, value)}`}>{value}</span>;
  }
  if (prop.type === "multi_select") {
    const items = Array.isArray(value) ? value.map(String) : [];
    if (!items.length) return <span className="db-muted">—</span>;
    return (
      <span className="db-pill-row">
        {items.map((tag) => (
          <span key={tag} className={`db-pill color-${colorForOption(prop, tag)}`}>
            {tag}
          </span>
        ))}
      </span>
    );
  }
  if (prop.type === "checkbox") {
    return <span className={value ? "db-check-on" : "db-muted"}>{value ? "✓" : "—"}</span>;
  }
  if (value === undefined || value === null || value === "") {
    return <span className="db-muted">—</span>;
  }
  if (prop.type === "url" && typeof value === "string") {
    return (
      <a
        className="db-url"
        href={value}
        target="_blank"
        rel="noreferrer"
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onDragStart={(e) => e.stopPropagation()}
      >
        {value}
      </a>
    );
  }
  if (Array.isArray(value)) return <span>{value.join(", ")}</span>;
  return <span>{String(value)}</span>;
}

/* --------------------------- Property/option manager ------------------------ */

function PropertyManagerDialog({
  open,
  onOpenChange,
  properties,
  schemaRev,
  schemaContentRev,
  api,
  onSave,
  onCatalogChanged,
  onReloadSnapshot,
  onNotify,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  properties: DatabaseProperty[];
  schemaRev: number;
  schemaContentRev: number;
  api: WikiClient;
  onSave: (
    nextProps: DatabaseProperty[],
    optionRemaps: Record<string, Record<string, string | null>> | undefined,
    base: PropertySchemaSnapshot,
  ) => Promise<PropertySaveResult>;
  onCatalogChanged?: () => Promise<PropertySchemaSnapshot | null> | PropertySchemaSnapshot | null;
  onReloadSnapshot?: () => Promise<PropertySchemaSnapshot | null>;
  onNotify: (message: string) => void;
}) {
  const { t } = useTranslation();
  const [draftProps, setDraftProps] = useState<DatabaseProperty[]>(() =>
    clonePropertyList(properties),
  );
  const draftPropsRef = useRef<DatabaseProperty[]>(draftProps);
  const [propNames, setPropNames] = useState<Map<string, string>>(() => new Map());
  const [optionEdits, setOptionEdits] = useState<Map<string, string>>(() => new Map());
  const [optionColors, setOptionColors] = useState<Map<string, DatabaseOptionColor>>(
    () => new Map(),
  );
  const [optionNewValue, setOptionNewValue] = useState<Map<string, string>>(() => new Map());
  const [optionNewColor, setOptionNewColor] = useState<Map<string, DatabaseOptionColor>>(
    () => new Map(),
  );
  const [removeTarget, setRemoveTarget] = useState<Map<string, string>>(() => new Map());
  const [removingOption, setRemovingOption] = useState<{ propId: string; value: string } | null>(
    null,
  );
  const [deletingPropId, setDeletingPropId] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [newType, setNewType] = useState<DatabasePropertyType>("text");
  const [newOptions, setNewOptions] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [schemaBlocked, setSchemaBlocked] = useState(false);
  const [catalogConflict, setCatalogConflict] = useState<{ propId: string; name: string } | null>(
    null,
  );
  const [schemaBase, setSchemaBase] = useState<PropertySchemaSnapshot | null>(null);
  const schemaBaseRef = useRef<PropertySchemaSnapshot | null>(null);
  const catalogBaseRef = useRef<Map<string, PropertyCatalogSnapshot>>(new Map());
  const initialCatalogRef = useRef<Promise<void>>(Promise.resolve());
  const liveSchemaRef = useRef<PropertySchemaSnapshot>({
    properties,
    rev: schemaRev,
    content_rev: schemaContentRev,
  });
  liveSchemaRef.current = { properties, rev: schemaRev, content_rev: schemaContentRev };
  const [globalDefs, setGlobalDefs] = useState<WorkspacePropertyDefinition[]>([]);
  const globalDefsRef = useRef<WorkspacePropertyDefinition[]>([]);
  const nameIme = useIme();
  const optionIme = useIme();

  function updateDraftProps(next: DatabaseProperty[]) {
    draftPropsRef.current = next;
    setDraftProps(next);
  }
  function pinSchema(next: PropertySchemaSnapshot) {
    const cloned = cloneSchemaSnapshot(next);
    schemaBaseRef.current = cloned;
    setSchemaBase(cloned);
  }
  function pinCatalogFromProps(
    props: DatabaseProperty[],
    defs: WorkspacePropertyDefinition[],
  ): void {
    const next = new Map<string, PropertyCatalogSnapshot>();
    for (const prop of props) {
      if (prop.type !== "select" && prop.type !== "multi_select") continue;
      const def = defs.find((item) => item.id === prop.id);
      next.set(prop.id, {
        rev: typeof def?.rev === "number" ? def.rev : 0,
        options: clonePropertyList([prop])[0].options ?? [],
      });
    }
    catalogBaseRef.current = next;
  }

  async function fetchGlobals(): Promise<WorkspacePropertyDefinition[]> {
    try {
      const fresh = await api<WorkspacePropertyDefinition[]>("/properties");
      if (Array.isArray(fresh)) {
        globalDefsRef.current = fresh;
        setGlobalDefs(fresh);
        return fresh;
      }
    } catch {}
    return globalDefsRef.current;
  }

  async function refetchGlobals(): Promise<WorkspacePropertyDefinition[]> {
    return fetchGlobals();
  }

  useEffect(() => {
    if (!open) return;
    const cloned = clonePropertyList(properties);
    const base: PropertySchemaSnapshot = {
      properties: clonePropertyList(properties),
      rev: schemaRev,
      content_rev: schemaContentRev,
    };
    updateDraftProps(cloned);
    pinSchema(base);
    setPropNames(new Map(cloned.map((p) => [p.id, p.name])));
    setOptionEdits(new Map());
    setOptionColors(new Map());
    setOptionNewValue(new Map());
    setOptionNewColor(new Map());
    setRemoveTarget(new Map());
    setError(null);
    setNotice(null);
    setSchemaBlocked(false);
    setCatalogConflict(null);
    setDeletingPropId(null);
    setRemovingOption(null);
    setNewName("");
    setNewOptions("");
    initialCatalogRef.current = fetchGlobals().then((defs) => {
      pinCatalogFromProps(draftPropsRef.current, defs);
    });
    // Pin schema, revisions and catalog definitions on open only; background
    // refreshes must not silently replace the editable base.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, api]);

  const schemaDiverged =
    open && schemaBase !== null && schemaSnapshotsDiffer(liveSchemaRef.current, schemaBase);
  const schemaConflictVisible = schemaDiverged || schemaBlocked;
  const conflictVisible = schemaConflictVisible || catalogConflict !== null;
  const conflictMessage = schemaConflictVisible
    ? t("database.propertyConflictNotice")
    : t("database.optionCatalogConflictNotice");

  async function reloadManagerSnapshot(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const fresh = onReloadSnapshot ? await onReloadSnapshot() : null;
      const defs = await fetchGlobals();
      const target = fresh ? cloneSchemaSnapshot(fresh) : schemaBaseRef.current;
      if (target) {
        pinSchema(target);
        updateDraftProps(clonePropertyList(target.properties));
        setPropNames(new Map(target.properties.map((p) => [p.id, p.name])));
      }
      pinCatalogFromProps(draftPropsRef.current, defs);
      setOptionEdits(new Map());
      setOptionColors(new Map());
      setOptionNewValue(new Map());
      setOptionNewColor(new Map());
      setRemoveTarget(new Map());
      setRemovingOption(null);
      setDeletingPropId(null);
      setNotice(null);
      setSchemaBlocked(false);
      setCatalogConflict(null);
    } finally {
      setBusy(false);
    }
  }

  async function saveCatalogOptions(
    prop: DatabaseProperty,
    options: DatabaseSelectOption[],
  ): Promise<WorkspacePropertyDefinition | null> {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await initialCatalogRef.current;
      // Compare the pinned displayed option definition against the fresh catalog
      // snapshot so stale full-list writes cannot overwrite peer color/order edits.
      const defs = await fetchGlobals();
      const freshDef = defs.find((d) => d.id === prop.id);
      const pinned = catalogBaseRef.current.get(prop.id);
      const freshOptions = freshDef?.options ?? [];
      if (
        !freshDef ||
        typeof freshDef.rev !== "number" ||
        !pinned ||
        freshDef.rev !== pinned.rev ||
        !optionsAreEqual(freshOptions, pinned.options)
      ) {
        setCatalogConflict({ propId: prop.id, name: prop.name });
        return null;
      }
      const updated = await api<WorkspacePropertyDefinition>(
        `/properties/${encodeURIComponent(prop.id)}`,
        {
          method: "PUT",
          body: { options, expected_rev: pinned.rev },
        },
      );
      if (updated && typeof updated.id === "string") {
        const nextDefs = globalDefsRef.current.some((d) => d.id === updated.id)
          ? globalDefsRef.current.map((d) => (d.id === updated.id ? updated : d))
          : [...globalDefsRef.current, updated];
        globalDefsRef.current = nextDefs;
        setGlobalDefs(nextDefs);
        const canonicalOptions = Array.isArray(updated.options) ? updated.options : options;
        catalogBaseRef.current.set(prop.id, {
          rev: typeof updated.rev === "number" ? updated.rev : pinned.rev + 1,
          options: canonicalOptions.map((option) => ({ ...option })),
        });
        updateDraftProps(
          draftPropsRef.current.map((p) =>
            p.id === prop.id
              ? {
                  ...p,
                  options: canonicalOptions.map((option) => ({ ...option })),
                }
              : p,
          ),
        );
      }
      if (onCatalogChanged) {
        try {
          const freshBase = await onCatalogChanged();
          if (freshBase) {
            pinSchema(freshBase);
            updateDraftProps(clonePropertyList(freshBase.properties));
            setPropNames(new Map(freshBase.properties.map((p) => [p.id, p.name])));
          }
        } catch {}
      }
      if (updated && Array.isArray(updated.options)) return updated;
      return null;
    } catch (err) {
      if (errorStatus(err) === 409) {
        setCatalogConflict({ propId: prop.id, name: prop.name });
        await refetchGlobals();
      }
      setError(
        translateDbError(
          err,
          (k) => t(k as never),
          (e) => errorMessage(e, (k) => t(k)),
        ),
      );
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function save(
    nextProps: DatabaseProperty[],
    optionRemaps?: Record<string, Record<string, string | null>>,
  ): Promise<boolean> {
    const base = schemaBaseRef.current;
    if (!base || schemaSnapshotsDiffer(liveSchemaRef.current, base)) {
      setSchemaBlocked(true);
      return false;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    setSchemaBlocked(false);
    try {
      const result = await onSave(nextProps, optionRemaps, base);
      if (!result.ok) {
        if (result.code === "property_id_in_use") await refetchGlobals();
        setError(result.message || t("errors.requestFailed"));
        return false;
      }
      let nextBase: PropertySchemaSnapshot | null = null;
      if (result.database) {
        nextBase = {
          properties: result.database.properties ?? nextProps,
          rev: result.database.rev,
          content_rev: result.database.content_rev,
        };
      } else if (onReloadSnapshot) {
        try {
          nextBase = await onReloadSnapshot();
        } catch {}
      }
      const canonicalProps = nextBase?.properties ?? nextProps;
      if (nextBase) pinSchema(nextBase);
      updateDraftProps(clonePropertyList(canonicalProps));
      setPropNames(new Map(canonicalProps.map((p) => [p.id, p.name])));
      const defs = await fetchGlobals();
      // Re-pin only catalog definitions that match the canonical server schema.
      const nextCatalog = new Map(catalogBaseRef.current);
      for (const prop of canonicalProps) {
        if (prop.type !== "select" && prop.type !== "multi_select") continue;
        const def = defs.find((item) => item.id === prop.id);
        if (
          def &&
          typeof def.rev === "number" &&
          optionsAreEqual(def.options ?? [], prop.options ?? [])
        ) {
          nextCatalog.set(prop.id, {
            rev: def.rev,
            options: (prop.options ?? []).map((option) => ({ ...option })),
          });
        }
      }
      catalogBaseRef.current = nextCatalog;
      setCatalogConflict(null);
      const remapTargets = optionRemaps
        ? Object.values(optionRemaps).flatMap((mapping) => Object.values(mapping))
        : [];
      const hasRemap = remapTargets.length > 0;
      if (hasRemap) {
        const noticeKey = remapTargets.some((target) => target === null)
          ? "database.localOptionClearedNotice"
          : "database.localOptionRemapNotice";
        const noticeText = t(noticeKey);
        setNotice(noticeText);
        onNotify(noticeText);
      } else {
        onNotify(t("database.propertySavedToast"));
      }
      return true;
    } finally {
      setBusy(false);
    }
  }

  function parseOptionList(
    raw: string,
  ): { ok: true; options: DatabaseSelectOption[] } | { ok: false; error: string } {
    const seen = new Set<string>();
    const out: DatabaseSelectOption[] = [];
    for (const part of raw.split(",")) {
      const value = part.trim();
      if (!value) continue;
      if (!validatePropertyOptionValue(value)) {
        return { ok: false, error: t("database.optionValueInvalid", { max: MAX_OPTION_VALUE }) };
      }
      if (seen.has(value)) {
        return { ok: false, error: t("database.optionDuplicate") };
      }
      if (out.length >= MAX_SELECT_OPTIONS) {
        return { ok: false, error: t("database.errors.optionLimitExceeded") };
      }
      seen.add(value);
      out.push({ value, color: OPTION_COLORS[out.length % OPTION_COLORS.length] });
    }
    return { ok: true, options: out };
  }

  async function addGlobalDefinition(def: WorkspacePropertyDefinition) {
    if (busy || draftProps.some((p) => p.id === def.id)) return;
    const local: DatabaseProperty = { id: def.id, name: def.name, type: def.type };
    if (def.options) local.options = def.options.map((option) => ({ ...option }));
    await save([...draftProps, local]);
  }

  async function addProperty(e: React.FormEvent) {
    e.preventDefault();
    if (nameIme.composing.current || busy) return;
    const name = newName.trim();
    if (!name) {
      setError(t("database.propertyNameRequired"));
      return;
    }
    if (!validatePropertyName(name)) {
      setError(t("database.propertyNameInvalid", { max: MAX_PROPERTY_NAME }));
      return;
    }
    const existingIds = new Set<string>([
      ...draftProps.map((p) => p.id),
      ...globalDefsRef.current.map((d) => d.id),
    ]);
    const id = collisionFreePropertyId(name, existingIds).id;
    const prop: DatabaseProperty = { id, name, type: newType };
    if (newType === "select" || newType === "multi_select") {
      const parsed = parseOptionList(newOptions);
      if (!parsed.ok) {
        setError(parsed.error);
        return;
      }
      prop.options = parsed.options;
    }
    if (await save([...draftProps, prop])) {
      setNewName("");
      setNewOptions("");
    }
  }

  async function renameProperty(prop: DatabaseProperty) {
    const raw = (propNames.get(prop.id) ?? prop.name).trim();
    if (!raw || raw === prop.name) return;
    if (!validatePropertyName(raw)) {
      setError(t("database.propertyNameInvalid", { max: MAX_PROPERTY_NAME }));
      return;
    }
    const next = draftProps.map((p) => (p.id === prop.id ? { ...p, name: raw } : p));
    if (await save(next)) setPropNames((prev) => mapWith(prev, prop.id, raw));
  }

  async function moveProperty(index: number, delta: number) {
    const target = index + delta;
    if (target < 0 || target >= draftProps.length) return;
    const next = [...draftProps];
    const [item] = next.splice(index, 1);
    next.splice(target, 0, item);
    await save(next);
  }

  async function deleteProperty(propId: string) {
    const next = draftProps.filter((p) => p.id !== propId);
    if (await save(next)) setDeletingPropId(null);
  }

  async function moveOption(prop: DatabaseProperty, index: number, delta: number) {
    const target = index + delta;
    const options = [...(prop.options || [])];
    if (target < 0 || target >= options.length) return;
    const [item] = options.splice(index, 1);
    options.splice(target, 0, item);
    if (busy) return;
    const updated = await saveCatalogOptions(prop, options);
    if (!updated) return;
    onNotify(t("database.propertySavedToast"));
  }

  async function applyOption(prop: DatabaseProperty, index: number) {
    const options = [...(prop.options || [])];
    const current = options[index];
    const editKey = `${prop.id}:${current.value}`;
    const nextValue = (optionEdits.get(editKey) ?? current.value).trim();
    const nextColor = optionColors.get(editKey) ?? current.color;
    if (!nextValue) {
      setError(t("database.optionValueRequired"));
      return;
    }
    if (!validatePropertyOptionValue(nextValue)) {
      setError(t("database.optionValueInvalid", { max: MAX_OPTION_VALUE }));
      return;
    }
    if (nextValue !== current.value && options.some((o) => o.value === nextValue)) {
      setError(t("database.optionDuplicate"));
      return;
    }
    if (nextValue === current.value && nextColor === current.color) {
      setOptionColors((prev) => mapWithout(prev, editKey));
      return;
    }
    if (busy) return;
    setNotice(null);
    if (nextValue === current.value) {
      // Recolor existing catalog options through the versioned catalog endpoint.
      const recolor = options.map((o, i) =>
        i === index ? { value: o.value, color: nextColor } : o,
      );
      const updated = await saveCatalogOptions(prop, recolor);
      if (!updated) return;
      setOptionColors((prev) => mapWithout(prev, editKey));
      onNotify(t("database.propertySavedToast"));
      return;
    }
    // Renaming an option remaps stored values through the database schema update.
    if (nextColor !== current.color) {
      const recolor = options.map((o, i) =>
        i === index ? { value: o.value, color: nextColor } : o,
      );
      const updated = await saveCatalogOptions(prop, recolor);
      if (!updated) return;
    }
    const latestOptions = draftPropsRef.current.find((p) => p.id === prop.id)?.options ?? options;
    const nextOptions = latestOptions.map((o, i) =>
      i === index ? { value: nextValue, color: nextColor } : o,
    );
    const next = draftPropsRef.current.map((p) =>
      p.id === prop.id ? { ...p, options: nextOptions } : p,
    );
    const remaps = { [prop.id]: { [current.value]: nextValue } };
    if (await save(next, remaps)) {
      setOptionEdits((prev) => mapWithout(mapWithout(prev, editKey), `${prop.id}:${nextValue}`));
      setOptionColors((prev) => mapWithout(prev, editKey));
    }
  }

  async function addOption(prop: DatabaseProperty) {
    if (optionIme.composing.current || busy) return;
    const value = (optionNewValue.get(prop.id) ?? "").trim();
    if (!value) {
      setError(t("database.optionValueRequired"));
      return;
    }
    if (!validatePropertyOptionValue(value)) {
      setError(t("database.optionValueInvalid", { max: MAX_OPTION_VALUE }));
      return;
    }
    const options = [...(prop.options || [])];
    if (options.some((o) => o.value === value)) {
      setError(t("database.optionDuplicate"));
      return;
    }
    if (options.length >= MAX_SELECT_OPTIONS) {
      setError(t("database.errors.optionLimitExceeded"));
      return;
    }
    options.push({ value, color: optionNewColor.get(prop.id) ?? "gray" });
    const next = draftPropsRef.current.map((p) => (p.id === prop.id ? { ...p, options } : p));
    if (await save(next)) {
      setOptionNewValue((prev) => mapWith(prev, prop.id, ""));
    }
  }

  async function confirmRemoveOption(prop: DatabaseProperty, value: string) {
    const options = [...(prop.options || [])].filter((o) => o.value !== value);
    const target = removeTarget.get(`${prop.id}:${value}`) ?? "__clear__";
    const remapTarget = target === "__clear__" ? null : target;
    const next = draftPropsRef.current.map((p) => (p.id === prop.id ? { ...p, options } : p));
    if (await save(next, { [prop.id]: { [value]: remapTarget } })) {
      setRemovingOption(null);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content className="radix-content dlg db-prop-manager">
          <Dialog.Title className="db-sheet-title">{t("database.propertiesTitle")}</Dialog.Title>
          <Dialog.Description className="db-sheet-desc">
            {t("database.propertiesDescription")}
          </Dialog.Description>
          {error && (
            <div className="db-prop-error" role="alert" aria-live="assertive">
              {error}
            </div>
          )}
          {conflictVisible && (
            <div className="db-prop-error db-prop-conflict" role="alert">
              <span>{conflictMessage}</span>{" "}
              <button
                type="button"
                className="btn line"
                disabled={busy}
                onClick={() => void reloadManagerSnapshot()}
              >
                {t("database.reload")}
              </button>
            </div>
          )}
          {notice && (
            <div className="db-prop-notice" role="status" aria-live="polite">
              {notice}
            </div>
          )}
          <div className="db-prop-list">
            {draftProps.map((prop, index) => {
              const typeLabel = t(`database.propTypes.${prop.type}`);
              const renameValue = propNames.get(prop.id) ?? prop.name;
              return (
                <section key={prop.id} className="db-prop-row" data-prop-id={prop.id}>
                  <div className="db-prop-row-head">
                    <label className="db-prop-name-field">
                      <span className="db-field-caption">{t("database.propertyNameLabel")}</span>
                      <input
                        className="field"
                        aria-label={t("database.propertyNameLabel")}
                        value={renameValue}
                        onChange={(e) =>
                          setPropNames((prev) => mapWith(prev, prop.id, e.target.value))
                        }
                        onCompositionStart={nameIme.onCompositionStart}
                        onCompositionEnd={nameIme.onCompositionEnd}
                        onBlur={() => nameIme.blur(() => void renameProperty(prop))}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            if (nameIme.enterBlocked(e)) {
                              e.preventDefault();
                              return;
                            }
                            e.preventDefault();
                            void renameProperty(prop);
                          }
                        }}
                      />
                    </label>
                    <label className="db-prop-type-field">
                      <span className="db-field-caption">{t("database.propertyTypeLabel")}</span>
                      <select
                        className="field"
                        value={prop.type}
                        disabled
                        aria-label={t("database.propertyTypeLabel")}
                      >
                        <option value={prop.type}>{typeLabel}</option>
                      </select>
                    </label>
                    <span className="db-prop-id" title={prop.id}>
                      ID: {prop.id}
                    </span>
                    <div className="db-prop-row-actions">
                      <button
                        type="button"
                        className="btn icon"
                        aria-label={t("database.moveUp")}
                        disabled={index === 0 || busy}
                        onClick={() => void moveProperty(index, -1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="btn icon"
                        aria-label={t("database.moveDown")}
                        disabled={index === draftProps.length - 1 || busy}
                        onClick={() => void moveProperty(index, 1)}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        className="btn icon"
                        aria-label={t("database.deleteProperty")}
                        disabled={busy}
                        onClick={() => setDeletingPropId(prop.id)}
                      >
                        <Icon name="trash" />
                      </button>
                    </div>
                  </div>
                  <p className="db-type-immutable">{t("database.typeImmutable")}</p>
                  {deletingPropId === prop.id && (
                    <div
                      className="db-inline-confirm"
                      role="alertdialog"
                      aria-label={t("database.deleteProperty")}
                    >
                      <span>{t("database.confirmDeleteProperty", { name: prop.name })}</span>
                      <button
                        type="button"
                        className="btn line"
                        onClick={() => setDeletingPropId(null)}
                      >
                        {t("common.cancel")}
                      </button>
                      <button
                        type="button"
                        className="btn danger"
                        disabled={busy}
                        onClick={() => void deleteProperty(prop.id)}
                      >
                        {t("database.deleteProperty")}
                      </button>
                    </div>
                  )}
                  {(prop.type === "select" || prop.type === "multi_select") && (
                    <div className="db-option-manager">
                      {(prop.options || []).map((option, optIndex) => {
                        const editKey = `${prop.id}:${option.value}`;
                        const editValue = optionEdits.get(editKey) ?? option.value;
                        const editColor = optionColors.get(editKey) ?? option.color;
                        const isRemoving =
                          removingOption?.propId === prop.id &&
                          removingOption.value === option.value;
                        return (
                          <div key={option.value} className="db-option-row">
                            <span className={`db-pill color-${editColor}`}>
                              {editValue || option.value}
                            </span>
                            <input
                              className="field db-option-input"
                              aria-label={t("database.optionValueLabel")}
                              value={editValue}
                              onChange={(e) =>
                                setOptionEdits((prev) => mapWith(prev, editKey, e.target.value))
                              }
                              onCompositionStart={optionIme.onCompositionStart}
                              onCompositionEnd={optionIme.onCompositionEnd}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  if (optionIme.enterBlocked(e)) {
                                    e.preventDefault();
                                    return;
                                  }
                                  e.preventDefault();
                                  void applyOption(prop, optIndex);
                                }
                              }}
                            />
                            <select
                              className="field db-option-color-select"
                              aria-label={t("database.optionColorLabel")}
                              value={editColor}
                              onChange={(e) =>
                                setOptionColors((prev) =>
                                  mapWith(prev, editKey, e.target.value as DatabaseOptionColor),
                                )
                              }
                            >
                              {OPTION_COLORS.map((color) => (
                                <option key={color} value={color}>
                                  {t(`database.colors.${color}`)}
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              className="btn line"
                              disabled={busy}
                              onClick={() => void applyOption(prop, optIndex)}
                            >
                              {t("database.applyOption")}
                            </button>
                            <button
                              type="button"
                              className="btn icon"
                              aria-label={t("database.moveOptionUp")}
                              disabled={optIndex === 0 || busy}
                              onClick={() => void moveOption(prop, optIndex, -1)}
                            >
                              ↑
                            </button>
                            <button
                              type="button"
                              className="btn icon"
                              aria-label={t("database.moveOptionDown")}
                              disabled={optIndex === (prop.options || []).length - 1 || busy}
                              onClick={() => void moveOption(prop, optIndex, 1)}
                            >
                              ↓
                            </button>
                            <button
                              type="button"
                              className="btn icon"
                              aria-label={t("database.removeOption")}
                              disabled={busy}
                              onClick={() =>
                                setRemovingOption(
                                  isRemoving ? null : { propId: prop.id, value: option.value },
                                )
                              }
                            >
                              <Icon name="trash" />
                            </button>
                            {isRemoving && (
                              <div className="db-option-remove">
                                <label>
                                  <span>{t("database.removeOptionTarget")}</span>
                                  <select
                                    className="field"
                                    aria-label={t("database.removeOptionTarget")}
                                    value={removeTarget.get(editKey) ?? "__clear__"}
                                    onChange={(e) =>
                                      setRemoveTarget((prev) =>
                                        mapWith(prev, editKey, e.target.value),
                                      )
                                    }
                                  >
                                    <option value="__clear__">{t("database.clearValue")}</option>
                                    {(prop.options || [])
                                      .filter((o) => o.value !== option.value)
                                      .map((o) => (
                                        <option key={o.value} value={o.value}>
                                          {o.value}
                                        </option>
                                      ))}
                                  </select>
                                </label>
                                <button
                                  type="button"
                                  className="btn danger"
                                  disabled={busy}
                                  onClick={() => void confirmRemoveOption(prop, option.value)}
                                >
                                  {t("database.confirmRemoveOption")}
                                </button>
                                <button
                                  type="button"
                                  className="btn line"
                                  onClick={() => setRemovingOption(null)}
                                >
                                  {t("common.cancel")}
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                      <div className="db-option-add">
                        <input
                          className="field"
                          aria-label={t("database.optionAddPlaceholder")}
                          placeholder={t("database.optionAddPlaceholder")}
                          value={optionNewValue.get(prop.id) ?? ""}
                          onChange={(e) =>
                            setOptionNewValue((prev) => mapWith(prev, prop.id, e.target.value))
                          }
                          onCompositionStart={optionIme.onCompositionStart}
                          onCompositionEnd={optionIme.onCompositionEnd}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              if (optionIme.enterBlocked(e)) {
                                e.preventDefault();
                                return;
                              }
                              e.preventDefault();
                              void addOption(prop);
                            }
                          }}
                        />
                        <select
                          className="field"
                          aria-label={t("database.optionColorLabel")}
                          value={optionNewColor.get(prop.id) ?? "gray"}
                          onChange={(e) =>
                            setOptionNewColor((prev) =>
                              mapWith(prev, prop.id, e.target.value as DatabaseOptionColor),
                            )
                          }
                        >
                          {OPTION_COLORS.map((color) => (
                            <option key={color} value={color}>
                              {t(`database.colors.${color}`)}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="btn line"
                          disabled={busy}
                          onClick={() => void addOption(prop)}
                        >
                          {t("database.addOption")}
                        </button>
                      </div>
                    </div>
                  )}
                </section>
              );
            })}
          </div>
          {globalDefs.some((g) => !draftProps.some((p) => p.id === g.id)) && (
            <div className="db-global-props">
              <h3>{t("database.globalProperties")}</h3>
              <p className="db-global-props-hint">{t("database.globalPropertiesHint")}</p>
              <div className="db-global-props-list">
                {globalDefs
                  .filter((g) => !draftProps.some((p) => p.id === g.id))
                  .map((def) => (
                    <button
                      key={def.id}
                      type="button"
                      className="btn line db-global-add"
                      disabled={busy}
                      aria-label={`${t("database.addGlobalProperty")}: ${def.name}`}
                      onClick={() => void addGlobalDefinition(def)}
                    >
                      <span>{def.name}</span>
                      <span className="np-type-badge">{t(`database.propTypes.${def.type}`)}</span>
                    </button>
                  ))}
              </div>
            </div>
          )}
          <form className="db-add-prop-form" onSubmit={addProperty}>
            <h3>{t("database.addProperty")}</h3>
            <div className="db-add-prop-fields">
              <input
                className="field"
                aria-label={t("database.propertyNameLabel")}
                maxLength={MAX_PROPERTY_NAME}
                placeholder={t("database.propertyNamePlaceholder")}
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onCompositionStart={nameIme.onCompositionStart}
                onCompositionEnd={nameIme.onCompositionEnd}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && nameIme.enterBlocked(e)) e.preventDefault();
                }}
              />
              <select
                className="field"
                aria-label={t("database.propertyTypeLabel")}
                value={newType}
                onChange={(e) => setNewType(e.target.value as DatabasePropertyType)}
              >
                {(
                  ["text", "select", "multi_select", "date", "number", "checkbox", "url"] as const
                ).map((type) => (
                  <option key={type} value={type}>
                    {t(`database.propTypes.${type}`)}
                  </option>
                ))}
              </select>
              {(newType === "select" || newType === "multi_select") && (
                <input
                  className="field"
                  aria-label={t("database.propertyOptionsPlaceholder")}
                  placeholder={t("database.propertyOptionsPlaceholder")}
                  value={newOptions}
                  onChange={(e) => setNewOptions(e.target.value)}
                  onCompositionStart={nameIme.onCompositionStart}
                  onCompositionEnd={nameIme.onCompositionEnd}
                />
              )}
              <button type="submit" className="btn pri" disabled={busy || !newName.trim()}>
                {t("database.addPropertyButton")}
              </button>
            </div>
          </form>
          <div className="db-sheet-actions">
            <button type="button" className="btn line" onClick={() => onOpenChange(false)}>
              {t("common.close")}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function ColumnResizer({
  propId,
  width,
  label,
  onResize,
}: {
  propId: string;
  width: number;
  label: string;
  onResize: (propId: string, width: number) => void;
}) {
  const { t } = useTranslation();
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t("database.resizeColumn", { name: label })}
      aria-valuenow={width}
      aria-valuemin={propId === "title" ? 180 : 96}
      aria-valuemax={640}
      tabIndex={0}
      className="db-col-resize"
      onPointerDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
        drag.current = { startX: e.clientX, startWidth: width };
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (!drag.current) return;
        onResize(propId, drag.current.startWidth + (e.clientX - drag.current.startX));
      }}
      onPointerUp={(e) => {
        if (!drag.current) return;
        drag.current = null;
        try {
          (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
        } catch {}
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
      onDoubleClick={() => onResize(propId, defaultColumnWidth(propId))}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          onResize(propId, width - 16);
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          onResize(propId, width + 16);
        } else if (e.key === "Home") {
          e.preventDefault();
          onResize(propId, defaultColumnWidth(propId));
        }
      }}
    />
  );
}

/* --------------------------------- Main view -------------------------------- */

const BOARD_DRAG_TYPE = "application/x-graphstead-database-row";

export type RowPageOrigin = {
  databaseId: string | null;
  workspaceId: string | null;
  epoch: number;
  hasConflict: () => boolean;
};

type ConfirmRequest =
  | { kind: "deleteDatabase" }
  | { kind: "deleteRow"; rowId: string; linked: boolean }
  | { kind: "deleteView"; viewId: string };

type BoardColumn = {
  key: string | boolean | null;
  label: string;
  color: DatabaseOptionColor;
  unknown: boolean;
  items: DatabaseRow[];
  total: number;
};

type ViewDialogState =
  | { mode: "new"; name: string; kind: DatabaseViewKind; datePropertyId: string }
  | { mode: "rename"; viewId: string; name: string }
  | { mode: "duplicate"; viewId: string; name: string }
  | null;

function dedupeCandidates(items: AttachCandidate[]): AttachCandidate[] {
  const seen = new Set<string>();
  const out: AttachCandidate[] = [];
  for (const item of items) {
    if (!item || typeof item.id !== "string" || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

function LinkDocumentsDialog({
  open,
  onOpenChange,
  api,
  databaseId,
  onAttach,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  api: WikiClient;
  databaseId: string;
  onAttach: (noteIds: string[]) => Promise<{
    ok: boolean;
    status?: number;
    message?: string;
    response?: AttachNotesResponse;
  }>;
}) {
  const { t } = useTranslation();
  const [searchInput, setSearchInput] = useState("");
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<AttachCandidate[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Map<string, AttachCandidate>>(() => new Map());
  const [capNotice, setCapNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [composing, setComposing] = useState(false);
  const composingRef = useRef(false);
  const seqRef = useRef(0);
  const sessionRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const selectedRef = useRef<Map<string, AttachCandidate>>(new Map());
  const itemsRef = useRef<AttachCandidate[]>([]);
  const queryRef = useRef(query);
  const openRef = useRef(open);
  const busyRef = useRef(busy);
  const refreshCandidatesRef = useRef<() => Promise<void>>(async () => {});
  selectedRef.current = selected;
  queryRef.current = query;
  openRef.current = open;
  busyRef.current = busy;

  function updateSelected(next: Map<string, AttachCandidate>) {
    selectedRef.current = next;
    setSelected(next);
  }
  function reconcileSelected(
    prev: Map<string, AttachCandidate>,
    incoming: AttachCandidate[],
    removedIds?: Set<string>,
  ): Map<string, AttachCandidate> {
    let changed = false;
    const next = new Map(prev);
    for (const item of incoming) {
      const current = next.get(item.id);
      if (!current) continue;
      if (item.already_linked) {
        next.delete(item.id);
        changed = true;
      } else if (
        current.title !== item.title ||
        current.icon !== item.icon ||
        current.already_linked !== item.already_linked
      ) {
        next.set(item.id, item);
        changed = true;
      }
    }
    if (removedIds) {
      for (const id of removedIds) {
        if (next.delete(id)) changed = true;
      }
    }
    return changed ? next : prev;
  }
  function removeSelectedCandidate(id: string) {
    const current = selectedRef.current;
    if (!current.has(id)) return;
    const next = new Map(current);
    next.delete(id);
    updateSelected(next);
  }
  function updateSelectedCandidate(id: string, item: AttachCandidate) {
    const current = selectedRef.current;
    if (!current.has(id)) return;
    const next = new Map(current);
    next.set(id, item);
    updateSelected(next);
  }
  function clearCandidatesAndSelection() {
    itemsRef.current = [];
    setItems([]);
    setNextCursor(null);
    setHasMore(false);
    updateSelected(new Map());
  }
  async function verifySelectedOutsideVisible(
    visibleItems: AttachCandidate[],
    controller: AbortController,
    seq: number,
  ): Promise<void> {
    const visibleIds = new Set(visibleItems.map((item) => item.id));
    const targetIds = [...selectedRef.current.keys()].filter((id) => !visibleIds.has(id));
    for (let offset = 0; offset < targetIds.length; offset += MAX_ATTACH_SELECTION) {
      if (controller.signal.aborted || seq !== seqRef.current || !openRef.current) return;
      const chunk = targetIds.slice(offset, offset + MAX_ATTACH_SELECTION);
      // Revalidate checked IDs directly in bounded batches instead of trusting
      // a substring search page, preserving renamed/colliding valid selections.
      const path = `/databases/${databaseId}/attach-candidates?ids=${chunk
        .map((id) => encodeURIComponent(id))
        .join(",")}`;
      try {
        const res = await api<AttachCandidatesResponse>(path, { signal: controller.signal });
        if (controller.signal.aborted || seq !== seqRef.current || !openRef.current) return;
        const returned = dedupeCandidates(Array.isArray(res?.items) ? res.items : []);
        const byId = new Map(returned.map((item) => [item.id, item]));
        for (const id of chunk) {
          if (!selectedRef.current.has(id)) continue;
          const match = byId.get(id);
          if (!match || match.already_linked) {
            removeSelectedCandidate(id);
            continue;
          }
          const current = selectedRef.current.get(id);
          if (
            current &&
            (match.title !== current.title ||
              match.icon !== current.icon ||
              match.already_linked !== current.already_linked)
          ) {
            updateSelectedCandidate(id, match);
          }
        }
      } catch (err) {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        if ((err as { name?: string })?.name === "AbortError") return;
        const status = errorStatus(err);
        if (status === 403 || status === 404) {
          clearCandidatesAndSelection();
          return;
        }
        // Recoverable errors keep the selection for retry.
      }
    }
  }

  useEffect(() => {
    if (!open) {
      sessionRef.current += 1;
      abortRef.current?.abort();
      loadMoreAbortRef.current?.abort();
      seqRef.current += 1;
      return;
    }
    sessionRef.current += 1;
    seqRef.current += 1;
    setSearchInput("");
    setQuery("");
    itemsRef.current = [];
    setItems([]);
    setNextCursor(null);
    setHasMore(false);
    setLoading(false);
    setLoadingMore(false);
    setLoadError(null);
    updateSelected(new Map());
    setCapNotice(null);
    setError(null);
    setBusy(false);
    setComposing(false);
    composingRef.current = false;
  }, [open]);

  useEffect(() => {
    if (!open || composing) return;
    const handle = window.setTimeout(() => {
      setQuery(searchInput.trim());
    }, 220);
    return () => window.clearTimeout(handle);
  }, [open, searchInput, composing]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    abortRef.current?.abort();
    loadMoreAbortRef.current?.abort();
    abortRef.current = controller;
    const seq = ++seqRef.current;
    setLoading(true);
    setLoadingMore(false);
    setLoadError(null);
    const path = `/databases/${databaseId}/attach-candidates?q=${encodeURIComponent(query)}&limit=50`;
    api<AttachCandidatesResponse>(path, { signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        const incoming = dedupeCandidates(Array.isArray(res?.items) ? res.items : []);
        itemsRef.current = incoming;
        setItems(incoming);
        setNextCursor(res?.next_cursor ?? null);
        setHasMore(Boolean(res?.has_more));
        updateSelected(reconcileSelected(selectedRef.current, incoming));
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        if ((err as { name?: string })?.name === "AbortError") return;
        const status = errorStatus(err);
        if (status === 403 || status === 404) updateSelected(new Map());
        setLoadError(errorMessage(err, (k) => t(k)) || t("database.linkDocumentsLoadFailed"));
        itemsRef.current = [];
        setItems([]);
        setNextCursor(null);
        setHasMore(false);
        setLoading(false);
      });
    return () => {
      controller.abort();
      loadMoreAbortRef.current?.abort();
    };
  }, [open, query, databaseId, api, t]);

  async function refreshCandidates() {
    if (!openRef.current || composingRef.current || busyRef.current) return;
    const seq = ++seqRef.current;
    abortRef.current?.abort();
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(false);
    setLoadingMore(false);
    setLoadError(null);
    const previousItems = itemsRef.current;
    const targetCount = Math.max(50, previousItems.length);
    const term = queryRef.current;
    const fetched: AttachCandidate[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    const apply = async (nextCursorValue: string | null, more: boolean): Promise<void> => {
      itemsRef.current = fetched;
      setItems(fetched);
      setNextCursor(nextCursorValue);
      setHasMore(more);
      updateSelected(reconcileSelected(selectedRef.current, fetched));
      await verifySelectedOutsideVisible(fetched, controller, seq);
    };
    try {
      while (true) {
        const path: string = `/databases/${databaseId}/attach-candidates?q=${encodeURIComponent(term)}&limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
        const res: AttachCandidatesResponse = await api<AttachCandidatesResponse>(path, {
          signal: controller.signal,
        });
        if (controller.signal.aborted || seq !== seqRef.current || !openRef.current) return;
        const pageItems = dedupeCandidates(Array.isArray(res?.items) ? res.items : []);
        for (const item of pageItems) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          fetched.push(item);
        }
        const more = Boolean(res?.has_more) && typeof res?.next_cursor === "string";
        if (!more) {
          await apply(null, false);
          return;
        }
        if (fetched.length >= targetCount) {
          await apply(res?.next_cursor ?? null, true);
          return;
        }
        cursor = res?.next_cursor ?? null;
        if (!cursor) {
          await apply(null, false);
          return;
        }
      }
    } catch (err) {
      if (controller.signal.aborted || seq !== seqRef.current) return;
      if ((err as { name?: string })?.name === "AbortError") return;
      const status = errorStatus(err);
      if (status === 403 || status === 404) {
        clearCandidatesAndSelection();
      }
      setLoadError(errorMessage(err, (k) => t(k)) || t("database.linkDocumentsLoadFailed"));
    }
  }
  refreshCandidatesRef.current = refreshCandidates;

  useEffect(() => {
    if (!open) return;
    const onFocus = () => {
      if (document.visibilityState === "hidden") return;
      void refreshCandidatesRef.current();
    };
    const onOnline = () => void refreshCandidatesRef.current();
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onOnline);
    };
  }, [open]);

  async function loadMore() {
    if (!hasMore || !nextCursor || loadingMore || loading || busy) return;
    const seq = seqRef.current;
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    setLoadingMore(true);
    setLoadError(null);
    try {
      const res = await api<AttachCandidatesResponse>(
        `/databases/${databaseId}/attach-candidates?q=${encodeURIComponent(query)}&limit=50&cursor=${encodeURIComponent(nextCursor)}`,
        { signal: controller.signal },
      );
      if (controller.signal.aborted || seq !== seqRef.current) return;
      const incoming = dedupeCandidates(Array.isArray(res?.items) ? res.items : []);
      const prevItems = itemsRef.current;
      const seen = new Set(prevItems.map((item) => item.id));
      const merged = [...prevItems, ...incoming.filter((item) => !seen.has(item.id))];
      itemsRef.current = merged;
      setItems(merged);
      setNextCursor(res?.next_cursor ?? null);
      setHasMore(Boolean(res?.has_more));
      updateSelected(reconcileSelected(selectedRef.current, incoming));
    } catch (err) {
      if (controller.signal.aborted || seq !== seqRef.current) return;
      if ((err as { name?: string })?.name === "AbortError") return;
      const status = errorStatus(err);
      if (status === 403 || status === 404) {
        // Permission loss invalidates the displayed page and any stale selections.
        clearCandidatesAndSelection();
      }
      setLoadError(errorMessage(err, (k) => t(k)) || t("database.linkDocumentsLoadFailed"));
    } finally {
      if (seq === seqRef.current) setLoadingMore(false);
    }
  }

  function toggleCandidate(candidate: AttachCandidate) {
    if (candidate.already_linked || busy) return;
    const current = selectedRef.current;
    if (current.has(candidate.id)) {
      const next = new Map(current);
      next.delete(candidate.id);
      updateSelected(next);
      setCapNotice(null);
      return;
    }
    if (current.size >= MAX_ATTACH_SELECTION) {
      setCapNotice(t("database.linkDocumentsLimit", { max: MAX_ATTACH_SELECTION }));
      return;
    }
    const next = new Map(current);
    next.set(candidate.id, candidate);
    updateSelected(next);
    setCapNotice(null);
    setError(null);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (composingRef.current || busy) return;
    if (selectedRef.current.size === 0) {
      setError(t("database.linkDocumentsSelectHint"));
      return;
    }
    const session = sessionRef.current;
    setBusy(true);
    setError(null);
    setCapNotice(null);
    const submitted = new Set(selectedRef.current.keys());
    try {
      const res = await onAttach([...submitted]);
      if (session !== sessionRef.current || !openRef.current) return;
      if (res.ok) {
        const response = res.response;
        const attachedIds = new Set(
          (response?.attached ?? [])
            .map((row) => row.note_id)
            .filter((id): id is string => typeof id === "string" && id.length > 0),
        );
        const alreadyIds = new Set(response?.already_attached ?? []);
        const completed = new Set<string>(response ? [...attachedIds, ...alreadyIds] : submitted);
        for (const id of submitted) {
          if (!response) completed.add(id);
        }
        const next = new Map(selectedRef.current);
        for (const id of completed) next.delete(id);
        updateSelected(next);
        const nextItems = itemsRef.current.map((item) =>
          completed.has(item.id) || attachedIds.has(item.id) || alreadyIds.has(item.id)
            ? { ...item, already_linked: true }
            : item,
        );
        itemsRef.current = nextItems;
        setItems(nextItems);
        if (next.size === 0) onOpenChange(false);
      } else {
        setError(res.message || t("errors.requestFailed"));
      }
    } catch (err) {
      if (session !== sessionRef.current || !openRef.current) return;
      setError(errorMessage(err, (k) => t(k)) || t("errors.requestFailed"));
    } finally {
      if (session === sessionRef.current) setBusy(false);
    }
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content
          className="radix-content dlg db-link-docs-dlg"
          onEscapeKeyDown={(e) => {
            if (composingRef.current) e.preventDefault();
          }}
        >
          <header className="share-modal-head">
            <Dialog.Title>{t("database.linkDocumentsTitle")}</Dialog.Title>
            <Dialog.Close asChild>
              <button
                type="button"
                className="btn icon"
                disabled={busy}
                aria-label={t("common.close")}
              >
                <Icon name="x" />
              </button>
            </Dialog.Close>
          </header>
          <Dialog.Description className="share-sub">
            {t("database.linkDocumentsDescription")}
          </Dialog.Description>
          <form className="db-link-docs-form" onSubmit={(e) => void handleSubmit(e)}>
            <input
              type="search"
              className="field"
              autoFocus
              maxLength={240}
              aria-label={t("database.linkDocumentsSearchPlaceholder")}
              placeholder={t("database.linkDocumentsSearchPlaceholder")}
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              onCompositionStart={() => {
                composingRef.current = true;
                setComposing(true);
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
                setComposing(false);
              }}
            />
            <div
              className="db-link-docs-list"
              role="group"
              aria-label={t("database.linkDocuments")}
            >
              {loading ? (
                <p className="db-link-docs-empty" role="status" aria-live="polite">
                  {t("database.linkDocumentsLoading")}
                </p>
              ) : items.length === 0 ? (
                <p className="db-link-docs-empty">{t("database.linkDocumentsEmpty")}</p>
              ) : (
                items.map((candidate) => {
                  const already = candidate.already_linked;
                  const checked = already || selected.has(candidate.id);
                  return (
                    <label
                      key={candidate.id}
                      className={"db-link-docs-item" + (already ? " is-linked" : "")}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={already || busy}
                        aria-label={candidate.title || t("editor.untitledPlaceholder")}
                        onChange={() => toggleCandidate(candidate)}
                      />
                      <span className="db-link-docs-icon">
                        <ContentIcon value={candidate.icon || "i:note"} fallback="note" />
                      </span>
                      <span className="db-link-docs-title">
                        {candidate.title || t("editor.untitledPlaceholder")}
                      </span>
                      {already && (
                        <span className="db-link-docs-badge">
                          {t("database.linkDocumentsAlreadyLinked")}
                        </span>
                      )}
                    </label>
                  );
                })
              )}
              {hasMore && nextCursor && !loading && (
                <button
                  type="button"
                  className="btn line db-link-docs-more"
                  disabled={loadingMore || busy}
                  onClick={() => void loadMore()}
                >
                  {loadingMore
                    ? t("database.linkDocumentsLoading")
                    : t("database.linkDocumentsLoadMore")}
                </button>
              )}
            </div>
            <div className="db-link-docs-selection">
              <span>
                {t("database.linkDocumentsSelected", {
                  count: selected.size,
                  max: MAX_ATTACH_SELECTION,
                })}
              </span>
            </div>
            {capNotice && (
              <div className="db-inline-error" role="alert" aria-live="assertive">
                {capNotice}
              </div>
            )}
            {loadError && (
              <div className="db-inline-error" role="alert" aria-live="assertive">
                {loadError}
              </div>
            )}
            {error && (
              <div className="db-inline-error" role="alert" aria-live="assertive">
                {error}
              </div>
            )}
            <div className="ws-create-actions">
              <button
                type="button"
                className="btn line"
                disabled={busy}
                onClick={() => onOpenChange(false)}
              >
                {t("common.cancel")}
              </button>
              <button type="submit" className="btn pri" disabled={busy || selected.size === 0}>
                {t("database.linkDocumentsSubmit", { count: selected.size })}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function DatabaseView({
  api,
  detail,
  canEdit,
  workspaceId,
  clearEpoch,
  lang = "ko",
  initialViewId = null,
  initialQuery = "",
  onReload,
  onDeleteDatabase,
  onOpenRowPage,
  onRefreshNotes,
  isWorkspaceOriginCurrent,
  captureRowPageOrigin,
  isRowPageOriginCurrent,
  onNotify,
}: {
  api: WikiClient;
  detail: DatabaseDetail;
  canEdit: boolean;
  workspaceId: string;
  clearEpoch: number;
  lang?: "ko" | "en";
  initialViewId?: string | null;
  initialQuery?: string;
  onReload: (dbId: string, page?: number) => Promise<DatabaseDetail | null | void>;
  onDeleteDatabase: (dbId: string, expected: { rev: number; content_rev: number }) => Promise<void>;
  onOpenRowPage: (noteId: string, origin: RowPageOrigin) => Promise<void>;
  onRefreshNotes: (origin?: { workspaceId: string; clearEpoch: number }) => Promise<void>;
  isWorkspaceOriginCurrent: (origin: { workspaceId: string; clearEpoch: number }) => boolean;
  captureRowPageOrigin: (hasConflict: () => boolean) => RowPageOrigin;
  isRowPageOriginCurrent: (origin: RowPageOrigin) => boolean;
  onNotify: (msg: string) => void;
}) {
  const { t } = useTranslation();
  const { database } = detail;
  const properties = database.properties;
  const canonicalPropsRef = useRef<DatabaseProperty[]>(properties);
  canonicalPropsRef.current = properties;
  const propMap = useMemo(() => new Map(properties.map((p) => [p.id, p])), [properties]);

  const [beginQueryRequest] = useState(databaseRequests);
  const [views, setViews] = useState<DatabaseViewConfig[]>(database.views);
  const [viewsDirty, setViewsDirty] = useState(false);
  const viewsBaseRevRef = useRef<{ rev: number; content_rev: number } | null>(null);
  const initialActive =
    (initialViewId && database.views.find((v) => v.id === initialViewId)?.id) ||
    (database.default_view_id &&
      database.views.find((v) => v.id === database.default_view_id)?.id) ||
    database.views[0]?.id ||
    "";
  const [activeViewId, setActiveViewId] = useState(initialActive);
  const tabViews = useMemo(() => {
    const defaultId = database.default_view_id;
    if (!defaultId) return views;
    const index = views.findIndex((v) => v.id === defaultId);
    if (index <= 0) return views;
    return [views[index], ...views.slice(0, index), ...views.slice(index + 1)];
  }, [views, database.default_view_id]);
  const activeView = views.find((v) => v.id === activeViewId) ?? views[0] ?? null;
  const activeKind: DatabaseViewKind = activeView?.kind ?? database.default_view_kind ?? "table";
  const filterMatch: "and" | "or" = activeView?.filter_match === "or" ? "or" : "and";

  const [queryResult, setQueryResult] = useState<DatabaseQueryResponse | null>(null);
  const [undatedRows, setUndatedRows] = useState<DatabaseRow[]>([]);
  const [undatedHasMore, setUndatedHasMore] = useState(false);
  const [undatedPage, setUndatedPage] = useState(1);
  const [queryState, setQueryState] = useState<"loading" | "ready" | "error">("loading");
  const [queryError, setQueryError] = useState("");
  const [queryNonce, setQueryNonce] = useState(0);
  const [page, setPage] = useState(1);
  const [searchInput, setSearchInput] = useState(initialQuery);
  const [searchQ, setSearchQ] = useState(initialQuery.trim());
  const [searchComposing, setSearchComposing] = useState(false);
  const [openPanel, setOpenPanel] = useState<"none" | "filters" | "sorts" | "group" | "columns">(
    "none",
  );

  const [saveState, setSaveState] = useState<SaveState>({ state: "idle" });
  const [conflict, setConflict] = useState<{ message: string } | null>(null);
  const conflictRef = useRef<{ message: string } | null>(null);
  const [resetToken, setResetToken] = useState(0);
  const [acknowledgedCells, setAcknowledgedCells] = useState<Map<string, AcknowledgedCell>>(
    () => new Map(),
  );
  const rowQueuesRef = useRef<Map<string, Promise<MutationResult>>>(new Map());
  const rowAckChainRef = useRef<Map<string, Map<number, RowAckNotification>>>(new Map());
  const rowAckTokensRef = useRef<Map<string, Map<number, RowAckToken>>>(new Map());
  const pendingRefreshRef = useRef(false);
  const ownContentRevRef = useRef(0);
  const rowAckListenersRef = useRef<Map<string, Set<(ack: RowAckNotification) => void>>>(new Map());
  const editorQueueCountRef = useRef<Map<string, number>>(new Map());
  const mainRowsRef = useRef<DatabaseRow[]>([]);
  const liveRowsRef = useRef<DatabaseRow[]>([]);
  const undatedRowsRef = useRef<DatabaseRow[]>([]);
  const subscribeRowAck = useCallback(
    (rowId: string, listener: (ack: RowAckNotification) => void): (() => void) => {
      let set = rowAckListenersRef.current.get(rowId);
      if (!set) {
        set = new Set();
        rowAckListenersRef.current.set(rowId, set);
      }
      set.add(listener);
      return () => {
        const cur = rowAckListenersRef.current.get(rowId);
        if (!cur) return;
        cur.delete(listener);
        if (cur.size === 0) rowAckListenersRef.current.delete(rowId);
      };
    },
    [],
  );
  function notifyRowAck(rowId: string, ack: RowAckNotification) {
    const set = rowAckListenersRef.current.get(rowId);
    if (!set) return;
    for (const listener of set) listener(ack);
  }
  function resolveRowAckSnapshot(rowId: string, start: RowRevisionTuple): RowRevisionTuple {
    let current: RowRevisionTuple = { ...start };
    const chain = rowAckChainRef.current.get(rowId);
    if (chain) {
      const seen = new Set<number>();
      while (!seen.has(current.rev)) {
        const edge = chain.get(current.rev);
        if (!edge) break;
        // Only follow a local acknowledgment whose input tuple matches the
        // draft's snapshot, including its content revision. A draft captured
        // after the operation's detail refresh may already carry the output
        // content revision with the still-rendered input row tokens.
        if (edge.from.rev !== current.rev || !sameLinkedSnapshot(current, edge.from)) break;
        const inputMatches = sameAckSnapshot(current, edge.from);
        const outputContentMatches =
          edge.to.contentRev !== undefined && current.contentRev === edge.to.contentRev;
        if (!inputMatches && !outputContentMatches) break;
        seen.add(current.rev);
        current = {
          rev: edge.to.rev,
          noteRev: edge.to.noteRev ?? current.noteRev,
          propertiesRev: edge.to.propertiesRev ?? current.propertiesRev,
          contentRev: edge.to.contentRev ?? current.contentRev,
        };
      }
    }
    const token = rowAckTokensRef.current.get(rowId)?.get(current.rev);
    if (token) {
      const linkedMatches = sameLinkedSnapshot(current, token.to);
      const contentInputMatches = (current.contentRev ?? null) === (token.from.contentRev ?? null);
      const contentOutputMatches =
        token.to.contentRev !== undefined && current.contentRev === token.to.contentRev;
      // Supplement only from the operation that produced this draft's revision
      // and linked snapshot, never from a stale token after a newer render.
      if (linkedMatches && (contentInputMatches || contentOutputMatches)) {
        current = {
          rev: current.rev,
          noteRev: token.to.noteRev ?? current.noteRev,
          propertiesRev: token.to.propertiesRev ?? current.propertiesRev,
          contentRev: token.to.contentRev ?? current.contentRev,
        };
      }
    }
    return current;
  }
  function walkRowAckChain(rowId: string, baseRev: number): number {
    let rev = baseRev;
    const chain = rowAckChainRef.current.get(rowId);
    if (chain) {
      const seen = new Set<number>();
      while (!seen.has(rev)) {
        const edge = chain.get(rev);
        if (!edge) break;
        // Without a draft snapshot only unlinked edges can be followed safely.
        if (edge.from.noteRev !== undefined || edge.from.propertiesRev !== undefined) break;
        seen.add(rev);
        rev = edge.to.rev;
      }
    }
    return rev;
  }
  function pruneRowAckChainForRow(rowId: string, displayedRows: DatabaseRow[]) {
    if (rowQueuesRef.current.has(rowId) || (editorQueueCountRef.current.get(rowId) ?? 0) > 0) {
      return;
    }
    const chain = rowAckChainRef.current.get(rowId);
    if (!chain) return;
    const displayed = displayedRows.find((r) => r.id === rowId);
    if (!displayed) {
      rowAckChainRef.current.delete(rowId);
      return;
    }
    for (const from of Array.from(chain.keys())) {
      if (from < displayed.rev) chain.delete(from);
    }
    if (chain.size === 0) rowAckChainRef.current.delete(rowId);
  }
  function pruneAllRowAckChains(displayedRows: DatabaseRow[]) {
    for (const rowId of Array.from(rowAckChainRef.current.keys())) {
      pruneRowAckChainForRow(rowId, displayedRows);
    }
  }
  function updateEditorQueueCount(rowId: string, delta: 1 | -1) {
    const next = (editorQueueCountRef.current.get(rowId) ?? 0) + delta;
    if (next <= 0) {
      editorQueueCountRef.current.delete(rowId);
      pruneRowAckChainForRow(rowId, liveRowsRef.current);
    } else {
      editorQueueCountRef.current.set(rowId, next);
    }
  }
  const [titleDraft, setTitleDraft] = useState(database.name);
  const titleDraftRef = useRef(database.name);
  const [titleDirty, setTitleDirty] = useState(false);
  const [titleStatus, setTitleStatus] = useState<"idle" | "saving" | "saved" | "rejected">("idle");
  const [titleError, setTitleError] = useState<string | null>(null);
  const titleIme = useIme();

  const [inspectorRowId, setInspectorRowId] = useState<string | null>(null);
  const [inspectorSnapshot, setInspectorSnapshot] = useState<DatabaseRow | null>(null);
  const [inspectorTitle, setInspectorTitle] = useState("");
  const [linkStatus, setLinkStatus] = useState<Record<string, { noteId: string } | "unavailable">>(
    {},
  );
  const [pageFeedback, setPageFeedback] = useState<{
    rowId: string;
    message: string;
    warning?: boolean;
  } | null>(null);
  const [createPageBusy, setCreatePageBusy] = useState(false);
  const [openPageBusy, setOpenPageBusy] = useState(false);
  const pendingCellsRef = useRef(new Set<string>());
  const [pendingCells, setPendingCells] = useState<Set<string>>(new Set());
  const boardDragRef = useRef<{ rowId: string; rowRev: number; dbRev: number } | null>(null);

  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [viewDialog, setViewDialog] = useState<ViewDialogState>(null);
  const [viewDialogError, setViewDialogError] = useState<string | null>(null);
  const [propManagerOpen, setPropManagerOpen] = useState(false);
  const [linkDocsOpen, setLinkDocsOpen] = useState(false);

  const [calYear, setCalYear] = useState(() => parseDateParts(todayLocalDate())!.year);
  const [calMonth, setCalMonth] = useState(() => parseDateParts(todayLocalDate())!.month);
  const [expandedDays, setExpandedDays] = useState<Set<string>>(new Set());
  const [hiddenRow, setHiddenRow] = useState<{ id: string; title: string } | null>(null);
  const [createdRow, setCreatedRow] = useState<{ id: string; title: string } | null>(null);

  const latestRef = useRef<{
    rev: number;
    content_rev: number;
    rows: Map<string, DatabaseRow>;
  }>({
    rev: database.rev,
    content_rev: database.content_rev,
    rows: new Map(detail.rows.map((r) => [r.id, r])),
  });
  const pendingCommits = useRef<Map<string, () => Promise<boolean>>>(new Map());
  const inflightRef = useRef<Set<Promise<unknown>>>(new Set());
  const syncSenderRef = useRef(newSyncSender());
  const prevDetailIdsRef = useRef<Set<string>>(new Set(detail.rows.map((row) => row.id)));
  const refreshFromSyncRef = useRef<() => void>(() => {});

  function mergeRowSnapshot(row: DatabaseRow, authoritative = false) {
    const existing = latestRef.current.rows.get(row.id);
    if (!existing) {
      latestRef.current.rows.set(row.id, row);
      return;
    }
    if (row.rev > existing.rev) {
      latestRef.current.rows.set(row.id, row);
      return;
    }
    if (row.rev < existing.rev) return;
    const incomingNote = row.note_rev ?? 0;
    const existingNote = existing.note_rev ?? 0;
    const incomingProps = row.properties_rev ?? 0;
    const existingProps = existing.properties_rev ?? 0;
    if (incomingNote > existingNote || incomingProps > existingProps) {
      latestRef.current.rows.set(row.id, row);
      return;
    }
    if (authoritative && incomingNote >= existingNote && incomingProps >= existingProps) {
      latestRef.current.rows.set(row.id, row);
    }
  }
  if (queryResult) {
    for (const row of queryResult.rows) mergeRowSnapshot(row);
  }
  // Never advance database rev/content_rev from query responses; only loaded
  // snapshot refreshes (applyFresh) represent the views currently in state.

  const snapshots = queryResult?.rows ?? detail.rows;
  // Overlay accepted fields without advancing the displayed revision used for CAS.
  const liveRows = useMemo(() => {
    if (!acknowledgedCells.size) return snapshots;
    return snapshots.map((row) => {
      let values = row.values;
      for (const prop of properties) {
        const ack = acknowledgedCells.get(`${row.id}:${prop.id}`);
        if (!ack || ack.rev <= row.rev) continue;
        if (values === row.values) values = { ...row.values };
        values[prop.id] = ack.value;
      }
      return values === row.values ? row : { ...row, values };
    });
  }, [snapshots, acknowledgedCells, properties]);
  mainRowsRef.current = liveRows;
  undatedRowsRef.current = undatedRows;
  liveRowsRef.current = undatedRows.length > 0 ? [...liveRows, ...undatedRows] : liveRows;
  const rowCount = queryResult?.row_count ?? database.row_count ?? 0;
  const matchedCount = queryResult?.matched_count ?? liveRows.length;
  const hasCriteria = searchQ.length > 0 || (activeView?.filters?.length ?? 0) > 0;
  const canManualReorder =
    canEdit &&
    activeKind !== "calendar" &&
    !searchQ &&
    (activeView?.filters?.length ?? 0) === 0 &&
    (activeView?.sorts?.length ?? 0) === 0;

  useEffect(() => {
    if (acknowledgedCells.size === 0) return;
    setAcknowledgedCells((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Map(prev);
      for (const [key, ack] of prev) {
        const rowId = key.slice(0, key.indexOf(":"));
        const displayed =
          snapshots.find((row) => row.id === rowId) ?? undatedRows.find((row) => row.id === rowId);
        if (displayed ? displayed.rev >= ack.rev : rowId !== inspectorRowId) {
          next.delete(key);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [snapshots, undatedRows, inspectorRowId, acknowledgedCells]);

  useEffect(() => {
    if (viewsDirty) return;
    setViews(database.views);
    setActiveViewId((prev) => {
      if (database.views.some((v) => v.id === prev)) return prev;
      if (initialViewId && database.views.some((v) => v.id === initialViewId)) return initialViewId;
      if (
        database.default_view_id &&
        database.views.some((v) => v.id === database.default_view_id)
      ) {
        return database.default_view_id;
      }
      return database.views[0]?.id ?? "";
    });
  }, [database.views, database.default_view_id, viewsDirty, initialViewId]);

  useEffect(() => {
    if (!titleDirty) {
      titleDraftRef.current = database.name;
      setTitleDraft(database.name);
    }
  }, [database.name, titleDirty]);
  useEffect(() => {
    titleDraftRef.current = database.name;
    setTitleDraft(database.name);
    setTitleDirty(false);
    setTitleStatus("idle");
    setTitleError(null);
  }, [resetToken]);

  useEffect(() => {
    if (searchComposing) return;
    const handle = window.setTimeout(() => {
      setSearchQ(searchInput.trim());
      setPage(1);
      setUndatedPage(1);
    }, 200);
    return () => window.clearTimeout(handle);
  }, [searchInput, searchComposing]);

  const filterResetKey = JSON.stringify({
    filters: activeView?.filters ?? [],
    filterMatch,
  });
  useEffect(() => {
    setUndatedPage(1);
  }, [searchQ, activeViewId, activeView?.date_property_id, filterResetKey]);

  function applyFresh(fresh: DatabaseDetail) {
    canonicalPropsRef.current = fresh.database.properties;
    latestRef.current.rev = Math.max(latestRef.current.rev, fresh.database.rev);
    latestRef.current.content_rev = Math.max(
      latestRef.current.content_rev,
      fresh.database.content_rev,
    );
    if (viewsBaseRevRef.current && fresh.database.rev === viewsBaseRevRef.current.rev) {
      // Reconcile content_rev after our own local row edit without advancing view schema rev.
      viewsBaseRevRef.current.content_rev = Math.max(
        viewsBaseRevRef.current.content_rev,
        fresh.database.content_rev,
      );
    }
    const incoming = new Set<string>();
    for (const row of fresh.rows) {
      incoming.add(row.id);
      mergeRowSnapshot(row, true);
    }
    for (const previousId of prevDetailIdsRef.current) {
      if (incoming.has(previousId)) continue;
      if (
        rowQueuesRef.current.has(previousId) ||
        (editorQueueCountRef.current.get(previousId) ?? 0) > 0
      ) {
        continue;
      }
      latestRef.current.rows.delete(previousId);
      rowAckChainRef.current.delete(previousId);
      rowAckTokensRef.current.delete(previousId);
    }
    prevDetailIdsRef.current = incoming;
  }
  useEffect(() => {
    applyFresh(detail);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail]);

  function dbErrorText(error: unknown): string {
    return translateDbError(
      error,
      (k) => t(k as never),
      (e) => errorMessage(e, (k) => t(k)),
    );
  }
  function isConflict(error: unknown): boolean {
    return errorStatus(error) === 409 && !NON_CONFLICT_409.has(rawError(error));
  }
  function titleErrorFor(raw: string): string | null {
    const check = titleValidation(raw);
    if (check.ok) return null;
    return check.reason === "empty"
      ? t("database.titleInvalidEmpty")
      : check.reason === "length"
        ? t("database.titleInvalidLength")
        : check.reason === "path"
          ? t("database.titleInvalidPath")
          : t("database.titleInvalidControl");
  }

  async function refreshAfterConflict() {
    try {
      const fresh = await onReload(database.id, detail.page);
      if (fresh) applyFresh(fresh);
    } catch {}
  }

  function handleConflict(error: unknown) {
    const message = dbErrorText(error);
    const next = { message };
    conflictRef.current = next;
    setConflict(next);
    setSaveState({ state: "rejected", message });
    void refreshAfterConflict();
  }

  async function runMutation(fn: () => Promise<unknown>): Promise<MutationResult> {
    setSaveState({ state: "saving", message: t("database.savingState") });
    const operation = (async (): Promise<MutationResult> => {
      try {
        await fn();
      } catch (error) {
        const status = errorStatus(error);
        const message = dbErrorText(error);
        setSaveState({ state: "rejected", message });
        if (isConflict(error)) handleConflict(error);
        return { ok: false, status, message, code: rawError(error) };
      }
      let refreshError: unknown = null;
      try {
        const fresh = await onReload(database.id, detail.page);
        if (!fresh) throw new Error(t("database.refreshFailedShort"));
        applyFresh(fresh);
        ownContentRevRef.current = Math.max(ownContentRevRef.current, fresh.database.content_rev);
      } catch (error) {
        refreshError = error;
      }
      publishWorkspaceSync(
        { workspaceId, databaseId: database.id, kind: "row" },
        syncSenderRef.current,
      );
      setQueryNonce((n) => n + 1);
      if (refreshError !== null) {
        const message = t("database.refreshFailed", { message: dbErrorText(refreshError) });
        setSaveState({ state: "refresh-failed", message });
        return { ok: true, message, contentRev: latestRef.current.content_rev };
      }
      setSaveState({ state: "saved", message: t("common.saved") });
      return { ok: true, contentRev: latestRef.current.content_rev };
    })();
    inflightRef.current.add(operation);
    try {
      return await operation;
    } finally {
      inflightRef.current.delete(operation);
      if (inflightRef.current.size === 0 && pendingRefreshRef.current) {
        pendingRefreshRef.current = false;
        refreshFromSyncRef.current();
      }
    }
  }

  function resolveRow(rowId: string): DatabaseRow | null {
    return (
      latestRef.current.rows.get(rowId) ??
      queryResult?.rows.find((r) => r.id === rowId) ??
      detail.rows.find((r) => r.id === rowId) ??
      null
    );
  }

  function captureOriginPreconditions(
    rowId: string,
    displayedRev: number,
    fallbackRow?: DatabaseRow,
  ): RowPreconditions {
    const renderedRow =
      fallbackRow ??
      undatedRows.find((row) => row.id === rowId) ??
      queryResult?.rows.find((row) => row.id === rowId) ??
      detail.rows.find((row) => row.id === rowId);
    const latest = latestRef.current.rows.get(rowId);
    const baseRow = renderedRow ?? (latest && latest.rev === displayedRev ? latest : undefined);
    const effectiveRenderedContentRev = queryResult
      ? queryResult.content_rev
      : detail.database.content_rev;
    const renderedContentRev = Math.max(effectiveRenderedContentRev, ownContentRevRef.current);
    // A supplied rendered row is authoritative when no local ack chain advanced.
    // Background detail refreshes must never replace its CAS tokens. A local
    // acknowledgment only advances the snapshot when its input tuple matches.
    const resolved = resolveRowAckSnapshot(rowId, {
      rev: displayedRev,
      noteRev: baseRow?.note_rev,
      propertiesRev: baseRow?.properties_rev,
      contentRev: renderedContentRev,
    });
    const source = latest && latest.rev === resolved.rev ? latest : baseRow;
    return {
      expectedRev: resolved.rev,
      expectedDbRev: detail.database.rev,
      expectedNoteRev: resolved.noteRev ?? baseRow?.note_rev,
      expectedPropertiesRev: resolved.propertiesRev ?? baseRow?.properties_rev,
      expectedContentRev: resolved.contentRev ?? renderedContentRev,
      expectedIcon: source?.icon ?? baseRow?.icon ?? "",
      expectedCover: source?.cover ?? baseRow?.cover ?? "",
    };
  }

  function performRowPatch(
    rowId: string,
    patch: Record<string, unknown> & { values?: Record<string, unknown> },
    move?: { beforeRowId: string | null },
    preconditions?: RowPreconditions,
  ): Promise<MutationResult> {
    const originRow = resolveRow(rowId);
    const originRev = preconditions?.expectedRev ?? originRow?.rev ?? null;
    const originDbRev = preconditions?.expectedDbRev ?? latestRef.current.rev;
    const originNoteRev = preconditions?.expectedNoteRev ?? originRow?.note_rev;
    const originPropsRev = preconditions?.expectedPropertiesRev ?? originRow?.properties_rev;
    const originContentRev = preconditions?.expectedContentRev ?? latestRef.current.content_rev;
    const linkedNoteId = originRow?.note_id ?? null;
    const touchesLinkedMeta =
      patch.title !== undefined || patch.icon !== undefined || patch.cover !== undefined;
    const refreshOrigin = { workspaceId, clearEpoch };
    const previous = rowQueuesRef.current.get(rowId);
    const run = (async (): Promise<MutationResult> => {
      const prior = previous ? await previous.catch(() => null) : null;
      const canAdvance = prior === null || prior.ok;
      const currentRow = resolveRow(rowId);
      if (!currentRow && originRev === null) {
        return { ok: false, status: 404, message: t("database.errors.rowNotFound") };
      }
      // Advance queued edits strictly through successful same-row local
      // acknowledgments whose input snapshot matches this draft's snapshot.
      let startRev: number;
      let startNoteRev = originNoteRev;
      let startPropsRev = originPropsRev;
      let startContentRev = originContentRev;
      if (preconditions !== undefined) {
        startRev = preconditions.expectedRev;
      } else if (prior !== null) {
        if (prior.ok && typeof prior.rowRev === "number") {
          startRev = prior.rowRev;
          startNoteRev = prior.noteRev ?? originNoteRev;
          startPropsRev = prior.propertiesRev ?? originPropsRev;
          startContentRev = prior.contentRev ?? originContentRev;
        } else {
          startRev = originRev ?? currentRow?.rev ?? 0;
        }
      } else if (canAdvance) {
        startRev = currentRow?.rev ?? originRev ?? 0;
        startNoteRev = currentRow?.note_rev ?? originNoteRev;
        startPropsRev = currentRow?.properties_rev ?? originPropsRev;
      } else {
        startRev = originRev ?? currentRow?.rev ?? 0;
      }
      const resolved = resolveRowAckSnapshot(rowId, {
        rev: startRev,
        noteRev: startNoteRev,
        propertiesRev: startPropsRev,
        contentRev: startContentRev,
      });
      const expectedRev = resolved.rev;
      const expectedDbRev =
        preconditions !== undefined
          ? preconditions.expectedDbRev
          : prior !== null
            ? originDbRev
            : canAdvance
              ? latestRef.current.rev
              : originDbRev;
      const expectedNoteRev = resolved.noteRev;
      const expectedPropsRev = resolved.propertiesRev;
      const expectedContentRev = resolved.contentRev;
      const body: Record<string, unknown> = {
        ...patch,
        expected_rev: expectedRev,
        expected_db_rev: expectedDbRev,
      };
      if (typeof expectedNoteRev === "number") {
        body.expected_note_rev = expectedNoteRev;
      } else if (linkedNoteId && patch.title !== undefined) {
        body.expected_note_rev = 1;
      }
      if (typeof expectedPropsRev === "number") {
        body.expected_properties_rev = expectedPropsRev;
      } else if (linkedNoteId && patch.values !== undefined) {
        body.expected_properties_rev = 0;
      }
      if (move) {
        body.before_row_id = move.beforeRowId;
      }
      if (move || (patch.title !== undefined && linkedNoteId)) {
        body.expected_content_rev = expectedContentRev;
      }
      let ackRowRev: number | undefined;
      let ackNoteRev: number | undefined;
      let ackPropsRev: number | undefined;
      const ackEdges: RowAckNotification[] = [];
      const sentFrom: RowRevisionTuple = {
        rev: expectedRev,
        noteRev: expectedNoteRev,
        propertiesRev: expectedPropsRev,
        contentRev: expectedContentRev,
      };
      const res = await runMutation(async () => {
        const updated = await api<DatabaseRow>(`/databases/${database.id}/rows/${rowId}`, {
          method: "PUT",
          body,
        });
        if (updated?.id) {
          mergeRowSnapshot(updated, true);
          ackRowRev = updated.rev;
          ackNoteRev = updated.note_rev;
          ackPropsRev = updated.properties_rev;
          const values = patch.values;
          if (values) {
            setAcknowledgedCells((prev) => {
              const next = new Map(prev);
              for (const propId of Object.keys(values)) {
                next.set(`${rowId}:${propId}`, {
                  rev: updated.rev,
                  value: ownValue(updated.values, propId),
                });
              }
              return next;
            });
          }
          if (typeof expectedRev === "number" && updated.rev > expectedRev) {
            let chain = rowAckChainRef.current.get(rowId);
            if (!chain) {
              chain = new Map();
              rowAckChainRef.current.set(rowId, chain);
            }
            const edge: RowAckNotification = {
              from: sentFrom,
              to: {
                rev: updated.rev,
                noteRev: updated.note_rev,
                propertiesRev: updated.properties_rev,
              },
            };
            chain.set(expectedRev, edge);
            ackEdges.push(edge);
            notifyRowAck(rowId, edge);
          }
        }
      });
      if (res.ok && typeof ackRowRev === "number") {
        let tokenMap = rowAckTokensRef.current.get(rowId);
        if (!tokenMap) {
          tokenMap = new Map();
          rowAckTokensRef.current.set(rowId, tokenMap);
        }
        if (ackEdges.length > 0 && typeof res.contentRev === "number") {
          ackEdges[0].to.contentRev = res.contentRev;
        }
        tokenMap.set(ackRowRev, {
          from: sentFrom,
          to: {
            rev: ackRowRev,
            noteRev: ackNoteRev,
            propertiesRev: ackPropsRev,
            contentRev: res.contentRev,
          },
        });
      }
      if (
        res.ok &&
        touchesLinkedMeta &&
        (linkedNoteId || currentRow?.note_id) &&
        isWorkspaceOriginCurrent(refreshOrigin)
      ) {
        void onRefreshNotes(refreshOrigin).catch(() => {});
      }
      return {
        ...res,
        rowRev: ackRowRev,
        dbRev: typeof expectedDbRev === "number" ? expectedDbRev : res.dbRev,
        noteRev: ackNoteRev ?? res.noteRev,
        propertiesRev: ackPropsRev ?? res.propertiesRev,
        contentRev: res.contentRev ?? expectedContentRev,
      };
    })();
    rowQueuesRef.current.set(rowId, run);
    void run.finally(() => {
      if (rowQueuesRef.current.get(rowId) === run) {
        rowQueuesRef.current.delete(rowId);
        pruneRowAckChainForRow(rowId, liveRowsRef.current);
      }
    });
    return run;
  }

  async function updateCell(
    row: DatabaseRow,
    prop: DatabaseProperty,
    value: unknown,
    preconditions?: RowPreconditions,
  ): Promise<MutationResult> {
    if (!canEdit) return { ok: false, message: t("database.readOnlyNotice") };
    const key = `${row.id}:${prop.id}`;
    if (pendingCellsRef.current.has(key)) return { ok: false };
    pendingCellsRef.current.add(key);
    setPendingCells(new Set(pendingCellsRef.current));
    try {
      return await performRowPatch(
        row.id,
        { values: { [prop.id]: value } },
        undefined,
        preconditions,
      );
    } finally {
      pendingCellsRef.current.delete(key);
      setPendingCells(new Set(pendingCellsRef.current));
    }
  }

  async function updateTitle(
    row: DatabaseRow,
    title: string,
    preconditions?: RowPreconditions,
  ): Promise<MutationResult> {
    if (!canEdit) return { ok: false, message: t("database.readOnlyNotice") };
    return performRowPatch(row.id, { title }, undefined, preconditions);
  }

  async function updateMetaValue(row: DatabaseRow, patch: { icon?: string; cover?: string }) {
    if (!canEdit) return;
    const origin = captureOriginPreconditions(row.id, row.rev, row);
    const baseline: Record<string, unknown> = { ...patch };
    if (patch.icon !== undefined) baseline.expected_icon = origin.expectedIcon ?? row.icon ?? "";
    if (patch.cover !== undefined)
      baseline.expected_cover = origin.expectedCover ?? row.cover ?? "";
    await performRowPatch(row.id, baseline, undefined, origin);
  }

  async function moveBoardRow(
    row: DatabaseRow,
    colKey: string | boolean | null,
    preconditions?: RowPreconditions,
  ) {
    if (!canEdit || !boardGroupProp || conflict !== null) return;
    const displayed = liveRows.find((r) => r.id === row.id);
    if (!displayed) return;
    if (boardGroupProp.type === "checkbox") {
      if (colKey !== null && typeof colKey !== "boolean") return;
    } else if (
      colKey !== null &&
      (typeof colKey !== "string" ||
        !(boardGroupProp.options || []).some((option) => option.value === colKey))
    ) {
      return;
    }
    const raw = ownValue(displayed.values, boardGroupProp.id);
    if (boardGroupProp.type === "checkbox") {
      if (colKey === null ? typeof raw !== "boolean" : raw === colKey) return;
    } else if (colKey === null ? raw === undefined || raw === null || raw === "" : raw === colKey) {
      return;
    }
    const immediateOrigin = captureOriginPreconditions(row.id, displayed.rev, displayed);
    await updateCell(row, boardGroupProp, colKey, preconditions ?? immediateOrigin);
  }

  async function addRow(
    initialValues: Record<string, unknown> = {},
    title?: string,
  ): Promise<MutationResult> {
    if (!canEdit) return { ok: false, message: t("database.readOnlyNotice") };
    const refreshOrigin = { workspaceId, clearEpoch };
    const rawTitle = title ?? t("database.untitledRow");
    const check = titleValidation(rawTitle);
    if (!check.ok) {
      const message = titleErrorFor(rawTitle) ?? t("database.titleInvalidEmpty");
      setSaveState({ state: "rejected", message });
      return { ok: false, status: 400, message };
    }
    let newRow: DatabaseRow | null = null;
    const result = await runMutation(async () => {
      newRow = await api<DatabaseRow>(`/databases/${database.id}/rows`, {
        method: "POST",
        body: {
          title: check.title,
          values: initialValues,
          expected_db_rev: latestRef.current.rev,
          create_page: true,
        },
      });
      if (newRow?.id) latestRef.current.rows.set(newRow.id, newRow);
    });
    if (result.ok && newRow) {
      setCreatedRow({ id: (newRow as DatabaseRow).id, title: (newRow as DatabaseRow).title });
      if ((newRow as DatabaseRow).note_id && isWorkspaceOriginCurrent(refreshOrigin)) {
        void onRefreshNotes(refreshOrigin).catch(() => {});
      }
    }
    return result;
  }

  async function attachNotes(
    noteIds: string[],
  ): Promise<MutationResult & { response?: AttachNotesResponse }> {
    if (!canEdit) return { ok: false, message: t("database.readOnlyNotice") };
    const refreshOrigin = { workspaceId, clearEpoch };
    let attachedRes: AttachNotesResponse | null = null;
    const result = await runMutation(async () => {
      attachedRes = await api<AttachNotesResponse>(`/databases/${database.id}/attach-notes`, {
        method: "POST",
        body: {
          note_ids: noteIds,
          expected_db_rev: latestRef.current.rev,
        },
      });
      if (attachedRes) {
        latestRef.current.rev = Math.max(latestRef.current.rev, attachedRes.db_rev);
        latestRef.current.content_rev = Math.max(
          latestRef.current.content_rev,
          attachedRes.content_rev,
        );
        for (const row of attachedRes.attached) {
          mergeRowSnapshot(row, true);
        }
      }
    });
    const response = attachedRes as AttachNotesResponse | null;
    if (result.ok && response) {
      const count = response.attached.length;
      if (count > 0) {
        onNotify(t("database.linkDocumentsSuccess", { count }));
      } else {
        onNotify(t("database.linkDocumentsAllAlready"));
      }
      if (isWorkspaceOriginCurrent(refreshOrigin)) {
        void onRefreshNotes(refreshOrigin).catch(() => {});
      }
    }
    return { ...result, response: response ?? undefined };
  }

  async function duplicateRow(row: DatabaseRow) {
    if (!canEdit) return;
    const refreshOrigin = { workspaceId, clearEpoch };
    const latest = resolveRow(row.id) ?? row;
    const check = titleValidation(latest.title);
    if (!check.ok) {
      const message = titleErrorFor(latest.title) ?? t("database.titleInvalidEmpty");
      setSaveState({ state: "rejected", message });
      return;
    }
    let createdRow: DatabaseRow | null = null;
    const result = await runMutation(async () => {
      createdRow = await api<DatabaseRow>(`/databases/${database.id}/rows/${row.id}/duplicate`, {
        method: "POST",
        body: {
          expected_rev: latest.rev,
          expected_db_rev: latestRef.current.rev,
          create_page: true,
        },
      });
      if (createdRow?.id) latestRef.current.rows.set(createdRow.id, createdRow);
    });
    if (
      result.ok &&
      createdRow &&
      (createdRow as DatabaseRow).note_id &&
      isWorkspaceOriginCurrent(refreshOrigin)
    ) {
      void onRefreshNotes(refreshOrigin).catch(() => {});
    }
  }

  async function deleteRow(rowId: string) {
    if (!canEdit) return;
    const row = resolveRow(rowId);
    if (!row) return;
    const result = await runMutation(async () => {
      await api(`/databases/${database.id}/rows/${rowId}`, {
        method: "DELETE",
        body: { expected_rev: row.rev, expected_db_rev: latestRef.current.rev },
      });
      latestRef.current.rows.delete(rowId);
    });
    if (result.ok) {
      if (inspectorRowId === rowId) closeInspector();
      setConfirm(null);
    }
  }

  async function moveRow(row: DatabaseRow, direction: "up" | "down") {
    if (!canManualReorder) return;
    const rows = liveRows;
    const index = rows.findIndex((r) => r.id === row.id);
    if (index < 0) return;
    let before: string | null;
    if (direction === "up") {
      if (index <= 0) return;
      before = rows[index - 1].id;
    } else {
      if (index === rows.length - 1 && !queryResult?.has_more) return;
      const localAnchor = rows[index + 2]?.id;
      if (localAnchor) {
        before = localAnchor;
      } else if (queryResult?.has_more) {
        // Resolve the true next-page row ID instead of jumping to the end of the DB.
        const pageSize = queryResult.page_size || queryResult.limit || 50;
        const delta = index === rows.length - 1 ? 2 : 1;
        const targetPage = (page - 1) * pageSize + rows.length + delta;
        try {
          const anchorRes = await api<DatabaseQueryResponse>(`/databases/${database.id}/query`, {
            method: "POST",
            body: buildQueryPayload({ page: targetPage, limit: 1, lang }),
          });
          before = anchorRes.rows[0]?.id ?? null;
        } catch (error) {
          setSaveState({ state: "rejected", message: dbErrorText(error) });
          return;
        }
      } else {
        before = null;
      }
    }
    await performRowPatch(row.id, {}, { beforeRowId: before });
  }

  async function saveTitle() {
    if (!canEdit) return;
    const name = titleDraft.trim();
    if (!name) {
      setTitleStatus("rejected");
      setTitleError(t("database.nameRequired"));
      return;
    }
    if (name === database.name) {
      setTitleDraft(name);
      setTitleStatus("idle");
      setTitleError(null);
      return;
    }
    setTitleStatus("saving");
    setTitleError(null);
    const result = await runMutation(async () => {
      await api(`/databases/${database.id}`, {
        method: "PUT",
        body: {
          name,
          expected_rev: latestRef.current.rev,
          expected_content_rev: latestRef.current.content_rev,
          lang,
        },
      });
    });
    if (result.ok) {
      if (titleDraftRef.current.trim() === name) {
        setTitleDirty(false);
        setTitleStatus("saved");
      }
    } else {
      setTitleStatus("rejected");
      setTitleError(result.message || t("errors.requestFailed"));
    }
  }

  function sanitizeViewsForSave(source: DatabaseViewConfig[]): DatabaseViewConfig[] {
    return source.map((view) => ({
      ...view,
      visible_properties: view.visible_properties.filter((pid) => propMap.has(pid)),
      widths: Object.fromEntries(
        Object.entries(view.widths)
          .filter(([pid]) => pid === "title" || propMap.has(pid))
          .map(([pid, width]) => [pid, clampColumnWidth(pid, width)]),
      ),
      filters: view.filters.filter((clause) => clauseIsComplete(clause)),
      filter_match: view.filter_match === "or" ? "or" : "and",
      sorts: view.sorts.slice(0, 3),
      date_property_id:
        view.kind === "calendar" && view.date_property_id && propMap.has(view.date_property_id)
          ? view.date_property_id
          : view.kind === "calendar"
            ? null
            : view.date_property_id && propMap.has(view.date_property_id)
              ? view.date_property_id
              : null,
      group_by: view.group_by && propMap.has(view.group_by) ? view.group_by : null,
    }));
  }

  async function persistViews(
    nextViews: DatabaseViewConfig[],
    nextDefaultId: string | null,
    activeAfter?: string | null,
  ): Promise<{ ok: boolean; idMap: Record<string, string> }> {
    const clean = sanitizeViewsForSave(nextViews);
    if (clean.some((v) => v.kind === "calendar" && !v.date_property_id)) {
      const message = t("database.calendarNeedsDate");
      setSaveState({ state: "rejected", message });
      return { ok: false, idMap: {} };
    }
    const materialized = materializeViews(clean, nextDefaultId);
    let defaultId = materialized.defaultViewId;
    if (!defaultId || !materialized.views.some((v) => v.id === defaultId)) {
      defaultId =
        materialized.views.find((v) => isViewType(v.kind))?.id ?? materialized.views[0]?.id ?? null;
    }
    const defaultView = materialized.views.find((v) => v.id === defaultId) ?? null;
    const defaultCol: DatabaseViewType =
      defaultView && isViewType(defaultView.kind) ? defaultView.kind : "table";
    const body = {
      views: materialized.views,
      default_view_id: defaultId,
      default_view: defaultCol,
      expected_rev: viewsBaseRevRef.current?.rev ?? latestRef.current.rev,
      expected_content_rev: viewsBaseRevRef.current?.content_rev ?? latestRef.current.content_rev,
      lang,
    };
    setSaveState({ state: "saving", message: t("database.savingState") });
    try {
      await api(`/databases/${database.id}`, { method: "PUT", body });
    } catch (error) {
      const message = dbErrorText(error);
      setSaveState({ state: "rejected", message });
      if (isConflict(error)) handleConflict(error);
      return { ok: false, idMap: materialized.idMap };
    }
    const wantedActive = activeAfter ?? activeViewId;
    const mappedActive = materialized.idMap[wantedActive] ?? wantedActive;
    viewsBaseRevRef.current = null;
    setViewsDirty(false);
    setViews(materialized.views);
    try {
      const fresh = await onReload(database.id, detail.page);
      if (!fresh) throw new Error(t("database.refreshFailedShort"));
      applyFresh(fresh);
    } catch (error) {
      const message = t("database.refreshFailed", { message: dbErrorText(error) });
      setSaveState({ state: "refresh-failed", message });
      if (materialized.views.some((v) => v.id === mappedActive)) setActiveViewId(mappedActive);
      return { ok: true, idMap: materialized.idMap };
    }
    if (materialized.views.some((v) => v.id === mappedActive)) setActiveViewId(mappedActive);
    else if (defaultId) setActiveViewId(defaultId);
    setSaveState({ state: "saved", message: t("common.saved") });
    return { ok: true, idMap: materialized.idMap };
  }

  async function saveProperties(
    nextProps: DatabaseProperty[],
    optionRemaps: Record<string, Record<string, string | null>> | undefined,
    base: PropertySchemaSnapshot,
  ): Promise<PropertySaveResult> {
    if (!canEdit) return { ok: false, message: t("database.readOnlyNotice") };
    const body: Record<string, unknown> = {
      properties: nextProps,
      expected_properties: base.properties,
      expected_rev: base.rev,
      expected_content_rev: base.content_rev,
      lang,
    };
    if (optionRemaps) body.option_remaps = optionRemaps;
    let savedDatabase: DatabaseSummary | null = null;
    const result = await runMutation(async () => {
      const saved = await api<DatabaseSummary>(`/databases/${database.id}`, {
        method: "PUT",
        body,
      });
      if (saved && typeof saved.id === "string") savedDatabase = saved;
    });
    if (result.ok) {
      setViewsDirty(false);
    }
    return { ...result, database: savedDatabase ?? undefined };
  }

  function updateActiveView(updater: (view: DatabaseViewConfig) => DatabaseViewConfig) {
    if (!activeView) return;
    if (!viewsBaseRevRef.current) {
      viewsBaseRevRef.current = {
        rev: latestRef.current.rev,
        content_rev: latestRef.current.content_rev,
      };
    }
    setViews((prev) => prev.map((v) => (v.id === activeView.id ? updater(v) : v)));
    setViewsDirty(true);
  }

  refreshFromSyncRef.current = () => {
    if (document.visibilityState === "hidden") return;
    if (inflightRef.current.size > 0) {
      // Never drop a peer refresh signal that arrives during a local mutation.
      pendingRefreshRef.current = true;
      return;
    }
    pendingRefreshRef.current = false;
    void (async () => {
      try {
        const fresh = await onReload(database.id, detail.page);
        if (fresh) applyFresh(fresh);
      } catch {}
      setQueryNonce((n) => n + 1);
    })();
  };
  useEffect(() => {
    const trigger = () => {
      if (document.visibilityState === "hidden") return;
      refreshFromSyncRef.current();
    };
    const unsubscribe = subscribeWorkspaceSync((msg) => {
      if (msg.sender === syncSenderRef.current) return;
      if (msg.workspaceId !== workspaceId) return;
      // Any peer database/note change in this workspace may affect shared linked
      // rows in the open database, so refresh rather than filtering by database id.
      trigger();
    });
    window.addEventListener("focus", trigger);
    window.addEventListener("online", trigger);
    document.addEventListener("visibilitychange", trigger);
    return () => {
      window.removeEventListener("focus", trigger);
      window.removeEventListener("online", trigger);
      document.removeEventListener("visibilitychange", trigger);
      unsubscribe();
    };
  }, [workspaceId, database.id, clearEpoch]);

  /* ------------------------------ Query effect ----------------------------- */

  const boardCandidates = useMemo(
    () => properties.filter((p) => p.type === "select" || p.type === "checkbox"),
    [properties],
  );
  const boardGroupProp = useMemo(() => {
    if (activeKind !== "board") return null;
    return (
      boardCandidates.find((p) => p.id === activeView?.group_by) ??
      boardCandidates.find((p) => p.type === "select") ??
      boardCandidates.find((p) => p.type === "checkbox") ??
      null
    );
  }, [activeKind, activeView?.group_by, boardCandidates]);
  const calendarDateProp = useMemo(() => {
    if (activeKind !== "calendar") return null;
    return (
      properties.find((p) => p.id === activeView?.date_property_id && p.type === "date") ??
      properties.find((p) => p.type === "date") ??
      null
    );
  }, [activeKind, activeView?.date_property_id, properties]);

  const monthDateFrom = `${calYear}-${String(calMonth).padStart(2, "0")}-01`;
  const monthLastDay = new Date(calYear, calMonth, 0).getDate();
  const monthDateTo = `${calYear}-${String(calMonth).padStart(2, "0")}-${String(monthLastDay).padStart(2, "0")}`;

  const queryConfigKey = JSON.stringify({
    viewId: activeViewId,
    kind: activeKind,
    filters: activeView?.filters ?? [],
    sorts: activeView?.sorts ?? [],
    groupBy: activeKind === "board" ? (boardGroupProp?.id ?? null) : (activeView?.group_by ?? null),
    dateProp: calendarDateProp?.id ?? null,
    filterMatch,
    calYear: activeKind === "calendar" ? calYear : null,
    calMonth: activeKind === "calendar" ? calMonth : null,
  });

  useEffect(() => {
    const controller = new AbortController();
    const applyResponse = beginQueryRequest(
      database.id,
      "query",
      `${workspaceId}:${queryConfigKey}:${page}:${searchQ}:${detail.page}`,
    );
    setQueryState("loading");
    setQueryError("");
    const limit =
      activeKind === "board" || activeKind === "gallery"
        ? 200
        : activeKind === "calendar"
          ? 500
          : 50;
    const config = JSON.parse(queryConfigKey) as {
      filters: DatabaseFilterClause[];
      sorts: DatabaseSort[];
      groupBy: string | null;
      dateProp: string | null;
    };
    const isCalendar = activeKind === "calendar" && Boolean(config.dateProp);
    const payload = buildQueryPayload({
      q: searchQ,
      filters: config.filters.filter((clause) => clauseIsComplete(clause)),
      filterMatch,
      sorts: config.sorts.filter((sort) => sortFieldExists(sort.field, propMap)),
      groupBy: config.groupBy,
      datePropertyId: config.dateProp,
      dateFrom: isCalendar ? monthDateFrom : undefined,
      dateTo: isCalendar ? monthDateTo : undefined,
      page,
      limit,
      lang,
    });
    api<DatabaseQueryResponse>(`/databases/${database.id}/query`, {
      method: "POST",
      body: payload,
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        if (!applyResponse()) return;
        setQueryResult(res);
        setQueryState("ready");
        for (const row of res.rows) mergeRowSnapshot(row);
        mainRowsRef.current = res.rows;
        const extra = undatedRowsRef.current;
        pruneAllRowAckChains(extra.length > 0 ? [...res.rows, ...extra] : res.rows);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if ((error as { name?: string })?.name === "AbortError") return;
        setQueryError(dbErrorText(error));
        setQueryState("error");
        if (isConflict(error)) handleConflict(error);
      });
    if (isCalendar && config.dateProp) {
      api<DatabaseQueryResponse>(`/databases/${database.id}/query`, {
        method: "POST",
        body: buildQueryPayload({
          q: searchQ,
          filters: config.filters.filter((clause) => clauseIsComplete(clause)),
          filterMatch,
          sorts: config.sorts.filter((sort) => sortFieldExists(sort.field, propMap)),
          datePropertyId: config.dateProp,
          undatedOnly: true,
          page: undatedPage,
          limit: 200,
          lang,
        }),
        signal: controller.signal,
      })
        .then((res) => {
          if (controller.signal.aborted) return;
          setUndatedRows(res.rows);
          setUndatedHasMore(res.has_more);
          for (const row of res.rows) mergeRowSnapshot(row);
          undatedRowsRef.current = res.rows;
          const mainRows = mainRowsRef.current;
          pruneAllRowAckChains(mainRows.length > 0 ? [...mainRows, ...res.rows] : res.rows);
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setUndatedRows([]);
          setUndatedHasMore(false);
        });
    } else {
      setUndatedRows([]);
      setUndatedHasMore(false);
    }
    return () => controller.abort();
  }, [
    database.id,
    detail.database.rev,
    detail.database.content_rev,
    database.name,
    activeViewId,
    queryConfigKey,
    page,
    undatedPage,
    searchQ,
    lang,
    queryNonce,
    propMap,
    monthDateFrom,
    monthDateTo,
  ]);

  useEffect(() => {
    if (!createdRow) return;
    if (queryState !== "ready" || !queryResult) return;
    if (!hasCriteria) {
      setCreatedRow(null);
      setHiddenRow(null);
      return;
    }
    if (queryResult.rows.some((r) => r.id === createdRow.id)) {
      setCreatedRow(null);
      setHiddenRow(null);
      return;
    }
    setHiddenRow(createdRow);
    setCreatedRow(null);
  }, [createdRow, queryResult, queryState, hasCriteria]);

  /* ------------------------------ View actions ----------------------------- */

  async function saveView() {
    if (!canEdit || !activeView) return;
    await persistViews(views, database.default_view_id ?? activeViewId);
  }

  function openNewViewDialog() {
    const name = t(`database.viewNames.${activeKind}`);
    const dateProp = properties.find((p) => p.type === "date")?.id ?? "";
    setViewDialogError(null);
    setViewDialog({ mode: "new", name: `${name} 2`, kind: activeKind, datePropertyId: dateProp });
  }

  async function submitViewDialog() {
    if (!viewDialog) return;
    const name = viewDialog.name.trim();
    if (!name) {
      setViewDialogError(t("database.viewNameRequired"));
      return;
    }
    setViewDialogError(null);
    if (viewDialog.mode === "rename") {
      const next = views.map((v) => (v.id === viewDialog.viewId ? { ...v, name } : v));
      const res = await persistViews(
        next,
        database.default_view_id ?? activeViewId,
        viewDialog.viewId,
      );
      if (res.ok) setViewDialog(null);
      return;
    }
    const existing = new Set(views.map((v) => v.id));
    const kind =
      viewDialog.mode === "new"
        ? viewDialog.kind
        : (views.find((v) => v.id === viewDialog.viewId)?.kind ?? activeKind);
    const dialogDatePropertyId =
      viewDialog.mode === "new"
        ? viewDialog.datePropertyId
        : (views.find((v) => v.id === viewDialog.viewId)?.date_property_id ?? "");
    if (kind === "calendar" && !dialogDatePropertyId) {
      setViewDialogError(t("database.calendarNeedsDate"));
      return;
    }
    const id = freshViewId(kind, existing);
    if (viewDialog.mode === "duplicate") {
      const source = views.find((v) => v.id === viewDialog.viewId);
      if (!source) return;
      const copy: DatabaseViewConfig = {
        ...source,
        id,
        name,
        visible_properties: [...source.visible_properties],
        widths: { ...source.widths },
        filters: source.filters.map((c) => ({
          ...c,
          field: { ...c.field },
          value: Array.isArray(c.value) ? [...c.value] : c.value,
        })),
        sorts: source.sorts.map((s) => ({ ...s, field: { ...s.field } })),
      };
      const res = await persistViews(
        [...views, copy],
        database.default_view_id ?? activeViewId,
        id,
      );
      if (res.ok) {
        setActiveViewId(id);
        setPage(1);
        setViewDialog(null);
      } else setViewDialogError(t("errors.requestFailed"));
      return;
    }
    const newView: DatabaseViewConfig = {
      id,
      name,
      kind,
      visible_properties: properties.map((p) => p.id),
      widths: {},
      filters: [],
      sorts: [],
      group_by:
        kind === "board"
          ? (properties.find((p) => p.type === "select" || p.type === "checkbox")?.id ?? null)
          : null,
      date_property_id: kind === "calendar" ? dialogDatePropertyId : null,
    };
    const res = await persistViews(
      [...views, newView],
      database.default_view_id ?? activeViewId,
      id,
    );
    if (res.ok) {
      setActiveViewId(id);
      setPage(1);
      setViewDialog(null);
    }
  }

  async function duplicateView() {
    if (!canEdit || !activeView) return;
    const existing = new Set(views.map((v) => v.id));
    const id = freshViewId(activeView.kind, existing);
    const copy: DatabaseViewConfig = {
      ...activeView,
      id,
      name: `${activeView.name} ${t("database.copySuffix")}`,
      visible_properties: [...activeView.visible_properties],
      widths: { ...activeView.widths },
      filters: activeView.filters.map((c) => ({
        ...c,
        field: { ...c.field },
        value: Array.isArray(c.value) ? [...c.value] : c.value,
      })),
      sorts: activeView.sorts.map((s) => ({ ...s, field: { ...s.field } })),
    };
    const res = await persistViews([...views, copy], database.default_view_id ?? activeViewId, id);
    if (res.ok) {
      setActiveViewId(id);
      setPage(1);
      onNotify(t("database.viewDuplicatedToast"));
    }
  }

  async function deleteView(viewId: string) {
    if (!canEdit || views.length <= 1) return;
    const remaining = views.filter((v) => v.id !== viewId);
    const nextDefault =
      database.default_view_id === viewId ? (remaining[0]?.id ?? null) : database.default_view_id;
    const fallbackActive = remaining[0]?.id ?? null;
    const res = await persistViews(remaining, nextDefault, fallbackActive);
    if (res.ok) setConfirm(null);
  }

  async function confirmAction() {
    if (!confirm) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      if (confirm.kind === "deleteDatabase") {
        await onDeleteDatabase(database.id, {
          rev: latestRef.current.rev,
          content_rev: latestRef.current.content_rev,
        });
        setConfirm(null);
      } else if (confirm.kind === "deleteRow") {
        await deleteRow(confirm.rowId);
        setConfirm(null);
      } else if (confirm.kind === "deleteView") {
        await deleteView(confirm.viewId);
      }
    } catch (error) {
      const message = dbErrorText(error);
      setConfirmError(message);
      if (isConflict(error)) handleConflict(error);
    } finally {
      setConfirmBusy(false);
    }
  }

  /* ------------------------------ Inspector -------------------------------- */

  const liveInspectorRow = inspectorRowId
    ? (liveRows.find((r) => r.id === inspectorRowId) ??
      detail.rows.find((r) => r.id === inspectorRowId) ??
      latestRef.current.rows.get(inspectorRowId) ??
      null)
    : null;
  const inspectorRow = liveInspectorRow ?? inspectorSnapshot;
  const effectiveInspectorRow = inspectorRow;
  const showSaveState =
    saveState.state !== "idle" &&
    (!saveState.pageRowId || !inspectorRowId || saveState.pageRowId === inspectorRowId);

  function openInspector(row: DatabaseRow) {
    setInspectorRowId(row.id);
    setInspectorSnapshot(row);
    setInspectorTitle(row.title);
  }
  function closeInspector() {
    setInspectorRowId(null);
    setInspectorSnapshot(null);
  }
  useEffect(() => {
    if (inspectorRow) setInspectorTitle(inspectorRow.title);
  }, [inspectorRow?.id]);

  const titleCheck = titleValidation(inspectorTitle);
  const titleErrorMessage = titleErrorFor(inspectorTitle);

  const getLinkStatus = (row: DatabaseRow): "available" | "unavailable" | "none" => {
    const explicit = ownRecordValue(linkStatus, row.id);
    if (explicit) return explicit === "unavailable" ? explicit : "available";
    return row.note_id ? "available" : "none";
  };

  async function flushPendingForRow(rowId: string): Promise<boolean> {
    if (conflict !== null) return false;
    const prefix = `${rowId}:inspector:`;
    const commits = [...pendingCommits.current.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, fn]) => fn());
    if (commits.length === 0) return true;
    const results = await Promise.all(commits);
    return results.every(Boolean);
  }

  function reportPageFailure(row: DatabaseRow, message: string, warning = false) {
    setPageFeedback({ rowId: row.id, message, warning });
    const title = resolveRow(row.id)?.title ?? row.title;
    setSaveState({ state: "rejected", pageRowId: row.id, message: `${title} — ${message}` });
  }

  async function openLinkedPage(row: DatabaseRow) {
    if (openPageBusy || createPageBusy) return;
    setPageFeedback(null);
    if (saveState.pageRowId) setSaveState({ state: "idle" });
    if (conflict !== null) {
      setPageFeedback({ rowId: row.id, message: t("database.conflictDescription") });
      return;
    }
    if (getLinkStatus(row) === "unavailable") {
      setPageFeedback({
        rowId: row.id,
        message: t("database.linkedPageUnavailable"),
        warning: true,
      });
      return;
    }
    const origin = captureRowPageOrigin(() => conflictRef.current !== null);
    setOpenPageBusy(true);
    try {
      const flushed = await flushPendingForRow(row.id);
      if (!isRowPageOriginCurrent(origin)) return;
      if (!flushed) {
        setPageFeedback({ rowId: row.id, message: t("database.pendingEditsBlocked") });
        return;
      }
      const settled = await Promise.allSettled([...inflightRef.current]);
      if (!isRowPageOriginCurrent(origin)) return;
      let failedMessage: string | null = null;
      for (const result of settled) {
        if (result.status === "rejected") {
          failedMessage = dbErrorText(result.reason);
        } else {
          const value = result.value;
          if (
            value &&
            typeof value === "object" &&
            "ok" in value &&
            (value as { ok?: unknown }).ok === false
          ) {
            failedMessage = (value as { message?: string }).message || t("errors.requestFailed");
          }
        }
      }
      if (failedMessage) {
        setPageFeedback({ rowId: row.id, message: failedMessage });
        return;
      }
      const latest = resolveRow(row.id) ?? row;
      const link = linkStatus[row.id];
      const noteId =
        latest.note_id ?? row.note_id ?? (link && link !== "unavailable" ? link.noteId : null);
      if (!noteId) {
        setLinkStatus((prev) => ({ ...prev, [row.id]: "unavailable" }));
        setPageFeedback({
          rowId: row.id,
          message: t("database.linkedPageUnavailable"),
          warning: true,
        });
        return;
      }
      await onOpenRowPage(noteId, origin);
    } catch (error) {
      if (!isRowPageOriginCurrent(origin)) return;
      reportPageFailure(row, dbErrorText(error));
    } finally {
      setOpenPageBusy(false);
    }
  }

  async function createLinkedPage(row: DatabaseRow) {
    if (!canEdit) return;
    setPageFeedback(null);
    if (saveState.pageRowId) setSaveState({ state: "idle" });
    if (conflict !== null) {
      setPageFeedback({ rowId: row.id, message: t("database.conflictDescription") });
      return;
    }
    const check = titleValidation(inspectorTitle);
    if (!check.ok) {
      setPageFeedback({
        rowId: row.id,
        message: titleErrorMessage ?? t("database.titleInvalidEmpty"),
      });
      return;
    }
    const origin = captureRowPageOrigin(() => conflictRef.current !== null);
    let pageLinked = false;
    setCreatePageBusy(true);
    try {
      const flushed = await flushPendingForRow(row.id);
      if (!isRowPageOriginCurrent(origin)) return;
      if (!flushed) {
        setPageFeedback({ rowId: row.id, message: t("database.pendingEditsBlocked") });
        return;
      }
      const settled = await Promise.allSettled([...inflightRef.current]);
      if (!isRowPageOriginCurrent(origin)) return;
      let failedMessage: string | null = null;
      for (const result of settled) {
        if (result.status === "rejected") {
          failedMessage = dbErrorText(result.reason);
        } else {
          const value = result.value;
          if (
            value &&
            typeof value === "object" &&
            "ok" in value &&
            (value as { ok?: unknown }).ok === false
          ) {
            failedMessage = (value as { message?: string }).message || t("errors.requestFailed");
          }
        }
      }
      if (failedMessage) {
        setPageFeedback({ rowId: row.id, message: failedMessage });
        return;
      }
      const latest = resolveRow(row.id) ?? row;
      if (!titleValidation(latest.title).ok) {
        setPageFeedback({
          rowId: row.id,
          message: titleErrorMessage ?? t("database.titleInvalidEmpty"),
        });
        return;
      }
      setSaveState({ state: "saving", message: t("database.savingState") });
      const res = await api<{ note_id: string }>(
        `/databases/${database.id}/rows/${row.id}/open-page`,
        {
          method: "POST",
          body: {
            expected_rev: resolveRow(row.id)?.rev ?? row.rev,
            expected_db_rev: latestRef.current.rev,
          },
        },
      );
      if (!isRowPageOriginCurrent(origin)) return;
      pageLinked = true;
      setLinkStatus((prev) => ({ ...prev, [row.id]: { noteId: res.note_id } }));
      try {
        const fresh = await onReload(database.id, detail.page);
        if (fresh) applyFresh(fresh);
      } catch {}
      if (!isRowPageOriginCurrent(origin)) return;
      setSaveState({ state: "saved", message: t("common.saved") });
      await onOpenRowPage(res.note_id, origin);
    } catch (error) {
      if (!isRowPageOriginCurrent(origin)) return;
      if (pageLinked) {
        reportPageFailure(row, t("database.linkedPageOpenFailed", { message: dbErrorText(error) }));
        return;
      }
      const raw = rawError(error);
      if (errorStatus(error) === 409 && raw === "linked_page_unavailable") {
        setLinkStatus((prev) => ({ ...prev, [row.id]: "unavailable" }));
        reportPageFailure(row, t("database.linkedPageUnavailable"), true);
      } else if (isConflict(error)) {
        handleConflict(error);
        setPageFeedback({ rowId: row.id, message: dbErrorText(error) });
      } else {
        reportPageFailure(row, dbErrorText(error));
      }
    } finally {
      setCreatePageBusy(false);
    }
  }

  /* ---------------------------- Filter/sort helpers ------------------------ */

  function fieldOptions(): { key: string; label: string }[] {
    return [
      ...BUILTIN_FIELDS.map((name) => ({
        key: `builtin:${name}`,
        label: t(`database.builtin.${name}`),
      })),
      ...properties.map((p) => ({ key: `property:${p.id}`, label: p.name })),
    ];
  }
  function fieldType(ref: DatabaseFilterClause["field"]): string {
    if (ref.kind === "builtin") {
      if (ref.name === "title") return "title";
      if (ref.name === "position") return "position";
      return ref.name;
    }
    return propMap.get(ref.id)?.type ?? "text";
  }
  function sortFieldExists(
    ref: DatabaseSort["field"],
    map: Map<string, DatabaseProperty>,
  ): boolean {
    return ref.kind === "property" ? map.has(ref.id) : BUILTIN_FIELDS.includes(ref.name);
  }
  function clauseIsComplete(clause: DatabaseFilterClause): boolean {
    if (clause.op === "is_empty" || clause.op === "is_not_empty") return true;
    const type = fieldType(clause.field);
    const value = clause.value;
    if (clause.op === "between") {
      if (!Array.isArray(value) || value.length !== 2) return false;
      if (type === "number" || type === "position") {
        const [a, b] = value;
        if (typeof a !== "number" || typeof b !== "number") return false;
        if (!Number.isFinite(a) || !Number.isFinite(b) || a > b) return false;
        if (type === "position" && (!Number.isInteger(a) || !Number.isInteger(b) || a < 0)) {
          return false;
        }
        return true;
      }
      if (type === "date" || type === "created" || type === "updated") {
        return (
          typeof value[0] === "string" &&
          typeof value[1] === "string" &&
          isValidDateString(value[0]) &&
          isValidDateString(value[1]) &&
          value[0] <= value[1]
        );
      }
      return value.every((v) => String(v ?? "").length > 0);
    }
    if (clause.op === "in" || clause.op === "any" || clause.op === "all") {
      return (
        Array.isArray(value) &&
        value.length > 0 &&
        value.every((v) => typeof v === "string" && v.trim().length > 0)
      );
    }
    if (type === "checkbox") return typeof value === "boolean";
    if (type === "number" || type === "position") {
      return typeof value === "number" && Number.isFinite(value);
    }
    if (type === "date" || type === "created" || type === "updated") {
      return typeof value === "string" && isValidDateString(value);
    }
    return typeof value === "string" && value.trim().length > 0;
  }

  function addFilterClause() {
    if (!activeView || activeView.filters.length >= 12) return;
    updateActiveView((view) => ({
      ...view,
      filters: [
        ...view.filters,
        { field: { kind: "builtin", name: "title" }, op: "contains", value: "" },
      ],
    }));
    setPage(1);
  }
  function changeFilterClause(index: number, next: DatabaseFilterClause) {
    updateActiveView((view) => ({
      ...view,
      filters: view.filters.map((clause, i) => (i === index ? next : clause)),
    }));
    setPage(1);
  }
  function removeFilterClause(index: number) {
    updateActiveView((view) => ({ ...view, filters: view.filters.filter((_, i) => i !== index) }));
    setPage(1);
  }
  function parseFilterValue(type: string, op: DatabaseFilterOp, raw: string): unknown {
    if (op === "is_empty" || op === "is_not_empty") return null;
    if (op === "between") return [raw.split("|")[0] ?? "", raw.split("|")[1] ?? ""];
    if (op === "in" || op === "any" || op === "all") {
      return raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
    if (type === "checkbox") return raw === "true";
    if (type === "number" || type === "position") return raw === "" ? "" : Number(raw);
    return raw;
  }
  function filterValueInput(clause: DatabaseFilterClause, setValue: (value: unknown) => void) {
    const type = fieldType(clause.field);
    const prop = clause.field.kind === "property" ? propMap.get(clause.field.id) : undefined;
    if (clause.op === "is_empty" || clause.op === "is_not_empty") return null;
    if (type === "checkbox") {
      return (
        <select
          className="field"
          aria-label={t("database.filterValue")}
          value={clause.value === true ? "true" : "false"}
          onChange={(e) => setValue(e.target.value === "true")}
        >
          <option value="true">{t("database.checked")}</option>
          <option value="false">{t("database.unchecked")}</option>
        </select>
      );
    }
    if (clause.op === "between") {
      const pair = Array.isArray(clause.value) ? clause.value : ["", ""];
      const isNum = type === "number" || type === "position";
      const inputType = isNum
        ? "number"
        : type === "date" || type === "created" || type === "updated"
          ? "date"
          : "text";
      const parseBound = (raw: string): number | string => {
        if (!isNum) return raw;
        if (raw.trim() === "") return "";
        const num = Number(raw);
        return Number.isFinite(num) ? num : "";
      };
      return (
        <span className="db-between-inputs">
          <input
            className="field"
            type={inputType}
            aria-label={t("database.filterFrom")}
            value={pair[0] ?? ""}
            onChange={(e) => setValue([parseBound(e.target.value), pair[1] ?? ""])}
          />
          <input
            className="field"
            type={inputType}
            aria-label={t("database.filterTo")}
            value={pair[1] ?? ""}
            onChange={(e) => setValue([pair[0] ?? "", parseBound(e.target.value)])}
          />
        </span>
      );
    }
    if (prop && prop.type === "select" && (clause.op === "equals" || clause.op === "not_equals")) {
      return (
        <select
          className="field"
          aria-label={t("database.filterValue")}
          value={typeof clause.value === "string" ? clause.value : ""}
          onChange={(e) => setValue(e.target.value)}
        >
          <option value="">{t("database.chooseOption")}</option>
          {(prop.options || []).map((o) => (
            <option key={o.value} value={o.value}>
              {o.value}
            </option>
          ))}
        </select>
      );
    }
    if (clause.op === "in" || clause.op === "any" || clause.op === "all") {
      const list = Array.isArray(clause.value)
        ? clause.value.map(String).join(", ")
        : String(clause.value ?? "");
      if (prop && (prop.type === "select" || prop.type === "multi_select")) {
        const selected = Array.isArray(clause.value) ? clause.value.map(String) : [];
        return (
          <span className="db-multi-filter">
            {(prop.options || []).map((o) => (
              <label key={o.value} className="db-check-inline">
                <input
                  type="checkbox"
                  checked={selected.includes(o.value)}
                  onChange={(e) => {
                    const next = e.target.checked
                      ? [...selected, o.value]
                      : selected.filter((v) => v !== o.value);
                    setValue(next);
                  }}
                />
                <span>{o.value}</span>
              </label>
            ))}
          </span>
        );
      }
      return (
        <input
          className="field"
          aria-label={t("database.filterValue")}
          placeholder={t("database.filterListPlaceholder")}
          value={list}
          onChange={(e) => setValue(parseFilterValue(type, clause.op, e.target.value))}
        />
      );
    }
    const inputType =
      type === "number" || type === "position"
        ? "number"
        : type === "date" || type === "created" || type === "updated"
          ? "date"
          : "text";
    return (
      <input
        className="field"
        type={inputType}
        aria-label={t("database.filterValue")}
        value={clause.value === null || clause.value === undefined ? "" : String(clause.value)}
        onChange={(e) => setValue(parseFilterValue(type, clause.op, e.target.value))}
      />
    );
  }

  function addSort() {
    if (!activeView || activeView.sorts.length >= 3) return;
    updateActiveView((view) => ({
      ...view,
      sorts: [...view.sorts, { field: { kind: "builtin", name: "position" }, direction: "asc" }],
    }));
    setPage(1);
  }
  function changeSort(index: number, next: DatabaseSort) {
    updateActiveView((view) => ({
      ...view,
      sorts: view.sorts.map((s, i) => (i === index ? next : s)),
    }));
    setPage(1);
  }
  function moveSort(index: number, delta: number) {
    if (!activeView) return;
    const target = index + delta;
    if (target < 0 || target >= activeView.sorts.length) return;
    const sorts = [...activeView.sorts];
    const [item] = sorts.splice(index, 1);
    sorts.splice(target, 0, item);
    updateActiveView((view) => ({ ...view, sorts }));
    setPage(1);
  }
  function removeSort(index: number) {
    updateActiveView((view) => ({ ...view, sorts: view.sorts.filter((_, i) => i !== index) }));
    setPage(1);
  }
  function changeGroupBy(value: string) {
    updateActiveView((view) => ({ ...view, group_by: value || null }));
    setPage(1);
  }
  function changeCalendarDateProp(value: string) {
    updateActiveView((view) => ({ ...view, date_property_id: value || null }));
    setPage(1);
  }
  function toggleVisibleProp(propId: string, visible: boolean) {
    updateActiveView((view) => ({
      ...view,
      visible_properties: visible
        ? view.visible_properties.includes(propId)
          ? view.visible_properties
          : [...view.visible_properties, propId]
        : view.visible_properties.filter((id) => id !== propId),
    }));
  }
  function resetFilters() {
    setSearchInput("");
    setSearchQ("");
    setPage(1);
    setHiddenRow(null);
    if (activeView && (activeView.filters.length > 0 || activeView.filter_match === "or")) {
      updateActiveView((view) => ({ ...view, filters: [], filter_match: "and" }));
    }
  }

  /* ------------------------- Column width resize --------------------------- */

  function setColumnWidth(propId: string, width: number) {
    const clamped = clampColumnWidth(propId, width);
    updateActiveView((view) => ({
      ...view,
      widths: { ...view.widths, [propId]: clamped },
    }));
  }

  /* ------------------------------- Rendering ------------------------------- */

  const visibleProps = useMemo(() => {
    if (!activeView) return properties;
    const visible = new Set(activeView.visible_properties ?? []);
    return properties.filter((p) => visible.has(p.id));
  }, [activeView, properties]);

  const boardColumns = useMemo<BoardColumn[]>(() => {
    if (!boardGroupProp) return [];
    const rowsForBoard = liveRows;
    const totals: DatabaseGroupTotal[] = (queryResult?.group_totals ?? []).map((g) => ({ ...g }));
    // Keep paginated lane totals in step with moves overlaid on this query.
    for (const [index, row] of rowsForBoard.entries()) {
      const before = ownValue(snapshots[index].values, boardGroupProp.id) ?? null;
      const after = ownValue(row.values, boardGroupProp.id) ?? null;
      if (before === after) continue;
      const source = totals.find((g) => g.key === before);
      const target = totals.find((g) => g.key === after);
      if (source) source.count--;
      if (target) target.count++;
    }
    if (boardGroupProp.type === "checkbox") {
      const columns = [
        {
          key: true as boolean | null,
          label: t("database.checked"),
          color: "green" as DatabaseOptionColor,
          unknown: false,
        },
        {
          key: false as boolean | null,
          label: t("database.unchecked"),
          color: "gray" as DatabaseOptionColor,
          unknown: false,
        },
        {
          key: null as boolean | null,
          label: t("database.emptyColumn"),
          color: "gray" as DatabaseOptionColor,
          unknown: false,
        },
      ];
      return columns.map((col) => {
        const items = rowsForBoard.filter((r) => {
          const v = ownValue(r.values, boardGroupProp.id);
          return col.key === null ? typeof v !== "boolean" : v === col.key;
        });
        const total =
          totals.find((g) => g.key === col.key)?.count ?? (col.key === null ? items.length : 0);
        return { ...col, items, total, key: col.key };
      });
    }
    const optionValues = new Set((boardGroupProp.options || []).map((o) => o.value));
    const unknownKeys = new Set<string>();
    for (const row of rowsForBoard) {
      const v = ownValue(row.values, boardGroupProp.id);
      if (typeof v === "string" && v && !optionValues.has(v)) unknownKeys.add(v);
    }
    for (const total of totals) {
      if (typeof total.key === "string" && total.key && !optionValues.has(total.key)) {
        unknownKeys.add(total.key);
      }
    }
    const columns: BoardColumn[] = (boardGroupProp.options || []).map((o) => ({
      key: o.value,
      label: o.value,
      color: o.color,
      unknown: false,
      items: rowsForBoard.filter((r) => ownValue(r.values, boardGroupProp.id) === o.value),
      total: totals.find((g) => g.key === o.value)?.count ?? 0,
    }));
    columns.push({
      key: null,
      label: t("database.emptyColumn"),
      color: "gray",
      unknown: false,
      items: rowsForBoard.filter((r) => {
        const v = ownValue(r.values, boardGroupProp.id);
        return v === undefined || v === null || v === "";
      }),
      total: totals.find((g) => g.key === null)?.count ?? 0,
    });
    if (unknownKeys.size > 0) {
      const unknownItems = rowsForBoard.filter((r) => {
        const v = ownValue(r.values, boardGroupProp.id);
        return typeof v === "string" && unknownKeys.has(v);
      });
      const unknownTotal = totals
        .filter((g) => typeof g.key === "string" && unknownKeys.has(g.key))
        .reduce((sum, g) => sum + g.count, 0);
      columns.push({
        key: "__unknown__",
        label: t("database.unknownColumn"),
        color: "red",
        unknown: true,
        items: unknownItems,
        total: unknownTotal || unknownItems.length,
      });
    }
    return columns;
  }, [boardGroupProp, liveRows, snapshots, queryResult?.group_totals, t]);

  const calendarRowsByDate = useMemo(() => {
    const map = new Map<string, DatabaseRow[]>();
    if (!calendarDateProp) return { map, undated: liveRows };
    for (const row of liveRows) {
      const raw = ownValue(row.values, calendarDateProp.id);
      if (typeof raw === "string" && isValidDateString(raw)) {
        const list = map.get(raw) ?? [];
        list.push(row);
        map.set(raw, list);
      }
    }
    return { map, undated: undatedRows };
  }, [calendarDateProp, liveRows, undatedRows]);

  const hasBoardLanes = activeKind === "board" && Boolean(boardGroupProp);
  const showEmpty =
    queryState === "ready" &&
    matchedCount === 0 &&
    rowCount === 0 &&
    !hasCriteria &&
    !hasBoardLanes;
  const emptyTitle =
    activeKind === "table"
      ? t("database.emptyTable")
      : activeKind === "gallery"
        ? t("database.emptyGallery")
        : t("database.emptyRows");
  const emptyHint =
    activeKind === "table"
      ? t("database.emptyTableHint")
      : activeKind === "gallery"
        ? t("database.emptyGalleryHint")
        : t("database.emptyRowsHint");
  const showNoMatch =
    queryState === "ready" && matchedCount === 0 && (rowCount > 0 || hasCriteria) && !hasBoardLanes;
  const showLoading = queryState === "loading" && !queryResult;
  const showError = queryState === "error";
  const displayReady = queryState === "ready" || (queryState === "loading" && queryResult !== null);

  function rowMenuProps(row: DatabaseRow) {
    const idx = liveRows.findIndex((r) => r.id === row.id);
    const hasMoreAfter = Boolean(queryResult?.has_more);
    return {
      row,
      canEdit,
      canMoveUp: canManualReorder && idx > 0,
      canMoveDown: canManualReorder && idx >= 0 && (idx < liveRows.length - 1 || hasMoreAfter),
      onOpen: () => openInspector(row),
      onDuplicate: () => void duplicateRow(row),
      onMove: (direction: "up" | "down") => void moveRow(row, direction),
      onDelete: () => {
        setConfirmError(null);
        setConfirm({ kind: "deleteRow", rowId: row.id, linked: Boolean(row.note_id) });
      },
    };
  }
  function openRowOnKey(e: React.KeyboardEvent, row: DatabaseRow) {
    if ((e.target as HTMLElement).closest("button,input,select,textarea,a")) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openInspector(row);
    }
  }

  const defaultGroupSelectable = boardCandidates;
  const dateProps = properties.filter((p) => p.type === "date");

  function renderCalendar() {
    const cells = calendarMonthCells(calYear, calMonth, 0);
    const monthLabel = `${calYear}-${String(calMonth).padStart(2, "0")}`;
    const weekdays = [
      t("database.weekdays.sun"),
      t("database.weekdays.mon"),
      t("database.weekdays.tue"),
      t("database.weekdays.wed"),
      t("database.weekdays.thu"),
      t("database.weekdays.fri"),
      t("database.weekdays.sat"),
    ];
    return (
      <div className="db-calendar" data-cal-month={monthLabel}>
        <div className="db-cal-toolbar">
          <button
            type="button"
            className="btn line"
            aria-label={t("database.previousMonth")}
            onClick={() => {
              const next = addMonths(calYear, calMonth, -1);
              setCalYear(next.year);
              setCalMonth(next.month);
              setPage(1);
              setUndatedPage(1);
            }}
          >
            ‹
          </button>
          <b className="db-cal-month-label">{monthLabel}</b>
          <button
            type="button"
            className="btn line"
            aria-label={t("database.nextMonth")}
            onClick={() => {
              const next = addMonths(calYear, calMonth, 1);
              setCalYear(next.year);
              setCalMonth(next.month);
              setPage(1);
              setUndatedPage(1);
            }}
          >
            ›
          </button>
          <button
            type="button"
            className="btn line"
            onClick={() => {
              const today = parseDateParts(todayLocalDate())!;
              setCalYear(today.year);
              setCalMonth(today.month);
              setPage(1);
              setUndatedPage(1);
            }}
          >
            {t("database.today")}
          </button>
          <label className="db-cal-date-picker">
            <span>{t("database.datePropertyLabel")}</span>
            <select
              className="field"
              aria-label={t("database.datePropertyLabel")}
              value={calendarDateProp?.id ?? ""}
              disabled={dateProps.length === 0}
              onChange={(e) => changeCalendarDateProp(e.target.value)}
            >
              {dateProps.length === 0 && <option value="">{t("database.noDateProperty")}</option>}
              {dateProps.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        {!calendarDateProp ? (
          <p className="db-state-note">{t("database.calendarNeedsDate")}</p>
        ) : (
          <div className="db-cal-grid-wrap">
            {queryResult?.has_more && (
              <p className="db-state-note" role="status">
                {t("database.shownOfTotal", {
                  shown: liveRows.length,
                  total: matchedCount,
                })}
              </p>
            )}
            <div className="db-cal-weekdays" aria-hidden="true">
              {weekdays.map((day) => (
                <div key={day} className="db-cal-weekday">
                  {day}
                </div>
              ))}
            </div>
            <div className="db-cal-grid" role="grid" aria-label={monthLabel}>
              {cells.map((cell, idx) => {
                if (!cell)
                  return <div key={`empty-${idx}`} className="db-cal-cell db-cal-outside" />;
                const day = parseDateParts(cell)!.day;
                const items = calendarRowsByDate.map.get(cell) ?? [];
                const expanded = expandedDays.has(cell);
                const shown = expanded ? items : items.slice(0, 2);
                const overflow = items.length - shown.length;
                return (
                  <div
                    key={cell}
                    className="db-cal-cell"
                    role="gridcell"
                    data-date={cell}
                    onDragOver={(e) => {
                      if (!canEdit) return;
                      e.preventDefault();
                    }}
                    onDrop={(e) => {
                      if (!canEdit || !calendarDateProp) return;
                      e.preventDefault();
                      const rowId = e.dataTransfer.getData("text/plain");
                      if (rowId) {
                        void performRowPatch(rowId, {
                          values: { [calendarDateProp.id]: cell },
                        });
                      }
                    }}
                  >
                    <div className="db-cal-cell-head">
                      <span className="db-cal-day">{day}</span>
                      {canEdit && (
                        <button
                          type="button"
                          className="db-cal-add"
                          aria-label={`${t("database.newRow")} ${cell}`}
                          onClick={() => void addRow({ [calendarDateProp.id]: cell })}
                        >
                          +
                        </button>
                      )}
                    </div>
                    <div className="db-cal-items">
                      {shown.map((row) => (
                        <div
                          key={row.id}
                          className="db-cal-chip"
                          role="button"
                          tabIndex={0}
                          draggable={canEdit}
                          onDragStart={(e) => {
                            e.dataTransfer.setData("text/plain", row.id);
                          }}
                          onClick={() => openInspector(row)}
                          onKeyDown={(e) => openRowOnKey(e, row)}
                        >
                          <span className="db-cal-chip-title">{row.title}</span>
                          <RowMenu {...rowMenuProps(row)} />
                        </div>
                      ))}
                      {overflow > 0 && (
                        <button
                          type="button"
                          className="db-cal-more"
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
        )}
        <section className="db-cal-undated" aria-label={t("database.undated")}>
          <h3>{t("database.undated")}</h3>
          {calendarRowsByDate.undated.length === 0 ? (
            <p className="db-cal-undated-empty">{t("database.undatedEmpty")}</p>
          ) : (
            <div className="db-cal-undated-list">
              {calendarRowsByDate.undated.map((row) => (
                <div
                  key={row.id}
                  className="db-cal-chip db-cal-undated-chip"
                  role="button"
                  tabIndex={0}
                  draggable={canEdit}
                  onDragStart={(e) => e.dataTransfer.setData("text/plain", row.id)}
                  onClick={() => openInspector(row)}
                  onKeyDown={(e) => openRowOnKey(e, row)}
                >
                  <span className="db-cal-chip-title">{row.title}</span>
                  <RowMenu {...rowMenuProps(row)} />
                </div>
              ))}
            </div>
          )}
          {(undatedPage > 1 || undatedHasMore) && (
            <div className="db-pager">
              <button
                type="button"
                className="btn line"
                disabled={undatedPage <= 1}
                onClick={() => setUndatedPage((p) => Math.max(1, p - 1))}
              >
                {t("database.previousPage")}
              </button>
              <button
                type="button"
                className="btn line"
                disabled={!undatedHasMore}
                onClick={() => setUndatedPage((p) => p + 1)}
              >
                {t("database.nextPage")}
              </button>
            </div>
          )}
        </section>
      </div>
    );
  }

  function renderRowCardProps(row: DatabaseRow, labelled = false) {
    const entries = visibleProps.filter((p) => {
      if (labelled && p.type === "checkbox") return true;
      const value = ownValue(row.values, p.id);
      if (value === undefined || value === null || value === "") return false;
      if (Array.isArray(value) && value.length === 0) return false;
      return true;
    });
    const shown = labelled ? entries : entries.slice(0, 4);
    return shown.map((p) => {
      const isGroupingCheckbox =
        labelled && boardGroupProp?.type === "checkbox" && p.id === boardGroupProp.id;
      if (labelled && p.type === "checkbox" && canEdit) {
        if (isGroupingCheckbox) {
          const raw = ownValue(row.values, p.id);
          const isUnset = raw === undefined || raw === null;
          const isChecked = raw === true;
          const busy = conflict !== null || pendingCells.has(`${row.id}:${p.id}`);
          return (
            <span key={p.id} className="db-card-prop" data-prop={p.id}>
              <span className="db-field-caption">{p.name}: </span>
              <span
                className="db-card-prop-control"
                onClick={(e) => e.stopPropagation()}
                onPointerDown={(e) => e.stopPropagation()}
                onDragStart={(e) => e.stopPropagation()}
              >
                <input
                  type="checkbox"
                  aria-label={p.name}
                  aria-checked={isUnset ? "mixed" : isChecked}
                  data-unset={isUnset ? "true" : "false"}
                  ref={(el) => {
                    if (el) el.indeterminate = isUnset;
                  }}
                  checked={isChecked}
                  disabled={busy}
                  onChange={(e) => {
                    void moveBoardRow(row, e.target.checked);
                  }}
                />
              </span>
            </span>
          );
        }
        return (
          <span key={p.id} className="db-card-prop" data-prop={p.id}>
            <span className="db-field-caption">{p.name}: </span>
            <span
              className="db-card-prop-control"
              onClick={(e) => e.stopPropagation()}
              onPointerDown={(e) => e.stopPropagation()}
              onDragStart={(e) => e.stopPropagation()}
            >
              <CellEditor
                row={row}
                prop={p}
                canEdit={canEdit}
                hasConflict={conflict !== null}
                resetToken={resetToken}
                pending={pendingCells.has(`${row.id}:${p.id}`)}
                acknowledgedCell={acknowledgedCells.get(`${row.id}:${p.id}`) ?? null}
                getOriginRev={walkRowAckChain}
                getOriginDbRev={() => latestRef.current.rev}
                getOriginPreconditions={captureOriginPreconditions}
                onCommit={updateCell}
                onQueueDelta={updateEditorQueueCount}
                onRowAckSubscribe={subscribeRowAck}
              />
            </span>
          </span>
        );
      }
      return (
        <span key={p.id} className="db-card-prop" data-prop={p.id}>
          {labelled && <span className="db-field-caption">{p.name}: </span>}
          <PropValueDisplay prop={p} value={ownValue(row.values, p.id)} />
        </span>
      );
    });
  }

  return (
    <Tabs.Root
      value={activeView?.id ?? ""}
      onValueChange={(value) => {
        setActiveViewId(value);
        setPage(1);
        setOpenPanel("none");
      }}
      className="db-shell"
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          e.stopPropagation();
          if (!canEdit) return;
          if (viewsDirty) void saveView();
          else void Promise.all([...pendingCommits.current.values()].map((fn) => fn()));
        }
      }}
    >
      <header className="db-header">
        <div className="db-title-row">
          {canEdit ? (
            <IconPickerMenu
              icon={
                databaseIcon(database.icon).startsWith("e:")
                  ? databaseIcon(database.icon).slice(2)
                  : databaseIcon(database.icon)
              }
              onSelect={(next) => {
                const value = databaseIcon(next) === next ? next : `e:${next}`;
                void runMutation(async () => {
                  await api(`/databases/${database.id}`, {
                    method: "PUT",
                    body: {
                      icon: value,
                      expected_rev: latestRef.current.rev,
                      expected_content_rev: latestRef.current.content_rev,
                      lang,
                    },
                  });
                });
              }}
              trigger={
                <button type="button" className="db-hero-icon" aria-label={t("notion.chooseIcon")}>
                  <ContentIcon value={databaseIcon(database.icon)} fallback="table" />
                </button>
              }
            />
          ) : (
            <span className="db-hero-icon">
              <ContentIcon value={databaseIcon(database.icon)} fallback="table" />
            </span>
          )}
          <div className="db-title-editor" data-save-state={titleStatus}>
            <input
              className="db-title-input"
              aria-label={t("database.nameLabel")}
              value={titleDraft}
              disabled={!canEdit}
              onChange={(e) => {
                titleDraftRef.current = e.target.value;
                setTitleDraft(e.target.value);
                setTitleDirty(true);
                setTitleStatus("idle");
                setTitleError(null);
              }}
              onCompositionStart={titleIme.onCompositionStart}
              onCompositionEnd={titleIme.onCompositionEnd}
              onBlur={() => titleIme.blur(() => void saveTitle())}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  if (titleIme.enterBlocked(e)) {
                    e.preventDefault();
                    return;
                  }
                  e.preventDefault();
                  void saveTitle();
                }
              }}
            />
            {titleStatus === "rejected" && (
              <span className="db-cell-error" role="alert">
                {titleError}
              </span>
            )}
          </div>
          {!canEdit && <span className="db-readonly-badge">{t("database.readOnlyBadge")}</span>}
          <div className="db-header-actions">
            {canEdit && (
              <button
                type="button"
                className="btn line db-manage-props-btn"
                onClick={() => setPropManagerOpen(true)}
              >
                {t("database.manageProperties")}
              </button>
            )}
            {canEdit && (
              <Menu.Root>
                <Menu.Trigger className="btn icon" aria-label={t("topbar.pageMenuLabel")}>
                  <Icon name="more" />
                </Menu.Trigger>
                <Menu.Portal>
                  <Menu.Content className="pop db-header-menu" align="end" sideOffset={4}>
                    <Menu.Item className="it" onSelect={() => setPropManagerOpen(true)}>
                      {t("database.manageProperties")}
                    </Menu.Item>
                    <Menu.Separator className="sep" />
                    <Menu.Item
                      className="it del"
                      onSelect={() => {
                        setConfirmError(null);
                        setConfirm({ kind: "deleteDatabase" });
                      }}
                    >
                      <Icon name="trash" /> {t("database.deleteDatabase")}
                    </Menu.Item>
                  </Menu.Content>
                </Menu.Portal>
              </Menu.Root>
            )}
          </div>
        </div>
        {database.description && <p className="db-description">{database.description}</p>}
        {!canEdit && <p className="db-readonly-notice">{t("database.readOnlyNotice")}</p>}
        {(showSaveState || conflict) && (
          <div className="db-status-bar">
            <div
              className={`db-save-state ${conflict ? "rejected" : saveState.state}`}
              role="status"
              aria-live="polite"
            >
              {conflict
                ? t("database.conflictBanner")
                : saveState.state === "saving"
                  ? t("database.savingState")
                  : saveState.state === "saved"
                    ? t("database.savedState")
                    : saveState.message}
              {saveState.state === "refresh-failed" && !conflict && (
                <button
                  type="button"
                  className="db-retry-btn"
                  onClick={() => {
                    void (async () => {
                      try {
                        const fresh = await onReload(database.id, detail.page);
                        if (!fresh) throw new Error(t("database.refreshFailedShort"));
                        applyFresh(fresh);
                        setSaveState({ state: "saved", message: t("common.saved") });
                      } catch (error) {
                        setSaveState({
                          state: "refresh-failed",
                          message: t("database.refreshFailed", { message: dbErrorText(error) }),
                        });
                      }
                    })();
                  }}
                >
                  {t("database.retryReload")}
                </button>
              )}
            </div>
            {titleStatus === "rejected" && titleError && (
              <span className="db-inline-error" role="alert">
                {titleError}
              </span>
            )}
          </div>
        )}
        {conflict && (
          <div className="db-conflict-banner" role="alert">
            <div className="db-conflict-text">
              <b>{t("database.conflictTitle")}</b>
              <span>
                {t("database.conflictDescription")} ({conflict.message})
              </span>
            </div>
            <div className="db-conflict-actions">
              <button
                type="button"
                className="btn pri"
                onClick={() => {
                  conflictRef.current = null;
                  setConflict(null);
                  rowAckChainRef.current.clear();
                  rowAckTokensRef.current.clear();
                  viewsBaseRevRef.current = null;
                  setViewsDirty(false);
                  setResetToken((n) => n + 1);
                  titleDraftRef.current = database.name;
                  setTitleDraft(database.name);
                  setTitleDirty(false);
                  setTitleStatus("idle");
                  setTitleError(null);
                  setSaveState({ state: "saving", message: t("database.savingState") });
                  void onReload(database.id, detail.page)
                    .then((fresh) => {
                      if (fresh) applyFresh(fresh);
                      setSaveState({ state: "saved", message: t("common.saved") });
                    })
                    .catch((error) => {
                      setSaveState({
                        state: "refresh-failed",
                        message: t("database.refreshFailed", { message: dbErrorText(error) }),
                      });
                    });
                }}
              >
                {t("database.reload")}
              </button>
              <button
                type="button"
                className="btn line"
                onClick={() => {
                  conflictRef.current = null;
                  setConflict(null);
                  rowAckChainRef.current.clear();
                  rowAckTokensRef.current.clear();
                  viewsBaseRevRef.current = null;
                  setViewsDirty(false);
                  setResetToken((n) => n + 1);
                  titleDraftRef.current = database.name;
                  setTitleDraft(database.name);
                  setTitleDirty(false);
                  setTitleStatus("idle");
                  setTitleError(null);
                  setSaveState({ state: "idle" });
                }}
              >
                {t("database.discardDraft")}
              </button>
            </div>
          </div>
        )}
        <div className="db-toolbar db-view-toolbar">
          <Tabs.List className="db-view-tabs" aria-label={t("database.viewsLabel")}>
            {tabViews.map((view) => (
              <Tabs.Trigger
                key={view.id}
                value={view.id}
                className="db-view-tab"
                data-view-kind={view.kind}
              >
                <Icon name={VIEW_KIND_ICONS[view.kind] ?? "table"} /> {view.name}
                {database.default_view_id === view.id && (
                  <span className="db-default-dot" aria-label={t("database.defaultViewBadge")}>
                    ★
                  </span>
                )}
              </Tabs.Trigger>
            ))}
          </Tabs.List>
          {canEdit && (
            <div className="db-view-actions">
              <button type="button" className="btn line" onClick={() => void saveView()}>
                {t("database.saveView")}
              </button>
              <Menu.Root>
                <Menu.Trigger className="btn line" aria-label={t("database.viewActions")}>
                  {t("database.viewActions")} ▾
                </Menu.Trigger>
                <Menu.Portal>
                  <Menu.Content className="pop db-view-menu" align="end" sideOffset={4}>
                    <Menu.Item className="it" onSelect={openNewViewDialog}>
                      {t("database.saveAsNewView")}
                    </Menu.Item>
                    <Menu.Item
                      className="it"
                      onSelect={() =>
                        setViewDialog({
                          mode: "rename",
                          viewId: activeViewId,
                          name: activeView?.name ?? "",
                        })
                      }
                    >
                      {t("database.renameView")}
                    </Menu.Item>
                    <Menu.Item className="it" onSelect={() => void duplicateView()}>
                      {t("database.duplicateView")}
                    </Menu.Item>
                    <Menu.Item
                      className="it"
                      disabled={!activeView || database.default_view_id === activeView.id}
                      onSelect={() => {
                        if (!activeView) return;
                        void persistViews(views, activeView.id, activeView.id).then((res) => {
                          if (res.ok) onNotify(t("database.defaultViewSetToast"));
                        });
                      }}
                    >
                      {t("database.setAsDefault")}
                    </Menu.Item>
                    <Menu.Separator className="sep" />
                    <Menu.Item
                      className="it del"
                      disabled={views.length <= 1 || !activeView}
                      onSelect={() => {
                        if (!activeView) return;
                        setConfirmError(null);
                        setConfirm({ kind: "deleteView", viewId: activeView.id });
                      }}
                    >
                      {t("database.deleteView")}
                    </Menu.Item>
                  </Menu.Content>
                </Menu.Portal>
              </Menu.Root>
            </div>
          )}
        </div>
        <div className="db-toolbar db-toolbar-actions">
          <div className="db-search-wrap">
            <input
              className="db-filter-input"
              type="search"
              aria-label={t("database.searchLabel")}
              placeholder={t("database.searchPlaceholder")}
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              onCompositionStart={() => setSearchComposing(true)}
              onCompositionEnd={(e) => {
                setSearchComposing(false);
                setSearchInput((e.target as HTMLInputElement).value);
              }}
            />
          </div>
          <button
            type="button"
            className={"btn line" + (openPanel === "filters" ? " active" : "")}
            aria-expanded={openPanel === "filters"}
            onClick={() => setOpenPanel((p) => (p === "filters" ? "none" : "filters"))}
          >
            {t("database.filtersLabel")}
            {(activeView?.filters.length ?? 0) > 0 ? ` (${activeView?.filters.length})` : ""}
          </button>
          <button
            type="button"
            className={"btn line" + (openPanel === "sorts" ? " active" : "")}
            aria-expanded={openPanel === "sorts"}
            onClick={() => setOpenPanel((p) => (p === "sorts" ? "none" : "sorts"))}
          >
            {t("database.sortsLabel")}
            {(activeView?.sorts.length ?? 0) > 0 ? ` (${activeView?.sorts.length})` : ""}
          </button>
          <button
            type="button"
            className={"btn line" + (openPanel === "group" ? " active" : "")}
            aria-expanded={openPanel === "group"}
            onClick={() => setOpenPanel((p) => (p === "group" ? "none" : "group"))}
          >
            {t("database.groupLabel")}
          </button>
          <button
            type="button"
            className={"btn line" + (openPanel === "columns" ? " active" : "")}
            aria-expanded={openPanel === "columns"}
            onClick={() => setOpenPanel((p) => (p === "columns" ? "none" : "columns"))}
          >
            {t("database.columnsLabel")}
          </button>
          {canEdit && (
            <>
              <button
                type="button"
                className="btn line db-link-docs-btn"
                onClick={() => setLinkDocsOpen(true)}
              >
                {t("database.linkDocuments")}
              </button>
              <button
                type="button"
                className="btn line db-manage-props-btn"
                onClick={() => setPropManagerOpen(true)}
              >
                + {t("database.addProperty")}
              </button>
              <button type="button" className="btn pri" onClick={() => void addRow()}>
                + {t("database.newRow")}
              </button>
            </>
          )}
        </div>
        {openPanel !== "none" && (
          <div className="db-builder-panel">
            {openPanel === "filters" && (
              <div className="db-filters-builder">
                <div className="db-builder-head">
                  <b>{t("database.filtersLabel")}</b>
                  <div
                    className="db-match-toggle"
                    role="group"
                    aria-label={t("database.filterMatchLabel")}
                  >
                    <button
                      type="button"
                      className={"btn line" + (filterMatch === "and" ? " active" : "")}
                      aria-pressed={filterMatch === "and"}
                      onClick={() => {
                        updateActiveView((view) => ({ ...view, filter_match: "and" }));
                        setPage(1);
                      }}
                    >
                      {t("database.filterMatchAnd")}
                    </button>
                    <button
                      type="button"
                      className={"btn line" + (filterMatch === "or" ? " active" : "")}
                      aria-pressed={filterMatch === "or"}
                      onClick={() => {
                        updateActiveView((view) => ({ ...view, filter_match: "or" }));
                        setPage(1);
                      }}
                    >
                      {t("database.filterMatchOr")}
                    </button>
                  </div>
                </div>
                {(activeView?.filters ?? []).map((clause, index) => {
                  const refKey = fieldRefKey(clause.field);
                  const type = fieldType(clause.field);
                  const ops = FILTER_OPS_BY_TYPE[type] ?? FILTER_OPS_BY_TYPE.text;
                  return (
                    <div key={index} className="db-filter-row">
                      <select
                        className="field"
                        aria-label={t("database.filterField")}
                        value={refKey}
                        onChange={(e) => {
                          const ref = parseFieldRefKey(e.target.value);
                          if (!ref) return;
                          const nextType = fieldType(ref);
                          const op = (FILTER_OPS_BY_TYPE[nextType] ?? FILTER_OPS_BY_TYPE.text)[0];
                          changeFilterClause(index, {
                            field: ref,
                            op,
                            value: op === "is_empty" || op === "is_not_empty" ? null : "",
                          });
                        }}
                      >
                        {fieldOptions().map((field) => (
                          <option key={field.key} value={field.key}>
                            {field.label}
                          </option>
                        ))}
                      </select>
                      <select
                        className="field"
                        aria-label={t("database.filterOperator")}
                        value={clause.op}
                        onChange={(e) => {
                          const op = e.target.value as DatabaseFilterOp;
                          changeFilterClause(index, {
                            ...clause,
                            op,
                            value:
                              op === "is_empty" || op === "is_not_empty"
                                ? null
                                : op === "between"
                                  ? ["", ""]
                                  : op === "in" || op === "any" || op === "all"
                                    ? []
                                    : "",
                          });
                        }}
                      >
                        {ops.map((op) => (
                          <option key={op} value={op}>
                            {t(`database.ops.${op}`)}
                          </option>
                        ))}
                      </select>
                      {filterValueInput(clause, (value) =>
                        changeFilterClause(index, { ...clause, value }),
                      )}
                      <button
                        type="button"
                        className="btn icon"
                        aria-label={t("database.removeFilter")}
                        onClick={() => removeFilterClause(index)}
                      >
                        <Icon name="x" />
                      </button>
                    </div>
                  );
                })}
                <button
                  type="button"
                  className="btn line"
                  disabled={(activeView?.filters.length ?? 0) >= 12}
                  onClick={addFilterClause}
                >
                  + {t("database.addFilter")}
                </button>
              </div>
            )}
            {openPanel === "sorts" && (
              <div className="db-sorts-builder">
                <div className="db-builder-head">
                  <b>{t("database.sortsLabel")}</b>
                </div>
                {(activeView?.sorts ?? []).map((sort, index) => (
                  <div key={index} className="db-sort-row">
                    <select
                      className="field"
                      aria-label={t("database.sortField")}
                      value={fieldRefKey(sort.field)}
                      onChange={(e) => {
                        const ref = parseFieldRefKey(e.target.value);
                        if (ref) changeSort(index, { ...sort, field: ref });
                      }}
                    >
                      {fieldOptions().map((field) => (
                        <option key={field.key} value={field.key}>
                          {field.label}
                        </option>
                      ))}
                    </select>
                    <select
                      className="field"
                      aria-label={t("database.sortDirection")}
                      value={sort.direction}
                      onChange={(e) =>
                        changeSort(index, {
                          ...sort,
                          direction: e.target.value as "asc" | "desc",
                        })
                      }
                    >
                      <option value="asc">{t("database.sortAsc")}</option>
                      <option value="desc">{t("database.sortDesc")}</option>
                    </select>
                    <button
                      type="button"
                      className="btn icon"
                      aria-label={t("database.sortMoveUp")}
                      disabled={index === 0}
                      onClick={() => moveSort(index, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="btn icon"
                      aria-label={t("database.sortMoveDown")}
                      disabled={index === (activeView?.sorts.length ?? 0) - 1}
                      onClick={() => moveSort(index, 1)}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="btn icon"
                      aria-label={t("database.removeSort")}
                      onClick={() => removeSort(index)}
                    >
                      <Icon name="x" />
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  className="btn line"
                  disabled={(activeView?.sorts.length ?? 0) >= 3}
                  onClick={addSort}
                >
                  + {t("database.addSort")}
                </button>
              </div>
            )}
            {openPanel === "group" && (
              <div className="db-group-builder">
                <label className="agent-field-label">
                  <span>{t("database.groupLabel")}</span>
                  <select
                    className="field"
                    aria-label={t("database.groupLabel")}
                    value={
                      activeKind === "board"
                        ? (boardGroupProp?.id ?? "")
                        : (activeView?.group_by ?? "")
                    }
                    onChange={(e) => changeGroupBy(e.target.value)}
                  >
                    <option value="">{t("database.groupNone")}</option>
                    {(activeKind === "board" ? defaultGroupSelectable : boardCandidates).map(
                      (p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ),
                    )}
                  </select>
                </label>
              </div>
            )}
            {openPanel === "columns" && (
              <div className="db-columns-builder">
                <b>{t("database.columnsLabel")}</b>
                <div className="db-columns-list">
                  {properties.map((p) => {
                    const checked = activeView?.visible_properties.includes(p.id) ?? true;
                    return (
                      <label key={p.id} className="db-check-inline">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => toggleVisibleProp(p.id, e.target.checked)}
                        />
                        <span>{p.name}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}
        <div className="db-query-summary">
          <span className="db-query-counts" aria-live="polite">
            {t("database.resultCount", { matched: matchedCount, total: rowCount })}
          </span>
          {(page > 1 || queryResult?.has_more) && (
            <span className="db-pagination">
              <button
                type="button"
                className="btn line"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                {t("database.previousPage")}
              </button>
              <span className="db-page-number">{t("database.pageNumber", { page })}</span>
              <button
                type="button"
                className="btn line"
                disabled={!queryResult?.has_more}
                onClick={() => setPage((p) => p + 1)}
              >
                {t("database.nextPage")}
              </button>
            </span>
          )}
          {queryState === "loading" && queryResult && (
            <span className="db-query-loading" role="status">
              {t("database.loading")}
            </span>
          )}
        </div>
      </header>

      {hiddenRow && (
        <div className="db-hidden-row-notice" role="status">
          <span>{t("database.hiddenByFilters")}</span>
          <button type="button" className="btn line" onClick={resetFilters}>
            {t("database.resetFilters")}
          </button>
        </div>
      )}

      <div className="db-canvas">
        <Tabs.Content className="db-tabs-content" value={activeView?.id ?? ""}>
          {showLoading && (
            <div className="db-state db-state-loading" role="status">
              {t("database.loading")}
            </div>
          )}
          {showError && (
            <div className="db-state db-state-error" role="alert">
              <b>{t("database.loadFailed")}</b>
              <span>{queryError}</span>
              <button
                type="button"
                className="btn line"
                onClick={() => {
                  setQueryState("loading");
                  setQueryNonce((n) => n + 1);
                }}
              >
                {t("database.retry")}
              </button>
            </div>
          )}
          {showEmpty && (
            <div className="db-state db-state-empty">
              <b>{emptyTitle}</b>
              <span>{emptyHint}</span>
              {canEdit ? (
                <button type="button" className="btn pri" onClick={() => void addRow({})}>
                  + {t("database.newRow")}
                </button>
              ) : (
                <span className="db-readonly-note">{t("database.readOnlyNotice")}</span>
              )}
            </div>
          )}
          {showNoMatch && (
            <div className="db-state db-state-nomatch">
              <b>{t("database.noMatches")}</b>
              <span>{t("database.noMatchesHint")}</span>
              <button type="button" className="btn line" onClick={resetFilters}>
                {t("database.resetFilters")}
              </button>
            </div>
          )}
          {displayReady && !showEmpty && !showNoMatch && activeKind === "table" && (
            <div className="db-table-wrap">
              <table className="db-table">
                <colgroup>
                  {["title", ...visibleProps.map((p) => p.id)].map((pid) => (
                    <col
                      key={pid}
                      style={{
                        width: `${ownRecordValue(activeView?.widths, pid) ?? defaultColumnWidth(pid)}px`,
                      }}
                    />
                  ))}
                  <col style={{ width: "76px" }} />
                </colgroup>
                <thead>
                  <tr>
                    <th className="db-col-title">
                      <span className="db-th-inner">
                        {t("database.colTitle")}
                        <ColumnResizer
                          propId="title"
                          width={activeView?.widths.title ?? defaultColumnWidth("title")}
                          label={t("database.colTitle")}
                          onResize={setColumnWidth}
                        />
                      </span>
                    </th>
                    {visibleProps.map((p) => (
                      <th key={p.id} data-prop={p.id}>
                        <span className="db-th-inner">
                          {p.name}
                          <ColumnResizer
                            propId={p.id}
                            width={
                              ownRecordValue(activeView?.widths, p.id) ?? defaultColumnWidth(p.id)
                            }
                            label={p.name}
                            onResize={setColumnWidth}
                          />
                        </span>
                      </th>
                    ))}
                    <th className="db-col-act" />
                  </tr>
                </thead>
                <tbody>
                  {liveRows.map((row) => (
                    <tr
                      key={row.id}
                      data-row-id={row.id}
                      onClick={(e) => {
                        if (
                          (e.target as HTMLElement).closest(
                            "input,select,button,textarea,a,label,[role=menu]",
                          )
                        ) {
                          return;
                        }
                        openInspector(row);
                      }}
                    >
                      <td className="db-cell-title">
                        <div className="db-title-cell-inner">
                          <span className="page-emoji">
                            <ContentIcon value={databaseIcon(row.icon)} />
                          </span>
                          {canEdit ? (
                            <TitleEditor
                              row={row}
                              canEdit={canEdit}
                              hasConflict={conflict !== null}
                              resetToken={resetToken}
                              getOriginRev={walkRowAckChain}
                              getOriginDbRev={() => latestRef.current.rev}
                              getOriginPreconditions={captureOriginPreconditions}
                              onCommit={updateTitle}
                              onQueueDelta={updateEditorQueueCount}
                              onRowAckSubscribe={subscribeRowAck}
                            />
                          ) : (
                            <span className="db-cell-readonly">{row.title}</span>
                          )}
                        </div>
                      </td>
                      {visibleProps.map((p) => (
                        <td key={p.id}>
                          {canEdit ? (
                            <CellEditor
                              row={row}
                              prop={p}
                              canEdit={canEdit}
                              hasConflict={conflict !== null}
                              resetToken={resetToken}
                              pending={pendingCells.has(`${row.id}:${p.id}`)}
                              acknowledgedCell={acknowledgedCells.get(`${row.id}:${p.id}`) ?? null}
                              getOriginRev={walkRowAckChain}
                              getOriginDbRev={() => latestRef.current.rev}
                              getOriginPreconditions={captureOriginPreconditions}
                              onCommit={updateCell}
                              onQueueDelta={updateEditorQueueCount}
                              onRowAckSubscribe={subscribeRowAck}
                            />
                          ) : (
                            <PropValueDisplay prop={p} value={ownValue(row.values, p.id)} />
                          )}
                        </td>
                      ))}
                      <td className="db-col-act">
                        <div className="db-row-actions">
                          <button
                            type="button"
                            className="db-row-open-btn"
                            aria-label={t("database.openInspector")}
                            onClick={(e) => {
                              e.stopPropagation();
                              openInspector(row);
                            }}
                          >
                            <Icon name="open" />
                          </button>
                          <RowMenu {...rowMenuProps(row)} />
                        </div>
                      </td>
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

          {displayReady && !showEmpty && !showNoMatch && activeKind === "board" && (
            <div className="db-board-wrap">
              <div className="db-board-toolbar">
                <label className="db-board-group">
                  <span>{t("database.groupLabel")}</span>
                  <select
                    className="field"
                    aria-label={t("database.boardGroupLabel")}
                    value={boardGroupProp?.id ?? ""}
                    onChange={(e) => changeGroupBy(e.target.value)}
                  >
                    {defaultGroupSelectable.length === 0 && (
                      <option value="">{t("database.groupNone")}</option>
                    )}
                    {defaultGroupSelectable.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {!boardGroupProp ? (
                <p className="db-state-note">{t("database.boardNeedsSelect")}</p>
              ) : (
                <div className="db-board">
                  {boardColumns.map((col) => (
                    <section
                      key={col.key === null ? "__empty__" : String(col.key)}
                      className={
                        "db-board-col" +
                        (col.unknown ? " db-board-unknown" : "") +
                        (col.key === null ? " db-board-empty" : "")
                      }
                      data-column={
                        col.unknown ? "unknown" : col.key === null ? "empty" : String(col.key)
                      }
                      onDragOver={(e) => {
                        if (!canEdit || col.unknown || !boardGroupProp || conflict !== null) return;
                        if (!Array.from(e.dataTransfer.types || []).includes(BOARD_DRAG_TYPE))
                          return;
                        e.preventDefault();
                        e.dataTransfer.dropEffect = "move";
                      }}
                      onDrop={(e) => {
                        if (!canEdit || col.unknown || !boardGroupProp || conflict !== null) return;
                        if (!Array.from(e.dataTransfer.types || []).includes(BOARD_DRAG_TYPE))
                          return;
                        e.preventDefault();
                        const rowId = e.dataTransfer.getData(BOARD_DRAG_TYPE);
                        const drag = boardDragRef.current;
                        boardDragRef.current = null;
                        if (!rowId || !drag || drag.rowId !== rowId) return;
                        const row = liveRows.find((r) => r.id === rowId);
                        if (!row) return;
                        void moveBoardRow(row, col.key, {
                          expectedRev: drag.rowRev,
                          expectedDbRev: drag.dbRev,
                        });
                      }}
                    >
                      <header className="db-board-col-head">
                        <span className={`db-pill color-${col.color}`}>{col.label}</span>
                        <span className="nav-count">
                          {col.total > col.items.length
                            ? t("database.shownOfTotal", {
                                shown: col.items.length,
                                total: col.total,
                              })
                            : col.items.length}
                        </span>
                      </header>
                      <div className="db-board-cards">
                        {col.items.map((row) => {
                          const groupRaw = ownValue(row.values, boardGroupProp.id);
                          const currentLane =
                            boardGroupProp.type === "checkbox"
                              ? typeof groupRaw === "boolean"
                                ? groupRaw
                                  ? "true"
                                  : "false"
                                : ""
                              : typeof groupRaw === "string"
                                ? groupRaw
                                : "";
                          const laneOptions = boardColumns
                            .filter((lane) => !lane.unknown)
                            .map((lane) => ({
                              value:
                                lane.key === null
                                  ? ""
                                  : boardGroupProp.type === "checkbox"
                                    ? lane.key === true
                                      ? "true"
                                      : "false"
                                    : String(lane.key),
                              label: lane.label,
                            }));
                          const hasCurrentLane = laneOptions.some(
                            (option) => option.value === currentLane,
                          );
                          return (
                            <article
                              key={row.id}
                              className="db-card"
                              draggable={canEdit && conflict === null}
                              data-row-id={row.id}
                              onDragStart={(e) => {
                                if (!canEdit || conflict !== null) {
                                  e.preventDefault();
                                  return;
                                }
                                e.dataTransfer.effectAllowed = "move";
                                e.dataTransfer.setData(BOARD_DRAG_TYPE, row.id);
                                boardDragRef.current = {
                                  rowId: row.id,
                                  rowRev: row.rev,
                                  dbRev: database.rev,
                                };
                              }}
                              onDragEnd={() => {
                                boardDragRef.current = null;
                              }}
                              onClick={() => openInspector(row)}
                            >
                              <div className="db-card-title-row">
                                {row.note_id ? (
                                  <a
                                    className="db-card-title"
                                    href={`/?workspace=${encodeURIComponent(workspaceId)}&note=${encodeURIComponent(row.note_id)}`}
                                    draggable={false}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      if (
                                        e.metaKey ||
                                        e.ctrlKey ||
                                        e.shiftKey ||
                                        e.altKey ||
                                        e.button !== 0
                                      ) {
                                        return;
                                      }
                                      e.preventDefault();
                                      void openLinkedPage(row);
                                    }}
                                    onDragStart={(e) => e.stopPropagation()}
                                  >
                                    <ContentIcon value={databaseIcon(row.icon)} />
                                    <b>{row.title}</b>
                                  </a>
                                ) : (
                                  <span className="db-card-title">
                                    <ContentIcon value={databaseIcon(row.icon)} />
                                    <b>{row.title}</b>
                                  </span>
                                )}
                                <div
                                  className="db-row-actions"
                                  onDragStart={(e) => e.stopPropagation()}
                                >
                                  <button
                                    type="button"
                                    className="db-row-open-btn db-card-details-btn"
                                    aria-label={t("database.openInspector")}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      openInspector(row);
                                    }}
                                    onPointerDown={(e) => e.stopPropagation()}
                                    onDragStart={(e) => e.stopPropagation()}
                                  >
                                    <Icon name="open" />
                                  </button>
                                  <RowMenu {...rowMenuProps(row)} />
                                </div>
                              </div>
                              <div className="db-card-props">{renderRowCardProps(row, true)}</div>
                              {canEdit && (
                                <select
                                  className="field db-card-move"
                                  aria-label={t("database.moveToColumn")}
                                  value={currentLane}
                                  disabled={
                                    conflict !== null ||
                                    pendingCells.has(`${row.id}:${boardGroupProp.id}`)
                                  }
                                  draggable={false}
                                  onClick={(e) => e.stopPropagation()}
                                  onPointerDown={(e) => e.stopPropagation()}
                                  onDragStart={(e) => e.stopPropagation()}
                                  onChange={(e) => {
                                    const value = e.target.value;
                                    let next: string | boolean | null = null;
                                    if (value !== "") {
                                      next =
                                        boardGroupProp.type === "checkbox"
                                          ? value === "true"
                                          : value;
                                    }
                                    void moveBoardRow(row, next);
                                  }}
                                >
                                  {!hasCurrentLane && currentLane !== "" && (
                                    <option value={currentLane} disabled>
                                      {String(groupRaw)}
                                    </option>
                                  )}
                                  {laneOptions.map((option) => (
                                    <option key={option.value} value={option.value}>
                                      {option.label}
                                    </option>
                                  ))}
                                </select>
                              )}
                            </article>
                          );
                        })}
                        {canEdit && !col.unknown && (
                          <BoardQuickAdd
                            key={`quick-${col.key === null ? "__empty__" : `${typeof col.key}-${String(col.key)}`}`}
                            label={col.label}
                            disabled={conflict !== null}
                            onAdd={(title) =>
                              addRow(
                                col.key === null ? {} : { [boardGroupProp.id]: col.key },
                                title,
                              )
                            }
                          />
                        )}
                      </div>
                    </section>
                  ))}
                </div>
              )}
            </div>
          )}

          {displayReady && !showEmpty && !showNoMatch && activeKind === "gallery" && (
            <div className="db-gallery">
              {liveRows.map((row) => {
                const bg = coverCssFor(row.cover);
                return (
                  <article
                    key={row.id}
                    className="db-gallery-card"
                    role="button"
                    tabIndex={0}
                    data-row-id={row.id}
                    onClick={() => openInspector(row)}
                    onKeyDown={(e) => openRowOnKey(e, row)}
                  >
                    <div className="db-gallery-cover" style={bg ? { background: bg } : undefined}>
                      <span className="db-gallery-emoji">
                        <ContentIcon value={databaseIcon(row.icon)} />
                      </span>
                      <RowMenu {...rowMenuProps(row)} />
                    </div>
                    <div className="db-gallery-body">
                      <b>{row.title}</b>
                      <div className="db-card-props">{renderRowCardProps(row)}</div>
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

          {displayReady && !showEmpty && !showNoMatch && activeKind === "list" && (
            <ul className="db-list">
              {liveRows.map((row) => (
                <li
                  key={row.id}
                  className="db-list-row"
                  role="button"
                  tabIndex={0}
                  data-row-id={row.id}
                  onClick={() => openInspector(row)}
                  onKeyDown={(e) => openRowOnKey(e, row)}
                >
                  <span className="page-emoji">
                    <ContentIcon value={databaseIcon(row.icon)} />
                  </span>
                  <b className="db-list-title">{row.title}</b>
                  <div className="db-list-meta">{renderRowCardProps(row)}</div>
                  <RowMenu {...rowMenuProps(row)} />
                </li>
              ))}
              {canEdit && (
                <li className="db-list-add">
                  <button type="button" className="db-table-add-row" onClick={() => void addRow()}>
                    + {t("database.newRow")}
                  </button>
                </li>
              )}
            </ul>
          )}

          {displayReady && activeKind === "calendar" && renderCalendar()}
        </Tabs.Content>
      </div>

      {/* Property & option manager */}
      <PropertyManagerDialog
        open={propManagerOpen}
        onOpenChange={setPropManagerOpen}
        properties={properties}
        schemaRev={database.rev}
        schemaContentRev={database.content_rev}
        api={api}
        onSave={saveProperties}
        onReloadSnapshot={async () => {
          try {
            const fresh = await onReload(database.id, detail.page);
            if (fresh) {
              canonicalPropsRef.current = fresh.database.properties;
              applyFresh(fresh);
              return {
                properties: clonePropertyList(fresh.database.properties),
                rev: fresh.database.rev,
                content_rev: fresh.database.content_rev,
              };
            }
          } catch {}
          return null;
        }}
        onCatalogChanged={async () => {
          try {
            const fresh = await onReload(database.id, detail.page);
            if (fresh) {
              canonicalPropsRef.current = fresh.database.properties;
              applyFresh(fresh);
              setQueryNonce((n) => n + 1);
              return {
                properties: clonePropertyList(fresh.database.properties),
                rev: fresh.database.rev,
                content_rev: fresh.database.content_rev,
              };
            }
          } catch {}
          setQueryNonce((n) => n + 1);
          return null;
        }}
        onNotify={onNotify}
      />

      <LinkDocumentsDialog
        open={linkDocsOpen}
        onOpenChange={setLinkDocsOpen}
        api={api}
        databaseId={database.id}
        onAttach={attachNotes}
      />

      {/* Confirmations */}
      <ConfirmDialog
        open={!!confirm}
        title={
          confirm?.kind === "deleteDatabase"
            ? t("database.deleteDatabase")
            : confirm?.kind === "deleteRow"
              ? confirm.linked
                ? t("database.detachRow")
                : t("database.deleteRow")
              : t("database.deleteView")
        }
        body={
          confirm?.kind === "deleteDatabase"
            ? t("database.confirmDelete")
            : confirm?.kind === "deleteRow"
              ? confirm.linked
                ? `${t("database.confirmDetachRow")} ${t("database.detachRowNote")}`
                : `${t("database.confirmDeleteRow")} ${t("database.deleteRowUnlinkedNote")}`
              : t("database.confirmDeleteView")
        }
        confirmLabel={
          confirm?.kind === "deleteDatabase"
            ? t("database.deleteDatabase")
            : confirm?.kind === "deleteRow"
              ? confirm.linked
                ? t("database.detachRow")
                : t("database.deleteRow")
              : t("database.deleteView")
        }
        error={confirmError}
        busy={confirmBusy}
        onCancel={() => {
          if (!confirmBusy) {
            setConfirm(null);
            setConfirmError(null);
          }
        }}
        onConfirm={() => void confirmAction()}
      />
      {/* View dialog */}
      <Dialog.Root
        open={!!viewDialog}
        onOpenChange={(next) => {
          if (!next) setViewDialog(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="radix-overlay" />
          <Dialog.Content className="radix-content dlg db-view-dlg">
            <Dialog.Title className="db-sheet-title">
              {viewDialog?.mode === "new"
                ? t("database.saveAsNewView")
                : viewDialog?.mode === "duplicate"
                  ? t("database.duplicateView")
                  : t("database.renameView")}
            </Dialog.Title>
            <Dialog.Description className="db-sheet-desc">
              {t("database.viewDialogDescription")}
            </Dialog.Description>
            {viewDialog && (
              <form
                className="db-view-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitViewDialog();
                }}
              >
                <label className="agent-field-label">
                  <span>{t("database.viewNameLabel")}</span>
                  <input
                    className="field"
                    aria-label={t("database.viewNameLabel")}
                    value={viewDialog.name}
                    onChange={(e) =>
                      setViewDialog((prev) => (prev ? { ...prev, name: e.target.value } : prev))
                    }
                    onCompositionStart={titleIme.onCompositionStart}
                    onCompositionEnd={titleIme.onCompositionEnd}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && titleIme.enterBlocked(e)) e.preventDefault();
                    }}
                  />
                </label>
                {viewDialog.mode === "new" && (
                  <>
                    <label className="agent-field-label">
                      <span>{t("database.viewKindLabel")}</span>
                      <select
                        className="field"
                        aria-label={t("database.viewKindLabel")}
                        value={viewDialog.kind}
                        onChange={(e) => {
                          const kind = e.target.value as DatabaseViewKind;
                          setViewDialog((prev) =>
                            prev && prev.mode === "new"
                              ? {
                                  ...prev,
                                  kind,
                                  datePropertyId:
                                    kind === "calendar"
                                      ? prev.datePropertyId || dateProps[0]?.id || ""
                                      : prev.datePropertyId,
                                }
                              : prev,
                          );
                        }}
                      >
                        {(["table", "board", "gallery", "list", "calendar"] as const).map(
                          (kind) => (
                            <option key={kind} value={kind}>
                              {t(`database.viewNames.${kind}`)}
                            </option>
                          ),
                        )}
                      </select>
                    </label>
                    {viewDialog.kind === "calendar" && (
                      <label className="agent-field-label">
                        <span>{t("database.datePropertyLabel")}</span>
                        <select
                          className="field"
                          aria-label={t("database.datePropertyLabel")}
                          value={viewDialog.datePropertyId}
                          onChange={(e) =>
                            setViewDialog((prev) =>
                              prev && prev.mode === "new"
                                ? { ...prev, datePropertyId: e.target.value }
                                : prev,
                            )
                          }
                        >
                          <option value="">{t("database.noDateProperty")}</option>
                          {dateProps.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </>
                )}
                {viewDialogError && (
                  <div className="db-inline-error" role="alert">
                    {viewDialogError}
                  </div>
                )}
                <div className="db-confirm-actions">
                  <button type="button" className="btn line" onClick={() => setViewDialog(null)}>
                    {t("common.cancel")}
                  </button>
                  <button type="submit" className="btn pri">
                    {t("common.save")}
                  </button>
                </div>
              </form>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Row inspector */}
      <Dialog.Root
        open={!!inspectorRowId}
        onOpenChange={(next) => {
          if (!next) closeInspector();
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="radix-overlay" />
          <Dialog.Content className="radix-content db-inspector" data-row-id={inspectorRowId ?? ""}>
            <div className="db-inspector-head">
              <Dialog.Title className="db-sheet-title">{t("database.inspectorTitle")}</Dialog.Title>
              <button
                type="button"
                className="btn icon"
                aria-label={t("database.closeInspector")}
                onClick={closeInspector}
              >
                <Icon name="x" />
              </button>
            </div>
            <Dialog.Description className="db-sheet-desc">
              {t("database.inspectorDescription")}
            </Dialog.Description>
            {effectiveInspectorRow && (
              <div className="db-inspector-body">
                {canEdit ? (
                  <div className="db-inspector-icon-cover">
                    <IconPickerMenu
                      icon={
                        databaseIcon(effectiveInspectorRow.icon).startsWith("e:")
                          ? databaseIcon(effectiveInspectorRow.icon).slice(2)
                          : databaseIcon(effectiveInspectorRow.icon)
                      }
                      onSelect={(next) => {
                        const value = databaseIcon(next) === next ? next : `e:${next}`;
                        void updateMetaValue(effectiveInspectorRow, { icon: value });
                      }}
                      trigger={
                        <button
                          type="button"
                          className="db-inspector-icon"
                          aria-label={t("database.iconLabel")}
                        >
                          <ContentIcon value={databaseIcon(effectiveInspectorRow.icon)} />
                        </button>
                      }
                    />
                  </div>
                ) : (
                  <span className="db-inspector-icon">
                    <ContentIcon value={databaseIcon(effectiveInspectorRow.icon)} />
                  </span>
                )}
                {canEdit && (
                  <div className="db-cover-editor">
                    <span className="db-field-caption">{t("database.coverLabel")}</span>
                    <div className="db-cover-choices">
                      {COVER_PRESETS.map((preset) => (
                        <button
                          key={preset.id}
                          type="button"
                          className={
                            "cover-swatch" +
                            (effectiveInspectorRow.cover === preset.id ? " active" : "")
                          }
                          style={{ background: preset.bg }}
                          aria-label={preset.id}
                          onClick={() =>
                            void updateMetaValue(effectiveInspectorRow, { cover: preset.id })
                          }
                        />
                      ))}
                      <button
                        type="button"
                        className="btn line"
                        onClick={() => void updateMetaValue(effectiveInspectorRow, { cover: "" })}
                      >
                        {t("database.removeCover")}
                      </button>
                    </div>
                  </div>
                )}
                <div className="db-inspector-fields">
                  <label className="db-inspector-field">
                    <span className="db-field-caption">{t("database.colTitle")}</span>
                    {canEdit ? (
                      <TitleEditor
                        row={effectiveInspectorRow}
                        canEdit={canEdit}
                        hasConflict={conflict !== null}
                        resetToken={resetToken}
                        getOriginRev={walkRowAckChain}
                        getOriginDbRev={() => latestRef.current.rev}
                        getOriginPreconditions={captureOriginPreconditions}
                        onCommit={updateTitle}
                        onQueueDelta={updateEditorQueueCount}
                        onRowAckSubscribe={subscribeRowAck}
                        registry={pendingCommits}
                        commitKey={`${effectiveInspectorRow.id}:inspector:title`}
                        onDraftChange={setInspectorTitle}
                        className="field db-inspector-title-input"
                      />
                    ) : (
                      <span className="db-inspector-value">{effectiveInspectorRow.title}</span>
                    )}
                  </label>
                  {properties.map((prop) => (
                    <div key={prop.id} className="db-inspector-field">
                      <span className="db-field-caption">{prop.name}</span>
                      {canEdit ? (
                        <CellEditor
                          row={effectiveInspectorRow}
                          prop={prop}
                          canEdit={canEdit}
                          hasConflict={conflict !== null}
                          resetToken={resetToken}
                          pending={pendingCells.has(`${effectiveInspectorRow.id}:${prop.id}`)}
                          acknowledgedCell={
                            acknowledgedCells.get(`${effectiveInspectorRow.id}:${prop.id}`) ?? null
                          }
                          getOriginRev={walkRowAckChain}
                          getOriginDbRev={() => latestRef.current.rev}
                          getOriginPreconditions={captureOriginPreconditions}
                          onCommit={updateCell}
                          onQueueDelta={updateEditorQueueCount}
                          onRowAckSubscribe={subscribeRowAck}
                          registry={pendingCommits}
                          commitKey={`${effectiveInspectorRow.id}:inspector:${prop.id}`}
                        />
                      ) : (
                        <span className="db-inspector-value">
                          <PropValueDisplay
                            prop={prop}
                            value={ownValue(effectiveInspectorRow.values, prop.id)}
                          />
                        </span>
                      )}
                    </div>
                  ))}
                </div>
                <div className="db-inspector-link">
                  <div
                    className="db-link-status"
                    data-link-status={getLinkStatus(effectiveInspectorRow)}
                  >
                    <span className="db-field-caption">{t("database.linkStatusLabel")}</span>
                    <b>
                      {getLinkStatus(effectiveInspectorRow) === "available"
                        ? t("database.linkAvailable")
                        : getLinkStatus(effectiveInspectorRow) === "unavailable"
                          ? t("database.linkUnavailable")
                          : t("database.linkNone")}
                    </b>
                  </div>
                  {getLinkStatus(effectiveInspectorRow) === "available" && (
                    <button
                      type="button"
                      className="btn pri"
                      disabled={openPageBusy || createPageBusy || conflict !== null}
                      onClick={() => void openLinkedPage(effectiveInspectorRow)}
                    >
                      {t("database.openLinkedPage")}
                    </button>
                  )}
                  {canEdit &&
                    !effectiveInspectorRow.note_id &&
                    getLinkStatus(effectiveInspectorRow) === "none" && (
                      <>
                        <button
                          type="button"
                          className="btn line db-create-page-btn"
                          disabled={
                            !titleCheck.ok || createPageBusy || openPageBusy || conflict !== null
                          }
                          onClick={() => void createLinkedPage(effectiveInspectorRow)}
                        >
                          {t("database.createWikiPage")}
                        </button>
                        <span className="db-create-page-hint">
                          {t("database.createWikiPageHint")}
                        </span>
                        {titleErrorMessage && (
                          <span className="db-title-warning" role="alert">
                            {titleErrorMessage}
                          </span>
                        )}
                      </>
                    )}
                  {pageFeedback?.rowId === effectiveInspectorRow.id && (
                    <div
                      className={pageFeedback.warning ? "db-link-warning" : "db-inline-error"}
                      role="alert"
                    >
                      {pageFeedback.message}
                    </div>
                  )}
                </div>
              </div>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </Tabs.Root>
  );
}
