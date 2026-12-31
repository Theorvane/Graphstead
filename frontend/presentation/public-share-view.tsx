import { ContentIcon } from "./content-icon";
import React, { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Menu from "@radix-ui/react-dropdown-menu";
import type { PublicShareResponse, WikiClient } from "../contracts/wiki";
import { PageCoverBanner, type ResolvedPageCover } from "./page-cover";
import { publicCoverMediaPath } from "../domain/cover";
import { pageRows } from "./page-tree";
import { currentLanguage, setLanguage } from "./i18n";
import { errorMessage } from "./events";

function Icon({ name }: { name: string }) {
  return <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon(name) }} />;
}

export function PublicShareView({
  api,
  token,
  isAuthenticated,
  theme,
  onToggleTheme,
  onAcceptInvite,
  onProceedToAuth,
  onExitShare,
}: {
  api: WikiClient;
  token: string;
  isAuthenticated: boolean;
  theme: string;
  onToggleTheme: () => void;
  onAcceptInvite: (token: string) => Promise<void>;
  onProceedToAuth: (token: string) => void;
  onExitShare: () => void;
}) {
  const { t, i18n } = useTranslation();
  const lang = currentLanguage();
  const [data, setData] = useState<PublicShareResponse | null>(null);
  const [activeNoteId, setActiveNoteId] = useState<string | null>(() => {
    try {
      return new URLSearchParams(location.search).get("note");
    } catch {
      return null;
    }
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [accepting, setAccepting] = useState(false);
  const [sideOpen, setSideOpen] = useState(true);
  const [closedPages, setClosedPages] = useState<Set<string>>(new Set());

  useEffect(() => {
    let disposed = false;
    setData(null);
    setLoading(true);
    setError("");
    const query = activeNoteId ? `?note=${encodeURIComponent(activeNoteId)}` : "";
    api<PublicShareResponse>(`/public/share/${encodeURIComponent(token)}${query}`)
      .then((res) => {
        if (!disposed) setData(res);
      })
      .catch((err) => {
        if (!disposed) {
          setData(null);
          setError(errorMessage(err, (key) => t(key)));
        }
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [token, activeNoteId]);

  const workspaceNotes =
    data?.kind === "public_read" && data.scope_type === "workspace" ? data.notes : [];
  const rows = useMemo(
    () => pageRows(workspaceNotes, "", closedPages),
    [workspaceNotes, closedPages],
  );

  function togglePage(id: string) {
    setClosedPages((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function handleContentClick(e: React.MouseEvent<HTMLElement>) {
    const anchor = (e.target as HTMLElement).closest("a[href]");
    if (!anchor) return;
    const href = anchor.getAttribute("href") || "";
    try {
      const url = new URL(href, location.origin);
      if (url.origin === location.origin && url.searchParams.get("note")) {
        const targetId = url.searchParams.get("note")!;
        if (workspaceNotes.some((n) => n.id === targetId)) {
          e.preventDefault();
          setActiveNoteId(targetId);
        }
      }
    } catch {}
  }

  if (loading && !data) {
    return (
      <div className="pub-shell">
        <div className="pub-center">
          <p className="none">{t("share.publicViewerLoading")}</p>
        </div>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="pub-shell">
        <div className="pub-center">
          <div className="pub-invite-card">
            <div className="pub-invite-icon">
              <Icon name="lock" />
            </div>
            <h1>{t("share.publicViewerNotFound")}</h1>
            {error && <p className="share-desc">{error}</p>}
            <button type="button" className="btn pri" onClick={onExitShare}>
              {t("share.publicViewerOpenApp")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (data.kind === "invite") {
    const roleLabel = t(`roles.${data.role}`);
    return (
      <div className="pub-shell">
        <header className="pub-top">
          <div className="pub-brand">
            <img
              className="brand-mark brand-mark-light"
              src="/static/brand-mark-light.svg"
              width="22"
              height="22"
              alt=""
            />
            <img
              className="brand-mark brand-mark-dark"
              src="/static/brand-mark-dark.svg"
              width="22"
              height="22"
              alt=""
            />
            <span>{t("brand")}</span>
          </div>
          <div className="pub-top-actions">
            <button
              type="button"
              className="btn icon"
              aria-label={theme === "dark" ? t("theme.useLight") : t("theme.useDark")}
              onClick={onToggleTheme}
            >
              <Icon name={theme === "dark" ? "sun" : "moon"} />
            </button>
            <button type="button" className="btn line" onClick={onExitShare}>
              {t("share.publicViewerOpenApp")}
            </button>
          </div>
        </header>
        <div className="pub-center">
          <div className="pub-invite-card">
            <div className="pub-invite-icon">
              {data.note_icon ? (
                <span className="pub-invite-emoji">
                  <ContentIcon value={data.note_icon} />
                </span>
              ) : (
                <Icon name="link" />
              )}
            </div>
            <h1>{t("share.inviteCardHeading")}</h1>
            <p className="share-sub">
              {data.scope_type === "workspace"
                ? t("shareClarity.inviteTargetWorkspace", { role: roleLabel })
                : t("shareClarity.inviteTargetNote", { role: roleLabel })}
            </p>
            <p className="share-desc">
              {data.scope_type === "workspace"
                ? t("share.inviteCardWorkspaceDesc", {
                    workspace: data.workspace_name,
                    role: roleLabel,
                  })
                : t("share.inviteCardNoteDesc", {
                    note: data.note_title || t("editor.untitledPlaceholder"),
                    workspace: data.workspace_name,
                    role: roleLabel,
                  })}
            </p>
            {"expires" in data && data.expires && (
              <p className="share-sub">
                {t("shareClarity.inviteExpiresLine", {
                  when: new Date(data.expires).toLocaleString(i18n.language),
                })}
              </p>
            )}
            {isAuthenticated ? (
              <>
                <p className="share-sub">{t("shareClarity.signedInInviteHint")}</p>
                <div className="share-row-actions">
                  <button
                    type="button"
                    className="btn line"
                    disabled={accepting}
                    onClick={onExitShare}
                  >
                    {t("shareClarity.inviteCancel")}
                  </button>
                  <button
                    type="button"
                    className="btn pri"
                    disabled={accepting}
                    onClick={async () => {
                      setAccepting(true);
                      setError("");
                      try {
                        await onAcceptInvite(token);
                      } catch (err) {
                        setError(errorMessage(err, (key) => t(key)));
                      } finally {
                        setAccepting(false);
                      }
                    }}
                  >
                    {accepting ? t("auth.submitting") : t("share.inviteCardAcceptButton")}
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="share-sub">{t("share.inviteCardSignInHint")}</p>
                <button type="button" className="btn pri" onClick={() => onProceedToAuth(token)}>
                  {t("share.inviteCardSignInButton")}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    );
  }

  const activeNote = data.scope_type === "note" ? data.note : data.active_note;
  const publicCoverResolved: ResolvedPageCover | null = activeNote?.cover
    ? {
        cover: activeNote.cover,
        credit: activeNote.cover_credit?.credit ?? null,
        media: (() => {
          const path = publicCoverMediaPath(token, activeNote.id, activeNote.cover);
          return path ? { banner: path, card: path } : null;
        })(),
        width: activeNote.cover_credit?.width,
        height: activeNote.cover_credit?.height,
      }
    : null;

  return (
    <div className="pub-shell">
      <header className="pub-top">
        <div className="pub-top-left">
          {data.scope_type === "workspace" && (
            <button
              type="button"
              className="btn icon"
              aria-label={t("sidebar.toggleSidebar")}
              onClick={() => setSideOpen((prev) => !prev)}
            >
              <Icon name="panelLeft" />
            </button>
          )}
          <div className="pub-crumb">
            <span className="pub-ws">{data.workspace_name}</span>
            {activeNote && (
              <>
                <span className="crumb-sep" aria-hidden="true">
                  /
                </span>
                <span className="pub-title">
                  {activeNote.icon && <ContentIcon value={activeNote.icon} />}
                  {activeNote.title}
                </span>
              </>
            )}
          </div>
          <span className="pub-badge" title={t("shareClarity.publicReadOnlyBanner")}>
            <Icon name="remote" /> {t("shareClarity.publicReadOnlyBanner")}
          </span>
        </div>
        <div className="pub-top-actions">
          <button
            type="button"
            className="btn icon"
            aria-label={theme === "dark" ? t("theme.useLight") : t("theme.useDark")}
            onClick={onToggleTheme}
          >
            <Icon name={theme === "dark" ? "sun" : "moon"} />
          </button>
          <Menu.Root>
            <Menu.Trigger className="btn lang-btn" aria-label={t("language.switchAriaLabel")}>
              {lang.toUpperCase()}
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Content className="pop" align="end">
                <Menu.Item className="it" onSelect={() => void setLanguage("ko")}>
                  {lang === "ko" && <Icon name="ok" />} {t("language.ko")}
                </Menu.Item>
                <Menu.Item className="it" onSelect={() => void setLanguage("en")}>
                  {lang === "en" && <Icon name="ok" />} {t("language.en")}
                </Menu.Item>
              </Menu.Content>
            </Menu.Portal>
          </Menu.Root>
          <button type="button" className="btn line" onClick={onExitShare}>
            {isAuthenticated ? t("share.publicViewerOpenApp") : t("share.publicViewerSignIn")}
          </button>
        </div>
      </header>
      <div className="pub-mobile-banner" role="note">
        <Icon name="remote" />
        <span>{t("shareClarity.publicReadOnlyBanner")}</span>
      </div>

      <div className="pub-body">
        {data.scope_type === "workspace" && sideOpen && (
          <aside className="pub-side" aria-label={t("sidebar.navigationLabel")}>
            <div className="pub-side-head">{data.workspace_name}</div>
            <ul className="tree notion-tree" role="tree">
              {rows.map((row) => {
                const n = row.note;
                return (
                  <li
                    key={n.id}
                    className="doc"
                    role="treeitem"
                    aria-current={activeNote?.id === n.id ? "page" : undefined}
                    style={{ "--page-depth": Math.min(row.depth, 8) } as React.CSSProperties}
                    onClick={() => setActiveNoteId(n.id)}
                  >
                    <div className="r">
                      {row.hasChildren ? (
                        <button
                          type="button"
                          className="page-expander"
                          aria-expanded={row.expanded}
                          onClick={(e) => {
                            e.stopPropagation();
                            togglePage(n.id);
                          }}
                        >
                          <Icon name="chev" />
                        </button>
                      ) : (
                        <span className="page-expander-spacer" aria-hidden="true" />
                      )}
                      {n.icon ? (
                        <span className="page-emoji" aria-hidden="true">
                          <ContentIcon value={n.icon} />
                        </span>
                      ) : (
                        <Icon name="note" />
                      )}
                      <span className="page-name">{n.title}</span>
                    </div>
                  </li>
                );
              })}
            </ul>
          </aside>
        )}

        <main className="pub-main" onClick={handleContentClick}>
          {!activeNote ? (
            <div className="page">
              <p className="none">{t("share.publicWorkspaceEmpty")}</p>
            </div>
          ) : (
            <>
              <PageCoverBanner
                cover={activeNote.cover}
                canEdit={false}
                resolved={publicCoverResolved}
              />
              <article className="page pub-article">
                <header className={"page-heading" + (activeNote.cover ? " has-cover" : "")}>
                  {activeNote.icon && (
                    <div
                      className={
                        "page-hero-icon pub-hero-icon" + (activeNote.cover ? " over-cover" : "")
                      }
                    >
                      <ContentIcon value={activeNote.icon} />
                    </div>
                  )}
                  <h1 className="pub-page-title">{activeNote.title}</h1>
                </header>
                <div
                  className="md preview"
                  lang=""
                  dangerouslySetInnerHTML={{ __html: activeNote.html }}
                />
              </article>
            </>
          )}
        </main>
      </div>
    </div>
  );
}
