import React, { useLayoutEffect, useRef, useState } from "react";
import { CONTRAST_PAIRS, formatRatio, toHex } from "./contrast";
import { ratioOf, useTokenColors } from "./use-tokens";
import { Icon, Section } from "./ui";

const ACCENT_ROLES = [
  {
    name: "Accent",
    token: "--tv-accent",
    use: "Buttons, links and accent text",
    on: "--tv-accent-fg",
  },
  {
    name: "Accent hover",
    token: "--tv-accent-hover",
    use: "Hovered buttons and links",
    on: "--tv-accent-fg",
  },
  { name: "Brand mark", token: "--tv-accent-mark", use: "Logo and non-text marks", on: null },
  {
    name: "Accent tint",
    token: "--tv-accent-soft",
    use: "Badges and highlights",
    on: "--tv-accent-soft-fg",
  },
] as const;
const SURFACES = [
  { name: "Canvas", token: "--ground", use: "Sidebar and app background" },
  { name: "Surface", token: "--surface", use: "Pages, cards and fields" },
  { name: "Raised", token: "--raised", use: "Menus, dialogs and hover" },
  { name: "Selected", token: "--active", use: "Current row and pressed state" },
] as const;
const STATUS = [
  { name: "Success", token: "--in", soft: "--in-soft", icon: "ok" },
  { name: "Warning", token: "--warn", soft: "--warn-soft", icon: "warn" },
  { name: "Danger", token: "--danger", soft: "--danger-soft", icon: "x" },
  { name: "Info", token: "--info", soft: "--info-soft", icon: "note" },
] as const;
const RAMP = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950].map(
  (step) => [step, `--tv-pink-${step}`] as const,
);
const COLOR_VALUES = [
  "--ink",
  "--ink-2",
  "--tv-accent-fg",
  "--tv-accent-soft-fg",
  ...ACCENT_ROLES.map((role) => role.token),
  ...SURFACES.map((surface) => surface.token),
  ...STATUS.flatMap((status) => [status.token, status.soft]),
  ...RAMP.map(([, token]) => token),
];
const PAIR_VALUES = [
  ...new Set(CONTRAST_PAIRS.flatMap((pair) => [pair.foreground, pair.background])),
];
const cssColor = (value: string) => (value.startsWith("--") ? `var(${value})` : value);
const shown = (ratio: number | null) => (ratio === null ? "…" : `${formatRatio(ratio)}:1`);

export function useContrastSummary() {
  const colors = useTokenColors(PAIR_VALUES);
  const rows = CONTRAST_PAIRS.map((pair) => {
    const ratio = ratioOf(colors, pair.foreground, pair.background);
    return { ...pair, ratio, pass: ratio !== null && ratio >= pair.minimum };
  });
  const text = rows.flatMap((row) => (row.minimum === 4.5 && row.ratio ? [row.ratio] : []));
  return {
    rows,
    passed: rows.filter((row) => row.pass).length,
    lowestText: text.length ? Math.min(...text) : null,
  };
}

export function ColorPanel({ summary }: { summary: ReturnType<typeof useContrastSummary> }) {
  const colors = useTokenColors(COLOR_VALUES);
  const hex = (token: string) => (colors[token] ? toHex(colors[token]) : "…");
  return (
    <>
      <Section
        title="Accent"
        description="One accent per view. It marks the primary action, the current item and links."
      >
        <ul className="ds-swatches">
          {ACCENT_ROLES.map((role) => (
            <li key={role.token}>
              <div
                className="ds-swatch"
                style={{
                  background: `var(${role.token})`,
                  color: role.on ? `var(${role.on})` : undefined,
                }}
              >
                {role.on && <span>Aa</span>}
              </div>
              <div className="ds-swatch-row">
                <b>{role.name}</b>
                <code>{hex(role.token)}</code>
              </div>
              <p>{role.use}</p>
              <p className="ds-ratio">
                {role.on
                  ? `${shown(ratioOf(colors, role.on, role.token))} label on fill`
                  : `${shown(ratioOf(colors, role.token, "--surface"))} on surface`}
              </p>
            </li>
          ))}
        </ul>
        <div className="ds-ramp-block">
          <h3>Signal Magenta scale</h3>
          <ol className="ds-ramp">
            {RAMP.map(([step, token]) => (
              <li key={step}>
                <span style={{ background: `var(${token})` }} />
                <b>{step}</b>
                <code>{hex(token)}</code>
              </li>
            ))}
          </ol>
          <p className="ds-note">The brand scale is fixed. It does not change with the preset.</p>
        </div>
      </Section>
      <Section
        title="Surfaces"
        description="Four flat steps carry depth. Shadows are reserved for floating layers."
      >
        <ol className="ds-ladder">
          {SURFACES.map((surface) => (
            <li key={surface.token} style={{ background: `var(${surface.token})` }}>
              <div>
                <b>{surface.name}</b>
                <p>{surface.use}</p>
              </div>
              <dl>
                <div>
                  <dt>Hex</dt>
                  <dd>
                    <code>{hex(surface.token)}</code>
                  </dd>
                </div>
                <div>
                  <dt>Text</dt>
                  <dd>{shown(ratioOf(colors, "--ink", surface.token))}</dd>
                </div>
                <div>
                  <dt>Muted</dt>
                  <dd>{shown(ratioOf(colors, "--ink-2", surface.token))}</dd>
                </div>
              </dl>
            </li>
          ))}
        </ol>
      </Section>
      <Section title="Status" description="Status colors never stand in for the accent.">
        <ul className="ds-status">
          {STATUS.map((status) => (
            <li
              key={status.token}
              style={{ background: `var(${status.soft})`, color: `var(${status.token})` }}
            >
              <Icon name={status.icon} />
              <b>{status.name}</b>
              <code>{hex(status.token)}</code>
              <span>{shown(ratioOf(colors, status.token, status.soft))}</span>
            </li>
          ))}
        </ul>
      </Section>
      <Section
        title="Contrast"
        description="Measured in this browser. Text needs 4.5:1; borders, focus rings and marks need 3:1."
        aside={
          <span className="ds-count">
            {summary.passed} of {summary.rows.length} pass
          </span>
        }
      >
        <ul className="ds-contrast">
          {summary.rows.map((row) => (
            <li key={row.label} data-pass={row.pass}>
              <span
                className="ds-sample"
                aria-hidden="true"
                style={{ color: cssColor(row.foreground), background: cssColor(row.background) }}
              >
                {row.minimum === 3 ? <i /> : "Aa"}
              </span>
              <span className="ds-contrast-label">{row.label}</span>
              <span className="ds-ratio">{shown(row.ratio)}</span>
              <span className={"tag " + (row.pass ? "se" : "warn")}>
                {row.pass ? "Pass" : "Below AA"}
              </span>
            </li>
          ))}
        </ul>
      </Section>
    </>
  );
}

