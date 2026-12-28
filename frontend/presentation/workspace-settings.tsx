import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Tabs from "@radix-ui/react-tabs";
import type {
  CreatedWorkspaceUser,
  WikiClient,
  WorkspaceGroup,
  WorkspaceMember,
  WorkspaceRole,
  WorkspaceSummary,
} from "../contracts/wiki";
import { errorMessage } from "./events";

function Icon({ name }: { name: string }) {
  return <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon(name) }} />;
}

const ROLES: WorkspaceRole[] = ["owner", "editor", "viewer"];

/** Makes it explicit that a settings tab only affects the active workspace. */
export function WorkspaceScopeBadge({ name }: { name: string }) {
  const { t } = useTranslation();
  return (
    <p className="settings-scope-badge" role="note">
      <Icon name="folder" />
      <span>{t("settings.scopeBadge", { name })}</span>
    </p>
  );
}

export function WorkspaceGeneralSection({
  api,
  workspace,
  workspaces,
  isOwner,
  navigationSlot,
  onRenamed,
  onSwitch,
  onCreate,
  onImport,
  onNotify,
}: {
  api: WikiClient;
  workspace: WorkspaceSummary | null;
  workspaces: WorkspaceSummary[];
  isOwner: boolean;
  navigationSlot?: React.ReactNode;
  onRenamed: (next: { id: string; name: string }) => void;
  onSwitch: (id: string) => void;
  onCreate: (name: string) => Promise<void>;
  onImport: () => void;
  onNotify: (text: string) => void;
}) {
  const { t } = useTranslation();
  const [label, setLabel] = useState(workspace?.name ?? "");
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => setLabel(workspace?.name ?? ""), [workspace?.id, workspace?.name]);
  const trimmed = label.trim();
  const formatErr = (e: unknown) => errorMessage(e, (key) => t(key));

  async function rename(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!workspace || !isOwner || !trimmed || trimmed === workspace.name || busy) return;
    setBusy(true);
    try {
      const next = await api<{ id: string; name: string }>(
        `/workspaces/${encodeURIComponent(workspace.id)}`,
        { method: "PUT", body: { name: trimmed } },
      );
      onRenamed(next);
      onNotify(t("settings.renamedToast"));
    } catch (err) {
      onNotify(formatErr(err));
    } finally {
      setBusy(false);
    }
  }

  async function create(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!newName.trim() || busy) return;
    setBusy(true);
    try {
      await onCreate(newName);
      setNewName("");
    } catch (err) {
      onNotify(formatErr(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <form className="set settings-field-row" onSubmit={(e) => void rename(e)}>
        <Icon name="folder" />
        <div>
          <b>{t("settings.workspaceNameTitle")}</b>
          <p>{isOwner ? t("settings.workspaceNameDescription") : t("settings.ownerOnlyHint")}</p>
        </div>
        <div className="settings-inline-actions">
          <input
            className="field"
            data-setting-id="workspace.name"
            aria-label={t("settings.workspaceNameTitle")}
            value={label}
            maxLength={100}
            readOnly={!isOwner}
            disabled={!workspace}
            onChange={(e) => setLabel(e.target.value)}
          />
          {isOwner && (
            <button
              type="submit"
              className="btn pri"
              disabled={busy || !trimmed || trimmed === workspace?.name}
            >
              {t("common.save")}
            </button>
          )}
        </div>
      </form>
      <div className="set">
        <Icon name="lock" />
        <div>
          <b>{t("settings.workspaceIdTitle")}</b>
          <p>{t("settings.workspaceIdDescription")}</p>
          <code className="settings-id">{workspace?.id ?? "—"}</code>
        </div>
        <button
          type="button"
          className="btn line"
          data-setting-id="workspace.id"
          disabled={!workspace}
          onClick={() =>
            workspace &&
            void navigator.clipboard
              .writeText(workspace.id)
              .then(() => onNotify(t("settings.idCopied")))
              .catch(() => onNotify(t("shareClarity.copyFailed")))
          }
        >
          <Icon name="copy" /> {t("settings.copyId")}
        </button>
      </div>
      <div className="set">
        <Icon name="import" />
        <div>
          <b>{t("settings.dataHeading")}</b>
          <p>{t("settings.dataDescription")}</p>
        </div>
        <div className="settings-inline-actions">
          <button
            type="button"
            className="btn line"
            data-setting-id="workspace.import"
            onClick={onImport}
          >
            <Icon name="import" /> {t("common.import")}
          </button>
          <a
            className="btn line ws-link-btn"
            data-setting-id="workspace.export"
            href={
              workspace ? `/api/export?workspace=${encodeURIComponent(workspace.id)}` : undefined
            }
          >
            <Icon name="export" />
            {t("common.export")}
          </a>
        </div>
      </div>
      <div className="set settings-field-row">
        <Icon name="remote" />
        <div>
          <b>{t("settings.switchTitle")}</b>
          <p>{t("settings.switchDescription")}</p>
        </div>
        <div className="settings-stack">
          <select
            className="field"
            data-setting-id="workspace.switch"
            aria-label={t("settings.switchTitle")}
            value={workspace?.id ?? ""}
            onChange={(e) => onSwitch(e.target.value)}
          >
            {workspaces.map((ws) => (
              <option key={ws.id} value={ws.id}>
                {ws.name} · {t(`roles.${ws.role}`)}
              </option>
            ))}
          </select>
          <form className="settings-inline-actions" onSubmit={(e) => void create(e)}>
            <input
              className="field"
              aria-label={t("settings.newWorkspacePlaceholder")}
              placeholder={t("settings.newWorkspacePlaceholder")}
              value={newName}
              maxLength={100}
              onChange={(e) => setNewName(e.target.value)}
            />
            <button
              type="submit"
              className="btn line"
              data-setting-id="workspace.create"
              disabled={busy || !newName.trim()}
            >
              <Icon name="plus" /> {t("common.create")}
            </button>
          </form>
        </div>
      </div>
      {navigationSlot}
    </>
  );
}

export function WorkspacePeopleSection({
  api,
  isOwner,
  currentUserId,
  requestedSubTab,
  onInvite,
  onNotify,
}: {
  api: WikiClient;
  isOwner: boolean;
  currentUserId: string | null;
  requestedSubTab?: { tab: "members" | "groups"; serial: number } | null;
  onInvite: () => void;
  onNotify: (text: string) => void;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<"members" | "groups">("members");
  useEffect(() => {
    if (requestedSubTab?.tab) setTab(requestedSubTab.tab);
  }, [requestedSubTab?.serial, requestedSubTab?.tab]);
  const [members, setMembers] = useState<WorkspaceMember[]>([]);
  const [groups, setGroups] = useState<WorkspaceGroup[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string[]>>({});
  const [busy, setBusy] = useState(false);
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<WorkspaceRole>("viewer");
  const [created, setCreated] = useState<CreatedWorkspaceUser | null>(null);
  const [groupName, setGroupName] = useState("");
  const formatErr = (e: unknown) => errorMessage(e, (key) => t(key));
  const owners = members.filter((m) => m.role === "owner").length;

  async function load() {
    if (!isOwner) return;
    try {
      const [nextMembers, nextGroups] = await Promise.all([
        api<WorkspaceMember[]>("/workspace/members"),
        api<WorkspaceGroup[]>("/workspace/groups"),
      ]);
      setMembers(nextMembers);
      setGroups(nextGroups);
      setDrafts({});
    } catch (err) {
      onNotify(formatErr(err));
    }
  }

  useEffect(() => {
    void load();
  }, [isOwner]);

  async function run(task: () => Promise<unknown>, done: string) {
    if (busy) return;
    setBusy(true);
    try {
      await task();
      await load();
      onNotify(done);
    } catch (err) {
      onNotify(formatErr(err));
    } finally {
      setBusy(false);
    }
  }

  function setMemberRole(member: WorkspaceMember, next: WorkspaceRole | null) {
    const self = member.id === currentUserId;
    if (next === null && !confirm(t("settings.confirmRemoveMember", { name: member.display_name })))
      return;
    if (
      self &&
      member.role === "owner" &&
      next !== "owner" &&
      !confirm(t("settings.confirmSelfDemote"))
    )
      return;
    void run(
      () => api(`/workspace/members/${member.id}`, { method: "PUT", body: { role: next } }),
      next === null ? t("settings.memberRemoved") : t("settings.roleChanged"),
    );
  }

  function addMember(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!displayName.trim() || password.length < 12) return;
    void run(async () => {
      const user = await api<CreatedWorkspaceUser>("/workspace/users", {
        method: "POST",
        body: { username: displayName.trim(), password, role },
      });
      setCreated(user);
      setDisplayName("");
      setPassword("");
    }, t("settings.memberAdded"));
  }

  function createGroup(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!groupName.trim()) return;
    void run(async () => {
      await api("/workspace/groups", { method: "POST", body: { name: groupName.trim() } });
      setGroupName("");
    }, t("settings.groupCreated"));
  }

  function toggleGroupMember(group: WorkspaceGroup, uid: string, checked: boolean) {
    setDrafts((prev) => {
      const current = new Set(prev[group.id] ?? group.user_ids);
      if (checked) current.add(uid);
      else current.delete(uid);
      return { ...prev, [group.id]: [...current] };
    });
  }

  const invite = (
    <div className="set">
      <Icon name="link" />
      <div>
        <b>{t("settings.inviteTitle")}</b>
        <p>{t("settings.inviteDescription")}</p>
      </div>
      <button
        type="button"
        className="btn line"
        data-setting-id="members.invite"
        onClick={onInvite}
      >
        <Icon name="link" /> {t("settings.openInvite")}
      </button>
    </div>
  );

  if (!isOwner)
    return (
      <>
        {invite}
        <p className="share-desc">{t("settings.peopleOwnerOnly")}</p>
      </>
    );

  return (
    <>
      {invite}
      <Tabs.Root value={tab} onValueChange={(v) => setTab(v as "members" | "groups")}>
        <Tabs.List className="tabs" aria-label={t("settings.peopleTabsLabel")}>
          <Tabs.Trigger value="members">
            {t("settings.membersTab")} <span className="share-sub">{members.length}</span>
          </Tabs.Trigger>
          <Tabs.Trigger value="groups">
            {t("settings.groupsTab")} <span className="share-sub">{groups.length}</span>
          </Tabs.Trigger>
        </Tabs.List>
        <Tabs.Content value="members" className="share-tab-body">
          <p className="share-desc" tabIndex={-1} data-setting-id="members.roles">
            {t("settings.membersCount", { count: members.length })}
          </p>
          <ul className="share-list settings-people-list">
            {members.map((member) => {
              const lastOwner = member.role === "owner" && owners <= 1;
              return (
                <li key={member.id} className="share-row">
                  <div className="share-person">
                    <span className="share-avatar" aria-hidden="true">
                      {(member.display_name || member.username).slice(0, 1).toUpperCase()}
                    </span>
                    <div className="share-person-meta">
                      <b>
                        {member.display_name || member.username}
                        {member.id === currentUserId && ` (${t("settings.you")})`}
                      </b>
                      <span className="share-sub">
                        {member.username}
                        {member.disabled && ` · ${t("admin.disabled")}`}
                        {lastOwner && ` · ${t("settings.lastOwnerHint")}`}
                      </span>
                    </div>
                  </div>
                  <div className="share-row-actions">
                    <select
                      className="field compact"
                      aria-label={t("settings.roleLabel")}
                      value={member.role}
                      disabled={busy || lastOwner}
                      onChange={(e) => setMemberRole(member, e.target.value as WorkspaceRole)}
                    >
                      {ROLES.map((value) => (
                        <option key={value} value={value}>
                          {t(`roles.${value}`)}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="btn line"
                      disabled={busy || lastOwner}
                      onClick={() => setMemberRole(member, null)}
                    >
                      {t("share.remove")}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
          <form className="settings-section" onSubmit={addMember}>
            <h4>{t("settings.addMemberHeading")}</h4>
            <p className="share-desc">{t("settings.addMemberDescription")}</p>
            <div className="share-form">
              <input
                className="field"
                aria-label={t("settings.displayNameLabel")}
                placeholder={t("settings.displayNameLabel")}
                value={displayName}
                maxLength={100}
                onChange={(e) => setDisplayName(e.target.value)}
              />
              <input
                className="field"
                type="password"
                autoComplete="new-password"
                aria-label={t("settings.passwordLabel")}
                placeholder={t("settings.passwordLabel")}
                value={password}
                minLength={12}
                maxLength={1024}
                onChange={(e) => setPassword(e.target.value)}
              />
              <select
                className="field compact"
                aria-label={t("settings.roleLabel")}
                value={role}
                onChange={(e) => setRole(e.target.value as WorkspaceRole)}
              >
                {ROLES.map((value) => (
                  <option key={value} value={value}>
                    {t(`roles.${value}`)}
                  </option>
                ))}
              </select>
              <button
                type="submit"
                className="btn pri"
                disabled={busy || !displayName.trim() || password.length < 12}
              >
                {t("settings.addMemberButton")}
              </button>
            </div>
            {created && (
              <div className="share-general-row" role="status">
                <div className="share-general-body">
                  <b>{t("settings.createdLoginId")}</b>
                  <code className="settings-id">{created.username}</code>
                </div>
                <button
                  type="button"
                  className="btn line"
                  onClick={() =>
                    void navigator.clipboard
                      .writeText(created.username)
                      .then(() => onNotify(t("settings.idCopied")))
                  }
                >
                  <Icon name="copy" /> {t("settings.copyLoginId")}
                </button>
              </div>
            )}
          </form>
        </Tabs.Content>
        <Tabs.Content value="groups" className="share-tab-body">
          <form className="share-form" onSubmit={createGroup}>
            <input
              className="field"
              data-setting-id="members.groups"
              aria-label={t("settings.groupNamePlaceholder")}
              placeholder={t("settings.groupNamePlaceholder")}
              value={groupName}
              maxLength={100}
              onChange={(e) => setGroupName(e.target.value)}
            />
            <button type="submit" className="btn pri" disabled={busy || !groupName.trim()}>
              {t("settings.createGroup")}
            </button>
          </form>
          {groups.length === 0 && <p className="share-empty-line">{t("settings.groupsEmpty")}</p>}
          {groups.map((group) => {
            const selected = new Set(drafts[group.id] ?? group.user_ids);
            return (
              <fieldset key={group.id} className="settings-group-card">
                <legend>
                  <b>{group.name}</b>{" "}
                  <span className="share-sub">
                    {t("settings.groupMembersCount", { count: selected.size })}
                  </span>
                </legend>
                {members.map((member) => (
                  <label key={member.id} className="settings-check">
                    <input
                      type="checkbox"
                      checked={selected.has(member.id)}
                      disabled={busy}
                      onChange={(e) => toggleGroupMember(group, member.id, e.target.checked)}
                    />
                    <span>{member.display_name || member.username}</span>
                  </label>
                ))}
                <button
                  type="button"
                  className="btn line"
                  disabled={busy || !drafts[group.id]}
                  onClick={() =>
                    void run(
                      () =>
                        api(`/workspace/groups/${group.id}`, {
                          method: "PUT",
                          body: { user_ids: [...selected] },
                        }),
                      t("settings.groupSaved"),
                    )
                  }
                >
                  {t("common.save")}
                </button>
              </fieldset>
            );
          })}
        </Tabs.Content>
      </Tabs.Root>
    </>
  );
}
