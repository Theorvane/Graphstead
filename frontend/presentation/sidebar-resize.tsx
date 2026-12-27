import React from "react";

export function SidebarResize({
  width,
  onChange,
}: {
  width: number;
  onChange: (width: number) => void;
}) {
  const resize = (value: number) => onChange(Math.max(224, Math.min(360, value)));
  return (
    <div
      className="sidebar-resize"
      lang="en"
      role="separator"
      aria-label="Sidebar width"
      aria-controls="side"
      aria-orientation="vertical"
      aria-valuemin={224}
      aria-valuemax={360}
      aria-valuenow={width}
      tabIndex={0}
      onDoubleClick={() => resize(260)}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.focus();
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          const left = event.currentTarget.closest("#app")?.getBoundingClientRect().left ?? 0;
          resize(event.clientX - left);
        }
      }}
      onPointerUp={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId))
          event.currentTarget.releasePointerCapture(event.pointerId);
      }}
      onKeyDown={(event) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        resize(
          event.key === "Home"
            ? 224
            : event.key === "End"
              ? 360
              : width + (event.key === "ArrowRight" ? 16 : -16),
        );
      }}
    />
  );
}
