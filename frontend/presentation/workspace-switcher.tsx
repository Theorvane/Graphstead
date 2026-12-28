import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import * as Menu from "@radix-ui/react-dropdown-menu";
import type { WorkspaceSummary } from "../contracts/wiki";

function monogram(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "W";
  return [...trimmed][0].toUpperCase();
}

export function WorkspaceSwitcher({
  workspaces,
  activeId,
  onSwitch,
  onCreate,
  onOpenShare,
  onImport,
}: {
  workspaces: WorkspaceSummary[];
  activeId: string | null;
  onSwitch: (id: string) => void;
  onCreate: (name: string) => Promise<void>;
  onOpenShare: () => void;
  onImport: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);

  const active = workspaces.find((w) => w.id === activeId) ?? workspaces[0] ?? null;

  async function submitCreate(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      await onCreate(trimmed);
      setNewName("");
      setCreating(false);
      setOpen(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Menu.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setCreating(false);
          setNewName("");
        }
      }}
    >
      <Menu.Trigger className="ws-trigger" aria-label={t("sidebar.workspaceSwitcherLabel")}>
        <span className="ws-avatar" aria-hidden="true">
          {monogram(active?.name || t("brand"))}
        </span>
        <span className="ws-trigger-meta">
          <span className="ws-trigger-name">{active?.name || t("sidebar.workspaceRoot")}</span>
          {active && <span className="ws-trigger-role">{t(`roles.${active.role}`)}</span>}
        </span>
        <span
          className="ws-trigger-chev"
          aria-hidden="true"
          dangerouslySetInnerHTML={{ __html: window.icon("chev") }}
        />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content className="pop ws-menu" align="start" sideOffset={6}>
          <Menu.Label className="lab">{t("sidebar.workspacesLabel")}</Menu.Label>
          {workspaces.map((w) => {
            const selected = w.id === active?.id;
            return (
              <Menu.Item
                key={w.id}
                className={"it ws-item" + (selected ? " active" : "")}
                onSelect={() => {
                  if (!selected) onSwitch(w.id);
                }}
              >
                <span className="ws-avatar sm" aria-hidden="true">
                  {monogram(w.name)}
                </span>
                <span className="ws-item-name">{w.name}</span>
                <span className="ws-role-pill">{t(`roles.${w.role}`)}</span>
                {selected && (
                  <span
                    className="ws-check"
                    aria-hidden="true"
                    dangerouslySetInnerHTML={{ __html: window.icon("ok") }}
                  />
                )}
              </Menu.Item>
            );
          })}
          <hr />
          {creating ? (
            <form
              className="ws-create-form"
              onSubmit={submitCreate}
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <input
                className="field"
                placeholder={t("sidebar.newWorkspacePlaceholder")}
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                maxLength={100}
                autoFocus
                required
              />
              <div className="ws-create-actions">
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setCreating(false);
                    setNewName("");
                  }}
                >
                  {t("common.cancel")}
                </button>
                <button type="submit" className="btn pri" disabled={busy || !newName.trim()}>
                  {t("common.create")}
                </button>
              </div>
            </form>
          ) : (
            <Menu.Item
              className="it"
              onSelect={(e) => {
                e.preventDefault();
                setCreating(true);
              }}
            >
              <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon("plus") }} />
              {t("sidebar.createWorkspace")}
            </Menu.Item>
          )}
          <hr />
          <Menu.Item className="it" onSelect={onOpenShare}>
            <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon("lock") }} />
            {t("share.workspaceTab")}
          </Menu.Item>
          <Menu.Item className="it" onSelect={onImport}>
            <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon("import") }} />
            {t("common.import")}
          </Menu.Item>
          <Menu.Item asChild className="it ws-link-item">
            <a href={active ? `/api/export?workspace=${encodeURIComponent(active.id)}` : undefined}>
              <span
                aria-hidden="true"
                dangerouslySetInnerHTML={{ __html: window.icon("export") }}
              />
              {t("common.export")}
            </a>
          </Menu.Item>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