const TYPE_ROLES = [
  { name: "Page title", className: "ds-type-title", sample: "Ideas worth keeping" },
  { name: "Heading 1", className: "ds-type-h1", sample: "Connect what belongs together" },
  { name: "Heading 2", className: "ds-type-h2", sample: "Structure appears as you write" },
  { name: "Heading 3", className: "ds-type-h3", sample: "Links carry meaning both ways" },
  {
    name: "Body",
    className: "ds-type-body",
    sample:
      "A page should be calm to read and simple to change. Body text keeps a 720 pixel measure so each line stays comfortable.",
  },
  { name: "Interface", className: "ds-type-ui", sample: "Workspace pages, menus and buttons" },
  { name: "Caption", className: "ds-type-meta", sample: "Revision 12, edited this morning" },
  { name: "Code", className: "ds-type-code", sample: 'workspace.open("overview")' },
] as const;

function TypeRow({ role }: { role: (typeof TYPE_ROLES)[number] }) {
  const sample = useRef<HTMLParagraphElement>(null),
    [spec, setSpec] = useState("");
  useLayoutEffect(() => {
    const measure = () => {
      if (!sample.current) return;
      const style = getComputedStyle(sample.current),
        size = Number.parseFloat(style.fontSize);
      const leading = (Number.parseFloat(style.lineHeight) / size).toFixed(2);
      setSpec(`${Number(size.toFixed(1))}px / ${leading} / ${style.fontWeight}`);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);
  return (
    <li>
      <div>
        <b>{role.name}</b>
        <span>{spec}</span>
      </div>
      <p ref={sample} className={role.className}>
        {role.sample}
      </p>
    </li>
  );
}
export function TypePanel() {
  return (
    <Section
      title="Type scale"
      description="Size, line height and weight, measured from the samples below."
    >
      <ul className="ds-type">
        {TYPE_ROLES.map((role) => (
          <TypeRow key={role.name} role={role} />
        ))}
      </ul>
    </Section>
  );
}

const SPACES = [
  ["s1", 4, "Icon to label"],
  ["s2", 8, "Inside controls"],
  ["s3", 12, "Between related items"],
  ["s4", 16, "Card padding"],
  ["s5", 24, "Between groups"],
  ["s6", 32, "Above a heading"],
  ["s7", 48, "Between sections"],
] as const;
const RADII = [
  ["Tag", "--r-tag", "5px"],
  ["Control", "--r-control", "8px"],
  ["Card", "--r-card", "10px"],
  ["Dialog", "--r-panel", "14px"],
  ["Switch", "--r-full", "Full"],
] as const;
export function LayoutPanel() {
  return (
    <>
      <Section title="Spacing" description="A 4 pixel base with seven steps.">
        <ul className="ds-spacing">
          {SPACES.map(([token, size, use]) => (
            <li key={token}>
              <b>{size}px</b>
              <span className="ds-space-bar" style={{ width: `var(--${token})` }} />
              <span>{use}</span>
            </li>
          ))}
        </ul>
      </Section>
      <Section title="Radius" description="Corners grow with the size of the surface.">
        <ul className="ds-tiles">
          {RADII.map(([name, token, value]) => (
            <li key={token}>
              <span className="ds-radius" style={{ borderRadius: `var(${token})` }} />
              <b>{name}</b>
              <span>{value}</span>
            </li>
          ))}
        </ul>
      </Section>
      <Section
        title="Elevation"
        description="Resting surfaces are flat. Only floating layers lift."
      >
        <ul className="ds-tiles ds-elevation">
          <li>
            <span />
            <b>Resting</b>
            <span>Hairline only</span>
          </li>
          <li>
            <span style={{ boxShadow: "var(--shadow)" }} />
            <b>Floating</b>
            <span>Menus and popovers</span>
          </li>
          <li>
            <span style={{ boxShadow: "var(--shadow-modal)" }} />
            <b>Modal</b>
            <span>Dialogs and drawers</span>
          </li>
        </ul>
      </Section>
    </>
  );
}
