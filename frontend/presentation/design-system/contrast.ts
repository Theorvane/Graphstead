/** WCAG 2.2 contrast, shared by the Design system view and scripts/audit-contrast.mjs. */
export type Rgb = [number, number, number];
export interface ContrastPair {
  label: string;
  /** Custom property names, or a color-mix() expression over them. */
  foreground: string;
  background: string;
  /** 4.5 for normal text, 3 for control boundaries, focus rings and marks. */
  minimum: 4.5 | 3;
}

export function luminance(color: Rgb): number {
  const [r, g, b] = color.map((value) => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return r * 0.2126 + g * 0.7152 + b * 0.0722;
}
export function contrast(a: Rgb, b: Rgb): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
/** Round down so a displayed ratio never overstates the measured one. */
export const formatRatio = (ratio: number) => (Math.floor(ratio * 100) / 100).toFixed(2);
export const toHex = (color: Rgb) =>
  "#" + color.map((value) => value.toString(16).padStart(2, "0")).join("");

const text = (label: string, foreground: string, background: string): ContrastPair => ({
  label,
  foreground,
  background,
  minimum: 4.5,
});
const control = (label: string, foreground: string, background: string): ContrastPair => ({
  label,
  foreground,
  background,
  minimum: 3,
});
const SURFACES: [string, string][] = [
  ["canvas", "--ground"],
  ["surface", "--surface"],
  ["raised", "--raised"],
  ["selected row", "--active"],
];
export const OPTION_COLORS = [
  "gray",
  "blue",
  "green",
  "yellow",
  "red",
  "purple",
  "pink",
  "orange",
] as const;
/** Must match .property-option in app/static/workspace-patterns.css. */
export const optionInk = (name: string) =>
  `color-mix(in srgb, var(--opt-${name}) 54%, var(--tv-fg))`;
export const optionFill = (name: string) =>
  `color-mix(in srgb, var(--opt-${name}) 14%, var(--tv-surface))`;

export const CONTRAST_PAIRS: ContrastPair[] = [
  ...SURFACES.flatMap(([name, surface]) => [
    text(`Text on ${name}`, "--ink", surface),
    text(`Muted text on ${name}`, "--ink-2", surface),
    text(`Accent text on ${name}`, "--out", surface),
    control(`Control border on ${name}`, "--line-control", surface),
    control(`Focus ring on ${name}`, "--focus", surface),
    control(`Brand mark on ${name}`, "--brand", surface),
  ]),
  text("Primary button", "--on-out", "--out"),
  text("Primary button, hover", "--on-out", "--out-hover"),
  text("Destructive button", "--on-out", "--danger"),
  text("Accent badge", "--tv-accent-soft-fg", "--out-soft"),
  text("Text on accent tint", "--ink", "--out-soft"),
  text("Muted text on accent tint", "--ink-2", "--out-soft"),
  text("Success notice", "--in", "--in-soft"),
  text("Warning notice", "--warn", "--warn-soft"),
  text("Danger notice", "--danger", "--danger-soft"),
  text("Info notice", "--info", "--info-soft"),
  text("Keyword highlight", "--ink", "--mark"),
  text("Inverse label", "--surface", "--ink"),
  ...OPTION_COLORS.map((name) => text(`Option: ${name}`, optionInk(name), optionFill(name))),
];
