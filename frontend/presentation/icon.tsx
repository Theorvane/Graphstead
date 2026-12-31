import React from "react";

export function Icon({ name }: { name: string }) {
  return (
    <span
      className="ic"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: window.icon(name) }}
    />
  );
}
