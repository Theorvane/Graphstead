import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  VersionDetail,
  VersionPage,
  VersionRestoreRequest,
  VersionRestoreResult,
  VersionRow,
  WikiClient,
} from "../contracts/wiki";
import {
  collapseEqualRuns,
  detectTextMarkers,
  diffLines,
  stripLineEol,
  type TextMarkers,
} from "../domain/line-diff";
import { errorMessage } from "./events";

function Icon({ name }: { name: string }) {
  return <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon(name) }} />;
}

const PAGE_ROW_LIMIT = 200;

export interface VersionSnapshot {
  workspaceId: string;
  noteId: string;
  rev: number;
  title: string;
  body: string;
  epoch: number;
  initialVersion?: number | null;
}

const ERROR_KEYS = {
  version_not_found: "history.errorNotFound",
  version_stale: "history.errorStale",
  version_current: "history.errorCurrent",
  version_tombstone: "history.errorTombstone",
  version_collaboration: "history.errorCollaboration",
  version_title_conflict: "history.errorTitleConflict",
  version_source_changed: "history.errorSourceChanged",
  version_invalid_content: "history.errorInvalidContent",
  version_object_missing: "history.errorObjectMissing",
  version_object_invalid: "history.errorObjectInvalid",
  version_storage_unavailable: "history.errorStorageUnavailable",
} as const;

type HistoryErrorKey = (typeof ERROR_KEYS)[keyof typeof ERROR_KEYS];
type MarkerKey =
  | "history.markerBom"
  | "history.markerCrlf"
  | "history.markerLf"
  | "history.markerCr"
  | "history.markerNoFinalEol";

function markerLabels(markers: TextMarkers, t: (key: MarkerKey) => string): string[] {
  const out: string[] = [];
  if (markers.bom) out.push(t("history.markerBom"));
  if (markers.crlf) out.push(t("history.markerCrlf"));
  if (markers.lf) out.push(t("history.markerLf"));
  if (markers.cr) out.push(t("history.markerCr"));
  if (markers.noFinalEol) out.push(t("history.markerNoFinalEol"));
  return out;
}

function errorKeyForCode(message: string): HistoryErrorKey | null {
  return message in ERROR_KEYS ? ERROR_KEYS[message as keyof typeof ERROR_KEYS] : null;
}

function isAuthOrMissingError(err: unknown): boolean {
  const status =
    err && typeof err === "object" && "status" in err ? (err as { status?: number }).status : 0;
  return status === 401 || status === 403 || status === 404;
}

