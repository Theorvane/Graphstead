import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Tabs from "@radix-ui/react-tabs";
import * as Switch from "@radix-ui/react-switch";
import type {
  EditorDocument,
  NotePermissions,
  NoteShare,
  ShareLink,
  WikiClient,
  WorkspaceMember,
} from "../contracts/wiki";
import { errorMessage } from "./events";

function Icon({ name }: { name: string }) {
  return <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon(name) }} />;
}

function initialFor(name: string) {
  return (name.trim()[0] || "?").toUpperCase();
}

export function SharePanel({
  api,
  note,
  workspaceId,
  defaultScope,
  workspaceRole,
  onNotify,
  onClose,
}: {
  api: WikiClient;
  note: EditorDocument | null;
  workspaceId: string | null;
  defaultScope?: "note" | "workspace";
  workspaceRole: "owner" | "editor" | "viewer" | null;
  onNotify: (text: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [scope, setScope] = useState<"note" | "workspace">(
    defaultScope ?? (note?.id ? "note" : "workspace"),
  );
  const [tab, setTab] = useState<"share" | "publish">("share");
  const [members, setMembers] = useState<WorkspaceMember[]>([]);
  const [noteShares, setNoteShares] = useState<NoteShare[]>([]);
  const [perms, setPerms] = useState<NotePermissions | null>(null);
  const [restricted, setRestricted] = useState(false);
  const [restrictionOpen, setRestrictionOpen] = useState(false);
  const [grantedUsers, setGrantedUsers] = useState<Set<string>>(new Set());
  const [links, setLinks] = useState<ShareLink[]>([]);

  const [inviteUsername, setInviteUsername] = useState("");
  const [inviteRole, setInviteRole] = useState<"viewer" | "editor" | "owner">("editor");
  const [busy, setBusy] = useState(false);

  const isWsOwner = workspaceRole === "owner";
  const canManage = scope === "workspace" ? isWsOwner : Boolean(note?.id && perms?.admin);
  const formatErr = (e: unknown) => errorMessage(e, (key) => t(key));

  const publicLink = links.find((l) => l.access_mode === "public_read") ?? null;
  const inviteLink = links.find((l) => l.access_mode === "invite") ?? null;

  function linkEndpoint() {
    return scope === "note" && note?.id ? `/notes/${note.id}/share-links` : "/workspace/share-links";
  }

  function browserShareUrl(link: ShareLink) {
    return `${window.location.origin}/s/${link.token}`;
  }

  function internalDeepLink() {
    const params = new URLSearchParams();
    if (workspaceId) params.set("workspace", workspaceId);
    if (scope === "note" && note?.id) params.set("note", note.id);
    const qs = params.toString();
    return `${window.location.origin}/${qs ? `?${qs}` : ""}`;
  }

  async function loadAll() {
    if (isWsOwner) {
      try {
        setMembers(await api<WorkspaceMember[]>("/workspace/members"));
      } catch {
        setMembers([]);
      }
    } else {
      setMembers([]);
    }

    if (note?.id) {
      try {
        const p = await api<NotePermissions>(`/notes/${note.id}/permissions`);
        setPerms(p);
        setRestricted(Boolean(p.restricted));
        setGrantedUsers(
          new Set((p.grants || []).filter((g) => g.subject_kind === "user").map((g) => g.subject_id)),
        );
        if (p.admin) {
          setNoteShares(await api<NoteShare[]>(`/notes/${note.id}/shares`));
        } else {
          setNoteShares([]);
        }
      } catch {
        setPerms(null);
        setNoteShares([]);
      }
    } else {
      setPerms(null);
      setNoteShares([]);
    }

    const canFetchLinks =
      scope === "workspace" ? isWsOwner : Boolean(note?.id && isWsOwner);
    if (canFetchLinks) {
      try {
        setLinks(await api<ShareLink[]>(linkEndpoint()));
      } catch {
        setLinks([]);
      }
    } else {
      setLinks([]);
    }
  }

  useEffect(() => {
    void loadAll();
  }, [note?.id, workspaceRole, scope]);

  useEffect(() => {
    if (scope === "note" && inviteRole === "owner") {
      setInviteRole("editor");
    }
  }, [scope]);

  async function submitInvite(e: React.FormEvent) {
    e.preventDefault();
    if (!inviteUsername.trim() || busy || !canManage) return;
    setBusy(true);
    try {
      if (scope === "workspace") {
        await api("/workspace/members", {
          method: "POST",
          body: { username: inviteUsername.trim(), role: inviteRole },
        });
      } else if (note?.id) {
        await api(`/notes/${note.id}/shares`, {
          method: "POST",
          body: {
            username: inviteUsername.trim(),
            role: inviteRole === "viewer" ? "viewer" : "editor",
          },
        });
      }
      setInviteUsername("");
      await loadAll();
      onNotify(t("share.sharedSuccess"));
    } catch (err) {
      onNotify(formatErr(err));
    } finally {
      setBusy(false);
    }
  }

  async function changeWorkspaceRole(uid: string, role: "owner" | "editor" | "viewer" | null) {
    setBusy(true);
    try {
      await api(`/workspace/members/${uid}`, { method: "PUT", body: { role } });
      await loadAll();
      onNotify(role === null ? t("share.removedSuccess") : t("share.sharedSuccess"));
    } catch (err) {
      onNotify(formatErr(err));
    } finally {
      setBusy(false);
    }
  }

  async function changeNoteShareRole(share: NoteShare, role: "viewer" | "editor" | "remove") {
    if (!note?.id) return;
    setBusy(true);
    try {
      if (role === "remove") {
        await api(`/notes/${note.id}/shares/${share.id}`, { method: "DELETE" });
        onNotify(t("share.removedSuccess"));
      } else {
        await api(`/notes/${note.id}/shares`, {
          method: "POST",
          body: { username: share.username, role },
        });
        onNotify(t("share.sharedSuccess"));
      }
      await loadAll();
    } catch (err) {
      onNotify(formatErr(err));
    } finally {
      setBusy(false);
    }
  }

  async function setGeneralAccess(mode: "restricted" | "invite") {
    if (!canManage || busy) return;
    setBusy(true);
    try {
      if (mode === "restricted") {
        if (inviteLink) {
          await api(`${linkEndpoint()}/${inviteLink.id}`, { method: "DELETE" });
          await loadAll();
          onNotify(t("share.inviteLinkDisabledToast"));
        }
      } else {
        await api<ShareLink>(linkEndpoint(), {
          method: "POST",
          body: { access_mode: "invite", role: inviteLink?.role ?? "viewer" },
        });
        await loadAll();
        onNotify(t("share.inviteLinkEnabledToast"));
      }
    } catch (err) {
      onNotify(formatErr(err));
    } finally {
      setBusy(false);
    }
  }

  async function updateInviteLinkRole(role: "viewer" | "editor") {
    if (!canManage || busy) return;
    setBusy(true);
    try {
      await api<ShareLink>(linkEndpoint(), {
        method: "POST",
        body: { access_mode: "invite", role },
      });
      await loadAll();
      onNotify(t("share.sharedSuccess"));
    } catch (err) {
      onNotify(formatErr(err));
    } finally {
      setBusy(false);
    }
  }

  async function resetShareLink(accessMode: "public_read" | "invite", role: "viewer" | "editor") {
    if (!canManage || busy) return;
    setBusy(true);
    try {
      await api<ShareLink>(linkEndpoint(), {
        method: "POST",
        body: { access_mode: accessMode, role, reset: true },
      });
      await loadAll();
      onNotify(t("share.linkResetToast"));
    } catch (err) {
      onNotify(formatErr(err));
    } finally {
      setBusy(false);
    }
  }

  async function publishToWeb() {
    if (!canManage || busy) return;
    setBusy(true);
    try {
      await api<ShareLink>(linkEndpoint(), {
        method: "POST",
        body: { access_mode: "public_read", role: "viewer" },
      });
      await loadAll();
      onNotify(t("share.linkPublishedToast"));
    } catch (err) {
      onNotify(formatErr(err));
    } finally {
      setBusy(false);
    }
  }

  async function unpublishFromWeb() {
    if (!canManage || !publicLink || busy) return;
    setBusy(true);
    try {
      await api(`${linkEndpoint()}/${publicLink.id}`, { method: "DELETE" });
      await loadAll();
      onNotify(t("share.linkUnpublishedToast"));
    } catch (err) {
      onNotify(formatErr(err));
    } finally {
      setBusy(false);
    }
  }

  async function copyUrl(url: string) {
    await navigator.clipboard.writeText(url);
    onNotify(t("share.linkCopied"));
  }

  async function saveRestriction() {
    if (!note?.id || !perms?.admin) return;
    setBusy(true);
    try {
      const grants = [...grantedUsers].map((subject_id) => ({
        subject_kind: "user" as const,
        subject_id,
      }));
      await api(`/notes/${note.id}/permissions`, {
        method: "PUT",
        body: {
          restricted,
          parent_id: perms.parent_id ?? null,
          grants,
        },
      });
      await loadAll();
      onNotify(t("share.restrictionSaved"));
    } catch (err) {
      onNotify(formatErr(err));
    } finally {
      setBusy(false);
    }
  }

  const primaryCopyUrl = inviteLink ? browserShareUrl(inviteLink) : internalDeepLink();

  return (
    <div className="share-panel notion-share-panel">
      <header className="share-modal-head">
        <h2>{t("share.heading")}</h2>
        {note?.id && (
          <div className="share-scope-pill" role="group" aria-label={t("share.tabsLabel")}>
            <button
              type="button"
              className={scope === "note" ? "active" : ""}
              onClick={() => setScope("note")}
            >
              {t("share.scopeNote")}
            </button>
            <button
              type="button"
              className={scope === "workspace" ? "active" : ""}
              onClick={() => setScope("workspace")}
            >
              {t("share.scopeWorkspace")}
            </button>
          </div>
        )}
        <button
          type="button"
          className="btn icon"
          aria-label={t("common.close")}
          title={t("common.close")}
          onClick={onClose}
        >
          <Icon name="x" />
        </button>
      </header>

      <Tabs.Root value={tab} onValueChange={(v) => setTab(v as "share" | "publish")}>
        <Tabs.List className="tabs" aria-label={t("share.tabsLabel")}>
          <Tabs.Trigger value="share">{t("share.tabShare")}</Tabs.Trigger>
          <Tabs.Trigger value="publish">
            {t("share.tabPublish")}
            {publicLink && <span className="publish-live-dot" aria-hidden="true" />}
          </Tabs.Trigger>
        </Tabs.List>

        <Tabs.Content value="share" className="share-tab-body">
          {scope === "note" && !note?.id ? (
            <p className="none">{t("share.noActiveNote")}</p>
          ) : !canManage ? (
            <p className="share-desc">{t("share.memberAccessNotice")}</p>
          ) : (
            <>
              <form className="share-invite-bar" onSubmit={submitInvite}>
                <input
                  className="field"
                  placeholder={t("share.usernamePlaceholder")}
                  value={inviteUsername}
                  onChange={(e) => setInviteUsername(e.target.value)}
                  required
                />
                <select
                  className="field role-select"
                  value={inviteRole}
                  onChange={(e) =>
                    setInviteRole(e.target.value as "viewer" | "editor" | "owner")
                  }
                >
                  <option value="editor">{t("roles.editor")}</option>
                  <option value="viewer">{t("roles.viewer")}</option>
                  {scope === "workspace" && <option value="owner">{t("roles.owner")}</option>}
                </select>
                <button className="btn pri" type="submit" disabled={busy}>
                  {t("share.addMember")}
                </button>
              </form>

              <ul className="share-list">
                {scope === "workspace"
                  ? members.map((m) => (
                      <li key={m.id} className="share-row">
                        <div className="share-person">
                          <span className="share-avatar" aria-hidden="true">
                            {initialFor(m.display_name || m.username)}
                          </span>
                          <div className="share-person-meta">
                            <b>{m.display_name}</b>
                            <span className="share-sub">@{m.username}</span>
                          </div>
                        </div>
                        <div className="share-row-actions">
                          <select
                            className="field compact"
                            value={m.role}
                            disabled={busy}
                            onChange={(e) => {
                              const next = e.target.value;
                              void changeWorkspaceRole(
                                m.id,
                                next === "remove"
                                  ? null
                                  : (next as "owner" | "editor" | "viewer"),
                              );
                            }}
                          >
                            <option value="owner">{t("roles.owner")}</option>
                            <option value="editor">{t("roles.editor")}</option>
                            <option value="viewer">{t("roles.viewer")}</option>
                            <option value="remove">{t("share.remove")}</option>
                          </select>
                        </div>
                      </li>
                    ))
                  : noteShares.map((s) => (
                      <li key={s.id} className="share-row">
                        <div className="share-person">
                          <span className="share-avatar" aria-hidden="true">
                            {initialFor(s.display_name || s.username)}
                          </span>
                          <div className="share-person-meta">
                            <b>{s.display_name}</b>
                            <span className="share-sub">@{s.username}</span>
                          </div>
                        </div>
                        <div className="share-row-actions">
                          <select
                            className="field compact"
                            value={s.role}
                            disabled={busy}
                            onChange={(e) =>
                              void changeNoteShareRole(
                                s,
                                e.target.value as "viewer" | "editor" | "remove",
                              )
                            }
                          >
                            <option value="editor">{t("roles.editor")}</option>
                            <option value="viewer">{t("roles.viewer")}</option>
                            <option value="remove">{t("share.remove")}</option>
                          </select>
                        </div>
                      </li>
                    ))}
                {scope === "note" && !noteShares.length && (
                  <li className="share-empty-line">{t("share.noDirectShares")}</li>
                )}
              </ul>

              <div className="share-general-box">
                <div className="share-general-label">{t("share.generalAccessHeading")}</div>
                <div className="share-general-row">
                  <span className={"share-general-icon" + (inviteLink ? " active" : "")}>
                    <Icon name={inviteLink ? "link" : "lock"} />
                  </span>
                  <div className="share-general-body">
                    <select
                      className="share-general-select"
                      value={inviteLink ? "invite" : "restricted"}
                      disabled={busy}
                      aria-label={t("share.generalAccessHeading")}
                      onChange={(e) =>
                        void setGeneralAccess(e.target.value as "restricted" | "invite")
                      }
                    >
                      <option value="restricted">{t("share.generalAccessRestricted")}</option>
                      <option value="invite">{t("share.generalAccessInviteLink")}</option>
                    </select>
                    <span className="share-sub">
                      {inviteLink
                        ? t("share.generalAccessInviteLinkDesc")
                        : t("share.generalAccessRestrictedDesc")}
                    </span>
                  </div>
                  {inviteLink && (
                    <div className="share-row-actions">
                      <select
                        className="field compact"
                        value={inviteLink.role}
                        disabled={busy}
                        onChange={(e) =>
                          void updateInviteLinkRole(e.target.value as "viewer" | "editor")
                        }
                      >
                        <option value="viewer">{t("roles.viewer")}</option>
                        <option value="editor">{t("roles.editor")}</option>
                      </select>
                      <button
                        type="button"
                        className="btn icon"
                        title={t("share.resetLink")}
                        aria-label={t("share.resetLink")}
                        disabled={busy}
                        onClick={() => void resetShareLink("invite", inviteLink.role)}
                      >
                        <Icon name="redo" />
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {scope === "note" && note?.id && perms?.admin && (
                <div className="share-advanced">
                  <button
                    type="button"
                    className="share-advanced-toggle"
                    aria-expanded={restrictionOpen}
                    onClick={() => setRestrictionOpen((prev) => !prev)}
                  >
                    <Icon name="chev" />
                    <span>{t("share.advancedRestrictionToggle")}</span>
                    {restricted && <span className="shared-badge">ON</span>}
                  </button>
                  {restrictionOpen && (
                    <div className="share-advanced-body">
                      <div className="set">
                        <div>
                          <b>{t("share.noteRestrictionToggle")}</b>
                          <p>{t("share.noteRestrictionDescription")}</p>
                        </div>
                        <Switch.Root
                          className="switch"
                          checked={restricted}
                          aria-label={t("share.noteRestrictionToggle")}
                          onCheckedChange={setRestricted}
                        />
                      </div>
                      {restricted && (
                        <ul className="share-checklist">
                          {members
                            .filter((m) => m.role !== "owner")
                            .map((m) => (
                              <li key={m.id}>
                                <label className="share-check">
                                  <input
                                    type="checkbox"
                                    checked={grantedUsers.has(m.id)}
                                    onChange={(e) => {
                                      const next = new Set(grantedUsers);
                                      if (e.target.checked) next.add(m.id);
                                      else next.delete(m.id);
                                      setGrantedUsers(next);
                                    }}
                                  />
                                  <span>
                                    {m.display_name} (@{m.username}) · {t(`roles.${m.role}`)}
                                  </span>
                                </label>
                              </li>
                            ))}
                        </ul>
                      )}
                      <button
                        type="button"
                        className="btn line"
                        disabled={busy}
                        onClick={() => void saveRestriction()}
                      >
                        {t("share.saveRestriction")}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </>
          )}

          <footer className="share-footer">
            <span className="share-sub">
              {inviteLink
                ? t("share.generalAccessInviteLink")
                : scope === "note"
                  ? t("share.scopeNote")
                  : t("share.scopeWorkspace")}
            </span>
            <button
              type="button"
              className="btn line share-copy-btn"
              onClick={() => void copyUrl(primaryCopyUrl)}
            >
              <Icon name="link" /> {t("share.copyLink")}
            </button>
          </footer>
        </Tabs.Content>

        <Tabs.Content value="publish" className="share-tab-body">
          {scope === "note" && !note?.id ? (
            <p className="none">{t("share.noActiveNote")}</p>
          ) : !canManage ? (
            <p className="none">{t("share.noManagePermission")}</p>
          ) : !publicLink ? (
            <div className="publish-hero">
              <div className="publish-hero-icon">
                <Icon name="remote" />
              </div>
              <h3>{t("share.publishHeading")}</h3>
              <p className="share-desc">
                {scope === "note"
                  ? t("share.publishDescriptionNote")
                  : t("share.publishDescriptionWorkspace")}
              </p>
              <button
                type="button"
                className="btn pri publish-cta"
                disabled={busy}
                onClick={() => void publishToWeb()}
              >
                {t("share.publishButton")}
              </button>
            </div>
          ) : (
            <div className="publish-live-card">
              <div className="publish-live-status">
                <span className="rag-dot ok" />
                <b>{t("share.publishedBadge")}</b>
              </div>
              <p className="share-desc">{t("share.publishedDesc")}</p>
              <div className="publish-url-row">
                <input
                  className="field publish-url-input"
                  readOnly
                  value={browserShareUrl(publicLink)}
                  onFocus={(e) => e.currentTarget.select()}
                />
                <button
                  type="button"
                  className="btn pri"
                  onClick={() => void copyUrl(browserShareUrl(publicLink))}
                >
                  <Icon name="copy" /> {t("share.copyLink")}
                </button>
              </div>
              <div className="publish-actions-row">
                <a
                  className="btn line ws-link-btn"
                  href={browserShareUrl(publicLink)}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <Icon name="open" /> {t("share.viewSite")}
                </a>
                <button
                  type="button"
                  className="btn line"
                  disabled={busy}
                  onClick={() => void resetShareLink("public_read", "viewer")}
                >
                  <Icon name="redo" /> {t("share.resetLink")}
                </button>
                <button
                  type="button"
                  className="btn line publish-unpublish-btn"
                  disabled={busy}
                  onClick={() => void unpublishFromWeb()}
                >
                  {t("share.unpublishButton")}
                </button>
              </div>
            </div>
          )}
        </Tabs.Content>
      </Tabs.Root>
    </div>
  );
}
