import React, { useState } from "react";
import * as Tabs from "@radix-ui/react-tabs";
import * as Toggle from "@radix-ui/react-toggle-group";
import { DEFAULT_PRESET, DESIGN_SYSTEM_VERSION, PRESETS, type ThemeMode } from "./catalog";
import { formatRatio } from "./contrast";
import { ComponentsPanel, PatternsPanel } from "./component-panels";
import { ColorPanel, LayoutPanel, TypePanel, useContrastSummary } from "./tokens-panels";
import { Icon, Section } from "./ui";
export { useThemePreset } from "./use-tokens";

const SECTIONS = [
  ["themes", "Themes"],
  ["color", "Color"],
  ["type", "Type"],
  ["layout", "Layout"],
  ["components", "Components"],
  ["patterns", "Patterns"],
] as const;

export function DesignSystem({
  mode,
  preset,
  onMode,
  onPreset,
}: {
  mode: ThemeMode;
  preset: string;
  onMode: (mode: ThemeMode) => void;
  onPreset: (preset: string) => void;
}) {
  const [section, setSection] = useState("themes");
  const summary = useContrastSummary();
  const active = PRESETS.find((item) => item.id === preset) ?? PRESETS[0];
  const passes = summary.passed === summary.rows.length;
  return (
    <div className="scroll">
      <Tabs.Root className="ds" lang="en" value={section} onValueChange={setSection}>
        <header className="ds-head">
          <div className="ds-intro">
            <h1 tabIndex={-1}>Design system</h1>
            <p>
              The colors, type and components behind every Graphstead page. Everything here follows
              the theme you choose.
            </p>
          </div>
          <dl className="ds-facts">
            <div>
              <dt>Version</dt>
              <dd>{DESIGN_SYSTEM_VERSION}</dd>
            </div>
            <div>
              <dt>Preset</dt>
              <dd>{active.label}</dd>
            </div>
            <div>
              <dt>Contrast</dt>
              <dd>
                <button type="button" className="ds-aa" onClick={() => setSection("color")}>
                  <span className={passes ? "tag se" : "tag warn"}>
                    {passes ? "AA" : "Below AA"}
                  </span>
                  {summary.lowestText === null
                    ? "Measuring"
                    : `Lowest text ${formatRatio(summary.lowestText)}:1`}
                </button>
              </dd>
            </div>
            <div>
              <dt id="ds-mode">Appearance</dt>
              <dd>
                <Toggle.Root
                  type="single"
                  className="ds-mode"
                  value={mode}
                  aria-labelledby="ds-mode"
                  onValueChange={(value) => value && onMode(value as ThemeMode)}
                >
                  <Toggle.Item value="light">
                    <Icon name="sun" />
                    Light
                  </Toggle.Item>
                  <Toggle.Item value="dark">
                    <Icon name="moon" />
                    Dark
                  </Toggle.Item>
                </Toggle.Root>
              </dd>
            </div>
          </dl>
        </header>
        <Tabs.List className="ds-tabs" aria-label="Design system sections">
          {SECTIONS.map(([value, label]) => (
            <Tabs.Trigger key={value} value={value}>
              {label}
            </Tabs.Trigger>
          ))}
        </Tabs.List>
        <Tabs.Content value="themes" className="ds-panel">
          <Section
            title="Theme presets"
            description="Your choice applies to the whole workspace on this device. Each preset has a light and a dark version."
          >
            <Toggle.Root
              type="single"
              className="ds-presets"
              value={active.id}
              aria-label="Theme preset"
              onValueChange={(value) => value && onPreset(value)}
            >
              {PRESETS.map((item) => {
                const [background, text, accent] = item.swatches[mode];
                return (
                  <Toggle.Item key={item.id} value={item.id} className="ds-preset">
                    <span className="ds-preview" aria-hidden="true" style={{ background }}>
                      <i style={{ background: text }} />
                      <i style={{ background: text }} />
                      <i style={{ background: accent }} />
                    </span>
                    <span className="ds-preset-name">
                      <b>{item.label}</b>
                      {item.id === active.id ? (
                        <span className="ds-selected">
                          <Icon name="ok" />
                          Active
                        </span>
                      ) : (
                        item.id === DEFAULT_PRESET && <span>Default</span>
                      )}
                    </span>
                    <span className="ds-preset-text">{item.description}</span>
                  </Toggle.Item>
                );
              })}
            </Toggle.Root>
          </Section>
        </Tabs.Content>
        <Tabs.Content value="color" className="ds-panel">
          <ColorPanel summary={summary} />
        </Tabs.Content>
        <Tabs.Content value="type" className="ds-panel">
          <TypePanel />
        </Tabs.Content>
        <Tabs.Content value="layout" className="ds-panel">
          <LayoutPanel />
        </Tabs.Content>
        <Tabs.Content value="components" className="ds-panel">
          <ComponentsPanel />
        </Tabs.Content>
        <Tabs.Content value="patterns" className="ds-panel">
          <PatternsPanel />
        </Tabs.Content>
      </Tabs.Root>
    </div>
  );
}