export function VersionHistoryPanel({
  api,
  snapshot,
  onClose,
  onNotify,
  onRestored,
  onReloadNote,
  onBeforeRestoreCheck,
  onAccessLost,
}: {
  api: WikiClient;
  snapshot: VersionSnapshot;
  onClose: () => void;
  onNotify: (message: string) => void;
  onRestored: (result: VersionRestoreResult, epoch: number) => Promise<void>;
  onReloadNote: () => Promise<void>;
  onBeforeRestoreCheck: () => string | null;
  onAccessLost: (err: unknown) => void;
}) {
  const { t, i18n } = useTranslation();
  const [items, setItems] = useState<VersionRow[]>([]);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [collaborative, setCollaborative] = useState(false);
  const [listLoading, setListLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState("");
  const [stale, setStale] = useState(false);

  const [selectedRev, setSelectedRev] = useState<number | null>(null);
  const [detail, setDetail] = useState<VersionDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");

  const [tab, setTab] = useState<"diff" | "raw">("diff");
  const [expandedRuns, setExpandedRuns] = useState<Set<number>>(() => new Set());
  const [visibleLimit, setVisibleLimit] = useState(PAGE_ROW_LIMIT);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoredNeedsReload, setRestoredNeedsReload] = useState(false);
  const [restoreError, setRestoreError] = useState("");
  const [mobileDetail, setMobileDetail] = useState(false);

  const listSeq = useRef(0);
  const detailSeq = useRef(0);
  const listAbort = useRef<AbortController | null>(null);
  const detailAbort = useRef<AbortController | null>(null);
  const headLoadingRef = useRef(false);
  const pendingMoreRef = useRef(false);
  const submittingRef = useRef(false);

  const formatError = useCallback(
    (err: unknown): string => {
      const msg = errorMessage(err);
      const key = errorKeyForCode(msg);
      return key ? t(key) : msg || t("errors.requestFailed");
    },
    [t],
  );

  const formatTime = useCallback(
    (iso: string | null) => {
      if (!iso) return t("history.unknown");
      try {
        return new Date(iso).toLocaleString(i18n.language);
      } catch {
        return iso;
      }
    },
    [i18n.language, t],
  );

  const loadList = useCallback(
    async (beforeRev?: number) => {
      const seq = ++listSeq.current;
      listAbort.current?.abort();
      const ctrl = new AbortController();
      listAbort.current = ctrl;
      if (beforeRev !== undefined) setLoadingMore(true);
      else {
        headLoadingRef.current = true;
        setListLoading(true);
      }
      setListError("");
      try {
        const params = new URLSearchParams({ limit: "50" });
        if (beforeRev !== undefined) params.set("before_rev", String(beforeRev));
        const page = await api<VersionPage>(
          `/notes/${encodeURIComponent(snapshot.noteId)}/versions?${params.toString()}`,
          { signal: ctrl.signal },
        );
        if (seq !== listSeq.current) return;
        if (page.id !== snapshot.noteId) {
          setListError(t("history.errorNotFound"));
          return;
        }
        setCollaborative(page.collaborative);
        setNextBefore(page.next_before_rev);
        if (page.current_rev !== snapshot.rev) {
          setStale(true);
        }
        setItems((prev) => {
          const seen = new Set(beforeRev === undefined ? [] : prev.map((row) => row.rev));
          const rows: VersionRow[] = [];
          for (const row of page.items) {
            if (seen.has(row.rev)) continue;
            seen.add(row.rev);
            rows.push(row);
          }
          return beforeRev === undefined ? rows : [...prev, ...rows];
        });
        if (beforeRev === undefined) {
          const wanted = snapshot.initialVersion;
          if (wanted !== null && wanted !== undefined) {
            // Explicit link/request: select it directly, never silently fall back.
            setSelectedRev((prev) => prev ?? wanted);
            setMobileDetail(true);
          } else {
            const fallbackOlder = page.items.find(
              (row) => row.rev < page.current_rev && !row.deleted,
            );
            const fallbackAny = page.items.find((row) => !row.deleted);
            const pick = fallbackOlder ?? fallbackAny ?? null;
            setSelectedRev((prev) => prev ?? pick?.rev ?? null);
          }
        }
      } catch (err) {
        if (ctrl.signal.aborted || seq !== listSeq.current) return;
        if (isAuthOrMissingError(err)) {
          setItems([]);
          setDetail(null);
          setNextBefore(null);
          onAccessLost(err);
        }
        setListError(formatError(err));
      } finally {
        if (seq === listSeq.current) {
          if (beforeRev === undefined) headLoadingRef.current = false;
          setListLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [api, formatError, snapshot.initialVersion, snapshot.noteId, snapshot.rev, t],
  );

  useEffect(() => {
    if (!pendingMoreRef.current || listLoading || loadingMore) return;
    pendingMoreRef.current = false;
    if (listError || nextBefore === null) return;
    void loadList(nextBefore);
  }, [listError, listLoading, loadingMore, nextBefore, loadList]);

  const loadDetail = useCallback(
    async (rev: number) => {
      const seq = ++detailSeq.current;
      detailAbort.current?.abort();
      const ctrl = new AbortController();
      detailAbort.current = ctrl;
      setDetail(null);
      setDetailError("");
      setDetailLoading(true);
      setExpandedRuns(new Set());
      setVisibleLimit(PAGE_ROW_LIMIT);
      setConfirmOpen(false);
      setAcknowledged(false);
      setRestoreError("");
      try {
        const res = await api<VersionDetail>(
          `/notes/${encodeURIComponent(snapshot.noteId)}/versions/${rev}`,
          { signal: ctrl.signal },
        );
        if (seq !== detailSeq.current) return;
        if (res.id !== snapshot.noteId || res.rev !== rev) {
          setDetailError(t("history.errorNotFound"));
          return;
        }
        if (res.current_rev !== snapshot.rev) {
          setStale(true);
        }
        setDetail(res);
      } catch (err) {
        if (ctrl.signal.aborted || seq !== detailSeq.current) return;
        setDetail(null);
        if (isAuthOrMissingError(err)) {
          setItems([]);
          setNextBefore(null);
          onAccessLost(err);
        }
        setDetailError(formatError(err));
      } finally {
        if (seq === detailSeq.current) setDetailLoading(false);
      }
    },
    [api, formatError, snapshot.noteId, snapshot.rev, t],
  );

  useEffect(() => {
    void loadList();
    const onFocus = () => {
      if (!document.hidden) void loadList();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      listAbort.current?.abort();
      detailAbort.current?.abort();
    };
  }, [loadList]);

  useEffect(() => {
    if (selectedRev === null) {
      setDetail(null);
      setDetailError("");
      setDetailLoading(false);
      return;
    }
    const row = items.find((item) => item.rev === selectedRev);
    if (row?.deleted) {
      detailAbort.current?.abort();
      setDetail(null);
      setDetailLoading(false);
      setDetailError(t("history.errorTombstone"));
      return;
    }
    void loadDetail(selectedRev);
  }, [selectedRev, items, loadDetail, t]);

  const diff = useMemo(() => {
    if (!detail) return null;
    return diffLines(detail.body, snapshot.body);
  }, [detail, snapshot.body]);

  const chunks = useMemo(() => {
    if (!diff) return [];
    return collapseEqualRuns(diff.rows, expandedRuns);
  }, [diff, expandedRuns]);

  const visibleChunks = chunks.slice(0, visibleLimit);
  const oldMarkers = useMemo(
    () => (detail ? markerLabels(detectTextMarkers(detail.body), t) : []),
    [detail, t],
  );
  const currentMarkers = useMemo(
    () => markerLabels(detectTextMarkers(snapshot.body), t),
    [snapshot.body, t],
  );

  const selectedRow = items.find((item) => item.rev === selectedRev) ?? null;
  const canRestore = Boolean(
    detail &&
      !detail.deleted &&
      detail.rev !== snapshot.rev &&
      !collaborative &&
      !stale &&
      !listLoading &&
      !listError &&
      !detailLoading &&
      !detailError &&
      !restoring &&
      !restoredNeedsReload,
  );

  const copyHistoryUrl = async () => {
    const url = new URL(location.origin + "/");
    url.searchParams.set("workspace", snapshot.workspaceId);
    url.searchParams.set("note", snapshot.noteId);
    url.searchParams.set("history", "1");
    if (selectedRev !== null) url.searchParams.set("version", String(selectedRev));
    try {
      await navigator.clipboard.writeText(url.toString());
      onNotify(t("history.copiedUrl"));
    } catch {
      onNotify(t("errors.requestFailed"));
    }
  };

  const submitRestore = async () => {
    if (!canRestore || !detail || !acknowledged || submittingRef.current) return;
    const guardMsg = onBeforeRestoreCheck();
    if (guardMsg) {
      setRestoreError(guardMsg);
      return;
    }
    submittingRef.current = true;
    setRestoring(true);
    setRestoreError("");
    let result: VersionRestoreResult | null = null;
    try {
      const payload: VersionRestoreRequest = {
        expected_rev: snapshot.rev,
        confirm_current_access: true,
      };
      result = await api<VersionRestoreResult>(
        `/notes/${encodeURIComponent(snapshot.noteId)}/versions/${detail.rev}/restore`,
        { method: "POST", body: payload },
      );
    } catch (err) {
      const msg = errorMessage(err);
      if (msg === "version_stale") setStale(true);
      if (isAuthOrMissingError(err)) {
        setItems([]);
        setDetail(null);
        setNextBefore(null);
        onAccessLost(err);
      }
      setRestoreError(formatError(err));
      setRestoring(false);
      submittingRef.current = false;
      return;
    }
    try {
      await onRestored(result, snapshot.epoch);
    } catch {
      setRestoredNeedsReload(true);
      setConfirmOpen(false);
      setRestoreError(t("history.restoredReloadNeeded"));
    } finally {
      setRestoring(false);
      submittingRef.current = false;
    }
  };

  return (
    <div className={"version-panel" + (mobileDetail ? " show-detail" : "")}>
      <header className="share-modal-head">
        <div className="version-head-title">
          {mobileDetail && (
            <button
              type="button"
              className="btn icon version-back-btn"
              aria-label={t("history.backToList")}
              onClick={() => setMobileDetail(false)}
            >
              <Icon name="undo" />
            </button>
          )}
          <h2>{t("history.title")}</h2>
        </div>
        <div className="version-head-actions">
          <button type="button" className="btn line" onClick={() => void copyHistoryUrl()}>
            <Icon name="link" />
            <span>{t("history.copyUrl")}</span>
          </button>
          <button
            type="button"
            className="btn icon"
            aria-label={t("common.close")}
            onClick={onClose}
          >
            <Icon name="x" />
          </button>
        </div>
      </header>

      {(stale || collaborative || restoredNeedsReload) && (
        <div className="version-banner" role="alert">
          {restoredNeedsReload ? (
            <>
              <span>{t("history.restoredReloadNeeded")}</span>
              <button
                type="button"
                className="btn line"
                onClick={() => void onReloadNote().then(onClose)}
              >
                {t("history.reloadPage")}
              </button>
            </>
          ) : stale ? (
            <>
              <span>{t("history.errorStale")}</span>
              <button
                type="button"
                className="btn line"
                onClick={() => void onReloadNote().then(onClose)}
              >
                {t("history.reloadPage")}
              </button>
            </>
          ) : (
            <span>{t("history.collaborationNotice")}</span>
          )}
        </div>
      )}

      <div className="version-layout">
        <aside className="version-list-pane" aria-label={t("history.listLabel")}>
          {listLoading && items.length === 0 ? (
            <p className="share-empty" role="status" aria-live="polite">
              {t("history.loading")}
            </p>
          ) : listError ? (
            <div className="version-state" role="alert">
              <p>{listError}</p>
              <button type="button" className="btn line" onClick={() => void loadList()}>
                {t("history.retry")}
              </button>
            </div>
          ) : items.length === 0 ? (
            <p className="share-empty">{t("history.empty")}</p>
          ) : (
            <>
              <ul className="version-list">
                {items.map((row) => {
                  const isCurrent = row.rev === snapshot.rev;
                  const active = row.rev === selectedRev;
                  return (
                    <li key={row.rev}>
                      <button
                        type="button"
                        className={"version-item" + (active ? " active" : "")}
                        aria-current={active ? "true" : undefined}
                        onClick={() => {
                          if (row.rev !== selectedRev) {
                            detailSeq.current += 1;
                            detailAbort.current?.abort();
                            setDetail(null);
                            setDetailError("");
                            setDetailLoading(true);
                          }
                          setSelectedRev(row.rev);
                          setMobileDetail(true);
                        }}
                      >
                        <div className="version-item-top">
                          <b>v{row.rev}</b>
                          <div className="version-badges">
                            {isCurrent && (
                              <span className="version-badge current">
                                {t("history.currentBadge")}
                              </span>
                            )}
                            {row.deleted && (
                              <span className="version-badge deleted">
                                {t("history.deletedBadge")}
                              </span>
                            )}
                          </div>
                        </div>
                        <span className="version-item-title" dir="auto">
                          {row.title}
                        </span>
                        <span className="version-item-meta">
                          {formatTime(row.created_at)} · {row.actor_name || t("history.unknown")}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
              {nextBefore !== null && (
                <button
                  type="button"
                  className="btn line version-more"
                  disabled={loadingMore}
                  onClick={() => {
                    if (loadingMore) return;
                    if (listLoading || headLoadingRef.current) {
                      pendingMoreRef.current = true;
                      return;
                    }
                    void loadList(nextBefore);
                  }}
                >
                  {loadingMore ? t("history.loading") : t("history.loadMore")}
                </button>
              )}
            </>
          )}
        </aside>

        <section className="version-detail-pane" aria-label={t("history.compareLabel")}>
          {selectedRev === null ? (
            <p className="share-empty">{t("history.selectPrompt")}</p>
          ) : detailLoading ? (
            <p className="share-empty" role="status" aria-live="polite">
              {t("history.loadingDetail")}
            </p>
          ) : detailError ? (
            <div className="version-state" role="alert">
              <p>{detailError}</p>
              {!selectedRow?.deleted && (
                <button
                  type="button"
                  className="btn line"
                  onClick={() => void loadDetail(selectedRev)}
                >
                  {t("history.retry")}
                </button>
              )}
            </div>
          ) : detail ? (
            <>
              <div className="version-detail-head">
                <div className="version-detail-meta">
                  <h3>
                    {t("history.comparingTitle", { from: detail.rev, current: snapshot.rev })}
                  </h3>
                  <p>
                    {formatTime(detail.created_at)} · {detail.actor_name || t("history.unknown")}
                  </p>
                </div>
                <div className="version-mode-tabs" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "diff"}
                    className={"btn" + (tab === "diff" ? " active" : " line")}
                    onClick={() => setTab("diff")}
                  >
                    {t("history.diffTab")}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "raw"}
                    className={"btn" + (tab === "raw" ? " active" : " line")}
                    onClick={() => setTab("raw")}
                  >
                    {t("history.rawTab")}
                  </button>
                </div>
              </div>

              {detail.title !== snapshot.title ? (
                <div className="version-title-diff">
                  <div className="version-title-row remove">
                    <span className="version-sign" aria-hidden="true">
                      −
                    </span>
                    <span className="version-title-tag">{t("history.selectedTitleLabel")}</span>
                    <span dir="auto">{detail.title}</span>
                  </div>
                  <div className="version-title-row add">
                    <span className="version-sign" aria-hidden="true">
                      +
                    </span>
                    <span className="version-title-tag">{t("history.currentTitleLabel")}</span>
                    <span dir="auto">{snapshot.title}</span>
                  </div>
                </div>
              ) : (
                <p className="version-title-same" dir="auto">
                  {t("history.sameTitle", { title: detail.title })}
                </p>
              )}

              {(oldMarkers.length > 0 || currentMarkers.length > 0) && (
                <div className="version-markers">
                  <span>
                    v{detail.rev}: {oldMarkers.join(", ") || t("history.markerNone")}
                  </span>
                  <span>
                    v{snapshot.rev}: {currentMarkers.join(", ") || t("history.markerNone")}
                  </span>
                </div>
              )}

              {tab === "diff" && diff ? (
                <div className="version-diff-wrap">
                  {diff.simplified && (
                    <p className="version-simplified">{t("history.simplifiedNotice")}</p>
                  )}
                  <p className="version-direction">
                    {t("history.directionHint", { from: detail.rev, current: snapshot.rev })}
                  </p>
                  <div className="version-diff" role="region" aria-label={t("history.diffTab")}>
                    {diff.rows.length === 0 ? (
                      <p className="share-empty">{t("history.emptyBody")}</p>
                    ) : (
                      visibleChunks.map((chunk) => {
                        if (chunk.type === "collapsed") {
                          return (
                            <button
                              key={`c-${chunk.start}`}
                              type="button"
                              className="version-collapsed"
                              onClick={() =>
                                setExpandedRuns((prev) => {
                                  const next = new Set(prev);
                                  next.add(chunk.start);
                                  return next;
                                })
                              }
                            >
                              {t("history.expandEqual", { count: chunk.count })}
                            </button>
                          );
                        }
                        const { content, eol } = stripLineEol(chunk.row.text);
                        const eolTag = eol === "\r\n" ? "CRLF" : eol === "\r" ? "CR" : "";
                        return (
                          <div
                            key={`r-${chunk.index}`}
                            className={"version-diff-row " + chunk.row.kind}
                          >
                            <span className="version-ln">{chunk.row.oldLine ?? ""}</span>
                            <span className="version-ln">{chunk.row.newLine ?? ""}</span>
                            <span className="version-sign" aria-hidden="true">
                              {chunk.row.kind === "remove"
                                ? "−"
                                : chunk.row.kind === "add"
                                  ? "+"
                                  : " "}
                            </span>
                            <code className="version-text" dir="auto">
                              {content}
                              {eolTag && <span className="version-eol">{eolTag}</span>}
                            </code>
                          </div>
                        );
                      })
                    )}
                  </div>
                  {chunks.length > visibleLimit && (
                    <button
                      type="button"
                      className="btn line version-more"
                      onClick={() => setVisibleLimit((prev) => prev + PAGE_ROW_LIMIT)}
                    >
                      {t("history.showMoreDiff", {
                        remaining: chunks.length - visibleLimit,
                      })}
                    </button>
                  )}
                </div>
              ) : (
                <div className="version-raw-wrap">
                  <pre className="version-raw" dir="auto">
                    {detail.body || ""}
                  </pre>
                </div>
              )}

              <footer className="version-footer">
                {restoreError && (
                  <p className="version-error" role="alert">
                    {restoreError}
                  </p>
                )}
                {confirmOpen ? (
                  <div className="version-confirm">
                    <p>{t("history.confirmBody", { from: detail.rev, current: snapshot.rev })}</p>
                    <label className="settings-check">
                      <input
                        type="checkbox"
                        checked={acknowledged}
                        onChange={(e) => setAcknowledged(e.target.checked)}
                      />
                      <span>{t("history.confirmAcknowledge")}</span>
                    </label>
                    <div className="version-confirm-actions">
                      <button
                        type="button"
                        className="btn line"
                        disabled={restoring}
                        onClick={() => {
                          setConfirmOpen(false);
                          setAcknowledged(false);
                        }}
                      >
                        {t("common.cancel")}
                      </button>
                      <button
                        type="button"
                        className="btn primary"
                        disabled={!canRestore || !acknowledged}
                        onClick={() => void submitRestore()}
                      >
                        {restoring ? t("history.restoring") : t("history.confirmRestore")}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="version-confirm-actions">
                    <button
                      type="button"
                      className="btn primary"
                      disabled={!canRestore}
                      onClick={() => {
                        const guardMsg = onBeforeRestoreCheck();
                        if (guardMsg) {
                          setRestoreError(guardMsg);
                          return;
                        }
                        setRestoreError("");
                        setConfirmOpen(true);
                      }}
                    >
                      {detail.rev === snapshot.rev
                        ? t("history.alreadyCurrent")
                        : t("history.restoreButton", { rev: detail.rev })}
                    </button>
                  </div>
                )}
              </footer>
            </>
          ) : null}
        </section>
      </div>
    </div>
  );
}
