import React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useTranslation } from "react-i18next";
import type { NoteSummary } from "../contracts/wiki";
import { isComposing } from "./events";
import { WikiLinkPickerPanel } from "./wikilink-picker";

/** Document-link picker dialog shared by the slash command in both editors. */
export function DocumentLinkDialog({
  open,
  notes,
  currentId,
  onSelect,
  onClose,
  onRestoreFocus,
}: {
  open: boolean;
  notes: NoteSummary[];
  currentId?: string | null;
  onSelect: (note: NoteSummary) => void;
  onClose: () => void;
  onRestoreFocus?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content
          className="radix-content dlg doc-link-dialog"
          onEscapeKeyDown={(event) => {
            if (isComposing(event)) event.preventDefault();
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
          <WikiLinkPickerPanel
            notes={notes}
            currentId={currentId}
            onSelect={onSelect}
            onClose={onClose}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
