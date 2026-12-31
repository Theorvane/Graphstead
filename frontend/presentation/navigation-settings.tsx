import React from "react";
import { useTranslation } from "react-i18next";
import * as Switch from "@radix-ui/react-switch";
import type { NavigationPreferences, NoteSummary, SectionId } from "../contracts/wiki";

function Icon({ name }: { name: string }) {
  return <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon(name) }} />;
}

export function NavigationSettingsSection({
  status,
  prefs,
  notes,
  onReorder,
  onToggleHidden,
  onToggleCollapsed,
  onRestoreDefaults,
  onToggleRecent,
  onClearRecent,
  onSetLanding,
  onRetry,
}: {
  status: "idle" | "loading" | "ready" | "error";
  prefs: NavigationPreferences;
  notes: NoteSummary[];
  onReorder: (id: SectionId, delta: -1 | 1) => void;
  onToggleHidden: (id: SectionId, hidden: boolean) => void;
  onToggleCollapsed: (id: SectionId, collapsed: boolean) => void;
  onRestoreDefaults: () => void;
  onToggleRecent: (enabled: boolean) => void;
  onClearRecent: () => void;
  onSetLanding: (noteId: string | null) => void;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  const ready = status === "ready";

  const sectionLabel = (id: SectionId): string => {
    switch (id) {
      case "favorites":
        return t("navigation.favorites");
      case "recent":
        return t("navigation.recent");
      case "shared":
        return t("sidebar.sharedWithMe");
      case "collections":
        return t("collections.sidebarHeading");
      case "pages":
        return t("sidebar.pagesHeading");
    }
  };

  const noteById = new Map(notes.map((n) => [n.id, n]));
  const notePathLabel = (n: NoteSummary): string => {
    const parts = [n.title];
    let pid = n.parent_id ?? null;
    const seen = new Set([n.id]);
    while (pid && !seen.has(pid)) {
      seen.add(pid);
      const p = noteById.get(pid);
      if (!p) break;
      parts.unshift(p.title);
      pid = p.parent_id ?? null;
    }
    return parts.join(" / ");
  };

  if (status === "error") {
    return (
      <div className="set" data-setting-id="workspace.sidebar">
        <Icon name="warn" />
        <div>
          <b>{t("navigation.sectionOrder")}</b>
          <p>{t("navigation.saveFailed")}</p>
        </div>
        <button type="button" className="btn line" onClick={onRetry}>
          {t("navigation.retry")}
        </button>
      </div>
    );
  }

  return (
    <>
      <div className="set">
        <Icon name="menu" />
        <div className="nav-settings-block">
          <b>{t("navigation.sectionOrder")}</b>
          <p>{t("navigation.sectionOrderDesc")}</p>
          <ul className="nav-settings-list">
            {prefs.section_order.map((id, idx) => {
              const hidden = prefs.section_hidden.includes(id);
              const collapsed = prefs.section_collapsed.includes(id);
              return (
                <li key={id} className="nav-settings-row">
                  <span className="nav-settings-name">{sectionLabel(id)}</span>
                  <div className="nav-settings-controls">
                    <button
                      type="button"
                      className="btn icon"
                      aria-label={`${sectionLabel(id)} ${t("navigation.moveUp")}`}
                      disabled={!ready || idx === 0}
                      onClick={() => onReorder(id, -1)}
                    >
                      <Icon name="up" />
                    </button>
                    <button
                      type="button"
                      className="btn icon"
                      aria-label={`${sectionLabel(id)} ${t("navigation.moveDown")}`}
                      disabled={!ready || idx === prefs.section_order.length - 1}
                      onClick={() => onReorder(id, 1)}
                    >
                      <Icon name="down" />
                    </button>
                    <label className="settings-check">
                      <Switch.Root
                        className="switch"
                        data-setting-id={idx === 0 ? "workspace.sidebar" : undefined}
                        checked={!hidden}
                        disabled={!ready}
                        aria-label={`${sectionLabel(id)} ${t("navigation.showSection")}`}
                        onCheckedChange={(checked) => onToggleHidden(id, !checked)}
                      />
                      <span>{t("navigation.showSection")}</span>
                    </label>
                    <label className="settings-check">
                      <Switch.Root
                        className="switch"
                        checked={!collapsed}
                        disabled={!ready}
                        aria-label={`${sectionLabel(id)} ${t("navigation.expandedDefault")}`}
                        onCheckedChange={(checked) => onToggleCollapsed(id, !checked)}
                      />
                      <span>{t("navigation.expandedDefault")}</span>
                    </label>
                  </div>
                </li>
              );
            })}
          </ul>
          <button type="button" className="btn line" disabled={!ready} onClick={onRestoreDefaults}>
            {t("navigation.restoreDefaults")}
          </button>
        </div>
      </div>

      <div className="set">
        <Icon name="clock" />
        <div>
          <b>{t("navigation.trackRecent")}</b>
          <p>{t("navigation.trackRecentDesc")}</p>
        </div>
        <div className="settings-inline-actions">
          <Switch.Root
            className="switch"
            data-setting-id="workspace.recent"
            checked={prefs.recent_enabled}
            disabled={!ready}
            aria-label={t("navigation.trackRecent")}
            onCheckedChange={onToggleRecent}
          />
          <button
            type="button"
            className="btn line"
            disabled={!ready}
            onClick={() => {
              if (confirm(t("navigation.confirmClear"))) onClearRecent();
            }}
          >
            {t("navigation.clearRecent")}
          </button>
        </div>
      </div>

      <div className="set">
        <Icon name="open" />
        <div>
          <b>{t("navigation.landing")}</b>
          <p>{t("navigation.landingDesc")}</p>
        </div>
        <select
          className="field"
          data-setting-id="workspace.landing"
          value={prefs.landing_note_id ?? ""}
          disabled={!ready}
          aria-label={t("navigation.landing")}
          onChange={(e) => onSetLanding(e.target.value || null)}
        >
          <option value="">{t("navigation.defaultLanding")}</option>
          {notes.map((n) => (
            <option key={n.id} value={n.id}>
              {notePathLabel(n)}
            </option>
          ))}
        </select>
      </div>
    </>
  );
}
