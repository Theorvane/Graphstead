import React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useTranslation } from "react-i18next";
import type { AttachNotesResponse, CollectionsPort } from "../../contracts/collections";
import { ContentIcon } from "../content-icon";
import { Icon } from "../icon";
import { MAX_ATTACH_SELECTION, useLinkCandidates } from "./use-link-candidates";

export function LinkDocumentsDialog({
  open,
  onOpenChange,
  collectionId,
  collectionsClient,
  onAttach,
  invalidateRef,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  collectionId: string;
  collectionsClient: CollectionsPort;
  invalidateRef?: { current: () => void };
  onAttach: (noteIds: string[]) => Promise<{
    ok: boolean;
    message?: string;
    response?: AttachNotesResponse;
  }>;
}) {
  const { t } = useTranslation();
  const candidates = useLinkCandidates({
    open,
    collectionId,
    collectionsClient,
    onAttach,
    invalidateRef,
  });

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const done = await candidates.submit();
    if (done) onOpenChange(false);
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!candidates.busy) onOpenChange(next);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content
          className="radix-content dlg col-link-docs-dlg"
          onEscapeKeyDown={(e) => {
            if (candidates.composingRef.current) e.preventDefault();
          }}
        >
          <header className="col-dlg-head">
            <Dialog.Title className="col-dlg-title">
              {t("collections.linkDocumentsTitle")}
            </Dialog.Title>
            <Dialog.Close asChild>
              <button
                type="button"
                className="btn icon"
                disabled={candidates.busy}
                aria-label={t("common.close")}
              >
                <Icon name="x" />
              </button>
            </Dialog.Close>
          </header>
          <Dialog.Description className="col-dlg-desc">
            {t("collections.linkDocumentsDescription")}
          </Dialog.Description>
          <form className="col-link-docs-form" onSubmit={(e) => void handleSubmit(e)}>
            <input
              type="search"
              className="field col-link-docs-search"
              autoFocus
              maxLength={240}
              aria-label={t("collections.linkDocumentsSearchPlaceholder")}
              placeholder={t("collections.linkDocumentsSearchPlaceholder")}
              value={candidates.searchInput}
              onChange={(e) => candidates.setSearchInput(e.target.value)}
              onCompositionStart={() => candidates.setComposing(true)}
              onCompositionEnd={() => candidates.setComposing(false)}
            />
            <div
              className="col-link-docs-list"
              role="group"
              aria-label={t("collections.linkDocuments")}
            >
              {candidates.loading ? (
                <p className="col-link-docs-empty" role="status" aria-live="polite">
                  {t("collections.linkDocumentsLoading")}
                </p>
              ) : candidates.items.length === 0 ? (
                <p className="col-link-docs-empty">{t("collections.linkDocumentsEmpty")}</p>
              ) : (
                candidates.items.map((candidate) => {
                  const already = candidate.already_linked;
                  const checked = already || candidates.selected.has(candidate.id);
                  return (
                    <label
                      key={candidate.id}
                      className={"col-link-docs-item" + (already ? " is-linked" : "")}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={already || candidates.busy}
                        aria-label={candidate.title || t("editor.untitledPlaceholder")}
                        onChange={() => candidates.toggleCandidate(candidate)}
                      />
                      <span className="col-link-docs-icon">
                        <ContentIcon value={candidate.icon || "i:note"} fallback="note" />
                      </span>
                      <span className="col-link-docs-title">
                        {candidate.title || t("editor.untitledPlaceholder")}
                      </span>
                      {already && (
                        <span className="col-link-docs-badge">
                          {t("collections.linkDocumentsAlreadyLinked")}
                        </span>
                      )}
                    </label>
                  );
                })
              )}
              {candidates.hasMore && candidates.nextCursor && !candidates.loading && (
                <button
                  type="button"
                  className="btn line col-link-docs-more"
                  disabled={candidates.loadingMore || candidates.busy}
                  onClick={() => void candidates.loadMore()}
                >
                  {candidates.loadingMore
                    ? t("collections.linkDocumentsLoading")
                    : t("collections.linkDocumentsLoadMore")}
                </button>
              )}
            </div>
            <div className="col-link-docs-selection">
              {t("collections.linkDocumentsSelected", {
                count: candidates.selected.size,
                max: MAX_ATTACH_SELECTION,
              })}
            </div>
            {candidates.capNotice && (
              <div className="col-inline-error" role="alert" aria-live="assertive">
                {candidates.capNotice}
              </div>
            )}
            {candidates.loadError && (
              <div className="col-inline-error" role="alert" aria-live="assertive">
                {candidates.loadError}
              </div>
            )}
            {candidates.error && (
              <div className="col-inline-error" role="alert" aria-live="assertive">
                {candidates.error}
              </div>
            )}
            <div className="col-dlg-actions">
              <button
                type="button"
                className="btn line"
                disabled={candidates.busy}
                onClick={() => onOpenChange(false)}
              >
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                className="btn pri"
                disabled={candidates.busy || candidates.selected.size === 0}
              >
                {t(
                  candidates.selected.size === 1
                    ? "collections.linkDocumentsSubmitOne"
                    : "collections.linkDocumentsSubmitMany",
                  { count: candidates.selected.size },
                )}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
