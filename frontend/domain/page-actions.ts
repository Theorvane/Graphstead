/** Pure page action registry shared by header, sidebar tree, and command palette. */

export type PageActionSurface = "header" | "tree" | "palette";
export type PageActionTargetKind = "none" | "draft" | "saved";

export const PAGE_ACTIONS = [
  {
    id: "page.open",
    icon: "open",
    surfaces: ["tree"],
    danger: false,
    aliases: ["open", "열기", "보기"],
  },
  {
    id: "page.copyLink",
    icon: "link",
    surfaces: ["header", "tree", "palette"],
    danger: false,
    aliases: ["링크", "link", "url", "주소", "복사", "copy"],
  },
  {
    id: "page.copySource",
    icon: "source",
    surfaces: ["header", "tree", "palette"],
    danger: false,
    aliases: ["원문", "마크다운", "markdown", "source", "raw", "복사", "copy"],
  },
  {
    id: "page.pin",
    icon: "star",
    surfaces: ["header", "tree", "palette"],
    danger: false,
    aliases: ["즐겨찾기", "favorite", "star", "핀", "고정", "pin", "unpin"],
  },
  {
    id: "page.subpage",
    icon: "plus",
    surfaces: ["header", "tree", "palette"],
    danger: false,
    aliases: ["하위", "자식", "subpage", "child", "추가", "new"],
  },
  {
    id: "page.duplicate",
    icon: "copy",
    surfaces: ["header", "tree", "palette"],
    danger: false,
    aliases: ["복제", "duplicate", "clone", "copy"],
  },
  {
    id: "page.saveAsTemplate",
    icon: "source",
    surfaces: ["header", "tree", "palette"],
    danger: false,
    aliases: ["템플릿", "template", "템플릿으로 저장", "save as template", "snapshot", "저장"],
  },
  {
    id: "page.move",
    icon: "folder",
    surfaces: ["header", "tree", "palette"],
    danger: false,
    shortcut: "move",
    aliases: ["이동", "옮기기", "move", "parent", "folder"],
  },
  {
    id: "page.toc",
    icon: "toc",
    surfaces: ["header", "tree", "palette"],
    danger: false,
    aliases: ["목차", "toc", "outline", "heading"],
  },
  {
    id: "core.versionHistory",
    icon: "clock",
    surfaces: ["header", "tree", "palette"],
    danger: false,
    aliases: ["버전", "기록", "히스토리", "history", "version", "diff", "restore"],
  },
  {
    id: "core.share",
    icon: "lock",
    surfaces: ["header", "tree", "palette"],
    danger: false,
    aliases: ["공유", "초대", "게시", "share", "invite", "publish"],
  },
  {
    id: "core.trash",
    icon: "trash",
    surfaces: ["header", "palette"],
    danger: false,
    aliases: ["휴지통", "trash", "복원", "restore"],
  },
  {
    id: "page.delete",
    icon: "trash",
    surfaces: ["header", "tree", "palette"],
    danger: true,
    aliases: ["삭제", "휴지통", "delete", "trash", "remove"],
  },
] as const;

export type PageActionDef = (typeof PAGE_ACTIONS)[number];
export type PageActionId = PageActionDef["id"];
export type PageActionIcon = PageActionDef["icon"];

export type PageActionLabelKey =
  | "pageActions.openPage"
  | "share.copyPageLink"
  | "pageActions.copySource"
  | "pageActions.openToCopy"
  | "pageActions.addFavorite"
  | "pageActions.removeFavorite"
  | "pageActions.createSubpage"
  | "notion.duplicatePage"
  | "noteTemplates.saveAsTemplate"
  | "pageActions.movePage"
  | "context.toc"
  | "history.trigger"
  | "share.sharePageAction"
  | "share.workspaceShare"
  | "trash.open"
  | "pageActions.moveToTrash";

export type PageActionReasonKey =
  | "pageActions.saveFirst"
  | "pageActions.permissionLoading"
  | "pageActions.permissionError"
  | "pageActions.collaborationBlocked";

export interface PageActionContext {
  targetKind: PageActionTargetKind;
  isCurrent: boolean;
  localWorkspace: boolean;
  workspaceRole: "owner" | "editor" | "viewer" | null;
  hasVisibleSummary: boolean;
  pinned: boolean;
  favoriteDisabled?: boolean;
  favoriteReasonKey?: PageActionReasonKey;
  dirty: boolean;
  conflict: boolean;
  saving: boolean;
  collaborative?: boolean;
  permissionsState: "idle" | "loading" | "ready" | "error";
  canRead: boolean;
  canWrite: boolean;
  canAdmin: boolean;
}

