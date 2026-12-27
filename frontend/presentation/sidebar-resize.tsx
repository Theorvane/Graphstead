import React from "react";
import { useTranslation } from "react-i18next";

export function SidebarResize({
  width,
  onChange,
  side = "left",
}: {
  width: number;
  onChange: (width: number) => void;
  side?: "left" | "right";
}) {
  const { t } = useTranslation();
  const min = side === "left" ? 224 : 240;
  const max = side === "left" ? 360 : 440;
  const fallback = side === "left" ? 268 : 300;
  const resize = (value: number) => onChange(Math.max(min, Math.min(max, value)));
  return (
    <div
      className={side === "left" ? "sidebar-resize" : "sidebar-resize context-resize"}
      role="separator"
      aria-label={side === "left" ? t("sidebar.resizeLabel") : t("context.resizeLabel")}
      aria-controls={side === "left" ? "side" : "context"}
      aria-orientation="vertical"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={width}
      tabIndex={0}
      onDoubleClick={() => resize(fallback)}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.focus();
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          const rect = event.currentTarget.closest("#app")?.getBoundingClientRect();
          if (side === "left") {
            resize(event.clientX - (rect?.left ?? 0));
          } else {
            resize((rect?.right ?? window.innerWidth) - event.clientX);
          }
        }
      }}
      onPointerUp={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId))
          event.currentTarget.releasePointerCapture(event.pointerId);
      }}
      onKeyDown={(event) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const delta =
          side === "left"
            ? event.key === "ArrowRight"
              ? 16
              : -16
            : event.key === "ArrowLeft"
              ? 16
              : -16;
        resize(event.key === "Home" ? min : event.key === "End" ? max : width + delta);
      }}
    />
  );
}
