import React, { useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  searchSettings,
  type SettingEntry,
  type SettingId,
  type SettingSearchLabels,
  type SettingsCapabilities,
  type SettingsTab,
} from "../domain/settings-index";
import { isComposing } from "./events";

function Icon({ name }: { name: string }) {
  return <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon(name) }} />;
}

export function SettingsSearch({
  query,
  onQueryChange,
  capabilities,
  onSelect,
  onCompositionChange,
}: {
  query: string;
  onQueryChange: (next: string) => void;
  capabilities: SettingsCapabilities;
  onSelect: (entry: SettingEntry) => void;
  onCompositionChange?: (composing: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const baseId = useId();
  const composingRef = useRef(false);
  const [activeId, setActiveId] = useState<SettingId | null>(null);

  const koT = useMemo(() => i18n.getFixedT("ko"), [i18n]);
  const enT = useMemo(() => i18n.getFixedT("en"), [i18n]);

  const tabLabel = (tab: SettingsTab, fx = t): string => {
    switch (tab) {
      case "general":
        return fx("settings.tabPreferences");
      case "workspace":
        return fx("settings.tabGeneral");
      case "members":
        return fx("settings.tabPeople");
      case "agent":
        return fx("settings.tabAgent");
      case "embedding":
        return fx("settings.tabEmbedding");
      case "voice":
        return fx("settings.tabVoice");
      case "organization":
        return fx("settings.tabOrganization");
      case "mcp":
        return fx("settings.tabMcp");
      case "admin":
        return fx("settings.tabAdmin");
    }
  };

  const labels = useMemo<Record<SettingId, SettingSearchLabels>>(() => {
    const entry = (
      _id: SettingId,
      tab: SettingsTab,
      koLabel: string,
      enLabel: string,
    ): SettingSearchLabels => ({
      label: i18n.language.startsWith("en") ? enLabel : koLabel,
      tabLabel: tabLabel(tab),
      extra: [koLabel, enLabel, tabLabel(tab, koT), tabLabel(tab, enT)],
    });
    const providerBase = entry(
      "agent.provider",
      "agent",
      koT("agent.provider"),
      enT("agent.provider"),
    );
    return {
      "general.language": entry(
        "general.language",
        "general",
        koT("language.label"),
        enT("language.label"),
      ),
      "general.theme": entry(
        "general.theme",
        "general",
        koT("settings.appearanceHeading"),
        enT("settings.appearanceHeading"),
      ),
      "general.designSystem": entry(
        "general.designSystem",
        "general",
        koT("sidebar.designSystem"),
        enT("sidebar.designSystem"),
      ),
      "general.awareness": entry(
        "general.awareness",
        "general",
        koT("awareness.heading"),
        enT("awareness.heading"),
      ),
      "workspace.name": entry(
        "workspace.name",
        "workspace",
        koT("settings.workspaceNameTitle"),
        enT("settings.workspaceNameTitle"),
      ),
      "workspace.id": entry(
        "workspace.id",
        "workspace",
        koT("settings.workspaceIdTitle"),
        enT("settings.workspaceIdTitle"),
      ),
      "workspace.switch": entry(
        "workspace.switch",
        "workspace",
        koT("settings.switchTitle"),
        enT("settings.switchTitle"),
      ),
      "workspace.create": entry(
        "workspace.create",
        "workspace",
        koT("sidebar.createWorkspace"),
        enT("sidebar.createWorkspace"),
      ),
      "workspace.import": entry(
        "workspace.import",
        "workspace",
        koT("common.import"),
        enT("common.import"),
      ),
      "workspace.export": entry(
        "workspace.export",
        "workspace",
        koT("common.export"),
        enT("common.export"),
      ),
      "workspace.sidebar": entry(
        "workspace.sidebar",
        "workspace",
        koT("navigation.sectionOrder"),
        enT("navigation.sectionOrder"),
      ),
      "workspace.recent": entry(
        "workspace.recent",
        "workspace",
        koT("navigation.trackRecent"),
        enT("navigation.trackRecent"),
      ),
      "workspace.landing": entry(
        "workspace.landing",
        "workspace",
        koT("navigation.landing"),
        enT("navigation.landing"),
      ),
      "members.invite": entry(
        "members.invite",
        "members",
        koT("settings.inviteTitle"),
        enT("settings.inviteTitle"),
      ),
      "members.roles": entry(
        "members.roles",
        "members",
        koT("settings.membersTab"),
        enT("settings.membersTab"),
      ),
      "members.groups": entry(
        "members.groups",
        "members",
        koT("settings.groupsTab"),
        enT("settings.groupsTab"),
      ),
      "agent.provider": {
        ...providerBase,
        extra: [
          ...(providerBase.extra ?? []),
          "OpenAI",
          "Anthropic",
          "Gemini",
          "Ollama",
          "API key",
          "base URL",
          "Custom URL",
          "제공자 추가",
          "커스텀 URL",
          "모델",
          "추론",
        ],
      },
      "embedding.config": entry(
        "embedding.config",
        "embedding",
        koT("embedding.heading"),
        enT("embedding.heading"),
      ),
      "voice.config": entry("voice.config", "voice", koT("voice.heading"), enT("voice.heading")),
      "organization.local": entry(
        "organization.local",
        "organization",
        koT("settings.localTitle"),
        enT("settings.localTitle"),
      ),
      "organization.jev": entry(
        "organization.jev",
        "organization",
        koT("settings.jevTitle"),
        enT("settings.jevTitle"),
      ),
      "organization.egress": entry(
        "organization.egress",
        "organization",
        koT("settings.privateEgressTitle"),
        enT("settings.privateEgressTitle"),
      ),
      "organization.manual": entry(
        "organization.manual",
        "organization",
        koT("settings.manualHeading"),
        enT("settings.manualHeading"),
      ),
      "organization.reindex": entry(
        "organization.reindex",
        "organization",
        koT("settings.reindex"),
        enT("settings.reindex"),
      ),
      "mcp.issue": entry("mcp.issue", "mcp", koT("settings.tabMcp"), enT("settings.tabMcp")),
      "mcp.scope": entry("mcp.scope", "mcp", koT("settings.tabMcp"), enT("settings.tabMcp")),
      "admin.signup": entry(
        "admin.signup",
        "admin",
        koT("admin.allowSignupTitle"),
        enT("admin.allowSignupTitle"),
      ),
      "admin.users": entry(
        "admin.users",
        "admin",
        koT("admin.usersHeading"),
        enT("admin.usersHeading"),
      ),
    };
  }, [enT, i18n.language, koT, t]);

  const searching = query.trim().length > 0;
  const results = useMemo(
    () => (searching ? searchSettings(query, capabilities, labels) : []),
    [capabilities, labels, query, searching],
  );

  const resolvedActiveId = useMemo(() => {
    if (results.length === 0) return null;
    if (activeId && results.some((r) => r.id === activeId)) return activeId;
    return results[0].id;
  }, [activeId, results]);

  const listboxId = `${baseId}-list`;

  return (
    <div className="settings-search-wrap">
      <div className="settings-search-row">
        <Icon name="search" />
        <input
          type="text"
          role="combobox"
          aria-expanded={searching}
          aria-controls={searching ? listboxId : undefined}
          aria-activedescendant={resolvedActiveId ? `${baseId}-${resolvedActiveId}` : undefined}
          aria-label={t("settingsSearch.label")}
          placeholder={t("settingsSearch.label")}
          className="settings-search-input"
          value={query}
          onCompositionStart={() => {
            composingRef.current = true;
            onCompositionChange?.(true);
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
            onCompositionChange?.(false);
          }}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={(e) => {
            if (composingRef.current || isComposing(e)) return;
            if (!searching) return;
            if (e.key === "ArrowDown") {
              e.preventDefault();
              if (results.length === 0) return;
              const idx = results.findIndex((r) => r.id === resolvedActiveId);
              setActiveId(results[(idx + 1) % results.length].id);
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              if (results.length === 0) return;
              const idx = results.findIndex((r) => r.id === resolvedActiveId);
              setActiveId(results[(idx - 1 + results.length) % results.length].id);
            } else if (e.key === "Enter") {
              e.preventDefault();
              const hit = results.find((r) => r.id === resolvedActiveId);
              if (hit) onSelect(hit);
            }
          }}
        />
      </div>
      {searching && (
        <ul id={listboxId} role="listbox" className="settings-search-results">
          {results.length === 0 ? (
            <li className="settings-search-empty" role="status">
              {t("settingsSearch.empty")}
            </li>
          ) : (
            results.map((entry) => {
              const selected = entry.id === resolvedActiveId;
              const info = labels[entry.id];
              return (
                <li
                  key={entry.id}
                  id={`${baseId}-${entry.id}`}
                  role="option"
                  aria-selected={selected}
                  className={"settings-search-item" + (selected ? " active" : "")}
                  onMouseEnter={() => setActiveId(entry.id)}
                  onClick={() => onSelect(entry)}
                >
                  <span className="settings-search-label">{info.label}</span>
                  <span className="settings-search-tab">{info.tabLabel}</span>
                </li>
              );
            })
          )}
        </ul>
      )}
    </div>
  );
}
