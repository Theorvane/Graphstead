import { useEffect, useLayoutEffect, useState } from "react";
import { DEFAULT_PRESET, isPreset } from "./catalog";
import { contrast, type Rgb } from "./contrast";

const PRESET_STORAGE_KEY = "wiki-theme-preset";

/** Persist and apply the optional preset layer on <html> without touching data-theme. */
export function useThemePreset() {
  const [preset, setPreset] = useState(() => {
    try {
      const saved = localStorage.getItem(PRESET_STORAGE_KEY);
      return isPreset(saved) ? saved : DEFAULT_PRESET;
    } catch {
      return DEFAULT_PRESET;
    }
  });
  useEffect(() => {
    if (preset === DEFAULT_PRESET) delete document.documentElement.dataset.themePreset;
    else document.documentElement.dataset.themePreset = preset;
    try {
      localStorage.setItem(PRESET_STORAGE_KEY, preset);
    } catch {}
  }, [preset]);
  return [preset, setPreset] as const;
}

/** Resolve any CSS color, including color-mix(), to the pixels the browser paints. */
function createResolver() {
  const probe = document.createElement("span");
  probe.hidden = true;
  document.body.append(probe);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  return {
    color(value: string): Rgb {
      probe.style.color = value.startsWith("--") ? `var(${value})` : value;
      if (!context) return [0, 0, 0];
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = getComputedStyle(probe).color;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
      return [r, g, b];
    },
    dispose: () => probe.remove(),
  };
}

/** Live token colors, re-read whenever the document's mode or preset changes. */
export function useTokenColors(values: readonly string[]): Record<string, Rgb> {
  const [colors, setColors] = useState<Record<string, Rgb>>({});
  const key = values.join("|");
  useLayoutEffect(() => {
    const measure = () => {
      const resolver = createResolver();
      setColors(Object.fromEntries(key.split("|").map((value) => [value, resolver.color(value)])));
      resolver.dispose();
    };
    measure();
    // App applies these attributes after child effects have already run.
    const observer = new MutationObserver(measure);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-theme-preset"],
    });
    return () => observer.disconnect();
  }, [key]);
  return colors;
}

export const ratioOf = (colors: Record<string, Rgb>, foreground: string, background: string) =>
  colors[foreground] && colors[background]
    ? contrast(colors[foreground], colors[background])
    : null;
