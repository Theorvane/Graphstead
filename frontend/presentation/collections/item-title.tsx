import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { CollectionItem } from "../../contracts/collections";
import {
  advanceOriginAcrossAck,
  type ItemAckEdge,
  type ItemRevisionTuple,
} from "../../domain/item-revisions";
import { Icon } from "../icon";
import { useCommitRegistration, useIme } from "../properties/use-ime-commit";
import type { ItemPreconditions, MutationResult } from "./use-item-edits";

/** Inline linked/standalone item title editor sharing the row queue semantics. */
export function ItemTitle({
  item,
  canEdit,
  hasConflict = false,
  resetToken,
  getOriginPreconditions,
  onCommit,
  onQueueDelta,
  onSubscribeAck,
  registry,
  commitKey,
  onDraftChange,
  className = "col-cell-input col-title-input",
  ariaLabel,
}: {
  item: CollectionItem;
  canEdit: boolean;
  hasConflict?: boolean;
  resetToken: number;
  getOriginPreconditions: (
    itemId: string,
    displayedRev?: number,
    fallbackItem?: CollectionItem | null,
  ) => ItemPreconditions;
  onCommit: (
    item: CollectionItem,
    title: string,
    preconditions?: ItemPreconditions,
  ) => Promise<MutationResult>;
  onQueueDelta?: (itemId: string, delta: 1 | -1) => void;
  onSubscribeAck?: (itemId: string, listener: (ack: ItemAckEdge) => void) => () => void;
  registry?: { current: Map<string, () => Promise<boolean>> };
  commitKey?: string;
  onDraftChange?: (value: string) => void;
  className?: string;
  ariaLabel?: string;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(item.title);
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "rejected">("idle");
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef<Promise<boolean> | null>(null);
  const inFlightTitleRef = useRef<string | null>(null);
  const queuedDraftRef = useRef<string | null>(null);
  const latestDraftRef = useRef<string>(item.title);
  const draftOriginRef = useRef<ItemPreconditions | null>(null);
  const conflictedRef = useRef(false);
  const blurBlockedRef = useRef<string | null>(null);
  const latestItemRef = useRef(item);
  latestItemRef.current = item;
  const ime = useIme();

  function captureOrigin() {
    if (draftOriginRef.current === null) {
      draftOriginRef.current = getOriginPreconditions(item.id, item.rev, item);
    }
  }

  function originFromSent(pre: ItemPreconditions, sent: ItemRevisionTuple): ItemPreconditions {
    return {
      ...pre,
      expectedRev: sent.rev,
      expectedNoteRev: sent.noteRev ?? pre.expectedNoteRev,
      expectedPropertiesRev: sent.propertiesRev ?? pre.expectedPropertiesRev,
      expectedContentRev: sent.contentRev ?? pre.expectedContentRev,
    };
  }

  function advanceAfterResult(
    pre: ItemPreconditions | null | undefined,
    result: MutationResult,
  ): ItemPreconditions | null {
    if (!pre || typeof result.itemRev !== "number") return null;
    const sent = result.sentTuple ?? {
      rev: pre.expectedRev,
      noteRev: pre.expectedNoteRev,
      propertiesRev: pre.expectedPropertiesRev,
      contentRev: pre.expectedContentRev,
    };
    const base = originFromSent(pre, sent);
    const next = advanceOriginAcrossAck(base, {
      from: sent,
      to: {
        rev: result.itemRev,
        noteRev: result.noteRev ?? null,
        propertiesRev: result.propertiesRev ?? null,
        contentRev: result.contentRev ?? null,
      },
    });
    return (
      next ?? {
        ...base,
        expectedRev: result.itemRev,
        expectedNoteRev: result.noteRev ?? base.expectedNoteRev,
        expectedPropertiesRev: result.propertiesRev ?? base.expectedPropertiesRev,
        expectedContentRev: base.expectedContentRev ?? result.contentRev,
      }
    );
  }

  useEffect(() => {
    if (!onSubscribeAck) return;
    return onSubscribeAck(item.id, (ack) => {
      if (conflictedRef.current) return;
      const cur = draftOriginRef.current;
      if (!cur) return;
      const next = advanceOriginAcrossAck(cur, ack);
      if (next) draftOriginRef.current = next;
    });
  }, [onSubscribeAck, item.id]);

  function clearBlurBlock() {
    blurBlockedRef.current = null;
  }

  useEffect(() => {
    queuedDraftRef.current = null;
    draftOriginRef.current = null;
    conflictedRef.current = false;
    clearBlurBlock();
    latestDraftRef.current = item.title;
    setDraft(item.title);
    setDirty(false);
    setStatus("idle");
    setError(null);
    onDraftChange?.(item.title);
  }, [resetToken]);
  useEffect(() => {
    if (dirty) return;
    latestDraftRef.current = item.title;
    setDraft(item.title);
    onDraftChange?.(item.title);
  }, [item.title, dirty]);

  async function performCommit(
    rawTitle = draft,
    force = false,
    preconditions?: ItemPreconditions,
  ): Promise<MutationResult> {
    if (!canEdit) return { ok: true };
    if (!force && !dirty && queuedDraftRef.current === null && inFlightTitleRef.current === null) {
      return { ok: true };
    }
    const title = rawTitle.trim();
    if (!title) {
      setStatus("rejected");
      setError(t("collections.titleRequired"));
      return { ok: false, message: t("collections.titleRequired") };
    }
    if (
      !force &&
      title === item.title &&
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
    const result = await onCommit(item, title, preconditions);
    if (result.ok) {
      clearBlurBlock();
      const originPre = preconditions ?? draftOriginRef.current;
      const advanced = advanceAfterResult(originPre, result);
      if (queuedDraftRef.current === null && latestDraftRef.current.trim() === title) {
        draftOriginRef.current = null;
        setDirty(false);
        setStatus("saved");
      } else if (advanced) {
        draftOriginRef.current = advanced;
      }
      return result;
    }
    queuedDraftRef.current = null;
    if (latestDraftRef.current.trim() === title) blurBlockedRef.current = latestDraftRef.current;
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
        queuedDraftRef.current = null;
        return inFlight.current;
      }
      queuedDraftRef.current = latestDraftRef.current;
      setDirty(true);
      return inFlight.current;
    }
    onQueueDelta?.(item.id, 1);
    const pending = (async (): Promise<boolean> => {
      let nextTitle = latestDraftRef.current;
      let force = false;
      let nextPre: ItemPreconditions | undefined = draftOriginRef.current ?? undefined;
      while (true) {
        const result = await performCommit(nextTitle, force, nextPre);
        if (!result.ok) return false;
        const queued = queuedDraftRef.current;
        if (queued === null) return true;
        queuedDraftRef.current = null;
        nextTitle = queued;
        force = true;
        const advanced = advanceAfterResult(nextPre, result);
        if (advanced) {
          nextPre = advanced;
          draftOriginRef.current = nextPre;
        }
      }
    })().finally(() => {
      inFlight.current = null;
      inFlightTitleRef.current = null;
      onQueueDelta?.(item.id, -1);
    });
    inFlight.current = pending;
    return pending;
  }
  useCommitRegistration(registry, commitKey ?? "", () => commit());

  return (
    <div className="col-title-editor" data-save-state={status}>
      <input
        className={className}
        aria-label={ariaLabel ?? t("collections.titleLabel")}
        value={draft}
        disabled={!canEdit}
        onChange={(e) => {
          captureOrigin();
          clearBlurBlock();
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
            if (hasConflict || conflictedRef.current) return;
            if (
              blurBlockedRef.current !== null &&
              latestDraftRef.current === blurBlockedRef.current
            ) {
              return;
            }
            void commit();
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
            clearBlurBlock();
            latestDraftRef.current = item.title;
            setDraft(item.title);
            onDraftChange?.(item.title);
            setDirty(false);
            setStatus("idle");
            setError(null);
          }
        }}
      />
      {status === "saving" && (
        <span className="col-cell-state saving" aria-live="polite">
          {t("common.saving")}
        </span>
      )}
      {status === "saved" && (
        <span className="col-cell-state saved" aria-live="polite">
          {t("common.saved")}
        </span>
      )}
      {status === "rejected" && conflictedRef.current && (
        <span className="col-cell-conflict" role="alert">
          <span>
            {t("noteProperties.serverValue")}: {latestItemRef.current.title || "—"}
          </span>
          <button
            type="button"
            className="col-cell-action"
            disabled={hasConflict}
            onClick={() => {
              const latest = latestItemRef.current;
              draftOriginRef.current = getOriginPreconditions(latest.id, latest.rev, latest);
              conflictedRef.current = false;
              clearBlurBlock();
              setStatus("idle");
              setError(null);
              void commit();
            }}
          >
            {t("noteProperties.applyMyChanges")}
          </button>
          <button
            type="button"
            className="col-cell-action"
            onClick={() => {
              const latest = latestItemRef.current;
              draftOriginRef.current = null;
              conflictedRef.current = false;
              clearBlurBlock();
              latestDraftRef.current = latest.title;
              setDraft(latest.title);
              onDraftChange?.(latest.title);
              setDirty(false);
              setStatus("idle");
              setError(null);
            }}
          >
            {t("noteProperties.useServerValue")}
          </button>
        </span>
      )}
      {status === "rejected" && !conflictedRef.current && (
        <span className="col-cell-error" role="alert">
          {error}{" "}
          <button
            type="button"
            className="col-cell-retry"
            disabled={hasConflict}
            onClick={() => void commit()}
          >
            {t("common.retry")}
          </button>
        </span>
      )}
    </div>
  );
}

export { Icon };
