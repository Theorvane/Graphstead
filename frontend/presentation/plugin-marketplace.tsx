import { ContentIcon } from "./content-icon";
import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Tabs from "@radix-ui/react-tabs";
import * as Switch from "@radix-ui/react-switch";
import type {
  InstalledPlugin,
  MarketplacePlugin,
  MarketplaceResponse,
  WikiClient,
} from "../contracts/wiki";
import { currentLanguage } from "./i18n";
import { errorMessage } from "./events";

function Icon({ name }: { name: string }) {
  return <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon(name) }} />;
}

const SAMPLE_CUSTOM_MANIFEST = JSON.stringify(
  {
    id: "custom-rfc-helper",
    name: "RFC Helper",
    description: "Adds a one-click RFC header command to the Command Palette.",
    author: "Workspace Team",
    version: "1.0.0",
    icon: "i:bolt",
    category: "writing",
    commands: [
      {
        id: "insert-rfc-header",
        label: "Insert RFC Header",
        action: "insert_snippet",
        content: "## RFC: {{title}}\n- Date: {{date}}\n- Status: Draft\n\n### Summary\n",
      },
    ],
    themeVars: {},
  },
  null,
  2,
);

const CATEGORIES = [
  "all",
  "productivity",
  "writing",
  "navigation",
  "graph",
  "ai",
  "editor",
] as const;

