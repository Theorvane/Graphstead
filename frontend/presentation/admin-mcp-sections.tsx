import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Switch from "@radix-ui/react-switch";
import type {
  AdminUser,
  AuthSettings,
  IssuedMcpToken,
  McpToken,
  NoteSummary,
  SharedNoteSummary,
  WikiClient,
} from "../contracts/wiki";
import { errorMessage } from "./events";

export function AdminAuthSection({
  api,
  onNotify,
  onSignupChanged,
}: {
  api: WikiClient;
  onNotify: (text: string) => void;
  onSignupChanged?: (enabled: boolean) => void;
}) {
  const { t } = useTranslation();
  const [settings, setSettings] = useState<AuthSettings | null>(null);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [busy, setBusy] = useState(false);
  const formatErr = (e: unknown) => errorMessage(e, (key) => t(key));

  async function load() {
    try {
      const [s, u] = await Promise.all([
        api<AuthSettings>("/admin/auth-settings"),
        api<AdminUser[]>("/admin/users"),
      ]);
      setSettings(s);
      setUsers(u);
    } catch {
      setSettings(null);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  if (!settings) return null;

  async function toggleSignup(enabled: boolean) {
    if (!settings || busy) return;
    setBusy(true);
    try {
      const next = await api<AuthSettings>("/admin/auth-settings", {
        method: "POST",
        body: { signup_enabled: enabled, rev: settings.rev },
      });
      setSettings(next);
      onSignupChanged?.(next.signup_enabled);
      onNotify(
        next.signup_enabled ? t("admin.signupEnabledToast") : t("admin.signupDisabledToast"),
      );
    } catch (err) {
      onNotify(formatErr(err));
    } finally {
      setBusy(false);
    }
  }

  async function toggleUser(user: AdminUser) {
    setBusy(true);
    try {
      await api(`/admin/users/${user.id}/disabled`, {
        method: "POST",
        body: { disabled: !user.disabled },
      });
      await load();
      onNotify(t("admin.userUpdatedToast"));
    } catch (err) {
      onNotify(formatErr(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="settings-section">
      <h3>{t("admin.sectionHeading")}</h3>
      <div className="set">
        <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon("lock") }} />
        <div>
          <b>{t("admin.allowSignupTitle")}</b>
          <p>{t("admin.allowSignupDescription")}</p>
        </div>
        <Switch.Root
          className="switch"
          data-setting-id="admin.signup"
          checked={settings.signup_enabled}
          disabled={busy}
          aria-label={t("admin.allowSignupTitle")}
          onCheckedChange={(v) => void toggleSignup(v)}
        />
      </div>
      <h4 tabIndex={-1} data-setting-id="admin.users">
        {t("admin.usersHeading")}
      </h4>
      <ul className="share-list">
        {users.map((u) => (
          <li key={u.id} className="share-row">
            <div>
              <b>{u.display_name}</b>
              <span className="share-sub">
                @{u.username} · {u.disabled ? t("admin.disabled") : t("admin.active")}
              </span>
            </div>
            <button
              type="button"
              className="btn line"
              disabled={busy}
              onClick={() => void toggleUser(u)}
            >
              {u.disabled ? t("admin.enableUser") : t("admin.disableUser")}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function McpTokensSection({
  api,
  notes,
  sharedNotes,
  onNotify,
}: {
  api: WikiClient;
  notes: NoteSummary[];
  sharedNotes: SharedNoteSummary[];
  onNotify: (text: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const [tokens, setTokens] = useState<McpToken[]>([]);
  const [label, setLabel] = useState("");
  const [scopeType, setScopeType] = useState<"workspace" | "notes">("workspace");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [scopes, setScopes] = useState<Set<string>>(new Set(["read", "search", "links"]));
  const [days, setDays] = useState(30);
  const [issued, setIssued] = useState<IssuedMcpToken | null>(null);
  const [busy, setBusy] = useState(false);

  const formatErr = (e: unknown) => errorMessage(e, (key) => t(key));
  const selectableNotes = [
    ...notes.map((n) => ({ id: n.id, title: n.title, extra: "" })),
    ...sharedNotes
      .filter((sn) => !notes.some((n) => n.id === sn.id))
      .map((sn) => ({ id: sn.id, title: sn.title, extra: sn.workspace_name })),
  ];

  async function loadTokens() {
    try {
      setTokens(await api<McpToken[]>("/mcp-tokens"));
    } catch {
      setTokens([]);
    }
  }

  useEffect(() => {
    void loadTokens();
  }, []);

  async function issue(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (scopeType === "notes" && selectedIds.size === 0) {
      onNotify(t("mcp.selectNotesHint"));
      return;
    }
    setBusy(true);
    try {
      const res = await api<IssuedMcpToken>("/mcp-tokens", {
        method: "POST",
        body: {
          label: label.trim() || "MCP client",
          scope_type: scopeType,
          note_ids: scopeType === "notes" ? [...selectedIds] : [],
          scopes: [...scopes],
          days,
        },
      });
      setIssued(res);
      setLabel("");
      await loadTokens();
    } catch (err) {
      onNotify(formatErr(err));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(tid: string) {
    setBusy(true);
    try {
      await api(`/mcp-tokens/${tid}`, { method: "DELETE" });
      await loadTokens();
      onNotify(t("mcp.revokedToast"));
    } catch (err) {
      onNotify(formatErr(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="settings-section">
      <h3>{t("mcp.sectionHeading")}</h3>
      <p className="share-desc">{t("mcp.sectionDescription")}</p>
      <p className="share-sub">
        {t("mcp.endpointHint", {
          origin: typeof window !== "undefined" ? window.location.origin : "",
        })}
      </p>
      <form className="mcp-form" onSubmit={issue}>
        <div className="share-form">
          <input
            className="field"
            data-setting-id="mcp.issue"
            placeholder={t("mcp.labelPlaceholder")}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
          <select
            className="field"
            data-setting-id="mcp.scope"
            aria-label={t("mcp.scopeTypeLabel")}
            value={scopeType}
            onChange={(e) => setScopeType(e.target.value as "workspace" | "notes")}
          >
            <option value="workspace">{t("mcp.scopeWorkspace")}</option>
            <option value="notes">{t("mcp.scopeNotes")}</option>
          </select>
          <input
            className="field compact"
            type="number"
            min={1}
            max={90}
            aria-label={t("mcp.expiryDays")}
            value={days}
            onChange={(e) => setDays(Math.max(1, Math.min(90, Number(e.target.value) || 30)))}
          />
        </div>
        <div className="mcp-scopes" role="group" aria-label={t("mcp.permissionsLabel")}>
          {(
            [
              ["read", t("mcp.permRead")],
              ["search", t("mcp.permSearch")],
              ["links", t("mcp.permLinks")],
            ] as const
          ).map(([s, text]) => (
            <label key={s} className="share-check">
              <input
                type="checkbox"
                checked={scopes.has(s)}
                onChange={(e) => {
                  const next = new Set(scopes);
                  if (e.target.checked) next.add(s);
                  else if (next.size > 1) next.delete(s);
                  setScopes(next);
                }}
              />
              <span>{text}</span>
            </label>
          ))}
        </div>
        {scopeType === "notes" && (
          <ul className="share-checklist">
            {selectableNotes.map((n) => (
              <li key={n.id}>
                <label className="share-check">
                  <input
                    type="checkbox"
                    checked={selectedIds.has(n.id)}
                    onChange={(e) => {
                      const next = new Set(selectedIds);
                      if (e.target.checked) next.add(n.id);
                      else next.delete(n.id);
                      setSelectedIds(next);
                    }}
                  />
                  <span>
                    {n.title}
                    {n.extra ? ` (${n.extra})` : ""}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        )}
        <button type="submit" className="btn pri" disabled={busy}>
          {t("mcp.issueButton")}
        </button>
      </form>

      {issued && (
        <div className="mcp-issued" role="status">
          <b>{t("mcp.issuedBannerTitle")}</b>
          <code>{issued.token}</code>
          <button
            type="button"
            className="btn line"
            onClick={() => {
              void navigator.clipboard.writeText(issued.token);
              onNotify(t("mcp.tokenCopied"));
            }}
          >
            {t("mcp.copyToken")}
          </button>
        </div>
      )}

      <ul className="share-list">
        {tokens.map((tok) => (
          <li key={tok.id} className="share-row">
            <div>
              <b>{tok.label}</b>
              <span className="share-sub">
                {tok.scope_type === "workspace"
                  ? t("mcp.scopeWorkspace")
                  : `${t("mcp.scopeNotes")} (${t("mcp.noteCount", { count: tok.note_ids.length })})`}{" "}
                · {tok.scopes.join(", ")} ·{" "}
                {new Date(tok.expires).toLocaleDateString(i18n.language)} ·{" "}
                {tok.revoked ? t("mcp.revoked") : t("mcp.active")}
              </span>
            </div>
            {!tok.revoked && (
              <button
                type="button"
                className="btn line"
                disabled={busy}
                onClick={() => void revoke(tok.id)}
              >
                {t("mcp.revoke")}
              </button>
            )}
          </li>
        ))}
        {!tokens.length && <li className="none">{t("mcp.noTokens")}</li>}
      </ul>
    </section>
  );
}
