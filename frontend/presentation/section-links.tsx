import React, { useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useTranslation } from "react-i18next";
import type {
  HeadingAnchorInfo,
  HeadingListResult,
  Note,
  NotePermissions,
  SectionBacklinkEntry,
  SectionBacklinkGroup,
  SectionBacklinkGroupPage,
  SectionBacklinksResult,
  SectionLink,
  SectionLinkDelete,
  SectionLinkDeleteRequest,
  SectionLinkUpdateRequest,
  WikiClient,
} from "../contracts/wiki";
import { isComposing } from "./events";
import { KnowledgeSection } from "./knowledge-section";
import { sectionLinksCopy, sectionLinksText } from "./section-links-copy";
import "./section-links.css";

const GROUP_LIMIT = 50;

type SummaryState =
  | { kind: "hidden" }
  | { kind: "loading" }
  | { kind: "pending"; noteId: string; rev: number | null }
  | { kind: "error"; noteId: string }
  | { kind: "ready"; noteId: string; rev: number; groups: SectionBacklinkGroup[] };

interface GroupPageState {
  expanded: boolean;
  entries: SectionBacklinkEntry[] | null;
  loading: boolean;
  error: boolean;
  hasMore: boolean;
  nextCursor: string | null;
}

interface RepairTarget {
  token: number;
  entry: SectionBacklinkEntry;
  group: SectionBacklinkGroup;
  targetNoteId: string;
  targetTitle: string;
  opener: HTMLElement | null;
}

function errorStatus(error: unknown): number | undefined {
  if (error && typeof error === "object" && "status" in error) {
    const status = Number((error as { status?: unknown }).status);
    return Number.isFinite(status) && status > 0 ? status : undefined;
  }
  return undefined;
}

function groupTitle(
  group: SectionBacklinkGroup,
  copy: ReturnType<typeof sectionLinksCopy>,
): string {
  if (group.state === "live") return group.title ?? "";
  return group.state === "deleted" ? copy.groupRetiredDeleted : copy.groupRetiredAmbiguous;
}

function emptyGroupPage(expanded: boolean): GroupPageState {
  return {
    expanded,
    entries: null,
    loading: false,
    error: false,
    hasMore: false,
    nextCursor: null,
  };
}

