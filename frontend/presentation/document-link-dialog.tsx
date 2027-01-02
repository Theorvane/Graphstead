import React, { useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useTranslation } from "react-i18next";
import type {
  HeadingAnchorInfo,
  HeadingListResult,
  Note,
  NoteSummary,
  SectionLink,
  SectionLinkCreateRequest,
  WikiClient,
} from "../contracts/wiki";
import { isComposing } from "./events";
import { WikiLinkPickerPanel } from "./wikilink-picker";
import { sectionLinksCopy, sectionLinksText } from "./section-links-copy";
import "./section-links.css";

export interface SectionLinkSourceContext {
  noteId: string;
  rev: number;
  canCreate: boolean;
  onCreated?: (link: SectionLink) => void;
}

type HeadingStatus = "idle" | "loading" | "ready" | "pending" | "unavailable" | "error";

function errorStatus(error: unknown): number | undefined {
  if (error && typeof error === "object" && "status" in error) {
    const status = Number((error as { status?: unknown }).status);
    return Number.isFinite(status) && status > 0 ? status : undefined;
  }
  return undefined;
}

/** Document-link picker dialog shared by the slash command in both editors. */
export function DocumentLinkDialog({
  open,
  notes,
  notesRequestGenerationRef,
  notesAppliedGeneration = 0,
  currentId,
  onSelect,
  onClose,
  onRestoreFocus,
  embedded = false,
  api,
  sectionLinkSource,
}: {
  open: boolean;
  notes: NoteSummary[];
  notesRequestGenerationRef?: React.MutableRefObject<number>;
  notesAppliedGeneration?: number;
  currentId?: string | null;
  onSelect: (note: NoteSummary) => void;
  onClose: () => void;
  onRestoreFocus?: () => void;
  embedded?: boolean;
  api?: WikiClient;
  sectionLinkSource?: SectionLinkSourceContext;
}) {
  const { t, i18n } = useTranslation();
  const copy = sectionLinksCopy(i18n.resolvedLanguage ?? i18n.language);
  const composingRef = useRef(false);
  const [mode, setMode] = useState<"document" | "section">("document");
  const [featureState, setFeatureState] = useState<{
    noteId: string;
    status: "checking" | "available" | "unavailable";
  }>({ noteId: "", status: "unavailable" });
  const [target, setTarget] = useState<NoteSummary | null>(null);
  const [headingStatus, setHeadingStatus] = useState<HeadingStatus>("idle");
  const [headings, setHeadings] = useState<HeadingAnchorInfo[]>([]);
  const [targetRevision, setTargetRevision] = useState<number | null>(null);
  const [selectedHeading, setSelectedHeading] = useState<HeadingAnchorInfo | null>(null);
  const [labelMode, setLabelMode] = useState<"live" | "static">("live");
  const [caption, setCaption] = useState("");
  const [sourceRev, setSourceRev] = useState<number | null>(sectionLinkSource?.rev ?? null);
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [successLink, setSuccessLink] = useState<SectionLink | null>(null);
  const [deniedTargets, setDeniedTargets] = useState<Map<string, number>>(() => new Map());
  const [feedback, setFeedback] = useState<{
    tone: "error" | "success" | "info";
    text: string;
  } | null>(null);
  const headingSeq = useRef(0);
  const headingCtrl = useRef<AbortController | null>(null);
  const createCtrl = useRef<AbortController | null>(null);
  const featureCtrl = useRef<AbortController | null>(null);

  const activeTarget = target && notes.some((note) => note.id === target.id) ? target : null;

  const featureAvailable = Boolean(
    sectionLinkSource &&
      featureState.noteId === sectionLinkSource.noteId &&
      featureState.status === "available",
  );
  const sectionEnabled = Boolean(
    api && sectionLinkSource?.canCreate && !embedded && featureAvailable,
  );

  useEffect(() => {
    if (!open) {
      composingRef.current = false;
      headingSeq.current += 1;
      headingCtrl.current?.abort();
      headingCtrl.current = null;
      createCtrl.current?.abort();
      createCtrl.current = null;
      setMode("document");
      setTarget(null);
      setHeadingStatus("idle");
      setHeadings([]);
      setTargetRevision(null);
      setSelectedHeading(null);
      setLabelMode("live");
      setCaption("");
      setBusy(false);
      setConflict(false);
      setSuccessLink(null);
      setFeedback(null);
      return;
    }
    const start = () => {
      composingRef.current = true;
    };
    const end = () => {
      composingRef.current = false;
    };
    document.addEventListener("compositionstart", start, true);
    document.addEventListener("compositionend", end, true);
    return () => {
      document.removeEventListener("compositionstart", start, true);
      document.removeEventListener("compositionend", end, true);
      composingRef.current = false;
    };
  }, [open]);

  useEffect(() => {
    featureCtrl.current?.abort();
    featureCtrl.current = null;
    if (!open || !api || !sectionLinkSource?.canCreate || embedded) {
      setFeatureState({ noteId: "", status: "unavailable" });
      return;
    }
    const noteId = sectionLinkSource.noteId;
    const ctrl = new AbortController();
    featureCtrl.current = ctrl;
    setFeatureState({ noteId, status: "checking" });
    void (async () => {
      try {
        const result = await api<HeadingListResult>(
          `/notes/${encodeURIComponent(noteId)}/headings`,
          { signal: ctrl.signal },
        );
        if (ctrl.signal.aborted) return;
        const available =
          "status" in result
            ? result.note_id === noteId
            : "headings" in result && result.note_id === noteId;
        setFeatureState({ noteId, status: available ? "available" : "unavailable" });
        if (!available) setMode("document");
      } catch {
        if (ctrl.signal.aborted) return;
        setFeatureState({ noteId, status: "unavailable" });
        setMode("document");
      }
    })();
    return () => {
      ctrl.abort();
      if (featureCtrl.current === ctrl) featureCtrl.current = null;
    };
  }, [open, api, sectionLinkSource?.noteId, sectionLinkSource?.canCreate, embedded]);

  useEffect(() => {
    if (sectionLinkSource?.rev) setSourceRev(sectionLinkSource.rev);
  }, [sectionLinkSource?.noteId, sectionLinkSource?.rev]);

  useEffect(() => {
    if (deniedTargets.size === 0) return;
    const next = new Map(deniedTargets);
    let changed = false;
    for (const [noteId, deniedAt] of deniedTargets) {
      if (notesAppliedGeneration > deniedAt && notes.some((note) => note.id === noteId)) {
        next.delete(noteId);
        changed = true;
      }
    }
    if (changed) setDeniedTargets(next);
  }, [notes, notesAppliedGeneration, deniedTargets]);

  useEffect(() => {
    if (!open || !target) return;
    if (notes.some((note) => note.id === target.id)) return;
    clearSectionState();
    setBusy(false);
    setFeedback(null);
  }, [open, notes, target?.id]);

  useEffect(() => {
    if (sectionLinkSource) return;
    setMode("document");
    setTarget(null);
    setHeadingStatus("idle");
    setHeadings([]);
    setSelectedHeading(null);
  }, [sectionLinkSource]);

  useEffect(
    () => () => {
      headingCtrl.current?.abort();
      createCtrl.current?.abort();
      featureCtrl.current?.abort();
    },
    [],
  );

  function clearSectionState() {
    headingSeq.current += 1;
    headingCtrl.current?.abort();
    headingCtrl.current = null;
    createCtrl.current?.abort();
    createCtrl.current = null;
    setTarget(null);
    setHeadingStatus("idle");
    setHeadings([]);
    setTargetRevision(null);
    setSelectedHeading(null);
    setConflict(false);
    setSuccessLink(null);
    setLabelMode("live");
    setCaption("");
  }

  function denyTarget(noteId: string) {
    const deniedAt = notesRequestGenerationRef?.current ?? notesAppliedGeneration;
    setDeniedTargets((previous) => {
      const next = new Map(previous);
      next.set(noteId, deniedAt);
      return next;
    });
  }

  function selectTarget(note: NoteSummary) {
    if (!api || !sectionLinkSource?.canCreate) return;
    void loadHeadings(note);
  }

  async function loadHeadings(note: NoteSummary, options: { keepSelection?: boolean } = {}) {
    if (!api) return;
    const seq = ++headingSeq.current;
    headingCtrl.current?.abort();
    const ctrl = new AbortController();
    headingCtrl.current = ctrl;
    const previousAnchorId = options.keepSelection ? selectedHeading?.anchor_id : undefined;
    setTarget(note);
    setTargetRevision(null);
    setHeadingStatus("loading");
    setConflict(false);
    setSuccessLink(null);
    if (!options.keepSelection) {
      setSelectedHeading(null);
      setLabelMode("live");
      setCaption("");
    }
    if (!options.keepSelection) setFeedback(null);
    try {
      const result = await api<HeadingListResult>(
        `/notes/${encodeURIComponent(note.id)}/headings`,
        { signal: ctrl.signal },
      );
      if (seq !== headingSeq.current || ctrl.signal.aborted) return;
      if ("status" in result) {
        setHeadings([]);
        setTargetRevision(result.rev ?? null);
        setHeadingStatus("pending");
        return;
      }
      if (!("headings" in result) || result.note_id !== note.id) {
        setHeadingStatus("error");
        return;
      }
      setHeadings(result.headings);
      setTargetRevision(result.rev);
      setHeadingStatus("ready");
      if (previousAnchorId) {
        const retained = result.headings.find((item) => item.anchor_id === previousAnchorId);
        setSelectedHeading(retained ?? null);
      }
    } catch (error) {
      if (seq !== headingSeq.current || ctrl.signal.aborted) return;
      const status = errorStatus(error);
      if (status === 401 || status === 403 || status === 404) {
        denyTarget(note.id);
        clearSectionState();
        setFeedback({ tone: "error", text: copy.revoked });
        return;
      }
      setHeadingStatus("error");
    }
  }

  async function refreshAfterConflict() {
    if (!api || !target || !sectionLinkSource || busy) return;
    const seq = ++headingSeq.current;
    headingCtrl.current?.abort();
    const ctrl = new AbortController();
    headingCtrl.current = ctrl;
    setBusy(true);
    setFeedback(null);
    try {
      const [sourceNote, result] = await Promise.all([
        api<Note>(`/notes/${encodeURIComponent(sectionLinkSource.noteId)}`, {
          signal: ctrl.signal,
        }),
        api<HeadingListResult>(`/notes/${encodeURIComponent(target.id)}/headings`, {
          signal: ctrl.signal,
        }),
      ]);
      if (seq !== headingSeq.current || ctrl.signal.aborted) return;
      if (
        !sourceNote ||
        sourceNote.id !== sectionLinkSource.noteId ||
        sourceNote.deleted ||
        sourceNote.rev < 1
      ) {
        denyTarget(target.id);
        clearSectionState();
        setFeedback({ tone: "error", text: copy.revoked });
        setBusy(false);
        return;
      }
      setSourceRev(sourceNote.rev);
      if ("status" in result) {
        setTargetRevision(result.rev ?? null);
        setHeadingStatus("pending");
        setBusy(false);
        return;
      }
      if (!("headings" in result) || result.note_id !== target.id) {
        denyTarget(target.id);
        clearSectionState();
        setFeedback({ tone: "error", text: copy.revoked });
        setBusy(false);
        return;
      }
      setHeadings(result.headings);
      setTargetRevision(result.rev);
      setHeadingStatus("ready");
      setSelectedHeading((current) =>
        current
          ? (result.headings.find((item) => item.anchor_id === current.anchor_id) ?? null)
          : null,
      );
      setConflict(false);
      setBusy(false);
    } catch (error) {
      if (seq !== headingSeq.current || ctrl.signal.aborted) return;
      setBusy(false);
      const status = errorStatus(error);
      if (status === 401 || status === 403 || status === 404) {
        denyTarget(target.id);
        clearSectionState();
        setFeedback({ tone: "error", text: copy.revoked });
        return;
      }
      setFeedback({ tone: "error", text: copy.unavailable });
    }
  }

  async function createSectionLink() {
    if (
      !api ||
      !sectionLinkSource ||
      !target ||
      !selectedHeading ||
      targetRevision === null ||
      sourceRev === null ||
      busy ||
      conflict ||
      successLink
    )
      return;
    if (labelMode === "static") {
      if (!caption.trim()) {
        setFeedback({ tone: "error", text: copy.captionRequired });
        return;
      }
      if (Array.from(caption).length > 500 || caption.includes("\x00")) {
        setFeedback({ tone: "error", text: copy.captionTooLong });
        return;
      }
    }
    setBusy(true);
    setFeedback(null);
    createCtrl.current?.abort();
    const ctrl = new AbortController();
    createCtrl.current = ctrl;
    const request: SectionLinkCreateRequest =
      labelMode === "static"
        ? {
            expected_source_rev: sourceRev,
            target_note_id: target.id,
            target_anchor_id: selectedHeading.anchor_id,
            expected_target_rev: targetRevision,
            label_mode: "static",
            caption,
          }
        : {
            expected_source_rev: sourceRev,
            target_note_id: target.id,
            target_anchor_id: selectedHeading.anchor_id,
            expected_target_rev: targetRevision,
            label_mode: "live",
          };
    try {
      const link = await api<SectionLink>(
        `/notes/${encodeURIComponent(sectionLinkSource.noteId)}/section-links`,
        { method: "POST", body: request, signal: ctrl.signal },
      );
      if (ctrl !== createCtrl.current || ctrl.signal.aborted) return;
      setBusy(false);
      setSuccessLink(link);
      setFeedback({ tone: "success", text: copy.created });
      sectionLinkSource.onCreated?.(link);
    } catch (error) {
      if (ctrl !== createCtrl.current || ctrl.signal.aborted) return;
      setBusy(false);
      const status = errorStatus(error);
      if (status === 409) {
        setConflict(true);
        setFeedback({ tone: "error", text: copy.conflict });
        return;
      }
      if (status === 401 || status === 403 || status === 404) {
        denyTarget(target.id);
        clearSectionState();
        setFeedback({ tone: "error", text: copy.revoked });
        return;
      }
      if (status === 410) {
        setHeadings([]);
        setSelectedHeading(null);
        setTargetRevision(null);
        setSuccessLink(null);
        setConflict(false);
        setHeadingStatus("unavailable");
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
        ".section-heading-option:not(:disabled)",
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

  const showSectionPane = sectionEnabled && mode === "section" && activeTarget !== null;
  const pickerNotes =
    deniedTargets.size > 0 ? notes.filter((note) => !deniedTargets.has(note.id)) : notes;
  const pickerFeedback =
    mode === "section" && target === null && feedback ? (
      <p
        className="section-feedback"
        role={feedback.tone === "error" ? "alert" : "status"}
        data-tone={feedback.tone}
      >
        {feedback.text}
      </p>
    ) : null;
  const modeSwitch =
    sectionEnabled && target === null ? (
      <div className="section-mode-switch" role="group" aria-label={copy.modeLabel}>
        <button
          type="button"
          className="section-mode-btn"
          aria-pressed={mode === "document"}
          onClick={() => setMode("document")}
        >
          {copy.wholeDocument}
        </button>
        <button
          type="button"
          className="section-mode-btn"
          aria-pressed={mode === "section"}
          onClick={() => setMode("section")}
        >
          {copy.chooseSection}
        </button>
      </div>
    ) : undefined;
  const pickerHeader =
    modeSwitch || pickerFeedback ? (
      <>
        {modeSwitch}
        {pickerFeedback}
      </>
    ) : undefined;

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={"radix-overlay" + (embedded ? " nt-embedded-overlay" : "")} />
        <Dialog.Content
          className={"radix-content dlg doc-link-dialog" + (embedded ? " nt-embedded-content" : "")}
          onEscapeKeyDown={(event) => {
            if (event.defaultPrevented) return;
            if (isComposing(event) || composingRef.current) event.preventDefault();
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            const content = event.currentTarget as HTMLElement | null;
            const input = content?.querySelector<HTMLInputElement>(".move-panel input");
            input?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            onRestoreFocus?.();
          }}
        >
          <Dialog.Title className="vh">{t("notion.wikiLinkPickerTitle")}</Dialog.Title>
          <Dialog.Description className="vh">
            {t("common.modalDescription", { title: t("notion.wikiLinkPickerTitle") })}
          </Dialog.Description>
          {showSectionPane && activeTarget ? (
            <div className="move-panel section-picker">
              <header>
                <h2>{copy.sectionPickerTitle}</h2>
                <button
                  type="button"
                  className="btn icon"
                  aria-label={t("common.close")}
                  title={t("common.close")}
                  onClick={onClose}
                >
                  <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon("x") }} />
                </button>
              </header>
              <p className="section-picker-selected">
                {sectionLinksText(copy, "selectedDocument", { title: activeTarget.title })}
              </p>
              {headingStatus === "loading" && (
                <p className="section-picker-status" role="status">
                  {copy.sectionLoading}
                </p>
              )}
              {headingStatus === "pending" && (
                <>
                  <p className="section-picker-status" role="status">
                    {copy.pendingHeading}
                  </p>
                  <div className="section-picker-actions">
                    <button
                      type="button"
                      className="btn line"
                      onClick={() =>
                        void loadHeadings(activeTarget, { keepSelection: Boolean(selectedHeading) })
                      }
                    >
                      {copy.retry}
                    </button>
                    <button
                      type="button"
                      className="btn line"
                      onClick={() => {
                        clearSectionState();
                        setFeedback(null);
                      }}
                    >
                      {copy.back}
                    </button>
                  </div>
                </>
              )}
              {headingStatus === "error" && (
                <>
                  <p className="section-feedback" role="alert" data-tone="error">
                    {copy.unavailable}
                  </p>
                  <div className="section-picker-actions">
                    <button
                      type="button"
                      className="btn line"
                      onClick={() =>
                        void loadHeadings(activeTarget, { keepSelection: Boolean(selectedHeading) })
                      }
                    >
                      {copy.retry}
                    </button>
                    <button
                      type="button"
                      className="btn line"
                      onClick={() => {
                        clearSectionState();
                        setFeedback(null);
                      }}
                    >
                      {copy.back}
                    </button>
                  </div>
                </>
              )}
              {headingStatus === "unavailable" && (
                <>
                  {feedback && (
                    <p
                      className="section-feedback"
                      role={feedback.tone === "error" ? "alert" : "status"}
                      data-tone={feedback.tone}
                    >
                      {feedback.text}
                    </p>
                  )}
                  <div className="section-picker-actions">
                    <button
                      type="button"
                      className="btn line"
                      onClick={() => {
                        clearSectionState();
                        setFeedback(null);
                      }}
                    >
                      {copy.back}
                    </button>
                    <button type="button" className="btn line" onClick={onClose}>
                      {copy.close}
                    </button>
                  </div>
                </>
              )}
              {headingStatus === "ready" && (
                <>
                  {headings.length === 0 ? (
                    <p className="none">{copy.noHeadings}</p>
                  ) : (
                    <div
                      className="section-heading-list"
                      role="group"
                      aria-label={sectionLinksText(copy, "headingListLabel", {
                        title: activeTarget.title,
                      })}
                      onKeyDown={handleHeadingKeys}
                    >
                      {headings.map((heading) => (
                        <button
                          type="button"
                          key={heading.anchor_id}
                          className="section-heading-option"
                          aria-pressed={selectedHeading?.anchor_id === heading.anchor_id}
                          disabled={busy || Boolean(successLink)}
                          style={
                            { "--depth": Math.max(0, heading.level - 1) } as React.CSSProperties
                          }
                          onClick={() => {
                            setSelectedHeading(heading);
                            setFeedback(null);
                            setConflict(false);
                          }}
                        >
                          <span>{heading.title || copy.liveCaption}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  {selectedHeading && !successLink && (
                    <>
                      <div className="section-label-choice">
                        <label>
                          <input
                            type="radio"
                            name="section-link-label-mode"
                            checked={labelMode === "live"}
                            disabled={busy}
                            onChange={() => setLabelMode("live")}
                          />
                          <span>{copy.liveTitle}</span>
                        </label>
                        <label>
                          <input
                            type="radio"
                            name="section-link-label-mode"
                            checked={labelMode === "static"}
                            disabled={busy}
                            onChange={() => setLabelMode("static")}
                          />
                          <span>{copy.customCaption}</span>
                        </label>
                        {labelMode === "static" && (
                          <input
                            className="section-caption-field"
                            type="text"
                            aria-label={copy.captionLabel}
                            placeholder={copy.captionPlaceholder}
                            value={caption}
                            disabled={busy}
                            onChange={(event) => setCaption(event.target.value)}
                          />
                        )}
                      </div>
                      {feedback && (
                        <p
                          className="section-feedback"
                          role={feedback.tone === "error" ? "alert" : "status"}
                          data-tone={feedback.tone}
                        >
                          {feedback.text}
                        </p>
                      )}
                      <div className="section-picker-actions">
                        {conflict && (
                          <button
                            type="button"
                            className="btn line"
                            disabled={busy}
                            onClick={() => void refreshAfterConflict()}
                          >
                            {copy.refresh}
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn pri"
                          disabled={busy || conflict}
                          onClick={() => void createSectionLink()}
                        >
                          {busy ? copy.creating : copy.createSectionLink}
                        </button>
                        <button
                          type="button"
                          className="btn line"
                          disabled={busy}
                          onClick={() => {
                            setSelectedHeading(null);
                            setFeedback(null);
                            setConflict(false);
                          }}
                        >
                          {copy.back}
                        </button>
                      </div>
                    </>
                  )}
                  {successLink && (
                    <>
                      <p className="section-feedback" role="status" data-tone="success">
                        {feedback?.text ?? copy.created}
                      </p>
                      <div className="section-picker-actions">
                        <button type="button" className="btn line" onClick={onClose}>
                          {copy.close}
                        </button>
                      </div>
                    </>
                  )}
                  {!selectedHeading && headingStatus === "ready" && (
                    <div className="section-picker-actions">
                      <button
                        type="button"
                        className="btn line"
                        disabled={busy}
                        onClick={() => {
                          clearSectionState();
                          setFeedback(null);
                        }}
                      >
                        {copy.back}
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          ) : (
            <WikiLinkPickerPanel
              notes={pickerNotes}
              currentId={currentId}
              aboveInput={pickerHeader}
              closeOnSelect={mode !== "section"}
              onSelect={(note) => {
                if (composingRef.current) return;
                if (mode === "section" && sectionEnabled) {
                  selectTarget(note);
                  return;
                }
                onSelect(note);
              }}
              onClose={() => {
                if (composingRef.current) return;
                onClose();
              }}
            />
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
