import { ContentIcon, iconNames } from "./content-icon";
import React from "react";
import { useTranslation } from "react-i18next";
import * as Menu from "@radix-ui/react-dropdown-menu";

export const COVER_PRESETS: { id: string; bg: string }[] = [
  {
    id: "gradient-slate",
    bg: "linear-gradient(135deg, var(--tv-obsidian-950) 0%, var(--tv-info) 100%)",
  },
  {
    id: "gradient-dawn",
    bg: "linear-gradient(135deg, var(--tv-warning) 0%, var(--tv-danger) 100%)",
  },
  {
    id: "gradient-ocean",
    bg: "linear-gradient(135deg, var(--tv-info) 0%, var(--tv-accent) 100%)",
  },
  {
    id: "gradient-forest",
    bg: "linear-gradient(135deg, var(--tv-success) 0%, var(--tv-obsidian-950) 100%)",
  },
  {
    id: "gradient-lavender",
    bg: "linear-gradient(135deg, var(--tv-accent) 0%, var(--tv-info) 100%)",
  },
  {
    id: "gradient-mist",
    bg: "linear-gradient(135deg, var(--tv-border) 0%, var(--tv-obsidian-950) 100%)",
  },
  {
    id: "gradient-aurora",
    bg: "linear-gradient(135deg, var(--tv-success) 0%, var(--tv-info) 50%, var(--tv-accent) 100%)",
  },
  { id: "solid-sand", bg: "color-mix(in srgb, var(--tv-warning) 35%, var(--tv-surface))" },
  { id: "solid-blue", bg: "var(--tv-info)" },
  { id: "solid-moss", bg: "var(--tv-success)" },
  {
    id: "solid-plum",
    bg: "color-mix(in srgb, var(--tv-accent) 55%, var(--tv-obsidian-950))",
  },
];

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

export function coverStyle(cover?: string): React.CSSProperties | undefined {
  if (!cover) return undefined;
  const preset = COVER_PRESETS.find((c) => c.id === cover);
  return preset ? { background: preset.bg } : undefined;
}

export function PageCoverBanner({
  cover,
  canEdit,
  onChangeCover,
}: {
  cover?: string;
  canEdit: boolean;
  onChangeCover: (cover: string) => void;
}) {
  const { t } = useTranslation();
  const style = coverStyle(cover);
  if (!style) return null;

  return (
    <div className="notion-cover" style={style}>
      {canEdit && (
        <div className="notion-cover-actions">
          <Menu.Root>
            <Menu.Trigger className="notion-cover-btn">{t("notion.changeCover")}</Menu.Trigger>
            <Menu.Portal>
              <Menu.Content className="pop cover-picker" align="end" sideOffset={6}>
                <Menu.Label className="lab">{t("notion.chooseCover")}</Menu.Label>
                <div className="cover-grid">
                  {COVER_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className={"cover-swatch" + (cover === preset.id ? " active" : "")}
                      style={{ background: preset.bg }}
                      aria-label={preset.id}
                      onClick={() => onChangeCover(preset.id)}
                    />
                  ))}
                </div>
              </Menu.Content>
            </Menu.Portal>
          </Menu.Root>
          <button type="button" className="notion-cover-btn" onClick={() => onChangeCover("")}>
            {t("notion.removeCover")}
          </button>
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
