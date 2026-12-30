import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Dialog from "@radix-ui/react-dialog";
import * as Menu from "@radix-ui/react-dropdown-menu";
import * as Tabs from "@radix-ui/react-tabs";
import type {
  AttachNotesResponse,
  DatabaseDetail,
  DatabaseOptionColor,
  DatabasePropertyType,
  DatabaseSummary,
  NotePropertiesResponse,
  NotePropertiesUpdateResponse,
  WikiClient,
  WorkspacePropertyDefinition,
} from "../contracts/wiki";
import { ContentIcon, databaseIcon } from "./content-icon";
import { errorMessage, isComposing } from "./events";
import {
  MAX_MULTI_SELECT,
  MAX_OPTION_VALUE,
  MAX_PROPERTY_NAME,
  MAX_SELECT_OPTIONS,
  collisionFreePropertyId,
  isSafeHttpUrl,
  isValidDateString,
  isValidPropertyId,
  newSyncSender,
  propertyIdBase,
  publishWorkspaceSync,
  subscribeWorkspaceSync,
  validatePropertyName,
  validatePropertyOptionValue,
} from "./database-model";

const PROP_TYPES: DatabasePropertyType[] = [
  "text",
  "select",
  "multi_select",
  "number",
  "date",
  "checkbox",
  "url",
];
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

type FetchMode = "foreground" | "background";
type Token = { workspaceId: string; noteId: string; clearEpoch: number; gen: number };
type DraftEntry = {
  value: unknown;
  gen: number;
  expectedRev: number;
  originalValue: unknown;
  hasOriginal: boolean;
};
type ConflictState = {
  propId: string;
  localValue: unknown;
  serverValue: unknown;
  serverRev: number;
  submittedGen: number;
};

function errorStatus(error: unknown): number {
  return error && typeof error === "object" && "status" in error
    ? Number((error as { status?: number }).status)
    : 0;
}
function rawError(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "");
}
function ownValue(record: Record<string, unknown> | undefined, key: string): unknown {
  if (!record || !Object.prototype.hasOwnProperty.call(record, key)) return undefined;
  return record[key];
}
function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => Object.is(item, b[index]));
  }
  return false;
}
function mergeOptions(
  existing: WorkspacePropertyDefinition,
  incoming: WorkspacePropertyDefinition,
): WorkspacePropertyDefinition {
  if (
    (existing.type !== "select" && existing.type !== "multi_select") ||
    existing.type !== incoming.type ||
    !Array.isArray(incoming.options)
  ) {
    return existing;
  }
  const seen = new Set((existing.options ?? []).map((o) => o.value));
  const merged = [...(existing.options ?? [])];
  for (const opt of incoming.options) {
    if (!seen.has(opt.value)) {
      seen.add(opt.value);
      merged.push(opt);
    }
  }
  return { ...existing, options: merged };
}

type PrepareResult =
  { ok: true; value: unknown; unchanged: boolean } | { ok: false; message: string };

function prepareCommit(
  def: WorkspacePropertyDefinition,
  raw: unknown,
  baselineRaw: unknown,
  hasBaseline: boolean,
  t: (key: string, options?: Record<string, unknown>) => string,
): PrepareResult {
  let value: unknown;
  if (def.type === "checkbox") {
    if (typeof raw !== "boolean") {
      return { ok: false, message: t("noteProperties.invalidValue") };
    }
    value = raw;
  } else if (def.type === "multi_select") {
    const source = Array.isArray(raw) ? raw : [];
    const clean: string[] = [];
    for (const item of source) {
      const text = String(item ?? "").trim();
      if (!text) continue;
      if (clean.includes(text)) continue;
      if (!validatePropertyOptionValue(text)) {
        return { ok: false, message: t("noteProperties.invalidOption") };
      }
      clean.push(text);
    }
    if (clean.length > MAX_MULTI_SELECT) {
      return { ok: false, message: t("noteProperties.maxMulti", { max: MAX_MULTI_SELECT }) };
    }
    const options = (def.options ?? []).map((o) => o.value);
    if (options.length > 0) {
      const baselineValues = Array.isArray(baselineRaw) ? baselineRaw.map(String) : [];
      for (const item of clean) {
        if (!options.includes(item) && !baselineValues.includes(item)) {
          return { ok: false, message: t("noteProperties.unknownOption") };
        }
      }
    }
    value = clean;
  } else if (def.type === "select") {
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text) {
      value = null;
    } else {
      if (!validatePropertyOptionValue(text)) {
        return { ok: false, message: t("noteProperties.invalidOption") };
      }
      const options = (def.options ?? []).map((o) => o.value);
      if (options.length > 0 && !options.includes(text) && baselineRaw !== text) {
        return { ok: false, message: t("noteProperties.unknownOption") };
      }
      value = text;
    }
  } else if (def.type === "number") {
    const text = typeof raw === "string" ? raw.trim() : String(raw ?? "").trim();
    if (!text) {
      value = null;
    } else {
      const num = Number(text);
      if (!Number.isFinite(num)) {
        return { ok: false, message: t("noteProperties.invalidNumber") };
      }
      value = num;
    }
  } else if (def.type === "date") {
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text) {
      value = null;
    } else if (!isValidDateString(text)) {
      return { ok: false, message: t("noteProperties.invalidDate") };
    } else {
      value = text;
    }
  } else if (def.type === "url") {
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text) {
      value = null;
    } else if (!isSafeHttpUrl(text)) {
      return { ok: false, message: t("noteProperties.invalidUrl") };
    } else {
      value = text;
    }
  } else {
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text) {
      value = null;
    } else {
      if ([...text].length > 300 || /\p{Cc}/u.test(text)) {
        return { ok: false, message: t("noteProperties.invalidText") };
      }
      value = text;
    }
  }
  let unchanged: boolean;
  if (value === null) {
    unchanged = !hasBaseline || baselineRaw === null || baselineRaw === undefined;
  } else if (Array.isArray(value) && value.length === 0) {
    unchanged = !hasBaseline || (Array.isArray(baselineRaw) && baselineRaw.length === 0);
  } else {
    unchanged = hasBaseline && valuesEqual(value, baselineRaw);
  }
  return { ok: true, value, unchanged };
}

function displayForDefinition(def: WorkspacePropertyDefinition, raw: unknown): unknown {
  if (def.type === "checkbox") return raw === true;
  if (def.type === "multi_select") {
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
  }
  if (def.type === "select" || def.type === "date" || def.type === "url" || def.type === "text") {
    return typeof raw === "string" ? raw : "";
  }
  if (def.type === "number") {
    return typeof raw === "number"
      ? String(raw)
      : raw === undefined || raw === null
        ? ""
        : String(raw);
  }
  return raw;
}

function displayTextForValue(def: WorkspacePropertyDefinition | undefined, value: unknown): string {
  if (value === undefined || value === null) return "—";
  if (def?.type === "checkbox") return value ? "✓" : "✕";
  if (Array.isArray(value)) return value.length > 0 ? value.map(String).join(", ") : "—";
  return String(value);
}

/* -------------------------------- Field editor ------------------------------ */

