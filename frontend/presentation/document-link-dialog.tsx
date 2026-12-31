import React, { useEffect, useRef } from "react";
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
  embedded = false,
}: {
  open: boolean;
  notes: NoteSummary[];
  currentId?: string | null;
  onSelect: (note: NoteSummary) => void;
  onClose: () => void;
  onRestoreFocus?: () => void;
  embedded?: boolean;
}) {
  const { t } = useTranslation();
  const composingRef = useRef(false);
  useEffect(() => {
    if (!open) {
      composingRef.current = false;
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
          <WikiLinkPickerPanel
            notes={notes}
            currentId={currentId}
            onSelect={(note) => {
              if (composingRef.current) return;
              onSelect(note);
            }}
            onClose={() => {
              if (composingRef.current) return;
              onClose();
            }}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
