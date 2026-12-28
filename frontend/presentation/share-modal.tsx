import React, { useCallback, useEffect, useRef, useState } from "react";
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
import { validateNoteShares, validatePermissions, validateShareLinks } from "../domain/share-scope";
import { errorMessage } from "./events";

function Icon({ name }: { name: string }) {
  return <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon(name) }} />;
}

function initialFor(name: string) {
  return (name.trim()[0] || "?").toUpperCase();
}

type PendingAction =
  | {
      kind: "publish";
      targetKey: string;
      scope: "note" | "workspace";
      tab: "publish";
    }
  | {
      kind: "reset";
      targetKey: string;
      scope: "note" | "workspace";
      tab: "share" | "publish";
      mode: "invite" | "public_read";
      role: "viewer" | "editor";
    }
  | {
      kind: "revoke";
      targetKey: string;
      scope: "note" | "workspace";
      tab: "share" | "publish";
      linkId: string;
      mode: "invite" | "public_read";
    };

type LoadState = "idle" | "loading" | "ready" | "error";

export function SharePanel({
  api,
  note,
  workspaceId,
  defaultScope,
  initialTab = "share",
  workspaceRole,
  onChanged,
  onNotify,
  onClose,
}: {
  api: WikiClient;
  note: EditorDocument | null;
  workspaceId: string | null;
  defaultScope?: "note" | "workspace";
  initialTab?: "share" | "publish";
  workspaceRole: "owner" | "editor" | "viewer" | null;
  onChanged?: () => void;
  onNotify: (text: string) => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [scope, setScope] = useState<"note" | "workspace">(
    defaultScope ?? (note?.id ? "note" : "workspace"),
  );
  const [tab, setTab] = useState<"share" | "publish">(initialTab);
  const activeNoteId = scope === "note" ? (note?.id ?? null) : null;
  const activeTargetKey = `${workspaceId ?? ""}:${workspaceRole ?? "none"}:${scope}:${activeNoteId ?? "ws"}:${note?.workspace_id ?? ""}`;

  const [loadedKey, setLoadedKey] = useState("");
  const [members, setMembers] = useState<WorkspaceMember[]>([]);
  const [membersState, setMembersState] = useState<LoadState>("idle");
  const [noteShares, setNoteShares] = useState<NoteShare[]>([]);
  const [noteSharesState, setNoteSharesState] = useState<LoadState>("idle");
  const [perms, setPerms] = useState<NotePermissions | null>(null);
  const [permsState, setPermsState] = useState<LoadState>("idle");
  const [restricted, setRestricted] = useState(false);
  const [restrictionOpen, setRestrictionOpen] = useState(false);
  const [grantedUsers, setGrantedUsers] = useState<Set<string>>(new Set());
  const [links, setLinks] = useState<ShareLink[]>([]);
  const [linksState, setLinksState] = useState<LoadState>("idle");
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [busy, setBusy] = useState(false);

  const loadSeq = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const submittingRef = useRef(false);
  const expiryTimerRef = useRef<number | null>(null);

  const keyMatches = loadedKey === activeTargetKey;
  const isWsOwner = workspaceRole === "owner";
  const foreignNote = Boolean(
    note?.workspace_id && workspaceId && note.workspace_id !== workspaceId,
  );
  const effectivePermsState: LoadState =
    scope === "note" && activeNoteId ? (keyMatches ? permsState : "loading") : "idle";
  const effectiveLinksState: LoadState = keyMatches ? linksState : "loading";
  const effectiveMembersState: LoadState = keyMatches ? membersState : "loading";
  const effectiveSharesState: LoadState = keyMatches ? noteSharesState : "loading";
  const canManage =
    scope === "workspace"
      ? Boolean(isWsOwner && workspaceId)
      : Boolean(
          activeNoteId &&
            workspaceId &&
            isWsOwner &&
            !foreignNote &&
            keyMatches &&
            perms?.admin === true,
        );

  const formatErr = (e: unknown) => errorMessage(e, (key) => t(key));

  const visibleLinks = effectiveLinksState === "ready" ? links : [];
  const publicLinks = visibleLinks.filter((l) => l.access_mode === "public_read");
  const inviteLinks = visibleLinks.filter((l) => l.access_mode === "invite");
  const publicLink = publicLinks[0] ?? null;
  const inviteLink = inviteLinks[0] ?? null;

  const activePending =
    pendingAction &&
    pendingAction.targetKey === activeTargetKey &&
    pendingAction.scope === scope &&
    pendingAction.tab === tab &&
    effectiveLinksState === "ready"
      ? pendingAction
      : null;

  const linkEndpoint = useCallback((): string | null => {
    if (scope === "note") {
      return activeNoteId ? `/notes/${encodeURIComponent(activeNoteId)}/share-links` : null;
    }
    return "/workspace/share-links";
  }, [activeNoteId, scope]);

  function browserShareUrl(link: ShareLink) {
    return `${window.location.origin}/s/${link.token}`;
  }

  function internalDeepLink() {
    const params = new URLSearchParams();
    if (workspaceId) params.set("workspace", workspaceId);
    if (scope === "note" && activeNoteId) params.set("note", activeNoteId);
    const qs = params.toString();
    return `${window.location.origin}/${qs ? `?${qs}` : ""}`;
  }

  function formatExpiry(expires: string | null): string {
    if (expires === null) return t("shareClarity.noExpiry");
    try {
      return t("shareClarity.inviteExpiry", {
        when: new Date(expires).toLocaleString(i18n.language),
      });
    } catch {
      return expires;
    }
  }

  const loadAll = useCallback(async () => {
    if (expiryTimerRef.current !== null) {
      window.clearTimeout(expiryTimerRef.current);
      expiryTimerRef.current = null;
    }
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const seq = ++loadSeq.current;
    const targetKey = activeTargetKey;

    setLoadedKey("");
    setPendingAction(null);
    setLinks([]);
    setNoteShares([]);
    setPerms(null);
    setMembers([]);
    setLinksState("loading");
    setMembersState("loading");
    setNoteSharesState("loading");
    setPermsState(scope === "note" && activeNoteId ? "loading" : "idle");

    if (!workspaceId) {
      setLoadedKey(targetKey);
      setLinksState("error");
      setMembersState("idle");
      setNoteSharesState("idle");
      setPermsState("error");
      return;
    }

    const headers = { "X-Workspace-Id": workspaceId };
    const isCurrent = () => seq === loadSeq.current && !ctrl.signal.aborted;

    const loadMembers = async () => {
      try {
        const res = await api<WorkspaceMember[]>("/workspace/members", {
          signal: ctrl.signal,
          headers,
        });
        if (!isCurrent()) return;
        if (!Array.isArray(res)) throw new Error("invalid_members");
        setMembers(res);
        setMembersState("ready");
      } catch {
        if (!isCurrent()) return;
        setMembers([]);
        setMembersState("error");
      }
    };

    if (scope === "workspace") {
      setPermsState("idle");
      setNoteSharesState("idle");
      if (!isWsOwner) {
        setMembersState("idle");
        setLinksState("idle");
        setLoadedKey(targetKey);
        return;
      }
      const [, linksOk] = await Promise.all([
        loadMembers(),
        (async () => {
          try {
            const raw = await api<unknown>("/workspace/share-links", {
              signal: ctrl.signal,
              headers,
            });
            if (!isCurrent()) return null;
            const nowMs = Date.now();
            const parsed = validateShareLinks(raw, "workspace", workspaceId, null, nowMs);
            if (!parsed) {
              setLinks([]);
              setLinksState("error");
              return null;
            }
            setLinks(parsed.links);
            setLinksState("ready");
            return parsed.soonestExpiryMs;
          } catch {
            if (!isCurrent()) return null;
            setLinks([]);
            setLinksState("error");
            return null;
          }
        })(),
      ]);
      if (!isCurrent()) return;
      setLoadedKey(targetKey);
      if (linksOk !== null) {
        const delay = Math.max(1000, Math.min(linksOk - Date.now() + 250, 2_147_483_000));
        expiryTimerRef.current = window.setTimeout(() => {
          if (seq === loadSeq.current) void loadAll();
        }, delay);
      }
      return;
    }

    // Note scope: verify same-workspace note permissions FIRST before ANY owner GET.
    if (!activeNoteId) {
      setMembersState("idle");
      setNoteSharesState("idle");
      setLinksState("idle");
      setPermsState("idle");
      setLoadedKey(targetKey);
      return;
    }

    let validatedPerms: NotePermissions | null = null;
    try {
      const rawPerms = await api<unknown>(
        `/notes/${encodeURIComponent(activeNoteId)}/permissions`,
        { signal: ctrl.signal, headers },
      );
      if (!isCurrent()) return;
      validatedPerms = validatePermissions(rawPerms, activeNoteId);
      if (!validatedPerms) {
        setPermsState("error");
        setMembersState("idle");
        setNoteSharesState("idle");
        setLinksState("error");
        setLoadedKey(targetKey);
        return;
      }
      setPerms(validatedPerms);
      setRestricted(Boolean(validatedPerms.restricted));
      setGrantedUsers(
        new Set(
          (validatedPerms.grants || [])
            .filter((g) => g.subject_kind === "user")
            .map((g) => g.subject_id),
        ),
      );
      setPermsState("ready");
    } catch {
      if (!isCurrent()) return;
      setPerms(null);
      setPermsState("error");
      setMembersState("idle");
      setNoteSharesState("idle");
      setLinksState("error");
      setLoadedKey(targetKey);
      return;
    }

    const sameWorkspaceAdmin = Boolean(validatedPerms.admin && isWsOwner && !foreignNote);
    if (!sameWorkspaceAdmin) {
      // Never issue owner GETs (including /workspace/members) for non-admin or foreign notes.
      setMembersState("idle");
      setNoteSharesState("idle");
      setLinksState("idle");
      setLoadedKey(targetKey);
      return;
    }

    const [, sharesOk, linksSoonest] = await Promise.all([
      loadMembers(),
      (async () => {
        try {
          const raw = await api<unknown>(`/notes/${encodeURIComponent(activeNoteId)}/shares`, {
            signal: ctrl.signal,
            headers,
          });
          if (!isCurrent()) return false;
          const valid = validateNoteShares(raw);
          if (!valid) {
            setNoteShares([]);
            setNoteSharesState("error");
            return false;
          }
          setNoteShares(valid);
          setNoteSharesState("ready");
          return true;
        } catch {
          if (!isCurrent()) return false;
          setNoteShares([]);
          setNoteSharesState("error");
          return false;
        }
      })(),
      (async () => {
        try {
          const raw = await api<unknown>(`/notes/${encodeURIComponent(activeNoteId)}/share-links`, {
            signal: ctrl.signal,
            headers,
          });
          if (!isCurrent()) return null;
          const nowMs = Date.now();
          const parsed = validateShareLinks(raw, "note", workspaceId, activeNoteId, nowMs);
          if (!parsed) {
            setLinks([]);
            setLinksState("error");
            return null;
          }
          setLinks(parsed.links);
          setLinksState("ready");
          return parsed.soonestExpiryMs;
        } catch {
          if (!isCurrent()) return null;
          setLinks([]);
          setLinksState("error");
          return null;
        }
      })(),
    ]);
    if (!isCurrent()) return;
    void sharesOk;
    setLoadedKey(targetKey);
    if (linksSoonest !== null) {
      const delay = Math.max(1000, Math.min(linksSoonest - Date.now() + 250, 2_147_483_000));
      expiryTimerRef.current = window.setTimeout(() => {
        if (seq === loadSeq.current) void loadAll();
      }, delay);
    }
  }, [activeNoteId, activeTargetKey, api, foreignNote, isWsOwner, scope, workspaceId]);

  useEffect(() => {
    void loadAll();
    const onFocus = () => {
      if (!document.hidden && !submittingRef.current) void loadAll();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      abortRef.current?.abort();
      if (expiryTimerRef.current !== null) {
        window.clearTimeout(expiryTimerRef.current);
        expiryTimerRef.current = null;
      }
    };
  }, [loadAll]);

  function handleTabChange(next: string) {
    setPendingAction(null);
    setTab(next as "share" | "publish");
  }

  function handleScopeChange(next: "note" | "workspace") {
    if (busy || submittingRef.current || next === scope) return;
    setPendingAction(null);
    setLoadedKey("");
    setLinks([]);
    setNoteShares([]);
    setPerms(null);
    setMembers([]);
    setLinksState("loading");
    setMembersState("loading");
    setNoteSharesState("loading");
    setPermsState(next === "note" && note?.id ? "loading" : "idle");
    setScope(next);
  }

  async function changeWorkspaceRole(uid: string, role: "owner" | "editor" | "viewer" | null) {
    if (!canManage || !workspaceId || submittingRef.current) return;
    const expectedKey = activeTargetKey;
    submittingRef.current = true;
    setBusy(true);
    try {
      await api(`/workspace/members/${uid}`, {
        method: "PUT",
        headers: { "X-Workspace-Id": workspaceId },
        body: { role },
      });
      onChanged?.();
      if (expectedKey === activeTargetKey) await loadAll();
      onNotify(role === null ? t("share.removedSuccess") : t("share.sharedSuccess"));
    } catch (err) {
      onChanged?.();
      onNotify(formatErr(err));
    } finally {
      setBusy(false);
      submittingRef.current = false;
    }
  }

  async function changeNoteShareRole(share: NoteShare, role: "viewer" | "editor" | "remove") {
    if (!canManage || !activeNoteId || !workspaceId || submittingRef.current) return;
    const expectedKey = activeTargetKey;
    submittingRef.current = true;
    setBusy(true);
    try {
      const headers = { "X-Workspace-Id": workspaceId };
      if (role === "remove") {
        await api(`/notes/${encodeURIComponent(activeNoteId)}/shares/${share.id}`, {
          method: "DELETE",
          headers,
        });
        onNotify(t("share.removedSuccess"));
      } else {
        await api(`/notes/${encodeURIComponent(activeNoteId)}/shares/${share.id}`, {
          method: "PUT",
          headers,
          body: { role },
        });
        onNotify(t("share.sharedSuccess"));
      }
      onChanged?.();
      if (expectedKey === activeTargetKey) await loadAll();
    } catch (err) {
      onChanged?.();
      onNotify(formatErr(err));
    } finally {
      setBusy(false);
      submittingRef.current = false;
    }
  }

  async function setGeneralAccess(mode: "restricted" | "invite") {
    const endpoint = linkEndpoint();
    if (!canManage || !endpoint || !workspaceId || busy || submittingRef.current) return;
    if (effectiveLinksState !== "ready") return;
    setPendingAction(null);
    if (mode === "restricted") {
      if (inviteLink) {
        setPendingAction({
          kind: "revoke",
          targetKey: activeTargetKey,
          scope,
          tab: "share",
          linkId: inviteLink.id,
          mode: "invite",
        });
      }
      return;
    }
    const expectedKey = activeTargetKey;
    submittingRef.current = true;
    setBusy(true);
    try {
      await api<ShareLink>(endpoint, {
        method: "POST",
        headers: { "X-Workspace-Id": workspaceId },
        body: { access_mode: "invite", role: inviteLink?.role ?? "viewer" },
      });
      onChanged?.();
      if (expectedKey === activeTargetKey) await loadAll();
      onNotify(t("share.inviteLinkEnabledToast"));
    } catch (err) {
      onChanged?.();
      if (expectedKey === activeTargetKey) await loadAll();
      onNotify(formatErr(err));
    } finally {
      setBusy(false);
      submittingRef.current = false;
    }
  }

  async function updateInviteLinkRole(role: "viewer" | "editor") {
    const endpoint = linkEndpoint();
    if (!canManage || !endpoint || !workspaceId || busy || submittingRef.current) return;
    if (effectiveLinksState !== "ready") return;
    const expectedKey = activeTargetKey;
    submittingRef.current = true;
    setBusy(true);
    try {
      await api<ShareLink>(endpoint, {
        method: "POST",
        headers: { "X-Workspace-Id": workspaceId },
        body: { access_mode: "invite", role },
      });
      onChanged?.();
      if (expectedKey === activeTargetKey) await loadAll();
      onNotify(t("share.sharedSuccess"));
    } catch (err) {
      onChanged?.();
      if (expectedKey === activeTargetKey) await loadAll();
      onNotify(formatErr(err));
    } finally {
      setBusy(false);
      submittingRef.current = false;
    }
  }

  async function executePendingAction(action: PendingAction) {
    const endpoint = linkEndpoint();
    if (
      !canManage ||
      !endpoint ||
      !workspaceId ||
      busy ||
      submittingRef.current ||
      effectiveLinksState !== "ready" ||
      action.targetKey !== activeTargetKey ||
      action.scope !== scope ||
      action.tab !== tab
    ) {
      return;
    }
    const expectedKey = activeTargetKey;
    submittingRef.current = true;
    setBusy(true);
    try {
      const headers = { "X-Workspace-Id": workspaceId };
      if (action.kind === "publish") {
        await api<ShareLink>(endpoint, {
          method: "POST",
          headers,
          body: { access_mode: "public_read", role: "viewer" },
        });
        onNotify(t("share.linkPublishedToast"));
      } else if (action.kind === "reset") {
        await api<ShareLink>(endpoint, {
          method: "POST",
          headers,
          body: { access_mode: action.mode, role: action.role, reset: true },
        });
        onNotify(t("share.linkResetToast"));
      } else {
        await api(`${endpoint}/${encodeURIComponent(action.linkId)}`, {
          method: "DELETE",
          headers,
        });
        onNotify(
          action.mode === "public_read"
            ? t("share.linkUnpublishedToast")
            : t("share.inviteLinkDisabledToast"),
        );
      }
      setPendingAction(null);
      onChanged?.();
      if (expectedKey === activeTargetKey) await loadAll();
    } catch (err) {
      setPendingAction(null);
      onChanged?.();
      if (expectedKey === activeTargetKey) await loadAll();
      onNotify(formatErr(err));
    } finally {
      setBusy(false);
      submittingRef.current = false;
    }
  }

  async function copyUrl(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      onNotify(t("share.linkCopied"));
    } catch {
      onNotify(t("shareClarity.copyFailed"));
    }
  }

  async function saveRestriction() {
    if (
      !activeNoteId ||
      !workspaceId ||
      !canManage ||
      !perms ||
      !Array.isArray(perms.grants) ||
      perms.parent_id === undefined ||
      effectiveMembersState !== "ready" ||
      submittingRef.current
    ) {
      return;
    }
    const expectedKey = activeTargetKey;
    submittingRef.current = true;
    setBusy(true);
    try {
      const grants = [...grantedUsers].map((subject_id) => ({
        subject_kind: "user" as const,
        subject_id,
      }));
      await api(`/notes/${encodeURIComponent(activeNoteId)}/permissions`, {
        method: "PUT",
        headers: { "X-Workspace-Id": workspaceId },
        body: {
          restricted,
          parent_id: perms.parent_id,
          grants: [...perms.grants.filter((g) => g.subject_kind === "group"), ...grants],
        },
      });
      onChanged?.();
      if (expectedKey === activeTargetKey) await loadAll();
      onNotify(t("share.restrictionSaved"));
    } catch (err) {
      onChanged?.();
      onNotify(formatErr(err));
    } finally {
      setBusy(false);
      submittingRef.current = false;
    }
  }

  function renderPendingConfirmation(action: PendingAction) {
    let promptText: string;
    let confirmLabel: string;
    if (action.kind === "publish") {
      promptText =
        scope === "note"
          ? t("shareClarity.confirmPublishNote")
          : t("shareClarity.confirmPublishWorkspace");
      confirmLabel = t("share.publishButton");
    } else if (action.kind === "reset") {
      promptText = t("shareClarity.resetExpiryWarn");
      confirmLabel = t("shareClarity.confirmReset");
    } else {
      promptText = t("shareClarity.confirmRevoke");
      confirmLabel = t("shareClarity.confirmRevoke");
    }
    return (
      <div className="share-warn-box" role="alert">
        <span>{promptText}</span>
        <div className="share-row-actions">
          <button
            type="button"
            className="btn line"
            disabled={busy}
            onClick={() => setPendingAction(null)}
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="btn pri"
            disabled={busy}
            onClick={() => void executePendingAction(action)}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="share-panel notion-share-panel">
      <header className="share-modal-head">
        <h2>{t("share.heading")}</h2>
        {note?.id && (
          <div className="share-scope-pill" role="group" aria-label={t("share.tabsLabel")}>
            <button
              type="button"
              className={scope === "note" ? "active" : ""}
              disabled={busy}
              onClick={() => handleScopeChange("note")}
            >
              {t("share.scopeNote")}
            </button>
            <button
              type="button"
              className={scope === "workspace" ? "active" : ""}
              disabled={busy}
              onClick={() => handleScopeChange("workspace")}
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

      <Tabs.Root value={tab} onValueChange={handleTabChange}>
        <Tabs.List className="tabs" aria-label={t("share.tabsLabel")}>
          <Tabs.Trigger value="share">{t("share.tabShare")}</Tabs.Trigger>
          <Tabs.Trigger value="publish">
            {t("share.tabPublish")}
            {effectiveLinksState === "ready" && publicLink && (
              <span className="publish-live-dot" aria-hidden="true" />
            )}
          </Tabs.Trigger>
        </Tabs.List>

        <Tabs.Content value="share" className="share-tab-body">
          {scope === "note" && !activeNoteId ? (
            <p className="none">{t("share.noActiveNote")}</p>
          ) : effectivePermsState === "loading" ? (
            <p className="none" role="status">
              {t("shareClarity.summaryLoading")}
            </p>
          ) : effectivePermsState === "error" ? (
            <div className="share-warn-box" role="alert">
              <span>{t("shareClarity.unknownRetry")}</span>
              <button type="button" className="btn line" onClick={() => void loadAll()}>
                {t("shareClarity.retry")}
              </button>
            </div>
          ) : !canManage ? (
            <p className="share-desc">{t("share.memberAccessNotice")}</p>
          ) : (
            <>
              <ul className="share-list">
                {scope === "workspace" ? (
                  effectiveMembersState === "loading" ? (
                    <li className="share-empty-line" role="status">
                      {t("shareClarity.summaryLoading")}
                    </li>
                  ) : effectiveMembersState === "error" ? (
                    <li className="share-warn-box" role="alert">
                      <span>{t("shareClarity.loadFailedMembers")}</span>
                      <button type="button" className="btn line" onClick={() => void loadAll()}>
                        {t("shareClarity.retry")}
                      </button>
                    </li>
                  ) : (
                    members.map((m) => (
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
                                next === "remove" ? null : (next as "owner" | "editor" | "viewer"),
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
                  )
                ) : effectiveSharesState === "loading" ? (
                  <li className="share-empty-line" role="status">
                    {t("shareClarity.summaryLoading")}
                  </li>
                ) : effectiveSharesState === "error" ? (
                  <li className="share-warn-box" role="alert">
                    <span>{t("shareClarity.unknownRetry")}</span>
                    <button type="button" className="btn line" onClick={() => void loadAll()}>
                      {t("shareClarity.retry")}
                    </button>
                  </li>
                ) : noteShares.length > 0 ? (
                  noteShares.map((s) => (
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
                  ))
                ) : (
                  <li className="share-empty-line">{t("share.noDirectShares")}</li>
                )}
              </ul>

              {effectiveLinksState === "error" ? (
                <div className="share-warn-box" role="alert">
                  <span>{t("shareClarity.loadFailedLinks")}</span>
                  <button type="button" className="btn line" onClick={() => void loadAll()}>
                    {t("shareClarity.retry")}
                  </button>
                </div>
              ) : (
                <div className="share-general-box">
                  <div className="share-general-label">{t("shareClarity.directLinkInvite")}</div>
                  <div className="share-general-row">
                    <span className={"share-general-icon" + (inviteLink ? " active" : "")}>
                      <Icon name={inviteLink ? "link" : "lock"} />
                    </span>
                    <div className="share-general-body">
                      <select
                        className="share-general-select"
                        value={inviteLink ? "invite" : "restricted"}
                        disabled={busy || effectiveLinksState !== "ready"}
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
                          ? `${t("share.generalAccessInviteLinkDesc")} · ${formatExpiry(inviteLink.expires)}`
                          : t("share.generalAccessRestrictedDesc")}
                      </span>
                    </div>
                    {inviteLink && effectiveLinksState === "ready" && (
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
                          title={t("share.copyLink")}
                          aria-label={t("share.copyLink")}
                          onClick={() => void copyUrl(browserShareUrl(inviteLink))}
                        >
                          <Icon name="copy" />
                        </button>
                        <button
                          type="button"
                          className="btn icon"
                          title={t("share.resetLink")}
                          aria-label={t("share.resetLink")}
                          disabled={busy || inviteLinks.length > 1}
                          onClick={() =>
                            setPendingAction({
                              kind: "reset",
                              targetKey: activeTargetKey,
                              scope,
                              tab: "share",
                              mode: "invite",
                              role: inviteLink.role,
                            })
                          }
                        >
                          <Icon name="redo" />
                        </button>
                      </div>
                    )}
                  </div>
                  {inviteLinks.length > 1 && (
                    <div className="share-warn-box" role="alert">
                      <span>
                        {t("shareClarity.multipleLinksWarn", { count: inviteLinks.length })}
                      </span>
                      {inviteLinks.map((lnk) => (
                        <button
                          key={lnk.id}
                          type="button"
                          className="btn line"
                          disabled={busy}
                          onClick={() =>
                            setPendingAction({
                              kind: "revoke",
                              targetKey: activeTargetKey,
                              scope,
                              tab: "share",
                              linkId: lnk.id,
                              mode: "invite",
                            })
                          }
                        >
                          {t("shareClarity.revokeOne")} ({t(`roles.${lnk.role}`)})
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {activePending && renderPendingConfirmation(activePending)}

              {scope === "note" && activeNoteId && perms?.admin && (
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
                      {effectiveMembersState === "error" && (
                        <p className="share-sub" role="alert">
                          {t("shareClarity.loadFailedMembers")}
                        </p>
                      )}
                      <div className="set">
                        <div>
                          <b>{t("share.noteRestrictionToggle")}</b>
                          <p>{t("share.noteRestrictionDescription")}</p>
                        </div>
                        <Switch.Root
                          className="switch"
                          checked={restricted}
                          disabled={effectiveMembersState !== "ready"}
                          aria-label={t("share.noteRestrictionToggle")}
                          onCheckedChange={setRestricted}
                        />
                      </div>
                      {restricted && effectiveMembersState === "ready" && (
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
                        disabled={busy || effectiveMembersState !== "ready"}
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
            <span className="share-sub">{t("shareClarity.copyInternalHint")}</span>
            <button
              type="button"
              className="btn line share-copy-btn"
              onClick={() => void copyUrl(internalDeepLink())}
            >
              <Icon name="link" /> {t("shareClarity.copyInternal")}
            </button>
          </footer>
        </Tabs.Content>

        <Tabs.Content value="publish" className="share-tab-body">
          {scope === "note" && !activeNoteId ? (
            <p className="none">{t("share.noActiveNote")}</p>
          ) : effectivePermsState === "loading" ||
            effectiveLinksState === "loading" ||
            effectiveLinksState === "idle" ? (
            <p className="none" role="status">
              {t("shareClarity.summaryLoading")}
            </p>
          ) : effectivePermsState === "error" || effectiveLinksState === "error" ? (
            <div className="share-warn-box" role="alert">
              <span>{t("shareClarity.loadFailedLinks")}</span>
              <button type="button" className="btn line" onClick={() => void loadAll()}>
                {t("shareClarity.retry")}
              </button>
            </div>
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
              <p className="share-sub">{t("shareClarity.overlapHint")}</p>
              {activePending && activePending.kind === "publish" ? (
                renderPendingConfirmation(activePending)
              ) : (
                <button
                  type="button"
                  className="btn pri publish-cta"
                  disabled={busy}
                  onClick={() =>
                    setPendingAction({
                      kind: "publish",
                      targetKey: activeTargetKey,
                      scope,
                      tab: "publish",
                    })
                  }
                >
                  {t("share.publishButton")}
                </button>
              )}
            </div>
          ) : (
            <div className="publish-live-card">
              <div className="publish-live-status">
                <span className="rag-dot ok" />
                <b>{t("share.publishedBadge")}</b>
              </div>
              <p className="share-desc">{t("share.publishedDesc")}</p>
              <p className="share-sub">
                {formatExpiry(publicLink.expires)} · {t("shareClarity.overlapHint")}
              </p>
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
              {publicLinks.length > 1 && (
                <div className="share-warn-box" role="alert">
                  <span>{t("shareClarity.multipleLinksWarn", { count: publicLinks.length })}</span>
                  {publicLinks.map((lnk) => (
                    <button
                      key={lnk.id}
                      type="button"
                      className="btn line"
                      disabled={busy}
                      onClick={() =>
                        setPendingAction({
                          kind: "revoke",
                          targetKey: activeTargetKey,
                          scope,
                          tab: "publish",
                          linkId: lnk.id,
                          mode: "public_read",
                        })
                      }
                    >
                      {t("shareClarity.revokeOne")}
                    </button>
                  ))}
                </div>
              )}
              {activePending && renderPendingConfirmation(activePending)}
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
                  disabled={busy || publicLinks.length > 1}
                  onClick={() =>
                    setPendingAction({
                      kind: "reset",
                      targetKey: activeTargetKey,
                      scope,
                      tab: "publish",
                      mode: "public_read",
                      role: "viewer",
                    })
                  }
                >
                  <Icon name="redo" /> {t("share.resetLink")}
                </button>
                <button
                  type="button"
                  className="btn line publish-unpublish-btn"
                  disabled={busy}
                  onClick={() =>
                    setPendingAction({
                      kind: "revoke",
                      targetKey: activeTargetKey,
                      scope,
                      tab: "publish",
                      linkId: publicLink.id,
                      mode: "public_read",
                    })
                  }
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
