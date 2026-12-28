/** Theorvane design system v2.4.0 presets. Values live in app/static/themes.css. */
export const DESIGN_SYSTEM_VERSION = "2.4.0";
export type ThemeMode = "light" | "dark";
export interface ThemePreset {
  id: string;
  label: string;
  description: string;
  /** Background, text and accent, for previews of presets that are not active. */
  swatches: Record<ThemeMode, [string, string, string]>;
}
export const DEFAULT_PRESET = "theorvane";
export const PRESETS: ThemePreset[] = [
  {
    id: "theorvane",
    label: "Theorvane",
    description: "The approved calm-flat Signal Magenta/Pink reference.",
    swatches: {
      light: ["#fafafa", "#141416", "#c8135b"],
      dark: ["#111114", "#f4f4f6", "#ff4d94"],
    },
  },
  {
    id: "catppuccin",
    label: "Catppuccin",
    description: "Latte light / Mocha dark, contrast-tuned pastel accents.",
    swatches: {
      light: ["#eff1f5", "#484b64", "#8136e3"],
      dark: ["#11111b", "#cdd6f4", "#cba6f7"],
    },
  },
  {
    id: "tokyo-night",
    label: "Tokyo Night",
    description: "Day light / Night dark, calm indigo-blue accents.",
    swatches: {
      light: ["#e1e2e7", "#343b58", "#2058a3"],
      dark: ["#1a1b26", "#c0caf5", "#7aa2f7"],
    },
  },
  {
    id: "nord",
    label: "Nord",
    description: "Snow Storm light / Polar Night dark, restrained frost accents.",
    swatches: {
      light: ["#eceff4", "#2e3440", "#4a6688"],
      dark: ["#2e3440", "#eceff4", "#99c9d7"],
    },
  },
  {
    id: "github",
    label: "GitHub",
    description: "Light / Dark, neutral developer chrome with blue emphasis.",
    swatches: {
      light: ["#f6f8fa", "#1f2328", "#0964cf"],
      dark: ["#0d1117", "#f0f6fc", "#58a6ff"],
    },
  },
  {
    id: "gruvbox",
    label: "Gruvbox",
    description: "Light / Dark, warm paper and charcoal with muted orange.",
    swatches: {
      light: ["#fbf1c7", "#3c3836", "#a63703"],
      dark: ["#282828", "#ebdbb2", "#fe8827"],
    },
  },
  {
    id: "solarized",
    label: "Solarized",
    description: "Light / Dark, warm cream and deep teal with blue emphasis.",
    swatches: {
      light: ["#fdf6e3", "#3e4e53", "#1d689e"],
      dark: ["#002b36", "#eee8d5", "#69afe0"],
    },
  },
];
export const isPreset = (id: string | null): id is string =>
  PRESETS.some((preset) => preset.id === id);