export function PluginMarketplacePanel({
  api,
  canEdit,
  onPluginsChanged,
  onNotify,
  onClose,
}: {
  api: WikiClient;
  canEdit: boolean;
  onPluginsChanged: () => Promise<void>;
  onNotify: (msg: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const lang = currentLanguage();
  const [tab, setTab] = useState<"browse" | "installed" | "custom">("browse");
  const [catalog, setCatalog] = useState<MarketplacePlugin[]>([]);
  const [customPlugins, setCustomPlugins] = useState<InstalledPlugin[]>([]);
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<string>("all");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [manifestJson, setManifestJson] = useState(SAMPLE_CUSTOM_MANIFEST);
  const [editingSettingsId, setEditingSettingsId] = useState<string | null>(null);
  const [settingsDraft, setSettingsDraft] = useState("");

  const formatErr = (e: unknown) => errorMessage(e, (key) => t(key));

  async function loadMarketplace() {
    const res = await api<MarketplaceResponse>("/plugins/marketplace");
    setCatalog(res.catalog);
    setCustomPlugins(res.custom);
  }

  useEffect(() => {
    void loadMarketplace().catch((e) => onNotify(formatErr(e)));
  }, []);

  async function installFromCatalog(plugin: MarketplacePlugin) {
    if (!canEdit || busyId) return;
    setBusyId(plugin.id);
    try {
      await api("/plugins/install", {
        method: "POST",
        body: { source: "marketplace", plugin_id: plugin.id },
      });
      await loadMarketplace();
      await onPluginsChanged();
      onNotify(t("plugins.installedToast", { name: plugin.name[lang] }));
    } catch (e) {
      onNotify(formatErr(e));
    } finally {
      setBusyId(null);
    }
  }

  async function togglePlugin(id: string, enabled: boolean) {
    if (!canEdit || busyId) return;
    setBusyId(id);
    try {
      await api(`/plugins/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: { enabled },
      });
      await loadMarketplace();
      await onPluginsChanged();
      onNotify(enabled ? t("plugins.enabledToast") : t("plugins.disabledToast"));
    } catch (e) {
      onNotify(formatErr(e));
    } finally {
      setBusyId(null);
    }
  }

  async function uninstallPlugin(id: string) {
    if (!canEdit || busyId) return;
    setBusyId(id);
    try {
      await api(`/plugins/${encodeURIComponent(id)}`, { method: "DELETE" });
      await loadMarketplace();
      await onPluginsChanged();
      onNotify(t("plugins.uninstalledToast"));
    } catch (e) {
      onNotify(formatErr(e));
    } finally {
      setBusyId(null);
    }
  }

  async function savePluginSettings(id: string) {
    if (!canEdit || busyId) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(settingsDraft);
    } catch {
      onNotify(t("plugins.invalidJsonError"));
      return;
    }
    setBusyId(id);
    try {
      await api(`/plugins/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: { settings: parsed },
      });
      setEditingSettingsId(null);
      await loadMarketplace();
      await onPluginsChanged();
      onNotify(t("plugins.settingsSavedToast"));
    } catch (e) {
      onNotify(formatErr(e));
    } finally {
      setBusyId(null);
    }
  }

  async function installCustomManifest(e: React.FormEvent) {
    e.preventDefault();
    if (!canEdit || busyId) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(manifestJson);
    } catch {
      onNotify(t("plugins.invalidJsonError"));
      return;
    }
    setBusyId("__custom__");
    try {
      await api("/plugins/install", {
        method: "POST",
        body: { source: "custom", manifest: parsed },
      });
      await loadMarketplace();
      await onPluginsChanged();
      setTab("installed");
      onNotify(t("plugins.customInstalledToast"));
    } catch (err) {
      onNotify(formatErr(err));
    } finally {
      setBusyId(null);
    }
  }

  const filteredCatalog = catalog.filter((p) => {
    if (category !== "all" && p.category !== category) return false;
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      p.name[lang].toLowerCase().includes(q) ||
      p.description[lang].toLowerCase().includes(q) ||
      p.id.toLowerCase().includes(q)
    );
  });

  const installedCount = catalog.filter((p) => p.installed).length + customPlugins.length;

  return (
    <div className="mp-panel">
      <header className="share-modal-head">
        <h2>{t("plugins.marketplaceTitle")}</h2>
        <span className="nav-count">{t("plugins.installedCount", { count: installedCount })}</span>
        <button type="button" className="btn icon" aria-label={t("common.close")} onClick={onClose}>
          <Icon name="x" />
        </button>
      </header>

      <Tabs.Root value={tab} onValueChange={(v) => setTab(v as "browse" | "installed" | "custom")}>
        <Tabs.List className="tabs" aria-label={t("plugins.tabsLabel")}>
          <Tabs.Trigger value="browse">{t("plugins.tabBrowse")}</Tabs.Trigger>
          <Tabs.Trigger value="installed">
            {t("plugins.tabInstalled")} ({installedCount})
          </Tabs.Trigger>
          <Tabs.Trigger value="custom">{t("plugins.tabCustom")}</Tabs.Trigger>
        </Tabs.List>

        <Tabs.Content value="browse" className="mp-body">
          <div className="mp-toolbar">
            <input
              className="field"
              type="search"
              placeholder={t("plugins.searchPlaceholder")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <div className="mp-cats" role="group">
              {CATEGORIES.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  className={"mp-cat-pill" + (category === cat ? " active" : "")}
                  onClick={() => setCategory(cat)}
                >
                  {t(`plugins.categories.${cat}`)}
                </button>
              ))}
            </div>
          </div>

          <div className="mp-grid">
            {filteredCatalog.map((plugin) => (
              <article key={plugin.id} className="mp-card">
                <div className="mp-card-top">
                  <span className="mp-card-icon">
                    <ContentIcon value={plugin.icon} />
                  </span>
                  <div className="mp-card-meta">
                    <div className="mp-card-title-row">
                      <b>{plugin.name[lang]}</b>
                      {plugin.verified && (
                        <span className="mp-verified">{t("plugins.verified")}</span>
                      )}
                    </div>
                    <span className="share-sub">
                      {plugin.author} · v{plugin.version}
                    </span>
                  </div>
                </div>
                <p className="share-desc">{plugin.description[lang]}</p>
                <div className="mp-card-footer">
                  <span className="ws-role-pill">
                    {t(`plugins.categories.${plugin.category as (typeof CATEGORIES)[number]}`)}
                  </span>
                  {plugin.installed ? (
                    <div className="mp-card-actions">
                      <Switch.Root
                        className="switch"
                        checked={plugin.enabled}
                        disabled={!canEdit || busyId === plugin.id}
                        aria-label={plugin.name[lang]}
                        onCheckedChange={(checked) => void togglePlugin(plugin.id, checked)}
                      />
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="btn pri mp-install-btn"
                      disabled={!canEdit || busyId === plugin.id}
                      onClick={() => void installFromCatalog(plugin)}
                    >
                      {t("plugins.install")}
                    </button>
                  )}
                </div>
              </article>
            ))}
          </div>
        </Tabs.Content>

        <Tabs.Content value="installed" className="mp-body">
          <div className="mp-installed-list">
            {catalog
              .filter((p) => p.installed)
              .map((plugin) => (
                <div key={plugin.id} className="mp-installed-row">
                  <div className="mp-installed-main">
                    <span className="mp-card-icon sm">
                      <ContentIcon value={plugin.icon} />
                    </span>
                    <div className="mp-card-meta">
                      <b>{plugin.name[lang]}</b>
                      <span className="share-sub">
                        {plugin.id} · v{plugin.version}
                      </span>
                    </div>
                    <div className="share-row-actions">
                      <button
                        type="button"
                        className="btn line"
                        onClick={() => {
                          if (editingSettingsId === plugin.id) {
                            setEditingSettingsId(null);
                          } else {
                            setEditingSettingsId(plugin.id);
                            setSettingsDraft(JSON.stringify(plugin.settings || {}, null, 2));
                          }
                        }}
                      >
                        {t("common.settings")}
                      </button>
                      <Switch.Root
                        className="switch"
                        checked={plugin.enabled}
                        disabled={!canEdit || busyId === plugin.id}
                        aria-label={plugin.name[lang]}
                        onCheckedChange={(checked) => void togglePlugin(plugin.id, checked)}
                      />
                      <button
                        type="button"
                        className="btn icon"
                        title={t("plugins.uninstall")}
                        aria-label={t("plugins.uninstall")}
                        disabled={!canEdit || busyId === plugin.id}
                        onClick={() => void uninstallPlugin(plugin.id)}
                      >
                        <Icon name="trash" />
                      </button>
                    </div>
                  </div>
                  {editingSettingsId === plugin.id && (
                    <div className="mp-settings-editor">
                      <textarea
                        className="raw-textarea"
                        rows={4}
                        value={settingsDraft}
                        onChange={(e) => setSettingsDraft(e.target.value)}
                      />
                      <div className="ws-create-actions">
                        <button
                          type="button"
                          className="btn line"
                          onClick={() => setEditingSettingsId(null)}
                        >
                          {t("common.cancel")}
                        </button>
                        <button
                          type="button"
                          className="btn pri"
                          disabled={!canEdit || busyId === plugin.id}
                          onClick={() => void savePluginSettings(plugin.id)}
                        >
                          {t("common.save")}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ))}

            {customPlugins.map((cp) => (
              <div key={cp.id} className="mp-installed-row">
                <div className="mp-installed-main">
                  <span className="mp-card-icon sm">
                    <ContentIcon value={cp.manifest?.icon} fallback="plugin" />
                  </span>
                  <div className="mp-card-meta">
                    <b>{cp.manifest?.name || cp.id}</b>
                    <span className="share-sub">
                      {cp.manifest?.author || "Custom"} · v{cp.version} · {t("plugins.customBadge")}
                    </span>
                  </div>
                  <div className="share-row-actions">
                    <Switch.Root
                      className="switch"
                      checked={cp.enabled}
                      disabled={!canEdit || busyId === cp.id}
                      aria-label={cp.manifest?.name || cp.id}
                      onCheckedChange={(checked) => void togglePlugin(cp.id, checked)}
                    />
                    <button
                      type="button"
                      className="btn icon"
                      title={t("plugins.uninstall")}
                      aria-label={t("plugins.uninstall")}
                      disabled={!canEdit || busyId === cp.id}
                      onClick={() => void uninstallPlugin(cp.id)}
                    >
                      <Icon name="trash" />
                    </button>
                  </div>
                </div>
              </div>
            ))}

            {installedCount === 0 && <p className="none">{t("plugins.noInstalled")}</p>}
          </div>
        </Tabs.Content>

        <Tabs.Content value="custom" className="mp-body">
          <form className="mp-custom-form" onSubmit={installCustomManifest}>
            <p className="share-desc">{t("plugins.customDescription")}</p>
            <textarea
              className="raw-textarea mp-manifest-input"
              rows={13}
              spellCheck={false}
              value={manifestJson}
              onChange={(e) => setManifestJson(e.target.value)}
            />
            <div className="ws-create-actions">
              <button
                type="button"
                className="btn line"
                onClick={() => setManifestJson(SAMPLE_CUSTOM_MANIFEST)}
              >
                {t("plugins.loadExample")}
              </button>
              <button
                type="submit"
                className="btn pri"
                disabled={!canEdit || busyId === "__custom__"}
              >
                {t("plugins.installCustom")}
              </button>
            </div>
          </form>
        </Tabs.Content>
      </Tabs.Root>
    </div>
  );
}
