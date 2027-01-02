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
  conflict: boolean;
  error: boolean;
  notice: boolean;
  hasMore: boolean;
  nextCursor: string | null;
}

interface RepairTarget {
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
    conflict: false,
    error: false,
    notice: false,
    hasMore: false,
    nextCursor: null,
  };
}

export function SectionBacklinksPanel({
  api,
  noteId,
  noteRev,
  workspaceKey,
  canRepair,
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
  canRepair: boolean;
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
  const [reloadTick, setReloadTick] = useState(0);
  const [repair, setRepair] = useState<RepairTarget | null>(null);
  const [repairOpen, setRepairOpen] = useState(false);
  const summarySeq = useRef(0);
  const summaryCtrl = useRef<AbortController | null>(null);
  const groupSeq = useRef(new Map<string, number>());
  const groupCtrl = useRef(new Map<string, AbortController>());
  const conflictRetry = useRef(new Set<string>());
  const summaryRef = useRef<SummaryState>({ kind: "hidden" });
  summaryRef.current = summary;
  const scopeRef = useRef({ noteId, noteRev, workspaceKey });
  scopeRef.current = { noteId, noteRev, workspaceKey };

  function abortGroups() {
    for (const controller of groupCtrl.current.values()) controller.abort();
    groupCtrl.current.clear();
  }

  function resetGroups() {
    abortGroups();
    groupSeq.current.clear();
    conflictRetry.current.clear();
    setGroupPages({});
  }

  function hidePanel() {
    summarySeq.current += 1;
    summaryCtrl.current?.abort();
    summaryCtrl.current = null;
    abortGroups();
    groupSeq.current.clear();
    conflictRetry.current.clear();
    setSummary({ kind: "hidden" });
    setGroupPages({});
    setRepairOpen(false);
    setRepair(null);
  }

  useEffect(() => {
    const seq = ++summarySeq.current;
    summaryCtrl.current?.abort();
    resetGroups();
    if (!noteId || noteRev === null) {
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
      scopeRef.current.workspaceKey === workspaceKey;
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
  }, [api, noteId, noteRev, workspaceKey, reloadTick, refreshToken]);

  useEffect(() => () => abortGroups(), []);
  const scopeKey = `${noteId ?? ""}|${workspaceKey}|${noteRev ?? 0}`;
  const repairScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (repairScopeRef.current === scopeKey) return;
    repairScopeRef.current = scopeKey;
    setRepairOpen(false);
    setRepair(null);
  }, [scopeKey]);

  async function loadGroup(anchorId: string, cursor: string | null, resetRetry = false) {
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
          conflict: false,
          error: false,
          notice: resetRetry ? (page?.notice ?? true) : (page?.notice ?? false),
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
        setReloadTick((tick) => tick + 1);
        return;
      }
      conflictRetry.current.delete(anchorId);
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
            conflict: false,
            notice: resetRetry ? true : (prior?.notice ?? false),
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
      if (status === 409 && cursor !== null && !conflictRetry.current.has(anchorId)) {
        conflictRetry.current.add(anchorId);
        setGroupPages((previous) => {
          const prior = previous[anchorId];
          return {
            ...previous,
            [anchorId]: {
              ...emptyGroupPage(true),
              ...prior,
              entries: null,
              loading: true,
              conflict: false,
              error: false,
              notice: true,
              hasMore: false,
              nextCursor: null,
            },
          };
        });
        void loadGroup(anchorId, null, true);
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
            error: status !== 409,
            conflict: status === 409,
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
      if (page?.conflict) conflictRetry.current.delete(group.anchor_id);
      void loadGroup(group.anchor_id, null);
    }
  }

  function openRepair(
    event: React.MouseEvent<HTMLButtonElement>,
    entry: SectionBacklinkEntry,
    group: SectionBacklinkGroup,
  ) {
    if (summary.kind !== "ready") return;
    setRepair({
      entry,
      group,
      targetNoteId: summary.noteId,
      targetTitle: group.title ?? "",
      opener: event.currentTarget,
    });
    setRepairOpen(true);
  }

  function repairDenied() {
    hidePanel();
  }

  function repairCompleted(message: string) {
    setRepairOpen(false);
    onNotify?.(message);
    setReloadTick((tick) => tick + 1);
  }

  if (summary.kind === "hidden" || summary.kind === "loading") return null;
  const readyGroups = summary.kind === "ready" ? summary.groups : [];

  return (
    <>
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
              <button
                type="button"
                className="btn line"
                onClick={() => setReloadTick((tick) => tick + 1)}
              >
                {copy.retry}
              </button>
            </div>
          )}
          {summary.kind === "error" && (
            <div className="section-pending">
              <p className="section-feedback" role="alert" data-tone="error">
                {copy.loadError}
              </p>
              <button
                type="button"
                className="btn line"
                onClick={() => setReloadTick((tick) => tick + 1)}
              >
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
                      {page?.notice && (
                        <p className="section-panel-note" role="status">
                          {copy.refreshChanged}
                        </p>
                      )}
                      {page?.loading && page.entries === null && (
                        <p className="section-panel-note" role="status">
                          {copy.loading}
                        </p>
                      )}
                      {(page?.conflict || page?.error) && (
                        <div className="section-pending">
                          <p className="section-feedback" role="alert" data-tone="error">
                            {page.conflict ? copy.conflict : copy.loadError}
                          </p>
                          <button
                            type="button"
                            className="btn line"
                            onClick={() => {
                              conflictRetry.current.delete(group.anchor_id);
                              void loadGroup(group.anchor_id, null);
                            }}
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
                            {group.state !== "live" && canRepair && (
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
      {repair && (
        <SectionRepairDialog
          key={`${repair.entry.link_id}:${repair.entry.source_note_id}:${repair.entry.link_version}`}
          open={repairOpen}
          target={repair}
          api={api}
          canRepair={canRepair}
          copy={copy}
          onRequestClose={() => setRepairOpen(false)}
          onCloseAutoFocus={() => {
            const opener = repair.opener;
            setRepair(null);
            if (opener?.isConnected) opener.focus();
          }}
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
  canRepair,
  copy,
  onRequestClose,
  onCloseAutoFocus,
  onDenied,
  onCompleted,
}: {
  open: boolean;
  target: RepairTarget;
  api: WikiClient;
  canRepair: boolean;
  copy: ReturnType<typeof sectionLinksCopy>;
  onRequestClose: () => void;
  onCloseAutoFocus: () => void;
  onDenied: () => void;
  onCompleted: (message: string) => void;
}) {
  const [status, setStatus] = useState<"loading" | "pending" | "ready" | "readonly" | "error">(
    "loading",
  );
  const [sourceRev, setSourceRev] = useState<number | null>(null);
  const [headingsRev, setHeadingsRev] = useState<number | null>(null);
  const [headings, setHeadings] = useState<HeadingAnchorInfo[]>([]);
  const [sourceTitle, setSourceTitle] = useState(target.entry.source_title);
  const [selectedAnchorId, setSelectedAnchorId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [removeConfirm, setRemoveConfirm] = useState(false);
  const [feedback, setFeedback] = useState<{
    tone: "error" | "success" | "info";
    text: string;
  } | null>(null);
  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selectedAnchorId;

  function clearSensitive() {
    abortRef.current?.abort();
    abortRef.current = null;
    setHeadings([]);
    setSelectedAnchorId(null);
    setSourceRev(null);
    setHeadingsRev(null);
    setSourceTitle("");
    setFeedback(null);
    setStatus("error");
  }

  async function loadData(keepSelection: boolean, keepId?: string | null) {
    const seq = ++seqRef.current;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const wanted = keepSelection ? (keepId ?? selectedRef.current) : null;
    setStatus("loading");
    setFeedback(null);
    const current = () => seq === seqRef.current && !ctrl.signal.aborted;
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
      if (!current()) return;
      if (!source || source.id !== target.entry.source_note_id || source.deleted) {
        clearSensitive();
        onDenied();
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
        onDenied();
        return;
      }
      setSourceRev(source.rev);
      setHeadingsRev(headingResult.rev);
      setHeadings(headingResult.headings);
      const canWrite = canRepair && permissions.write === true;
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
      if (!current()) return;
      const errorCode = errorStatus(error);
      if (errorCode === 401 || errorCode === 403 || errorCode === 404 || errorCode === undefined) {
        clearSensitive();
        onDenied();
        return;
      }
      setStatus("error");
    }
  }

  useEffect(() => {
    void loadData(false, null);
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
    // The dialog is keyed by link identity and opens once per repair target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const oldStateLabel = target.group.state === "deleted" ? copy.deletedState : copy.ambiguousState;
  const oldAnchorTitle = target.targetTitle || target.group.title || target.group.anchor_id;

  async function retarget() {
    if (
      busy ||
      conflict ||
      !selectedAnchorId ||
      sourceRev === null ||
      headingsRev === null ||
      status !== "ready" ||
      !canRepair
    )
      return;
    setBusy(true);
    setFeedback(null);
    const shared = {
      expected_source_rev: sourceRev,
      target_note_id: target.targetNoteId,
      target_anchor_id: selectedAnchorId,
      expected_target_rev: headingsRev,
      expected_old_target_rev: headingsRev,
      expected_link_version: target.entry.link_version,
    };
    const request: SectionLinkUpdateRequest =
      target.entry.label_mode === "static"
        ? {
            ...shared,
            label_mode: "static",
            caption: target.entry.caption ?? "",
          }
        : { ...shared, label_mode: "live" };
    try {
      await api<SectionLink>(
        `/notes/${encodeURIComponent(target.entry.source_note_id)}/section-links/${encodeURIComponent(target.entry.link_id)}`,
        { method: "PATCH", body: request },
      );
      setBusy(false);
      setFeedback({ tone: "success", text: copy.repairRetargeted });
      onCompleted(copy.repairRetargeted);
    } catch (error) {
      setBusy(false);
      const errorCode = errorStatus(error);
      if (errorCode === 401 || errorCode === 403 || errorCode === 404) {
        clearSensitive();
        onDenied();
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
    }
  }

  async function removeLink() {
    if (busy || conflict || sourceRev === null || headingsRev === null || status !== "ready")
      return;
    setBusy(true);
    setFeedback(null);
    const request: SectionLinkDeleteRequest = {
      expected_source_rev: sourceRev,
      expected_old_target_rev: headingsRev,
      expected_link_version: target.entry.link_version,
    };
    try {
      await api<SectionLinkDelete>(
        `/notes/${encodeURIComponent(target.entry.source_note_id)}/section-links/${encodeURIComponent(target.entry.link_id)}`,
        { method: "DELETE", body: request },
      );
      setBusy(false);
      setFeedback({ tone: "success", text: copy.repairRemoved });
      onCompleted(copy.repairRemoved);
    } catch (error) {
      setBusy(false);
      const errorCode = errorStatus(error);
      if (errorCode === 401 || errorCode === 403 || errorCode === 404) {
        clearSensitive();
        onDenied();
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
            onCloseAutoFocus();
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
                  version: target.entry.link_version,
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
                <button
                  type="button"
                  className="btn line"
                  onClick={() => void loadData(true, selectedRef.current)}
                >
                  {copy.retry}
                </button>
              </div>
            )}
            {status === "error" && (
              <div className="section-pending">
                <p className="section-feedback" role="alert" data-tone="error">
                  {copy.loadError}
                </p>
                <button
                  type="button"
                  className="btn line"
                  onClick={() => void loadData(true, selectedRef.current)}
                >
                  {copy.retry}
                </button>
              </div>
            )}
            {status === "readonly" && (
              <p className="section-picker-status" role="status">
                {copy.repairReadOnly}
              </p>
            )}
            {status === "ready" && (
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
                        style={{ "--depth": Math.max(0, heading.level - 1) } as React.CSSProperties}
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
                    onClick={() => {
                      setConflict(false);
                      void loadData(true, selectedRef.current);
                    }}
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
            )}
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
