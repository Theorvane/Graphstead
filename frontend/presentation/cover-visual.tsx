import React, { useEffect, useState } from "react";
import {
  coverKind,
  coverPresetBackground,
  legacyCoverFallback,
  type CoverKind,
} from "../domain/cover";

/** Preset-only style helper. Photo handles never produce CSS or remote URLs. */
export function coverStyle(cover?: string): React.CSSProperties | undefined {
  const background = coverPresetBackground(cover);
  return background ? { background } : undefined;
}

/** Decorative same-origin cover image with reserved box and neutral error fallback. */
export function CoverVisual({
  cover,
  mediaPath,
  size = "card",
  eager,
  width,
  height,
  className = "",
  children,
}: {
  cover?: string;
  mediaPath?: string | null;
  size?: "card" | "banner";
  eager?: boolean;
  width?: number;
  height?: number;
  className?: string;
  children?: React.ReactNode;
}) {
  const kind = coverKind(cover);
  const [failed, setFailed] = useState(false);
  const [failedSource, setFailedSource] = useState<string | null>(null);
  const activeSource = mediaPath ?? null;
  useEffect(() => {
    if (failedSource !== activeSource) {
      setFailedSource(activeSource);
      setFailed(false);
    }
  }, [activeSource, failedSource]);

  if (kind === "none") return null;
  const preset = coverStyle(cover);
  const legacy = legacyCoverFallback(cover);
  const style = kind === "preset" ? preset : kind === "legacy" ? legacy : undefined;
  const classes = [
    "cover-visual",
    `cover-visual-${size}`,
    `cover-visual-${kind}`,
    kind === "photo" && failed ? "has-error" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");
  const loading = (eager ?? size === "banner") ? "eager" : "lazy";
  return (
    <span className={classes} style={style} data-cover-kind={kind}>
      {kind === "photo" && mediaPath && !failed ? (
        <img
          className="cover-visual-img"
          src={mediaPath}
          alt=""
          loading={loading}
          decoding="async"
          width={width}
          height={height}
          draggable={false}
          onError={() => setFailed(true)}
        />
      ) : kind === "photo" && failed ? (
        <span className="cover-visual-fallback" aria-hidden="true" />
      ) : kind === "photo" ? (
        <span className="cover-visual-pending" aria-hidden="true" />
      ) : null}
      {children}
    </span>
  );
}

export function coverKindLabel(kind: CoverKind): string {
  return kind;
}
