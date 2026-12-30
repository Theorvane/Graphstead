import React, { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Menu from "@radix-ui/react-dropdown-menu";
import type {
  NoteTemplateDetail,
  NoteTemplateSummary,
  NoteTemplatesPort,
} from "../../contracts/note-templates";
import { patternHasTitleToken } from "../../domain/note-templates";
import { freshTemplateRequestId } from "../../application/note-template-commands";
import { ContentIcon } from "../content-icon";
import { Icon } from "../icon";
import { isComposing } from "../events";
import { useIme } from "../properties/use-ime-commit";
import { templateErrorText } from "./template-manager";

function useTranslate() {
  const { t } = useTranslation();
  return useCallback(
    (key: string, options?: Record<string, unknown>) => String(t(key as never, options as never)),
    [t],
  );
}

export interface QuickApplyResult {
  ok: boolean;
  cancelled?: boolean;
  error?: unknown;
  ambiguous?: boolean;
  requestId?: string;
}

export interface TemplateApplyOutcome {
  ok: boolean;
  cancelled?: boolean;
  error?: unknown;
  ambiguous?: boolean;
  requestId?: string;
}

export function NewPageMenu({
  client,
  workspaceKey,
  getEpoch,
  isMember,
  canCreate,
  variant,
  label,
  splitLabel,
  primaryLabel,
  primaryClassName,
  refreshToken,
  onBlank,
  onManage,
  onApplyQuick,
  onPromptTitle,
  onNotify,
  onSelectIntent,
  triggerRef: externalTriggerRef,
}: {
  client: NoteTemplatesPort;
  workspaceKey: string;
  getEpoch: () => number;
  isMember: boolean;
  canCreate: boolean;
  variant: "icon" | "button" | "tab";
  label?: string;
  splitLabel?: string;
  primaryLabel?: string;
  primaryClassName?: string;
  refreshToken?: number;
  onBlank: () => void;
  onManage: (templateId: string | null, returnFocus: HTMLElement | null) => void;
  onApplyQuick: (
    detail: NoteTemplateDetail,
    options: { requestId: string },
  ) => Promise<QuickApplyResult>;
  onPromptTitle: (detail: NoteTemplateDetail, returnFocus: HTMLElement | null) => void;
  onNotify: (message: string, action?: { label: string; run: () => void }) => void;
  onSelectIntent?: () => void;
  triggerRef?: React.RefObject<HTMLButtonElement | null>;
}) {
  const tr = useTranslate();
  const ime = useIme();
  const [open, setOpen] = useState(false);
  const [listState, setListState] = useState<
    | { state: "idle" | "loading" }
    | { state: "error" }
    | { state: "ready"; templates: NoteTemplateSummary[] }
  >({ state: "idle" });
  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const detailAbortRef = useRef<AbortController | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const workspaceKeyRef = useRef(workspaceKey);
  workspaceKeyRef.current = workspaceKey;
  const aliveRef = useRef(true);
  const busyRef = useRef(false);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      abortRef.current?.abort();
      detailAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    abortRef.current?.abort();
    detailAbortRef.current?.abort();
    setOpen(false);
    setListState({ state: "idle" });
  }, [workspaceKey]);

  useEffect(() => {
    if (!open || !refreshToken) return;
    void loadList();
  }, [refreshToken, open]);

  const loadList = useCallback(async () => {
    const keyAtStart = workspaceKey;
    const epochAtStart = getEpoch();
    const seq = ++seqRef.current;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setListState({ state: "loading" });
    try {
      const data = await client.list(ctrl.signal);
      if (
        ctrl.signal.aborted ||
        !aliveRef.current ||
        workspaceKeyRef.current !== keyAtStart ||
        getEpoch() !== epochAtStart ||
        seq !== seqRef.current
      ) {
        return;
      }
      if (!data || !Array.isArray(data.templates)) {
        setListState({ state: "error" });
        return;
      }
      setListState({ state: "ready", templates: data.templates });
    } catch {
      if (
        ctrl.signal.aborted ||
        !aliveRef.current ||
        workspaceKeyRef.current !== keyAtStart ||
        getEpoch() !== epochAtStart ||
        seq !== seqRef.current
      ) {
        return;
      }
      setListState({ state: "error" });
    }
  }, [client, getEpoch, workspaceKey]);

  function handleMenuOpenChange(next: boolean) {
    if (next) {
      setOpen(true);
      if (!canCreate) setListState({ state: "idle" });
      void loadList();
    } else {
      setOpen(false);
      abortRef.current?.abort();
    }
  }

  async function selectTemplate(summary: NoteTemplateSummary) {
    const keyAtStart = workspaceKeyRef.current;
    const epochAtStart = getEpoch();
    detailAbortRef.current?.abort();
    const ctrl = new AbortController();
    detailAbortRef.current = ctrl;
    const returnFocus = triggerRef.current;
    try {
      const detail = await client.get(summary.id, ctrl.signal);
      if (
        ctrl.signal.aborted ||
        !aliveRef.current ||
        workspaceKeyRef.current !== keyAtStart ||
        getEpoch() !== epochAtStart
      ) {
        return;
      }
      if (!detail || detail.id !== summary.id) {
        onNotify(tr("noteTemplates.loadTemplateFailed"));
        return;
      }
      onSelectIntent?.();
      if (!canCreate) {
        const target = returnFocus;
        window.setTimeout(() => onManage(detail.id, target), 0);
        return;
      }
      if (detail.issues && detail.issues.length > 0) {
        onNotify(tr("noteTemplates.invalidDependencies"));
        return;
      }
      if (patternHasTitleToken(detail.title_pattern)) {
        const target = triggerRef.current;
        window.setTimeout(() => onPromptTitle(detail, target), 0);
        return;
      }
      if (busyRef.current) return;
      busyRef.current = true;
      const requestId = freshTemplateRequestId();
      try {
        await onApplyQuick(detail, { requestId });
      } finally {
        busyRef.current = false;
      }
    } catch (error) {
      if (
        ctrl.signal.aborted ||
        !aliveRef.current ||
        workspaceKeyRef.current !== keyAtStart ||
        getEpoch() !== epochAtStart
      ) {
        return;
      }
      onNotify(templateErrorText(error, tr));
    }
  }

  function openManage(returnFocus: HTMLElement | null) {
    setOpen(false);
    window.setTimeout(() => onManage(null, returnFocus), 0);
  }

  if (!isMember) return null;

  const wrapperRef = triggerRef;
  const setRefs = (node: HTMLButtonElement | null) => {
    triggerRef.current = node;
    if (wrapperRef) wrapperRef.current = node;
    if (externalTriggerRef) externalTriggerRef.current = node;
  };

  const primaryText = primaryLabel || splitLabel || tr("noteTemplates.splitPrimary");

  return (
    <>
      <div
        className={`nt-newpage nt-newpage-${variant}`}
        role="group"
        aria-label={splitLabel || label || tr("noteTemplates.splitLabel")}
      >
        {canCreate && (
          <button
            type="button"
            className={
              variant === "icon"
                ? "btn icon nt-newpage-primary"
                : variant === "tab"
                  ? "doc-tab-add nt-newpage-primary"
                  : `${primaryClassName ?? "btn line"} nt-newpage-primary`
            }
            aria-label={primaryText}
            title={primaryText}
            onClick={() => {
              setOpen(false);
              onBlank();
            }}
          >
            {variant === "button" ? primaryText : <Icon name="plus" />}
            {variant === "button" && <Icon name="plus" />}
          </button>
        )}
        <Menu.Root open={open} onOpenChange={handleMenuOpenChange}>
          <Menu.Trigger asChild>
            <button
              ref={setRefs}
              type="button"
              className={
                variant === "icon"
                  ? "btn icon nt-newpage-trigger"
                  : variant === "tab"
                    ? "doc-tab-more nt-newpage-trigger"
                    : "btn line nt-newpage-trigger"
              }
              aria-label={
                canCreate ? tr("noteTemplates.splitOptionsLabel") : tr("noteTemplates.viewerBrowse")
              }
              title={
                canCreate ? tr("noteTemplates.splitOptionsLabel") : tr("noteTemplates.viewerBrowse")
              }
              aria-haspopup="menu"
              aria-expanded={open}
              onKeyDown={(e) => {
                if (e.key === "Escape" && (isComposing(e) || ime.composing.current)) {
                  e.preventDefault();
                }
              }}
            >
              {!canCreate && variant === "button" && (
                <span>{tr("noteTemplates.viewerBrowse")}</span>
              )}
              <Icon name="chev" />
            </button>
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content
              className="pop nt-menu"
              align={variant === "tab" ? "end" : "start"}
              sideOffset={4}
            >
              {canCreate && (
                <>
                  <Menu.Label className="lab">{tr("noteTemplates.recentTemplates")}</Menu.Label>
                  <Menu.Item className="it nt-menu-blank" onSelect={() => onBlank()}>
                    <Icon name="note" /> {tr("noteTemplates.splitPrimary")}
                  </Menu.Item>
                </>
              )}
              {!canCreate && (
                <Menu.Label className="lab">{tr("noteTemplates.viewerBrowse")}</Menu.Label>
              )}
              {listState.state === "loading" && (
                <div className="nt-menu-status" role="status">
                  {tr("noteTemplates.loadingTemplates")}
                </div>
              )}
              {listState.state === "error" && (
                <div className="nt-menu-error" role="alert">
                  <span>{tr("noteTemplates.templatesError")}</span>
                  <button
                    type="button"
                    className="btn line nt-menu-retry"
                    onClick={() => void loadList()}
                  >
                    {tr("noteTemplates.retry")}
                  </button>
                </div>
              )}
              {listState.state === "ready" && listState.templates.length === 0 && (
                <div className="nt-menu-empty">
                  <span>{tr("noteTemplates.noTemplates")}</span>
                  <span className="nt-hint">{tr("noteTemplates.noTemplatesHint")}</span>
                </div>
              )}
              {listState.state === "ready" && listState.templates.length > 0 && (
                <div className="nt-menu-list">
                  {listState.templates.map((summary) => (
                    <Menu.Item
                      key={summary.id}
                      className="it nt-menu-item"
                      onSelect={() => void selectTemplate(summary)}
                    >
                      <span className="nt-menu-icon">
                        <ContentIcon value={summary.icon} fallback="note" />
                      </span>
                      <span className="nt-menu-text">
                        <span className="nt-menu-name">{summary.name}</span>
                        {summary.description && (
                          <span className="nt-menu-desc">{summary.description}</span>
                        )}
                      </span>
                    </Menu.Item>
                  ))}
                </div>
              )}
              <Menu.Separator className="nt-menu-sep" />
              <Menu.Item
                className="it nt-menu-manage"
                onSelect={() => openManage(triggerRef.current)}
              >
                <Icon name="gear" /> {tr("noteTemplates.manageTemplates")}
              </Menu.Item>
              {!canCreate && (
                <p className="nt-menu-viewer-note">{tr("noteTemplates.viewersCannotCreate")}</p>
              )}
            </Menu.Content>
          </Menu.Portal>
        </Menu.Root>
      </div>
    </>
  );
}