export interface ResolvedPageAction {
  id: PageActionId;
  icon: PageActionIcon;
  labelKey: PageActionLabelKey;
  danger: boolean;
  shortcut?: "move";
  aliases: readonly string[];
  enabled: boolean;
  reasonKey?: PageActionReasonKey;
}

function normalizeSearch(value: string): string {
  return value.normalize("NFC").trim().toLowerCase();
}

export function matchesPageAction(query: string, fields: readonly string[]): boolean {
  const q = normalizeSearch(query);
  if (!q) return true;
  return fields.some((field) => normalizeSearch(field).includes(q));
}

export function resolvePageActions(
  ctx: PageActionContext,
  surface: PageActionSurface,
): ResolvedPageAction[] {
  const out: ResolvedPageAction[] = [];
  const isOwnerRole = ctx.workspaceRole === "owner";
  const canEditRole = isOwnerRole || ctx.workspaceRole === "editor";
  const permVerified = ctx.permissionsState === "ready";
  const permLoading = ctx.permissionsState === "loading";
  const permError = ctx.permissionsState === "error";
  const blockedBySave = ctx.saving;
  const blockedByDirty = ctx.dirty || ctx.conflict || ctx.saving;

  const permGate = (allowed: boolean): { enabled: boolean; reasonKey?: PageActionReasonKey } => {
    if (permLoading) return { enabled: false, reasonKey: "pageActions.permissionLoading" };
    if (permError) return { enabled: false, reasonKey: "pageActions.permissionError" };
    return { enabled: allowed };
  };

  for (const def of PAGE_ACTIONS) {
    if (!(def.surfaces as readonly string[]).includes(surface)) continue;

    if (def.id === "core.trash") {
      out.push({
        id: def.id,
        icon: def.icon,
        labelKey: "trash.open",
        danger: false,
        aliases: def.aliases,
        enabled: true,
      });
      continue;
    }

    if (ctx.targetKind === "none") {
      if (def.id === "core.share" && surface === "palette") {
        out.push({
          id: def.id,
          icon: def.icon,
          labelKey: "share.workspaceShare",
          danger: false,
          aliases: def.aliases,
          enabled: true,
        });
      }
      continue;
    }

    if (ctx.targetKind === "draft") {
      if (def.id === "page.copySource" && ctx.canRead) {
        out.push({
          id: def.id,
          icon: def.icon,
          labelKey: "pageActions.copySource",
          danger: false,
          aliases: def.aliases,
          enabled: true,
        });
      } else if (def.id === "page.toc" && ctx.canRead) {
        out.push({
          id: def.id,
          icon: def.icon,
          labelKey: "context.toc",
          danger: false,
          aliases: def.aliases,
          enabled: true,
        });
      }
      continue;
    }

    // Saved note target
    switch (def.id) {
      case "page.open":
        if (!ctx.canRead) break;
        out.push({
          id: def.id,
          icon: def.icon,
          labelKey: "pageActions.openPage",
          danger: false,
          aliases: def.aliases,
          enabled: !blockedBySave,
        });
        break;
      case "page.copyLink":
        if (!ctx.canRead) break;
        out.push({
          id: def.id,
          icon: def.icon,
          labelKey: "share.copyPageLink",
          danger: false,
          aliases: def.aliases,
          enabled: true,
        });
        break;
      case "page.copySource":
        if (!ctx.canRead) break;
        out.push({
          id: def.id,
          icon: def.icon,
          labelKey: ctx.isCurrent ? "pageActions.copySource" : "pageActions.openToCopy",
          danger: false,
          aliases: def.aliases,
          enabled: ctx.isCurrent ? true : !blockedBySave,
        });
        break;
      case "page.pin":
        if (!ctx.localWorkspace || !ctx.hasVisibleSummary) break;
        out.push({
          id: def.id,
          icon: def.icon,
          labelKey: ctx.pinned ? "pageActions.removeFavorite" : "pageActions.addFavorite",
          danger: false,
          aliases: def.aliases,
          enabled: !ctx.favoriteDisabled,
          reasonKey: ctx.favoriteDisabled ? ctx.favoriteReasonKey : undefined,
        });
        break;
      case "page.subpage":
        if (!ctx.localWorkspace || !canEditRole) break;
        if (permVerified && !ctx.canWrite) break;
        {
          const gate = permGate(!blockedBySave && ctx.canWrite);
          out.push({
            id: def.id,
            icon: def.icon,
            labelKey: "pageActions.createSubpage",
            danger: false,
            aliases: def.aliases,
            enabled: gate.enabled,
            reasonKey: gate.reasonKey,
          });
        }
        break;
      case "page.duplicate":
        if (!ctx.localWorkspace || !canEditRole) break;
        if (permVerified && !ctx.canRead) break;
        {
          let enabled = !blockedByDirty && ctx.canRead;
          let reasonKey: PageActionReasonKey | undefined;
          if (permLoading) {
            enabled = false;
            reasonKey = "pageActions.permissionLoading";
          } else if (permError) {
            enabled = false;
            reasonKey = "pageActions.permissionError";
          } else if (blockedByDirty) {
            enabled = false;
            reasonKey = "pageActions.saveFirst";
          }
          out.push({
            id: def.id,
            icon: def.icon,
            labelKey: "notion.duplicatePage",
            danger: false,
            aliases: def.aliases,
            enabled,
            reasonKey,
          });
        }
        break;
      case "page.saveAsTemplate":
        if (!ctx.localWorkspace || !canEditRole) break;
        if (permVerified && !ctx.canRead) break;
        {
          let enabled = !blockedByDirty && ctx.canRead;
          let reasonKey: PageActionReasonKey | undefined;
          if (permLoading) {
            enabled = false;
            reasonKey = "pageActions.permissionLoading";
          } else if (permError) {
            enabled = false;
            reasonKey = "pageActions.permissionError";
          } else if (blockedByDirty) {
            enabled = false;
            reasonKey = "pageActions.saveFirst";
          }
          out.push({
            id: def.id,
            icon: def.icon,
            labelKey: "noteTemplates.saveAsTemplate",
            danger: false,
            aliases: def.aliases,
            enabled,
            reasonKey,
          });
        }
        break;
      case "page.move":
        if (!ctx.localWorkspace || !isOwnerRole || !ctx.hasVisibleSummary) break;
        if (permVerified && (!ctx.canAdmin || !ctx.canWrite)) break;
        {
          const gate = permGate(!blockedBySave && ctx.canAdmin && ctx.canWrite);
          out.push({
            id: def.id,
            icon: def.icon,
            labelKey: "pageActions.movePage",
            danger: false,
            shortcut: "move",
            aliases: def.aliases,
            enabled: gate.enabled,
            reasonKey: gate.reasonKey,
          });
        }
        break;
      case "page.toc":
        if (!ctx.canRead) break;
        out.push({
          id: def.id,
          icon: def.icon,
          labelKey: "context.toc",
          danger: false,
          aliases: def.aliases,
          enabled: ctx.isCurrent ? true : !blockedBySave,
        });
        break;
      case "core.versionHistory":
        if (!ctx.localWorkspace || !isOwnerRole) break;
        if (permVerified && !ctx.canAdmin) break;
        {
          let enabled = ctx.canAdmin && !blockedByDirty;
          let reasonKey: PageActionReasonKey | undefined;
          if (permLoading) {
            enabled = false;
            reasonKey = "pageActions.permissionLoading";
          } else if (permError) {
            enabled = false;
            reasonKey = "pageActions.permissionError";
          } else if (blockedByDirty && ctx.isCurrent) {
            enabled = false;
            reasonKey = "pageActions.saveFirst";
          } else if (ctx.isCurrent === false) {
            enabled = ctx.canAdmin && !blockedBySave;
          }
          out.push({
            id: def.id,
            icon: def.icon,
            labelKey: "history.trigger",
            danger: false,
            aliases: def.aliases,
            enabled,
            reasonKey,
          });
        }
        break;
      case "core.share":
        if (!ctx.canRead) break;
        out.push({
          id: def.id,
          icon: def.icon,
          labelKey: "share.sharePageAction",
          danger: false,
          aliases: def.aliases,
          enabled: ctx.isCurrent ? true : !blockedBySave,
        });
        break;
      case "page.delete":
        if (!ctx.localWorkspace || !canEditRole) break;
        if (permVerified && !ctx.canWrite) break;
        {
          let enabled = ctx.canWrite && !blockedBySave;
          let reasonKey: PageActionReasonKey | undefined;
          if (permLoading) {
            enabled = false;
            reasonKey = "pageActions.permissionLoading";
          } else if (permError) {
            enabled = false;
            reasonKey = "pageActions.permissionError";
          } else if (ctx.collaborative) {
            enabled = false;
            reasonKey = "pageActions.collaborationBlocked";
          } else if (ctx.isCurrent && blockedByDirty) {
            enabled = false;
            reasonKey = "pageActions.saveFirst";
          }
          out.push({
            id: def.id,
            icon: def.icon,
            labelKey: "pageActions.moveToTrash",
            danger: true,
            aliases: def.aliases,
            enabled,
            reasonKey,
          });
        }
        break;
    }
  }

  return out;
}
