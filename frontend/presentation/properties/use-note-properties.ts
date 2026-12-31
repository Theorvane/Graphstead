import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Collection, CollectionsPort } from "../../contracts/collections";
import type {
  NotePropertiesResponse,
  NotePropertiesUpdate,
  PropertiesPort,
  PropertyDefinition,
} from "../../contracts/properties";
import {
  displayForType,
  ownValue,
  preparePropertyValue,
  type CellError,
} from "../../domain/property-values";
import {
  newSyncSender,
  publishWorkspaceSync,
  subscribeWorkspaceSync,
} from "../../adapters/web/workspace-sync";

export interface NotePropertyDraft {
  value: unknown;
  gen: number;
  expectedRev: number;
  originalValue: unknown;
  hasOriginal: boolean;
}

export interface NotePropertyConflictState {
  propId: string;
  localValue: unknown;
  serverValue: unknown;
  serverRev: number;
  submittedGen: number;
}

type FetchMode = "foreground" | "background";

function errorStatus(error: unknown): number {
  return error && typeof error === "object" && "status" in error
    ? Number((error as { status?: unknown }).status)
    : 0;
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.message : String((error ?? "") as string);
}

export function useNoteProperties({
  propertiesClient,
  collectionsClient,
  noteId,
  workspaceId,
  clearEpoch,
  refreshKey,
  canEdit,
  canEditWorkspace,
  onNotify,
  onRefreshCollections,
}: {
  propertiesClient: PropertiesPort;
  collectionsClient: CollectionsPort;
  noteId: string;
  workspaceId: string;
  clearEpoch: number;
  refreshKey?: string | number;
  canEdit: boolean;
  canEditWorkspace: boolean;
  onNotify: (message: string) => void;
  onRefreshCollections?: () => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const [data, setData] = useState<NotePropertiesResponse | null>(null);
  const [catalog, setCatalog] = useState<PropertyDefinition[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Map<string, string>>(() => new Map());
  const [conflict, setConflict] = useState<NotePropertyConflictState | null>(null);
  const [savingProps, setSavingProps] = useState<Set<string>>(() => new Set());
  const [collapsed, setCollapsed] = useState(false);
  const [extraVisibleIds, setExtraVisibleIds] = useState<string[]>([]);
  const [drafts, setDrafts] = useState<Map<string, NotePropertyDraft>>(() => new Map());
  const [focusPropId, setFocusPropId] = useState<string | null>(null);
  const [linkBusyId, setLinkBusyId] = useState<string | null>(null);

  const identityRef = useRef({ workspaceId, noteId, clearEpoch });
  identityRef.current = { workspaceId, noteId, clearEpoch };
  const canEditRef = useRef(canEdit);
  canEditRef.current = canEdit;
  const canEditWorkspaceRef = useRef(canEditWorkspace);
  canEditWorkspaceRef.current = canEditWorkspace;
  const dataRef = useRef<NotePropertiesResponse | null>(null);
  const draftsRef = useRef<Map<string, NotePropertyDraft>>(new Map());
  const conflictRef = useRef<NotePropertyConflictState | null>(null);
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
  const definitionMapRef = useRef<Map<string, PropertyDefinition>>(new Map());
  const refreshRef = useRef<(mode: FetchMode) => void>(() => {});
  const onRefreshCollectionsRef = useRef(onRefreshCollections);
  onRefreshCollectionsRef.current = onRefreshCollections;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;
  const aliveRef = useRef(true);

  function captureToken() {
    return { gen: genRef.current };
  }
  function tokenValid(token: { gen: number }): boolean {
    return aliveRef.current && token.gen === genRef.current;
  }
  function commitData(next: NotePropertiesResponse | null) {
    dataRef.current = next;
    setData(next);
  }
  function setDraftsMap(next: Map<string, NotePropertyDraft>) {
    draftsRef.current = next;
    setDrafts(next);
  }
  function updateConflict(next: NotePropertyConflictState | null) {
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
    setFocusPropId(null);
  }
  function handlePermissionLoss(token: { gen: number }, status: number) {
    if (!tokenValid(token)) return;
    genRef.current += 1;
    clearProtectedData();
    setLoading(false);
    setLoadError(status === 403 ? tRef.current("noteProperties.noAccess") : null);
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
      const res = await propertiesClient.getNote(noteId, controller.signal);
      if (!tokenValid(token) || seq !== loadSeqRef.current || controller.signal.aborted) return;
      if (!res || res.note_id !== noteId) return;
      if (Array.isArray(res.definitions)) setCatalog(res.definitions);
      const incomingRev = typeof res.properties_rev === "number" ? res.properties_rev : 0;
      if (incomingRev < ackRevRef.current) return;
      ackRevRef.current = incomingRev;
      commitData(res);
      const currentConflict = conflictRef.current;
      if (currentConflict) {
        updateConflict({
          ...currentConflict,
          serverValue: ownValue(res.properties, currentConflict.propId) ?? null,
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
        setLoadError(
          err instanceof Error && err.message
            ? err.message
            : tRef.current("noteProperties.loadError"),
        );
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
    token: { gen: number },
    propId: string,
    localValue: unknown,
    submittedGen: number,
  ) {
    let latest: NotePropertiesResponse | null = null;
    try {
      latest = await propertiesClient.getNote(noteId);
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
    setSaveError(tRef.current("noteProperties.conflictNotice"));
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
    token: { gen: number },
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
        const res = await propertiesClient.updateNote(noteId, {
          expected_rev: expectedRev,
          properties: { [propId]: value },
        });
        if (!tokenValid(token)) return false;
        if (!res || res.note_id !== noteId) return false;
        const responseRev =
          typeof res.properties_rev === "number" ? res.properties_rev : ackRevRef.current;
        if (responseRev >= ackRevRef.current) {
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
          if (onRefreshCollectionsRef.current) {
            try {
              void Promise.resolve(onRefreshCollectionsRef.current()).catch(() => {});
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
        const message =
          err instanceof Error && err.message
            ? err.message
            : tRef.current("noteProperties.saveError");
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

  function messageForCode(code: CellError | "invalid_text" | "invalid_value"): string {
    const key =
      code === "invalid_number"
        ? "noteProperties.invalidNumber"
        : code === "invalid_url"
          ? "noteProperties.invalidUrl"
          : code === "invalid_value" || code === "invalid_option"
            ? "noteProperties.invalidOption"
            : code === "invalid_list"
              ? "noteProperties.maxMulti"
              : code === "unknown_option"
                ? "noteProperties.unknownOption"
                : code === "invalid_date"
                  ? "noteProperties.invalidDate"
                  : code === "too_long" || code === "invalid_text"
                    ? "noteProperties.invalidText"
                    : "noteProperties.invalidValue";
    const vars = code === "invalid_list" ? { max: 20 } : undefined;
    return String(tRef.current(key as never, vars as never));
  }

  function commitDraft(propId: string): Promise<boolean> {
    const token = captureToken();
    const entry = draftsRef.current.get(propId);
    if (!entry) return Promise.resolve(true);
    if (!tokenValid(token) || !canEditRef.current || conflictRef.current)
      return Promise.resolve(false);
    const def = definitionMapRef.current.get(propId);
    if (!def) return Promise.resolve(true);
    const existingInflight = inflightGensRef.current.get(entry.gen);
    if (existingInflight) return existingInflight;
    const pending = pendingValuesRef.current.get(propId);
    const baselineRaw = pending ? pending.value : entry.originalValue;
    const hasBaseline = pending ? true : entry.hasOriginal;
    const prepared = preparePropertyValue(def, entry.value, baselineRaw, hasBaseline);
    if (!prepared.ok) {
      setRowError(propId, messageForCode(prepared.code));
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
      setSaveError(tRef.current("noteProperties.conflictNotice"));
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

  /** Apply the local draft over the freshly fetched server base. */
  async function applyMine() {
    const current = conflictRef.current;
    if (!current || !canEditRef.current) return;
    updateConflict(null);
    setSaveError(null);
    const baseRev = ackRevRef.current;
    const currentData = dataRef.current;
    const hasOriginal = currentData
      ? Object.prototype.hasOwnProperty.call(currentData.properties, current.propId)
      : false;
    const originalValue = currentData
      ? ownValue(currentData.properties, current.propId)
      : undefined;
    const existing = draftsRef.current.get(current.propId);
    draftGenRef.current += 1;
    const next = new Map(draftsRef.current);
    next.set(current.propId, {
      value: current.localValue,
      gen: draftGenRef.current,
      expectedRev: baseRev,
      originalValue,
      hasOriginal: existing?.hasOriginal ?? hasOriginal,
    });
    setDraftsMap(next);
    await commitDraft(current.propId);
  }

  function discardConflict() {
    const current = conflictRef.current;
    if (!current) return;
    updateConflict(null);
    setSaveError(null);
    revertDraft(current.propId);
  }

  async function retrySave(propId: string) {
    if (!draftsRef.current.has(propId)) return;
    await commitDraft(propId);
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
      if (
        msg.noteId &&
        msg.noteId !== noteId &&
        msg.kind !== "catalog" &&
        msg.kind !== "schema" &&
        msg.kind !== "collections"
      ) {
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

  const allDefinitions = useMemo(() => {
    const map = new Map<string, PropertyDefinition>();
    for (const def of catalog) map.set(def.id, def);
    for (const def of data?.definitions ?? []) {
      const existing = map.get(def.id);
      map.set(def.id, existing ? { ...existing, ...def } : def);
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [catalog, data]);

  const definitionMap = useMemo(
    () => new Map(allDefinitions.map((def) => [def.id, def])),
    [allDefinitions],
  );
  definitionMapRef.current = definitionMap;

  const visiblePropDefs = useMemo(() => {
    const ids = new Set<string>();
    const out: PropertyDefinition[] = [];
    const add = (id: string) => {
      if (ids.has(id)) return;
      const def = definitionMap.get(id);
      if (!def) return;
      ids.add(id);
      out.push(def);
    };
    if (data) {
      for (const membership of data.collections) {
        for (const field of membership.properties ?? []) add(field.id);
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
  const unusedDefinitions = useMemo(
    () => allDefinitions.filter((def) => !visibleIdSet.has(def.id)),
    [allDefinitions, visibleIdSet],
  );

  useEffect(() => {
    if (!focusPropId) return;
    let cancelled = false;
    const frame = requestAnimationFrame(() => {
      if (cancelled) return;
      const node = document.querySelector<HTMLElement>(
        `[data-prop-id="${CSS.escape(focusPropId)}"]`,
      );
      if (node) {
        const target = node.querySelector<HTMLElement>(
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

  async function openCollection(colId: string, onOpenCollection: (id: string) => void) {
    const token = captureToken();
    const ok = await flushDrafts();
    if (!tokenValid(token)) return;
    if (!ok) return;
    onOpenCollection(colId);
  }

  async function linkCollection(collection: Collection): Promise<boolean> {
    if (!canEditWorkspaceRef.current) return false;
    const token = captureToken();
    setSaveError(null);
    setLinkBusyId(collection.id);
    try {
      let response: Awaited<ReturnType<CollectionsPort["attachNotes"]>>;
      try {
        response = await collectionsClient.attachNotes(collection.id, {
          expected_collection_rev: collection.rev,
          note_ids: [noteId],
        });
      } catch (err) {
        if (!tokenValid(token)) return false;
        if (errorStatus(err) !== 409 || errorCode(err) !== "collection_changed") throw err;
        const fresh = await collectionsClient.get(collection.id);
        if (!tokenValid(token)) return false;
        response = await collectionsClient.attachNotes(collection.id, {
          expected_collection_rev: fresh.rev,
          note_ids: [noteId],
        });
      }
      if (!tokenValid(token)) return false;
      if (!response || !Array.isArray(response.attached)) return false;
      onNotifyRef.current(t("noteProperties.attachedToast", { name: collection.name }));
      publishWorkspaceSync({ workspaceId, noteId, kind: "collections" }, senderRef.current);
      await fetchSnapshot("background");
      if (!tokenValid(token)) return false;
      if (onRefreshCollectionsRef.current) {
        try {
          await Promise.resolve(onRefreshCollectionsRef.current());
        } catch {}
      }
      return true;
    } catch (err) {
      if (!tokenValid(token)) return false;
      const status = errorStatus(err);
      if (status === 403 || status === 404) {
        handlePermissionLoss(token, status);
        return false;
      }
      setSaveError(
        err instanceof Error && err.message ? err.message : t("noteProperties.saveError"),
      );
      return false;
    } finally {
      if (tokenValid(token)) setLinkBusyId(null);
    }
  }

  function reuseDefinition(def: PropertyDefinition) {
    setExtraVisibleIds((prev) => (prev.includes(def.id) ? prev : [...prev, def.id]));
    setFocusPropId(def.id);
  }

  async function definitionCreated(def: PropertyDefinition) {
    setCatalog((prev) => [...prev.filter((d) => d.id !== def.id), def]);
    const prevData = dataRef.current;
    if (prevData) {
      const definitions = [...prevData.definitions.filter((d) => d.id !== def.id), def].sort(
        (a, b) => a.name.localeCompare(b.name),
      );
      commitData({ ...prevData, definitions });
    }
    setExtraVisibleIds((prev) => (prev.includes(def.id) ? prev : [...prev, def.id]));
    setFocusPropId(def.id);
    publishWorkspaceSync({ workspaceId, noteId, kind: "catalog" }, senderRef.current);
    if (onRefreshCollectionsRef.current) {
      try {
        void Promise.resolve(onRefreshCollectionsRef.current()).catch(() => {});
      } catch {}
    }
  }

  return {
    data,
    definitions: allDefinitions,
    definitionMap,
    visiblePropDefs,
    unusedDefinitions,
    loading,
    loadError,
    saveError,
    rowErrors,
    conflict,
    savingProps,
    collapsed,
    setCollapsed,
    drafts,
    linkBusyId,
    setRowError,
    setDraftValue,
    changeAndCommit,
    commitDraft,
    revertDraft,
    flushDrafts,
    retrySave,
    applyMine,
    discardConflict,
    openCollection,
    linkCollection,
    reuseDefinition,
    definitionCreated,
    displayValue: displayForType,
    refresh: () => fetchSnapshot("background"),
    reload: () => fetchSnapshot("foreground"),
  };
}