function PropertyField({
  def,
  value,
  canEdit,
  blocked,
  saving,
  invalid,
  onChange,
  onCommit,
  onChangeCommit,
  onRevert,
  onError,
}: {
  def: WorkspacePropertyDefinition;
  value: unknown;
  canEdit: boolean;
  blocked: boolean;
  saving: boolean;
  invalid: boolean;
  onChange: (value: unknown) => void;
  onCommit: () => void;
  onChangeCommit: (value: unknown) => void;
  onRevert: () => void;
  onError: (message: string | null) => void;
}) {
  const { t } = useTranslation();
  const disabled = !canEdit || blocked;
  const blockedRef = useRef(blocked);
  blockedRef.current = blocked;
  const composingRef = useRef(false);
  const deferredRef = useRef<(() => void) | null>(null);
  const [multiInput, setMultiInput] = useState("");
  const describedBy = invalid ? `np-err-${def.id}` : undefined;

  function onCompositionStart() {
    composingRef.current = true;
  }
  function onCompositionEnd() {
    composingRef.current = false;
    const fn = deferredRef.current;
    deferredRef.current = null;
    fn?.();
  }
  function handleBlur(commit: () => void) {
    if (composingRef.current) {
      deferredRef.current = () => {
        if (!blockedRef.current) commit();
      };
      return;
    }
    if (!blockedRef.current) commit();
  }
  function handleKeyDown(e: React.KeyboardEvent, commit: () => void) {
    if (e.key === "Enter") {
      if (isComposing(e) || composingRef.current) {
        e.preventDefault();
        return;
      }
      e.preventDefault();
      if (!blockedRef.current) commit();
    } else if (e.key === "Escape") {
      if (isComposing(e) || composingRef.current) return;
      e.preventDefault();
      onRevert();
    }
  }

  if (def.type === "checkbox") {
    const checked = value === true;
    return (
      <label className="np-check-label">
        <input
          type="checkbox"
          aria-label={def.name}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChangeCommit(e.target.checked)}
        />
        <span>{checked ? t("noteProperties.checked") : t("noteProperties.unchecked")}</span>
        {saving && (
          <span className="np-saving" aria-live="polite">
            …
          </span>
        )}
      </label>
    );
  }

  if (def.type === "select") {
    const current = typeof value === "string" ? value : "";
    const options = def.options ?? [];
    if (options.length === 0) {
      return (
        <input
          type="text"
          className="field np-input"
          value={current}
          disabled={disabled}
          placeholder={t("noteProperties.freeformPlaceholder")}
          aria-label={def.name}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          onChange={(e) => onChange(e.target.value)}
          onCompositionStart={onCompositionStart}
          onCompositionEnd={onCompositionEnd}
          onBlur={() => handleBlur(onCommit)}
          onKeyDown={(e) => handleKeyDown(e, onCommit)}
        />
      );
    }
    return (
      <select
        className="field np-input"
        value={current}
        disabled={disabled}
        aria-label={def.name}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        onChange={(e) => onChangeCommit(e.target.value)}
      >
        <option value="">{t("noteProperties.emptyValue")}</option>
        {current && !options.some((o) => o.value === current) && (
          <option value={current}>{current}</option>
        )}
        {options.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.value}
          </option>
        ))}
      </select>
    );
  }

  if (def.type === "multi_select") {
    const current = Array.isArray(value) ? value.map(String) : [];
    const options = def.options ?? [];
    const allValues = [...new Set([...options.map((o) => o.value), ...current])];
    function addFreeform(raw: string) {
      const text = raw.trim();
      if (!text) return;
      if (current.includes(text)) {
        setMultiInput("");
        return;
      }
      if (!validatePropertyOptionValue(text)) {
        onError(t("noteProperties.invalidOption"));
        return;
      }
      if (current.length >= MAX_MULTI_SELECT) {
        onError(t("noteProperties.maxMulti", { max: MAX_MULTI_SELECT }));
        return;
      }
      setMultiInput("");
      onChangeCommit([...current, text]);
    }
    return (
      <div className="np-multi-wrap">
        {current.map((val) => {
          const opt = options.find((o) => o.value === val);
          return (
            <span key={val} className={"db-pill color-" + (opt?.color ?? "gray")}>
              <span>{val}</span>
              {canEdit && (
                <button
                  type="button"
                  className="np-pill-x"
                  disabled={disabled}
                  aria-label={`${def.name}: ${val} ${t("noteProperties.removeValue")}`}
                  onClick={() => onChangeCommit(current.filter((item) => item !== val))}
                >
                  ×
                </button>
              )}
            </span>
          );
        })}
        {canEdit && options.length > 0 && (
          <Menu.Root>
            <Menu.Trigger asChild>
              <button
                type="button"
                className="btn ghost np-chip-add"
                disabled={disabled || current.length >= MAX_MULTI_SELECT}
                aria-label={`${def.name} ${t("noteProperties.addValue")}`}
                aria-invalid={invalid || undefined}
                aria-describedby={describedBy}
              >
                +
              </button>
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Content className="pop" align="start">
                {allValues
                  .filter((v) => !current.includes(v))
                  .map((val) => (
                    <Menu.Item
                      key={val}
                      className="it"
                      onSelect={() => onChangeCommit([...current, val])}
                    >
                      {val}
                    </Menu.Item>
                  ))}
              </Menu.Content>
            </Menu.Portal>
          </Menu.Root>
        )}
        {canEdit && options.length === 0 && (
          <span className="np-multi-input-row">
            <input
              className="field np-input np-multi-input"
              value={multiInput}
              disabled={disabled}
              placeholder={t("noteProperties.addOptionPlaceholder")}
              aria-label={`${def.name} ${t("noteProperties.addValue")}`}
              aria-invalid={invalid || undefined}
              aria-describedby={describedBy}
              onChange={(e) => setMultiInput(e.target.value)}
              onCompositionStart={onCompositionStart}
              onCompositionEnd={onCompositionEnd}
              onBlur={(e) => {
                const pending = e.currentTarget.value;
                handleBlur(() => {
                  if (pending.trim()) addFreeform(pending);
                });
              }}
              onKeyDown={(e) => handleKeyDown(e, () => addFreeform(multiInput))}
            />
            <button
              type="button"
              className="btn ghost np-chip-add"
              disabled={disabled}
              aria-label={`${def.name} ${t("noteProperties.addValue")}`}
              onClick={() => addFreeform(multiInput)}
            >
              +
            </button>
          </span>
        )}
        {current.length === 0 && !canEdit && (
          <span className="np-empty">{t("noteProperties.emptyValue")}</span>
        )}
        {saving && (
          <span className="np-saving" aria-live="polite">
            …
          </span>
        )}
      </div>
    );
  }

  if (def.type === "date") {
    const current = typeof value === "string" ? value : "";
    return (
      <div className="np-date-wrap">
        <input
          type="text"
          inputMode="numeric"
          className="field np-input"
          value={current}
          disabled={disabled}
          placeholder="YYYY-MM-DD"
          aria-label={def.name}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          onChange={(e) => onChange(e.target.value)}
          onCompositionStart={onCompositionStart}
          onCompositionEnd={onCompositionEnd}
          onBlur={() => handleBlur(onCommit)}
          onKeyDown={(e) => handleKeyDown(e, onCommit)}
        />
        {canEdit && current && (
          <button
            type="button"
            className="btn ghost np-clear-btn"
            disabled={disabled}
            aria-label={`${def.name} ${t("noteProperties.clearValue")}`}
            onClick={() => onChangeCommit("")}
          >
            ×
          </button>
        )}
      </div>
    );
  }

  const current =
    typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
  return (
    <>
      <input
        type={def.type === "url" ? "url" : "text"}
        inputMode={def.type === "number" ? "decimal" : undefined}
        className="field np-input"
        value={current}
        disabled={disabled}
        placeholder={def.type === "url" ? "https://…" : t("noteProperties.emptyValue")}
        aria-label={def.name}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        onChange={(e) => onChange(e.target.value)}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={onCompositionEnd}
        onBlur={() => handleBlur(onCommit)}
        onKeyDown={(e) => handleKeyDown(e, onCommit)}
      />
      {saving && (
        <span className="np-saving" aria-live="polite">
          …
        </span>
      )}
    </>
  );
}