export function SectionBacklinksPanel({
  api,
  noteId,
  noteRev,
  workspaceKey,
  suppressed = false,
  onOpenNote,
  onCopyHeadingLink,
  onResolveAnchor,
  onNotify,
  refreshToken = 0,
}: {
  api: WikiClient;
  noteId: string | null;
  noteRev: number | null;
  workspaceKey: string;
  suppressed?: boolean;
  onOpenNote: (id: string) => void;
  onCopyHeadingLink?: (anchorId: string) => void;
  onResolveAnchor?: (anchorId: string) => void;
  onNotify?: (message: string) => void;
  refreshToken?: number;
}) {
  const { i18n } = useTranslation();
  const copy = sectionLinksCopy(i18n.resolvedLanguage ?? i18n.language);
  const [summary, setSummary] = useState<SummaryState>({ kind: "hidden" });
  const [groupPages, setGroupPages] = useState<Record<string, GroupPageState>>({});
  const [sourcePermissions, setSourcePermissions] = useState<Record<string, boolean>>({});
  const [reloadTick, setReloadTick] = useState(0);
  const [repair, setRepair] = useState<RepairTarget | null>(null);
  const [repairOpen, setRepairOpen] = useState(false);
  const repairSerial = useRef(0);
  const repairActiveToken = useRef(0);
  const repairStateToken = useRef(0);
  repairStateToken.current = repair?.token ?? 0;
  const summarySeq = useRef(0);
  const summaryCtrl = useRef<AbortController | null>(null);
  const groupSeq = useRef(new Map<string, number>());
  const groupCtrl = useRef(new Map<string, AbortController>());
  const permissionCtrl = useRef(new Map<string, AbortController>());
  const permissionPending = useRef(new Set<string>());
  const permissionDone = useRef(new Set<string>());
  const permissionGen = useRef(0);
  const summaryRef = useRef<SummaryState>({ kind: "hidden" });
  summaryRef.current = summary;
  const scopeRef = useRef({ noteId, noteRev, workspaceKey, suppressed });
  scopeRef.current = { noteId, noteRev, workspaceKey, suppressed };

  function abortGroups() {
    for (const controller of groupCtrl.current.values()) controller.abort();
    groupCtrl.current.clear();
  }

  function abortSourcePermissions() {
    permissionGen.current += 1;
    for (const controller of permissionCtrl.current.values()) controller.abort();
    permissionCtrl.current.clear();
    permissionPending.current.clear();
    permissionDone.current.clear();
  }

  function resetGroups() {
    abortGroups();
    abortSourcePermissions();
    groupSeq.current.clear();
    setGroupPages({});
    setSourcePermissions({});
  }

  function hidePanel() {
    summarySeq.current += 1;
    summaryCtrl.current?.abort();
    summaryCtrl.current = null;
    abortGroups();
    abortSourcePermissions();
    groupSeq.current.clear();
    setSummary({ kind: "hidden" });
    setGroupPages({});
    setSourcePermissions({});
    setRepairOpen(false);
    setRepair(null);
  }

  function reloadFresh() {
    summarySeq.current += 1;
    summaryCtrl.current?.abort();
    summaryCtrl.current = null;
    abortGroups();
    abortSourcePermissions();
    groupSeq.current.clear();
    setSummary({ kind: "loading" });
    setGroupPages({});
    setSourcePermissions({});
    setRepairOpen(false);
    setRepair(null);
    setReloadTick((tick) => tick + 1);
  }

  useEffect(() => {
    const seq = ++summarySeq.current;
    summaryCtrl.current?.abort();
    resetGroups();
    if (suppressed || !noteId || noteRev === null) {
      setSummary({ kind: "hidden" });
      return;
    }
    const ctrl = new AbortController();
    summaryCtrl.current = ctrl;
    setSummary({ kind: "loading" });
    const current = () =>
      seq === summarySeq.current &&
      !ctrl.signal.aborted &&
      scopeRef.current.noteId === noteId &&
      scopeRef.current.noteRev === noteRev &&
      scopeRef.current.workspaceKey === workspaceKey &&
      !scopeRef.current.suppressed;
    void (async () => {
      try {
        const result = await api<SectionBacklinksResult>(
          `/notes/${encodeURIComponent(noteId)}/section-backlinks`,
          { signal: ctrl.signal },
        );
        if (!current()) return;
        if ("status" in result) {
          setSummary({ kind: "pending", noteId, rev: result.rev ?? null });
          return;
        }
        if ("groups" in result) {
          setSummary({ kind: "ready", noteId, rev: result.rev, groups: result.groups });
        }
      } catch (error) {
        if (!current()) return;
        const status = errorStatus(error);
        if (status === 401 || status === 403 || status === 404) {
          hidePanel();
          return;
        }
        if (status === undefined) {
          hidePanel();
          return;
        }
        setSummary({ kind: "error", noteId });
      }
    })();
    return () => {
      ctrl.abort();
      if (summaryCtrl.current === ctrl) summaryCtrl.current = null;
      abortGroups();
    };
  }, [api, noteId, noteRev, workspaceKey, suppressed, reloadTick, refreshToken]);

  useEffect(
    () => () => {
      abortGroups();
      abortSourcePermissions();
    },
    [],
  );
  const scopeKey = `${noteId ?? ""}|${workspaceKey}|${noteRev ?? 0}`;
  const repairScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (repairScopeRef.current === scopeKey) return;
    repairScopeRef.current = scopeKey;
    repairActiveToken.current = 0;
    setRepairOpen(false);
    setRepair(null);
  }, [scopeKey]);

  async function loadSourcePermissions(sourceIds: string[]) {
    if (!api) return;
    const generation = permissionGen.current;
    const noteAt = noteId;
    const workspaceAt = workspaceKey;
    const current = (ctrl: AbortController) =>
      generation === permissionGen.current &&
      !ctrl.signal.aborted &&
      scopeRef.current.noteId === noteAt &&
      scopeRef.current.workspaceKey === workspaceAt &&
      !scopeRef.current.suppressed;
    for (const sourceId of sourceIds) {
      if (permissionDone.current.has(sourceId) || permissionPending.current.has(sourceId)) continue;
      permissionPending.current.add(sourceId);
      const ctrl = new AbortController();
      permissionCtrl.current.set(sourceId, ctrl);
      void (async () => {
        try {
          const permissions = await api<NotePermissions>(
            `/notes/${encodeURIComponent(sourceId)}/permissions`,
            { signal: ctrl.signal },
          );
          if (!current(ctrl)) return;
          const writable =
            Boolean(permissions) &&
            permissions.id === sourceId &&
            permissions.read === true &&
            permissions.write === true;
          permissionDone.current.add(sourceId);
          setSourcePermissions((previous) => ({ ...previous, [sourceId]: writable }));
        } catch (error) {
          if (!current(ctrl)) return;
          const status = errorStatus(error);
          if (status === 401) return;
          if (status === 403 || status === 404) {
            reloadFresh();
            return;
          }
          permissionDone.current.add(sourceId);
          setSourcePermissions((previous) => ({ ...previous, [sourceId]: false }));
        } finally {
          if (permissionCtrl.current.get(sourceId) === ctrl) {
            permissionCtrl.current.delete(sourceId);
          }
          permissionPending.current.delete(sourceId);
        }
      })();
    }
  }

  useEffect(() => {
    if (summary.kind !== "ready") return;
    const sourceIds = new Set<string>();
    for (const [anchorId, page] of Object.entries(groupPages)) {
      const group = summary.groups.find((item) => item.anchor_id === anchorId);
      if (!group || group.state === "live" || !page.expanded || !page.entries) continue;
      for (const entry of page.entries) sourceIds.add(entry.source_note_id);
    }
    if (sourceIds.size > 0) void loadSourcePermissions([...sourceIds]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [summary, groupPages, api, noteId, workspaceKey]);

  async function loadGroup(anchorId: string, cursor: string | null) {
    const snapshot = summaryRef.current;
    if (snapshot.kind !== "ready" || snapshot.noteId !== noteId) return;
    const seq = (groupSeq.current.get(anchorId) ?? 0) + 1;
    groupSeq.current.set(anchorId, seq);
    groupCtrl.current.get(anchorId)?.abort();
    const ctrl = new AbortController();
    groupCtrl.current.set(anchorId, ctrl);
    const workspaceAtRequest = workspaceKey;
    setGroupPages((previous) => {
      const page = previous[anchorId];
      return {
        ...previous,
        [anchorId]: {
          expanded: page?.expanded ?? true,
          entries: cursor ? (page?.entries ?? null) : null,
          loading: true,
          error: false,
          hasMore: cursor ? (page?.hasMore ?? false) : false,
          nextCursor: cursor ? (page?.nextCursor ?? null) : null,
        },
      };
    });
    const current = () =>
      seq === groupSeq.current.get(anchorId) &&
      !ctrl.signal.aborted &&
      scopeRef.current.noteId === noteId &&
      scopeRef.current.workspaceKey === workspaceAtRequest &&
      summaryRef.current.kind === "ready" &&
      summaryRef.current.noteId === noteId;
    try {
      const path =
        `/notes/${encodeURIComponent(noteId)}/section-backlinks?anchor=${encodeURIComponent(anchorId)}&limit=${GROUP_LIMIT}` +
        (cursor ? `&cursor=${encodeURIComponent(cursor)}` : "");
      const result = await api<SectionBacklinksResult>(path, { signal: ctrl.signal });
      if (!current()) return;
      if ("status" in result) {
        hidePanel();
        setSummary({ kind: "pending", noteId, rev: result.rev ?? null });
        return;
      }
      if (!("entries" in result)) return;
      if (result.rev !== snapshot.rev) {
        reloadFresh();
        return;
      }
      const page = result as SectionBacklinkGroupPage;
      setGroupPages((previous) => {
        const prior = previous[anchorId];
        const merged =
          cursor === null
            ? page.entries
            : [...(prior?.entries ?? []), ...page.entries].filter(
                (entry, index, all) =>
                  all.findIndex((item) => item.link_id === entry.link_id) === index,
              );
        return {
          ...previous,
          [anchorId]: {
            ...emptyGroupPage(true),
            ...prior,
            expanded: true,
            entries: merged,
            loading: false,
            error: false,
            hasMore: page.has_more,
            nextCursor: page.next_cursor,
          },
        };
      });
    } catch (error) {
      if (!current()) return;
      const status = errorStatus(error);
      if (status === 401 || status === 403 || status === 404) {
        hidePanel();
        return;
      }
      if (status === 409) {
        reloadFresh();
        return;
      }
      setGroupPages((previous) => {
        const prior = previous[anchorId];
        return {
          ...previous,
          [anchorId]: {
            ...emptyGroupPage(prior?.expanded ?? true),
            ...prior,
            loading: false,
            error: true,
          },
        };
      });
    }
  }

  function toggleGroup(group: SectionBacklinkGroup) {
    const page = groupPages[group.anchor_id];
    const expanding = !(page?.expanded ?? false);
    setGroupPages((previous) => ({
      ...previous,
      [group.anchor_id]: {
        ...(previous[group.anchor_id] ?? emptyGroupPage(false)),
        expanded: expanding,
      },
    }));
    if (expanding && !page?.entries && !page?.loading) {
      void loadGroup(group.anchor_id, null);
    }
  }

  function openRepair(
    event: React.MouseEvent<HTMLButtonElement>,
    entry: SectionBacklinkEntry,
    group: SectionBacklinkGroup,
  ) {
    if (summary.kind !== "ready") return;
    const token = ++repairSerial.current;
    repairActiveToken.current = token;
    setRepair({
      token,
      entry,
      group,
      targetNoteId: summary.noteId,
      targetTitle: group.title ?? "",
      opener: event.currentTarget,
    });
    setRepairOpen(true);
  }

  function repairDenied(token: number) {
    if (repairActiveToken.current !== token) return;
    repairActiveToken.current = 0;
    hidePanel();
    onNotify?.(copy.unavailable);
  }

  function repairCompleted(token: number, message: string) {
    if (repairActiveToken.current !== token) return;
    repairActiveToken.current = 0;
    setRepairOpen(false);
    onNotify?.(message);
    setReloadTick((tick) => tick + 1);
  }

  function revalidateKeepRepair(token: number) {
    if (repairActiveToken.current !== token) return;
    summarySeq.current += 1;
    summaryCtrl.current?.abort();
    summaryCtrl.current = null;
    abortGroups();
    abortSourcePermissions();
    groupSeq.current.clear();
    setSummary({ kind: "loading" });
    setGroupPages({});
    setSourcePermissions({});
    setReloadTick((tick) => tick + 1);
  }

  if (suppressed) return null;
  const showPanel = summary.kind !== "hidden" && summary.kind !== "loading";
  const readyGroups = summary.kind === "ready" ? summary.groups : [];

  return (
    <>
      {showPanel && (
        <KnowledgeSection
          title={copy.sectionBacklinksTitle}
          count={summary.kind === "ready" ? readyGroups.length : undefined}
        >
          <div className="section-backlinks" data-section-backlinks="true">
            {summary.kind === "pending" && (
              <div className="section-pending">
                <p className="section-picker-status" role="status">
                  {copy.pendingHeading}
                </p>
                <button type="button" className="btn line" onClick={() => reloadFresh()}>
                  {copy.retry}
                </button>
              </div>
            )}
            {summary.kind === "error" && (
              <div className="section-pending">
                <p className="section-feedback" role="alert" data-tone="error">
                  {copy.loadError}
                </p>
                <button type="button" className="btn line" onClick={() => reloadFresh()}>
                  {copy.retry}
                </button>
              </div>
            )}
            {summary.kind === "ready" && readyGroups.length === 0 && (
              <p className="none">{copy.noSectionBacklinks}</p>
            )}
            {summary.kind === "ready" &&
              readyGroups.map((group) => {
                const page = groupPages[group.anchor_id];
                const expanded = page?.expanded ?? false;
                const title = groupTitle(group, copy);
                const entriesId = `section-backlinks-${group.anchor_id}`;
                return (
                  <div
                    className="section-group"
                    data-section-group={group.anchor_id}
                    data-state={group.state}
                    key={group.anchor_id}
                  >
                    <div className="section-group-header">
                      <button
                        type="button"
                        className="section-group-toggle"
                        aria-expanded={expanded}
                        aria-controls={entriesId}
                        aria-label={sectionLinksText(copy, "groupLabel", { title })}
                        onClick={() => toggleGroup(group)}
                      >
                        <span className="section-group-title">
                          <span className="section-group-chevron" aria-hidden="true">
                            {expanded ? "▾" : "▸"}
                          </span>
                          <span>{title}</span>
                        </span>
                        <span className="section-group-meta">
                          <span className="section-group-count">
                            {sectionLinksText(copy, "sectionBacklinksCount", {
                              count: group.source_count,
                            })}
                          </span>
                          {group.state !== "live" && group.retired_rev !== null && (
                            <span>
                              {sectionLinksText(copy, "retiredAtRevision", {
                                rev: group.retired_rev,
                              })}
                            </span>
                          )}
                        </span>
                      </button>
                      {group.state === "live" && onResolveAnchor && (
                        <button
                          type="button"
                          className="section-copy-link section-jump-link"
                          aria-label={copy.jumpToHeading}
                          title={copy.jumpToHeading}
                          onClick={() => onResolveAnchor(group.anchor_id)}
                        >
                          <span aria-hidden="true">▸</span>
                        </button>
                      )}
                      {group.state === "live" && onCopyHeadingLink && (
                        <button
                          type="button"
                          className="section-copy-link"
                          aria-label={copy.copyHeadingLink}
                          title={copy.copyHeadingLink}
                          onClick={() => onCopyHeadingLink(group.anchor_id)}
                        >
                          <span aria-hidden="true">⧉</span>
                        </button>
                      )}
                    </div>
                    {expanded && (
                      <div className="section-entries" id={entriesId}>
                        {page?.loading && page.entries === null && (
                          <p className="section-panel-note" role="status">
                            {copy.loading}
                          </p>
                        )}
                        {page?.error && (
                          <div className="section-pending">
                            <p className="section-feedback" role="alert" data-tone="error">
                              {copy.loadError}
                            </p>
                            <button
                              type="button"
                              className="btn line"
                              onClick={() => void loadGroup(group.anchor_id, null)}
                            >
                              {copy.retry}
                            </button>
                          </div>
                        )}
                        {page?.entries?.length === 0 && page.entries !== null && (
                          <p className="none">{copy.noSources}</p>
                        )}
                        {page?.entries?.map((entry) => {
                          const label =
                            entry.label_mode === "static"
                              ? (entry.caption ?? "")
                              : (group.title ?? copy.liveCaption);
                          return (
                            <div className="section-entry" key={entry.link_id}>
                              <button
                                type="button"
                                className="section-entry-open"
                                aria-label={sectionLinksText(copy, "openSource", {
                                  title: entry.source_title,
                                })}
                                onClick={() => onOpenNote(entry.source_note_id)}
                              >
                                <b>{entry.source_title}</b>
                                <span>
                                  {entry.label_mode === "static"
                                    ? copy.staticCaption
                                    : copy.liveCaption}
                                  {" · "}
                                  {label}
                                </span>
                              </button>
                              {group.state !== "live" &&
                                sourcePermissions[entry.source_note_id] === true && (
                                  <button
                                    type="button"
                                    className="section-repair-button"
                                    aria-label={`${copy.repairLink}: ${entry.source_title}`}
                                    onClick={(event) => openRepair(event, entry, group)}
                                  >
                                    {copy.repairLink}
                                  </button>
                                )}
                            </div>
                          );
                        })}
                        {page?.hasMore && page.nextCursor && (
                          <button
                            type="button"
                            className="btn line section-load-more"
                            disabled={page.loading}
                            onClick={() => void loadGroup(group.anchor_id, page.nextCursor)}
                          >
                            {page.loading ? copy.loading : copy.loadMore}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
          </div>
        </KnowledgeSection>
      )}
      {repair && (
        <SectionRepairDialog
          key={repair.token}
          open={repairOpen}
          target={repair}
          api={api}
          copy={copy}
          onRequestClose={() => {
            repairActiveToken.current = 0;
            setRepairOpen(false);
          }}
          onCloseAutoFocus={(token) => {
            if (repairStateToken.current !== token) return;
            const opener = repair.opener;
            setRepair(null);
            if (opener?.isConnected) opener.focus();
          }}
          onBindingStale={revalidateKeepRepair}
          onDenied={repairDenied}
          onCompleted={repairCompleted}
        />
      )}
    </>
  );
}

function SectionRepairDialog({
  open,
  target,
  api,
  copy,
  onRequestClose,
  onCloseAutoFocus,
  onBindingStale,
  onDenied,
  onCompleted,
}: {
  open: boolean;
  target: RepairTarget;
  api: WikiClient;
  copy: ReturnType<typeof sectionLinksCopy>;
  onRequestClose: () => void;
  onCloseAutoFocus: (token: number) => void;
  onBindingStale: (token: number) => void;
  onDenied: (token: number) => void;
  onCompleted: (token: number, message: string) => void;
}) {
  const [status, setStatus] = useState<"loading" | "pending" | "ready" | "readonly" | "error">(
    "loading",
  );
  const [sourceRev, setSourceRev] = useState<number | null>(null);
  const [headingsRev, setHeadingsRev] = useState<number | null>(null);
  const [headings, setHeadings] = useState<HeadingAnchorInfo[]>([]);
  const [sourceTitle, setSourceTitle] = useState(target.entry.source_title);
  const [selectedAnchorId, setSelectedAnchorId] = useState<string | null>(null);
  const [binding, setBinding] = useState<{
    link_version: number;
    label_mode: "live" | "static";
    caption: string | null;
  }>({
    link_version: target.entry.link_version,
    label_mode: target.entry.label_mode,
    caption: target.entry.caption,
  });
  const [staleBinding, setStaleBinding] = useState<"moved" | "gone" | "inconclusive" | null>(null);
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [removeConfirm, setRemoveConfirm] = useState(false);
  const [feedback, setFeedback] = useState<{
    tone: "error" | "success" | "info";
    text: string;
  } | null>(null);
  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const patchCtrl = useRef<AbortController | null>(null);
  const deleteCtrl = useRef<AbortController | null>(null);
  const mutationSeq = useRef(0);
  const pendingRefreshRef = useRef(false);
  const refreshInFlightRef = useRef(false);
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selectedAnchorId;
  const mountedRef = useRef(false);
  const openRef = useRef(open);
  openRef.current = open;

  function current(ctrl: AbortController, seq?: number) {
    return (
      mountedRef.current &&
      openRef.current &&
      !ctrl.signal.aborted &&
      (seq === undefined || seq === seqRef.current)
    );
  }

  function clearSensitive() {
    abortRef.current?.abort();
    abortRef.current = null;
    patchCtrl.current?.abort();
    patchCtrl.current = null;
    deleteCtrl.current?.abort();
    deleteCtrl.current = null;
    setHeadings([]);
    setSelectedAnchorId(null);
    setSourceRev(null);
    setHeadingsRev(null);
    setSourceTitle("");
    setStaleBinding(null);
    setFeedback(null);
    pendingRefreshRef.current = false;
    setStatus("error");
  }

  async function scanAnchorForBinding(
    ctrl: AbortController,
    anchorId: string,
  ): Promise<
    | { kind: "found"; entry: SectionBacklinkEntry; anchorId: string }
    | { kind: "notfound" }
    | { kind: "pending" }
    | { kind: "inconclusive" }
  > {
    let cursor: string | null = null;
    let exhausted = false;
    for (let pageIndex = 0; pageIndex < 50; pageIndex += 1) {
      let path = `/notes/${encodeURIComponent(target.targetNoteId)}/section-backlinks?anchor=${encodeURIComponent(anchorId)}&limit=100`;
      if (cursor) path += `&cursor=${encodeURIComponent(cursor)}`;
      try {
        const result = await api<SectionBacklinksResult>(path, { signal: ctrl.signal });
        if ("status" in result) return { kind: "pending" };
        if (!("entries" in result)) return { kind: "notfound" };
        const found = result.entries.find(
          (entry) =>
            entry.link_id.toLowerCase() === target.entry.link_id.toLowerCase() &&
            entry.source_note_id.toLowerCase() === target.entry.source_note_id.toLowerCase(),
        );
        if (found) return { kind: "found", entry: found, anchorId };
        if (!result.has_more || !result.next_cursor) {
          exhausted = true;
          break;
        }
        cursor = result.next_cursor;
      } catch (error) {
        if (errorStatus(error) === 404) return { kind: "notfound" };
        throw error;
      }
    }
    return exhausted ? { kind: "notfound" } : { kind: "inconclusive" };
  }

  async function readAuthorizedBinding(ctrl: AbortController) {
    const old = await scanAnchorForBinding(ctrl, target.group.anchor_id);
    if (old.kind !== "notfound") return old;
    const summary = await api<SectionBacklinksResult>(
      `/notes/${encodeURIComponent(target.targetNoteId)}/section-backlinks`,
      { signal: ctrl.signal },
    );
    if ("status" in summary) return { kind: "pending" as const };
    if (!("groups" in summary)) return { kind: "notfound" as const };
    for (const group of summary.groups) {
      if (group.anchor_id.toLowerCase() === target.group.anchor_id.toLowerCase()) continue;
      const found = await scanAnchorForBinding(ctrl, group.anchor_id);
      if (found.kind !== "notfound") return found;
    }
    return { kind: "notfound" as const };
  }

  async function loadData(keepSelection: boolean, keepId?: string | null) {
    pendingRefreshRef.current = false;
    const seq = ++seqRef.current;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const wanted = keepSelection ? (keepId ?? selectedRef.current) : null;
    setStatus("loading");
    setFeedback(null);
    setConflict(false);
    setRemoveConfirm(false);
    setStaleBinding(null);
    try {
      const [source, permissions, headingResult] = await Promise.all([
        api<Note>(`/notes/${encodeURIComponent(target.entry.source_note_id)}`, {
          signal: ctrl.signal,
        }),
        api<NotePermissions>(
          `/notes/${encodeURIComponent(target.entry.source_note_id)}/permissions`,
          { signal: ctrl.signal },
        ),
        api<HeadingListResult>(`/notes/${encodeURIComponent(target.targetNoteId)}/headings`, {
          signal: ctrl.signal,
        }),
      ]);
      if (!current(ctrl, seq)) return;
      if (!source || source.id !== target.entry.source_note_id || source.deleted) {
        clearSensitive();
        onDenied(target.token);
        return;
      }
      setSourceTitle(source.title || target.entry.source_title);
      if ("status" in headingResult) {
        setSourceRev(source.rev);
        setStatus("pending");
        return;
      }
      if (!("headings" in headingResult) || headingResult.note_id !== target.targetNoteId) {
        clearSensitive();
        onDenied(target.token);
        return;
      }
      setSourceRev(source.rev);
      setHeadingsRev(headingResult.rev);
      setHeadings(headingResult.headings);
      const canWrite =
        permissions.id === target.entry.source_note_id &&
        permissions.read === true &&
        permissions.write === true;
      if (canWrite) {
        const nextSelected =
          wanted && headingResult.headings.some((heading) => heading.anchor_id === wanted)
            ? wanted
            : null;
        setSelectedAnchorId(nextSelected);
        setStatus("ready");
      } else {
        setSelectedAnchorId(null);
        setStatus("readonly");
      }
    } catch (error) {
      if (!current(ctrl, seq)) return;
      const errorCode = errorStatus(error);
      if (errorCode === 401 || errorCode === 403 || errorCode === 404 || errorCode === undefined) {
        clearSensitive();
        onDenied(target.token);
        return;
      }
      setStatus("error");
    }
  }

  async function refreshData() {
    if (busy || refreshInFlightRef.current || !openRef.current) return;
    refreshInFlightRef.current = true;
    pendingRefreshRef.current = true;
    const seq = ++seqRef.current;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setBusy(true);
    setFeedback(null);
    try {
      const [source, permissions, headingResult] = await Promise.all([
        api<Note>(`/notes/${encodeURIComponent(target.entry.source_note_id)}`, {
          signal: ctrl.signal,
        }),
        api<NotePermissions>(
          `/notes/${encodeURIComponent(target.entry.source_note_id)}/permissions`,
          { signal: ctrl.signal },
        ),
        api<HeadingListResult>(`/notes/${encodeURIComponent(target.targetNoteId)}/headings`, {
          signal: ctrl.signal,
        }),
      ]);
      if (!current(ctrl, seq)) return;
      if (!source || source.id !== target.entry.source_note_id || source.deleted) {
        clearSensitive();
        onDenied(target.token);
        return;
      }
      if ("status" in headingResult) {
        pendingRefreshRef.current = true;
        setSourceRev(source.rev);
        setStatus("pending");
        setBusy(false);
        return;
      }
      if (!("headings" in headingResult) || headingResult.note_id !== target.targetNoteId) {
        clearSensitive();
        onDenied(target.token);
        return;
      }
      const bindingResult = await readAuthorizedBinding(ctrl);
      if (!current(ctrl, seq)) return;
      setSourceTitle(source.title || target.entry.source_title);
      setSourceRev(source.rev);
      setHeadingsRev(headingResult.rev);
      setHeadings(headingResult.headings);
      if (bindingResult.kind === "pending") {
        pendingRefreshRef.current = true;
        setStatus("pending");
        setBusy(false);
        return;
      }
      if (bindingResult.kind === "inconclusive") {
        pendingRefreshRef.current = false;
        setStaleBinding("inconclusive");
        setConflict(false);
        setRemoveConfirm(false);
        setStatus("ready");
        setBusy(false);
        onBindingStale(target.token);
        return;
      }
      if (bindingResult.kind === "notfound") {
        pendingRefreshRef.current = false;
        setStaleBinding("gone");
        setConflict(false);
        setRemoveConfirm(false);
        setStatus("ready");
        setBusy(false);
        onBindingStale(target.token);
        return;
      }
      if (
        bindingResult.anchorId.toLowerCase() !== target.group.anchor_id.toLowerCase() ||
        bindingResult.entry.target_anchor_id.toLowerCase() !== target.group.anchor_id.toLowerCase()
      ) {
        pendingRefreshRef.current = false;
        setStaleBinding("moved");
        setConflict(false);
        setRemoveConfirm(false);
        setStatus("ready");
        setBusy(false);
        onBindingStale(target.token);
        return;
      }
      setBinding({
        link_version: bindingResult.entry.link_version,
        label_mode: bindingResult.entry.label_mode,
        caption: bindingResult.entry.caption,
      });
      setStaleBinding(null);
      setConflict(false);
      setRemoveConfirm(false);
      const canWrite =
        permissions.id === target.entry.source_note_id &&
        permissions.read === true &&
        permissions.write === true;
      if (!canWrite) {
        pendingRefreshRef.current = false;
        setSelectedAnchorId(null);
        setStatus("readonly");
        setBusy(false);
        return;
      }
      pendingRefreshRef.current = false;
      setSelectedAnchorId((currentId) =>
        currentId && headingResult.headings.some((heading) => heading.anchor_id === currentId)
          ? currentId
          : null,
      );
      setStatus("ready");
      setBusy(false);
    } catch (error) {
      if (!current(ctrl, seq)) return;
      setBusy(false);
      const errorCode = errorStatus(error);
      if (errorCode === 401 || errorCode === 403 || errorCode === 404 || errorCode === undefined) {
        clearSensitive();
        onDenied(target.token);
        return;
      }
      setFeedback({ tone: "error", text: copy.unavailable });
    } finally {
      refreshInFlightRef.current = false;
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
      mutationSeq.current += 1;
      abortRef.current?.abort();
      patchCtrl.current?.abort();
      deleteCtrl.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (open) return;
    pendingRefreshRef.current = false;
    seqRef.current += 1;
    mutationSeq.current += 1;
    abortRef.current?.abort();
    patchCtrl.current?.abort();
    deleteCtrl.current?.abort();
  }, [open]);

  useEffect(() => {
    void loadData(false, null);
    // The dialog is keyed by repair identity and opens once per repair target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const oldStateLabel = target.group.state === "deleted" ? copy.deletedState : copy.ambiguousState;
  const oldAnchorTitle = target.targetTitle || target.group.title || target.group.anchor_id;

  async function retarget() {
    if (
      busy ||
      conflict ||
      staleBinding ||
      !selectedAnchorId ||
      sourceRev === null ||
      headingsRev === null ||
      status !== "ready"
    )
      return;
    const mutation = ++mutationSeq.current;
    patchCtrl.current?.abort();
    const ctrl = new AbortController();
    patchCtrl.current = ctrl;
    setBusy(true);
    setFeedback(null);
    const shared = {
      expected_source_rev: sourceRev,
      target_note_id: target.targetNoteId,
      target_anchor_id: selectedAnchorId,
      expected_target_rev: headingsRev,
      expected_old_target_rev: headingsRev,
      expected_link_version: binding.link_version,
    };
    const request: SectionLinkUpdateRequest =
      binding.label_mode === "static"
        ? {
            ...shared,
            label_mode: "static",
            caption: binding.caption ?? "",
          }
        : { ...shared, label_mode: "live" };
    try {
      await api<SectionLink>(
        `/notes/${encodeURIComponent(target.entry.source_note_id)}/section-links/${encodeURIComponent(target.entry.link_id)}`,
        { method: "PATCH", body: request, signal: ctrl.signal },
      );
      if (
        !mountedRef.current ||
        !openRef.current ||
        mutation !== mutationSeq.current ||
        ctrl.signal.aborted
      )
        return;
      setBusy(false);
      setFeedback({ tone: "success", text: copy.repairRetargeted });
      onCompleted(target.token, copy.repairRetargeted);
    } catch (error) {
      if (
        !mountedRef.current ||
        !openRef.current ||
        mutation !== mutationSeq.current ||
        ctrl.signal.aborted
      )
        return;
      setBusy(false);
      const errorCode = errorStatus(error);
      if (errorCode === 401 || errorCode === 403 || errorCode === 404) {
        clearSensitive();
        onDenied(target.token);
        return;
      }
      if (errorCode === 409) {
        setConflict(true);
        setFeedback({ tone: "error", text: copy.conflict });
        return;
      }
      if (errorCode === 410) {
        setFeedback({ tone: "error", text: copy.retiredTarget });
        return;
      }
      setFeedback({ tone: "error", text: copy.unavailable });
    } finally {
      if (patchCtrl.current === ctrl) patchCtrl.current = null;
    }
  }

  async function removeLink() {
    if (
      busy ||
      conflict ||
      staleBinding ||
      sourceRev === null ||
      headingsRev === null ||
      status !== "ready"
    )
      return;
    const mutation = ++mutationSeq.current;
    deleteCtrl.current?.abort();
    const ctrl = new AbortController();
    deleteCtrl.current = ctrl;
    setBusy(true);
    setFeedback(null);
    const request: SectionLinkDeleteRequest = {
      expected_source_rev: sourceRev,
      expected_old_target_rev: headingsRev,
      expected_link_version: binding.link_version,
    };
    try {
      await api<SectionLinkDelete>(
        `/notes/${encodeURIComponent(target.entry.source_note_id)}/section-links/${encodeURIComponent(target.entry.link_id)}`,
        { method: "DELETE", body: request, signal: ctrl.signal },
      );
      if (
        !mountedRef.current ||
        !openRef.current ||
        mutation !== mutationSeq.current ||
        ctrl.signal.aborted
      )
        return;
      setBusy(false);
      setFeedback({ tone: "success", text: copy.repairRemoved });
      onCompleted(target.token, copy.repairRemoved);
    } catch (error) {
      if (
        !mountedRef.current ||
        !openRef.current ||
        mutation !== mutationSeq.current ||
        ctrl.signal.aborted
      )
        return;
      setBusy(false);
      const errorCode = errorStatus(error);
      if (errorCode === 401 || errorCode === 403 || errorCode === 404) {
        clearSensitive();
        onDenied(target.token);
        return;
      }
      if (errorCode === 409) {
        setConflict(true);
        setFeedback({ tone: "error", text: copy.conflict });
        return;
      }
      if (errorCode === 410) {
        setFeedback({ tone: "error", text: copy.retiredTarget });
        return;
      }
      setFeedback({ tone: "error", text: copy.unavailable });
    } finally {
      if (deleteCtrl.current === ctrl) deleteCtrl.current = null;
    }
  }

  function retryPending() {
    if (busy || refreshInFlightRef.current) return;
    if (pendingRefreshRef.current) {
      void refreshData();
    } else {
      void loadData(true, selectedRef.current);
    }
  }

  function handleHeadingKeys(event: React.KeyboardEvent<HTMLDivElement>) {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const buttons = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(
        ".section-repair-anchor:not(:disabled)",
      ),
    );
    const activeIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (activeIndex < 0) return;
    event.preventDefault();
    let next = activeIndex;
    if (event.key === "ArrowDown") next = (activeIndex + 1) % buttons.length;
    else if (event.key === "ArrowUp") next = (activeIndex - 1 + buttons.length) % buttons.length;
    else if (event.key === "Home") next = 0;
    else next = buttons.length - 1;
    buttons[next]?.focus();
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onRequestClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay section-repair-overlay" />
        <Dialog.Content
          className="radix-content dlg section-repair-dialog"
          onEscapeKeyDown={(event) => {
            if (isComposing(event)) event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            onCloseAutoFocus(target.token);
          }}
        >
          <Dialog.Description className="vh">{copy.repairTitle}</Dialog.Description>
          <div className="section-repair-header">
            <Dialog.Title className="section-repair-heading">{copy.repairTitle}</Dialog.Title>
            <button
              type="button"
              className="btn icon section-repair-close"
              aria-label={copy.close}
              title={copy.close}
              onClick={onRequestClose}
            >
              <span aria-hidden="true">×</span>
            </button>
          </div>
          <div className="section-repair-body">
            <div className="section-repair-old">
              <span className="section-repair-label">{copy.repairOldState}</span>
              <strong>{oldStateLabel}</strong>
              <span>{oldAnchorTitle}</span>
              {target.group.retired_rev !== null && (
                <span>
                  {sectionLinksText(copy, "retiredAtRevision", { rev: target.group.retired_rev })}
                </span>
              )}
              <span>
                {copy.repairSource}: {sourceTitle || target.entry.source_title}
              </span>
              <span>
                {sectionLinksText(copy, "repairLinkVersion", {
                  version: binding.link_version,
                })}
              </span>
              {sourceRev !== null && (
                <span>{sectionLinksText(copy, "sourceRevision", { rev: sourceRev })}</span>
              )}
            </div>
            {status === "loading" && (
              <p className="section-picker-status" role="status">
                {copy.repairLoading}
              </p>
            )}
            {status === "pending" && (
              <div className="section-pending">
                <p className="section-picker-status" role="status">
                  {copy.pendingHeading}
                </p>
                <button type="button" className="btn line" onClick={() => retryPending()}>
                  {copy.retry}
                </button>
              </div>
            )}
            {status === "error" && (
              <div className="section-pending">
                <p className="section-feedback" role="alert" data-tone="error">
                  {copy.loadError}
                </p>
                <button type="button" className="btn line" onClick={() => retryPending()}>
                  {copy.retry}
                </button>
              </div>
            )}
            {status === "readonly" && (
              <p className="section-picker-status" role="status">
                {copy.repairReadOnly}
              </p>
            )}
            {status === "ready" &&
              (staleBinding ? (
                <>
                  <p className="section-feedback" role="alert" data-tone="error">
                    {staleBinding === "moved"
                      ? copy.repairStaleMoved
                      : staleBinding === "gone"
                        ? copy.repairStaleGone
                        : copy.repairStaleInconclusive}
                  </p>
                  <div className="section-repair-actions">
                    <button type="button" className="btn line" onClick={onRequestClose}>
                      {copy.close}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div>
                    <p className="section-repair-label">{copy.repairReplacement}</p>
                  </div>
                  {headings.length === 0 ? (
                    <p className="none">{copy.repairNoLiveHeadings}</p>
                  ) : (
                    <div
                      className="section-repair-headings"
                      role="group"
                      aria-label={copy.repairReplacementLabel}
                      onKeyDown={handleHeadingKeys}
                    >
                      {headings.map((heading) => (
                        <button
                          type="button"
                          key={heading.anchor_id}
                          className="section-repair-anchor"
                          aria-pressed={selectedAnchorId === heading.anchor_id}
                          disabled={busy}
                          style={
                            { "--depth": Math.max(0, heading.level - 1) } as React.CSSProperties
                          }
                          onClick={() => setSelectedAnchorId(heading.anchor_id)}
                        >
                          <span>{heading.title || copy.liveCaption}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  {feedback && (
                    <p
                      className="section-feedback"
                      role={feedback.tone === "error" ? "alert" : "status"}
                      data-tone={feedback.tone}
                    >
                      {feedback.text}
                    </p>
                  )}
                  {conflict && (
                    <button
                      type="button"
                      className="btn line"
                      disabled={busy}
                      onClick={() => void refreshData()}
                    >
                      {copy.refresh}
                    </button>
                  )}
                  <div className="section-repair-actions">
                    <button
                      type="button"
                      className="btn pri"
                      disabled={busy || conflict || !selectedAnchorId}
                      onClick={() => void retarget()}
                    >
                      {busy ? copy.repairWorking : copy.repairConfirmRetarget}
                    </button>
                    {removeConfirm ? (
                      <>
                        <button
                          type="button"
                          className="btn danger"
                          disabled={busy || conflict}
                          onClick={() => void removeLink()}
                        >
                          {busy ? copy.repairWorking : copy.repairConfirmRemove}
                        </button>
                        <button
                          type="button"
                          className="btn line"
                          disabled={busy}
                          onClick={() => setRemoveConfirm(false)}
                        >
                          {copy.repairCancel}
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="btn line"
                          disabled={busy || conflict}
                          onClick={() => {
                            setRemoveConfirm(true);
                            setFeedback(null);
                          }}
                        >
                          {copy.repairRemoveLink}
                        </button>
                        <button
                          type="button"
                          className="btn line"
                          disabled={busy}
                          onClick={onRequestClose}
                        >
                          {copy.repairCancel}
                        </button>
                      </>
                    )}
                  </div>
                </>
              ))}
            {status !== "ready" && feedback && (
              <p
                className="section-feedback"
                role={feedback.tone === "error" ? "alert" : "status"}
                data-tone={feedback.tone}
              >
                {feedback.text}
              </p>
            )}
            {status !== "ready" && (
              <div className="section-repair-actions">
                <button type="button" className="btn line" onClick={onRequestClose}>
                  {copy.close}
                </button>
              </div>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
