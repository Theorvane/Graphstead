import { ContentIcon, iconNames } from "./content-icon";
import React from "react";
import { useTranslation } from "react-i18next";
import * as Menu from "@radix-ui/react-dropdown-menu";
import type { CoverCredit, CoverMediaPaths } from "../contracts/covers";
import { coverKind } from "../domain/cover";
import { CoverCredit as CoverCreditView } from "./cover-credit";
import { CoverVisual, coverStyle } from "./cover-visual";

export { COVER_PRESETS } from "../domain/cover";
export { coverStyle };

export const EMOJI_PRESETS = [
  "📄",
  "📝",
  "📚",
  "🧠",
  "💡",
  "🔖",
  "🗂️",
  "📌",
  "🧭",
  "🔍",
  "🕸️",
  "⚡",
  "🛠️",
  "🧪",
  "📐",
  "🎯",
  "🚀",
  "🌱",
  "🌊",
  "🔥",
  "✨",
  "🔒",
  "🤝",
  "🤖",
];

export interface ResolvedPageCover {
  cover: string;
  credit?: CoverCredit | null;
  media?: Partial<CoverMediaPaths> | null;
  width?: number;
  height?: number;
}

export function PageCoverBanner({
  cover,
  canEdit,
  resolved,
  onOpenPicker,
  onRemoveCover,
}: {
  cover?: string;
  canEdit: boolean;
  resolved?: ResolvedPageCover | null;
  onOpenPicker?: () => void;
  onRemoveCover?: () => void;
}) {
  const { t } = useTranslation();
  const kind = coverKind(cover);
  if (kind === "none") return null;
  const matching = resolved && cover && resolved.cover === cover ? resolved : null;
  const mediaPath =
    kind === "photo" ? (matching?.media?.banner ?? matching?.media?.card ?? null) : null;

  return (
    <div className={"notion-cover notion-cover-" + kind} data-cover-kind={kind}>
      <CoverVisual
        cover={cover}
        mediaPath={mediaPath}
        size="banner"
        eager
        width={matching?.width}
        height={matching?.height}
      />
      {matching?.credit && (
        <div className="notion-cover-credit">
          <CoverCreditView credit={matching.credit} variant="overlay" />
        </div>
      )}
      {canEdit && (
        <div className="notion-cover-actions">
          {onOpenPicker && (
            <button type="button" className="notion-cover-btn" onClick={onOpenPicker}>
              {t("notion.changeCover")}
            </button>
          )}
          {onRemoveCover && (
            <button type="button" className="notion-cover-btn" onClick={onRemoveCover}>
              {t("notion.removeCover")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function IconPickerMenu({
  icon,
  trigger,
  onSelect,
}: {
  icon?: string;
  trigger: React.ReactNode;
  onSelect: (value: string) => void;
}) {
  const { t } = useTranslation();
  const [emojiMode, setEmojiMode] = React.useState(false);
  const choices = emojiMode ? EMOJI_PRESETS : iconNames;
  return (
    <Menu.Root
      onOpenChange={(open) => {
        if (open) setEmojiMode(false);
      }}
    >
      <Menu.Trigger asChild>{trigger}</Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          className="pop emoji-picker"
          align="start"
          sideOffset={6}
          collisionPadding={10}
          aria-label={t("notion.chooseIcon")}
        >
          <div className="emoji-picker-head">
            <div className="seg">
              {[false, true].map((mode) => (
                <Menu.Item
                  key={String(mode)}
                  asChild
                  onSelect={(event) => {
                    event.preventDefault();
                    setEmojiMode(mode);
                  }}
                >
                  <button type="button" aria-pressed={mode === emojiMode}>
                    {mode ? t("notion.emojis") : t("notion.icons")}
                  </button>
                </Menu.Item>
              ))}
            </div>
            {icon && (
              <Menu.Item className="btn emoji-remove" onSelect={() => onSelect("")}>
                {t("notion.removeIcon")}
              </Menu.Item>
            )}
          </div>
          <div className="emoji-grid">
            {choices.map((choice) => {
              const value = emojiMode ? choice : "i:" + choice;
              return (
                <Menu.Item
                  key={value}
                  aria-label={choice}
                  title={choice}
                  className={"emoji-cell" + (icon === value ? " active" : "")}
                  onSelect={() => onSelect(value)}
                >
                  <ContentIcon value={value} />
                </Menu.Item>
              );
            })}
          </div>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