/* ---------------------------------- Bar ------------------------------------- */

export function NotePropertiesBar({
  api,
  noteId,
  workspaceId,
  clearEpoch = 0,
  canEdit,
  canEditWorkspace,
  databases,
  databasesHasMore = false,
  onLoadMoreDatabases,
  refreshKey,
  onOpenDatabase,
  onNotify,
  onRefreshDatabases,
}: {
  api: WikiClient;
  noteId: string;
  workspaceId: string;
  clearEpoch?: number;
  canEdit: boolean;
  canEditWorkspace: boolean;
  databases: DatabaseSummary[];
  databasesHasMore?: boolean;
  onLoadMoreDatabases?: () => void;
  refreshKey?: string | number;
  onOpenDatabase: (dbId: string) => void;
  onNotify: (msg: string) => void;
  onRefreshDatabases?: () => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const [data, setData] = useState<NotePropertiesResponse | null>(null);
  const [catalog, setCatalog] = useState<WorkspacePropertyDefinition[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Map<string, string>>(() => new Map());
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [savingProps, setSavingProps] = useState<Set<string>>(() => new Set());
  const [collapsed, setCollapsed] = useState(false);
  const [extraVisibleIds, setExtraVisibleIds] = useState<string[]>([]);
  const [drafts, setDrafts] = useState<Map<string, DraftEntry>>(() => new Map());
  const [focusPropId, setFocusPropId] = useState<string | null>(null);
  const [addPropOpen, setAddPropOpen] = useState(false);
  const [addPropMode, setAddPropMode] = useState<"existing" | "new">("existing");
  const [newPropName, setNewPropName] = useState("");
  const [newPropId, setNewPropId] = useState("");
  const [newPropType, setNewPropType] = useState<DatabasePropertyType>("text");
  const [newPropOptions, setNewPropOptions] = useState<string[]>([]);
  const [newOptionInput, setNewOptionInput] = useState("");
  const [addPropError, setAddPropError] = useState<string | null>(null);
  const [addPropBusy, setAddPropBusy] = useState(false);
  const [linkBusyId, setLinkBusyId] = useState<string | null>(null);

  const aliveRef = useRef(true);
  const identityRef = useRef({ workspaceId, noteId, clearEpoch });
  identityRef.current = { workspaceId, noteId, clearEpoch };
  const canEditRef = useRef(canEdit);
  canEditRef.current = canEdit;
  const canEditWorkspaceRef = useRef(canEditWorkspace);
  canEditWorkspaceRef.current = canEditWorkspace;
  const dataRef = useRef<NotePropertiesResponse | null>(null);
  const draftsRef = useRef<Map<string, DraftEntry>>(new Map());
  const conflictRef = useRef<ConflictState | null>(null);
  const ackRevRef = useRef(0);
  const genRef = useRef(0);
  const draftGenRef = useRef(0);
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const inflightGensRef = useRef<Map<number, Promise<boolean>>>(new Map());
  const pendingValuesRef = useRef<Map<string, { value: unknown; gen: number }>>(new Map());
  const pendingSaveHoldersRef = useRef<
    Map<number, { propId: string; gen: number; holder: { expectedRev: number } }>
  >(new Map());
  const savingCountRef = useRef(0);
  const senderRef = useRef(newSyncSender());
  const definitionMapRef = useRef(new Map<string, WorkspacePropertyDefinition>());
  const refreshRef = useRef<(mode: FetchMode) => void>(() => {});
  const onRefreshDatabasesRef = useRef(onRefreshDatabases);
  onRefreshDatabasesRef.current = onRefreshDatabases;
  const rowRefsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const nameComposingRef = useRef(false);
  const optionComposingRef = useRef(false);

  function captureToken(): Token {
    return {
      workspaceId: identityRef.current.workspaceId,
      noteId: identityRef.current.noteId,
      clearEpoch: identityRef.current.clearEpoch,
      gen: genRef.current,
    };
  }
  function tokenValid(token: Token): boolean {
    return (
      aliveRef.current &&
      token.gen === genRef.current &&
      token.workspaceId === identityRef.current.workspaceId &&
      token.noteId === identityRef.current.noteId &&
      token.clearEpoch === identityRef.current.clearEpoch
    );
  }
  function commitData(next: NotePropertiesResponse | null) {
    dataRef.current = next;
    setData(next);
  }
  function setDraftsMap(next: Map<string, DraftEntry>) {
    draftsRef.current = next;
    setDrafts(next);
  }
  function updateConflict(next: ConflictState | null) {
    conflictRef.current = next;
    setConflict(next);
  }
  function setRowError(propId: string, message: string | null) {
    setRowErrors((prev) => {
      if (message === null) {
        if (!prev.has(propId)) return prev;
        const next = new Map(prev);
        next.delete(propId);
        return next;
      }
      const next = new Map(prev);
      next.set(propId, message);
      return next;
    });
  }
  function clearProtectedData() {
    loadAbortRef.current?.abort();
    ackRevRef.current = 0;
    commitData(null);
    setDraftsMap(new Map());
    updateConflict(null);
    inflightGensRef.current.clear();
    pendingValuesRef.current.clear();
    pendingSaveHoldersRef.current.clear();
    savingCountRef.current = 0;
    setSavingProps(new Set());
    setExtraVisibleIds([]);
    setRowErrors(new Map());
    setSaveError(null);
    setAddPropOpen(false);
    setAddPropBusy(false);
    setFocusPropId(null);
  }
  function handlePermissionLoss(token: Token, status: number) {
    if (!tokenValid(token)) return;
    genRef.current += 1;
    clearProtectedData();
    setLoading(false);
    setLoadError(status === 403 ? t("noteProperties.noAccess") : null);
  }

  async function fetchSnapshot(mode: FetchMode) {
    const token = captureToken();
    const seq = ++loadSeqRef.current;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    if (mode === "foreground") {
      setLoading(true);
      setLoadError(null);
    }
    try {
      const [res, defs] = await Promise.all([
        api<NotePropertiesResponse>(`/notes/${noteId}/properties`, { signal: controller.signal }),
        api<WorkspacePropertyDefinition[]>("/properties", { signal: controller.signal }).catch(
          () => null,
        ),
      ]);
      if (!tokenValid(token) || seq !== loadSeqRef.current || controller.signal.aborted) return;
      if (!res || res.note_id !== noteId) return;
      if (defs && Array.isArray(defs)) setCatalog(defs);
      const incomingRev = typeof res.properties_rev === "number" ? res.properties_rev : 0;
      // Never let a delayed older snapshot overwrite newer acknowledged/server state.
      if (incomingRev < ackRevRef.current) return;
      ackRevRef.current = incomingRev;
      commitData(res);
      const curConflict = conflictRef.current;
      if (curConflict) {
        updateConflict({
          ...curConflict,
          serverValue: ownValue(res.properties, curConflict.propId) ?? null,
          serverRev: incomingRev,
        });
      }
      setLoadError(null);
    } catch (err) {
      if (controller.signal.aborted || !tokenValid(token) || seq !== loadSeqRef.current) return;
      const status = errorStatus(err);
      if (status === 403 || status === 404) {
        handlePermissionLoss(token, status);
        return;
      }
      if (mode === "foreground") {
        setLoadError(errorMessage(err, (k) => t(k)) || t("noteProperties.loadError"));
      }
    } finally {
      if (tokenValid(token) && seq === loadSeqRef.current && mode === "foreground") {
        setLoading(false);
      }
    }
  }
  refreshRef.current = (mode) => {
    void fetchSnapshot(mode);
  };

  async function handleConflictSave(
    token: Token,
    propId: string,
    localValue: unknown,
    submittedGen: number,
  ) {
    let latest: NotePropertiesResponse | null = null;
    try {
      latest = await api<NotePropertiesResponse>(`/notes/${noteId}/properties`);
    } catch (err) {
      if (!tokenValid(token)) return;
      const status = errorStatus(err);
      if (status === 403 || status === 404) {
        handlePermissionLoss(token, status);
        return;
      }
    }
    if (!tokenValid(token)) return;
    if (latest && latest.note_id === noteId) {
      const incoming = typeof latest.properties_rev === "number" ? latest.properties_rev : 0;
      if (incoming >= ackRevRef.current) {
        ackRevRef.current = incoming;
        commitData(latest);
      }
    }
    const source = dataRef.current;
    updateConflict({
      propId,
      localValue,
      serverValue: source ? (ownValue(source.properties, propId) ?? null) : undefined,
      serverRev: ackRevRef.current,
      submittedGen,
    });
    setSaveError(t("noteProperties.conflictNotice"));
  }

  function advancePinnedRevisions(
    fromRev: number,
    toRev: number,
    skipGen: number | undefined,
    ackedProperties: Record<string, unknown> | undefined,
  ) {
    if (fromRev === toRev) return;
    let draftsChanged = false;
    const nextDrafts = new Map(draftsRef.current);
    for (const [pid, draft] of nextDrafts) {
      if (draft.gen === skipGen) continue;
      if (draft.expectedRev === fromRev) {
        const acked = ackedProperties
          ? {
              originalValue: ownValue(ackedProperties, pid),
              hasOriginal: Object.prototype.hasOwnProperty.call(ackedProperties, pid),
            }
          : {};
        nextDrafts.set(pid, { ...draft, expectedRev: toRev, ...acked });
        draftsChanged = true;
      }
    }
    if (draftsChanged) setDraftsMap(nextDrafts);
    for (const pending of pendingSaveHoldersRef.current.values()) {
      if (pending.gen === skipGen) continue;
      if (pending.holder.expectedRev === fromRev) pending.holder.expectedRev = toRev;
    }
  }

  function enqueueSave(
    token: Token,
    propId: string,
    value: unknown,
    submittedGen: number,
    pinnedRev: number,
  ): Promise<boolean> {
    const holder = { expectedRev: pinnedRev };
    pendingSaveHoldersRef.current.set(submittedGen, { propId, gen: submittedGen, holder });
    pendingValuesRef.current.set(propId, { value, gen: submittedGen });
    const run = queueRef.current.then(async (): Promise<boolean> => {
      let counted = false;
      try {
        if (!tokenValid(token)) return false;
        if (!canEditRef.current) return false;
        if (conflictRef.current) return false;
        const expectedRev = holder.expectedRev;
        savingCountRef.current += 1;
        counted = true;
        setSavingProps((prev) => new Set(prev).add(propId));
        const res = await api<NotePropertiesUpdateResponse>(`/notes/${noteId}/properties`, {
          method: "PUT",
          body: { properties: { [propId]: value }, expected_rev: expectedRev },
        });
        if (!tokenValid(token)) return false;
        if (!res || res.note_id !== noteId) return false;
        const responseRev =
          typeof res.properties_rev === "number" ? res.properties_rev : ackRevRef.current;
        const staleAck = responseRev < ackRevRef.current;
        if (!staleAck) {
          ackRevRef.current = responseRev;
          const prev = dataRef.current;
          if (prev) {
            commitData({
              ...prev,
              properties_rev: responseRev,
              properties: res.properties ?? prev.properties,
            });
          }
          advancePinnedRevisions(expectedRev, responseRev, submittedGen, res.properties);
        }
        const currentDraft = draftsRef.current.get(propId);
        if (currentDraft && currentDraft.gen === submittedGen) {
          const next = new Map(draftsRef.current);
          next.delete(propId);
          setDraftsMap(next);
        }
        setRowError(propId, null);
        setSaveError(null);
        if (res.changed) {
          publishWorkspaceSync({ workspaceId, noteId, kind: "properties" }, senderRef.current);
          if (onRefreshDatabasesRef.current) {
            try {
              void Promise.resolve(onRefreshDatabasesRef.current()).catch(() => {});
            } catch {}
          }
        }
        return true;
      } catch (err) {
        if (!tokenValid(token)) return false;
        const status = errorStatus(err);
        if (status === 403 || status === 404) {
          handlePermissionLoss(token, status);
          return false;
        }
        if (status === 409) {
          await handleConflictSave(token, propId, value, submittedGen);
          return false;
        }
        const message = errorMessage(err, (k) => t(k)) || t("noteProperties.saveError");
        setSaveError(message);
        setRowError(propId, message);
        return false;
      } finally {
        const pendingValue = pendingValuesRef.current.get(propId);
        if (pendingValue && pendingValue.gen === submittedGen) {
          pendingValuesRef.current.delete(propId);
        }
        if (pendingSaveHoldersRef.current.get(submittedGen)?.holder === holder) {
          pendingSaveHoldersRef.current.delete(submittedGen);
        }
        if (counted && tokenValid(token)) {
          savingCountRef.current = Math.max(0, savingCountRef.current - 1);
          setSavingProps((prev) => {
            if (!prev.has(propId)) return prev;
            const next = new Set(prev);
            next.delete(propId);
            return next;
          });
        }
      }
    });
    queueRef.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function commitDraft(propId: string): Promise<boolean> {
    const token = captureToken();
    const entry = draftsRef.current.get(propId);
    if (!entry) return Promise.resolve(true);
    if (!tokenValid(token) || !canEditRef.current || conflictRef.current) {
      return Promise.resolve(false);
    }
    const def = definitionMapRef.current.get(propId);
    if (!def) return Promise.resolve(true);
    const existingInflight = inflightGensRef.current.get(entry.gen);
    if (existingInflight) return existingInflight;
    // Compare against the latest pending/queued value when a write is in flight,
    // otherwise against the value pinned when this draft began.
    const pending = pendingValuesRef.current.get(propId);
    const baselineRaw = pending ? pending.value : entry.originalValue;
    const hasBaseline = pending ? true : entry.hasOriginal;
    const prepared = prepareCommit(def, entry.value, baselineRaw, hasBaseline, (key, options) =>
      String(t(key as never, options as never)),
    );
    if (!prepared.ok) {
      setRowError(propId, prepared.message);
      return Promise.resolve(false);
    }
    setRowError(propId, null);
    if (prepared.unchanged) {
      const draft = draftsRef.current.get(propId);
      if (draft && draft.gen === entry.gen) {
        const next = new Map(draftsRef.current);
        next.delete(propId);
        setDraftsMap(next);
      }
      return Promise.resolve(true);
    }
    const task = enqueueSave(token, propId, prepared.value, entry.gen, entry.expectedRev).finally(
      () => {
        if (inflightGensRef.current.get(entry.gen) === task) {
          inflightGensRef.current.delete(entry.gen);
        }
      },
    );
    inflightGensRef.current.set(entry.gen, task);
    return task;
  }

  function setDraftValue(propId: string, value: unknown) {
    draftGenRef.current += 1;
    const next = new Map(draftsRef.current);
    const existing = next.get(propId);
    if (existing) {
      next.set(propId, { ...existing, value, gen: draftGenRef.current });
    } else {
      const current = dataRef.current;
      const hasOriginal = current
        ? Object.prototype.hasOwnProperty.call(current.properties, propId)
        : false;
      next.set(propId, {
        value,
        gen: draftGenRef.current,
        expectedRev: ackRevRef.current,
        originalValue: current ? ownValue(current.properties, propId) : undefined,
        hasOriginal,
      });
    }
    setDraftsMap(next);
    setRowError(propId, null);
    setSaveError(null);
  }
  function changeAndCommit(propId: string, value: unknown) {
    setDraftValue(propId, value);
    void commitDraft(propId);
  }
  function revertDraft(propId: string) {
    if (!draftsRef.current.has(propId)) return;
    const next = new Map(draftsRef.current);
    next.delete(propId);
    setDraftsMap(next);
    setRowError(propId, null);
  }
  async function flushDrafts(): Promise<boolean> {
    if (conflictRef.current) {
      setSaveError(t("noteProperties.conflictNotice"));
      return false;
    }
    if (!canEditRef.current) return true;
    const token = captureToken();
    for (const propId of Array.from(draftsRef.current.keys())) {
      const ok = await commitDraft(propId);
      if (!tokenValid(token)) return false;
      if (!ok) return false;
      if (conflictRef.current) return false;
    }
    return true;
  }

  async function retryConflict() {
    const current = conflictRef.current;
    if (!current || !canEditRef.current) return;
    updateConflict(null);
    setSaveError(null);
    const currentData = dataRef.current;
    const hasOriginal = currentData
      ? Object.prototype.hasOwnProperty.call(currentData.properties, current.propId)
      : false;
    const originalValue = currentData
      ? ownValue(currentData.properties, current.propId)
      : undefined;
    const existing = draftsRef.current.get(current.propId);
    if (!existing) {
      draftGenRef.current += 1;
      const next = new Map(draftsRef.current);
      next.set(current.propId, {
        value: current.localValue,
        gen: draftGenRef.current,
        expectedRev: ackRevRef.current,
        originalValue,
        hasOriginal,
      });
      setDraftsMap(next);
    } else {
      const next = new Map(draftsRef.current);
      next.set(current.propId, {
        ...existing,
        expectedRev: ackRevRef.current,
        originalValue,
        hasOriginal,
      });
      setDraftsMap(next);
    }
    await commitDraft(current.propId);
  }
  function discardConflict() {
    const current = conflictRef.current;
    if (!current) return;
    updateConflict(null);
    setSaveError(null);
    revertDraft(current.propId);
  }

  /* --------------------------- Identity and refresh -------------------------- */

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      loadAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    genRef.current += 1;
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    loadSeqRef.current += 1;
    ackRevRef.current = 0;
    draftGenRef.current = 0;
    queueRef.current = Promise.resolve();
    inflightGensRef.current.clear();
    pendingValuesRef.current.clear();
    pendingSaveHoldersRef.current.clear();
    savingCountRef.current = 0;
    dataRef.current = null;
    draftsRef.current = new Map();
    conflictRef.current = null;
    setData(null);
    setCatalog([]);
    setLoading(false);
    setLoadError(null);
    setSaveError(null);
    setRowErrors(new Map());
    setConflict(null);
    setSavingProps(new Set());
    setCollapsed(false);
    setExtraVisibleIds([]);
    setDrafts(new Map());
    setFocusPropId(null);
    setAddPropOpen(false);
    setAddPropMode("existing");
    setNewPropName("");
    setNewPropId("");
    setNewPropType("text");
    setNewPropOptions([]);
    setNewOptionInput("");
    setAddPropError(null);
    setAddPropBusy(false);
    setLinkBusyId(null);
    void fetchSnapshot("foreground");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, noteId, clearEpoch]);

  const lastRefreshKeyRef = useRef(refreshKey);
  useEffect(() => {
    if (Object.is(lastRefreshKeyRef.current, refreshKey)) return;
    lastRefreshKeyRef.current = refreshKey;
    refreshRef.current("background");
  }, [refreshKey]);

  useEffect(() => {
    const onFocus = () => {
      if (document.visibilityState === "hidden") return;
      refreshRef.current("background");
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") refreshRef.current("background");
    };
    const onOnline = () => refreshRef.current("background");
    const unsubscribe = subscribeWorkspaceSync((msg) => {
      if (msg.sender === senderRef.current) return;
      if (msg.workspaceId !== workspaceId) return;
      if (msg.noteId && msg.noteId !== noteId && msg.kind !== "catalog" && msg.kind !== "schema") {
        return;
      }
      refreshRef.current("background");
    });
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisibility);
      unsubscribe();
    };
  }, [workspaceId, noteId, clearEpoch]);

  /* ------------------------------- Definitions ------------------------------- */

  const globalDefs = useMemo(() => {
    const map = new Map<string, WorkspacePropertyDefinition>();
    const add = (def: WorkspacePropertyDefinition) => {
      const existing = map.get(def.id);
      map.set(def.id, existing ? mergeOptions(existing, def) : { ...def });
    };
    for (const def of catalog) add(def);
    for (const def of data?.definitions ?? []) add(def);
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [catalog, data]);

  const definitionMap = useMemo(() => {
    const map = new Map<string, WorkspacePropertyDefinition>();
    const add = (def: WorkspacePropertyDefinition) => {
      const existing = map.get(def.id);
      map.set(def.id, existing ? mergeOptions(existing, def) : { ...def });
    };
    for (const def of data?.definitions ?? []) add(def);
    for (const def of catalog) add(def);
    for (const def of globalDefs) add(def);
    for (const db of data?.databases ?? []) {
      for (const prop of db.properties ?? []) {
        add({ id: prop.id, name: prop.name, type: prop.type, options: prop.options });
      }
    }
    return map;
  }, [catalog, data, globalDefs]);
  definitionMapRef.current = definitionMap;

  const catalogIds = useMemo(() => new Set(definitionMap.keys()), [definitionMap]);

  const visiblePropDefs = useMemo(() => {
    const ids = new Set<string>();
    const out: WorkspacePropertyDefinition[] = [];
    const add = (id: string) => {
      if (ids.has(id)) return;
      const def = definitionMap.get(id);
      if (!def) return;
      ids.add(id);
      out.push(def);
    };
    if (data) {
      for (const db of data.databases) {
        for (const prop of db.properties ?? []) add(prop.id);
      }
      for (const key of Object.keys(data.properties)) add(key);
    }
    for (const id of extraVisibleIds) add(id);
    return out;
  }, [data, definitionMap, extraVisibleIds]);

  const visibleIdSet = useMemo(
    () => new Set(visiblePropDefs.map((def) => def.id)),
    [visiblePropDefs],
  );
  const unusedGlobalDefs = useMemo(
    () => globalDefs.filter((def) => !visibleIdSet.has(def.id)),
    [globalDefs, visibleIdSet],
  );
  const availableDatabasesToLink = useMemo(() => {
    const linkedIds = new Set((data?.databases ?? []).map((db) => db.id));
    return databases.filter((db) => !linkedIds.has(db.id));
  }, [data, databases]);

  const autoPropertyId = useMemo(() => {
    if (!newPropName.trim()) return "";
    return collisionFreePropertyId(newPropName.trim(), catalogIds).id;
  }, [newPropName, catalogIds]);
  const generatedBaseId = useMemo(
    () => (newPropName.trim() ? propertyIdBase(newPropName.trim()) : ""),
    [newPropName],
  );
  const manualIdNormalized = newPropId.trim().toLowerCase();
  const baseCollisionDef = generatedBaseId ? definitionMap.get(generatedBaseId) : undefined;
  const manualCollisionDef = manualIdNormalized ? definitionMap.get(manualIdNormalized) : undefined;
  const manualIdInvalid = Boolean(manualIdNormalized) && !isValidPropertyId(manualIdNormalized);

  useEffect(() => {
    if (!focusPropId) return;
    let cancelled = false;
    const frame = requestAnimationFrame(() => {
      if (cancelled) return;
      const root = rowRefsRef.current.get(focusPropId);
      if (root) {
        const target = root.querySelector<HTMLElement>(
          'input:not([type="hidden"]):not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not(:disabled)',
        );
        if (target) {
          target.focus();
          target.scrollIntoView?.({ block: "nearest" });
        }
      }
      setFocusPropId(null);
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [focusPropId, visiblePropDefs]);

  /* --------------------------------- Actions -------------------------------- */

  async function handleOpenDatabase(dbId: string) {
    const token = captureToken();
    const ok = await flushDrafts();
    if (!tokenValid(token)) return;
    if (!ok) return;
    onOpenDatabase(dbId);
  }

  async function handleLinkDatabase(db: DatabaseSummary) {
    if (!canEditWorkspaceRef.current) return;
    const token = captureToken();
    setSaveError(null);
    setLinkBusyId(db.id);
    try {
      let response: AttachNotesResponse;
      try {
        response = await api<AttachNotesResponse>(`/databases/${db.id}/attach-notes`, {
          method: "POST",
          body: { note_ids: [noteId], expected_db_rev: db.rev },
        });
      } catch (err) {
        if (!tokenValid(token)) return;
        if (errorStatus(err) !== 409) throw err;
        const fresh = await api<DatabaseDetail>(`/databases/${db.id}?page=1&lang=en`);
        if (!tokenValid(token)) return;
        response = await api<AttachNotesResponse>(`/databases/${db.id}/attach-notes`, {
          method: "POST",
          body: { note_ids: [noteId], expected_db_rev: fresh.database.rev },
        });
      }
      if (!tokenValid(token)) return;
      if (!response || !Array.isArray(response.attached)) return;
      onNotify(t("noteProperties.attachedToast", { name: db.name }));
      publishWorkspaceSync({ workspaceId, noteId, kind: "databases" }, senderRef.current);
      await fetchSnapshot("background");
      if (!tokenValid(token)) return;
      if (onRefreshDatabasesRef.current) {
        try {
          await onRefreshDatabasesRef.current();
        } catch {}
      }
    } catch (err) {
      if (!tokenValid(token)) return;
      const status = errorStatus(err);
      if (status === 403 || status === 404) {
        handlePermissionLoss(token, status);
        return;
      }
      setSaveError(errorMessage(err, (k) => t(k)) || t("noteProperties.saveError"));
    } finally {
      if (tokenValid(token)) setLinkBusyId(null);
    }
  }

  function resetAddDialog() {
    setAddPropError(null);
    setNewPropName("");
    setNewPropId("");
    setNewPropType("text");
    setNewPropOptions([]);
    setNewOptionInput("");
    nameComposingRef.current = false;
    optionComposingRef.current = false;
  }
  function reuseExistingProperty(def: WorkspacePropertyDefinition) {
    setExtraVisibleIds((prev) => (prev.includes(def.id) ? prev : [...prev, def.id]));
    setAddPropOpen(false);
    resetAddDialog();
    setFocusPropId(def.id);
  }
  function addOptionChip() {
    if (optionComposingRef.current) return;
    const value = newOptionInput.trim();
    if (!value) return;
    if (!validatePropertyOptionValue(value)) {
      setAddPropError(t("noteProperties.invalidOption"));
      return;
    }
    if (newPropOptions.includes(value)) {
      setAddPropError(t("noteProperties.duplicateOption"));
      return;
    }
    if (newPropOptions.length >= MAX_SELECT_OPTIONS) {
      setAddPropError(t("database.errors.optionLimitExceeded"));
      return;
    }
    setNewPropOptions((prev) => [...prev, value]);
    setNewOptionInput("");
    setAddPropError(null);
  }

  async function handleCreateProperty(e: React.FormEvent) {
    e.preventDefault();
    if (nameComposingRef.current || optionComposingRef.current || addPropBusy) return;
    if (!canEditWorkspaceRef.current) return;
    const token = captureToken();
    const name = newPropName.trim();
    if (!name) {
      setAddPropError(t("database.propertyNameRequired"));
      return;
    }
    if (!validatePropertyName(name)) {
      setAddPropError(t("database.propertyNameInvalid", { max: MAX_PROPERTY_NAME }));
      return;
    }
    const pendingOption = newOptionInput.trim();
    const options: string[] = [...newPropOptions];
    if (
      (newPropType === "select" || newPropType === "multi_select") &&
      pendingOption &&
      !options.includes(pendingOption)
    ) {
      options.push(pendingOption);
    }
    if (newPropType === "select" || newPropType === "multi_select") {
      if (options.length > MAX_SELECT_OPTIONS) {
        setAddPropError(t("database.errors.optionLimitExceeded"));
        return;
      }
      for (const opt of options) {
        if (!validatePropertyOptionValue(opt)) {
          setAddPropError(t("noteProperties.invalidOption"));
          return;
        }
      }
      if (new Set(options).size !== options.length) {
        setAddPropError(t("noteProperties.duplicateOption"));
        return;
      }
    }
    let id: string;
    if (manualIdNormalized) {
      if (!isValidPropertyId(manualIdNormalized)) {
        setAddPropError(t("noteProperties.invalidId"));
        return;
      }
      const collision = definitionMapRef.current.get(manualIdNormalized);
      if (collision) {
        setAddPropError(
          collision.type === newPropType
            ? t("noteProperties.idInUseReuse")
            : t("noteProperties.idInUseConflict", { id: collision.id }),
        );
        return;
      }
      id = manualIdNormalized;
    } else {
      id = collisionFreePropertyId(name, definitionMapRef.current.keys()).id;
    }
    setAddPropBusy(true);
    setAddPropError(null);
    try {
      const payload: Record<string, unknown> = { id, name, type: newPropType };
      if (newPropType === "select" || newPropType === "multi_select") {
        payload.options = options.map((value, index) => ({
          value,
          color: OPTION_COLORS[index % OPTION_COLORS.length],
        }));
      }
      const created = await api<WorkspacePropertyDefinition>("/properties", {
        method: "POST",
        body: payload,
      });
      if (!tokenValid(token)) return;
      if (!created || typeof created.id !== "string") {
        throw new Error(t("noteProperties.saveError"));
      }
      setCatalog((prev) => [...prev.filter((d) => d.id !== created.id), created]);
      const prevData = dataRef.current;
      if (prevData) {
        const definitions = [
          ...prevData.definitions.filter((d) => d.id !== created.id),
          created,
        ].sort((a, b) => a.name.localeCompare(b.name));
        commitData({ ...prevData, definitions });
      }
      setExtraVisibleIds((prev) => (prev.includes(created.id) ? prev : [...prev, created.id]));
      setAddPropOpen(false);
      resetAddDialog();
      setFocusPropId(created.id);
      onNotify(t("noteProperties.createdPropertyToast", { name: created.name }));
      publishWorkspaceSync({ workspaceId, noteId, kind: "catalog" }, senderRef.current);
      if (onRefreshDatabasesRef.current) {
        try {
          void Promise.resolve(onRefreshDatabasesRef.current()).catch(() => {});
        } catch {}
      }
    } catch (err) {
      if (!tokenValid(token)) return;
      const status = errorStatus(err);
      if (status === 403 || status === 404) {
        handlePermissionLoss(token, status);
        return;
      }
      const code = rawError(err);
      if (status === 409 && code === "property_id_in_use") {
        try {
          const freshCatalog = await api<WorkspacePropertyDefinition[]>("/properties");
          if (!tokenValid(token)) return;
          if (Array.isArray(freshCatalog)) setCatalog(freshCatalog);
        } catch {}
        setAddPropError(t("noteProperties.idInUseRefetched"));
        return;
      }
      setAddPropError(
        code === "option_limit_exceeded"
          ? t("database.errors.optionLimitExceeded")
          : errorMessage(err, (k) => t(k)) || t("noteProperties.saveError"),
      );
    } finally {
      if (tokenValid(token)) setAddPropBusy(false);
    }
  }

  /* --------------------------------- Render --------------------------------- */

  if (!data && !loadError) return null;

  const linkedDbs = data?.databases ?? [];
  const collapseLabel = collapsed
    ? t("noteProperties.toggleExpand")
    : t("noteProperties.toggleCollapse");

  return (
    <section className="np-bar" aria-label={t("noteProperties.sectionLabel")}>
      <div className="np-bar-head">
        <div className="np-db-chips">
          <button
            type="button"
            className="np-collapse-btn"
            aria-expanded={!collapsed}
            aria-label={collapseLabel}
            onClick={() => setCollapsed((prev) => !prev)}
          >
            <span aria-hidden="true">{collapsed ? "▸" : "▾"}</span>
            <span>{t("noteProperties.propertiesHeading")}</span>
          </button>
          {linkedDbs.map((db) => (
            <button
              key={db.id}
              type="button"
              className="np-db-chip"
              title={t("noteProperties.openDatabase")}
              aria-label={`${t("noteProperties.openDatabase")}: ${db.name}`}
              onClick={() => void handleOpenDatabase(db.id)}
            >
              <ContentIcon value={databaseIcon(db.icon)} fallback="table" />
              <span>{db.name}</span>
            </button>
          ))}
          {canEditWorkspace && (
            <Menu.Root>
              <Menu.Trigger asChild>
                <button
                  type="button"
                  className="btn ghost np-action-btn"
                  disabled={linkBusyId !== null}
                >
                  + {t("noteProperties.addDatabase")}
                </button>
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Content className="pop" align="start">
                  {databases.length === 0 ? (
                    <div className="np-menu-empty">{t("noteProperties.noAvailableDatabases")}</div>
                  ) : availableDatabasesToLink.length === 0 ? (
                    <div className="np-menu-empty">{t("noteProperties.allDatabasesLinked")}</div>
                  ) : (
                    availableDatabasesToLink.map((db) => (
                      <Menu.Item
                        key={db.id}
                        className="it"
                        disabled={linkBusyId !== null}
                        onSelect={() => void handleLinkDatabase(db)}
                      >
                        <ContentIcon value={databaseIcon(db.icon)} fallback="table" />{" "}
                        <span>{db.name}</span>
                      </Menu.Item>
                    ))
                  )}
                  {databasesHasMore && onLoadMoreDatabases && (
                    <Menu.Item className="it" onSelect={() => onLoadMoreDatabases()}>
                      {t("noteProperties.loadMoreDatabases")}
                    </Menu.Item>
                  )}
                </Menu.Content>
              </Menu.Portal>
            </Menu.Root>
          )}
        </div>
        {canEditWorkspace && !collapsed && (
          <button
            type="button"
            className="btn ghost np-action-btn"
            onClick={() => {
              setAddPropError(null);
              setAddPropMode(unusedGlobalDefs.length > 0 ? "existing" : "new");
              setAddPropOpen(true);
            }}
          >
            + {t("noteProperties.addProperty")}
          </button>
        )}
      </div>

      {!collapsed && (
        <div className="np-bar-body">
          {loadError && (
            <div className="db-inline-error" role="alert" aria-live="assertive">
              {loadError}
            </div>
          )}
          {!data && !loadError && loading && (
            <div className="np-empty-row" role="status" aria-live="polite">
              {t("noteProperties.loading")}
            </div>
          )}
          {data && (
            <>
              {conflict ? (
                <div className="np-conflict-panel" role="alert" aria-live="assertive">
                  <p className="np-conflict-title">
                    <b>{t("noteProperties.conflictHeading")}</b>{" "}
                    <span>{definitionMap.get(conflict.propId)?.name ?? conflict.propId}</span>
                  </p>
                  <p className="np-conflict-desc">{t("noteProperties.conflictNotice")}</p>
                  <dl className="np-conflict-values">
                    <div>
                      <dt>{t("noteProperties.serverValue")}</dt>
                      <dd>
                        {displayTextForValue(
                          definitionMap.get(conflict.propId),
                          conflict.serverValue,
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt>{t("noteProperties.localValue")}</dt>
                      <dd>
                        {displayTextForValue(
                          definitionMap.get(conflict.propId),
                          conflict.localValue,
                        )}
                      </dd>
                    </div>
                  </dl>
                  <div className="np-conflict-actions">
                    <button
                      type="button"
                      className="btn pri"
                      disabled={!canEdit}
                      onClick={() => void retryConflict()}
                    >
                      {t("noteProperties.retrySave")}
                    </button>
                    <button
                      type="button"
                      className="btn line"
                      disabled={!canEdit}
                      onClick={discardConflict}
                    >
                      {t("noteProperties.discardLocal")}
                    </button>
                  </div>
                </div>
              ) : (
                saveError && (
                  <div className="np-error-row" role="alert" aria-live="assertive">
                    <span>{saveError}</span>
                  </div>
                )
              )}
              {visiblePropDefs.length === 0 ? (
                <div className="np-empty-row">
                  {t("noteProperties.noProperties")}
                  {linkedDbs.length === 0 && (
                    <span className="np-empty-sep"> · {t("noteProperties.noDatabases")}</span>
                  )}
                </div>
              ) : (
                <div className="np-grid">
                  {visiblePropDefs.map((def) => {
                    const draft = drafts.get(def.id);
                    const baseRaw = ownValue(data.properties, def.id);
                    const rawValue = draft ? draft.value : displayForDefinition(def, baseRaw);
                    const errorText = rowErrors.get(def.id);
                    const blocked = conflict !== null;
                    return (
                      <div
                        key={def.id}
                        className="np-row"
                        data-prop-id={def.id}
                        ref={(el) => {
                          if (el) rowRefsRef.current.set(def.id, el);
                          else rowRefsRef.current.delete(def.id);
                        }}
                      >
                        <div className="np-row-label" title={def.id}>
                          <span>{def.name}</span>
                        </div>
                        <div className="np-row-value">
                          <PropertyField
                            def={def}
                            value={rawValue}
                            canEdit={canEdit}
                            blocked={blocked}
                            saving={savingProps.has(def.id)}
                            invalid={Boolean(errorText)}
                            onChange={(value) => setDraftValue(def.id, value)}
                            onCommit={() => void commitDraft(def.id)}
                            onChangeCommit={(value) => changeAndCommit(def.id, value)}
                            onRevert={() => revertDraft(def.id)}
                            onError={(message) => setRowError(def.id, message)}
                          />
                        </div>
                        {errorText && (
                          <div
                            className="np-row-error"
                            id={`np-err-${def.id}`}
                            role="alert"
                            aria-live="assertive"
                          >
                            {errorText}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      )}

      <Dialog.Root
        open={addPropOpen}
        onOpenChange={(next) => {
          if (addPropBusy) return;
          setAddPropOpen(next);
          if (!next) resetAddDialog();
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="radix-overlay" />
          <Dialog.Content
            className="radix-content dlg np-add-prop-dlg"
            onEscapeKeyDown={(e) => {
              if (nameComposingRef.current || optionComposingRef.current) e.preventDefault();
            }}
          >
            <header className="share-modal-head">
              <Dialog.Title>{t("noteProperties.addProperty")}</Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" className="btn icon" aria-label={t("common.close")}>
                  ×
                </button>
              </Dialog.Close>
            </header>
            <Dialog.Description className="share-sub">
              {t("noteProperties.addPropertyDescription")}
            </Dialog.Description>
            <Tabs.Root
              value={addPropMode}
              onValueChange={(value) => setAddPropMode(value === "new" ? "new" : "existing")}
              className="np-tabs"
            >
              <Tabs.List
                className="np-mode-tabs"
                aria-label={t("noteProperties.addPropertyModeLabel")}
              >
                <Tabs.Trigger value="existing" className="btn line np-tab">
                  {t("noteProperties.existingPropertyTab")}
                </Tabs.Trigger>
                <Tabs.Trigger value="new" className="btn line np-tab">
                  {t("noteProperties.newPropertyTab")}
                </Tabs.Trigger>
              </Tabs.List>
              <Tabs.Content value="existing" className="np-existing-list">
                {unusedGlobalDefs.length === 0 ? (
                  <p className="np-empty">{t("noteProperties.noUnusedProperties")}</p>
                ) : (
                  unusedGlobalDefs.map((def) => (
                    <button
                      key={def.id}
                      type="button"
                      className="np-existing-item"
                      onClick={() => reuseExistingProperty(def)}
                    >
                      <b>{def.name}</b>
                      <span className="np-type-badge">
                        {t(`noteProperties.typeLabels.${def.type}`)}
                      </span>
                    </button>
                  ))
                )}
              </Tabs.Content>
              <Tabs.Content value="new" className="np-new-prop-wrap">
                <form className="np-new-prop-form" onSubmit={handleCreateProperty} noValidate>
                  <label className="agent-field-label">
                    <span>{t("noteProperties.propertyNameLabel")}</span>
                    <input
                      className="field"
                      autoFocus
                      maxLength={MAX_PROPERTY_NAME}
                      aria-label={t("noteProperties.propertyNameLabel")}
                      placeholder={t("noteProperties.propertyNamePlaceholder")}
                      value={newPropName}
                      onChange={(e) => {
                        setNewPropName(e.target.value);
                        setAddPropError(null);
                      }}
                      onCompositionStart={() => {
                        nameComposingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        nameComposingRef.current = false;
                      }}
                    />
                  </label>
                  <label className="agent-field-label">
                    <span>{t("noteProperties.propertyTypeLabel")}</span>
                    <select
                      className="field"
                      aria-label={t("noteProperties.propertyTypeLabel")}
                      value={newPropType}
                      onChange={(e) => {
                        setNewPropType(e.target.value as DatabasePropertyType);
                        setAddPropError(null);
                      }}
                    >
                      {PROP_TYPES.map((pt) => (
                        <option key={pt} value={pt}>
                          {t(`noteProperties.typeLabels.${pt}`)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="agent-field-label">
                    <span>{t("noteProperties.propertyIdLabel")}</span>
                    <input
                      className="field"
                      aria-label={t("noteProperties.propertyIdLabel")}
                      aria-invalid={manualIdInvalid || undefined}
                      placeholder={autoPropertyId || t("noteProperties.propertyIdPlaceholder")}
                      value={newPropId}
                      onChange={(e) => {
                        setNewPropId(e.target.value);
                        setAddPropError(null);
                      }}
                    />
                  </label>
                  {manualIdInvalid ? (
                    <p className="np-field-hint np-field-error" role="alert">
                      {t("noteProperties.invalidId")}
                    </p>
                  ) : manualIdNormalized && manualCollisionDef ? (
                    <div className="np-collision-notice" role="status">
                      <span>
                        {manualCollisionDef.type === newPropType
                          ? t("noteProperties.idInUseReuse")
                          : t("noteProperties.idInUseConflict", { id: manualCollisionDef.id })}
                      </span>
                      {manualCollisionDef.type === newPropType && (
                        <button
                          type="button"
                          className="btn line"
                          onClick={() => reuseExistingProperty(manualCollisionDef)}
                        >
                          {t("noteProperties.reuseExisting", { name: manualCollisionDef.name })}
                        </button>
                      )}
                    </div>
                  ) : !manualIdNormalized && newPropName.trim() ? (
                    <div className="np-field-hint-row">
                      <span className="np-field-hint">
                        {t("noteProperties.idSuggestion", { id: autoPropertyId })}
                      </span>
                      {baseCollisionDef && baseCollisionDef.type === newPropType && (
                        <button
                          type="button"
                          className="btn line"
                          onClick={() => reuseExistingProperty(baseCollisionDef)}
                        >
                          {t("noteProperties.reuseExisting", { name: baseCollisionDef.name })}
                        </button>
                      )}
                    </div>
                  ) : null}
                  {(newPropType === "select" || newPropType === "multi_select") && (
                    <div className="np-options-builder">
                      <span className="agent-field-label">
                        {t("noteProperties.optionsLabel", { max: MAX_SELECT_OPTIONS })}
                      </span>
                      <div className="np-option-chips">
                        {newPropOptions.map((opt) => (
                          <span key={opt} className="db-pill color-gray">
                            {opt}
                            <button
                              type="button"
                              className="np-pill-x"
                              aria-label={`${opt} ${t("noteProperties.removeValue")}`}
                              onClick={() =>
                                setNewPropOptions((prev) => prev.filter((item) => item !== opt))
                              }
                            >
                              ×
                            </button>
                          </span>
                        ))}
                      </div>
                      <div className="np-option-input-row">
                        <input
                          className="field"
                          maxLength={MAX_OPTION_VALUE}
                          aria-label={t("noteProperties.addOptionPlaceholder")}
                          placeholder={t("noteProperties.addOptionPlaceholder")}
                          value={newOptionInput}
                          onChange={(e) => {
                            setNewOptionInput(e.target.value);
                            setAddPropError(null);
                          }}
                          onCompositionStart={() => {
                            optionComposingRef.current = true;
                          }}
                          onCompositionEnd={() => {
                            optionComposingRef.current = false;
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              if (isComposing(e) || optionComposingRef.current) {
                                e.preventDefault();
                                return;
                              }
                              e.preventDefault();
                              addOptionChip();
                            } else if (
                              e.key === "Escape" &&
                              (isComposing(e) || optionComposingRef.current)
                            ) {
                              e.preventDefault();
                              e.stopPropagation();
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="btn line"
                          disabled={addPropBusy}
                          onClick={addOptionChip}
                        >
                          {t("noteProperties.addOptionButton")}
                        </button>
                      </div>
                    </div>
                  )}
                  {addPropError && (
                    <div className="db-inline-error" role="alert" aria-live="assertive">
                      {addPropError}
                    </div>
                  )}
                  <div className="ws-create-actions">
                    <Dialog.Close asChild>
                      <button type="button" className="btn line" disabled={addPropBusy}>
                        {t("common.cancel")}
                      </button>
                    </Dialog.Close>
                    <button
                      type="submit"
                      className="btn pri"
                      disabled={addPropBusy || !newPropName.trim() || manualIdInvalid}
                    >
                      {t("noteProperties.createPropertyButton")}
                    </button>
                  </div>
                </form>
              </Tabs.Content>
            </Tabs.Root>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </section>
  );
}
