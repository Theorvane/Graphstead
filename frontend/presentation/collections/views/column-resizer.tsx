import React, { useRef } from "react";
import { useTranslation } from "react-i18next";
import { defaultColumnWidth } from "../../../domain/collection-views";

export function ColumnResizer({
  propId,
  width,
  label,
  onResize,
}: {
  propId: string;
  width: number;
  label: string;
  onResize: (propId: string, width: number) => void;
}) {
  const { t } = useTranslation();
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t("collections.resizeColumn", { name: label })}
      aria-valuenow={width}
      aria-valuemin={propId === "title" ? 180 : 96}
      aria-valuemax={640}
      tabIndex={0}
      className="col-col-resize"
      onPointerDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
        drag.current = { startX: e.clientX, startWidth: width };
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (!drag.current) return;
        onResize(propId, drag.current.startWidth + (e.clientX - drag.current.startX));
      }}
      onPointerUp={(e) => {
        if (!drag.current) return;
        drag.current = null;
        try {
          (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
        } catch {}
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
      onDoubleClick={() => onResize(propId, defaultColumnWidth(propId))}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          onResize(propId, width - 16);
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          onResize(propId, width + 16);
        } else if (e.key === "Home") {
          e.preventDefault();
          onResize(propId, defaultColumnWidth(propId));
        }
      }}
    />
  );
}
