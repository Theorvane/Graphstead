import React from "react";
import { useTranslation } from "react-i18next";
import * as Menu from "@radix-ui/react-dropdown-menu";

export const COVER_PRESETS: { id: string; bg: string }[] = [
  { id: "gradient-slate", bg: "linear-gradient(135deg, #2c3e50 0%, #4ca1af 100%)" },
  { id: "gradient-dawn", bg: "linear-gradient(135deg, #f6d365 0%, #fda085 100%)" },
  { id: "gradient-ocean", bg: "linear-gradient(135deg, #1d4350 0%, #a43931 100%)" },
  { id: "gradient-forest", bg: "linear-gradient(135deg, #134e5e 0%, #71b280 100%)" },
  { id: "gradient-lavender", bg: "linear-gradient(135deg, #667eea 0%, #764ba2 100%)" },
  { id: "gradient-mist", bg: "linear-gradient(135deg, #d7d2cc 0%, #304352 100%)" },
  { id: "solid-sand", bg: "#e8dfd5" },
  { id: "solid-blue", bg: "#2b5b84" },
  { id: "solid-moss", bg: "#355e4b" },
  { id: "solid-plum", bg: "#4a3352" },
];

export const EMOJI_PRESETS = [
  "📄", "📝", "📚", "🧠", "💡", "🔖", "🗂️", "📌",
  "🧭", "🔍", "🕸️", "⚡", "🛠️", "🧪", "📐", "🎯",
  "🚀", "🌱", "🌊", "🔥", "✨", "🔒", "🤝", "🤖",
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
          <button
            type="button"
            className="notion-cover-btn"
            onClick={() => onChangeCover("")}
          >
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
  onSelect: (emoji: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <Menu.Root>
      <Menu.Trigger asChild>{trigger}</Menu.Trigger>
      <Menu.Portal>
        <Menu.Content className="pop emoji-picker" align="start" sideOffset={6}>
          <div className="emoji-picker-head">
            <span className="lab">{t("notion.chooseIcon")}</span>
            {icon && (
              <button type="button" className="btn emoji-remove" onClick={() => onSelect("")}>
                {t("notion.removeIcon")}
              </button>
            )}
          </div>
          <div className="emoji-grid">
            {EMOJI_PRESETS.map((emoji) => (
              <Menu.Item
                key={emoji}
                className={"emoji-cell" + (icon === emoji ? " active" : "")}
                onSelect={() => onSelect(emoji)}
              >
                {emoji}
              </Menu.Item>
            ))}
          </div>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
